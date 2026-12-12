// services/store.ts — v0.1 云开发数据层

import { callOurs } from './cloud-api'
import { fileExt, uploadOne } from './media-upload'
import { holdUpload, releaseUploads, forgetUploadHolds, retryUploadCleanup, fallbackUploadCleanup } from './upload-cleanup'
import { invalidateCachedUrl, peekCachedUrl, resolveCloudUrl as resolveCachedCloudUrl, seedCachedUrls } from '../utils/cloud-url-cache'
import { truncateText } from '../utils/truncate-text'
import {
  coupleId,
  getSession,
  requireSession,
  bootstrapSession,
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
  type CommentStampId,
  MomentLikes,
  MomentLikeReceipt,
  MapPlace,
  MapCityStat,
  MomentsStats,
  MomentCollectionTag,
  MomentCollectionPlace,
  MomentNeighbors,
  MomentNeighborPositionHint,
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

export function getCouple(): Couple | null {
  return getSession()?.couple ?? null
}

export async function refreshCouple(): Promise<Couple | null> {
  const s = await bootstrapSession()
  return s.couple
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

export interface PartnerInvite {
  token: string
  expiresAt: number
}

export interface PartnerInviteRequest {
  requestId: string
  token: string
  baseline: string
}

export function getPartnerInviteBaseline(): Promise<{ status: 'ready'; baseline: string } | { status: 'joined' }> {
  return callOurs('getPartnerInviteBaseline', { coupleId: coupleId() })
}

export type PartnerInviteResult =
  | { status: 'created'; expiresAt: number }
  | { status: 'joined' | 'superseded' | 'expired' | 'rejected' }

export function createPartnerInvite(request: PartnerInviteRequest): Promise<PartnerInviteResult> {
  return callOurs('createPartnerInviteOnce', {
    ...request, coupleId: coupleId(), ownerOpenid: requireSession().openid,
  })
}

export class PartnerInviteValidationUnavailableError extends Error {}

export async function validatePartnerInvite(token: string): Promise<{ status: 'valid' | 'invalid' | 'joined' }> {
  try {
    return await callOurs('validatePartnerInvite', { coupleId: coupleId(), token })
  } catch (err) {
    if (err instanceof Error && 'business' in err && err.business === true &&
        err.message === '未知 action: validatePartnerInvite') {
      throw new PartnerInviteValidationUnavailableError(err.message)
    }
    throw err
  }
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

function isAutomaticCheckin(moment: MomentMarker | null): boolean {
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

type MomentListFilters = MomentFilters & { mood?: MomentMood; capsuleOnly?: boolean }

function momentFilterPayload(filters: MomentListFilters = {}): MomentListFilters {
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
  else if (options?.timelineListProjection && !payload.photoAlbum && !payload.recapPreview &&
    !payload.locationPreview && dayMemoryDate === undefined) payload.timelineListProjection = true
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

export async function getMomentNeighbors(
  momentId: string,
  filters?: MomentListFilters | MomentTag,
  positionHint?: MomentNeighborPositionHint,
  options?: { fresh?: boolean },
): Promise<MomentNeighbors> {
  return callOurs<MomentNeighbors>('getMomentNeighbors', {
    ...momentFilterPayload(typeof filters === 'string' ? { tag: filters } : filters),
    coupleId: coupleId(),
    momentId,
    versioned: true,
    ...(positionHint ? { positionHint } : {}),
  }, options)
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
  return readRecentPreviews(limit, 'published')
}

async function readRecentPreviews(limit: number, recentPreviewOrder?: 'published') {
  const session = captureCoupleWriteSession?.()
  const data = await callOurs<RecentPreviewResponse>('listMoments', {
    coupleId: coupleId(), limit, skip: 0, recentPreview: true,
    ...(recentPreviewOrder ? { recentPreviewOrder } : {}),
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

export interface MomentDetailSnapshot {
  moment: (Moment & { editVersions?: MomentEditVersions }) | null
  comments?: Awaited<ReturnType<typeof listCommentsPage>> | null
  likes?: MomentLikes | null
  neighbors?: MomentNeighbors | null
  signedMediaUrls?: Record<string, string>
}

// undefined means the deployed cloud predates the aggregate action.
export async function getMomentDetail(momentId: string, options?: {
  fresh?: boolean
  filters?: MomentFilters | MomentTag
  positionHint?: MomentNeighborPositionHint
  commentLimit?: number | false
  includeLikes?: boolean
  includeNeighbors?: boolean
}): Promise<MomentDetailSnapshot | undefined> {
  const session = captureCoupleWriteSession?.()
  const { fresh, filters, ...fields } = options ?? {}
  try {
    const detail = await callOurs<MomentDetailSnapshot>('getMomentDetail', {
      coupleId: coupleId(), momentId, ...fields,
      filters: momentFilterPayload(typeof filters === 'string' ? { tag: filters } : filters),
    }, { fresh })
    if (!detail || !('moment' in detail)) throw new Error('回忆详情回包无效')
    if (isAutomaticCheckin(detail.moment)) return { moment: null }
    if ((!session || session.getCurrent()) && detail.signedMediaUrls) {
      seedCachedUrls?.(Object.entries(detail.signedMediaUrls).map(([fileID, url]) => ({ fileID, url })))
    }
    return detail
  } catch (error) {
    if (error instanceof Error && 'business' in error && error.business === true &&
        error.message === '未知 action: getMomentDetail') return undefined
    throw error
  }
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

async function readOptionalFeature<T>(
  action: string, payload: Record<string, unknown>, fallback: T, options?: { fresh?: boolean },
): Promise<T> {
  try {
    return await callOurs<T>(action, payload, options)
  } catch (error) {
    if (isUnsupportedAction(error, action)) return fallback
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
  return scope && wishCountsCache?.scope === scope ? wishCountsCache.counts : undefined
}

export async function listWishes(options?: { fresh?: boolean }): Promise<WishListResponse> {
  const scope = captureCoupleWriteSession()
  const writeSeq = wishWriteSeq
  const result = await readOptionalFeature<Omit<WishListResponse, 'items'> & { items: Array<WishItem & { coverFileID?: string }> }>(
    'listWishes', { coupleId: scope.coupleId }, { items: [], version: 0, counts: { total: 0, open: 0, done: 0 } }, options,
  )
  if (scope.getCurrent()) {
    const key = getAnniversaryScope()
    if (key && writeSeq === wishWriteSeq && (wishCountsCache?.scope !== key || result.version >= wishCountsCache.version)) {
      wishCountsCache = { scope: key, version: result.version, counts: result.counts }
    }
    const entries = result.items.flatMap(({ coverFileID, coverUrl }) =>
      coverFileID?.startsWith('cloud://') && coverUrl && /^https:\/\//i.test(coverUrl) ? [{ fileID: coverFileID, url: coverUrl }] : [],
    )
    if (entries.length) seedCachedUrls?.(entries)
  }
  return result
}

export type WishWriteResult = { item: WishItem; version: number }

export function fulfillWish(input: {
  wishId: string; fulfilled?: boolean; momentId?: string | null; fulfilledDate?: string | null; version: number
}): Promise<WishWriteResult> {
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

export interface CommentCursor {
  createdAt: number
  id: string
}

export async function listCommentsPage(momentId: string, cursor: CommentCursor | null, { legacyAppend = false } = {}) {
  const scope = { coupleId: coupleId(), momentId }
  try {
    return await callOurs<{ items: MomentComment[]; nextCursor: CommentCursor | null }>(
      'listCommentsPage', { ...scope, cursor },
    )
  } catch (err) {
    if ((cursor !== null && !legacyAppend) || !(err instanceof Error) || !('business' in err) || err.business !== true ||
        err.message !== '未知 action: listCommentsPage') throw err

    const items = await callOurs<MomentComment[]>('listComments', scope)
    return { items: cursor ? items.filter(comment => comment.createdAt > cursor.createdAt ||
      (comment.createdAt === cursor.createdAt && comment.id > cursor.id)) : items, nextCursor: null }
  }
}

// null 表示旧云明确不支持末页读；网络、权限等失败不回退。
export async function listLatestComments(momentId: string, cursor: CommentCursor) {
  try {
    const page = await callOurs<{ items: MomentComment[]; hasGap: boolean }>(
      'listLatestComments', { coupleId: coupleId(), momentId, cursor },
    )
    if (!Array.isArray(page?.items) || typeof page.hasGap !== 'boolean' || (page.hasGap && !page.items.length)) {
      throw new Error('最新留言回包无效')
    }
    return page
  } catch (err) {
    if (err instanceof Error && 'business' in err && err.business === true &&
        err.message === '未知 action: listLatestComments') return null
    throw err
  }
}

export async function getCommentDeleteStatus(momentId: string, commentId: string) {
  const scope = { coupleId: coupleId(), momentId, commentId }
  try {
    const result = await callOurs<{ status: 'deleted' } | { status: 'present'; comment: MomentComment }>(
      'getCommentDeleteStatus', scope, { fresh: true },
    )
    if (result?.status === 'deleted' || (result?.status === 'present' && result.comment?.id === commentId &&
        result.comment.momentId === momentId && result.comment.coupleId === scope.coupleId &&
        typeof result.comment.content === 'string' && Number.isFinite(result.comment.createdAt))) return result
    throw new Error('留言删除状态回包无效')
  } catch (err) {
    if (err instanceof Error && 'business' in err && err.business === true &&
        err.message === '未知 action: getCommentDeleteStatus') return null
    throw err
  }
}

export function commentDraftKey(momentId: string): string {
  const { openid, coupleId } = requireSession()
  return `OURS_COMMENT_DRAFT_V1:${JSON.stringify([openid, coupleId, momentId])}`
}

export async function addComment(momentId: string, content: string, requestId: string, replyToCommentId?: string,
  stampId?: CommentStampId,
): Promise<MomentComment> {
  const comment = await callOurs<MomentComment>('addCommentOnce', {
    coupleId: coupleId(), momentId, content, requestId, ...(replyToCommentId ? { replyToCommentId } : {}),
    ...(stampId ? { stampId } : {}),
  })
  if (typeof comment?.id !== 'string' || !comment.id) throw new Error('评论发送结果未确认，请重试')
  return comment
}

export async function deleteComment(commentId: string): Promise<void> {
  await callOurs('deleteComment', { coupleId: coupleId(), commentId })
}

export type MomentInteraction = Pick<Moment, 'id' | 'likedByMe' | 'likeCount' | 'likesUnknown' | 'commentCount'>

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

export function summarizeMapContent(value: string, limit: number): string {
  return truncateText(value.trim(), limit, '…')
}

function withMapPlaceStory(place: MapPlace, latest: Moment): MapPlace {
  const fileID = place.latestMomentCoverFileID ?? (
    latest.images?.[0] || latest.livePhotos?.[0]?.cover || latest.videoCover ||
      [latest.coverUrl, latest.previewImages?.[0]].find(cover => cover?.startsWith('cloud://')) || ''
  )
  return {
    ...place,
    latestMomentId: latest.id,
    latestMomentDate: place.latestMomentDate || latest.momentDate || '',
    latestMomentContent: place.latestMomentContent || summarizeMapContent(latest.content || '', 56),
    latestMomentCover: place.latestMomentCover || latest.coverUrl || latest.previewImages?.[0] || undefined,
    latestMomentCoverFileID: fileID,
    latestMomentHasVideo: place.latestMomentHasVideo ?? (latest.videos?.length ?? 0) > 0,
  }
}

// 旧云函数可能忽略地点参数，保留原有的有限分页回退。
async function findMapPlaceStories(
  placeIds: Set<string>, spaceId: string,
  { fresh = false, isCurrent = () => true }: { fresh?: boolean; isCurrent?: () => boolean } = {},
): Promise<Map<string, Moment>> {
  const latestByLocation = new Map<string, Moment>()
  let skip = 0
  for (let page = 0; page < 10 && isCurrent() && getSession()?.coupleId === spaceId; page++) {
    const result = await listMomentsPage({ limit: 50, skip, fresh })
    for (const moment of result.items) {
      const key = mapLocationKey(moment.location)
      if (moment.kind !== 'system' && placeIds.has(key) && !latestByLocation.has(key)) latestByLocation.set(key, moment)
    }
    const scannedCount = result.scannedCount ?? result.items.length
    if (latestByLocation.size === placeIds.size || !result.hasMore || !scannedCount) break
    skip += scannedCount
  }
  return latestByLocation
}

/** 按需补齐足迹页选中的旧版地点故事，云封面交由页面单独解析。 */
export async function getMapPlaceStory(place: MapPlace, isCurrent = () => true): Promise<MapPlace> {
  if (place.latestMomentId) {
    const latest = await getMoment(place.latestMomentId)
    return latest?.id === place.latestMomentId && mapLocationKey(latest.location) === place.id
      ? withMapPlaceStory(place, latest)
      : place
  }

  const spaceId = coupleId()
  let latest: Moment | undefined
  try {
    // 页面按足迹快照和地点复用补查，云调用层不能合并不同快照的读取。
    const { items } = await listMomentsPage({ limit: 1, locationKey: place.id, fresh: true })
    latest = items.find(moment => moment.kind !== 'system' && mapLocationKey(moment.location) === place.id)
  } catch {
    // 部分旧云函数可能不支持地点筛选。
  }
  if (!latest) latest = (await findMapPlaceStories(new Set([place.id]), spaceId, { fresh: true, isCurrent })).get(place.id)
  return latest ? withMapPlaceStory(place, latest) : place
}

export function mapPlaceCoverUrl(place: MapPlace): string {
  const cover = place.latestMomentCover || place.latestMomentCoverFileID || ''
  return cover.startsWith('cloud://') ? '' : cover
}

export type MapPlaceCoverRecovery = {
  place: MapPlace
  failedUrls: readonly string[]
  retry: boolean
  pending?: Promise<string>
}

export function rememberMapPlaceCoverFailure(place: MapPlace, url: string, previous?: MapPlaceCoverRecovery): MapPlaceCoverRecovery {
  const earlier = previous && sameMapPlaceCover(place, previous.place) ? previous.failedUrls : []
  const failedUrls = url ? [url, ...earlier.filter(value => value !== url)] : earlier
  return { place, failedUrls, retry: false }
}

export function sameMapPlaceCover(place: MapPlace | null | undefined, previous: MapPlace | null | undefined): boolean {
  return Boolean(place?.latestMomentId && previous && place.id === previous.id &&
    place.latestMomentId === previous.latestMomentId &&
    place.latestMomentCoverFileID === previous.latestMomentCoverFileID &&
    place.latestMomentCover === previous.latestMomentCover)
}

export async function getSelectedMapPlaceStory(place: MapPlace, retryCover: boolean): Promise<MapPlace> {
  if (!place.latestMomentId ||
    ((!place.latestMomentCover || retryCover) && place.latestMomentCoverFileID == null)) {
    return getMapPlaceStory(place).catch(() => place)
  }
  return place
}

export const MAP_PROTOCOL = 2

export type MapVisitRecord = { id: string; momentDate: string; content: string }

export async function listMapPlaceVisits(placeId: string, expectedTimelineVersion: number, month?: string) {
  return callOurs<{ total: number; timelineVersion: number; recent: MapVisitRecord[]; first: MapVisitRecord | null; month?: string }>(
    'listMapPlaceVisits', { coupleId: coupleId(), placeId, expectedTimelineVersion, ...(month ? { month } : {}) }, { fresh: true },
  )
}

export async function assertMapTimelineVersion(expectedTimelineVersion: number, expectedDate?: string): Promise<void> {
  const data = await callOurs<{ timelineVersion?: number; unchanged?: boolean }>('listMapPlaces', {
    coupleId: coupleId(), deferCoverUrls: true, versioned: true, validateVersionOnly: true, expectedTimelineVersion,
    ...(expectedDate !== undefined ? { expectedDate } : {}),
  }, { fresh: true })
  if (!data.unchanged || data.timelineVersion !== expectedTimelineVersion) {
    throw new Error('足迹已有更新，请重试')
  }
}

/** An empty result for a known file is a cover failure on either footprint surface. */
export async function resolveMapPlaceCover(place: MapPlace, failedUrls?: readonly string[]): Promise<string> {
  const directUrl = mapPlaceCoverUrl(place)
  const fileID = place.latestMomentCoverFileID
  if ((failedUrls === undefined && directUrl) || !fileID?.startsWith('cloud://')) return directUrl
  const cached = failedUrls?.length ? peekCachedUrl(fileID) : undefined
  if (cached && failedUrls?.includes(cached)) invalidateCachedUrl(fileID)
  const url = await resolveCachedCloudUrl(fileID)
  if (url && !failedUrls?.includes(url)) return url
  if (url && peekCachedUrl(fileID) === url) invalidateCachedUrl(fileID)
  throw new Error('封面加载失败')
}

type MapPlacesSnapshot = {
  cachedDate?: string
  places: MapPlace[]; cities: MapCityStat[]; unknownCityMomentCount?: number; timelineVersion?: number; mapProtocol?: number; month?: string
}
let mapPlacesCache: { scope: string; snapshot: MapPlacesSnapshot } | undefined
let mapPlacesRead: { scope: string; date: string; result: Promise<MapPlacesSnapshot> } | undefined

export async function listMapPlaces({ deferCoverUrls = false, force = false, independent = false, month = '' } = {}): Promise<MapPlacesSnapshot> {
  const session = getSession()
  const spaceId = coupleId()
  if (!deferCoverUrls) return readMapPlaces(spaceId, false, undefined, month)
  const scope = JSON.stringify([session?.openid, spaceId, session?.role, month])
  const date = todayKey()
  if (!force && !independent && mapPlacesRead?.scope === scope && mapPlacesRead.date === date) return mapPlacesRead.result
  const previous = !force && mapPlacesCache?.scope === scope ? mapPlacesCache.snapshot : undefined
  const result = readMapPlaces(spaceId, true, previous, month).then(snapshot => {
    if (mapPlacesRead?.result === result) mapPlacesCache = { scope, snapshot }
    return snapshot
  }).finally(() => {
    if (mapPlacesRead?.result === result) mapPlacesRead = undefined
  })
  mapPlacesRead = { scope, date, result }
  return result
}

async function readLegacyMonthLocatedMoments(month: string, spaceId: string): Promise<Moment[]> {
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

async function readLegacyMonthMap(month: string, spaceId: string): Promise<MapPlacesSnapshot> {
  const memories = await readLegacyMonthLocatedMoments(month, spaceId)
  const places = new Map<string, MapPlace>()
  const cities = new Map<string, number>()
  let unknownCityMomentCount = 0
  const ordered = memories.sort((a, b) =>
    (b.momentDate ?? '').localeCompare(a.momentDate ?? '') || b.createdAt - a.createdAt || b.id.localeCompare(a.id))
  for (const moment of ordered) {
    const location = moment.location!
    const id = mapLocationKey(location)
    if (!id) continue
    const place = places.get(id)
    if (place) place.momentCount++
    else places.set(id, withMapPlaceStory({
      id, name: location.name, address: location.address, latitude: Number(location.latitude),
      longitude: Number(location.longitude), momentCount: 1,
    }, moment))
    const address = location.address || ''
    const city = location.city || location.addressComponent?.city || location.address_component?.city ||
      address.match(/^(北京市|上海市|天津市|重庆市)|(?:省|自治区)([^省]+?市)/)?.slice(1).find(Boolean)
    if (city) cities.set(city, (cities.get(city) ?? 0) + 1)
    else unknownCityMomentCount++
  }
  return { month, places: [...places.values()], unknownCityMomentCount,
    cities: [...cities].map(([name, count]) => ({ name, count })).sort((a, b) => b.count - a.count) }
}

async function readMapPlaces(
  spaceId: string, deferCoverUrls: boolean, previous?: MapPlacesSnapshot, month = '',
): Promise<MapPlacesSnapshot> {
  const cachedDate = todayKey()
  // 延迟封面的足迹请求在 store 合并，避免云调用层复用已被替代的请求。
  const data = await callOurs<MapPlacesSnapshot & { unchanged?: boolean; contentEdits?: { id: string; content: string }[] }>('listMapPlaces', {
    coupleId: spaceId,
    ...(month ? { month } : {}),
    ...(deferCoverUrls ? { deferCoverUrls: true, versioned: true, mapProtocol: MAP_PROTOCOL } : {}),
    ...(previous?.mapProtocol !== undefined ? { expectedMapProtocol: previous.mapProtocol } : {}),
    ...(previous?.timelineVersion !== undefined ? { expectedTimelineVersion: previous.timelineVersion } : {}),
    ...(previous?.timelineVersion !== undefined && previous.cachedDate !== undefined ? { expectedDate: previous.cachedDate } : {}),
    ...(previous?.mapProtocol === MAP_PROTOCOL && previous.timelineVersion !== undefined ? { acceptContentEdits: true } : {}),
  }, { fresh: deferCoverUrls, readDate: cachedDate })
  if (month && data.month !== month) return { ...await readLegacyMonthMap(month, spaceId), cachedDate }
  if (data.unchanged && previous) {
    if (data.mapProtocol === previous.mapProtocol) return previous
    return readMapPlaces(spaceId, deferCoverUrls, undefined, month)
  }
  if ('contentEdits' in data) {
    const edits = data.contentEdits
    if (!previous || previous.mapProtocol !== MAP_PROTOCOL || data.mapProtocol !== previous.mapProtocol ||
        previous.timelineVersion === undefined || !Number.isSafeInteger(data.timelineVersion) ||
        data.timelineVersion! <= previous.timelineVersion || !Array.isArray(edits) ||
        !edits.every(edit => edit && typeof edit.id === 'string' && typeof edit.content === 'string')) {
      if (!previous) throw new Error('无法确认足迹版本')
      return readMapPlaces(spaceId, deferCoverUrls, undefined, month)
    }
    const summaries = new Map(edits.map(edit => [edit.id, edit.content]))
    const places = previous.places.map(place => {
      const content = summaries.get(place.latestMomentId ?? '')
      return content === undefined || place.latestMomentContent === content ? place : { ...place, latestMomentContent: content }
    })
    return { ...previous, timelineVersion: data.timelineVersion, places }
  }
  let places: MapPlace[] = data.places.map(place => {
    const cover = place.latestMomentCover
    const alias = place.latestMomentCoverUrl
    return {
      ...place,
      ...(deferCoverUrls && data.mapProtocol === undefined && place.latestMomentContent
        ? { latestMomentContent: summarizeMapContent(place.latestMomentContent, 56) } : {}),
      latestMomentCover: cover && !cover.startsWith('cloud://') ? cover : alias || cover,
      latestMomentCoverFileID: place.latestMomentCoverFileID ||
        ([cover, alias].find(value => value?.startsWith('cloud://')) ?? place.latestMomentCoverFileID),
    }
  })
  if (deferCoverUrls) return { ...data, places, cachedDate }

  const missingStory = places.filter(place => !place.latestMomentId || (
    place.latestMomentCover == null && place.latestMomentCoverFileID == null
  ))
  if (missingStory.length) {
    try {
      const stories = await findMapPlaceStories(new Set(missingStory.map(place => place.id)), spaceId)
      places = places.map(place => {
        const latest = stories.get(place.id)
        return latest && (!place.latestMomentId || place.latestMomentId === latest.id)
          ? withMapPlaceStory(place, latest)
          : place
      })
    } catch {
      // 补充失败时仍返回地点统计。
    }
  }
  return {
    ...data, cachedDate,
    places: await Promise.all(places.map(async place => {
      const cover = place.latestMomentCover ?? place.latestMomentCoverFileID
      if (!cover) return place
      if (!cover.startsWith('cloud://')) return { ...place, latestMomentCover: cover }
      const latestMomentCover = await resolveCloudUrl(cover).catch(() => '')
      return { ...place, latestMomentCover }
    })),
  }
}

export async function deleteMoment(momentId: string, options?: {
  canRetry?: () => boolean
  onLateDeleteMomentSuccess?: () => boolean
}): Promise<void> {
  await callOurs('deleteMoment', { coupleId: coupleId(), momentId }, options)
}
