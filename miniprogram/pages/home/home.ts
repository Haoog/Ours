// pages/home/home.ts —— 片头仪表盘

import { buildCoverRenderStyle, peekCoupleCoverUrl, resolveCoupleCoverUrl, shouldShowPartnerCoverNotice, markPartnerCoverNoticeSeen } from '../../utils/couple-cover'
import { readTodayPickedTicket } from '../../utils/picked-ticket'
import { cancelCuratedSheet, onCuratedSheetReady, openCuratedSheet } from '../../utils/curated-sheet'
import {
  getCouple,
  getIdentity,
  daysBetween,
  listHomeRecentMoments,
  listRandomOldMoments,
  type RecentMomentPreview,
  getNextAnniversary,
  getAnniversaryScope,
  getMoment,
  getLatestNote,
  listNotes,
  sendNote,
  markNoteRead,
  getCapsuleSummary,
  peekWishCounts,
} from '../../services/store'
import { msUntilNextBusinessDay, todayKey } from '../../services/date'
import { handleInviteQuery } from '../../services/page-boot'
import { truncateText } from '../../utils/truncate-text'
import { lightHaptic as tapLight } from '../../utils/haptics'
import { toDisplayUrl } from '../../utils/media-url'
import { invalidateCachedUrl, peekCachedUrl, resolveCloudUrls } from '../../utils/cloud-url-cache'
import { momentDateOf, momentDisplayAt, UNKNOWN_MOMENT_DATE } from '../../utils/moment-time'
import { getAppInstance } from '../../app'
import { formatSlate } from '../../services/format'
import { getDaylightGlow, getThemeStyle, syncTheme } from '../../services/theme'
import { captureCoupleWriteSession, getSession, getVerifiedReadySession, isReadySessionFresh, syncSession } from '../../services/session'
import { getHomeWriteRevision } from '../../services/cloud-api'
import { openMomentsContext } from '../../services/moments-list-state'
import type { CapsuleSummary, MomentTag, NoteItem } from '../../services/types'
import { tagLabel } from '../../utils/tags'
import { isComposeDraftSavePending, listAdditionalComposeDrafts, observeComposeDraftSession, readComposeDraft, readHomeComposeDraft, waitForAdditionalComposeDraftSaves, waitForComposeDraftSave } from '../../services/compose-draft'

interface RecentVO {
  id: string
  entryToken: number
  cover: string
  coverSource: string
  coverFileID?: string
  coverOriginalSource?: string
  coverUsingOriginal: boolean
  coverToken: number
  coverState: '' | 'loading' | 'error'
  aspectClass: '' | 'portrait' | 'square' | 'landscape'
  photoAlbum?: boolean
  mediaTag: string
  photoBadge: string
  caption: string
  capsuleLocked?: boolean
  capsuleDaysLeft?: number
  moodLabel?: string
  tag?: MomentTag
  tagLabel?: string
  locationName?: string
  locationKey?: string
  hasVideo: boolean
  hasVoice: boolean
  dateLabel: string
  date: string
  canOpenDay: boolean
  isBackfill: boolean
  role: 'A' | 'B'
  isMe: boolean
  authorLabel: string
}

interface HomePostcard {
  id: string
  date: string
  mine: boolean
  authorLabel?: string
  caption: string
  cover: string
  coverSource: string
  coverFileID?: string
  coverOriginalSource?: string
  ageLabel: string
  moodLabel?: string
  location?: string
}

const postcardMoodLabels = {
  '': '', sunny: '晴', rainy: '小雨', snowy: '落雪', sunset: '晚霞',
  cozy: '慵懒', tipsy: '微醺', heart: '心动', healing: '治愈',
} satisfies Record<NonNullable<RecentMomentPreview['mood']>, string>

type CapsuleReminder = CapsuleSummary['unlockedToday'][number]
type DeskNote = NoteItem & { author: string; time: string; isMine: boolean; delivery?: 'pending' | 'failed' }

function trimDeskRows(rows: DeskNote[]) {
  let delivered = 0
  return rows.filter(row => row.delivery || ++delivered <= 6)
}
const DESK_SHORT_NOTES = ['收到啦', '抱抱你', '马上回家', '想你']

function capsuleDaysLeft(day: string, unlockDate?: string | null, fallback?: number) {
  const inclusive = unlockDate ? daysBetween(day, unlockDate) : 0
  return inclusive ? inclusive - 1 : fallback
}

type AvatarField = 'youAvatar' | 'themAvatar'

interface AvatarLink {
  pending: boolean
  retried?: boolean
  needsRetry?: boolean
  failedAt?: number
  replacement?: string
  failed: string[]
}

function partnerSnippet(item: RecentMomentPreview) {
  if (item.capsuleLocked) return '寄来一封时光胶囊'
  const text = truncateText(item.content.trim().replace(/\s+/g, ' '), 24)
  if (text) return '写下了『' + text + '』'
  const photos = (item.imageCount || 0) + (item.livePhotoCount || 0)
  if (photos) return photos === 1 ? '留下了一张照片' : '留下了一组照片'
  if (item.hasVideo) return '留下了一段视频'
  return item.hasVoice ? '留了一段声音' : '写下了一页'
}

interface PartnerMemory {
  id: string
  at: number
  snippet: string
}

function homeGreeting(hour: number, day: string): string {
  const index = Math.floor(Date.parse(day) / 86400000) % 3
  if (hour < 5 || hour >= 22) return ['晚安，今天也收好啦', '把今天轻轻合上', '留一点温柔给今晚'][index]
  if (hour < 11) return ['早安，打开新的一页', '愿今天有一点惊喜', '早安，记下今天的风'][index]
  if (hour < 14) return ['午安，慢慢吃顿饭', '在午间留一点空白', '愿你今天吃得开心'][index]
  if (hour < 18) return ['午后有温柔的光', '给今天留一张照片', '偷一会儿闲，想想彼此'][index]
  return ['傍晚，一起散散步', '把晚霞留在这一页', '今天的小事，慢慢说'][index]
}

function relationshipTime(startDate: string, day: string, elapsedDays: number): string {
  if (elapsedDays < 0 || startDate > day) return ''
  if (!elapsedDays) return '今天，是我们在一起的第一天'
  const [startYear, startMonth, startDay] = startDate.split('-').map(Number)
  const [year, month, date] = day.split('-').map(Number)
  const anchor = new Date(`${day}T00:00:00Z`)
  anchor.setUTCFullYear(year, month, 0)
  const beforeMonthAnniversary = date < Math.min(startDay, anchor.getUTCDate())
  const months = (year - startYear) * 12 + month - startMonth - Number(beforeMonthAnniversary)
  // Use the original start day for every month anniversary, clamped to that month's last day.
  anchor.setUTCFullYear(startYear, startMonth + months, 0)
  anchor.setUTCDate(Math.min(startDay, anchor.getUTCDate()))
  const days = (Date.parse(`${day}T00:00:00Z`) - anchor.getTime()) / 86400000
  const years = Math.floor(months / 12)
  const calendar = [years && years + ' 年', months % 12 && months % 12 + ' 个月'].filter(Boolean).join(' ')
  const remainder = days ? (calendar ? '零 ' : '') + days + ' 天' : ''
  return calendar + remainder + ' · 约 ' + elapsedDays * 24 + ' 小时'
}

function relationshipMilestone(startDate: string, days: number, day: string): string {
  const [startYear, startMonth, startDay] = startDate.split('-').map(Number)
  const [year, month, date] = day.split('-').map(Number)
  if (year > startYear && month === startMonth &&
      date === Math.min(startDay, new Date(Date.UTC(year, startMonth, 0)).getUTCDate())) {
    return `✦ 相伴 ${year - startYear} 周年 · 留一张纪念卡吧`
  }
  return days === 520 || (days > 0 && days % 100 === 0)
    ? `✦ 相伴第 ${days} 天 · 留一张纪念卡吧` : ''
}

function postcardAge(date: string, day: string): string {
  const elapsed = daysBetween(date, day) - 1
  if (elapsed === 1) return '昨天'
  const years = Number(day.slice(0, 4)) - Number(date.slice(0, 4)) - (day.slice(4) < date.slice(4) ? 1 : 0)
  if (years > 0) {
    const label = years === 1 ? '一年' : `${years} 年`
    return `${label}${day.slice(4) === date.slice(4) ? '' : '多'}前`
  }
  return `${elapsed} 天前`
}

function postcardMedia(source: string): string {
  return source.startsWith('cloud://') ? peekCachedUrl(source) || '' : source
}

function canReadPostcardOnline(): Promise<boolean> {
  return new Promise(resolve => wx.getNetworkType({
    success: ({ networkType }) => resolve(networkType !== 'none'),
    fail: () => resolve(false),
  }))
}

interface RecentPhoto {
  id: string
  coverToken: number
  phase: 'opening' | 'error' | 'missing' | 'partial'
  missingCount?: number
}

function matchesRecentPhoto(item: RecentVO, photo: RecentPhoto): boolean {
  return item.id === photo.id && item.coverToken === photo.coverToken && !!item.photoAlbum
}

function getMemberName(couple: ReturnType<typeof getCouple>, role: RecentVO['role'], myRole: RecentVO['role']): string {
  const member = role === 'A' ? couple?.memberA : couple?.memberB
  return member?.nickname?.trim() || (role === myRole ? '我' : 'TA')
}

interface HomeAvatarBatch {
  pending: string[]
  links: Map<string, AvatarLink>
  scope: string
  session: HomeRequest['session']
}

function recentCardsPatch(recent: RecentVO[]) {
  return {
    recent, hasRecent: recent.length > 0,
    ...(recent.length < 2 ? { recentScroll: 'start' as const, recentPosition: 1 } : {}),
  }
}

function preciseRecentPlaceKey(key: unknown): string {
  if (typeof key !== 'string' || !/^-?\d{1,2}\.\d{4},-?\d{1,3}\.\d{4}$/.test(key)) return ''
  const [latitude, longitude] = key.split(',').map(Number)
  return Math.abs(latitude) <= 90 && Math.abs(longitude) <= 180 ? key : ''
}

function sameRecentRows(current: RecentVO[], next: RecentVO[]): boolean {
  return current.length === next.length && next.every((item, index) => {
    const old = current[index]
    const fields = Object.keys({ ...old, ...item }) as (keyof RecentVO)[]
    return fields.every(key => old[key] === item[key])
  })
}

function invalidateFailedCover(fileID: string, cover: string) {
  if (fileID.startsWith('cloud://') && peekCachedUrl(fileID) === cover) invalidateCachedUrl(fileID)
}

interface HomeRequest {
  revision: number
  scope: string
  session: ReturnType<typeof captureCoupleWriteSession> | null
}

interface AnniversaryRead {
  day: string
  scope: string
}

interface HomeNavigation {
  isCurrent: () => boolean
  cancel?: ReturnType<typeof openMomentsContext>
  stopWaiting?: () => void
}

const HOME_READ_TTL_MS = 15_000
const ANN_NAVIGATION_TIMEOUT_MS = 5_000

type Plate = { id: number; url: string; style: string; lit?: boolean }

function frontKey() {
  const s = getSession?.(), c = s?.couple
  return c?.memberB && c.id === s?.coupleId && getHomeScope() && /^cloud:\/\/\S+$/.test(c.cover?.fileID || '')
    ? JSON.stringify([getHomeScope(), c.coverVersion, c.cover!.fileID]) : ''
}

const emptyHomeContent = {
  bentoTop: false,
  bentoShortcuts: false,
  plates: [] as Plate[],
  coverNotice: false,
  roll: false,
  ready: false,
  bound: false,
  days: 0,
  startDate: '',
  mastheadDate: '',
  relationshipMilestone: '',
  relationshipTime: '',
  relationshipTimeOpen: false,
  partnerNote: null as (PartnerMemory & { count: number }) | null,
  youAvatar: '',
  themAvatar: '',
  youName: '我',
  themName: 'TA',
  youInitial: '我',
  themInitial: 'TA',
  recent: [] as RecentVO[],
  hasRecent: false,
  recentScroll: 'start' as 'start' | 'away' | 'returning',
  recentScrollTarget: '',
  recentPosition: 1,
  recentLoaded: false,
  recentOrder: 'occurred' as 'published' | 'occurred',
  recentError: '',
  recentLoading: false,
  recentPhoto: null as RecentPhoto | null,
  postcard: null as HomePostcard | null,
  postcardLoading: false,
  postcardFade: 0,
  postcardExport: null as HomePostcard | null,
  deskUnread: null as DeskNote | null,
  unreadCount: 0,
  deskLatest: null as DeskNote | null,
  deskOpen: false,
  deskRows: [] as DeskNote[],
  deskInput: '',
  deskCanSend: false,
  deskBusy: false,
  deskLoading: false,
  deskError: '',
  deskStamped: false,
  deskNextFailed: false,
  deskScrollTarget: '',
  capsuleTodayCount: 0,
  wishProgress: '',
  pickedTicket: null as ReturnType<typeof readTodayPickedTicket>,
  capsuleToday: null as CapsuleSummary['unlockedToday'][number] | null,
  nextLockedCapsule: null as CapsuleSummary['nextLocked'],
  nextAnn: null as { id: string; title: string; label: string; occurrenceDate: string; isToday: boolean; anniversaryYear: number } | null,
  annEntryToken: 0,
  annError: false,
  annRetryToken: 0,
  annLoading: false,
}

function getHomeScope(): string {
  const session = getSession?.()
  if (session?.status !== 'ready' || !session.openid || !session.coupleId) return ''
  return JSON.stringify([session.openid, session.coupleId, session.role])
}

function canContinueNewDraft(draft: ReturnType<typeof readComposeDraft>, includeMissingOnly = false): draft is NonNullable<ReturnType<typeof readComposeDraft>> {
  if (!draft || typeof draft.requestId !== 'string' || !/^[\w.-]+$/.test(draft.requestId) ||
      typeof draft.content !== 'string' || typeof draft.momentDate !== 'string' ||
      !/^\d{4}-\d{2}-\d{2}$/.test(draft.momentDate)) return false
  if (draft.pendingResult || draft.publishCorrection || draft.publishDeleted || draft.existingMomentId) return true
  // Legacy drafts used 'daily' even when the user had not chosen a tag.
  const hasExplicitTag = Boolean(draft.tagSelected) && (draft.tagExplicit ?? draft.tagSelected !== 'daily')
  return includeMissingOnly || !draft.missingMedia || !!(draft.content.trim() || draft.images.length || draft.video ||
    draft.livePhotos.length || draft.voice || draft.voiceCandidate || draft.locationFull || hasExplicitTag)
}

function draftAttachmentLabel(draft: NonNullable<ReturnType<typeof readComposeDraft>>): string {
  // The scoped reader also accepts ownerless legacy drafts. Only show types, counts and availability.
  const labels: string[] = []
  const photoCount = draft.images.length
  if (photoCount > 0) labels.push(photoCount === 1 ? '照片' : `${photoCount} 张照片`)
  if (draft.livePhotos.length) labels.push('实况')
  if (draft.video) labels.push('视频')
  if (draft.voice || draft.voiceCandidate) labels.push('语音')
  if (draft.missingMedia) labels.push('有附件已失效')
  return labels.join(' · ')
}

type HomeDraft = NonNullable<ReturnType<typeof readComposeDraft>>

function canPreviewDraft(draft: HomeDraft): boolean {
  return !draft.pendingResult && !draft.publishCorrection && !draft.publishDeleted && !draft.existingMomentId
}

function draftContentPreview(draft: HomeDraft): string {
  if (!canPreviewDraft(draft)) return ''
  return truncateText(draft.content.trim().replace(/\s+/g, ' '), 28, '…')
}

function draftPlace(draft: HomeDraft) {
  if (!canPreviewDraft(draft)) return
  const clean = (value: unknown) => typeof value === 'string' ? value.trim().replace(/\s+/g, ' ') : ''
  const name = clean(draft.locationFull?.name) || clean(draft.location)
  const address = clean(draft.locationFull?.address)
  if (name || address) return { name: name || address, address: name && address !== name ? address : '' }
}

Page({
  onCuratedSheetReady,
  data: {
    sheetAttempt: 0,
    themeStyle: getThemeStyle(),
    daylightGlow: '',
    greeting: '',
    ...emptyHomeContent,
    deskShortNotes: DESK_SHORT_NOTES,
    sessionLoading: true,
    sessionError: false,
    navigating: false,
    openingAnniversary: false,
    canContinueDraft: false,
    draftMomentDate: '',
    draftAttachment: '',
    draftPreview: '',
    draftLocation: '',
    draftConfirmRequest: '',
    draftEntryToken: 0,
    additionalDrafts: [] as { draftId: string; requestId: string; date: string; attachment: string; preview: string; location: string; confirmRequest: string; ordinaryIndex: number }[],
    ordinaryDraftCount: 0,
    draftsExpanded: false,
    coverRetryRevision: 0,
    recentPhotoRevision: 0,
    recentRetryToken: 0,
  },

  primaryDraftRequest: '',
  bootTask: null as Promise<void> | null,
  refreshTask: null as Promise<void> | null,
  refreshRevision: 0,
  sessionTask: null as Promise<HomeRequest | null> | null,
  recentTask: null as Promise<void> | null,
  annTask: null as Promise<void> | null,
  annRequest: null as { day: string; revision: number } | null,
  annReadsInFlight: new Set<AnniversaryRead>(),
  annTokenSequence: 0,
  recentEntrySequence: 0,
  coverSequence: 0,
  frontId: 0,
  frontKey: '',
  frontFailed: false,
  frontFadeTimer: 0 as ReturnType<typeof setTimeout>,
  resigned: false,
  failedRecentPreviews: new Map<string, { fileID: string; url: string }>(),
  avatarSources: { youAvatar: '', themAvatar: '' },
  avatarLinks: new Map<string, AvatarLink>(),
  postcardWriteRevision: -1 as ReturnType<typeof getHomeWriteRevision>,
  postcardDrawRevision: 0,
  postcardHistory: [] as HomePostcard[],
  postcardCursor: -1,
  pageScrollTop: 0,
  postcardDrawnIds: new Set<string>(),
  partnerMemories: [] as PartnerMemory[],
  lastSeenPartnerAt: undefined as number | undefined,
  seenPartnerIds: new Set<string>(),
  postcardPreviews: null as { day: string; writes: number | undefined; at: number; mayHaveMore: boolean; items: RecentMomentPreview[] } | null,
  recentRetrySequence: 0,
  recentNativeReceipt: '' as '' | 'pending' | 'failed' | number,
  recentRenderRevision: 0,
  recentReturnId: '',
  deletedRecentIds: new Set<string>(),
  recentDeletionNeedsRead: false,
  unloaded: false,
  pullRefreshTask: null as Promise<void> | null,
  accountScope: '',
  recentCapsuleDay: '',
  draftForeground: undefined as number | undefined,
  hasShown: false,
  homeCache: null as { scope: string; day: string; foreground: number; writes: number; at: number } | null,
  hidden: false,
  midnightTimer: 0 as ReturnType<typeof setTimeout>,
  readSession: null as HomeRequest['session'],
  navigation: null as HomeNavigation | null,

  releaseBootTabBar: null as (() => void) | null,
  ritualRead: null as { day: string; writes: ReturnType<typeof getHomeWriteRevision>; revision: number; at: number | null } | null,
  deskRevision: 0,
  capsuleDue: [] as CapsuleSummary['unlockedToday'],
  deskStampTimer: undefined as ReturnType<typeof setTimeout> | undefined,
  finishDeskStamp: null as (() => void) | null,
  postcardTouch: null as { id: number; x: number; y: number; card: string } | null,
  postcardGestureAt: -Infinity,

  syncHomeTheme() {
    syncTheme(this)
    this.onThemeBoundary()
  },

  onThemeBoundary() {
    const daylightGlow = getDaylightGlow?.() ?? ''
    if (daylightGlow !== this.data.daylightGlow) this.setData({ daylightGlow })
  },

  syncBootTabBar() {
    if (this.hidden || this.data.ready) {
      this.releaseBootTabBar?.()
      this.releaseBootTabBar = null
    } else if (!this.releaseBootTabBar) {
      const tabBar = this.getTabBar?.() as { setHidden?: (value: boolean) => void } | undefined
      const setHidden = tabBar?.setHidden?.bind(tabBar)
      if (setHidden) {
        setHidden(true)
        this.releaseBootTabBar = () => setHidden(false)
      }
    }
  },

  onShareAppMessage() {
    return { title: '打开我们的「Ours」', path: '/pages/home/home', imageUrl: '/assets/share-cover.png' }
  },

  onLoad(options: Record<string, string | undefined>) {
    this.syncHomeTheme()
    this.bootTask = (options?.inviteToken ? handleInviteQuery(options) : getAppInstance().waitBoot())
      .finally(() => { this.bootTask = null })
    return this.bootTask
  },

  onShow() {
    (this.getTabBar?.() as { syncTab?: (index: number) => void } | undefined)?.syncTab?.(0)
    if (this.hidden) {
      if (this.data.recent.some(item => item.coverState === 'error')) {
        // 返页保留封面加载回执，重试按钮使用本次显示的版本。
        this.setData({ coverRetryRevision: this.data.coverRetryRevision + 1 })
      }
      const photo = this.data.recentPhoto
      if (photo?.phase === 'opening') {
        const receipt = this.recentNativeReceipt
        if (receipt === 'failed') this.setRecentPhoto({ ...photo, phase: 'error' })
        else if (typeof receipt === 'number' && receipt > 0) this.setRecentPhoto({ ...photo, phase: 'partial', missingCount: receipt })
        else this.setRecentPhoto(null)
      } else if (photo || this.recentNativeReceipt) this.setRecentPhoto(photo)
      this.recentNativeReceipt = ''
      if (this.data.recentError) this.setData({ recentRetryToken: ++this.recentRetrySequence })
    }
    this.hidden = false
    this.syncBootTabBar()
    if (this.frontFailed && !this.data.plates.length) {
      this.frontKey = ''
      this.frontFailed = false
    }
    this.resetHomeAvatarRetries(Date.now() - 30_000)
    // 隐藏期间目标页仍可接收切页交接，返回首页时再清理待决请求。
    this.navigation?.cancel?.({ discardStale: true })
    this.clearHomeNavigation()
    this.syncHomeTheme()
    const forceSession = this.hasShown
    this.hasShown = true
    const day = todayKey()
    this.syncPickedTicket(day)
    this.updatePostcardAge(day)
    this.clearExpiredAnniversary(day)
    this.syncCapsuleReminder(day)
    this.syncWishProgress()
    this.scheduleMidnightUpdate()
    observeComposeDraftSession?.(getSession?.())
    return this.refresh(false, forceSession)
  },

  onHide() {
    cancelCuratedSheet(this, true)
    this.hidden = true
    this.clearFrontFadeTimer()
    const last = this.data.plates[this.data.plates.length - 1]
    if (last?.lit && this.data.plates.length > 1) this.setData({ plates: [last] })
    if (this.data.coverNotice) this.setData({ coverNotice: false })
    this.syncBootTabBar()
    this.navigation?.stopWaiting?.()
    clearTimeout(this.deskStampTimer)
    this.finishDeskStamp?.()
    clearTimeout(this.midnightTimer)
    this.clearDraftAttachment()
    this.invalidateRefresh()
  },

  onUnload() {
    cancelCuratedSheet(this)
    this.clearFrontFadeTimer()
    clearTimeout(this.deskStampTimer)
    this.finishDeskStamp = null
    this.unloaded = true
    this.hidden = true
    this.syncBootTabBar()
    clearTimeout(this.midnightTimer)
    this.reconcileHomeNavigation()
    this.clearHomeNavigation()
    this.invalidateRefresh()
  },

  clearDraftAttachment() {
    if (this.data.draftAttachment || this.data.draftPreview || this.data.draftLocation || this.data.additionalDrafts.length) {
      this.setData({ draftAttachment: '', draftPreview: '', draftLocation: '', additionalDrafts: [], ordinaryDraftCount: 0, draftsExpanded: false })
    }
  },

  updateDraftEntry(canContinueDraft: boolean, draftMomentDate = '', draftAttachment = '', draftConfirmRequest = '', draftPreview = '', draftLocation = '', draftRequest = '') {
    const changedDraft = this.primaryDraftRequest !== draftRequest || this.data.draftConfirmRequest !== draftConfirmRequest
    this.primaryDraftRequest = draftRequest
    if (changedDraft || this.data.canContinueDraft !== canContinueDraft || this.data.draftMomentDate !== draftMomentDate) {
      const draftEntryToken = this.data.draftEntryToken + Number(changedDraft)
      this.setData({ canContinueDraft, draftMomentDate, draftAttachment, draftConfirmRequest, draftPreview, draftLocation, draftEntryToken })
    } else {
      if (this.data.draftAttachment !== draftAttachment || this.data.draftPreview !== draftPreview) {
        this.setData({ draftAttachment, draftPreview })
      }
      if (this.data.draftLocation !== draftLocation) this.setData({ draftLocation })
    }
  },

  draftReadRevision: 0,

  async refreshDraftEntry({ revision, scope, session }: HomeRequest) {
    const readRevision = ++this.draftReadRevision
    const foreground = getAppInstance()?.foregroundRevision?.()
    const isCurrent = () => readRevision === this.draftReadRevision && !this.hidden && !this.unloaded && !this.sessionTask &&
      revision === this.refreshRevision && foreground === getAppInstance()?.foregroundRevision?.() &&
      scope === this.accountScope && scope === getHomeScope() && session === this.readSession && !!session?.getCurrent()
    if (!isCurrent()) return
    let canContinue = false
    let date = ''
    let attachment = ''
    let preview = ''
    let location = ''
    let confirmRequest = ''
    let draftRequest = ''
    let additionalDrafts: typeof this.data.additionalDrafts = []
    let ordinaryDraftCount = 0
    try {
      const savingDraft = isComposeDraftSavePending?.()
      if (savingDraft) {
        this.updateDraftEntry(false)
        await waitForComposeDraftSave()
        if (!isCurrent()) return
      }
      const verified = getVerifiedReadySession?.()
      const canShowDraftMetadata = !this.data.sessionError && !!verified && verified === session?.getCurrent() &&
        foreground === getAppInstance()?.foregroundRevision?.()
      const { draft, owned } = readHomeComposeDraft?.() ?? { draft: readComposeDraft(), owned: false }
      if (canContinueNewDraft(draft)) {
        canContinue = true
        draftRequest = draft.requestId
        if (draft.pendingResult) confirmRequest = draft.requestId
        const parsed = new Date(`${draft.momentDate}T00:00:00Z`)
        if (draft.momentDate[0] !== '0' && Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === draft.momentDate) {
          date = draft.momentDate
        }
        if (canShowDraftMetadata) {
          attachment = draftAttachmentLabel(draft)
          if (owned) preview = draftContentPreview(draft)
        }
      }
      const primaryPlace = canShowDraftMetadata && owned && canContinueNewDraft(draft) ? draftPlace(draft) : undefined
      location = primaryPlace?.name ?? ''
      if (savingDraft) {
        // The saved primary draft can be resumed while another slot is still saving.
        this.draftForeground = foreground
        this.updateDraftEntry(canContinue, date, attachment, confirmRequest, preview, location, draftRequest)
        await waitForAdditionalComposeDraftSaves?.()
        if (!isCurrent() || foreground !== getAppInstance()?.foregroundRevision?.()) return
      }
      // The additional-draft reader already checks each record's owner against the verified session.
      const deferred: { index: number; check: () => Promise<HomeDraft | null> }[] = []
      let visibleOrdinary = Number(canContinue && !!draft && canPreviewDraft(draft) && !draft.missingMedia)
      const extras = (listAdditionalComposeDrafts?.(true) || []).filter(({ draft }) => canContinueNewDraft(draft, true))
        .map((row, index) => {
          const ordinary = canPreviewDraft(row.draft) && !row.draft.missingMedia
          if (ordinary && visibleOrdinary >= 2 && !this.data.draftsExpanded) {
            deferred.push({ index, check: row.checkAsync })
          } else {
            row.draft = row.check()
            if (canPreviewDraft(row.draft) && !row.draft.missingMedia) visibleOrdinary++
          }
          return { ...row, place: canShowDraftMetadata ? draftPlace(row.draft) : undefined }
        })
      const placeCounts = new Map<string, number>()
      for (const place of [primaryPlace, ...extras.map(row => row.place)]) {
        if (place) placeCounts.set(place.name, (placeCounts.get(place.name) || 0) + 1)
      }
      const locationLabel = (place: ReturnType<typeof draftPlace>) => {
        if (!place) return ''
        return place.address && (placeCounts.get(place.name) || 0) > 1 ? `${place.name} · ${place.address}` : place.name
      }
      location = locationLabel(primaryPlace)
      const renderExtras = () => {
        ordinaryDraftCount = Number(canContinue && !!draft && canPreviewDraft(draft) && !draft.missingMedia)
        additionalDrafts = extras.map(({ draftId, draft, place }) => ({ draftId, requestId: draft.requestId, date: draft.momentDate,
          attachment: draftAttachmentLabel(draft), location: locationLabel(place),
          preview: canShowDraftMetadata ? draftContentPreview(draft) : '', confirmRequest: draft.pendingResult ? draft.requestId : '',
          ordinaryIndex: canPreviewDraft(draft) && !draft.missingMedia ? ++ordinaryDraftCount : 0 }))
          .sort((a, b) => a.ordinaryIndex - b.ordinaryIndex)
        this.updateAdditionalDraftEntries(additionalDrafts, ordinaryDraftCount)
      }
      this.draftForeground = foreground
      this.updateDraftEntry(canContinue, date, attachment, confirmRequest, preview, location, draftRequest)
      renderExtras()
      for (let i = 0; i < deferred.length; i += 3) {
        await new Promise<void>(resolve => {
          if (wx.nextTick) wx.nextTick(resolve)
          else setTimeout(resolve, 0)
        })
        if (!isCurrent()) return
        const batch = deferred.slice(i, i + 3)
        const drafts = await Promise.all(batch.map(row => row.check()))
        if (!isCurrent()) return
        let changed = false
        drafts.forEach((draft, index) => {
          if (draft?.missingMedia) {
            extras[batch[index].index].draft = draft
            changed = true
          }
        })
        if (changed) renderExtras()
      }
      return
    } catch { /* Opening compose still lets that page handle draft recovery. */ }
    if (isCurrent()) {
      this.draftForeground = foreground
      this.updateDraftEntry(canContinue, date, attachment, confirmRequest, preview, location, draftRequest)
      this.updateAdditionalDraftEntries(additionalDrafts, ordinaryDraftCount)
    }
  },

  updateAdditionalDraftEntries(additionalDrafts: typeof this.data.additionalDrafts, ordinaryDraftCount: number) {
    if (ordinaryDraftCount !== this.data.ordinaryDraftCount || JSON.stringify(additionalDrafts) !== JSON.stringify(this.data.additionalDrafts)) {
      this.setData({ additionalDrafts, ordinaryDraftCount, ...(additionalDrafts.length <= (this.data.canContinueDraft ? 0 : 1) ? { draftsExpanded: false } : {}) })
    }
  },

  commitData(patch: Record<string, unknown>, callback?: () => void) {
    const d = this.data
    const ready = (patch.ready as boolean | undefined) ?? d.ready
    if (ready) {
      const nextAnn = Object.prototype.hasOwnProperty.call(patch, 'nextAnn') ? patch.nextAnn : d.nextAnn
      const annError = (patch.annError as boolean | undefined) ?? d.annError
      const annLoading = (patch.annLoading as boolean | undefined) ?? d.annLoading
      const hasRecent = (patch.hasRecent as boolean | undefined) ?? d.hasRecent
      const bound = (patch.bound as boolean | undefined) ?? d.bound
      const sessionError = (patch.sessionError as boolean | undefined) ?? d.sessionError
      if (!d.bentoTop && (nextAnn || annError || annLoading || hasRecent)) patch.bentoTop = true
      if (!d.bentoShortcuts && bound && !sessionError) patch.bentoShortcuts = true
    }
    this.setData(patch, callback)
  },

  updatePostcardAge(day: string) {
    const { postcard } = this.data
    if (!postcard) return
    const ageLabel = postcardAge(postcard.date, day)
    if (ageLabel !== postcard.ageLabel) this.setData({ postcard: { ...postcard, ageLabel } })
  },

  shownDay: '',
  pendingRoll: 0,
  dayPatch(day: string, startDate: string, bound: boolean, confirmed = true) {
    const d = this.data, days = daysBetween(startDate, day)
    const time = relationshipTime(startDate, day, days - 1)
    const advance = d.ready && d.days > 0 && d.startDate === startDate && this.accountScope === getHomeScope() &&
      (days === this.pendingRoll || days === d.days + 1 && daysBetween(this.shownDay, day) === 2)
    const roll = confirmed && advance
    this.pendingRoll = advance && !confirmed ? days : 0
    this.shownDay = day
    if (!roll && d.ready && d.bound === bound && d.startDate === startDate && d.days === days && d.relationshipTime === time) return {}
    return { ready: true, days, startDate, bound, roll, coverNotice: false, mastheadDate: startDate.replace(/-/g, '.'),
      relationshipMilestone: bound ? relationshipMilestone(startDate, days, day) : '',
      relationshipTime: time, relationshipTimeOpen: !!time && d.startDate === startDate && d.relationshipTimeOpen }
  },

  scheduleMidnightUpdate() {
    clearTimeout(this.midnightTimer)
    const now = new Date()
    const scheduledDay = todayKey(now)
    const untilMidnight = msUntilNextBusinessDay(now)
    const hourMs = 3600000
    const elapsedToday = 24 * hourMs - untilMidnight
    const greeting = homeGreeting(Math.floor(elapsedToday / hourMs), scheduledDay)
    if (greeting !== this.data.greeting) this.setData({ greeting })
    this.onThemeBoundary()
    const nextHour = [5, 6, 11, 14, 17, 18, 20, 22, 24].find(hour => hour * hourMs > elapsedToday) ?? 24
    this.midnightTimer = setTimeout(() => {
      const day = todayKey()
      if (day !== scheduledDay) {
        this.syncPickedTicket(day)
        this.updatePostcardAge(day)
        const { ready, startDate, bound } = this.data
        if (ready && startDate) this.commitData(this.dayPatch(day, startDate, bound))
        this.clearExpiredAnniversary(day)
        this.syncCapsuleReminder(day)
        if (!this.sessionTask) this.loadHomeRituals(this.currentHomeRequest())
        // A pending session refresh will load the summary once it has confirmed the scope.
        if (ready && !this.sessionTask && this.annRequest?.revision === this.refreshRevision &&
            this.annRequest.day !== day) {
          const request = this.currentHomeRequest()
          if (this.acceptHomeResult(request)) void this.refreshAnniversary(request)
        }
      }
      this.scheduleMidnightUpdate()
    }, nextHour * hourMs - elapsedToday)
  },

  invalidateRefresh() {
    this.refreshRevision++
    this.refreshTask = null
    this.sessionTask = null
    this.recentTask = null
    this.annTask = null
    if (this.data.postcardLoading || this.data.recentLoading || this.data.annLoading) {
      this.setData({ postcardLoading: false, recentLoading: false, annLoading: false })
    }
    this.finishPullRefresh()
  },

  onPullDownRefresh() {
    if (this.data.coverNotice) this.setData({ coverNotice: false })
    if (!this.data.plates.length) {
      this.frontKey = ''
      this.frontFailed = false
    }
    this.resetHomeAvatarRetries()
    if (!this.pullRefreshTask && this.refreshTask && this.homeCache) this.invalidateRefresh()
    const joinedRefresh = this.refreshTask
    const pending = this.refresh(true)
    if (this.pullRefreshTask === pending) return pending
    this.pullRefreshTask = pending
    if (joinedRefresh && !this.sessionTask) this.loadHomeRituals(this.currentHomeRequest(), true)
    return pending.finally(() => {
      if (this.pullRefreshTask === pending) this.finishPullRefresh()
    })
  },

  finishPullRefresh() {
    if (!this.pullRefreshTask) return
    this.pullRefreshTask = null
    wx.stopPullDownRefresh()
  },

  /** 用缓存会话即时计算在一起的天数，云端返回后再校准。 */
  renderOptimistic() {
    if (!this.accountScope) return
    const couple = getCouple()
    if (!couple) return
    this.renderRelationship(couple, this.data.sessionError, undefined, false)
  },

  ownsFront(id: number) {
    return !this.unloaded && this.frontId === id && this.frontKey === frontKey() &&
      (!this.readSession || !!this.readSession.getCurrent())
  },

  clearFrontFadeTimer() {
    clearTimeout(this.frontFadeTimer)
    this.frontFadeTimer = 0
  },

  settleFrontPlates(id: number) {
    const plate = this.data.plates.find(p => p.id === id)
    if (plate?.lit && this.data.plates.length > 1 && this.ownsFront(id)) {
      this.setData({ plates: [plate] })
    }
  },

  async paintFront(retry = false, avatarBatch?: HomeAvatarBatch) {
    const key = frontKey()
    if (!retry && key === this.frontKey) {
      if (avatarBatch?.pending.length) {
        void this.settleHomeAvatarBatch(avatarBatch, resolveCloudUrls(avatarBatch.pending), false)
      }
      return
    }
    const cover = getCouple()?.cover
    const style = key && buildCoverRenderStyle(cover, 'home', 434, 200, 'rpx')
    const id = ++this.frontId
    this.frontKey = key
    this.frontFailed = false
    this.resigned = retry
    this.clearFrontFadeTimer()
    const keep = this.data.plates.filter(p => p.lit && (!retry || p.id !== id - 1))
    if (!style) {
      if (avatarBatch?.pending.length) {
        void this.settleHomeAvatarBatch(avatarBatch, resolveCloudUrls(avatarBatch.pending), false)
      }
      return this.setData({ plates: [], coverNotice: false })
    }
    const mount = (url: string) => this.setData({ plates: [...keep, { id, url, style }], coverNotice: false })
    const cached = !retry && peekCoupleCoverUrl(cover)
    if (cached) {
      if (avatarBatch?.pending.length) {
        void this.settleHomeAvatarBatch(avatarBatch, resolveCloudUrls(avatarBatch.pending), false)
      }
      return mount(cached)
    }
    mount('')
    let url = ''
    if (!retry && avatarBatch?.pending.length) {
      const batch = resolveCloudUrls([...new Set([cover!.fileID, ...avatarBatch.pending])])
      void this.settleHomeAvatarBatch(avatarBatch, batch, false)
      const urls = await batch.catch((): Record<string, string> => ({}))
      url = urls[cover!.fileID] || ''
    } else {
      url = await resolveCoupleCoverUrl(cover, retry).catch(() => '')
    }
    if (!this.ownsFront(id)) return
    if (url) mount(url)
    else if (!retry) void this.paintFront(true)
    else {
      this.frontFailed = true
      this.setData({ plates: [] })
    }
  },

  onFront(e: WechatMiniprogram.BaseEvent) {
    const id = e.currentTarget.dataset.id
    const plate = this.data.plates.find(p => p.id === id)
    if (!plate?.url || !this.ownsFront(id)) return
    if (e.type === 'error') {
      if (!this.resigned) return this.paintFront(true)
      this.frontFailed = true
      this.clearFrontFadeTimer()
      invalidateFailedCover(getCouple()?.cover?.fileID || '', plate.url)
      this.setData({ plates: [], coverNotice: false })
    } else if (e.type === 'transitionend') {
      this.clearFrontFadeTimer()
      if (plate.lit && this.data.plates.length > 1) this.setData({ plates: [plate] })
    } else if (e.type === 'load' && !plate.lit) {
      this.clearFrontFadeTimer()
      this.setData({ plates: this.data.plates.map(p => p.id === id ? { ...p, lit: true } : p) })
      if (this.data.plates.length > 1) {
        this.frontFadeTimer = setTimeout(() => {
          this.frontFadeTimer = 0
          this.settleFrontPlates(id)
        }, 200)
      }
      this.offerCover()
    }
  },

  offerCover() {
    const id = this.frontId, s = getVerifiedReadySession?.(), c = s?.couple
    const visible = () => !this.hidden && this.data.bound && this.ownsFront(id) && s === this.readSession?.getCurrent() &&
      !this.sessionTask && !this.data.sessionError && !this.annTask && !this.data.annLoading && !this.data.annError &&
      this.annRequest?.revision === this.refreshRevision && this.annRequest.day === todayKey() &&
      !this.data.nextAnn?.isToday && !this.data.relationshipMilestone && this.data.plates.some(p => p.id === id && p.lit)
    if (!this.data.coverNotice && s && c && visible() && shouldShowPartnerCoverNotice(s, c)) {
      this.setData({ coverNotice: true }, () => {
        if (this.data.coverNotice && visible()) markPartnerCoverNoticeSeen(s, c)
      })
    }
  },

  renderRelationship(couple: NonNullable<ReturnType<typeof getCouple>>, sessionError: boolean,
    confirmedRole?: RecentVO['role'], allowAvatarSigning = true) {
    const startDate = typeof couple.startDate === 'string' ? couple.startDate : ''
    const bound = !!couple.memberB
    if (!bound) this.clearPartnerMemories()
    const day = todayKey()
    const current = this.data
    const patch: Record<string, string | number | boolean | HomePostcard> = { ...this.dayPatch(day, startDate, bound, !!confirmedRole) }
    const role = confirmedRole ?? getIdentity().role
    const me = role === 'B' && couple.memberB ? couple.memberB : couple.memberA
    const partner = role === 'B' && couple.memberB ? couple.memberA : couple.memberB
    const youName = getMemberName(couple, role, role)
    const themName = getMemberName(couple, role === 'A' ? 'B' : 'A', role)
    this.avatarSources = { youAvatar: me?.avatarUrl || '', themAvatar: partner?.avatarUrl || '' }
    const members = {
      youAvatar: this.cachedAvatar(this.avatarSources.youAvatar),
      themAvatar: this.cachedAvatar(this.avatarSources.themAvatar),
      youInitial: Array.from(me?.nickname?.trim() || '')[0] || '我',
      themInitial: Array.from(partner?.nickname?.trim() || '')[0] || 'TA',
      youName,
      themName,
    }
    for (const key of Object.keys(members) as (keyof typeof members)[]) {
      if (current[key] !== members[key]) patch[key] = members[key]
    }
    if (current.sessionError !== sessionError) {
      patch.sessionError = sessionError
      if (sessionError) Object.assign(patch, this.sessionLoadingPatch())
    }
    current.recent.forEach((item, index) => {
      const isMe = item.role === role
      const authorLabel = getMemberName(couple, item.role, role)
      if (item.isMe !== isMe) patch[`recent[${index}].isMe`] = isMe
      if (item.authorLabel !== authorLabel) patch[`recent[${index}].authorLabel`] = authorLabel
    })
    if (current.postcard) {
      const authorLabel = current.postcard.mine ? youName : themName
      if (current.postcard.authorLabel !== authorLabel) patch.postcard = { ...current.postcard, authorLabel }
    }
    if (Object.keys(patch).length) this.commitData(patch)
    if (patch.ready) this.syncBootTabBar()
    this.syncPickedTicket(day)
    const avatarBatch = allowAvatarSigning
      ? this.prepareHomeAvatarBatch(Object.values(this.avatarSources).filter(source => !this.cachedAvatar(source)))
      : undefined
    void this.paintFront(false, avatarBatch)
  },

  cachedAvatar(source: string) {
    const url = peekCachedUrl(source) || ''
    return this.avatarLinks.get(source)?.failed.includes(url) ? '' : url
  },

  resetHomeAvatarRetries(failedBefore = Infinity) {
    for (const link of this.avatarLinks.values()) {
      if (!link.retried || (link.failedAt ?? Infinity) >= failedBefore) continue
      link.retried = false
      link.replacement = undefined
      link.failed = []
    }
  },

  prepareHomeAvatarBatch(sources: string[], followUp = false): HomeAvatarBatch {
    const links = this.avatarLinks
    const scope = getHomeScope()
    const session = this.readSession
    const pending = [...new Set(sources)].filter(source => {
      if (!source.startsWith('cloud://')) return false
      const link = links.get(source) ?? { pending: false, failed: [] }
      if (link.pending || (link.retried && !followUp)) return false
      if (link.failed.length && link.failed.includes(peekCachedUrl(source) || '')) invalidateCachedUrl(source)
      link.pending = true
      links.set(source, link)
      return true
    })
    return { pending, links, scope, session }
  },

  settleHomeAvatarBatch({ pending, links, scope, session }: HomeAvatarBatch,
    urlsPromise: Promise<Record<string, string>>, followUp = false) {
    if (!pending.length) return
    void urlsPromise.then(urls => {
      if (this.unloaded || this.avatarLinks !== links || scope !== getHomeScope() ||
          (session && !session.getCurrent())) return
      const patch: Partial<Record<AvatarField, string>> = {}
      for (const field of ['youAvatar', 'themAvatar'] as const) {
        const source = this.avatarSources[field]
        const url = pending.includes(source) && urls[source]
        const link = links.get(source)
        if (!url || !link || link.failed.includes(url) || this.data[field] === url) continue
        if (link.failed.length) link.replacement = url
        patch[field] = url
      }
      if (Object.keys(patch).length) this.setData(patch)
    }).catch(() => {
      // Keep initials visible if the file cannot be signed.
    }).finally(() => {
      const retry: string[] = []
      for (const source of pending) {
        const link = links.get(source)
        if (!link) continue
        link.pending = false
        if (link.needsRetry) retry.push(source)
        link.needsRetry = false
      }
      if (!followUp && !this.unloaded && this.avatarLinks === links && scope === getHomeScope() &&
          (!session || session.getCurrent()) && retry.length) this.resolveHomeAvatars(retry, true)
    })
  },

  resolveHomeAvatars(sources: string[], followUp = false) {
    const batch = this.prepareHomeAvatarBatch(sources, followUp)
    if (!batch.pending.length) return
    this.settleHomeAvatarBatch(batch, resolveCloudUrls(batch.pending), followUp)
  },

  onHomeAvatarError(field: AvatarField, event: WechatMiniprogram.BaseEvent) {
    const url = this.data[field]
    const source = this.avatarSources[field]
    if (!source || !url || event.currentTarget.dataset.src !== url || this.unloaded ||
        (this.readSession && !this.readSession.getCurrent())) return
    const link = this.avatarLinks.get(source) ?? { pending: false, failed: [] }
    if (link.failed.includes(url)) return
    if (source.startsWith('cloud://')) invalidateCachedUrl(source)
    link.failed.push(url)
    link.failedAt = Date.now()
    if (link.pending) link.needsRetry = true
    if (link.replacement === url) link.retried = true
    this.avatarLinks.set(source, link)
    const patch: Partial<Record<AvatarField, string>> = {}
    for (const avatar of ['youAvatar', 'themAvatar'] as const) {
      if (this.avatarSources[avatar] === source && this.data[avatar] === url) patch[avatar] = ''
    }
    this.setData(patch)
    this.resolveHomeAvatars([source])
  },

  onYouAvatarError(event: WechatMiniprogram.BaseEvent) {
    this.onHomeAvatarError('youAvatar', event)
  },

  onThemAvatarError(event: WechatMiniprogram.BaseEvent) {
    this.onHomeAvatarError('themAvatar', event)
  },

  setHomeScope(scope: string, reset = false, sessionPending?: boolean) {
    this.reconcileHomeNavigation()
    if (scope === this.accountScope && !reset) return
    cancelCuratedSheet(this)
    this.primaryDraftRequest = ''
    if (this.accountScope) this.setData({
      ...emptyHomeContent, annEntryToken: ++this.annTokenSequence,
      ...(this.data.canContinueDraft ? { canContinueDraft: false, draftMomentDate: '', draftAttachment: '', draftPreview: '', draftLocation: '', draftConfirmRequest: '', draftEntryToken: this.data.draftEntryToken + 1 } : {}),
      ...(this.data.additionalDrafts.length ? { additionalDrafts: [], ordinaryDraftCount: 0, draftsExpanded: false } : {}),
      ...this.sessionLoadingPatch(sessionPending),
    })
    this.accountScope = scope
    this.pendingRoll = 0
    this.frontKey = ''
    this.frontFailed = false
    this.clearFrontFadeTimer()
    this.frontId++
    this.recentCapsuleDay = ''
    this.capsuleDue = []
    this.ritualRead = null
    this.deskRevision++
    clearTimeout(this.deskStampTimer)
    this.finishDeskStamp = null
    this.homeCache = null
    this.deletedRecentIds.clear()
    this.recentReturnId = ''
    this.failedRecentPreviews.clear()
    this.avatarSources = { youAvatar: '', themAvatar: '' }
    this.avatarLinks = new Map<string, AvatarLink>()
    this.partnerMemories = []
    this.lastSeenPartnerAt = undefined
    this.seenPartnerIds = new Set<string>()
    this.resetPostcardHistory()
    this.recentNativeReceipt = ''
    this.recentDeletionNeedsRead = false
    this.readSession = null
    this.recentTask = null
    this.annTask = null
    this.annRequest = null
  },

  reconcileHomeScope() {
    const scope = getHomeScope()
    if (scope !== this.accountScope || (this.readSession && !this.readSession.getCurrent())) {
      const sessionPending = !!this.sessionTask
      this.invalidateRefresh()
      this.setHomeScope(scope, true, sessionPending)
      this.commitData({ sessionError: false })
    }
  },

  acceptHomeResult({ revision, scope, session }: HomeRequest) {
    if (revision !== this.refreshRevision || scope !== this.accountScope) return false
    this.reconcileHomeScope()
    return revision === this.refreshRevision && (!session || !!session.getCurrent())
  },

  currentHomeRequest(): HomeRequest {
    return { revision: this.refreshRevision, scope: this.accountScope, session: this.readSession }
  },

  homeCacheKey() {
    const foreground = getAppInstance()?.foregroundRevision?.()
    if (foreground === undefined) return null
    const writes = getHomeWriteRevision()
    if (writes === undefined) return null
    return { day: todayKey(), foreground, writes }
  },

  canReuseHome() {
    if (!this.data.bound) return false
    const cache = this.homeCache
    const key = this.homeCacheKey()
    const now = Date.now()
    return !!(cache && key && now >= cache.at && now - cache.at < HOME_READ_TTL_MS &&
      cache.scope === this.accountScope && cache.scope === getHomeScope() && this.readSession?.getCurrent() &&
      isReadySessionFresh() && cache.day === key.day && cache.foreground === key.foreground &&
      cache.writes === key.writes && !this.data.sessionError && !this.data.recentError && !this.data.annError &&
      this.data.recent.every(item => item.coverState !== 'error' && (!item.coverSource || Boolean(item.cover))))
  },

  refresh(forceSession = false, revisiting = false) {
    if ((this.data.postcard || this.postcardHistory.length) && getHomeWriteRevision() !== this.postcardWriteRevision) {
      this.resetPostcardHistory()
      this.setData({ postcard: null, postcardLoading: false })
    }
    this.reconcileHomeScope()
    if (this.refreshTask) return this.refreshTask
    const revision = this.refreshRevision
    let waitingForSession = false
    const load = async () => {
      if (!forceSession && this.canReuseHome()) {
        const app = getAppInstance()
        await app.waitBoot()
        if (revision !== this.refreshRevision) return
        const invite = await app.resolvePendingInvite(false)
        if (revision !== this.refreshRevision) return
        if (invite === 'none' && this.canReuseHome()) {
          this.renderOptimistic()
          this.annRequest = { day: todayKey(), revision }
          this.offerCover()
          const request = this.currentHomeRequest()
          this.loadHomeRituals(request, !!this.pullRefreshTask)
          void this.refreshDraftEntry(request)
          return
        }
      }
      this.homeCache = null
      const key = this.homeCacheKey()
      const { nextAnn, annError, annLoading } = this.data
      waitingForSession = !!(nextAnn && !annError && !annLoading && this.annRequest?.day === todayKey())
      if (waitingForSession) this.commitData({ annLoading: true })
      const request = await this.refreshSession(forceSession || revisiting, () => true)
      if (!request || !this.acceptHomeResult(request) || (this.data.sessionError && !this.data.recentLoaded)) return
      this.loadHomeRituals(request, forceSession || !!this.pullRefreshTask)
      await Promise.all([this.refreshRecent(request), this.refreshAnniversary(request)])
      if (this.acceptHomeResult(request)) {
        this.syncWishProgress()
      }
      const current = this.homeCacheKey()
      if (key && current && key.day === current.day && key.foreground === current.foreground && key.writes === current.writes &&
          this.acceptHomeResult(request) && isReadySessionFresh() &&
          !this.recentDeletionNeedsRead && !this.recentTask &&
          !this.data.sessionError && !this.data.recentError && !this.data.annError) {
        this.homeCache = { ...key, scope: request.scope, at: Date.now() }
      }
    }
    const pending = load().finally(() => {
      if (this.refreshTask !== pending) return
      this.refreshTask = null
      if (waitingForSession && !this.annTask && this.data.annLoading) this.setData({ annLoading: false })
    })
    this.refreshTask = pending
    return pending
  },

  refreshSession(forceSession: boolean, willReadRecent: (request: HomeRequest) => boolean): Promise<HomeRequest | null> {
    if (this.sessionTask) return this.sessionTask
    this.clearDraftAttachment()
    this.renderOptimistic()
    let request: HomeRequest | null = null
    const pending = this.loadSessionSummary(this.refreshRevision, forceSession).then((result: HomeRequest | null) => {
      request = result
    }).finally(() => {
      if (this.sessionTask !== pending) return
      this.sessionTask = null
      const { sessionLoading, recentLoaded, recentError, sessionError } = this.data
      if (sessionLoading) {
        const handoff = request && !recentLoaded && !recentError && !sessionError && willReadRecent(request)
        this.setData({ sessionLoading: false, ...(handoff ? { recentLoading: true } : {}) })
      }
    }).then(() => {
      if (request) void this.refreshDraftEntry(request)
      return request
    })
    this.sessionTask = pending
    return pending
  },

  sessionLoadingPatch(sessionPending?: boolean) {
    const pending = sessionPending ?? !!this.sessionTask
    return pending && !this.data.sessionLoading ? { sessionLoading: true } : {}
  },

  async loadSessionSummary(revision: number, forceSession: boolean): Promise<HomeRequest | null> {
    // 健康的非空首页由 sessionTask 跟踪校验，模板仅在需要反馈时接收加载标志。
    const { ready, hasRecent, sessionLoading, sessionError, recentError, annError } = this.data
    if (!sessionLoading && (!ready || !hasRecent || sessionError || recentError || annError)) {
      this.setData({ sessionLoading: true })
    }
    try {
      const app = getAppInstance()
      const setupRevision = app?.setupNavigationRevision?.()
      await this.bootTask
      await app?.waitBoot()
      if (revision !== this.refreshRevision) return null
      const invite = await app?.resolvePendingInvite(forceSession)
      if (revision !== this.refreshRevision) return null
      if (invite === 'pending') {
        this.commitData({ sessionError: true, ...this.sessionLoadingPatch() })
        return null
      }
      this.setHomeScope(getHomeScope())
      let sessionFailed = false
      // App 的启动校验已确认且仍鲜活时，首屏可直接读取。
      const bootSession = !forceSession && isReadySessionFresh()
        ? getVerifiedReadySession() : null
      const session = bootSession ?? await syncSession(forceSession && invite !== 'resolved').catch(() => {
        sessionFailed = true
        return typeof getSession === 'function' ? getSession() : null
      })
      if (revision !== this.refreshRevision) return null
      const scope = getHomeScope()
      this.setHomeScope(scope, !!this.readSession && !this.readSession.getCurrent())
      if (session && !scope && !sessionFailed) {
        this.commitData({ ready: false, sessionError: false, ...this.sessionLoadingPatch() })
        this.syncBootTabBar()
        const result = await app.redirectToSetup(setupRevision)
        if (revision === this.refreshRevision && !this.data.sessionError && (result === 'failed' || result === 'stale')) {
          this.onEntryNavigationFailed()
        }
        return null
      }
      const couple = getCouple()
      if (!couple || (session && !scope)) {
        this.commitData({ ready: false, sessionError: true, ...this.sessionLoadingPatch() })
        this.syncBootTabBar()
        return null
      }
      this.readSession = scope ? captureCoupleWriteSession() : null
      this.renderRelationship(couple, sessionFailed, sessionFailed ? undefined : this.readSession?.role,
        !sessionFailed || this.data.recentLoaded)
      return this.currentHomeRequest()
    } catch {
      if (revision === this.refreshRevision) {
        this.setHomeScope(getHomeScope())
        this.commitData({ sessionError: true, ...this.sessionLoadingPatch() })
      }
      return null
    }
  },

  onEntryNavigationFailed() {
    if (!this.hidden) this.commitData({ sessionError: true, ...this.sessionLoadingPatch() })
  },

  onActivationReconnect() {
    // App.onShow advances the foreground revision before processing a launch invite.
    if (this.draftForeground !== getAppInstance()?.foregroundRevision?.()) this.clearDraftAttachment()
    return false
  },

  onSessionRecovered() {
    if ((this.data.draftAttachment || this.data.draftPreview || this.data.draftLocation || this.data.additionalDrafts.length) &&
        (getHomeScope() !== this.accountScope || !this.readSession?.getCurrent())) {
      this.clearDraftAttachment()
    }
    if (!this.hidden && !this.sessionTask && getSession?.()?.status === 'ready') {
      if (this.data.sessionError) void this.refresh()
      else if (this.frontFailed && !this.data.plates.length) {
        this.frontKey = ''
        this.frontFailed = false
        void this.paintFront()
      }
    }
  },

  onRetrySession() {
    this.reconcileHomeScope()
    this.resetHomeAvatarRetries()
    if (!this.data.ready) return this.refresh(true)
    const previous = this.currentHomeRequest()
    const previousRefresh = this.sessionTask ? null : this.refreshTask
    const willReadRecent = (request: HomeRequest) => request.scope !== previous.scope || !previous.session?.getCurrent() ||
      (!this.data.recentLoaded && !this.recentTask && !this.data.recentError)
    return this.refreshSession(true, willReadRecent).then(async (request: HomeRequest | null) => {
      if (!request || !this.acceptHomeResult(request) || (this.data.sessionError && !this.data.recentLoaded)) return
      if (!willReadRecent(request)) {
        if (this.annRequest?.day !== todayKey()) await this.refreshAnniversary(request)
        else this.offerCover()
        return
      }
      if (previousRefresh && this.refreshTask === previousRefresh) {
        this.refreshTask = null
        this.finishPullRefresh()
      }
      await Promise.all([this.refreshRecent(request), this.refreshAnniversary(request)])
    })
  },

  clearExpiredAnniversary(day: string) {
    const { nextAnn, annError, annLoading } = this.data
    if (this.annRequest && this.annRequest.day !== day && (nextAnn || annError || annLoading)) {
      this.commitData({ nextAnn: null, annEntryToken: ++this.annTokenSequence, annError: false, annLoading: false })
    }
  },

  refreshAnniversary(request: HomeRequest) {
    const day = todayKey()
    if (this.annTask && this.annRequest?.day === day) return this.annTask
    this.clearExpiredAnniversary(day)
    this.annRequest = { day, revision: request.revision }
    if (!this.data.annLoading) this.commitData({ annLoading: true })
    // The service can still merge with a previous day's read after a page hide or a failed fresh read.
    const reads: Set<AnniversaryRead> = this.annReadsInFlight
    const fresh = Array.from(reads).some(read => read.scope === request.scope && read.day !== day)
    const read = { day, scope: request.scope }
    reads.add(read)
    const pending = this.loadNextAnniversary(request, day, fresh).finally(() => {
      reads.delete(read)
      if (this.annTask !== pending) return
      this.annTask = null
      this.setData({ annLoading: false })
      this.offerCover()
    })
    this.annTask = pending
    return pending
  },

  async loadNextAnniversary(request: HomeRequest, day: string, fresh: boolean) {
    try {
      const nextAnn = await getNextAnniversary({ fresh })
      if (day !== todayKey() || !this.acceptHomeResult(request)) return
      const current = this.data.nextAnn
      const id = typeof nextAnn?.id === 'string' && nextAnn.id.trim() ? nextAnn.id : ''
      // The server counts from the Beijing business date, including for yearly anniversaries.
      const occurrence = new Date(Date.parse(`${day}T00:00:00Z`) + (nextAnn?.daysLeft ?? NaN) * 86400000)
      const occurrenceDate = Number.isFinite(occurrence.getTime()) ? occurrence.toISOString().slice(0, 10) : ''
      const isToday = !!nextAnn && (occurrenceDate === day || nextAnn.label === '今天' || !!nextAnn.label?.includes('就是今天'))
      const label = nextAnn?.daysLeft === 1 ? '就是明天' : nextAnn?.label
      // A future one-off anniversary has the same date as its occurrence.
      const anniversaryYear = nextAnn?.date && occurrenceDate
        ? Math.max(0, Number(occurrenceDate.slice(0, 4)) - Number(nextAnn.date.slice(0, 4))) : 0
      if (nextAnn ? !current || current.id !== id || current.title !== nextAnn.title ||
          current.label !== label || current.occurrenceDate !== occurrenceDate || current.isToday !== isToday ||
          current.anniversaryYear !== anniversaryYear : current) {
        this.commitData({
          nextAnn: nextAnn ? { id, title: nextAnn.title, label: label ?? '', occurrenceDate, isToday, anniversaryYear } : null,
          annEntryToken: ++this.annTokenSequence,
          annError: false,
        })
      } else if (this.data.annError) {
        this.commitData({ annError: false })
      }
    } catch {
      if (day === todayKey() && this.acceptHomeResult(request)) {
        this.commitData({ annError: true, annRetryToken: ++this.annTokenSequence, ...this.sessionLoadingPatch() })
      }
    }
  },

  refreshRecent(request: HomeRequest) {
    if (this.recentTask) return this.recentTask
    this.recentDeletionNeedsRead = false
    if (!this.data.recentLoading) this.setData({ recentLoading: true })
    const pending = this.loadRecent(request).finally(() => {
      if (this.recentTask !== pending) return
      this.recentTask = null
      this.setData({ recentLoading: false })
    })
    this.recentTask = pending
    return pending
  },

  partnerWatermarkKey() {
    return `OURS_HOME_PARTNER_SEEN_V1:${this.accountScope}`
  },

  partnerSeenIdsKey() {
    return `OURS_HOME_PARTNER_SEEN_IDS_V1:${this.accountScope}`
  },

  clearPartnerMemories() {
    this.partnerMemories = []
    if (this.data.partnerNote) this.setData({ partnerNote: null })
  },

  rememberPartnerMemories(moments: RecentMomentPreview[], request: HomeRequest) {
    const session = request.session?.getCurrent()
    if (!request.scope || !session?.couple?.memberB) {
      this.clearPartnerMemories()
      return
    }
    this.partnerMemories = moments
      .filter(item => item.authorRole !== session.role && Number.isFinite(item.createdAt) && item.createdAt > 0)
      .map(item => ({ id: item.id, at: item.createdAt, snippet: partnerSnippet(item) }))
      .sort((a, b) => b.at - a.at)
    if (this.lastSeenPartnerAt === undefined) {
      let stored: unknown
      try { stored = wx.getStorageSync(this.partnerWatermarkKey()) } catch { /* local storage unavailable */ }
      try {
        const ids = wx.getStorageSync(this.partnerSeenIdsKey())
        if (Array.isArray(ids)) this.seenPartnerIds = new Set(ids.filter(id => typeof id === 'string' && id).slice(-50))
      } catch { /* local storage unavailable */ }
      if (typeof stored === 'number' && Number.isFinite(stored) && stored >= 0) this.lastSeenPartnerAt = stored
      else this.advancePartnerWatermark(this.partnerMemories[0]?.at ?? 0)
    }
    this.updatePartnerNote()
  },

  advancePartnerWatermark(at: number) {
    if (this.lastSeenPartnerAt !== undefined && at <= this.lastSeenPartnerAt) return
    this.lastSeenPartnerAt = at
    try { wx.setStorageSync(this.partnerWatermarkKey(), at) } catch { /* retain the in-page watermark */ }
    this.seenPartnerIds.clear()
    try { wx.removeStorageSync(this.partnerSeenIdsKey()) } catch { /* retain the in-page state */ }
  },

  updatePartnerNote() {
    const unread = this.partnerMemories.filter((item: PartnerMemory) => item.at > (this.lastSeenPartnerAt ?? 0) &&
      !this.seenPartnerIds.has(item.id) && !this.deletedRecentIds.has(item.id))
    const [latest] = unread
    const current = this.data.partnerNote
    if (latest ? !current || latest.id !== current.id || latest.at !== current.at || latest.snippet !== current.snippet || unread.length !== current.count : current) {
      this.setData({ partnerNote: latest ? { ...latest, count: unread.length } : null })
    }
  },

  markPartnerMemorySeen(id: string) {
    if (!this.accountScope || this.accountScope !== getHomeScope() || !this.readSession?.getCurrent()) return
    const memory = this.partnerMemories.find((item: PartnerMemory) => item.id === id)
    if (!memory || memory.at <= (this.lastSeenPartnerAt ?? 0) || this.seenPartnerIds.has(id)) return
    const ids = [...this.seenPartnerIds, id].slice(-50)
    this.seenPartnerIds = new Set(ids)
    try { wx.setStorageSync(this.partnerSeenIdsKey(), ids) } catch { /* retain the in-page IDs */ }
    this.updatePartnerNote()
    if (!this.data.partnerNote && this.partnerMemories.length > 0) {
      this.advancePartnerWatermark(this.partnerMemories[0].at)
    }
  },

  onTapPartnerNote(event: WechatMiniprogram.BaseEvent) {
    const note = this.data.partnerNote
    if (this.hidden || this.unloaded || this.navigation || !note || event.currentTarget.dataset.id !== note.id ||
        !this.readSession?.getCurrent()) return
    this.openRecentMoment(note.id, true, false, note.count > 1 ? 'partner' : undefined)
  },

  onDismissPartnerNote(event: WechatMiniprogram.BaseEvent) {
    const note = this.data.partnerNote
    if (this.hidden || this.unloaded || !note || event.currentTarget.dataset.id !== note.id ||
        !this.accountScope || this.accountScope !== getHomeScope() || !this.readSession?.getCurrent()) return
    this.advancePartnerWatermark(this.partnerMemories[0]?.at ?? note.at)
    this.updatePartnerNote()
  },

  async loadRecent(request: HomeRequest) {
    try {
      const { items: moments, order } = await listHomeRecentMoments(5)
      if (!this.acceptHomeResult(request)) return
      this.rememberPartnerMemories(moments, request)
      const myRole = getIdentity().role
      const couple = getCouple()
      const renderRevision = ++this.recentRenderRevision
      const day = todayKey()
      const previous = new Map(this.data.recent.map(item => [item.id, item]))
      const pendingCovers: { source: string; token: number; retainedCover: string }[] = []
      const recent: RecentVO[] = moments.filter(m => !this.deletedRecentIds.has(m.id)).map(item => {
        const m = item.capsuleLocked ? { ...item, content: '', coverSource: '', coverFileID: undefined, coverOriginalSource: undefined,
          locationName: '', locationKey: '', tag: undefined, mood: undefined, imageCount: 0, livePhotoCount: 0, hasVideo: false, hasVoice: false } : item
        const date = momentDateOf(m)
        const { dow } = formatSlate(momentDisplayAt(m))
        const dateLabel = date === UNKNOWN_MOMENT_DATE || !dow ? '日期未知' : `${date.replace(/-/g, '.')} · ${dow}`
        const calendarDate = new Date(`${date}T00:00:00Z`)
        const canOpenDay = date >= '1000-01-01' && Number.isFinite(calendarDate.getTime()) && calendarDate.toISOString().slice(0, 10) === date
        const tags: string[] = []
        if (m.imageCount) tags.push(`${m.imageCount}图`)
        if (m.livePhotoCount) tags.push(`${m.livePhotoCount}实况`)
        if (m.hasVideo) tags.push('视频')
        if (m.hasVoice) tags.push('语音')
        const { coverSource, coverFileID, coverOriginalSource, tag } = m
        const topicLabel = tag && tagLabel(tag)
        const old = previous.get(m.id)
        const sameCover = old && (old.coverFileID || old.coverSource) === (coverFileID || coverSource) &&
          old.coverOriginalSource === coverOriginalSource
        const retainedCover = sameCover ? old.cover : ''
        const coverUsingOriginal = sameCover ? old.coverUsingOriginal : false
        // 图片加载失败后，即使列表还带旧签名，也用文件 ID 查找或续签。
        const useFileID = old?.coverSource === coverSource && old.coverFileID === coverFileID &&
          (old.cover ? old.cover !== coverSource : !!old.coverState)
        const source = (coverUsingOriginal && coverOriginalSource) || (useFileID && coverFileID) || coverSource
        const cachedCover = source?.startsWith('cloud://') ? peekCachedUrl(source) : source
        const keepCover = retainedCover && (old?.coverState === '' || coverUsingOriginal)
        const cover = keepCover ? retainedCover : cachedCover || retainedCover
        const unchangedCover = !!retainedCover && retainedCover === cover
        const coverToken = sameCover && (unchangedCover || (!coverSource && !old.coverState))
          ? old.coverToken : ++this.coverSequence
        if (source?.startsWith('cloud://') && !cachedCover && !keepCover) {
          pendingCovers.push({ source, token: coverToken, retainedCover })
        }
        return {
          id: m.id,
          entryToken: old?.entryToken ?? ++this.recentEntrySequence,
          cover,
          coverSource,
          coverFileID,
          coverOriginalSource,
          coverUsingOriginal,
          coverToken,
          coverState: sameCover && unchangedCover ? old.coverState : coverSource ? 'loading' : '',
          aspectClass: sameCover && unchangedCover ? old.aspectClass : '',
          ...(m.imageCount > 0 ? { photoAlbum: true } : {}),
          mediaTag: tags.join('·'),
          photoBadge: m.livePhotoCount ? `${m.livePhotoCount}实况` : m.imageCount > 1 ? `${m.imageCount}图` : '',
          caption: m.content,
          ...(m.capsuleLocked ? { capsuleLocked: true, capsuleDaysLeft: capsuleDaysLeft(day, m.unlockDate, m.capsuleDaysLeft) } : {}),
          ...(m.mood ? { moodLabel: postcardMoodLabels[m.mood] } : {}),
          ...(tag && topicLabel ? { tag, tagLabel: topicLabel } : {}),
          locationName: typeof m.locationName === 'string' ? m.locationName.trim() : '',
          locationKey: preciseRecentPlaceKey(m.locationKey),
          hasVideo: m.hasVideo,
          hasVoice: m.hasVoice,
          dateLabel,
          date,
          canOpenDay,
          isBackfill: m.homeBackfill === true,
          role: m.authorRole,
          isMe: m.authorRole === myRole,
          authorLabel: getMemberName(couple, m.authorRole, myRole),
        }
      })
      const current = this.data
      if (this.failedRecentPreviews.size) {
        for (const id of this.failedRecentPreviews.keys()) {
          const row = recent.find(item => item.id === id)
          if (!row || !row.photoAlbum || row.coverToken !== previous.get(id)?.coverToken) this.failedRecentPreviews.delete(id)
        }
      }
      const activePhoto = current.recentPhoto
      if (activePhoto && !recent.some(item => matchesRecentPhoto(item, activePhoto))) this.setRecentPhoto(null)
      const scrollPatch = this.recentReturnPatch(recent)
      if (!current.navigating) this.recentReturnId = ''
      if (this.postcardHistory.length && (!recent.length || this.postcardHistory.some((card: HomePostcard) => {
        const row = recent.find(item => item.id === card.id)
        return row ? row.capsuleLocked || row.date !== card.date : previous.has(card.id)
      }))) {
        this.resetPostcardHistory()
        this.setData({ postcard: null })
        if (this.data.postcardExport) this.onClosePostcardExport()
      }
      this.recentCapsuleDay = day
      if (!sameRecentRows(current.recent, recent)) {
        this.commitData({ ...recentCardsPatch(recent), ...scrollPatch,
          recentLoaded: true, recentOrder: order, recentError: '' })
      } else if (!current.recentLoaded || current.recentError || current.recentOrder !== order) {
        this.commitData({ recentLoaded: true, recentOrder: order, recentError: '' })
      }
      if (pendingCovers.length) {
        void this.loadRecentCovers(pendingCovers, renderRevision, request)
      }
    } catch (err) {
      if (!this.acceptHomeResult(request)) return
      const msg = err instanceof Error ? err.message : '加载失败'
      wx.showToast({ title: msg, icon: 'none' })
      this.setData({ recentError: msg, recentRetryToken: ++this.recentRetrySequence })
    }
  },

  async loadRecentCovers(pending: { source: string; token: number; retainedCover: string }[], renderRevision: number, request: HomeRequest) {
    const sources = [...new Set(pending.map(item => item.source))]
    const urls = await resolveCloudUrls(sources).catch((): Record<string, string> => ({}))
    const patch: Record<string, string | number | boolean> = {}
    const fallbacks: { source: string; token: number; retainedCover: string }[] = []
    for (const { source, token, retainedCover } of pending) {
      const fallback = this.applyRecentCover(source, urls[source] || '', token, renderRevision, request, patch, retainedCover)
      if (fallback) fallbacks.push(fallback)
    }
    if (Object.keys(patch).length) this.setData(patch)
    if (fallbacks.length) await this.loadRecentCovers(fallbacks, renderRevision, request)
  },

  async loadRecentCover(source: string, token: number, renderRevision: number, request: HomeRequest) {
    const cover = await toDisplayUrl(source).catch(() => '')
    const patch: Record<string, string | number | boolean> = {}
    const fallback = this.applyRecentCover(source, cover, token, renderRevision, request, patch)
    if (Object.keys(patch).length) this.setData(patch)
    if (fallback) await this.loadRecentCovers([fallback], renderRevision, request)
  },

  applyRecentCover(source: string, cover: string, token: number, renderRevision: number, request: HomeRequest,
    patch: Record<string, string | number | boolean>, retainedCover = '') {
    // A refresh can be superseded while these cards remain on screen after a failed list read.
    if (this.unloaded || request.scope !== this.accountScope || renderRevision !== this.recentRenderRevision) return
    this.reconcileHomeScope()
    if (request.scope !== this.accountScope || (request.session && !request.session.getCurrent())) return
    const index = this.data.recent.findIndex(item => item.coverToken === token)
    if (index < 0) return
    const item = this.data.recent[index]
    // The retained image can finish loading while its replacement URL is pending.
    if (item.cover && item.coverState === '') return
    const field = `recent[${index}]`
    if (cover && cover === retainedCover && item.coverState === 'error') {
      invalidateFailedCover(source, cover)
      return
    }
    if (cover && cover !== item.cover) {
      patch[`${field}.cover`] = cover
      patch[`${field}.coverToken`] = ++this.coverSequence
      patch[`${field}.coverState`] = 'loading'
    } else if (!cover && !item.cover && item.coverState === 'loading') {
      if (!item.coverUsingOriginal && item.coverOriginalSource) {
        const nextToken = ++this.coverSequence
        patch[`${field}.cover`] = ''
        patch[`${field}.coverToken`] = nextToken
        patch[`${field}.coverState`] = 'loading'
        patch[`${field}.coverUsingOriginal`] = true
        return { source: item.coverOriginalSource, token: nextToken, retainedCover: '' }
      }
      patch[`${field}.coverState`] = 'error'
    }
  },

  loadOriginalRecentCover(index: number, source: string, renderRevision: number, request: HomeRequest): Promise<void> {
    const token = ++this.coverSequence
    const field = `recent[${index}]`
    this.setData({
      [`${field}.cover`]: '',
      [`${field}.coverToken`]: token,
      [`${field}.coverState`]: 'loading',
      [`${field}.coverUsingOriginal`]: true,
    })
    return this.loadRecentCover(source, token, renderRevision, request)
  },

  onRecentCoverLoad(e: WechatMiniprogram.CustomEvent<{ width?: number; height?: number }>) {
    if (this.unloaded || !this.acceptHomeResult(this.currentHomeRequest())) return
    const token = Number(e.currentTarget.dataset.token)
    const index = this.data.recent.findIndex(item => item.coverToken === token)
    const item = this.data.recent[index]
    if (!item?.cover || item.coverState !== 'loading') return
    const { width = 0, height = 0 } = e.detail ?? {}
    let aspectClass: RecentVO['aspectClass'] = ''
    if (Number.isFinite(width) && Number.isFinite(height) && width > 0 && height > 0) {
      const ratio = height / width
      aspectClass = ratio > 1.15 ? 'portrait' : ratio < 0.88 ? 'landscape' : 'square'
    }
    this.setData({ [`recent[${index}].coverState`]: '', [`recent[${index}].aspectClass`]: aspectClass })
  },

  onRecentCoverError(e: WechatMiniprogram.BaseEvent) {
    const request = this.currentHomeRequest()
    if (this.unloaded || !this.acceptHomeResult(request)) return
    const token = Number(e.currentTarget.dataset.token)
    const index = this.data.recent.findIndex(item => item.coverToken === token)
    const item = this.data.recent[index]
    if (!item?.cover) return
    const photo = this.data.recentPhoto
    if (photo && matchesRecentPhoto(item, photo) && !this.hidden) this.setRecentPhoto(null)
    const source = (item.coverUsingOriginal && item.coverOriginalSource) || item.coverFileID || item.coverSource
    invalidateFailedCover(source, item.cover)
    if (!item.coverUsingOriginal && item.coverOriginalSource) {
      return this.loadOriginalRecentCover(index, item.coverOriginalSource, this.recentRenderRevision, request)
    }
    const field = `recent[${index}]`
    // A refresh may still be resolving a replacement for this image.
    this.setData({ [`${field}.cover`]: '', [`${field}.coverState`]: 'error' })
  },

  onRetryRecentCover(e: WechatMiniprogram.BaseEvent) {
    const request = this.currentHomeRequest()
    const { token, revision } = e.currentTarget.dataset
    if (this.hidden || this.unloaded || Number(revision) !== this.data.coverRetryRevision || !this.acceptHomeResult(request)) return
    const index = this.data.recent.findIndex(item => item.coverToken === Number(token))
    const item = this.data.recent[index]
    if (!item || item.coverState !== 'error') return
    const retryToken = ++this.coverSequence
    this.setData({ [`recent[${index}].coverToken`]: retryToken, [`recent[${index}].coverState`]: 'loading' })
    const source = (item.coverUsingOriginal && item.coverOriginalSource) || item.coverFileID || item.coverSource
    return this.loadRecentCover(source, retryToken, this.recentRenderRevision, request)
  },

  rememberRecentReturn(id: string) {
    this.recentReturnId = id
    if (this.data.recentScrollTarget) this.setData({ recentScrollTarget: '' })
  },

  recentReturnPatch(recent: RecentVO[]) {
    if (!this.recentReturnId) return {
      ...(this.data.recentScrollTarget && { recentScrollTarget: '' }),
      ...(this.data.recentPosition > recent.length && { recentPosition: Math.max(1, recent.length) }),
    }
    const previousIndex = this.data.recent.findIndex(item => item.id === this.recentReturnId)
    const index = recent.findIndex(item => item.id === this.recentReturnId)
    if (index === previousIndex && index >= 0) return {}
    // If the opened card is gone, keep the nearest slot in the new list.
    const target = index >= 0 ? index : Math.max(0, Math.min(previousIndex, recent.length - 1))
    this.recentReturnId = recent[target]?.id ?? ''
    return { recentPosition: target + 1, recentScrollTarget: recent.length < 2 ? '' : target === 0 ? 'home-recent-first' : `home-recent-card-${target}` }
  },

  onRecentTouchMove() {
    if (this.hidden || this.unloaded) return
    this.recentReturnId = ''
    if (this.data.recentScroll === 'returning') {
      this.setData({ recentScroll: 'away', recentScrollTarget: '' })
    } else if (this.data.recentScrollTarget) {
      this.setData({ recentScrollTarget: '' })
    }
  },

  onRecentScroll(e: WechatMiniprogram.CustomEvent<{ scrollLeft: number; scrollWidth?: number }>) {
    const count = this.data.recent.length
    if (this.hidden || this.unloaded || count < 2) return
    const { scrollLeft, scrollWidth } = e.detail
    const current = this.data.recentScroll
    const next = scrollLeft <= 8 ? 'start' : current === 'returning' ? current : 'away'
    // 等宽卡片，按轨道总宽估算主卡，避免逐帧查节点或向视图层发送滚动坐标。
    const position = next === 'start' ? 1 : scrollWidth && scrollWidth > 0
      ? Math.min(count, 1 + Math.round(scrollLeft * count / scrollWidth)) : this.data.recentPosition
    if (next !== current || position !== this.data.recentPosition) {
      this.setData({ recentScroll: next, recentPosition: position })
    }
  },

  onPageScroll({ scrollTop }: WechatMiniprogram.Page.IPageScrollOption) {
    this.pageScrollTop = scrollTop
  },

  onRetapCurrentTab() {
    if (this.hidden || this.unloaded || this.data.navigating || this.data.deskOpen || this.data.postcardExport) return
    if (this.pageScrollTop > 0) wx.pageScrollTo({ scrollTop: 0, duration: 240 })
    this.onReturnToNewestRecent()
  },

  onReturnToNewestRecent() {
    if (this.hidden || this.unloaded || this.data.navigating || this.data.recentScroll !== 'away') return
    this.recentReturnId = ''
    this.setData({ recentScroll: 'returning', recentScrollTarget: '' })
  },

  onRetryRecent(e?: WechatMiniprogram.BaseEvent) {
    if (this.hidden || this.unloaded) return
    this.reconcileHomeScope()
    if (e && (!this.data.recentError || this.data.recentLoading || this.data.navigating ||
      Number(e.currentTarget.dataset.token) !== this.data.recentRetryToken)) return
    if (this.sessionTask && this.refreshTask) return this.refreshTask
    if (!this.data.ready || !this.data.recentError) return this.refresh(true)
    return this.refreshRecent(this.currentHomeRequest())
  },

  setRecentPhoto(photo: RecentPhoto | null) {
    this.setData({ recentPhoto: photo, recentPhotoRevision: this.data.recentPhotoRevision + 1 })
  },

  clearHomeNavigation(navigation?: HomeNavigation) {
    if (navigation && this.navigation !== navigation) return false
    this.navigation?.stopWaiting?.()
    this.navigation = null
    if (!this.hidden && this.data.navigating) {
      this.setData(this.data.openingAnniversary ? { navigating: false, openingAnniversary: false } : { navigating: false })
    }
    return true
  },

  reconcileHomeNavigation() {
    const navigation = this.navigation
    if (!navigation || navigation.isCurrent()) return
    navigation.cancel?.({ discardStale: true })
    this.clearHomeNavigation(navigation)
  },

  prepareHomeNavigation(): HomeNavigation | null {
    if (this.hidden) return null
    this.reconcileHomeNavigation()
    if (this.navigation) return null
    const session = getHomeScope() ? captureCoupleWriteSession() : null
    return { isCurrent: () => session ? Boolean(session.getCurrent()) : !getHomeScope() }
  },

  lockHomeNavigation(navigation: HomeNavigation, state: { openingAnniversary?: boolean } = {}) {
    this.navigation = navigation
    this.setData({ navigating: true, ...state })
  },

  failHomeNavigation(navigation: HomeNavigation, message: string) {
    if (this.clearHomeNavigation(navigation) && !this.hidden && navigation.isCurrent()) {
      wx.showToast({ title: message, icon: 'none' })
    }
  },

  async applyRecentDeletion(id: string, navigation: HomeNavigation) {
    if (typeof id !== 'string' || !id || this.unloaded || !navigation.isCurrent() || this.deletedRecentIds.has(id)) return
    this.deletedRecentIds.add(id)
    const capsuleDeleted = this.data.nextLockedCapsule?.id === id || this.capsuleDue.some((item: CapsuleReminder) => item.id === id) ||
      this.data.recent.some(item => item.id === id && item.capsuleLocked)
    if (capsuleDeleted) {
      this.ritualRead = null
      this.capsuleDue = this.capsuleDue.filter((item: CapsuleReminder) => item.id !== id)
      if (this.data.nextLockedCapsule?.id === id) this.setData({ nextLockedCapsule: null })
      this.syncCapsuleReminder(todayKey())
    }
    this.updatePartnerNote()
    if (this.postcardHistory.some((card: HomePostcard) => card.id === id) || this.data.postcard?.id === id) {
      this.resetPostcardHistory()
      this.setData({ postcard: null })
    }
    if (this.data.postcardExport?.id === id) this.onClosePostcardExport()
    this.failedRecentPreviews.delete(id)
    if (this.data.recentPhoto?.id === id) this.setRecentPhoto(null)
    this.homeCache = null
    this.recentDeletionNeedsRead = true
    const recent = this.data.recent.filter(item => item.id !== id)
    if (recent.length !== this.data.recent.length) {
      const scrollPatch = this.recentReturnPatch(recent)
      this.commitData({ ...recentCardsPatch(recent), ...scrollPatch })
    }

    // Hidden pages leave the read to onShow. A visible return read may predate confirmation.
    if (this.hidden) return
    await (this.recentTask || this.sessionTask)
    if (this.hidden || !navigation.isCurrent() || !this.recentDeletionNeedsRead) return
    const request = this.currentHomeRequest()
    if (this.acceptHomeResult(request)) {
      if (capsuleDeleted) this.loadHomeRituals(request)
      await this.refreshRecent(request)
    }
  },

  openPage(url: string, failure: string, options: { momentId?: string; anniversary?: boolean; restoreRecent?: boolean; haptic?: boolean } = {}) {
    const { momentId, anniversary = false, restoreRecent = false, haptic = false } = options
    const navigation = this.prepareHomeNavigation()
    if (!navigation) return
    this.lockHomeNavigation(navigation, anniversary ? { openingAnniversary: true } : undefined)
    if (haptic) tapLight()
    let acknowledged = false
    const fail = () => {
      if (!acknowledged) this.failHomeNavigation(navigation, failure)
    }
    const succeed = () => {
      if (acknowledged || this.navigation !== navigation) return
      acknowledged = true
      if (navigation.isCurrent()) {
        if (restoreRecent && momentId) this.rememberRecentReturn(momentId)
        if (momentId) this.markPartnerMemorySeen(momentId)
      }
      navigation.stopWaiting?.()
    }
    if (anniversary) {
      const timer = setTimeout(fail, ANN_NAVIGATION_TIMEOUT_MS)
      navigation.stopWaiting = () => clearTimeout(timer)
    }
    try {
      wx.navigateTo({
        url,
        ...(momentId ? { events: {
          momentDeleted: (id: string) => { void this.applyRecentDeletion(id, navigation) },
        } } : {}),
        success: succeed,
        fail,
        complete: result => {
          if (acknowledged) return
          if (result?.errMsg === 'navigateTo:ok') succeed()
          else if (result?.errMsg || momentId || anniversary) fail()
          else this.clearHomeNavigation(navigation)
        },
      })
    } catch {
      fail()
    }
  },

  onTapMoments() {
    this.openHomeMoments()
  },

  onTapRecentDay(e: WechatMiniprogram.BaseEvent) {
    const { id, token, date } = e.currentTarget.dataset
    if (this.hidden || this.unloaded || !this.acceptHomeResult(this.currentHomeRequest())) return
    const item = this.data.recent.find(row => row.id === id && row.entryToken === Number(token))
    if (!item?.canOpenDay || item.date !== date || this.deletedRecentIds.has(item.id)) return
    const url = `/pages/moment-detail/moment-detail?id=${encodeURIComponent(item.id)}&homeSameDay=${encodeURIComponent(item.date)}`
    this.openPage(url, '未能打开同日回忆，请重试', { momentId: item.id, restoreRecent: true })
  },

  onTapRecentPlace(e: WechatMiniprogram.BaseEvent) {
    const { id, token, locationKey } = e.currentTarget.dataset
    if (this.hidden || this.unloaded || !this.acceptHomeResult(this.currentHomeRequest())) return
    const item = this.data.recent.find(row => row.id === id && row.entryToken === Number(token))
    if (!item?.locationName || !item.locationKey || item.locationKey !== locationKey || this.deletedRecentIds.has(item.id)) return
    this.openHomeMoments({ locationKey: item.locationKey, label: item.locationName })
  },

  onTapRecentTopic(e: WechatMiniprogram.BaseEvent) {
    const { id, token, tag } = e.currentTarget.dataset
    if (this.hidden || this.unloaded || !this.acceptHomeResult(this.currentHomeRequest())) return
    const item = this.data.recent.find(row => row.id === id && row.entryToken === Number(token))
    if (!item?.tag || item.tag !== tag || this.deletedRecentIds.has(item.id)) return
    this.openHomeMoments({ tagBrowse: { tag: item.tag, sourceId: item.id } })
  },

  openHomeMoments({ locationKey = '', label = '', tagBrowse }: Partial<
    Parameters<typeof openMomentsContext>[0]
  > = {}) {
    const navigation = this.prepareHomeNavigation()
    if (!navigation) return
    navigation.cancel = openMomentsContext({
      locationKey, label,
      ...(tagBrowse ? { tagBrowse } : {}),
      isCurrent: navigation.isCurrent,
    }, {
      start: () => this.lockHomeNavigation(navigation),
      success: () => {
        if (tagBrowse && this.navigation === navigation && navigation.isCurrent()) {
          this.rememberRecentReturn(tagBrowse.sourceId)
        }
      },
      fail: () => this.failHomeNavigation(navigation,
        tagBrowse ? '未能打开同主题回忆，请重试' : locationKey ? '未能打开同地点回忆，请重试' : '未能打开全部回忆，请重试'),
    })
  },

  openRecentMoment(id: string, restoreRecent = false, atVoice = false, authorFilter?: 'partner') {
    let url = `/pages/moment-detail/moment-detail?id=${encodeURIComponent(id)}${atVoice ? '&homeVoice=1' : ''}`
    if (authorFilter) url += `&filters=${encodeURIComponent(JSON.stringify({ authorFilter }))}`
    this.openPage(url, '未能打开回忆，请重试', { momentId: id, restoreRecent, haptic: true })
  },

  onTapRecentVoice(e: WechatMiniprogram.BaseEvent) {
    const { id, token } = e.currentTarget.dataset
    if (this.hidden || this.unloaded || !this.acceptHomeResult(this.currentHomeRequest())) return
    const item = this.data.recent.find(row => row.id === id && row.entryToken === Number(token) && row.hasVoice)
    if (!item || this.deletedRecentIds.has(item.id)) return
    this.openRecentMoment(item.id, true, true)
  },

  homePostcardPool(previews: RecentMomentPreview[] = []): HomePostcard[] {
    const day = todayKey()
    const role = this.readSession?.role ?? getIdentity().role
    const couple = getCouple()
    const pool = new Map<string, HomePostcard>()
    const rows = [...previews, ...this.data.recent]
    const locked = new Set(rows.filter(row => row.capsuleLocked).map(row => row.id))
    for (const item of rows) {
      const { id } = item
      if (!id || locked.has(id) || this.deletedRecentIds.has(id)) continue
      const local = !('authorRole' in item)
      const date = local ? item.date : momentDateOf(item)
      if (date === UNKNOWN_MOMENT_DATE || !(date < day)) continue
      const author = local ? item.role : item.authorRole
      const photo = local ? item.photoAlbum || item.photoBadge : item.imageCount || item.livePhotoCount
      const prior = local ? pool.get(id) : undefined
      pool.set(id, {
        id, date, ageLabel: postcardAge(date, day), mine: author === role, authorLabel: getMemberName(couple, author, role),
        caption: (local ? item.caption : item.content).trim(),
        moodLabel: local ? item.moodLabel || prior?.moodLabel : item.mood ? postcardMoodLabels[item.mood] : '',
        location: local ? item.locationName || prior?.location || '' : item.locationName,
        coverOriginalSource: photo ? item.coverOriginalSource || prior?.coverOriginalSource : undefined,
        coverFileID: photo ? item.coverFileID || prior?.coverFileID : undefined,
        coverSource: photo ? item.coverSource || prior?.coverSource || '' : '',
        cover: photo ? (local && item.cover) || postcardMedia(item.coverSource) || prior?.cover || '' : '',
      })
    }
    return [...pool.values()]
  },

  resetPostcardHistory() {
    this.postcardHistory = []
    this.postcardCursor = -1
    this.postcardDrawRevision++
    this.postcardPreviews = null
    this.postcardDrawnIds.clear()
    this.postcardTouch = null
  },

  onDrawPostcard() { return this.turnPostcard(1) },

  async turnPostcard(direction: -1 | 1) {
    const request = this.currentHomeRequest()
    let revision = this.postcardDrawRevision
    const isCurrent = () => !this.hidden && !this.unloaded && !!request.session?.getCurrent() &&
      this.acceptHomeResult(request) && this.data.hasRecent && revision === this.postcardDrawRevision
    if (this.data.postcardLoading || this.data.postcardExport || this.navigation || !isCurrent()) return
    const writes = getHomeWriteRevision()
    if (this.postcardHistory.length && writes !== this.postcardWriteRevision) {
      this.resetPostcardHistory()
      revision = this.postcardDrawRevision
      this.setData({ postcard: null })
    }
    const cursor = this.postcardCursor + direction
    if (cursor < 0) {
      wx.showToast({ title: '已经是第一张了', icon: 'none', duration: 700 })
      return
    }
    if (cursor < this.postcardHistory.length) {
      this.postcardCursor = cursor
      const card = this.postcardHistory[cursor]
      return this.showPostcard({ ...card, ageLabel: postcardAge(card.date, todayKey()),
        authorLabel: card.mine ? this.data.youName : this.data.themName, cover: postcardMedia(card.coverSource) }, request, direction)
    }
    const cached = this.postcardPreviews
    const day = todayKey()
    const previous = cached?.day === day && cached.writes === writes ? cached : null
    const age = previous ? Date.now() - previous.at : Infinity
    let items = previous?.items ?? []
    let mayHaveMore = previous?.mayHaveMore ?? false
    const currentId = this.data.postcard?.id
    const resetDrawn = (id: string) => {
      this.postcardDrawnIds.clear()
      this.postcardDrawnIds.add(id)
    }
    const isUnseen = (card: HomePostcard) => card.id !== currentId && !this.postcardDrawnIds.has(card.id)
    if (age < 0 || age >= HOME_READ_TTL_MS || (mayHaveMore && !this.homePostcardPool(items).some(isUnseen))) {
      this.setData({ postcardLoading: true })
      try {
        if (await canReadPostcardOnline() && isCurrent()) {
          // The cloud accepts up to 100 exclusions. Keep the full draw history for local filtering.
          const excludeIds = Array.from<string>(this.postcardDrawnIds).slice(-100)
          const sample = await listRandomOldMoments(day, 6, excludeIds)
          if (isCurrent() && day === todayKey() && writes === getHomeWriteRevision()) {
            items = [...new Map([...items, ...sample].map(item => [item.id, item])).values()]
            mayHaveMore = sample.remaining === undefined ? sample.length >= 6 : sample.remaining > 0
            this.postcardPreviews = { day, writes, at: Date.now(), mayHaveMore, items }
          }
        }
      } catch {
        // Keep the local draw available when the preview request fails.
      } finally {
        if (request.revision === this.refreshRevision && request.scope === this.accountScope) {
          this.setData({ postcardLoading: false })
        }
      }
    }
    if (!isCurrent() || this.navigation || day !== todayKey() || writes !== getHomeWriteRevision()) return
    const pool: HomePostcard[] = this.homePostcardPool(items)
    let choices = pool.filter(isUnseen)
    const startsNewCycle = !choices.length && pool.length > 0 && !mayHaveMore
    if (!choices.length) {
      choices = pool.filter(card => card.id !== currentId)
    }
    const localIds = new Set(this.data.recent.map(item => item.id))
    const olderChoices = choices.filter(card => !localIds.has(card.id))
    if (olderChoices.length) choices = olderChoices
    const postcard = choices[Math.floor(Math.random() * choices.length)]
    if (!postcard) {
      wx.showToast({ title: pool.length ? '暂时没有另一张旧时光' : '还没有可拾取的旧时光', icon: 'none' })
      return
    }
    if (startsNewCycle) resetDrawn(postcard.id)
    else this.postcardDrawnIds.add(postcard.id)
    this.postcardWriteRevision = writes
    this.postcardHistory.push(postcard)
    if (this.postcardHistory.length > 20) this.postcardHistory.shift()
    this.postcardCursor = this.postcardHistory.length - 1
    return this.showPostcard(postcard, request)
  },

  async showPostcard(postcard: HomePostcard, request: HomeRequest, direction = 1) {
    this.setData({ postcard, postcardFade: this.data.postcard ? direction : 0 })
    tapLight()
    const drawRevision = ++this.postcardDrawRevision
    if (postcard.cover || !postcard.coverSource.startsWith('cloud://')) return
    try {
      const cover = await toDisplayUrl(postcard.coverSource)
      if (cover && !this.unloaded && request.session?.getCurrent() && request.scope === this.accountScope &&
          drawRevision === this.postcardDrawRevision && this.data.postcard?.id === postcard.id) {
        this.setData({ 'postcard.cover': cover })
      }
    } catch {
      // The postcard remains readable without its photo.
    }
  },

  onClosePostcard() {
    if (this.data.postcardLoading || this.navigation) return
    this.setData({ postcard: null })
  },

  onPostcardCoverError(e: WechatMiniprogram.BaseEvent) {
    const { id, src } = e.currentTarget.dataset
    const postcard = this.data.postcard
    if (postcard && postcard.id === id && postcard.cover === src) {
      if (postcard.coverSource.startsWith('cloud://')) invalidateCachedUrl(postcard.coverSource)
      this.setData({ 'postcard.cover': '' })
    }
  },

  onPostcardTouchStart(event: WechatMiniprogram.TouchEvent) {
    const touch = event.touches[0]
    const card = this.data.postcard?.id
    this.postcardTouch = card && touch && event.touches.length === 1
      ? { id: touch.identifier, x: touch.clientX, y: touch.clientY, card } : null
  },

  onPostcardTouchCancel() { this.postcardTouch = null },

  onPostcardTouchEnd(event: WechatMiniprogram.TouchEvent) {
    const start = this.postcardTouch
    this.postcardTouch = null
    if (!start || start.card !== this.data.postcard?.id || this.data.postcardExport) return
    const touch = event.changedTouches.find(item => item.identifier === start.id)
    if (!touch) return
    const horizontal = Math.abs(touch.clientX - start.x)
    const vertical = Math.abs(touch.clientY - start.y)
    if (horizontal > 48 && horizontal > 1.5 * vertical) {
      this.postcardGestureAt = Date.now()
      return this.turnPostcard(touch.clientX > start.x ? -1 : 1)
    }
  },

  onSavePostcard(event: WechatMiniprogram.BaseEvent) {
    const postcard = this.data.postcard
    const request = this.currentHomeRequest()
    if (!postcard || event.currentTarget.dataset.id !== postcard.id || this.hidden || this.unloaded ||
        this.data.postcardLoading || this.data.postcardExport || this.navigation || !request.session?.getCurrent() || !this.acceptHomeResult(request)) return
    this.postcardTouch = null
    this.postcardGestureAt = Date.now()
    tapLight()
    const sheetAttempt = openCuratedSheet(this, () => this.onClosePostcardExport())
    this.setData({ postcardExport: { ...postcard }, sheetAttempt })
    // The random-old projection may omit the place. Read it only when exporting that card.
    if (postcard.location === undefined && typeof getMoment === 'function') {
      void getMoment(postcard.id).then(moment => {
        if (!moment || moment.id !== postcard.id || moment.capsuleLocked || this.hidden || !this.acceptHomeResult(request) ||
            this.data.sheetAttempt !== sheetAttempt || this.data.postcardExport?.id !== postcard.id ||
            this.data.postcard?.id !== postcard.id || this.deletedRecentIds.has(postcard.id)) return
        const location = moment.location?.name?.trim() || ''
        // Keep the mounted sheet's source stable while the user crops. Enrich only future exports.
        const coverOriginalSource = postcard.coverOriginalSource || moment.images?.[0] || moment.livePhotos?.[0]?.cover
        const updated = { ...this.data.postcard, location, ...(coverOriginalSource ? { coverOriginalSource } : {}) }
        if (this.postcardHistory[this.postcardCursor]?.id === postcard.id) this.postcardHistory[this.postcardCursor] = updated
        this.setData({ postcard: updated, 'postcardExport.location': location })
      }).catch(() => { /* Export remains usable with the preview metadata. */ })
    }
  },

  onClosePostcardExport() { cancelCuratedSheet(this); this.setData({ postcardExport: null }) },

  onOpenPostcard(e: WechatMiniprogram.BaseEvent) {
    if (Date.now() - this.postcardGestureAt < 350 || this.data.postcardExport) return
    const id = this.data.postcard?.id
    const request = this.currentHomeRequest()
    if (this.hidden || this.unloaded || !id || e.currentTarget.dataset.id !== id ||
        !this.data.hasRecent || this.deletedRecentIds.has(id) || !this.acceptHomeResult(request)) return
    this.openRecentMoment(id)
  },

  syncWishProgress() {
    const counts = peekWishCounts?.()
    const wishProgress = counts ? `已赴约 ${counts.done} / ${counts.total}` : ''
    if (this.data.wishProgress !== wishProgress) this.setData({ wishProgress })
  },

  syncCapsuleReminder(day: string) {
    // 只推进封面倒计时，锁定标志和正文始终由服务端决定。
    if (this.recentCapsuleDay && this.recentCapsuleDay !== day) {
      const elapsed = daysBetween(this.recentCapsuleDay, day) - 1
      if (elapsed > 0) {
        this.recentCapsuleDay = day
        const recent = this.data.recent.map(row => row.capsuleLocked && row.capsuleDaysLeft
          ? { ...row, capsuleDaysLeft: Math.max(0, row.capsuleDaysLeft - elapsed) } : row)
        if (recent.some((row, i) => row !== this.data.recent[i])) this.setData({ recent })
      }
    }
    const next = this.data.nextLockedCapsule
    if (next) {
      const daysLeft = capsuleDaysLeft(day, next.unlockDate, next.daysLeft)
      if (daysLeft !== next.daysLeft) this.setData({ nextLockedCapsule: { ...next, daysLeft } })
    }
    if (!this.capsuleDue.length) {
      if (this.data.capsuleToday !== null || this.data.capsuleTodayCount !== 0) {
        this.setData({ capsuleToday: null, capsuleTodayCount: 0 })
      }
      return
    }
    let stored: unknown
    try { stored = wx.getStorageSync('ours_capsule_opened_v1') } catch { /* Local storage unavailable. */ }
    const opened = new Set(Array.isArray(stored) ? stored : [])
    const session = typeof getSession === 'function' ? getSession() : null
    const coupleId = session?.coupleId
    const due = this.capsuleDue.filter((item: CapsuleReminder) => item.unlockDate === day && !this.deletedRecentIds.has(item.id) &&
      !opened.has(JSON.stringify([coupleId, item.id])))
    const capsuleToday = due[0] ?? null
    if (this.data.capsuleToday?.id !== capsuleToday?.id || this.data.capsuleTodayCount !== due.length) {
      this.setData({ capsuleToday, capsuleTodayCount: due.length })
    }
  },

  loadHomeRituals(request: HomeRequest, force = false) {
    if (!this.ownsDesk(request)) return
    const day = todayKey()
    const at = Date.now()
    const writes = getHomeWriteRevision()
    const previous = this.ritualRead
    if (!force && previous?.day === day && previous.writes === writes &&
        (previous.at === null ? previous.revision === request.revision :
          writes !== undefined && at >= previous.at && at - previous.at < HOME_READ_TTL_MS)) return
    if (typeof getLatestNote !== 'function' && typeof getCapsuleSummary !== 'function') return
    const receipt = { day, writes, revision: request.revision, at: null as number | null }
    this.ritualRead = receipt
    const current = () => this.ritualRead === receipt && request.revision === this.refreshRevision &&
      todayKey() === day && getHomeWriteRevision() === writes && this.ownsDesk(request)
    const options = force ? { fresh: true } : undefined
    const reads: Promise<unknown>[] = []
    if (typeof getLatestNote === 'function') {
      const revision = this.deskRevision
      reads.push(Promise.resolve().then(() => current() && getLatestNote(options)).then(notes => {
        if (notes && current() && this.deskRevision === revision && !this.data.deskBusy && !this.data.deskStamped) {
          const unread = notes.unread
          this.setData({
            deskUnread: unread && unread.fromRole !== request.session?.role && !unread.readAt ? this.formatDeskNote(unread) : null,
            deskLatest: notes.latest ? this.formatDeskNote(notes.latest) : null,
            unreadCount: notes.unreadCount ?? (unread ? 1 : 0),
          })
        }
      }))
    }
    if (typeof getCapsuleSummary === 'function') {
      reads.push(Promise.resolve().then(() => current() && getCapsuleSummary(options)).then(summary => {
        if (!summary || !current()) return
        this.capsuleDue = summary.unlockedToday ?? []
        const next = summary.nextLocked
        const nextLockedCapsule = next && next.unlockDate && !this.deletedRecentIds.has(next.id)
          ? { ...next, daysLeft: capsuleDaysLeft(day, next.unlockDate, next.daysLeft) } : null
        this.setData({ nextLockedCapsule })
        this.syncCapsuleReminder(day)
      }))
    }
    void Promise.allSettled(reads).then(results => {
      if (this.ritualRead !== receipt) return
      if (current() && writes !== undefined && results.every(result => result.status === 'fulfilled')) {
        receipt.at = Date.now()
      } else {
        this.ritualRead = null
      }
    })
  },

  ownsDesk(request: HomeRequest) {
    return !this.data.sessionError && this.matchesDeskSession(request)
  },

  // 同一会话短暂断线时，仍需收尾已经发出的请求，避免恢复后一直处于投递中。
  matchesDeskSession(request: HomeRequest) {
    return !this.unloaded && this.data.bound && this.data.ready &&
      request.scope === this.accountScope && request.scope === getHomeScope() && !!request.session?.getCurrent()
  },

  formatDeskNote(note: NoteItem): DeskNote {
    const timestamp = new Date(note.createdAt + 8 * 3600000)
    const time = Number.isFinite(timestamp.getTime()) ? timestamp.toISOString().slice(5, 16).replace('-', '.').replace('T', ' ') : ''
    const mine = note.isMine ?? note.fromRole === this.readSession?.role
    return { ...note, time, isMine: mine, author: note.fromNickname?.trim() || (mine ? this.data.youName : this.data.themName) }
  },

  async onOpenDesk() {
    const request = this.currentHomeRequest()
    if (!this.ownsDesk(request) || this.hidden) return
    if (typeof listNotes !== 'function' && typeof sendNote !== 'function') return
    this.setData({ deskOpen: true, deskError: '' })
    if (typeof listNotes !== 'function' || this.data.deskLoading || this.data.deskBusy) return
    const revision = ++this.deskRevision
    this.setData({ deskLoading: true })
    try {
      const rows = await listNotes()
      if (this.matchesDeskSession(request) && this.deskRevision === revision) {
        const local = this.data.deskRows.filter(row => row.delivery)
        this.setData({ deskRows: [...local, ...rows.slice(0, 6).map(note => this.formatDeskNote(note))] })
      }
    } catch {
      if (this.matchesDeskSession(request) && this.deskRevision === revision) this.setData({ deskError: '暂时读不到往来纸条' })
    } finally {
      if (this.matchesDeskSession(request) && this.deskRevision === revision) this.setData({ deskLoading: false })
    }
  },

  onCloseDesk() { this.setData({ deskOpen: false }) },

  onDeskInput(event: WechatMiniprogram.Input) {
    const value = event.detail.value
    this.setData({ deskInput: value, deskCanSend: Boolean(value.trim()) })
  },

  onToggleRelationshipTime() {
    if (!this.data.relationshipTime) return
    tapLight()
    this.setData({ relationshipTimeOpen: !this.data.relationshipTimeOpen })
  },

  onSendDeskNote() {
    return this.sendDeskNote(this.data.deskInput.trim(), true)
  },

  onSendDeskShortNote(event: WechatMiniprogram.BaseEvent) {
    const content = event.currentTarget.dataset.note
    if (this.data.deskLoading || !DESK_SHORT_NOTES.includes(content)) return
    const failed = this.data.deskRows.find(row => row.delivery === 'failed' && row.content === content)
    return this.sendDeskNote(content, false, failed?.id)
  },

  onRetryDeskNote(event: WechatMiniprogram.BaseEvent) {
    const id = event.currentTarget.dataset.id
    const row = this.data.deskRows.find(item => item.id === id && item.delivery === 'failed')
    if (row) return this.sendDeskNote(row.content, false, id)
  },

  async sendDeskNote(content: string, fromInput: boolean, retryId?: string) {
    const request = this.currentHomeRequest()
    const role = request.session?.role
    if (!role || !content || !this.data.deskOpen || this.data.deskBusy || this.hidden || !this.ownsDesk(request) || typeof sendNote !== 'function') return
    const id = retryId || `note-${Date.now()}-${Math.random().toString(36).slice(2)}`
    const pending: DeskNote = { ...this.formatDeskNote({ id, content, fromRole: role, toRole: role === 'A' ? 'B' : 'A',
      readAt: null, createdAt: Date.now() }), delivery: 'pending' }
    this.deskRevision++
    this.setData({
      deskBusy: true, deskLoading: false, deskError: '', deskScrollTarget: 'desk-' + id,
      ...(fromInput && { deskInput: '', deskCanSend: false }),
      deskRows: [pending, ...this.data.deskRows.filter(row => row.id !== id)],
    })
    tapLight()
    try {
      const note = await sendNote(content, id)
      if (!this.matchesDeskSession(request)) return
      const latest = this.formatDeskNote(note)
      this.setData({ deskLatest: latest,
        deskRows: trimDeskRows([latest, ...this.data.deskRows.filter(row => row.id !== id && row.id !== latest.id)]),
      })
    } catch {
      if (this.matchesDeskSession(request)) this.setData({
        deskRows: this.data.deskRows.map(row => row.id === id ? { ...row, delivery: 'failed' as const } : row),
      })
    } finally {
      if (this.matchesDeskSession(request)) this.setData({ deskBusy: false, deskScrollTarget: '' })
    }
  },

  async onAcceptDeskNote() {
    const request = this.currentHomeRequest()
    const note = this.data.deskUnread
    if (!note || this.data.deskStamped || this.data.deskBusy || this.hidden || !this.ownsDesk(request) || typeof markNoteRead !== 'function') return
    this.deskRevision++
    this.setData({ deskBusy: true, deskLoading: false })
    tapLight()
    try {
      await markNoteRead(note.id)
      if (!this.matchesDeskSession(request) || this.data.deskUnread?.id !== note.id) return
      this.ritualRead = null
      const readAt = Date.now()
      this.setData({
        deskStamped: true, unreadCount: Math.max(0, this.data.unreadCount - 1),
        deskRows: this.data.deskRows.map(row => row.id === note.id ? { ...row, readAt } : row),
      })
      await this.loadNextDeskNote(request, note.id)
    } catch {
      if (this.matchesDeskSession(request) && !this.hidden) wx.showToast({ title: '暂时未能收下，轻触再试', icon: 'none' })
    } finally {
      if (this.matchesDeskSession(request)) this.setData({ deskBusy: false })
    }
  },

  async onRetryNextDeskNote() {
    const request = this.currentHomeRequest()
    const note = this.data.deskUnread
    if (!note || !this.data.deskNextFailed || this.data.deskBusy || this.hidden || !this.ownsDesk(request)) return
    this.setData({ deskBusy: true })
    try {
      await this.loadNextDeskNote(request, note.id)
    } finally {
      if (this.matchesDeskSession(request)) this.setData({ deskBusy: false })
    }
  },

  async loadNextDeskNote(request: HomeRequest, acceptedId: string) {
    const current = () => this.matchesDeskSession(request) && this.data.deskUnread?.id === acceptedId
    let next: DeskNote | null = null
    let count = this.data.unreadCount
    if (count > 0) {
      try {
        const notes = await getLatestNote({ fresh: true })
        if (!current()) return
        const unread = notes.unread
        if (unread && unread.id !== acceptedId && unread.fromRole !== request.session?.role && !unread.readAt) {
          next = this.formatDeskNote(unread)
          count = Math.max(1, notes.unreadCount ?? count)
        } else if (!unread && notes.unreadCount === 0) count = 0
        else throw new Error('来信尚未更新')
      } catch {
        if (current()) this.setData({ deskNextFailed: true })
        return
      }
    }
    const showNext = () => {
      this.finishDeskStamp = null
      if (current()) this.setData({ deskUnread: next, unreadCount: count, deskStamped: false, deskNextFailed: false })
    }
    if (this.data.deskNextFailed || this.hidden) showNext()
    else {
      this.finishDeskStamp = showNext
      this.deskStampTimer = setTimeout(showNext, 650)
    }
  },

  onOpenDueCapsule(event: WechatMiniprogram.BaseEvent) {
    const next = this.data.nextLockedCapsule
    if (!next || next.id !== event.currentTarget.dataset.id || next.daysLeft !== 0 || this.hidden ||
        this.deletedRecentIds.has(next.id) || !this.ownsDesk(this.currentHomeRequest())) return
    this.openRecentMoment(next.id)
  },

  onOpenCapsule() {
    const capsule = this.data.capsuleToday
    if (!capsule || capsule.unlockDate !== todayKey() || !this.ownsDesk(this.currentHomeRequest())) return
    this.openRecentMoment(capsule.id)
  },

  onOpenWishes() {
    if (!this.ownsDesk(this.currentHomeRequest()) || this.hidden) return
    this.openPage('/subpages/wishes/wishes', '未能打开心愿清单，请重试', { haptic: true })
  },

  syncPickedTicket(day: string, prepare = false) {
    const session = getSession?.()
    const ticket = this.data.bound && !this.data.sessionError && session?.status === 'ready' && this.accountScope === getHomeScope()
      ? readTodayPickedTicket(session.coupleId || '', day, this.accountScope, prepare) : null
    if (ticket?.subtitle !== this.data.pickedTicket?.subtitle || ticket?.mode !== this.data.pickedTicket?.mode) {
      this.setData({ pickedTicket: ticket })
    }
    return ticket
  },

  onOpenPicks() {
    if (!this.data.bound || this.data.sessionError || this.hidden || !this.ownsDesk(this.currentHomeRequest())) return
    const ticket = this.syncPickedTicket(todayKey(), true)
    const query = ticket ? '?mode=' + ticket.mode + '&ticket=1' : ''
    this.openPage('/subpages/picks/picks' + query, '未能打开今日签筒，请重试', { haptic: true })
  },

  onTapMoment(e: WechatMiniprogram.BaseEvent) {
    const { id, token } = e.currentTarget.dataset
    if (this.hidden || this.unloaded || !this.acceptHomeResult(this.currentHomeRequest())) return
    const item = this.data.recent.find(row => row.id === id && (token === undefined || row.entryToken === Number(token)))
    if (!item || this.deletedRecentIds.has(item.id)) return
    this.openRecentMoment(item.id, true)
  },

  onTapRecentMedia(e: WechatMiniprogram.BaseEvent) {
    const { id, token } = e.currentTarget.dataset
    if (this.hidden || this.unloaded || !this.acceptHomeResult(this.currentHomeRequest())) return
    const item = this.data.recent.find(row => row.id === id && row.coverToken === Number(token))
    if (!item || this.deletedRecentIds.has(item.id)) return
    if (item.hasVideo || !(item.photoAlbum && item.cover && !item.coverState)) this.openRecentMoment(item.id, true)
  },

  async onTapRecentPhoto(e: WechatMiniprogram.BaseEvent) {
    const { id, token, revision } = e.currentTarget.dataset
    if (this.hidden || this.unloaded || !this.acceptHomeResult(this.currentHomeRequest()) ||
        Number(revision) !== this.data.recentPhotoRevision || this.navigation || this.data.recentPhoto?.phase === 'opening') return
    const item = this.data.recent.find(row => row.id === id && row.coverToken === Number(token))
    if (!item?.photoAlbum || !item.cover || item.coverState || this.deletedRecentIds.has(item.id)) return
    const session = this.readSession
    if (!session?.getCurrent()) return
    this.markPartnerMemorySeen(item.id)
    tapLight()
    this.rememberRecentReturn(item.id)
    this.recentNativeReceipt = ''
    const opening: RecentPhoto = { id: item.id, coverToken: item.coverToken, phase: 'opening' }
    const revisionAtOpen = this.data.recentPhotoRevision + 1
    this.setRecentPhoto(opening)
    const matchesAttempt = () => !this.unloaded && !!session.getCurrent() &&
      revisionAtOpen === this.data.recentPhotoRevision && this.data.recent.some(row =>
        matchesRecentPhoto(row, opening) && row.cover && !row.coverState)
    const isCurrent = () => !this.hidden && matchesAttempt()
    const finish = (phase?: RecentPhoto['phase'], missingCount?: number) => {
      if (revisionAtOpen === this.data.recentPhotoRevision && !this.hidden && !this.unloaded && session.getCurrent()) {
        this.setRecentPhoto(phase && isCurrent() ? { ...opening, phase, missingCount } : null)
      }
    }
    try {
      const moment = await getMoment(item.id, { fresh: true })
      if (!isCurrent() || this.navigation) return finish()
      const images = moment?.id === item.id && moment.kind !== 'system' ? moment.images : undefined
      // The summary may be older than the album. Don't open a different photograph by index.
      const fileID = item.coverOriginalSource || item.coverFileID || item.coverSource
      if (!fileID || !images?.includes(fileID)) return finish('missing')
      const failed = this.failedRecentPreviews.get(item.id)
      if (failed?.fileID === fileID) invalidateFailedCover(fileID, failed.url)
      const urls = await resolveCloudUrls(images)
      if (!isCurrent() || this.navigation) return finish()
      const current = urls[fileID]
      if (!current) return finish('error')
      const available = images.flatMap(source => urls[source] ? [urls[source]] : [])
      const missingCount = images.length - available.length
      this.recentNativeReceipt = 'pending'
      // A launch receipt can arrive while the native viewer hides Home. Keep it off the view until return.
      const settleNative = (success: boolean) => {
        if (revisionAtOpen !== this.data.recentPhotoRevision || this.recentNativeReceipt !== 'pending') return
        if (matchesAttempt()) {
          this.recentNativeReceipt = success ? missingCount : 'failed'
          if (success) this.failedRecentPreviews.delete(item.id)
          else this.failedRecentPreviews.set(item.id, { fileID, url: current })
        }
        if (!this.hidden) {
          if (success) finish(missingCount ? 'partial' : undefined, missingCount)
          else finish('error')
        }
      }
      try {
        wx.previewImage({
          current,
          urls: available,
          success: () => settleNative(true),
          fail: () => settleNative(false),
          complete: result => settleNative(result?.errMsg === 'previewImage:ok'),
        })
      } catch {
        settleNative(false)
      }
    } catch {
      finish('error')
    }
  },

  onTapCompose(event?: WechatMiniprogram.BaseEvent) {
    const { draftEntryToken, draftConfirmRequest } = this.data
    const draftRequest = this.primaryDraftRequest
    const displayed = event?.currentTarget?.dataset?.draftEntryToken
    if (displayed !== undefined && Number(displayed) !== draftEntryToken) return
    if (event?.currentTarget?.dataset?.newDraft && (this.data.canContinueDraft || this.data.additionalDrafts.length)) {
      this.onTapNewDraft()
      return
    }
    if (draftRequest && (getHomeScope() !== this.accountScope || !this.readSession?.getCurrent())) return
    const expectation = draftConfirmRequest ? `?confirmRequest=${encodeURIComponent(draftConfirmRequest)}`
      : draftRequest ? `?draftRequest=${encodeURIComponent(draftRequest)}` : ''
    this.openPage(`/pages/compose/compose${expectation}`, '未能打开写回忆，请重试')
  },

  onTapAdditionalDraft(event: WechatMiniprogram.BaseEvent) {
    const { draftId, requestId, confirmRequest } = event.currentTarget.dataset
    if (getHomeScope() !== this.accountScope || !this.readSession?.getCurrent()) return
    const entry = this.data.additionalDrafts.find(draft => draft.draftId === draftId)
    if (!entry || entry.requestId !== requestId || entry.confirmRequest !== confirmRequest ||
        (!this.data.draftsExpanded && (this.data.canContinueDraft || entry !== this.data.additionalDrafts[0]))) return
    const expectation = confirmRequest ? `confirmRequest=${encodeURIComponent(confirmRequest)}` : `draftRequest=${encodeURIComponent(requestId)}`
    this.openPage(`/pages/compose/compose?draftId=${encodeURIComponent(draftId)}&${expectation}`, '未能打开草稿，请重试')
  },

  onToggleDrafts() {
    if (!this.data.navigating && this.data.additionalDrafts.length > (this.data.canContinueDraft ? 0 : 1)) {
      this.setData({ draftsExpanded: !this.data.draftsExpanded })
    }
  },

  onTapNewDraft() {
    if (this.data.canContinueDraft || this.data.additionalDrafts.length) {
      this.openPage('/pages/compose/compose?newDraft=1', '未能打开写回忆，请重试')
    }
  },

  onTapBind() {
    if (!this.data.ready || this.data.bound) return
    this.openPage('/pages/bind/bind', '未能打开邀请页，请重试')
  },

  onTapRelationshipMilestone() {
    if (!this.data.relationshipMilestone || !this.ownsDesk(this.currentHomeRequest())) return
    const navigation = this.prepareHomeNavigation()
    if (!navigation) return
    this.lockHomeNavigation(navigation)
    tapLight()
    const milestoneTitle = this.data.relationshipMilestone.replace(/^✦\s*/, '').split(' · ')[0]
    const intent = { milestoneTitle, isCurrent: navigation.isCurrent }
    const data = getAppInstance().globalData as { pendingProfilePostcard?: typeof intent }
    data.pendingProfilePostcard = intent
    const fail = () => {
      if (data.pendingProfilePostcard === intent) delete data.pendingProfilePostcard
      this.failHomeNavigation(navigation, '未能打开我们页，请重试')
    }
    try {
      wx.switchTab({ url: '/pages/profile/profile', fail, complete: () => this.clearHomeNavigation(navigation) })
    } catch {
      fail()
    }
  },

  onTapAnniversary(e: WechatMiniprogram.BaseEvent) {
    const request = this.currentHomeRequest()
    if (this.hidden || !this.data.ready || !this.acceptHomeResult(request)) return
    const { id, token } = e.currentTarget.dataset
    if (Number(token) !== this.data.annEntryToken) return
    const day = todayKey()
    this.clearExpiredAnniversary(day)
    const { nextAnn, annLoading, annError, sessionLoading, sessionError } = this.data
    let url = '/subpages/anniversaries/anniversaries'
    if (typeof id === 'string' && id.trim() && id === nextAnn?.id && nextAnn.occurrenceDate >= day &&
        this.annRequest?.day === day && !annLoading && !annError && !sessionLoading && !sessionError &&
        !this.sessionTask && request.session?.getCurrent()) {
      const scope = getAnniversaryScope()
      if (scope) url += `?focus=${encodeURIComponent(JSON.stringify({ id, scope, day, occurrenceDate: nextAnn.occurrenceDate }))}`
    }
    this.openPage(url, '未能打开纪念日，请重试', { anniversary: true, haptic: true })
  },

  onRetryAnniversary(e: WechatMiniprogram.BaseEvent) {
    const request = this.currentHomeRequest()
    if (this.hidden || !this.data.ready || !this.acceptHomeResult(request)) return
    const { annError, annLoading, sessionLoading, annRetryToken } = this.data
    if (!annError || (annLoading && !sessionLoading) || this.annRequest?.day !== todayKey() ||
        Number(e.currentTarget.dataset.token) !== annRetryToken) return
    if (this.sessionTask && this.refreshTask) return this.refreshTask
    return this.refreshAnniversary(request)
  },

})
