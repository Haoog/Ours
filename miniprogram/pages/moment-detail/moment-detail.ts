// pages/moment-detail/moment-detail.ts —— 回忆详情 + 评论/爱心

import { cancelCuratedSheet, onCuratedSheetReady, openCuratedSheet } from '../../utils/curated-sheet'
import {
  getMoment,
  peekCachedUrl as peekStoreCachedUrl,
  getCouple,
  isCoupleCoverSupported,
  getIdentity,
  getAnniversaryScope,
  resolveCloudUrl,
  listMomentsPage,
  type MomentsCursor,
  getMomentLikes,
  setMomentLike,
} from '../../services/store'
import {
  getMomentDetail,
  type MomentDetailSnapshot,
  deleteMoment,
  listCommentsPage,
  listLatestComments,
  getCommentDeleteStatus,
  commentDraftKey,
  type CommentCursor,
  addComment,
  deleteComment,
  getMomentNeighbors,
} from './detail-store'
import { Moment, MomentFilters, MomentLocation, MomentNeighbors, MomentTag, type MomentVoice } from '../../services/types'
import { ensureCloudReadyState } from '../../services/page-boot'
import { captureCoupleWriteSession } from '../../services/session'
import { dateKeyFromTs, momentDateOf, UNKNOWN_MOMENT_DATE } from '../../utils/moment-time'
import { MomentComment, type CommentStampId } from '../../services/types'
import { tagLabel } from '../../utils/tags'
import { invalidateCachedUrl, peekCachedUrl, resolveCloudUrl as resolveCachedCloudUrl, resolveCloudUrls } from '../../utils/cloud-url-cache'
import { followMomentEdits, markMomentsListStale, openMomentsContext, peekMomentsListStale, prepareAnniversaryDateDraft, prepareFootprintVisit, consumeFreshPublishPolaroid } from '../../services/moments-list-state'
import { lightHaptic, mediumHaptic } from '../../utils/haptics'
import { getThemeStyle, syncTheme, getThemeId } from '../../services/theme'

const moodStamps = {
  sunny: { label: '晴', icon: 'sun' }, rainy: { label: '小雨', icon: 'cloud-rain' },
  snowy: { label: '落雪', icon: 'snowflake' }, sunset: { label: '晚霞', icon: 'sunset' },
  cozy: { label: '慵懒', icon: 'coffee' }, tipsy: { label: '微醺', icon: 'wine' },
  heart: { label: '心动', icon: 'heart' }, healing: { label: '治愈', icon: 'sparkles' },
}
const commentStamps = {
  hug: { label: '抱抱', icon: 'heart' },
  pretty: { label: '太好看了', icon: 'sparkles' },
  again: { label: '下次还去', icon: 'compass' },
  noted: { label: '记小本本', icon: 'note' },
  cuddle: { label: '贴贴', icon: 'rings' },
  yummy: { label: '馋了', icon: 'coffee' },
  miss: { label: '想你', icon: 'envelope' },
  perfect: { label: '满分', icon: 'seal' },
} satisfies Record<CommentStampId, { label: string; icon: string }>

function isCommentStampId(value: unknown): value is CommentStampId {
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(commentStamps, value)
}

const CAPSULE_OPENED_STORAGE = 'ours_capsule_opened_v1'
const openedCapsules = new Set<string>()

function readOpenedCapsules(): string[] {
  try {
    const stored: unknown = wx.getStorageSync(CAPSULE_OPENED_STORAGE)
    return Array.isArray(stored) ? stored.filter((key): key is string => typeof key === 'string') : []
  } catch { return [] }
}

function capsuleDateLabel(value: string | null | undefined) {
  if (!value || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return ''
  const [year, month, day] = value.split('-').map(Number)
  return `${year} 年 ${month} 月 ${day} 日`
}

const PRIVATE_SHARE_CARD = {
  title: '来看看我们留下的这一页 · Ours',
  // Without an explicit cover, WeChat can use a screenshot of the detail page.
  imageUrl: '/assets/share-cover.png',
}

const MEDIA_ERROR = '部分媒体暂时没能加载，点此重试'
const BEIJING_OFFSET_MS = 8 * 3600000

function canRecordOnDate(date: string, startDate = '1970-01-01') {
  return date >= startDate && date <= dateKeyFromTs(Date.now())
}

interface MediaView {
  src: string
  key: number
}

interface ImageView extends MediaView {
  failed: boolean
}

interface MediaSource extends ImageView {
  fileID: string
  resolving?: boolean
  photoRatio?: number
  thumbnail?: string
  failedImageSrc?: string
  previewSrc?: string
  cachedPreviewSrc?: string
  failedPreviewSrc?: string
}

function imagePreviewUrl(image: MediaSource): string {
  return image.previewSrc || image.cachedPreviewSrc || image.src
}

function imageAlbumUrls(images: MediaSource[], retryImage?: MediaSource): string[] {
  return images.flatMap(image => {
    if (!image.src || image.failed || image.src === image.failedImageSrc) return []
    const url = imagePreviewUrl(image)
    return image !== retryImage && url === image.failedPreviewSrc ? [] : [url]
  })
}

interface MediaState {
  revision: number
  images: MediaSource[]
  video: MediaSource
  videoCover: MediaSource
  livePhotos: { cover: MediaSource; video: string; duration: number }[]
}

const RECAP_DAY_MEDIA_FIELDS = { '照片': 'images', '实况照片': 'livePhotos', '视频': 'videos', '语音': 'voices' } as const

interface CuratedBookEvent {
  bookTitle: string
  ids: string[]
  owner?: string | [string, string, string]
}

interface DayMemoryContext {
  owner: string
  date: string
  ids: string[]
  historyMonthDay?: string
  media?: keyof typeof RECAP_DAY_MEDIA_FIELDS
  openAtPlayer?: true
}

function belongsToOnThisDay(moment: Moment, date: string, monthDay = date.slice(5)): boolean {
  const momentDate = momentDateOf(moment)
  return moment.kind !== 'system' && momentDate.slice(5) === monthDay && momentDate.slice(0, 4) < date.slice(0, 4)
}

type VoiceNotice = '' | 'failed' | 'stopped' | 'interrupted'

const MAX_CAPTION_HIGHLIGHTS = 100

type CaptionSearchMatch = {
  parts: { position: number; before: string; text: string }[]
  after: string
  truncated: boolean
}

function captionSearchMatch(content: string, filters?: MomentFilters | MomentTag): CaptionSearchMatch | null {
  const keyword = typeof filters === 'object' && typeof filters.keyword === 'string' ? filters.keyword.trim() : ''
  // Match the timeline's literal search and long-caption threshold.
  if (!keyword || content.length <= 180) return null
  const pattern = new RegExp(keyword.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi')
  const parts: CaptionSearchMatch['parts'] = []
  let end = 0
  let hit = pattern.exec(content)
  while (hit && parts.length < MAX_CAPTION_HIGHLIGHTS) {
    parts.push({ position: hit.index, before: content.slice(end, hit.index), text: hit[0] })
    end = pattern.lastIndex
    hit = pattern.exec(content)
  }
  return parts.length ? { parts, after: content.slice(end), truncated: Boolean(hit) } : null
}

interface DetailVO {
  id: string
  dateLabel: string
  publishedDate: string
  sameDayDate: string
  capsuleLocked: boolean
  capsuleUnlocked: boolean
  capsuleKey: string
  capsuleDaysLeft: number
  capsuleDate: string
  sealedDate: string
  content: string
  searchMatch: CaptionSearchMatch | null
  livePhotos: { cover: ImageView; video: string; duration: number }[]
  images: (ImageView & { position: number; isGif: boolean; photoRatio?: number; awaitingRecovery?: boolean })[]
  photoSlots: { position: number; imageIndex: number; liveIndex?: number; height?: number }[]
  videos: MediaView[]
  videoCover: MediaView
  voices: MomentVoice[]
  voiceIndex: number
  voiceFileID: string
  voiceDuration: number
  voiceElapsedSeconds: number
  voicePlaying: boolean
  voiceLoading: boolean
  voiceNotice: VoiceNotice
  imgCount: number
  photoCount: number
  filmPhotoCount: number
  availableImageCount: number
  role: 'A' | 'B'
  author: string
  authorAvatar: string
  authorIsMe: boolean
  location: string
  locationAddress: string
  locationKey: string
  visitLocation: MomentLocation | null
  partnerDraftDate: string
  legacyLocation: boolean
  tag?: MomentTag
  tagLabel: string
  isSystem: boolean
}

interface PlaceMemoriesView {
  expanded: boolean
  status: 'idle' | 'loading' | 'ready' | 'error'
  actionRevision: number
  rowRevision: number
  openingId?: string
  failedId?: string
  items: { id: string; date: string; year: string; authorRole?: Moment['authorRole']; author: string; summary: string }[]
  hasMultipleYears: boolean
  nextCursor: MomentsCursor | null
  hasMore: boolean
  skip: number
}

const EMPTY_PLACE_MEMORIES: PlaceMemoriesView = {
  expanded: false, status: 'idle', actionRevision: 0, rowRevision: 0, items: [],
  hasMultipleYears: false, nextCursor: null, hasMore: false, skip: 0,
}

type SameDayMemories = {
  originId: string
  date: string
  expanded: boolean
  status: 'loading' | 'ready' | 'error'
  items: { id: string; authorRole?: Moment['authorRole']; author: string; summary: string; media: string; label: string }[]
  continuation?: { cursor: MomentsCursor; version: number }
  originScrollTop?: number
  openingId?: string
  failedId?: string
  notice?: string
}

function readAuthorCouple(): ReturnType<typeof getCouple> {
  return captureCoupleWriteSession?.()?.getCurrent()?.couple ?? null
}

function resolveAuthorName(couple: ReturnType<typeof getCouple>, role: unknown, myRole: unknown): string {
  if (role !== 'A' && role !== 'B') return ''
  const member = role === 'A' ? couple?.memberA : couple?.memberB
  return member?.nickname?.trim() || (role === myRole ? '我' : 'TA')
}

function resolveAuthorAvatar(couple: ReturnType<typeof getCouple>, role: unknown): string {
  const member = role === 'A' ? couple?.memberA : role === 'B' ? couple?.memberB : undefined
  const avatar = member?.avatarUrl?.trim()
  return avatar ? peekCachedUrl(avatar) : ''
}

function sameDayPreviewLabel(author: string, media: string, summary: string): string {
  return [author && `${author}记的`, media.replace(/ · /g, '，'), summary].filter(Boolean).join('，')
}

function memoryPreviewText(content: string): string {
  return typeof content === 'string' ? Array.from(content.trim().replace(/\s+/g, ' ')).slice(0, 49).join('') : ''
}

function sameDayPreview(author: string, content: string, flags: {
  hasPhoto?: boolean; hasLive?: boolean; hasVideo?: boolean; hasVoice?: boolean
}) {
  const media = [flags.hasPhoto && '照片', flags.hasLive && '实况照片', flags.hasVideo && '视频', flags.hasVoice && '语音']
    .filter(Boolean).join(' · ')
  const summary = memoryPreviewText(content) || (media ? '' : '打开回忆')
  const label = sameDayPreviewLabel(author, media, summary)
  return { summary, media, label }
}

function hasNeighborFilters(filters?: MomentFilters | MomentTag): boolean {
  return typeof filters === 'string' || !!filters && Object.values(filters).some(Boolean)
}

function locationCoordinates(location?: MomentLocation | null) {
  const values: unknown[] = [location?.latitude, location?.longitude]
  if (!values.every(value => typeof value === 'number' || (typeof value === 'string' && value.trim()))) return null
  const [latitude, longitude] = values.map(Number)
  if (Math.abs(latitude) <= 90 && Math.abs(longitude) <= 180) return { latitude, longitude }
  return null
}

// Older getMoment responses carry the original location only. Match the cloud's grouping rules.
function legacyLocationKey(location?: MomentLocation | null): string {
  const coordinates = locationCoordinates(location)
  if (coordinates) return `${coordinates.latitude.toFixed(4)},${coordinates.longitude.toFixed(4)}`
  const name = typeof location?.name === 'string' ? location.name.trim() : ''
  return name ? `name:${name}` : ''
}

function matchesLegacyNeighbor(moment: Moment, filters?: MomentFilters | MomentTag): boolean {
  if (!filters || typeof filters === 'string') return true
  const { keyword, locationKey, locationName, year, month, momentDate, mediaFilter, authorFilter } = filters
  if (authorFilter) {
    const viewer = getIdentity()
    const role = authorFilter === 'me' ? viewer.role : viewer.role === 'A' ? 'B' : 'A'
    const openid = authorFilter === 'me' ? viewer.openid :
      (role === 'A' ? getCouple()?.memberA : getCouple()?.memberB)?.openid
    if (!openid || (authorFilter === 'partner' && openid === viewer.openid)) return false
    if (moment.authorOpenid ? moment.authorOpenid !== openid : moment.authorRole !== role) return false
  }
  if (keyword && !moment.content.toLowerCase().includes(keyword.trim().toLowerCase())) return false
  if (locationName && moment.location?.name !== locationName) return false
  if (locationKey && (moment.locationKey ?? legacyLocationKey(moment.location)) !== locationKey) return false
  if (momentDate && momentDateOf(moment) !== momentDate) return false
  if (!momentDate && year && year >= 1970) {
    const prefix = month ? `${year}-${String(month).padStart(2, '0')}-` : `${year}-`
    if (!momentDateOf(moment).startsWith(prefix)) return false
  }
  if (mediaFilter === 'image') return Boolean(moment.images?.length || moment.livePhotos?.length)
  if (mediaFilter === 'voice') return Boolean(moment.voices?.length)
  if (mediaFilter === 'video') return Boolean(moment.videos?.length)
  if (mediaFilter === 'live') return Boolean(moment.livePhotos?.length)
  return true
}

interface CommentVO {
  id: string
  content: string
  authorRole: MomentComment['authorRole']
  canDelete: boolean
  canCopy: boolean
  responsePreview: string
  stamp?: { label: string; icon: string }
  replyToCommentId?: string
  replyOriginStatus?: 'available' | 'unloaded' | 'missing'
  replyOriginRole?: MomentComment['authorRole']
  replyOriginSnippet?: string
  actionLabel: string
  createdAt: number
  dateLabel: string
}

interface CommentAuthorView {
  name: string
  avatar: string
  initial: string
}

function commentAuthorView(name: string, avatar = ''): CommentAuthorView {
  return { name, avatar, initial: name === 'TA' ? 'TA' : Array.from(name)[0] || '' }
}

interface CommentLayout {
  rows: WechatMiniprogram.BoundingClientRectCallbackResult[]
  scrollTop: number
}

interface CommentRequest {
  content: string
  requestId: string
  attempts: number
  stampId?: CommentStampId
  replyToCommentId?: string
  replyPreview?: string
}

interface CommentResponseOrigin {
  id: string
  authorRole: MomentComment['authorRole']
  preview: string
}

interface CommentDraft {
  text: string
  revision: number
  pending: CommentRequest[]
  responseOrigin?: CommentResponseOrigin
  rejection?: string
}

// 同一详情重开时，继续等待尚未在本地处理完的回执。
type CommentReceiptListener = (comment?: MomentComment) => void
const commentSubmissions = new Map<string, Set<CommentReceiptListener>>()

type MomentDeletionStatus = 'pending' | 'unconfirmed' | 'confirmed' | 'rejected'
interface MomentDeletionReceipt {
  status: MomentDeletionStatus
  token: symbol
  hadUncertainWrite: boolean
  openers: Set<WechatMiniprogram.EventChannel>
  listeners: Set<() => void>
}

// 删除结果需要跨详情实例恢复，键包含账号、空间、角色和回忆 ID。
const momentDeletionReceipts = new Map<string, MomentDeletionReceipt>()
let momentDeletionRevision = 0
let momentDeletionSession: ReturnType<typeof captureCoupleWriteSession>['getCurrent'] | undefined

function momentDeletionKey(scope: CommentState): string {
  return `${scope.role}:${scope.draftKey}`
}

function getMomentDeletionReceipt(key: string): MomentDeletionReceipt | undefined {
  if (momentDeletionSession && !momentDeletionSession()) {
    for (const receipt of momentDeletionReceipts.values()) {
      receipt.openers.clear()
      receipt.listeners.clear()
    }
    momentDeletionReceipts.clear()
    momentDeletionSession = undefined
  }
  return momentDeletionReceipts.get(key)
}

function finishMomentDeletion(key: string, momentId: string, receipt: MomentDeletionReceipt,
  status: 'confirmed' | 'rejected',
): boolean {
  if (getMomentDeletionReceipt(key) !== receipt) return false
  momentDeletionReceipts.delete(key)
  momentDeletionRevision++
  receipt.status = status
  if (status === 'confirmed') {
    markMomentsListStale()
    for (const opener of receipt.openers) opener.emit('momentDeleted', momentId)
  }
  receipt.openers.clear()
  for (const listener of receipt.listeners) listener()
  receipt.listeners.clear()
  return true
}

function momentDeletionRequest(key: string, momentId: string, token: symbol) {
  // 底层请求可能很久才结束，只保留回执标识，避免持有详情实例和事件频道。
  return {
    canRetry: () => getMomentDeletionReceipt(key)?.token === token,
    onLateDeleteMomentSuccess: () => {
      const receipt = getMomentDeletionReceipt(key)
      return receipt?.token === token && finishMomentDeletion(key, momentId, receipt, 'confirmed')
    },
  }
}

const bufferedCommentDrafts = new Map<string, { draft: CommentDraft; timer: ReturnType<typeof setTimeout> }>()

function readStoredCommentDraft(key: string): CommentDraft {
  return wx.getStorageSync(key) || { text: '', revision: 0, pending: [] }
}

function flushCommentDraft(key: string) {
  const buffered = bufferedCommentDrafts.get(key)
  if (!buffered) return
  clearTimeout(buffered.timer)
  try {
    saveCommentDraft(key, buffered.draft)
  } catch {
    // Retain the draft in memory so the next edit or lifecycle flush can retry.
  }
}

function readCommentDraft(key: string): CommentDraft {
  flushCommentDraft(key)
  const draft = bufferedCommentDrafts.get(key)?.draft
  return draft ? { ...draft, pending: draft.pending.map(request => ({ ...request })) } : readStoredCommentDraft(key)
}

function saveCommentDraft(key: string, draft: CommentDraft) {
  if (draft.text || draft.pending.length || draft.responseOrigin) wx.setStorageSync(key, draft)
  else wx.removeStorageSync(key)
  const buffered = bufferedCommentDrafts.get(key)
  if (buffered) {
    clearTimeout(buffered.timer)
    bufferedCommentDrafts.delete(key)
  }
}

function matchesCommentDraft(request: CommentRequest, text: string, replyToCommentId?: string, stampId?: CommentStampId) {
  return request.stampId === stampId && request.content.trim() === text && request.replyToCommentId === replyToCommentId
}

function commentDraftView(draft: CommentDraft) {
  const text = draft.text.trim()
  const retry = draft.pending.some(request => matchesCommentDraft(request, text, draft.responseOrigin?.id))
  const unconfirmed = draft.pending[0]
  return {
    commentDraft: draft.text,
    commentCanSend: !!text,
    commentUnconfirmed: !!unconfirmed,
    commentUnconfirmedText: unconfirmed?.content ?? '',
    commentUnconfirmedStamp: unconfirmed?.stampId ? commentStamps[unconfirmed.stampId] : null,
    commentUnconfirmedReplyPreview: unconfirmed?.replyPreview ?? '',
    commentUnconfirmedRequestId: unconfirmed?.requestId ?? '',
    commentRetryDraft: retry,
    commentSendError: text && !retry ? draft.rejection ?? '' : '',
  }
}

function compareComments(a: CommentCursor, b: CommentCursor): number {
  return a.createdAt - b.createdAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
}

interface CommentResponseLink {
  originId: string
  responseId: string
  requestId: string
}

function commentListView(items: Iterable<CommentVO>, state: CommentState, link: CommentResponseLink | null) {
  const { nextCursor: cursor, confirmedMissingCommentIds, pendingDeletes } = state
  const sorted = [...items].sort(compareComments)
  const byId = new Map(sorted.map(comment => [comment.id, comment]))
  const comments = sorted.map((comment): CommentVO => {
    if (!comment.replyToCommentId) return comment
    const originMissing = confirmedMissingCommentIds.has(comment.replyToCommentId) || pendingDeletes.has(comment.replyToCommentId)
    const origin = originMissing ? undefined : byId.get(comment.replyToCommentId)
    const characters = Array.from(origin?.content.trim().replace(/\s+/g, ' ') ?? '')
    return {
      ...comment,
      replyOriginStatus: origin ? 'available' :
        cursor && !originMissing ? 'unloaded' : 'missing',
      replyOriginRole: origin?.authorRole,
      replyOriginSnippet: characters.length > 18 ? characters.slice(0, 17).join('') + '…' : characters.join(''),
    }
  })
  const gap = cursor ? comments.findIndex(comment => compareComments(comment, cursor) > 0) : -1
  return {
    comments: gap < 0 ? comments : comments.slice(0, gap),
    commentsAfterGap: gap < 0 ? [] : comments.slice(gap),
    commentResponseLinkVisible: !!link && byId.has(link.originId) && byId.has(link.responseId),
  }
}

interface CommentState {
  readPages: number
  momentId: string
  role: 'A' | 'B'
  changes: Map<string, CommentVO | null> | null
  sentCommentIds: Set<string>
  confirmedMissingCommentIds: Set<string>
  pendingDeletes: Map<string, CommentVO | null>
  unconfirmedDeletes: Map<string, CommentCursor>
  draftKey: string
  nextCursor: CommentCursor | null
  confirmedTail: CommentCursor | null
  deletedDuringSubmit?: Set<string>
}

interface LikeState {
  uncertain?: boolean
  momentId: string
  writeRevision: number
  hasConfirmed: boolean
  confirmed: { liked: boolean; likeCount: number; partnerLiked: boolean }
}

interface PendingLikeWrite {
  state: LikeState
  optimistic: LikeState['confirmed']
}

Page({
  onCuratedSheetReady,
  data: {
    sheetAttempt: 0,
    themeStyle: getThemeStyle(),
    darkroom: false,
    found: false,
    loading: true,
    loadedImgs: {} as Record<string, boolean>,
    item: null as DetailVO | null,
    albumOriginalPhotoPosition: 0,
    canSetCover: false,
    galleryIndex: 0, filmInitialIndex: 0,
    mutualLikeGlow: false,
    polaroidDeveloping: false,
    moodLabel: '', moodIcon: '',
    capsuleCover: false, capsuleOpening: false, capsuleRevealed: false, capsuleBurst: false,
    placeMemories: EMPTY_PLACE_MEMORIES,
    sameDayMemories: null as SameDayMemories | null,
    sameDayRevision: 0,
    canRecordSameDayMemory: false,
    sameDayRelated: false,
    sameDayTimelineDate: '',
    moreOpen: false,
    moreScrollTarget: '' as '' | 'detail-same-day' | 'detail-place-memories',
    postcardOpen: false,
    postcardImageUrl: '', postcardExpectPhoto: false,
    filmPhotos: [] as { fileID: string; url: string; thumbnail?: string }[],
    commentStampOpen: false,
    commentStampOptions: Object.entries(commentStamps).map(([id, stamp]) => ({ id, ...stamp })),
    hasNeighborContext: false,
    curatedBookTitle: '',
    fromSameDayTimeline: false,
    placeChild: false,
    comments: [] as CommentVO[],
    commentsAfterGap: [] as CommentVO[],
    commentResponseLink: null as CommentResponseLink | null,
    commentResponseLinkVisible: false,
    commentAuthors: { A: commentAuthorView(''), B: commentAuthorView('') },
    commentActionRevision: 0,
    commentResponseSent: false,
    commentResponseOrigin: null as (CommentResponseOrigin & { revision: number; viewportTop: number | null }) | null,
    commentsStatus: 'loading' as 'loading' | 'ready' | 'empty' | 'error',
    unconfirmedCommentDeletes: [] as string[],
    commentDraft: '',
    commentInputRevision: 0,
    commentSendRevision: 0,
    commentSendError: '',
    commentCanSend: false,
    commentSubmitting: false,
    commentUnconfirmed: false,
    commentUnconfirmedText: '',
    commentUnconfirmedStamp: null as (typeof commentStamps)[CommentStampId] | null,
    commentUnconfirmedReplyPreview: '',
    commentUnconfirmedRequestId: '',
    expandedCommentRequestId: '',
    commentRetryDraft: false,
    commentsHasMore: false,
    commentsMoreStatus: 'idle' as 'idle' | 'loading' | 'error' | 'loading-latest' | 'latest-error',
    commentsMoreRevision: 0,
    commentsRetryRevision: 0,
    commentReadingReturn: null as {
      revision: number
      scrollTop: number
      anchors: { id: string; top: number }[]
    } | null,
    commentsUpdateStatus: 'idle' as 'idle' | 'loading' | 'error' | 'current' | 'reconciled',
    likeCount: 0,
    liked: false,
    partnerLiked: false,
    likeEcho: '',
    likePopRevision: -1,
    captionLikeRevision: -1,
    savingPhoto: false,
    canInteract: true,
    prevId: '',
    nextId: '',
    navIndex: 0,
    navTotal: 0,
    recapMediaScope: '',
    neighborAuthorScope: '',
    neighborMomentRevision: 0,
    searchMatchIndex: -1,
    neighborNavigationStatus: 'idle' as 'idle' | 'loading' | 'error',
    dayMemoryList: false,
    neighborContextStatus: 'idle' as 'idle' | 'loading' | 'error',
    neighborContextRevision: 0,
    outsideTag: false,
    canReturnToSearchResults: false,
    mediaLoading: false,
    videoFailed: false,
    videoCoverFailed: false,
    voiceControlRevision: 0,
    loadError: '',
    loadErrorRevision: 0,
    dayMemoryUnavailable: false,
    interactionError: '',
    interactionRetryRevision: 0,
    likeUnavailable: true,
    mediaError: '',
    mediaRetryKey: '',
    canEdit: false,
    momentDeletionStatus: '' as '' | 'pending' | 'unconfirmed',
    liking: false,
  },

  audioCtx: null as WechatMiniprogram.InnerAudioContext | null,
  playingVideoKey: 0,
  capsuleRefreshTimer: undefined as ReturnType<typeof setTimeout> | undefined,
  capsuleTimer: undefined as ReturnType<typeof setTimeout> | undefined,
  capsuleBurstTimer: undefined as ReturnType<typeof setTimeout> | undefined,
  mutualLikeTimer: undefined as ReturnType<typeof setTimeout> | undefined,
  capsuleRun: 0,
  voiceAttempt: 0,
  voicePausePending: false,
  pendingSeekSeconds: null as number | null,
  voiceInterruption: null as (() => void) | null,
  momentId: '',
  neighborFilters: undefined as MomentFilters | MomentTag | undefined,
  neighborPosition: null as MomentNeighbors | null,
  recapMediaVersion: null as { value: number; session: ReturnType<typeof captureCoupleWriteSession> } | null,
  returningToMemoryList: false,
  neighborEditRevision: 0,
  sharedMomentReads: null as Map<string, { hideRevision: number; pending: number }> | null,
  dayMemoryEvent: '' as '' | 'onThisDayContext' | 'anniversaryMemoryContext' | 'recapDayMemoryContext',
  dayMemoryContext: null as DayMemoryContext | null,
  fromCurated: false,
  curatedBook: null as { title: string; ids: string[]; owner: string | null } | null,
  curatedBookListener: null as ((book: CuratedBookEvent) => void) | null,
  pendingDayMemoryContext: null as DayMemoryContext | null,
  dayMemoryMoment: null as Moment | null,
  albumDayPlayerId: '',
  dayMemoryListener: null as ((context: DayMemoryContext) => void) | null,
  neighborNavigation: null as { target: string; edited: boolean } | null,
  myRole: 'A' as 'A' | 'B',
  myOpenid: '',
  loadRevision: 0,
  moreScrollRevision: 0,
  copyTextRevision: 0,
  placeRevision: 0,
  childNavigation: null as { loadRevision: number; timer?: ReturnType<typeof setTimeout> } | null,
  coverMomentDate: '', coverUnlockDate: '',
  visitSession: undefined as ReturnType<typeof captureCoupleWriteSession> | undefined,
  cancelVisitHandoff: undefined as (() => void) | undefined,
  sameDayCompose: null as {
    cancel: () => void
    canReturn: () => boolean
    opened: boolean
    direct: boolean
    savedOnSameDay: boolean
  } | null,
  cancelAllMomentsNavigation: undefined as (() => void) | undefined,
  mediaKey: 0,
  mediaState: null as MediaState | null,
  imagePreview: null as { image: MediaSource; waitingForUrl: boolean } | null,
  homeSameDayDate: '',
  homeVoiceMomentId: '',
  homePhoto: null as { fileID: string; isCurrent: () => boolean } | null,
  homePhotoListener: null as ((id: string, fileID: string, isCurrent: () => boolean) => void) | null,
  albumOriginalPhoto: null as { id: string; fileID: string; isCurrent: () => boolean } | null,
  albumOriginalPhotoListener: null as ((id: string, fileID: string, isCurrent: () => boolean) => void) | null,
  bootState: 'pending' as 'pending' | 'starting' | 'ready' | 'redirecting' | 'unloaded',
  activeLoadRevision: null as number | null,
  returnReadRevision: null as number | null,
  refreshOnShow: false,
  previewingImage: false,
  savingPhotoDialog: false,
  savePhotoLoading: false,
  savePhotoTask: null as WechatMiniprogram.DownloadTask | null,
  previewDeletionRevision: 0,
  hideRevision: 0,
  commentScrollRevision: 0,
  lastPageScrollTop: 0,
  shareMenuPending: false,
  commentState: null as CommentState | null,
  stopFollowingComment: undefined as (() => void) | undefined,
  stopFollowingMomentEdits: undefined as (() => void) | undefined,
  pendingEditRefresh: null as CommentState | null,
  stopFollowingMomentDeletion: undefined as (() => void) | undefined,
  confirmedMomentDeletionKey: '',
  momentDeleteConfirmation: null as symbol | null,
  commentDeleteConfirmation: null as ReturnType<typeof captureCoupleWriteSession> | null,
  commentActions: null as ReturnType<typeof captureCoupleWriteSession> | null,
  pendingCommentWrites: new Map<string, CommentState>(),
  likeState: null as LikeState | null,
  pendingLikeWrites: new Map<string, PendingLikeWrite>(),
  failedInteractions: { likes: false, neighbors: false },
  openerChannel: null as WechatMiniprogram.EventChannel | null,
  timelineLikeListener: null as ((id: string, liked: boolean, likeCount: number) => void) | null,

  async onLoad(opt: Record<string, string | undefined>): Promise<void> {
    const date = opt.sameDayTimeline
    if (date && /^\d{4}-\d{2}-\d{2}$/.test(date)) {
      const parsed = new Date(`${date}T00:00:00Z`)
      if (Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === date) {
        this.setData({ sameDayTimelineDate: date, loading: false })
        this.hideMomentShareMenu()
        this.openerChannel = this.getOpenerEventChannel?.() ?? null
        this.bootState = 'ready'
        try {
          this.visitSession = captureCoupleWriteSession()
        } catch {
          return
        }
        const current = this.visitSession.getCurrent()
        if (!current) return
        this.myRole = current.role
        return this.loadSameDayMemories({ originId: '', date, expanded: true, status: 'loading', items: [] })
      }
    }
    this.momentId = opt.id ?? ''
    if (opt.fromSameDayTimeline === '1' && opt.fromRecapDay === '1') this.setData({ fromSameDayTimeline: true })
    this.homeSameDayDate = opt.homeSameDay ?? ''
    this.homeVoiceMomentId = opt.homeVoice === '1' ? this.momentId : ''
    if (opt.fromPlace === '1') this.setData({ placeChild: true })
    else {
      if (opt.fromAnniversary === '1') this.dayMemoryEvent = 'anniversaryMemoryContext'
      else if (opt.fromOnThisDay === '1') this.dayMemoryEvent = 'onThisDayContext'
      else if (opt.fromRecapDay === '1') this.dayMemoryEvent = 'recapDayMemoryContext'
    }
    this.neighborFilters = (opt.tag || undefined) as MomentTag | undefined
    if (opt.filters) {
      try {
        const filters = JSON.parse(opt.filters.startsWith('{') ? opt.filters : decodeURIComponent(opt.filters))
        if (filters && typeof filters === 'object' && !Array.isArray(filters)) this.neighborFilters = filters
      } catch {
        // Older routes can still supply just a tag.
      }
    }
    const filters = this.neighborFilters
    if (typeof filters === 'object' && !this.dayMemoryEvent) {
      const { authorFilter } = filters
      if (authorFilter === 'me' || authorFilter === 'partner') {
        this.setData({ neighborAuthorScope: authorFilter === 'me' ? '我写的回忆' : 'TA 写的回忆' })
      }
    }
    if (opt.fromRecapMedia === '1' && !this.dayMemoryEvent && typeof filters === 'object') {
      const { year, month, mediaFilter, ...otherFilters } = filters
      const media = mediaFilter && { image: '照片', voice: '语音', video: '视频', live: '实况' }[mediaFilter]
      if (media && year && month && Number.isInteger(year) && Number.isInteger(month) &&
          month >= 1 && month <= 12 && !Object.values(otherFilters).some(Boolean)) {
        this.setData({ recapMediaScope: `${year} 年 ${month} 月 · ${media}回忆` })
      }
    }
    this.bootState = 'pending'
    this.hideMomentShareMenu()
    this.openerChannel = this.getOpenerEventChannel?.() ?? null
    this.setData({ hasNeighborContext: !!(this.dayMemoryEvent || this.data.recapMediaScope || opt.fromPlace === '1' ||
      opt.fromFilteredTimeline === '1' || hasNeighborFilters(filters)) })
    const canReturnToSearchResults = opt.fromFilteredTimeline === '1' && !!this.openerChannel &&
      !this.dayMemoryEvent && typeof filters === 'object' && !!filters.keyword
    if (canReturnToSearchResults) this.setData({ canReturnToSearchResults })
    this.timelineLikeListener = (id, liked, likeCount) => {
      const state = this.likeState
      if (!state || state.momentId !== id) return
      state.writeRevision++
      state.uncertain = false
      state.hasConfirmed = true
      state.confirmed = { liked, likeCount, partnerLiked: likeCount > Number(liked) }
      this.setData({ likeUnavailable: false, ...(!this.data.liking ? this.likeView(state.confirmed) : {}) })
    }
    this.openerChannel?.on('timelineLikeChanged', this.timelineLikeListener)
    syncTheme(this)
    this.onThemeBoundary()
    if (!this.momentId) {
      this.setData({ found: false, loading: false, loadError: '' })
      return
    }
    this.fromCurated = opt.fromCurated === '1' && !this.dayMemoryEvent && !!this.openerChannel
    if (this.fromCurated && this.openerChannel) {
      const openingScope = this.curatedBookScope()
      this.curatedBookListener = book => {
        if (this.bootState === 'unloaded' || this.bootState === 'redirecting' || this.curatedBook ||
            (this.commentState && !this.isActiveCommentState(this.commentState)) ||
            typeof book?.bookTitle !== 'string' || !book.bookTitle.trim() || !Array.isArray(book.ids) ||
            !book.ids.includes(this.momentId) || book.ids.some(id => typeof id !== 'string' || !id.trim())) return
        const scope = this.curatedBookScope()
        const owner = book.owner === undefined ? openingScope ?? scope
          : Array.isArray(book.owner) ? JSON.stringify(book.owner) : book.owner
        if (book.owner !== undefined && (typeof owner !== 'string' || !owner)) return
        if (scope && owner !== scope) return
        this.curatedBook = { title: book.bookTitle.trim(), ids: [...new Set(book.ids)], owner }
        if (!scope) return
        this.neighborPosition = null
        this.failedInteractions.neighbors = false
        this.setData({ curatedBookTitle: book.bookTitle.trim(), hasNeighborContext: true, neighborContextStatus: 'idle',
          ...(!this.failedInteractions.likes ? { interactionError: '' } : {}),
          ...(!this.data.sameDayRelated && this.data.item?.id === this.momentId && !this.data.item.isSystem
            ? this.dayMemoryNeighbors(this.momentId) : {}),
        })
      }
      this.openerChannel.on('curatedBook', this.curatedBookListener)
    }
    if (opt.fromHomePhoto === '1' && this.openerChannel) {
      this.homePhotoListener = (id, fileID, isCurrent) => {
        if (!this.homePhotoListener || id !== this.momentId || typeof fileID !== 'string' || !fileID ||
            typeof isCurrent !== 'function' || !isCurrent()) return
        this.stopHomePhotoListener()
        this.homePhoto = { fileID, isCurrent }
        this.tryOpenHomePhoto()
      }
      this.openerChannel.on('homePhotoAlbum', this.homePhotoListener)
    }
    if (opt.fromAlbumPhoto === '1' && this.openerChannel) {
      this.albumOriginalPhotoListener = (id, fileID, isCurrent) => {
        if (this.albumOriginalPhoto || id !== this.momentId || !fileID || !isCurrent()) return
        this.albumOriginalPhoto = { id, fileID, isCurrent }
        const albumOriginalPhotoPosition = this.albumPhotoPosition(this.currentMedia(), id)
        if (albumOriginalPhotoPosition) {
          this.stopLivePlayback()
          this.setData({ albumOriginalPhotoPosition, galleryIndex: albumOriginalPhotoPosition - 1 })
        }
      }
      this.openerChannel.on('albumOriginalPhoto', this.albumOriginalPhotoListener)
    }
    if (this.dayMemoryEvent) {
      // EventChannel can replay an early event or deliver it after the detail loads.
      this.dayMemoryListener = context => {
        if (this.bootState === 'unloaded' || this.bootState === 'redirecting' || this.dayMemoryContext ||
            typeof context?.owner !== 'string' || !context.owner || typeof context.date !== 'string' ||
            !/^\d{4}-\d{2}-\d{2}$/.test(context.date) || !Array.isArray(context.ids) ||
            !context.ids.includes(this.momentId) || context.ids.some(id => typeof id !== 'string' || !id)) return
        const date = new Date(`${context.date}T00:00:00Z`)
        if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== context.date) return
        if (this.dayMemoryEvent === 'recapDayMemoryContext') {
          const filters = this.neighborFilters
          if (!filters || typeof filters !== 'object' || filters.year !== date.getUTCFullYear() || filters.month !== date.getUTCMonth() + 1) return
        }
        const monthDay = context.historyMonthDay
        if (monthDay !== undefined && (this.dayMemoryEvent !== 'onThisDayContext' ||
          typeof monthDay !== 'string' || !/^(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/.test(monthDay))) return
        const media = context.media
        if (media !== undefined && (this.dayMemoryEvent !== 'recapDayMemoryContext' ||
          typeof media !== 'string' || !Object.prototype.hasOwnProperty.call(RECAP_DAY_MEDIA_FIELDS, media))) return
        const openAtPlayer = context.openAtPlayer === true && (media === '语音' || media === '视频')
        const snapshot: DayMemoryContext = { owner: context.owner, date: context.date, ids: [...new Set(context.ids)],
          ...(monthDay ? { historyMonthDay: monthDay } : {}), ...(media ? { media } : {}),
          ...(openAtPlayer ? { openAtPlayer: true } : {}) }
        if (this.bootState === 'ready') this.acceptDayMemoryContext(snapshot)
        else this.pendingDayMemoryContext = snapshot
      }
      this.openerChannel?.on(this.dayMemoryEvent, this.dayMemoryListener)
    }
    return this.loadPage()
  },

  onThemeBoundary() {
    const darkroom = getThemeId?.() === 'darkroom'
    if (this.data.darkroom !== darkroom) this.setData({ darkroom })
  },

  async onShow(): Promise<void> {
    const returningFromPreview = this.previewingImage || this.data.postcardOpen || this.data.filmPhotos.length > 0 || this.savingPhotoDialog
    this.previewingImage = false
    if (this.bootState === 'unloaded') return
    syncTheme(this)
    this.onThemeBoundary()
    const returning = this.refreshOnShow || (returningFromPreview &&
      (this.previewDeletionRevision !== momentDeletionRevision || !!this.pendingEditRefresh))
    const sameDayCompose = returning ? this.sameDayCompose : null
    this.refreshOnShow = false
    if (this.data.sameDayTimelineDate) {
      const session = this.visitSession?.getCurrent()
      if (!session && this.data.sameDayMemories) this.updateSameDayMemories(null)
      if (session) this.refreshDetailAuthors(session.couple)
      return
    }
    if (returning) {
      this.clearChildNavigation()
      sameDayCompose?.cancel()
      this.sameDayCompose = null
      this.cancelVisitHandoff?.()
      this.cancelVisitHandoff = undefined
      // switchTab 本身也会触发 onHide，只有重新显示详情时才取消待定交接。
      this.cancelAllMomentsNavigation?.()
      this.cancelAllMomentsNavigation = undefined
    }
    if (this.bootState === 'ready') {
      const context = this.dayMemoryContext
      if (context && !this.isDayMemoryOwner(context)) return this.loadPage()
      let scopeChanged = false
      if (this.commentState) {
        try {
          scopeChanged = this.commentState.draftKey !== commentDraftKey(this.momentId) ||
            this.commentState.role !== getIdentity().role
        } catch {
          this.loadRevision++
          this.activeLoadRevision = null
          this.commentDeleteConfirmation = null
          this.stopFollowingComment?.()
          this.commentState = null
          if (this.curatedBookListener) this.clearCuratedBook()
          cancelCuratedSheet(this)
          this.setData({ postcardOpen: false, postcardImageUrl: '', postcardExpectPhoto: false, filmPhotos: [], commentStampOpen: false })
          this.bootState = 'pending'
          this.resetPlaceMemories()
          this.updateSameDayMemories(null, false)
          this.setData({
            found: false, item: null, canInteract: false, expandedCommentRequestId: '',
            commentResponseOrigin: null, commentResponseSent: false,
            commentInputRevision: this.data.commentInputRevision + 1,
            ...commentDraftView({ text: '', revision: 0, pending: [] }),
          })
          return this.loadPage()
        }
      }
      if (!scopeChanged && returning) this.refreshDetailAuthors(readAuthorCouple())
      if (returning && !this.data.loading) {
        const editRefresh = this.refreshAfterMomentEdit()
        if (editRefresh) return editRefresh
      }
      const sameDay = this.data.sameDayMemories
      if (!scopeChanged && sameDayCompose?.opened && sameDayCompose.canReturn() && !this.data.loading) {
        if (this.data.commentSubmitting || this.data.liking) await this.loadPage(true)
        if (!this.isCurrentSameDay(this.data.sameDayRevision) || this.data.sameDayMemories !== sameDay) return
        if (!sameDayCompose.direct) this.scrollMoreSheetTo('detail-same-day')
        if (sameDay?.expanded && sameDay.originId === this.momentId && sameDayCompose.savedOnSameDay) {
          return this.loadSameDayMemories({ ...sameDay, continuation: undefined, failedId: '' })
        }
        return
      }
      if (returning && !scopeChanged && this.returnReadRevision === this.loadRevision) {
        // 旧返页读可能早于对端编辑，不能合并到同一在途云请求。
        return this.loadAll(this.momentId, true)
      }
      if (!scopeChanged && returningFromPreview && !returning && this.data.found && !this.data.loadError) {
        this.refreshDetailAuthors(readAuthorCouple())
        return
      }
      if (!scopeChanged && (this.data.loading || (!returning && this.activeLoadRevision !== null))) return
      return this.loadPage(returning && !scopeChanged)
    }
    return this.loadPage()
  },

  onEntryNavigationFailed() {
    if (this.bootState === 'unloaded' || this.bootState === 'ready') return
    this.bootState = 'pending'
    this.showLoadError('暂时连不上，请稍后重试')
  },

  async loadPage(preserveMediaOnReturn = false): Promise<void> {
    if (!this.momentId) return
    if (this.bootState === 'ready') return this.loadAll(this.momentId, preserveMediaOnReturn)
    if (this.bootState !== 'pending') return

    this.bootState = 'starting'
    this.setData({ loading: true })
    const state = await ensureCloudReadyState(() => this.bootState === 'starting').catch(() => 'offline')
    if (this.bootState !== 'starting') return
    if (state === 'redirecting') {
      this.cancelHomePhoto()
      this.bootState = 'redirecting'
      this.setData({ loadError: '' })
      return
    }
    if (state === 'offline') {
      this.bootState = 'pending'
      this.showLoadError('暂时连不上，请稍后重试')
      return
    }
    this.bootState = 'ready'
    const context = this.pendingDayMemoryContext
    this.pendingDayMemoryContext = null
    if (context) this.acceptDayMemoryContext(context)
    return this.loadAll(this.momentId)
  },

  acceptDayMemoryContext(context: DayMemoryContext) {
    if (!this.isDayMemoryOwner(context) || (this.commentState && !this.isActiveCommentState(this.commentState))) return
    this.dayMemoryContext = context
    if (this.dayMemoryListener) this.openerChannel?.off(this.dayMemoryEvent, this.dayMemoryListener)
    this.dayMemoryListener = null
    const moment = this.dayMemoryMoment
    this.dayMemoryMoment = null
    if (context.openAtPlayer) this.albumDayPlayerId = this.momentId
    this.setData({
      dayMemoryList: this.dayMemoryEvent !== 'recapDayMemoryContext',
      ...(moment ? this.dayMemoryDetailNeighbors(this.momentId, moment) : {}),
    }, moment && context.openAtPlayer ? () => this.tryOpenAlbumDayPlayer() : undefined)
  },

  tryOpenAlbumDayPlayer() {
    const id = this.albumDayPlayerId
    const context = this.dayMemoryContext
    const navigation = this.neighborNavigation
    if (!id || id !== this.momentId || this.refreshOnShow || this.data.loading ||
        (navigation && navigation.target !== id) || !context || !this.isDayMemoryOwner(context)) return
    const item = this.visibleMoment()
    if (item?.id !== id) return
    const matches = context.ids.includes(id)
    const video = context.media === '视频'
    // The video anchor mounts only once its URL or retry control is rendered.
    if (matches && video && this.mediaState?.video.fileID && !item.videos.length) return
    this.albumDayPlayerId = ''
    if (matches && (video ? item.videos.length : item.voiceFileID)) {
      wx.pageScrollTo?.({ selector: video ? '#detail-video-player' : '#detail-voice-player', duration: 0 })
    }
  },

  curatedBookScope() {
    try {
      const { openid, role } = getIdentity()
      const coupleId = getCouple()?.id
      return coupleId ? JSON.stringify([openid, role, coupleId]) : null
    } catch {
      return null
    }
  },

  clearCuratedBook() {
    if (this.curatedBookListener) this.openerChannel?.off('curatedBook', this.curatedBookListener)
    this.curatedBookListener = null
    this.curatedBook = null
    this.fromCurated = false
    this.setData({ curatedBookTitle: '', hasNeighborContext: false, prevId: '', nextId: '', navIndex: 0, navTotal: 0 })
  },

  isDayMemoryOwner(context: DayMemoryContext) {
    try {
      if (this.dayMemoryEvent === 'anniversaryMemoryContext') return getAnniversaryScope() === context.owner
      const { openid, role } = getIdentity()
      const coupleId = getCouple()?.id
      return !!coupleId && JSON.stringify([openid, role, coupleId]) === context.owner
    } catch {
      return false
    }
  },

  dayMemoryNeighbors(id: string) {
    const ids = this.dayMemoryContext?.ids ?? this.curatedBook?.ids ?? []
    const index = ids.indexOf(id)
    return index === -1
      ? { prevId: '', nextId: '', navIndex: 0, navTotal: 0 }
      : { prevId: ids[index - 1] ?? '', nextId: ids[index + 1] ?? '', navIndex: index + 1, navTotal: ids.length }
  },

  belongsToDayMemory(moment: Moment, date: string) {
    if (this.dayMemoryEvent === 'onThisDayContext') return belongsToOnThisDay(moment, date, this.dayMemoryContext?.historyMonthDay)
    if (moment.kind === 'system' || moment.momentDate !== date) return false
    const media = this.dayMemoryContext?.media
    if (!media) return true
    const field = RECAP_DAY_MEDIA_FIELDS[media]
    if (field === 'voices') return Array.isArray(moment.voices) && moment.voices.some(voice => voice?.fileID)
    const items = moment[field]
    return Array.isArray(items) && items.length > 0
  },

  dayMemoryDetailNeighbors(id: string, moment: Moment | null) {
    const context = this.dayMemoryContext
    if (context && (moment?.id !== id || !this.belongsToDayMemory(moment, context.date))) {
      context.ids = context.ids.filter(candidate => candidate !== id)
    }
    if (this.curatedBook && !this.data.sameDayRelated && (moment?.id !== id || moment.kind === 'system')) {
      this.curatedBook.ids = this.curatedBook.ids.filter(candidate => candidate !== id)
    }
    return this.dayMemoryNeighbors(id)
  },

  async loadAll(id: string, preserveMediaOnReturn = false, selectedMoment?: Moment | null,
    selectedNeighbors?: Awaited<ReturnType<typeof getMomentNeighbors>> | null, afterEdit = false,
    selectedDetail?: MomentDetailSnapshot, fresh = false): Promise<void> {
    this.clearCapsuleRefresh()
    this.moreScrollRevision++
    this.commentDeleteConfirmation = null
    this.commentActions = null
    if (this.data.moreOpen) this.setData({ moreOpen: false, moreScrollTarget: '' })
    this.pauseDetailVideo()
    this.stopLivePlayback()
    this.dayMemoryMoment = null
    if (this.albumDayPlayerId !== id) this.albumDayPlayerId = ''
    if (this.homeVoiceMomentId !== id) this.homeVoiceMomentId = ''
    const context = this.dayMemoryContext
    if (context && !this.isDayMemoryOwner(context)) {
      this.albumDayPlayerId = ''
      // Keep the owner binding so a later onShow cannot reopen this ID in another space.
      this.stopFollowingComment?.()
      context.ids = []
      this.loadRevision++
      this.activeLoadRevision = null
      this.stopVoice()
      this.hideMomentShareMenu()
      this.resetPlaceMemories()
      if (this.data.sameDayMemories) this.updateSameDayMemories(null, false)
      this.setData({
        found: false, loading: false, loadError: '', dayMemoryUnavailable: true,
        item: null, canEdit: false, canInteract: false, prevId: '', nextId: '', navIndex: 0, navTotal: 0,
      })
      return
    }
    const hideRevision = this.hideRevision
    const scopeChanged = this.commentState !== null && !this.isActiveCommentState(this.commentState)
    const book = this.curatedBook
    if (scopeChanged && this.curatedBookListener) this.clearCuratedBook()
    else if (book) {
      const owner = this.curatedBookScope()
      if (!owner || (book.owner !== null && book.owner !== owner)) this.clearCuratedBook()
      else {
        book.owner = owner
        if (!this.data.curatedBookTitle) this.setData({ curatedBookTitle: book.title, hasNeighborContext: true })
      }
    }
    const previousVisit = this.visitSession
    const identity = getIdentity()
    this.visitSession = captureCoupleWriteSession?.()
    this.myRole = identity.role
    this.myOpenid = identity.openid
    this.stopVoice()
    const current = !scopeChanged && preserveMediaOnReturn && this.data.item?.id === id ? this.currentMedia() : null
    const keepOnReadFailure = current !== null && !afterEdit
    const needsMediaRetry = () =>
      (!this.data.mediaLoading && current?.livePhotos.some(({ cover }) => cover.failed)) ||
      current?.images.some(image => image.failed && image.src)
    const hadMediaRetry = needsMediaRetry()
    const sourcesAtReadStart = current ? this.mediaSources(current).map(source => ({
      source, key: source.key, failed: source.failed,
    })) : []
    const mediaKeyAtReadStart = this.mediaKey
    const revision = ++this.loadRevision
    this.returnReadRevision = keepOnReadFailure && selectedMoment === undefined ? revision : null
    this.momentDeleteConfirmation = null
    // 返回时旧媒体仍显示，详情读完前继续接收这些节点的操作和回调。
    if (current) current.revision = revision
    this.activeLoadRevision = revision
    const switching = scopeChanged || this.data.item?.id !== id
    const filters = this.neighborFilters
    const { sameDayMemories, sameDayRelated } = this.data
    if (sameDayMemories && (scopeChanged || !previousVisit?.getCurrent() || (!sameDayRelated && sameDayMemories.originId !== id))) {
      this.updateSameDayMemories(null, false)
    } else {
      this.retireSameDayActions()
    }
    const reportsPlaceMembership = this.data.placeChild || (typeof filters === 'object' && (filters.locationKey || filters.locationName))
    const month = typeof filters === 'object' && filters.year && filters.month && Object.keys(filters).length === 2
      ? `${filters.year}-${String(filters.month).padStart(2, '0')}` : ''
    const { navIndex, navTotal } = this.data
    const keepMonthPosition = preserveMediaOnReturn && !switching && this.data.found &&
      !this.dayMemoryEvent && !this.data.recapMediaScope && !!month && navIndex > 0 && !peekMomentsListStale()
    if (switching) {
      this.resetPlaceMemories()
      if (this.data.found) this.hideMomentShareMenu()
    }
    const commentState = this.prepareComments(id)
    this.pendingEditRefresh = null
    this.stopFollowingMomentEdits ??= followMomentEdits(editedId => {
      const scope = this.commentState
      if (!scope || !this.isActiveCommentState(scope)) return
      if (this.data.sameDayMemories?.openingId === editedId) this.retireSameDayActions()
      this.neighborEditRevision++
      const navigation = this.neighborNavigation
      if (navigation && (navigation.target === editedId || this.data.recapMediaScope)) navigation.edited = true
      if (editedId !== this.momentId || editedId !== scope.momentId) {
        const panel = this.data.placeMemories
        // A pending page can still return a summary we have never displayed.
        if (panel.status === 'loading' || panel.items.some(memory => memory.id === editedId)) this.resetPlaceMemories()
        return
      }
      this.pendingEditRefresh = scope
      // 等旧快照完成，避免新读取复用在途的相同云查询。
      if (!this.data.loading) void this.refreshAfterMomentEdit()
    })
    const deletionKey = momentDeletionKey(commentState)
    const deletion = this.followMomentDeletion(commentState)
    if (scopeChanged) this.pendingLikeWrites.clear()
    const resetLikes = scopeChanged || this.likeState?.momentId !== id
    if (switching) this.clearCapsuleBurst()
    if (resetLikes) this.clearMutualLikeGlow()
    const pendingLike = this.pendingLikeWrites.get(id)
    if (!this.likeState || resetLikes) {
      this.likeState = pendingLike?.state ?? {
        momentId: id, writeRevision: 0, hasConfirmed: false, confirmed: { liked: false, likeCount: 0, partnerLiked: false },
      }
    }
    const likeState = this.likeState
    this.failedInteractions = { likes: false, neighbors: false }
    this.neighborPosition = null
    // 快照返回时合并本次加载期间完成的评论操作。
    const changes = new Map<string, CommentVO | null>()
    commentState.changes = changes
    this.searchMatchScroll = null
    this.setData({
      loading: true, dayMemoryUnavailable: false, interactionError: '', neighborContextStatus: 'idle',
      neighborMomentRevision: revision,
      ...(this.data.searchMatchIndex >= 0 ? { searchMatchIndex: -1 } : {}),
      likeUnavailable: !likeState.hasConfirmed || !!likeState.uncertain,
      ...(switching || !commentState.readPages ? { commentsStatus: 'loading' as const } : {}),
      // 回读期间保留上次确认的月内位置，邻条查询完成后再启用翻页。
      ...(switching || !this.dayMemoryEvent ? {
        prevId: '', nextId: '', navIndex: keepMonthPosition ? navIndex : 0,
        navTotal: keepMonthPosition ? navTotal : 0, outsideTag: false,
      } : {}),
      ...(switching ? {
        postcardOpen: false, postcardImageUrl: '', postcardExpectPhoto: false, filmPhotos: [],
        found: false, item: null, canEdit: false, canInteract: false, loadedImgs: {}, mediaError: '', mediaRetryKey: '',
        commentReadingReturn: null, commentResponseLink: null, commentResponseLinkVisible: false,
      } : {}),
      ...(resetLikes ? { ...this.likeView(pendingLike?.optimistic ?? likeState.confirmed), liking: !!pendingLike } : {}),
    })
    let detailReadComplete = false
    try {
      const readMoment = () => fresh || this.data.recapMediaScope ? getMoment(id, { fresh: true })
        : keepOnReadFailure ? this.readSharedMoment('detail', commentState.draftKey, options => getMoment(id, options))
          : getMoment(id)
      const includeNeighbors = !this.dayMemoryEvent && !this.data.sameDayRelated && !this.curatedBook && !this.fromCurated
      const likeWriteRevision = likeState.writeRevision
      const neighborEditRevision = this.neighborEditRevision
      const deletionRevision = momentDeletionRevision
      let detail = selectedDetail
      let neighborRead: Promise<MomentNeighbors> | undefined
      if (this.confirmedMomentDeletionKey !== deletionKey && selectedMoment === undefined && typeof getMomentDetail === 'function') {
        const read = (options?: { fresh?: boolean }) => getMomentDetail(id, {
          ...options, filters, includeNeighbors,
        })
        detail = fresh || this.data.recapMediaScope || afterEdit ? await read({ fresh: true })
          : keepOnReadFailure ? await this.readSharedMoment('detail', commentState.draftKey, read) : await read()
        if (revision !== this.loadRevision) return
        if (!this.isActiveCommentState(commentState)) {
          if (!this.refreshOnShow) return this.onShow()
          return
        }
        if (!detail && this.confirmedMomentDeletionKey !== deletionKey) {
          if (includeNeighbors) {
            const readNeighbors = (options?: { fresh?: boolean }) => getMomentNeighbors(id, filters, undefined, options)
            neighborRead = this.data.recapMediaScope ? readNeighbors({ fresh: true })
              : hasNeighborFilters(filters) ? this.readSharedMoment('neighbors', commentState.draftKey, readNeighbors) : readNeighbors()
            void neighborRead.catch(() => undefined)
          }
        }
      }
      const m = this.confirmedMomentDeletionKey === deletionKey ? null
        : detail ? detail.moment : selectedMoment === undefined ? await readMoment() : selectedMoment
      if (this.returnReadRevision === revision) this.returnReadRevision = null
      if (revision !== this.loadRevision) return
      const context = this.dayMemoryContext
      if (context && !this.isDayMemoryOwner(context)) return this.loadPage()
      if (!this.isActiveCommentState(commentState)) {
        if (!this.refreshOnShow) return this.onShow()
        return
      }
      if (this.pendingEditRefresh === commentState && this.refreshOnShow) return this.setData({ loading: false })
      const editRefresh = this.refreshAfterMomentEdit()
      if (editRefresh) return editRefresh
      if (m === undefined) throw new Error('未收到回忆详情，请重试')
      detailReadComplete = true
      if (m === null && deletion) {
        this.confirmedMomentDeletionKey = deletionKey
        this.stopFollowingMomentDeletion?.()
        finishMomentDeletion(deletionKey, id, deletion, 'confirmed')
      } else if (m && deletion?.status === 'unconfirmed' && !deletion.hadUncertainWrite) {
        finishMomentDeletion(deletionKey, id, deletion, 'rejected')
      }
      const navigation = this.dayMemoryDetailNeighbors(id, m)
      if (m === null) {
        this.albumDayPlayerId = ''
        this.homeVoiceMomentId = ''
        if (this.data.sameDayRelated) this.removeSameDayMemory(id)
        else if (this.data.sameDayMemories) this.updateSameDayMemories(null, false)
        if (this.data.recapMediaScope) markMomentsListStale()
        this.cancelHomePhoto()
        if (reportsPlaceMembership && !deletion && this.confirmedMomentDeletionKey !== deletionKey) {
          this.openerChannel?.emit('placeMembershipObserved', id, '', '')
        }
        this.resetPlaceMemories()
        this.hideMomentShareMenu()
        this.setData({
          found: false, loading: false, loadError: '', item: null, canEdit: false, canInteract: false,
          momentDeletionStatus: '', ...navigation,
        })
        return
      }
      const isSystem = m.kind === 'system'
      const momentDate = m.momentDate || momentDateOf(m)
      const calendarDate = new Date(`${momentDate}T00:00:00Z`)
      const hasCalendarDate = momentDate >= '1000-01-01' && Number.isFinite(calendarDate.getTime()) &&
        calendarDate.toISOString().slice(0, 10) === momentDate
      const businessTime = new Date(Number.isFinite(m.createdAt) && m.createdAt > 0 ? m.createdAt + BEIJING_OFFSET_MS : NaN)
      let time = ''
      let publishedDate = ''
      if ((hasCalendarDate || momentDate === UNKNOWN_MOMENT_DATE) && businessTime.getUTCFullYear() <= 9999) {
        const publishDay = businessTime.toISOString().slice(0, 10)
        if (hasCalendarDate && momentDate !== publishDay) {
          time = '补记'
          if (m.momentDate && !isSystem) {
            const year = momentDate.slice(0, 4) === publishDay.slice(0, 4) ? '' : `${businessTime.getUTCFullYear()}年`
            publishedDate = `${year}${businessTime.getUTCMonth() + 1}月${businessTime.getUTCDate()}日`
          }
        } else {
          time = `${String(businessTime.getUTCHours()).padStart(2, '0')}:${String(businessTime.getUTCMinutes()).padStart(2, '0')}`
        }
      }

      const date = hasCalendarDate
        ? `${calendarDate.getUTCFullYear()}年${calendarDate.getUTCMonth() + 1}月${calendarDate.getUTCDate()}日`
        : '日期未知'
      const dateLabel = time ? date + ' · ' + time : date

      // 也保留慢读期间才报错、开始重签或已经重签成功的媒体。
      const sourcesToKeep = new Set(sourcesAtReadStart.filter(({ source, key, failed }) =>
        source.key !== key || (source.failed && (source.resolving || !failed)),
      ).map(({ source }) => source))
      const previousMedia = hadMediaRetry || needsMediaRetry() || sourcesToKeep.size ||
        this.mediaKey !== mediaKeyAtReadStart ? current : null
      const source = (fileID: string): MediaSource => ({
        fileID, src: detail?.signedMediaUrls?.[fileID] || peekStoreCachedUrl?.(fileID) || '',
        key: ++this.mediaKey, failed: false,
      })
      this.coverMomentDate = momentDate
      this.coverUnlockDate = m.unlockDate || ''
      const capsuleLocked = m.capsuleLocked === true
      const capsuleUnlocked = !capsuleLocked && m.capsuleUnlocked === true
      const hideMedia = isSystem || capsuleLocked
      const freshMedia: MediaState = {
        revision,
        images: hideMedia ? [] : m.images.map(source),
        video: source(hideMedia ? '' : m.videos?.[0] ?? ''),
        videoCover: source(hideMedia ? '' : m.videoCover ?? ''),
        livePhotos: hideMedia ? [] : (m.livePhotos ?? []).map(photo => ({ ...photo, cover: source(photo.cover) })),
      }
      // 返回仍读取详情。媒体清单未变时，保留图片节点和正在进行的原位重试。
      const reuseMedia = previousMedia &&
        previousMedia.video.fileID === freshMedia.video.fileID &&
        previousMedia.videoCover.fileID === freshMedia.videoCover.fileID &&
        previousMedia.images.length === freshMedia.images.length &&
        previousMedia.images.every((image, index) => image.fileID === freshMedia.images[index].fileID) &&
        previousMedia.livePhotos.length === freshMedia.livePhotos.length &&
        previousMedia.livePhotos.every((photo, index) => {
          const fresh = freshMedia.livePhotos[index]
          return photo.cover.fileID === fresh.cover.fileID && photo.video === fresh.video && photo.duration === fresh.duration
        })
      const loadedImgs: Record<number, boolean> = {}
      // 清单变动后，仍存在的重试目标继续使用原对象接收回执。
      if (!reuseMedia && current) {
        for (const field of ['video', 'videoCover'] as const) {
          const previous = current[field]
          if (sourcesToKeep.has(previous) && previous.fileID === freshMedia[field].fileID) freshMedia[field] = previous
        }
        // 普通图可以移位，同一文件的重复项按出现顺序一一匹配。
        const remainingImages = [...current.images]
        freshMedia.images = freshMedia.images.map(source => {
          const match = remainingImages.findIndex(image => image.fileID === source.fileID)
          if (match < 0) return source
          const [image] = remainingImages.splice(match, 1)
          // 移位后仍保留已显示的原位重试入口。
          if (image.failed && image.src) return image
          if (!sourcesToKeep.has(image)) {
            // A photo opened from home may still be lazy-loading in the detail behind the viewer.
            if (image.failed || !image.src) return source
            if (!image.previewSrc && !image.failedPreviewSrc && image.fileID.startsWith('cloud://')) {
              const cached = peekCachedUrl(image.fileID)
              if (cached !== image.src && (!cached || !this.data.loadedImgs[image.key])) return source
            }
          }
          if (this.data.loadedImgs[image.key]) loadedImgs[image.key] = true
          return image
        })
        // WXML 以视频标识实况组件，封面回执还需匹配该组件原有的封面文件。
        const remainingLivePhotos = [...current.livePhotos]
        for (const photo of freshMedia.livePhotos) {
          const match = remainingLivePhotos.findIndex(previous =>
            previous.video === photo.video && previous.cover.fileID === photo.cover.fileID)
          if (match < 0) continue
          const [previous] = remainingLivePhotos.splice(match, 1)
          if (sourcesToKeep.has(previous.cover)) photo.cover = previous.cover
        }
      }
      const media = reuseMedia ? previousMedia : freshMedia
      for (const image of media.images) {
        image.thumbnail = m.imagePreviews?.find(row => row.image === image.fileID)?.fileID
      }
      for (const image of media.images) {
        if (!image.fileID.startsWith('cloud://') || image.failed || image.failedPreviewSrc ||
            image.src === image.failedImageSrc || (!image.previewSrc && !this.data.loadedImgs[image.key])) continue
        // Refresh the viewer URL without remounting its tile or losing the last known URL on cache eviction.
        const cached = peekCachedUrl(image.fileID)
        if (!cached) continue
        if (image.previewSrc) image.previewSrc = cached
        else image.cachedPreviewSrc = cached === image.src ? undefined : cached
      }
      if (this.imagePreview && !media.images.includes(this.imagePreview.image)) this.imagePreview = null
      const sourcesToLoad = reuseMedia ? [] : this.mediaSources(media).filter(source => source.fileID && !source.src && !source.failed)
      this.mediaState = media

      const voices = capsuleLocked ? [] : (m.voices ?? []).filter(voice => voice?.fileID)
      const previousItem = switching ? null : this.data.item
      let voiceIndex = 0
      if (previousItem?.voiceFileID) {
        const { voiceIndex: previousIndex, voiceFileID: previousFileID } = previousItem
        // Keep the selected recording when an edit moves it to another position.
        voiceIndex = voices[previousIndex]?.fileID === previousFileID ? previousIndex
          : Math.max(0, voices.findIndex(voice => voice.fileID === previousFileID))
      }
      const selectedVoice = voices[voiceIndex]
      const voiceFileID = selectedVoice?.fileID ?? ''
      const location = typeof m.location?.name === 'string' ? m.location.name : ''
      const address = typeof m.location?.address === 'string' ? m.location.address.trim() : ''
      const coordinates = isSystem ? null : locationCoordinates(m.location)
      const visitLocation = coordinates && (location.trim() || address)
        ? { ...m.location, ...coordinates, name: location.trim(), address } : null
      const content = capsuleLocked ? '' : (m.content || '').trim()
      const writeSession = this.visitSession?.getCurrent()
      const couple = readAuthorCouple()
      const capsuleKey = JSON.stringify([writeSession?.coupleId || couple?.id || '', m.id])
      const mood = !capsuleLocked && m.mood ? moodStamps[m.mood] : undefined
      const item: DetailVO = {
        id: m.id, capsuleLocked, capsuleUnlocked, capsuleKey, capsuleDaysLeft: m.capsuleDaysLeft ?? 0,
        capsuleDate: capsuleDateLabel(m.unlockDate),
        sealedDate: capsuleLocked && businessTime.getUTCFullYear() <= 9999
          ? capsuleDateLabel(businessTime.toISOString().slice(0, 10)) : capsuleLocked ? date : '',
        dateLabel,
        publishedDate,
        sameDayDate: !isSystem && hasCalendarDate && !this.dayMemoryEvent && !this.data.recapMediaScope ? momentDate : '',
        content,
        searchMatch: isSystem || this.data.sameDayRelated ? null : captionSearchMatch(content, filters),
        ...this.mediaView(media),
        voices,
        voiceIndex,
        voiceFileID,
        voiceDuration: selectedVoice?.duration ?? 0,
        voiceElapsedSeconds: 0,
        voicePlaying: false,
        voiceLoading: false,
        voiceNotice: previousItem?.voiceFileID === voiceFileID ? previousItem.voiceNotice : '',
        role: m.authorRole,
        author: isSystem ? '' : resolveAuthorName(couple, m.authorRole, this.myRole),
        authorAvatar: isSystem ? '' : resolveAuthorAvatar(couple, m.authorRole),
        authorIsMe: !isSystem && m.authorRole === this.myRole,
        location,
        locationAddress: address === location ? '' : address,
        locationKey: isSystem ? '' : m.locationKey ?? legacyLocationKey(m.location),
        visitLocation,
        partnerDraftDate: !isSystem && hasCalendarDate && (m.authorRole === 'A' || m.authorRole === 'B') &&
          m.authorRole !== this.myRole && writeSession && canRecordOnDate(momentDate, writeSession.couple?.startDate) ? momentDate : '',
        legacyLocation: m.locationKey === undefined,
        tag: isSystem ? undefined : m.tag,
        tagLabel: tagLabel(m.tag),
        isSystem,
      }
      if (switching) {
        if (!isSystem && reportsPlaceMembership) {
          this.openerChannel?.emit('placeMembershipObserved', id, item.locationKey, item.location)
        }
      } else {
        const previous = this.data.item
        if (previous) this.emitPlaceMembershipChange(this.openerChannel, previous, item.locationKey, item.location)
        if (item.locationKey !== previous?.locationKey || item.legacyLocation !== previous?.legacyLocation) {
          this.resetPlaceMemories()
        }
      }
      const sameDay = this.data.sameDayMemories
      if (sameDay && this.data.sameDayRelated) {
        if (sameDay.date !== item.sameDayDate) this.removeSameDayMemory(id)
        else if (afterEdit || selectedMoment !== undefined) {
          const author = item.author
          const preview = sameDayPreview(author, content, {
            hasPhoto: !!m.images?.length,
            hasLive: !!m.livePhotos?.length,
            hasVideo: !!m.videos?.length,
            hasVoice: !!voices.length,
          })
          this.updateSameDayMemories({ ...sameDay, items: sameDay.items.map(memory => memory.id === id
            ? { ...memory, authorRole: m.authorRole, author, ...preview } : memory) })
        }
      } else if (sameDay && (sameDay.date !== item.sameDayDate || afterEdit)) {
        this.updateSameDayMemories(null, false)
      }
      if (this.dayMemoryEvent && !this.dayMemoryContext) this.dayMemoryMoment = m
      const showHomeDay = !this.refreshOnShow && !!this.homeSameDayDate && this.homeSameDayDate === item.sameDayDate
      if (!this.refreshOnShow) this.homeSameDayDate = ''
      const openAtAlbumDayPlayer = this.albumDayPlayerId === id && this.dayMemoryContext?.ids.includes(id)
      const returnToSameDayPanel = switching && !!selectedMoment && !!this.data.sameDayMemories?.expanded &&
        this.data.sameDayMemories.originId === id && !this.data.sameDayRelated
      if (this.data.item?.capsuleKey !== capsuleKey || !capsuleUnlocked) this.clearCapsuleBurst()
      const openingSameCapsule = this.data.capsuleOpening && this.data.item?.capsuleKey === capsuleKey && capsuleUnlocked
      const capsuleCover = capsuleUnlocked && (openingSameCapsule || this.data.capsuleBurst
        ? this.data.capsuleCover
        : !openedCapsules.has(capsuleKey) && !readOpenedCapsules().includes(capsuleKey))
      const albumOriginalPhotoPosition = this.albumPhotoPosition(media, id)
      const canInteract = !isSystem && !capsuleLocked && !capsuleCover
      const freshPolaroid = !previousItem && !capsuleLocked && !capsuleCover && !!media.images.length &&
        typeof consumeFreshPublishPolaroid === 'function' && consumeFreshPublishPolaroid(item.id)
      this.setData({
        polaroidDeveloping: freshPolaroid || (!!previousItem && !capsuleLocked && this.data.polaroidDeveloping),
        capsuleCover, capsuleOpening: openingSameCapsule,
        capsuleRevealed: !!previousItem && !capsuleCover && this.data.capsuleRevealed,
        moodLabel: mood?.label || '', moodIcon: mood?.icon || '',
        moreOpen: showHomeDay || returnToSameDayPanel,
        moreScrollTarget: '',
        found: true, loading: false, loadError: '', item, canInteract,
        albumOriginalPhotoPosition,
        galleryIndex: switching ? Math.max(0, albumOriginalPhotoPosition - 1) : Math.min(this.data.galleryIndex, Math.max(0, item.photoCount - 1)),
        // Button positions from the pending read still refer to the old recording list.
        voiceControlRevision: this.data.voiceControlRevision + 1,
        canEdit: !isSystem && m.authorRole === this.myRole,
        ...(isSystem ? { comments: [], commentsAfterGap: [] } : {}),
        ...navigation, outsideTag: false,
        ...(keepMonthPosition && !isSystem && momentDateOf(m).startsWith(`${month}-`) ? { navIndex, navTotal } : {}),
        ...(!reuseMedia ? {
          loadedImgs, mediaLoading: sourcesToLoad.length > 0, ...this.mediaRetryView(media),
          videoFailed: media.video.failed, videoCoverFailed: media.videoCover.failed,
        } : {}),
      }, () => {
        if (revision !== this.loadRevision || !this.data.found) return
        if (freshPolaroid && hideRevision === this.hideRevision) lightHaptic?.()
        if (hideRevision === this.hideRevision && !this.refreshOnShow) {
          if ((showHomeDay || returnToSameDayPanel) && this.data.moreOpen) this.scrollMoreSheetTo('detail-same-day')
          const panel = this.data.sameDayMemories
          const openHomeVoice = this.homeVoiceMomentId === id
          if (openHomeVoice) this.homeVoiceMomentId = ''
          if (openHomeVoice && item.voiceFileID) {
            wx.pageScrollTo?.({ selector: '#detail-voice-player', duration: 0 })
          } else if (showHomeDay || returnToSameDayPanel) {
            const originScrollTop = showHomeDay ? undefined : panel?.originScrollTop
            if (originScrollTop) wx.pageScrollTo?.({ scrollTop: originScrollTop, duration: 0 })
          } else if (switching && selectedMoment && !openAtAlbumDayPlayer) {
            wx.pageScrollTo?.({ scrollTop: 0, duration: 0 })
          }
          this.tryOpenAlbumDayPlayer()
        }
        // 原生菜单没有按钮的 dataset，等详情渲染完成再放开菜单分享。
        if (this.shareMenuPending) {
          this.shareMenuPending = false
          wx.showShareMenu?.({ menus: ['shareAppMessage'] })
        }
        this.tryOpenHomePhoto()
      })

      if (capsuleLocked && !this.refreshOnShow && hideRevision === this.hideRevision) {
        this.scheduleCapsuleRefresh(m, revision)
      }
      if (this.data.placeMemories.expanded && this.data.placeMemories.status === 'idle') {
        void this.loadPlaceMemories()
      }
      await Promise.all([
        showHomeDay && this.canUseSameDay(this.data.sameDayRevision) &&
          this.loadSameDayMemories({ originId: id, date: item.sameDayDate, expanded: true, status: 'loading', items: [] }),
        sourcesToLoad.length > 0 && this.refreshMedia(media, sourcesToLoad, true),
        canInteract && this.loadCommentAuthors(commentState, revision).catch(() => undefined),
        canInteract && this.loadComments(commentState, revision, changes, null, false, false, detail?.comments),
        !isSystem && (canInteract || includeNeighbors) && this.loadInteractions(likeState, revision, {
          likes: canInteract, neighbors: includeNeighbors,
        }, false, selectedNeighbors !== undefined ? selectedNeighbors :
          neighborEditRevision === this.neighborEditRevision && deletionRevision === momentDeletionRevision
            ? (detail ? detail.neighbors : neighborRead) : undefined,
        m, likeWriteRevision === likeState.writeRevision ? detail?.likes : undefined),
      ])
    } catch (err) {
      if (revision !== this.loadRevision) return
      if (this.dayMemoryContext && !this.isDayMemoryOwner(this.dayMemoryContext)) return this.loadPage()
      if (this.pendingEditRefresh === commentState && this.refreshOnShow) return this.setData({ loading: false })
      const editRefresh = this.refreshAfterMomentEdit()
      if (editRefresh) return editRefresh
      const failure = err as { business?: boolean } | undefined
      // 再次返页时先沿用进行中的读取。若旧读失败，给当前前台一次补读机会。
      if (afterEdit && failure?.business !== true && hideRevision !== this.hideRevision &&
          !this.refreshOnShow && this.isActiveCommentState(commentState)) return this.loadAll(id, true)
      const message = err instanceof Error ? err.message : '加载失败，请重试'
      if (keepOnReadFailure && !detailReadComplete && failure?.business !== true && this.isActiveCommentState(commentState)) {
        this.showLoadError(message, true)
        return
      }
      if (failure?.business === true) this.cancelHomePhoto()
      this.hideMomentShareMenu()
      this.resetPlaceMemories()
      this.showLoadError(message)
    } finally {
      if (this.activeLoadRevision === revision) this.activeLoadRevision = null
      if (this.returnReadRevision === revision) this.returnReadRevision = null
      if (commentState.changes === changes) commentState.changes = null
    }
  },

  async resolveRecapMediaNeighbors(id: string, neighbors: MomentNeighbors, isCurrent: () => boolean): Promise<MomentNeighbors> {
    const filters = this.neighborFilters
    if (!this.data.recapMediaScope || typeof filters !== 'object') return neighbors
    if (!isCurrent()) throw new Error('浏览范围已变更')
    if (neighbors.timelineVersion !== undefined) return neighbors
    const key = JSON.stringify(filters)
    const getCurrent = captureCoupleWriteSession()?.getCurrent
    if (!getCurrent) throw new Error('浏览范围已变更')
    const position = (ids: string[], timelineVersion?: number): MomentNeighbors => {
      const index = ids.indexOf(id)
      return { index: index + 1, total: ids.length, timelineVersion,
        prevId: index > 0 ? ids[index - 1] : null, nextId: index >= 0 ? ids[index + 1] ?? null : null }
    }
    // Legacy neighbors lack a revision for media changes made on another device.
    const seen = new Set<string>()
    const scoped: string[] = []
    let skip = 0
    let total: number | undefined
    let version: number | undefined
    while (isCurrent() && getCurrent() && JSON.stringify(this.neighborFilters) === key) {
      const page = await listMomentsPage({ year: filters.year, month: filters.month, skip, limit: 60, fresh: true })
      if (!isCurrent() || !getCurrent() || JSON.stringify(this.neighborFilters) !== key) break
      const consumed = page.scannedCount ?? page.items.length
      if (page.timelineChanged || page.timelineUnchanged || page.totalUnconfirmed || !Number.isSafeInteger(page.total) ||
          (total !== undefined && (page.total !== total || page.timelineVersion !== version)) ||
          !Number.isSafeInteger(consumed) || consumed < page.items.length || skip + consumed > page.total ||
          page.hasMore !== (skip + consumed < page.total) || (page.hasMore && consumed === 0)) {
        throw new Error('未能确认整月回忆的浏览范围')
      }
      total = page.total
      version = page.timelineVersion
      for (const moment of page.items) {
        if (!moment.id || seen.has(moment.id)) throw new Error('未能确认整月回忆的浏览范围')
        seen.add(moment.id)
        if (moment.kind !== 'system' && matchesLegacyNeighbor(moment, filters)) scoped.push(moment.id)
      }
      if (!page.hasMore) return position(scoped, version)
      skip += consumed
    }
    throw new Error('浏览范围已变更')
  },

  acceptRecapMediaVersion(version: number | undefined, session: ReturnType<typeof captureCoupleWriteSession>): boolean {
    if (version === undefined) return true
    if (!Number.isSafeInteger(version) || version < 0) return false
    const previous = this.recapMediaVersion
    if (previous?.session.getCurrent()) {
      if (version < previous.value) return false
      if (version > previous.value) markMomentsListStale()
    }
    this.recapMediaVersion = { value: version, session }
    return true
  },

  invalidateRecapMediaPosition() {
    markMomentsListStale()
    this.neighborPosition = null
    this.setData({ prevId: '', nextId: '', navIndex: 0, navTotal: 0,
      neighborContextStatus: 'error', neighborContextRevision: this.data.neighborContextRevision + 1 })
  },

  onRefreshRecapMedia(e: WechatMiniprogram.BaseEvent) {
    const { neighborContextRevision } = e.currentTarget.dataset
    if (!this.data.recapMediaScope || this.data.neighborContextStatus !== 'error' ||
        neighborContextRevision !== this.data.neighborContextRevision || this.data.loading ||
        this.refreshOnShow || this.neighborNavigation || this.returningToMemoryList) return
    return this.loadAll(this.momentId, true)
  },

  onReturnToRecapMediaList() {
    if (this.data.recapMediaScope) return this.returnToMemoryList('未能返回整月列表，请重试')
  },

  onReturnToFilteredTimeline(e: WechatMiniprogram.BaseEvent) {
    if (this.data.canReturnToSearchResults && !this.data.loading && !this.neighborNavigation && this.visibleMoment() &&
        e.currentTarget.dataset.momentRevision === this.data.neighborMomentRevision) {
      return this.returnToMemoryList('未能返回搜索结果，请重试')
    }
  },

  onReturnToDayMemoryList(e: WechatMiniprogram.BaseEvent) {
    const context = this.dayMemoryContext
    if (!this.data.dayMemoryList || !context || !this.isDayMemoryOwner(context) || this.data.nextId ||
        this.neighborNavigation || this.data.loading || !this.data.found ||
        e.currentTarget.dataset.momentRevision !== this.data.neighborMomentRevision) return
    return this.returnToMemoryList('未能返回回忆列表，请重试')
  },

  async returnToMemoryList(failureMessage: string) {
    if (this.refreshOnShow || this.returningToMemoryList || this.childNavigation || this.bootState === 'unloaded') return
    this.returningToMemoryList = true
    try {
      await wx.navigateBack({ delta: 1 })
    } catch {
      if (!this.refreshOnShow && this.bootState === 'ready') {
        wx.showToast({ title: failureMessage, icon: 'none' })
      }
    } finally {
      this.returningToMemoryList = false
    }
  },

  async loadInteractions(state: LikeState, revision: number, requested: { likes: boolean; neighbors: boolean }, publishLikes = false,
    selectedNeighbors?: MomentNeighbors | Promise<MomentNeighbors> | null, moment?: Moment,
    selectedLikes?: MomentDetailSnapshot['likes']) {
    const scope = this.commentState
    if (!scope) return
    const isCurrent = () => revision === this.loadRevision && state === this.likeState && this.isActiveCommentState(scope)
    const failed = this.failedInteractions
    const showFailures = () => {
      if (!isCurrent()) return
      this.setData({
        interactionError: failed.likes && state.uncertain ? '点赞结果未确认，点此确认'
          : failed.likes || failed.neighbors ? '部分信息未加载，点此重试' : '',
        likeUnavailable: !state.hasConfirmed || !!state.uncertain,
      })
    }
    const loadNeighbors = async () => {
      const filters = this.neighborFilters
      const filtered = hasNeighborFilters(filters)
      const hideRevision = this.hideRevision
      const recapSession = this.data.recapMediaScope ? captureCoupleWriteSession() : null
      const isCurrentRead = () => isCurrent() && !this.fromCurated && !this.curatedBook && (!filtered || hideRevision === this.hideRevision) &&
        (!recapSession || (!this.refreshOnShow && !!recapSession.getCurrent()))
      if (isCurrentRead()) this.setData({ neighborContextStatus: 'loading' })
      while (isCurrentRead()) {
        const editRevision = this.neighborEditRevision
        const deletionRevision = momentDeletionRevision
        const isCurrentRecapRead = () => isCurrentRead() && (!recapSession ||
          (editRevision === this.neighborEditRevision && deletionRevision === momentDeletionRevision))
        const read = (options?: { fresh?: boolean }) => getMomentNeighbors(state.momentId, filters, undefined, options)
        const resolveNeighbors = (neighbors: MomentNeighbors) =>
          this.resolveRecapMediaNeighbors(state.momentId, neighbors, isCurrentRecapRead)
        const reading = selectedNeighbors !== undefined
          ? selectedNeighbors && 'then' in selectedNeighbors ? selectedNeighbors.then(resolveNeighbors) : Promise.resolve(selectedNeighbors)
          : (recapSession ? read({ fresh: true }) : filtered ? this.readSharedMoment('neighbors', scope.draftKey, read) : read())
            .then(resolveNeighbors)
        selectedNeighbors = undefined
        const neighbors = await reading.catch(() => null)
        if (!isCurrentRead()) return
        // 编辑其他回忆也会改变当前筛选下的邻条和总数。
        if (!isCurrentRecapRead() || (filtered && editRevision !== this.neighborEditRevision)) continue
        const validIndex = !!neighbors && neighbors.index > 0 && neighbors.index <= neighbors.total
        if (!neighbors || (recapSession && (!this.acceptRecapMediaVersion(neighbors.timelineVersion, recapSession) ||
            (validIndex && moment && !matchesLegacyNeighbor(moment, filters))))) {
          failed.neighbors = true
          if (recapSession) this.invalidateRecapMediaPosition()
          else this.setData({
            neighborContextStatus: 'error', neighborContextRevision: this.data.neighborContextRevision + 1,
          })
          showFailures()
          return
        }
        failed.neighbors = false
        const outsideFilteredTimeline = this.data.canReturnToSearchResults && neighbors.index === 0
        if ((recapSession && !validIndex) || outsideFilteredTimeline) markMomentsListStale()
        this.neighborPosition = validIndex ? neighbors : null
        this.setData({
          neighborContextStatus: 'idle',
          prevId: validIndex ? neighbors.prevId ?? '' : '',
          nextId: validIndex ? neighbors.nextId ?? '' : '',
          navIndex: validIndex ? neighbors.index : 0,
          navTotal: validIndex ? neighbors.total : 0,
          outsideTag: !!filters && neighbors.index === 0,
        })
        return
      }
    }
    const writeRevision = state.writeRevision
    await Promise.all([
      requested.likes && (selectedLikes === undefined ? getMomentLikes(state.momentId) : Promise.resolve(selectedLikes)).then(likes => {
        if (likes === null) throw new Error('点赞暂未加载')
        if (!isCurrent() || writeRevision !== state.writeRevision ||
          (state.uncertain && this.pendingLikeWrites.has(state.momentId))) return
        failed.likes = false
        state.uncertain = false
        state.hasConfirmed = true
        const isA = this.myRole === 'A'
        state.confirmed = { liked: isA ? likes.likedByA : likes.likedByB, likeCount: likes.count,
          partnerLiked: isA ? likes.likedByB : likes.likedByA }
        this.setData({ likeUnavailable: false, ...(!this.data.liking ? this.likeView(state.confirmed) : {}) })
        if (publishLikes) this.openerChannel?.emit('momentLikeChanged', state.momentId, state.confirmed.liked, likes.count)
      }).catch(() => {
        if (!isCurrent() || writeRevision !== state.writeRevision) return
        failed.likes = true
        showFailures()
      }),
      requested.neighbors && loadNeighbors(),
    ])
    showFailures()
  },

  async onRetryInteractions(e?: WechatMiniprogram.BaseEvent) {
    if (e) {
      const { neighborContextStatus, neighborContextRevision, neighborMomentRevision } = this.data
      const expected = neighborContextStatus === 'error' ? neighborContextRevision : undefined
      const { neighborContextRevision: contextRevision, momentRevision, interactionRetryRevision } = e.currentTarget.dataset
      if (momentRevision !== neighborMomentRevision || contextRevision !== expected ||
          interactionRetryRevision !== this.data.interactionRetryRevision) return
    }
    const failed = this.failedInteractions
    const state = this.likeState
    if (!state || (!failed.likes && !failed.neighbors) || this.data.loading ||
      !this.commentState || !this.isActiveCommentState(this.commentState) || this.refreshOnShow) return
    const requested = { ...failed }
    failed.likes = false
    failed.neighbors = false
    this.setData({ interactionError: '', interactionRetryRevision: this.data.interactionRetryRevision + 1 })
    await this.loadInteractions(state, this.loadRevision, requested, requested.likes && state.hasConfirmed)
  },

  prepareComments(id: string): CommentState {
    const draftKey = commentDraftKey(id)
    const previous = this.commentState
    const candidate = previous?.draftKey === draftKey ? previous : this.pendingCommentWrites.get(draftKey)
    const state = candidate?.role === this.myRole ? candidate : {
      momentId: id, draftKey, role: this.myRole, changes: null,
      sentCommentIds: new Set<string>(),
      confirmedMissingCommentIds: new Set<string>(),
      pendingDeletes: new Map<string, CommentVO | null>(),
      unconfirmedDeletes: new Map<string, CommentCursor>(), nextCursor: null, confirmedTail: null, readPages: 0,
    }
    if (state !== previous) {
      state.nextCursor = null
      state.confirmedTail = null
      state.readPages = 0
      state.sentCommentIds.clear()
      for (const id of state.pendingDeletes.keys()) state.pendingDeletes.set(id, null)
    }
    this.commentState = state
    const submission = commentSubmissions.get(draftKey)
    this.stopFollowingComment?.()
    if (submission && !state.deletedDuringSubmit && !this.refreshOnShow) {
      const listener: CommentReceiptListener = comment => {
        this.stopFollowingComment?.()
        if (!this.isActiveCommentState(state)) return
        const draft = readCommentDraft(draftKey)
        this.setData({ commentSubmitting: false, ...commentDraftView(draft),
          ...(!draft.responseOrigin && this.data.commentResponseOrigin ? { commentResponseSent: true } : {}),
        })
        if (comment) this.applyCommentReceipt(state, comment)
      }
      submission.add(listener)
      this.stopFollowingComment = () => {
        submission.delete(listener)
        this.stopFollowingComment = undefined
      }
    }
    const draft = readCommentDraft(draftKey)
    const origin = draft.responseOrigin
    this.setData({
      commentActionRevision: this.loadRevision,
      commentStampOpen: false,
      ...commentDraftView(draft),
      ...(origin && (state !== previous || this.data.commentResponseOrigin?.id !== origin.id) ? {
        commentResponseOrigin: { ...origin, revision: ++this.commentScrollRevision, viewportTop: null },
        commentResponseSent: false,
      } : !origin && state !== previous ? { commentResponseOrigin: null, commentResponseSent: false } : {}),
      ...(state !== previous || this.data.item?.id !== id ? {
        commentInputRevision: this.data.commentInputRevision + 1,
      } : {}),
      commentsMoreStatus: 'idle',
      commentsUpdateStatus: 'idle',
      unconfirmedCommentDeletes: [...state.unconfirmedDeletes.keys()],
      commentSubmitting: !!submission,
      ...(state !== previous ? {
        comments: [], commentsAfterGap: [], commentsHasMore: false, expandedCommentRequestId: '',
        commentResponseLink: null, commentResponseLinkVisible: false,
        commentAuthors: {
          A: commentAuthorView(state.role === 'A' ? '我' : 'TA'),
          B: commentAuthorView(state.role === 'B' ? '我' : 'TA'),
        },
      } : {}),
    })
    return state
  },

  likeView({ liked, likeCount, partnerLiked }: LikeState['confirmed'], couple = readAuthorCouple()) {
    const partnerRole = this.myRole === 'A' ? 'B' : 'A'
    const likeEcho = !partnerLiked ? '' : liked ? '彼此都喜欢' : `${resolveAuthorName(couple, partnerRole, this.myRole)} 喜欢了`
    return { liked, likeCount, partnerLiked, likeEcho }
  },

  refreshDetailAuthors(couple: ReturnType<typeof getCouple>) {
    const item = this.visibleMoment()
    const patch: Record<string, unknown> = {}
    const { likeEcho } = this.likeView(this.data, couple)
    if (likeEcho !== this.data.likeEcho) patch.likeEcho = likeEcho
    if (item && !item.isSystem) {
      const author = resolveAuthorName(couple, item.role, this.myRole)
      const avatar = resolveAuthorAvatar(couple, item.role)
      if (author !== item.author) patch['item.author'] = author
      if (avatar !== item.authorAvatar) patch['item.authorAvatar'] = avatar
    }
    for (const role of ['A', 'B'] as const) {
      const name = resolveAuthorName(couple, role, this.myRole)
      const author = this.data.commentAuthors[role]
      if (name !== author.name) patch[`commentAuthors.${role}`] = commentAuthorView(name, author.avatar)
    }
    const sameDay = this.data.sameDayMemories?.items
    const sameDayItems = sameDay?.map(memory => {
      const author = resolveAuthorName(couple, memory.authorRole, this.myRole)
      return author && author !== memory.author
        ? { ...memory, author, label: sameDayPreviewLabel(author, memory.media, memory.summary) }
        : memory
    })
    if (sameDay && sameDayItems?.some((memory, index) => memory !== sameDay[index])) {
      patch['sameDayMemories.items'] = sameDayItems
    }
    const place = this.data.placeMemories.items
    const placeItems = place.map(memory => {
      const author = resolveAuthorName(couple, memory.authorRole, this.myRole)
      return author && author !== memory.author ? { ...memory, author } : memory
    })
    if (placeItems.some((memory, index) => memory !== place[index])) patch['placeMemories.items'] = placeItems
    if (Object.keys(patch).length) this.setData(patch)
  },

  onDetailAuthorAvatarError(e: WechatMiniprogram.BaseEvent) {
    const { avatar, momentId, momentRevision } = e.currentTarget.dataset
    const item = this.visibleMoment()
    if (item && avatar && item.authorAvatar === avatar && item.id === momentId &&
        momentRevision === this.data.neighborMomentRevision) this.setData({ 'item.authorAvatar': '' })
  },

  async loadCommentAuthors(state: CommentState, revision: number) {
    const session = captureCoupleWriteSession()
    const couple = session.getCurrent()?.couple ?? null
    const authors = {
      A: commentAuthorView(resolveAuthorName(couple, 'A', state.role)),
      B: commentAuthorView(resolveAuthorName(couple, 'B', state.role)),
    }
    this.setData({ commentAuthors: authors })
    this.refreshDetailAuthors(couple)
    const a = couple?.memberA?.avatarUrl?.trim() || ''
    const b = couple?.memberB?.avatarUrl?.trim() || ''
    if (!a && !b) return
    const urls = await resolveCloudUrls([a, b]).catch((): Record<string, string> => ({}))
    const current = session.getCurrent()
    if (!current || revision !== this.loadRevision || !this.isActiveCommentState(state)) return
    this.refreshDetailAuthors(current.couple)
    this.setData({
      commentAuthors: {
        A: commentAuthorView(resolveAuthorName(current.couple, 'A', state.role),
          current.couple?.memberA?.avatarUrl?.trim() === a ? urls[a] || '' : resolveAuthorAvatar(current.couple, 'A')),
        B: commentAuthorView(resolveAuthorName(current.couple, 'B', state.role),
          current.couple?.memberB?.avatarUrl?.trim() === b ? urls[b] || '' : resolveAuthorAvatar(current.couple, 'B')),
      },
    })
  },

  onCommentAvatarError(e: WechatMiniprogram.BaseEvent) {
    const { avatar, revision } = e.currentTarget.dataset
    const role: unknown = e.currentTarget.dataset.role
    const state = this.commentState
    if ((role !== 'A' && role !== 'B') || revision !== this.loadRevision || !state ||
        !this.isActiveCommentState(state) || !avatar || this.data.commentAuthors[role].avatar !== avatar) return
    this.setData({ [`commentAuthors.${role}.avatar`]: '' })
  },

  onPageScroll(e?: WechatMiniprogram.Page.IPageScrollOption) {
    if (e) this.lastPageScrollTop = e.scrollTop
    this.commentScrollRevision++
  },

  onCopyCaption(e: WechatMiniprogram.BaseEvent) {
    if (this.data.capsuleCover) return
    this.copyDetailText(e, 'content', '未能复制正文，请重试')
  },

  onCopyLocationAddress(e: WechatMiniprogram.BaseEvent) {
    this.copyDetailText(e, 'locationAddress', '未能复制地址，请重试')
  },

  copyDetailText(e: WechatMiniprogram.BaseEvent, field: 'content' | 'locationAddress', failureTitle: string) {
    const item = this.visibleMoment()
    const scope = this.commentState
    const { momentId, momentRevision } = e.currentTarget.dataset
    if (!item || item.id !== momentId || !scope ||
        momentRevision !== this.data.neighborMomentRevision || this.data.loading || this.neighborNavigation ||
        this.refreshOnShow || !this.isActiveCommentState(scope)) return
    const data = item[field]
    if (!data) return
    const copyRevision = ++this.copyTextRevision
    const revision = this.loadRevision
    const hideRevision = this.hideRevision
    let failureHandled = false
    const fail = () => {
      if (failureHandled || copyRevision !== this.copyTextRevision) return
      failureHandled = true
      if (revision === this.loadRevision && hideRevision === this.hideRevision && this.visibleMoment()?.id === momentId &&
          this.isActiveCommentState(scope)) wx.showToast({ title: failureTitle, icon: 'none' })
    }
    try {
      wx.setClipboardData({ data, fail, complete: result => {
        if (result?.errMsg?.startsWith('setClipboardData:fail')) fail()
      } })
    } catch {
      fail()
    }
  },

  onReturnFromComments(e: WechatMiniprogram.BaseEvent) {
    const scope = this.commentState
    const { momentId, momentRevision } = e.currentTarget.dataset
    const { comments, commentsAfterGap, commentsHasMore } = this.data
    if (this.refreshOnShow || this.neighborNavigation || this.data.loading || !this.data.canInteract ||
        !scope || !this.isActiveCommentState(scope) || momentId !== this.visibleMoment()?.id ||
        momentRevision !== this.data.neighborMomentRevision) return
    const revision = ++this.commentScrollRevision
    const jump = () => wx.pageScrollTo({ selector: '#detail-memory-start', duration: 0 })
    if (!(comments.length >= 10 || commentsAfterGap.length || commentsHasMore) || this.lastPageScrollTop <= 0) return jump()

    const { hideRevision, loadRevision, lastPageScrollTop } = this
    const isCurrent = () => hideRevision === this.hideRevision && loadRevision === this.loadRevision &&
      revision === this.commentScrollRevision && !this.neighborNavigation && this.isActiveCommentState(scope)
    const saveAndJump = (layout?: CommentLayout) => {
      if (!isCurrent()) return
      const viewportHeight = wx.getWindowInfo?.().windowHeight ?? wx.getSystemInfoSync?.().windowHeight ?? Infinity
      const anchors = (layout?.rows ?? [])
        .filter(row => row.bottom > 0 && row.top < viewportHeight && typeof row.dataset?.commentId === 'string')
        .map(row => ({ id: row.dataset.commentId as string, top: row.top }))
      this.setData({ commentReadingReturn: { revision, scrollTop: layout?.scrollTop ?? lastPageScrollTop, anchors } }, () => {
        if (isCurrent()) jump()
      })
    }
    if (!wx.createSelectorQuery) return saveAndJump()
    return this.measureComments().then(saveAndJump, () => saveAndJump())
  },

  onResumeCommentReading(e: WechatMiniprogram.BaseEvent) {
    const { readingRevision, momentRevision } = e.currentTarget.dataset
    const { commentReadingReturn, neighborMomentRevision, canInteract, loading } = this.data
    if (!commentReadingReturn || readingRevision !== commentReadingReturn.revision ||
        momentRevision !== neighborMomentRevision || !canInteract || loading || this.refreshOnShow ||
        this.neighborNavigation || !this.commentState || !this.isActiveCommentState(this.commentState)) return
    const scope = this.commentState
    const hideRevision = this.hideRevision
    const loadRevision = this.loadRevision
    const scrollRevision = ++this.commentScrollRevision
    const isCurrent = () => hideRevision === this.hideRevision && loadRevision === this.loadRevision &&
      scrollRevision === this.commentScrollRevision && !this.neighborNavigation && this.isActiveCommentState(scope)
    this.setData({ commentReadingReturn: null }, () => {
      if (!isCurrent()) return
      const restore = (layout?: CommentLayout) => {
        if (!isCurrent()) return
        let scrollTop = commentReadingReturn.scrollTop
        if (layout) {
          const rowsById = new Map(layout.rows.map(row => [row.dataset?.commentId, row]))
          const anchor = commentReadingReturn.anchors.find(row => rowsById.has(row.id))
          const row = anchor && rowsById.get(anchor.id)
          if (anchor && row) scrollTop = layout.scrollTop + row.top - anchor.top
        }
        wx.pageScrollTo({ scrollTop: Math.max(0, scrollTop), duration: 0 })
      }
      // 先移除正文或照片旁的返回按钮，再测量评论最终位置。
      if (commentReadingReturn.anchors.length) void this.measureComments().then(restore, () => restore())
      else restore()
    })
  },

  gallerySources(media: MediaState) {
    return [...media.images, ...media.livePhotos.map(photo => photo.cover)]
  },

  liveAlbumOrigin(id: string) {
    // Older album pages omit the event for live covers. Only trust this exact viewer visit.
    if (typeof getCurrentPages !== 'function' || this.dayMemoryEvent || this.fromCurated) return null
    const stack = getCurrentPages()
    const album = stack[stack.length - 2] as unknown as {
      route: string
      data: { albumViewer?: { attempt: number; photo: { id: string; original: string; live: boolean } } }
      albumReturn?: { owner: string; photoId: string; attempt: number; dayPanel?: unknown }
      currentLikeOwner?: () => string
    } | undefined
    if (album?.route !== 'pages/moments/moments') return null
    const saved = album.albumReturn
    const viewer = album.data.albumViewer
    if (!saved?.owner || saved.dayPanel || saved.photoId !== id || !viewer?.photo.live || viewer.photo.id !== id ||
        viewer.attempt !== saved.attempt || !viewer.photo.original || saved.owner !== album.currentLikeOwner?.()) return null
    const fileID = viewer.photo.original
    return { id, fileID, isCurrent: () => album.albumReturn === saved && album.currentLikeOwner?.() === saved.owner &&
      album.data.albumViewer?.attempt === saved.attempt && album.data.albumViewer.photo.original === fileID }
  },

  albumPhotoPosition(media: MediaState | null, id: string) {
    const origin = this.albumOriginalPhoto ?? this.liveAlbumOrigin(id)
    if (!origin || origin.id !== id || !origin.isCurrent() || !media) return 0
    // The partner may have reordered the record after the album loaded.
    const sources = this.gallerySources(media)
    return sources.length < 2 ? 0 : sources.findIndex(image => image.fileID === origin.fileID) + 1
  },

  canChangeGalleryPage(index: number, momentRevision: number) {
    const { item, galleryIndex, neighborMomentRevision, loading } = this.data
    return !loading && !this.neighborNavigation && !this.childNavigation && momentRevision === neighborMomentRevision &&
      Number.isInteger(index) && index >= 0 && index < (item?.photoCount ?? 0) && index !== galleryIndex
  },

  onGalleryChange(e: WechatMiniprogram.CustomEvent<{ current: number; source: string }>) {
    const { current, source } = e.detail
    if (source === 'touch' && this.canChangeGalleryPage(current, e.currentTarget.dataset.momentRevision)) {
      this.stopLivePlayback()
      this.setData({ galleryIndex: current })
    }
  },

  onTapGalleryDot(e: WechatMiniprogram.BaseEvent) {
    const { index, momentRevision } = e.currentTarget.dataset
    if (!this.canChangeGalleryPage(index, momentRevision)) return
    lightHaptic()
    this.stopLivePlayback()
    this.setData({ galleryIndex: index })
  },

  onLocateAlbumOriginalPhoto(e: WechatMiniprogram.BaseEvent) {
    const item = this.visibleMoment()
    const { momentId, momentRevision, photoPosition } = e.currentTarget.dataset
    if (this.refreshOnShow || this.data.loading || this.neighborNavigation || !item || item.id !== momentId ||
        momentRevision !== this.data.neighborMomentRevision ||
        photoPosition !== this.albumPhotoPosition(this.currentMedia(), item.id) ||
        !item.photoSlots.some(slot => slot.position === photoPosition)) return
    this.stopLivePlayback()
    this.commentScrollRevision++
    this.setData({ galleryIndex: photoPosition - 1 }, () => {
      if (momentRevision !== this.data.neighborMomentRevision || this.data.galleryIndex !== photoPosition - 1) return
      wx.pageScrollTo({ selector: '#detail-photo-gallery', duration: 0 })
    })
  },

  searchMatchScroll: null as symbol | null,

  searchMatchCount(e: WechatMiniprogram.BaseEvent) {
    const item = this.visibleMoment()
    const scope = this.commentState
    const { momentId, momentRevision } = e.currentTarget.dataset
    if (this.refreshOnShow || this.data.loading || this.neighborNavigation || !item?.searchMatch ||
        item.id !== this.momentId || momentId !== item.id || momentRevision !== this.data.neighborMomentRevision ||
        !scope || !this.isActiveCommentState(scope)) return 0
    return item.searchMatch.parts.length
  },

  onJumpToSearchMatch(e: WechatMiniprogram.BaseEvent) {
    const last = e.currentTarget.dataset.searchEdge === 'last'
    const count = last ? this.searchMatchCount(e) : 0
    if (last && count < 3) return
    this.scrollToSearchMatch(e, last ? count - 1 : 0)
  },

  onStepSearchMatch(e: WechatMiniprogram.BaseEvent) {
    const { index, step } = e.currentTarget.dataset
    if (index !== this.data.searchMatchIndex || index < 0 || (step !== -1 && step !== 1)) return
    this.scrollToSearchMatch(e, index + step)
  },

  onCloseSearchMatches(e: WechatMiniprogram.BaseEvent) {
    if (!this.searchMatchCount(e)) return
    this.searchMatchScroll = null
    this.setData({ searchMatchIndex: -1 })
  },

  scrollToSearchMatch(e: WechatMiniprogram.BaseEvent, index: number) {
    const count = this.searchMatchCount(e)
    if (index < 0 || index >= count || this.searchMatchScroll) return
    const attempt = Symbol()
    this.searchMatchScroll = attempt
    this.commentScrollRevision++
    const finish = (moved: boolean) => {
      if (this.searchMatchScroll !== attempt) return
      this.searchMatchScroll = null
      if (!this.searchMatchCount(e)) return
      if (moved && count > 1) this.setData({ searchMatchIndex: index })
      if (!moved) wx.showToast({ title: '未能定位到命中处，请重试', icon: 'none' })
    }
    try {
      wx.pageScrollTo({
        selector: index === 0 ? '#detail-search-match' : `#detail-search-match-${index + 1}`,
        duration: 0,
        success: () => finish(true),
        fail: () => finish(false),
        complete: result => finish(result?.errMsg === 'pageScrollTo:ok'),
      })
    } catch {
      finish(false)
    }
  },

  onJumpToComments(e: WechatMiniprogram.BaseEvent) {
    const scope = this.commentState
    const { momentId, momentRevision, draftInputRevision, compose } = e.currentTarget.dataset
    if (this.refreshOnShow || this.neighborNavigation || !this.data.canInteract || !scope || !this.isActiveCommentState(scope) ||
        momentId !== this.visibleMoment()?.id || momentRevision !== this.data.neighborMomentRevision) return
    const toDraft = draftInputRevision !== undefined
    if (toDraft && (draftInputRevision !== this.data.commentInputRevision ||
        !this.data.commentCanSend || this.data.commentRetryDraft)) return
    this.commentScrollRevision++
    const scroll = () => wx.pageScrollTo({ selector: toDraft || compose ? '#detail-comment-compose' : '#detail-comments', duration: 0 })
    if (compose && this.data.commentResponseOrigin) {
      const scrollRevision = this.commentScrollRevision
      this.setData(this.changeCommentResponse(scope, null), () => {
        if (scrollRevision === this.commentScrollRevision && !this.neighborNavigation &&
            !this.refreshOnShow && this.isActiveCommentState(scope)) scroll()
      })
    } else scroll()
  },

  async onJumpToLinkedComment(e: WechatMiniprogram.BaseEvent) {
    const state = this.commentState
    const { id, revision, requestId, replyToCommentId } = e.currentTarget.dataset
    const hideRevision = this.hideRevision
    const isCurrent = () => state && revision === this.loadRevision && hideRevision === this.hideRevision &&
      this.visibleMoment()?.id === state.momentId && !this.data.loading && this.data.canInteract &&
      !this.neighborNavigation && !this.refreshOnShow && this.isActiveCommentState(state)
    if (!state || !isCurrent() || state.changes) return
    const link = this.data.commentResponseLink
    const row = this.data.comments.find(comment => comment.id === id) ?? this.data.commentsAfterGap.find(comment => comment.id === id)
    let target: string
    if (replyToCommentId) {
      if (!row || row.replyToCommentId !== replyToCommentId || row.replyOriginStatus === 'missing') return
      target = replyToCommentId
    } else {
      if (!link || !this.data.commentResponseLinkVisible || requestId !== link.requestId ||
          (id !== link.originId && id !== link.responseId)) return
      target = id === link.originId ? link.responseId : link.originId
    }
    const scrollRevision = ++this.commentScrollRevision
    while (isCurrent() && scrollRevision === this.commentScrollRevision) {
      const loaded = this.data.comments.findIndex(comment => comment.id === target)
      const afterGap = this.data.commentsAfterGap.findIndex(comment => comment.id === target)
      if (loaded >= 0 || afterGap >= 0) {
        const selector = loaded >= 0 ? `#detail-comment-loaded-${loaded}` : `#detail-comment-after-gap-${afterGap}`
        wx.pageScrollTo({ selector, duration: 0 })
        return
      }
      const cursor = state.nextCursor
      if (!cursor) {
        wx.showToast({ title: '原留言已不可用', icon: 'none' })
        return
      }
      await this.onLoadMoreComments()
      if (cursor === state.nextCursor || (state.nextCursor && compareComments(state.nextCursor, cursor) <= 0)) return
    }
  },

  changeCommentResponse(state: CommentState, origin: (CommentResponseOrigin & { revision: number; viewportTop: number | null }) | null) {
    const draft = readCommentDraft(state.draftKey)
    if (draft.responseOrigin?.id !== origin?.id) {
      draft.revision++
      delete draft.rejection
    }
    if (origin) {
      const { id, authorRole, preview } = origin
      draft.responseOrigin = { id, authorRole, preview }
    } else delete draft.responseOrigin
    try {
      saveCommentDraft(state.draftKey, draft)
    } catch {
      wx.showToast({ title: '无法保存留言草稿，请重试', icon: 'none' })
      return {}
    }
    return { ...commentDraftView(draft), commentResponseOrigin: origin, commentResponseSent: false, commentSendRevision: this.data.commentSendRevision + 1 }
  },

  onCancelCommentResponse(e: WechatMiniprogram.BaseEvent) {
    const { responseRevision } = e.currentTarget.dataset
    const state = this.commentState
    const origin = this.data.commentResponseOrigin
    if (!state || !this.isActiveCommentState(state) || !origin || responseRevision !== origin.revision || this.refreshOnShow ||
        this.neighborNavigation || this.data.loading) return
    this.commentScrollRevision++
    this.setData(this.changeCommentResponse(state, null))
  },

  onMoveBetweenCommentAndComposer(e: WechatMiniprogram.BaseEvent) {
    const state = this.commentState
    const { id, revision, responseRevision } = e.currentTarget.dataset
    const { hideRevision } = this
    const isCurrent = () => !!state && this.isActiveCommentState(state) && this.visibleMoment()?.id === state.momentId &&
      revision === this.loadRevision && hideRevision === this.hideRevision && !this.refreshOnShow &&
      !this.data.loading && this.data.canInteract && !this.neighborNavigation
    if (!state || !isCurrent()) return

    if (responseRevision !== undefined) {
      const origin = this.data.commentResponseOrigin
      if (!origin || origin.revision !== responseRevision) return
      const scrollRevision = ++this.commentScrollRevision
      this.setData(this.changeCommentResponse(state, null), () => {
        if (!isCurrent() || scrollRevision !== this.commentScrollRevision) return
        const restore = (layout?: CommentLayout) => {
          if (!isCurrent() || scrollRevision !== this.commentScrollRevision) return
          const loaded = this.data.comments.findIndex(comment => comment.id === origin.id)
          const afterGap = this.data.commentsAfterGap.findIndex(comment => comment.id === origin.id)
          const row = layout?.rows.find(item => item.dataset?.commentId === origin.id)
          if ((loaded >= 0 || afterGap >= 0) && layout && row && origin.viewportTop !== null) {
            wx.pageScrollTo({ scrollTop: Math.max(0, layout.scrollTop + row.top - origin.viewportTop), duration: 0 })
            return
          }
          const selector = loaded >= 0 ? `#detail-comment-loaded-${loaded}`
            : afterGap >= 0 ? `#detail-comment-after-gap-${afterGap}` : '#detail-comments'
          wx.pageScrollTo({ selector, duration: 0 })
          if (loaded < 0 && afterGap < 0) wx.showToast({ title: '这条留言已不在当前列表', icon: 'none' })
        }
        if (origin.viewportTop !== null) void this.measureComments().then(restore, () => restore())
        else restore()
      })
      return
    }

    const comment = this.data.comments.find(row => row.id === id) ?? this.data.commentsAfterGap.find(row => row.id === id)
    if (!comment?.responsePreview) return
    const { responsePreview } = comment
    const scrollRevision = ++this.commentScrollRevision
    const openComposer = (layout?: CommentLayout) => {
      if (!isCurrent() || scrollRevision !== this.commentScrollRevision) return
      const row = layout?.rows.find(item => item.dataset?.commentId === id)
      this.setData(this.changeCommentResponse(state, {
        id: comment.id, authorRole: comment.authorRole, preview: responsePreview, revision: scrollRevision,
        viewportTop: row?.top ?? null,
      }), () => {
        if (isCurrent() && scrollRevision === this.commentScrollRevision) {
          wx.pageScrollTo({ selector: '#detail-comment-compose', duration: 0 })
        }
      })
    }
    if (!wx.createSelectorQuery) return openComposer()
    return this.measureComments().then(openComposer, () => openComposer())
  },

  onJumpToLatestComment(e: WechatMiniprogram.BaseEvent) {
    const scope = this.commentState
    const { momentId, momentRevision, commentId } = e.currentTarget.dataset
    const { canInteract, loading, comments, commentsAfterGap, neighborMomentRevision } = this.data
    if (this.refreshOnShow || loading || this.neighborNavigation || !canInteract ||
        !scope || !this.isActiveCommentState(scope) || momentId !== scope.momentId ||
        momentId !== this.visibleMoment()?.id || momentRevision !== neighborMomentRevision ||
        comments.length + commentsAfterGap.length < 10) return

    const afterGap = commentsAfterGap.length > 0
    const rows = afterGap ? commentsAfterGap : comments
    const index = rows.length - 1
    if (rows[index].id !== commentId) return
    this.scrollToLatestComment()
  },

  scrollToLatestComment() {
    const { comments, commentsAfterGap } = this.data
    const afterGap = commentsAfterGap.length > 0
    const length = afterGap ? commentsAfterGap.length : comments.length
    if (!length) return
    this.commentScrollRevision++
    wx.pageScrollTo({ selector: `#detail-comment-${afterGap ? 'after-gap' : 'loaded'}-${length - 1}`, duration: 0 })
  },

  measureComments() {
    return new Promise<CommentLayout | undefined>(resolve => {
      if (!wx.createSelectorQuery) return resolve(undefined)
      const query = wx.createSelectorQuery()
      query.selectAll('.comments .comment').boundingClientRect()
      query.selectViewport().scrollOffset()
      query.exec(([rows, viewport] = []) => resolve(Array.isArray(rows) && viewport ? { rows, scrollTop: viewport.scrollTop } : undefined))
    })
  },

  async loadComments(
    state: CommentState, revision: number, changes: Map<string, CommentVO | null>,
    cursor: CommentCursor | null = null, latest = false, updating = false,
    firstPage?: MomentDetailSnapshot['comments'],
  ) {
    const scrollRevision = this.commentScrollRevision
    const hideRevision = this.hideRevision
    const updateSession = updating ? captureCoupleWriteSession() : null
    const isCurrent = () => revision === this.loadRevision && changes === state.changes && state === this.commentState &&
      (!updateSession || (hideRevision === this.hideRevision && !!updateSession.getCurrent()))
    const updateBoundary = updating ? state.confirmedTail : null
    const canRestore = () => revision === this.loadRevision && hideRevision === this.hideRevision &&
      scrollRevision === this.commentScrollRevision && !this.refreshOnShow && this.isActiveCommentState(state)
    try {
      const readDepth = cursor ? 1 : Math.max(1, state.readPages)
      const items: MomentComment[] = []
      let nextCursor = cursor
      let pages = 0
      const tail = latest && cursor ? await listLatestComments(state.momentId, cursor) : null
      if (latest) {
        if (!isCurrent()) return
        if (!this.isActiveCommentState(state)) return this.refreshOnShow ? undefined : this.onShow()
      }
      if (tail) {
        items.push(...tail.items)
        nextCursor = tail.hasGap ? cursor : null
        if (!tail.hasGap && items.length) pages = 1
      } else {
        do {
          const page = await (pages === 0 && firstPage !== undefined ? firstPage : listCommentsPage(state.momentId, nextCursor))
          if (page === null) throw new Error('留言暂未加载')
          if (!isCurrent()) return
          if (!this.isActiveCommentState(state)) return this.refreshOnShow ? undefined : this.onShow()
          if (updating && page.nextCursor !== null) {
            const last = page.items[page.items.length - 1]
            if (!page.nextCursor || typeof page.nextCursor.id !== 'string' || !page.nextCursor.id ||
                !Number.isFinite(page.nextCursor.createdAt) || !last || compareComments(page.nextCursor, last) !== 0 ||
                (nextCursor && compareComments(page.nextCursor, nextCursor) <= 0)) throw new Error('留言分页位置未确认')
          }
          items.push(...page.items)
          nextCursor = page.nextCursor
          pages++
          if (!nextCursor || latest) continue
          if (updateBoundary) {
            // Reconcile the old prefix, but a local receipt alone is not a newly read partner comment.
            if (compareComments(nextCursor, updateBoundary) <= 0) continue
            if (state.sentCommentIds.has(nextCursor.id) &&
                !page.items.some(row => compareComments(row, updateBoundary) > 0 && !state.sentCommentIds.has(row.id))) continue
            break
          }
          if (pages >= readDepth) break
        } while (nextCursor)
      }
      const moreRevision = this.data.commentsMoreRevision + 1
      const mayShiftRows = cursor ? this.data.commentsAfterGap.length > 0 : state.readPages > 0
      const layout = !latest && mayShiftRows && canRestore() ? await this.measureComments().catch(() => undefined) : undefined
      if (!isCurrent() || !this.isActiveCommentState(state)) return
      const previousRows = this.data.comments
      const snapshot = new Map(cursor ? previousRows.map(comment => [comment.id, comment]) : [])
      // 已读区间以分页回包为准，末页覆盖请求游标之后的全部评论。
      const isBeyondSnapshot = (comment: CommentVO) =>
        nextCursor !== null && compareComments(comment, nextCursor) > 0
      // 重新查末页时替换旧后缀，仍保留缺口中已确认发送的本机留言。
      const keepAfterGap = (comment: CommentVO) => isBeyondSnapshot(comment) &&
        (!tail || state.sentCommentIds.has(comment.id) && compareComments(comment, tail.items[0]) < 0)
      for (const comment of this.data.commentsAfterGap) {
        if (keepAfterGap(comment)) snapshot.set(comment.id, comment)
      }
      // 读到末页后确认发送的评论，返页时也可能落在新游标之外。
      if (!cursor && state.sentCommentIds.size) {
        for (const comment of this.data.comments) {
          if (state.sentCommentIds.has(comment.id) && isBeyondSnapshot(comment)) snapshot.set(comment.id, comment)
        }
      }
      // 暂时隐藏的评论遵循同样的快照合并规则，供删除失败时恢复。
      for (const [id, comment] of state.pendingDeletes) {
        if (!comment) continue
        const inPrefix = cursor !== null && compareComments(comment, cursor) <= 0
        const staysAfterGap = isBeyondSnapshot(comment) && (!tail || compareComments(comment, tail.items[0]) < 0) &&
          (state.sentCommentIds.has(id) || (state.nextCursor !== null && compareComments(comment, state.nextCursor) > 0))
        if (inPrefix || staysAfterGap) snapshot.set(id, comment)
      }
      for (const comment of items) snapshot.set(comment.id, this.toCommentVO(comment))
      // 在途期间收到的评论回执覆盖本次分页快照。
      for (const [id, comment] of changes) {
        if (comment) snapshot.set(id, comment)
        else snapshot.delete(id)
      }
      if (updating) {
        // A successful prefix only confirms absence for previously loaded rows it actually covers.
        for (const row of previousRows) {
          if (!isBeyondSnapshot(row) && !snapshot.has(row.id) && !state.pendingDeletes.has(row.id)) {
            state.confirmedMissingCommentIds.add(row.id)
          }
        }
      }
      for (const id of state.confirmedMissingCommentIds) {
        if (snapshot.has(id)) state.confirmedMissingCommentIds.delete(id)
      }
      for (const id of state.sentCommentIds) {
        if (!snapshot.has(id)) state.sentCommentIds.delete(id)
      }
      for (const id of state.pendingDeletes.keys()) {
        state.pendingDeletes.set(id, snapshot.get(id) ?? null)
        snapshot.delete(id)
      }
      state.nextCursor = nextCursor
      // 刷新从云端已读的边界继续，不跳过本机发送回执之前可能存在的新留言。
      const last = items.reduce<CommentCursor | null>((end, comment) =>
        !end || compareComments(comment, end) > 0 ? { id: comment.id, createdAt: comment.createdAt } : end, cursor)
      if (!nextCursor) state.confirmedTail = last
      state.readPages = (cursor ? state.readPages : 0) + pages
      const viewportHeight = wx.getWindowInfo?.().windowHeight ?? wx.getSystemInfoSync?.().windowHeight ?? Infinity
      const survivingRows = layout?.rows.filter(row => snapshot.has(row.dataset?.commentId)) ?? []
      const anchor = layout && layout.scrollTop > 0 ? survivingRows.find(row => row.bottom > 0 && row.top < viewportHeight) ??
        (updating && layout.rows.some(row => row.bottom > 0 && row.top < viewportHeight)
          ? survivingRows.find(row => row.top >= viewportHeight) ?? survivingRows[survivingRows.length - 1] : undefined) : undefined
      const origin = this.data.commentResponseOrigin
      const sourceRemoved = updating && origin && previousRows.some(row => row.id === origin.id) && !snapshot.has(origin.id)
      const removed = updating && previousRows.some(row => !snapshot.has(row.id))
      const added = updating && items.some(row => snapshot.has(row.id) && (!updateBoundary || compareComments(row, updateBoundary) > 0))
      const { comments, ...view } = commentListView(snapshot.values(), state, this.data.commentResponseLink)
      const appended = cursor && !latest && comments.length > previousRows.length && previousRows.every((row, index) => {
        const next = comments[index]
        return row === next || (Object.keys(row).length === Object.keys(next).length &&
          (Object.keys(row) as (keyof CommentVO)[]).every(key => row[key] === next[key]))
      })
      const commentPatch = appended ? Object.fromEntries(comments.slice(previousRows.length)
        .map((row, offset) => [`comments[${previousRows.length + offset}]`, row])) : { comments }
      this.setData({
        ...view, ...commentPatch,
        commentsHasMore: !!nextCursor,
        commentsMoreStatus: 'idle',
        commentsMoreRevision: moreRevision,
        commentsStatus: snapshot.size || state.pendingDeletes.size || nextCursor ? 'ready' : 'empty',
        ...(updating ? { commentsUpdateStatus: removed ? 'reconciled' as const : added || nextCursor ? 'idle' as const : 'current' as const } : {}),
        ...(sourceRemoved ? this.changeCommentResponse(state, null) : {}),
      }, latest && canRestore() ? () => {
        if (canRestore() && this.data.commentsMoreRevision === moreRevision && this.data.commentsMoreStatus === 'idle') {
          this.scrollToLatestComment()
        }
      } : anchor && canRestore() ? () => {
        void this.measureComments().then(after => {
          if (!after || !canRestore() || this.data.commentsMoreRevision !== moreRevision ||
              this.data.commentsMoreStatus === 'loading' || this.data.commentsMoreStatus === 'loading-latest') return
          const anchorId = anchor.dataset?.commentId
          if (!this.data.comments.some(comment => comment.id === anchorId) &&
              !this.data.commentsAfterGap.some(comment => comment.id === anchorId)) return
          const row = after.rows.find(row => row.dataset?.commentId === anchorId)
          if (row && Math.abs(row.top - anchor.top) > 1) {
            wx.pageScrollTo({ scrollTop: Math.max(0, after.scrollTop + row.top - anchor.top), duration: 0 })
          }
        }).catch(() => undefined)
      } : undefined)
    } catch {
      if (isCurrent()) {
        if (updating) this.setData({ commentsUpdateStatus: 'error', commentsMoreRevision: this.data.commentsMoreRevision + 1 })
        else if (cursor) this.setData({ commentsMoreStatus: latest ? 'latest-error' : 'error', commentsMoreRevision: this.data.commentsMoreRevision + 1 })
        else this.setData({ commentsStatus: 'error', commentsRetryRevision: this.data.commentsRetryRevision + 1 })
      }
    } finally {
      if (changes === state.changes) state.changes = null
    }
  },

  async onRetryComments(e?: WechatMiniprogram.BaseEvent) {
    const state = this.commentState
    if ((e && (this.refreshOnShow || this.neighborNavigation ||
      e.currentTarget.dataset.commentsRetryRevision !== this.data.commentsRetryRevision)) || !state || this.data.loading || this.data.commentsStatus !== 'error' ||
      !this.data.found || !this.data.canInteract || this.data.item?.id !== state.momentId) return
    if (!this.isActiveCommentState(state)) return this.onShow()
    const changes = new Map<string, CommentVO | null>()
    state.changes = changes
    this.setData({ commentsStatus: 'loading' })
    await this.loadComments(state, this.loadRevision, changes)
  },

  async onLoadMoreComments(e?: WechatMiniprogram.BaseEvent) {
    const state = this.commentState
    if (this.refreshOnShow || this.neighborNavigation ||
      (e && e.currentTarget.dataset.commentsMoreRevision !== this.data.commentsMoreRevision) ||
      !state?.nextCursor || !this.data.canInteract || this.data.item?.id !== state.momentId ||
      this.data.loading || state.changes || this.data.commentsStatus !== 'ready' ||
      this.data.commentsMoreStatus === 'loading' || this.data.commentsMoreStatus === 'loading-latest') return
    if (!this.isActiveCommentState(state)) return this.onShow()
    const changes = new Map<string, CommentVO | null>()
    const latest = e?.currentTarget.dataset.latest === true
    if (latest) this.commentScrollRevision++
    state.changes = changes
    this.setData({ commentsMoreStatus: latest ? 'loading-latest' : 'loading' })
    await this.loadComments(state, this.loadRevision, changes, state.nextCursor, latest)
  },

  async onUpdateComments(event: WechatMiniprogram.BaseEvent) {
    const state = this.commentState
    if (!state || this.refreshOnShow || this.neighborNavigation || this.data.loading || !this.data.canInteract ||
        this.data.item?.id !== state.momentId || event.currentTarget.dataset.commentsMoreRevision !== this.data.commentsMoreRevision ||
        state.changes || !state.readPages || state.nextCursor || this.data.commentsAfterGap.length ||
        (this.data.commentsStatus !== 'ready' && this.data.commentsStatus !== 'empty') || !this.isActiveCommentState(state)) return
    const changes = new Map<string, CommentVO | null>()
    state.changes = changes
    this.setData({ commentsUpdateStatus: 'loading' })
    await this.loadComments(state, this.loadRevision, changes, null, false, true)
  },

  async refreshMedia(media: MediaState, sources: MediaSource[], initial = false) {
    const pending = sources.filter(source => (initial || source.failed) && !source.resolving)
    if (!pending.length) return
    for (const source of pending) source.resolving = true
    const remaining = new Set(pending)
    const apply = (resolved: MediaSource[], urls: Record<string, string>) => {
      for (const source of resolved) {
        remaining.delete(source)
        source.resolving = false
      }
      const current = this.currentMedia()
      if (!current) return
      // 清单可在签链期间变动，只交付给仍在当前详情中的原媒体节点。
      const updated = new Set(this.mediaSources(current).filter(source => resolved.includes(source)))
      if (!updated.size) return
      for (const source of updated) {
        const src = urls[source.fileID]
        source.failed = !src
        if (!src) continue
        source.src = src
        source.key = ++this.mediaKey
      }
      const { images, photoSlots, imgCount, availableImageCount, videos, videoCover, livePhotos } = this.mediaView(current)
      const videoUpdated = updated.has(current.video)
      this.setData({
        ...(current.images.some(image => updated.has(image)) ? {
          'item.images': images, 'item.photoSlots': photoSlots, 'item.imgCount': imgCount,
          'item.availableImageCount': availableImageCount,
        } : {}),
        ...(videoUpdated ? { 'item.videos': videos, videoFailed: current.video.failed } : {}),
        ...(updated.has(current.videoCover) ? { 'item.videoCover': videoCover, videoCoverFailed: current.videoCover.failed } : {}),
        ...(current.livePhotos.some(photo => updated.has(photo.cover)) ? { 'item.livePhotos': livePhotos } : {}),
        ...(initial && media === current && !remaining.size ? { mediaLoading: false } : {}),
        ...this.mediaRetryView(current),
      }, this.homePhoto || (this.albumDayPlayerId && videoUpdated) ? () => {
        this.tryOpenHomePhoto()
        if (videoUpdated) this.tryOpenAlbumDayPlayer()
      } : undefined)
    }
    try {
      const fileIDs = [...new Set(pending.map(source => source.fileID))]
      const batch = resolveCloudUrls(fileIDs).catch((): Record<string, string> => ({}))
      if (initial && remaining.has(media.video) && resolveCachedCloudUrl) {
        const photos = new Map<string, MediaSource[]>()
        for (const image of media.images) {
          if (!remaining.has(image) || image.fileID === media.video.fileID) continue
          const matches = photos.get(image.fileID)
          if (matches) matches.push(image)
          else photos.set(image.fileID, [image])
        }
        let readyPhotos = new Map<string, string>()
        // 原批次负责签名，照片复用在途请求，同一轮拿到的地址一起更新。
        for (const fileID of photos.keys()) {
          void resolveCachedCloudUrl(fileID).then(async src => {
            if (!src) return
            const flush = !readyPhotos.size
            readyPhotos.set(fileID, src)
            if (!flush) return
            await Promise.resolve()
            const ready = readyPhotos
            readyPhotos = new Map()
            const resolved = [...ready.keys()].flatMap(id => photos.get(id) ?? [])
            apply(resolved.filter(image => remaining.has(image)), Object.fromEntries(ready))
          }).catch(() => undefined)
        }
      }
      const urls = await batch
      apply([...remaining], urls)
    } finally {
      for (const source of remaining) source.resolving = false
    }
  },

  mediaSources(media: MediaState) {
    return [media.video, media.videoCover, ...media.images, ...media.livePhotos.map(photo => photo.cover)]
  },

  mediaView(media: MediaState) {
    const view = ({ src, key }: MediaSource): MediaView => ({ src, key })
    const imageView = (image: MediaSource): ImageView => ({ ...view(image), failed: image.failed })
    const images: DetailVO['images'] = []
    const photoSlots: DetailVO['photoSlots'] = media.images.map((image, index) => {
      const position = index + 1
      // Keep each swipe position stable as signed URLs arrive out of order.
      if (!image.src) return { position, imageIndex: -1 }
      const imageIndex = images.length
      images.push({
        ...imageView(image), position, photoRatio: image.photoRatio,
        isGif: /\.gif(?:[?#]|$)/i.test(image.fileID) || /\.gif(?:[?#]|$)/i.test(image.src),
        ...(!image.failed && image.src === image.failedImageSrc ? { awaitingRecovery: true } : {}),
      })
      const height = image.photoRatio ? Math.min(900, Math.max(440, 670 * image.photoRatio / 100)) : undefined
      return { position, imageIndex, height }
    })
    media.livePhotos.forEach((_, liveIndex) => {
      photoSlots.push({ position: photoSlots.length + 1, imageIndex: -1, liveIndex, height: 520 })
    })
    return {
      images, photoSlots,
      imgCount: images.length,
      photoCount: photoSlots.length,
      filmPhotoCount: media.images.filter(image => image.fileID).length + media.livePhotos.filter(photo => photo.cover.fileID).length,
      availableImageCount: imageAlbumUrls(media.images).length,
      videos: media.video.src || (media.video.fileID && media.video.failed) ? [view(media.video)] : [],
      videoCover: view(media.videoCover),
      livePhotos: media.livePhotos.map(photo => ({ ...photo, cover: imageView(photo.cover) })),
    }
  },

  failedMediaSources(media: MediaState) {
    return [media.video, ...media.images, ...media.livePhotos.map(photo => photo.cover)].filter(source => source.failed)
  },

  mediaRetryView(media: MediaState) {
    const failed = this.failedMediaSources(media)
    return {
      mediaError: failed.length ? MEDIA_ERROR : '',
      mediaRetryKey: failed.map(source => source.key).join(','),
    }
  },

  currentMedia() {
    const media = this.mediaState
    return media?.revision === this.loadRevision && this.data.found && this.data.item?.id === this.momentId ? media : null
  },

  onImgLoad(e: WechatMiniprogram.CustomEvent<{ width?: number; height?: number }>) {
    const { key, src } = e.currentTarget.dataset
    const media = this.currentMedia()
    const image = media?.images.find(image => image.key === key && image.src === src)
    if (!media || !image || image.failed || this.data.loadedImgs[key]) return
    const recovered = image.failedImageSrc === src
    delete image.failedImageSrc
    const { width, height } = e.detail ?? {}
    const photoRatio = width && height && width > 0 && height > 0 ? (height / width) * 100 : undefined
    const ratioChanged = photoRatio !== undefined && image.photoRatio !== photoRatio
    if (ratioChanged) image.photoRatio = photoRatio
    const album = recovered || ratioChanged ? this.mediaView(media) : null
    this.setData({
      loadedImgs: { ...this.data.loadedImgs, [key]: true },
      ...(album ? { 'item.images': album.images, 'item.photoSlots': album.photoSlots,
        'item.availableImageCount': album.availableImageCount } : {}),
    })
  },

  onPolaroidDeveloped(e: WechatMiniprogram.BaseEvent) {
    const first = this.data.item?.images.find(image => image.position === 1)
    if (this.data.polaroidDeveloping && first?.key === e.currentTarget.dataset.key) {
      this.setData({ polaroidDeveloping: false })
    }
  },

  onMediaError(e: WechatMiniprogram.ImageError | WechatMiniprogram.VideoError) {
    const { key, src } = e.currentTarget.dataset
    this.markMediaFailed(key, src)
  },

  onLiveCoverError(e: WechatMiniprogram.CustomEvent<MediaView>) {
    this.markMediaFailed(e.detail.key, e.detail.src)
  },

  markMediaFailed(key: number, src: string) {
    const media = this.currentMedia()
    if (!media) return
    const source = this.mediaSources(media).find(source => source.key === key && source.src === src)
    if (!source?.src || source.failed) return
    source.failed = true
    const isImage = media.images.includes(source)
    if (isImage) {
      source.failedImageSrc = src
      delete source.previewSrc
      delete source.cachedPreviewSrc
      delete source.failedPreviewSrc
    }
    this.invalidateFailedUrl(source.fileID, source.src)
    if (source === media.videoCover) {
      this.setData({ videoCoverFailed: true })
      return
    }
    const loadedImgs = { ...this.data.loadedImgs }
    delete loadedImgs[key]
    const { images, availableImageCount } = this.mediaView(media)
    this.setData({
      ...this.mediaRetryView(media), loadedImgs,
      ...(isImage ? { 'item.images': images, 'item.availableImageCount': availableImageCount } : {}),
      ...(source === media.video ? { videoFailed: true } : {}),
    })
  },

  invalidateFailedUrl(fileID: string, src: string) {
    if (fileID.startsWith('cloud://') && peekCachedUrl(fileID) === src) invalidateCachedUrl(fileID)
  },

  mediaForManualRetry() {
    if (this.refreshOnShow || this.neighborNavigation) return null
    return this.currentMedia()
  },

  async onRetryMedia(e: WechatMiniprogram.BaseEvent) {
    const media = this.mediaForManualRetry()
    if (!media || !this.data.mediaRetryKey || e.currentTarget.dataset.mediaRetryKey !== this.data.mediaRetryKey) return
    await this.refreshMedia(media, this.failedMediaSources(media))
  },

  async onRetryLiveCover(e: WechatMiniprogram.CustomEvent<MediaView>) {
    const media = this.mediaForManualRetry()
    if (!media) return
    const { key, src } = e.detail
    const photo = media.livePhotos.find(photo => photo.cover.key === key && photo.cover.src === src)
    if (photo) await this.refreshMedia(media, [photo.cover])
  },

  async onRetryMissingLiveCover(e: WechatMiniprogram.BaseEvent) {
    const media = this.mediaForManualRetry()
    if (!media) return
    const { key } = e.currentTarget.dataset
    const photo = media.livePhotos.find(({ cover }) => cover.key === key && !cover.src)
    if (photo) await this.refreshMedia(media, [photo.cover])
  },

  async onRetryVideo(e: WechatMiniprogram.BaseEvent) {
    const media = this.mediaForManualRetry()
    if (media && this.data.videoFailed && media.video.key === e.currentTarget.dataset.key) {
      await this.refreshMedia(media, [media.video])
    }
  },

  async onRetryVideoCover(e: WechatMiniprogram.BaseEvent) {
    const media = this.mediaForManualRetry()
    if (media && this.data.videoCoverFailed && media.videoCover.key === e.currentTarget.dataset.key) {
      await this.refreshMedia(media, [media.videoCover])
    }
  },

  onOpenCapsule(e: WechatMiniprogram.BaseEvent) {
    const { item, capsuleCover, capsuleOpening, neighborMomentRevision, loading } = this.data
    const replay = e.currentTarget.dataset.replay === true
    if (!item?.capsuleUnlocked || item.capsuleLocked || replay === capsuleCover || capsuleOpening || this.data.capsuleBurst ||
        loading || this.neighborNavigation || this.refreshOnShow || this.bootState === 'unloaded' ||
        e.currentTarget.dataset.momentRevision !== neighborMomentRevision) return
    const { capsuleKey } = item
    this.clearCapsuleBurst()
    const run = ++this.capsuleRun
    const isCurrent = () => run === this.capsuleRun && this.bootState !== 'unloaded' && !this.refreshOnShow &&
      this.data.item?.capsuleKey === capsuleKey && this.data.item.capsuleUnlocked
    this.setData({ capsuleOpening: true, capsuleRevealed: false })
    lightHaptic?.()
    this.capsuleTimer = setTimeout(() => {
      if (!isCurrent()) return
      const canInteract = !item.isSystem
      this.setData({ capsuleCover: false, capsuleOpening: false, capsuleRevealed: true, capsuleBurst: true, canInteract }, () => {
        if (!isCurrent()) return
        this.capsuleBurstTimer = setTimeout(() => {
          if (!isCurrent()) return
          this.setData({ capsuleBurst: false })
          if (replay) return
          openedCapsules.add(capsuleKey)
          try {
            wx.setStorageSync(CAPSULE_OPENED_STORAGE, [...new Set([...readOpenedCapsules(), capsuleKey])])
          } catch { /* 本次会话仍记住拆封。 */ }
        }, 640)
      })
      if (replay) return
      const { commentState, likeState, loadRevision } = this
      if (!canInteract || !commentState || !likeState || !this.isActiveCommentState(commentState)) return
      const changes = new Map<string, CommentVO | null>()
      commentState.changes = changes
      this.setData({ commentsStatus: 'loading' })
      void this.loadCommentAuthors(commentState, loadRevision).catch(() => undefined)
      void this.loadComments(commentState, loadRevision, changes)
      void this.loadInteractions(likeState, loadRevision, { likes: true, neighbors: false })
    }, 420)
  },

  likeFeedbackRevision: 0,
  clearMutualLikeGlow() {
    this.likeFeedbackRevision++
    if (this.mutualLikeTimer !== undefined) clearTimeout(this.mutualLikeTimer)
    this.mutualLikeTimer = undefined
    if (this.data.mutualLikeGlow) this.setData({ mutualLikeGlow: false })
  },

  clearCapsuleBurst() {
    this.capsuleRun++
    if (this.capsuleTimer !== undefined) clearTimeout(this.capsuleTimer)
    if (this.capsuleBurstTimer !== undefined) clearTimeout(this.capsuleBurstTimer)
    this.capsuleTimer = this.capsuleBurstTimer = undefined
    if (this.data.capsuleOpening || this.data.capsuleBurst) this.setData({ capsuleOpening: false, capsuleBurst: false })
  },

  clearCapsuleRefresh() {
    if (this.capsuleRefreshTimer !== undefined) clearTimeout(this.capsuleRefreshTimer)
    this.capsuleRefreshTimer = undefined
  },

  scheduleCapsuleRefresh(moment: Moment, revision: number) {
    const day = 86400000
    const date = moment.unlockDate
    const due = date && /^\d{4}-\d{2}-\d{2}$/.test(date)
      ? Date.parse(date + 'T00:00:00+08:00')
      : (Math.floor((Date.now() + BEIJING_OFFSET_MS) / day) + (moment.capsuleDaysLeft || 1)) * day - BEIJING_OFFSET_MS
    if (!Number.isFinite(due) || due <= Date.now()) return
    const arm = () => {
      // Long waits exceed the signed 32-bit timeout limit. Only the server may unlock.
      const timer = setTimeout(() => {
        if (this.capsuleRefreshTimer !== timer) return
        this.capsuleRefreshTimer = undefined
        if (this.bootState !== 'ready' || this.refreshOnShow || this.loadRevision !== revision ||
            this.momentId !== moment.id || !this.data.item?.capsuleLocked || this.data.item.id !== moment.id ||
            !this.commentState || !this.isActiveCommentState(this.commentState)) return
        if (Date.now() < due) return arm()
        void this.loadAll(moment.id, true, undefined, undefined, false, undefined, true)
      }, Math.min(2_000_000_000, Math.max(1, due - Date.now())))
      this.capsuleRefreshTimer = timer
      ;(timer as unknown as { unref?: () => void }).unref?.()
    }
    arm()
  },

  onUnload() {
    this.clearCapsuleRefresh()
    cancelCuratedSheet(this)
    this.clearCapsuleBurst()
    this.clearMutualLikeGlow()
    this.cancelSavePhotoLoading()
    this.moreScrollRevision++
    if (this.commentState) flushCommentDraft(this.commentState.draftKey)
    this.previewingImage = false
    this.savingPhotoDialog = false
    if (this.data.postcardOpen) this.onClosePostcard()
    this.searchMatchScroll = null
    this.cancelHomePhoto()
    this.imagePreview = null
    this.clearChildNavigation()
    this.visitSession = undefined
    this.sameDayCompose?.cancel()
    this.sameDayCompose = null
    this.cancelVisitHandoff?.()
    this.cancelVisitHandoff = undefined
    this.cancelAllMomentsNavigation = undefined
    this.loadRevision++
    this.activeLoadRevision = null
    this.shareMenuPending = true
    this.mediaState = null
    this.stopFollowingComment?.()
    this.stopFollowingMomentEdits?.()
    this.stopFollowingMomentEdits = undefined
    this.pendingEditRefresh = null
    this.stopFollowingMomentDeletion?.()
    this.momentDeleteConfirmation = null
    this.commentDeleteConfirmation = null
    this.commentActions = null
    this.commentState = null
    this.pendingCommentWrites.clear()
    this.pendingLikeWrites.clear()
    this.likeState = null
    this.bootState = 'unloaded'
    if (this.timelineLikeListener) this.openerChannel?.off('timelineLikeChanged', this.timelineLikeListener)
    if (this.albumOriginalPhotoListener) this.openerChannel?.off('albumOriginalPhoto', this.albumOriginalPhotoListener)
    this.albumOriginalPhotoListener = null
    this.albumOriginalPhoto = null
    if (this.curatedBookListener) this.openerChannel?.off('curatedBook', this.curatedBookListener)
    this.curatedBookListener = null
    this.curatedBook = null
    if (this.dayMemoryListener) this.openerChannel?.off(this.dayMemoryEvent, this.dayMemoryListener)
    this.dayMemoryListener = null
    this.dayMemoryContext = null
    this.pendingDayMemoryContext = null
    this.dayMemoryMoment = null
    this.neighborNavigation = null
    this.openerChannel?.emit('momentDetailClosed')
    this.openerChannel = null
    this.timelineLikeListener = null
    this.pauseDetailVideo()
    this.stopLivePlayback()
    this.stopVoice()
  },

  onHide() {
    this.clearCapsuleRefresh()
    cancelCuratedSheet(this, true)
    this.clearCapsuleBurst()
    this.clearMutualLikeGlow()
    this.moreScrollRevision++
    if (this.commentState) flushCommentDraft(this.commentState.draftKey)
    if (this.previewingImage || this.data.postcardOpen || this.data.filmPhotos.length > 0 || this.savingPhotoDialog) {
      // 相册接口可能在 onShow 之前完成，保留这次系统弹窗的返页标记。
      if (this.savingPhotoDialog) this.previewingImage = true
      this.imagePreview = null
      this.pauseDetailVideo()
      this.stopLivePlayback()
      this.stopVoice()
      return
    }
    this.searchMatchScroll = null
    if (this.data.searchMatchIndex >= 0) this.setData({ searchMatchIndex: -1 })
    this.cancelHomePhoto()
    this.imagePreview = null
    this.clearChildNavigation()
    this.hideRevision++
    this.cancelSavePhotoLoading()
    this.refreshOnShow = true
    this.setData({ moreOpen: false, moreScrollTarget: '', commentStampOpen: false,
      commentDraft: this.data.commentDraft, commentInputRevision: this.data.commentInputRevision + 1 })
    this.retireSameDayActions()
    const panel = this.data.placeMemories
    if (panel.expanded || panel.status === 'loading') {
      this.setData({ placeMemories: {
        ...panel, status: panel.status === 'loading' ? 'idle' : panel.status, openingId: '',
        actionRevision: panel.actionRevision + 1, rowRevision: panel.rowRevision + 1,
      } })
    }
    this.momentDeleteConfirmation = null
    this.commentDeleteConfirmation = null
    this.commentActions = null
    this.stopFollowingComment?.()
    this.neighborNavigation = null
    if (this.data.neighborNavigationStatus !== 'idle') this.setData({ neighborNavigationStatus: 'idle' })
    this.pauseDetailVideo()
    this.stopLivePlayback()
    this.stopVoice()
  },

  showLoadError(message: string, keepVisible = false) {
    this.setData({
      found: keepVisible && this.data.found, loading: false, loadError: message,
      loadErrorRevision: this.data.loadErrorRevision + 1,
    })
  },

  async onRetry(e?: WechatMiniprogram.BaseEvent): Promise<void> {
    if (this.refreshOnShow || this.data.loading || this.data.placeMemories.openingId || !this.data.loadError ||
        e?.currentTarget.dataset.loadErrorRevision !== this.data.loadErrorRevision) return
    return this.loadPage(this.data.found)
  },

  visibleMoment() {
    return this.bootState === 'ready' && this.data.found ? this.data.item : null
  },

  emitPlaceMembershipChange(opener: WechatMiniprogram.EventChannel | null,
    item: { locationKey: string; location: string; id: string }, after: string, afterName: string) {
    if (after === item.locationKey && afterName === item.location) return
    if (afterName === item.location) opener?.emit('placeMembershipChanged', item.locationKey, after, item.id)
    else opener?.emit('placeMembershipChanged', item.locationKey, after, item.id, { before: item.location, after: afterName })
  },

  updateSameDayMemories(panel: SameDayMemories | null, related?: boolean) {
    const revision = this.data.sameDayRevision + 1
    const session = panel?.expanded ? this.visitSession?.getCurrent() : undefined
    const canRecordSameDayMemory = !!panel && !!session && canRecordOnDate(panel.date, session.couple?.startDate)
    this.setData({ sameDayMemories: panel, sameDayRelated: related ?? this.data.sameDayRelated,
      sameDayRevision: revision, canRecordSameDayMemory })
    return revision
  },

  retireSameDayActions() {
    const panel = this.data.sameDayMemories
    if (panel) this.updateSameDayMemories({ ...panel, openingId: '',
      status: panel.status === 'loading' ? 'error' : panel.status })
  },

  isCurrentSameDay(revision: unknown) {
    const scope = this.commentState
    return revision === this.data.sameDayRevision && this.bootState === 'ready' && !this.refreshOnShow &&
      !!this.visitSession?.getCurrent() && (!!this.data.sameDayTimelineDate || !!scope && this.isActiveCommentState(scope))
  },

  canUseSameDay(revision: unknown) {
    return this.isCurrentSameDay(revision) && !this.data.loading && !this.neighborNavigation &&
      !this.returningToMemoryList && !this.childNavigation
  },

  onTapHeadDate(e: WechatMiniprogram.BaseEvent) {
    return this.showSameDayMemories(e, true)
  },

  onToggleSameDayMemories(e: WechatMiniprogram.BaseEvent) {
    return this.showSameDayMemories(e)
  },

  showSameDayMemories(e: WechatMiniprogram.BaseEvent, fromDate = false) {
    const { sameDayRevision, momentRevision } = e.currentTarget.dataset
    if (!this.canUseSameDay(sameDayRevision) || momentRevision !== this.data.neighborMomentRevision || this.data.sameDayRelated) return
    const item = this.visibleMoment()
    const panel = this.data.sameDayMemories
    if (!item?.sameDayDate || item.isSystem || panel?.openingId || (!fromDate && panel?.status === 'loading')) return
    if (fromDate) lightHaptic()
    if (panel?.expanded && !fromDate) {
      this.updateSameDayMemories({ ...panel, expanded: false })
      this.setData({ moreScrollTarget: '' })
      return
    }
    if (panel && !panel.expanded) this.updateSameDayMemories({ ...panel, expanded: true })
    this.scrollMoreSheetTo('detail-same-day')
    if (!panel) return this.loadSameDayMemories({ originId: item.id, date: item.sameDayDate, expanded: true, status: 'loading', items: [] })
  },

  onOpenSameDayTimeline(e: WechatMiniprogram.BaseEvent) {
    const panel = this.data.sameDayMemories
    const item = this.visibleMoment()
    const scope = this.commentState
    if (!this.canUseSameDay(e.currentTarget.dataset.sameDayRevision) || this.data.sameDayRelated || !panel?.expanded ||
        panel.status !== 'ready' || panel.openingId || !item || item.id !== panel.originId || item.sameDayDate !== panel.date || !scope) return
    this.navigateToChild({
      url: `/pages/moment-detail/moment-detail?sameDayTimeline=${panel.date}`,
      events: { momentDeleted: (id: string) => {
        if (!this.isActiveCommentState(scope)) return
        this.removeSameDayMemory(id)
        this.openerChannel?.emit('momentDeleted', id)
      } },
    }, scope, '未能打开当天时间线，请重试')
  },

  onBackFromSameDayTimeline(e: WechatMiniprogram.BaseEvent) {
    if (this.childNavigation) return
    if (this.data.sameDayTimelineDate && e.currentTarget.dataset.sameDayRevision === this.data.sameDayRevision) {
      return this.returnToMemoryList('未能返回原文，请重试')
    }
    if (this.data.fromSameDayTimeline && !this.data.loading && !this.neighborNavigation &&
        e.currentTarget.dataset.momentRevision === this.data.neighborMomentRevision) {
      return this.returnToMemoryList('未能返回当天时间线，请重试')
    }
  },

  onRecordSameDayMemory(e: WechatMiniprogram.BaseEvent) {
    const revision = e.currentTarget.dataset.sameDayRevision
    const panel = this.data.sameDayMemories
    const item = this.visibleMoment()
    if (!this.canUseSameDay(revision) || this.data.sameDayRelated || !panel?.expanded || panel.openingId ||
        panel.status === 'loading' || !item || item.id !== panel.originId) return
    this.openSameDayCompose(item, panel.date, false)
  },

  onRecordPartnerMemory(e: WechatMiniprogram.BaseEvent) {
    const { momentId, momentRevision, inputRevision } = e.currentTarget.dataset
    const item = this.visibleMoment()
    if (!item?.partnerDraftDate || item.id !== momentId || momentRevision !== this.data.neighborMomentRevision ||
        inputRevision !== this.data.commentInputRevision || !this.canUseSameDay(this.data.sameDayRevision)) return
    this.openSameDayCompose(item, item.partnerDraftDate, true)
  },

  openSameDayCompose(item: DetailVO, date: string, direct: boolean) {
    const scope = this.commentState
    if (!scope) return
    const session = this.visitSession
    const current = session?.getCurrent()
    if (!current || !canRecordOnDate(date, current.couple?.startDate)) return

    const { hideRevision, loadRevision } = this
    const revision = this.data.sameDayRevision
    const isSourceCurrent = () => this.loadRevision === loadRevision && !!session?.getCurrent() &&
      this.isActiveCommentState(scope) && this.visibleMoment()?.id === item.id &&
      (direct || (!this.data.sameDayRelated && this.data.sameDayMemories?.date === date && this.data.sameDayMemories.expanded))
    const canReturn = () => isSourceCurrent() && this.hideRevision === hideRevision + 1 &&
      (direct || this.data.sameDayRevision === revision + 1)
    const handoff = prepareAnniversaryDateDraft({
      date, fromMomentDetail: true,
      location: direct ? item.visitLocation ?? undefined : undefined,
      tag: direct ? item.tag : undefined,
      isCurrent: () => {
        const activeSession = session?.getCurrent()
        const valid = this.sameDayCompose === navigation && !!activeSession && canRecordOnDate(date, activeSession.couple?.startDate) &&
          (this.refreshOnShow ? canReturn() : this.hideRevision === hideRevision && this.isCurrentSameDay(revision) && isSourceCurrent())
        if (valid) navigation.opened = true
        return valid
      },
      onSaved: savedDate => {
        if (this.sameDayCompose === navigation && canReturn() && savedDate === date) navigation.savedOnSameDay = true
      },
    })
    const navigation = { cancel: handoff.cancel, canReturn, opened: false, direct, savedOnSameDay: false }
    this.sameDayCompose = navigation
    this.navigateToChild({ url: `/pages/compose/compose?anniversaryDateDraft=${handoff.token}&fromMomentDetail=1` },
      scope, '未能打开写回忆，请重试', () => {
        handoff.cancel()
        if (this.sameDayCompose === navigation) this.sameDayCompose = null
      })
  },

  onLoadSameDayMemories(e: WechatMiniprogram.BaseEvent) {
    const panel = this.data.sameDayMemories
    if (!this.canUseSameDay(e.currentTarget.dataset.sameDayRevision) || this.data.sameDayRelated || !panel?.expanded ||
        panel.openingId || panel.status === 'loading' || (panel.status === 'ready' && !panel.continuation)) return
    return this.loadSameDayMemories(panel)
  },

  async loadSameDayMemories(panel: SameDayMemories) {
    const { date, originId, continuation } = panel
    const { cursor, version } = continuation ?? {}
    const revision = this.updateSameDayMemories({ ...panel, status: 'loading', notice: '' })
    try {
      const page = await listMomentsPage({ dayMemoryDate: date, dayMemoryCursor: cursor,
        expectedTimelineVersion: version, dayMemoryIncludeVoice: true, fresh: true })
      if (!this.isCurrentSameDay(revision)) return
      if (page.matchedDate !== date) throw new Error('未收到当天的回忆')
      if (page.timelineChanged || (cursor && page.timelineVersion !== version)) {
        this.updateSameDayMemories({ ...panel, status: 'error', items: cursor ? [] : panel.items, continuation: undefined })
        return
      }
      const next = page.hasMore ? page.nextCursor : undefined
      const nextVersion = page.timelineVersion
      if (page.hasMore && (typeof nextVersion !== 'number' || !Number.isInteger(nextVersion) || !next?.id ||
          next.momentDate !== date || !Number.isFinite(next.createdAt) ||
          (cursor && (cursor.createdAt < next.createdAt || (cursor.createdAt === next.createdAt && cursor.id <= next.id))))) {
        throw new Error('同日回忆分页位置无效')
      }
      // 首屏只在刷新成功后替换旧列表，分页接在现有卡片后面。
      const couple = readAuthorCouple()
      const items = cursor ? [...panel.items] : []
      const seen = new Set([originId, ...items.map(memory => memory.id)])
      for (const memory of page.items) {
        if (!memory.id || seen.has(memory.id) || memory.momentDate !== date || memory.kind === 'system') continue
        seen.add(memory.id)
        const { authorRole } = memory
        const author = resolveAuthorName(couple, authorRole, this.myRole)
        items.push({ id: memory.id, authorRole, author, ...sameDayPreview(author, memory.content, memory) })
      }
      this.updateSameDayMemories({ ...panel, notice: '', status: 'ready', items,
        continuation: next && typeof nextVersion === 'number' ? { cursor: next, version: nextVersion } : undefined })
    } catch {
      if (this.isCurrentSameDay(revision)) this.updateSameDayMemories({ ...panel, status: 'error' })
    }
  },

  onOpenSameDayMemory(e: WechatMiniprogram.BaseEvent) {
    const { id, sameDayRevision } = e.currentTarget.dataset
    const panel = this.data.sameDayMemories
    if (!this.canUseSameDay(sameDayRevision) || this.data.sameDayRelated || !panel?.expanded ||
        panel.status === 'loading' || panel.openingId || !panel.items.some(memory => memory.id === id)) return
    if (this.data.sameDayTimelineDate) {
      const current = this.visitSession?.getCurrent()
      if (!current?.coupleId) return
      const { date } = panel
      const [year, month] = date.split('-').map(Number)
      const filters = encodeURIComponent(JSON.stringify({ year, month, momentDate: date }))
      const owner = JSON.stringify([current.openid, current.role, current.coupleId])
      const currentVisit = () => this.bootState === 'ready' && !!this.visitSession?.getCurrent() &&
        this.data.sameDayRevision === sameDayRevision + Number(this.refreshOnShow)
      this.navigateToChild({
        url: `/pages/moment-detail/moment-detail?id=${encodeURIComponent(id)}&fromRecapDay=1&fromSameDayTimeline=1&filters=${filters}`,
        success: ({ eventChannel }) => {
          if (currentVisit()) eventChannel?.emit('recapDayMemoryContext', { owner, date, ids: panel.items.map(memory => memory.id) })
        },
        events: { momentDeleted: (deletedId: string) => {
          if (!this.visitSession?.getCurrent() || this.bootState === 'unloaded') return
          this.removeSameDayMemory(deletedId)
          this.openerChannel?.emit('momentDeleted', deletedId)
        } },
      }, null, '未能打开这条回忆，请重试')
      return
    }
    return this.openSameDayMemory(id, panel, false)
  },

  onReturnToSameDayMemories(e: WechatMiniprogram.BaseEvent) {
    const panel = this.data.sameDayMemories
    if (!this.canUseSameDay(e.currentTarget.dataset.sameDayRevision) || !this.data.sameDayRelated || !panel || panel.openingId) return
    return this.openSameDayMemory(panel.originId, panel, true)
  },

  removeSameDayMemory(id: string) {
    const panel = this.data.sameDayMemories
    if (panel?.items.some(memory => memory.id === id)) {
      this.updateSameDayMemories({ ...panel, openingId: '', items: panel.items.filter(memory => memory.id !== id),
        notice: '这条回忆已不在这一天' })
    }
  },

  async openSameDayMemory(id: string, panel: SameDayMemories, returning: boolean) {
    const originScrollTop = returning ? panel.originScrollTop : this.lastPageScrollTop
    const revision = this.updateSameDayMemories({ ...panel, openingId: id, failedId: '', notice: '' })
    let moment: Moment | null
    try {
      moment = await getMoment(id, { fresh: true })
      if (moment !== null && moment?.id !== id) throw new Error('未收到回忆详情')
    } catch {
      if (this.isCurrentSameDay(revision)) this.updateSameDayMemories({ ...panel, failedId: id })
      return
    }
    if (!this.isCurrentSameDay(revision)) return
    if (this.childNavigation || this.returningToMemoryList) {
      this.retireSameDayActions()
      return
    }
    const sameDate = moment && moment.kind !== 'system' && (moment.momentDate || momentDateOf(moment)) === panel.date
    if (!returning && !sameDate) {
      this.removeSameDayMemory(id)
      return
    }
    this.cancelHomePhoto()
    this.imagePreview = null
    this.updateSameDayMemories(returning && !sameDate ? null : { ...panel, originScrollTop, failedId: '' }, !returning)
    this.momentId = id
    return this.loadAll(id, false, moment)
  },

  resetPlaceMemories() {
    this.placeRevision++
    const { actionRevision, rowRevision } = this.data.placeMemories
    this.setData({ placeMemories: { ...EMPTY_PLACE_MEMORIES, actionRevision: actionRevision + 1, rowRevision: rowRevision + 1 } })
  },

  onOpenPlaceImprint(e: WechatMiniprogram.BaseEvent) {
    const item = this.visibleMoment()
    const { momentId, momentRevision } = e.currentTarget.dataset
    if (!item?.locationKey || item.isSystem || item.id !== momentId || momentRevision !== this.data.neighborMomentRevision ||
        this.data.loading || this.refreshOnShow || this.neighborNavigation) return
    if (!this.data.moreOpen) lightHaptic()
    if (!this.data.placeMemories.expanded) return this.onTogglePlaceMemories(e)
    this.scrollMoreSheetTo('detail-place-memories')
  },

  scrollMoreSheetTo(target: 'detail-same-day' | 'detail-place-memories') {
    if (this.bootState === 'unloaded') return
    const revision = ++this.moreScrollRevision
    this.setData({ moreOpen: true, moreScrollTarget: '' }, () => {
      const scroll = () => {
        if (this.bootState !== 'unloaded' && revision === this.moreScrollRevision && this.data.moreOpen &&
            (target !== 'detail-place-memories' || this.data.placeMemories.expanded)) {
          this.setData({ moreScrollTarget: target })
        }
      }
      if (typeof wx.nextTick === 'function') wx.nextTick(scroll)
      else if (typeof setTimeout === 'function') setTimeout(scroll, 0)
      else scroll()
    })
  },

  onTogglePlaceMemories(e?: WechatMiniprogram.BaseEvent) {
    const item = this.visibleMoment()
    const { momentId, momentRevision } = e?.currentTarget.dataset ?? {}
    if (this.refreshOnShow || this.data.loading || this.neighborNavigation || !item?.locationKey ||
        (e && (momentId !== item.id || momentRevision !== this.data.neighborMomentRevision))) return
    const panel = this.data.placeMemories
    const expanded = !panel.expanded
    this.setData({
      ...(!expanded ? { moreScrollTarget: '' as const } : {}),
      placeMemories: {
        ...panel, expanded, openingId: '', actionRevision: panel.actionRevision + 1, rowRevision: panel.rowRevision + 1,
      },
    })
    if (expanded) {
      this.scrollMoreSheetTo('detail-place-memories')
      if (panel.status === 'idle') return this.loadPlaceMemories()
    }
  },

  onLoadPlaceMemories(e?: WechatMiniprogram.BaseEvent) {
    const panel = this.data.placeMemories
    if (this.neighborNavigation || e?.currentTarget.dataset.actionRevision !== panel.actionRevision ||
        (panel.status !== 'error' && (panel.status !== 'ready' || !panel.hasMore))) return
    return this.loadPlaceMemories()
  },

  async loadPlaceMemories() {
    const item = this.visibleMoment()
    const scope = this.commentState
    const panel = this.data.placeMemories
    if (this.refreshOnShow || this.data.loading || !item?.locationKey ||
        !scope || !this.isActiveCommentState(scope) || !panel.expanded ||
        panel.openingId || panel.status === 'loading' || (panel.status === 'ready' && !panel.hasMore)) return
    const revision = this.placeRevision
    const hideRevision = this.hideRevision
    const isCurrent = () => hideRevision === this.hideRevision && revision === this.placeRevision &&
      this.visibleMoment()?.id === item.id && this.isActiveCommentState(scope)
    this.setData({ placeMemories: { ...panel, status: 'loading', actionRevision: panel.actionRevision + 1 } })
    try {
      // The old cloud accepts coordinate keys, but can't filter the trimmed-name group.
      const scanNames = item.legacyLocation && item.locationKey.startsWith('name:')
      const cursor = panel.skip > 0 && !panel.nextCursor ? undefined : panel.nextCursor
      // The panel already prevents duplicate taps. A resumed read must bypass any older cloud read.
      const { items, hasMore, nextCursor, scannedCount = items.length } = !scanNames && cursor !== undefined
        ? await listMomentsPage({ locationKey: item.locationKey, locationPreview: true, cursor, limit: 3, fresh: true })
        : await listMomentsPage({
          locationKey: scanNames ? undefined : item.locationKey,
          cursor, skip: cursor === undefined ? panel.skip : 0, limit: scanNames ? 20 : 3, fresh: true,
        })
      if (!isCurrent()) return
      const seen = new Set([item.id, ...panel.items.map(memory => memory.id)])
      const couple = readAuthorCouple()
      const previews = [...panel.items]
      for (const memory of items) {
        if (seen.has(memory.id) || memory.kind === 'system') continue
        if (scanNames || 'location' in memory) {
          const location = 'location' in memory ? memory.location as MomentLocation | null : null
          if (legacyLocationKey(location) !== item.locationKey) continue
        }
        seen.add(memory.id)
        const summary = memoryPreviewText(memory.content)
        const { authorRole } = memory
        const author = resolveAuthorName(couple, authorRole, this.myRole)
        const date = memory.momentDate ?? ''
        const year = /^\d{4}-(0[1-9]|1[0-2])-\d{2}$/.test(date) ? date.slice(0, 4) : ''
        previews.push({ id: memory.id, date, year, authorRole, author, summary: summary || '打开回忆' })
      }
      this.setData({ placeMemories: {
        ...this.data.placeMemories, status: 'ready', items: previews, nextCursor: nextCursor ?? null,
        hasMultipleYears: new Set(previews.map(memory => memory.year).filter(Boolean)).size > 1,
        hasMore: hasMore && scannedCount > 0, skip: panel.skip + scannedCount,
      } })
    } catch {
      if (isCurrent()) this.setData({ placeMemories: { ...this.data.placeMemories, status: 'error' } })
    }
  },

  onTapPlaceMemory(e: WechatMiniprogram.BaseEvent) {
    const { id, rowRevision } = e.currentTarget.dataset
    const scope = this.commentState
    const panel = this.data.placeMemories
    const item = this.visibleMoment()
    if (typeof id !== 'string' || rowRevision !== panel.rowRevision || this.refreshOnShow || this.data.loading || this.neighborNavigation ||
        !item || !scope || !this.isActiveCommentState(scope) || !panel.expanded || panel.openingId ||
        !panel.items.some(memory => memory.id === id)) return
    if (this.data.placeChild) {
      if (panel.status === 'loading') return
      return this.openPlaceMemoryInPage(id, item.locationKey, scope, panel)
    }
    const opener = this.openerChannel
    this.navigateToChild({
      url: `/pages/moment-detail/moment-detail?id=${encodeURIComponent(id)}&fromPlace=1`,
      events: {
        placeMembershipObserved: (momentId: string, key: string, name: string) => {
          if (!this.isActiveCommentState(scope)) return
          if (key !== this.visibleMoment()?.locationKey && this.data.placeMemories.items.some(memory => memory.id === momentId)) {
            this.resetPlaceMemories()
          }
          opener?.emit('placeMembershipObserved', momentId, key, name)
        },
        momentDeleted: (momentId: string) => {
          opener?.emit('momentDeleted', momentId)
          if (!this.isActiveCommentState(scope)) return
          if (momentId === scope.momentId && momentId === this.momentId) {
            const key = momentDeletionKey(scope)
            if (this.confirmedMomentDeletionKey === key) return
            this.confirmedMomentDeletionKey = key
            // 已开始的回读可能持有删除前的快照，需要立即淘汰。
            if (!this.refreshOnShow || this.data.loading) this.refreshConfirmedMomentDeletion()
          } else if (this.data.placeMemories.items.some(memory => memory.id === momentId)) {
            this.resetPlaceMemories()
          }
        },
        placeMembershipChanged: (...change: [before: string, after: string, id: string, names?: { before: string; after: string }]) => {
          opener?.emit('placeMembershipChanged', ...change)
          const [before, after] = change
          const key = this.visibleMoment()?.locationKey
          if (before !== after && key && this.isActiveCommentState(scope) && (key === before || key === after)) this.resetPlaceMemories()
        },
      },
    }, scope, '未能打开这条回忆，请重试')
  },

  async openPlaceMemoryInPage(id: string, locationKey: string, scope: CommentState, panel: PlaceMemoriesView) {
    const current = () => !this.refreshOnShow && this.isActiveCommentState(scope) &&
      this.visibleMoment()?.locationKey === locationKey && this.data.placeMemories.rowRevision === panel.rowRevision
    this.setData({ placeMemories: { ...panel, openingId: id, failedId: '' } })
    let moment: Moment | null
    try {
      moment = await getMoment(id, { fresh: true })
      if (moment !== null && moment?.id !== id) throw new Error('未收到回忆详情')
    } catch {
      if (current()) this.setData({ placeMemories: { ...this.data.placeMemories, openingId: '', failedId: id } })
      return
    }
    if (!current()) return
    const latestKey = moment && moment.kind !== 'system' ? moment.locationKey ?? legacyLocationKey(moment.location) : ''
    if (latestKey !== locationKey) {
      const latest = this.data.placeMemories
      const items = latest.items.filter(memory => memory.id !== id)
      this.setData({ placeMemories: { ...latest, openingId: '', items,
        hasMultipleYears: new Set(items.map(memory => memory.year).filter(Boolean)).size > 1 } })
      this.openerChannel?.emit('placeMembershipObserved', id, latestKey, moment?.location?.name ?? '')
      wx.showToast({ title: '这条回忆已不在此地点', icon: 'none' })
      return
    }
    this.momentId = id
    await this.loadAll(id, false, moment)
  },

  clearChildNavigation() {
    if (this.childNavigation?.timer !== undefined) clearTimeout(this.childNavigation.timer)
    this.childNavigation = null
  },

  navigateToChild(options: Pick<WechatMiniprogram.NavigateToOption, 'url' | 'events' | 'success'>, scope: CommentState | null, failureTitle: string,
    onFailure?: () => void) {
    const loadRevision = this.loadRevision
    if (this.childNavigation?.loadRevision === loadRevision) return

    // 打开成功后等 onHide 解锁，避免转场期间再打开一个页面；补齐兜底超时防止异常缺失回调锁死页面。
    const navigation: { loadRevision: number; timer?: ReturnType<typeof setTimeout> } = { loadRevision }
    this.childNavigation = navigation
    this.cancelHomePhoto()
    let settled = false
    const clearTimer = () => {
      if (navigation.timer !== undefined) {
        clearTimeout(navigation.timer)
        navigation.timer = undefined
      }
    }
    const settle = (opened: boolean) => {
      if (settled) return false
      settled = true
      if (opened) {
        clearTimer()
        const unlockTimer = setTimeout(() => {
          if (this.childNavigation === navigation) this.clearChildNavigation()
        }, 5000)
        ;(unlockTimer as unknown as { unref?: () => void })?.unref?.()
        navigation.timer = unlockTimer
        return true
      }
      clearTimer()
      onFailure?.()
      if (this.childNavigation !== navigation) return false
      this.childNavigation = null
      if (this.loadRevision === loadRevision && (scope ? this.isActiveCommentState(scope) : this.isCurrentSameDay(this.data.sameDayRevision))) {
        wx.showToast({ title: failureTitle, icon: 'none' })
      }
      return false
    }
    const fallbackTimer = setTimeout(() => {
      if (this.childNavigation === navigation) settle(false)
    }, 8000)
    ;(fallbackTimer as unknown as { unref?: () => void })?.unref?.()
    navigation.timer = fallbackTimer
    try {
      wx.navigateTo({
        ...options,
        success: result => { if (settle(true)) options.success?.(result) },
        fail: () => settle(false),
        complete: res => settle(res?.errMsg === 'navigateTo:ok'),
      })
    } catch {
      settle(false)
    }
  },

  hideMomentShareMenu() {
    this.shareMenuPending = true
    wx.hideShareMenu?.({ menus: ['shareAppMessage', 'shareTimeline'] })
  },

  onRecordPlaceVisit(e: WechatMiniprogram.BaseEvent) {
    const item = this.visibleMoment()
    const scope = this.commentState
    const { momentId, momentRevision } = e.currentTarget.dataset
    const loadRevision = this.loadRevision
    const session = this.visitSession
    if (!item?.visitLocation || item.id !== momentId || this.momentId !== momentId || momentRevision !== loadRevision ||
        this.data.loading || this.neighborNavigation || this.returningToMemoryList || this.refreshOnShow ||
        this.childNavigation?.loadRevision === loadRevision || !scope || !this.isActiveCommentState(scope) || !session?.getCurrent()) return
    const handoff = prepareFootprintVisit({
      location: item.visitLocation,
      fromMomentDetail: true,
      isCurrent: () => !!session.getCurrent() && loadRevision === this.loadRevision && this.momentId === momentId &&
        !this.neighborNavigation && this.isActiveCommentState(scope),
    })
    this.cancelVisitHandoff = handoff.cancel
    this.navigateToChild({ url: `/pages/compose/compose?footprintVisit=${handoff.token}&fromMomentDetail=1` },
      scope, '未能打开写回忆，请重试', handoff.cancel)
  },

  onToggleMore(e: WechatMiniprogram.BaseEvent) {
    const item = this.visibleMoment()
    const { momentId, momentRevision } = e.currentTarget.dataset
    if (!item || item.isSystem || item.id !== momentId || momentRevision !== this.data.neighborMomentRevision) return
    if (e.type === 'close') {
      if (this.data.moreOpen) this.setData({ moreOpen: false, moreScrollTarget: '' })
      return
    }
    if (this.data.loading || this.refreshOnShow || this.neighborNavigation) return
    if (!this.data.moreOpen) lightHaptic()
    this.moreScrollRevision++
    this.setData({ moreOpen: !this.data.moreOpen, moreScrollTarget: '', canSetCover: !!this.coverChoice() })
  },

  coverChoice() {
    const item = this.visibleMoment()
    const session = this.visitSession?.getCurrent()
    const couple = session?.couple
    if (!isCoupleCoverSupported?.() || !couple?.memberA?.openid || !couple.memberB?.openid ||
        couple.memberA.openid === couple.memberB.openid || session?.coupleId !== couple.id ||
        (session.role === 'A' ? couple.memberA : couple.memberB).openid !== session.openid ||
        !item || !/^[\w-]{1,128}$/.test(item.id) || !this.coverMomentDate || item.isSystem || item.capsuleLocked ||
        this.data.capsuleCover || !this.data.canInteract || this.data.loadError || this.data.momentDeletionStatus === 'pending' ||
        (this.coverUnlockDate && this.coverUnlockDate > dateKeyFromTs(Date.now()))) return
    const media = this.currentMedia()
    const photo = media && this.gallerySources(media)[this.data.galleryIndex]
    const id = photo?.fileID
    const root = 'moments/' + couple.id + '/'
    const path = id?.replace(/^cloud:\/\/[\w.-]+\//, '')
    if (!media || !photo || photo.failed || !id || id.length > 2048 || !path || path === id || !path.startsWith(root) ||
        /[\s\\?#]|\.(mp4|mov|m4v|webm|avi|mkv|3gp|mp3|m4a|aac|wav)$/i.test(path) ||
        /^(?:videos|voices|previews|picks)\//i.test(path.slice(root.length)) || id === media.video.fileID ||
        media.livePhotos.some(live => live.video === id || (live.cover === photo &&
          !live.video?.startsWith(id.slice(0, id.indexOf('/', 8) + 1) + root)))) return
    try {
      if (path.split('/').map(decodeURIComponent).some(part => !part || part === '.' || part === '..' || /[/\\%\u0000-\u001f]/.test(part))) return
    } catch { return }
    return { mode: 'pick-moment', momentId: item.id, imageFileID: id, previewUrl: imagePreviewUrl(photo),
      date: this.coverMomentDate === UNKNOWN_MOMENT_DATE ? '' : this.coverMomentDate,
      excerpt: Array.from(item.content || '').slice(0, 28).join('') }
  },

  onSetCoupleCover(e: WechatMiniprogram.BaseEvent) {
    const item = this.moreActionMoment(e)
    const scope = this.commentState
    const visit = this.visitSession
    const pick = this.coverChoice()
    if (!item || !pick || !scope || !this.isActiveCommentState(scope) || this.childNavigation ||
        this.returningToMemoryList || this.data.galleryIndex !== e.currentTarget.dataset.galleryIndex) return
    const snapshot = { ...pick }
    this.setData({ moreOpen: false, moreScrollTarget: '' })
    this.navigateToChild({ url: '/subpages/cover/cover', success: ({ eventChannel }) => {
      if (visit && this.visitSession === visit && visit.getCurrent() && this.bootState !== 'unloaded') {
        eventChannel.emit('pickMoment', snapshot)
      }
    } }, scope, '暂时打不开扉页，请重试')
  },

  moreActionMoment(e: WechatMiniprogram.BaseEvent) {
    const item = this.visibleMoment()
    const { momentId, momentRevision } = e.currentTarget.dataset
    if (!this.data.moreOpen || !item || item.isSystem || item.id !== momentId ||
        momentRevision !== this.data.neighborMomentRevision || this.data.loading ||
        this.neighborNavigation || this.refreshOnShow) return null
    return item
  },

  onCollectMoment(e: WechatMiniprogram.BaseEvent) {
    const item = this.moreActionMoment(e)
    const scope = this.commentState
    if (!item || item.capsuleLocked || this.data.capsuleCover || this.childNavigation || !scope ||
        !this.isActiveCommentState(scope)) return
    this.setData({ moreOpen: false, moreScrollTarget: '' })
    this.navigateToChild({ url: `/subpages/curated/curated?addMomentId=${encodeURIComponent(item.id)}` },
      scope, '暂时打不开合辑，请重试')
  },

  cancelSavePhotoLoading() {
    const task = this.savePhotoTask
    if (task) {
      this.savePhotoTask = null
      try { task.abort?.() } catch { /* 下载任务可能已经结束 */ }
    }
    if (this.savePhotoLoading) {
      this.savePhotoLoading = false
      wx.hideLoading?.()
    }
  },

  async onSaveOriginalPhoto(e: WechatMiniprogram.BaseEvent) {
    const item = this.moreActionMoment(e)
    const media = this.currentMedia()
    const scope = this.commentState
    const image = media && this.gallerySources(media)[this.data.galleryIndex]
    if (!item?.photoCount || this.data.savingPhoto || !scope || !this.isActiveCommentState(scope) || !media) return
    if (!image?.fileID) {
      wx.showToast({ title: '当前照片还没加载好，请稍后再试', icon: 'none' })
      return
    }
    const hideRevision = this.hideRevision
    const current = () => hideRevision === this.hideRevision && this.currentMedia() === media && this.isActiveCommentState(scope)
    this.setData({ savingPhoto: true })
    let saved = false
    let needsPermission = false
    try {
      wx.showLoading({ title: '正在保存…', mask: true })
      this.savePhotoLoading = true
      const readyOriginal = image.previewSrc || image.cachedPreviewSrc
      let url = readyOriginal === image.failedPreviewSrc ? '' : readyOriginal
      if (!url) {
        url = image.fileID.startsWith('cloud://')
          ? await resolveCachedCloudUrl(image.fileID).catch(() => '')
          : image.fileID
      }
      if (!current()) return
      const source = url || image.src
      const downloadOriginal = async (error: unknown) => {
        if (!current() || !image.fileID.startsWith('cloud://')) throw error
        const result = await wx.cloud.downloadFile({ fileID: image.fileID })
        if (!result.tempFilePath) throw error
        return result.tempFilePath
      }
      let filePath = source
      if (!source) {
        filePath = await downloadOriginal(new Error('照片链接不可用'))
      } else if (/^https?:\/\//i.test(source)) {
        filePath = await new Promise<string>((resolve, reject) => {
          let task: WechatMiniprogram.DownloadTask | null = null
          let finished = false
          const finish = () => {
            finished = true
            if (this.savePhotoTask === task) this.savePhotoTask = null
          }
          task = wx.downloadFile({ url: source, timeout: 20000, success: result => {
            finish()
            if (result.statusCode === 200 && result.tempFilePath) resolve(result.tempFilePath)
            else reject(new Error('照片下载失败'))
          }, fail: error => {
            finish()
            reject(error)
          } })
          if (!finished) this.savePhotoTask = task
        }).catch(downloadOriginal)
      }
      if (!current()) return
      this.previewDeletionRevision = momentDeletionRevision
      this.savingPhotoDialog = true
      await new Promise<void>((resolve, reject) => wx.saveImageToPhotosAlbum({ filePath,
        success: () => resolve(), fail: error => {
          needsPermission = /auth|permission|denied|authorize/i.test(error.errMsg)
          reject(error)
        },
      }))
      saved = true
    } catch { /* 统一在关闭加载提示后反馈 */ }
    finally {
      this.savingPhotoDialog = false
      this.cancelSavePhotoLoading()
      if (this.bootState !== 'unloaded') this.setData({ savingPhoto: false })
    }
    if (!current()) return
    if (saved) {
      this.setData({ moreOpen: false, moreScrollTarget: '' })
      wx.showToast({ title: '已保存到相册', icon: 'success' })
    } else if (needsPermission) {
      wx.showModal({ title: '允许保存到相册', content: '请在小程序设置中开启相册权限，再保存这张照片。',
        confirmText: '去设置', success: result => {
          if (!result.confirm || !current()) return
          this.previewDeletionRevision = momentDeletionRevision
          this.savingPhotoDialog = true
          try {
            wx.openSetting({ complete: () => { this.savingPhotoDialog = false } })
          } catch {
            this.savingPhotoDialog = false
          }
        } })
    } else {
      wx.showToast({ title: '保存照片失败，请重试', icon: 'none' })
    }
  },

  onOpenPostcard(e: WechatMiniprogram.BaseEvent) {
    const item = this.visibleMoment()
    const { momentId, momentRevision, postcardDirect } = e.currentTarget.dataset
    if ((!this.data.moreOpen && postcardDirect !== true) || this.data.postcardOpen || !item || item.isSystem || item.capsuleLocked ||
        this.data.capsuleCover || item.id !== momentId ||
        momentRevision !== this.data.neighborMomentRevision || this.data.loading ||
        this.refreshOnShow || this.neighborNavigation) return

    const media = this.currentMedia()
    const covers = media ? [...media.images, ...media.livePhotos.map(photo => photo.cover), media.videoCover] : []
    const isUsable = (source: MediaSource) => source.fileID && !source.failed &&
      (!source.failedImageSrc || source.src !== source.failedImageSrc) &&
      (!source.failedPreviewSrc || imagePreviewUrl(source) !== source.failedPreviewSrc)
    const selected = covers[this.data.galleryIndex]
    const cover = selected && isUsable(selected) ? selected : covers.find(isUsable)
    // 原始文件由明信片组件解析，避免把列表缩略图拉伸进高清存图。
    lightHaptic()
    this.previewDeletionRevision = momentDeletionRevision
    this.setData({ moreOpen: false, moreScrollTarget: '', postcardOpen: true, postcardImageUrl: cover?.fileID ?? '',
      postcardExpectPhoto: item.photoCount > 0 || covers.some(source => !!source.fileID),
      sheetAttempt: openCuratedSheet(this, () => this.onClosePostcard()) })
  },

  postcardRetry: 0,
  async onRetryPostcardPhoto() {
    const media = this.mediaForManualRetry()
    const item = this.visibleMoment()
    const { sheetAttempt, galleryIndex, neighborMomentRevision } = this.data
    if (!media || !item || item.capsuleLocked || item.isSystem || this.data.capsuleCover ||
        !this.data.postcardOpen || this.data.postcardImageUrl || !this.data.postcardExpectPhoto) return
    const revision = media.revision
    const id = item.id
    const hide = this.hideRevision
    const sheet = this.selectComponent('#detail-postcard')
    if (!sheet || sheet.data.textOnly) return
    const attempt = ++this.postcardRetry
    const current = () => attempt === this.postcardRetry && this.data.postcardOpen && !this.data.postcardImageUrl &&
      this.data.sheetAttempt === sheetAttempt && this.data.neighborMomentRevision === neighborMomentRevision &&
      this.hideRevision === hide && this.visibleMoment()?.id === id && !this.data.item?.capsuleLocked &&
      !this.data.capsuleCover && this.mediaForManualRetry() === media && media.revision === revision &&
      this.selectComponent('#detail-postcard') === sheet && !sheet.data.textOnly
    const covers = [...this.gallerySources(media), media.videoCover]
    const selected = covers[galleryIndex]
    const ordered = selected ? [selected, ...covers.filter(source => source !== selected)] : covers
    // Share the detail signing cache, without remounting gallery tiles under the sheet.
    const versions = covers.map(source => source.key)
    const ids = [...new Set(ordered.map(source => source.fileID).filter(Boolean))]
    if (!ids.length) return
    const urls = await resolveCloudUrls(ids).catch((): Record<string, string> => ({}))
    if (!current() || this.data.galleryIndex !== galleryIndex) return
    const latest = [...this.gallerySources(media), media.videoCover]
    if (latest.length !== covers.length || latest.some((source, i) => source !== covers[i] || source.key !== versions[i])) return
    const source = ordered.find(photo => photo.fileID && urls[photo.fileID] &&
      urls[photo.fileID] !== photo.failedImageSrc && urls[photo.fileID] !== photo.failedPreviewSrc)
    // 手动重试时从空值切回原始地址会触发组件重载，云文件还可走下载兜底。画廊仍保留失败状态。
    this.setData({ postcardImageUrl: source?.fileID ?? ids[0] })
  },

  onOpenFilmStrip(e: WechatMiniprogram.BaseEvent) {
    const item = this.visibleMoment()
    const { momentId, momentRevision } = e.currentTarget.dataset
    if (!this.data.moreOpen || !item || !this.data.canInteract || item.capsuleLocked || this.data.capsuleCover ||
        item.id !== momentId || momentRevision !== this.data.neighborMomentRevision || this.data.loading ||
        this.refreshOnShow || this.neighborNavigation) return
    const media = this.currentMedia()
    if (!media) return
    const sources = this.gallerySources(media)
    const filmInitialIndex = sources.slice(0, this.data.galleryIndex).filter(photo => photo.fileID).length
    const filmPhotos = sources
      .filter(photo => photo.fileID)
      .map(photo => ({ fileID: photo.fileID, url: imagePreviewUrl(photo) || photo.fileID,
        ...(photo.thumbnail ? { thumbnail: photo.thumbnail } : {}) }))
    if (filmPhotos.length < 2) return
    lightHaptic()
    this.previewDeletionRevision = momentDeletionRevision
    this.setData({ moreOpen: false, moreScrollTarget: '', filmPhotos, filmInitialIndex })
  },

  onCloseFilmStrip() {
    this.setData({ filmPhotos: [] })
  },

  onPostcardPreviewStart() {
    if (!this.data.postcardOpen) return
    this.previewDeletionRevision = momentDeletionRevision
    this.previewingImage = true
  },

  onPostcardPreviewCancel() {
    this.previewingImage = false
  },

  onClosePostcard() {
    cancelCuratedSheet(this)
    this.onPostcardPreviewCancel()
    this.setData({ postcardOpen: false, postcardImageUrl: '', postcardExpectPhoto: false })
  },

  onTapEdit(e: WechatMiniprogram.BaseEvent) {
    const item = this.visibleMoment()
    const scope = this.commentState
    const { momentId, momentRevision } = e.currentTarget.dataset
    if (!item || item.id !== momentId || momentRevision !== this.data.neighborMomentRevision || !this.data.canEdit ||
        this.refreshOnShow || this.data.loading || this.neighborNavigation || !scope || !this.isActiveCommentState(scope)) return
    const filters = this.neighborFilters
    const opener = this.openerChannel
    const events = opener && (this.data.placeChild || (typeof filters === 'object' && (filters.locationKey || filters.locationName))) ? {
      momentLocationSaved: ({ id, key, location }: { id: string; key?: string; location: MomentLocation | null }) => {
        if (id !== item.id || this.visibleMoment()?.id !== id || !this.isActiveCommentState(scope)) return
        this.emitPlaceMembershipChange(opener, item, key ?? legacyLocationKey(location), location?.name ?? '')
      },
    } : undefined
    this.navigateToChild({ url: `/pages/compose/compose?id=${encodeURIComponent(item.id)}`, events },
      scope, '未能打开编辑页，请重试')
  },

  refreshAfterMomentEdit() {
    const scope = this.pendingEditRefresh
    if (!scope || this.refreshOnShow || this.neighborNavigation) return
    this.pendingEditRefresh = null
    if (scope.momentId === this.momentId && this.isActiveCommentState(scope)) {
      return this.loadAll(scope.momentId, true, undefined, undefined, true)
    }
  },

  onShareAppMessage(e?: WechatMiniprogram.Page.IShareAppMessageOption): WechatMiniprogram.Page.ICustomShareContent {
    let id = this.shareMenuPending ? '' : this.data.item?.id ?? ''
    if (e?.from === 'button') {
      const item = this.visibleMoment()
      id = item && item.id === e.target?.dataset?.momentId ? item.id : ''
    }
    return {
      ...PRIVATE_SHARE_CARD,
      path: id ? `/pages/moment-detail/moment-detail?id=${encodeURIComponent(id)}` : '/pages/moments/moments',
    }
  },

  async readSharedMoment<T>(kind: 'detail' | 'neighbors', scopeKey: string,
    read: (options?: { fresh?: boolean }) => Promise<T>): Promise<T> {
    const reads = (this.sharedMomentReads ??= new Map())
    const key = `${kind}:${scopeKey}`
    const pending = reads.get(key) ?? { hideRevision: this.hideRevision, pending: 0 }
    // Fresh reads bypass the shared slot, which stays tracked until all older reads settle.
    if (pending.hideRevision !== this.hideRevision) return read({ fresh: true })
    pending.pending++
    reads.set(key, pending)
    try {
      return await read()
    } finally {
      if (--pending.pending === 0) reads.delete(key)
    }
  },

  async readNeighbor<T>(request: { edited: boolean }, current: () => boolean,
    read: () => Promise<T>): Promise<T | undefined> {
    while (current()) {
      request.edited = false
      try {
        const snapshot = await read()
        if (!request.edited) return snapshot
      } catch (error) {
        if (!request.edited) throw error
      }
    }
  },

  async goNeighbor(direction: 'prev' | 'next', e?: WechatMiniprogram.BaseEvent) {
    const target = direction === 'prev' ? this.data.prevId : this.data.nextId
    const dataset = e?.currentTarget.dataset
    if (dataset && (dataset.neighborMomentRevision !== this.data.neighborMomentRevision || dataset.neighborId !== target)) return
    const item = this.visibleMoment()
    if (!target || this.data.loading || !item || this.refreshOnShow || this.neighborNavigation || this.returningToMemoryList ||
        this.data.sameDayRelated || this.data.sameDayMemories?.openingId) return
    if (this.dayMemoryEvent || this.curatedBook) return this.goDayMemoryNeighbor(item.id, direction)
    const scope = this.commentState
    const state = this.likeState
    if (!scope || !state || !this.isActiveCommentState(scope)) return
    const request = { target, edited: false }
    const revision = this.loadRevision
    const recapSession = this.data.recapMediaScope ? captureCoupleWriteSession() : null
    const current = () => this.neighborNavigation === request && this.loadRevision === revision && !this.curatedBook &&
      this.isActiveCommentState(scope) && (!recapSession || !!recapSession.getCurrent())
    this.neighborNavigation = request
    this.cancelHomePhoto()
    this.imagePreview = null
    this.setData({ neighborNavigationStatus: 'loading' })
    let failed = false
    try {
      const filters = this.neighborFilters
      const filtered = hasNeighborFilters(filters)
      const position = this.neighborPosition
      const hint = position?.timelineVersion !== undefined && position.filterKey &&
          (direction === 'prev' ? position.prevId : position.nextId) === target
        ? { fromId: item.id, direction, index: position.index, total: position.total,
          timelineVersion: position.timelineVersion, filterKey: position.filterKey }
        : undefined
      const validate = Boolean(filtered || hint)
      const targetKey = commentDraftKey(target)
      const snapshot = await this.readNeighbor(request, current, async () => {
        const deletionRevision = momentDeletionRevision
        const isCurrentRead = () => current() && !request.edited && (!recapSession || deletionRevision === momentDeletionRevision)
        try {
          const readNeighbors = (options?: { fresh?: boolean }) => getMomentNeighbors(target, filters, hint, options)
          if (typeof getMomentDetail === 'function') {
            const read = (options?: { fresh?: boolean }) => getMomentDetail(target, {
              ...options, filters, positionHint: hint, includeNeighbors: true,
            })
            const detail = recapSession ? await read({ fresh: true }) : await this.readSharedMoment('detail', targetKey, read)
            if (!isCurrentRead()) return undefined
            if (detail) {
              const { moment } = detail
              let { neighbors } = detail
              if (moment?.id === target && moment.kind !== 'system') {
                if (neighbors === null && validate) throw new Error('相邻回忆未能加载')
                if (neighbors && recapSession) neighbors = await this.resolveRecapMediaNeighbors(target, neighbors, isCurrentRead)
              }
              return { moment, neighbors, detail }
            }
          }
          const readingMoment = recapSession ? getMoment(target, { fresh: true })
            : this.readSharedMoment('detail', targetKey, options => getMoment(target, options))
          // A legacy detail-only adapter can keep its normal post-render interaction reads.
          if (!validate && typeof getMomentDetail !== 'function') return { moment: await readingMoment }
          const readingNeighbors = recapSession ? readNeighbors({ fresh: true })
            : this.readSharedMoment('neighbors', targetKey, readNeighbors)
          const [moment, reply] = await Promise.all([readingMoment, readingNeighbors.then(
            neighbors => ({ neighbors }), error => ({ error }),
          )])
          let neighbors: MomentNeighbors | null = null
          if (isCurrentRead() && moment?.id === target && moment.kind !== 'system') {
            if ('neighbors' in reply) neighbors = await this.resolveRecapMediaNeighbors(target, reply.neighbors, isCurrentRead)
            else if (validate) throw reply.error
          }
          return { moment, neighbors }
        } finally {
          if (recapSession && deletionRevision !== momentDeletionRevision) request.edited = true
        }
      })
      if (!current() || !snapshot) return
      const { moment, neighbors } = snapshot
      if (moment !== null && moment?.id !== target) throw new Error('未收到相邻回忆详情，请重试')
      if (recapSession && (!this.acceptRecapMediaVersion(neighbors?.timelineVersion, recapSession) ||
          !moment || !matchesLegacyNeighbor(moment, filters) || !neighbors ||
          neighbors.index <= 0 || neighbors.index > neighbors.total ||
          (direction === 'next' ? neighbors.prevId : neighbors.nextId) !== item.id)) {
        this.invalidateRecapMediaPosition()
        return
      }
      const matchesLegacy = !moment || neighbors?.timelineVersion !== undefined || matchesLegacyNeighbor(moment, filters)
      if (moment?.id === target && moment.kind !== 'system' && matchesLegacy &&
          (!validate || (neighbors && neighbors.index > 0 && neighbors.index <= neighbors.total))) {
        this.momentId = target
        return this.loadAll(target, false, moment, neighbors, false, snapshot.detail)
      }
      this.setData({ prevId: '', nextId: '' })
      await this.loadInteractions(state, revision, { likes: false, neighbors: true })
      const key = direction === 'prev' ? 'prevId' : 'nextId'
      if (!matchesLegacy && current() && this.data[key] === target) this.setData({ [key]: '' })
    } catch {
      failed = current()
      if (failed && recapSession) this.invalidateRecapMediaPosition()
    } finally {
      if (this.neighborNavigation === request) {
        this.neighborNavigation = null
        this.setData({ neighborNavigationStatus: failed ? 'error' : 'idle' })
        this.refreshConfirmedMomentDeletion()
        this.refreshAfterMomentEdit()
      }
    }
  },

  async goDayMemoryNeighbor(id: string, direction: 'prev' | 'next') {
    const day = this.dayMemoryContext
    const context = day ?? this.curatedBook
    const scope = this.commentState
    if (!context || this.refreshOnShow || this.neighborNavigation) return
    const isCurrentOwner = () => day ? this.isDayMemoryOwner(day) : !!scope && this.isActiveCommentState(scope) &&
      this.curatedBook === context && context.owner === this.curatedBookScope()
    if (!isCurrentOwner()) return this.loadPage()
    const request = { target: '', edited: false }
    const revision = this.loadRevision
    const step = direction === 'prev' ? -1 : 1
    const current = () => this.neighborNavigation === request && this.loadRevision === revision && isCurrentOwner()
    this.neighborNavigation = request
    this.cancelHomePhoto()
    this.imagePreview = null
    this.setData({ neighborNavigationStatus: 'loading' })
    let failed = false
    try {
      let target = this.dayMemoryNeighbors(id)[direction === 'prev' ? 'prevId' : 'nextId']
      while (target) {
        request.target = target
        const targetKey = commentDraftKey(target)
        let reread = false
        const snapshot = await this.readNeighbor(request, current, async () => {
          const deletionRevision = momentDeletionRevision
          try {
            if (typeof getMomentDetail === 'function') {
              const read = (options?: { fresh?: boolean }) => getMomentDetail(target, { ...options, includeNeighbors: false })
              const detail = reread ? await read({ fresh: true }) : await this.readSharedMoment('detail', targetKey, read)
              if (detail) return { moment: detail.moment, detail }
              if (!current() || request.edited) return undefined
            }
            const moment = await (reread ? getMoment(target, { fresh: true })
              : this.readSharedMoment('detail', targetKey, options => getMoment(target, options)))
            return { moment }
          } finally {
            reread = true
            if (deletionRevision !== momentDeletionRevision) request.edited = true
          }
        })
        if (!current() || !snapshot) return
        const { moment, detail } = snapshot
        if (moment !== null && moment?.id !== target) throw new Error('未收到相邻回忆详情，请重试')
        if (moment && (day ? this.belongsToDayMemory(moment, day.date) : moment.kind !== 'system')) {
          this.momentId = target
          if (day?.openAtPlayer) this.albumDayPlayerId = target
          return this.loadAll(target, false, moment, undefined, false, detail)
        }
        const index = context.ids.indexOf(target)
        context.ids.splice(index, 1)
        this.setData(this.dayMemoryNeighbors(id))
        target = context.ids[context.ids.indexOf(id) + step]
      }
    } catch {
      failed = current()
    } finally {
      if (this.neighborNavigation === request) {
        this.neighborNavigation = null
        this.setData({ neighborNavigationStatus: failed ? 'error' : 'idle' })
        this.refreshConfirmedMomentDeletion()
        this.refreshAfterMomentEdit()
      }
    }
  },

  onTapPrev(e?: WechatMiniprogram.BaseEvent) {
    return this.goNeighbor('prev', e)
  },

  onTapNext(e?: WechatMiniprogram.BaseEvent) {
    return this.goNeighbor('next', e)
  },

  onBrowseMomentTag(e: WechatMiniprogram.BaseEvent) {
    const item = this.visibleMoment()
    const scope = this.commentState
    const { momentId, momentRevision } = e.currentTarget.dataset
    if (this.refreshOnShow || this.data.loading || this.neighborNavigation || this.childNavigation || this.returningToMemoryList ||
        !item?.tag || !item.tagLabel || item.id !== this.momentId || item.id !== momentId ||
        momentRevision !== this.data.neighborMomentRevision || !scope || !this.isActiveCommentState(scope)) return
    const getCurrent = captureCoupleWriteSession()?.getCurrent
    if (!getCurrent) return
    const { loadRevision, hideRevision } = this
    const cancel = openMomentsContext({
      locationKey: '', label: '', tagBrowse: { tag: item.tag, sourceId: item.id },
      // switchTab can unload detail before the timeline consumes the handoff.
      isCurrent: () => Boolean(getCurrent()) && (this.bootState === 'unloaded' || this.loadRevision === loadRevision),
    }, {
      fail: () => {
        if (hideRevision !== this.hideRevision || loadRevision !== this.loadRevision || !this.isActiveCommentState(scope)) return
        wx.showToast({ title: '未能打开同标签回忆，请重试', icon: 'none' })
      },
    })
    if (cancel) this.cancelAllMomentsNavigation = cancel
  },

  onTapAllMoments() {
    const scope = this.commentState
    if (this.refreshOnShow || !this.visibleMoment() || !this.data.outsideTag ||
        !scope || !this.isActiveCommentState(scope)) return
    const writeSession = captureCoupleWriteSession()
    const { loadRevision, hideRevision } = this
    const momentId = this.momentId
    const cancel = openMomentsContext({
      locationKey: '', label: '',
      // switchTab can unload detail and clear its comment state before the handoff is consumed.
      isCurrent: () => (writeSession ? Boolean(writeSession.getCurrent()) :
        this.isActiveCommentState(scope) || (this.bootState === 'unloaded' && this.isCommentOwner(scope))) &&
        (this.bootState === 'unloaded' || this.momentId === momentId),
    }, {
      fail: () => {
        if (hideRevision !== this.hideRevision || loadRevision !== this.loadRevision || !this.isActiveCommentState(scope)) return
        wx.showToast({ title: '未能打开全部回忆，请重试', icon: 'none' })
      },
    })
    if (cancel) this.cancelAllMomentsNavigation = cancel
  },

  stopHomePhotoListener() {
    const listener = this.homePhotoListener
    this.homePhotoListener = null
    if (listener) this.openerChannel?.off('homePhotoAlbum', listener)
  },

  cancelHomePhoto() {
    this.stopHomePhotoListener()
    this.homePhoto = null
  },

  tryOpenHomePhoto() {
    const landing = this.homePhoto
    if (!landing) return
    if (!landing.isCurrent() || this.refreshOnShow || this.childNavigation || this.neighborNavigation) {
      this.cancelHomePhoto()
      return
    }
    const media = this.currentMedia()
    const scope = this.commentState
    if (!media || !scope || !this.isActiveCommentState(scope)) return
    // Match the file, not its old position. Wait for photo URLs, not lazy-loaded image nodes.
    const image = media.images.find(image => image.fileID === landing.fileID)
    if (!image || image.failed || this.imagePreview) {
      this.cancelHomePhoto()
      return
    }
    if (media.images.some(image => image.fileID && !image.src && !image.failed)) return
    this.cancelHomePhoto()
    if (image.src) void this.previewPhoto(media, image, scope)
  },

  async onTapImage(e: WechatMiniprogram.BaseEvent) {
    const media = this.currentMedia()
    const scope = this.commentState
    if (!media || this.refreshOnShow || !scope || !this.isActiveCommentState(scope)) return
    const { key, src, photoPosition } = e.currentTarget.dataset
    const index = media.images.findIndex(image => image.key === key && image.src === src)
    const image = media.images[index]
    if (!image?.src) return
    const fromThumbnail = photoPosition !== undefined
    if (fromThumbnail && (photoPosition !== index + 1 || image.failed || image.src === image.failedImageSrc)) return
    if (image.failed) {
      if (!this.mediaForManualRetry()) return
      this.cancelHomePhoto()
      return this.refreshMedia(media, [image])
    }
    const navigation = this.neighborNavigation
    const preview = this.imagePreview
    // 原图重签还没打开原生预览，用户可以改选另一张。
    if ((!fromThumbnail && !this.data.loadedImgs[image.key]) ||
      (preview && (!preview.waitingForUrl || preview.image === image)) ||
      (navigation && navigation.target !== this.momentId)) return
    this.cancelHomePhoto()
    return this.previewPhoto(media, image, scope)
  },

  async previewPhoto(media: MediaState, image: MediaSource, scope: CommentState) {
    const { key, src } = image
    let current = imagePreviewUrl(image)
    const cloudImage = image.fileID.startsWith('cloud://')
    const request = { image, waitingForUrl: cloudImage && image.failedPreviewSrc === current }
    this.imagePreview = request
    const currentImages = () => {
      const images = this.currentMedia()?.images
      return this.imagePreview === request && this.isActiveCommentState(scope) && images?.includes(image) && image.key === key &&
        image.src === src && !image.failed ? images : undefined
    }
    const release = () => {
      const images = currentImages()
      if (this.imagePreview === request) this.imagePreview = null
      return images
    }
    const showFailure = () => wx.showToast({ title: '图片预览失败，请重试', icon: 'none' })
    const sameFilePreviews = (images: MediaSource[], url: string) => images.filter(source =>
      source.fileID === image.fileID && imagePreviewUrl(source) === url)
    const updateAlbumSize = (images: MediaSource[]) => {
      const count = imageAlbumUrls(images).length
      if (count !== this.data.item?.availableImageCount) this.setData({ 'item.availableImageCount': count })
    }
    let images = media.images
    if (request.waitingForUrl) {
      const failedUrl = current
      this.invalidateFailedUrl(image.fileID, failedUrl)
      const urls = await resolveCloudUrls([image.fileID]).catch((): Record<string, string> => ({}))
      const fresh = urls[image.fileID]
      const currentList = currentImages()
      if (!currentList || !fresh) {
        if (release()) showFailure()
        return
      }
      images = currentList
      // 只换同文件的旧原图链接，保留已加载的屏内图片。
      for (const source of sameFilePreviews(images, failedUrl)) {
        source.previewSrc = fresh
        delete source.cachedPreviewSrc
        delete source.failedPreviewSrc
      }
      current = fresh
      request.waitingForUrl = false
      updateAlbumSize(images)
    }

    const succeed = () => {
      const currentList = release()
      if (!currentList) return
      if (image.failedPreviewSrc !== current) return
      for (const source of sameFilePreviews(currentList, current)) delete source.failedPreviewSrc
      updateAlbumSize(currentList)
    }
    const fail = (res?: WechatMiniprogram.GeneralCallbackResult) => {
      if (this.imagePreview === request) this.previewingImage = false
      const currentList = release()
      if (!currentList || /\bcancel\b/i.test(res?.errMsg ?? '')) return
      for (const source of sameFilePreviews(currentList, current)) source.failedPreviewSrc = current
      updateAlbumSize(currentList)
      showFailure()
    }
    try {
      this.previewDeletionRevision = momentDeletionRevision
      this.previewingImage = true
      wx.previewImage({
        current,
        // 非云图可以手动重试原地址，其他照片的滑看列表仍排除已知失败的链接。
        urls: imageAlbumUrls(images, image),
        success: succeed,
        fail,
        complete: res => {
          if (res?.errMsg === 'previewImage:ok') succeed()
          else fail(res)
        },
      })
    } catch {
      fail()
    }
  },

  onLivePlaybackStart(e: WechatMiniprogram.CustomEvent<{ key: number; video: string }>) {
    const { key, video } = e.detail
    if (this.refreshOnShow || this.neighborNavigation) {
      void Promise.resolve().then(() => this.stopLivePlayback())
      return
    }
    if (!this.currentMedia()?.livePhotos.some(photo => photo.cover.key === key && photo.video === video)) return
    this.pauseDetailVideo()
    if (this.audioCtx || this.data.item?.voiceLoading) this.stopVoice()
  },

  onDetailVideoPlay(e: WechatMiniprogram.BaseEvent) {
    const { key, src } = e.currentTarget.dataset
    const video = this.currentMedia()?.video
    if (!video || video.key !== key || video.src !== src || this.data.videoFailed) return
    this.playingVideoKey = key
    if (this.refreshOnShow || this.neighborNavigation) return this.pauseDetailVideo()
    this.stopLivePlayback()
    if (this.audioCtx || this.data.item?.voiceLoading) this.stopVoice()
  },

  onDetailVideoPause(e: WechatMiniprogram.BaseEvent) {
    if (e.currentTarget.dataset.key === this.playingVideoKey) this.playingVideoKey = 0
  },

  pauseDetailVideo() {
    if (!this.playingVideoKey) return
    this.playingVideoKey = 0
    try { wx.createVideoContext?.('detail-native-video', this).pause() } catch { /* 节点可能已卸载 */ }
  },

  stopLivePlayback() {
    for (const component of this.selectAllComponents?.('.detail-live-player') ?? []) component.stopForOtherMedia?.()
  },

  onSeekVoice(e: WechatMiniprogram.CustomEvent<{ seconds: number; ratio: number }>) {
    const { voiceIndex, voiceRevision } = e.currentTarget.dataset
    const item = this.data.item
    if (!item || this.data.loading || this.neighborNavigation || this.refreshOnShow || this.bootState === 'unloaded' ||
        voiceRevision !== this.data.voiceControlRevision || !Number.isFinite(e.detail.seconds)) return
    const index = voiceIndex ?? item.voiceIndex
    const voice = item.voices[index]
    const duration = index === item.voiceIndex ? item.voiceDuration : voice?.duration ?? 0
    if (!voice || !(duration > 0)) return
    const seconds = Math.max(0, Math.min(duration, e.detail.seconds))
    if (index === item.voiceIndex && (item.voiceLoading || this.voicePausePending)) return
    if (this.audioCtx && index === item.voiceIndex) {
      const { duration } = this.audioCtx
      const clamped = Number.isFinite(duration) && duration > 0 ? Math.min(seconds, duration) : seconds
      if (!item.voicePlaying) {
        this.pendingSeekSeconds = clamped
        this.setData({ 'item.voiceElapsedSeconds': clamped })
        return
      }
      try {
        this.audioCtx.seek(clamped)
        this.setData({ 'item.voiceElapsedSeconds': clamped })
      } catch {
        this.failVoice()
      }
      return
    }
    void this.onTapVoice(undefined, { index, seconds })
  },

  async onTapVoice(e?: WechatMiniprogram.BaseEvent, start?: { index: number; seconds: number }) {
    const item = this.data.item
    if (!item?.voiceFileID || this.data.capsuleCover || this.data.loading || this.neighborNavigation || this.refreshOnShow || this.bootState === 'unloaded' ||
      (e && e.currentTarget.dataset.voiceRevision !== this.data.voiceControlRevision)) return
    const voiceIndex = start?.index ?? e?.currentTarget.dataset.voiceIndex ?? item.voiceIndex
    if (!Number.isInteger(voiceIndex)) return
    const voice = item.voices[voiceIndex]
    if (!voice) return
    const switchingVoice = voiceIndex !== item.voiceIndex
    if (switchingVoice) {
      this.stopVoice()
    } else if (item.voiceLoading) {
      this.stopVoice()
      return
    }
    if (this.audioCtx) {
      if (this.voicePausePending) return
      try {
        if (item.voicePlaying) {
          this.voicePausePending = true
          this.setVoiceView({})
          this.audioCtx.pause()
        } else {
          this.pauseDetailVideo()
          this.stopLivePlayback()
          this.setVoiceView({ 'item.voiceLoading': true })
          this.audioCtx.play()
        }
      } catch {
        this.failVoice()
      }
      return
    }
    if (typeof wx.createInnerAudioContext !== 'function') {
      wx.showToast({ title: '当前微信不支持语音播放', icon: 'none' })
      return
    }
    this.pauseDetailVideo()
    this.stopLivePlayback()
    const { fileID } = voice
    const attempt = ++this.voiceAttempt
    this.pendingSeekSeconds = start?.seconds ?? null
    const current = () => attempt === this.voiceAttempt
    this.setVoiceView({
      'item.voiceIndex': voiceIndex,
      'item.voiceFileID': fileID,
      'item.voiceDuration': switchingVoice ? voice.duration ?? 0 : item.voiceDuration,
      'item.voiceElapsedSeconds': start?.seconds ?? 0,
      'item.voiceLoading': true,
      ...(switchingVoice ? { 'item.voiceNotice': '' } : {}),
    })

    const showFailure = () => {
      if (current()) this.failVoice()
    }

    const play = (src: string, onFailure: () => void) => {
      const audio = wx.createInnerAudioContext()
      this.audioCtx = audio
      const active = () => current() && this.audioCtx === audio
      const updateProgress = () => {
        const item = this.data.item
        if (!active() || !item?.voicePlaying || this.pendingSeekSeconds !== null) return
        const { currentTime, duration } = audio
        const elapsed = Number.isFinite(currentTime) && currentTime >= 0 ? Math.floor(currentTime) : item.voiceElapsedSeconds
        const total = Number.isFinite(duration) && duration > 0 ? Math.max(1, Math.round(duration)) : item.voiceDuration
        // Progress alone must not invalidate a rendered play/pause button.
        if (elapsed !== item.voiceElapsedSeconds || total !== item.voiceDuration) {
          this.setData({
            ...(elapsed !== item.voiceElapsedSeconds ? { 'item.voiceElapsedSeconds': elapsed } : {}),
            ...(total !== item.voiceDuration ? { 'item.voiceDuration': total } : {}),
          })
        }
      }
      const fail = () => {
        if (!active()) return
        this.audioCtx = null
        this.destroyVoiceAudio(audio)
        onFailure()
      }
      const stopped = () => {
        if (active()) this.stopVoice('stopped')
      }
      try {
        audio.onPlay(() => {
          if (!active() || this.voicePausePending) return
          const seekTo = this.pendingSeekSeconds
          this.setVoiceView({ 'item.voiceLoading': false, 'item.voicePlaying': true, 'item.voiceNotice': '' })
          if (seekTo !== null) {
            const { duration } = audio
            const clamped = Number.isFinite(duration) && duration > 0 ? Math.min(seekTo, duration) : seekTo
            try {
              audio.seek(clamped)
              if (active()) {
                this.pendingSeekSeconds = null
                this.setData({ 'item.voiceElapsedSeconds': clamped })
              }
              return
            } catch { /* 继续播放系统已打开的音频 */ }
            if (active()) this.pendingSeekSeconds = null
          }
          updateProgress()
        })
        audio.onTimeUpdate?.(() => {
          if (!this.voicePausePending) updateProgress()
        })
        audio.onPause?.(() => {
          if (!active()) return
          updateProgress()
          this.voicePausePending = false
          this.setVoiceView({ 'item.voiceLoading': false, 'item.voicePlaying': false })
        })
        audio.onStop?.(stopped)
        audio.onEnded(() => {
          if (active()) this.stopVoice()
        })
        audio.onError(fail)
        if (!active()) return
        if (start) audio.startTime = start.seconds
        audio.src = src
        if (active()) audio.play()
      } catch {
        fail()
      }
    }

    const playLocal = async () => {
      if (!current()) return
      if (!fileID.startsWith('cloud://')) return showFailure()
      this.pendingSeekSeconds ??= start?.seconds ?? null
      this.setVoiceView({ 'item.voiceLoading': true, 'item.voicePlaying': false,
        'item.voiceElapsedSeconds': this.pendingSeekSeconds ?? 0 })
      try {
        const { tempFilePath } = await wx.cloud.downloadFile({ fileID })
        if (!current()) return
        if (!tempFilePath) return showFailure()
        play(tempFilePath, showFailure)
      } catch {
        showFailure()
      }
    }

    try {
      // 系统中断不一定触发 onHide 或 onStop；取链和下载期间也要取消当前尝试。
      if (typeof wx.onAudioInterruptionBegin === 'function' && typeof wx.offAudioInterruptionBegin === 'function') {
        this.voiceInterruption = () => { if (current()) this.stopVoice('interrupted') }
        wx.onAudioInterruptionBegin(this.voiceInterruption)
      }
      const url = await resolveCloudUrl(fileID)
      if (!current()) return
      if (url) play(url, () => {
        if (!current()) return
        this.invalidateFailedUrl(fileID, url)
        // 已请求暂停时，迟到的流错误不能重新开始播放。
        if (!this.voicePausePending && (this.data.item?.voiceLoading || this.data.item?.voicePlaying)) void playLocal()
        else showFailure()
      })
      else await playLocal()
    } catch {
      await playLocal()
    }
  },

  setVoiceView(patch: {
    'item.voiceIndex'?: number
    'item.voiceFileID'?: string
    'item.voiceDuration'?: number
    'item.voiceElapsedSeconds'?: number
    'item.voicePlaying'?: boolean
    'item.voiceLoading'?: boolean
    'item.voiceNotice'?: VoiceNotice
  }) {
    // 旧控件的连点不能被解释成新控件上的取消、暂停或续播。
    this.setData({ ...patch, voiceControlRevision: this.data.voiceControlRevision + 1 })
  },

  destroyVoiceAudio(audio: WechatMiniprogram.InnerAudioContext | null) {
    try { audio?.stop() } catch {}
    try { audio?.destroy() } catch {}
  },

  failVoice() {
    this.stopVoice('failed')
    wx.showToast({ title: '语音播放失败，请重试', icon: 'none' })
  },

  stopVoice(notice?: VoiceNotice) {
    this.voiceAttempt++
    const audio = this.audioCtx
    const interruption = this.voiceInterruption
    this.audioCtx = null
    this.voiceInterruption = null
    this.voicePausePending = false
    this.pendingSeekSeconds = null
    if (this.bootState !== 'unloaded') {
      this.setVoiceView(this.data.item?.voiceFileID ? {
        'item.voicePlaying': false, 'item.voiceLoading': false, 'item.voiceElapsedSeconds': 0,
        ...(notice ? { 'item.voiceNotice': notice } : {}),
      } : {})
    }
    if (interruption) {
      try { wx.offAudioInterruptionBegin(interruption) } catch { /* 尝试已失效 */ }
    }
    this.destroyVoiceAudio(audio)
  },

  lastCaptionTap: null as { time: number; momentRevision: number; hideRevision: number } | null,

  onCaptionTap(e: WechatMiniprogram.BaseEvent) {
    const { momentRevision } = e.currentTarget.dataset
    const { liked, liking, likeUnavailable, canInteract, loading } = this.data
    if (liked || liking || likeUnavailable || !canInteract || loading || this.neighborNavigation || this.refreshOnShow ||
        momentRevision !== this.data.neighborMomentRevision) {
      this.lastCaptionTap = null
      return
    }
    const time = Date.now()
    const previous = this.lastCaptionTap
    if (previous && previous.momentRevision === momentRevision && previous.hideRevision === this.hideRevision && time - previous.time <= 300) {
      this.lastCaptionTap = null
      void this.onToggleLike(e, true)
      return
    }
    this.lastCaptionTap = { time, momentRevision, hideRevision: this.hideRevision }
  },

  async onToggleLike(e?: WechatMiniprogram.BaseEvent, fromCaption = false) {
    if (e && e.currentTarget.dataset.momentRevision !== this.data.neighborMomentRevision) return
    const state = this.likeState
    if (!state || this.data.item?.id !== state.momentId || !this.data.found || !this.data.canInteract ||
      this.data.loading || this.neighborNavigation || this.pendingLikeWrites.has(state.momentId)) return
    const scope = this.commentState
    if (!scope || !this.isActiveCommentState(scope) || this.refreshOnShow) return
    if (state.uncertain) {
      if (!this.failedInteractions.likes) return
      return this.onRetryInteractions()
    }
    if (!state.hasConfirmed) {
      const title = this.failedInteractions.likes ? '点赞状态未加载，请点此重试' : '正在读取点赞状态'
      wx.showToast({ title, icon: 'none' })
      return
    }
    // 乐观更新：先即时反馈，失败时恢复最近确认的状态。
    const initiator = this.openerChannel
    const role = this.myRole
    const nextLiked = !state.confirmed.liked
    if (fromCaption && !nextLiked) return
    const likeCount = Math.max(0, state.confirmed.likeCount + (nextLiked ? 1 : -1))
    const pending = { state, optimistic: { liked: nextLiked, likeCount, partnerLiked: state.confirmed.partnerLiked } }
    state.writeRevision++
    this.pendingLikeWrites.set(state.momentId, pending)
    this.clearMutualLikeGlow()
    const feedback = this.likeFeedbackRevision
    const started = Date.now()
    this.setData({
      liking: true, likePopRevision: nextLiked && !fromCaption ? this.data.neighborMomentRevision : -1,
      captionLikeRevision: fromCaption ? this.data.neighborMomentRevision : -1, ...this.likeView(pending.optimistic),
      ...(nextLiked ? { likeEcho: this.data.likeEcho } : {}),
    })
    if (nextLiked) lightHaptic()
    try {
      const likes = await setMomentLike(state.momentId, nextLiked)
      markMomentsListStale()
      if (!this.isCommentOwner(scope)) return
      const liked = role === 'A' ? likes.likedByA : likes.likedByB
      const count = likes.summaryUnavailable
        ? Math.max(Number(liked), state.confirmed.likeCount + Number(liked) - Number(state.confirmed.liked))
        : likes.count
      initiator?.emit('momentLikeChanged', state.momentId, liked, count)
      if (state !== this.likeState) return
      state.writeRevision++
      state.hasConfirmed = true
      const partnerLiked = likes.summaryUnavailable ? state.confirmed.partnerLiked : role === 'A' ? likes.likedByB : likes.likedByA
      state.confirmed = { liked, likeCount: count, partnerLiked }
      if (nextLiked && !likes.summaryUnavailable && likes.likedByA === true && likes.likedByB === true &&
          likes.count === 2 && feedback === this.likeFeedbackRevision) {
        const resonate = () => {
          if (feedback !== this.likeFeedbackRevision || this.likeState !== state || !this.isActiveCommentState(scope) ||
              this.refreshOnShow || this.neighborNavigation || !state.confirmed.liked || !state.confirmed.partnerLiked) return
          this.setData({ mutualLikeGlow: true })
          mediumHaptic?.()
          this.mutualLikeTimer = setTimeout(() => this.clearMutualLikeGlow(), 550)
        }
        const delay = (fromCaption ? 460 : 270) - (Date.now() - started)
        if (delay > 0) this.mutualLikeTimer = setTimeout(resonate, delay)
        else resonate()
      }
      const failed = this.failedInteractions
      if (!likes.summaryUnavailable) failed.likes = false
      this.setData({
        ...this.likeView(state.confirmed),
        likeUnavailable: false,
        ...(!failed.likes && !failed.neighbors ? { interactionError: '' } : {}),
      })
      if (likes.summaryUnavailable) {
        this.pendingLikeWrites.delete(state.momentId)
        void this.loadInteractions(state, this.loadRevision, { likes: true, neighbors: false }, true)
      }
    } catch (err) {
      const failure = err as { business?: boolean; resultUncertain?: boolean }
      const active = () => state === this.likeState && this.isCommentOwner(scope)
      if (active()) this.clearMutualLikeGlow()
      if (failure?.business && !failure.resultUncertain) {
        if (active()) {
          this.setData(this.likeView(state.confirmed))
          if (!this.refreshOnShow) wx.showToast({ title: err instanceof Error ? err.message : '操作失败', icon: 'none' })
        }
        return
      }
      state.writeRevision++
      state.uncertain = true
      if (active()) this.setData({ ...this.likeView(state.confirmed), likeUnavailable: true })
      try {
        if (!this.isCommentOwner(scope)) return
        const latest = await getMomentLikes(state.momentId)
        if (!this.isCommentOwner(scope)) return
        const liked = role === 'A' ? latest.likedByA : latest.likedByB
        state.writeRevision++
        state.uncertain = false
        state.hasConfirmed = true
        state.confirmed = { liked, likeCount: latest.count, partnerLiked: role === 'A' ? latest.likedByB : latest.likedByA }
        markMomentsListStale()
        initiator?.emit('momentLikeChanged', state.momentId, liked, latest.count)
        if (active()) {
          this.failedInteractions.likes = false
          this.setData({ ...this.likeView(state.confirmed), likeUnavailable: false,
            ...(!this.failedInteractions.neighbors ? { interactionError: '' } : {}),
          })
        }
      } catch {
        markMomentsListStale()
        initiator?.emit('momentLikeUnconfirmed', state.momentId)
        if (!active()) return
        this.failedInteractions.likes = true
        this.setData({
          interactionError: '点赞结果未确认，点此确认', likeUnavailable: true,
          interactionRetryRevision: this.data.interactionRetryRevision + 1,
        })
      }
    } finally {
      if (this.pendingLikeWrites.get(state.momentId) === pending) this.pendingLikeWrites.delete(state.momentId)
      if (state === this.likeState && this.isCommentOwner(scope)) this.setData({ liking: false })
    }
  },

  toCommentVO(c: MomentComment): CommentVO {
    const content = c.content || ''
    const trimmed = content.trim()
    const characters = Array.from(trimmed.replace(/\s+/g, ' '))
    const preview = characters.slice(0, 24).join('')
    const responsePreview = c.authorRole !== this.myRole
      ? characters.slice(0, 64).join('') + (characters.length > 64 ? '…' : '') : ''
    const createdAt = c.createdAt || 0
    const businessTime = new Date(Number.isFinite(createdAt) && createdAt > 0 ? createdAt + BEIJING_OFFSET_MS : NaN)
    const dateLabel = businessTime.getUTCFullYear() <= 9999
      ? businessTime.toISOString().slice(0, 16).replace('T', ' ')
      : ''
    return {
      id: c.id,
      content,
      authorRole: c.authorRole,
      canDelete: c.authorRole === this.myRole && (!c.authorOpenid || c.authorOpenid === this.myOpenid),
      canCopy: Boolean(preview),
      responsePreview,
      ...(isCommentStampId(c.stampId) ? { stamp: commentStamps[c.stampId] } : {}),
      ...(typeof c.replyToCommentId === 'string' && c.replyToCommentId ? { replyToCommentId: c.replyToCommentId } : {}),
      actionLabel: preview ? `评论操作：${preview}` : '评论操作',
      createdAt,
      dateLabel,
    }
  },

  onCommentInput(e: WechatMiniprogram.Input) {
    const state = this.commentState
    if (!state || this.data.item?.id !== state.momentId || !this.isActiveCommentState(state) ||
      this.refreshOnShow || this.neighborNavigation ||
      (e.currentTarget && e.currentTarget.dataset.commentInputRevision !== this.data.commentInputRevision)) return
    const key = state.draftKey
    const text = e.detail.value
    if (text === this.data.commentDraft) return
    const buffered = bufferedCommentDrafts.get(key)
    const draft = buffered?.draft ?? readStoredCommentDraft(key)
    if (text !== draft.text) {
      if (buffered) clearTimeout(buffered.timer)
      draft.text = text
      draft.revision++
      delete draft.rejection
      bufferedCommentDrafts.set(key, { draft, timer: setTimeout(() => flushCommentDraft(key), 300) })
    }
    // The native textarea already contains this text. Only send changes to the surrounding controls.
    this.data.commentDraft = text
    const { commentCanSend, commentRetryDraft, commentSendError } = commentDraftView(draft)
    const patch = {
      ...(commentCanSend !== this.data.commentCanSend ? { commentCanSend } : {}),
      ...(commentRetryDraft !== this.data.commentRetryDraft ? { commentRetryDraft } : {}),
      ...(commentSendError !== this.data.commentSendError ? { commentSendError } : {}),
      ...(this.data.commentResponseSent && text ? { commentResponseOrigin: null, commentResponseSent: false } : {}),
    }
    if (Object.keys(patch).length) this.setData(patch)
  },

  finishCommentDraft(state: CommentState, requestId: string, attempt: number, revision: number,
    result: { sent: true } | { rejected: string },
  ): boolean {
    const draft = readCommentDraft(state.draftKey)
    const request = draft.pending.find(pending => pending.requestId === requestId)
    if (!request || request.attempts !== attempt) return false
    const matchesDraft = draft.revision === revision && (request.stampId
      ? 'sent' in result && !draft.text.trim() && request.replyToCommentId === draft.responseOrigin?.id
      : matchesCommentDraft(request, draft.text.trim(), draft.responseOrigin?.id))
    if (matchesDraft) {
      if ('sent' in result) {
        draft.text = ''
        delete draft.responseOrigin
        delete draft.rejection
      } else {
        draft.rejection = result.rejected
      }
    }
    draft.pending = draft.pending.filter(pending => pending.requestId !== requestId)
    saveCommentDraft(state.draftKey, draft)
    if (this.commentState?.draftKey === state.draftKey && this.isCommentOwner(state)) {
      const { commentDraft, ...controls } = commentDraftView(draft)
      this.setData({
        ...controls,
        ...(commentDraft !== this.data.commentDraft ? { commentDraft } : {}),
        ...(matchesDraft && 'sent' in result && request.replyToCommentId === this.data.commentResponseOrigin?.id &&
          request.replyToCommentId ? { commentResponseSent: true } : {}),
      })
    }
    return matchesDraft
  },

  onSubmitComment(e?: WechatMiniprogram.BaseEvent) {
    if (e && (e.currentTarget.dataset.commentInputRevision !== this.data.commentInputRevision ||
      e.currentTarget.dataset.commentSendRevision !== this.data.commentSendRevision)) return
    return this.submitComment()
  },

  onKeyboardSubmitComment(e: WechatMiniprogram.InputConfirm) {
    const revision = e.currentTarget.dataset.commentInputRevision
    if (revision !== this.data.commentInputRevision || typeof e.detail.value !== 'string') return
    return this.submitComment({ keyboardValue: e.detail.value })
  },

  onToggleCommentOriginal(e: WechatMiniprogram.BaseEvent) {
    const state = this.commentState
    const requestId = e.currentTarget.dataset.requestId
    if (!requestId || requestId !== this.data.commentUnconfirmedRequestId || !state ||
      this.refreshOnShow || this.neighborNavigation || this.data.commentSubmitting || !this.data.canInteract ||
      this.data.item?.id !== state.momentId || !this.isActiveCommentState(state)) return
    this.setData({ expandedCommentRequestId: this.data.expandedCommentRequestId === requestId ? '' : requestId })
  },

  onConfirmComment(e: WechatMiniprogram.BaseEvent) {
    const requestId = e.currentTarget.dataset.requestId
    if (typeof requestId !== 'string' || !requestId || requestId !== this.data.commentUnconfirmedRequestId) return
    return this.submitComment({ requestId })
  },

  onToggleCommentStamps(e: WechatMiniprogram.BaseEvent) {
    if (e.currentTarget.dataset.revision !== this.data.commentActionRevision || !this.data.canInteract ||
      this.data.item?.capsuleLocked || this.data.commentSubmitting || this.data.loading ||
      this.refreshOnShow || this.neighborNavigation) return
    const commentStampOpen = !this.data.commentStampOpen
    this.setData({ commentStampOpen })
    if (commentStampOpen) wx.hideKeyboard?.({ fail: () => {} })
  },

  onCommentFocus(e: WechatMiniprogram.BaseEvent) {
    if (e.currentTarget.dataset.commentInputRevision !== this.data.commentInputRevision || !this.data.commentStampOpen) return
    this.setData({ commentStampOpen: false })
  },

  onSubmitCommentStamp(e: WechatMiniprogram.BaseEvent) {
    const { stampId, revision } = e.currentTarget.dataset
    if (!this.data.commentStampOpen || revision !== this.data.commentActionRevision || this.data.loading ||
      !isCommentStampId(stampId)) return
    return this.submitComment({ stampId })
  },

  async submitComment({ keyboardValue, requestId, stampId }: {
    keyboardValue?: string; requestId?: string; stampId?: CommentStampId
  } = {}) {
    const state = this.commentState
    if (!state || this.data.item?.id !== state.momentId || !this.data.canInteract || this.data.item.capsuleLocked ||
      this.refreshOnShow || this.neighborNavigation || !this.isActiveCommentState(state)) return
    const submitting = this.data.commentSubmitting || commentSubmissions.has(state.draftKey)
    if (submitting && keyboardValue === undefined) return
    const draft = readCommentDraft(state.draftKey)
    const text = stampId ? commentStamps[stampId].label : (keyboardValue ?? draft.text).trim()
    const matching = draft.pending.find(request => matchesCommentDraft(request, text, draft.responseOrigin?.id, stampId))
    const previous = requestId ? draft.pending[0] : matching
    // 旧页面上的重试操作可能已由另一个页面确认。
    const usesDisplayedDraft = !stampId && (keyboardValue === undefined || text === this.data.commentDraft.trim())
    if (requestId ? requestId !== previous?.requestId : usesDisplayedDraft && this.data.commentRetryDraft !== !!matching) {
      this.setData(commentDraftView(draft))
      return
    }
    const changed = keyboardValue !== undefined && keyboardValue !== draft.text
    if (changed) {
      draft.text = keyboardValue
      draft.revision++
      delete draft.rejection
    }
    const content = requestId ? previous?.content : text
    const selectedStampId = previous ? previous.stampId : stampId
    const replyToCommentId = previous ? previous.replyToCommentId : draft.responseOrigin?.id
    const replyPreview = previous ? previous.replyPreview : draft.responseOrigin?.preview
    const tooLong = !previous && [...text].length > 500
    const request = !submitting && !tooLong && content ? {
      content,
      requestId: previous?.requestId ?? `${Date.now()}_${Math.random().toString(36).slice(2, 12)}`,
      attempts: (previous?.attempts ?? 0) + 1,
      ...(selectedStampId ? { stampId: selectedStampId } : {}),
      ...(replyToCommentId ? { replyToCommentId } : {}),
      ...(replyPreview ? { replyPreview } : {}),
    } : null
    if (request) {
      if (previous) previous.attempts = request.attempts
      else draft.pending.push(request)
      if (matchesCommentDraft(request, draft.text.trim(), draft.responseOrigin?.id)) delete draft.rejection
    }
    try {
      if (request || changed) saveCommentDraft(state.draftKey, draft)
    } catch {
      wx.showToast({ title: '无法保存留言发送状态，请重试', icon: 'none' })
      return
    }
    // 确认可能先于最后一次 input 到达。接纳最终值后使同一控件的旧事件失效。
    const view = {
      ...commentDraftView(draft),
      ...(this.data.commentResponseSent && draft.text ? { commentResponseOrigin: null, commentResponseSent: false } : {}),
      commentInputRevision: this.data.commentInputRevision + (keyboardValue === undefined ? 0 : 1),
    }
    if (!request) {
      this.setData(view)
      if (tooLong) wx.showToast({ title: '留言最多 500 个字哦', icon: 'none' })
      return
    }
    const originId = request.replyToCommentId
    const revision = this.loadRevision
    const listeners = new Set<CommentReceiptListener>()
    commentSubmissions.set(state.draftKey, listeners)
    let comment: MomentComment | undefined
    try {
      // 只换发送按钮的版本，不重建正在编辑的输入框。
      this.setData({ ...view, ...(request.stampId ? { commentStampOpen: false } : {}),
        commentSubmitting: true, commentSendRevision: this.data.commentSendRevision + 1 })
      comment = await this.sendCommentRequest(state, request, draft)
      if (comment && originId && comment.replyToCommentId === originId && revision === this.loadRevision && this.isActiveCommentState(state)) {
        const rows = [...this.data.comments, ...this.data.commentsAfterGap]
        const responseId = comment.id
        if (rows.some(row => row.id === originId) && rows.some(row => row.id === responseId)) {
          this.setData({
            commentResponseLink: { originId, responseId, requestId: request.requestId },
            commentResponseLinkVisible: true,
          })
        }
      }
    } finally {
      commentSubmissions.delete(state.draftKey)
      for (const listener of listeners) listener(comment)
    }
  },

  applyCommentReceipt(state: CommentState, comment: MomentComment) {
    if (state.pendingDeletes.has(comment.id)) return
    const vo = this.toCommentVO(comment)
    state.sentCommentIds.add(comment.id)
    state.changes?.set(comment.id, vo)
    const comments = [...this.data.comments, ...this.data.commentsAfterGap]
    if (!comments.some(item => item.id === comment.id)) {
      this.setData({
        ...commentListView([...comments, vo], state, this.data.commentResponseLink),
        ...(this.data.commentsStatus === 'empty' ? { commentsStatus: 'ready' as const } : {}),
      })
    }
  },

  async sendCommentRequest(state: CommentState, request: CommentRequest, draft: CommentDraft): Promise<MomentComment | undefined> {
    const { requestId, attempts } = request
    const deletedDuringSubmit = new Set<string>()
    state.deletedDuringSubmit = deletedDuringSubmit
    this.pendingCommentWrites.set(state.draftKey, state)
    try {
      const c = await addComment(state.momentId, request.content, requestId, request.replyToCommentId, request.stampId)
      markMomentsListStale()
      this.finishCommentDraft(state, requestId, attempts, draft.revision, { sent: true })
      const deleted = deletedDuringSubmit.has(c.id) || state.pendingDeletes.has(c.id)
      if (this.isActiveCommentState(state)) {
        wx.vibrateShort({ type: 'light' })
        if (!deleted) {
          this.applyCommentReceipt(state, c)
          if (request.stampId && !isCommentStampId(c.stampId) && !this.refreshOnShow) {
            wx.showToast({ title: '已按文字留言发送', icon: 'none' })
          }
        }
      }
      if (!deleted) return c
    } catch (err) {
      const failure = err as { creationDeleted?: boolean; commentRejected?: boolean }
      const msg = err instanceof Error ? err.message : '发送失败'
      if (failure?.creationDeleted) {
        this.finishCommentDraft(state, requestId, attempts, draft.revision, { sent: true })
        markMomentsListStale()
      } else if (failure?.commentRejected && (attempts === 1 || [...request.content.trim()].length > 500)) {
        // 旧云可能在查幂等记录前就拒绝。超长内容从未通过长度校验。
        const matchesDraft = this.finishCommentDraft(state, requestId, attempts, draft.revision, { rejected: msg })
        if (!matchesDraft && !this.refreshOnShow && this.isActiveCommentState(state)) {
          wx.showToast({ title: request.stampId ? msg : '上一条留言未发送，当前草稿已保留', icon: 'none' })
        }
        return
      } else if (state !== this.commentState) {
        markMomentsListStale()
      }
      if (!this.isActiveCommentState(state) || this.refreshOnShow) return
      wx.showToast({ title: msg, icon: 'none' })
    } finally {
      state.deletedDuringSubmit = undefined
      if (!state.pendingDeletes.size && this.pendingCommentWrites.get(state.draftKey) === state) {
        this.pendingCommentWrites.delete(state.draftKey)
      }
      if (this.isActiveCommentState(state)) this.setData({ commentSubmitting: false })
    }
  },

  isActiveCommentState(state: CommentState): boolean {
    return state === this.commentState && this.isCommentOwner(state)
  },

  isCommentOwner(state: CommentState): boolean {
    try {
      return state.draftKey === commentDraftKey(state.momentId) && state.role === getIdentity().role
    } catch {
      return false
    }
  },

  onCommentActions(e: WechatMiniprogram.BaseEvent) {
    const { id, revision } = e.currentTarget.dataset
    const state = this.commentState
    if (!state || revision !== this.loadRevision || this.visibleMoment()?.id !== state.momentId ||
        this.data.loading || !this.data.canInteract || this.neighborNavigation ||
        this.refreshOnShow || !this.isActiveCommentState(state) ||
        this.commentActions?.getCurrent() || this.commentDeleteConfirmation?.getCurrent()) return
    const findComment = () => this.data.comments.find(c => c.id === id) ?? this.data.commentsAfterGap.find(c => c.id === id)
    const comment = findComment()
    if (!comment || (!comment.canDelete && !comment.canCopy && !comment.responsePreview)) return

    const itemList: string[] = []
    if (comment.canDelete) itemList.push('删除留言')
    if (comment.canCopy) itemList.push('复制留言')
    if (comment.responsePreview) itemList.push('回应这条留言')
    const menu = captureCoupleWriteSession()
    const hideRevision = this.hideRevision
    this.commentActions = menu
    const isCurrent = () => !!menu.getCurrent() && revision === this.loadRevision && hideRevision === this.hideRevision &&
      this.visibleMoment()?.id === state.momentId && this.data.canInteract && !this.data.loading &&
      !this.neighborNavigation && !this.refreshOnShow && this.isActiveCommentState(state)
    const canCopyCurrent = () => {
      if (!isCurrent()) return false
      const current = findComment()
      return current?.canCopy && current.content === comment.content && current.authorRole === comment.authorRole &&
        current.createdAt === comment.createdAt
    }
    const close = () => {
      if (this.commentActions !== menu) return false
      this.commentActions = null
      return true
    }
    const fail = (err?: { errMsg: string }) => {
      if (close() && isCurrent() && !/cancel/i.test(err?.errMsg ?? '')) {
        wx.showToast({ title: '未能打开留言操作，请重试', icon: 'none' })
      }
    }
    try {
      wx.showActionSheet({
        itemList,
        success: res => {
          if (!close() || !isCurrent()) return
          const action = itemList[res.tapIndex]
          if (action === '删除留言') return this.onDeleteComment(e)
          if (action === '回应这条留言') return this.onMoveBetweenCommentAndComposer(e)
          if (action !== '复制留言' || !canCopyCurrent()) return
          let failureHandled = false
          const failCopy = () => {
            if (failureHandled) return
            failureHandled = true
            if (canCopyCurrent()) wx.showToast({ title: '未能复制留言，请重试', icon: 'none' })
          }
          try {
            wx.setClipboardData({ data: comment.content, fail: failCopy, complete: result => {
              if (result?.errMsg?.startsWith('setClipboardData:fail')) failCopy()
            } })
          } catch {
            failCopy()
          }
        },
        fail,
        complete: res => res.errMsg === 'showActionSheet:ok' ? close() : fail(res),
      })
    } catch {
      fail()
    }
  },

  onDeleteComment(e: WechatMiniprogram.BaseEvent) {
    const id = e.currentTarget.dataset.id as string
    const state = this.commentState
    if (!state || this.visibleMoment()?.id !== state.momentId || !this.data.canInteract || this.data.loading ||
        this.refreshOnShow || this.neighborNavigation || !this.isActiveCommentState(state) || this.commentDeleteConfirmation?.getCurrent()) return
    const comments = [...this.data.comments, ...this.data.commentsAfterGap]
    if (!comments.some(comment => comment.id === id && comment.canDelete)) return
    const revision = this.loadRevision
    const hideRevision = this.hideRevision
    const prompt = captureCoupleWriteSession()
    this.commentDeleteConfirmation = prompt
    const isCurrent = () => !!prompt.getCurrent() && !this.refreshOnShow && hideRevision === this.hideRevision &&
      revision === this.loadRevision && this.visibleMoment()?.id === state.momentId && this.data.canInteract &&
      !this.neighborNavigation && this.isActiveCommentState(state)
    const closePrompt = () => {
      if (this.commentDeleteConfirmation !== prompt) return false
      this.commentDeleteConfirmation = null
      return true
    }
    const fail = () => {
      if (closePrompt() && isCurrent()) {
        wx.showToast({ title: '未能打开删除确认，请重试', icon: 'none' })
      }
    }
    const options: WechatMiniprogram.ShowModalOption = {
      title: '删除这条留言？',
      fail,
      complete: res => {
        if (res?.errMsg === 'showModal:ok') closePrompt()
        else fail()
      },
      success: async res => {
        if (!closePrompt() || !res.confirm || !isCurrent() || state.pendingDeletes.has(id)) return
        const comments = [...this.data.comments, ...this.data.commentsAfterGap]
        const removed = comments.find(c => c.id === id)
        if (!removed?.canDelete) return
        state.pendingDeletes.set(id, removed)
        this.pendingCommentWrites.set(state.draftKey, state)
        this.setData(commentListView(comments.filter(c => c.id !== id), state, this.data.commentResponseLink))
        try {
          await deleteComment(id)
          if (prompt.getCurrent()) this.finishCommentDelete(state, id, null)
          else state.unconfirmedDeletes.set(id, { id, createdAt: removed.createdAt })
        } catch (err) {
          if (!prompt.getCurrent()) {
            state.unconfirmedDeletes.set(id, { id, createdAt: removed.createdAt })
            return
          }
          const failure = err as { business?: boolean; resultUncertain?: boolean }
          if (failure?.business !== true || failure.resultUncertain) {
            await this.checkCommentDelete(state, { id, createdAt: removed.createdAt })
            return
          }
          this.finishCommentDelete(state, id, state.pendingDeletes.get(id) ?? undefined)
          if (this.isActiveCommentState(state)) {
            wx.showToast({ title: err instanceof Error ? err.message : '删除失败', icon: 'none' })
          }
        }
      },
    }
    try {
      wx.showModal(options)
    } catch {
      fail()
    }
  },

  async onConfirmCommentDelete(e: WechatMiniprogram.BaseEvent) {
    const state = this.commentState
    const target = state?.unconfirmedDeletes.get(e.currentTarget.dataset.id)
    if (!state || !target || e.currentTarget.dataset.revision !== this.loadRevision ||
        this.refreshOnShow || this.neighborNavigation || this.data.loading || !this.data.canInteract || !this.isActiveCommentState(state)) return
    await this.checkCommentDelete(state, target)
  },

  async checkCommentDelete(state: CommentState, target: CommentCursor) {
    const { id } = target
    if (!state.pendingDeletes.has(id)) return
    const session = captureCoupleWriteSession()
    const revision = this.loadRevision
    const hideRevision = this.hideRevision
    const isCurrent = () => !!session.getCurrent() && revision === this.loadRevision && hideRevision === this.hideRevision &&
      !this.refreshOnShow && this.isActiveCommentState(state)
    state.unconfirmedDeletes.delete(id)
    if (this.isActiveCommentState(state)) {
      this.setData({ unconfirmedCommentDeletes: [...state.unconfirmedDeletes.keys()] })
    }
    try {
      if (isCurrent()) {
        const status = await getCommentDeleteStatus(state.momentId, id)
        if (isCurrent() && status) {
          this.finishCommentDelete(state, id, status.status === 'present' ? this.toCommentVO(status.comment) : null)
          return
        }
      }
      let cursor: CommentCursor | null = null
      do {
        if (!isCurrent()) break
        const { items, nextCursor } = await listCommentsPage(state.momentId, cursor)
        if (!isCurrent()) break
        const found = items.find(comment => comment.id === id)
        if (found) {
          this.finishCommentDelete(state, id, this.toCommentVO(found))
          return
        }
        if (!nextCursor || compareComments(nextCursor, target) >= 0) {
          this.finishCommentDelete(state, id, null)
          return
        }
        cursor = nextCursor
      } while (cursor)
    } catch {
      // Keep the optimistic deletion pending until a later read can resolve it.
    }
    state.unconfirmedDeletes.set(id, target)
    if (session.getCurrent() && this.isActiveCommentState(state)) {
      this.setData({ unconfirmedCommentDeletes: [...state.unconfirmedDeletes.keys()] })
    }
  },

  finishCommentDelete(state: CommentState, id: string, result: CommentVO | null | undefined) {
    state.pendingDeletes.delete(id)
    if (result === null) {
      state.confirmedMissingCommentIds.add(id)
      state.sentCommentIds.delete(id)
      state.changes?.set(id, null)
      state.deletedDuringSubmit?.add(id)
      if (this.isCommentOwner(state)) markMomentsListStale()
    }
    if (!state.pendingDeletes.size && !state.deletedDuringSubmit && this.pendingCommentWrites.get(state.draftKey) === state) {
      this.pendingCommentWrites.delete(state.draftKey)
    }
    if (!this.isActiveCommentState(state)) return
    const comments = [...this.data.comments, ...this.data.commentsAfterGap]
    if (result && !comments.some(comment => comment.id === id)) {
      state.changes?.set(id, result)
      comments.push(result)
    }
    const empty = !comments.length && !state.nextCursor && !state.pendingDeletes.size
    this.setData({
      ...commentListView(comments, state, this.data.commentResponseLink),
      ...(this.data.commentsStatus === 'ready' && empty ? { commentsStatus: 'empty' as const } : {}),
      ...(this.data.commentsStatus === 'empty' && !empty ? { commentsStatus: 'ready' as const } : {}),
    })
  },

  followMomentDeletion(scope: CommentState) {
    this.stopFollowingMomentDeletion?.()
    const key = momentDeletionKey(scope)
    const receipt = getMomentDeletionReceipt(key)
    if (!receipt) {
      if (this.data.momentDeletionStatus) this.setData({ momentDeletionStatus: '' })
      return
    }
    const update = () => {
      if (!this.isActiveCommentState(scope) || this.momentId !== scope.momentId) return
      if (receipt.status === 'confirmed') {
        this.confirmedMomentDeletionKey = key
        this.refreshConfirmedMomentDeletion()
      } else {
        this.setData({ momentDeletionStatus: receipt.status === 'rejected' ? '' : receipt.status })
      }
    }
    receipt.listeners.add(update)
    this.stopFollowingMomentDeletion = () => {
      receipt.listeners.delete(update)
      this.stopFollowingMomentDeletion = undefined
    }
    update()
    return receipt
  },

  refreshConfirmedMomentDeletion() {
    const scope = this.commentState
    // 邻条正在读取时先让翻页完成，留在原条才显示缺失状态。
    if (this.neighborNavigation || !scope || scope.momentId !== this.momentId ||
        this.confirmedMomentDeletionKey !== momentDeletionKey(scope) || !this.isActiveCommentState(scope) ||
        (!this.data.found && !this.data.loading && !this.data.loadError)) return
    void this.loadAll(scope.momentId, true)
  },

  async readMomentDeletion(scope: CommentState) {
    if (!this.isCommentOwner(scope)) return undefined
    const latest = await getMoment(scope.momentId).catch(() => undefined)
    return this.isCommentOwner(scope) ? latest : undefined
  },

  async onCheckMomentDeletion() {
    const scope = this.commentState
    if (this.refreshOnShow || this.data.loading || !scope || !this.isActiveCommentState(scope) ||
        this.visibleMoment()?.id !== scope.momentId) return
    const key = momentDeletionKey(scope)
    const receipt = getMomentDeletionReceipt(key)
    if (receipt?.status !== 'unconfirmed') return
    receipt.status = 'pending'
    for (const listener of receipt.listeners) listener()
    const latest = await this.readMomentDeletion(scope)
    if (getMomentDeletionReceipt(key) !== receipt) return
    if (latest === null) {
      finishMomentDeletion(key, scope.momentId, receipt, 'confirmed')
    } else if (latest && !receipt.hadUncertainWrite) {
      finishMomentDeletion(key, scope.momentId, receipt, 'rejected')
    } else {
      receipt.status = 'unconfirmed'
      for (const listener of receipt.listeners) listener()
    }
  },

  onTapDelete(e: WechatMiniprogram.BaseEvent) {
    const item = this.visibleMoment()
    const scope = this.commentState
    const { momentId, momentRevision } = e.currentTarget.dataset
    if (!item || item.isSystem || item.id !== momentId || momentRevision !== this.data.neighborMomentRevision || !scope ||
        this.data.loading || this.refreshOnShow || !this.isActiveCommentState(scope) || this.momentDeleteConfirmation) return
    const key = momentDeletionKey(scope)
    if (this.confirmedMomentDeletionKey === key || getMomentDeletionReceipt(key)?.status === 'pending') return
    const revision = this.loadRevision
    const hideRevision = this.hideRevision
    const childNavigation = this.childNavigation
    const wasPaging = !!this.neighborNavigation
    const getCurrent = captureCoupleWriteSession()?.getCurrent
    if (!getCurrent) return
    const prompt = Symbol()
    this.momentDeleteConfirmation = prompt
    const isCurrent = () => !!getCurrent() && !this.refreshOnShow && hideRevision === this.hideRevision &&
      revision === this.loadRevision && this.visibleMoment()?.id === item.id && this.isActiveCommentState(scope)
    const canReturn = () => isCurrent() && !wasPaging && !this.neighborNavigation &&
      (!this.childNavigation || this.childNavigation === childNavigation)
    const closePrompt = () => {
      if (this.momentDeleteConfirmation !== prompt) return false
      this.momentDeleteConfirmation = null
      return true
    }
    const fail = () => {
      if (closePrompt() && isCurrent()) {
        wx.showToast({ title: '未能打开删除确认，请重试', icon: 'none' })
      }
    }
    const options: WechatMiniprogram.ShowModalOption = {
      title: '删除这条回忆？',
      content: '删了就找不回来了哦。',
      confirmText: '删除',
      cancelText: '保留',
      fail,
      complete: res => {
        if (res?.errMsg === 'showModal:ok') closePrompt()
        else fail()
      },
      success: async res => {
        if (!closePrompt() || !res.confirm || !isCurrent() || this.confirmedMomentDeletionKey === key) return
        const previous = getMomentDeletionReceipt(key)
        if (previous?.status === 'pending') return
        this.setData({ moreOpen: false, moreScrollTarget: '' })
        const active: MomentDeletionReceipt = previous ?? {
          status: 'pending', token: Symbol(), hadUncertainWrite: false, openers: new Set(), listeners: new Set(),
        }
        active.status = 'pending'
        momentDeletionRevision++
        if (this.openerChannel) active.openers.add(this.openerChannel)
        momentDeletionSession = getCurrent
        momentDeletionReceipts.set(key, active)
        this.stopFollowingMomentDeletion?.()
        for (const listener of active.listeners) listener()
        this.followMomentDeletion(scope)
        this.stopVoice()
        try {
          await deleteMoment(item.id, momentDeletionRequest(key, item.id, active.token))
        } catch (err) {
          if (getMomentDeletionReceipt(key) !== active) return
          const failure = err as { business?: boolean; resultUncertain?: boolean } | undefined
          const businessError = err instanceof Error && failure?.business === true
          if (!businessError || failure?.resultUncertain) active.hadUncertainWrite = true
          const latest = await this.readMomentDeletion(scope)
          if (getMomentDeletionReceipt(key) !== active) return
          if (latest !== null) {
            if (latest && !active.hadUncertainWrite) {
              finishMomentDeletion(key, item.id, active, 'rejected')
            } else {
              active.status = 'unconfirmed'
              for (const listener of active.listeners) listener()
            }
            if (!isCurrent()) return
            const title = !latest ? '未能确认删除结果' : businessError ? err.message : '回忆仍在，可重试'
            wx.showToast({ title, icon: 'none' })
            return
          }
        }
        if (getMomentDeletionReceipt(key) !== active) return
        const shouldReturn = canReturn()
        if (shouldReturn) this.stopFollowingMomentDeletion?.()
        finishMomentDeletion(key, item.id, active, 'confirmed')
        if (!shouldReturn || !isCurrent()) return
        this.confirmedMomentDeletionKey = key
        wx.showToast({ title: '已删除', icon: 'success' })
        try {
          if (this.data.sameDayRelated && this.data.sameDayMemories) {
            this.removeSameDayMemory(item.id)
            return await this.openSameDayMemory(this.data.sameDayMemories.originId, this.data.sameDayMemories, true)
          }
          if (canReturn()) await wx.navigateBack().catch(() => {
            if (canReturn()) return wx.switchTab({ url: '/pages/moments/moments' })
          })
        } finally {
          this.refreshConfirmedMomentDeletion()
        }
      },
    }
    try {
      wx.showModal(options)
    } catch {
      fail()
    }
  },
})
