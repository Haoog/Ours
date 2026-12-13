// services/store.ts — v0.1 云开发数据层

import { callOurs } from './cloud-api'
import { fileExt, uploadOne } from './media-upload'
import { holdUpload, releaseUploads, forgetUploadHolds, retryUploadCleanup, fallbackUploadCleanup } from './upload-cleanup'
import { peekCachedUrl, resolveCloudUrl as resolveCachedCloudUrl, seedCachedUrls } from '../utils/cloud-url-cache'
import { truncateText } from '../utils/truncate-text'
import {
  coupleId,
  getSession,
  requireSession,
  captureCoupleWriteSession,
  redeemAccessCodeAndCache,
  persistSession,
} from './session'
import {
  Couple,
  Moment,
  MomentLocation,
  MomentTag,
  MomentMood,
  MomentFilters,
  AnniversaryNext,
  LoveNote,
  LatestNoteSummary,
  WishItem,
  WishListResponse,
  CapsuleSummary,
  YearHeatmap,
  MomentComment,
  MomentLikes,
  MomentLikeReceipt,
  MomentsStats,
  MomentCollectionTag,
  MomentCollectionPlace,
  MomentsBriefStats,
  MomentEditVersions,
} from './types'

import { todayKey } from './date'
export { todayKey, daysBetween } from './date'
export { peekCachedUrl }

export function getIdentity() {
  const s = requireSession()
  const member = s.role === 'A' ? s.couple!.memberA : s.couple!.memberB!
  return {
    openid: s.openid,
    role: s.role,
    nickname: member.nickname,
    avatarUrl: member.avatarUrl,
  }
}

/** 按当前登录角色返回“我”和“对方”，避免页面固定使用 memberA。 */
export function getRelationshipMembers() {
  const s = requireSession()
  const couple = s.couple!
  if (s.role === 'A') {
    return { me: couple.memberA, partner: couple.memberB }
  }
  return { me: couple.memberB!, partner: couple.memberA }
}

export function isCoupleCoverSupported(): boolean {
  const s = getSession()
  return s?.status === 'ready' && s.coupleCoverSupported === true
}

export function getCouple(): Couple | null {
  return getSession()?.couple ?? null
}

export async function redeemAccessCode(input: {
  code: string
  startDate: string
  nickname: string
  avatarUrl?: string
}): Promise<Couple> {
  const s = await redeemAccessCodeAndCache(input)
  return s.couple!
}

type ProfileVersions = Partial<Record<string, string>>
type VersionedCouple = Couple & { profileWriteVersions?: ProfileVersions }
const profileWriter = `${Date.now().toString(36)}${Math.random().toString(36).slice(2)}`
let profileWriteOrder = 0
const latestProfileWrite = new Map<string, number>()

class ProfileWriteUnconfirmedError extends Error {
  readonly resultUncertain = true

  constructor() { super('保存结果未能确认') }
}

function captureProfileWrite() {
  const session = captureCoupleWriteSession()
  const order = ++profileWriteOrder
  const writeId = `${profileWriter}:${order}`
  const openid = session.getCurrent()?.openid
  const baseline = (session.getCurrent()?.couple as VersionedCouple | null)?.profileWriteVersions
  let reconciled = false
  return {
    ...session,
    async save(action: 'updateStartDate' | 'updateProfile', fields: string[], values: Record<string, unknown>) {
      const writeBase: ProfileVersions = {}
      for (const field of fields) {
        writeBase[field] = baseline?.[field] ?? ''
        latestProfileWrite.set(field, order)
      }
      try {
        return await callOurs<VersionedCouple>(action, { coupleId: session.coupleId, writeId, writeBase, ...values })
      } catch (error) {
        const failure = error as { business?: boolean; resultUncertain?: boolean } | undefined
        if (failure?.business && !failure.resultUncertain) throw error
        if (fields.length && session.getCurrent()) {
          // Read directly so a cached session or an in-flight pre-write refresh cannot confirm the write.
          const snapshot = await callOurs<{
            status: string; openid: string; role: 'A' | 'B'; couple?: VersionedCouple
          }>('bootstrap').catch(() => null)
          if (session.getCurrent() && snapshot?.status === 'ready' && snapshot.openid === openid &&
              snapshot.role === session.role && snapshot.couple?.id === session.coupleId &&
              fields.every(field => snapshot.couple?.profileWriteVersions?.[field] === writeId)) {
            reconciled = true
            return snapshot.couple
          }
        }
        throw new ProfileWriteUnconfirmedError()
      }
    },
    mergeVersion(current: VersionedCouple, response: VersionedCouple, field: string) {
      if (reconciled && latestProfileWrite.get(field) !== order) return false
      const revision = response.profileWriteVersions?.[field]
      if (!revision) return true
      const cached = current.profileWriteVersions?.[field] ?? ''
      const [writer, cachedOrder] = cached.split(':')
      if (cached !== revision && cached !== (baseline?.[field] ?? '') &&
          !(writer === profileWriter && Number(cachedOrder) < order)) return false
      current.profileWriteVersions = { ...current.profileWriteVersions, [field]: revision }
      return true
    },
  }
}

export async function updateStartDate(startDate: string): Promise<Couple> {
  const request = captureProfileWrite()
  const couple = await request.save('updateStartDate', ['startDate'], { startDate })
  const s = request.getCurrent()
  if (s?.couple) {
    const current = { ...s.couple }
    if (request.mergeVersion(current, couple, 'startDate')) {
      s.couple = { ...current, startDate: couple.startDate }
      persistSession()
    }
  }
  return couple
}

export async function updateProfile(input: { nickname?: string; avatarUrl?: string }): Promise<Couple> {
  const request = captureProfileWrite()
  const { nickname, avatarUrl } = input
  const field = request.role === 'A' ? 'memberA' : 'memberB'
  const nicknameKey = `${field}_nickname`
  const avatarKey = `${field}_avatarUrl`
  const fields = [
    ...(nickname === undefined ? [] : [nicknameKey]),
    ...(avatarUrl == null ? [] : [avatarKey]),
  ]
  const couple = await request.save('updateProfile', fields, {
    ...(nickname === undefined ? {} : { nickname }),
    ...(avatarUrl == null ? {} : { avatarUrl }),
  })
  const s = request.getCurrent()
  const member = s?.couple?.[field]
  const updated = couple[field]
  if (s?.couple && member && updated) {
    const current = { ...s.couple }
    const patch = {
      ...(nickname !== undefined && request.mergeVersion(current, couple, nicknameKey) ? { nickname: updated.nickname } : {}),
      ...(avatarUrl != null && request.mergeVersion(current, couple, avatarKey) ? { avatarUrl: updated.avatarUrl } : {}),
    }
    if (Object.keys(patch).length) {
      s.couple = { ...current, [field]: { ...member, ...patch } }
      persistSession()
    }
  }
  return couple
}

export async function uploadAvatar(localPath: string, track?: (release: (published: boolean) => void) => void): Promise<string> {
  const session = requireSession()
  const owner = { openid: session.openid, coupleId: session.coupleId! }
  const ext = fileExt(localPath, 'jpg')
  const cloudPath = `avatars/${owner.coupleId}/${Date.now()}_${Math.random().toString(36).slice(2, 8)}.${ext}`
  const fileID = await uploadOne(localPath, cloudPath)
  if (track) {
    let held = false
    try {
      holdUpload(owner, fileID)
      held = true
    } catch { /* A discarded file can still enter the emergency queue. */ }
    track(published => {
      if (!held && !published) {
        void fallbackUploadCleanup(owner, [fileID])
        return
      }
      try {
        releaseUploads(owner, [fileID], new Set(published ? [fileID] : []))
      } catch {
        if (published) forgetUploadHolds(owner, [fileID])
        else void fallbackUploadCleanup(owner, [fileID])
      }
      if (!published) void retryUploadCleanup()
    })
  }
  return fileID
}

const DEFAULT_PAGE_SIZE = 20

type MomentMarker = Pick<Moment, 'kind' | 'systemKind'>

export function isAutomaticCheckin(moment: MomentMarker | null): boolean {
  return moment?.kind === 'system' && moment.systemKind === 'checkin'
}

export function hideAutomaticCheckins<T extends { items: MomentMarker[]; scannedCount?: number }>(page: T): T {
  const items = page.items.filter(moment => !isAutomaticCheckin(moment))
  if (items.length === page.items.length) return page
  // Offset pagination advances over all server rows, including hidden ones.
  return { ...page, items, scannedCount: page.scannedCount ?? page.items.length }
}

export interface MomentsCursor {
  momentDate: string
  createdAt: number
  id: string
}

export interface MomentsPage<T = Moment> {
  cachedDate?: string
  items: T[]
  scannedCount?: number
  total: number
  totalUnconfirmed?: boolean
  hasMore: boolean
  // Omitted for offset responses, null when cursor pagination reaches the end.
  nextCursor?: MomentsCursor | null
  timelineVersion?: number
  timelineChanged?: boolean
}

export type MomentListFilters = MomentFilters & { mood?: MomentMood; capsuleOnly?: boolean }

export function momentFilterPayload(filters: MomentListFilters = {}): MomentListFilters {
  const { tag, mediaFilter, keyword, locationName, locationKey, year, month, momentDate, authorFilter, mood, capsuleOnly } = filters
  return {
    ...Object.fromEntries(Object.entries({
      tag, mediaFilter, keyword: typeof keyword === 'string' ? keyword.trim() : undefined,
      locationName, locationKey, year, month, momentDate, authorFilter,
    }).filter(([, value]) => Boolean(value))),
    ...(mood !== undefined ? { mood } : {}),
    ...(capsuleOnly !== undefined ? { capsuleOnly } : {}),
  }
}

type MomentsPageOptions = MomentListFilters & {
  limit?: number
  skip?: number
  cursor?: MomentsCursor | null
  recapPreview?: true
  photoAlbum?: true
  timelineListProjection?: true
  reelProjection?: boolean
  knownTotal?: number
  expectedTimelineVersion?: number
  expectedDate?: string
  fresh?: boolean
}

type MomentTextPreview = Pick<Moment, 'id' | 'momentDate' | 'content'> & MomentMarker
type VersionedMomentsPage = MomentsPage & { timelineUnchanged?: boolean }
type MomentPreviewPage<T = MomentTextPreview> = Omit<MomentsPage<T>, 'total'> & { total?: number }
type DayMemoryPreview = MomentTextPreview & Partial<Pick<Moment, 'authorRole'>> &
  Partial<Pick<OnThisDayPage['items'][number], 'hasPhoto' | 'hasLive' | 'hasVideo' | 'coverUrl'>> & { hasVoice?: boolean }
type DayMemoryPage = MomentPreviewPage<DayMemoryPreview> & { matchedDate?: string; timelineUnchanged?: boolean }
type LocationMomentPreview = MomentTextPreview & Partial<Pick<Moment, 'authorRole'>>
type LocationPreviewOptions = { locationKey: string; locationPreview: true; cursor: MomentsCursor | null }

type DayMemoryOptions = {
  dayMemoryDate: string
  dayMemoryCursor?: MomentsCursor
  dayMemoryIncludeVoice?: boolean
  dayMemoryIncludeCover?: true
}

export function listMomentsPage(options: MomentsPageOptions & DayMemoryOptions): Promise<DayMemoryPage>
export function listMomentsPage(options: MomentsPageOptions & LocationPreviewOptions): Promise<MomentPreviewPage<LocationMomentPreview>>
export function listMomentsPage(options?: MomentsPageOptions): Promise<VersionedMomentsPage>
export async function listMomentsPage(options?: MomentsPageOptions & Partial<DayMemoryOptions> & { locationPreview?: true }): Promise<DayMemoryPage> {
  const session = captureCoupleWriteSession?.()
  const filters = momentFilterPayload(options)
  const payload: Record<string, unknown> = {
    ...filters,
    coupleId: coupleId(),
    limit: options?.limit ?? DEFAULT_PAGE_SIZE,
    skip: options?.skip ?? 0,
  }
  if (options?.cursor !== undefined) payload.cursor = options.cursor
  else if (filters.mediaFilter && options?.skip === undefined) payload.cursor = null
  const dayMemoryDate = options?.dayMemoryDate
  if (dayMemoryDate !== undefined) {
    payload.dayMemoryDate = dayMemoryDate
    if (options?.dayMemoryIncludeVoice === true) payload.dayMemoryIncludeVoice = true
    if (options?.dayMemoryIncludeCover === true) payload.dayMemoryIncludeCover = true
  }
  if (options?.dayMemoryCursor) payload.dayMemoryCursor = options.dayMemoryCursor
  if (options?.locationPreview) payload.locationPreview = true
  if (options?.recapPreview === true) payload.recapPreview = true
  if (options?.photoAlbum === true && filters.mediaFilter === 'image') payload.photoAlbum = true
  const action = filters.keyword && dayMemoryDate === undefined ? 'searchMoments' : 'listMoments'
  if (action === 'searchMoments') payload.searchListProjection = true
  else if (!payload.photoAlbum && !payload.recapPreview && !payload.locationPreview && dayMemoryDate === undefined) {
    if (options?.reelProjection === true) payload.reelProjection = true
    if (options?.timelineListProjection) payload.timelineListProjection = true
  }
  if (options?.expectedTimelineVersion !== undefined && (options.cursor !== undefined || dayMemoryDate !== undefined)) {
    payload.expectedTimelineVersion = options.expectedTimelineVersion
    if (options.expectedDate !== undefined) payload.expectedDate = options.expectedDate
  }
  const knownTotal = options?.cursor && (action === 'listMoments' || options.expectedTimelineVersion !== undefined)
    ? options.knownTotal : undefined
  if (knownTotal !== undefined) payload.includeTotal = false
  // Cursor timelines cache their version. Keep the request's day if the reply arrives after midnight.
  const cachedDate = options?.cursor !== undefined && dayMemoryDate === undefined ? todayKey() : undefined
  const response = await callOurs<DayMemoryPage | Moment[]>(action, payload, {
    fresh: options?.fresh, ...(cachedDate ? { readDate: cachedDate } : {}),
  }).catch(error => {
    if (error?.message !== '地点无效' || !filters.locationKey?.startsWith('name:') || dayMemoryDate !== undefined) throw error
    return readLegacyNamedPlacePage(filters, options)
  })
  if ((!session || session.getCurrent()) && (Array.isArray(response) || !response.timelineChanged)) {
    seedTimelineOriginalUrls(Array.isArray(response) ? response : response.items)
  }
  if (Array.isArray(response)) {
    const items = response.filter(moment => !isAutomaticCheckin(moment))
    return { items, total: items.length, hasMore: false, ...(cachedDate ? { cachedDate } : {}) }
  }
  // Some older change notices contain only the new version, without rows.
  const data = response.timelineChanged || response.timelineUnchanged ? response :
    cachedDate ? { ...hideAutomaticCheckins(response), cachedDate } : hideAutomaticCheckins(response)
  if (options?.locationPreview || (dayMemoryDate !== undefined && data.matchedDate === dayMemoryDate)) return data
  const total = data.total ?? knownTotal
  return total === undefined && !('timelineUnchanged' in data)
    ? { ...data, total: 0, totalUnconfirmed: true }
    : { ...data, total: total ?? 0 }
}

function seedTimelineOriginalUrls(items?: readonly (Moment | DayMemoryPreview)[]) {
  const entries: Array<{ fileID: string; url: string }> = []
  for (const item of items ?? []) {
    if (!('images' in item)) continue
    const files = item.images?.length ? item.images : item.livePhotos?.some(photo => photo.cover)
      ? item.livePhotos.map(photo => photo.cover) : [item.videoCover]
    const sources = files.filter(Boolean).slice(0, 9)
    const urls = item.previewImages
    // The current list projection preserves the media order. A legacy coverUrl alone cannot
    // identify the signed file, and a missing signature can shorten the projected array.
    if (!urls || sources.length !== urls.length) continue
    sources.forEach((fileID, index) => {
      const url = urls[index]
      if (fileID?.startsWith('cloud://') && url?.startsWith('https://') &&
          !item.imagePreviews?.some(preview => preview.image === fileID && preview.fileID !== fileID) &&
          !item.storedPreviewURLs?.includes(url) && !item.previewOriginals?.[url]) entries.push({ fileID, url })
    })
  }
  if (entries.length) seedCachedUrls?.(entries)
}

async function readLegacyNamedPlacePage(filters: MomentListFilters, options?: MomentsPageOptions): Promise<DayMemoryPage> {
  const session = captureCoupleWriteSession()
  const role = getSession()?.role
  const { year, month, momentDate, authorFilter, locationKey, ...rest } = filters
  const name = locationKey!.slice(5)
  const items: Moment[] = []
  const offset = options?.skip ?? 0
  const limit = options?.limit ?? DEFAULT_PAGE_SIZE
  let total = 0
  // Older clouds reject name: keys and can ignore exact dates or authors. Apply those constraints before paging.
  for (let skip = 0; ;) {
    if (!session.getCurrent()) throw new Error('回忆空间已切换')
    const page = await listMomentsPage({ ...rest, year: momentDate ? Number(momentDate.slice(0, 4)) : year,
      month: momentDate ? Number(momentDate.slice(5, 7)) : month, limit: 50, skip, fresh: options?.fresh })
    if (!session.getCurrent()) throw new Error('回忆空间已切换')
    for (const item of page.items) {
      if (item.location?.name?.trim() !== name || mapLocationKey(item.location) ||
          (momentDate && item.momentDate !== momentDate) ||
          (authorFilter && (item.authorRole === role) !== (authorFilter === 'me'))) continue
      if (total >= offset && items.length < limit) items.push(item)
      total++
    }
    if (!page.hasMore) break
    const scanned = page.scannedCount ?? page.items.length
    if (!scanned) throw new Error('未能确认该地点的回忆')
    skip += scanned
  }
  return { items, total, hasMore: offset + items.length < total }
}

export interface OnThisDayPage {
  date: string
  historyMonthDay?: string
  timelineVersion: number
  nextCursor: MomentsCursor | null
  changed?: boolean
  items: Array<MomentMarker & {
    id: string
    momentDate: string
    content: string
    authorRole?: Moment['authorRole']
    coverUrl: string
    coverOriginal?: string
    hasPhoto: boolean
    hasLive: boolean
    hasVideo: boolean
    hasVoice?: true
    hasVideoCover: boolean
  }>
}

export async function getOnThisDayMoments(date = todayKey(), cursor?: MomentsCursor, expectedTimelineVersion?: number): Promise<OnThisDayPage | Moment[]> {
  const data = await callOurs<OnThisDayPage | Moment[]>('getOnThisDay', {
    coupleId: coupleId(), historyPreview: true, date,
    ...(cursor ? { cursor, expectedTimelineVersion } : {}),
  })
  return Array.isArray(data) ? data.filter(moment => !isAutomaticCheckin(moment)) : hideAutomaticCheckins(data)
}

export async function getOldestRecapYear(): Promise<number | null> {
  const { oldestYear } = await callOurs<{ oldestYear: number | null }>('getMomentsStats', {
    coupleId: coupleId(), recapOldestYear: true,
  })
  return oldestYear
}

export interface RecapCandidates {
  version: number
  month: string
  pairs: Array<[date: string, idA: string, idB: string]>
}

export type RecapPairing = Pick<MomentsStats, 'year' | 'month' | 'sameDay' | 'sameDayStatus'> & { recapCandidatesChanged?: boolean }
type RecapMonthStats = MomentsStats & RecapPairing & { recapCandidates?: RecapCandidates }

export function getMomentsStats(year: number, month: number, recapSameDay: true, candidates: RecapCandidates): Promise<RecapPairing>
export function getMomentsStats(year: number, month?: number, recapSameDay?: boolean, prepareCandidates?: boolean): Promise<RecapMonthStats>
export function getMomentsStats(year: number, month?: number, recapSameDay = false, pairing?: boolean | RecapCandidates): Promise<RecapMonthStats | RecapPairing> {
  return callOurs<RecapMonthStats | RecapPairing>('getMomentsStats', {
    coupleId: coupleId(),
    year,
    ...(month !== undefined ? { month } : {}),
    ...(month && (!pairing || pairing === true) ? { recapPlaces: true } : {}),
    ...(recapSameDay ? { recapSameDay: true } : {}),
    ...(pairing === true ? { recapPrepareSameDay: true } : {}),
    ...(pairing && pairing !== true ? { recapCandidates: pairing } : {}),
  })
}

export type MomentCollections = {
  tags: MomentCollectionTag[]
  places: MomentCollectionPlace[]
  timelineVersion?: number
}

type MomentCollectionsResponse = MomentCollections | { timelineUnchanged: true; timelineVersion: number }

export async function listMomentCollections(expectedTimelineVersion?: number, expectedDate?: string): Promise<MomentCollectionsResponse> {
  return callOurs<MomentCollectionsResponse>('listMomentCollections', {
    coupleId: coupleId(), versioned: true, placeAliases: true, coverSources: true,
    ...(expectedTimelineVersion === undefined ? {} : { expectedTimelineVersion }),
    ...(expectedTimelineVersion !== undefined && expectedDate !== undefined ? { expectedDate } : {}),
  }, { fresh: true })
}

export async function getMomentsBriefStats(totalOnly: true): Promise<Pick<MomentsBriefStats, 'total'> & { timelineVersion?: number }>
export async function getMomentsBriefStats(): Promise<MomentsBriefStats>
export async function getMomentsBriefStats(totalOnly?: true): Promise<Pick<MomentsBriefStats, 'total'>> {
  return callOurs('getMomentsBriefStats', { coupleId: coupleId(), ...(totalOnly ? { totalOnly } : {}) })
}

export interface RecentMomentPreview extends MomentMarker {
  id: string
  createdAt: number
  momentDate?: string
  sortAt?: number
  time?: number
  homeBackfill?: boolean
  authorRole: Moment['authorRole']
  content: string
  tag?: MomentTag
  locationName?: string
  locationKey?: string
  imageCount: number
  livePhotoCount: number
  hasVideo: boolean
  hasVoice: boolean
  coverSource: string
  coverFileID?: string
  coverOriginalSource?: string
  capsuleLocked?: boolean
  capsuleUnlocked?: boolean
  capsuleDaysLeft?: number
  unlockDate?: string | null
  mood?: MomentMood
}

type RecentPreviewWireItem = Omit<RecentMomentPreview, 'homeBackfill'> & { homeBackfill?: unknown }
type RecentPreviewLegacyMoment = Moment & { time?: number }

type RecentPreviewResponse = {
  items: (RecentPreviewWireItem | RecentPreviewLegacyMoment)[]
  total?: unknown
  recentPreviewOrder?: unknown
  remaining?: unknown
  latestOccurrence?: { id?: unknown; momentDate?: unknown }
} | RecentPreviewLegacyMoment[]

export async function listMomentsRecent(limit = 3): Promise<RecentMomentPreview[]> {
  return (await readRecentPreviews(limit)).items
}

export async function listRandomOldMoments(today: string, limit = 3, excludeIds?: string[]): Promise<RecentMomentPreview[] & { remaining?: number }> {
  const session = captureCoupleWriteSession()
  try {
    const data = await callOurs<RecentPreviewResponse | null>('listMoments', {
      coupleId: session.coupleId, randomOldPreview: true, today, limit, ...(excludeIds ? { excludeIds } : {}),
    })
    // Ordinary pages include pagination metadata when an older cloud ignores randomOldPreview.
    const items = Array.isArray(data) ? data : data && !('hasMore' in data) ? data.items : undefined
    const remaining = data && !Array.isArray(data) ? data.remaining : undefined
    const hasRemaining = typeof remaining === 'number' && Number.isInteger(remaining) && remaining >= 0
    const validEmpty = data && !Array.isArray(data) && typeof data.total === 'number'
    if (session.getCurrent() && Array.isArray(items) && (items.length || validEmpty) && items.every(item =>
      item && typeof item.id === 'string' && item.id && typeof item.momentDate === 'string' &&
      /^\d{4}-\d{2}-\d{2}$/.test(item.momentDate) && item.momentDate >= '1970-01-01' && item.momentDate < today && !isAutomaticCheckin(item))) {
      const previews = items.slice(0, limit).map(item => toRecentPreview(item))
      return hasRemaining ? Object.assign(previews, { remaining }) : previews
    }
  } catch {
    // Older cloud versions can reject this mode or return ordinary timeline rows.
  }
  if (!session.getCurrent()) throw new Error('回忆空间已切换')
  return listMomentsRecent(8)
}

export function listHomeRecentMoments(limit = 5) {
  return readRecentPreviews(limit, 'published', true)
}

async function readRecentPreviews(limit: number, recentPreviewOrder?: 'published', skipLatestOccurrence = false) {
  const session = captureCoupleWriteSession?.()
  const data = await callOurs<RecentPreviewResponse>('listMoments', {
    coupleId: coupleId(), limit, skip: 0, recentPreview: true,
    ...(recentPreviewOrder ? { recentPreviewOrder } : {}),
    ...(skipLatestOccurrence ? { skipLatestOccurrence: true } : {}),
  })
  const order = !Array.isArray(data) && data.recentPreviewOrder === 'published' ? 'published' as const : 'occurred' as const
  // Older cloud functions ignore the order request and can return ordinary moment records.
  const rows = (Array.isArray(data) ? data : data.items).filter(moment => !isAutomaticCheckin(moment))
  if (recentPreviewOrder && (!session || session.getCurrent())) {
    seedTimelineOriginalUrls(rows.filter((row): row is RecentPreviewLegacyMoment => !('coverSource' in row)))
    const entries = rows.flatMap(row => 'coverSource' in row && row.coverFileID?.startsWith('cloud://') &&
      row.coverSource.startsWith('https://') && (!row.coverOriginalSource || row.coverOriginalSource === row.coverFileID)
      ? [{ fileID: row.coverFileID, url: row.coverSource }] : [])
    if (entries.length) seedCachedUrls?.(entries)
  }
  const items = rows.map(moment => toRecentPreview(moment, recentPreviewOrder))
  const occurrence = recentPreviewOrder && order === 'published' && !Array.isArray(data) ? data.latestOccurrence : undefined
  const latestOccurrence = typeof occurrence?.id === 'string' && occurrence.id && typeof occurrence.momentDate === 'string'
    ? { id: occurrence.id, momentDate: occurrence.momentDate } : undefined
  return { items, order, latestOccurrence }
}

function toRecentPreview(moment: RecentPreviewWireItem | RecentPreviewLegacyMoment, recentPreviewOrder?: 'published'): RecentMomentPreview {
  if ('coverSource' in moment) {
    const { homeBackfill, ...preview } = moment
    return recentPreviewOrder && typeof homeBackfill === 'boolean' ? { ...preview, homeBackfill } : preview
  }
  const locationName = typeof moment.location?.name === 'string' ? moment.location.name.trim() : ''
  const firstImage = moment.images?.[0]
  const rawCover = moment.imagePreviews?.find(preview => preview.image === firstImage)?.fileID ||
    firstImage || moment.livePhotos?.[0]?.cover || moment.videoCover || ''
  return {
    id: moment.id, createdAt: moment.createdAt, momentDate: moment.momentDate, authorRole: moment.authorRole,
    ...(recentPreviewOrder && moment.sortAt !== undefined ? { sortAt: moment.sortAt } : {}),
    ...(recentPreviewOrder && moment.time !== undefined ? { time: moment.time } : {}),
    ...(recentPreviewOrder && moment.tag ? { tag: moment.tag } : {}),
    ...(locationName ? { locationName } : {}),
    ...(moment.capsuleLocked !== undefined ? { capsuleLocked: moment.capsuleLocked } : {}),
    ...(moment.capsuleUnlocked !== undefined ? { capsuleUnlocked: moment.capsuleUnlocked } : {}),
    ...(moment.capsuleDaysLeft !== undefined ? { capsuleDaysLeft: moment.capsuleDaysLeft } : {}),
    ...(moment.unlockDate !== undefined ? { unlockDate: moment.unlockDate } : {}),
    ...(moment.mood !== undefined ? { mood: moment.mood } : {}),
    content: truncateText(moment.content || '', 40),
    imageCount: moment.images?.length || 0,
    livePhotoCount: moment.livePhotos?.length || 0,
    hasVideo: Boolean(moment.videos?.length),
    hasVoice: Boolean(moment.voices?.length),
    coverSource: moment.coverUrl || rawCover,
    ...(rawCover.startsWith('cloud://') ? { coverFileID: rawCover } : {}),
    ...(firstImage && firstImage !== rawCover ? { coverOriginalSource: firstImage } : {}),
  }
}

export async function getMoment(id: string, options?: { fresh?: boolean }): Promise<(Moment & { editVersions?: MomentEditVersions }) | null> {
  const moment = await callOurs<(Moment & { editVersions?: MomentEditVersions }) | null>('getMoment', {
    coupleId: coupleId(), momentId: id,
  }, options)
  return isAutomaticCheckin(moment) ? null : moment
}

export async function resolveCloudUrl(fileID: string): Promise<string> {
  const url = await resolveCachedCloudUrl(fileID)
  if (!url && fileID.startsWith('cloud://')) throw new Error('媒体加载失败')
  return url
}

export function getAnniversaryScope(): string {
  const session = getSession()
  return session?.status === 'ready' && session.openid && session.coupleId
    ? JSON.stringify([session.openid, session.coupleId]) : ''
}

export function isAnniversaryDate(date: unknown): date is string {
  if (typeof date !== 'string' || !/^[1-9]\d{3}-\d{2}-\d{2}$/.test(date)) return false
  const epoch = Date.parse(`${date}T00:00:00Z`)
  return Number.isFinite(epoch) && new Date(epoch).toISOString().slice(0, 10) === date
}

export async function getNextAnniversary({ fresh = false }: { fresh?: boolean } = {}): Promise<AnniversaryNext | null> {
  const next = await callOurs<AnniversaryNext | null>('getNextAnniversary', { coupleId: coupleId() }, { fresh })
  return next && isAnniversaryDate(next.date) && Number.isFinite(next.daysLeft) && next.daysLeft >= 0 ? next : null
}

function isUnsupportedAction(error: unknown, action: string): boolean {
  if (!(error instanceof Error)) return false
  const message = error.message.trim()
  return message === `未知 action: ${action}` || message === '未知操作' || message === `未知操作: ${action}` || message === `未知操作：${action}`
}

async function readOptionalFeature<T extends object>(
  action: string, payload: Record<string, unknown>, fallback: T, options?: { fresh?: boolean },
): Promise<T & { supported?: boolean }> {
  try {
    const result = await callOurs<T>(action, payload, options)
    return action === 'listWishes' ? { ...result, supported: true } : result
  } catch (error) {
    if (isUnsupportedAction(error, action)) return action === 'listWishes' ? { ...fallback, supported: false } : fallback
    throw error
  }
}

export async function writeWish<T>(action: string, input: Record<string, unknown>): Promise<T> {
  try {
    const result = await callOurs<T>(action, { ...input, coupleId: coupleId() })
    wishWriteSeq++
    wishCountsCache = undefined
    return result
  } catch (error) {
    if (isUnsupportedAction(error, action)) throw new Error('当前云端暂不支持修改心愿')
    throw error
  }
}

export async function getLatestNote(options?: { fresh?: boolean }): Promise<LatestNoteSummary> {
  return readOptionalFeature('getLatestNote', { coupleId: coupleId() }, { unread: null, latest: null, unreadCount: 0 }, options)
}

export async function listNotes(): Promise<LoveNote[]> {
  const space = coupleId()
  const raw = await readOptionalFeature<LoveNote[]>('listNotes', { coupleId: space }, [])
  return Array.isArray(raw) ? raw.map(note => note.coupleId == null ? { ...note, coupleId: space } : note) : []
}

export async function sendNote(content: string, requestId?: string): Promise<LoveNote> {
  const space = coupleId()
  const note = await callOurs<LoveNote>('sendNote', {
    coupleId: space, content, ...(requestId !== undefined ? { requestId } : {}),
  })
  return note.coupleId == null ? { ...note, coupleId: space } : note
}

export async function markNoteRead(noteId: string): Promise<void> {
  await callOurs('markNoteRead', { coupleId: coupleId(), noteId })
}

let wishWriteSeq = 0
let wishCountsCache: { scope: string; version: number; counts: WishListResponse['counts'] } | undefined

export function peekWishCounts(): WishListResponse['counts'] | undefined {
  const scope = getAnniversaryScope()
  if (!scope || wishCountsCache?.scope !== scope) return undefined
  const session = getSession()
  const remoteVersion = session?.wishVersion ?? session?.couple?.wishVersion
  if (typeof remoteVersion === 'number' && Number.isSafeInteger(remoteVersion) && remoteVersion > wishCountsCache.version) {
    wishCountsCache = undefined
    return undefined
  }
  return wishCountsCache.counts
}

export async function listWishes(options?: { fresh?: boolean; openOnly?: boolean }): Promise<WishListResponse & { supported?: boolean }> {
  const scope = captureCoupleWriteSession()
  const writeSeq = wishWriteSeq
  const openOnly = options?.openOnly === true
  const result = await readOptionalFeature<Omit<WishListResponse, 'items'> & { items: Array<WishItem & { coverFileID?: string }> }>(
    'listWishes',
    { coupleId: scope.coupleId, ...(openOnly ? { openOnly: true } : {}) },
    { items: [], version: 0, counts: { total: 0, open: 0, done: 0 } },
    options,
  )
  if (result.supported !== false && scope.getCurrent()) {
    const key = getAnniversaryScope()
    if (key && writeSeq === wishWriteSeq && (wishCountsCache?.scope !== key || result.version >= wishCountsCache.version)) {
      wishCountsCache = { scope: key, version: result.version, counts: result.counts }
    }
    const entries = result.items.flatMap(({ coverFileID, coverUrl }) =>
      coverFileID?.startsWith('cloud://') && coverUrl && /^https:\/\//i.test(coverUrl) ? [{ fileID: coverFileID, url: coverUrl }] : [],
    )
    if (entries.length) seedCachedUrls?.(entries)
  }
  return openOnly ? { ...result, items: result.items.filter(item => !item.fulfilled) } : result
}

export type WishWriteResult = { item: WishItem; version: number }

export function fulfillWish(input: {
  wishId: string; fulfilled?: boolean; momentId?: string | null; fulfilledDate?: string | null; version: number
}): Promise<WishWriteResult & { applied?: boolean }> {
  return writeWish('fulfillWish', input)
}

export async function getCapsuleSummary(options?: { fresh?: boolean }): Promise<CapsuleSummary> {
  return readOptionalFeature('getCapsuleSummary', { coupleId: coupleId() }, { lockedCount: 0, nextLocked: null, unlockedToday: [] }, options)
}

export async function getYearHeatmap(year?: number, options?: { fresh?: boolean }): Promise<YearHeatmap> {
  return readOptionalFeature('getYearHeatmap', { coupleId: coupleId(), ...(year !== undefined ? { year } : {}) }, {
    year: year ?? Number(todayKey().slice(0, 4)), totalMoments: 0, activeDays: 0, longestStreak: 0, days: [],
  }, options)
}

export async function listComments(momentId: string): Promise<MomentComment[]> {
  return callOurs<MomentComment[]>('listComments', { coupleId: coupleId(), momentId })
}

type MomentInteraction = Pick<Moment, 'id' | 'likedByMe' | 'likeCount' | 'likesUnknown' | 'commentCount'>

export async function getMomentInteractions(ids: string[]): Promise<MomentInteraction[]> {
  const session = requireSession()
  try {
    return await callOurs<MomentInteraction[]>('getMomentInteractions', { coupleId: session.coupleId, ids })
  } catch (err) {
    if (getSession() !== session || !(err instanceof Error) || !('business' in err) || !err.business ||
        err.message !== '未知 action: getMomentInteractions') throw err
    return Promise.all(ids.map(async id => {
      const [likes, comments] = await Promise.allSettled([getMomentLikes(id), listComments(id)])
      return {
        id,
        ...(likes.status === 'fulfilled' ? {
          likedByMe: session.role === 'A' ? likes.value.likedByA : likes.value.likedByB, likeCount: likes.value.count,
        } : { likesUnknown: true }),
        commentCount: comments.status === 'fulfilled' ? comments.value.length : null,
      }
    }))
  }
}

export async function getMomentLikes(momentId: string): Promise<MomentLikes> {
  return callOurs<MomentLikes>('getMomentLikes', { coupleId: coupleId(), momentId })
}

export async function setMomentLike(momentId: string, liked: boolean): Promise<MomentLikeReceipt> {
  return callOurs<MomentLikeReceipt>('setMomentLike', { coupleId: coupleId(), momentId, liked })
}

export function mapLocationKey(location: MomentLocation | null | undefined): string {
  const rawCoordinates: unknown[] = [location?.latitude, location?.longitude]
  if (!rawCoordinates.every(value => typeof value === 'number' || (typeof value === 'string' && value.trim()))) return ''
  const [latitude, longitude] = rawCoordinates.map(Number)
  if (!Number.isFinite(latitude) || !Number.isFinite(longitude) || Math.abs(latitude) > 90 || Math.abs(longitude) > 180) return ''
  return `${latitude.toFixed(4)},${longitude.toFixed(4)}`
}

export async function readLegacyMonthLocatedMoments(month: string, spaceId: string): Promise<Moment[]> {
  const session = captureCoupleWriteSession()
  const [year, monthNumber] = month.split('-').map(Number)
  const memories = new Map<string, Moment>()
  for (let skip = 0; ;) {
    if (!session.getCurrent() || coupleId() !== spaceId) throw new Error('足迹空间已切换')
    const page = await listMomentsPage({ year, month: monthNumber, limit: 50, skip, fresh: true })
    if (!session.getCurrent()) throw new Error('足迹空间已切换')
    for (const moment of page.items) {
      if (moment.kind !== 'system' && moment.momentDate?.startsWith(`${month}-`) &&
          (mapLocationKey(moment.location) || moment.location?.name?.trim())) {
        memories.set(moment.id, moment)
      }
    }
    if (!page.hasMore) break
    const scanned = page.scannedCount ?? page.items.length
    if (!scanned) throw new Error('未能确认该月足迹')
    skip += scanned
  }
  return [...memories.values()]
}

export async function readLegacyRecapPlaces(month: string) {
  const moments = await readLegacyMonthLocatedMoments(month, coupleId())
  const mapped = new Set<string>()
  const historical = new Map<string, MomentCollectionPlace>()
  for (const { location } of moments) {
    const id = mapLocationKey(location)
    if (id) mapped.add(id)
    else {
      const name = location?.name?.trim()
      if (!name) continue
      const key = `name:${name}`
      const place = historical.get(key)
      if (place) place.count++
      else historical.set(key, { key, name, count: 1 })
    }
  }
  return { mappedPlaceCount: mapped.size, historicalPlaces: [...historical.values()] }
}
