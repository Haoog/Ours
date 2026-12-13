// pages/moments/moments.ts — 回忆 Tab（时间轴 / 照片 / 合辑 / 回顾与足迹）

import { cancelCuratedSheet, onCuratedSheetReady, openCuratedSheet } from '../../utils/curated-sheet'
import {
  listMomentsPage,
  hideAutomaticCheckins,
  MomentsPage,
  MomentsCursor,
  getIdentity,
  getCouple,
  getOnThisDayMoments,
  type OnThisDayPage,
  getOldestRecapYear,
  getMomentsStats,
  type RecapCandidates,
  type RecapPairing,
  listMomentCollections,
  type MomentCollections,
  getMomentsBriefStats,
  readLegacyRecapPlaces,
  mapLocationKey,
  getMomentLikes,
  getMomentInteractions,
  setMomentLike,
} from '../../services/store'
import { MOMENT_TAG_FILTERS, MOMENT_TAG_POST, tagLabel } from '../../utils/tags'
import { Moment, MomentCollectionPlace, MomentCollectionTag, MomentFilters, MomentTag, RecapRecordedDay, RecapSameDay, MapPlace } from '../../services/types'
import { lightHaptic } from '../../utils/haptics'
import { ensureCloudReadyState } from '../../services/page-boot'
import {
  buildTimelineRows,
  scenesFromMoments,
  SceneVO,
  TimelineRow,
  withoutFailedPreview,
} from '../../utils/moments-timeline'
import { labelMapPlaces } from '../../utils/place-labels'
import { captureCoupleWriteSession, getSession } from '../../services/session'
import {
  consumeMomentsListStale,
  peekMomentsListStale,
  consumeMomentsScrollTop,
  saveMomentsScrollTop,
  takeMomentsContext,
  prepareAnniversaryDateDraft,
  prepareCollectionTagDraft,
  prepareFootprintVisit,
  type MomentsContext,
} from '../../services/moments-list-state'
import { feedCacheKey, invalidateMomentsFeedPrefetch, takePrefetchedFeed } from '../../services/moments-feed-cache'
import { getThemeStyle, getThemeId, syncTheme } from '../../services/theme'
import { momentDateOf } from '../../utils/moment-time'
import { daysBetween, todayKey } from '../../services/date'
import { invalidateCachedUrl, peekCachedUrl, resolveCloudUrls } from '../../utils/cloud-url-cache'

const PAGE_SIZE = 20
// The cloud accepts up to 50 items. Restore two full timeline pages per request.
const REFRESH_BATCH_SIZE = 2 * PAGE_SIZE
const MAX_PRESERVED_FEED_DEPTH = 120
const MAX_DEEP_REFRESH_PAGES = 3
const TIMELINE_MEASURE_THROTTLE_MS = 120
const RECAP_SWIPE_SETTLE_MS = 120
const RECAP_REEL_PAGE_SIZE = 30
const COLLECTION_PLACE_WINDOW_SIZE = 50
const YEAR_IMPRINT_LOAD_TIMEOUT_MS = 8000
const EMBEDDED_MAP_LOAD_TIMEOUT_MS = 8000
// Likes and signed media URLs can change independently of the timeline version.
const TIMELINE_METADATA_TTL_MS = 2 * 60 * 1000
// Leave room below the 1024 kB bridge limit for serialization overhead.
const TIMELINE_PATCH_MAX_BYTES = 1000 * 1000
// Keep two restore batches for recently visited filters outside the loaded timeline.
const TIMELINE_LIKE_HISTORY_LIMIT = 2 * REFRESH_BATCH_SIZE
const ON_THIS_DAY_LEGACY_PAGE_SIZE = 8
const RECAP_PREVIEW_SIZE = 6
const RECAP_CACHE_TTL_MS = 15000
const RECAP_CACHE_MAX_MONTHS = 12
const RECAP_FAILED_PREVIEW_LIMIT = 64

const TIMELINE_MEDIA_FILTER_LABELS = { image: '只看照片', voice: '语音', video: '视频', live: '实况', '': '' }
const TIMELINE_AUTHOR_FILTER_LABELS = { me: '我', partner: 'TA', '': '' }

function recapMonthKey(year: number, month: number): string {
  return `${year}-${String(month).padStart(2, '0')}`
}

const SCENE_MOODS: Partial<Record<NonNullable<Moment['mood']>, { label: string; icon: string }>> = {
  sunny: { label: '晴', icon: 'sun' }, rainy: { label: '小雨', icon: 'cloud-rain' },
  snowy: { label: '落雪', icon: 'snowflake' }, sunset: { label: '晚霞', icon: 'sunset' },
  cozy: { label: '慵懒', icon: 'coffee' }, tipsy: { label: '微醺', icon: 'wine' },
  heart: { label: '心动', icon: 'heart' }, healing: { label: '治愈', icon: 'sparkles' },
}

type TimelineMood = NonNullable<Moment['mood']>
const TIMELINE_MOOD_OPTIONS = (Object.keys(SCENE_MOODS) as TimelineMood[]).map(key => ({ key, ...SCENE_MOODS[key] }))
const RITUAL_FILTER_DEFAULTS = { capsuleOnly: false, mood: '' as TimelineMood | '' }

type ReelSlide = {
  id: string; momentId: string; src: string; fileID?: string; dateLabel: string; location: string;
  excerpt: string; moodLabel: string; voiceUrl: string; voiceDuration: number
}

type ReelState = { title: string; slides: ReelSlide[]; index: number; pace: 'slow' | 'brisk'; ambient: 'off' | 'rain' | 'vinyl' }
type ReelAction = Pick<ReelState, 'index' | 'pace' | 'ambient'> & { slide: ReelSlide }
type RecapReelCursor = {
  mode: 'recap' | 'collections'
  title: string
  filters: MomentFilters
  nextCursor?: MomentsCursor | null
  skip: number
  timelineVersion?: number
  expectedDate?: string
  knownTotal?: number
  volume: number
}

function isWeakOrOfflineNetwork(): Promise<boolean> {
  if (typeof wx === 'undefined' || typeof wx.getNetworkType !== 'function') return Promise.resolve(false)
  return new Promise(resolve => {
    try {
      wx.getNetworkType({
        success: res => resolve(['2g', '3g', 'none'].includes(String(res?.networkType ?? '').toLowerCase())),
        fail: () => resolve(false),
      })
    } catch {
      resolve(false)
    }
  })
}

function isZineSubpackageError(event: Parameters<WechatMiniprogram.OnLazyLoadErrorCallback>[0]): boolean {
  const matches = (value: unknown) => typeof value === 'string' && /^\/?(?:subpages\/)?zine(?:\/|$)/.test(value)
  return event.type === 'subpackage' && [event.subpackage].flat().some(item =>
    typeof item === 'string' ? matches(item) : matches(item?.name) || matches(item?.root))
}

function isMapSubpackageError(event: Parameters<WechatMiniprogram.OnLazyLoadErrorCallback>[0]): boolean {
  const matches = (value: unknown) => typeof value === 'string' && /^\/?(?:subpages\/)?map(?:\/|$)/.test(value)
  return event.type === 'subpackage' && [event.subpackage].flat().some(item =>
    typeof item === 'string' ? matches(item) : matches(item?.name) || matches(item?.root))
}

function reelSlide(moment: Moment): ReelSlide | undefined {
  if (moment.capsuleLocked) return
  const visual = moment.images?.find(Boolean) || moment.livePhotos?.find(photo => photo.cover)?.cover
  if (!visual) return
  const original = moment.previewOriginals?.[visual] || visual
  const cover = moment.previewImages?.find(url => url === visual || moment.previewOriginals?.[url] === visual)
  return {
    id: moment.id, momentId: moment.id, src: cover || visual,
    ...(original.startsWith('cloud://') ? { fileID: original } : {}),
    dateLabel: momentDateOf(moment).replace(/-/g, '.'), location: moment.location?.name ?? '',
    excerpt: Array.from((moment.content ?? '').replace(/\s+/g, ' ').trim()).slice(0, 80).join(''),
    moodLabel: SCENE_MOODS[moment.mood ?? '']?.label ?? '',
    voiceUrl: moment.voices?.[0]?.fileID ?? '', voiceDuration: moment.voices?.[0]?.duration ?? 0,
  }
}

function capsuleCountdown(moment: Moment, day: string) {
  // daysBetween counts both endpoints. Only a valid opening date can enable detail verification.
  const inclusive = moment.unlockDate && daysBetween(day, moment.unlockDate)
  return inclusive ? inclusive - 1 : (moment.capsuleDaysLeft || null)
}

type ViewMode = 'timeline' | 'map' | 'collections' | 'recap'
type CollectionSection = 'tags' | 'places'

type OnThisDayTicket = Pick<SceneVO, 'id' | 'content' | 'coverUrl' | 'storedPreviews' | 'previewOriginals' |
  'hasVideo' | 'hasLive' | 'hasVideoCover' | 'showPhotoPlaceholder' | 'hasPhotos'> & {
    year: string; md: string; author: string; authorRole?: Moment['authorRole']; hasVoice?: true
  }

type AuthorNames = Record<Moment['authorRole'], string>

function historyAuthor(authorRole: Moment['authorRole'] | undefined, myRole: Moment['authorRole'] | undefined, names: AuthorNames): string {
  if ((authorRole !== 'A' && authorRole !== 'B') || (myRole !== 'A' && myRole !== 'B')) return ''
  return names[authorRole]
}
type OnThisDaySource = { owner: string; date: string; cursor?: MomentsCursor; version?: number; remaining?: OnThisDayTicket[]; invalidated?: true }

function historyExcerpt(content: string | undefined): string {
  const firstLine = (content || '').trim().split(/\r?\n/, 1)[0]
  return Array.from(firstLine).slice(0, 49).join('')
}

function isHistoricalDate(value: unknown, today: string): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value) ||
      value.slice(5) !== today.slice(5) || value >= today) return false
  const parsed = new Date(`${value}T00:00:00Z`)
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value
}

type RecapSameDayState = {
  sameDayStatus: 'unrequested' | 'unavailable' | 'incomplete' | 'complete'
  sameDay: RecapSameDay[]
  sameDayConfirmed: boolean
  sameDayRetryRevision: number
}

function recapSameDayResult(stats: RecapPairing | undefined, key: string, previous: RecapSameDayState, revision: number): RecapSameDayState {
  const { sameDay, sameDayConfirmed } = previous
  const incomplete: RecapSameDayState = { sameDayStatus: 'incomplete', sameDay, sameDayConfirmed, sameDayRetryRevision: revision }
  if (!stats || recapMonthKey(stats.year, stats.month) !== key || stats.sameDayStatus === 'incomplete') return incomplete
  // Older clouds may omit the field or return an empty array after a failed read.
  if (!stats.sameDay || (!stats.sameDayStatus && !stats.sameDay.length)) {
    return stats.sameDayStatus === 'complete' ? incomplete : { sameDayStatus: 'unavailable', sameDay, sameDayConfirmed, sameDayRetryRevision: 0 }
  }
  const days = stats.sameDay.filter(day => day.date.startsWith(`${key}-`) && day.a.id && day.b.id && day.a.id !== day.b.id)
  if (days.length !== stats.sameDay.length) return incomplete
  return { sameDayStatus: 'complete', sameDay: days, sameDayConfirmed: true, sameDayRetryRevision: 0 }
}

const ALBUM_DAY_MEDIA_FLAGS = { '照片': 'hasPhoto', '实况照片': 'hasLive', '视频': 'hasVideo', '语音': 'hasVoice' } as const
type AlbumDayMedia = keyof typeof ALBUM_DAY_MEDIA_FLAGS
type AlbumDayFilter = '全部' | AlbumDayMedia
const ALBUM_DAY_MEDIA = Object.keys(ALBUM_DAY_MEDIA_FLAGS) as AlbumDayMedia[]

type RecapDayEntry = { id: string; content: string; author: string; authorRole?: Moment['authorRole']; media: string; mediaKinds: AlbumDayMedia[] }
type RecapDayPanel = {
  date: string
  attempt: number
  state: 'loading' | 'ready' | 'failed' | 'paused'
  version?: number
  entries: RecapDayEntry[]
  continuation?: { cursor: MomentsCursor; version: number }
}
type AlbumDayPanel = RecapDayPanel & {
  filter: AlbumDayFilter; matches: RecapDayEntry[] | null; canCompose: boolean; scrollTarget?: string; scrollTop?: number
}
type AlbumDayTimelineReturn = { photoKey: string; panel: AlbumDayPanel; scrollTop: number }
type RecapDayContext = { owner: string; date: string; ids: string[]; media?: AlbumDayMedia; openAtPlayer?: true }

const RECAP_SAME_DAY_UNREQUESTED: RecapSameDayState = {
  sameDayStatus: 'unrequested', sameDay: [], sameDayConfirmed: false, sameDayRetryRevision: 0,
}

type RecapStats = RecapSameDayState & {
  total: number
  countA: number
  countB: number
  placeCount: number
  mappedPlaceCount?: number
  historicalPlaces?: MomentCollectionPlace[]
  topTag: string
  topTagKey: MomentTag
  percentA: number
  percentB: number
  recordedDays?: RecapRecordedDay[]
}

type AlbumPhoto = {
  key: string
  id: string
  original: string
  thumbnail: string
  stored: boolean
  date: string
  live: boolean
  label: string
  authorRole: Moment['authorRole'] | ''
  excerpt: string
}

const ALBUM_COLUMNS = 3
const ALBUM_WINDOW_THRESHOLD = 60
const ALBUM_OVERSCAN_ROWS = 6
const ALBUM_MAX_WINDOW_ROWS = 30

type AlbumGridLayout = { top: number; pitch: number }
type AlbumWindow = { start: number; photos: AlbumPhoto[]; top: number; bottom: number }

function albumPhotos(items: Moment[]): AlbumPhoto[] {
  return items.flatMap(item => {
    const excerpt = Array.from((item.content ?? '').replace(/\s+/g, ' ').trim()).slice(0, 32).join('')
    const stored = new Set(item.storedPreviewURLs)
    const thumbnails = new Map(Object.entries(item.previewOriginals ?? {})
      .filter(([url]) => stored.has(url)).map(([url, original]) => [original, url]))
    const previews = new Map(item.imagePreviews?.map(({ image, fileID }) => [image, fileID]))
    const media = [...(item.images ?? []).map(src => ({ src, live: false })),
      ...(item.livePhotos ?? []).map(({ cover }) => ({ src: cover, live: true }))]
    if (!media.length) return []
    const date = momentDateOf(item)
    const seen = new Set<string>()
    return media.flatMap(({ src, live }, index) => {
      if (typeof src !== 'string' || !src.trim() || seen.has(src)) return []
      seen.add(src)
      const preview = thumbnails.get(src)
      return [{ key: JSON.stringify([item.id, src]), id: item.id, original: src,
        thumbnail: preview || previews.get(src) || src, stored: Boolean(preview),
        date, live, label: `第 ${index + 1} 张${live ? '实况照片' : '照片'}`,
        authorRole: item.authorRole ?? '', excerpt }]
    })
  })
}

type AlbumViewer = {
  photo: AlbumPhoto; index: number; url: string; state: 'loading' | 'ready' | 'failed'; attempt: number; dayDate: string
  navHeight: number; canSkipPrevious: boolean; canSkipNext: boolean; showLoading: boolean
}

type RecapMemory = SceneVO & {
  reelSlide?: ReelSlide
  albumPhotos: AlbumPhoto[]
  date: string
  openLabel: string
  mediaLabel: string
  photoFileIDs: string[]
  photoBinding: number
  reserveCover: boolean
  coverBinding: string
  coverAttempt: number
  previewRetry: number
}

type RecapDiaryEntry = Pick<RecapMemory, 'id' | 'author' | 'role' | 'content' | 'mediaLabel'> & {
  paired: boolean
  photoBinding?: number
  memory?: Pick<RecapMemory, 'coverUrl' | 'coverAttempt' | 'storedPreviews' | 'previewOriginals' | 'openLabel'> & { hasAlbumPhoto: boolean }
}
type RecapDiaryDay = { date: string; paired: boolean; entries: RecapDiaryEntry[] }

function recapPhotoStart(memories: RecapMemory[]): number {
  return memories.find(memory => memory.photoFileIDs.length)?.photoBinding ?? 0
}

function recapPreviewFailureKey(memory: RecapMemory, src: string): string {
  return JSON.stringify([memory.coverBinding, src, memory.previewRetry])
}
type RecapSnapshot = {
  recapStats: RecapStats | null
  recapMemories: RecapMemory[]
  previewTotal?: number
  statsVersion?: number
  previewVersion?: number
  confirmedCoverTotal?: number
  statsError?: string
  previewError?: string
  photoLookupFailed?: boolean
}

type RecapCacheEntry = RecapSnapshot & {
  expiresAt: number
  pairing?: { candidates: RecapCandidates; expiresAt: number }
  pairingInvalidated?: boolean
  statsSupplementFailed?: boolean
}
type RecapReadPart = 'stats' | 'preview'
type RecapAlbumMonth = { key: string; year: number; month: number; recapIssueLabel: string }
const RECAP_ISSUE_MONTHS = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC']
const RECAP_PHOTO_POSITION_KEY = 'ours:recap-photo-position'
type RecapPhotoPosition = { owner: string; monthKey: string; photoKey: string; skip: number }

function recapPhotoPositionKey(owner: string, monthKey: string) {
  return `${RECAP_PHOTO_POSITION_KEY}:${JSON.stringify([owner, monthKey])}`
}

function readRecapPhotoPosition(owner: string, monthKey: string): RecapPhotoPosition | null {
  try {
    const saved = (wx.getStorageSync(recapPhotoPositionKey(owner, monthKey)) ||
      wx.getStorageSync(RECAP_PHOTO_POSITION_KEY)) as Partial<RecapPhotoPosition> | undefined
    if (owner && saved?.owner === owner && saved.monthKey === monthKey && typeof saved.photoKey === 'string' &&
        typeof saved.skip === 'number' && Number.isSafeInteger(saved.skip) && saved.skip > 0) {
      return { owner, monthKey, photoKey: saved.photoKey, skip: saved.skip }
    }
  } catch { /* Browsing still works without local storage. */ }
  return null
}

type RecapAlbumReturn = {
  owner: string
  year: number
  month: number
  scrollTop: number
  origin?: { year: number; month: number }
  followSelectedMonth?: boolean
  mediaLookupExpanded?: boolean
  detailsExpanded?: boolean
  dayPanel?: RecapDayPanel
  albumDay?: AlbumDayTimelineReturn & { album: CollectionSearchReturn }
}
type TimelineAnchor = { scrollTop: number; candidates: { id: string; top: number; photoKey?: string }[] }
type AlbumReturn = {
  owner: string; queryKey: string; visibility: number; photoId: string; attempt: number
  fromCollection: boolean; anchor: Promise<TimelineAnchor>; dayPanel?: AlbumDayPanel; dayEntryId?: string
}
type DetailSearchReturn = {
  owner: string; queryKey: string; visibility: number; recapMedia: boolean; keywordSearch: boolean
  preferredCardId?: string; timelineVersion?: number; anchor: Promise<TimelineAnchor>
}
type DetailReturnRetry = {
  detail: DetailSearchReturn; anchor: TimelineAnchor; feedRevision: number; scrollRevision: number
}
type CollectionOverviewReturn = {
  owner: string
  kind: 'tag' | 'place'
  key: string
  scrollTop: number
  top: Promise<number | undefined>
}
type CollectionSearchReturn = {
  owner: string
  profileAuthorFilterOwner: string
  queryKey: string
  scrollTop: number
  anchor: Promise<TimelineAnchor | undefined>
  depth: number
  openedAlbum: boolean
  recapAlbum: RecapAlbumReturn | null
  filters: {
    searchKeyword: string; draftKeyword: string; submittedKeyword: string; searchActive: boolean
    filterTag: MomentTag | ''; mediaFilter: NonNullable<MomentFilters['mediaFilter']>; photoAlbumMode: boolean
    authorFilter: NonNullable<MomentFilters['authorFilter']>
    capsuleOnly: boolean; mood: TimelineMood | ''
    locationName: string; locationKey: string; contextLabel: string; dateYear: number; dateMonth: number; dateDay: string
  }
}
type SearchReturnRecovery = { saved: CollectionSearchReturn; scrollRevision: number; albumDay?: AlbumDayTimelineReturn }
type TimelineFilterSelection = Pick<CollectionSearchReturn['filters'],
  'submittedKeyword' | 'filterTag' | 'mediaFilter' | 'authorFilter' | 'capsuleOnly' | 'mood' | 'locationName' | 'locationKey' | 'contextLabel' | 'dateYear' | 'dateMonth' | 'dateDay'>
type RecentTimelineSearch = { key: string; selection: TimelineFilterSelection }
type SearchInputDraft = Pick<CollectionSearchReturn['filters'], 'searchKeyword' | 'draftKeyword'>

function timelineFilterLabels(selection: TimelineFilterSelection, authorFilterLabels: typeof TIMELINE_AUTHOR_FILTER_LABELS) {
  const { filterTag, mediaFilter, authorFilter, capsuleOnly, mood, locationKey, locationName, contextLabel, dateYear, dateMonth, dateDay } = selection
  return [dateDay || (dateYear ? `${dateYear} 年${dateMonth ? ` ${dateMonth} 月` : ''}` : ''),
    authorFilterLabels[authorFilter], TIMELINE_MEDIA_FILTER_LABELS[mediaFilter], tagLabel(filterTag || undefined),
    capsuleOnly ? '时光胶囊' : '', mood ? SCENE_MOODS[mood]?.label : '',
    locationKey || locationName ? contextLabel || locationName || '当前地点' : ''].filter(Boolean)
}
function timelineFilterSummary(selection: TimelineFilterSelection, authorFilterLabels: typeof TIMELINE_AUTHOR_FILTER_LABELS) {
  const { submittedKeyword } = selection
  return [...timelineFilterLabels(selection, authorFilterLabels), submittedKeyword ? `「${submittedKeyword}」` : '']
    .filter(Boolean).join(' · ') || '全部回忆'
}

type TimelineFilterUndo = { owner: string; selection: TimelineFilterSelection; photoAlbumMode: boolean; profileAuthorFilterOwner: string; input?: SearchInputDraft }
type TimelineFilterPatch = Partial<TimelineFilterSelection & SearchInputDraft & {
  searchActive: boolean; searchBarOpen: boolean | null; canReturnToRecapAlbum: boolean; placeMonthPickerRevision: number; tagFilterRevision: number; photoAlbumMode: boolean
}>
type RecapAlbumCover = {
  total?: number
  imageAttempt?: number
  excerpt?: string
  date?: string
  memory?: Pick<RecapMemory, 'coverUrl' | 'coverAttempt' | 'storedPreviews' | 'previewOriginals'>
}
type RecapRequest = {
  preview?: Promise<{ memories: RecapMemory[]; showEarly: boolean }>
  visibleMemories: (memories: RecapMemory[]) => RecapMemory[]
  statsDone?: Promise<unknown>
  statsIncludeSameDay?: boolean
  addPart: (part: RecapReadPart, includeSameDay: boolean) => void
  complete: Promise<void>
  invalidated?: boolean
  retryImages?: boolean
  pulledPreview?: boolean
  statsSupplement?: boolean
}

function retainRecapPreviews(item: Moment, previous?: RecapMemory): Moment {
  if (!previous?.coverUrl) return item
  const urls = item.previewImages?.filter(url => typeof url === 'string' && url.trim()) ?? []
  const cover = item.coverUrl?.trim()
  if (!urls.length && cover) urls.push(cover)
  if (!urls.length) {
    return { ...item, coverUrl: previous.coverUrl, previewImages: previous.previewImages,
      storedPreviewURLs: Object.keys(previous.storedPreviews ?? {}), previewOriginals: previous.previewOriginals }
  }
  const storedPreviewURLs = new Set(item.storedPreviewURLs)
  const previewOriginals = { ...item.previewOriginals }
  const previewImages = urls.map(url => {
    // When signing a stored thumbnail fails, the list can supply its original cloud file ID.
    if (!url.startsWith('cloud://') || previewOriginals[url] !== url) return url
    const retained = previous.previewImages.find(src => previous.storedPreviews?.[src] && previous.previewOriginals?.[src] === url)
    if (!retained) return url
    storedPreviewURLs.add(retained)
    previewOriginals[retained] = url
    return retained
  })
  if (previewImages.every((url, index) => url === urls[index])) return item
  return { ...item, coverUrl: previewImages[0], previewImages, storedPreviewURLs: [...storedPreviewURLs], previewOriginals }
}

function recapVersionsDiffer(snapshot: RecapSnapshot) {
  const { statsVersion, previewVersion } = snapshot
  return statsVersion !== undefined && previewVersion !== undefined && statsVersion !== previewVersion
}

function recapTotalsDiffer(snapshot: RecapSnapshot) {
  const total = snapshot.recapStats?.total
  return total !== undefined && snapshot.previewTotal !== undefined &&
    (total !== snapshot.previewTotal || recapVersionsDiffer(snapshot))
}

function recapPairingBehindPreview(entry: RecapCacheEntry | undefined) {
  return entry?.previewVersion !== undefined && entry.pairing !== undefined &&
    entry.previewVersion > entry.pairing.candidates.version
}

function hasCurrentRecapPairing(entry: RecapCacheEntry | undefined) {
  return entry?.pairing && entry.pairing.expiresAt > Date.now() && !entry.pairingInvalidated &&
    !entry.statsError && !recapTotalsDiffer(entry)
}

function recapReadErrors(snapshot: RecapSnapshot, retryPart?: RecapReadPart) {
  const { statsError, previewError, recapMemories } = snapshot
  return [
    retryPart !== 'stats' && statsError && `统计待更新${recapMemories.length ? '，已显示当月回忆' : ''}（${statsError}）`,
    retryPart !== 'preview' && previewError && `预览待更新（${previewError}）`,
  ].filter(Boolean)
}

const COLLECTION_TAG_STYLES = new Map([
  ['daily', { enLabel: 'DAILY', tone: 'daily', icon: 'sparkles' }],
  ['travel', { enLabel: 'TRAVEL', tone: 'travel', icon: 'map' }],
  ['rant', { enLabel: 'NOTES', tone: 'rant', icon: 'edit' }],
  ['food', { enLabel: 'TABLE', tone: 'food', icon: 'sparkles' }],
  ['date', { enLabel: 'DATE', tone: 'date', icon: 'heart' }],
  ['walk', { enLabel: 'WALK', tone: 'walk', icon: 'pin' }],
  ['festival', { enLabel: 'FESTIVAL', tone: 'festival', icon: 'calendar' }],
])
const DEFAULT_COLLECTION_TAG_STYLE = { enLabel: 'ARCHIVE', tone: 'default', icon: 'book' }

type CollectionFallback = { fallbackCover?: string; fallbackDate?: string; fallbackExcerpt?: string; fallbackCoverFailed?: boolean }

type CollectionTagVO = MomentCollectionTag & CollectionFallback & typeof DEFAULT_COLLECTION_TAG_STYLE & {
  sourceIndex: number
}

type CollectionPlaceVO = MomentCollectionPlace & CollectionFallback & {
  rowKey: string
  sourceName: string
  rank: number
}

type CollectionsVO = {
  tags: CollectionTagVO[]
  places: CollectionPlaceVO[]
}

function indexCollectionFallbacks(moments: readonly Moment[]) {
  const tags = new Map<string, CollectionFallback>()
  const placesByKey = new Map<string, CollectionFallback>()
  const placesByName = new Map<string, CollectionFallback>()
  const unkeyedPlaces = new Map<string, CollectionFallback>()
  const ordered = moments.map(moment => ({ moment, date: momentDateOf(moment) || '' })).sort((a, b) =>
    b.date.localeCompare(a.date) || (b.moment.sortAt ?? b.moment.createdAt) - (a.moment.sortAt ?? a.moment.createdAt))
  for (const { moment, date } of ordered) {
    const placeName = moment.location?.name?.trim()
    const placeKey = moment.locationKey
    if (!moment.tag && !placeKey && !placeName) continue
    const fallbackCover = [moment.previewImages?.[0], moment.coverUrl]
      .map(src => typeof src === 'string' ? src.trim() : '')
      .map(src => src.startsWith('cloud://') ? peekCachedUrl(src) : src).find(Boolean)
    const excerpt = Array.from((moment.content ?? '').replace(/\s+/g, ' ').trim())
    const fallbackExcerpt = excerpt.length > 36 ? `${excerpt.slice(0, 35).join('')}…` : excerpt.join('')
    const remember = (index: Map<string, CollectionFallback>, key: string) => {
      const entry = index.get(key) ?? {}
      entry.fallbackCover ||= fallbackCover
      entry.fallbackExcerpt ||= fallbackExcerpt
      if (date !== '0000-00-00') entry.fallbackDate ||= date
      index.set(key, entry)
    }
    if (moment.tag) remember(tags, moment.tag)
    if (placeKey) remember(placesByKey, placeKey)
    if (placeName) {
      remember(placesByName, placeName)
      if (!placeKey) remember(unkeyedPlaces, placeName)
    }
  }
  return { tags, placesByKey, placesByName, unkeyedPlaces }
}

function matchCollectionTags(tags: CollectionTagVO[], query: string) {
  const keyword = query.trim().toLowerCase()
  if (!keyword) return null
  const exact: CollectionTagVO[] = []
  const partial: CollectionTagVO[] = []
  for (const tag of tags) {
    const label = tag.label.trim().toLowerCase()
    if (label === keyword) exact.push(tag)
    else if (label.includes(keyword)) partial.push(tag)
  }
  return [...exact, ...partial]
}

function matchCollectionPlaces<T extends MomentCollectionPlace>(places: T[], query: string) {
  const keyword = query.trim().toLowerCase()
  if (!keyword) return null
  const exact: T[] = []
  const partial: T[] = []
  for (const place of places) {
    const labels = [place.name, place.address, ...(place.aliases ?? [])].map(label => label?.trim().toLowerCase())
    if (labels.includes(keyword)) exact.push(place)
    else if (labels.some(label => label?.includes(keyword))) partial.push(place)
  }
  return [...exact, ...partial]
}

function featuredCollection(collections: CollectionsVO, photosOnly = false) {
  const cards = [
    ...collections.tags.map(tag => ({ ...tag, kind: 'tag', title: tag.label, sourceName: '', address: '', domId: 'collection-tag-' + tag.sourceIndex })),
    ...collections.places.map(place => ({ ...place, kind: 'place', title: place.name, domId: 'collection-place-' + (place.rank - 1) })),
  ]
  return cards.reduce<(typeof cards)[number] | null>((best, card) => {
    if (!card.latestDate || (photosOnly && !card.coverHasPhoto)) return best
    if (!best || (card.latestDate || '') > (best.latestDate || '') ||
        (card.latestDate === best.latestDate && (card.latestAt || 0) > (best.latestAt || 0))) return card
    return best
  }, null)
}

function placeDisplay(name: string | undefined, address: string | undefined, key = '') {
  const titleName = typeof name === 'string' ? name.trim() : ''
  const subtitle = typeof address === 'string' ? address.trim() : ''
  const title = titleName || subtitle || (key ? `未命名地点（${key}）` : '')
  return { name: title, address: subtitle === title ? '' : subtitle }
}

function unseenMoments(items: Moment[], seen: Set<string>, loaded?: ReadonlySet<string>): Moment[] {
  return items.filter(({ id }) => {
    if (seen.has(id) || loaded?.has(id)) return false
    seen.add(id)
    return true
  })
}

type SearchMatch = { before: string; match: string; after: string; inline?: true }
type LikeTimelineRow = TimelineRow & {
  likesUnknown?: boolean; likeBusy?: boolean; likeUnconfirmed?: boolean; likePop?: boolean; cinemaFailedSrc?: string
  cinemaReadySrc?: string
  cinemaFit?: { src: string; width: number }
  filmstripCount?: number
  searchMatch?: SearchMatch; searchPosition?: number; editorialFeatured?: true
}

function searchMatchPreview(content: string, pattern: RegExp | undefined): SearchMatch | undefined {
  if (!pattern || !content) return
  const match = pattern.exec(content)
  if (!match) return
  const end = match.index + match[0].length
  // Use the same length threshold as the collapsed timeline body in moments.wxml.
  if (content.length <= 180) {
    return { inline: true, before: content.slice(0, match.index), match: match[0], after: content.slice(end) }
  }
  const before = Array.from(content.slice(Math.max(0, match.index - 38), match.index))
  const after = Array.from(content.slice(end, end + 46))
  return {
    before: (before.length > 18 ? '…' : '') + before.slice(-18).join(''),
    match: match[0],
    after: after.slice(0, 22).join('') + (after.length > 22 ? '…' : ''),
  }
}

// Compare plain WXML data without serializing the entire list on the logic thread.
function sameTimelineRowData(current: unknown, next: unknown): boolean {
  if (current === next) return true
  if (!current || !next || typeof current !== 'object' || typeof next !== 'object' ||
      Array.isArray(current) !== Array.isArray(next)) return false
  const before = current as Record<string, unknown>
  const after = next as Record<string, unknown>
  const keys = Object.keys(after)
  return keys.length === Object.keys(before).length && keys.every(key =>
    Object.prototype.hasOwnProperty.call(before, key) && sameTimelineRowData(before[key], after[key]))
}

function sameTimelineRow(previous: LikeTimelineRow, row: LikeTimelineRow): boolean {
  // A month header key includes the page offset where it was first appended.
  if (row.type === 'month') return previous.type === 'month' && previous.label === row.label
  if (row.type !== 'moment' || previous.type !== 'moment') return sameTimelineRowData(previous, row)
  // Interaction confirmations can leave explicit false flags on a rendered row.
  return previous.key === row.key &&
    Boolean(previous.likesUnknown) === Boolean(row.likesUnknown) &&
    Boolean(previous.likeBusy) === Boolean(row.likeBusy) &&
    Boolean(previous.likeUnconfirmed) === Boolean(row.likeUnconfirmed) &&
    previous.editorialFeatured === row.editorialFeatured &&
    previous.filmstripCount === row.filmstripCount &&
    previous.searchPosition === row.searchPosition &&
    sameTimelineRowData(previous.searchMatch, row.searchMatch) &&
    sameTimelineRowData(previous.scene, row.scene)
}

function changedTimelineRows(current: LikeTimelineRow[], next: LikeTimelineRow[]) {
  const patch: WechatMiniprogram.IAnyObject = {}
  if (current.length !== next.length) return { rows: next }
  for (const [index, row] of next.entries()) {
    const previous = current[index]
    if (previous.type !== row.type || (row.type === 'month' && previous.type === 'month'
      ? row.label !== previous.label : row.key !== previous.key)) return { rows: next }
    if (!sameTimelineRow(previous, row)) patch[`rows[${index}]`] = row
  }
  return patch
}

function timelineMonthLinks(rows: LikeTimelineRow[]) {
  return rows.flatMap(row => row.type === 'month' ? [{ key: row.key, label: row.label }] : [])
}

function jsonBytes(json: string): number {
  let bytes = json.length
  for (const char of json) {
    if (char.length === 2) bytes += 2
    else if (char.charCodeAt(0) > 0x7ff) bytes += 2
    else if (char.charCodeAt(0) > 0x7f) bytes++
  }
  return bytes
}

Page({
  onCuratedSheetReady,
  data: {
    sheetAttempt: 0,
    themeStyle: getThemeStyle(),
    themeId: getThemeId(),
    viewMode: 'timeline' as ViewMode,
    viewTabsHeight: 44,
    rows: [] as LikeTimelineRow[],
    timelineMonths: [] as ReturnType<typeof timelineMonthLinks>,
    startDate: '',
    onThisDay: [] as OnThisDayTicket[],
    onThisDayHasMore: false,
    onThisDayLoadingMore: false,
    onThisDayError: false,
    onThisDayRetrying: false,
    onThisDayRetryRevision: 0,
    empty: true,
    feedLoaded: false,
    bootState: 'checking' as 'checking' | Awaited<ReturnType<typeof ensureCloudReadyState>>,
    loading: false,
    loadError: '',
    feedRetryRevision: 0,
    loadingMore: false,
    loadMoreError: '',
    feedActionRevision: 0,
    hasMore: false,
    skip: 0,
    total: 0,
    hasActiveFilters: false,
    filterTagLabel: '',
    ...({} as { filterUndoSummary?: string; tagFilterRevision?: number }),
    filterTag: '' as MomentTag | '',
    tagBrowseSource: null as { id: string; tag: MomentTag; owner: string } | null,
    mediaFilter: '' as NonNullable<MomentFilters['mediaFilter']>,
    authorFilter: '' as NonNullable<MomentFilters['authorFilter']>,
    ...RITUAL_FILTER_DEFAULTS, timelineMoodOptions: TIMELINE_MOOD_OPTIONS, timelineMoodDetails: SCENE_MOODS,
    mediaFilterLabels: TIMELINE_MEDIA_FILTER_LABELS,
    authorFilterLabels: TIMELINE_AUTHOR_FILTER_LABELS,
    tagFilters: MOMENT_TAG_FILTERS,
    searchKeyword: '',
    draftKeyword: '',
    ...({} as { searchInputRevision?: number; recentSearchChoices?: { key: string; keyword: string; filters: string }[] }),
    hasRecentSearches: false,
    recentSearchRevision: 0,
    submittedKeyword: '',
    pendingSearchKeyword: '',
    resultSearchKeyword: '',
    searchResultCount: 0,
    searchActive: false,
    ...({} as { searchBarOpen?: boolean | null }),
    awaitingSearch: false,
    searchInputFocused: false,
    timelineFiltersOpen: false,
    filterDraft: null as TimelineFilterSelection | null,
    filterDraftRevision: 0, filterDraftCount: 0, filterDraftChanged: false,
    timelinePlacesOpen: false,
    timelinePlaceQuery: '',
    timelinePlaceState: 'idle' as 'idle' | 'loading' | 'ready' | 'failed',
    timelinePlaceChoices: [] as (MomentCollectionPlace & { rowKey: string; chipAddress: string })[],
    timelinePlaceHasMore: false,
    emptyPlaceChoices: [] as { key?: string; name: string; address?: string; rowKey: string }[],
    placeSearchOriginal: '',
    timelinePlaceRevision: 0,
    searchControlRevision: 0,
    searchRelaxation: '',
    ...({} as { suggestSingleSearchWord?: boolean; emptyPlaceLimit?: number }),
    locationName: '',
    locationKey: '',
    placeMonthPickerRevision: 0,
    pendingPlaceScenes: {} as Record<string, true | 'deleted'>,
    deletedMoments: {} as Record<string, true>,
    dateYear: 0,
    dateMonth: 0,
    dateDay: '',
    timelineDayEnd: '',
    contextLabel: '',
    expandedTexts: {} as Record<string, boolean>,
    recapYears: [] as number[],
    recapYearIndex: 0,
    recapCanCompose: false,
    recapComposeUnavailable: '' as '' | 'future' | 'before-start',
    myRole: 'A' as 'A' | 'B',
    partnerRole: 'B' as 'A' | 'B',
    authorNames: { A: '我', B: 'TA' } as AuthorNames,
    authorAvatars: { A: '', B: '' },
    failedAuthorAvatars: { A: '', B: '' },
    recapMemories: [] as RecapMemory[],
    recapDiaryDays: [] as RecapDiaryDay[],
    recapTurn: '' as '' | 'older' | 'newer',
    recapDetailsExpanded: false,
    recapPostcardOpen: false,
    collectionReelFeature: null as ReturnType<typeof featuredCollection>,
    recapHasReel: false,
    memoryReel: null as ReelState | null,
    reelInitialPaused: false,
    reelResumeLabel: '',
    reelLoading: false,
    reelHasMore: false,
    reelLoadMoreFailed: false,
    reelRestart: false,
    reelVolumeLabel: '',
    vinylPlayingId: '', vinylLoadingId: '', vinylPausedId: '',
    yearImprintState: 'idle' as 'idle' | 'loading' | 'ready' | 'failed',
    yearImprintAttempt: 0,
    yearImprintRefreshToken: 0,
    yearImprintInvalidateToken: 0,
    yearImprintCheckToken: 0,
    recapTimelineVersion: -1,
    reelPostcard: false,
    recapPostcard: { monthLabel: '', summaryLine: '', metaLine: '', imageUrl: '', caption: '', dateLabel: '' } as { monthLabel: string; summaryLine: string; metaLine: string; imageUrl: string; caption: string; dateLabel: string; location?: string; moodLabel?: string },
    ...({} as { recapIndexTarget?: string }),
    recapHasVoice: false,
    recapHasVideo: false,
    recapHasLive: false,
    recapMediaLookupExpanded: false,
    recapPreviewPhotoCount: 0,
    recapAlbumPhotos: [] as AlbumPhoto[],
    photoAlbumMode: false,
    feedAlbumCount: 0,
    albumReturnedKey: '',
    albumWindow: null as AlbumWindow | null,
    albumViewer: null as AlbumViewer | null,
    albumDayPanel: null as AlbumDayPanel | null,
    albumDayFilters: ['全部', ...ALBUM_DAY_MEDIA] as AlbumDayFilter[],
    // These fields are rendered only after the recap is opened.
    ...({} as {
      recapPhotoStart?: number
      recapPhotoOpening?: boolean
      recapPhotoPartial?: number
      recapPhotoListAvailable?: boolean
      recapPhotoCanResume?: boolean
    }),
    recapMemoriesFromCache: false,
    recapLoading: false,
    recapStatsLoading: false,
    recapSameDayLoading: false,
    recapDayPanel: null as RecapDayPanel | null,
    recapDayToggleRevision: 0,
    recapSameDayRetryWithPreview: false,
    recapSameDayNeedsStats: false,
    recapRetryRevision: 0,
    secondaryRetryRevision: 0,
    placeEntryRevision: 0,
    secondaryError: '',
    secondaryLoading: false,
    briefStats: { total: null as number | null },
    recapYear: 0,
    openingAnnualZine: false,
    recapMonth: 0,
    recapSavedMomentId: '',
    recapCurrentMonthKey: '',
    recapMonths: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12],
    recapMonthOccupancy: {} as Partial<Record<number, string>>,
    recapKnownMonth: 0,
    recapStats: null as RecapStats | null,
    recapAlbumMonths: [] as RecapAlbumMonth[],
    recapAlbumIndex: 0,
    recapControlRevision: 0,
    recapSwiperRevision: 0,
    recapYearPickerRevision: 0,
    recapEarliestConfirmedYear: 0,
    recapYearsError: false,
    recapYearsRetrying: false,
    recapYearsRetryRevision: 0,
    recapStatsFailed: false,
    recapPreviewFailed: false,
    recapTotalsChanged: false,
    recapAlbumCovers: {} as Record<string, RecapAlbumCover>,
    canReturnToRecapAlbum: false,
    footprintReturn: null as MomentsContext['footprintReturn'] | null,
    ...({} as { canReturnToCollections?: boolean }),
    collectionComposeTag: '' as MomentTag | '',
    collectionSearchReturnRevision: 0,
    collectionFeature: null as ReturnType<typeof featuredCollection>,
    collectionCoverVersion: 0,
    collectionTagTotal: 0,
    collectionPlaceTotal: 0,
    collectionSection: 'tags' as CollectionSection,
    collectionTagQuery: '',
    collectionTagMatches: null as CollectionTagVO[] | null,
    collectionTagQueryRevision: 0,
    collectionPlaceQuery: '',
    collectionPlaceMatches: null as CollectionPlaceVO[] | null,
    collectionPlaceHasMore: false,
    ...({} as {
      collectionPlaceQueryRevision?: number
      collectionPlaceBrowse?: { key: string; previous: string; next: string } | null
    }),
    hasCollectionsSnapshot: false,
    collections: { tags: [] as CollectionTagVO[], places: [] as CollectionPlaceVO[] } as CollectionsVO,
    embeddedMapState: 'idle' as 'idle' | 'loading' | 'ready' | 'failed',
    embeddedMapActivated: false,
    embeddedMapAttempt: 0,
    embeddedMapRefreshToken: 0,
    embeddedMapInvalidateToken: 0,
    embeddedMapCheckToken: 0,
    embeddedMapResetToken: 0,
    embeddedMapHideToken: 0,
    embeddedMapRestorePlaceId: '',
    embeddedMapRestoreToken: 0,
  },

  embeddedSelectedPlaceId: '',
  embeddedMapActivitySeq: 0,
  embeddedMapInvalidationSeq: 0,
  embeddedMapSessionKey: '',
  mapReturn: null as { placeId: string; scrollTop: number; isCurrent: () => boolean } | null,
  feedRevision: 0,
  pendingFeedRefreshes: new Map<string, number>(),
  searchRefresh: null as { revision: number; owner: string; spaceId: string | null | undefined; queryKey: string; done: Promise<void> } | null,
  continuationRefresh: null as { revision: number; done: Promise<void> } | null,
  continuationNeedsRefresh: false,
  timelineHadCursorOverlap: false,
  onThisDaySource: null as OnThisDaySource | null,
  onThisDayRequest: null as { owner: string; date: string; revalidate?: boolean } | null,
  onThisDayFailure: null as { owner: string; date: string; more: boolean } | null,
  onThisDayDate: '',
  onThisDayTimer: undefined as ReturnType<typeof setTimeout> | undefined,
  searchBlurTimer: undefined as ReturnType<typeof setTimeout> | undefined,
  pageVisible: false,
  secondaryRevision: 0,
  loadedQueryKey: '',
  nextCursor: undefined as MomentsCursor | null | undefined,
  timelineVersion: undefined as number | undefined,
  timelineCachedDate: undefined as string | undefined,
  rawMoments: [] as Moment[],
  rawMomentsOwner: '',
  loadedMomentIds: new Set<string>(),
  timelineStartDate: '',
  milestoneDates: new Set<string>(),
  timelineDirty: 'none' as 'none' | 'revalidate' | 'full',
  lastRefreshedAt: 0,
  lastFullRefreshAt: 0,
  likePending: new Map<string, { desired: boolean; revision: number }>(),
  likeReads: new Map<string, { revision: number }>(),
  likeRevision: 0,
  likeOwner: '',
  detailChannel: null as WechatMiniprogram.EventChannel | null,
  unloaded: false,
  mapDeletionNeedsRead: false,
  composeNavigation: null as symbol | null,
  mapVisitSaved: null as { isCurrent: () => boolean; changedPlace: boolean } | null,
  cancelComposeHandoff: null as (() => void) | null,
  confirmedLikes: new Map<string, { likedByMe: boolean; likeCount: number; revision: number }>(),
  collectionsLoaded: false,
  collectionsCache: null as { owner: string; snapshot: MomentCollections; cachedDate?: string } | null,
  renderedCollections: null as MomentCollections | null,
  collectionsReads: new Map<string, Promise<MomentCollections>>(),
  timelinePlaceCatalog: [] as (MomentCollectionPlace & { rowKey: string; chipAddress: string })[],
  activePull: null as { mode: ViewMode } | null,
  recapPullWork: null as Promise<void> | null,
  confirmedSpaceTotal: null as { owner: string; version?: number; total: number } | null,
  oldestRecapYear: undefined as number | null | undefined,
  recapYearsRevision: 0,
  recapYearsRead: null as Promise<void> | null,
  recapWarmTimer: undefined as ReturnType<typeof setTimeout> | undefined,
  recapWarmDirection: -1 as -1 | 1,
  recapCache: {} as Partial<Record<string, RecapCacheEntry>>,
  yearImprintTimer: undefined as ReturnType<typeof setTimeout> | undefined,
  yearImprintLazyListener: undefined as WechatMiniprogram.OnLazyLoadErrorCallback | undefined,
  yearImprintAttemptSeq: 0,
  embeddedMapTimer: undefined as ReturnType<typeof setTimeout> | undefined,
  embeddedMapLazyListener: undefined as WechatMiniprogram.OnLazyLoadErrorCallback | undefined,
  embeddedMapAttemptSeq: 0,
  collectionPlaceLimit: COLLECTION_PLACE_WINDOW_SIZE,
  timelineLayoutRevision: 0,
  timelineMeasurePending: null as { key: string; promise: Promise<{ cards: WechatMiniprogram.BoundingClientRectCallbackResult[]; scrollTop: number } | undefined> } | null,
  timelineMeasureCache: null as { key: string; at: number; layout: { cards: WechatMiniprogram.BoundingClientRectCallbackResult[]; scrollTop: number } | undefined } | null,
  vinylAudio: undefined as WechatMiniprogram.InnerAudioContext | undefined,
  vinylRequest: undefined as symbol | undefined,
  vinylInterruption: undefined as (() => void) | undefined,
  vinylCurrent: undefined as (() => boolean) | undefined,
  reelBookmark: null as (ReelState & { owner: string; view: ViewMode; cursorState?: RecapReelCursor | null; hasMore?: boolean; volumeLabel?: string }) | null,
  reelCursorState: null as RecapReelCursor | null,
  reelRequest: undefined as symbol | undefined,
  recapRequests: {} as Partial<Record<string, RecapRequest>>,
  feedAlbumPhotos: [] as AlbumPhoto[],
  albumIndex: new Map<string, number>(),
  albumLoadingTimer: undefined as ReturnType<typeof setTimeout> | undefined,
  albumReturnHighlightTimer: undefined as ReturnType<typeof setTimeout> | undefined,
  albumReturnHighlightToken: 0,
  albumPhotoAttempt: 0,
  albumDayScrollRevision: 0,
  albumDayScrollTop: 0,
  albumNativePreview: null as { attempt: number } | null,
  albumTouchStart: null as { x: number; y: number; attempt: number } | null,
  albumReturn: null as AlbumReturn | null,
  albumReturnRetry: null as { detail: AlbumReturn; feedRevision: number; scrollRevision: number } | null,
  recapDayReturn: null as { date: string; owner: string; visibility: number; scrollTop: number } | null,
  recapDayAttempt: 0,
  recapSameDayRequests: new Map<string, Promise<void>>(),
  recapSameDayRevision: 0,
  recapPreviewKey: '',
  recapOwnerRevision: 0,
  recapPhotoRequest: null as symbol | null,
  recapMapNavigation: null as symbol | null,
  zineNavigation: null as symbol | null,
  curatedNavigation: null as symbol | null,
  recapCoverAttempt: 0,
  failedRecapPreviews: new Map<string, Set<string>>(),

  knownCommentCounts: new Map<string, number>(),
  unconfirmedLikes: new Map<string, number>(),
  detailNavigation: null as symbol | null,
  checkingSession: false,
  visibilityRevision: 0,
  viewSwitchRevision: 0,
  scrollRestoreRevision: 0,
  pageScrollTop: 0,
  viewScrollOwner: undefined as string | undefined,
  viewScrollOffsets: {} as Partial<Record<ViewMode, number>>,
  albumTabBar: null as { setHidden: (hidden: boolean) => void } | null,
  albumGridLayout: null as AlbumGridLayout | null,
  albumGridMeasure: null as {
    token: symbol
    feedRevision: number
    visibilityRevision: number
    viewSwitchRevision: number
    start: number
    promise: Promise<AlbumGridLayout | null>
  } | null,
  recapAlbumReturn: null as RecapAlbumReturn | null,
  recapSearchReturn: null as CollectionSearchReturn | null,
  profileAuthorFilterOwner: '',
  filterEntry: null as TimelineFilterUndo | null,
  timelineFilterUndo: null as TimelineFilterUndo | null,
  recentTimelineSearches: [] as RecentTimelineSearch[],
  collectionOverviewReturn: null as CollectionOverviewReturn | null,
  collectionSearchReturn: null as CollectionSearchReturn | null,
  searchReturnRecovery: null as SearchReturnRecovery | null,
  collectionSearchRevision: 0,
  detailSearchReturn: null as DetailSearchReturn | null,
  detailReturnRetry: null as DetailReturnRetry | null,
  pendingMomentsContext: null as ReturnType<typeof takeMomentsContext>,

  authorAvatarScope: null as { owner: string; visibility: number; pending: Set<string>; failed: Map<string, string>; resigned: Map<string, string>; retried: Set<string>; lastFailureAt: number } | null,
  authorAvatarFiles: { A: '', B: '' },
  recapPostcardPreviewUntil: 0,
  albumViewportHeight: 800,
  albumScrollTimer: undefined as ReturnType<typeof setTimeout> | undefined,

  resetAuthorAvatarFailures() {
    const scope = this.authorAvatarScope
    if (!scope?.lastFailureAt || scope.owner !== this.currentLikeOwner()) return
    for (const [id, url] of scope.failed) {
      if (peekCachedUrl(id) === url) invalidateCachedUrl(id)
    }
    scope.failed.clear()
    scope.resigned.clear()
    scope.retried.clear()
    scope.lastFailureAt = 0
    this.setData({ failedAuthorAvatars: { A: '', B: '' } })
  },

  syncAuthorProfiles(myRole: Moment['authorRole']) {
    const owner = this.currentLikeOwner()
    if (this.authorAvatarScope?.owner !== owner || this.authorAvatarScope.visibility !== this.visibilityRevision) {
      this.authorAvatarScope = { owner, visibility: this.visibilityRevision, pending: new Set(),
        failed: this.authorAvatarScope?.owner === owner ? this.authorAvatarScope.failed : new Map(),
        resigned: this.authorAvatarScope?.owner === owner ? this.authorAvatarScope.resigned : new Map(),
        retried: this.authorAvatarScope?.owner === owner ? this.authorAvatarScope.retried : new Set(),
        lastFailureAt: this.authorAvatarScope?.owner === owner ? this.authorAvatarScope.lastFailureAt : 0 }
    }
    const scope = this.authorAvatarScope
    const couple = getCouple()
    const partnerRole = myRole === 'A' ? 'B' : 'A'
    const authorNames = {
      A: couple?.memberA?.nickname?.trim() || (myRole === 'A' ? '我' : 'TA'),
      B: couple?.memberB?.nickname?.trim() || (myRole === 'B' ? '我' : 'TA'),
    }
    const avatarA = couple?.memberA?.avatarUrl
    const avatarB = couple?.memberB?.avatarUrl
    this.authorAvatarFiles = { A: avatarA ?? '', B: avatarB ?? '' }
    const cachedAvatar = (id?: string) => {
      const url = id ? peekCachedUrl(id) : ''
      return id && scope.failed.get(id) === url ? '' : url
    }
    const authorAvatars = { A: cachedAvatar(avatarA), B: cachedAvatar(avatarB) }
    const authorFilterLabels = { me: authorNames[myRole], partner: authorNames[partnerRole], '': '' }
    const beforeNames = this.data.authorNames
    const beforeAvatars = this.data.authorAvatars
    const patch: Record<string, unknown> = {}
    if (myRole !== this.data.myRole) Object.assign(patch, { myRole, partnerRole })
    if (authorNames.A !== beforeNames.A || authorNames.B !== beforeNames.B || myRole !== this.data.myRole) {
      Object.assign(patch, { authorNames, authorFilterLabels })
      this.data.rows.forEach((row, index) => {
        if (row.type !== 'moment') return
        const name = authorNames[row.scene.role]
        if (row.scene.author !== name) patch[`rows[${index}].scene.author`] = name
      })
      patch.onThisDay = this.data.onThisDay.map(ticket => ({ ...ticket,
        author: historyAuthor(ticket.authorRole, myRole, authorNames),
      }))
      if (this.data.recapDiaryDays.length) {
        Object.assign(patch, this.recapDiaryData(this.data.recapMemories, this.data.recapStats, authorNames, myRole))
      }
      if (this.data.hasRecentSearches) Object.assign(patch, this.recentSearchChoicesPatch(this.loadedQueryKey, authorFilterLabels))
      const undo = this.timelineFilterUndo
      if (undo && this.data.filterUndoSummary) patch.filterUndoSummary = timelineFilterSummary(undo.selection, authorFilterLabels)
    }
    if (authorAvatars.A !== beforeAvatars.A || authorAvatars.B !== beforeAvatars.B) {
      Object.assign(patch, { authorAvatars, failedAuthorAvatars: {
        A: authorAvatars.A === beforeAvatars.A ? this.data.failedAuthorAvatars.A : '',
        B: authorAvatars.B === beforeAvatars.B ? this.data.failedAuthorAvatars.B : '',
      } })
    }
    if (Object.keys(patch).length) this.setData(patch)
    this.resolveAuthorAvatars([avatarA, avatarB].filter((id): id is string =>
      !!id?.startsWith('cloud://') && !scope.retried.has(id) && !cachedAvatar(id)))
  },

  resolveAuthorAvatars(fileIDs: string[]) {
    const scope = this.authorAvatarScope
    if (!scope?.owner || this.unloaded || !this.pageVisible || scope.owner !== this.currentLikeOwner()) return
    const ids = [...new Set(fileIDs)].filter(id => !scope.pending.has(id) && !scope.retried.has(id))
    if (!ids.length) return
    const session = getSession()
    const sessionGuard = session?.status === 'ready' && session.coupleId ? captureCoupleWriteSession() : null
    ids.forEach(id => {
      if (scope.failed.has(id) && peekCachedUrl(id) === scope.failed.get(id)) invalidateCachedUrl(id)
      scope.pending.add(id)
    })
    const clearPending = () => ids.forEach(id => scope.pending.delete(id))
    const receiveUrls = (urls: Record<string, string>) => {
      clearPending()
      if (this.authorAvatarScope !== scope || !this.pageVisible || this.visibilityRevision !== scope.visibility ||
          this.currentLikeOwner() !== scope.owner || (sessionGuard && !sessionGuard.getCurrent())) return
      if (ids.some(id => !urls[id] || urls[id] === scope.failed.get(id))) scope.lastFailureAt = Date.now()
      const couple = getCouple()
      const patch: Record<string, string> = {}
      for (const role of ['A', 'B'] as const) {
        const id = (role === 'A' ? couple?.memberA : couple?.memberB)?.avatarUrl
        const url = id && urls[id]
        if (id && url && url !== scope.failed.get(id)) {
          if (scope.failed.has(id)) scope.resigned.set(id, url)
          patch[`authorAvatars.${role}`] = url
          patch[`failedAuthorAvatars.${role}`] = ''
        }
      }
      if (Object.keys(patch).length) this.setData(patch)
    }
    void resolveCloudUrls(ids).then(receiveUrls, () => receiveUrls({}))
  },

  onAuthorAvatarError(e: WechatMiniprogram.BaseEvent) {
    const { role, src } = e.currentTarget.dataset as { role?: string; src?: string }
    const scope = this.authorAvatarScope
    if ((role !== 'A' && role !== 'B') || !src || !this.pageVisible || !scope ||
        scope.owner !== this.currentLikeOwner() || this.data.authorAvatars[role] !== src ||
        this.data.failedAuthorAvatars[role] === src) return
    const couple = getCouple()
    const fileID = (role === 'A' ? couple?.memberA : couple?.memberB)?.avatarUrl
    if ((fileID ?? '') !== this.authorAvatarFiles[role]) return
    scope.lastFailureAt = Date.now()
    // The image reports the signed URL, while the cache indexes by fileID.
    invalidateCachedUrl(src)
    if (fileID?.startsWith('cloud://') && !scope.pending.has(fileID)) invalidateCachedUrl(fileID)
    this.setData({ [`failedAuthorAvatars.${role}`]: src })
    if (fileID?.startsWith('cloud://') && !scope.retried.has(fileID)) {
      scope.failed.set(fileID, src)
      if (scope.resigned.get(fileID) === src) scope.retried.add(fileID)
      else this.resolveAuthorAvatars([fileID])
    }
  },

  onThemeBoundary() {
    const themeId = getThemeId()
    if (themeId !== this.data.themeId) this.setAlbumHeaderData({ themeId })
  },

  async onShow() {
    (this.getTabBar?.() as { syncTab?: (index: number) => void } | undefined)?.syncTab?.(1)
    this.pageVisible = true
    const now = new Date()
    const returningFromPostcard = this.recapPostcardPreviewUntil > now.getTime()
    this.onRecapPostcardPreviewCancel()
    const failureAt = this.authorAvatarScope?.lastFailureAt
    if (failureAt && now.getTime() - failureAt > 30_000) this.resetAuthorAvatarFailures()
    const role = getSession()?.role
    if (role === 'A' || role === 'B') this.syncAuthorProfiles(role)
    this.composeNavigation = null
    this.detailNavigation = null
    this.recapMapNavigation = null
    this.zineNavigation = null
    if (this.data.openingAnnualZine) this.setData({ openingAnnualZine: false })
    this.curatedNavigation = null
    const detailSearch = this.detailSearchReturn
    if (detailSearch && detailSearch.visibility !== this.visibilityRevision - 1) this.detailSearchReturn = null
    const day = todayKey(now)
    const crossedDay = Boolean(this.onThisDayDate && this.onThisDayDate !== day)
    this.syncTimelineDay(day)
    this.clearExpiredOnThisDay(day)
    if (this.onThisDayFailure && !this.hasCurrentOnThisDayFailure(this.currentLikeOwner(), day)) {
      this.onThisDayFailure = null
      this.setAlbumHeaderData({ onThisDayError: false, onThisDayRetrying: false })
    }
    this.scheduleOnThisDayUpdate(now)
    const pending = takeMomentsContext()
    if (pending) this.pendingMomentsContext = pending
    const headerPatch: WechatMiniprogram.IAnyObject = {}
    const showingAlbum = this.data.bootState === 'ready' && Boolean(this.data.albumViewer)
    syncTheme(this, { skipNavColor: showingAlbum })
    const themeId = getThemeId()
    const viewTabsHeight = this.getMomentsNavHeight(false)
    if (themeId !== this.data.themeId) headerPatch.themeId = themeId
    if (viewTabsHeight !== this.data.viewTabsHeight) headerPatch.viewTabsHeight = viewTabsHeight
    if (showingAlbum && this.data.albumViewer) {
      this.setAlbumTabBarHidden(true)
      if (this.data.albumViewer.state === 'loading' && !this.data.albumViewer.showLoading) {
        this.delayAlbumLoading(this.data.albumViewer.attempt)
      }
      const navHeight = this.getMomentsNavHeight()
      if (navHeight !== this.data.albumViewer.navHeight) headerPatch['albumViewer.navHeight'] = navHeight
    }
    if (Object.keys(headerPatch).length) this.setAlbumHeaderData(headerPatch)
    if (returningFromPostcard && this.data.recapPostcardOpen && this.data.bootState === 'ready' &&
        (this.data.viewMode === 'recap' || this.data.viewMode === 'collections') &&
        this.likeOwner === this.currentLikeOwner() && !this.pendingMomentsContext) {
      if (this.data.viewMode === 'recap') this.beginYearImprintLoad(true)
      return
    }
    const prevMapActivity = this.embeddedMapActivitySeq
    this.cancelComposeHandoff?.()
    this.cancelComposeHandoff = null
    const savedVisit = this.mapVisitSaved
    this.mapVisitSaved = null
    const visibility = this.visibilityRevision
    const photoReturn = this.albumReturn
    const dayPanel = photoReturn?.dayPanel
    const checkingDay = dayPanel && photoReturn.visibility === visibility - 1 &&
      this.data.albumViewer?.attempt === photoReturn.attempt && this.data.albumDayPanel?.attempt === dayPanel.attempt
      ? { date: dayPanel.date, attempt: dayPanel.attempt, state: 'loading' as const, entries: [] } : null
    if (checkingDay) this.setAlbumDayPanel(checkingDay)
    await this.loadPage(crossedDay)
    if (checkingDay && this.data.albumDayPanel?.attempt === checkingDay.attempt &&
        this.data.albumDayPanel.state === 'loading') this.setAlbumDayPanel({ ...checkingDay, state: 'failed' })
    if (this.albumReturn === photoReturn) this.albumReturn = null
    if (this.detailSearchReturn === detailSearch) this.detailSearchReturn = null
    if (visibility === this.visibilityRevision && this.data.bootState === 'ready' && this.data.viewMode === 'map') {
      if (savedVisit?.isCurrent()) {
        if (savedVisit.changedPlace) wx.showToast({ title: '已保存，地点已更改', icon: 'none' })
        this.embeddedMapActivitySeq++
        this.setData({ embeddedMapRefreshToken: this.data.embeddedMapRefreshToken + 1 })
      } else if (this.embeddedMapActivitySeq === prevMapActivity) {
        this.beginEmbeddedMapLoad(true)
      }
    }
  },

  onHide() {
    const reel = this.data.memoryReel
    if (reel) {
      const player = this.selectComponent?.('#moments-reel')?.data
      const index = player?.index ?? reel.index
      this.rememberReelFrame({ index, slide: reel.slides[index], ambient: player?.ambientMode ?? reel.ambient,
        pace: player?.duration == null ? reel.pace : player.duration === 3200 ? 'brisk' : 'slow' })
    }
    this.pageVisible = false
    this.timelineLayoutRevision++
    this.timelineMeasureCache = null
    cancelCuratedSheet(this, true)
    this.suspendMemoryReel()
    if (this.reelBookmark && !this.detailNavigation && !this.recapPostcardPreviewUntil) {
      wx.nextTick?.(() => {
        const pages = typeof getCurrentPages === 'function' ? getCurrentPages() : []
        const route = pages[pages.length - 1]?.route
        if (!this.unloaded && !this.pageVisible && (route === 'pages/home/home' || route === 'pages/profile/profile')) {
          this.onCloseMemoryReel()
          if (this.data.reelPostcard) this.onCloseRecapPostcard()
        }
      })
    }
    this.stopVinyl()
    this.clearAlbumLoading()
    this.clearAlbumReturnHighlight()
    this.cancelYearImprintLoad(false)
    this.cancelEmbeddedMapLoad(false)
    this.albumGridMeasure = null
    // Keep the marker for the whole native visit once it has hidden the page.
    this.recapPostcardPreviewUntil = this.recapPostcardPreviewUntil > Date.now() ? Infinity : 0
    this.stopAlbumScrollUpdate()
    if (this.data.albumViewer) this.setAlbumTabBarHidden(false)
    this.stopActivePull()
    this.curatedNavigation = null
    this.detailReturnRetry = null
    this.albumReturnRetry = null
    this.albumNativePreview = null
    this.cancelRecapDayRead()
    const albumDay = this.data.albumDayPanel
    if (albumDay?.state === 'loading') this.setData({ albumDayPanel: { ...albumDay, state: 'failed' } })
    this.stopOnThisDayUpdates()
    this.visibilityRevision++
    this.pendingMomentsContext = null
    this.setAlbumHeaderData({
      ...this.retireTimelineControls(),
      ...(this.data.awaitingSearch ? { awaitingSearch: false } : {}),
      ...(this.data.viewMode === 'recap' ? this.retireRecapControls({ keepPhotoNotice: true, keepPostcard: true }) : {}),
      secondaryRetryRevision: this.data.secondaryRetryRevision + 1,
      placeEntryRevision: this.data.placeEntryRevision + 1,
      ...(this.data.collectionSearchReturnRevision ? { collectionSearchReturnRevision: ++this.collectionSearchRevision } : {}),
      embeddedMapHideToken: this.data.embeddedMapHideToken + 1,
      placeMonthPickerRevision: this.data.placeMonthPickerRevision + 1,
    })
  },

  onUnload() {
    cancelCuratedSheet(this)
    this.onCloseMemoryReel()
    this.stopVinyl()
    this.clearAlbumLoading()
    this.clearAlbumReturnHighlight()
    this.cancelYearImprintLoad(false)
    this.cancelEmbeddedMapLoad(false)
    this.timelineLayoutRevision++
    this.timelineMeasureCache = null
    this.cancelRecapWarmup()
    this.albumGridMeasure = null
    this.stopAlbumScrollUpdate()
    this.onCloseRecapPostcard()
    if (this.data.albumViewer) this.setAlbumTabBarHidden(false)
    this.cancelComposeHandoff?.()
    this.cancelComposeHandoff = null
    this.mapVisitSaved = null
    this.stopActivePull()
    this.pageVisible = false
    this.curatedNavigation = null
    this.unloaded = true
    if (this.searchBlurTimer !== undefined) {
      clearTimeout(this.searchBlurTimer)
      this.searchBlurTimer = undefined
    }
    this.recapPhotoRequest = null
    this.recapSearchReturn = null
    this.detailSearchReturn = null
    this.detailReturnRetry = null
    this.timelineFilterUndo = null
    this.recentTimelineSearches = []
    this.collectionOverviewReturn = null
    this.collectionSearchReturn = null
    this.searchReturnRecovery = null
    this.mapReturn = null
    this.composeNavigation = null
    this.detailNavigation = null
    this.detailChannel = null
    this.visibilityRevision++
    this.stopOnThisDayUpdates()
    this.onThisDayRequest = null
    this.secondaryRevision++
    this.recapYearsRevision++
    this.recapYearsRead = null
    this.recapRequests = {}
    this.recapSameDayRequests = new Map()
  },

  stopOnThisDayUpdates() {
    if (this.onThisDayTimer !== undefined) clearTimeout(this.onThisDayTimer)
    this.onThisDayTimer = undefined
  },

  syncTimelineDay(day: string) {
    if (day === this.data.timelineDayEnd) return
    const patch: WechatMiniprogram.IAnyObject = { timelineDayEnd: day }
    const locked = new Map(this.rawMoments.filter(m => m.capsuleLocked).map(m => [m.id, m]))
    if (locked.size) this.data.rows.forEach((row, index) => {
      const moment = row.type === 'moment' && locked.get(row.key)
      if (moment) patch[`rows[${index}].scene.capsuleDaysLeft`] = capsuleCountdown(moment, day)
    })
    this.setData(patch)
  },

  scheduleOnThisDayUpdate(now: Date) {
    if (this.onThisDayTimer !== undefined) clearTimeout(this.onThisDayTimer)
    const day = todayKey(now)
    const midnight = Date.parse(`${day}T00:00:00+08:00`) + 24 * 60 * 60 * 1000
    this.onThisDayTimer = setTimeout(() => {
      if (!this.pageVisible) return
      const currentTime = new Date()
      const currentDay = todayKey(currentTime)
      this.syncTimelineDay(currentDay)
      if (this.onThisDayDate !== currentDay) {
        this.clearExpiredOnThisDay(currentDay)
        this.refreshOnThisDay()
      }
      if (this.data.bootState === 'ready' && currentDay.slice(0, 7) !== this.data.recapCurrentMonthKey) {
        this.updateRecapYears(true, currentDay)
      }
      this.scheduleOnThisDayUpdate(currentTime)
    }, midnight - now.getTime())
  },

  clearExpiredOnThisDay(day: string) {
    this.onThisDayDate = day
    if (this.onThisDaySource && this.onThisDaySource.date !== day) {
      this.onThisDaySource = null
      this.setAlbumHeaderData({ onThisDay: [], onThisDayHasMore: false, onThisDayLoadingMore: false })
    }
    if (this.onThisDayFailure && this.onThisDayFailure.date !== day) {
      this.onThisDayFailure = null
      this.setAlbumHeaderData({ onThisDayError: false, onThisDayRetrying: false })
    }
  },

  canShowOnThisDay() {
    const { viewMode, hasActiveFilters, filterTag, searchActive } = this.data
    return viewMode === 'timeline' && !hasActiveFilters && !filterTag && !searchActive
  },

  hasCurrentOnThisDayFailure(owner: string, date: string) {
    return this.onThisDayFailure?.date === date && this.onThisDayFailure.owner === owner
  },

  onRetryOnThisDay(e: WechatMiniprogram.BaseEvent) {
    const failure = this.onThisDayFailure
    if (e.currentTarget.dataset.retryRevision !== this.data.onThisDayRetryRevision || this.data.onThisDayRetrying ||
        !failure || failure.owner !== this.currentLikeOwner() || failure.date !== todayKey()) return
    this.refreshOnThisDay(true, failure.more, true)
  },

  onMoreOnThisDay() {
    if (this.data.onThisDayHasMore && !this.data.onThisDayError) this.refreshOnThisDay(true, true, true)
  },

  refreshOnThisDay(force = false, more = false, firstScreen = false) {
    if (!this.pageVisible || this.checkingSession || this.data.bootState !== 'ready' ||
        (!firstScreen && !this.data.feedLoaded) || !this.canShowOnThisDay()) return
    const date = todayKey()
    this.clearExpiredOnThisDay(date)
    const owner = this.currentLikeOwner()
    if (!owner || owner !== this.likeOwner) return
    if (this.onThisDayRequest?.date === date && this.onThisDayRequest.owner === owner) return
    const source = this.onThisDaySource
    const currentSource = source?.owner === owner && source.date === date ? source : null
    const failure = this.hasCurrentOnThisDayFailure(owner, date) ? this.onThisDayFailure : null
    if (!force && !failure && currentSource && !currentSource.invalidated) return
    const continuation = (force ? more : failure?.more) && (currentSource?.cursor || currentSource?.remaining?.length)
      ? currentSource : null
    const request = { owner, date, revalidate: false }
    this.onThisDayRequest = request
    if (continuation || failure) {
      this.setAlbumHeaderData({ onThisDayLoadingMore: Boolean(continuation), onThisDayRetrying: Boolean(failure) })
    }
    // Changing filters invalidates the request. Hiding the strip alone preserves its snapshot.
    const isCurrent = () => this.onThisDayRequest === request && !request.revalidate && date === todayKey() &&
      owner === this.currentLikeOwner() && this.data.bootState === 'ready'
    const remaining = continuation?.remaining
    const response = remaining ? Promise.resolve(null) : continuation ?
      getOnThisDayMoments(date, continuation.cursor, continuation.version) : getOnThisDayMoments()
    void response.then(page => {
      if (!isCurrent()) return
      if (page && !Array.isArray(page) && (page.changed || page.date !== date ||
          (continuation && page.timelineVersion !== continuation.version))) {
        this.onThisDaySource = null
        this.setAlbumHeaderData({ onThisDay: [], onThisDayHasMore: false })
        throw new Error('那年今日已更新')
      }
      const next: OnThisDaySource = { ...request }
      let tickets: OnThisDayTicket[]
      if (!page || Array.isArray(page)) {
        const history = remaining ?? this.legacyOnThisDayTickets(page ?? [], date)
        tickets = history.slice(0, ON_THIS_DAY_LEGACY_PAGE_SIZE)
        next.remaining = history.slice(ON_THIS_DAY_LEGACY_PAGE_SIZE)
      } else {
        next.cursor = page.nextCursor ?? undefined
        next.version = page.timelineVersion
        tickets = this.onThisDayTickets(page)
      }
      // If the cloud rolled back during pagination, restart from the legacy first page.
      const append = continuation && !Array.isArray(page)
      const visible = append ? this.data.onThisDay : []
      const onThisDay = [...visible]
      const ids = new Set(visible.map(item => item.id))
      for (const ticket of tickets) {
        if (ids.has(ticket.id) || this.data.deletedMoments[ticket.id] === true) continue
        ids.add(ticket.id)
        onThisDay.push({ ...ticket, author: historyAuthor(ticket.authorRole, this.data.myRole, this.data.authorNames) })
      }
      this.onThisDaySource = next
      this.onThisDayFailure = null
      this.setAlbumHeaderData({
        onThisDay,
        onThisDayHasMore: Boolean(next.cursor || next.remaining?.length), onThisDayError: false,
      })
    }).catch(() => {
      if (!isCurrent()) return
      this.onThisDayFailure = { ...request, more: Boolean(continuation && this.onThisDaySource === continuation) }
      this.setAlbumHeaderData({ onThisDayError: true, onThisDayRetryRevision: this.data.onThisDayRetryRevision + 1 })
    }).finally(() => {
      if (this.onThisDayRequest !== request) return
      this.onThisDayRequest = null
      if (continuation || failure) this.setAlbumHeaderData({ onThisDayLoadingMore: false, onThisDayRetrying: false })
      if (request.revalidate && owner === this.currentLikeOwner() && date === todayKey()) this.refreshOnThisDay(true)
    })
  },

  legacyOnThisDayTickets(list: Moment[], date: string): OnThisDayTicket[] {
    const myRole = getSession()?.role
    return list.flatMap(moment => {
      const { id, momentDate } = moment
      if (!id || moment.kind === 'system' || !isHistoricalDate(momentDate, date)) return []
      const coverUrl = moment.previewImages?.find(url => typeof url === 'string' && url.trim()) || moment.coverUrl?.trim() || ''
      const hasPhotos = Boolean(moment.images?.length)
      const hasLive = Boolean(moment.livePhotos?.length)
      const hasVideo = Boolean(moment.videos?.length)
      const hasVoice = Array.isArray(moment.voices) && moment.voices.some(voice =>
        typeof voice?.fileID === 'string' && voice.fileID.trim().length > 0,
      )
      return [{
        id, year: momentDate.slice(0, 4), md: momentDate.slice(5).replace('-', '.'),
        authorRole: moment.authorRole, author: historyAuthor(moment.authorRole, myRole, this.data.authorNames),
        content: historyExcerpt(moment.content), coverUrl,
        hasPhotos, hasLive, hasVideo, showPhotoPlaceholder: !coverUrl && hasPhotos,
        ...(hasVoice ? { hasVoice: true as const } : {}),
        hasVideoCover: Boolean(coverUrl && hasVideo && !hasPhotos && !moment.livePhotos?.some(photo => photo.cover) && moment.videoCover),
        storedPreviews: moment.storedPreviewURLs?.includes(coverUrl) ? { [coverUrl]: true } : undefined,
        previewOriginals: moment.previewOriginals?.[coverUrl] ? { [coverUrl]: moment.previewOriginals[coverUrl] } : undefined,
      }]
    })
  },

  onThisDayTickets(page: OnThisDayPage): OnThisDayTicket[] {
    const myRole = getSession()?.role
    return page.items.filter(item => item.id && isHistoricalDate(item.momentDate, page.date)).map(item => ({
      id: item.id, year: item.momentDate.slice(0, 4), md: item.momentDate.slice(5).replace('-', '.'),
      authorRole: item.authorRole, author: historyAuthor(item.authorRole, myRole, this.data.authorNames),
      content: historyExcerpt(item.content), coverUrl: item.coverUrl,
      hasPhotos: item.hasPhoto, hasLive: item.hasLive, hasVideo: item.hasVideo, hasVideoCover: item.hasVideoCover,
      showPhotoPlaceholder: !item.coverUrl && item.hasPhoto,
      ...(item.hasVoice === true ? { hasVoice: item.hasVoice } : {}),
      ...(item.coverOriginal && item.coverUrl ? {
        storedPreviews: { [item.coverUrl]: true }, previewOriginals: { [item.coverUrl]: item.coverOriginal },
      } : {}),
    }))
  },

  onEntryNavigationFailed() {
    if (this.unloaded || this.data.bootState === 'offline') return
    this.showEntryError()
  },

  showEntryError() {
    cancelCuratedSheet(this, true)
    this.closeAlbumViewer()
    this.setData({
      bootState: 'offline', loading: false, loadingMore: false, loadError: '暂时连不上，请稍后重试',
      recapPostcardOpen: false,
      feedRetryRevision: this.data.feedRetryRevision + 1,
      secondaryRetryRevision: this.data.secondaryRetryRevision + 1,
    })
    this.trimTimelineLikes()
  },

  async loadPage(crossedDay = false, afterFeedRender?: () => void, deletionAnchor?: Promise<TimelineAnchor | undefined>) {
    if (this.checkingSession || this.data.bootState === 'redirecting') return
    this.checkingSession = true
    const visibility = this.visibilityRevision
    const scrollRevision = this.scrollRestoreRevision
    const detailSearch = this.detailSearchReturn?.visibility === visibility - 1 ? this.detailSearchReturn : null
    const albumReturn = this.albumReturn?.visibility === visibility - 1 ? this.albumReturn : null
    if (peekMomentsListStale()) {
      this.feedRevision++
    }
    const firstSearchRevision = this.feedRevision + (this.data.loading ? 0 : 1)
    if (this.data.bootState !== 'ready') this.setData({ bootState: 'checking' })
    let state
    let context: MomentsContext | null = null
    try {
      state = await ensureCloudReadyState(() => !this.unloaded && this.data.bootState !== 'offline')
      if (state === 'ready') {
        while (this.pendingMomentsContext) {
          const pending = this.pendingMomentsContext
          const result = await pending
          if (pending !== this.pendingMomentsContext) continue
          this.pendingMomentsContext = null
          // 确认目标页会话后，再决定是否应用来源页的筛选。
          context = result?.isCurrent?.() === false ? null : result
        }
      }
    } finally {
      this.checkingSession = false
    }
    if (this.unloaded || this.data.bootState === 'offline') return
    if (state === 'offline') return this.showEntryError()
    this.setData({ bootState: state })
    if (state === 'redirecting') {
      cancelCuratedSheet(this, true)
      this.closeAlbumViewer()
      this.pendingMomentsContext = null
      return
    }
    const momentsStale = consumeMomentsListStale()
    if (momentsStale) this.invalidateYearHeatmap(this.data.viewMode === 'recap')
    const mapRefreshNeeded = momentsStale || (this.data.viewMode === 'map' && this.mapDeletionNeedsRead)
    const stale = mapRefreshNeeded ||
      Object.keys(this.data.pendingPlaceScenes).length > 0
    if (context?.mode === 'recap') {
      if (this.data.viewMode === 'timeline' && !this.recapSearchReturn?.openedAlbum) {
        this.recapSearchReturn = this.captureSearchReturn()
      }
      consumeMomentsScrollTop()
      const sameMonth = !context.recapMonth || (context.recapMonth.year === this.data.recapYear &&
        context.recapMonth.month === this.data.recapMonth)
      if (this.data.viewMode === 'recap' && !sameMonth) {
        wx.pageScrollTo({ scrollTop: 0, duration: 0 })
      }
      this.recapAlbumReturn = null
      this.closeAlbumViewer()
      this.setData({
        ...this.retireTimelineControls(), ...this.retireRecapControls({ keepPostcard: sameMonth }),
        ...(this.data.timelineFiltersOpen ? { timelineFiltersOpen: false } : {}),
        viewMode: 'recap', canReturnToRecapAlbum: false, recapDayPanel: null, recapSavedMomentId: '', recapDetailsExpanded: false,
      })
    } else if (context) {
      this.recapSearchReturn = null
      this.closeAlbumViewer()
      this.clearCollectionOverviewReturn()
      this.clearCollectionSearchReturn()
      this.mapReturn = null
      if (this.data.recapSavedMomentId) this.setData({ recapSavedMomentId: '' })
      if (context.mode === 'search' || context.tagBrowse || context.authorFilter) consumeMomentsScrollTop()
      if (context.tagBrowse || context.authorFilter) this.searchReturnRecovery = null
      this.applyMomentsContext(context)
    }
    const likeOwner = this.currentLikeOwner()
    if (this.profileAuthorFilterOwner && this.profileAuthorFilterOwner !== likeOwner) {
      this.profileAuthorFilterOwner = ''
      consumeMomentsScrollTop()
      this.setData({ ...this.retireTimelineControls(), authorFilter: '' })
    }
    // A search action can load the current feed while the session check waits.
    const searchRefresh = this.searchRefresh
    const matchingSearch = searchRefresh && searchRefresh.revision >= firstSearchRevision &&
      searchRefresh.revision === this.feedRevision && searchRefresh.queryKey === JSON.stringify(this.feedFilters())
      ? searchRefresh : null
    const likeOwnerChanged = likeOwner !== this.likeOwner || Boolean(matchingSearch &&
      (matchingSearch.owner !== likeOwner || matchingSearch.spaceId !== getSession()?.coupleId))
    if (likeOwnerChanged) {
      this.stopVinyl()
      this.closeAlbumViewer()
      this.clearTimelineFilterUndo()
      if (!context && this.data.footprintReturn) this.setData({ footprintReturn: null })
      this.clearRecentTimelineSearches()
      this.clearCollectionOverviewReturn()
      this.clearCollectionSearchReturn()
      this.mapReturn = null
      if (detailSearch) consumeMomentsScrollTop()
      if (this.likeOwner) {
        this.loadedQueryKey = ''
        this.onThisDaySource = null
        this.onThisDayRequest = null
        this.onThisDayFailure = null
        this.setData({
          ...RITUAL_FILTER_DEFAULTS,
          briefStats: { total: null }, onThisDay: [], onThisDayHasMore: false, onThisDayLoadingMore: false,
          onThisDayError: false, onThisDayRetrying: false,
          ...(!context?.tagBrowse ? { tagBrowseSource: null } : {}),
          tagFilterRevision: (this.data.tagFilterRevision ?? 0) + 1,
          placeMonthPickerRevision: this.data.placeMonthPickerRevision + 1,
        })
      }
      this.likeOwner = likeOwner
      this.oldestRecapYear = undefined
      this.recapYearsRevision++
      this.recapYearsRead = null
      this.setData({ recapEarliestConfirmedYear: 0, recapYearsError: false, recapYearsRetrying: false, pendingPlaceScenes: {}, deletedMoments: {},
        ...(this.data.searchBarOpen != null ? { searchBarOpen: null } : {}),
      })
      this.mapDeletionNeedsRead = false
      this.likePending = new Map()
      this.likeReads = new Map()
      this.confirmedLikes.clear()
      this.unconfirmedLikes.clear()
      this.knownCommentCounts.clear()
      this.detailChannel = null
    }
    if (likeOwnerChanged || stale) {
      this.confirmedSpaceTotal = null
      this.collectionsReads = new Map()
      if (likeOwnerChanged) {
        this.collectionsCache = null
        this.renderedCollections = null
        this.embeddedSelectedPlaceId = ''
        this.setData({
          collectionFeature: null, collectionCoverVersion: 0, emptyPlaceChoices: [], placeSearchOriginal: '',
          collectionReelFeature: null, collections: { tags: [], places: [] }, collectionTagTotal: 0, collectionPlaceTotal: 0, hasCollectionsSnapshot: false,
          collectionSection: 'tags', collectionTagQuery: '', collectionTagMatches: null,
          collectionPlaceQuery: '', collectionPlaceMatches: null,
          placeEntryRevision: this.data.placeEntryRevision + 1,
          embeddedMapResetToken: this.data.embeddedMapResetToken + 1,
          embeddedMapRestorePlaceId: '',
        })
      }
      this.invalidateRecap(!likeOwnerChanged)
    }
    const recapTarget = context?.mode === 'recap' ? context.recapMonth : undefined
    this.syncAuthorProfiles(getIdentity().role)
    this.setData({
      startDate: getCouple()?.startDate ?? '',
      ...(recapTarget ? { recapYear: recapTarget.year, recapMonth: recapTarget.month,
        recapSavedMomentId: recapTarget.savedMomentId ?? '' } : {}),
    })
    this.updateRecapYears(!likeOwnerChanged || Boolean(recapTarget))
    if (context?.mode === 'search' && !context.keyword) {
      this.invalidateSecondaryViews()
      this.feedRevision++
      this.loadedQueryKey = ''
      this.onThisDayRequest = null
      const controls = this.retireTimelineControls()
      this.setData({
        ...controls,
        awaitingSearch: true, searchInputFocused: false, hasActiveFilters: false, filterTagLabel: '',
        rows: [], timelineMonths: [], ...this.resetAlbumPhotos(), feedLoaded: false, empty: true, hasMore: false, skip: 0, total: 0,
        loading: false, loadingMore: false, loadError: '', loadMoreError: '',
        pendingSearchKeyword: '', resultSearchKeyword: '', searchResultCount: 0,
        onThisDay: [], onThisDayHasMore: false, onThisDayLoadingMore: false, onThisDayError: false, onThisDayRetrying: false,
        ...this.recentSearchChoicesPatch(JSON.stringify(this.feedFilters())),
      }, () => this.focusRenderedSearchInput(controls.searchControlRevision))
      if (this.pageScrollTop > 0) wx.pageScrollTo({ scrollTop: 0, duration: 0 })
      return
    }
    const stripOnly = this.canShowOnThisDay() &&
      (crossedDay || this.hasCurrentOnThisDayFailure(likeOwner, todayKey()))
    const continuationRefresh = this.data.viewMode === 'timeline' && this.continuationRefresh?.revision === this.feedRevision
      ? this.continuationRefresh : null
    const activeRefresh = !context && !stale && !likeOwnerChanged && !this.data.loadError &&
      (this.data.loading || this.data.feedLoaded) ? matchingSearch ?? continuationRefresh : null
    const detailQueryKey = !context && !likeOwnerChanged && detailSearch?.owner === likeOwner &&
      this.data.viewMode === 'timeline' && detailSearch.queryKey === JSON.stringify(this.feedFilters())
      ? detailSearch.queryKey : null
    const detailRestoreRevision = this.feedRevision
    const canRestoreDetail = (revision: number) => Boolean(detailQueryKey) && this.pageVisible &&
      revision === this.feedRevision && visibility === this.visibilityRevision && scrollRevision === this.scrollRestoreRevision &&
      this.data.viewMode === 'timeline' && this.currentLikeOwner() === likeOwner &&
      detailQueryKey === JSON.stringify(this.feedFilters())
    const restoreDetail = async (revision: number) => {
      if (!detailSearch || !canRestoreDetail(revision)) return
      const anchor = await detailSearch.anchor
      if (canRestoreDetail(revision)) await this.restoreTimelineAnchor(anchor, () => canRestoreDetail(revision))
    }
    const returningToAlbum = !context && !likeOwnerChanged && albumReturn && this.isCurrentAlbumReturn(albumReturn) &&
      this.data.albumViewer?.attempt === albumReturn.attempt ? albumReturn : null
    const returningToSearch = this.data.viewMode === 'timeline' && this.searchReturnRecovery
      ? this.currentSearchReturnRecovery(likeOwner, JSON.stringify(this.feedFilters())) : null
    if (returningToSearch) consumeMomentsScrollTop()
    // The partner can edit the open card before system back. An active cursor read also checks the list version.
    const checkSearchVersion = !!detailQueryKey && detailSearch?.keywordSearch && Boolean(this.data.authorFilter) &&
      this.rawMoments.length > PAGE_SIZE && !this.data.loadingMore &&
      detailSearch.timelineVersion === this.timelineVersion
    const timelineExpired = !stripOnly && Date.now() - this.lastRefreshedAt > 15000
    if (context || stale || likeOwnerChanged) this.timelineDirty = 'full'
    const needsFeedRefresh = this.timelineDirty !== 'none' || (!activeRefresh &&
      (checkSearchVersion || this.data.loadError || !this.data.feedLoaded || timelineExpired))
    // Revalidate a warm non-collection album when a photo anchor can guide the return after the grid is rebuilt.
    const checkAlbumDayVersion = Boolean(returningToAlbum?.dayPanel &&
      this.data.albumDayPanel?.attempt === returningToAlbum.dayPanel.attempt)
    let revalidateAlbum = checkAlbumDayVersion
    if (!needsFeedRefresh && !revalidateAlbum && returningToAlbum && !returningToAlbum.fromCollection) {
      const anchor = await returningToAlbum.anchor
      if (detailRestoreRevision !== this.feedRevision || !this.isCurrentAlbumReturn(returningToAlbum) ||
          this.data.albumViewer?.attempt !== returningToAlbum.attempt) return
      revalidateAlbum = anchor.candidates.some(card => card.photoKey)
    }
    const refreshFeed = needsFeedRefresh || revalidateAlbum
    if (this.data.viewMode !== 'timeline') {
      if (timelineExpired && this.timelineDirty === 'none') this.timelineDirty = 'revalidate'
      if (stale || likeOwnerChanged) this.invalidateSecondaryViews()
      if (likeOwnerChanged) {
        this.feedRevision++
        this.setData({ rows: [], timelineMonths: [], ...this.resetAlbumPhotos(),
          feedLoaded: false, empty: true, loading: false, loadingMore: false, loadError: '', loadMoreError: '' })
      }
      if (this.data.viewMode === 'recap') {
        if (likeOwnerChanged) consumeMomentsScrollTop()
        await this.refreshVisibleRecap(stale)
        return
      }
      if (this.data.viewMode === 'map') {
        const wasActivated = this.data.embeddedMapActivated
        this.beginEmbeddedMapLoad(false)
        if (wasActivated && (mapRefreshNeeded || likeOwnerChanged)) {
          this.embeddedMapActivitySeq++
          this.setData({ embeddedMapRefreshToken: this.data.embeddedMapRefreshToken + 1 })
        }
      }
      if (this.data.viewMode === 'collections' && !this.collectionsLoaded &&
          (stale || likeOwnerChanged || !this.data.secondaryError)) await this.loadCollections()
      this.restoreScrollTop(() => visibility === this.visibilityRevision && scrollRevision === this.scrollRestoreRevision)
      return
    }
    if (stale || likeOwnerChanged) this.invalidateSecondaryViews()
    const mapInvalidationSeq = this.embeddedMapInvalidationSeq
    if (refreshFeed) {
      const revision = this.feedRevision
      const revalidate = this.timelineDirty !== 'full' && !this.data.loadError
      const canAnchorTimeline = !returningToSearch && !returningToAlbum && !afterFeedRender && !detailQueryKey && !context && !likeOwnerChanged && this.data.viewMode === 'timeline' &&
        (Boolean(deletionAnchor) || this.data.skip > PAGE_SIZE)
      const canRestore = (feedRevision: number) => feedRevision === this.feedRevision &&
        visibility === this.visibilityRevision && scrollRevision === this.scrollRestoreRevision &&
        this.data.viewMode === 'timeline'
      const mayHaveDeepAnchor = this.rawMoments.length > MAX_PRESERVED_FEED_DEPTH
      let anchor = !revalidate && canAnchorTimeline && canRestore(revision)
        ? await (deletionAnchor ?? this.captureTimelineAnchor()) : undefined
      if (revision !== this.feedRevision) return
      const beforeReplace = revalidate && canAnchorTimeline ? async () => {
        const activeRevision = this.feedRevision
        if (canRestore(activeRevision)) anchor = await this.captureTimelineAnchor()
        const currentAnchor = canRestore(activeRevision) ? anchor : undefined
        return { waitForRender: Boolean(currentAnchor), anchor: currentAnchor }
      } : undefined
      const waitForRender = Boolean(afterFeedRender || returningToAlbum) || canRestoreDetail(revision) || Boolean(anchor) && canRestore(revision)
      const recoverDetailAnchor = mayHaveDeepAnchor || detailSearch?.recapMedia || detailSearch?.preferredCardId || this.feedFilters().keyword
      const detailAnchor = detailSearch && recoverDetailAnchor && canRestoreDetail(revision) ? await detailSearch.anchor : undefined
      if (revision !== this.feedRevision || visibility !== this.visibilityRevision) return
      let anchorIds: readonly string[] | undefined
      if (returningToAlbum) anchorIds = [returningToAlbum.photoId]
      else if (detailAnchor && canRestoreDetail(revision)) anchorIds = this.timelineAnchorIds(detailAnchor, detailSearch?.preferredCardId)
      else if (mayHaveDeepAnchor && anchor && canRestore(revision)) anchorIds = this.timelineAnchorIds(anchor)
      const preserveDepth = !context?.authorFilter && !context?.tagBrowse &&
        (this.rawMoments.length > 0 || (revalidate && this.data.feedLoaded))
      const refreshed = this.refresh(preserveDepth, waitForRender, 0, revalidate, beforeReplace, anchorIds, checkAlbumDayVersion)
      const refreshRevision = this.feedRevision
      await refreshed
      if (crossedDay && refreshRevision === this.feedRevision && visibility === this.visibilityRevision && this.data.loadError &&
          !this.hasCurrentOnThisDayFailure(likeOwner, todayKey())) {
        this.refreshOnThisDay()
      }
      if (context?.tagBrowse && canRestore(refreshRevision)) wx.pageScrollTo({ scrollTop: 0, duration: 0 })
      if (returningToSearch) return
      if (afterFeedRender && refreshRevision === this.feedRevision) afterFeedRender()
      if (returningToAlbum) {
        await this.finishAlbumReturn(returningToAlbum, refreshRevision, scrollRevision)
        return
      }
      if (detailQueryKey && !afterFeedRender && canRestoreDetail(refreshRevision)) {
        if (!this.data.loadError || detailSearch?.recapMedia) {
          await restoreDetail(refreshRevision)
        } else {
          if (detailSearch?.preferredCardId && detailAnchor) {
            this.detailReturnRetry = { detail: detailSearch, anchor: detailAnchor, feedRevision: refreshRevision, scrollRevision }
          }
          if (this.data.authorFilter && this.detailReturnRetry) await restoreDetail(refreshRevision)
          else this.restoreScrollTop(() => canRestoreDetail(refreshRevision))
        }
        return
      }
      if (canAnchorTimeline) {
        const stillCurrent = () => canRestore(refreshRevision)
        if (anchor && stillCurrent() && !this.data.loadError && await this.restoreTimelineAnchor(anchor, stillCurrent)) return
        if (stillCurrent()) this.restoreScrollTop(stillCurrent)
      }
      // The user may have opened a secondary tab while the foreground timeline read was pending.
      if ((this.data.viewMode as ViewMode) === 'map' && mapInvalidationSeq === this.embeddedMapInvalidationSeq &&
          this.embeddedMapSessionKey && (this.embeddedMapSessionKey !== this.currentMapSessionKey() || peekMomentsListStale())) {
        await this.loadPage()
        return
      }
      if (canAnchorTimeline) return
    } else {
      if (activeRefresh) {
        await activeRefresh.done
        if (activeRefresh.revision !== this.feedRevision || visibility !== this.visibilityRevision) return
      }
      this.refreshOnThisDay()
      const startDate = this.coupleStartDate()
      if (startDate !== this.timelineStartDate && this.data.rows.length) {
        const total = this.data.hasActiveFilters ? null : this.data.total
        const rows = this.rebuildTimelineRows(startDate, total, this.data.myRole, true)
        const patch = changedTimelineRows(this.data.rows, rows)
        if (Object.keys(patch).length) this.setTimelineData(patch)
      }
    }
    if (!refreshFeed && !activeRefresh && this.data.viewMode === 'timeline' && this.data.feedLoaded && !this.data.loading) {
      void this.refreshVisibleInteractions(this.feedRevision, visibility, likeOwner, this.likeRevision)
    }
    if (returningToSearch) {
      await this.finishSearchReturn(returningToSearch, activeRefresh?.revision ?? detailRestoreRevision, visibility)
    } else if (afterFeedRender) {
      if (!refreshFeed) afterFeedRender()
    } else if (returningToAlbum) {
      await this.finishAlbumReturn(returningToAlbum, activeRefresh?.revision ?? detailRestoreRevision, scrollRevision)
    } else if (detailQueryKey) await restoreDetail(activeRefresh?.revision ?? detailRestoreRevision)
    else if (!activeRefresh) {
      this.restoreScrollTop(() => visibility === this.visibilityRevision && scrollRevision === this.scrollRestoreRevision)
    } else if (this.data.viewMode === 'timeline' && scrollRevision === this.scrollRestoreRevision) {
      this.restoreScrollTop(() => activeRefresh.revision === this.feedRevision &&
        visibility === this.visibilityRevision && scrollRevision === this.scrollRestoreRevision && this.data.viewMode === 'timeline')
    }
  },

  async refreshVisibleRecap(stale = false) {
    void this.refreshRecapYears()
    const { recapYear, recapMonth } = this.data
    const { visibilityRevision, scrollRestoreRevision } = this
    const canRestore = () => this.visibilityRevision === visibilityRevision &&
      this.scrollRestoreRevision === scrollRestoreRevision && this.data.viewMode === 'recap' &&
      this.data.recapYear === recapYear && this.data.recapMonth === recapMonth
    const savedDay = this.recapDayReturn
    this.recapDayReturn = null
    const day = savedDay?.visibility === visibilityRevision - 1 && savedDay.owner === this.currentLikeOwner() &&
      savedDay.date === this.data.recapDayPanel?.date ? savedDay : null
    const panel = this.data.recapDayPanel
    const loading = this.loadRecap()
    const refreshDay = stale && panel?.state === 'ready' && this.isCurrentRecapMonth(recapMonthKey(recapYear, recapMonth))
      ? this.readRecapDay(panel.date, panel.entries) : undefined
    if (day) {
      consumeMomentsScrollTop()
      await Promise.all([loading, refreshDay])
      const stats = this.data.recapStats
      if (canRestore() && this.pageVisible && this.data.recapDayPanel?.date === day.date &&
          (stats?.recordedDays ?? stats?.sameDay)?.some(item => item.date === day.date)) {
        wx.pageScrollTo({ scrollTop: day.scrollTop, duration: 0 })
      }
      return
    }
    const { recapMemories, recapStats } = this.data
    const hasVisibleCards = recapMemories.length > 0 || Boolean(recapStats?.sameDay.length)
    if (hasVisibleCards) this.restoreScrollTop(canRestore)
    await Promise.all([loading, refreshDay])
    if (!hasVisibleCards && canRestore()) this.restoreScrollTop(canRestore)
  },

  invalidateSecondaryViews() {
    this.secondaryRevision++
    this.embeddedMapInvalidationSeq++
    this.collectionsLoaded = false
    if (this.data.embeddedMapActivated) {
      this.setData({ embeddedMapInvalidateToken: this.data.embeddedMapInvalidateToken + 1 })
    }
  },

  invalidateRecap(preserveCurrent: boolean) {
    this.cancelRecapWarmup()
    if (!preserveCurrent) {
      this.onCloseMemoryReel()
      this.stopVinyl()
      this.recapWarmDirection = -1
      this.cancelYearImprintLoad(true)
      this.invalidateYearHeatmap(false)
      this.recapOwnerRevision++
      this.recapAlbumReturn = null
      this.recapSearchReturn = null
      this.setData({ ...this.retireRecapControls(), canReturnToRecapAlbum: false, recapAlbumCovers: {}, recapDayPanel: null,
        recapSavedMomentId: '' })
    }
    const key = recapMonthKey(this.data.recapYear, this.data.recapMonth)
    const previous = preserveCurrent ? this.recapCache[key] : undefined
    const cached: RecapCacheEntry | undefined = previous ? {
      ...previous, expiresAt: 0, statsSupplementFailed: false, recapStats: previous.recapStats && {
        ...previous.recapStats,
        ...(previous.pairing ? RECAP_SAME_DAY_UNREQUESTED : {
          sameDayStatus: previous.recapStats.sameDayStatus === 'incomplete' ? 'incomplete' : 'unrequested',
        }),
      },
    } : undefined
    this.recapCache = cached ? { [key]: cached } : {}
    this.setData({ recapMonthOccupancy: {}, recapKnownMonth: 0 })
    this.recapRequests = {}
    this.recapSameDayRequests = new Map()
    this.recapPreviewKey = ''
    const failedPreviews = cached ? this.failedRecapPreviews.get(key) : undefined
    this.failedRecapPreviews.clear()
    if (failedPreviews) this.failedRecapPreviews.set(key, failedPreviews)
    if (this.data.viewMode === 'recap') {
      this.secondaryRevision++
      const recapMemories = cached?.recapMemories ?? []
      this.setData({ recapStats: cached?.recapStats ?? null, ...this.recapMemoryData(recapMemories, cached?.recapStats ?? null),
        recapMemoriesFromCache: Boolean(cached?.recapMemories.length),
        recapLoading: true, recapStatsLoading: true, recapSameDayLoading: false, secondaryError: '' })
    }
  },

  onLoad() {
    this.updateAlbumViewportHeight()
  },

  onPageScroll(e: WechatMiniprogram.Page.IPageScrollOption) {
    if (Math.abs(e.scrollTop - this.pageScrollTop) >= 1) {
      this.timelineLayoutRevision++
      this.timelineMeasureCache = null
    }
    this.pageScrollTop = e.scrollTop
    this.scrollRestoreRevision++
    saveMomentsScrollTop(e.scrollTop)
    if (this.albumScrollTimer !== undefined || this.data.feedAlbumCount <= ALBUM_WINDOW_THRESHOLD || !this.data.albumWindow || !this.data.photoAlbumMode ||
        this.data.viewMode !== 'timeline') return
    this.albumScrollTimer = setTimeout(() => {
      this.albumScrollTimer = undefined
      this.updateAlbumWindow()
    }, 40)
  },

  stopAlbumScrollUpdate() {
    if (this.albumScrollTimer !== undefined) clearTimeout(this.albumScrollTimer)
    this.albumScrollTimer = undefined
  },

  updateAlbumViewportHeight(height?: number) {
    this.albumViewportHeight = height ?? wx.getWindowInfo?.()?.windowHeight ?? wx.getSystemInfoSync?.()?.windowHeight ?? 800
  },

  onResize(e?: WechatMiniprogram.Page.IResizeOption) {
    this.updateAlbumViewportHeight(e?.size?.windowHeight)
    this.invalidateAlbumGridLayout()
    this.setData({ viewTabsHeight: this.getMomentsNavHeight(false),
      ...(this.data.albumViewer ? { 'albumViewer.navHeight': this.getMomentsNavHeight() } : {}),
    }, () => { if (this.pageVisible) void this.measureAlbumGrid() })
  },

  stopActivePull() {
    if (!this.activePull) return
    this.activePull = null
    this.recapPullWork = null
    wx.stopPullDownRefresh()
  },

  stopRecapPull() {
    if (this.recapPullWork) this.stopActivePull()
  },

  refreshRecapFromPull() {
    const key = recapMonthKey(this.data.recapYear, this.data.recapMonth)
    const requests = this.recapSameDayRequests
    const work: Promise<void> = (async () => {
      const ownsRecapPull = () => this.recapPullWork === work &&
        this.recapSameDayRequests === requests && this.isCurrentRecapMonth(key)
      const years = this.refreshRecapYears()
      const recap = this.loadRecap(true)
      const sameDay = requests.get(key)
      await Promise.all([years, recap])
      if (sameDay && ownsRecapPull()) await sameDay
      if (ownsRecapPull()) await requests.get(key)
    })()
    return work
  },

  onShareAppMessage() {
    return {
      title: '翻翻我们的时光画册 · Ours',
      path: '/pages/home/home',
      imageUrl: '/assets/share-cover.png',
    }
  },

  async onPullDownRefresh() {
    const { viewMode } = this.data
    this.resetAuthorAvatarFailures()
    const role = getSession()?.role
    if (role === 'A' || role === 'B') this.syncAuthorProfiles(role)
    const pull = { mode: viewMode }
    this.activePull = pull
    try {
      if (this.data.bootState !== 'ready') {
        await this.loadPage()
        return
      }
      if (viewMode !== 'timeline' && this.timelineDirty === 'none') this.timelineDirty = 'revalidate'
      if (viewMode === 'recap') {
        // Consecutive pulls share the entire refresh, including any follow-up reads.
        if (!this.recapPullWork) {
          this.invalidateYearHeatmap(true)
          this.recapPullWork = this.refreshRecapFromPull()
        }
        await this.recapPullWork
        return
      }
      if (viewMode === 'map') {
        this.embeddedMapActivitySeq++
        this.beginEmbeddedMapLoad(false)
        const embedded = this.selectComponent?.('#embedded-map') as { loadMap?: (options?: { force?: boolean; independent?: boolean }) => Promise<void> } | null
        if (embedded?.loadMap) await embedded.loadMap({ force: true })
        else this.setData({ embeddedMapRefreshToken: this.data.embeddedMapRefreshToken + 1 })
      }
      else if (viewMode === 'collections') await this.loadCollections()
      else {
        if (this.confirmedSpaceTotal?.version === undefined) this.confirmedSpaceTotal = null
        await this.refresh(true, false, 0, true, undefined, undefined, false, true)
        if (this.activePull === pull && this.data.timelinePlacesOpen) await this.readTimelinePlaces(true)
      }
    } finally {
      if (this.activePull === pull) this.stopActivePull()
    }
  },

  async onReachBottom() {
    if (this.data.viewMode === 'collections' && this.data.collectionSection === 'places' && this.data.collectionPlaceHasMore) {
      this.appendMoreCollectionPlaces()
      return
    }
    if (this.data.loadMoreError) return
    await this.onRetryMore()
  },

  async onRetryMore(e?: WechatMiniprogram.BaseEvent) {
    const hidden = this.visibilityRevision > 0 && !this.pageVisible
    if (hidden || this.unloaded || this.data.viewMode !== 'timeline' || this.data.bootState !== 'ready') return
    if (!this.data.hasMore || this.data.loading || this.data.loadingMore) return
    if (e && e.currentTarget.dataset.actionRevision !== this.data.feedActionRevision) return
    await this.loadMore()
  },

  onRetapCurrentTab() {
    if (!this.pageVisible || this.data.bootState !== 'ready') return
    this.scrollRestoreRevision++
    consumeMomentsScrollTop()
    this.viewScrollOffsets[this.data.viewMode] = 0
    wx.pageScrollTo({ scrollTop: 0, duration: 280 })
  },

  onReturnToTimelineFilters(e: WechatMiniprogram.BaseEvent) {
    const { skip, loading, loadingMore } = this.data
    if (!this.isCurrentTimelineFilterAction(e) || skip <= PAGE_SIZE || loading || loadingMore) return
    this.scrollRestoreRevision++
    lightHaptic()
    this.beginTimelineFilters()
    this.scrollBelowNav('#timeline-filter-start')
  },

  async suggestEmptyPlaces(keyword: string, revision: number, owner: string) {
    const visible = () => this.pageVisible && !this.checkingSession && this.data.viewMode === 'timeline' &&
      revision === this.feedRevision && owner === this.currentLikeOwner() && keyword === this.data.submittedKeyword &&
      !this.data.locationKey && !this.data.locationName && !this.data.rows.length && this.data.total === 0
    if (!keyword || !visible()) return
    try {
      const catalog = await this.readCollections(owner, false, true)
      if (!visible()) return
      const matches = matchCollectionPlaces(catalog.places, keyword) || []
      this.setData({ ...(this.data.emptyPlaceLimit ? { emptyPlaceLimit: 3 } : {}), emptyPlaceChoices: matches.map(place => ({ key: place.key || '', name: place.name,
        address: place.address || '', rowKey: place.key || place.name })) })
    } catch { /* A place lookup is optional; the body search has already completed. */ }
  },

  onShowMoreEmptyPlaces(e: WechatMiniprogram.BaseEvent) {
    const { submittedKeyword, draftKeyword, emptyPlaceChoices, emptyPlaceLimit = 3 } = this.data
    if (!this.isCurrentTimelineFilterAction(e) || !submittedKeyword || submittedKeyword !== draftKeyword ||
        e.currentTarget.dataset.keyword !== submittedKeyword || emptyPlaceLimit >= emptyPlaceChoices.length) return
    this.setData({ emptyPlaceLimit: emptyPlaceLimit + 8 })
  },

  onOpenEmptyPlace(e: WechatMiniprogram.BaseEvent) {
    const { rowKey, keyword } = e.currentTarget.dataset
    const { submittedKeyword, draftKeyword, emptyPlaceChoices, feedLoaded, loading, loadError, total, rows } = this.data
    if (!this.isCurrentTimelineFilterAction(e) || !feedLoaded || loading || loadError || total || rows.length ||
        !submittedKeyword || keyword !== submittedKeyword || draftKeyword !== submittedKeyword || this.checkingSession ||
        this.likeOwner !== this.currentLikeOwner()) return
    const place = emptyPlaceChoices.find(choice => choice.rowKey === rowKey)
    if (!place) return
    this.dismissSearchKeyboard()
    this.applyTimelineFilterChange({ locationKey: place.key || '', locationName: place.key ? '' : place.name,
      contextLabel: place.name, submittedKeyword: '', draftKeyword: '', searchKeyword: '', searchActive: false,
      placeMonthPickerRevision: this.data.placeMonthPickerRevision + 1 })
    this.setData({ placeSearchOriginal: submittedKeyword })
    return this.refreshSearch()
  },

  onEditEmptySearch(e: WechatMiniprogram.BaseEvent) {
    const { empty, feedLoaded, loading, loadError, submittedKeyword } = this.data
    if (!this.isCurrentTimelineFilterAction(e) || !empty || !feedLoaded || loading || loadError || !submittedKeyword) return
    this.scrollRestoreRevision++
    this.scrollBelowNav('#timeline-filter-start')
    this.setAlbumHeaderData({ searchInputFocused: true })
  },

  getMomentsNavHeight(includeStatusBar = true) {
    const status = wx.getWindowInfo?.()?.statusBarHeight ?? wx.getSystemInfoSync?.()?.statusBarHeight
    const capsule = wx.getMenuButtonBoundingClientRect?.()
    if (typeof status !== 'number' || !capsule || !(capsule.height > 0 && capsule.top >= status)) {
      return includeStatusBar ? 64 : 44
    }
    const capsuleGap = capsule.top - status
    return Math.max(44, capsule.height + capsuleGap * 2) + (includeStatusBar ? status : 0)
  },

  scrollBelowNav(selector: string) {
    wx.pageScrollTo({ selector, duration: 0, offsetTop: -this.getMomentsNavHeight() })
  },

  onJumpToTimelineMonth(e: WechatMiniprogram.BaseEvent) {
    const { rows, skip, loading, loadingMore } = this.data
    if (!this.isCurrentTimelineFilterAction(e) || skip <= PAGE_SIZE || loading || loadingMore) return
    const month = rows.find(row => row.type === 'month' && row.key === e.currentTarget.dataset.monthRow)
    if (!month) return
    lightHaptic()
    this.scrollRestoreRevision++
    this.scrollBelowNav(`#timeline-month-${month.key}`)
  },

  onSwitchView(e: WechatMiniprogram.BaseEvent) {
    const { mode = 'timeline', timelineSegment } = e.currentTarget.dataset as { mode?: ViewMode | 'photos'; timelineSegment?: boolean }
    if (mode === 'photos' || (mode === 'timeline' && timelineSegment)) {
      if (!this.pageVisible || this.data.bootState !== 'ready') return
      const photos = mode === 'photos'
      if (this.data.viewMode === 'timeline') return this.selectTimelineSegment(photos)
      if (!this.changesTimelineSegment(photos)) lightHaptic()
      return this.switchView('timeline', photos)
    }
    if (mode === this.data.viewMode) return
    lightHaptic()
    this.switchView(mode)
  },

  changesTimelineSegment(photos: boolean) {
    const { mediaFilter, photoAlbumMode } = this.data
    return photos ? mediaFilter !== 'image' || !photoAlbumMode : mediaFilter === 'image' && photoAlbumMode
  },

  selectTimelineSegment(photos: boolean) {
    if (!this.changesTimelineSegment(photos)) return
    if (photos && this.data.mediaFilter === 'image') {
      lightHaptic()
      return this.showPhotoWall()
    }
    return this.toggleTimelineMedia('image', photos)
  },

  retireTimelineControls() {
    this.stopVinyl()
    this.filterEntry = null
    this.timelinePlaceCatalog = []
    if (this.searchBlurTimer !== undefined) clearTimeout(this.searchBlurTimer)
    return {
      ...(this.data.filterDraft ? { timelineFiltersOpen: false, filterDraft: null, filterDraftChanged: false } : {}),
      ...(this.data.searchInputFocused ? { searchInputFocused: false } : {}),
      feedRetryRevision: this.data.feedRetryRevision + 1,
      feedActionRevision: this.data.feedActionRevision + 1,
      searchControlRevision: this.data.searchControlRevision + 1,
      tagFilterRevision: (this.data.tagFilterRevision ?? 0) + 1,
      ...(this.data.timelinePlacesOpen ? {
        timelinePlacesOpen: false, timelinePlaceState: 'idle' as const, timelinePlaceChoices: [], timelinePlaceQuery: '',
        timelinePlaceRevision: this.data.timelinePlaceRevision + 1,
      } : this.data.timelinePlaceQuery ? { timelinePlaceQuery: '' } : {}),
    }
  },

  retireRecapControls({ keepSwiper = false, keepYearPicker = false, keepPhotoNotice = false, keepPostcard = false } = {}) {
    this.cancelRecapWarmup()
    this.recapPhotoRequest = null
    if (!keepPostcard && this.data.recapPostcardOpen) cancelCuratedSheet(this)
    return {
      ...(this.data.recapPhotoOpening ? { recapPhotoOpening: false } : {}),
      ...(!keepPostcard && this.data.recapPostcardOpen ? { recapPostcardOpen: false } : {}),
      ...(!keepPhotoNotice && this.data.recapPhotoPartial ? { recapPhotoPartial: 0 } : {}),
      recapControlRevision: this.data.recapControlRevision + 1,
      recapMediaLookupExpanded: false,
      recapYearsRetryRevision: this.data.recapYearsRetryRevision + 1,
      ...(keepSwiper ? {} : { recapSwiperRevision: this.data.recapSwiperRevision + 1 }),
      ...(keepYearPicker ? {} : { recapYearPickerRevision: this.data.recapYearPickerRevision + 1 }),
    }
  },

  switchView(mode: ViewMode, photoSegment?: boolean) {
    if (mode === this.data.viewMode) return
    const changesSegment = mode === 'timeline' && photoSegment !== undefined && this.changesTimelineSegment(photoSegment)
    this.onCloseMemoryReel()
    this.onCloseRecapPostcard()
    if (mode === 'timeline' && this.timelineDirty === 'none' && this.data.feedLoaded &&
        Date.now() - this.lastRefreshedAt > 15000) this.timelineDirty = 'revalidate'
    if (this.data.searchBarOpen != null) {
      this.invalidateAlbumGridLayout()
      this.setData({ searchBarOpen: null })
    }
    this.viewSwitchRevision++
    const leavingTimeline = this.data.viewMode === 'timeline'
    if (leavingTimeline) this.albumGridMeasure = null
    const owner = this.currentLikeOwner()
    if (this.viewScrollOwner !== owner) {
      this.viewScrollOwner = owner
      this.viewScrollOffsets = {}
    }
    this.viewScrollOffsets[this.data.viewMode] = this.pageScrollTop
    const viewScrollTop = this.viewScrollOffsets[mode]
    this.closeAlbumViewer()
    if (this.activePull?.mode === 'timeline') this.stopActivePull()
    else this.stopRecapPull()
    const savedOverview = leavingTimeline && mode === 'collections' &&
      this.collectionOverviewReturn?.owner === this.currentLikeOwner() ? this.collectionOverviewReturn : null
    this.clearCollectionOverviewReturn()
    const returningFromCollections = !changesSegment && mode === 'timeline' && this.data.viewMode === 'collections'
    const savedSearch = returningFromCollections && !this.collectionSearchReturn?.openedAlbum &&
      this.collectionSearchReturn?.owner === this.currentLikeOwner() &&
      this.collectionSearchReturn.queryKey === JSON.stringify(this.feedFilters()) ? this.collectionSearchReturn : null
    if (leavingTimeline && mode === 'collections') {
      if (!this.collectionSearchReturn?.openedAlbum) this.rememberCollectionSearch()
      else this.setData({ collectionSearchReturnRevision: ++this.collectionSearchRevision })
    } else if (!(returningFromCollections && this.collectionSearchReturn?.openedAlbum)) {
      this.clearCollectionSearchReturn()
    }
    const returningFromRecap = !changesSegment && mode === 'timeline' && this.data.viewMode === 'recap'
    const recapSearch = returningFromRecap && this.recapSearchReturn?.openedAlbum &&
      this.recapSearchReturn.owner === this.currentLikeOwner() ? this.recapSearchReturn : null
    if (leavingTimeline && mode === 'recap') {
      const { mediaFilter } = this.data
      const returningFromMedia = this.recapAlbumReturn && (mediaFilter === 'voice' || mediaFilter === 'video' || mediaFilter === 'live')
      if (!this.recapSearchReturn?.openedAlbum && !returningFromMedia) {
        this.recapSearchReturn = this.captureSearchReturn()
      }
    } else if (mode !== 'recap') {
      this.recapSearchReturn = null
    }
    const embedded = mode === 'map'
      ? (this.selectComponent?.('#embedded-map') as { data?: { selectedMapPlaceId?: string } } | null)
      : null
    const selectedMapPlaceId = embedded?.data?.selectedMapPlaceId ?? this.embeddedSelectedPlaceId
    const savedMap = mode === 'map' && leavingTimeline && this.mapReturn?.isCurrent() &&
      this.mapReturn.placeId === selectedMapPlaceId ? this.mapReturn : null
    if (leavingTimeline && this.data.albumReturnedKey) this.clearAlbumReturnHighlight()
    if (this.data.viewMode === 'recap' && mode !== 'recap') this.cancelYearImprintLoad(false)
    if (this.data.viewMode === 'map' && mode !== 'map') this.cancelEmbeddedMapLoad(false)
    this.mapReturn = null
    const scrollRevision = ++this.scrollRestoreRevision
    const visibility = this.visibilityRevision
    if (leavingTimeline) this.dismissSearchKeyboard()
    this.secondaryRevision++
    const patch = {
      // Retire events from the unmounted controls while keeping the feed and its pending reads.
      ...(leavingTimeline ? this.retireTimelineControls() : {}),
      ...(mode === 'recap' || this.data.viewMode === 'recap'
        ? { ...this.retireRecapControls(), recapDayPanel: null, recapSavedMomentId: '' } : {}),
      ...(mode === 'map' && savedMap ? {
        embeddedMapRestorePlaceId: savedMap.placeId,
        embeddedMapRestoreToken: this.data.embeddedMapRestoreToken + 1,
      } : {}),
      ...(savedOverview ? { collectionSection: savedOverview.kind === 'tag' ? 'tags' as const : 'places' as const } : {}),
      ...(mode === 'timeline' ? { searchKeyword: this.data.searchKeyword } : {}),
      viewMode: mode, secondaryError: '', secondaryLoading: false, recapLoading: false, recapStatsLoading: false, recapSameDayLoading: false,
      secondaryRetryRevision: this.data.secondaryRetryRevision + 1,
      placeEntryRevision: this.data.placeEntryRevision + 1,
      placeMonthPickerRevision: this.data.placeMonthPickerRevision + 1,
    }
    const restoreViewScroll = () => {
      if (!this.pageVisible || visibility !== this.visibilityRevision || scrollRevision !== this.scrollRestoreRevision ||
          this.data.viewMode !== mode || owner !== this.currentLikeOwner()) return
      if (mode === 'timeline' && this.data.albumWindow && !this.albumGridLayout) void this.measureAlbumGrid()
      if (viewScrollTop === undefined || (viewScrollTop === 0 && this.pageScrollTop === 0)) return
      if (mode === 'timeline') this.updateAlbumWindow(viewScrollTop)
      wx.pageScrollTo?.({ scrollTop: viewScrollTop, duration: 0 })
    }
    const hasRecapReturn = mode === 'recap' && !!this.recapAlbumReturn
    const rendered = savedOverview
      ? new Promise<void>(resolve => this.setData(patch, resolve))
      : this.setData(patch, savedMap ? () => {
        const currentEmbedded = this.selectComponent?.('#embedded-map') as { data?: { selectedMapPlaceId?: string } } | null
        const currentSelectedId = currentEmbedded?.data?.selectedMapPlaceId ?? this.embeddedSelectedPlaceId
        if (!this.pageVisible || visibility !== this.visibilityRevision || scrollRevision !== this.scrollRestoreRevision ||
          this.data.viewMode !== 'map' || currentSelectedId !== savedMap.placeId || !savedMap.isCurrent()) return
        consumeMomentsScrollTop()
        if (this.pageScrollTop !== savedMap.scrollTop) wx.pageScrollTo({ scrollTop: savedMap.scrollTop, duration: 0 })
      } : savedSearch || recapSearch || hasRecapReturn ? undefined : restoreViewScroll)
    const segmentRefresh = changesSegment ? this.selectTimelineSegment(photoSegment) : undefined
    if (segmentRefresh) return segmentRefresh
    if (mode === 'timeline') {
      const choices = this.recentSearchChoicesPatch(JSON.stringify(this.feedFilters()))
      if (choices) this.setData(choices)
    }
    if (mode === 'map') {
      this.beginEmbeddedMapLoad(false)
    } else if (mode === 'collections') {
      const loading = !this.collectionsLoaded || this.collectionsCache?.snapshot.timelineVersion !== undefined
        ? this.loadCollections(false, Boolean(savedOverview)) : undefined
      if (savedOverview) {
        const revision = this.secondaryRevision
        void Promise.all([rendered, loading]).then(() =>
          this.restoreCollectionOverview(savedOverview, revision, visibility, scrollRevision))
      }
    } else if (mode === 'recap') {
      void this.showRecapAlbum()
    } else if (recapSearch) {
      void this.restoreSearchReturn(recapSearch)
    } else if (savedSearch) {
      // A session refresh must not fall back to the last offset from the collections view.
      consumeMomentsScrollTop()
      const recovery = this.searchReturnRecovery
      if (!this.data.loading && recovery?.saved.owner === savedSearch.owner && recovery.saved.queryKey === savedSearch.queryKey) {
        const returning = { saved: savedSearch, scrollRevision }
        this.searchReturnRecovery = returning
        if (this.timelineDirty !== 'none' || peekMomentsListStale()) void this.loadPage()
        else if (!this.data.loadError) {
          const { feedRevision } = this
          setTimeout(() => this.finishSearchReturn(returning, feedRevision, visibility), 0)
        }
      } else if (this.timelineDirty !== 'none' || peekMomentsListStale()) {
        const { visibilityRevision, scrollRestoreRevision } = this
        void this.loadPage(false, () => {
          if (visibilityRevision === this.visibilityRevision && scrollRestoreRevision === this.scrollRestoreRevision) {
            this.restoreCollectionSearchScroll(savedSearch, Promise.resolve())
          }
        })
      } else {
        const loading = !this.data.loading && !this.data.feedLoaded && !this.data.loadError ? this.refresh() : undefined
        this.restoreCollectionSearchScroll(savedSearch, loading)
      }
    } else if (peekMomentsListStale() || (this.timelineDirty !== 'none' && (!this.data.loadError || this.data.feedLoaded))) {
      void this.loadPage()
    } else if (!this.data.loading && !this.data.feedLoaded && !this.data.loadError) {
      void this.refresh()
    } else {
      this.refreshOnThisDay()
    }
  },

  rememberCollectionOverview(e: WechatMiniprogram.BaseEvent, kind: CollectionOverviewReturn['kind'], key: string) {
    const owner = this.currentLikeOwner()
    if (!this.isCurrentPlaceEntry('collections', e.currentTarget.dataset.placeEntryRevision) || owner !== this.likeOwner) return
    this.collectionOverviewReturn = {
      owner, kind, key, scrollTop: this.pageScrollTop,
      top: this.measureCollectionCard(e.currentTarget.dataset.collectionId).then(card => card?.top),
    }
  },

  clearCollectionOverviewReturn() {
    this.collectionOverviewReturn = null
    if (this.data.canReturnToCollections) {
      this.setData({ canReturnToCollections: false, collectionComposeTag: '',
        ...(this.data.collectionPlaceBrowse ? { collectionPlaceBrowse: null } : {}),
      })
    }
  },

  onReturnToCollections(e: WechatMiniprogram.BaseEvent) {
    if (!this.pageVisible || this.checkingSession || this.data.bootState !== 'ready' || this.data.viewMode !== 'timeline' ||
        e.currentTarget.dataset.actionRevision !== this.data.feedActionRevision ||
        this.collectionOverviewReturn?.owner !== this.currentLikeOwner()) return
    this.switchView('collections')
  },

  measureCollectionCard(id?: string) {
    return new Promise<{ top: number; scrollTop: number } | undefined>(resolve => {
      if (!id || !wx.createSelectorQuery) return resolve(undefined)
      const query = wx.createSelectorQuery()
      if (!query.select) return resolve(undefined)
      query.select(`#${id}`).boundingClientRect()
      query.selectViewport().scrollOffset()
      query.exec(([card, viewport] = []) => resolve(card && viewport ? { top: card.top, scrollTop: viewport.scrollTop } : undefined))
    })
  },

  async restoreCollectionOverview(saved: CollectionOverviewReturn, revision: number, visibility: number, scrollRevision: number) {
    const isCurrent = () => this.pageVisible && this.data.bootState === 'ready' && this.data.viewMode === 'collections' &&
      this.currentLikeOwner() === saved.owner && this.secondaryRevision === revision &&
      this.visibilityRevision === visibility && this.scrollRestoreRevision === scrollRevision
    const top = await saved.top
    if (!isCurrent()) return
    const index = saved.kind === 'tag'
      ? this.data.collections.tags.findIndex(item => item.key === saved.key)
      : this.data.collections.places.findIndex(item => item.rowKey === saved.key)
    const section = saved.kind === 'tag' ? 'tags' : 'places'
    if (this.data.collectionSection !== section) return
    if (saved.kind === 'place' && index >= 0 && !this.data.collectionPlaceQuery &&
        this.data.collections.places.length > this.collectionPlaceLimit && index >= this.collectionPlaceLimit) {
      this.collectionPlaceLimit = Math.min(this.data.collections.places.length, index + COLLECTION_PLACE_WINDOW_SIZE)
      const windowPatch = this.collectionPlaceWindowPatch(this.data.collections.places, this.data.collectionPlaceQuery)
      await new Promise<void>(resolve => this.setData(windowPatch, resolve))
      if (!isCurrent()) return
    }
    const card = top !== undefined && index >= 0 ? await this.measureCollectionCard(`collection-${saved.kind}-${index}`) : undefined
    if (!isCurrent()) return
    const current = card?.scrollTop ?? this.pageScrollTop
    const target = card && top !== undefined ? Math.max(0, current + card.top - top) : saved.scrollTop
    consumeMomentsScrollTop()
    if (Math.abs(target - current) >= 1) wx.pageScrollTo({ scrollTop: target, duration: 0 })
  },

  rememberCollectionSearch() {
    this.collectionSearchReturn = this.captureSearchReturn()
  },

  captureSearchReturn(photoKey?: string): CollectionSearchReturn | null {
    const { searchKeyword, draftKeyword, submittedKeyword, searchActive, filterTag, mediaFilter, photoAlbumMode,
      authorFilter, capsuleOnly, mood, locationName, locationKey, contextLabel, dateYear, dateMonth, dateDay } = this.data
    const owner = this.currentLikeOwner()
    if (!owner || owner !== this.likeOwner || !(submittedKeyword || draftKeyword || dateDay || dateYear || authorFilter || capsuleOnly || mood ||
        mediaFilter === 'voice' || mediaFilter === 'video')) return null
    const queryKey = JSON.stringify(this.feedFilters())
    const recovery = this.currentSearchReturnRecovery(owner, queryKey)
    const saved = recovery?.saved
    const keepPosition = recovery?.scrollRevision === this.scrollRestoreRevision ? saved : undefined
    return {
      owner, profileAuthorFilterOwner: this.profileAuthorFilterOwner, queryKey, scrollTop: keepPosition?.scrollTop ?? this.pageScrollTop,
      anchor: keepPosition?.anchor ?? (this.data.feedLoaded ? this.captureTimelineAnchor(undefined, photoKey) : Promise.resolve(undefined)),
      depth: Math.max(saved?.depth ?? 0, this.rawMoments.length), openedAlbum: false, recapAlbum: this.recapAlbumReturn,
      filters: { searchKeyword, draftKeyword, submittedKeyword, searchActive, filterTag, mediaFilter, photoAlbumMode,
        authorFilter, capsuleOnly, mood, locationName, locationKey, contextLabel, dateYear, dateMonth, dateDay },
    }
  },

  markCollectionAlbumOpened() {
    const saved = this.collectionSearchReturn
    if (!saved) return
    if (!saved.openedAlbum) saved.depth = Math.max(saved.depth, this.rawMoments.length)
    saved.openedAlbum = true
    this.setData({ collectionSearchReturnRevision: ++this.collectionSearchRevision })
  },

  clearCollectionSearchReturn() {
    this.collectionSearchReturn = null
    if (this.data.collectionSearchReturnRevision) this.setData({ collectionSearchReturnRevision: 0 })
  },

  onReturnToCollectionSearch(e: WechatMiniprogram.BaseEvent) {
    const saved = this.collectionSearchReturn
    if (!saved?.openedAlbum || !this.pageVisible || this.data.bootState !== 'ready' || this.checkingSession ||
        this.data.viewMode !== 'timeline' || saved.owner !== this.currentLikeOwner() ||
        e.currentTarget.dataset.searchReturnRevision !== this.data.collectionSearchReturnRevision) return
    this.clearCollectionOverviewReturn()
    this.clearCollectionSearchReturn()
    return this.restoreSearchReturn(saved)
  },

  restoreSearchReturn(saved: CollectionSearchReturn, albumDay?: AlbumDayTimelineReturn) {
    this.clearTimelineFilterUndo()
    this.stopActivePull()
    this.dismissSearchKeyboard()
    this.scrollRestoreRevision++
    consumeMomentsScrollTop()
    this.loadedQueryKey = ''
    this.recapAlbumReturn = saved.recapAlbum
    this.profileAuthorFilterOwner = saved.profileAuthorFilterOwner
    this.searchReturnRecovery = { saved, scrollRevision: this.scrollRestoreRevision, albumDay }
    this.setData({
      ...saved.filters,
      searchBarOpen: null,
      tagFilterRevision: (this.data.tagFilterRevision ?? 0) + 1,
      canReturnToRecapAlbum: Boolean(this.recapReturnForMonth(saved.filters.dateYear, saved.filters.dateMonth, saved.filters.dateDay)),
      placeMonthPickerRevision: this.data.placeMonthPickerRevision + 1,
    })
    return this.refresh()
  },

  restoreCollectionSearchScroll(saved: CollectionSearchReturn, loading?: Promise<void>) {
    const { feedRevision, visibilityRevision, scrollRestoreRevision } = this
    const canRestore = () => this.pageVisible && this.data.viewMode === 'timeline' &&
      feedRevision === this.feedRevision && visibilityRevision === this.visibilityRevision &&
      scrollRestoreRevision === this.scrollRestoreRevision && saved.owner === this.currentLikeOwner() &&
      saved.queryKey === JSON.stringify(this.feedFilters())
    const restore = () => this.restoreSavedSearchPosition(saved, () => canRestore() && this.data.feedLoaded)
    // Same-visit results are already loaded (even if a revalidation is in flight).
    if (loading) void loading.then(restore)
    else setTimeout(restore, 0)
  },

  async restoreSavedSearchPosition(saved: CollectionSearchReturn, canRestore: () => boolean) {
    const anchor = await saved.anchor
    if (!canRestore()) return
    if (anchor?.candidates.length) {
      await this.restoreTimelineAnchor(anchor, canRestore)
      return
    }
    consumeMomentsScrollTop()
    if (this.pageScrollTop !== saved.scrollTop) {
      if (this.data.albumWindow) await this.measureAlbumGrid()
      if (!canRestore()) return
      this.updateAlbumWindow(saved.scrollTop)
      wx.pageScrollTo({ scrollTop: saved.scrollTop, duration: 0 })
    }
  },

  clearTimelineFilterUndo() {
    this.timelineFilterUndo = null
    if (this.data.filterUndoSummary || this.data.placeSearchOriginal) this.setData({ filterUndoSummary: '', placeSearchOriginal: '' })
  },

  timelineFilterSelection(): TimelineFilterSelection {
    const { submittedKeyword, filterTag, mediaFilter, authorFilter, capsuleOnly, mood, locationName, locationKey, contextLabel,
      dateYear, dateMonth, dateDay } = this.data
    return { submittedKeyword, filterTag, mediaFilter, authorFilter, capsuleOnly, mood, locationName, locationKey, contextLabel, dateYear, dateMonth, dateDay }
  },

  rememberTimelineFilterChange(patch: TimelineFilterPatch, entry?: TimelineFilterUndo) {
    const owner = this.currentLikeOwner()
    if (!owner || !this.pageVisible || this.data.bootState !== 'ready' || this.data.viewMode !== 'timeline' ||
        (this.likeOwner && owner !== this.likeOwner)) return
    const { searchKeyword, draftKeyword } = this.data
    const selection = entry?.selection ?? this.timelineFilterSelection()
    this.timelineFilterUndo = {
      owner, selection, photoAlbumMode: entry?.photoAlbumMode ?? this.data.photoAlbumMode,
      profileAuthorFilterOwner: entry?.profileAuthorFilterOwner ?? this.profileAuthorFilterOwner,
      input: patch.searchKeyword !== undefined ? { searchKeyword, draftKeyword } : undefined,
    }
    return timelineFilterSummary(selection, this.data.authorFilterLabels)
  },

  canUseRecentTimelineSearches() {
    const { bootState, viewMode, canReturnToCollections, canReturnToRecapAlbum, collectionSearchReturnRevision,
      photoAlbumMode, mediaFilter } = this.data
    return this.pageVisible && bootState === 'ready' && viewMode === 'timeline' &&
      Boolean(this.likeOwner && this.likeOwner === this.currentLikeOwner()) &&
      !canReturnToCollections && !canReturnToRecapAlbum && !collectionSearchReturnRevision && !this.mapReturn &&
      !(photoAlbumMode && mediaFilter === 'image')
  },

  clearRecentTimelineSearches() {
    this.recentTimelineSearches = []
    this.setData({ recentSearchChoices: [], hasRecentSearches: false, recentSearchRevision: this.data.recentSearchRevision + 1 })
  },

  rememberRecentTimelineSearch() {
    const { submittedKeyword, draftKeyword } = this.data
    if (this.checkingSession || !submittedKeyword || draftKeyword !== submittedKeyword || !this.canUseRecentTimelineSearches()) return
    const selection = this.timelineFilterSelection()
    if (!timelineFilterLabels(selection, this.data.authorFilterLabels).length) return
    const key = JSON.stringify(this.feedFilters())
    // Keep the current combination plus at most two alternatives.
    this.recentTimelineSearches = [{ key, selection }, ...this.recentTimelineSearches.filter(saved => saved.key !== key)].slice(0, 3)
  },

  recentSearchChoicesPatch(queryKey: string, authorFilterLabels?: typeof TIMELINE_AUTHOR_FILTER_LABELS) {
    const hasRecentSearches = this.canUseRecentTimelineSearches() && this.recentTimelineSearches.length > 0
    const recentSearchChoices = hasRecentSearches
      ? this.recentTimelineSearches.filter(saved => saved.key !== queryKey).slice(0, 2).map(({ key, selection }) => ({
        key, keyword: selection.submittedKeyword, filters: timelineFilterLabels(selection, authorFilterLabels ?? this.data.authorFilterLabels).join(' · '),
      })) : []
    if (hasRecentSearches || this.data.hasRecentSearches) return { recentSearchChoices, hasRecentSearches }
  },

  isCurrentRecentSearchAction(e: WechatMiniprogram.BaseEvent) {
    const { inputRevision, searchRevision } = e.currentTarget.dataset
    const { searchInputRevision = 0, recentSearchRevision, draftKeyword, submittedKeyword, searchInputFocused } = this.data
    return this.isCurrentTimelineFilterAction(e) && this.canUseRecentTimelineSearches() && !this.checkingSession &&
      !this.detailNavigation && !this.detailSearchReturn && !this.searchReturnRecovery && !this.detailReturnRetry &&
      searchInputFocused && draftKeyword === submittedKeyword && inputRevision === searchInputRevision &&
      searchRevision === recentSearchRevision
  },

  onClearRecentTimelineSearches(e: WechatMiniprogram.BaseEvent) {
    if (!this.isCurrentRecentSearchAction(e) || !this.data.hasRecentSearches || !this.recentTimelineSearches.length) return
    this.clearRecentTimelineSearches()
  },

  onChooseRecentTimelineSearch(e: WechatMiniprogram.BaseEvent) {
    const { searchKey } = e.currentTarget.dataset
    const { recentSearchChoices, placeMonthPickerRevision } = this.data
    if (!this.isCurrentRecentSearchAction(e) || !recentSearchChoices?.some(choice => choice.key === searchKey)) return
    const saved = this.recentTimelineSearches.find(choice => choice.key === searchKey)
    if (!saved || saved.key === JSON.stringify(this.feedFilters())) return
    const keyword = saved.selection.submittedKeyword
    this.dismissSearchKeyboard()
    this.scrollRestoreRevision++
    consumeMomentsScrollTop()
    this.applyTimelineFilterChange({
      ...saved.selection, searchKeyword: keyword, draftKeyword: keyword, searchActive: true,
      canReturnToRecapAlbum: false, tagFilterRevision: (this.data.tagFilterRevision ?? 0) + 1,
      placeMonthPickerRevision: placeMonthPickerRevision + 1,
    })
    return this.refreshSearch()
  },

  applyTimelineFilterChange(patch: TimelineFilterPatch, entry?: TimelineFilterUndo) {
    const filterUndoSummary = this.rememberTimelineFilterChange(patch, entry)
    if (patch.authorFilter !== undefined && patch.authorFilter !== this.data.authorFilter) this.profileAuthorFilterOwner = ''
    const { canReturnToCollections, filterTag, submittedKeyword, placeMonthPickerRevision } = this.data
    const changesCollectionTag = canReturnToCollections && patch.filterTag !== undefined && patch.filterTag !== filterTag
    // Renew the date controls when the controlling search changes.
    const changesKeywordMonthScope = patch.submittedKeyword !== undefined && patch.submittedKeyword !== submittedKeyword &&
      !this.hasTimelineMonthContext()
    this.setAlbumHeaderData({
      ...(changesCollectionTag || changesKeywordMonthScope ? { placeMonthPickerRevision: placeMonthPickerRevision + 1 } : {}),
      ...patch,
      ...(this.data.placeSearchOriginal ? { placeSearchOriginal: '' } : {}),
      ...(filterUndoSummary ? { filterUndoSummary } : {}),
    })
    this.rememberRecentTimelineSearch()
  },

  onToggleSearchBar() {
    if (this.data.bootState !== 'ready' || this.data.viewMode !== 'timeline') return
    const { searchBarOpen, searchActive, draftKeyword, searchInputFocused, awaitingSearch } = this.data
    const isOpen = searchBarOpen === true || searchInputFocused || awaitingSearch ||
      (searchBarOpen !== false && Boolean(searchActive || draftKeyword))
    const searchControlRevision = this.data.searchControlRevision
    if (isOpen) {
      if (this.searchBlurTimer !== undefined) clearTimeout(this.searchBlurTimer)
      this.setAlbumHeaderData({
        searchBarOpen: searchActive || draftKeyword ? false : null,
        searchInputFocused: false,
        searchControlRevision: searchControlRevision + 1,
        ...(awaitingSearch ? { awaitingSearch: false } : {}),
      })
      this.dismissSearchKeyboard()
      if (awaitingSearch && !this.data.feedLoaded) return this.refresh()
      return
    }
    lightHaptic()
    this.setAlbumHeaderData({ searchBarOpen: true, searchInputFocused: false },
      () => this.focusRenderedSearchInput(searchControlRevision))
  },

  focusRenderedSearchInput(searchControlRevision: number) {
    const focus = () => {
      if (!this.unloaded && this.pageVisible && this.data.bootState === 'ready' && this.data.viewMode === 'timeline' &&
          this.data.searchControlRevision === searchControlRevision &&
          (this.data.searchBarOpen === true || this.data.awaitingSearch)) {
        this.setAlbumHeaderData({ searchInputFocused: true })
      }
    }
    if (typeof wx.nextTick === 'function') wx.nextTick(focus)
    else focus()
  },

  onToggleTimelineFilters(e: WechatMiniprogram.BaseEvent) {
    if (!this.isCurrentTimelineFilterAction(e)) return
    if (this.data.searchInputFocused) this.dismissSearchKeyboard()
    const nextOpen = !this.data.timelineFiltersOpen
    if (!nextOpen) {
      this.closeTimelineFilters()
      return
    }
    lightHaptic()
    this.beginTimelineFilters()
  },

  beginTimelineFilters() {
    const selection = this.timelineFilterSelection()
    this.filterEntry = { owner: this.currentLikeOwner(), selection, photoAlbumMode: this.data.photoAlbumMode,
      profileAuthorFilterOwner: this.profileAuthorFilterOwner }
    this.setAlbumHeaderData({ timelineFiltersOpen: true, filterDraft: { ...selection }, filterDraftChanged: false,
      filterDraftRevision: this.data.filterDraftRevision + 1, filterDraftCount: 0 })
  },

  isDraftControl(e: WechatMiniprogram.BaseEvent) {
    return Number(e.currentTarget.dataset.draftRevision) > 0
  },

  stageTimelineFilters(e: WechatMiniprogram.BaseEvent, patch: Partial<TimelineFilterSelection>) {
    const { filterDraft, filterDraftRevision, timelineFiltersOpen, authorFilterLabels } = this.data
    const entry = this.filterEntry
    if (!entry || !timelineFiltersOpen || !filterDraft || entry.owner !== this.currentLikeOwner() ||
        e.currentTarget.dataset.draftRevision !== filterDraftRevision) return
    const next = { ...filterDraft, ...patch }
    const changed = (Object.keys(next) as (keyof TimelineFilterSelection)[]).some(key => next[key] !== entry.selection[key])
    this.setData({ filterDraft: next, filterDraftChanged: changed,
      filterDraftCount: timelineFilterLabels(next, authorFilterLabels).length + Number(!!next.submittedKeyword) })
  },

  onApplyTimelineFilters(e: WechatMiniprogram.BaseEvent) {
    if (!this.data.timelineFiltersOpen || !this.isCurrentTimelineFilterAction(e)) return
    const { filterDraft: draft, filterDraftChanged, filterDraftRevision, placeMonthPickerRevision } = this.data
    const entry = this.filterEntry
    if (!draft || !entry || this.checkingSession || entry.owner !== this.currentLikeOwner() ||
        e.currentTarget.dataset.draftRevision !== filterDraftRevision) return
    lightHaptic()
    this.closeTimelineFilters()
    if (!filterDraftChanged) return
    const { mediaFilter, filterTag, dateDay, dateYear, dateMonth } = draft
    const album = this.recapReturnForMonth(dateYear, dateMonth, dateDay)
    if (album && !dateDay && ((mediaFilter && mediaFilter !== entry.selection.mediaFilter) ||
        (filterTag && filterTag !== entry.selection.filterTag && !album.dayPanel && !album.albumDay))) album.followSelectedMonth = true
    const clearKeyword = !!entry.selection.submittedKeyword && !draft.submittedKeyword
    const keepInput = this.data.draftKeyword !== this.data.submittedKeyword
    if (clearKeyword) this.clearCollectionSearchReturn()
    this.dismissSearchKeyboard()
    this.applyTimelineFilterChange({ ...draft, canReturnToRecapAlbum: Boolean(album),
      ...(mediaFilter !== entry.selection.mediaFilter && mediaFilter !== 'image' ? { photoAlbumMode: false } : {}),
      ...(clearKeyword ? { searchActive: false, ...(keepInput ? {} : { searchKeyword: '', draftKeyword: '', searchBarOpen: null }) } : {}),
      placeMonthPickerRevision: placeMonthPickerRevision + 1, tagFilterRevision: (this.data.tagFilterRevision ?? 0) + 1,
    }, entry)
    return this.refresh()
  },

  closeTimelineFilters() {
    this.filterEntry = null
    this.setAlbumHeaderData({
      timelineFiltersOpen: false, filterDraft: null, filterDraftChanged: false, filterDraftCount: 0,
      timelinePlacesOpen: false,
      timelinePlaceState: 'idle',
      timelinePlaceChoices: [],
      timelinePlaceRevision: this.data.timelinePlaceRevision + 1,
    })
  },

  onToggleTimelinePlaces(e: WechatMiniprogram.BaseEvent) {
    if (!this.isCurrentTimelineFilterAction(e) || !this.data.timelineFiltersOpen) return
    if (this.data.timelinePlacesOpen) {
      this.setAlbumHeaderData({ timelinePlacesOpen: false, timelinePlaceState: 'idle', timelinePlaceChoices: [],
        timelinePlaceRevision: this.data.timelinePlaceRevision + 1 })
      return
    }
    this.setAlbumHeaderData({ timelinePlacesOpen: true })
    return this.readTimelinePlaces()
  },

  onRetryTimelinePlaces(e: WechatMiniprogram.BaseEvent) {
    if (this.isCurrentTimelineFilterAction(e) && this.data.timelinePlacesOpen && this.data.timelinePlaceState === 'failed') {
      return this.readTimelinePlaces(true)
    }
  },

  onTimelinePlaceInput(e: WechatMiniprogram.Input) {
    if (!this.data.timelinePlacesOpen || !this.isCurrentTimelineFilterAction(e)) return
    this.setData({ timelinePlaceQuery: e.detail.value })
    if (this.data.timelinePlaceState === 'ready') this.showTimelinePlaceChoices()
  },

  async readTimelinePlaces(force = false) {
    const owner = this.currentLikeOwner()
    const visibility = this.visibilityRevision
    const revision = this.data.timelinePlaceRevision + 1
    const isCurrent = () => this.pageVisible && this.data.viewMode === 'timeline' && this.data.timelinePlacesOpen &&
      revision === this.data.timelinePlaceRevision && visibility === this.visibilityRevision && owner === this.currentLikeOwner()
    this.setAlbumHeaderData({ timelinePlaceState: 'loading', timelinePlaceChoices: [], timelinePlaceHasMore: false, timelinePlaceRevision: revision })
    try {
      const result = await this.readCollections(owner, force, !force)
      if (!isCurrent()) return
      this.timelinePlaceCatalog = labelMapPlaces(result.places.map(place => {
        const [latitude, longitude] = (place.key || '').split(',').map(Number)
        return { ...place, id: place.key || place.name, address: place.address ?? '', latitude, longitude, momentCount: place.count }
      })).map(({ key, name, address, count, id, chipAddress, aliases }) => ({ key, name, address, count, rowKey: id, chipAddress, aliases }))
      this.setAlbumHeaderData({ timelinePlaceState: 'ready' })
      this.showTimelinePlaceChoices()
    } catch {
      if (isCurrent()) this.setAlbumHeaderData({ timelinePlaceState: 'failed' })
    }
  },

  onShowMoreTimelinePlaces(e: WechatMiniprogram.BaseEvent) {
    if (!this.isCurrentTimelineFilterAction(e) || !this.data.timelinePlacesOpen || !this.data.timelinePlaceHasMore ||
        e.currentTarget.dataset.placeRevision !== this.data.timelinePlaceRevision) return
    this.showTimelinePlaceChoices(this.data.timelinePlaceChoices.length + 8)
  },

  showTimelinePlaceChoices(limit = 8) {
    const places = this.timelinePlaceCatalog
    const matches = matchCollectionPlaces(places, this.data.timelinePlaceQuery) ?? places
    this.setAlbumHeaderData({ timelinePlaceChoices: matches.slice(0, limit), timelinePlaceHasMore: matches.length > limit,
      timelinePlaceRevision: this.data.timelinePlaceRevision + 1 })
  },

  onPickTimelinePlace(e: WechatMiniprogram.BaseEvent) {
    const { rowKey, placeRevision } = e.currentTarget.dataset
    if (!this.isCurrentTimelineFilterAction(e) || !this.data.timelinePlacesOpen || this.checkingSession ||
        this.likeOwner !== this.currentLikeOwner() || placeRevision !== this.data.timelinePlaceRevision) return
    const place = this.data.timelinePlaceChoices.find(item => item.rowKey === rowKey)
    if (!place) return
    if (this.isDraftControl(e)) return this.stageTimelineFilters(e, {
      locationKey: place.key ?? '', locationName: place.key ? '' : place.name,
      contextLabel: place.chipAddress ? `${place.name} · ${place.chipAddress}` : place.name,
    })
    this.setAlbumHeaderData({ timelineFiltersOpen: false, timelinePlacesOpen: false, timelinePlaceState: 'idle', timelinePlaceChoices: [],
      timelinePlaceRevision: this.data.timelinePlaceRevision + 1 })
    const locationKey = place.key ?? ''
    const locationName = locationKey ? '' : place.name
    if (locationKey === this.data.locationKey && locationName === this.data.locationName) return
    this.applyTimelineFilterChange({ locationKey, locationName,
      contextLabel: place.chipAddress ? `${place.name} · ${place.chipAddress}` : place.name,
      placeMonthPickerRevision: this.data.placeMonthPickerRevision + 1 })
    return this.refreshSearch()
  },

  isCurrentTimelineFilterAction(e: WechatMiniprogram.BaseEvent) {
    return this.pageVisible && this.data.bootState === 'ready' && this.data.viewMode === 'timeline' &&
      e.currentTarget.dataset.actionRevision === this.data.feedActionRevision
  },

  onUndoTimelineFilters(e: WechatMiniprogram.BaseEvent) {
    const saved = this.timelineFilterUndo
    if (!saved || !this.isCurrentTimelineFilterAction(e) || this.checkingSession || saved.owner !== this.currentLikeOwner()) return
    this.clearTimelineFilterUndo()
    this.dismissSearchKeyboard()
    const { dateYear, dateMonth, dateDay, submittedKeyword } = saved.selection
    this.profileAuthorFilterOwner = saved.profileAuthorFilterOwner
    this.setData({
      ...saved.selection, photoAlbumMode: saved.photoAlbumMode,
      ...(saved.input ?? {}),
      searchBarOpen: null,
      searchActive: Boolean(submittedKeyword),
      canReturnToRecapAlbum: Boolean(this.recapReturnForMonth(dateYear, dateMonth, dateDay)),
      placeMonthPickerRevision: this.data.placeMonthPickerRevision + 1,
    })
    return this.refreshSearch()
  },

  onPickFilter(e: WechatMiniprogram.BaseEvent) {
    const { key, actionRevision, tagRevision } = e.currentTarget.dataset
    if (actionRevision !== undefined && !this.isCurrentTimelineFilterAction(e)) return
    if (tagRevision !== undefined && (!this.pageVisible || this.data.bootState !== 'ready' ||
        this.data.viewMode !== 'timeline' || tagRevision !== (this.data.tagFilterRevision ?? 0))) return
    const filterTag = (key ?? '') as MomentTag | ''
    if (this.isDraftControl(e)) return this.stageTimelineFilters(e, { filterTag })
    if (filterTag === this.data.filterTag) return this.retryCurrentFeedIfNeeded()
    lightHaptic()
    const { dateYear, dateMonth, dateDay, canReturnToRecapAlbum } = this.data
    const album = this.recapAlbumReturn
    if (filterTag && canReturnToRecapAlbum && !dateDay && album && !album.dayPanel && !album.albumDay &&
        this.recapReturnForMonth(dateYear, dateMonth) === album) album.followSelectedMonth = true
    this.applyTimelineFilterChange({ filterTag })
    this.refresh()
  },

  onTogglePhotos(e?: WechatMiniprogram.BaseEvent) {
    // The photo control and date pickers share a revision across scope changes.
    if (e && (!this.pageVisible || this.data.bootState !== 'ready' || this.data.viewMode !== 'timeline' ||
        e.currentTarget.dataset.mediaRevision !== this.data.placeMonthPickerRevision)) return
    if (e && this.isDraftControl(e)) return this.stageTimelineFilters(e, { mediaFilter: this.data.filterDraft?.mediaFilter === 'image' ? '' : 'image' })
    return this.toggleTimelineMedia('image')
  },

  onSwitchToPhotoWall(e: WechatMiniprogram.BaseEvent) {
    if (!this.isCurrentTimelineFilterAction(e) || this.data.mediaFilter !== 'image' || this.data.photoAlbumMode) return
    this.showPhotoWall()
  },

  showPhotoWall() {
    this.dismissSearchKeyboard()
    this.setAlbumHeaderData({ photoAlbumMode: true, ...(this.data.albumWindow ? { rows: [], timelineMonths: [] } : {}) })
  },

  onClearTimelineMedia(e: WechatMiniprogram.BaseEvent) {
    if (this.isCurrentTimelineFilterAction(e) && this.data.mediaFilter) return this.toggleTimelineMedia('')
  },

  onPickTimelineMedia(e: WechatMiniprogram.BaseEvent) {
    if (!this.isCurrentTimelineFilterAction(e)) return
    const { media } = e.currentTarget.dataset
    if (this.isDraftControl(e)) {
      if (media === 'all' || media === 'voice' || media === 'video' || media === 'live') {
        this.stageTimelineFilters(e, { mediaFilter: media === 'all' || media === this.data.filterDraft?.mediaFilter ? '' : media })
      }
      return
    }
    if (media === 'voice' || media === 'video' || media === 'live') return this.toggleTimelineMedia(media)
    if (media === 'all' && this.data.canReturnToRecapAlbum && this.data.mediaFilter) return this.toggleTimelineMedia('')
  },

  toggleTimelineMedia(media: NonNullable<MomentFilters['mediaFilter']>, albumMode?: boolean) {
    this.dismissSearchKeyboard()
    const { mediaFilter, dateYear, dateMonth, dateDay, canReturnToRecapAlbum } = this.data
    const nextMedia = mediaFilter === media ? '' : media
    if (nextMedia !== mediaFilter) lightHaptic()
    const album = this.recapAlbumReturn
    if (nextMedia && canReturnToRecapAlbum && !dateDay && album && this.recapReturnForMonth(dateYear, dateMonth) === album) {
      album.followSelectedMonth = true
    }
    this.applyTimelineFilterChange({
      mediaFilter: nextMedia,
      ...(albumMode !== undefined || this.data.canReturnToCollections || nextMedia !== 'image'
        ? { photoAlbumMode: albumMode ?? nextMedia === 'image' } : {}),
      placeMonthPickerRevision: this.data.placeMonthPickerRevision + 1,
    })
    return this.refresh()
  },

  onPickTimelineRitual(e: WechatMiniprogram.BaseEvent) {
    if (!this.isCurrentTimelineFilterAction(e)) return
    const { ritual, clear } = e.currentTarget.dataset
    if (clear === true) {
      if (ritual === 'capsule' ? !this.data.capsuleOnly : ritual !== this.data.mood || !this.data.mood) return
    } else if (!this.data.timelineFiltersOpen) return
    if (ritual !== 'capsule' && !TIMELINE_MOOD_OPTIONS.some(option => option.key === ritual)) return
    lightHaptic()
    if (this.isDraftControl(e)) return this.stageTimelineFilters(e, ritual === 'capsule'
      ? { capsuleOnly: !this.data.filterDraft?.capsuleOnly } : { mood: this.data.filterDraft?.mood === ritual ? '' : ritual as TimelineMood })
    this.dismissSearchKeyboard()
    this.applyTimelineFilterChange(ritual === 'capsule' ? { capsuleOnly: !this.data.capsuleOnly }
      : { mood: this.data.mood === ritual ? '' : ritual as TimelineMood })
    return this.refresh()
  },

  onPickTimelineAuthor(e: WechatMiniprogram.BaseEvent) {
    if (!this.isCurrentTimelineFilterAction(e)) return
    const author = e.currentTarget.dataset.clear ? this.data.authorFilter : e.currentTarget.dataset.author
    if (author !== 'me' && author !== 'partner') return
    if (this.isDraftControl(e)) return this.stageTimelineFilters(e, { authorFilter: this.data.filterDraft?.authorFilter === author ? '' : author })
    lightHaptic()
    this.dismissSearchKeyboard()
    this.applyTimelineFilterChange({
      authorFilter: this.data.authorFilter === author ? '' : author,
      placeMonthPickerRevision: this.data.placeMonthPickerRevision + 1,
    })
    return this.refresh()
  },

  isCurrentSearchControl(e?: { currentTarget?: { dataset: { searchControlRevision?: number } } }) {
    const revision = e?.currentTarget?.dataset?.searchControlRevision
    return revision === undefined || (this.pageVisible && this.data.bootState === 'ready' &&
      this.data.viewMode === 'timeline' && revision === this.data.searchControlRevision)
  },

  onSearchInput(e: { detail: { value: string }; currentTarget?: WechatMiniprogram.BaseEvent['currentTarget'] }) {
    if (!this.isCurrentSearchControl(e)) return
    const value = e.detail.value
    // An edit after clearing filters takes precedence, even if the input ends up empty again.
    if (this.timelineFilterUndo) this.timelineFilterUndo.input = undefined
    if (value === this.data.searchKeyword) return
    const draftKeyword = value.trim()
    // The native input already contains this value. Keep it on the logic side during composition.
    if (e.currentTarget) this.data.searchKeyword = value
    this.setAlbumHeaderData({
      ...(e.currentTarget ? {} : { searchKeyword: value }),
      ...(draftKeyword === this.data.draftKeyword ? {} : { draftKeyword }),
      searchInputRevision: (this.data.searchInputRevision ?? 0) + 1,
    })
  },

  onRestoreSearchInput(e: WechatMiniprogram.BaseEvent) {
    const { draftKeyword, submittedKeyword, searchInputRevision = 0 } = this.data
    if (!this.isCurrentTimelineFilterAction(e) || e.currentTarget.dataset.inputRevision !== searchInputRevision ||
        draftKeyword === submittedKeyword) return
    this.onSearchInput({ detail: { value: submittedKeyword } })
    this.dismissSearchKeyboard()
  },

  onSearchInputFocus(e: WechatMiniprogram.BaseEvent) {
    if (!this.isCurrentSearchControl(e)) return
    if (this.searchBlurTimer !== undefined) clearTimeout(this.searchBlurTimer)
    this.setAlbumHeaderData({ searchInputFocused: true, recentSearchRevision: this.data.recentSearchRevision + 1 })
  },

  onSearchInputBlur(e?: WechatMiniprogram.BaseEvent) {
    if (this.unloaded) return
    if (!this.isCurrentSearchControl(e) || !this.data.searchInputFocused) return
    if (this.searchBlurTimer !== undefined) clearTimeout(this.searchBlurTimer)
    const { hasRecentSearches, draftKeyword, submittedKeyword } = this.data
    if (e && hasRecentSearches && draftKeyword === submittedKeyword) {
      // A tap on a history button can blur the native input before the tap is delivered.
      this.searchBlurTimer = setTimeout(() => this.onSearchInputBlur(), 180)
    } else {
      this.setAlbumHeaderData({ searchInputFocused: false })
    }
  },

  dismissSearchKeyboard() {
    this.onSearchInputBlur()
    wx.hideKeyboard?.({ complete: () => {} })
  },

  onBrowseFromSearch(e: WechatMiniprogram.BaseEvent) {
    if (!this.data.awaitingSearch || !this.isCurrentTimelineFilterAction(e)) return
    this.dismissSearchKeyboard()
    return this.refresh()
  },

  onSearchConfirm(e?: WechatMiniprogram.InputConfirm) {
    if (!this.isCurrentSearchControl(e)) return
    const dataset = e?.currentTarget?.dataset
    if (e && dataset?.actionRevision !== undefined && (!this.isCurrentTimelineFilterAction(e) ||
        dataset.inputRevision !== (this.data.searchInputRevision ?? 0))) return
    this.dismissSearchKeyboard()
    const value = e?.detail?.value ?? this.data.searchKeyword
    const kw = value.trim()
    if (value !== this.data.searchKeyword && e) this.onSearchInput(e)
    if (kw === this.data.submittedKeyword) {
      if (this.data.bootState !== 'ready') return this.retryCurrentFeedIfNeeded()
      if (!this.data.loading && (!this.data.feedLoaded || this.data.loadError)) this.refreshSearch(true)
      return
    }
    this.clearCollectionSearchReturn()
    this.applyTimelineFilterChange({ searchActive: Boolean(kw), submittedKeyword: kw })
    this.refreshSearch()
  },

  refreshSearch(preserve = false) {
    const owner = this.currentLikeOwner()
    const spaceId = getSession()?.coupleId
    const queryKey = JSON.stringify(this.feedFilters())
    const done = this.refresh(preserve)
    this.searchRefresh = { revision: this.feedRevision, owner, spaceId, queryKey, done }
    return done
  },

  retryCurrentFeedIfNeeded() {
    if (!this.data.feedLoaded || this.data.loadError) void this.onRetry()
  },

  onClearSearch(e?: WechatMiniprogram.BaseEvent) {
    const { bootState, viewMode, searchActive, feedActionRevision } = this.data
    if (e && (bootState !== 'ready' || viewMode !== 'timeline' || !searchActive ||
        e.currentTarget.dataset.actionRevision !== feedActionRevision)) return
    this.clearSubmittedSearch(e?.currentTarget.dataset.preserveDraft === true)
  },

  clearSubmittedSearch(preserveDraft: boolean) {
    this.clearCollectionSearchReturn()
    this.dismissSearchKeyboard()
    const { draftKeyword, submittedKeyword } = this.data
    const keepDraft = preserveDraft && Boolean(draftKeyword && draftKeyword !== submittedKeyword)
    this.applyTimelineFilterChange({
      submittedKeyword: '', searchActive: false,
      ...(keepDraft ? {} : { searchKeyword: '', draftKeyword: '', searchBarOpen: null }),
    })
    this.refreshSearch()
  },

  onRecapMonthTap(e: WechatMiniprogram.BaseEvent) {
    const { bootState, viewMode, recapYear, recapMonths, recapControlRevision } = this.data
    const { year, month: renderedMonth, revision } = e.currentTarget.dataset
    const month = Number(renderedMonth)
    if (bootState !== 'ready' || viewMode !== 'recap' || revision !== recapControlRevision ||
        Number(year) !== recapYear || !recapMonths.includes(month)) return
    void this.loadRecap(false, { month })
  },

  onOpenCuratedCollections() {
    if (!this.pageVisible || this.data.bootState !== 'ready' || this.data.viewMode !== 'collections' ||
        this.curatedNavigation) return
    const navigation = Symbol()
    this.curatedNavigation = navigation
    const fail = () => {
      if (this.curatedNavigation !== navigation) return
      this.curatedNavigation = null
      wx.showToast({ title: '未能打开精选合辑，请重试', icon: 'none' })
    }
    try {
      wx.navigateTo({ url: '/subpages/curated/curated', fail })
    } catch {
      fail()
    }
  },

  onPickCollectionSection(e: WechatMiniprogram.BaseEvent) {
    const { collectionSection, placeEntryRevision } = e.currentTarget.dataset
    if (placeEntryRevision === undefined || !this.canOpenCollectionEntry(placeEntryRevision) ||
        collectionSection === this.data.collectionSection ||
        (collectionSection !== 'tags' && collectionSection !== 'places')) return
    lightHaptic()
    this.scrollRestoreRevision++
    this.setData({ collectionSection, placeEntryRevision: this.data.placeEntryRevision + 1 })
  },

  onJumpToCollectionSection(e: WechatMiniprogram.BaseEvent) {
    const { section, placeEntryRevision } = e.currentTarget.dataset
    if (placeEntryRevision === undefined || !this.canOpenCollectionEntry(placeEntryRevision)) return
    if (section === 'place-search' && this.data.collectionSection === 'places' &&
        (this.data.collectionPlaceMatches ?? this.data.collections.places).length > 6) {
      this.scrollRestoreRevision++
      this.scrollBelowNav('#collection-place-search')
    }
  },

  onCollectionTagSearchInput(e: WechatMiniprogram.Input) {
    this.updateCollectionTagQuery(e.detail.value, e.currentTarget.dataset.placeEntryRevision)
  },

  onClearCollectionTagSearch(e: WechatMiniprogram.BaseEvent) {
    const { placeEntryRevision, tagQueryRevision } = e.currentTarget.dataset
    if (tagQueryRevision !== this.data.collectionTagQueryRevision) return
    this.updateCollectionTagQuery('', placeEntryRevision)
  },

  updateCollectionTagQuery(query: string, revision: unknown) {
    const { collections, collectionSection, collectionTagQuery, collectionTagQueryRevision } = this.data
    if (revision === undefined || collectionSection === 'places' || query === collectionTagQuery ||
        !this.canOpenCollectionEntry(revision)) return
    this.setData({
      collectionTagQuery: query,
      collectionTagMatches: matchCollectionTags(collections.tags, query),
      collectionTagQueryRevision: collectionTagQueryRevision + 1,
    })
  },

  onCollectionPlaceSearchInput(e: WechatMiniprogram.Input) {
    this.updateCollectionPlaceQuery(e.detail.value, e.currentTarget.dataset.placeEntryRevision)
  },

  onClearCollectionPlaceSearch(e: WechatMiniprogram.BaseEvent) {
    const { placeEntryRevision, placeQueryRevision } = e.currentTarget.dataset
    if (placeQueryRevision !== (this.data.collectionPlaceQueryRevision ?? 0)) return
    this.updateCollectionPlaceQuery('', placeEntryRevision)
  },

  collectionPlaceWindowPatch(places: CollectionPlaceVO[], query: string, limit?: number) {
    const windowLimit = limit ?? this.collectionPlaceLimit
    const filtered = matchCollectionPlaces(places, query)
    const list = filtered ?? places
    const shouldWindow = Boolean(filtered) || places.length > windowLimit
    const windowed = shouldWindow ? list.slice(0, windowLimit) : null
    return {
      collectionPlaceMatches: windowed,
      collectionPlaceHasMore: list.length > windowLimit,
    }
  },

  appendMoreCollectionPlaces() {
    const { collections, collectionPlaceQuery, collectionPlaceMatches } = this.data
    const list = matchCollectionPlaces(collections.places, collectionPlaceQuery) ?? collections.places
    const currentLength = collectionPlaceMatches ? collectionPlaceMatches.length : collections.places.length
    const nextLimit = Math.min(list.length, Math.max(this.collectionPlaceLimit, currentLength) + COLLECTION_PLACE_WINDOW_SIZE)
    if (nextLimit <= currentLength) return
    this.collectionPlaceLimit = nextLimit
    const patch: WechatMiniprogram.IAnyObject = { collectionPlaceHasMore: list.length > nextLimit }
    if (collectionPlaceMatches) {
      list.slice(currentLength, nextLimit).forEach((item, offset) => {
        patch[`collectionPlaceMatches[${currentLength + offset}]`] = item
      })
    } else {
      patch.collectionPlaceMatches = list.slice(0, nextLimit)
    }
    this.setData(patch)
  },

  onShowMoreCollectionPlaces(e: WechatMiniprogram.BaseEvent) {
    const { placeEntryRevision, placeQueryRevision } = e.currentTarget.dataset
    if (!this.canOpenCollectionEntry(placeEntryRevision) ||
        (placeQueryRevision !== undefined && placeQueryRevision !== (this.data.collectionPlaceQueryRevision ?? 0))) return
    this.appendMoreCollectionPlaces()
  },

  updateCollectionPlaceQuery(query: string, revision: unknown) {
    const { collections, collectionSection, collectionPlaceQuery, collectionPlaceQueryRevision } = this.data
    if (revision === undefined || collectionSection === 'tags' || query === collectionPlaceQuery ||
        !this.canOpenCollectionEntry(revision)) return
    this.collectionPlaceLimit = COLLECTION_PLACE_WINDOW_SIZE
    this.setData({
      collectionPlaceQuery: query,
      ...this.collectionPlaceWindowPatch(collections.places, query, COLLECTION_PLACE_WINDOW_SIZE),
      collectionPlaceQueryRevision: (collectionPlaceQueryRevision ?? 0) + 1,
    })
  },

  onTapCollectionTag(e: WechatMiniprogram.BaseEvent) {
    const { key, placeEntryRevision, mediaFilter, tagQueryRevision } = e.currentTarget.dataset
    if (!this.canOpenCollectionEntry(placeEntryRevision) ||
        (tagQueryRevision !== undefined && tagQueryRevision !== this.data.collectionTagQueryRevision)) return
    this.markCollectionAlbumOpened()
    this.rememberCollectionOverview(e, 'tag', key)
    this.clearTimelineFilterUndo()
    // Reopening a collection needs a new list, even when its filters match the previous visit.
    this.loadedQueryKey = ''
    this.recapAlbumReturn = null
    this.profileAuthorFilterOwner = ''
    this.setData({
      ...RITUAL_FILTER_DEFAULTS, filterTag: key as MomentTag, authorFilter: '', mediaFilter: mediaFilter === 'image' ? 'image' : '', photoAlbumMode: mediaFilter === 'image',
      tagFilterRevision: (this.data.tagFilterRevision ?? 0) + 1,
      placeMonthPickerRevision: this.data.placeMonthPickerRevision + 1,
      viewMode: 'timeline', searchActive: false, searchKeyword: '', draftKeyword: '', submittedKeyword: '',
      contextLabel: '', locationKey: '', locationName: '', dateYear: 0, dateMonth: 0, dateDay: '', canReturnToRecapAlbum: false,
      canReturnToCollections: Boolean(this.collectionOverviewReturn),
      collectionComposeTag: this.collectionOverviewReturn?.kind === 'tag'
        ? MOMENT_TAG_POST.find(item => item.key === key)?.key ?? '' : '',
    })
    this.refresh()
  },

  onOpenSearchCardTag(e: WechatMiniprogram.BaseEvent) {
    return this.openSearchCardScope(e, 'tag')
  },

  onOpenSearchCardPlace(e: WechatMiniprogram.BaseEvent) {
    return this.openSearchCardScope(e, 'place')
  },

  openSearchCardScope(e: WechatMiniprogram.BaseEvent, kind: 'tag' | 'place') {
    const { id } = e.currentTarget.dataset
    const { submittedKeyword, resultSearchKeyword, loading, loadError, deletedMoments, pendingPlaceScenes } = this.data
    if (!this.isCurrentTimelineFilterAction(e) || this.checkingSession || loading || loadError ||
        !submittedKeyword || submittedKeyword !== resultSearchKeyword || this.collectionSearchReturn?.openedAlbum ||
        this.data.canReturnToCollections || deletedMoments[id] || pendingPlaceScenes[id]) return
    const moment = this.rawMoments.find(moment => moment.id === id)
    if (!moment) return
    const { tag, location } = moment
    const name = location?.name?.trim()
    if (kind === 'tag' ? !tag || !tagLabel(tag) : !name) return
    const context = kind === 'tag' ? { locationKey: '', label: '', tag } : {
      locationKey: mapLocationKey(location), locationName: location?.name,
      label: location?.address && location.address !== name ? `${name} · ${location.address}` : name || '',
    }
    const saved = this.captureSearchReturn()
    if (!saved) return
    this.collectionSearchReturn = saved
    this.markCollectionAlbumOpened()
    this.dismissSearchKeyboard()
    this.loadedQueryKey = ''
    this.applyMomentsContext(context, true)
    return this.refresh()
  },

  onComposeCollectionTag(e: WechatMiniprogram.BaseEvent) {
    const { tag } = e.currentTarget.dataset
    const album = this.collectionOverviewReturn
    const { collectionComposeTag, filterTag, mediaFilter } = this.data
    const owner = this.currentLikeOwner()
    if (!collectionComposeTag || !this.isCurrentTimelineFilterAction(e) || this.unloaded || this.checkingSession ||
        this.composeNavigation || this.detailNavigation || !owner || owner !== this.likeOwner ||
        album?.owner !== owner || album.kind !== 'tag' || album.key !== tag ||
        tag !== collectionComposeTag || tag !== filterTag || (mediaFilter && mediaFilter !== 'image')) return
    const current = getSession()
    if (current?.status !== 'ready' || !current.coupleId) return
    const session = captureCoupleWriteSession()
    const revision = this.feedRevision
    const isCurrent = () => !this.unloaded && !!session.getCurrent() && revision === this.feedRevision &&
      this.collectionOverviewReturn === album && this.data.viewMode === 'timeline' &&
      this.data.filterTag === tag && this.data.mediaFilter === mediaFilter
    const handoff = prepareCollectionTagDraft({ tag: collectionComposeTag, isCurrent })
    this.cancelComposeHandoff = handoff.cancel
    this.openCompose(`/pages/compose/compose?collectionTagDraft=${handoff.token}`, handoff.cancel)
  },

  onTapCollectionPlace(e: WechatMiniprogram.BaseEvent) {
    const { name, label = name, locationKey = '', placeEntryRevision, placeQueryRevision, mediaFilter } = e.currentTarget.dataset as {
      name: string; label?: string; locationKey?: string; placeEntryRevision?: number; placeQueryRevision?: number; mediaFilter?: string
    }
    if (!this.canOpenCollectionEntry(placeEntryRevision) ||
        (placeQueryRevision !== undefined && placeQueryRevision !== (this.data.collectionPlaceQueryRevision ?? 0))) return
    this.markCollectionAlbumOpened()
    const key = locationKey || name
    this.rememberCollectionOverview(e, 'place', key)
    const place = this.data.collections.places.find(group => group.rowKey === key)
    this.openPlaceTimeline({ locationKey, label: place ? this.collectionPlaceLabel(place) : label,
      locationName: name, mediaFilter: mediaFilter === 'image' ? 'image' : '' })
    if (this.collectionOverviewReturn?.kind === 'place') this.showCollectionPlaceNeighbors(key)
  },

  collectionPlaceLabel(place: CollectionPlaceVO) {
    return place.address && place.address !== place.name ? `${place.name} · ${place.address}` : place.name
  },

  showCollectionPlaceNeighbors(key: string) {
    const places = matchCollectionPlaces(this.data.collections.places, this.data.collectionPlaceQuery) ?? this.data.collections.places
    const index = places.findIndex(place => place.rowKey === key)
    const previous = index > 0 ? places[index - 1] : undefined
    const next = index >= 0 ? places[index + 1] : undefined
    this.setData({ collectionPlaceBrowse: previous || next ? {
      key, previous: previous ? this.collectionPlaceLabel(previous) : '', next: next ? this.collectionPlaceLabel(next) : '',
    } : null })
  },

  onStepCollectionPlace(e: WechatMiniprogram.BaseEvent) {
    const { locationKey, locationName, collectionPlaceBrowse, loading } = this.data
    const { placeOffset } = e.currentTarget.dataset
    const key = locationKey || locationName
    const saved = this.collectionOverviewReturn
    if (!this.isCurrentTimelineFilterAction(e) || this.checkingSession || loading ||
        saved?.kind !== 'place' || saved.owner !== this.currentLikeOwner() ||
        collectionPlaceBrowse?.key !== key || (placeOffset !== -1 && placeOffset !== 1)) return
    const places = matchCollectionPlaces(this.data.collections.places, this.data.collectionPlaceQuery) ?? this.data.collections.places
    const index = places.findIndex(place => place.rowKey === key)
    const target = index >= 0 ? places[index + placeOffset] : undefined
    if (!target) return
    this.dismissSearchKeyboard()
    this.clearTimelineFilterUndo()
    this.setData({
      locationKey: target.key || '', locationName: target.key ? '' : target.sourceName,
      contextLabel: this.collectionPlaceLabel(target),
      tagFilterRevision: (this.data.tagFilterRevision ?? 0) + 1,
      placeMonthPickerRevision: this.data.placeMonthPickerRevision + 1,
    })
    this.showCollectionPlaceNeighbors(target.rowKey)
    return this.refresh()
  },

  canOpenCollectionEntry(revision: unknown) {
    // Direct filter selections have no rendered card. WXML taps carry the current revision.
    return revision === undefined || (this.isCurrentPlaceEntry('collections', revision) &&
      this.collectionsCache?.owner === this.currentLikeOwner())
  },

  isCurrentPlaceEntry(mode: 'map' | 'collections', revision: unknown) {
    return this.pageVisible && !this.unloaded && this.data.bootState === 'ready' && this.data.viewMode === mode &&
      revision === this.data.placeEntryRevision
  },

  openPlaceTimeline(context: MomentsContext & { locationName?: string; mediaFilter?: MomentFilters['mediaFilter'] }) {
    // Each explicit entry starts a fresh visit, even when it uses the same filters.
    this.loadedQueryKey = ''
    this.applyMomentsContext(context, true)
    void this.refresh()
  },

  hasTimelineMonthContext() {
    const { locationKey, locationName, mediaFilter, canReturnToCollections, filterTag } = this.data
    return Boolean(locationKey || locationName || mediaFilter === 'image' || (canReturnToCollections && filterTag))
  },

  canChangeTimelineDate(steppingDay = false) {
    const { bootState, viewMode, submittedKeyword, canReturnToRecapAlbum, authorFilter, mediaFilter, capsuleOnly, mood, dateDay, filterTag } = this.data
    return this.pageVisible && bootState === 'ready' && viewMode === 'timeline' &&
      (!canReturnToRecapAlbum || Boolean((steppingDay && dateDay) || submittedKeyword || authorFilter || mediaFilter || capsuleOnly || mood ||
        (filterTag && !dateDay)) || this.hasTimelineMonthContext())
  },

  isCurrentTimelineDateControl(e: WechatMiniprogram.BaseEvent) {
    if (Number(e.currentTarget.dataset.pickerRevision) !== this.data.placeMonthPickerRevision) return false
    if (!this.isDraftControl(e)) return this.canChangeTimelineDate()
    return this.pageVisible && this.data.bootState === 'ready' && this.data.viewMode === 'timeline' &&
      !!this.data.filterDraft && this.data.filterDraftRevision === e.currentTarget.dataset.draftRevision
  },

  onPickTimelineDay(e: WechatMiniprogram.PickerChange) {
    if (!this.isCurrentTimelineDateControl(e)) return
    return this.setTimelineDay(String(e.detail.value), e)
  },

  onStepTimelineDay(e: WechatMiniprogram.BaseEvent) {
    const { dateDay, feedActionRevision } = this.data
    const { actionRevision, dayOffset } = e.currentTarget.dataset
    if (!this.canChangeTimelineDate(true) || !dateDay || actionRevision !== feedActionRevision ||
        (dayOffset !== -1 && dayOffset !== 1)) return
    const date = new Date(`${dateDay}T00:00:00Z`)
    if (!Number.isFinite(date.getTime())) return
    date.setUTCDate(date.getUTCDate() + dayOffset)
    return this.setTimelineDay(date.toISOString().slice(0, 10))
  },

  setTimelineDay(dateDay: string, event?: WechatMiniprogram.BaseEvent) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(dateDay) || dateDay < '1970-01-01' || dateDay > todayKey()) return
    const parsed = new Date(`${dateDay}T00:00:00Z`)
    if (!Number.isFinite(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== dateDay) return
    if (event && this.isDraftControl(event)) {
      const recap = this.data.canReturnToRecapAlbum && this.data.dateDay
      return this.stageTimelineFilters(event, { dateDay, dateYear: recap ? parsed.getUTCFullYear() : 0,
        dateMonth: recap ? parsed.getUTCMonth() + 1 : 0, ...(recap ? { contextLabel: dateDay } : {}) })
    }
    if (dateDay === this.data.dateDay) return this.retryCurrentFeedIfNeeded()
    this.dismissSearchKeyboard()
    const current = this.data
    const recapDay = Boolean(current.dateDay && current.canReturnToRecapAlbum &&
      this.recapReturnForMonth(current.dateYear, current.dateMonth, current.dateDay))
    this.applyTimelineFilterChange({
      dateDay, dateYear: recapDay ? parsed.getUTCFullYear() : 0, dateMonth: recapDay ? parsed.getUTCMonth() + 1 : 0,
      canReturnToRecapAlbum: recapDay,
      ...(recapDay ? { contextLabel: dateDay } : {}),
      placeMonthPickerRevision: current.placeMonthPickerRevision + 1,
    })
    return this.refresh()
  },

  onPickPlaceYear(e: WechatMiniprogram.PickerChange) {
    const selection = this.isDraftControl(e) && this.data.filterDraft || this.data
    if (!this.isCurrentTimelineDateControl(e) || !(selection.submittedKeyword || selection.locationKey || selection.locationName ||
        (selection.dateYear && !selection.dateMonth))) return
    const match = /^(\d{4})(?:-(?:0[1-9]|1[0-2])(?:-(?:0[1-9]|[12]\d|3[01]))?)?$/.exec(String(e.detail.value))
    if (match) return this.setTimelineDateRange(Number(match[1]), 0, e)
  },

  onPickPlaceMonth(e: WechatMiniprogram.PickerChange) {
    if (!this.isCurrentTimelineDateControl(e)) return
    const match = /^(\d{4})-(0[1-9]|1[0-2])(?:-\d{2})?$/.exec(String(e.detail.value))
    if (!match) return
    return this.setTimelineDateRange(Number(match[1]), Number(match[2]), e)
  },

  onStepTimelineMonth(e: WechatMiniprogram.BaseEvent) {
    const { dateYear, dateMonth, feedActionRevision } = this.data
    const { actionRevision, monthOffset } = e.currentTarget.dataset
    if (!this.canChangeTimelineDate() || !dateYear || !dateMonth || actionRevision !== feedActionRevision ||
        (monthOffset !== -1 && monthOffset !== 1)) return
    const index = dateYear * 12 + dateMonth - 1 + monthOffset
    return this.setTimelineDateRange(Math.floor(index / 12), index % 12 + 1)
  },

  onStepTimelineYear(e: WechatMiniprogram.BaseEvent) {
    const { dateYear, dateMonth, dateDay } = this.data
    const { yearOffset } = e.currentTarget.dataset
    if (!this.isCurrentTimelineFilterAction(e) || !dateYear || dateMonth || dateDay ||
        (yearOffset !== -1 && yearOffset !== 1)) return
    return this.setTimelineDateRange(dateYear + yearOffset, 0)
  },

  onShowTimelineDayMonth(e: WechatMiniprogram.BaseEvent) {
    if (!this.isCurrentTimelineFilterAction(e) || !this.data.dateDay) return
    const [year, month] = this.data.dateDay.split('-').map(Number)
    return this.setTimelineDateRange(year, month)
  },

  onShowTimelineMonthYear(e: WechatMiniprogram.BaseEvent) {
    const { dateYear, dateMonth, dateDay, authorFilter, submittedKeyword } = this.data
    if (!this.isCurrentTimelineFilterAction(e) || !(dateDay || (dateYear && dateMonth)) || !authorFilter || !submittedKeyword) return
    return this.setTimelineDateRange(dateDay ? Number(dateDay.slice(0, 4)) : dateYear, 0)
  },

  setTimelineDateRange(dateYear: number, dateMonth: number, event?: WechatMiniprogram.BaseEvent) {
    if (dateYear < 1970 || dateYear > 9999) return
    if (event && this.isDraftControl(event)) return this.stageTimelineFilters(event, { dateYear, dateMonth, dateDay: '' })
    if (!this.data.dateDay && dateYear === this.data.dateYear && dateMonth === this.data.dateMonth) return this.retryCurrentFeedIfNeeded()
    if (dateMonth) lightHaptic()
    this.dismissSearchKeyboard()
    this.applyTimelineFilterChange({
      dateYear, dateMonth, dateDay: '', placeMonthPickerRevision: this.data.placeMonthPickerRevision + 1,
      canReturnToRecapAlbum: Boolean(this.recapReturnForMonth(dateYear, dateMonth)),
    })
    return this.refresh()
  },

  onClearPlaceMonth(e?: WechatMiniprogram.BaseEvent) {
    if (e && !this.isCurrentTimelineDateControl(e)) return
    if (!this.data.dateDay && !this.data.dateYear) return
    this.applyTimelineFilterChange({
      dateYear: 0, dateMonth: 0, dateDay: '', canReturnToRecapAlbum: false,
      placeMonthPickerRevision: this.data.placeMonthPickerRevision + 1,
      ...((this.data.locationKey || this.data.locationName) ? {} : { contextLabel: '' }),
    })
    return this.refresh()
  },

  onRelaxEmptySearch(e: WechatMiniprogram.BaseEvent) {
    const { loading, loadingMore, feedLoaded, loadError, empty, total, searchRelaxation } = this.data
    if (!this.isCurrentTimelineFilterAction(e) || loading || loadingMore ||
        !feedLoaded || loadError || !empty || total !== 0 || !searchRelaxation ||
        this.loadedQueryKey !== JSON.stringify(this.feedFilters())) return
    const { emptyFilter } = e.currentTarget.dataset
    if (emptyFilter === 'author-media') {
      const { submittedKeyword, authorFilter, mediaFilter, placeMonthPickerRevision } = this.data
      if (!submittedKeyword || !authorFilter || !mediaFilter) return
      this.dismissSearchKeyboard()
      this.applyTimelineFilterChange({ authorFilter: '', mediaFilter: '', placeMonthPickerRevision: placeMonthPickerRevision + 1 })
      return this.refresh()
    }
    const clearsAuthor = emptyFilter === 'author' && this.data.authorFilter
    const clearsMedia = emptyFilter === 'media' && this.data.mediaFilter
    if (clearsMedia === 'image') return this.onTogglePhotos()
    if (clearsAuthor || clearsMedia) {
      this.applyTimelineFilterChange({
        ...(clearsAuthor ? { authorFilter: '' } : { mediaFilter: '' }),
        placeMonthPickerRevision: this.data.placeMonthPickerRevision + 1,
      })
      return this.refresh()
    }
    if (emptyFilter !== undefined) return
    if (searchRelaxation === '不限关键词') return this.clearSubmittedSearch(true)
    if (searchRelaxation === '不限标签') {
      this.applyTimelineFilterChange({ filterTag: '' })
      return this.refresh()
    }
  },

  onClearContext(e?: WechatMiniprogram.BaseEvent) {
    if (e && !this.isCurrentTimelineFilterAction(e)) return
    const { locationName, locationKey, dateYear, dateMonth, dateDay } = this.data
    const hasLocation = Boolean(locationName || locationKey)
    if (!hasLocation && !dateDay && !dateYear) return
    this.applyTimelineFilterChange({
      locationName: '', locationKey: '', contextLabel: hasLocation && dateMonth ? `${dateYear} 年 ${dateMonth} 月` : '',
      placeMonthPickerRevision: this.data.placeMonthPickerRevision + 1,
      ...(hasLocation ? {} : { dateYear: 0, dateMonth: 0, dateDay: '', canReturnToRecapAlbum: false }),
    })
    void this.refresh()
  },

  async onClearAllFilters(e?: WechatMiniprogram.BaseEvent) {
    if (e && !this.isCurrentTimelineFilterAction(e)) return
    if (e && this.isDraftControl(e)) return this.stageTimelineFilters(e, {
      ...RITUAL_FILTER_DEFAULTS, filterTag: '', mediaFilter: '', authorFilter: '', submittedKeyword: '',
      locationName: '', locationKey: '', contextLabel: '', dateYear: 0, dateMonth: 0, dateDay: '',
    })
    if (!this.data.hasActiveFilters) return
    if (this.data.timelineFiltersOpen) this.closeTimelineFilters()
    this.clearCollectionSearchReturn()
    this.dismissSearchKeyboard()
    const { draftKeyword, submittedKeyword } = this.data
    const keepDraft = Boolean(draftKeyword && draftKeyword !== submittedKeyword)
    this.applyTimelineFilterChange({
      ...RITUAL_FILTER_DEFAULTS,
      filterTag: '', authorFilter: '', mediaFilter: '', photoAlbumMode: false, submittedKeyword: '', searchActive: false,
      ...(keepDraft ? {} : { searchKeyword: '', draftKeyword: '', searchBarOpen: null }),
      locationName: '', locationKey: '', contextLabel: '', dateYear: 0, dateMonth: 0, dateDay: '',
      canReturnToRecapAlbum: false, placeMonthPickerRevision: this.data.placeMonthPickerRevision + 1,
    })
    await this.refresh()
  },

  onExpandText(e: WechatMiniprogram.BaseEvent) {
    const id = String(e.currentTarget.dataset.id)
    this.setData({ [`expandedTexts.${id}`]: !this.data.expandedTexts[id] })
  },

  onReturnToSceneText(e: WechatMiniprogram.BaseEvent) {
    if (!this.isCurrentTimelineFilterAction(e)) return
    const { id } = e.currentTarget.dataset
    if (typeof id !== 'string' || !this.data.expandedTexts[id] || this.data.deletedMoments[id] ||
        this.data.pendingPlaceScenes[id]) return
    const index = this.data.rows.findIndex(row => row.type === 'moment' && row.scene.id === id &&
      row.scene.content.length > 180 && row.scene.layout !== 'signal')
    if (index < 0) return
    this.scrollRestoreRevision++
    this.scrollBelowNav(`#scene-text-${index}`)
  },

  updateRecapYears(preserveSelectedYear = true, businessDay = todayKey()) {
    const [currentYear, currentMonth] = businessDay.split('-').map(Number)
    const startYear = Number(getCouple()?.startDate.slice(0, 4)) || currentYear
    const { recapYear } = this.data
    const selectedYear = preserveSelectedYear && Number.isInteger(recapYear) && recapYear >= 1970 && recapYear <= currentYear
      ? recapYear : currentYear
    const rangeStart = Math.max(1970, Math.min(startYear, this.oldestRecapYear ?? currentYear, currentYear))
    const earliestYear = Math.min(rangeStart, selectedYear)
    const recapEarliestConfirmedYear = this.oldestRecapYear === undefined ? 0 : rangeStart
    const recapYears = Array.from({ length: currentYear - earliestYear + 1 }, (_, index) => currentYear - index)
    const recapYearIndex = Math.max(0, recapYears.indexOf(recapYear))
    const nextYear = recapYears[recapYearIndex]
    const month = this.data.recapMonth || currentMonth
    // A space change can fall back from a past year to this year.
    const recapMonth = !preserveSelectedYear && nextYear !== recapYear && nextYear === currentYear
      ? Math.min(month, currentMonth) : month
    const previousMonths = this.data.recapAlbumMonths
    const months = previousMonths[0]?.year === earliestYear && previousMonths[previousMonths.length - 1]?.year === currentYear
      ? previousMonths
      : [...recapYears].reverse().flatMap(year => this.data.recapMonths.map(month => ({
        key: recapMonthKey(year, month), year, month,
        recapIssueLabel: `VOL.${month} · ${RECAP_ISSUE_MONTHS[month - 1]} ${year}`,
      })))
    const recapAlbumIndex = Math.max(0, months.findIndex(item => item.year === nextYear && item.month === recapMonth))
    const previousYears = this.data.recapYears
    // Appending older years leaves every index in an open picker valid.
    const keepYearPicker = nextYear === recapYear && previousYears[0] === recapYears[0] && previousYears.length <= recapYears.length
    const selectionChanged = nextYear !== recapYear || recapMonth !== this.data.recapMonth
    if (selectionChanged) this.stopRecapPull()
    this.setData({ recapYears, recapYearIndex, recapYear: nextYear, recapMonth, recapAlbumIndex,
      recapCurrentMonthKey: businessDay.slice(0, 7), recapEarliestConfirmedYear,
      ...(selectionChanged ? { recapSavedMomentId: '' } : {}),
      ...(selectionChanged || months !== previousMonths ? this.retireRecapControls({ keepYearPicker, keepPostcard: !selectionChanged }) : {}),
      ...(months === previousMonths ? {} : { recapAlbumMonths: months }),
    })
    if (this.data.viewMode === 'recap' && nextYear === recapYear) this.syncRecapAlbumCovers()
  },

  onRetryRecapYears(e: WechatMiniprogram.BaseEvent) {
    const { bootState, viewMode, recapYearsError, recapYearsRetryRevision } = this.data
    if (!this.pageVisible || this.unloaded || bootState !== 'ready' || viewMode !== 'recap' || !recapYearsError ||
        this.recapYearsRead || e.currentTarget.dataset.retryRevision !== recapYearsRetryRevision) return
    return this.refreshRecapYears()
  },

  refreshRecapYears() {
    if (this.recapYearsRead) return this.recapYearsRead
    this.setData({ recapYearsRetrying: true })
    const request = this.readRecapYears().finally(() => {
      if (this.recapYearsRead !== request) return
      this.recapYearsRead = null
      this.setData({ recapYearsRetrying: false, recapYearsRetryRevision: this.data.recapYearsRetryRevision + 1 })
    })
    this.recapYearsRead = request
    return request
  },

  async readRecapYears() {
    const revision = ++this.recapYearsRevision
    const owner = this.currentLikeOwner()
    try {
      const oldestYear = await getOldestRecapYear()
      if (revision !== this.recapYearsRevision || owner !== this.currentLikeOwner()) return
      if (oldestYear !== null && (!Number.isInteger(oldestYear) || oldestYear < 1970)) throw new Error('年份无效')
      this.setData({ recapYearsError: false })
      if (oldestYear === this.oldestRecapYear) return
      this.oldestRecapYear = oldestYear
      const selectedYear = this.data.recapYear
      this.updateRecapYears()
      if (this.data.viewMode === 'recap' && selectedYear !== this.data.recapYear) await this.loadRecap()
    } catch {
      if (revision === this.recapYearsRevision && owner === this.currentLikeOwner()) this.setData({ recapYearsError: true })
    }
  },

  onPickRecapMonthTitle(e: WechatMiniprogram.PickerChange) {
    const { monthKey, revision } = e.currentTarget.dataset
    if (!this.isCurrentRecapControl(monthKey, revision)) return
    const key = String(e.detail.value).slice(0, 7)
    this.selectRecapAlbumMonth(this.data.recapAlbumMonths.findIndex(item => item.key === key), key)
  },

  onPickRecapYear(e: WechatMiniprogram.PickerChange) {
    const { bootState, viewMode, recapYearPickerRevision } = this.data
    if (bootState !== 'ready' || viewMode !== 'recap' || e.currentTarget.dataset.revision !== recapYearPickerRevision) return
    const recapYearIndex = Number(e.detail.value)
    const recapYear = this.data.recapYears[recapYearIndex]
    if (recapYear === undefined) return
    if (recapYear !== this.data.recapYear) lightHaptic()
    void this.loadRecap(false, { year: recapYear, yearIndex: recapYearIndex })
    this.updateRecapYears()
  },

  onPreviousRecapYearSameMonth(e: WechatMiniprogram.BaseEvent) {
    const { monthKey, revision } = e.currentTarget.dataset
    const { recapYear, recapMonth, recapEarliestConfirmedYear, recapAlbumMonths } = this.data
    const year = recapYear - 1
    if (!this.isCurrentRecapControl(monthKey, revision) || !recapEarliestConfirmedYear || year < recapEarliestConfirmedYear) return
    const index = recapAlbumMonths.findIndex(item => item.year === year && item.month === recapMonth)
    this.selectRecapAlbumMonth(index)
  },

  onReturnToCurrentRecapMonth(e: WechatMiniprogram.BaseEvent) {
    const { monthKey, revision } = e.currentTarget.dataset
    if (!this.isCurrentRecapControl(monthKey, revision)) return
    const businessDay = todayKey()
    const currentMonthKey = businessDay.slice(0, 7)
    // A tap immediately after midnight may beat the visible-page clock update.
    if (currentMonthKey !== this.data.recapCurrentMonthKey) this.updateRecapYears(true, businessDay)
    const index = this.data.recapAlbumMonths.findIndex(item => item.key === currentMonthKey)
    this.selectRecapAlbumMonth(index)
  },

  onRecapAlbumChange(e: WechatMiniprogram.SwiperChange) {
    if (e.detail.source === 'touch' && e.currentTarget.dataset.revision === this.data.recapSwiperRevision) {
      this.selectRecapAlbumMonth(e.detail.current, e.detail.currentItemId, RECAP_SWIPE_SETTLE_MS)
    }
  },

  onStepRecapAlbum(e: WechatMiniprogram.BaseEvent) {
    const { monthKey, step, revision } = e.currentTarget.dataset
    if (revision !== this.data.recapControlRevision || !this.isCurrentRecapMonth(monthKey)) return
    this.selectRecapAlbumMonth(this.data.recapAlbumIndex + Number(step))
  },

  selectRecapAlbumMonth(index: number, key?: string, settleMs = 0) {
    const { bootState, viewMode, recapAlbumMonths, recapAlbumIndex, recapYears } = this.data
    const selected = recapAlbumMonths[index]
    if (bootState !== 'ready' || viewMode !== 'recap' || !selected || index === recapAlbumIndex ||
        (key && selected.key !== key)) return
    lightHaptic()
    const turn = index < recapAlbumIndex ? 'older' : 'newer'
    void this.loadRecap(false, { year: selected.year, month: selected.month, yearIndex: recapYears.indexOf(selected.year), turn }, settleMs)
  },

  syncRecapAlbumCovers() {
    const { recapAlbumIndex, recapStats, recapMemories, recapYear, recapMonth } = this.data
    this.setData({
      recapAlbumCovers: this.recapCoversAt(recapAlbumIndex, recapStats, recapMemories),
      ...this.recapMonthPickerData(recapYear, recapMonth),
    })
  },

  recapMonthPickerData(year: number, selectedMonth: number) {
    const recapMonthOccupancy: Partial<Record<number, string>> = {}
    let nearest = 0
    for (const month of this.data.recapMonths) {
      const entry = this.recapCache[recapMonthKey(year, month)]
      const total = entry?.confirmedCoverTotal
      // The grid shows the last confirmed occupancy. Opening the month still applies the normal refresh deadline.
      if (!entry?.expiresAt || entry.statsError || entry.previewError ||
          total === undefined || entry.recapStats?.total !== total || entry.previewTotal !== total || recapVersionsDiffer(entry)) continue
      recapMonthOccupancy[month] = total > 0 ? '有回忆' : '无回忆'
      if (month !== selectedMonth && total > 0 &&
          (!nearest || Math.abs(month - selectedMonth) < Math.abs(nearest - selectedMonth))) nearest = month
    }
    return { recapMonthOccupancy, recapKnownMonth: recapMonthOccupancy[selectedMonth] === '无回忆' ? nearest : 0 }
  },

  recapCoversAt(recapAlbumIndex: number, recapStats: RecapStats | null, recapMemories: RecapMemory[]) {
    const { recapAlbumMonths } = this.data
    const recapAlbumCovers: Record<string, RecapAlbumCover> = {}
    // Keep native slide indices stable across months and mount only the three nearby covers.
    for (const month of recapAlbumMonths.slice(Math.max(0, recapAlbumIndex - 1), recapAlbumIndex + 2)) {
      const selected = month === recapAlbumMonths[recapAlbumIndex]
      const cached = this.recapCache[month.key]
      const memories = selected ? recapMemories : cached?.recapMemories
      const stats = selected ? recapStats : cached?.recapStats
      const statsTotal = cached?.statsError ? undefined : stats?.total
      const previewTotal = cached?.previewError ? undefined : cached?.previewTotal
      // A cover labels the whole month. Keep the agreed count while the preview is unavailable.
      const totalsDisagree = statsTotal !== undefined && previewTotal !== undefined &&
        (statsTotal !== previewTotal || (cached && recapVersionsDiffer(cached)))
      const total = cached?.previewError
        ? cached.confirmedCoverTotal ?? (statsTotal === 0 ? undefined : statsTotal)
        : totalsDisagree ? cached?.confirmedCoverTotal : statsTotal ?? previewTotal ?? cached?.confirmedCoverTotal
      const memory = memories?.find(item => item.coverUrl && (item.hasPhotos || item.hasLive)) ?? memories?.find(item => item.coverUrl)
      const source = memory ?? memories?.find(item => !!item.content) ?? memories?.[0]
      const previous = this.data.recapAlbumCovers[month.key]
      recapAlbumCovers[month.key] = {
        ...(source ? { excerpt: Array.from(source.content || source.mediaLabel || '').slice(0, 68).join(''), date: source.date } : {}),
        ...(total !== undefined && (total > 0 || !memories?.length) ? { total } : {}),
        ...(memory ? {
          imageAttempt: previous?.memory?.coverAttempt === memory.coverAttempt ? previous.imageAttempt : ++this.recapCoverAttempt,
          memory: { coverUrl: memory.coverUrl, coverAttempt: memory.coverAttempt,
            storedPreviews: memory.storedPreviews, previewOriginals: memory.previewOriginals },
        } : {}),
      }
    }
    return recapAlbumCovers
  },

  isCurrentRecapMonth(monthKey: unknown) {
    const { bootState, viewMode, recapYear, recapMonth } = this.data
    return bootState === 'ready' && viewMode === 'recap' && monthKey === recapMonthKey(recapYear, recapMonth)
  },

  isCurrentRecapControl(monthKey: unknown, revision: unknown) {
    return this.pageVisible && revision === this.data.recapControlRevision && this.isCurrentRecapMonth(monthKey) &&
      this.likeOwner === this.currentLikeOwner()
  },

  onOpenRecapSavedMemory(e: WechatMiniprogram.BaseEvent) {
    const { id, monthKey, revision } = e.currentTarget.dataset
    const { recapSavedMomentId, recapLoading, recapPreviewFailed, recapYear, recapMonth } = this.data
    if (!id || id !== recapSavedMomentId || recapLoading || recapPreviewFailed ||
        !this.isCurrentRecapControl(monthKey, revision)) return
    this.openMomentDetail(id, { year: recapYear, month: recapMonth })
  },

  onOpenKnownRecapMonth(e: WechatMiniprogram.BaseEvent) {
    const { monthKey, revision, month } = e.currentTarget.dataset
    if (!this.isCurrentRecapControl(monthKey, revision) || !month || month !== this.data.recapKnownMonth ||
        this.data.recapLoading || this.data.secondaryError || this.data.recapTotalsChanged) return
    void this.loadRecap(false, { month })
  },

  onJumpToRecapSection(e: WechatMiniprogram.BaseEvent) {
    const { monthKey, revision, section } = e.currentTarget.dataset
    if (!this.isCurrentRecapControl(monthKey, revision) || (section !== 'month-picker' && section !== 'recorded-days')) return
    this.scrollRecapIndex(`recap-${section}`, () => this.isCurrentRecapControl(monthKey, revision), ++this.scrollRestoreRevision)
  },

  scrollRecapIndex(target: string, isCurrent: () => boolean, scrollRevision: number) {
    if (scrollRevision !== this.scrollRestoreRevision || !this.data.recapDetailsExpanded) return
    this.setData({ recapIndexTarget: '' }, () => {
      if (scrollRevision === this.scrollRestoreRevision && this.data.recapDetailsExpanded && isCurrent()) {
        this.setData({ recapIndexTarget: target })
      }
    })
  },

  onReturnToRecapMonthPicker(e: WechatMiniprogram.BaseEvent) {
    const { monthKey, revision } = e.currentTarget.dataset
    if (!this.isCurrentRecapControl(monthKey, revision) ||
        this.data.recapMemories.length < 6 || this.data.recapMonths.length < 2) return
    const scrollRevision = ++this.scrollRestoreRevision
    const scrollToPicker = () => {
      if (scrollRevision === this.scrollRestoreRevision && this.data.recapDetailsExpanded &&
          this.isCurrentRecapControl(monthKey, revision)) {
        this.setData({ recapIndexTarget: 'recap-month-picker' })
      }
    }
    this.setData({ recapDetailsExpanded: true, recapIndexTarget: '' }, scrollToPicker)
  },

  onTapRecapCover(e: WechatMiniprogram.BaseEvent) {
    const { key, revision } = e.currentTarget.dataset
    if (!this.isCurrentRecapControl(key, revision) ||
        (this.data.recapAlbumCovers[key]?.total === 0 && !this.data.recapStatsFailed &&
          !this.data.recapPreviewFailed && !this.data.recapTotalsChanged)) return
    this.onOpenRecap()
  },

  recapReturnForMonth(year: number | undefined, month: number | undefined, day?: string): RecapAlbumReturn | null {
    const saved = this.recapAlbumReturn
    if (!year || !month || !saved || saved.owner !== this.currentLikeOwner()) return null
    // Day navigation follows the selected date while keeping the original expanded album.
    if (day) return (saved.dayPanel || saved.albumDay) && Number(day.slice(0, 4)) === year && Number(day.slice(5, 7)) === month ? saved : null
    if (saved.year === year && saved.month === month) return saved
    // Another month has no album scroll position or expanded controls to restore.
    if (saved.followSelectedMonth && this.data.recapYears.includes(year)) {
      return { owner: saved.owner, year, month, scrollTop: 0 }
    }
    return null
  },

  onReturnToRecapAlbum(e?: WechatMiniprogram.BaseEvent) {
    const { bootState, viewMode, canReturnToRecapAlbum, dateYear, dateMonth, dateDay, feedActionRevision } = this.data
    if (!this.pageVisible || bootState !== 'ready' || viewMode !== 'timeline' || !canReturnToRecapAlbum) return
    const saved = this.recapReturnForMonth(dateYear, dateMonth, dateDay)
    if (!saved) return
    if (e) {
      const { monthKey, actionRevision } = e.currentTarget.dataset
      if (monthKey !== recapMonthKey(dateYear, dateMonth) || actionRevision !== feedActionRevision) return
    }
    if (saved.albumDay) return this.restoreSearchReturn(saved.albumDay.album, saved.albumDay)
    this.recapAlbumReturn = saved
    this.switchView('recap')
  },

  async showRecapAlbum() {
    const saved = this.recapAlbumReturn
    this.recapAlbumReturn = null
    this.setData({ canReturnToRecapAlbum: false })
    void this.refreshRecapYears()
    const target = saved?.origin ?? saved
    const restore = saved && target && saved.owner === this.currentLikeOwner() && this.data.recapYears.includes(target.year)
      ? { ...saved, year: target.year, month: target.month } : null
    const visibility = this.visibilityRevision
    const loading = this.loadRecap(false, restore ? {
      year: restore.year, month: restore.month, yearIndex: this.data.recapYears.indexOf(restore.year),
    } : {})
    const scrollRevision = this.scrollRestoreRevision
    if (!restore) {
      this.setData({ recapDetailsExpanded: false })
      return
    }
    this.setData({ recapDetailsExpanded: Boolean(restore.detailsExpanded),
      recapMediaLookupExpanded: Boolean(restore.mediaLookupExpanded) })
    if (restore.dayPanel || (!this.data.recapStats && !this.data.recapMemories.length)) await loading
    const restoreScroll = () => setTimeout(() => {
      if (this.data.viewMode === 'recap' && this.visibilityRevision === visibility &&
          this.scrollRestoreRevision === scrollRevision && restore.owner === this.currentLikeOwner() &&
          this.data.recapYear === restore.year && this.data.recapMonth === restore.month) {
        wx.pageScrollTo({ scrollTop: restore.scrollTop, duration: 0 })
      }
    }, 0)
    const stats = this.data.recapStats
    const day = restore.dayPanel
    if (day && this.visibilityRevision === visibility && this.scrollRestoreRevision === scrollRevision &&
        this.isCurrentRecapMonth(recapMonthKey(restore.year, restore.month)) &&
        restore.owner === this.currentLikeOwner() && !this.data.recapDayPanel &&
        (stats?.recordedDays ?? stats?.sameDay)?.some(item => item.date === day.date)) {
      const version = day.continuation?.version ?? day.version
      const cache = this.recapCache[recapMonthKey(restore.year, restore.month)]
      const canRestoreDay = day.continuation && version !== undefined
        ? [this.timelineVersion, cache?.statsVersion, cache?.previewVersion].every(current => current === undefined || current <= version)
        : version !== undefined && version === this.timelineVersion
      if (canRestoreDay) {
        const entries = day.entries.filter(entry => !this.data.deletedMoments[entry.id])
        this.setData({ recapDayPanel: { ...day, attempt: ++this.recapDayAttempt, entries } })
      } else if (day.continuation) {
        // Wait for the first replacement page so the saved position has content to scroll into.
        void this.readRecapDay(day.date, [], undefined, undefined, restoreScroll)
        return
      } else {
        void this.readRecapDay(day.date)
      }
    }
    restoreScroll()
  },

  onOpenRecapPhotos(e: WechatMiniprogram.BaseEvent) {
    if (!(this.data.recapAlbumPhotos.length || this.data.recapPhotoListAvailable) || this.data.recapLoading || this.data.recapPhotoOpening) return
    const position = readRecapPhotoPosition(this.likeOwner, e.currentTarget.dataset.monthKey)
    return this.openRecapPhotoList(e, position)
  },

  async openRecapPhotoList(e: WechatMiniprogram.BaseEvent, position: Pick<RecapPhotoPosition, 'photoKey' | 'skip'> | null = null) {
    if (!this.isCurrentRecapControl(e.currentTarget.dataset.monthKey, e.currentTarget.dataset.revision)) return false
    const album = { owner: this.likeOwner, monthKey: e.currentTarget.dataset.monthKey as string }
    const reading = this.onOpenRecap(e, { mediaFilter: 'image' })
    const { feedRevision, visibilityRevision, scrollRestoreRevision } = this
    const isCurrent = () => feedRevision === this.feedRevision && visibilityRevision === this.visibilityRevision &&
      this.pageVisible && this.data.viewMode === 'timeline' && album.owner === this.currentLikeOwner()
    await reading
    if (!isCurrent()) return false
    if (position && !this.data.loadError) {
      while (scrollRestoreRevision === this.scrollRestoreRevision && !this.data.albumViewer && !this.detailNavigation) {
        const index = this.albumIndex.get(position.photoKey) ?? -1
        if (index >= 0 && !this.data.deletedMoments[this.feedAlbumPhotos[index].id]) {
          // A pending change can hide a photo temporarily without invalidating its saved position.
          if (this.data.pendingPlaceScenes[this.feedAlbumPhotos[index].id]) break
          if (position.skip === Infinity) this.scrollBelowNav('#feed-photo-album')
          await this.showAlbumPhoto(index)
          return true
        }
        const { skip, hasMore, loadingMore } = this.data
        if (!hasMore) {
          if (readRecapPhotoPosition(album.owner, album.monthKey)?.photoKey === position.photoKey) {
            try {
              wx.removeStorageSync(recapPhotoPositionKey(album.owner, album.monthKey))
              const legacy = wx.getStorageSync(RECAP_PHOTO_POSITION_KEY) as Partial<RecapPhotoPosition> | undefined
              if (legacy?.owner === album.owner && legacy.monthKey === album.monthKey) wx.removeStorageSync(RECAP_PHOTO_POSITION_KEY)
            } catch {}
          }
          break
        }
        // Read through the previous depth and at most one more page for newly inserted records.
        if (loadingMore || skip > position.skip) break
        await this.loadMore()
        if (!isCurrent()) return false
        if (this.data.loadMoreError || this.data.skip <= skip) break
      }
    }
    if (this.feedAlbumPhotos.length && !this.data.albumViewer && scrollRestoreRevision === this.scrollRestoreRevision) {
      this.scrollBelowNav('#feed-photo-album')
    }
    return true
  },

  async onOpenRecapMap(e: WechatMiniprogram.BaseEvent) {
    const { monthKey, revision } = e.currentTarget.dataset
    const stats = this.data.recapStats
    if (!this.isCurrentRecapControl(monthKey, revision) || this.recapMapNavigation || !stats?.placeCount || stats.mappedPlaceCount === 0) return
    const isCurrent = () => this.isCurrentRecapControl(monthKey, revision)
    const scrollRevision = this.scrollRestoreRevision
    return this.navigateToFootprint(`?month=${monthKey}`, '未能打开当月足迹，请重试', isCurrent,
      stats.mappedPlaceCount !== undefined ? undefined : async () => {
        const locations = await readLegacyRecapPlaces(monthKey)
        if (!isCurrent() || this.data.recapStats !== stats) return false
        const cached = this.recapCache[monthKey]
        const recapStats = { ...stats, ...locations }
        if (cached?.recapStats === stats) cached.recapStats = recapStats
        this.setData({ recapStats, ...this.recapDiaryData(this.data.recapMemories, recapStats) }, () => {
          if (!locations.mappedPlaceCount && locations.historicalPlaces.length && this.isCurrentRecapControl(monthKey, revision)) {
            this.scrollRecapIndex('recap-historical-places', isCurrent, scrollRevision)
          }
        })
        return locations.mappedPlaceCount > 0
      })
  },

  onOpenFullFootprint(e: WechatMiniprogram.BaseEvent) {
    const { placeEntryRevision } = e.currentTarget.dataset
    if (!this.isCurrentPlaceEntry('map', placeEntryRevision) || this.recapMapNavigation || this.likeOwner !== this.currentLikeOwner()) return
    this.navigateToFootprint('')
  },

  clearEmbeddedMapTimers() {
    if (this.embeddedMapTimer !== undefined) {
      clearTimeout(this.embeddedMapTimer)
      this.embeddedMapTimer = undefined
    }
    if (this.embeddedMapLazyListener) {
      wx.offLazyLoadError?.(this.embeddedMapLazyListener)
      this.embeddedMapLazyListener = undefined
    }
  },

  cancelEmbeddedMapLoad(resetIdle = false) {
    this.clearEmbeddedMapTimers()
    if ((resetIdle && this.data.embeddedMapState !== 'idle') ||
        (!resetIdle && this.data.embeddedMapState === 'loading')) {
      this.setData({ embeddedMapState: 'idle' })
    }
  },

  beginEmbeddedMapLoad(checkIfReady = false) {
    if (!this.pageVisible || this.unloaded || this.data.bootState !== 'ready' ||
        this.data.viewMode !== 'map') return
    if (this.data.embeddedMapState === 'ready') {
      if (checkIfReady) {
        this.embeddedMapActivitySeq++
        this.setData({ embeddedMapCheckToken: this.data.embeddedMapCheckToken + 1 })
      }
      return
    }
    if (this.data.embeddedMapState === 'failed' && checkIfReady) return
    this.clearEmbeddedMapTimers()
    const attempt = ++this.embeddedMapAttemptSeq
    const owner = this.currentLikeOwner()
    this.embeddedMapActivitySeq++
    this.setData({
      embeddedMapActivated: true,
      embeddedMapState: 'loading',
      embeddedMapAttempt: attempt,
    })
    const isCurrent = () => !this.unloaded && this.pageVisible && this.data.bootState === 'ready' &&
      this.data.viewMode === 'map' && this.currentLikeOwner() === owner &&
      this.data.embeddedMapAttempt === attempt && this.data.embeddedMapState === 'loading'
    if (typeof wx.onLazyLoadError === 'function') {
      const listener: WechatMiniprogram.OnLazyLoadErrorCallback = event => {
        if (!isMapSubpackageError(event)) return
        if (this.embeddedMapLazyListener === listener) this.clearEmbeddedMapTimers()
        if (isCurrent()) this.setData({ embeddedMapState: 'failed' })
      }
      this.embeddedMapLazyListener = listener
      wx.onLazyLoadError(listener)
    }
    const timer = setTimeout(() => {
      if (this.embeddedMapTimer !== timer) return
      this.embeddedMapTimer = undefined
      if (isCurrent()) {
        this.clearEmbeddedMapTimers()
        this.setData({ embeddedMapState: 'failed' })
      }
    }, EMBEDDED_MAP_LOAD_TIMEOUT_MS)
    this.embeddedMapTimer = timer
    const handle = timer as ReturnType<typeof setTimeout> & { unref?: () => void }
    handle.unref?.()
  },

  onEmbeddedMapReady(e: WechatMiniprogram.CustomEvent<{ attempt?: number }>) {
    const attempt = Number(e?.detail?.attempt)
    if (this.unloaded || attempt !== this.data.embeddedMapAttempt) return
    this.clearEmbeddedMapTimers()
    if (this.data.embeddedMapState !== 'ready') this.setData({ embeddedMapState: 'ready' })
  },

  onRetryEmbeddedMapMount() {
    if (!this.pageVisible || this.unloaded || this.data.bootState !== 'ready' ||
        this.data.viewMode !== 'map') return
    this.setData({
      embeddedMapState: 'idle',
      embeddedMapRefreshToken: this.data.embeddedMapRefreshToken + 1,
    })
    this.beginEmbeddedMapLoad()
  },

  currentMapSessionKey() {
    const session = getSession()
    return JSON.stringify([session?.status, session?.coupleId, session?.openid, session?.role])
  },

  onEmbeddedMapRead() {
    if (this.unloaded) return
    this.embeddedMapActivitySeq++
    this.embeddedMapSessionKey = this.currentMapSessionKey()
  },

  onEmbeddedMapPlaceSelect(e: WechatMiniprogram.CustomEvent<{ placeId?: string }>) {
    if (this.unloaded) return
    this.embeddedSelectedPlaceId = String(e?.detail?.placeId || '')
  },

  onEmbeddedMapOpenFootprint(e: WechatMiniprogram.CustomEvent<{ placeId?: string }>) {
    if (!this.pageVisible || this.unloaded || this.data.bootState !== 'ready' ||
        this.data.viewMode !== 'map' || this.recapMapNavigation || this.likeOwner !== this.currentLikeOwner()) return
    const placeId = String(e?.detail?.placeId || '')
    this.navigateToFootprint(placeId ? `?place=${encodeURIComponent(placeId)}` : '')
  },

  onEmbeddedMapOpenPlace(e: WechatMiniprogram.CustomEvent<{ place?: MapPlace; label?: string }>) {
    const place = e?.detail?.place
    if (!place || !this.pageVisible || this.unloaded || this.data.bootState !== 'ready' ||
        this.data.viewMode !== 'map' || this.likeOwner !== this.currentLikeOwner()) return
    const session = getSession()
    if (session?.status === 'ready' && session.coupleId) {
      const captured = captureCoupleWriteSession()
      this.mapReturn = { placeId: place.id, scrollTop: this.pageScrollTop, isCurrent: () => Boolean(captured.getCurrent()) }
    }
    this.embeddedSelectedPlaceId = place.id
    this.openPlaceTimeline({ locationKey: place.id, label: e?.detail?.label || place.name })
  },

  onEmbeddedMapOpenStory(e: WechatMiniprogram.CustomEvent<{ id?: string; locationKey?: string }>) {
    const id = String(e?.detail?.id || '')
    const locationKey = String(e?.detail?.locationKey || '')
    if (!id || !this.pageVisible || this.unloaded || this.data.bootState !== 'ready' ||
        this.data.viewMode !== 'map' || this.likeOwner !== this.currentLikeOwner()) return
    this.openMomentDetail(id, { locationKey })
  },

  onEmbeddedMapRecordVisit(e: WechatMiniprogram.CustomEvent<{ place?: MapPlace }>) {
    const place = e?.detail?.place
    if (!place || !this.pageVisible || this.unloaded || this.data.bootState !== 'ready' ||
        this.data.viewMode !== 'map' || this.composeNavigation || this.likeOwner !== this.currentLikeOwner()) return
    const session = captureCoupleWriteSession()
    const isCurrent = () => !this.unloaded && !!session.getCurrent() && this.data.viewMode === 'map' &&
      this.embeddedSelectedPlaceId === place.id
    const handoff = prepareFootprintVisit({
      location: { name: place.name, address: place.address, latitude: place.latitude, longitude: place.longitude },
      month: '',
      isCurrent,
      onSaved: (_date, location) => {
        if (!isCurrent()) return
        const samePlace = location && `${location.latitude.toFixed(4)},${location.longitude.toFixed(4)}` === place.id
        this.mapVisitSaved = { isCurrent, changedPlace: !samePlace }
      },
    })
    this.cancelComposeHandoff = handoff.cancel
    this.openCompose(`/pages/compose/compose?footprintVisit=${handoff.token}`, handoff.cancel)
  },

  onReturnToFullFootprint(e: WechatMiniprogram.BaseEvent) {
    const target = this.data.footprintReturn
    if (!target || !this.isCurrentTimelineFilterAction(e) || this.likeOwner !== this.currentLikeOwner() || this.recapMapNavigation) return
    const query = [target.month && `month=${target.month}`, target.originMonth && `originMonth=${target.originMonth}`,
      `place=${encodeURIComponent(target.placeId)}`].filter(Boolean).join('&')
    this.navigateToFootprint(`?${query}`)
  },

  async navigateToFootprint(query: string, failureMessage = '未能打开足迹，请重试',
    isCurrent = () => this.pageVisible, prepare?: () => Promise<boolean>) {
    const navigation = Symbol()
    this.recapMapNavigation = navigation
    let opened = false
    const fail = () => {
      if (opened || this.recapMapNavigation !== navigation) return
      this.recapMapNavigation = null
      if (isCurrent()) wx.showToast({ title: failureMessage, icon: 'none' })
    }
    try {
      if (prepare) {
        const ready = await prepare()
        if (this.recapMapNavigation !== navigation) return
        if (!ready || !isCurrent()) {
          this.recapMapNavigation = null
          return
        }
      }
      wx.navigateTo({ url: `/subpages/map/map${query}`, success: () => { opened = true }, fail,
        complete: result => {
          if (result?.errMsg === 'navigateTo:ok') opened = true
          else fail()
        },
      })
    } catch {
      fail()
    }
  },

  onOpenRecapHistoricalPlace(e: WechatMiniprogram.BaseEvent) {
    const { monthKey, revision, locationKey } = e.currentTarget.dataset
    if (!this.isCurrentRecapControl(monthKey, revision)) return
    const place = this.data.recapStats?.historicalPlaces?.find(item => item.key === locationKey)
    if (!place?.key) return
    this.onOpenRecap(e, { place })
  },

  onOpenRecapTopTag(e: WechatMiniprogram.BaseEvent) {
    const tag = this.data.recapStats?.topTagKey
    if (!tag || tag !== e.currentTarget.dataset.tag) return
    this.onOpenRecap(e, { tag })
  },

  onOpenRecapAuthor(e: WechatMiniprogram.BaseEvent) {
    const { author } = e.currentTarget.dataset
    if (author !== 'me' && author !== 'partner') return
    const stats = this.data.recapStats
    const role = author === 'me' ? this.data.myRole : this.data.myRole === 'A' ? 'B' : 'A'
    if (!stats || !(role === 'A' ? stats.countA : stats.countB)) return
    this.onOpenRecap(e, { authorFilter: author })
  },

  canLookUpRecapMedia() {
    const { recapLoading, recapStats, recapMemories, recapStatsFailed, recapPreviewFailed, recapTotalsChanged } = this.data
    return !recapLoading && Boolean(recapMemories.length || (recapStats && recapStats.total > 0) ||
      recapStatsFailed || recapPreviewFailed || recapTotalsChanged)
  },

  onToggleRecapMediaLookup(e: WechatMiniprogram.BaseEvent) {
    const { monthKey, revision } = e.currentTarget.dataset
    const { recapHasVideo, recapHasLive, recapHasVoice, recapMediaLookupExpanded } = this.data
    if (!this.isCurrentRecapControl(monthKey, revision) || !this.canLookUpRecapMedia() ||
        (recapHasVideo && recapHasLive && recapHasVoice)) return
    this.setData({ recapMediaLookupExpanded: !recapMediaLookupExpanded })
  },

  onOpenRecapVoices(e: WechatMiniprogram.BaseEvent) {
    return this.openRecapMediaList(e, 'voice')
  },

  onOpenRecapMedia(e: WechatMiniprogram.BaseEvent) {
    const { media } = e.currentTarget.dataset
    if (media === 'video' || media === 'live') return this.openRecapMediaList(e, media)
  },

  openRecapMediaList(e: WechatMiniprogram.BaseEvent, mediaFilter: 'voice' | 'video' | 'live') {
    const { monthKey, revision } = e.currentTarget.dataset
    if (!this.isCurrentRecapControl(monthKey, revision)) return
    const { recapYear: year, recapMonth: month, recapHasVoice, recapHasVideo, recapHasLive, recapMediaLookupExpanded, recapDetailsExpanded } = this.data
    const available = { voice: recapHasVoice, video: recapHasVideo, live: recapHasLive }
    if (!available[mediaFilter] && !(recapMediaLookupExpanded && this.canLookUpRecapMedia())) return
    if (this.recapSearchReturn) this.recapSearchReturn.openedAlbum = true
    this.stopRecapPull()
    this.closeAlbumViewer()
    this.setData({ ...this.retireRecapControls(), recapDayPanel: null })
    this.applyMomentsContext({ locationKey: '', label: `${year} 年 ${month} 月`, dateFilter: { year, month }, mediaFilter }, true)
    if (this.recapAlbumReturn) {
      this.recapAlbumReturn.followSelectedMonth = true
      this.recapAlbumReturn.mediaLookupExpanded = recapMediaLookupExpanded
      this.recapAlbumReturn.detailsExpanded = recapDetailsExpanded
    }
    return this.refresh()
  },

  clearYearImprintTimers() {
    if (this.yearImprintTimer !== undefined) {
      clearTimeout(this.yearImprintTimer)
      this.yearImprintTimer = undefined
    }
    if (this.yearImprintLazyListener) {
      wx.offLazyLoadError?.(this.yearImprintLazyListener)
      this.yearImprintLazyListener = undefined
    }
  },

  cancelYearImprintLoad(resetIdle = false) {
    this.clearYearImprintTimers()
    if ((resetIdle && this.data.yearImprintState !== 'idle') ||
        (!resetIdle && this.data.yearImprintState === 'loading')) {
      this.setData({ yearImprintState: 'idle' })
    }
  },

  beginYearImprintLoad(checkIfReady = false) {
    if (!this.pageVisible || this.unloaded || this.data.bootState !== 'ready' ||
        this.data.viewMode !== 'recap' || !this.data.recapYear) return
    if (this.data.yearImprintState === 'ready') {
      if (checkIfReady) this.setData({ yearImprintCheckToken: this.data.yearImprintCheckToken + 1 })
      return
    }
    this.clearYearImprintTimers()
    const attempt = ++this.yearImprintAttemptSeq
    const owner = this.currentLikeOwner()
    this.setData({ yearImprintState: 'loading', yearImprintAttempt: attempt })
    const isCurrent = () => !this.unloaded && this.pageVisible && this.data.bootState === 'ready' &&
      this.data.viewMode === 'recap' && this.currentLikeOwner() === owner &&
      this.data.yearImprintAttempt === attempt && this.data.yearImprintState === 'loading'
    if (typeof wx.onLazyLoadError === 'function') {
      const listener: WechatMiniprogram.OnLazyLoadErrorCallback = event => {
        if (!isZineSubpackageError(event)) return
        if (this.yearImprintLazyListener === listener) this.clearYearImprintTimers()
        if (isCurrent()) this.setData({ yearImprintState: 'failed' })
      }
      this.yearImprintLazyListener = listener
      wx.onLazyLoadError(listener)
    }
    const timer = setTimeout(() => {
      if (this.yearImprintTimer !== timer) return
      this.yearImprintTimer = undefined
      if (isCurrent()) {
        this.clearYearImprintTimers()
        this.setData({ yearImprintState: 'failed' })
      }
    }, YEAR_IMPRINT_LOAD_TIMEOUT_MS)
    this.yearImprintTimer = timer
    const handle = timer as ReturnType<typeof setTimeout> & { unref?: () => void }
    handle.unref?.()
  },

  onYearImprintReady(e: WechatMiniprogram.CustomEvent<{ attempt?: number }>) {
    const attempt = Number(e?.detail?.attempt)
    if (this.unloaded || attempt !== this.data.yearImprintAttempt) return
    this.clearYearImprintTimers()
    if (this.data.yearImprintState !== 'ready') this.setData({ yearImprintState: 'ready' })
  },

  onRetryYearImprintMount() {
    if (!this.pageVisible || this.unloaded || this.data.bootState !== 'ready' ||
        this.data.viewMode !== 'recap' || !this.data.recapYear) return
    this.setData({
      yearImprintState: 'idle',
      yearImprintRefreshToken: this.data.yearImprintRefreshToken + 1,
    })
    this.beginYearImprintLoad()
  },

  invalidateYearHeatmap(forceCurrent = false) {
    if (!forceCurrent && !this.data.yearImprintAttempt && this.data.yearImprintState === 'idle') return
    if (forceCurrent) {
      this.setData({ yearImprintRefreshToken: this.data.yearImprintRefreshToken + 1 })
    } else {
      this.setData({ yearImprintInvalidateToken: this.data.yearImprintInvalidateToken + 1 })
    }
  },

  onOpenZine(e: WechatMiniprogram.BaseEvent) {
    const { bootState, viewMode, recapYear } = this.data
    const year = Number(e.currentTarget.dataset.year)
    if (!this.pageVisible || bootState !== 'ready' || viewMode !== 'recap' || !year ||
        year !== recapYear || this.zineNavigation || this.likeOwner !== this.currentLikeOwner()) return

    const navigation = this.zineNavigation = Symbol()
    this.setData({ openingAnnualZine: true })
    let opened = false
    const succeed = () => { opened = true }
    const fail = () => {
      if (opened || this.zineNavigation !== navigation || this.unloaded) return
      this.zineNavigation = null
      this.setData({ openingAnnualZine: false })
      if (this.pageVisible && this.data.viewMode === 'recap' && this.likeOwner === this.currentLikeOwner()) {
        wx.showToast({ title: '未能打开年度特刊，请重试', icon: 'none' })
      }
    }
    lightHaptic()
    try {
      wx.navigateTo({
        url: `/subpages/zine/zine?year=${year}`,
        success: succeed,
        fail,
        complete: result => {
          if (result?.errMsg === 'navigateTo:ok') succeed()
          else fail()
        },
      })
    } catch {
      fail()
    }
  },

  onYearImprintPickYear(e: WechatMiniprogram.CustomEvent<{ value?: number; revision?: number }>) {
    this.onPickRecapYear({
      detail: { value: e.detail?.value ?? 0 },
      currentTarget: { dataset: { revision: e.detail?.revision } },
    } as unknown as WechatMiniprogram.PickerChange)
  },

  onYearImprintOpenZine(e: WechatMiniprogram.CustomEvent<{ year?: number }>) {
    this.onOpenZine({
      currentTarget: { dataset: { year: e.detail?.year ?? this.data.recapYear } },
    } as unknown as WechatMiniprogram.BaseEvent)
  },

  onYearImprintOpenDate(e: WechatMiniprogram.CustomEvent<{ date?: string }>) {
    const date = String(e.detail?.date || '')
    const { bootState, viewMode } = this.data
    if (!date || !this.pageVisible || bootState !== 'ready' || viewMode !== 'recap' ||
        this.likeOwner !== this.currentLikeOwner()) return
    this.onOpenRecap(undefined, { date })
  },

  onYearImprintOpenCompose(e: WechatMiniprogram.CustomEvent<{ date?: string }>) {
    const date = String(e.detail?.date || '')
    const { bootState, viewMode, recapYear } = this.data
    if (!date || !this.pageVisible || bootState !== 'ready' || viewMode !== 'recap' ||
        this.likeOwner !== this.currentLikeOwner()) return
    this.openRecapDateCompose(date, () => this.data.viewMode === 'recap' && this.data.recapYear === recapYear, () => () => {})
  },

  canUseRawMomentsForMonthReel(owner: string, recapVersion?: number): boolean {
    if (!owner || this.rawMomentsOwner !== owner || !this.data.feedLoaded || this.data.loadError ||
        this.data.hasMore || this.continuationNeedsRefresh) return false
    if (this.timelineVersion === undefined || recapVersion === undefined || this.timelineVersion !== recapVersion) return false
    const filters = this.feedFilters()
    if (Object.values(filters).some(Boolean)) return false
    return this.loadedQueryKey === JSON.stringify(filters) &&
      !this.data.hasActiveFilters && !this.data.filterTag && !this.data.searchActive
  },

  async resolveReelSlideUrls(drafts: (ReelSlide | undefined)[], isCurrent: () => boolean): Promise<ReelSlide[] | null> {
    const unique = new Map<string, ReelSlide>()
    for (const slide of drafts) {
      if (slide && !unique.has(slide.id) && !this.data.deletedMoments[slide.id]) unique.set(slide.id, slide)
    }
    const slides = [...unique.values()].sort((a, b) => b.dateLabel.localeCompare(a.dateLabel))
    const cloudFiles = (paths: string[]) => [...new Set(paths.filter(url => url.startsWith('cloud://')))]
    const imageIds = cloudFiles(slides.map(slide => slide.src))
    const voiceIds = cloudFiles(slides.map(slide => slide.voiceUrl))
    const [imageUrls, voiceUrls] = await Promise.all([
      imageIds.length ? resolveCloudUrls(imageIds) : {},
      voiceIds.length ? resolveCloudUrls(voiceIds).catch((): Record<string, string> => ({})) : {},
    ])
    if (!isCurrent()) return null
    const resolved = (url: string, urls: Record<string, string>) => url.startsWith('cloud://') ? urls[url] || '' : url
    return slides
      .map(slide => ({ ...slide, src: resolved(slide.src, imageUrls), voiceUrl: resolved(slide.voiceUrl, voiceUrls) }))
      .filter(slide => slide.src && !this.data.deletedMoments[slide.id])
  },

  async onOpenMemoryReel(e: WechatMiniprogram.BaseEvent) {
    const { viewMode, recapYear, recapMonth, collectionReelFeature: feature } = this.data
    const { monthKey, revision, coverId } = e.currentTarget.dataset
    if (!this.pageVisible || this.reelRequest || this.data.memoryReel || this.data.recapPostcardOpen) return
    if (viewMode === 'recap' ? !this.isCurrentRecapControl(monthKey, revision) :
      viewMode !== 'collections' || !feature || coverId !== feature.coverId || revision !== this.data.placeEntryRevision) return
    const owner = this.currentLikeOwner()
    if (!owner || owner !== this.likeOwner) return
    const request = this.reelRequest = Symbol()
    const isCurrent = () => this.reelRequest === request && this.pageVisible && owner === this.currentLikeOwner() &&
      this.data.viewMode === viewMode && (viewMode === 'recap' ? this.isCurrentRecapControl(monthKey, revision) :
        this.data.collectionReelFeature === feature && revision === this.data.placeEntryRevision)
    lightHaptic()
    this.setData({ reelLoading: true, reelLoadMoreFailed: false, reelRestart: false })
    try {
      let drafts: (ReelSlide | undefined)[] = []
      let title: string
      let nextCursorState: RecapReelCursor | null = null
      let hasMore = false
      let volumeLabel = ''
      if (viewMode === 'recap') {
        title = recapYear + ' 年 ' + recapMonth + ' 月'
        const monthPrefix = `${monthKey}-`
        const recapVersion = this.recapCache[monthKey]?.previewVersion ??
          (this.data.recapTimelineVersion >= 0 ? this.data.recapTimelineVersion : undefined)
        if (this.canUseRawMomentsForMonthReel(owner, recapVersion)) {
          const loaded = this.rawMoments.filter(item =>
            !item.capsuleLocked && momentDateOf(item).startsWith(monthPrefix))
          drafts = loaded.map(reelSlide)
        } else {
          const filters: MomentFilters = { year: recapYear, month: recapMonth, mediaFilter: 'image' }
          const page = await listMomentsPage({
            ...filters, reelProjection: true, limit: RECAP_REEL_PAGE_SIZE, cursor: null,
          })
          if (!isCurrent()) return
          if (page.timelineChanged) throw new Error('本月回忆有更新')
          drafts = page.items.filter(item => !item.capsuleLocked && momentDateOf(item).startsWith(monthPrefix)).map(reelSlide)
          hasMore = Boolean(page.hasMore && page.nextCursor)
          if (hasMore) {
            volumeLabel = '第 1 卷'
            nextCursorState = {
              mode: 'recap',
              title,
              filters,
              nextCursor: page.nextCursor,
              skip: page.scannedCount ?? page.items.length,
              timelineVersion: page.timelineVersion,
              expectedDate: page.cachedDate,
              knownTotal: page.total,
              volume: 2,
            }
          }
        }
      } else {
        if (!feature) return
        title = feature.title
        const filters: MomentFilters = feature.kind === 'tag' ? { tag: feature.key as MomentTag } :
          feature.key ? { locationKey: feature.key } : { locationName: feature.sourceName }
        const page = await listMomentsPage({ ...filters, mediaFilter: 'image', reelProjection: true, limit: 20, cursor: null })
        if (!isCurrent()) return
        if (page.timelineChanged) throw new Error('合辑有更新')
        drafts = page.items.map(reelSlide)
      }
      const ready = await this.resolveReelSlideUrls(drafts, isCurrent)
      if (!ready) return
      if (!ready.length) throw new Error('这一章的影像暂不可用')
      this.reelBookmark = null
      this.reelCursorState = nextCursorState
      this.setData({
        reelResumeLabel: '', reelInitialPaused: false,
        reelHasMore: hasMore, reelLoadMoreFailed: false, reelRestart: false, reelVolumeLabel: volumeLabel,
        memoryReel: { title, slides: ready, index: 0, pace: 'slow', ambient: 'off' },
        sheetAttempt: openCuratedSheet(this, () => this.onCloseMemoryReel()),
      })
    } catch {
      if (isCurrent()) wx.showToast({ title: '影像暂未准备好，稍后再试', icon: 'none' })
    } finally {
      if (this.reelRequest === request) {
        this.reelRequest = undefined
        this.setData({ reelLoading: false })
      }
    }
  },

  async loadMoreMemoryReel() {
    const cursorState = this.reelCursorState
    const reel = this.data.memoryReel
    if (!this.pageVisible || this.unloaded || this.reelRequest || !reel || !cursorState?.nextCursor) return
    const owner = this.currentLikeOwner()
    if (!owner || owner !== this.likeOwner) return
    const request = this.reelRequest = Symbol()
    const isCurrent = () => this.reelRequest === request && !this.unloaded && this.pageVisible &&
      owner === this.currentLikeOwner() && Boolean(this.data.memoryReel)
    this.setData({ reelLoading: true, reelLoadMoreFailed: false, reelRestart: false })
    let swapping = false
    const release = () => {
      if (this.reelRequest !== request) return
      this.reelRequest = undefined
      this.setData({ reelLoading: false })
    }
    try {
      const page = await listMomentsPage({
        ...cursorState.filters,
        reelProjection: true,
        limit: RECAP_REEL_PAGE_SIZE,
        skip: cursorState.skip,
        cursor: cursorState.nextCursor,
        knownTotal: cursorState.knownTotal,
        expectedTimelineVersion: cursorState.timelineVersion,
        expectedDate: cursorState.expectedDate,
      })
      if (!isCurrent()) return
      if (page.timelineChanged || (cursorState.timelineVersion !== undefined && page.timelineVersion !== cursorState.timelineVersion)) {
        this.reelCursorState = {
          ...cursorState,
          nextCursor: null,
          skip: 0,
          timelineVersion: undefined,
          expectedDate: undefined,
          knownTotal: undefined,
          volume: 1,
        }
        this.setData({ reelRestart: true, reelHasMore: true, reelLoadMoreFailed: false })
        wx.showToast({ title: '回忆有更新，重新放映', icon: 'none' })
        return
      }
      const monthPrefix = cursorState.filters.year && cursorState.filters.month
        ? `${recapMonthKey(cursorState.filters.year, cursorState.filters.month)}-` : ''
      const drafts = page.items
        .filter(item => !item.capsuleLocked && (!monthPrefix || momentDateOf(item).startsWith(monthPrefix)))
        .map(reelSlide)
      const ready = await this.resolveReelSlideUrls(drafts, isCurrent)
      if (!ready) return
      const more = Boolean(page.hasMore && page.nextCursor)
      const nextCursor: RecapReelCursor | null = more ? {
        ...cursorState,
        nextCursor: page.nextCursor,
        skip: cursorState.skip + (page.scannedCount ?? page.items.length),
        timelineVersion: page.timelineVersion ?? cursorState.timelineVersion,
        expectedDate: page.cachedDate ?? cursorState.expectedDate,
        knownTotal: page.total,
        volume: cursorState.volume + 1,
      } : null
      this.reelCursorState = nextCursor
      if (ready.length) {
        swapping = true
        this.setData({
          'memoryReel.slides': ready,
          reelHasMore: more,
          reelLoadMoreFailed: false,
          reelRestart: false,
          reelVolumeLabel: `第 ${cursorState.volume} 卷`,
        }, release)
      } else {
        this.setData({ reelHasMore: more, reelLoadMoreFailed: false, reelRestart: false })
        wx.showToast({ title: more ? '本卷没有照片，可继续翻看下一卷' : '没有更多可放映的照片', icon: 'none' })
      }
    } catch {
      if (isCurrent()) this.setData({ reelHasMore: true, reelLoadMoreFailed: true })
    } finally {
      if (!swapping) release()
    }
  },

  onLoadMoreMemoryReel() {
    if (this.data.reelLoading || !this.data.reelHasMore || this.data.reelLoadMoreFailed || !this.reelCursorState) return
    return this.loadMoreMemoryReel()
  },

  onRetryMoreMemoryReel() {
    if (this.data.reelLoading || !this.data.reelLoadMoreFailed || !this.reelCursorState) return
    return this.loadMoreMemoryReel()
  },

  suspendMemoryReel() {
    if (this.data.memoryReel) cancelCuratedSheet(this)
    this.reelRequest = undefined
    if (this.data.memoryReel || this.data.reelLoading) this.setData({ memoryReel: null, reelLoading: false })
  },

  onCloseMemoryReel() {
    this.suspendMemoryReel()
    this.reelBookmark = null
    this.reelCursorState = null
    if (this.data.reelResumeLabel || this.data.reelHasMore || this.data.reelLoadMoreFailed || this.data.reelRestart || this.data.reelVolumeLabel) {
      this.setData({ reelResumeLabel: '', reelHasMore: false, reelLoadMoreFailed: false, reelRestart: false, reelVolumeLabel: '' })
    }
  },

  rememberReelFrame({ index, slide: reported, pace, ambient }: ReelAction) {
    const reel = this.data.memoryReel
    const slide = reel?.slides[index]
    if (!this.pageVisible || !reel || !slide || slide.momentId !== reported?.momentId ||
        this.data.deletedMoments[slide.id] || this.likeOwner !== this.currentLikeOwner()) return
    this.reelBookmark = {
      owner: this.likeOwner, view: this.data.viewMode, title: reel.title, slides: reel.slides,
      index, pace: pace || 'slow', ambient: ambient || 'off',
      cursorState: this.reelCursorState, hasMore: this.data.reelHasMore, volumeLabel: this.data.reelVolumeLabel,
    }
    this.suspendMemoryReel()
    this.setData({ reelResumeLabel: '继续放映 · ' + (index + 1) + ' / ' + reel.slides.length })
    return slide
  },

  onResumeMemoryReel() {
    this.resumeReel(false)
  },

  resumeReel(paused: boolean) {
    const saved = this.reelBookmark
    if (!saved || !this.pageVisible || this.data.bootState !== 'ready' || this.data.memoryReel ||
        this.data.recapPostcardOpen || this.reelRequest || this.data.viewMode !== saved.view ||
        saved.owner !== this.currentLikeOwner() || saved.owner !== this.likeOwner) return
    const locked = new Set(this.rawMoments.filter(item => item.capsuleLocked).map(item => item.id))
    const available = (slide: ReelSlide) => !this.data.deletedMoments[slide.id] && !locked.has(slide.id)
    const slides = saved.slides.filter(available)
    if (!slides.length) return this.onCloseMemoryReel()
    const index = Math.min(saved.slides.slice(0, saved.index).filter(available).length, slides.length - 1)
    this.reelCursorState = saved.cursorState ?? null
    this.setData({
      reelInitialPaused: paused,
      reelHasMore: Boolean(saved.hasMore && saved.cursorState),
      reelLoadMoreFailed: false,
      reelRestart: false,
      reelVolumeLabel: saved.volumeLabel ?? '',
      memoryReel: { title: saved.title, slides, index, pace: saved.pace, ambient: saved.ambient },
      sheetAttempt: openCuratedSheet(this, () => this.suspendMemoryReel()),
    })
  },

  onMemoryReelOpen(e: WechatMiniprogram.CustomEvent<ReelAction>) {
    const slide = this.rememberReelFrame(e.detail)
    if (!slide) return
    const { viewMode, recapYear, recapMonth } = this.data
    this.openMomentDetail(slide.momentId, viewMode === 'recap' ? { year: recapYear, month: recapMonth } : {})
  },

  onMemoryReelPostcard(e: WechatMiniprogram.CustomEvent<ReelAction>) {
    const slide = this.rememberReelFrame(e.detail)
    if (!slide || !this.reelBookmark) return
    this.setData({ sheetAttempt: openCuratedSheet(this, () => this.onCloseRecapPostcard()), recapPostcardOpen: true, reelPostcard: true, recapPostcard: {
      monthLabel: this.reelBookmark.title, summaryLine: '', metaLine: [slide.location, slide.moodLabel].filter(Boolean).join(' · '),
      imageUrl: slide.fileID || slide.src, caption: slide.excerpt, dateLabel: slide.dateLabel,
      location: slide.location, moodLabel: slide.moodLabel,
    } })
  },

  async onPlayVinyl(e: WechatMiniprogram.BaseEvent) {
    const { id, revision } = e.currentTarget.dataset
    if (!this.pageVisible || this.data.viewMode !== 'timeline' || revision !== this.data.feedActionRevision ||
        this.data.pendingPlaceScenes[id] || this.data.deletedMoments[id]) return
    const moment = this.rawMoments.find(item => item.id === id)
    const file = moment?.voices?.[0]?.fileID
    const owner = this.currentLikeOwner()
    if (!owner || owner !== this.likeOwner) return this.stopVinyl()
    if (this.vinylCurrent && !this.vinylCurrent()) this.stopVinyl()
    if (!file || moment?.capsuleLocked || moment?.images?.length || moment?.videos?.length || moment?.livePhotos?.length) return
    lightHaptic()
    if (this.data.vinylLoadingId === id) return this.stopVinyl()
    const player = this.vinylAudio
    if (player && (this.data.vinylPlayingId === id || this.data.vinylPausedId === id)) {
      const pause = this.data.vinylPlayingId === id
      this.setData({ vinylPlayingId: pause ? '' : id, vinylPausedId: pause ? id : '' })
      try {
        if (pause) player.pause()
        else player.play()
      } catch { this.stopVinyl() }
      return
    }
    this.stopVinyl()
    const request = this.vinylRequest = Symbol()
    this.setData({ vinylLoadingId: id })
    const session = captureCoupleWriteSession()
    const isCurrent = this.vinylCurrent = () => {
      if (this.vinylRequest !== request || !this.pageVisible || this.data.viewMode !== 'timeline' ||
          !session.getCurrent() || owner !== this.likeOwner || owner !== this.currentLikeOwner() ||
          this.data.deletedMoments[id] || this.data.pendingPlaceScenes[id]) return false
      const current = this.rawMoments.find(item => item.id === id)
      return current?.voices?.[0]?.fileID === file && !current.capsuleLocked &&
        !current.images?.length && !current.videos?.length && !current.livePhotos?.length
    }
    const onInterrupted = () => {
      if (this.vinylRequest === request) this.stopVinyl()
    }
    const onError = () => {
      if (!isCurrent()) { onInterrupted(); return }
      if (file.startsWith('cloud://')) invalidateCachedUrl(file)
      this.stopVinyl()
      wx.showToast({ title: '语音暂时无法播放', icon: 'none' })
    }
    try {
      if (typeof wx.onAudioInterruptionBegin === 'function' && typeof wx.offAudioInterruptionBegin === 'function') {
        this.vinylInterruption = onInterrupted
        wx.onAudioInterruptionBegin(onInterrupted)
      }
      const src = file.startsWith('cloud://') ? (await resolveCloudUrls([file]))[file] : file
      if (!isCurrent()) { onInterrupted(); return }
      if (!src) { onError(); return }
      const audio = this.vinylAudio = wx.createInnerAudioContext()
      audio.onPlay(() => {
        if (!isCurrent()) { onInterrupted(); return }
        if (this.data.vinylLoadingId === id) this.setData({ vinylPlayingId: id, vinylLoadingId: '' })
      })
      audio.onPause(() => {
        // Keep deliberate pauses. Ignore a delayed pause event after playback resumed.
        if (!isCurrent() || (this.data.vinylPausedId !== id && audio.paused !== false)) onInterrupted()
      })
      audio.onStop(onInterrupted)
      audio.onEnded(onInterrupted)
      audio.onError(onError)
      audio.src = src
      audio.play()
    } catch { onError() }
  },

  stopVinyl() {
    this.vinylRequest = undefined
    this.vinylCurrent = undefined
    const interruption = this.vinylInterruption
    this.vinylInterruption = undefined
    if (interruption) {
      try { wx.offAudioInterruptionBegin(interruption) } catch { /* 请求已失效，继续释放播放器 */ }
    }
    const audio = this.vinylAudio
    this.vinylAudio = undefined
    if (audio) {
      try { audio.stop() } catch {}
      try { audio.destroy() } catch {}
    }
    if (this.data.vinylPlayingId || this.data.vinylLoadingId || this.data.vinylPausedId) {
      this.setData({ vinylPlayingId: '', vinylLoadingId: '', vinylPausedId: '' })
    }
  },

  onOpenRecapPostcard(e: WechatMiniprogram.BaseEvent) {
    const { monthKey, revision } = e.currentTarget.dataset
    if (!this.isCurrentRecapControl(monthKey, revision) || this.data.recapPostcardOpen) return
    const cover = this.data.recapAlbumCovers[monthKey]
    const { recapYear, recapMonth, recapStats } = this.data
    if (!cover || (!cover.total && !cover.excerpt && !cover.memory)) return
    const monthLabel = `${recapYear} 年 ${recapMonth} 月`
    const coverUrl = cover.memory?.coverUrl ?? ''
    lightHaptic()
    this.setData({ sheetAttempt: openCuratedSheet(this, () => this.onCloseRecapPostcard()), recapPostcardOpen: true, reelPostcard: false, recapPostcard: {
      monthLabel,
      summaryLine: cover.total ? `${cover.total} 段回忆` : '',
      metaLine: !this.data.recapStatsFailed && !this.data.recapTotalsChanged && recapStats?.placeCount
        ? `走过 ${recapStats.placeCount} 个地方` : '',
      imageUrl: cover.memory?.previewOriginals?.[coverUrl] || coverUrl,
      caption: cover.excerpt ?? '',
      dateLabel: cover.date || monthLabel,
    } })
  },

  onRecapPostcardPreviewStart() {
    if (!this.pageVisible || !this.data.recapPostcardOpen) return
    // The native call normally hides the page immediately. Failed launches can leave it visible.
    this.recapPostcardPreviewUntil = Date.now() + 2_000
  },

  onRecapPostcardPreviewCancel() {
    this.recapPostcardPreviewUntil = 0
  },

  onCloseRecapPostcard() {
    this.onRecapPostcardPreviewCancel()
    if (!this.data.recapPostcardOpen) return
    cancelCuratedSheet(this)
    const resume = this.data.reelPostcard
    this.setData({ recapPostcardOpen: false, reelPostcard: false })
    if (resume) this.resumeReel(true)
  },

  onToggleRecapDetails(e: WechatMiniprogram.BaseEvent) {
    const { monthKey, revision } = e.currentTarget.dataset
    if (!this.isCurrentRecapControl(monthKey, revision)) return
    this.scrollRestoreRevision++
    const recapDetailsExpanded = !this.data.recapDetailsExpanded
    if (recapDetailsExpanded) lightHaptic()
    this.setData({ recapDetailsExpanded, recapIndexTarget: '' })
  },

  onOpenRecap(e?: WechatMiniprogram.BaseEvent, { mediaFilter = '', tag = '', authorFilter = '', dayPanel, place, date = dayPanel?.date }: {
    mediaFilter?: '' | 'image'; tag?: MomentTag; authorFilter?: MomentFilters['authorFilter']; dayPanel?: RecapDayPanel; place?: MomentCollectionPlace; date?: string
  } = {}) {
    const { recapYear, recapMonth, viewMode, recapMediaLookupExpanded, recapDetailsExpanded } = this.data
    const [year, month] = date ? date.split('-').map(Number) : [recapYear, recapMonth]
    if (e) {
      const { monthKey, revision } = e.currentTarget.dataset
      if (!this.isCurrentRecapControl(monthKey, revision)) return
    }
    if (viewMode === 'recap') {
      this.stopRecapPull()
      this.recapAlbumReturn = { owner: this.likeOwner, year, month, scrollTop: this.pageScrollTop,
        ...(date && !dayPanel ? { origin: { year: recapYear, month: recapMonth } } : {}),
        followSelectedMonth: mediaFilter === 'image' || Boolean(tag || authorFilter),
        mediaLookupExpanded: recapMediaLookupExpanded, detailsExpanded: recapDetailsExpanded, dayPanel }
      if (this.recapSearchReturn) this.recapSearchReturn.openedAlbum = true
    }
    this.closeAlbumViewer()
    if (mediaFilter === 'image' || date) this.loadedQueryKey = ''
    this.clearTimelineFilterUndo()
    this.profileAuthorFilterOwner = ''
    this.setData({
      ...(viewMode === 'recap' ? { ...this.retireRecapControls(), recapDayPanel: null } : {}),
      ...RITUAL_FILTER_DEFAULTS,
      viewMode: 'timeline', filterTag: tag, authorFilter, mediaFilter, photoAlbumMode: mediaFilter === 'image',
      locationName: '', locationKey: place?.key ?? '', footprintReturn: null,
      tagFilterRevision: (this.data.tagFilterRevision ?? 0) + 1,
      dateYear: year, dateMonth: month, dateDay: date ?? '',
      canReturnToRecapAlbum: viewMode === 'recap' || Boolean(dayPanel && this.recapAlbumReturn?.albumDay),
      placeMonthPickerRevision: this.data.placeMonthPickerRevision + 1,
      contextLabel: place?.name ?? date ?? `${year} 年 ${month} 月`,
      searchActive: false, searchKeyword: '', draftKeyword: '', submittedKeyword: '',
    })
    const reading = this.refresh(mediaFilter !== 'image', mediaFilter === 'image')
    if (mediaFilter === 'image') return reading
  },

  coupleStartDate(): string {
    return getCouple()?.startDate ?? new Date().toISOString().slice(0, 10)
  },

  rebuildTimelineRows(startDate: string, total: number | null, myRole: 'A' | 'B', preserveVisible = false,
    keyword?: string): LikeTimelineRow[] {
    this.timelineStartDate = startDate
    this.milestoneDates = new Set<string>()
    const rows = buildTimelineRows(
      this.rawMoments.map(item => this.withPendingLike(item)),
      total, 0, myRole, startDate, '', this.milestoneDates, this.data.authorNames,
    )
    const rendered = this.decorateTimelineRows(rows, this.rawMoments, keyword ?? this.data.resultSearchKeyword)
    if (!preserveVisible) {
      // A keyed native image with an unchanged src may not fire bindload again after a row refresh.
      const ready = new Map<string, LikeTimelineRow>()
      for (const row of this.data.rows) {
        if (row.type === 'moment' && row.cinemaReadySrc && !row.cinemaFailedSrc) ready.set(row.scene.id, row)
      }
      if (ready.size) for (const row of rendered) {
        if (row.type !== 'moment' || !row.scene.coverUrl) continue
        const previous = ready.get(row.scene.id)
        if (previous?.cinemaReadySrc !== row.scene.coverUrl) continue
        row.cinemaReadySrc = previous.cinemaReadySrc
        if (previous.cinemaFit?.src === row.scene.coverUrl) row.cinemaFit = previous.cinemaFit
      }
      return rendered
    }
    // Preserve rendered previews and interaction state during date-only updates.
    const visibleMoments = new Map(this.data.rows.filter(row => row.type === 'moment').map(row => [row.key, row]))
    const visibleMonths = this.data.rows.filter(row => row.type === 'month')
    let monthIndex = 0
    return rendered.map(row => {
      if (row.type === 'moment') return visibleMoments.get(row.key) ?? row
      if (row.type === 'month') return visibleMonths[monthIndex++] ?? row
      return row
    })
  },

  invalidateAlbumGridLayout() {
    this.stopAlbumScrollUpdate()
    this.albumGridLayout = null
    this.albumGridMeasure = null
  },

  setAlbumHeaderData(patch: WechatMiniprogram.IAnyObject, callback?: () => void) {
    if (!this.data.albumWindow || this.data.viewMode !== 'timeline' || patch.albumWindow === null) {
      this.setData(patch, callback)
      return
    }
    this.invalidateAlbumGridLayout()
    this.setData(patch, () => {
      if (this.pageVisible && this.data.albumWindow) void this.measureAlbumGrid()
      callback?.()
    })
  },

  setTimelineData(patch: WechatMiniprogram.IAnyObject, callback?: () => void) {
    this.timelineLayoutRevision++
    this.timelineMeasureCache = null
    if (patch.rows) patch.timelineMonths = timelineMonthLinks(patch.rows)
    const json = JSON.stringify(patch)
    // UTF-8 uses at most three bytes per UTF-16 code unit.
    if (json.length * 3 <= TIMELINE_PATCH_MAX_BYTES || jsonBytes(json) <= TIMELINE_PATCH_MAX_BYTES) {
      this.setData(patch, callback)
      return
    }
    const { rows, ...fields } = patch
    const entries: [string, unknown][] = []
    const reset: WechatMiniprogram.IAnyObject = {}
    if (rows) {
      if (rows.length < this.data.rows.length) reset.rows = []
      rows.forEach((row: LikeTimelineRow, index: number) => entries.push([`rows[${index}]`, row]))
    }

    entries.push(...Object.entries(fields))
    if (Object.keys(reset).length) this.setData(reset)
    let batch: WechatMiniprogram.IAnyObject = {}
    let bytes = 2
    for (const [path, value] of entries) {
      // Each entry contributes its serialized key/value and at most one comma.
      const size = jsonBytes(JSON.stringify({ [path]: value })) - 1
      if (bytes + size > TIMELINE_PATCH_MAX_BYTES && bytes > 2) {
        this.setData(batch)
        batch = {}
        bytes = 2
      }
      batch[path] = value
      bytes += size
    }
    this.setData(batch, callback)
  },

  feedFilters(): MomentFilters & { capsuleOnly?: boolean; mood?: TimelineMood } {
    return {
      tag: this.data.filterTag || undefined,
      ...(this.data.capsuleOnly ? { capsuleOnly: true } : {}),
      ...(this.data.mood ? { mood: this.data.mood } : {}),
      ...(this.data.mediaFilter ? { mediaFilter: this.data.mediaFilter } : {}),
      keyword: this.data.submittedKeyword || undefined,
      locationName: this.data.locationName || undefined, locationKey: this.data.locationKey || undefined,
      year: this.data.dateYear || undefined, month: this.data.dateMonth || undefined,
      ...(this.data.dateDay ? { momentDate: this.data.dateDay } : {}),
      ...(this.data.authorFilter ? { authorFilter: this.data.authorFilter } : {}),
    }
  },

  currentSearchReturnRecovery(owner: string, queryKey: string) {
    const recovery = this.searchReturnRecovery
    return recovery?.saved.queryKey === queryKey && recovery.saved.owner === owner ? recovery : null
  },

  async finishSearchReturn(recovery: SearchReturnRecovery, revision: number, visibility: number) {
    const { saved, scrollRevision } = recovery
    const isCurrent = () => this.searchReturnRecovery === recovery && revision === this.feedRevision &&
      this.pageVisible && this.data.viewMode === 'timeline' && this.data.feedLoaded && !this.data.loading && !this.data.loadError &&
      visibility === this.visibilityRevision && saved.owner === this.currentLikeOwner() &&
      saved.queryKey === JSON.stringify(this.feedFilters())
    if (!isCurrent()) return
    const canRestore = () => isCurrent() && scrollRevision === this.scrollRestoreRevision
    if (canRestore() && !this.data.empty) {
      await this.restoreSavedSearchPosition(saved, canRestore)
      if (recovery.albumDay && canRestore()) await this.restoreAlbumDayTimeline(recovery.albumDay, canRestore)
    }
    if (isCurrent()) this.searchReturnRecovery = null
  },

  async refresh(preserve = false, waitForRender = false, additionalItems = 0, revalidate = false,
    beforeReplace?: () => Promise<{ waitForRender: boolean; anchor?: TimelineAnchor }>, anchorIds?: readonly string[], freshRead = false, manualPull = false) {
    const revision = ++this.feedRevision
    const likeRevision = this.likeRevision
    const interactionOwner = this.currentLikeOwner()
    const interactionVisibility = this.visibilityRevision
    const stripDate = this.onThisDayDate
    const stripSource = this.onThisDaySource
    const shouldRefreshStrip = (version?: number) => {
      const current = this.onThisDaySource
      return stripDate === this.onThisDayDate && !(current && current !== stripSource && current.version === version)
    }
    const options = this.feedFilters()
    const photoAlbum = this.data.viewMode === 'timeline' && this.data.photoAlbumMode && options.mediaFilter === 'image' ? true : undefined
    const recapAlbum = this.data.viewMode === 'timeline' ? this.recapReturnForMonth(options.year, options.month, options.momentDate) : null
    const hasActiveFilters = Object.values(options).some(Boolean)
    const listMode = photoAlbum ? { photoAlbum: true as const } :
      this.data.viewMode === 'timeline' && !hasActiveFilters ? { timelineListProjection: true as const } : {}
    const queryKey = JSON.stringify(options)
    const sameQuery = queryKey === this.loadedQueryKey
    if (!sameQuery) {
      this.stopVinyl()
      this.closeAlbumViewer()
      this.invalidateAlbumGridLayout()
    }
    // Every retry of this search can restore the original depth until it succeeds or the scope changes.
    const returningToSearch = this.currentSearchReturnRecovery(interactionOwner, queryKey)
    this.searchReturnRecovery = returningToSearch
    const minimumDepth = returningToSearch?.saved.depth ?? 0
    const hasPendingDeletion = Object.values(this.data.pendingPlaceScenes).includes('deleted')
    const skipPrefetch = manualPull || minimumDepth > 0 || additionalItems > 0 || hasPendingDeletion
    // A new feed revision can revisit the same query while an earlier refresh is still pending.
    const readKey = JSON.stringify([interactionOwner, options])
    const pendingReads = this.pendingFeedRefreshes.get(readKey) ?? 0
    const fresh = freshRead || skipPrefetch || pendingReads > 0
    // A pull should reread a terminal page that ended before reaching its reported total.
    const incompleteTerminalPage = !this.data.hasMore && this.data.skip < this.data.total
    const canRevalidate = !manualPull || (this.data.feedLoaded && !this.continuationNeedsRefresh &&
      !this.timelineHadCursorOverlap && !hasPendingDeletion && !incompleteTerminalPage && minimumDepth <= this.rawMoments.length)
    // Explicit pulls and continuation retries keep the full depth. Returns keep a page past a deep anchor.
    const targetDepth = (ids?: readonly string[]) => {
      let preservedDepth = Math.min(this.rawMoments.length, MAX_PRESERVED_FEED_DEPTH)
      if (manualPull || additionalItems > 0) {
        preservedDepth = Math.min(this.rawMoments.length + additionalItems, MAX_PRESERVED_FEED_DEPTH)
      } else if (preserve && sameQuery && ids?.length) {
        for (let idx = this.rawMoments.length - 1; idx >= MAX_PRESERVED_FEED_DEPTH; idx--) {
          if (!ids.includes(this.rawMoments[idx].id)) continue
          preservedDepth = Math.min(this.rawMoments.length, MAX_PRESERVED_FEED_DEPTH, Math.max(PAGE_SIZE, idx + PAGE_SIZE))
          break
        }
      }
      return Math.min(MAX_PRESERVED_FEED_DEPTH, Math.max(PAGE_SIZE, minimumDepth, preserve && sameQuery ? preservedDepth : 0))
    }
    let targetCount = targetDepth(anchorIds)
    if (this.data.viewMode === 'timeline') this.secondaryRevision++
    if (!sameQuery || hasActiveFilters) {
      this.onThisDaySource = null
      this.onThisDayRequest = null
      this.onThisDayFailure = null
    }
    if (!sameQuery) {
      this.rawMoments = []
      this.rawMomentsOwner = ''
      this.loadedMomentIds = new Set()
      this.nextCursor = undefined
      this.continuationNeedsRefresh = false
      this.timelineVersion = undefined
      this.timelineCachedDate = undefined
      this.setAlbumHeaderData({ rows: [], timelineMonths: [], emptyPlaceChoices: [], ...this.resetAlbumPhotos(), pendingPlaceScenes: {}, onThisDay: [], onThisDayHasMore: false, onThisDayLoadingMore: false, onThisDayError: false, onThisDayRetrying: false, empty: true, feedLoaded: false, skip: 0, total: 0, hasMore: false, loadMoreError: '',
        ...(this.data.resultSearchKeyword ? { resultSearchKeyword: '' } : {}),
      })
    }
    const keyword = options.keyword ?? ''
    this.setAlbumHeaderData({
      hasActiveFilters, filterTagLabel: tagLabel(options.tag),
      ...this.recentSearchChoicesPatch(queryKey),
      ...(keyword !== this.data.pendingSearchKeyword ? { pendingSearchKeyword: keyword } : {}),
      ...(hasActiveFilters ? { onThisDay: [], onThisDayHasMore: false, onThisDayLoadingMore: false,
        onThisDayError: false, onThisDayRetrying: false } : {}),
      awaitingSearch: false, loading: true, loadingMore: false, loadError: '',
      feedActionRevision: this.data.feedActionRevision + 1,
    })
    this.pendingFeedRefreshes.set(readKey, pendingReads + 1)
    const previousStrip = this.onThisDayRequest
    if (!manualPull && !hasActiveFilters && !this.onThisDaySource && !this.onThisDayFailure) {
      this.refreshOnThisDay(false, false, true)
    }
    const earlyStrip = !manualPull && this.onThisDayRequest !== previousStrip ? this.onThisDayRequest : null
    const refreshStrip = (force: boolean) => {
      if (earlyStrip) return
      if (force && previousStrip && this.onThisDayRequest === previousStrip) {
        // 等旧请求结算后再读，避免云读取合并到同一份旧回包。
        previousStrip.revalidate = true
        if (this.onThisDaySource) this.onThisDaySource.invalidated = true
      } else {
        this.refreshOnThisDay(force)
      }
    }
    let refreshFailed = false
    try {
      const myRole = getIdentity().role
      // The shared prefetch key does not distinguish media, authors, places, dates, capsules or moods.
      const canUsePrefetch = !options.mediaFilter && !options.authorFilter && !options.locationName && !options.locationKey &&
        !options.year && !options.month && !options.momentDate && !options.capsuleOnly && !options.mood
      let firstPage: MomentsPage | null = null
      if (canUsePrefetch && !skipPrefetch && !(revalidate && this.timelineDirty === 'revalidate')) {
        const prefetched = await takePrefetchedFeed<MomentsPage>(feedCacheKey(options))
        if (prefetched) firstPage = hideAutomaticCheckins(prefetched)
      } else {
        invalidateMomentsFeedPrefetch(skipPrefetch)
      }
      if (revision !== this.feedRevision) return
      if (!firstPage && revalidate && canRevalidate && preserve && sameQuery && this.timelineVersion !== undefined &&
          (manualPull || this.timelineDirty === 'revalidate' || Date.now() - this.lastFullRefreshAt < TIMELINE_METADATA_TTL_MS)) {
        const first = await listMomentsPage({
          ...options, ...listMode, cursor: null, limit: targetCount > PAGE_SIZE ? REFRESH_BATCH_SIZE : PAGE_SIZE,
          expectedTimelineVersion: this.timelineVersion, expectedDate: this.timelineCachedDate,
          ...(fresh ? { fresh: true } : {}),
        })
        if (revision !== this.feedRevision) return
        if (first.timelineUnchanged) {
          this.timelineDirty = 'none'
          this.lastRefreshedAt = Date.now()
          const startDate = this.coupleStartDate()
          if (startDate !== this.timelineStartDate && this.data.rows.length) {
            const rows = this.rebuildTimelineRows(startDate, hasActiveFilters ? null : this.data.total, myRole, true)
            const patch = changedTimelineRows(this.data.rows, rows)
            if (Object.keys(patch).length) this.setTimelineData(patch)
          }
          const confirmed = this.confirmedSpaceTotal
          if (!confirmed || confirmed.owner !== interactionOwner || confirmed.version !== first.timelineVersion) {
            void this.loadSpaceTotal(revision, interactionOwner, first.timelineVersion)
          }
          if (manualPull && this.data.empty && this.data.total === 0 && !this.data.hasMore) void this.suggestEmptyPlaces(keyword, revision, interactionOwner)
          refreshStrip(manualPull && shouldRefreshStrip(first.timelineVersion))
          const interactions = this.refreshVisibleInteractions(revision, interactionVisibility, interactionOwner, likeRevision, manualPull)
          if (manualPull) await interactions
          return
        }
        firstPage = first
      }
      const isCurrent = () => revision === this.feedRevision
      const measureBeforeReading = beforeReplace && revalidate && this.rawMoments.length > MAX_PRESERVED_FEED_DEPTH
      if (measureBeforeReading) {
        const measured = await beforeReplace()
        if (!isCurrent()) return
        const { anchor } = measured
        waitForRender = measured.waitForRender
        if (anchor) {
          anchorIds = this.timelineAnchorIds(anchor)
          targetCount = targetDepth(anchorIds)
        }
      }
      const result = await this.readTimelinePages({ ...options, ...listMode }, targetCount, firstPage, isCurrent, fresh, anchorIds)
      if (!result || !isCurrent()) return
      if (beforeReplace && !measureBeforeReading) {
        waitForRender = (await beforeReplace()).waitForRender
        if (!isCurrent()) return
      }
      const { page, items, seen, total, totalUnconfirmed, skip } = result
      this.loadedQueryKey = queryKey
      this.nextCursor = page.nextCursor
      this.continuationNeedsRefresh = false
      this.timelineHadCursorOverlap = result.cursorOverlap
      if (recapAlbum && page.timelineVersion !== undefined) {
        this.invalidateRecapFromTimeline(recapAlbum, page.timelineVersion)
      }
      this.timelineVersion = page.timelineVersion
      this.timelineCachedDate = result.cachedDate
      this.rawMomentsOwner = interactionOwner
      this.rawMoments = this.reconcileFeedInteractions(items, likeRevision, sameQuery)
      if (this.vinylCurrent && !this.vinylCurrent()) this.stopVinyl()
      this.loadedMomentIds = seen
      const { feedAlbumCount, albumWindow } = this.resetAlbumPhotos(options.mediaFilter === 'image' ? albumPhotos(this.rawMoments) : [])
      const windowed = Boolean(photoAlbum && albumWindow)
      const rows = windowed ? [] : this.rebuildTimelineRows(this.coupleStartDate(), hasActiveFilters ? null : total, myRole, false, options.keyword ?? '')
      const empty = !windowed && !rows.length
      let searchRelaxation = ''
      if (total === 0 && empty && !page.hasMore) {
        if (options.year || options.month || options.momentDate) searchRelaxation = '不限时间'
        else if (options.mediaFilter) searchRelaxation = options.mediaFilter === 'image' ? '取消只看照片' : '不限媒体'
        else if (options.authorFilter) searchRelaxation = '不限作者'
        else if (options.locationKey || options.locationName) searchRelaxation = '不限地点'
        else if (options.tag) searchRelaxation = '不限标签'
        else if (options.capsuleOnly) searchRelaxation = '取消只看时光胶囊'
        else if (options.mood) searchRelaxation = '不限氛围'
        else if (options.keyword) searchRelaxation = '不限关键词'
      }
      const freshSpaceTotal = !hasActiveFilters && !totalUnconfirmed && Number.isInteger(total) && total >= 0 ? total : null
      if (freshSpaceTotal !== null) {
        this.confirmedSpaceTotal = { owner: interactionOwner, version: page.timelineVersion, total: freshSpaceTotal }
      }
      const confirmed = this.confirmedSpaceTotal
      const spaceTotal = freshSpaceTotal ?? (page.timelineVersion !== undefined && confirmed &&
        confirmed.owner === interactionOwner && confirmed.version === page.timelineVersion ? confirmed.total : null)
      const rowPatch = preserve && sameQuery ? changedTimelineRows(this.data.rows, rows) : { rows }
      const resultSearchKeyword = empty ? '' : keyword
      const suggestSingleSearchWord = !totalUnconfirmed && total === 0 && empty && !page.hasMore && /\S\s+\S/u.test(keyword)
      const patch = {
        ...rowPatch, feedAlbumCount, albumWindow,
        ...(resultSearchKeyword !== this.data.resultSearchKeyword ? { resultSearchKeyword } : {}),
        ...(this.data.pendingSearchKeyword ? { pendingSearchKeyword: '' } : {}),
        pendingPlaceScenes: {},
        empty,
        searchRelaxation,
        ...(suggestSingleSearchWord !== Boolean(this.data.suggestSingleSearchWord) ? { suggestSingleSearchWord } : {}),
        searchResultCount: keyword ? this.rawMoments.length : 0,
        feedLoaded: true,
        hasMore: page.hasMore && (page.scannedCount ?? page.items.length) > 0,
        skip,
        total,
        loadError: '',
        loadMoreError: '',
        briefStats: { total: spaceTotal },
      }
      if (patch.albumWindow) this.invalidateAlbumGridLayout()
      const afterRender = () => { if (isCurrent() && patch.albumWindow) void this.measureAlbumGrid() }
      const rendered = returningToSearch || waitForRender
        ? new Promise<void>(resolve => this.setTimelineData(patch, () => {
          afterRender()
          resolve()
        }))
        : this.setTimelineData(patch, patch.albumWindow ? afterRender : undefined)
      this.syncAlbumViewer()
      if (keyword && !totalUnconfirmed && !total && empty && !page.hasMore) void this.suggestEmptyPlaces(keyword, revision, interactionOwner)
      else if (this.data.emptyPlaceChoices.length) this.setData({ emptyPlaceChoices: [] })
      this.timelineDirty = 'none'
      this.lastFullRefreshAt = this.lastRefreshedAt = Date.now()
      if (spaceTotal === null) void this.loadSpaceTotal(revision, interactionOwner, page.timelineVersion)
      // A first-screen strip read has its own success and retry state.
      refreshStrip(shouldRefreshStrip(page.timelineVersion))
      if (rendered) await rendered
      if (manualPull) await this.refreshVisibleInteractions(revision, interactionVisibility, interactionOwner, likeRevision)
    } catch (err) {
      const msg = err instanceof Error ? err.message : '加载失败'
      if (revision === this.feedRevision) {
        refreshFailed = true
        this.invalidateAlbumGridLayout()
        this.setData(additionalItems > 0 ? { loadMoreError: msg } : {
          loadError: msg, feedRetryRevision: this.data.feedRetryRevision + 1,
        })
        if (this.pageVisible && this.data.viewMode === 'timeline') wx.showToast({ title: msg, icon: 'none' })
      }
    } finally {
      const remainingReads = (this.pendingFeedRefreshes.get(readKey) ?? 1) - 1
      if (remainingReads) this.pendingFeedRefreshes.set(readKey, remainingReads)
      else this.pendingFeedRefreshes.delete(readKey)
      if (revision === this.feedRevision) {
        const settled = { loading: false, ...(this.data.pendingSearchKeyword ? { pendingSearchKeyword: '' } : {}) }
        const remeasure = refreshFailed && this.data.albumWindow ? () => {
          if (revision === this.feedRevision && this.pageVisible) void this.measureAlbumGrid()
        } : undefined
        if (waitForRender && this.data.loadError) {
          await new Promise<void>(resolve => this.setData(settled, () => {
            remeasure?.()
            resolve()
          }))
        } else this.setData(settled, remeasure)
        if (revision !== this.feedRevision) return
        this.trimTimelineLikes()
        if (returningToSearch) await this.finishSearchReturn(returningToSearch, revision, interactionVisibility)
      }
    }
  },

  async loadSpaceTotal(revision: number, owner: string, version?: number) {
    try {
      const stats = await getMomentsBriefStats(true)
      if (revision !== this.feedRevision || owner !== this.currentLikeOwner() ||
          !Number.isInteger(stats.total) || stats.total < 0) return
      if (stats.timelineVersion !== undefined && version !== undefined && stats.timelineVersion !== version) return
      this.confirmedSpaceTotal = { owner, version: stats.timelineVersion, total: stats.total }
      this.setData({ briefStats: { total: stats.total } })
    } catch {
      // The header has no confirmed total for this version yet.
    }
  },

  async readTimelinePages(options: MomentFilters & { photoAlbum?: true; timelineListProjection?: true }, targetCount: number, firstPage: MomentsPage | null,
    isCurrent: () => boolean, fresh: boolean, anchorIds: readonly string[] = []) {
    for (let attempt = 0; attempt < 2; attempt++) {
      let page = (attempt === 0 ? firstPage : null) ?? await listMomentsPage({
        ...options, limit: targetCount > PAGE_SIZE ? REFRESH_BATCH_SIZE : PAGE_SIZE, skip: 0, cursor: null,
        ...(fresh ? { fresh: true } : {}),
      })
      if (!isCurrent()) return
      if (page.timelineChanged) continue
      const { total, totalUnconfirmed, timelineVersion, cachedDate } = page
      const seen = new Set<string>()
      const items = unseenMoments(page.items, seen)
      let skip = page.scannedCount ?? page.items.length
      let cursorOverlap = items.length < page.items.length
      // One extra page can recover anchors pushed past the previous depth by new records.
      let checkedAnchorPage = false
      const needsAnchorPage = () => !checkedAnchorPage && anchorIds.length > 0 && !anchorIds.some(id => seen.has(id))
      let pagesRead = 1
      while (pagesRead < MAX_DEEP_REFRESH_PAGES && page.hasMore && (page.scannedCount ?? page.items.length) &&
          (items.length < targetCount || needsAnchorPage())) {
        pagesRead++
        checkedAnchorPage = items.length >= targetCount
        page = await listMomentsPage({
          ...options, limit: targetCount - items.length > PAGE_SIZE ? REFRESH_BATCH_SIZE : PAGE_SIZE,
          skip, cursor: page.nextCursor, knownTotal: total, expectedTimelineVersion: timelineVersion, expectedDate: cachedDate,
          ...(fresh ? { fresh: true } : {}),
        })
        if (!isCurrent()) return
        if (page.timelineChanged || page.timelineVersion !== timelineVersion) break
        skip += page.scannedCount ?? page.items.length
        const added = unseenMoments(page.items, seen)
        cursorOverlap ||= added.length < page.items.length
        items.push(...added)
      }
      if (!page.timelineChanged && page.timelineVersion === timelineVersion) return { page, items, seen, total, totalUnconfirmed, skip, cursorOverlap, cachedDate }
    }
    throw new Error('回忆正在更新，请重试')
  },

  async onRetry(e?: WechatMiniprogram.BaseEvent) {
    const { feedRetryRevision } = this.data
    if (e && (this.data.viewMode !== 'timeline' || !this.data.loadError ||
      e.currentTarget.dataset.retryRevision !== feedRetryRevision)) return
    if (this.data.bootState !== 'ready') return this.loadPage()
    if (this.data.loading) return
    if (e) this.dismissSearchKeyboard()
    const { feedRevision, visibilityRevision, scrollRestoreRevision } = this
    const isCurrent = (revision: number) => this.feedRevision === revision &&
      this.visibilityRevision === visibilityRevision && this.data.viewMode === 'timeline'
    const albumRetry = this.albumReturnRetry
    if (albumRetry?.feedRevision === feedRevision && this.isCurrentAlbumReturn(albumRetry.detail)) {
      this.albumReturnRetry = null
      const reading = this.refresh(true, true, 0, false, undefined, [albumRetry.detail.photoId])
      const retryRevision = this.feedRevision
      await reading
      return this.finishAlbumReturn(albumRetry.detail, retryRevision, albumRetry.scrollRevision)
    }
    const { rows, mediaFilter, photoAlbumMode, feedAlbumCount } = this.data
    const hasVisibleFeed = rows.length || (mediaFilter === 'image' && photoAlbumMode && feedAlbumCount)
    if (!e || this.data.viewMode !== 'timeline' ||
        (!this.data.hasActiveFilters && this.rawMoments.length <= MAX_PRESERVED_FEED_DEPTH) ||
        this.loadedQueryKey !== JSON.stringify(this.feedFilters()) || !hasVisibleFeed || !this.data.loadError) {
      return this.refresh(true)
    }
    const filters = this.feedFilters()
    const saved = this.detailReturnRetry
    const detailReturn = saved && saved.feedRevision === feedRevision && saved.scrollRevision === scrollRestoreRevision &&
      saved.detail.visibility === visibilityRevision - 1 && saved.detail.owner === this.currentLikeOwner() &&
      saved.detail.queryKey === JSON.stringify(filters) ? saved : null
    const anchor = detailReturn?.anchor ?? await this.captureTimelineAnchor()
    if (!isCurrent(feedRevision) || this.data.feedRetryRevision !== feedRetryRevision) return
    const canRestore = (revision: number) => isCurrent(revision) && this.scrollRestoreRevision === scrollRestoreRevision
    const anchorIds = (filters.keyword || filters.authorFilter || this.rawMoments.length > MAX_PRESERVED_FEED_DEPTH) && anchor && canRestore(feedRevision)
      ? this.timelineAnchorIds(anchor, detailReturn?.detail.preferredCardId) : undefined
    this.detailReturnRetry = null
    const refresh = this.refresh(true, Boolean(anchor) && canRestore(feedRevision), 0, false, undefined, anchorIds)
    const retryRevision = this.feedRevision
    await refresh
    if (!canRestore(retryRevision)) return
    if (this.data.loadError) {
      if (detailReturn) this.detailReturnRetry = { ...detailReturn, feedRevision: retryRevision }
    } else if (anchor) {
      await this.restoreTimelineAnchor(anchor, () => canRestore(retryRevision))
    }
  },

  onRetrySecondary(e?: WechatMiniprogram.BaseEvent) {
    const { bootState, viewMode, recapYear, recapMonth, recapLoading } = this.data
    const monthKey = e ? e.currentTarget.dataset.monthKey : recapMonthKey(recapYear, recapMonth)
    if (this.isCurrentRecapMonth(monthKey)) {
      if (!recapLoading && (!e || (this.isCurrentRecapControl(monthKey, e.currentTarget.dataset.recapRevision) &&
        this.data.secondaryError && e.currentTarget.dataset.retryRevision === this.data.recapRetryRevision))) void this.loadRecap(true)
      return
    }
    if (e) {
      const { retryMode, retryBootState, retryRevision } = e.currentTarget.dataset
      if (monthKey !== undefined || !this.pageVisible || this.unloaded || retryMode !== viewMode ||
          retryBootState !== bootState || retryRevision !== this.data.secondaryRetryRevision) return
      if (bootState !== 'offline' && (bootState !== 'ready' || !this.data.secondaryError || this.data.secondaryLoading)) return
    }
    if (bootState !== 'ready') return this.loadPage()
    if (viewMode === 'collections') void this.loadCollections(true)
  },

  async reloadTimelineForMore() {
    const visibility = this.visibilityRevision
    const scrollRevision = this.scrollRestoreRevision
    // If this replacement starts while detail is visible, onShow owns the return anchor.
    const restoreOnShow = !this.pageVisible && this.detailSearchReturn?.visibility === visibility - 1
    const stillCurrent = () => !restoreOnShow && refreshedRevision === this.feedRevision && this.pageVisible &&
      visibility === this.visibilityRevision && scrollRevision === this.scrollRestoreRevision && this.data.viewMode === 'timeline'
    let anchor: Awaited<ReturnType<typeof this.captureTimelineAnchor>>
    // The refreshed data still belongs to this query when the old viewport goes away.
    const done = this.refresh(true, false, PAGE_SIZE, false, async () => {
      if (stillCurrent()) anchor = await this.captureTimelineAnchor()
      return { waitForRender: this.pageVisible && this.data.viewMode === 'timeline' }
    })
    const refreshedRevision = this.feedRevision
    const refresh = { revision: refreshedRevision, done }
    this.continuationRefresh = refresh
    try {
      await done
      if (anchor && stillCurrent() && !this.data.loadMoreError) await this.restoreTimelineAnchor(anchor, stillCurrent)
    } finally {
      if (this.continuationRefresh === refresh) this.continuationRefresh = null
    }
  },

  async loadMore() {
    if (this.continuationNeedsRefresh) return this.reloadTimelineForMore()
    const revision = this.feedRevision
    const likeRevision = this.likeRevision
    this.setData({
      loadingMore: true, loadMoreError: '', feedActionRevision: this.data.feedActionRevision + 1,
    })
    try {
      const myRole = getIdentity().role
      const filters = this.feedFilters()
      const page = await listMomentsPage({
        limit: PAGE_SIZE,
        skip: this.data.skip,
        cursor: this.nextCursor,
        knownTotal: this.data.total,
        expectedTimelineVersion: this.timelineVersion, expectedDate: this.timelineCachedDate,
        // A return to the same filters can leave this cursor pending under an earlier feed revision.
        fresh: true,
        ...(this.data.viewMode === 'timeline' && this.data.photoAlbumMode && filters.mediaFilter === 'image' ?
          { photoAlbum: true as const } : this.data.viewMode === 'timeline' && !Object.values(filters).some(Boolean) ?
            { timelineListProjection: true as const } : {}),
        ...filters,
      })
      if (revision !== this.feedRevision) return
      if (page.timelineChanged || page.timelineVersion !== this.timelineVersion) {
        // Keep the old rows on failure, but do not send their invalidated cursor again.
        this.continuationNeedsRefresh = true
        return await this.reloadTimelineForMore()
      }
      const previousMoment = this.rawMoments[this.rawMoments.length - 1]
      const previousDate = previousMoment ? momentDateOf(previousMoment) : ''
      const addedIds = new Set<string>()
      const items = this.reconcileFeedInteractions(unseenMoments(page.items, addedIds, this.loadedMomentIds), likeRevision, false)
      // A legacy writer can move a record across a cursor without bumping the version.
      this.timelineHadCursorOverlap ||= items.length < page.items.length
      const rowOffset = this.rawMoments.length
      this.rawMoments.push(...items)
      for (const id of addedIds) this.loadedMomentIds.add(id)
      this.nextCursor = page.nextCursor
      const startDate = this.coupleStartDate()
      const total = this.data.hasActiveFilters ? null : this.data.total
      const patch: WechatMiniprogram.IAnyObject = {
        hasMore: page.hasMore && (page.scannedCount ?? page.items.length) > 0,
        skip: this.data.skip + (page.scannedCount ?? page.items.length),
        ...(this.data.resultSearchKeyword ? { searchResultCount: this.rawMoments.length } : {}),
      }
      if (this.data.mediaFilter === 'image') {
        this.appendAlbumPhotos(albumPhotos(items))
        patch.feedAlbumCount = this.feedAlbumPhotos.length
        const nextWindow = this.makeAlbumWindow(this.feedAlbumPhotos, this.pageScrollTop)
        const currentWindow = this.data.albumWindow
        if (nextWindow) {
          if (!currentWindow || nextWindow.start !== currentWindow.start || nextWindow.photos.length !== currentWindow.photos.length) {
            patch.albumWindow = nextWindow
          } else {
            // The visible tiles are unchanged when an append only extends the space below them.
            if (nextWindow.top !== currentWindow.top) patch['albumWindow.top'] = nextWindow.top
            if (nextWindow.bottom !== currentWindow.bottom) patch['albumWindow.bottom'] = nextWindow.bottom
          }
        }
        const viewer = this.data.albumViewer
        if (viewer) {
          const flags = this.albumSkipFlags(viewer.index, patch.hasMore)
          if (flags.canSkipNext !== viewer.canSkipNext) patch['albumViewer.canSkipNext'] = flags.canSkipNext
        }
      }
      const windowed = this.data.photoAlbumMode && this.data.mediaFilter === 'image' && (patch.albumWindow || this.data.albumWindow)
      if (windowed) {
        if (this.data.rows.length) patch.rows = []
      } else if (startDate !== this.timelineStartDate || (!this.data.rows.length && rowOffset > 0)) {
        patch.rows = this.rebuildTimelineRows(startDate, total, myRole, true)
      } else {
        const [previousYear, previousMonth] = previousDate.split('-')
        const moreRows = buildTimelineRows(
          items.map(item => this.withPendingLike(item)),
          total, rowOffset, myRole, startDate,
          previousDate ? `${previousYear}-${Number(previousMonth)}` : '',
          this.milestoneDates, this.data.authorNames,
        )
        const months = timelineMonthLinks(moreRows)
        if (months.length) patch.timelineMonths = [...this.data.timelineMonths, ...months]
        const rowStart = this.data.rows.length
        this.decorateTimelineRows(moreRows, items, this.data.resultSearchKeyword, rowOffset).forEach((row, index) => {
          patch[`rows[${rowStart + index}]`] = row
        })
      }
      const afterRender = patch.feedAlbumCount > ALBUM_WINDOW_THRESHOLD && !this.albumGridLayout ? () => { void this.measureAlbumGrid() } : undefined
      this.setTimelineData(patch, afterRender)
    } catch (err) {
      if (revision !== this.feedRevision) return
      const msg = err instanceof Error ? err.message : '加载更多失败'
      this.setData({ loadMoreError: msg })
      if (this.pageVisible && this.data.viewMode === 'timeline') wx.showToast({ title: msg, icon: 'none' })
    } finally {
      if (revision === this.feedRevision) {
        this.setData({ loadingMore: false })
        this.trimTimelineLikes()
      }
    }
  },

  onReopenTagSource(e: WechatMiniprogram.BaseEvent) {
    const source = this.data.tagBrowseSource
    if (!source || !this.isCurrentTimelineFilterAction(e) || this.checkingSession ||
        source.id !== e.currentTarget.dataset.sourceId || source.tag !== this.data.filterTag ||
        source.owner !== this.likeOwner || source.owner !== this.currentLikeOwner()) return
    this.openMomentDetail(source.id, this.feedFilters())
  },

  applyMomentsContext({ locationKey, label, mode, dateFilter, recapMonth, tagBrowse, tag, authorFilter, keyword = '', footprintReturn,
    locationName = '', mediaFilter = '' }:
    MomentsContext & { locationName?: string; mediaFilter?: MomentFilters['mediaFilter']; tag?: MomentTag }, keepTimelineFilters = false) {
    if (!keepTimelineFilters && this.data.timelineFiltersOpen) this.closeTimelineFilters()
    this.cancelRecapWarmup()
    this.recapAlbumReturn = dateFilter ? { owner: this.currentLikeOwner(), ...dateFilter, origin: recapMonth, scrollTop: this.pageScrollTop } : null
    this.clearTimelineFilterUndo()
    this.profileAuthorFilterOwner = authorFilter ? this.currentLikeOwner() : ''
    cancelCuratedSheet(this, true)
    this.setData({
      viewMode: 'timeline', locationKey, locationName: locationKey ? '' : locationName, contextLabel: label,
      ...(this.data.recapPostcardOpen ? { recapPostcardOpen: false } : {}),
      tagFilterRevision: (this.data.tagFilterRevision ?? 0) + 1,
      placeMonthPickerRevision: this.data.placeMonthPickerRevision + 1,
      ...RITUAL_FILTER_DEFAULTS,
      mediaFilter, authorFilter: authorFilter ?? '', photoAlbumMode: mediaFilter === 'image',
      canReturnToRecapAlbum: Boolean(dateFilter), canReturnToCollections: Boolean(this.collectionOverviewReturn),
      dateYear: dateFilter?.year ?? 0, dateMonth: dateFilter?.month ?? 0, dateDay: '',
      filterTag: tagBrowse?.tag ?? tag ?? '', searchActive: Boolean(keyword), footprintReturn: footprintReturn ?? null,
      ...(this.data.searchBarOpen != null ? { searchBarOpen: null } : {}),
      tagBrowseSource: tagBrowse ? { id: tagBrowse.sourceId, tag: tagBrowse.tag, owner: this.currentLikeOwner() } : null,
      ...(tagBrowse || keyword ? { searchInputFocused: false } : mode === 'search' ? { searchInputFocused: true } : {}),
      searchKeyword: keyword, draftKeyword: keyword.trim(), submittedKeyword: keyword.trim(),
    })
  },

  async readCollections(owner: string, force: boolean, reuseCurrentVersion = false) {
    const cached = this.collectionsCache?.owner === owner ? this.collectionsCache : null
    const cachedDate = todayKey()
    if (reuseCurrentVersion && cached?.cachedDate === cachedDate && cached.snapshot.timelineVersion !== undefined &&
        cached.snapshot.timelineVersion === this.timelineVersion) return cached.snapshot
    const expectedVersion = force ? undefined : cached?.snapshot.timelineVersion
    const expectedDate = expectedVersion === undefined ? undefined : cached?.cachedDate
    const key = JSON.stringify([owner, expectedVersion, expectedDate, cachedDate])
    const reads = this.collectionsReads
    let read = reads.get(key)
    if (!read) {
      read = listMomentCollections(expectedVersion, expectedDate).then(result => {
        const entry = 'tags' in result ? { owner, snapshot: result, cachedDate } : cached
        if (!entry || (!('tags' in result) && result.timelineVersion !== expectedVersion)) throw new Error('合辑有更新，请重试')
        const { snapshot } = entry
        const current = this.collectionsCache?.owner === owner ? this.collectionsCache : null
        // A concurrent request may have already received a newer snapshot.
        if (reads === this.collectionsReads && owner === this.currentLikeOwner()) {
          if (current && ((current.cachedDate ?? '') > (entry.cachedDate ?? '') ||
              (current.snapshot.timelineVersion !== undefined && (snapshot.timelineVersion === undefined ||
                snapshot.timelineVersion < current.snapshot.timelineVersion)))) return current.snapshot
          this.collectionsCache = entry
        }
        return snapshot
      }).finally(() => reads.delete(key))
      reads.set(key, read)
    }
    return read
  },

  async loadCollections(force = false, waitForRender = false) {
    const revision = ++this.secondaryRevision
    const owner = this.currentLikeOwner()
    const isCurrent = () => revision === this.secondaryRevision && this.data.viewMode === 'collections' &&
      owner === this.currentLikeOwner()
    this.setData({ secondaryLoading: true, secondaryError: '' })
    try {
      const raw = await this.readCollections(owner, force)
      if (!isCurrent()) return
      this.collectionsLoaded = true
      const sameSnapshot = raw === this.renderedCollections
      const local = indexCollectionFallbacks(owner && owner === this.rawMomentsOwner ? this.rawMoments : [])
      const previous = this.data.collections
      const placeNameCounts = new Map<string, number>()
      for (const { name } of raw.places) {
        const label = name.trim()
        placeNameCounts.set(label, (placeNameCounts.get(label) ?? 0) + 1)
      }
      const placeFallback = ({ name, key }: MomentCollectionPlace) => {
        const label = name.trim()
        if (!key) return local.placesByName.get(label)
        return local.placesByKey.get(key) ?? (placeNameCounts.get(label) === 1 ? local.unkeyedPlaces.get(label) : undefined)
      }
      let fallbackChanged = false
      const displayFallback = (item: MomentCollectionTag | MomentCollectionPlace, fallback?: CollectionFallback, prior?: CollectionFallback) => {
        const fallbackCover = item.coverId ? '' : fallback?.fallbackCover || ''
        const fallbackDate = item.latestDate && item.latestDate !== '0000-00-00' ? '' : fallback?.fallbackDate || ''
        const fallbackExcerpt = fallback?.fallbackExcerpt || ''
        if (fallbackCover !== prior?.fallbackCover || fallbackDate !== prior?.fallbackDate || fallbackExcerpt !== prior?.fallbackExcerpt) {
          fallbackChanged = true
        }
        return { fallbackCover, fallbackDate, fallbackExcerpt,
          fallbackCoverFailed: Boolean(sameSnapshot && prior?.fallbackCover === fallbackCover && prior.fallbackCoverFailed) }
      }
      const collections: CollectionsVO = {
        tags: raw.tags.map((item, sourceIndex) => ({
          ...item, sourceIndex,
          ...(COLLECTION_TAG_STYLES.get(item.key) ?? DEFAULT_COLLECTION_TAG_STYLE),
          ...displayFallback(item, local.tags.get(item.key), previous.tags[sourceIndex]),
        })),
        places: raw.places.map((item, index) => ({
          ...item,
          // Collections may return the key itself as the name for an unnamed stop.
          ...placeDisplay(item.name === item.key ? undefined : item.name, item.address, item.key),
          ...displayFallback(item, placeFallback(item), previous.places[index]),
          rowKey: item.key || item.name,
          sourceName: item.name,
          rank: index + 1,
        })),
      }
      if (sameSnapshot && !fallbackChanged) return
      if (!sameSnapshot) this.collectionPlaceLimit = COLLECTION_PLACE_WINDOW_SIZE
      this.renderedCollections = raw
      this.setData({
        collections,
        collectionFeature: featuredCollection(collections),
        collectionReelFeature: featuredCollection(collections, true),
        ...(!sameSnapshot ? {
          collectionCoverVersion: raw.timelineVersion ?? revision,
          hasCollectionsSnapshot: true,
          placeEntryRevision: this.data.placeEntryRevision + 1,
          collectionTagTotal: collections.tags.reduce((sum, item) => sum + item.count, 0),
          collectionPlaceTotal: collections.places.reduce((sum, item) => sum + item.count, 0),
        } : {}),
        collectionTagMatches: matchCollectionTags(collections.tags, this.data.collectionTagQuery),
        ...this.collectionPlaceWindowPatch(collections.places, this.data.collectionPlaceQuery, this.collectionPlaceLimit),
      })
    } catch (err) {
      if (!isCurrent()) return
      const msg = err instanceof Error ? err.message : '合辑加载失败'
      wx.showToast({ title: msg, icon: 'none' })
      this.setData({ secondaryError: msg, secondaryRetryRevision: this.data.secondaryRetryRevision + 1 })
    } finally {
      if (isCurrent()) {
        const patch = { secondaryLoading: false }
        if (waitForRender) await new Promise<void>(resolve => this.setData(patch, resolve))
        else this.setData(patch)
      }
    }
  },

  onCollectionFallbackError(e: WechatMiniprogram.BaseEvent) {
    const { section, sourceIndex, src, revision } = e.currentTarget.dataset as {
      section?: string; sourceIndex: number; src?: string; revision?: number
    }
    if ((section !== 'tags' && section !== 'places') || !Number.isInteger(sourceIndex) ||
        this.data.viewMode !== 'collections' || revision !== this.data.placeEntryRevision ||
        this.collectionsCache?.owner !== this.currentLikeOwner()) return
    const item = this.data.collections[section][sourceIndex]
    if (!item || item.fallbackCover !== src || item.fallbackCoverFailed) return
    const matchPath = section === 'tags' ? 'collectionTagMatches' : 'collectionPlaceMatches'
    const matchIndex = this.data[matchPath]?.findIndex(match =>
      ('sourceIndex' in match ? match.sourceIndex : match.rank - 1) === sourceIndex) ?? -1
    this.setData({
      [`collections.${section}[${sourceIndex}].fallbackCoverFailed`]: true,
      ...(matchIndex >= 0 ? { [`${matchPath}[${matchIndex}].fallbackCoverFailed`]: true } : {}),
    })
  },

  retireExpiredRecapPairing(key: string, entry: RecapCacheEntry) {
    if (!entry.pairing || entry.pairing.expiresAt > Date.now()) return entry
    this.recapSameDayRequests.delete(key)
    return {
      ...entry, expiresAt: 0, pairing: undefined, pairingInvalidated: true,
      recapStats: entry.recapStats && { ...entry.recapStats, ...RECAP_SAME_DAY_UNREQUESTED },
    }
  },

  rememberRecap(key: string, entry: RecapCacheEntry) {
    // Keep the most recently used months, including the visible month while neighbors load.
    delete this.recapCache[key]
    this.recapCache[key] = entry
    const keys = Object.keys(this.recapCache)
    if (keys.length <= RECAP_CACHE_MAX_MONTHS) return
    const selected = recapMonthKey(this.data.recapYear, this.data.recapMonth)
    const oldest = keys.find(candidate => candidate !== selected)!
    delete this.recapCache[oldest]
    this.failedRecapPreviews.delete(oldest)
  },

  removeDeletedRecapMemory(momentId: string, { year, month }: MomentFilters) {
    const sourceKey = year && month ? recapMonthKey(year, month) : ''
    const selectedKey = recapMonthKey(this.data.recapYear, this.data.recapMonth)
    const withoutMemory = (memories: RecapMemory[]) => memories.filter(memory => memory.id !== momentId)
    const withoutPair = (stats: RecapStats | null) => stats && {
      ...stats, sameDay: stats.sameDay.filter(({ a, b }) => a.id !== momentId && b.id !== momentId),
    }
    const containsMemory = (memories: RecapMemory[], stats: RecapStats | null) =>
      memories.some(memory => memory.id === momentId) || stats?.sameDay.some(({ a, b }) => a.id === momentId || b.id === momentId)
    const visible = this.data.viewMode === 'recap'
    const affected = new Set(sourceKey ? [sourceKey] : [])
    if (visible && containsMemory(this.data.recapMemories, this.data.recapStats)) affected.add(selectedKey)
    for (const [key, entry] of Object.entries(this.recapCache)) {
      if (entry && containsMemory(entry.recapMemories, entry.recapStats)) affected.add(key)
    }
    for (const key of affected) {
      const entry = this.recapCache[key]
      // Keep the last reported totals until the month is reread. A pair needs both originals.
      if (entry) this.recapCache[key] = {
        ...entry, expiresAt: 0, statsSupplementFailed: false,
        recapMemories: withoutMemory(entry.recapMemories), recapStats: withoutPair(entry.recapStats),
      }
      const pending = this.recapRequests[key]
      if (pending) pending.invalidated = true
    }
    if (visible && affected.has(selectedKey)) {
      const recapStats = withoutPair(this.data.recapStats)
      this.setData({ ...this.recapMemoryData(withoutMemory(this.data.recapMemories), recapStats), recapStats,
        recapPhotoListAvailable: this.canOpenRecapPhotoList(this.recapCache[selectedKey]) })
    }
    if (visible && affected.size) this.syncRecapAlbumCovers()
    return visible && affected.has(selectedKey)
  },

  invalidateRecapFromTimeline({ owner, year, month }: RecapAlbumReturn, version: number) {
    if (owner !== this.currentLikeOwner()) return
    const key = recapMonthKey(year, month)
    const cached = this.recapCache[key]
    const versions = [cached?.statsVersion, cached?.previewVersion, this.timelineVersion]
    if (!versions.some(previous => previous !== undefined && previous < version)) return
    if (cached) {
      cached.expiresAt = 0
      delete cached.statsSupplementFailed
    }
    const pending = this.recapRequests[key]
    if (pending) pending.invalidated = true
    if (this.data.viewMode === 'recap' && this.data.recapYear === year && this.data.recapMonth === month) {
      void this.loadRecap()
    }
  },

  requestRecap(year: number, month: number, includeSameDay: boolean, part?: RecapReadPart | 'statsSupplement' | 'prewarm', retryImages = false): RecapRequest {
    const key = recapMonthKey(year, month)
    const requests = this.recapRequests
    const pending = requests[key]
    const statsSupplement = part === 'statsSupplement' || (part === 'stats' && Boolean(this.recapCache[key]?.statsSupplementFailed))
    if (pending && !pending.invalidated) {
      if (retryImages && (part === 'preview' || !part)) pending.retryImages = true
      if (retryImages && !part && !pending.statsSupplement) {
        // A full refresh can recover failed statistics or same-day originals alongside a partial read.
        const cached = this.recapCache[key]
        if (!pending.preview) pending.addPart('preview', includeSameDay)
        if (!pending.statsDone && (cached?.statsError || (includeSameDay && cached?.recapStats?.sameDayStatus === 'incomplete'))) {
          pending.addPart('stats', includeSameDay)
        }
        // A pull joining a preview can also refresh statistics after the preview settles.
        if (!pending.statsDone) pending.pulledPreview = true
      }
      return pending
    }
    const role = this.data.myRole
    const owner = this.likeOwner
    const isCurrent = () => this.recapRequests === requests && requests[key] === request && !request.invalidated &&
      this.currentLikeOwner() === owner
    let statsReady = false
    const startStats = (includeSameDay: boolean) => {
      const readStats = () => getMomentsStats(year, month, includeSameDay, true)
      // Finish a discarded read before requesting the same payload again, which the transport deduplicates.
      const deferredStats = pending?.statsDone?.then(() => {
        if (!isCurrent()) throw new Error('相册读取已更新')
        return readStats()
      })
      return (deferredStats ?? readStats()).then(stats => {
        statsReady = true
        return { stats, includeSameDay, expiresAt: Date.now() + RECAP_CACHE_TTL_MS }
      }, (error: unknown) => ({ error }))
    }
    const ownerRevision = this.recapOwnerRevision
    const startPreview = () => {
      const failed = this.failedRecapPreviews.get(key)
      if (failed) {
        // An unsigned original uses its file ID as the source, even across a fresh read.
        for (const failure of failed) {
          const [, src] = JSON.parse(failure) as [string, string]
          if (src.startsWith('cloud://')) failed.delete(failure)
        }
      }
      return listMomentsPage({
        limit: RECAP_PREVIEW_SIZE, year, month, cursor: null, recapPreview: true, ...(pending ? { fresh: true } : {}),
      }).then(async ({ items, total, totalUnconfirmed, hasMore, timelineVersion, timelineChanged }) => {
        if (timelineChanged) throw new Error('预览有更新，请重试')
        const countChanged = totalUnconfirmed || items.length !== Math.min(total, RECAP_PREVIEW_SIZE) || (total === 0 && hasMore)
        const hasPhoto = (item: Moment) => item.images?.some(Boolean) || item.livePhotos?.some(photo => photo.cover)
        let photoLookupFailed = false
        if (total > items.length && !items.some(hasPhoto) && isCurrent()) {
          try {
            const page = await listMomentsPage({ limit: 1, year, month, mediaFilter: 'image', recapPreview: true })
            if (page.timelineChanged || page.timelineVersion !== timelineVersion) {
              photoLookupFailed = true
            } else {
              const photo = page.items.find(hasPhoto)
              if (photo && !items.some(item => item.id === photo.id)) items = [...items, photo]
              // A missing total is still compatible with a returned photo.
              photoLookupFailed = !photo && (page.totalUnconfirmed === true || page.total > 0 || page.hasMore)
            }
          } catch {
            photoLookupFailed = true
          }
        }
        const cached = isCurrent() ? this.recapCache[key] : undefined
        // Keep the native thumbnail and its errors tied to the space, month and original media.
        const bindings = items.map(item => JSON.stringify([
          ownerRevision, key, item.id, item.images ?? [], (item.livePhotos ?? []).map(photo => photo.cover), item.videoCover || '', item.imagePreviews ?? [],
        ]))
        const previous = bindings.map(binding => cached?.recapMemories.find(memory => memory.coverBinding === binding))
        const withCovers = items.map((item, index) => {
          if (!item.images?.some(Boolean) && !item.livePhotos?.some(photo => photo.cover) && !item.videoCover) return item
          return retainRecapPreviews(item, previous[index])
        })
        const scenes = scenesFromMoments(withCovers, total, 0, role, this.data.authorNames).map((scene, index) => {
          const date = momentDateOf(items[index])
          const excerpt = Array.from(scene.content).slice(0, 32).join('')
          const { voices, videos, livePhotos } = items[index]
          const hasVoice = Array.isArray(voices) && voices.some(voice =>
            typeof voice?.fileID === 'string' && voice.fileID.trim().length > 0,
          )
          const hasVideo = Array.isArray(videos) && videos.some(video => typeof video === 'string' && video.trim().length > 0)
          const hasLive = Array.isArray(livePhotos) && livePhotos.some(photo =>
            Boolean(photo && [photo.cover, photo.video].some(file => typeof file === 'string' && file.trim().length > 0)),
          )
          const photoLabel = hasLive ? '实况照片' : scene.hasPhotos ? '照片' : ''
          const visualLabel = [photoLabel, hasVideo ? '视频' : ''].filter(Boolean).join('和')
          const mediaLabel = hasVoice ? (visualLabel ? `${visualLabel} · 含语音` : '语音记录') : visualLabel
          const openLabel = ['查看原文', date, scene.author, excerpt, mediaLabel].filter(Boolean).join('，')
          const old = previous[index]
          const src = scene.coverUrl
          const sameCover = old && old.coverUrl === src && old.storedPreviews?.[src] === scene.storedPreviews?.[src] &&
            old.previewOriginals?.[src] === scene.previewOriginals?.[src]
          return {
            ...scene, hasVoice, hasVideo, hasLive, date, openLabel, mediaLabel,
            reelSlide: reelSlide(withCovers[index]),
            photoFileIDs: (items[index].images ?? []).filter(id => typeof id === 'string' && id.trim()),
            albumPhotos: albumPhotos([items[index]]),
            photoBinding: old?.photoBinding ?? ++this.recapCoverAttempt,
            reserveCover: Boolean(src || scene.hasPhotos || hasLive || hasVideo),
            coverBinding: bindings[index], previewRetry: old?.previewRetry ?? 0,
            coverAttempt: sameCover ? old.coverAttempt : ++this.recapCoverAttempt,
          }
        })
        const memories = scenes.map((scene, index) => {
          const duplicate = scenes.some(other => other !== scene && other.openLabel === scene.openLabel)
          return duplicate ? { ...scene, openLabel: `第 ${index + 1} 条，${scene.openLabel}` } : scene
        })
        return { total, memories, showEarly: !statsReady && isCurrent(), countChanged, totalUnconfirmed, timelineVersion, photoLookupFailed }
      })
    }
    let retriedMemories: RecapMemory[] | undefined
    const prepareMemories = (memories: RecapMemory[]) => {
      if (!request.retryImages) return memories
      // A pull can join after the list has returned. Renew at publication and share the attempts with the cache.
      return retriedMemories ??= memories.map(memory => {
        if (!memory.coverUrl) return memory
        const attempt = ++this.recapCoverAttempt
        return { ...memory, previewRetry: attempt, coverAttempt: attempt }
      })
    }
    const visibleMemories = (memories: RecapMemory[]) =>
      prepareMemories(memories).map(memory => this.withoutFailedRecapPreviews(key, memory))
    const settlePreview = (preview: ReturnType<typeof startPreview>) =>
      preview.then(snapshot => ({ snapshot }), (error: unknown) => ({ error }))
    let statsRequest: ReturnType<typeof startStats> | undefined
    let previewResult: ReturnType<typeof settlePreview> | undefined
    const publish = (result: Awaited<typeof statsRequest>, previewResult: Awaited<ReturnType<typeof settlePreview>> | undefined) => {
      if (!isCurrent()) return
      const cached = this.recapCache[key]
      const renewed = result && 'stats' in result && !result.includeSameDay && !result.stats.recapCandidatesChanged && result.stats.recapCandidates
      // A statistics read can renew the candidates it delegated to an active originals read.
      const renewsActivePairing = renewed && renewed.month === key && renewed.version === cached?.pairing?.candidates.version &&
        this.recapSameDayRequests.has(key)
      const retained = cached && (renewsActivePairing ? cached : this.retireExpiredRecapPairing(key, cached))
      let entry: RecapCacheEntry = { recapStats: null, recapMemories: [], ...retained, expiresAt: 0 }
      const errorText = (error: unknown) => error instanceof Error && error.message ? error.message : '请稍后重试'
      if (result && 'error' in result) entry.statsError = errorText(result.error)
      else if (result?.stats.recapCandidatesChanged) entry.statsError = '统计有更新，请重试'
      else if (result) {
        const { stats } = result
        const { total, recapCandidates } = stats
        entry.statsVersion = recapCandidates?.month === key ? recapCandidates.version : undefined
        const previousPairing = entry.pairing
        // A fresh statistics response can renew the same candidates while their originals are being read.
        const pairingChanged = previousPairing && previousPairing.candidates.version !== recapCandidates?.version
        const { sameDayStatus, sameDay, sameDayConfirmed, sameDayRetryRevision } =
          (!pairingChanged && entry.recapStats) || RECAP_SAME_DAY_UNREQUESTED
        const previous = { sameDayStatus, sameDay, sameDayConfirmed, sameDayRetryRevision }
        entry.pairing = recapCandidates?.month === key ? { candidates: recapCandidates, expiresAt: result.expiresAt } : undefined
        const percentA = total > 0 ? Math.min(100, Math.round((stats.countA / total) * 100)) : 0
        const topTag = MOMENT_TAG_FILTERS.find(item => item.key && item.key === stats.topTag)
        entry.recapStats = {
          total, countA: stats.countA, countB: stats.countB, placeCount: stats.placeCount,
          ...(stats.mappedPlaceCount !== undefined ? {
            mappedPlaceCount: stats.mappedPlaceCount, historicalPlaces: stats.historicalPlaces ?? [],
          } : {}),
          topTag: topTag?.label ?? '—', topTagKey: topTag?.key ?? '',
          percentA, percentB: total > 0 ? Math.max(0, 100 - percentA) : 0,
          ...(stats.recordedDays ? { recordedDays: stats.recordedDays } : {}),
          ...(result.includeSameDay ? recapSameDayResult(stats, key, previous, ++this.recapSameDayRevision) : previous),
        }
        delete entry.pairingInvalidated
        delete entry.statsError
      }
      if (previewResult && 'error' in previewResult) entry.previewError = errorText(previewResult.error)
      if (previewResult && 'snapshot' in previewResult) {
        const { total, memories, countChanged, totalUnconfirmed, timelineVersion, photoLookupFailed } = previewResult.snapshot
        entry.previewVersion = timelineVersion
        entry.photoLookupFailed = photoLookupFailed
        if (!totalUnconfirmed) entry.previewTotal = total
        if (memories.length) entry.recapMemories = visibleMemories(memories)
        if (countChanged) entry.previewError = '预览数量有更新，请重试'
        else delete entry.previewError
      }
      const needsStatsSupplement = !request.statsDone && request.pulledPreview && !entry.previewError && recapTotalsDiffer(entry)
      if (request.statsSupplement && entry.statsError && !entry.previewError) entry.statsSupplementFailed = true
      else delete entry.statsSupplementFailed
      if (entry.previewTotal === 0 && !entry.previewError && (entry.statsError || needsStatsSupplement)) {
        // A confirmed empty preview supersedes the cached month while statistics are pending or failed.
        entry.recapMemories = []
        entry.recapStats = null
        entry.pairing = undefined
        delete entry.confirmedCoverTotal
      }
      // Statistics can expire while the matching preview is still in flight.
      entry = this.retireExpiredRecapPairing(key, entry)
      const totalsDiffer = recapTotalsDiffer(entry)
      const { viewMode } = this.data
      if (entry.recapStats && !entry.pairingInvalidated && !entry.statsError && !entry.previewError && !recapVersionsDiffer(entry) &&
          entry.recapStats.total === entry.previewTotal) {
        entry.confirmedCoverTotal = entry.recapStats.total
        if (entry.previewTotal === 0) entry.recapMemories = []
        entry.expiresAt = Date.now() + RECAP_CACHE_TTL_MS
      } else if (part === 'prewarm' && entry.pairing && !entry.statsError && entry.previewError) {
        // Use the successful statistics on entry and let the preview retry independently.
        entry.expiresAt = entry.pairing.expiresAt
      } else if (part === 'preview' && !request.statsDone && retained?.previewError && entry.pairing &&
          !entry.statsError && entry.previewError && !recapVersionsDiffer(entry) && !totalsDiffer) {
        // A failed preview-only retry keeps the statistics available until their original deadline.
        entry.expiresAt = retained.expiresAt || entry.pairing.expiresAt
      } else if (((part === 'stats' && !previewResult) || (part === 'preview' && !result)) &&
          !request.statsSupplement && !entry.pairingInvalidated &&
          (entry.statsError || entry.previewError || totalsDiffer) &&
          (!entry.previewError || !totalsDiffer ||
            (viewMode === 'recap' && (!this.pageVisible || !this.isCurrentRecapMonth(key))))) {
        // Keep the result available on a quick return, including when a child page covers the recap.
        const retryExpiresAt = Date.now() + RECAP_CACHE_TTL_MS
        entry.expiresAt = Math.min(retryExpiresAt, entry.pairing?.expiresAt ?? retryExpiresAt)
      }
      this.rememberRecap(key, entry)
      if (this.data.viewMode === 'recap') this.syncRecapAlbumCovers()
      return needsStatsSupplement
    }
    const addPart = (readPart: RecapReadPart, includeSameDay: boolean) => {
      if (readPart === 'stats') {
        request.statsIncludeSameDay = includeSameDay
        request.statsDone = statsRequest = startStats(includeSameDay)
      } else {
        const preview = startPreview()
        request.preview = preview
        previewResult = settlePreview(preview)
      }
    }
    const complete = Promise.resolve().then(async () => {
      try {
        let [stats, preview] = await Promise.all([statsRequest, previewResult])
        // The other half may have joined while the original half was in flight.
        if (!stats && statsRequest) stats = await statsRequest
        if (!preview && previewResult) preview = await previewResult
        if (publish(stats, preview)) {
          // Keep the preview and its follow-up in one month request, even after the view has left.
          request.statsSupplement = true
          request.statsIncludeSameDay = !this.recapSameDayRequests.has(key)
          const supplement = startStats(request.statsIncludeSameDay)
          request.statsDone = supplement
          if (this.pageVisible && this.isCurrentRecapMonth(key)) this.setData({ recapStatsLoading: true })
          publish(await supplement, undefined)
        }
      } finally {
        if (requests[key] === request) {
          delete requests[key]
          if (this.recapRequests === requests && !this.recapCache[key]) this.failedRecapPreviews.delete(key)
        }
      }
    })
    const request: RecapRequest = { visibleMemories, addPart, complete, retryImages, statsSupplement }
    requests[key] = request
    if (part !== 'preview') addPart('stats', includeSameDay)
    if (!part || part === 'preview' || part === 'prewarm') addPart('preview', includeSameDay)
    return request
  },

  cancelRecapWarmup() {
    if (this.recapWarmTimer !== undefined) clearTimeout(this.recapWarmTimer)
    this.recapWarmTimer = undefined
  },

  scheduleRecapWarmup(year: number, month: number, owner: string) {
    if (!this.pageVisible || this.recapWarmTimer !== undefined) return
    const timer = setTimeout(() => {
      if (this.recapWarmTimer !== timer) return
      this.recapWarmTimer = undefined
      if (this.pageVisible && this.currentLikeOwner() === owner && this.isCurrentRecapMonth(recapMonthKey(year, month))) {
        void this.warmRecapNeighbors(year, month, owner)
      }
    }, 1500)
    this.recapWarmTimer = timer
    const handle = timer as ReturnType<typeof setTimeout> & { unref?: () => void }
    handle.unref?.()
  },

  async warmRecapNeighbors(year: number, month: number, targetOwner?: string) {
    const owner = targetOwner ?? this.currentLikeOwner()
    const key = recapMonthKey(year, month)
    if (!this.pageVisible || this.unloaded || this.data.viewMode !== 'recap' ||
        this.currentLikeOwner() !== owner || !this.isCurrentRecapMonth(key)) return
    if (await isWeakOrOfflineNetwork()) return
    if (!this.pageVisible || this.unloaded || this.data.viewMode !== 'recap' ||
        this.currentLikeOwner() !== owner || !this.isCurrentRecapMonth(key)) return
    const primary = this.recapWarmDirection
    const resolveNeighbor = (offset: -1 | 1) => {
      const date = new Date(year, month - 1 + offset, 1)
      const neighborYear = date.getFullYear()
      const neighborMonth = date.getMonth() + 1
      const neighborKey = recapMonthKey(neighborYear, neighborMonth)
      const inRange = (!this.data.recapCurrentMonthKey || neighborKey <= this.data.recapCurrentMonthKey) &&
        this.data.recapYears.includes(neighborYear)
      return { neighborYear, neighborMonth, neighborKey, inRange }
    }
    let target = resolveNeighbor(primary)
    if (!target.inRange) target = resolveNeighbor(-primary as -1 | 1)
    if (!target.inRange) return
    const cached = this.recapCache[target.neighborKey]
    if (cached?.statsSupplementFailed || (cached?.expiresAt ?? 0) > Date.now()) return
    void this.requestRecap(target.neighborYear, target.neighborMonth, false, 'prewarm').complete.catch(() => {})
  },

  requestRecapSameDay(year: number, month: number) {
    const key = recapMonthKey(year, month)
    const requests = this.recapSameDayRequests
    const owner = this.likeOwner
    const snapshot = this.recapCache[key]
    if (!snapshot?.recapStats || this.currentLikeOwner() !== owner) return
    const pending = requests.get(key)
    if (pending) return pending
    const request: Promise<void> = this.readRecapSameDay(year, month, key, snapshot.recapStats, snapshot.pairing,
      () => requests.get(key) === request)
    requests.set(key, request)
    return request
  },

  async readRecapSameDay(year: number, month: number, key: string, previousStats: RecapStats, pairing: RecapCacheEntry['pairing'], ownsRequest: () => boolean) {
    const requests = this.recapSameDayRequests
    const owner = this.likeOwner
    const isVisible = () => this.isCurrentRecapMonth(key)
    if (isVisible()) this.setData({ recapSameDayLoading: true })
    const expiredAtStart = Boolean(pairing && pairing.expiresAt <= Date.now())
    const previewVersionAtStart = this.recapCache[key]?.previewVersion
    const read = async () => {
      if (!expiredAtStart) return pairing ? getMomentsStats(year, month, true, pairing.candidates) : getMomentsStats(year, month, true)
    }
    let stats: RecapPairing | undefined
    try {
      stats = await read()
    } catch {
      // The existing month summary and media remain available during a pairing failure.
    }
    if (!ownsRequest()) return
    requests.delete(key)
    if (this.recapSameDayRequests !== requests || this.currentLikeOwner() !== owner) return
    const entry = this.recapCache[key]
    const currentStats = entry?.recapStats
    const currentPairing = entry?.pairing
    const sameVersion = pairing && currentPairing?.candidates.version === pairing.candidates.version
    const expired = expiredAtStart || Boolean(pairing && (sameVersion ? currentPairing.expiresAt : pairing.expiresAt) <= Date.now())
    // A statistics-only retry replaces the summary object while retaining the same-day state.
    const samePairing = sameVersion && !expired && currentStats?.sameDay === previousStats.sameDay &&
      currentStats.sameDayStatus === previousStats.sameDayStatus && currentStats.sameDayRetryRevision === previousStats.sameDayRetryRevision
    if (!currentStats || (currentStats !== previousStats && !samePairing)) {
      if (isVisible()) {
        if (this.pageVisible && !entry?.statsError && entry?.pairing && currentStats?.sameDayStatus === 'unrequested') {
          // The newer statistics could not start pairing while this request still held the month slot.
          await this.requestRecapSameDay(year, month)
        } else {
          this.setData({ recapSameDayLoading: false })
        }
      }
      return
    }
    if (entry.previewVersion !== previewVersionAtStart && recapPairingBehindPreview(entry)) {
      // A newer preview arrived while these originals were in flight. Keep the last displayed pair.
      if (isVisible()) this.setData({ recapSameDayLoading: false })
      return
    }
    if (expired || stats?.recapCandidatesChanged || (pairing && stats && 'total' in stats)) {
      const recapStats = { ...currentStats, ...RECAP_SAME_DAY_UNREQUESTED }
      this.recapCache[key] = { ...entry, recapStats, pairing: undefined, pairingInvalidated: true, expiresAt: 0 }
      if (this.pageVisible && isVisible()) {
        this.setData({ recapStats, ...this.recapDiaryData(this.data.recapMemories, recapStats), recapSameDayLoading: false })
        // Keep a preview failure visible while obtaining fresh candidates for the selected month.
        if (entry.previewError) await this.loadRecap()
        else await this.loadRecap(true, {}, 0, expired && previousStats.sameDayStatus === 'incomplete' ? 'stats' : undefined)
      }
      return
    }
    const recapStats = { ...currentStats, ...recapSameDayResult(stats, key, currentStats, ++this.recapSameDayRevision) }
    this.recapCache[key] = { ...entry, recapStats }
    if (isVisible()) {
      const supplement = this.recapRequests[key]
      const awaitingStats = supplement?.statsSupplement && !supplement.invalidated && recapTotalsDiffer(entry)
      // Keep the cached result for recovery without replacing the same-day state of the newer preview.
      this.setData({ ...(awaitingStats ? {} : { recapStats, ...this.recapDiaryData(this.data.recapMemories, recapStats) }), recapSameDayLoading: false })
    }
  },

  onRetryRecapSameDay(e: WechatMiniprogram.BaseEvent) {
    const { monthKey, recapRevision, retryRevision } = e.currentTarget.dataset
    const { recapLoading, recapStatsLoading, recapSameDayLoading, recapSameDayRetryWithPreview, recapStats, recapYear, recapMonth } = this.data
    if (!this.isCurrentRecapControl(monthKey, recapRevision) || recapSameDayLoading ||
        recapStats?.sameDayStatus !== 'incomplete' || retryRevision !== recapStats.sameDayRetryRevision) return
    const entry = this.recapCache[monthKey]
    if (recapPairingBehindPreview(entry) || (recapLoading &&
        (recapStatsLoading || !recapSameDayRetryWithPreview || !hasCurrentRecapPairing(entry)))) return
    return this.requestRecapSameDay(recapYear, recapMonth)
  },

  onRetryRecapPart(e: WechatMiniprogram.BaseEvent) {
    const { part, monthKey, recapRevision, retryRevision } = e.currentTarget.dataset
    if (!this.isCurrentRecapControl(monthKey, recapRevision) || this.data.recapLoading || retryRevision !== this.data.recapRetryRevision) return
    const failed = part === 'stats' ? this.data.recapStatsFailed || this.data.recapSameDayNeedsStats : part === 'preview' && this.data.recapPreviewFailed
    if ((part === 'stats' || part === 'preview') && (failed || this.data.recapTotalsChanged)) {
      return this.loadRecap(true, {}, 0, part)
    }
  },

  async loadRecap(force = false, selection: { year?: number; month?: number; yearIndex?: number; turn?: 'older' | 'newer' } = {}, settleMs = 0, part?: RecapReadPart) {
    const revision = ++this.secondaryRevision
    const owner = this.likeOwner
    const { year = this.data.recapYear, month = this.data.recapMonth, yearIndex = this.data.recapYearIndex } = selection
    const yearChanged = year !== this.data.recapYear
    const selectionChanged = yearChanged || month !== this.data.recapMonth
    if (selection.turn === 'newer') this.recapWarmDirection = 1
    else if (selection.turn === 'older') this.recapWarmDirection = -1
    else if (selectionChanged && this.data.recapYear && this.data.recapMonth) {
      this.recapWarmDirection = recapMonthKey(year, month) > recapMonthKey(this.data.recapYear, this.data.recapMonth) ? 1 : -1
    }
    if (selectionChanged) {
      this.closeAlbumViewer()
      this.stopRecapPull()
      this.scrollRestoreRevision++
    }
    const key = recapMonthKey(year, month)
    const previous = this.recapCache[key]
    const cached = previous && this.retireExpiredRecapPairing(key, previous)
    if (cached) this.rememberRecap(key, cached)
    const needsRefresh = force || !cached || cached.expiresAt <= Date.now() || Boolean(this.recapRequests[key])
    const hasPreview = !cached && this.recapPreviewKey === key
    if (!hasPreview) this.recapPreviewKey = ''
    const recapComposeUnavailable = this.recapComposeUnavailableReason(key)
    const albumIndex = this.data.recapAlbumMonths.findIndex(item => item.key === key)
    const recapMemories = hasPreview ? this.data.recapMemories : cached?.recapMemories ?? []
    const pending = this.recapRequests[key]
    const joiningSupplement = pending?.statsSupplement && !pending.invalidated
    let retryPart = part
    // Returning to a month can rejoin a single-part retry. Keep the unread side's error visible.
    if (!force && pending && !pending.invalidated) {
      if (!pending.statsDone) retryPart = 'preview'
      else if (!pending.preview || joiningSupplement) retryPart = 'stats'
    }
    // A finished preview failure can still be waiting for fresh same-day candidates when this month opens.
    const resumeStats = !force && (!pending || pending.invalidated) &&
      (cached?.statsSupplementFailed || (cached?.pairingInvalidated && Boolean(cached.previewError)))
    if (resumeStats) retryPart = 'stats'
    const showSupplementError = resumeStats || joiningSupplement
    // While the newer preview is being reconciled, the cached same-day originals belong to the previous summary.
    const hideSameDay = showSupplementError && cached && recapTotalsDiffer(cached)
    const recapStats = hideSameDay && cached?.recapStats ?
      { ...cached.recapStats, ...RECAP_SAME_DAY_UNREQUESTED } : cached?.recapStats ?? null
    const pendingErrors = cached && (retryPart || showSupplementError) ?
      recapReadErrors(cached, showSupplementError ? undefined : retryPart) : []
    const recapSameDayRetryWithPreview = needsRefresh && retryPart === 'preview' && Boolean(hasCurrentRecapPairing(cached))
    this.setData({
      recapYear: year, recapMonth: month, recapYearIndex: yearIndex,
      recapTurn: selectionChanged ? selection.turn ?? '' : '',
      ...this.recapMonthPickerData(year, month),
      // Swipes keep their native swiper instance. Other selections replace it and retire its queued changes.
      ...(selectionChanged ? { ...this.retireRecapControls({ keepSwiper: settleMs > 0, keepYearPicker: !yearChanged }),
        recapDayPanel: null, recapSavedMomentId: '' } : {}),
      ...(albumIndex < 0 ? {} : {
        recapAlbumIndex: albumIndex, recapAlbumCovers: this.recapCoversAt(albumIndex, recapStats, recapMemories),
      }),
      recapLoading: needsRefresh, recapStatsLoading: needsRefresh && retryPart !== 'preview',
      recapSameDayLoading: this.recapSameDayRequests.has(key), recapSameDayRetryWithPreview,
      recapSameDayNeedsStats: Boolean(recapPairingBehindPreview(cached)), secondaryError: pendingErrors.join('。'),
      recapStatsFailed: Boolean(cached?.statsError), recapPreviewFailed: Boolean(cached?.previewError),
      recapTotalsChanged: false, recapCanCompose: !recapComposeUnavailable,
      recapComposeUnavailable,
      recapStats,
      recapPhotoListAvailable: !needsRefresh && this.canOpenRecapPhotoList(cached),
      recapPhotoCanResume: Boolean(readRecapPhotoPosition(owner, key)),
      recapMemoriesFromCache: !hasPreview && recapMemories.length > 0,
      ...(typeof cached?.previewVersion === 'number'
        ? { recapTimelineVersion: cached.previewVersion }
        : typeof this.timelineVersion === 'number'
          ? { recapTimelineVersion: this.timelineVersion }
          : {}),
      ...(hasPreview ? this.recapDiaryData(recapMemories, recapStats) : this.recapMemoryData(recapMemories, recapStats)),
    })
    if (this.data.viewMode === 'recap') this.beginYearImprintLoad(true)
    const isCurrent = () => revision === this.secondaryRevision && this.data.viewMode === 'recap' &&
      this.currentLikeOwner() === owner
    // Join an active retry before it can settle during the swipe delay.
    const joiningRecovery = pending && !pending.invalidated &&
      (retryPart || pending.pulledPreview || cached?.pairingInvalidated)
    if (settleMs && !joiningRecovery) {
      const visibility = this.visibilityRevision
      await new Promise(resolve => setTimeout(resolve, settleMs))
      if (!isCurrent() || this.visibilityRevision !== visibility) return
    }
    let retrySameDay = false
    if (needsRefresh) {
      const includeSameDay = !this.recapSameDayRequests.has(key) &&
        (force || cached?.recapStats?.sameDayStatus !== 'incomplete')
      const request = this.requestRecap(year, month, includeSameDay, resumeStats ? 'statsSupplement' : part, force)
      // The joined statistics retry may have delegated originals to a read that already failed.
      retrySameDay = force && !part && includeSameDay && request.statsIncludeSameDay === false &&
        cached?.recapStats?.sameDayStatus === 'incomplete'
      const recapStatsLoading = Boolean(request.statsDone)
      if (recapStatsLoading !== this.data.recapStatsLoading) this.setData({ recapStatsLoading })
      const { preview, complete } = request
      if (!recapMemories.length && !hasPreview) {
        void preview?.then(({ memories, showEarly }) => {
          if (showEarly && !request.invalidated && isCurrent() && memories.length) {
            this.recapPreviewKey = key
            this.setData(this.recapMemoryData(request.visibleMemories(memories)))
            this.syncRecapAlbumCovers()
          }
        }, () => {})
      }
      await complete
      if (!isCurrent() || request.invalidated) return
      const afterRead = this.recapCache[key]
      if (this.pageVisible && afterRead?.pairingInvalidated && (!request.statsDone || !afterRead.statsError)) {
        // Retain any preview failure while obtaining fresh candidates for the selected month.
        this.setData({ recapStats: afterRead.recapStats, ...this.recapDiaryData(this.data.recapMemories, afterRead.recapStats),
          recapStatsLoading: true, recapSameDayLoading: false,
          recapPreviewFailed: Boolean(afterRead.previewError), secondaryError: recapReadErrors(afterRead).join('。') })
        const recovery = this.requestRecap(year, month, !this.recapSameDayRequests.has(key), 'statsSupplement')
        await recovery.complete
        if (!isCurrent() || recovery.invalidated) return
      }
    }
    const snapshot = this.recapCache[key]
    if (!snapshot) return
    const { statsError, previewError } = snapshot
    const recapSameDayNeedsStats = Boolean(recapPairingBehindPreview(snapshot))
    // A failed statistics read leaves an older summary, so recover it before comparing versions.
    const totalsChanged = !statsError && recapTotalsDiffer(snapshot)
    const errors = recapReadErrors(snapshot)
    if (totalsChanged || (recapSameDayNeedsStats && !statsError)) errors.push('本月回忆有更新，请重试')
    const showingCachedPreview = cached && cached.recapMemories === snapshot.recapMemories &&
      (cached.recapMemories.length > 0 || (cached.confirmedCoverTotal === 0 && Boolean(previewError)))
    const showingCache = showingCachedPreview || (cached?.recapStats && cached.recapStats === snapshot.recapStats)
    this.recapPreviewKey = ''
    this.setData({
      recapStats: snapshot.recapStats, ...this.recapMemoryData(snapshot.recapMemories, snapshot.recapStats), recapLoading: false, recapStatsLoading: false,
      recapPhotoListAvailable: this.canOpenRecapPhotoList(snapshot),
      recapSameDayLoading: this.recapSameDayRequests.has(key), recapSameDayNeedsStats,
      // A queued tap belongs to the failure the user saw, even when the same month fails again.
      ...(errors.length ? { recapRetryRevision: this.data.recapRetryRevision + 1 } : {}),
      secondaryError: [...errors, errors.length && showingCache && '当前显示该月缓存'].filter(Boolean).join('。'),
      recapStatsFailed: Boolean(statsError), recapPreviewFailed: Boolean(previewError),
      recapTotalsChanged: totalsChanged,
      ...(typeof snapshot.previewVersion === 'number' ? { recapTimelineVersion: snapshot.previewVersion } : {}),
    })
    this.syncRecapAlbumCovers()
    const sameDayStatus = snapshot.recapStats?.sameDayStatus
    if (part !== 'preview' && !snapshot.pairingInvalidated && !statsError &&
        (sameDayStatus === 'unrequested' || (retrySameDay && sameDayStatus === 'incomplete'))) {
      void this.requestRecapSameDay(year, month)
    }
    if (!force && !errors.length) this.scheduleRecapWarmup(year, month, owner)
  },

  resetAlbumPhotos(photos: AlbumPhoto[] = []) {
    this.clearAlbumReturnHighlight(false)
    this.feedAlbumPhotos = photos
    this.albumIndex = new Map<string, number>()
    photos.forEach((photo, index) => this.albumIndex.set(photo.key, index))
    return { feedAlbumCount: photos.length, albumReturnedKey: '', albumWindow: this.makeAlbumWindow(photos, this.pageScrollTop) }
  },

  appendAlbumPhotos(photos: AlbumPhoto[]) {
    for (const photo of photos) {
      this.albumIndex.set(photo.key, this.feedAlbumPhotos.length)
      this.feedAlbumPhotos.push(photo)
    }
  },

  albumSkipFlags(index: number, hasMore: boolean) {
    const photos = this.feedAlbumPhotos
    const id = photos[index].id
    return {
      canSkipPrevious: photos[index - 1]?.id === id && photos[0].id !== id,
      canSkipNext: photos[index + 1]?.id === id && (hasMore || photos[photos.length - 1].id !== id),
    }
  },

  makeAlbumWindow(photos: AlbumPhoto[], scrollTop: number): AlbumWindow | null {
    const count = photos.length
    if (!count) return null
    if (count <= ALBUM_WINDOW_THRESHOLD) return { start: 0, photos: photos.slice(), top: 0, bottom: 0 }
    const layout = this.albumGridLayout
    const rows = Math.ceil(count / ALBUM_COLUMNS)
    const row = layout ? Math.max(0, Math.floor((scrollTop - layout.top) / layout.pitch)) : 0
    const visibleRows = layout ? Math.ceil(this.albumViewportHeight / layout.pitch) + 1 : 8
    const windowRows = Math.min(ALBUM_MAX_WINDOW_ROWS, visibleRows + 2 * ALBUM_OVERSCAN_ROWS)
    const startRow = Math.min(Math.max(0, row - ALBUM_OVERSCAN_ROWS), Math.max(0, rows - windowRows))
    const endRow = Math.min(rows, startRow + windowRows)
    const start = startRow * ALBUM_COLUMNS
    const end = endRow * ALBUM_COLUMNS
    return {
      start, photos: photos.slice(start, end),
      top: startRow * (layout?.pitch ?? 0), bottom: (rows - endRow) * (layout?.pitch ?? 0),
    }
  },

  updateAlbumWindow(scrollTop?: number) {
    scrollTop ??= this.pageScrollTop
    if (this.data.viewMode !== 'timeline' || !this.data.photoAlbumMode || this.data.mediaFilter !== 'image' ||
        this.feedAlbumPhotos.length <= ALBUM_WINDOW_THRESHOLD) return
    const current = this.data.albumWindow
    // Keep the rendered rows and spacers until their new origin has been measured.
    if (current && !this.albumGridLayout) {
      void this.measureAlbumGrid()
      return
    }
    const next = this.makeAlbumWindow(this.feedAlbumPhotos, scrollTop)
    if (next && (next.start !== current?.start || next.top !== current?.top || next.bottom !== current?.bottom ||
        next.photos.length !== current?.photos.length)) this.setData({ albumWindow: next })
    if (!this.albumGridLayout) void this.measureAlbumGrid()
  },

  measureAlbumGrid(): Promise<AlbumGridLayout | null> {
    if (!wx.createSelectorQuery || this.data.viewMode !== 'timeline' ||
        !this.data.photoAlbumMode || this.feedAlbumPhotos.length <= ALBUM_WINDOW_THRESHOLD) {
      return Promise.resolve(this.albumGridLayout)
    }
    const { feedRevision, visibilityRevision, viewSwitchRevision } = this
    const start = this.data.albumWindow?.start ?? 0
    const pending = this.albumGridMeasure
    if (pending?.feedRevision === feedRevision && pending.visibilityRevision === visibilityRevision &&
        pending.viewSwitchRevision === viewSwitchRevision && pending.start === start) {
      return pending.promise
    }

    const token = Symbol()
    let resolveMeasure!: (layout: AlbumGridLayout | null) => void
    const promise = new Promise<AlbumGridLayout | null>(resolve => { resolveMeasure = resolve })
    this.albumGridMeasure = { token, feedRevision, visibilityRevision, viewSwitchRevision, start, promise }
    const query = wx.createSelectorQuery()
    query.selectAll('#feed-photo-album .photo-album__tile').boundingClientRect()
    query.selectViewport().scrollOffset()
    query.exec(([cards, viewport] = []) => {
      if (this.albumGridMeasure?.token !== token) return resolveMeasure(null)
      this.albumGridMeasure = null
      if (feedRevision !== this.feedRevision || visibilityRevision !== this.visibilityRevision ||
          viewSwitchRevision !== this.viewSwitchRevision || this.data.viewMode !== 'timeline' ||
          start !== (this.data.albumWindow?.start ?? 0)) return resolveMeasure(null)
      const first = cards?.[0]
      const secondRow = cards?.[ALBUM_COLUMNS]
      const pitch = secondRow && first ? secondRow.top - first.top : 0
      if (first && pitch > 0 && Number.isFinite(viewport?.scrollTop)) {
        this.albumGridLayout = { top: viewport.scrollTop + first.top - (this.data.albumWindow?.top ?? 0), pitch }
        this.updateAlbumWindow(this.pageScrollTop)
      }
      resolveMeasure(this.albumGridLayout)
    })
    return promise
  },

  measureTimeline() {
    const gallery = Boolean(this.data.photoAlbumMode && this.data.mediaFilter === 'image' && this.feedAlbumPhotos.length)
    const key = `${this.timelineLayoutRevision}|${this.feedRevision}|${this.visibilityRevision}|${this.viewSwitchRevision}|${this.data.viewMode}|${gallery}|${this.data.rows.length}|${Boolean(this.data.loadError)}|${Boolean(this.data.loadingMore)}|${Boolean(this.data.loadMoreError)}|${this.data.albumWindow?.start ?? -1}|${this.data.albumWindow?.photos.length ?? 0}`
    const cached = this.timelineMeasureCache
    if (cached && cached.key === key && Date.now() - cached.at <= TIMELINE_MEASURE_THROTTLE_MS) {
      return Promise.resolve(cached.layout)
    }
    if (this.timelineMeasurePending?.key === key) {
      return this.timelineMeasurePending.promise
    }
    let resolveMeasure!: (layout: { cards: WechatMiniprogram.BoundingClientRectCallbackResult[]; scrollTop: number } | undefined) => void
    const promise = new Promise<{
      cards: WechatMiniprogram.BoundingClientRectCallbackResult[]
      scrollTop: number
    } | undefined>(resolve => {
      resolveMeasure = resolve
    })
    const pending = { key, promise }
    this.timelineMeasurePending = pending
    if (!wx.createSelectorQuery) {
      this.timelineMeasurePending = null
      resolveMeasure(undefined)
      return promise
    }
    const query = wx.createSelectorQuery()
    query.selectAll(gallery ? '#feed-photo-album .photo-album__tile' : '.reel-stream .scene').boundingClientRect()
    query.selectViewport().scrollOffset()
    query.exec(([cards, viewport] = []) => {
      if (this.timelineMeasurePending === pending) this.timelineMeasurePending = null
      const layout = Array.isArray(cards) && Number.isFinite(viewport?.scrollTop)
        ? { cards, scrollTop: viewport.scrollTop } : undefined
      if (layout) this.timelineMeasureCache = { key, at: Date.now(), layout }
      resolveMeasure(layout)
    })
    return promise
  },

  async captureTimelineAnchor(preferredId?: string, photoKey?: string): Promise<TimelineAnchor | undefined> {
    if (!preferredId && !photoKey && this.pageScrollTop <= 0 &&
        this.timelineMeasureCache?.layout && this.timelineMeasureCache.layout.scrollTop <= 0) {
      return
    }
    const layout = await this.measureTimeline()
    if (!layout || (layout.scrollTop <= 0 && !preferredId && !photoKey)) return
    const firstVisible = layout.cards.findIndex(card => card.bottom > 0 && card.dataset?.id)
    const candidates = firstVisible < 0 ? [] : [
      ...layout.cards.slice(firstVisible, firstVisible + 4),
      ...layout.cards.slice(Math.max(firstVisible - 2, 0), firstVisible).reverse(),
    ]
    const preferred = photoKey ? layout.cards.find(card => card.dataset?.photoKey === photoKey)
      : preferredId ? layout.cards.find(card => card.dataset?.id === preferredId) : undefined
    const ordered = preferred ? [preferred, ...candidates.filter(card => card !== preferred)] : candidates
    const measured = ordered.map(card => ({
      id: card.dataset?.id as string, top: card.top, ...(card.dataset?.photoKey ? { photoKey: String(card.dataset.photoKey) } : {}),
    }))
    const grid = this.albumGridLayout
    if (photoKey && !preferred && grid && this.data.albumWindow) {
      const index = this.albumIndex.get(photoKey) ?? -1
      if (index >= 0) measured.unshift({ id: this.feedAlbumPhotos[index].id, photoKey,
        top: grid.top + Math.floor(index / ALBUM_COLUMNS) * grid.pitch - layout.scrollTop })
    }
    return { scrollTop: layout.scrollTop, candidates: measured }
  },

  timelineAnchorIds(anchor: TimelineAnchor, preferredId?: string) {
    const ids = anchor.candidates.map(card => card.id)
    return preferredId && ids.includes(preferredId) ? [preferredId] : ids
  },

  async restoreTimelineAnchor(anchor: TimelineAnchor, stillVisible: () => boolean, reapplyScroll = false) {
    const layout = await this.measureTimeline()
    if (!stillVisible()) return false
    const byId = new Map(layout?.cards.map(card => [card.dataset?.id, card.top]))
    const byPhotoKey = new Map(layout?.cards.filter(card => card.dataset?.photoKey).map(card => [card.dataset.photoKey, card.top]))
    if (this.data.albumWindow && this.data.viewMode === 'timeline' && this.data.photoAlbumMode) {
      const grid = await this.measureAlbumGrid() ?? this.albumGridLayout
      if (!stillVisible()) return false
      if (grid && layout) {
        for (const card of anchor.candidates) {
          if (!card.photoKey || byPhotoKey.has(card.photoKey)) continue
          const index = this.albumIndex.get(card.photoKey) ?? -1
          if (index >= 0) byPhotoKey.set(card.photoKey, grid.top + Math.floor(index / ALBUM_COLUMNS) * grid.pitch - layout.scrollTop)
        }
      }
    }
    const match = anchor.candidates.find(card => card.photoKey ? byPhotoKey.has(card.photoKey) : card.id && byId.has(card.id))
    const top = match?.photoKey ? byPhotoKey.get(match.photoKey) : byId.get(match?.id)
    const scrollTop = layout && match && top !== undefined ? Math.max(0, layout.scrollTop + top - match.top) : anchor.scrollTop
    consumeMomentsScrollTop()
    const scrollChanged = layout ? Math.abs(scrollTop - layout.scrollTop) >= 1 : scrollTop > 0
    if (reapplyScroll || scrollChanged) {
      this.timelineLayoutRevision++
      this.timelineMeasureCache = null
      this.updateAlbumWindow(scrollTop)
      wx.pageScrollTo({ scrollTop, duration: 0 })
    }
    return true
  },

  restoreScrollTop(canRestore: () => boolean) {
    setTimeout(async () => {
      if (!this.pageVisible || !canRestore()) return
      const scrollTop = consumeMomentsScrollTop()
      if (scrollTop <= 0) return
      if (this.data.albumWindow) await this.measureAlbumGrid()
      if (!this.pageVisible || !canRestore()) return
      this.updateAlbumWindow(scrollTop)
      wx.pageScrollTo({ scrollTop, duration: 0 })
    }, 0)
  },

  currentLikeOwner(): string {
    try {
      const { openid, role } = getIdentity()
      return JSON.stringify([openid, role, getCouple()?.id ?? getSession()?.coupleId])
    } catch {
      return ''
    }
  },

  canOpenRecapPhotoList(snapshot: RecapSnapshot | undefined) {
    return Boolean(snapshot && snapshot.recapStats && snapshot.recapStats.total > snapshot.recapMemories.length &&
      !snapshot.statsError && !snapshot.previewError && !recapTotalsDiffer(snapshot) &&
      (recapPhotoStart(snapshot.recapMemories) || snapshot.photoLookupFailed))
  },

  recapDiaryData(recapMemories: RecapMemory[], recapStats: RecapStats | null,
    authorNames?: AuthorNames, myRole?: Moment['authorRole']) {
    const names = authorNames ?? this.data.authorNames
    const viewerRole = myRole ?? this.data.myRole
    const byDate = new Map<string, RecapDiaryDay>()
    const dayFor = (date: string) => {
      const day = byDate.get(date) ?? { date, paired: false, entries: [] }
      byDate.set(date, day)
      return day
    }
    const deleted = this.data.deletedMoments
    for (const memory of recapMemories) {
      if (deleted[memory.id]) continue
      const { id, date, role, content, mediaLabel, coverUrl, coverAttempt, storedPreviews, previewOriginals } = memory
      const author = names[role] || memory.author
      const openLabel = author === memory.author ? memory.openLabel : memory.openLabel.replace(
        `查看原文，${date}，${memory.author}`, () => `查看原文，${date}，${author}`,
      )
      dayFor(date).entries.push({ id, author, role, content, mediaLabel, paired: false,
        photoBinding: memory.photoFileIDs.length ? memory.photoBinding : 0,
        memory: { coverUrl, coverAttempt, storedPreviews, previewOriginals, openLabel, hasAlbumPhoto: Boolean(memory.albumPhotos?.length) } })
    }
    for (const { date, a, b } of recapStats?.sameDay ?? []) {
      if (deleted[a.id] || deleted[b.id]) continue
      const day = dayFor(date)
      day.paired = true
      const entriesByRole = { A: a, B: b }
      const partnerRole: Moment['authorRole'] = viewerRole === 'A' ? 'B' : 'A'
      const pair = [viewerRole, partnerRole].map((role): RecapDiaryEntry => {
        const entry = entriesByRole[role]
        const existing = day.entries.find(item => item.id === entry.id)
        return existing ? { ...existing, role, author: names[role], content: recapStats?.sameDayStatus === 'complete' ? entry.content : existing.content, paired: true } :
          { ...entry, role, author: names[role], mediaLabel: '', paired: true }
      })
      day.entries = [...pair, ...day.entries.filter(entry => entry.id !== a.id && entry.id !== b.id)]
    }
    return { recapDiaryDays: [...byDate.values()].sort((a, b) => b.date.localeCompare(a.date)) }
  },

  recapMemoryData(recapMemories: RecapMemory[], recapStats?: RecapStats | null) {
    const start = recapPhotoStart(recapMemories)
    const stats = recapStats === undefined ? this.data.recapStats : recapStats
    return { recapMemories, recapHasReel: recapMemories.some(memory => memory.reelSlide && !this.data.deletedMoments[memory.id]), ...this.recapDiaryData(recapMemories, stats), recapHasVoice: recapMemories.some(memory => memory.hasVoice),
      recapHasVideo: recapMemories.some(memory => memory.hasVideo),
      recapHasLive: recapMemories.some(memory => memory.hasLive),
      recapPhotoStart: start, recapPreviewPhotoCount: this.recapPhotoAlbum(recapMemories).length,
      recapAlbumPhotos: recapMemories.flatMap(memory => memory.albumPhotos ?? []),
      ...(start !== this.data.recapPhotoStart ? { recapPhotoPartial: 0 } : {}) }
  },

  recapPhotoAlbum(recapMemories?: RecapMemory[]): string[] {
    const memories = recapMemories ?? this.data.recapMemories
    return [...new Set(memories.flatMap(memory =>
      this.data.deletedMoments[memory.id] ? [] : memory.photoFileIDs))]
  },

  isCurrentAlbumReturn(saved: AlbumReturn) {
    return this.pageVisible && this.data.bootState === 'ready' && this.visibilityRevision === saved.visibility + 1 &&
      this.data.viewMode === 'timeline' && this.data.photoAlbumMode && this.albumPhotoAttempt === saved.attempt &&
      this.currentLikeOwner() === saved.owner && this.loadedQueryKey === saved.queryKey &&
      JSON.stringify(this.feedFilters()) === saved.queryKey
  },

  async finishAlbumReturn(saved: AlbumReturn, feedRevision: number, scrollRevision: number) {
    const isCurrent = () => this.feedRevision === feedRevision && this.isCurrentAlbumReturn(saved)
    const anchor = await saved.anchor
    if (!isCurrent()) return
    const day = saved.dayPanel
    const viewer = this.data.albumViewer
    let dayRead: Promise<void> | undefined
    let dayAttempt: number | undefined
    const dayScrollRevision = this.albumDayScrollRevision
    if (day && viewer?.attempt === saved.attempt && this.data.albumDayPanel?.attempt === day.attempt &&
        this.data.albumDayPanel.state === 'loading' && this.albumDayDate(viewer.photo) === day.date) {
      const version = day.continuation?.version ?? day.version
      if (this.data.loadError) {
        this.setAlbumDayPanel({ date: day.date, attempt: ++this.recapDayAttempt, state: 'failed', entries: [] })
      } else if (version !== undefined && version === this.timelineVersion) {
        this.setAlbumDayPanel({ ...day, attempt: ++this.recapDayAttempt,
          entries: day.entries.filter(entry => !this.data.deletedMoments[entry.id]) })
      } else {
        dayRead = this.readRecapDay(day.date, [], undefined, viewer.attempt)
      }
      dayAttempt = this.data.albumDayPanel?.attempt
    }
    if (this.data.loadError && viewer?.attempt === saved.attempt) {
      this.albumReturnRetry = { detail: saved, feedRevision, scrollRevision }
      if (anchor.candidates.length) return
    }
    const canRestore = () => isCurrent() && this.scrollRestoreRevision === scrollRevision
    if (canRestore()) await this.restoreTimelineAnchor(anchor, canRestore, saved.fromCollection)
    await dayRead
    const id = saved.dayEntryId
    const canRestoreDay = () => {
      const panel = this.data.albumDayPanel
      return id && isCurrent() && !this.detailNavigation && panel && panel.attempt === dayAttempt && panel.filter === day?.filter &&
        this.albumDayScrollRevision === dayScrollRevision && !this.data.deletedMoments[id] &&
        (panel.matches ?? panel.entries).some(entry => entry.id === id)
    }
    if (id && canRestoreDay()) {
      // The inner scroll-view may have been recreated while the day was reloaded.
      await new Promise<void>(resolve => this.setData({ 'albumDayPanel.scrollTarget': '' }, () => {
        if (canRestoreDay()) this.setData({ 'albumDayPanel.scrollTarget': `album-day-entry-${id}` })
        resolve()
      }))
    }
  },

  syncAlbumViewer() {
    const viewer = this.data.albumViewer
    if (!viewer) return
    const index = this.albumIndex.get(viewer.photo.key) ?? -1
    if (index < 0 || this.data.deletedMoments[viewer.photo.id] || this.data.pendingPlaceScenes[viewer.photo.id]) {
      this.closeAlbumViewer()
    } else {
      const photo = this.feedAlbumPhotos[index]
      const dayDate = this.albumDayDate(photo)
      this.setData({ albumViewer: { ...viewer, photo, index, dayDate, ...this.albumSkipFlags(index, this.data.hasMore) },
        ...(this.data.albumDayPanel?.date !== dayDate ? { albumDayPanel: null } : {}) })
    }
  },

  setAlbumTabBarHidden(hidden: boolean) {
    // The boundary timer reuses the last chrome options registered for this page.
    syncTheme(this, { skipNavColor: hidden })
    if (hidden) {
      wx.setNavigationBarColor?.({ frontColor: '#ffffff', backgroundColor: '#141210' })
      if (this.albumTabBar) return
      const tabBar = this.getTabBar?.() as { setHidden?: (value: boolean) => void } | undefined
      if (!tabBar?.setHidden) return
      tabBar.setHidden(true)
      this.albumTabBar = { setHidden: tabBar.setHidden.bind(tabBar) }
    } else {
      this.albumTabBar?.setHidden(false)
      this.albumTabBar = null
    }
  },

  clearAlbumLoading() {
    if (this.albumLoadingTimer !== undefined) clearTimeout(this.albumLoadingTimer)
    this.albumLoadingTimer = undefined
  },

  delayAlbumLoading(attempt: number) {
    this.clearAlbumLoading()
    this.albumLoadingTimer = setTimeout(() => {
      this.albumLoadingTimer = undefined
      const viewer = this.data.albumViewer
      if (this.pageVisible && !this.unloaded && viewer?.attempt === attempt && viewer.state === 'loading') {
        this.setData({ 'albumViewer.showLoading': true })
      }
    }, 250)
  },

  clearAlbumReturnHighlight(clearData = true) {
    this.albumReturnHighlightToken++
    if (this.albumReturnHighlightTimer !== undefined) {
      clearTimeout(this.albumReturnHighlightTimer)
      this.albumReturnHighlightTimer = undefined
    }
    if (clearData && this.data.albumReturnedKey) this.setData({ albumReturnedKey: '' })
  },

  armAlbumReturnHighlightTimer(key: string) {
    const token = ++this.albumReturnHighlightToken
    if (this.albumReturnHighlightTimer !== undefined) clearTimeout(this.albumReturnHighlightTimer)
    const timer = setTimeout(() => {
      if (this.albumReturnHighlightTimer !== timer) return
      this.albumReturnHighlightTimer = undefined
      if (!this.unloaded && this.albumReturnHighlightToken === token && this.data.albumReturnedKey === key) {
        this.setData({ albumReturnedKey: '' })
      }
    }, 800)
    this.albumReturnHighlightTimer = timer
    const handle = timer as ReturnType<typeof setTimeout> & { unref?: () => void }
    handle.unref?.()
  },

  closeAlbumViewer(returnedKey = '') {
    this.clearAlbumLoading()
    this.clearAlbumReturnHighlight(false)
    this.albumNativePreview = null
    this.albumTouchStart = null
    this.albumReturn = null
    this.albumReturnRetry = null
    if (this.data.albumViewer) {
      this.setAlbumTabBarHidden(false)
      this.setData({
        albumViewer: null,
        albumDayPanel: null,
        ...(returnedKey ? { albumReturnedKey: returnedKey } : this.data.albumReturnedKey ? { albumReturnedKey: '' } : {}),
      })
      if (returnedKey) this.armAlbumReturnHighlightTimer(returnedKey)
    } else if (this.data.albumReturnedKey) {
      this.setData({ albumReturnedKey: '' })
    }
  },

  onCloseAlbumViewer(e: WechatMiniprogram.BaseEvent) {
    if (!this.isAlbumViewerAction(e)) return
    const viewer = this.data.albumViewer
    const returnedKey = viewer && viewer.state === 'ready' && !this.data.albumDayPanel &&
      this.data.viewMode === 'timeline' && this.data.photoAlbumMode && this.data.mediaFilter === 'image' &&
      !this.data.deletedMoments[viewer.photo.id] && !this.data.pendingPlaceScenes[viewer.photo.id] &&
      this.data.albumWindow?.photos.some(item => item.key === viewer.photo.key)
      ? viewer.photo.key : ''
    this.closeAlbumViewer(returnedKey)
  },

  onShowAllAlbumMemories(e: WechatMiniprogram.BaseEvent) {
    const { canReturnToCollections, canReturnToRecapAlbum, mediaFilter } = this.data
    if (!this.isAlbumViewerAction(e) || !(canReturnToCollections || canReturnToRecapAlbum) || mediaFilter !== 'image') return
    return this.toggleTimelineMedia('image')
  },

  isAlbumViewerAction(e: WechatMiniprogram.BaseEvent) {
    return !this.data.albumDayPanel && this.isCurrentAlbumViewer(Number(e.currentTarget.dataset.attempt))
  },

  isCurrentAlbumViewer(attempt: number) {
    return this.pageVisible && !this.unloaded && this.data.bootState === 'ready' &&
      this.likeOwner === this.currentLikeOwner() && !this.detailNavigation && this.data.albumViewer?.attempt === attempt
  },

  albumDayDate(photo: AlbumPhoto) {
    const { viewMode, photoAlbumMode, canReturnToRecapAlbum, canReturnToCollections } = this.data
    const { year, month, momentDate, mediaFilter, tag, keyword, locationKey, locationName, authorFilter } = this.feedFilters()
    if (viewMode !== 'timeline' || !photoAlbumMode || !canReturnToRecapAlbum || canReturnToCollections ||
        !year || !month || momentDate || mediaFilter !== 'image' || tag || keyword || locationKey || locationName || authorFilter ||
        !this.recapAlbumReturn?.followSelectedMonth || !this.recapReturnForMonth(year, month) ||
        this.data.deletedMoments[photo.id] || this.data.pendingPlaceScenes[photo.id]) return ''
    const { date } = photo
    if (date.slice(0, 7) !== recapMonthKey(year, month)) return ''
    const parsed = new Date(`${date}T00:00:00Z`)
    return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === date ? date : ''
  },

  onOpenAlbumDay(e: WechatMiniprogram.BaseEvent) {
    const viewer = this.data.albumViewer
    if (!viewer || !this.isAlbumViewerAction(e)) return
    const date = this.albumDayDate(viewer.photo)
    if (!date) return
    this.albumTouchStart = null
    return this.readRecapDay(date, [], undefined, viewer.attempt)
  },

  setAlbumDayPanel(panel: RecapDayPanel, filter?: AlbumDayFilter, scrollTop?: number) {
    const previous = this.data.albumDayPanel
    if (!previous || previous.filter !== (filter ?? previous.filter)) this.albumDayScrollTop = 0
    filter ??= previous?.filter ?? '全部'
    if (scrollTop !== undefined) this.albumDayScrollTop = scrollTop
    const matches = filter === '全部' ? null : panel.entries.filter(entry =>
      entry.mediaKinds.includes(filter) && !this.data.deletedMoments[entry.id])
    const canCompose = panel.date >= (getCouple()?.startDate ?? '1970-01-01') && panel.date <= todayKey()
    this.setData({ albumDayPanel: { ...panel, filter, matches, canCompose, scrollTarget: '', scrollTop } })
  },

  onFilterAlbumDayMedia(e: WechatMiniprogram.BaseEvent) {
    const panel = this.currentAlbumDayPanel(e)
    const filter = e.currentTarget.dataset.filter as AlbumDayFilter
    if (!panel || panel.filter === filter || !this.data.albumDayFilters.includes(filter)) return
    this.albumDayScrollRevision++
    this.setAlbumDayPanel(panel, filter)
  },

  onAlbumDayScroll(e: WechatMiniprogram.ScrollViewScroll) {
    const panel = this.currentAlbumDayPanel(e)
    if (!panel || panel.filter !== e.currentTarget.dataset.filter) return
    this.albumDayScrollTop = e.detail.scrollTop
    if (e.detail.scrollTop > 0 || panel.scrollTarget) this.albumDayScrollRevision++
    if (panel.scrollTarget) this.setData({ 'albumDayPanel.scrollTarget': '' })
  },

  currentAlbumDayPanel(e: WechatMiniprogram.BaseEvent) {
    const { albumViewer: viewer, albumDayPanel: panel } = this.data
    if (viewer && panel && this.isCurrentAlbumViewer(viewer.attempt) && panel.attempt === e.currentTarget.dataset.attempt) return panel
  },

  onCloseAlbumDay(e: WechatMiniprogram.BaseEvent) {
    if (this.currentAlbumDayPanel(e)) this.setData({ albumDayPanel: null })
  },

  onRetryAlbumDay(e: WechatMiniprogram.BaseEvent) {
    const panel = this.currentAlbumDayPanel(e)
    const viewer = this.data.albumViewer
    if (viewer && panel?.state === 'failed') return this.readRecapDay(panel.date, panel.entries, panel.continuation, viewer.attempt)
  },

  onOpenAlbumDayTimeline(e: WechatMiniprogram.BaseEvent) {
    const panel = this.currentAlbumDayPanel(e)
    const viewer = this.data.albumViewer
    const recap = this.recapAlbumReturn
    if (!viewer || panel?.state !== 'ready' || !recap || panel.date !== this.albumDayDate(viewer.photo)) return
    const { key: photoKey } = viewer.photo
    const album = this.captureSearchReturn(photoKey)
    if (!album) return
    this.recapAlbumReturn = { ...recap, albumDay: { album, photoKey, panel, scrollTop: this.albumDayScrollTop } }
    this.onOpenRecap(undefined, { dayPanel: panel })
  },

  onComposeAlbumDay(e: WechatMiniprogram.BaseEvent) {
    const panel = this.currentAlbumDayPanel(e)
    const viewer = this.data.albumViewer
    if (!viewer || panel?.state !== 'ready' || !panel.canCompose || this.composeNavigation ||
        panel.date !== this.albumDayDate(viewer.photo)) return
    const isCurrentSource = () => {
      const current = this.data.albumViewer
      return current?.attempt === viewer.attempt && current.photo.key === viewer.photo.key &&
        this.data.albumDayPanel?.attempt === panel.attempt && this.albumDayDate(current.photo) === panel.date
    }
    this.openRecapDateCompose(panel.date, isCurrentSource, () => {
      this.rememberAlbumReturn(viewer, this.feedFilters(), panel)
      const saved = this.albumReturn
      return () => {
        if (this.albumReturn === saved) this.albumReturn = null
      }
    }, '&fromAlbumDay=1')
  },

  async restoreAlbumDayTimeline(saved: AlbumDayTimelineReturn, canRestore: () => boolean) {
    const index = this.albumIndex.get(saved.photoKey) ?? -1
    if (index < 0 || this.data.albumViewer || this.albumDayDate(this.feedAlbumPhotos[index]) !== saved.panel.date) return
    const viewerAttempt = this.albumPhotoAttempt + 1
    const showing = this.showAlbumPhoto(index)
    if (!this.isCurrentAlbumViewer(viewerAttempt)) return
    const { panel, scrollTop } = saved
    if (panel.version !== undefined && panel.version === this.timelineVersion) {
      const entries = panel.entries.filter(entry => !this.data.deletedMoments[entry.id])
      this.setAlbumDayPanel({ ...panel, attempt: ++this.recapDayAttempt, entries }, panel.filter, scrollTop)
    } else {
      this.setAlbumDayPanel({ date: panel.date, attempt: ++this.recapDayAttempt, state: 'failed', entries: [] }, panel.filter)
      const reading = this.readRecapDay(panel.date, [], undefined, viewerAttempt)
      const attempt = this.data.albumDayPanel?.attempt
      const scrollRevision = this.albumDayScrollRevision
      await reading
      const current = this.data.albumDayPanel
      if (canRestore() && current?.state === 'ready' && current.attempt === attempt &&
          scrollRevision === this.albumDayScrollRevision) this.setAlbumDayPanel(current, current.filter, scrollTop)
    }
    await showing
  },

  onOpenAlbumDayEntry(e: WechatMiniprogram.BaseEvent) {
    const panel = this.currentAlbumDayPanel(e)
    const viewer = this.data.albumViewer
    const { id } = e.currentTarget.dataset
    if (!viewer || !panel || this.detailNavigation || (panel.state !== 'ready' && !panel.continuation) ||
        panel.date !== this.albumDayDate(viewer.photo)) return
    const ids = (panel.matches ?? panel.entries).filter(entry => !this.data.deletedMoments[entry.id]).map(entry => entry.id)
    if (!ids.includes(id)) return
    const filters = this.feedFilters()
    const { year, month } = filters
    this.rememberAlbumReturn(viewer, filters, panel.state === 'loading' ? { ...panel, state: 'failed' } : panel, id)
    this.openMomentDetail(id, { year, month }, undefined, {
      owner: this.likeOwner, date: panel.date, ids,
      ...(panel.filter === '全部' ? {} : { media: panel.filter }),
      ...(panel.filter === '语音' || panel.filter === '视频' ? { openAtPlayer: true } : {}),
    })
  },

  onTapRecapPreviewImage(e: WechatMiniprogram.BaseEvent) {
    const { id, monthKey, recapRevision, coverAttempt } = e.currentTarget.dataset
    if (!this.isCurrentRecapControl(monthKey, recapRevision) || this.detailNavigation || this.data.recapPhotoOpening ||
        this.data.deletedMoments[id]) return
    const memory = this.data.recapMemories.find(item => item.id === id && item.coverAttempt === coverAttempt)
    if (!memory) return
    const original = memory.previewOriginals?.[memory.coverUrl] || memory.coverUrl
    const photo = original
      ? memory.albumPhotos.find(item => item.original === original || item.thumbnail === memory.coverUrl)
      : memory.albumPhotos[0]
    if (!photo) return this.openMomentDetail(id, { year: this.data.recapYear, month: this.data.recapMonth })
    return this.openRecapPhotoList({ ...e, currentTarget: { ...e.currentTarget, dataset: { monthKey, revision: recapRevision } } },
      { photoKey: photo.key, skip: Infinity })
  },

  async onTapAlbumPhoto(e: WechatMiniprogram.BaseEvent) {
    const { photoKey, monthKey, revision } = e.currentTarget.dataset
    if (this.detailNavigation || this.data.albumViewer) return
    if (monthKey) {
      if (!this.isCurrentRecapControl(monthKey, revision) || this.data.recapPhotoOpening ||
          !this.data.recapAlbumPhotos.some(photo => photo.key === photoKey && !this.data.deletedMoments[photo.id])) return
      // The recap preview and the photo feed are separate projections. Keep paging until the selected original is found.
      return this.openRecapPhotoList(e, { photoKey, skip: Infinity })
    }
    if (!this.isCurrentTimelineFilterAction(e) || this.likeOwner !== this.currentLikeOwner()) return
    const index = this.albumIndex.get(photoKey) ?? -1
    if (index >= 0) return this.showAlbumPhoto(index)
  },

  async showAlbumPhoto(index: number) {
    const photo = this.feedAlbumPhotos[index]
    if (!photo || this.data.albumDayPanel || this.data.deletedMoments[photo.id] || this.data.pendingPlaceScenes[photo.id]) return
    this.clearAlbumReturnHighlight()
    const attempt = ++this.albumPhotoAttempt
    this.albumNativePreview = null
    const scope = captureCoupleWriteSession()
    const { original } = photo
    const fromCloud = original.startsWith('cloud://')
    const cachedUrl = fromCloud ? peekCachedUrl(original) : ''
    const dayDate = this.albumDayDate(photo)
    const opening = !this.data.albumViewer
    if (opening) this.setAlbumTabBarHidden(true)
    this.setData({
      albumViewer: { photo, index, url: fromCloud ? cachedUrl : original, state: 'loading', attempt, dayDate,
        showLoading: false, ...this.albumSkipFlags(index, this.data.hasMore),
        navHeight: this.data.albumViewer?.navHeight ?? this.getMomentsNavHeight() },
    })
    this.delayAlbumLoading(attempt)
    if (dayDate && this.likeOwner && this.likeOwner === this.currentLikeOwner() && this.data.skip > 0) {
      const position: RecapPhotoPosition = {
        owner: this.likeOwner, monthKey: dayDate.slice(0, 7), photoKey: photo.key, skip: this.data.skip,
      }
      try { wx.setStorageSync(recapPhotoPositionKey(position.owner, position.monthKey), position) } catch { /* Local storage is optional. */ }
    }
    const pendingUrl = fromCloud && !cachedUrl
      ? resolveCloudUrls([original]).then(urls => urls[original] || '', () => '')
      : null
    const photos = this.feedAlbumPhotos
    const neighbors = new Set<string>()
    for (const neighbor of [photos[index - 1], photos[index + 1]]) {
      if (neighbor?.original.startsWith('cloud://') && neighbor.original !== original && !peekCachedUrl(neighbor.original)) {
        neighbors.add(neighbor.original)
      }
    }
    if (neighbors.size) void resolveCloudUrls([...neighbors]).catch(() => {})
    if (!pendingUrl) return
    const url = await pendingUrl
    if (!scope.getCurrent() || this.unloaded || this.data.albumViewer?.attempt !== attempt) return
    if (!url) this.clearAlbumLoading()
    this.setData({ 'albumViewer.url': url, 'albumViewer.state': url ? 'loading' : 'failed' })
  },

  albumImageForEvent(e: WechatMiniprogram.BaseEvent) {
    const viewer = this.data.albumViewer
    // The image stays mounted while its original entry covers this page.
    if (viewer?.url && viewer.attempt === Number(e.currentTarget.dataset.attempt) &&
        !this.unloaded && !this.data.albumDayPanel && this.data.bootState === 'ready' &&
        this.likeOwner === this.currentLikeOwner() && !this.data.deletedMoments[viewer.photo.id] &&
        !this.data.pendingPlaceScenes[viewer.photo.id]) return viewer
  },

  onAlbumPhotoLoad(e: WechatMiniprogram.BaseEvent) {
    if (!this.albumImageForEvent(e)) return
    this.clearAlbumLoading()
    this.setData({ 'albumViewer.state': 'ready', 'albumViewer.showLoading': false })
  },

  onPreviewAlbumPhoto(e: WechatMiniprogram.BaseEvent) {
    const viewer = this.data.albumViewer
    if (!viewer?.url || viewer.state !== 'ready' || !this.isAlbumViewerAction(e) ||
        this.albumNativePreview?.attempt === viewer.attempt || this.data.deletedMoments[viewer.photo.id] ||
        this.data.pendingPlaceScenes[viewer.photo.id]) return
    const { attempt, url } = viewer
    const scope = captureCoupleWriteSession()
    if (!scope.getCurrent()) return
    const visibility = this.visibilityRevision
    const request = { attempt }
    this.albumNativePreview = request
    const settle = (failed: boolean) => {
      if (this.albumNativePreview !== request) return
      this.albumNativePreview = null
      const current = this.data.albumViewer
      if (failed && visibility === this.visibilityRevision && scope.getCurrent() && this.isAlbumViewerAction(e) &&
          current?.state === 'ready' && current.url === url) {
        wx.showToast({ title: '未能放大照片，请重试', icon: 'none' })
      }
    }
    try {
      wx.previewImage({ current: url, urls: [url], success: () => settle(false), fail: () => settle(true),
        complete: result => settle(result?.errMsg !== 'previewImage:ok') })
    } catch {
      settle(true)
    }
  },

  onAlbumPhotoError(e: WechatMiniprogram.BaseEvent) {
    const viewer = this.albumImageForEvent(e)
    if (!viewer) return
    if (viewer.photo.original.startsWith('cloud://') && peekCachedUrl(viewer.photo.original) === viewer.url) {
      invalidateCachedUrl(viewer.photo.original)
    }
    this.clearAlbumLoading()
    this.setData({ albumViewer: { ...viewer, url: '', state: 'failed', showLoading: false } })
  },

  onRetryAlbumPhoto(e: WechatMiniprogram.BaseEvent) {
    const viewer = this.data.albumViewer
    if (!viewer || viewer.state !== 'failed' || !this.isAlbumViewerAction(e)) return
    const index = this.albumIndex.get(viewer.photo.key) ?? -1
    if (index >= 0) return this.showAlbumPhoto(index)
  },

  onStepAlbumPhoto(e: WechatMiniprogram.BaseEvent) {
    const { step, skipSource } = e.currentTarget.dataset
    if (this.isAlbumViewerAction(e) && (step === 1 || step === -1)) return this.stepAlbumPhoto(step, skipSource === true)
  },

  async stepAlbumPhoto(step: 1 | -1, skipSource = false) {
    const viewer = this.data.albumViewer
    if (!viewer || this.data.loading || this.data.loadingMore) return
    const next = () => {
      const index = this.albumIndex.get(viewer.photo.key) ?? -1
      if (index < 0) return -1
      for (let i = index + step; i >= 0 && i < this.feedAlbumPhotos.length; i += step) {
        const { id } = this.feedAlbumPhotos[i]
        if ((!skipSource || id !== viewer.photo.id) && !this.data.deletedMoments[id] && !this.data.pendingPlaceScenes[id]) return i
      }
      return -1
    }
    for (let index = next(); ; index = next()) {
      if (index >= 0) return this.showAlbumPhoto(index)
      if (step < 0 || !this.data.hasMore) return
      const skip = this.data.skip
      await this.loadMore()
      if (!this.pageVisible || this.detailNavigation || this.data.albumDayPanel || this.likeOwner !== this.currentLikeOwner() ||
          this.data.albumViewer?.attempt !== viewer.attempt || this.data.loadMoreError || this.data.skip <= skip) return
    }
  },

  onAlbumTouchStart(e: WechatMiniprogram.TouchEvent) {
    if (!this.isAlbumViewerAction(e)) return
    const touch = e.touches[0]
    this.albumTouchStart = touch && e.touches.length === 1
      ? { x: touch.clientX, y: touch.clientY, attempt: Number(e.currentTarget.dataset.attempt) }
      : null
  },

  onAlbumTouchMove(e: WechatMiniprogram.TouchEvent) {
    if (e.touches.length !== 1 && this.isAlbumViewerAction(e)) this.albumTouchStart = null
  },

  onAlbumTouchCancel(e: WechatMiniprogram.TouchEvent) {
    if (this.isAlbumViewerAction(e)) this.albumTouchStart = null
  },

  onAlbumTouchEnd(e: WechatMiniprogram.TouchEvent) {
    if (!this.isAlbumViewerAction(e)) return
    const start = this.albumTouchStart
    this.albumTouchStart = null
    const touch = e.changedTouches[0]
    if (!start || !touch || start.attempt !== Number(e.currentTarget.dataset.attempt)) return
    const dx = touch.clientX - start.x
    if (Math.abs(dx) >= 48 && Math.abs(dx) > Math.abs(touch.clientY - start.y)) return this.stepAlbumPhoto(dx < 0 ? 1 : -1)
  },

  onOpenAlbumOriginal(e: WechatMiniprogram.BaseEvent) {
    const viewer = this.data.albumViewer
    if (!viewer || !this.isAlbumViewerAction(e) ||
        !this.albumIndex.has(viewer.photo.key) || this.data.deletedMoments[viewer.photo.id] ||
        this.data.pendingPlaceScenes[viewer.photo.id]) return
    const filters = this.feedFilters()
    this.rememberAlbumReturn(viewer, filters)
    this.openMomentDetail(viewer.photo.id, filters, undefined, undefined, viewer.photo.original)
  },

  rememberAlbumReturn(viewer: AlbumViewer, filters: MomentFilters, dayPanel?: AlbumDayPanel, dayEntryId?: string) {
    const scrollTop = this.pageScrollTop
    const collection = this.collectionOverviewReturn
    const collectionKey = collection?.kind === 'tag' ? filters.tag : filters.locationKey || filters.locationName
    this.albumReturn = {
      owner: this.likeOwner, queryKey: JSON.stringify(filters), visibility: this.visibilityRevision,
      photoId: viewer.photo.id, attempt: viewer.attempt, dayPanel, dayEntryId,
      fromCollection: collection?.owner === this.likeOwner && collection.key === collectionKey,
      anchor: this.captureTimelineAnchor(undefined, viewer.photo.key).then(anchor => anchor ?? { scrollTop, candidates: [] }),
    }
  },

  cancelRecapPhoto() {
    this.recapPhotoRequest = null
    if (this.data.recapPhotoOpening) this.setData({ recapPhotoOpening: false })
  },

  onPreviewRecapPhoto(e: WechatMiniprogram.BaseEvent) {
    return this.previewRecapPhotos(e, false)
  },

  onPreviewRecapCardPhoto(e: WechatMiniprogram.BaseEvent) {
    return this.previewRecapPhotos(e, true)
  },

  async previewRecapPhotos(e: WechatMiniprogram.BaseEvent, fromCard: boolean) {
    const { monthKey, recapRevision, photoBinding } = e.currentTarget.dataset
    if (!this.isCurrentRecapControl(monthKey, recapRevision) || this.recapPhotoRequest || this.detailNavigation || !photoBinding) return
    const cardPhoto = () => this.data.recapMemories.find(memory =>
      memory.photoBinding === photoBinding && !this.data.deletedMoments[memory.id])?.photoFileIDs[0]
    const target = fromCard ? cardPhoto() : undefined
    const isCurrentStart = () => fromCard ? Boolean(target) && target === cardPhoto() : photoBinding === this.data.recapPhotoStart
    if (!isCurrentStart()) return
    const session = getSession()
    if (session?.status !== 'ready' || !session.coupleId) return
    const scope = captureCoupleWriteSession()
    const request = Symbol()
    this.recapPhotoRequest = request
    const isCurrent = () => this.recapPhotoRequest === request && Boolean(scope.getCurrent()) &&
      this.isCurrentRecapControl(monthKey, recapRevision) && !this.detailNavigation && isCurrentStart()
    const release = () => {
      if (this.recapPhotoRequest === request) this.cancelRecapPhoto()
    }
    const originals = this.recapPhotoAlbum().filter(src => src.startsWith('cloud://'))
    let signed: Record<string, string> = {}
    if (originals.length) {
      signed = Object.fromEntries(originals.map(src => [src, peekCachedUrl(src)]))
      const missing = originals.filter(src => !signed[src])
      if (missing.length) {
        this.setData({ recapPhotoOpening: true })
        try {
          Object.assign(signed, await resolveCloudUrls(missing))
        } catch {
          // Already available originals can still be opened after a partial failure.
        }
      }
    }
    if (!isCurrent()) return release()
    // Recheck the visible album: a refresh may have removed other originals while URLs were resolving.
    const album = this.recapPhotoAlbum().map(fileID => ({ fileID, url: fileID.startsWith('cloud://') ? signed[fileID] : fileID }))
    const start = target ? album.find(photo => photo.fileID === target) : album.find(photo => photo.url)
    const fail = (result?: WechatMiniprogram.GeneralCallbackResult) => {
      if (isCurrent() && !/\bcancel\b/i.test(result?.errMsg ?? '')) {
        if (start?.url && start.fileID.startsWith('cloud://') && peekCachedUrl(start.fileID) === start.url) {
          invalidateCachedUrl(start.fileID)
        }
        wx.showToast({ title: fromCard ? '照片未打开，可重试或看原文' : '照片未能打开，请再点一次', icon: 'none' })
      }
      release()
    }
    if (!start?.url) return fail()
    const urls = [...new Set(album.map(photo => photo.url).filter(Boolean))]
    const recapPhotoPartial = album.filter(photo => !photo.url).length
    if (recapPhotoPartial !== this.data.recapPhotoPartial) this.setData({ recapPhotoPartial })
    try {
      wx.previewImage({ current: start.url, urls, success: release, fail, complete: result => {
        if (result?.errMsg === 'previewImage:ok') release()
        else fail(result)
      } })
    } catch {
      fail()
    }
  },

  cancelRecapDayRead() {
    const panel = this.data.recapDayPanel
    if (panel?.state === 'loading') {
      this.setData({ recapDayPanel: panel.entries.length ? { ...panel, state: 'failed' } : null })
    }
  },

  currentRecapDay(e: WechatMiniprogram.BaseEvent, pairing = false): string {
    const { date, monthKey, recapRevision } = e.currentTarget.dataset
    if (this.composeNavigation || !this.isCurrentRecapControl(monthKey, recapRevision) || typeof date !== 'string' ||
        !/^\d{4}-\d{2}-\d{2}$/.test(date) || date.slice(0, 7) !== monthKey) return ''
    const parsed = new Date(`${date}T00:00:00Z`)
    if (!Number.isFinite(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== date) return ''
    const stats = this.data.recapStats
    const days = pairing ? stats?.sameDay : stats?.recordedDays ?? stats?.sameDay
    return days?.some(day => day.date === date) ? date : ''
  },

  onToggleRecapDay(e: WechatMiniprogram.BaseEvent) {
    const date = this.currentRecapDay(e)
    const { recapDayPanel, recapDayToggleRevision } = this.data
    if (!date || this.detailNavigation || e.currentTarget.dataset.toggleRevision !== recapDayToggleRevision) return
    const nextRevision = recapDayToggleRevision + 1
    if (recapDayPanel?.date === date) {
      this.setData({ recapDayPanel: null, recapDayToggleRevision: nextRevision })
      return
    }
    this.setData({ recapDayToggleRevision: nextRevision })
    return this.readRecapDay(date)
  },

  onStepRecapDay(e: WechatMiniprogram.BaseEvent) {
    const date = this.currentRecapDay(e)
    const { monthKey, recapRevision, fromDate, attempt, toggleRevision } = e.currentTarget.dataset
    const { recapStats, recapDayPanel: panel, recapDayToggleRevision } = this.data
    if (!date || this.detailNavigation || !panel || panel.date !== fromDate || panel.attempt !== attempt ||
        (panel.state !== 'ready' && !panel.continuation) || toggleRevision !== recapDayToggleRevision) return
    const days = recapStats?.recordedDays
    if (!days) return
    const index = days.findIndex(day => day.date === fromDate)
    if (index < 0 || (days[index + 1]?.date !== date && days[index - 1]?.date !== date)) return

    const scrollRevision = ++this.scrollRestoreRevision // Retire a pending restoration to the source day.
    const reading = this.readRecapDay(date)
    const targetAttempt = this.data.recapDayPanel?.attempt
    const nextRevision = recapDayToggleRevision + 1
    this.setData({ recapDayToggleRevision: nextRevision })
    this.scrollRecapIndex(`recap-day-${date}`, () => {
      const target = this.data.recapDayPanel
      return target?.date === date && target.attempt === targetAttempt && this.data.recapDayToggleRevision === nextRevision &&
        !this.composeNavigation && !this.detailNavigation && this.isCurrentRecapControl(monthKey, recapRevision)
    }, scrollRevision)
    return reading
  },

  onOpenRecapDayTimeline(e: WechatMiniprogram.BaseEvent) {
    const date = this.currentRecapDay(e)
    const panel = this.data.recapDayPanel
    if (!date || this.detailNavigation || panel?.date !== date || !panel.entries.length ||
        (panel.state !== 'ready' && !panel.continuation) || panel.attempt !== e.currentTarget.dataset.attempt) return
    // Leaving retires the in-flight read. Keep its last confirmed cursor for an explicit resume.
    this.onOpenRecap(undefined, { dayPanel: panel.state === 'loading' ? { ...panel, state: 'paused' } : panel })
  },

  onComposeRecapDay(e: WechatMiniprogram.BaseEvent) {
    const date = this.currentRecapDay(e)
    const { monthKey, attempt } = e.currentTarget.dataset
    const panel = this.data.recapDayPanel
    if (!date || this.composeNavigation || this.detailNavigation || panel?.date !== date ||
        panel.attempt !== attempt || panel.state !== 'ready') return
    this.openRecapDateCompose(date, () => this.isCurrentRecapMonth(monthKey) && this.data.recapDayPanel === panel, () => {
      const returnToDay = { date, owner: this.likeOwner, visibility: this.visibilityRevision, scrollTop: this.pageScrollTop }
      this.recapDayReturn = returnToDay
      return () => {
        if (this.recapDayReturn === returnToDay) this.recapDayReturn = null
      }
    })
  },

  openRecapDateCompose(date: string, isCurrentSource: () => boolean, rememberReturn: () => () => void, origin = '') {
    const session = captureCoupleWriteSession()
    const visibility = this.visibilityRevision
    const isCurrent = () => {
      const current = session.getCurrent()
      return !this.unloaded && !!current && isCurrentSource() &&
        date >= (current.couple?.startDate ?? '1970-01-01') && date <= todayKey() &&
        this.visibilityRevision === visibility + Number(!this.pageVisible)
    }
    if (!isCurrent()) {
      wx.showToast({ title: '该日不在可补记范围内', icon: 'none' })
      return
    }
    const clearReturn = rememberReturn()
    const handoff = prepareAnniversaryDateDraft({ date, fromRecap: true, isCurrent })
    this.cancelComposeHandoff = handoff.cancel
    this.openCompose(`/pages/compose/compose?anniversaryDateDraft=${handoff.token}&fromRecapDay=1${origin}`, () => {
      handoff.cancel()
      clearReturn()
    })
  },

  onRetryRecapDay(e: WechatMiniprogram.BaseEvent) {
    const panel = this.data.recapDayPanel
    if (!panel || (panel.state !== 'failed' && panel.state !== 'paused') || e.currentTarget.dataset.attempt !== panel.attempt ||
        this.currentRecapDay(e) !== panel.date || this.detailNavigation) return
    return this.readRecapDay(panel.date, panel.entries, panel.continuation)
  },

  async readRecapDay(date: string, retained: RecapDayEntry[] = [], resume?: RecapDayPanel['continuation'],
    albumAttempt?: number, onFirstResult?: () => void) {
    const dayField = albumAttempt === undefined ? 'recapDayPanel' : 'albumDayPanel'
    const { recapControlRevision: revision, myRole } = this.data
    const [year, month] = date.split('-').map(Number)
    const key = recapMonthKey(year, month)
    const isCurrentSource = () => {
      if (albumAttempt === undefined) return this.isCurrentRecapControl(key, revision)
      const viewer = this.data.albumViewer
      return viewer && this.isCurrentAlbumViewer(albumAttempt) && this.albumDayDate(viewer.photo) === date
    }
    const scope = captureCoupleWriteSession()
    if (!scope.getCurrent() || !isCurrentSource()) return
    const attempt = ++this.recapDayAttempt
    const setPanel = (panel: RecapDayPanel) => {
      if (albumAttempt === undefined) this.setData({ recapDayPanel: panel })
      else this.setAlbumDayPanel(panel)
      if (panel.state !== 'loading' || panel.continuation) {
        onFirstResult?.()
        onFirstResult = undefined
      }
    }
    setPanel({ date, attempt, state: 'loading', entries: retained, ...(resume ? { continuation: resume } : {}) })
    const current = () => this.data[dayField]?.attempt === attempt && this.data[dayField]?.state === 'loading' &&
      scope.getCurrent() && isCurrentSource()
    const entries = new Map((resume ? retained : []).map(entry => [entry.id, entry]))
    let continuation = resume
    let restarted = false
    try {
      for (;;) {
        const { cursor, version } = continuation ?? {}
        const page = await listMomentsPage({ year, month, dayMemoryDate: date, dayMemoryCursor: cursor,
          dayMemoryIncludeVoice: true, expectedTimelineVersion: version, fresh: true })
        if (!current()) return
        if (page.matchedDate !== date) throw new Error('同日回忆日期无效')
        if (page.timelineChanged || (cursor && page.timelineVersion !== version)) {
          entries.clear()
          setPanel({ date, attempt, state: 'loading', entries: [] })
          if (!cursor || restarted) throw new Error('同日回忆正在更新')
          restarted = true
          continuation = undefined
          continue
        }
        const next = page.hasMore ? page.nextCursor : undefined
        const nextVersion = page.timelineVersion
        if (page.hasMore && (typeof nextVersion !== 'number' || !Number.isInteger(nextVersion) || !next ||
            next.momentDate !== date || !next.id || !Number.isFinite(next.createdAt) ||
            (cursor && (cursor.createdAt < next.createdAt || (cursor.createdAt === next.createdAt && cursor.id <= next.id))))) {
          throw new Error('同日回忆分页位置无效')
        }
        for (const item of page.items) {
          if (!item.id || item.momentDate !== date || item.kind === 'system' || this.data.deletedMoments[item.id]) continue
          const authorRole = item.authorRole
          const author = historyAuthor(authorRole, myRole, this.data.authorNames)
          const mediaKinds = ALBUM_DAY_MEDIA.filter(kind => item[ALBUM_DAY_MEDIA_FLAGS[kind]])
          entries.set(item.id, { id: item.id, content: item.content, author, authorRole, media: mediaKinds.join(' · '), mediaKinds })
        }
        const confirmed = [...entries.values()].filter(entry => !this.data.deletedMoments[entry.id])
        if (!next || typeof nextVersion !== 'number') {
          setPanel({ date, attempt, state: 'ready', version: nextVersion, entries: confirmed })
          return
        }
        continuation = { cursor: next, version: nextVersion }
        setPanel({ date, attempt, state: 'loading', entries: confirmed, continuation })
      }
    } catch {
      const panel = this.data[dayField]
      if (panel && current()) setPanel({ ...panel, state: 'failed' })
    }
  },

  onOpenRecapDayEntry(e: WechatMiniprogram.BaseEvent) {
    const panel = this.data.recapDayPanel
    const { id, attempt } = e.currentTarget.dataset
    if (!panel || (panel.state !== 'ready' && !panel.continuation) ||
        panel.attempt !== attempt || this.currentRecapDay(e) !== panel.date) return
    const ids = panel.entries.filter(entry => !this.data.deletedMoments[entry.id]).map(entry => entry.id)
    if (ids.includes(id)) this.openMomentDetail(id, { year: this.data.recapYear, month: this.data.recapMonth }, undefined,
      { owner: this.likeOwner, date: panel.date, ids })
  },

  onTapRecapSameDay(e: WechatMiniprogram.BaseEvent) {
    const { id } = e.currentTarget.dataset
    const date = this.currentRecapDay(e, true)
    if (!date) return
    const { recapStats, recapYear, recapMonth, recapDayPanel } = this.data
    const summary = recapStats?.sameDay.find(day => day.date === date && (day.a.id === id || day.b.id === id))
    if (!summary) return
    const candidates = recapDayPanel?.date === date && recapDayPanel.state === 'ready'
      ? recapDayPanel.entries : [summary.a, summary.b]
    const ids = candidates.filter(entry => !this.data.deletedMoments[entry.id]).map(entry => entry.id)
    if (ids.includes(id)) this.openMomentDetail(id, { year: recapYear, month: recapMonth }, undefined,
      { owner: this.likeOwner, date, ids })
  },

  onTapScene(e: WechatMiniprogram.BaseEvent) {
    const { id, detailScope, monthKey, recapRevision, feedSceneRevision } = e.currentTarget.dataset as {
      id: string; detailScope?: string; monthKey?: string; recapRevision?: number; feedSceneRevision?: number
    }
    if (detailScope === 'onThisDay') {
      const source = this.onThisDaySource
      if (!source?.owner || source.owner !== this.currentLikeOwner() || source.date !== todayKey() ||
          this.data.bootState === 'redirecting' || this.data.viewMode !== 'timeline' ||
          this.data.hasActiveFilters || this.data.filterTag || this.data.searchActive) return
      const tickets = this.data.onThisDay
      if (tickets.some(ticket => ticket.id === id)) {
        this.openMomentDetail(id, {}, { owner: source.owner, date: source.date, tickets })
      }
      return
    }
    if (detailScope === 'recap') {
      const { recapYear, recapMonth } = this.data
      if (!this.isCurrentRecapControl(monthKey, recapRevision) || !this.data.recapMemories.some(memory => memory.id === id)) return
      this.openMomentDetail(id, { year: recapYear, month: recapMonth })
      return
    }
    if (!this.pageVisible || this.data.viewMode !== 'timeline') return
    const filters = this.feedFilters()
    // Template taps carry their render revision. Direct unfiltered opens can omit it.
    const directUnfiltered = feedSceneRevision === undefined && !Object.values(filters).some(Boolean)
    if (feedSceneRevision !== this.data.feedActionRevision && !directUnfiltered) return
    const pending = this.data.pendingPlaceScenes[id]
    const moment = this.rawMoments.find(item => item.id === id)
    if (pending === true || pending === 'deleted' || !moment) return
    if (moment.capsuleLocked && capsuleCountdown(moment, todayKey()) !== 0) {
      lightHaptic()
      const date = moment.unlockDate?.replace(/-/g, '.')
      wx.showToast({ title: date ? `这封信将在 ${date} 拆封` : '这封信还未到拆封日', icon: 'none' })
      return
    }
    this.openMomentDetail(id, filters)
  },

  openMomentDetail(id: string, filters: MomentFilters, onThisDay?: { owner: string; date: string; tickets: OnThisDayTicket[] },
    recapDay?: RecapDayContext, albumPhoto?: string) {
    if (!id || this.detailNavigation || this.data.deletedMoments[id] === true) return
    if (this.data.viewMode === 'recap') this.cancelRecapPhoto()
    this.cancelRecapDayRead()
    const navigation = Symbol()
    this.detailNavigation = navigation
    const visibility = this.visibilityRevision
    const session = getSession()
    const navigationSession = session?.status === 'ready' && session.coupleId ? captureCoupleWriteSession() : null
    const isSessionCurrent = () => !navigationSession || Boolean(navigationSession.getCurrent())
    const scope = JSON.stringify(filters)
    const owner = this.likeOwner
    const scrollTop = this.pageScrollTop
    const dayReturn = recapDay && this.data.recapDayPanel?.date === recapDay.date
      ? { owner, date: recapDay.date, visibility, scrollTop } : null
    if (dayReturn) this.recapDayReturn = dayReturn
    const fromRecapMedia = this.data.viewMode === 'timeline' && Boolean(filters.mediaFilter &&
      this.recapReturnForMonth(filters.year, filters.month))
    const preferredCardId = filters.authorFilter || filters.keyword ? id : undefined
    const detailSearch = !this.data.albumViewer && this.data.viewMode === 'timeline' && scope !== '{}' && scope === this.loadedQueryKey ? {
      owner, queryKey: scope, visibility, recapMedia: fromRecapMedia, keywordSearch: Boolean(filters.keyword),
      preferredCardId, timelineVersion: this.timelineVersion,
      anchor: this.captureTimelineAnchor(fromRecapMedia ? id : preferredCardId).then(anchor => anchor ?? { scrollTop, candidates: [] }),
    } : null
    if (detailSearch) this.detailSearchReturn = detailSearch
    let opened = false
    const fail = () => {
      if (opened || this.detailNavigation !== navigation) return
      this.detailNavigation = null
      this.albumReturn = null
      if (this.recapDayReturn === dayReturn) this.recapDayReturn = null
      if (detailSearch && this.detailSearchReturn === detailSearch) this.detailSearchReturn = null
      if (this.visibilityRevision === visibility && isSessionCurrent()) {
        wx.showToast({ title: '未能打开这条回忆，请重试', icon: 'none' })
      }
    }
    const placeTimeline = this.data.viewMode === 'timeline' && Boolean(filters.locationKey || filters.locationName)
    const origin = recapDay ? '&fromRecapDay=1' : detailSearch?.keywordSearch ? '&fromFilteredTimeline=1' :
      fromRecapMedia ? '&fromRecapMedia=1' : ''
    const query = onThisDay ? '&fromOnThisDay=1' : `${origin}${scope === '{}' ? '' : `&filters=${encodeURIComponent(scope)}`}`
    let channel: WechatMiniprogram.EventChannel | undefined
    const hasPlaceScene = (momentId: string) => placeTimeline && channel && isSessionCurrent() &&
      this.likeOwner === owner && this.currentLikeOwner() === owner &&
      this.data.viewMode === 'timeline' && scope === JSON.stringify(this.feedFilters()) &&
      this.rawMoments.some(item => item.id === momentId)
    const setPlaceScenePending = (momentId: string, state?: true | 'deleted') => {
      const previous = this.data.pendingPlaceScenes[momentId]
      if (previous === state || previous === 'deleted') return
      const pendingPlaceScenes = { ...this.data.pendingPlaceScenes }
      if (state) pendingPlaceScenes[momentId] = state
      else delete pendingPlaceScenes[momentId]
      this.setData({ pendingPlaceScenes })
    }
    const options: WechatMiniprogram.NavigateToOption = {
      url: `/pages/moment-detail/moment-detail?id=${encodeURIComponent(id)}${query}${albumPhoto ? '&fromAlbumPhoto=1' : ''}`,
      success: ({ eventChannel }) => {
        if (this.detailNavigation !== navigation || !isSessionCurrent() || this.currentLikeOwner() !== owner) return
        opened = true
        channel = eventChannel
        if (this.likeOwner === owner) this.detailChannel = channel
        if (albumPhoto) channel?.emit('albumOriginalPhoto', id, albumPhoto, isSessionCurrent)
        if (onThisDay) {
          const { owner, date, tickets } = onThisDay
          channel?.emit('onThisDayContext', { owner, date, ids: tickets.map(ticket => ticket.id) })
        } else if (recapDay) {
          channel?.emit('recapDayMemoryContext', recapDay)
        }
      },
      fail,
      complete: result => {
        if (result?.errMsg === 'navigateTo:ok') opened = true
        else fail()
      },
      events: {
        momentLikeChanged: (momentId: string, likedByMe: boolean, likeCount: number) => {
          if (this.likeOwner === owner && this.currentLikeOwner() === owner) this.confirmSceneLike(momentId, likedByMe, likeCount)
        },
        momentLikeUnconfirmed: (momentId: string) => {
          if (this.likeOwner === owner && this.currentLikeOwner() === owner) this.markSceneLikeUnconfirmed(momentId)
        },
        placeMembershipChanged: (before: string, after: string, momentId: string, names?: { before: string; after: string }) => {
          const place = filters.locationKey || filters.locationName
          const wasAtPlace = (filters.locationKey ? before : names?.before) === place
          const isAtPlace = (filters.locationKey ? after : names?.after) === place
          if (wasAtPlace === isAtPlace || this.detailChannel !== channel || !hasPlaceScene(momentId)) return
          setPlaceScenePending(momentId, isAtPlace ? undefined : true)
        },
        placeMembershipObserved: (momentId: string, key: string, name: string) => {
          if (this.detailChannel !== channel || !hasPlaceScene(momentId)) return
          const isAtPlace = filters.locationKey ? key === filters.locationKey : name === filters.locationName
          if (!isAtPlace) setPlaceScenePending(momentId, true)
        },
        momentDeleted: (momentId: string) => {
          // Deletion is independent of the navigation lock, which is released on return.
          if (!momentId || !channel || this.unloaded || !isSessionCurrent() ||
              this.likeOwner !== owner || this.currentLikeOwner() !== owner || this.data.deletedMoments[momentId] === true) return
          const { viewMode, loading } = this.data
          const inTimeline = viewMode === 'timeline' && this.rawMoments.some(item => item.id === momentId)
          // Measure before the deleted row's status message can change the layout.
          const anchor = this.pageVisible && inTimeline && this.collectionOverviewReturn?.owner === owner
            ? this.captureTimelineAnchor() : undefined
          const panel = this.data.recapDayPanel
          this.setData({
            deletedMoments: { ...this.data.deletedMoments, [momentId]: true },
            ...(panel?.entries.some(entry => entry.id === momentId)
              ? { recapDayPanel: { ...panel, entries: panel.entries.filter(entry => entry.id !== momentId) } } : {}),
          })
          const historyTicket = onThisDay?.tickets.find(ticket => ticket.id === momentId)
          const visibleTicket = this.data.onThisDay.find(ticket => ticket.id === momentId)
          if (visibleTicket && this.onThisDaySource) {
            const { owner, date } = this.onThisDaySource
            // The remaining cards still belong to this day, but their pagination snapshot expired.
            this.onThisDaySource = { owner, date, invalidated: true }
            this.onThisDayRequest = null
            this.onThisDayFailure = null
            this.setAlbumHeaderData({ onThisDay: this.data.onThisDay.filter(ticket => ticket.id !== momentId),
              onThisDayHasMore: false, onThisDayLoadingMore: false, onThisDayError: false, onThisDayRetrying: false })
          }
          const ticket = historyTicket ?? visibleTicket
          const refreshRecap = this.removeDeletedRecapMemory(momentId, ticket ? {
            year: Number(ticket.year), month: Number(ticket.md.slice(0, 2)),
          } : filters)
          this.collectionsLoaded = false
          this.collectionsReads = new Map()
          const refreshTimeline = inTimeline || viewMode === 'timeline' && loading
          if (viewMode === 'map') this.mapDeletionNeedsRead = true
          if (refreshTimeline) setPlaceScenePending(momentId, 'deleted')
          if (!this.pageVisible) return
          if (refreshRecap || refreshTimeline || viewMode === 'map') {
            void this.loadPage(false, undefined, anchor)
          } else if (viewMode === 'collections' || visibleTicket && this.canShowOnThisDay()) {
            // Let the cloud write finish releasing shared reads before starting the new snapshot.
            void Promise.resolve().then(() => {
              if (!this.pageVisible || this.data.viewMode !== viewMode || !isSessionCurrent() ||
                  this.currentLikeOwner() !== owner) return
              if (viewMode === 'collections') void this.loadCollections()
              else this.refreshOnThisDay()
            })
          }
        },
        momentDetailClosed: () => {
          if (this.detailNavigation === navigation) this.detailNavigation = null
          if (this.detailChannel === channel) this.detailChannel = null
        },
      },
    }
    try {
      wx.navigateTo(options)
    } catch {
      fail()
    }
  },

  onPreviewError(e: WechatMiniprogram.BaseEvent) {
    if (this.unloaded) return
    const { surface, id, src, year, month, coverAttempt } = e.currentTarget.dataset
    if (typeof src !== 'string' || !src) return
    if (surface === 'recap' || surface === 'recapAlbum') {
      const key = recapMonthKey(Number(year), Number(month))
      let attempt = Number(coverAttempt)
      if (surface === 'recapAlbum') {
        const cover = this.data.recapAlbumCovers[key]
        if (cover?.imageAttempt !== attempt || cover.memory?.coverUrl !== src) return
        attempt = cover.memory.coverAttempt
      }
      this.onRecapPreviewError(key, attempt, src)
      return
    }
    if (surface === 'onThisDay') {
      const field = 'onThisDay'
      const index = this.data[field].findIndex(scene => scene.id === id)
      const scene = this.data[field][index]
      // An error for an older cover must not remove the current cover.
      if (scene?.coverUrl !== src) return
      this.setData({ [`${field}[${index}]`]: {
        ...scene, coverUrl: '', hasVideoCover: false, showPhotoPlaceholder: scene.hasPhotos,
      } })
      return
    }
    const index = this.data.rows.findIndex(row => row.type === 'moment' && row.scene.id === id)
    const row = this.data.rows[index]
    if (row?.type !== 'moment') return
    const scene = withoutFailedPreview(row.scene, src)
    if (scene !== row.scene) this.setData({ [`rows[${index}].scene`]: scene })
  },

  withoutFailedRecapPreviews(key: string, scene: RecapMemory): RecapMemory {
    const failed = this.failedRecapPreviews.get(key)
    if (!failed) return scene
    const visible = scene.previewImages.reduce<SceneVO>((current, url) =>
      failed.has(recapPreviewFailureKey(scene, url)) ? withoutFailedPreview(current, url) : current, scene)
    if (visible === scene) return scene
    return { ...scene, ...visible,
      coverAttempt: visible.coverUrl === scene.coverUrl ? scene.coverAttempt : ++this.recapCoverAttempt }
  },

  onRecapPreviewError(key: string, coverAttempt: number, src: string) {
    const matchesCover = (scene: RecapMemory) => scene.coverAttempt === coverAttempt && scene.coverUrl === src
    const isVisible = this.data.viewMode === 'recap' && key === recapMonthKey(this.data.recapYear, this.data.recapMonth)
    const visible = isVisible ? this.data.recapMemories.find(matchesCover) : undefined
    const cached = this.recapCache[key]
    const cachedCoverFailed = cached?.recapMemories.find(matchesCover)
    const memory = visible ?? cachedCoverFailed
    if (!memory) return
    const failed = this.failedRecapPreviews.get(key) ?? new Set<string>()
    const preview = recapPreviewFailureKey(memory, src)
    failed.delete(preview)
    failed.add(preview)
    if (failed.size > RECAP_FAILED_PREVIEW_LIMIT) failed.delete(failed.values().next().value!)
    this.failedRecapPreviews.set(key, failed)
    const { recapMemories } = this.data
    const removeFailed = (memories: RecapMemory[]) => memories.map(scene => this.withoutFailedRecapPreviews(key, scene))
    const updatedVisible = visible ? removeFailed(recapMemories) : undefined
    if (cached && cachedCoverFailed) {
      this.recapCache[key] = {
        ...cached, expiresAt: 0,
        recapMemories: (cached.recapMemories === recapMemories ? updatedVisible : undefined) ?? removeFailed(cached.recapMemories),
      }
    }
    if (updatedVisible) this.setData(this.recapMemoryData(updatedVisible))
    if (!cached && !this.recapRequests[key]) this.failedRecapPreviews.delete(key)
    if (this.data.viewMode === 'recap') this.syncRecapAlbumCovers()
  },

  async renewVisibleTimelinePreviews(ids: string[], current: () => boolean) {
    const previews = this.rawMoments.filter(item => ids.includes(item.id)).flatMap(item => {
      const files = item.images?.length ? item.images : item.livePhotos?.some(photo => photo.cover)
        ? item.livePhotos.map(photo => photo.cover) : [item.videoCover ?? '']
      const sources = files.slice(0, 9).filter(Boolean)
      const urls = item.previewImages ?? []
      // The cloud can omit failed previews. Only renew URLs with a known source.
      if (urls.length !== sources.length) return []
      const filesByUrl = new Map(urls.flatMap((url, index) => {
        const file = sources[index]
        return file.startsWith('cloud://') && !item.previewOriginals?.[url] ? [[url, file] as const] : []
      }))
      return filesByUrl.size ? [{ item, filesByUrl }] : []
    })
    const files = [...new Set(previews.flatMap(({ filesByUrl }) => [...filesByUrl.values()]))]
    if (!files.length) return
    for (const file of files) invalidateCachedUrl(file)
    const signed = await resolveCloudUrls(files)
    if (!current()) return
    for (const { item, filesByUrl } of previews) {
      const index = this.data.rows.findIndex(row => row.type === 'moment' && row.key === item.id)
      const row = this.data.rows[index]
      if (row?.type !== 'moment') continue
      const renew = (url: string) => signed[filesByUrl.get(url) ?? ''] || url
      const previewImages = row.scene.previewImages.map(renew)
      if (previewImages.every((url, position) => url === row.scene.previewImages[position])) continue
      const rawIndex = this.rawMoments.findIndex(moment => moment.id === item.id)
      const raw = this.rawMoments[rawIndex]
      if (raw) {
        this.rawMoments[rawIndex] = {
          ...raw, previewImages: raw.previewImages?.map(renew), coverUrl: renew(raw.coverUrl ?? ''),
        }
      }
      this.setData({
        [`rows[${index}].scene.previewImages`]: previewImages,
        [`rows[${index}].scene.coverUrl`]: renew(row.scene.coverUrl),
      })
    }
  },

  async refreshVisibleInteractions(revision: number, visibility: number, owner: string, likeRevision: number, renewPreviews = false) {
    const current = () => !!owner && owner === this.likeOwner && owner === this.currentLikeOwner() &&
      revision === this.feedRevision && visibility === this.visibilityRevision && this.data.viewMode === 'timeline' &&
      !(this.data.photoAlbumMode && this.data.mediaFilter === 'image')
    if (!current()) return
    try {
      const height = wx.getWindowInfo?.().windowHeight ?? wx.getSystemInfoSync?.().windowHeight
      if (!height || !current()) return
      const layout = await this.measureTimeline()
      if (!current() || !layout) return
      const loaded = new Set(this.rawMoments.filter(item => item.kind !== 'system').map(item => item.id))
      const ids = [...new Set(layout.cards.filter(card => card.bottom > 0 && card.top < height)
        .map(card => card.dataset?.id as string).filter(id => loaded.has(id)))].slice(0, PAGE_SIZE)
      if (!ids.length) return
      const [interactions] = await Promise.all([
        getMomentInteractions(ids),
        renewPreviews ? this.renewVisibleTimelinePreviews(ids, current).catch(() => {}) : undefined,
      ])
      if (!current()) return
      for (const item of interactions) {
        const { id, likedByMe, likeCount } = item
        if (!ids.includes(id)) continue
        const confirmed = this.confirmedLikes.get(id)
        if (!item.likesUnknown && typeof likedByMe === 'boolean' && typeof likeCount === 'number' &&
            (!confirmed || confirmed.revision <= likeRevision) && !this.likePending.has(id) && !this.likeReads.has(id) &&
            (this.unconfirmedLikes.get(id) ?? 0) <= likeRevision) {
          this.confirmSceneLike(id, likedByMe, likeCount, true)
          this.detailChannel?.emit('timelineLikeChanged', id, likedByMe, likeCount)
        }
        if (typeof item.commentCount !== 'number') continue
        this.rememberCommentCount(id, item.commentCount)
        const index = this.rawMoments.findIndex(moment => moment.id === id)
        if (index >= 0) this.rawMoments[index] = { ...this.rawMoments[index], commentCount: item.commentCount }
        const rowIndex = this.data.rows.findIndex(row => row.type === 'moment' && row.key === id)
        const row = this.data.rows[rowIndex]
        if (row?.type === 'moment' && row.scene.commentCount !== item.commentCount) {
          this.setData({ [`rows[${rowIndex}].scene.commentCount`]: item.commentCount })
        }
      }
    } catch {
      // The visible timeline still holds the last successful snapshot.
    }
  },

  trimTimelineLikes() {
    // An active feed read may still need a newer confirmation for an off-screen item.
    if (this.data.loading || this.data.loadingMore || this.confirmedLikes.size <= TIMELINE_LIKE_HISTORY_LIMIT) return
    const loaded = this.loadedMomentIds
    let historyCount = 0
    for (const id of this.confirmedLikes.keys()) {
      if (!loaded.has(id) && !this.likePending.has(id) && !this.likeReads.has(id)) historyCount++
    }
    for (const id of this.confirmedLikes.keys()) {
      if (historyCount <= TIMELINE_LIKE_HISTORY_LIMIT) break
      if (loaded.has(id) || this.likePending.has(id) || this.likeReads.has(id)) continue
      this.confirmedLikes.delete(id)
      historyCount--
    }
  },

  rememberCommentCount(id: string, count: number) {
    this.knownCommentCounts.delete(id)
    this.knownCommentCounts.set(id, count)
    if (this.knownCommentCounts.size > TIMELINE_LIKE_HISTORY_LIMIT) {
      this.knownCommentCounts.delete(this.knownCommentCounts.keys().next().value!)
    }
  },

  reconcileFeedInteractions(items: Moment[], readRevision: number, preserveCommentCounts: boolean): Moment[] {
    const counts = new Map(preserveCommentCounts ? this.rawMoments.map(item => [item.id, item.commentCount]) : [])
    return items.map(raw => {
      const previousCount = counts.get(raw.id) ?? this.knownCommentCounts.get(raw.id)
      const item = raw.commentCount === null && typeof previousCount === 'number' ? { ...raw, commentCount: previousCount } : raw
      if (typeof item.commentCount === 'number') this.rememberCommentCount(item.id, item.commentCount)
      const confirmed = this.confirmedLikes.get(item.id)
      const interaction = this.likePending.get(item.id) ?? this.likeReads.get(item.id)
      const { likedByMe, likeCount } = item
      // A feed started before this interaction can carry an older like count.
      const known = !item.likesUnknown && (!interaction || interaction.revision <= readRevision)
        && typeof likedByMe === 'boolean' && typeof likeCount === 'number'
      const uncertain = this.unconfirmedLikes.get(item.id)
      if (uncertain !== undefined && (!known || uncertain > readRevision)) return { ...item, likesUnknown: true }
      this.unconfirmedLikes.delete(item.id)
      this.confirmedLikes.delete(item.id)
      if (confirmed && (!known || confirmed.revision > readRevision)) {
        this.confirmedLikes.set(item.id, confirmed)
        return { ...item, likesUnknown: false, likedByMe: confirmed.likedByMe, likeCount: confirmed.likeCount }
      }
      if (!known) return { ...item, likesUnknown: true, likedByMe: undefined, likeCount: undefined }
      this.confirmedLikes.set(item.id, { likedByMe, likeCount, revision: readRevision })
      return item
    })
  },

  decorateTimelineRows(rows: TimelineRow[], items: Moment[], keyword: string, offset = 0): LikeTimelineRow[] {
    let position = offset
    const day = todayKey()
    const momentsById = new Map(items.map(item => [item.id, item]))
    const pattern = keyword ? new RegExp(keyword.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i') : undefined
    return rows.map(row => {
      if (row.type !== 'moment') return row
      const moment = momentsById.get(row.key)
      const likesUnknown = Boolean(moment?.likesUnknown)
      const likeBusy = this.likePending.has(row.key) || (likesUnknown && this.likeReads.has(row.key))
      const scene = row.scene
      const filmstripCount = scene?.layout === 'reel' ? Math.max(
        moment?.images?.length || moment?.livePhotos?.length || 0,
        scene.previewImages.length + scene.previewOverflow,
      ) : undefined
      const content = typeof scene?.content === 'string' ? scene.content : undefined
      const searchMatch = content === undefined ? undefined : searchMatchPreview(content, pattern)
      const caption = content?.trim() ?? ''
      const editorialFeatured = scene?.layout === 'cinema' && Boolean(scene.coverUrl) && !scene.hasVideoCover &&
        (!searchMatch || searchMatch.inline) && caption.length > 0 && Array.from(caption).length <= 36 &&
        caption.split(/\r\n|[\r\n\u2028\u2029]/).length <= 2
      const mood = SCENE_MOODS[moment?.mood ?? '']
      const capsuleLocked = moment?.capsuleLocked === true
      const capsuleUnlocked = !capsuleLocked && moment?.capsuleUnlocked === true
      const voiceOnly = !capsuleLocked && scene?.hasVoice && !scene.hasPhotos && !scene.hasVideo && !scene.hasLive
      const decorated = capsuleLocked || capsuleUnlocked || mood || voiceOnly
      if (!decorated && !keyword && !likesUnknown && !likeBusy && !editorialFeatured && filmstripCount === undefined) return row
      return {
        ...row,
        ...(decorated ? { scene: { ...scene, capsuleLocked, capsuleUnlocked, voiceOnly,
          ...(mood ? { moodLabel: mood.label, moodIcon: mood.icon } : {}),
          ...(capsuleLocked && moment ? { capsuleDaysLeft: capsuleCountdown(moment, day), unlockDate: moment.unlockDate?.replace(/-/g, '.') ?? '' } : {}),
          ...(voiceOnly ? { voiceExcerpt: Array.from(caption).slice(0, 88).join('') + (Array.from(caption).length > 88 ? '…' : '') } : {}),
        } } : {}),
        ...(filmstripCount !== undefined ? { filmstripCount } : {}),
        ...(editorialFeatured && !capsuleLocked && !voiceOnly ? { editorialFeatured: true } : {}),
        ...(likesUnknown || likeBusy ? { likesUnknown, likeBusy, likeUnconfirmed: this.unconfirmedLikes.has(row.key) } : {}),
        ...(searchMatch ? { searchMatch } : {}),
        ...(keyword ? { searchPosition: ++position } : {}),
      }
    })
  },

  withPendingLike(item: Moment): Moment {
    const desired = this.likePending.get(item.id)?.desired
    if (desired === undefined || desired === Boolean(item.likedByMe)) return item
    return { ...item, likedByMe: desired, likeCount: Math.max(0, (item.likeCount ?? 0) + (desired ? 1 : -1)) }
  },

  onCinemaImageLoad(e: WechatMiniprogram.ImageLoad) {
    const { id, src } = e.currentTarget.dataset
    const { width, height } = e.detail
    if (!src || !Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return
    const index = this.data.rows.findIndex(row => row.type === 'moment' && row.scene.id === id && row.scene.coverUrl === src)
    if (index < 0 || this.data.rows[index].cinemaReadySrc === src || this.data.rows[index].cinemaFailedSrc === src) return
    const patch: WechatMiniprogram.IAnyObject = { [`rows[${index}].cinemaReadySrc`]: src }
    if (height > width && height <= width * 2) {
      patch[`rows[${index}].cinemaFit`] = { src, width: Math.floor(680 * width / height) }
    }
    this.setData(patch)
  },

  onCinemaImageError(e: WechatMiniprogram.BaseEvent) {
    const { id, src } = e.currentTarget.dataset
    const index = this.data.rows.findIndex(row => row.type === 'moment' && row.scene.id === id && row.scene.coverUrl === src)
    if (index >= 0) this.setData({ [`rows[${index}].cinemaFailedSrc`]: src })
  },

  updateVisibleLike(id: string, likedByMe: boolean, likeCount: number, skipUnchanged = false, animate = false) {
    const index = this.data.rows.findIndex(row => row.type === 'moment' && row.scene.id === id)
    const row = this.data.rows[index]
    if (row?.type !== 'moment') return
    const likeBusy = this.likePending.has(id)
    const rowPath = `rows[${index}]`
    const patch: WechatMiniprogram.IAnyObject = {}
    if (animate || (row.likePop && !likedByMe)) patch[`${rowPath}.likePop`] = animate
    if (!skipUnchanged || row.scene.likedByMe !== likedByMe) patch[`${rowPath}.scene.likedByMe`] = likedByMe
    if (!skipUnchanged || row.scene.likeCount !== likeCount) patch[`${rowPath}.scene.likeCount`] = likeCount
    if (!skipUnchanged || Boolean(row.likeBusy) !== likeBusy) patch[`${rowPath}.likeBusy`] = likeBusy
    if (row.likesUnknown) patch[`${rowPath}.likesUnknown`] = false
    if (skipUnchanged ? row.likeUnconfirmed : row.likesUnknown) patch[`${rowPath}.likeUnconfirmed`] = false
    if (Object.keys(patch).length) this.setData(patch)
  },

  syncVisibleLikeRead(id: string) {
    const index = this.data.rows.findIndex(row => row.type === 'moment' && row.scene.id === id)
    if (index >= 0 && this.data.rows[index].likesUnknown) {
      this.setData({ [`rows[${index}].likeBusy`]: this.likePending.has(id) || this.likeReads.has(id) })
    }
  },

  confirmSceneLike(id: string, likedByMe: boolean, likeCount: number, skipUnchanged = false) {
    this.unconfirmedLikes.delete(id)
    this.confirmedLikes.delete(id)
    this.confirmedLikes.set(id, { likedByMe, likeCount, revision: ++this.likeRevision })
    const index = this.rawMoments.findIndex(item => item.id === id)
    if (index >= 0) this.rawMoments[index] = { ...this.rawMoments[index], likesUnknown: false, likedByMe, likeCount }
    if (!this.likePending.has(id)) this.updateVisibleLike(id, likedByMe, likeCount, skipUnchanged)
    if (index < 0) this.trimTimelineLikes()
  },

  markSceneLikeUnconfirmed(id: string) {
    this.unconfirmedLikes.set(id, ++this.likeRevision)
    const index = this.rawMoments.findIndex(item => item.id === id)
    if (index >= 0) this.rawMoments[index] = { ...this.rawMoments[index], likesUnknown: true }
    const row = this.data.rows.findIndex(row => row.type === 'moment' && row.key === id)
    if (row >= 0) this.setData({
      [`rows[${row}].likesUnknown`]: true, [`rows[${row}].likeUnconfirmed`]: true,
      [`rows[${row}].likeBusy`]: this.likePending.has(id),
    })
  },

  async readSceneLike(id: string, notifyOnFailure = false) {
    const reads = this.likeReads
    const outstanding = reads.get(id)
    if (notifyOnFailure && outstanding && outstanding.revision > (this.unconfirmedLikes.get(id) ?? 0)) return
    const read = { revision: ++this.likeRevision }
    const owner = this.currentLikeOwner()
    const { role } = getIdentity()
    const confirmed = this.confirmedLikes.get(id)
    const unconfirmed = this.unconfirmedLikes.get(id)
    const isCurrent = () => reads === this.likeReads && reads.get(id) === read && owner === this.currentLikeOwner()
      && confirmed === this.confirmedLikes.get(id) && unconfirmed === this.unconfirmedLikes.get(id) && !this.likePending.has(id)
    reads.set(id, read)
    this.syncVisibleLikeRead(id)
    try {
      const likes = await getMomentLikes(id)
      if (!isCurrent()) return
      const liked = role === 'A' ? likes.likedByA : likes.likedByB
      this.confirmSceneLike(id, liked, likes.count)
      this.detailChannel?.emit('timelineLikeChanged', id, liked, likes.count)
    } catch {
      if (notifyOnFailure && isCurrent()) {
        wx.showToast({ title: unconfirmed === undefined ? '点赞状态未加载，请重试' : '点赞结果未确认，点此确认', icon: 'none' })
      }
    } finally {
      if (reads.get(id) === read) {
        reads.delete(id)
        if (reads === this.likeReads && owner === this.currentLikeOwner()) {
          this.syncVisibleLikeRead(id)
          this.trimTimelineLikes()
        }
      }
    }
  },

  async onToggleSceneLike(e: WechatMiniprogram.BaseEvent) {
    const owner = this.currentLikeOwner()
    if (!owner || owner !== this.likeOwner) return
    const id = e.currentTarget.dataset.id as string
    const row = this.data.rows.find(row => row.type === 'moment' && row.scene.id === id)
    if (row?.type !== 'moment' || this.likePending.has(id)) return
    if (row.likesUnknown) return this.readSceneLike(id, true)
    const prevLiked = row.scene.likedByMe
    const prevCount = row.scene.likeCount
    const nextLiked = !prevLiked
    const { role } = getIdentity()
    const pending = this.likePending
    pending.set(id, { desired: nextLiked, revision: ++this.likeRevision })
    this.updateVisibleLike(id, nextLiked, Math.max(0, prevCount + (nextLiked ? 1 : -1)), false, nextLiked)
    if (nextLiked) lightHaptic()
    try {
      const likes = await setMomentLike(id, nextLiked)
      pending.delete(id)
      if (owner !== this.currentLikeOwner() || pending !== this.likePending) return
      const liked = role === 'A' ? likes.likedByA : likes.likedByB
      const latest = this.confirmedLikes.get(id)
      const count = likes.summaryUnavailable
        ? Math.max(Number(liked), (latest?.likeCount ?? prevCount) + Number(liked) - Number(latest?.likedByMe ?? prevLiked))
        : likes.count
      this.confirmSceneLike(id, liked, count)
      this.detailChannel?.emit('timelineLikeChanged', id, liked, count)
      if (likes.summaryUnavailable) void this.readSceneLike(id)
    } catch (err) {
      pending.delete(id)
      if (owner !== this.currentLikeOwner() || pending !== this.likePending) return
      const latest = this.confirmedLikes.get(id)
      this.updateVisibleLike(id, latest?.likedByMe ?? prevLiked, latest?.likeCount ?? prevCount)
      this.trimTimelineLikes()
      const failure = err as { business?: boolean; resultUncertain?: boolean }
      if (failure?.business && !failure.resultUncertain) {
        wx.showToast({ title: err instanceof Error ? err.message : '操作失败', icon: 'none' })
        return
      }
      this.markSceneLikeUnconfirmed(id)
      await this.readSceneLike(id, true)
    }
  },

  openCompose(url: string, cancelHandoff?: () => void, recapOrigin = '') {
    if (this.composeNavigation) return
    const navigation = Symbol()
    const visibilityRevision = this.visibilityRevision
    const session = getSession()
    const navigationSession = session?.status === 'ready' && session.coupleId ? captureCoupleWriteSession() : null
    // 打开成功后等回忆页重新显示再解锁，避免跳转动画期间重复打开。
    this.composeNavigation = navigation
    const fail = () => {
      cancelHandoff?.()
      if (this.composeNavigation !== navigation) return
      this.composeNavigation = null
      if (this.visibilityRevision === visibilityRevision && (!navigationSession || navigationSession.getCurrent())) {
        wx.showToast({ title: '未能打开发回忆页面，请重试', icon: 'none' })
      }
    }
    let recapReturn: Promise<MomentsContext> | null = null
    const events = recapOrigin ? { recapComposeSavedMonth: (saved: { monthKey: string; id: string } | null) => {
      if (this.composeNavigation !== navigation || !navigationSession?.getCurrent() ||
          this.data.viewMode !== 'recap' || recapMonthKey(this.data.recapYear, this.data.recapMonth) !== recapOrigin) return
      if (!saved) {
        if (this.pendingMomentsContext === recapReturn) this.pendingMomentsContext = null
        return
      }
      const { monthKey, id } = saved
      if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(monthKey) || monthKey === recapOrigin ||
          this.recapComposeUnavailableReason(monthKey)) return
      const [year, month] = monthKey.split('-').map(Number)
      recapReturn = Promise.resolve({ mode: 'recap', locationKey: '', label: '', recapMonth: { year, month, savedMomentId: id },
        isCurrent: () => Boolean(navigationSession.getCurrent()) })
      this.pendingMomentsContext = recapReturn
    } } : undefined
    let opened = false
    try {
      wx.navigateTo({ url, events, success: () => { opened = true }, fail, complete: result => {
        if (result?.errMsg === 'navigateTo:ok') opened = true
        if (!opened) fail()
      } })
    } catch {
      fail()
    }
  },

  onTapCompose() {
    this.openCompose('/pages/compose/compose')
  },

  recapComposeUnavailableReason(monthKey: string): '' | 'future' | 'before-start' {
    const startDate = getCouple()?.startDate ?? '1970-01-01'
    const monthStart = `${monthKey}-01`
    const firstAllowedDate = startDate > monthStart ? startDate : monthStart
    const today = todayKey()
    if (monthStart > today) return 'future'
    if (!firstAllowedDate.startsWith(`${monthKey}-`)) return 'before-start'
    return firstAllowedDate <= today ? '' : 'future'
  },

  onTapRecapCompose(e: WechatMiniprogram.BaseEvent) {
    const { monthKey, recapRevision } = e.currentTarget.dataset
    if (!this.isCurrentRecapControl(monthKey, recapRevision)) return
    if (this.recapComposeUnavailableReason(monthKey)) {
      wx.showToast({ title: '该月没有可补记的日期，请选择其他月份', icon: 'none' })
      return
    }
    this.openCompose(`/pages/compose/compose?recapMonth=${monthKey}`, undefined, monthKey)
  },
})
