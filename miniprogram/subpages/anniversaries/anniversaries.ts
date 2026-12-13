// subpages/anniversaries/anniversaries.ts

import {
  isAnniversaryDate, getAnniversaryScope, listMomentsPage, getCouple, type MomentsCursor, type OnThisDayPage,
} from '../../services/store'
import {
  listAnniversaries, addAnniversary, deleteAnniversary, updateAnniversary,
  readAnniversaryListCache, cacheAnniversaryList, isAnniversaryDraftMissing,
  readPendingAnniversaryAdd, persistPendingAnniversaryAdd, clearPendingAnniversaryAdd,
  readPendingAnniversaryEdit, readDeletedAnniversaryEdit, replacePendingAnniversaryEdit, updateAnniversaryOnce,
  type AnniversaryEditDraft, type PendingAnniversaryEdit,
} from './anniversary-store'
import { ensureCloudReady } from '../../services/page-boot'
import { captureCoupleWriteSession } from '../../services/session'
import { getAppInstance } from '../../app'
import { Anniversary, AnniversaryFields, Moment } from '../../services/types'
import { daysBetween, todayKey } from '../../services/date'
import { lightHaptic } from '../../utils/haptics'
import { cancelCuratedSheet, onCuratedSheetReady, openCuratedSheet } from '../../utils/curated-sheet'
import { readPartnerNoteHints } from '../../utils/partner-note-hints'
import { getThemeStyle, syncTheme } from '../../services/theme'
import { prepareAnniversaryDateDraft } from '../../services/moments-list-state'

function canComposeOnDate(date: string, startDate?: string) {
  return isAnniversaryDate(date) && date >= (startDate ?? '1970-01-01') && date <= todayKey()
}

function copyDateToClipboard(data: string, canShowFailure: () => boolean) {
  let failureHandled = false
  const fail = () => {
    if (failureHandled) return
    failureHandled = true
    if (canShowFailure()) wx.showToast({ title: '未能复制日期，请重试', icon: 'none' })
  }
  wx.setClipboardData({
    data,
    fail,
    complete: result => {
      if (result?.errMsg?.startsWith('setClipboardData:fail')) fail()
    },
  })
}

const groupTitles = { upcoming: '即将到来', past: '已经过去', undated: '日期待确认' }
type GroupKey = keyof typeof groupTitles

interface AnnVO {
  id: string
  cardId: string
  title: string
  date: string
  yearly: boolean
  remind: boolean
  version: number
  daysLeft: number | null
  label: string
  elapsedLabel: string
  occurrenceLabel: string
  occurrenceDate: string
  stampMonth: string
  hasDistinctOccurrenceDay: boolean
  historyToday: boolean
  groupKey: GroupKey
  groupTitle: string
  memoryNeighbors?: MemoryNeighbor[]
}

type MemoryNeighbor = Pick<AnnVO, 'id' | 'date' | 'title'> & { step: -1 | 1 }

interface AnniversaryDeleteRequest {
  session: ReturnType<typeof captureCoupleWriteSession>
  cancelConfirmation?: () => void
}

interface AnniversarySubmission {
  session: ReturnType<typeof captureCoupleWriteSession>
  superseded: boolean
}

// A reopened page can confirm the same stored request while its previous send is still pending.
const addSubmissions = new Map<string, AnniversarySubmission>()
const editSubmissions = new Map<string, AnniversarySubmission>()

interface DayMemoryEntry {
  id: string
  title: string
  year?: number
  dateLabel?: string
  mediaLabel?: string
  authorLabel?: string
  coverUrl?: string
  listPosition?: number
}

interface DayMemories {
  id: string
  date: string
  // 往年回忆使用业务日核对年份，按原始月日预查时另带查询条件。
  anniversaryDate: string
  history: boolean
  occurrenceDate?: string
  historyMonthDay?: string
  dateLabel: string
  canCompose?: boolean
  revision: number
  moreRevision: number
  status: 'loading' | 'ready' | 'partial' | 'error' | 'stale'
  entries: DayMemoryEntry[]
  years?: number[]
  yearAnchors?: Record<number, string>
  selectedId?: string
  reopenId?: string
  continuation?: { cursor: MomentsCursor; version: number } | { offset: number; total: number } | { historyOffset: number } | null
  timelineChanged?: boolean
  loadingMore?: boolean
  moreError?: boolean
  refreshCount?: number
  scannedOffset?: number
}

interface AnniversaryEntryFocus {
  title?: string
  id: string
  scope: string
  day: string
  occurrenceDate: string
  session: ReturnType<typeof captureCoupleWriteSession>
  scrollRevision: number
}

interface MemoryReturnAnchor {
  session: ReturnType<typeof captureCoupleWriteSession>
  panel: Pick<DayMemories, 'id' | 'date' | 'anniversaryDate' | 'history' | 'occurrenceDate'>
  entryId: string
  scrollRevision: number
  hideVersion: number
  opened: boolean
  top?: number
  nameQuery?: string
}

function sameMemoryPanel(panel: MemoryReturnAnchor['panel'], current: MemoryReturnAnchor['panel'] | null) {
  return current?.id === panel.id && current.date === panel.date &&
    current.anniversaryDate === panel.anniversaryDate && current.history === panel.history &&
    current.occurrenceDate === panel.occurrenceDate
}

const DAY_MS = 24 * 60 * 60 * 1000
const MEMORY_PAGE_SIZE = 20
const MEMORY_PAGE_BUDGET = 2
const HISTORY_PAGE_SIZE = 8
const ROMANTIC_MILESTONES = [100, 200, 300, 365, 500, 520, 666, 730, 888, 999, 1000, 1095, 1314, 1500, 1825, 2000, 2500, 3000, 3650]

interface RomanticMilestone { day: number; date: string; daysLeft: number; title: string; label: string; saved: boolean }

function relationshipDayDate(startDate: string, day: number): string {
  return new Date(Date.parse(`${startDate}T00:00:00Z`) + (day - 1) * DAY_MS).toISOString().slice(0, 10)
}

function nextRomanticMilestone(startDate: string | undefined, today: string, records: Pick<Anniversary, 'date' | 'title'>[]): RomanticMilestone | null {
  if (!startDate || !isAnniversaryDate(startDate)) return null
  const elapsed = daysBetween(startDate, today)
  const day = ROMANTIC_MILESTONES.find(value => value >= elapsed) ?? Math.ceil(elapsed / 500) * 500
  const date = relationshipDayDate(startDate, day)
  if (!isAnniversaryDate(date)) return null
  const daysLeft = (Date.parse(`${date}T00:00:00Z`) - Date.parse(`${today}T00:00:00Z`)) / DAY_MS
  const title = `在一起第 ${day} 天`
  const label = daysLeft === 0
    ? `今天是${title} ✦`
    : `距离${title}还有 ${daysLeft} 天 · ${date.replace(/-/g, '.')}`
  const milestoneName = new RegExp(`(?:在一起|相伴|相爱|携手)(?:的)?(?:第|满)?${day}天`)
  const saved = records.some(record => record.date === date && milestoneName.test((record.title || '').replace(/\s+/g, '')))
  return { day, date, daysLeft, title, label, saved }
}

type HistoryPreview = Pick<Moment, 'id' | 'momentDate' | 'content'> & {
  authorRole?: Moment['authorRole']
  kind?: string
  coverUrl?: string
  previewImages?: string[]
  hasPhoto?: boolean
  images?: unknown[]
  hasLive?: boolean
  livePhotos?: unknown[]
  hasVideo?: boolean
  videos?: unknown[]
  hasVoice?: boolean
  voices?: Moment['voices']
}

function dayMemoryCover(item: HistoryPreview): string {
  // The exact-day response can omit covers. Only reuse URLs already ready to display.
  return [item.previewImages?.[0], item.coverUrl, item.images?.[0]].find(
    (url): url is string => typeof url === 'string' && /^https?:\/\/[^\s]+$/i.test(url),
  ) || ''
}

function dayMemoryMedia(item: Pick<HistoryPreview, 'hasPhoto' | 'images' | 'hasLive' | 'livePhotos' | 'hasVideo' | 'videos' | 'hasVoice'>): string[] {
  return [
    item.hasPhoto || item.images?.length ? '照片' : '',
    item.hasLive || item.livePhotos?.length ? '实况照片' : '',
    item.hasVideo || item.videos?.length ? '视频' : '',
    item.hasVoice === true ? '语音' : '',
  ].filter(Boolean)
}

function dayMemoryAuthorLabel(role: unknown, author: unknown) {
  if ((role !== 'A' && role !== 'B') || (author !== 'A' && author !== 'B')) return ''
  const couple = getCouple()
  const member = author === 'A' ? couple?.memberA : couple?.memberB
  return member?.nickname?.trim() || (author === role ? '我' : 'TA')
}

function historyMemoryEntries(items: HistoryPreview[], date: string, role: unknown, monthDay = date.slice(5),
  legacy = false): (DayMemoryEntry & { year: number })[] {
  const historical = items.filter((item): item is HistoryPreview & { momentDate: string } => Boolean(
    item.id && item.kind !== 'system' && item.momentDate && isAnniversaryDate(item.momentDate) &&
    item.momentDate < `${date.slice(0, 4)}-01-01` && item.momentDate.slice(5) === monthDay,
  ))
  return historical.map(item => {
    const [year, month, day] = item.momentDate.split('-').map(Number)
    const hasVoice = legacy ? Array.isArray(item.voices) && item.voices.some(voice =>
      typeof voice?.fileID === 'string' && voice.fileID.trim().length > 0,
    ) : item.hasVoice === true
    const media = dayMemoryMedia({ ...item, hasVoice })
    const content = memoryTitle((item.content || '').trim().replace(/\s+/g, ' '))
    const title = content || (media.includes('实况照片') ? '实况照片' : media[0] || '无文字的回忆')
    // A legacy cover may be from a video. Only report absence when both photo flags are known.
    const mediaLabel = media.length
      ? media.filter(label => content || label !== title).join(' · ')
      : item.hasPhoto === false && item.hasLive === false ? '无照片' : ''
    return {
      id: item.id,
      year,
      dateLabel: `${item.momentDate.slice(0, 4)} 年 ${month} 月 ${day} 日`,
      authorLabel: dayMemoryAuthorLabel(role, item.authorRole),
      mediaLabel,
      title,
      coverUrl: [item.previewImages?.[0], item.coverUrl].find(url => /^https?:\/\//i.test(url || '')) || '',
    }
  })
}

function readHistoricalMemories(coupleId: string, date: string, position: { cursor: MomentsCursor; version: number } | null,
  historyMonthDay?: string): Promise<OnThisDayPage | Moment[]> {
  // 按需加载。重选、返页和下拉不能复用已放弃的同日查询。
  const { callOurs } = require('../../services/cloud-api') as typeof import('../../services/cloud-api')
  return callOurs('getOnThisDay', { coupleId, date, historyPreview: true,
    ...(historyMonthDay ? { historyMonthDay } : {}),
    ...(position ? { cursor: position.cursor, expectedTimelineVersion: position.version } : {}),
  }, { fresh: true })
}

async function readLegacyHistory(date: string, monthDay: string, isCurrent: () => boolean) {
  const items: Moment[] = []
  const before = `${date.slice(0, 4)}-01-01`
  for (let skip = 0; isCurrent();) {
    const page = await listMomentsPage({ limit: 50, skip, fresh: true })
    items.push(...page.items.filter(moment => moment.momentDate && moment.momentDate < before && moment.momentDate.slice(5) === monthDay))
    if (!page.hasMore) break
    const scanned = page.scannedCount ?? page.items.length
    if (!scanned) throw new Error('未能确认往年同日回忆')
    skip += scanned
  }
  return items
}

function memoryTitle(content: string) {
  const characters = Array.from(content)
  return characters.length > 48 ? `${characters.slice(0, 48).join('')}…` : content
}

function daysUntilAnniversary(date: string, yearly: boolean, today: string, todayEpoch: number): number {
  const original = Date.parse(`${date}T00:00:00Z`)
  if (!yearly || original >= todayEpoch) return (original - todayEpoch) / DAY_MS

  // Match the saved date's first occurrence and the cloud's month-end rule for Feb 29.
  const [, month, day] = date.split('-').map(Number)
  const inYear = (year: number) => {
    const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate()
    return Date.UTC(year, month - 1, Math.min(day, lastDay))
  }
  const year = Number(today.slice(0, 4))
  const occurrence = inYear(year)
  return ((occurrence < todayEpoch ? inYear(year + 1) : occurrence) - todayEpoch) / DAY_MS
}

function historyMonthDayFor(item: Pick<AnnVO, 'date'>, today: string) {
  const monthDay = item.date.slice(5)
  return monthDay === today.slice(5) ? undefined : monthDay
}

function normalizeLookupName(value: string) {
  return value.trim().toLowerCase()
}

function findAnniversaries(list: AnnVO[], query: string) {
  const name = normalizeLookupName(query)
  if (!name) return []
  const fullDate = /^(\d{4})\/(\d{1,2})\/(\d{1,2})$/.exec(name) ?? /^(\d{4})年(\d{1,2})月(\d{1,2})日$/.exec(name)
  const date = fullDate ? `${fullDate[1]}-${fullDate[2].padStart(2, '0')}-${fullDate[3].padStart(2, '0')}` : name
  const exactDate = isAnniversaryDate(date) ? date : ''
  const monthDay = /^(\d{1,2})月(\d{1,2})日$/.exec(name)
  const suffix = monthDay ? `${monthDay[1].padStart(2, '0')}-${monthDay[2].padStart(2, '0')}` : ''
  const validMonthDay = !!suffix && isAnniversaryDate(`2000-${suffix}`)
  const matchesDate = (value: string) => !!value &&
    (value === exactDate || (validMonthDay && value.slice(5) === suffix))
  return list.filter(item => normalizeLookupName(item.title).includes(name) ||
    (item.daysLeft !== null && (matchesDate(item.date) || matchesDate(item.occurrenceDate))))
    .map(({ id, title, date, yearly, label, occurrenceLabel, occurrenceDate, hasDistinctOccurrenceDay, daysLeft, historyToday }) => ({
      id, title, date, yearly, label, occurrenceLabel, occurrenceDate, hasDistinctOccurrenceDay,
      canOpenMemories: daysLeft !== null,
      canOpenHistory: yearly && daysLeft !== null, historyToday,
    }))
}

const emptyLookup = { nameQuery: '', nameMatches: [] as ReturnType<typeof findAnniversaries>, nameMatchId: '' }

function anniversaryView(anniversary: Anniversary, today: string, todayEpoch: number): AnnVO {
  const { id } = anniversary
  const cardId = `anniversary-card-${id.replace(/[^a-zA-Z0-9-]/g, character => `_${character.charCodeAt(0).toString(16)}_`)}`
  const title = typeof anniversary.title === 'string' ? anniversary.title : ''
  const date = typeof anniversary.date === 'string' ? anniversary.date : ''
  const yearly = anniversary.yearly !== false
  const daysLeft = isAnniversaryDate(date) ? daysUntilAnniversary(date, yearly, today, todayEpoch) : null
  let label = '日期无效'
  let elapsedLabel = ''
  let occurrenceLabel = ''
  let occurrenceDate = ''
  if (daysLeft !== null) {
    if (daysLeft < 0) {
      label = `已过去 ${Math.abs(daysLeft)} 天`
      if (!yearly && daysLeft < -60) {
        const months = Math.floor(-daysLeft / 30.4375)
        const years = Math.floor(months / 12)
        const rest = months % 12
        elapsedLabel = `约 ${years ? `${years} 年` : ''}${years && rest ? ' ' : ''}${rest ? `${rest} 个月` : ''}`
      }
    } else {
      label = daysLeft === 0 ? '就是今天' : daysLeft === 1 ? '就是明天' : `还有 ${daysLeft} 天`
    }
    if (yearly && date < today) {
      const occurrence = new Date(todayEpoch + daysLeft * DAY_MS)
      const formatted = occurrence.toISOString().split('T')[0]
      if (isAnniversaryDate(formatted)) {
        occurrenceDate = formatted
        const anniversaryYears = occurrence.getUTCFullYear() - Number(date.slice(0, 4))
        const yearsLabel = daysLeft > 0 && anniversaryYears > 0 ? `即将第 ${anniversaryYears} 周年` : `${anniversaryYears} 周年`
        occurrenceLabel = `本次 ${occurrenceDate} · 周${'日一二三四五六'[occurrence.getUTCDay()]} · ${yearsLabel}`
      }
    }
  }
  // Old cloud responses and cached rows use the initial version of an unversioned record.
  const version = anniversary.version ?? 0
  const groupKey = daysLeft === null ? 'undated' : daysLeft < 0 ? 'past' : 'upcoming'
  return {
    id, cardId, title, date, yearly, remind: anniversary.remind === true, version, daysLeft, label,
    elapsedLabel, occurrenceLabel, occurrenceDate, groupKey, groupTitle: groupTitles[groupKey],
    stampMonth: daysLeft === null ? '' : (occurrenceDate || date).slice(0, 7).replace('-', ' · '),
    historyToday: historyMonthDayFor({ date }, today) === undefined,
    hasDistinctOccurrenceDay: Boolean(occurrenceDate && occurrenceDate.slice(5) !== date.slice(5)),
  }
}

function anniversaryOrder(daysLeft: number | null): number {
  if (daysLeft === null) return Number.MAX_SAFE_INTEGER
  return daysLeft < 0 ? Number.MAX_SAFE_INTEGER - 1 : daysLeft
}

const closedForm = { showAdd: false, milestoneDrawerOpen: false, editingId: '', editingMissing: false, titleDraft: '', dateDraft: '', addDateFixed: false, yearlyDraft: true, saveUnconfirmed: false, saveError: '', editPending: '' as '' | PendingAnniversaryEdit['mode'], editConflict: '', editCurrent: null as AnniversaryFields | null, editRestart: false, editNotice: '', editStorageRetry: false, savedDraftCleanup: false }

const editStorageError = '无法在本机保存纪念日草稿，请重试'
const savedEditCleanup = { savedDraftCleanup: true, saveError: '修改已保存，无法在本机清除草稿，请重试' }
const editSnapshotChanged = '本机已有更新的纪念日草稿，请重新打开页面'
const addSnapshotChanged = '本机纪念日草稿已更新或清除，请重新打开页面'
const editTargetDeleted = '纪念日已被删除。'
const addCreationDeleted = '这个纪念日已添加，后来被删除'
const deletedAddCleanup = { savedDraftCleanup: true, saveUnconfirmed: false,
  saveError: `${addCreationDeleted}，无法在本机清除草稿，请重试` }

function editRequestId() {
  return `${Date.now()}_${Math.random().toString(36).slice(2).padEnd(10, '0')}`
}

Page({
  data: {
    themeStyle: getThemeStyle(),
    historyBusinessDate: '',
    occurrenceListRevision: 0,
    nameComposeStartDate: '',
    romanticMilestone: null as RomanticMilestone | null,
    giftHints: [] as string[],
    anniversaryCard: null as { title: string; date: string } | null,
    anniversaryCardAttempt: 0,
    list: [] as AnnVO[],
    ...emptyLookup,
    lookupOpen: false,
    activeMenuId: '',
    groupShortcuts: [] as { key: GroupKey; title: string; count: number }[],
    upcomingWeekCount: 0,
    focusedCard: '', addedAnniversaryId: '',
    empty: true,
    ...closedForm,
    repeatOptions: ['每年', '一次性'],
    submitting: false,
    loading: true,
    loadError: '',
    deletePending: false,
    deleteUnconfirmed: false,
    deleteNeedsRefresh: false,
    listUpdatedAt: '',
    listVerified: false,
    listRefreshRevision: 0,
    dayMemories: null as DayMemories | null,
    failedDayMemoryCovers: {} as Record<string, string>,
  },
  refreshVersion: 0,
  occurrenceListSession: null as ReturnType<typeof captureCoupleWriteSession> | null,
  dateCopyRequest: 0,
  focusTimer: undefined as ReturnType<typeof setTimeout> | undefined,
  entryFocus: null as AnniversaryEntryFocus | null,
  pullDownRequest: null as symbol | null,
  memoryVersion: 0,
  dayMemorySession: null as ReturnType<typeof captureCoupleWriteSession> | null,
  legacyHistoryEntries: null as DayMemoryEntry[] | null,
  hideVersion: 0,
  pageHidden: false,
  composeNavigation: null as { cancel: () => void } | null,
  dayMemoryNavigation: null as MemoryReturnAnchor | null,
  memoryReturn: null as MemoryReturnAnchor | null,
  scrollRevision: 0,
  programmaticScrollTop: null as number | null,
  scope: undefined as string | undefined,
  snapshot: null as { list: Anniversary[]; updatedAt: number } | null,
  pendingAdd: null as ReturnType<typeof readPendingAnniversaryAdd>,
  addSubmission: null as AnniversarySubmission | null,
  addedAnniversary: null as { id: string; session: ReturnType<typeof captureCoupleWriteSession> } | null,
  editRecord: null as ReturnType<typeof readPendingAnniversaryEdit>,
  editSubmission: null as AnniversarySubmission | null,
  editRestarting: false,
  rejectedEdit: null as AnniversaryEditDraft | null,
  addDraft: null as Pick<typeof closedForm, 'showAdd' | 'titleDraft' | 'dateDraft' | 'addDateFixed' | 'yearlyDraft' | 'saveUnconfirmed' | 'saveError' | 'savedDraftCleanup'> | null,
  editBaseline: null as AnniversaryFields | null,
  editCurrentSession: null as ReturnType<typeof captureCoupleWriteSession> | null,
  unloaded: false,
  midnightTimer: undefined as ReturnType<typeof setTimeout> | undefined,
  deleteRequest: null as AnniversaryDeleteRequest | null,

  onLoad(options: Record<string, string | undefined>) {
    syncTheme(this)
    const focus = options?.focus
    try {
      if (!focus) {
        const occurrenceDate = options?.date || options?.focusDate || options?.anniversaryDate || options?.occurrenceDate
        const name = options?.title || options?.focusTitle || options?.anniversaryTitle
        const scope = getAnniversaryScope()
        const day = todayKey()
        if (!scope || !name || !occurrenceDate || !isAnniversaryDate(occurrenceDate) || occurrenceDate < day) return
        const title = (/%[a-f0-9]{2}/i.test(name) ? decodeURIComponent(name) : name).trim()
        if (title) this.entryFocus = { id: '', title, scope, day, occurrenceDate, session: captureCoupleWriteSession(), scrollRevision: this.scrollRevision }
        return
      }
      const { id, scope, day, occurrenceDate } = JSON.parse(focus.startsWith('{') ? focus : decodeURIComponent(focus))
      if (typeof id !== 'string' || !id.trim() || !scope || scope !== getAnniversaryScope() ||
          day !== todayKey() || typeof occurrenceDate !== 'string' || !isAnniversaryDate(occurrenceDate) || occurrenceDate < day) return
      this.entryFocus = { id, scope, day, occurrenceDate, session: captureCoupleWriteSession(), scrollRevision: this.scrollRevision }
    } catch {
      // 无效的入口参数仍可打开列表。
    }
  },

  onShareAppMessage(): WechatMiniprogram.Page.ICustomShareContent {
    return {
      title: '看看我们的重要日子 · Ours',
      path: '/pages/home/home',
      imageUrl: '/assets/share-cover.png',
    }
  },

  onUnload() {
    this.unloaded = true
    this.closeAnniversaryCard()
    this.clearGiftHints()
    if (this.focusTimer !== undefined) clearTimeout(this.focusTimer)
    this.composeNavigation?.cancel()
    this.composeNavigation = null
    this.entryFocus = null
    this.dayMemoryNavigation = null
    this.memoryReturn = null
    this.pullDownRequest = null
    this.stopMidnightTimer()
    this.refreshVersion++
    this.pendingAdd = null
    this.addSubmission = null
    this.editRecord = null
    this.editSubmission = null
    this.rejectedEdit = null
    this.deleteRequest?.cancelConfirmation?.()
  },

  async onShow() {
    this.pageHidden = false
    this.loverNotesNavigation = null
    this.cardPreviewing = false
    this.composeNavigation?.cancel()
    this.composeNavigation = null
    // 保留隐藏后的成功回调，返回本页时再解除导航保护。
    const navigation = this.dayMemoryNavigation
    this.dayMemoryNavigation = null
    syncTheme(this)
    this.updateForToday()
    const panel = this.data.dayMemories
    if (navigation?.opened && navigation.hideVersion !== this.hideVersion && navigation.session.getCurrent() &&
        sameMemoryPanel(navigation.panel, panel) && panel?.entries.some(entry => entry.id === navigation.entryId)) {
      navigation.scrollRevision = this.scrollRevision
      this.memoryReturn = navigation
      this.setData({ dayMemories: { ...panel, selectedId: navigation.entryId } })
    }
    await this.refresh(true)
  },

  onPageScroll({ scrollTop }: WechatMiniprogram.Page.IPageScrollOption) {
    const expected = this.programmaticScrollTop
    this.programmaticScrollTop = null
    if (expected !== null && Math.abs(scrollTop - expected) <= 1) return
    this.scrollRevision++
  },

  onJumpToGroup(e: WechatMiniprogram.TouchEvent) {
    const { key } = e.currentTarget.dataset
    if (this.unloaded || !this.scope || this.scope !== getAnniversaryScope() ||
        !this.data.groupShortcuts.some(group => group.key === key)) return
    this.scrollRevision++
    this.programmaticScrollTop = null
    wx.pageScrollTo({ selector: `#anniversary-group-${key}`, duration: 0 })
  },

  onReturnToGroupShortcuts() {
    const { empty, groupShortcuts, showAdd, editingId } = this.data
    if (this.unloaded || !this.scope || this.scope !== getAnniversaryScope() ||
        empty || showAdd || editingId || !groupShortcuts.length) return
    this.scrollRevision++
    this.programmaticScrollTop = null
    wx.pageScrollTo({ selector: '#anniversary-group-shortcuts', duration: 0 })
  },

  onToggleLookup() {
    if (this.unloaded || this.pageHidden || this.scope !== getAnniversaryScope()) return
    if (this.data.lookupOpen || this.data.nameQuery) {
      this.scrollRevision++
      this.setData({ ...emptyLookup, lookupOpen: false })
    } else {
      this.setData({ lookupOpen: true })
    }
  },

  onOpenCardMenu(e: WechatMiniprogram.BaseEvent) {
    const { id } = e.currentTarget.dataset
    if (this.pageHidden || !this.scope || this.scope !== getAnniversaryScope() ||
        !this.data.list.some(item => item.id === id)) return
    if (this.data.activeMenuId !== id) lightHaptic()
    this.setData({ activeMenuId: id })
  },

  onCloseCardMenu() {
    if (this.data.activeMenuId) this.setData({ activeMenuId: '' })
  },

  onCardMenuAction(e: WechatMiniprogram.BaseEvent) {
    const { action, id } = e.currentTarget.dataset
    if (!id || id !== this.data.activeMenuId || this.pageHidden || this.scope !== getAnniversaryScope()) return
    this.onCloseCardMenu()
    switch (action) {
      case 'day': return this.onShowDayMemories(e)
      case 'history': return this.onShowHistoricalMemories(e)
      case 'occurrence': return this.onShowOccurrenceMemories(e)
      case 'copy': return this.onCopyOccurrenceDate(e)
      case 'edit': return this.onEdit(e)
      case 'delete': return this.onDelete(e)
    }
  },

  onNameLookupInput(e: WechatMiniprogram.Input) {
    if (this.unloaded || this.pageHidden || !this.scope || this.scope !== getAnniversaryScope()) return
    const nameQuery = e.detail.value
    this.scrollRevision++
    this.setData({ nameQuery, nameMatches: findAnniversaries(this.data.list, nameQuery), nameMatchId: '' })
  },

  onClearNameLookup(e: WechatMiniprogram.TouchEvent) {
    if (this.unloaded || this.pageHidden || !this.scope || this.scope !== getAnniversaryScope() ||
        e.currentTarget.dataset.query !== this.data.nameQuery) return
    this.scrollRevision++
    this.setData(emptyLookup)
  },

  onJumpToNameMatch(e: WechatMiniprogram.TouchEvent) {
    const { id, query } = e.currentTarget.dataset
    const scope = this.scope
    if (this.unloaded || this.pageHidden || !scope || scope !== getAnniversaryScope() || query !== this.data.nameQuery ||
        !this.data.nameMatches.some(item => item.id === id)) return
    const revision = ++this.scrollRevision
    this.programmaticScrollTop = null
    this.setData({ nameMatchId: id }, () => {
      if (this.unloaded || this.pageHidden || revision !== this.scrollRevision || this.data.nameMatchId !== id ||
          this.scope !== scope || getAnniversaryScope() !== scope) return
      const item = this.data.list.find(item => item.id === id)
      if (!item) return
      const cardId = id === this.data.addedAnniversaryId ? 'anniversary-just-added' : item.cardId
      wx.pageScrollTo({ selector: `#${cardId}`, duration: 0 })
    })
  },

  onEditNameMatch(e: WechatMiniprogram.TouchEvent) {
    const { id, date, query, revision } = e.currentTarget.dataset
    const { listVerified, loading, loadError, editingId, nameQuery, nameMatches, occurrenceListRevision } = this.data
    if (this.unloaded || this.pageHidden || this.dayMemoryNavigation?.session.getCurrent() || this.composeNavigation ||
        !listVerified || loading || loadError || editingId || query !== nameQuery || revision !== occurrenceListRevision ||
        !nameMatches.some(item => item.id === id && item.date === date)) return
    this.onEdit(e)
    if (this.data.editingId === id) this.onJumpToNameMatch(e)
  },

  onOpenNameMatchMemories(e: WechatMiniprogram.TouchEvent) {
    const { id, date, query, today, occurrenceDate, revision } = e.currentTarget.dataset
    const history = e.currentTarget.dataset.history === true
    const scope = this.scope
    if (this.unloaded || this.pageHidden || !scope || scope !== getAnniversaryScope() || query !== this.data.nameQuery ||
        this.data.submitting || this.data.editingId || this.hasActiveDelete() || this.dayMemoryNavigation?.session.getCurrent()) return
    const match = this.data.nameMatches.find(item => item.id === id && item.date === date)
    if (!match || !isAnniversaryDate(date) || (history && (!match.yearly || today !== todayKey()))) return
    if (occurrenceDate && (!history || !match.hasDistinctOccurrenceDay || occurrenceDate !== match.occurrenceDate ||
        revision !== this.data.occurrenceListRevision || !this.occurrenceListSession?.getCurrent())) return
    this.scrollRevision++
    this.programmaticScrollTop = null
    this.setData({ nameMatchId: id })
    return this.loadDayMemories(id, false, false, history, true, occurrenceDate)
  },

  onComposeNameMatch(e: WechatMiniprogram.TouchEvent) {
    const { id, date, query, revision } = e.currentTarget.dataset
    const scope = this.scope
    if (this.unloaded || this.pageHidden || !scope || scope !== getAnniversaryScope() ||
        this.composeNavigation || this.dayMemoryNavigation?.session.getCurrent() || this.hasActiveDelete()) return
    const matchesSource = () => this.scope === scope && this.data.listVerified && !this.data.loading &&
      !this.data.loadError && !this.data.submitting && !this.data.editingId &&
      query === this.data.nameQuery && revision === this.data.occurrenceListRevision &&
      this.data.nameMatches.some(item => item.id === id && item.date === date)
    if (!matchesSource()) return
    this.openDateComposer(date, captureCoupleWriteSession(), matchesSource)
  },

  onReturnToNameMatches(e: WechatMiniprogram.TouchEvent) {
    const { id, query } = e.currentTarget.dataset
    if (this.unloaded || this.pageHidden || !this.scope || this.scope !== getAnniversaryScope() || !id ||
        id !== this.data.nameMatchId || query !== this.data.nameQuery) return
    this.scrollRevision++
    this.programmaticScrollTop = null
    wx.pageScrollTo({ selector: '#anniversary-name-lookup', duration: 0 })
  },

  onViewAddedAnniversary(e: WechatMiniprogram.TouchEvent) {
    const { addedAnniversaryId, showAdd, editingId, submitting, deletePending } = this.data
    if (this.unloaded || showAdd || editingId || submitting || deletePending || !addedAnniversaryId ||
        e.currentTarget.dataset.id !== addedAnniversaryId || this.addedAnniversary?.id !== addedAnniversaryId ||
        !this.addedAnniversary.session.getCurrent()) return
    this.scrollRevision++
    this.programmaticScrollTop = null
    wx.pageScrollTo({ selector: '#anniversary-just-added', duration: 0 })
  },

  measureMemoryEntry(id: string, report: (position: { top: number; bottom: number; scrollTop: number }) => void) {
    if (!wx.createSelectorQuery) return
    const query = wx.createSelectorQuery()
    query.selectAll('.day-memories__entry').fields({ dataset: true, rect: true })
    query.selectViewport().scrollOffset()
    query.exec(([rows, viewport]) => {
      const row = Array.isArray(rows) && rows.find(row => row.dataset?.id === id)
      if (row && typeof row.top === 'number' && typeof row.bottom === 'number' && typeof viewport?.scrollTop === 'number') {
        report({ top: row.top, bottom: row.bottom, scrollTop: viewport.scrollTop })
      }
    })
  },

  restoreMemoryPosition(anchor: MemoryReturnAnchor | null, scrollRevision: number, refreshVersion: number) {
    const active = () => !this.unloaded && this.memoryReturn === anchor &&
      this.scrollRevision === scrollRevision && this.refreshVersion === refreshVersion && anchor?.session.getCurrent() &&
      this.data.dayMemories?.entries.some(entry => entry.id === anchor.entryId)
    if (anchor?.top === undefined || !active() || !wx.pageScrollTo) return
    const top = anchor.top
    this.measureMemoryEntry(anchor.entryId, row => {
      if (!active() || Math.abs(row.top - top) <= 1) return
      const scrollTop = Math.max(0, row.scrollTop + row.top - top)
      if (Math.abs(row.scrollTop - scrollTop) <= 1) return
      this.programmaticScrollTop = scrollTop
      wx.pageScrollTo({ scrollTop, duration: 0 })
    })
  },

  async onPullDownRefresh() {
    if (this.unloaded) return
    const request = Symbol()
    this.pullDownRequest = request
    try {
      await this.refresh(true)
    } finally {
      if (this.pullDownRequest === request) this.stopActivePullDownRefresh()
    }
  },

  stopActivePullDownRefresh() {
    if (!this.pullDownRequest) return
    this.pullDownRequest = null
    wx.stopPullDownRefresh()
  },

  onHide() {
    this.pageHidden = true
    this.loverNotesNavigation = null
    this.clearGiftHints()
    if (!this.cardPreviewing) this.closeAnniversaryCard()
    if (this.focusTimer !== undefined) clearTimeout(this.focusTimer)
    if (this.data.focusedCard) this.setData({ focusedCard: '' })
    this.onCloseCardMenu()
    this.entryFocus = null
    this.hideVersion++
    this.scrollRevision++
    this.programmaticScrollTop = null
    this.deleteRequest?.cancelConfirmation?.()
    this.stopActivePullDownRefresh()
    this.stopMidnightTimer()
    const panel = this.data.dayMemories
    if (panel?.status === 'loading' && panel.refreshCount === undefined) {
      this.closeDayMemories()
    } else {
      const revision = ++this.memoryVersion
      if (panel) this.setData({ dayMemories: { ...panel, revision, status: 'stale' } })
    }
  },

  stopMidnightTimer() {
    if (this.midnightTimer === undefined) return
    clearTimeout(this.midnightTimer)
    this.midnightTimer = undefined
  },

  updateForToday() {
    if (this.unloaded) return
    this.stopMidnightTimer()
    this.syncScope()
    const now = new Date()
    const today = todayKey(now)
    if (this.snapshot) this.renderList(this.snapshot.list, today)
    else this.setData({ romanticMilestone: this.currentRomanticMilestone(this.data.list, today) })
    this.syncDefaultAddDate(today)
    const nextMidnight = Date.parse(`${today}T00:00:00+08:00`) + DAY_MS
    this.midnightTimer = setTimeout(() => this.updateForToday(), Math.max(1, nextMidnight - now.getTime()))
  },

  syncDefaultAddDate(today = todayKey()) {
    const { showAdd, addDateFixed, dateDraft, submitting } = this.data
    if (showAdd && !addDateFixed && !submitting && dateDraft !== today) this.setData({ dateDraft: today })
  },

  async onRetryRefresh(e?: WechatMiniprogram.BaseEvent) {
    const { loading, listRefreshRevision, loadError, deleteUnconfirmed, deleteNeedsRefresh,
      editConflict, editCurrent, editingId, editingMissing } = this.data
    if (this.unloaded || this.pageHidden || loading) return
    if (e) {
      const { refreshRevision, editId } = e.currentTarget.dataset
      const available = editId ? editId === editingId && editConflict && !editCurrent :
        (loadError && (!editConflict || editingMissing)) || deleteUnconfirmed || deleteNeedsRefresh
      if (!available || refreshRevision !== listRefreshRevision || this.scope !== getAnniversaryScope()) return
    }
    await this.refresh(true)
  },

  hasActiveDelete() {
    const request = this.deleteRequest
    if (!request) return false
    if (request.session.getCurrent()) return true
    request.cancelConfirmation?.()
    this.releaseDelete(request)
    return false
  },

  releaseDelete(request: AnniversaryDeleteRequest) {
    if (this.deleteRequest !== request) return
    this.deleteRequest = null
    if (!this.unloaded && this.data.deletePending) this.setData({ deletePending: false })
  },

  syncScope() {
    const scope = getAnniversaryScope()
    this.hasActiveDelete()
    if (this.scope === scope) {
      this.releaseStaleAddSubmission()
      if (this.editSubmission && !this.editSubmission.session.getCurrent()) {
        this.editSubmission = null
        this.setData({ submitting: false })
      }
      this.syncDeletedAdd(scope)
      this.syncSettledEdit(scope)
      // 账号切出再切回时，缓存作用域相同，但旧面板及其游标已失效。
      if (this.dayMemorySession && !this.dayMemorySession.getCurrent()) this.closeDayMemories()
      if (this.addedAnniversary && !this.addedAnniversary.session.getCurrent()) {
        this.addedAnniversary = null
        this.setData({ addedAnniversaryId: '' })
      }
      if (this.editCurrentSession && !this.editCurrentSession.getCurrent()) {
        this.editCurrentSession = null
        this.setData({ editCurrent: null })
      }
      return scope
    }
    this.editCurrentSession = null
    this.addedAnniversary = null
    this.dayMemoryNavigation = null
    this.milestoneDraft = null
    this.clearGiftHints()
    this.closeAnniversaryCard()
    this.closeDayMemories()
    this.scope = scope
    this.addDraft = null
    this.editBaseline = null
    this.pendingAdd = readPendingAnniversaryAdd(scope)
    this.addSubmission = null
    this.editRecord = readPendingAnniversaryEdit(scope)
    this.editSubmission = null
    this.editRestarting = false
    this.rejectedEdit = null
    this.snapshot = readAnniversaryListCache(scope)
    const pending = this.pendingAdd
    this.setData({
      ...closedForm,
      ...emptyLookup,
      lookupOpen: false,
      activeMenuId: '',
      addedAnniversaryId: '',
      loadError: '',
      listVerified: false,
      deleteUnconfirmed: false,
      deleteNeedsRefresh: false,
      submitting: false,
      ...(pending ? {
        showAdd: true, titleDraft: pending.titleDraft, dateDraft: pending.date,
        addDateFixed: true, yearlyDraft: pending.yearly, saveUnconfirmed: true,
        ...(pending.creationDeleted ? deletedAddCleanup : {}),
      } : {}),
    })
    const edit = this.editRecord
    if (edit) {
      const { showAdd, titleDraft, dateDraft, addDateFixed, yearlyDraft, saveUnconfirmed, saveError, savedDraftCleanup } = this.data
      this.addDraft = { showAdd, titleDraft, dateDraft, addDateFixed, yearlyDraft, saveUnconfirmed, saveError, savedDraftCleanup }
      this.editBaseline = edit.baseline
      this.setData({ ...closedForm, editingId: edit.anniversaryId,
        titleDraft: edit.draft.title, dateDraft: edit.draft.date, yearlyDraft: edit.draft.yearly,
        ...(edit.mode === 'saved' ? savedEditCleanup : edit.mode === 'draft' ? this.editDraftStatus(edit) : { editPending: edit.mode }),
      })
    }
    this.renderList(this.snapshot?.list ?? [])
    this.syncSettledEdit(scope)
    return scope
  },

  syncDeletedAdd(scope: string) {
    const pending = this.pendingAdd
    if (!pending || pending.creationDeleted || this.addSubmission || this.data.editingId) return
    const stored = readPendingAnniversaryAdd(scope, pending)
    if (!stored?.creationDeleted) return
    this.pendingAdd = stored
    this.setData({ ...deletedAddCleanup, showAdd: true, addDateFixed: true,
      titleDraft: stored.titleDraft, dateDraft: stored.date, yearlyDraft: stored.yearly })
  },

  syncSettledEdit(scope: string) {
    const edit = this.editRecord
    if (this.editSubmission || (edit?.mode !== 'once' && edit?.mode !== 'legacy')) return
    const deleted = readDeletedAnniversaryEdit(scope, edit)
    if (deleted) {
      if (this.snapshot?.list.some(item => item.id === deleted.anniversaryId)) this.applyMutation(deleted.anniversaryId)
      if (this.rejectedEdit !== deleted) this.showRejectedEditStorageRetry(deleted, editStorageError)
      return
    }
    const stored = readPendingAnniversaryEdit(scope)
    if (stored?.mode !== 'saved' || stored.requestId !== edit.requestId || stored.anniversaryId !== edit.anniversaryId) return
    this.editRecord = stored
    this.rejectedEdit = null
    this.setData({ ...savedEditCleanup, editPending: '', editStorageRetry: false })
  },

  currentRomanticMilestone(records: Pick<Anniversary, 'date' | 'title'>[], today = todayKey()) {
    return this.scope ? nextRomanticMilestone(getCouple?.()?.startDate, today, records) : null
  },

  renderList(records: Anniversary[], today = todayKey(), recentAddId?: string) {
    const todayEpoch = Date.parse(`${today}T00:00:00Z`)
    const list = records.map(record => anniversaryView(record, today, todayEpoch))
      .sort((a, b) => {
        const first = a.daysLeft
        const second = b.daysLeft
        const order = first !== null && second !== null && first < 0 && second < 0
          ? second - first : anniversaryOrder(first) - anniversaryOrder(second)
        return order || a.date.localeCompare(b.date) || a.id.localeCompare(b.id)
      })
    const dated = list.filter(item => item.daysLeft !== null)
    dated.forEach((item, index) => {
      item.memoryNeighbors = ([-1, 1] as const).flatMap(step => {
        const neighbor = dated[index + step]
        if (!neighbor) return []
        const { id, date, title } = neighbor
        return [{ id, date, title, step }]
      })
    })
    const groups: typeof this.data.groupShortcuts = []
    let upcomingWeekCount = 0
    for (const { groupKey: key, groupTitle: title, daysLeft } of list) {
      if (daysLeft !== null && daysLeft >= 0 && daysLeft < 7) upcomingWeekCount++
      const last = groups[groups.length - 1]
      if (last?.key === key) last.count++
      else groups.push({ key, title, count: 1 })
    }
    const updatedAt = this.snapshot?.updatedAt
    const listUpdatedAt = updatedAt
      ? new Date(updatedAt + 8 * 3600000).toISOString().slice(0, 16).replace('T', ' ')
      : ''
    const { editingId, dayMemories, nameQuery, nameMatchId } = this.data
    const nameMatches = findAnniversaries(list, nameQuery)
    const addedAnniversaryId = recentAddId ?? this.data.addedAnniversaryId
    const addedStillListed = addedAnniversaryId && list.some(item => item.id === addedAnniversaryId)
    if (addedAnniversaryId && !addedStillListed) this.addedAnniversary = null
    if (dayMemories && !list.some(item => item.id === dayMemories.id && item.date === dayMemories.anniversaryDate &&
        (!dayMemories.history || (item.yearly && dayMemories.date === today &&
          (dayMemories.occurrenceDate
            ? item.hasDistinctOccurrenceDay && item.occurrenceDate === dayMemories.occurrenceDate
            : dayMemories.historyMonthDay === historyMonthDayFor(item, today)))))) {
      this.closeDayMemories()
    }
    this.occurrenceListSession = this.scope && list.some(item => item.occurrenceDate)
      ? captureCoupleWriteSession() : null
    const editingMissing = !!editingId && !list.some(item => item.id === editingId)
    this.setData({
      list,
      romanticMilestone: this.currentRomanticMilestone(list, today),
      historyBusinessDate: today,
      occurrenceListRevision: this.data.occurrenceListRevision + 1,
      nameMatches,
      nameMatchId: nameMatches.some(item => item.id === nameMatchId) ? nameMatchId : '',
      groupShortcuts: list.length >= 5 && groups.length > 1 ? groups : [],
      upcomingWeekCount,
      addedAnniversaryId: addedStillListed ? addedAnniversaryId : '',
      empty: list.length === 0,
      listUpdatedAt,
      editingMissing,
      ...(editingMissing ? { titleDraft: this.data.titleDraft } : {}),
    })
    this.refreshGiftHints(list[0])
  },

  giftTarget: '',
  giftRead: null as symbol | null,
  loverNotesNavigation: null as symbol | null,
  cardPreviewing: false,
  milestoneDraft: null as { title: string; date: string } | null,
  clearGiftHints() {
    this.giftTarget = ''
    this.giftRead = null
    if (this.data.giftHints.length) this.setData({ giftHints: [] })
  },
  refreshGiftHints(next?: AnnVO) {
    const scope = this.scope
    const days = next?.daysLeft
    if (!scope || !next || days == null || days < 0 || days > 14 || this.pageHidden || this.unloaded) return this.clearGiftHints()
    const target = JSON.stringify([scope, next.id, next.occurrenceDate])
    if (this.giftTarget === target) return
    this.clearGiftHints()
    this.giftTarget = target
    const request = Symbol()
    this.giftRead = request
    const isCurrent = () => !this.pageHidden && !this.unloaded && this.giftRead === request && scope === getAnniversaryScope()
    void readPartnerNoteHints('gift', isCurrent).then(giftHints => {
      if (giftHints.length && isCurrent()) this.setData({ giftHints })
    })
  },
  openGiftNotes() {
    if (this.pageHidden || this.unloaded || this.loverNotesNavigation || this.scope !== getAnniversaryScope() || !this.data.giftHints.length) return
    const navigation = Symbol()
    this.loverNotesNavigation = navigation
    const unlock = () => { if (this.loverNotesNavigation === navigation) this.loverNotesNavigation = null }
    try { wx.navigateTo({ url: '/subpages/lover-notes/lover-notes', fail: unlock, complete: unlock }) }
    catch { unlock() }
  },
  openAnniversaryCard(event: WechatMiniprogram.BaseEvent) {
    if (this.unloaded || this.pageHidden || !this.scope || this.scope !== getAnniversaryScope() ||
        this.data.anniversaryCard || this.data.editingId || this.data.showAdd || this.data.submitting || this.hasActiveDelete()) return
    const { id, milestoneDate } = event.currentTarget.dataset
    const milestone = this.currentRomanticMilestone(this.data.list)
    const item = milestoneDate ? (milestone?.date === milestoneDate ? milestone : null) : this.data.list.find(record => record.id === id)
    const date = item && (('occurrenceDate' in item && item.occurrenceDate) || item.date)
    if (!item || !date || !isAnniversaryDate(date)) return
    this.onCloseCardMenu()
    const anniversaryCardAttempt = openCuratedSheet(this, () => this.closeAnniversaryCard())
    this.setData({ anniversaryCard: { title: item.title, date }, anniversaryCardAttempt })
  },
  onAnniversaryCardReady: onCuratedSheetReady,
  onAnniversaryCardPreviewStart() { this.cardPreviewing = !!this.data.anniversaryCard },
  onAnniversaryCardPreviewCancel() { this.cardPreviewing = false },
  closeAnniversaryCard() {
    cancelCuratedSheet(this)
    this.cardPreviewing = false
    if (this.data.anniversaryCard) this.setData({ anniversaryCard: null, anniversaryCardAttempt: 0 })
  },

  focusEntryCard(focus: AnniversaryEntryFocus, version: number) {
    const { id, scope, day, occurrenceDate, session, scrollRevision } = focus
    if (this.unloaded || this.refreshVersion !== version || this.entryFocus !== focus) return
    this.entryFocus = null
    if (this.scrollRevision !== scrollRevision || day !== todayKey() || this.scope !== scope ||
        getAnniversaryScope() !== scope || !session.getCurrent()) return
    const days = (Date.parse(occurrenceDate) - Date.parse(day)) / DAY_MS
    const candidates = this.data.list.filter(row => id ? row.id === id : row.title === focus.title && row.daysLeft === days)
    const item = candidates.length === 1 ? candidates[0] : null
    if (!item || item.daysLeft === null || item.daysLeft < 0) return
    const todayEpoch = Date.parse(`${day}T00:00:00Z`)
    if (todayEpoch + item.daysLeft * DAY_MS !== Date.parse(`${occurrenceDate}T00:00:00Z`)) return
    const cardId = item.id === this.data.addedAnniversaryId ? 'anniversary-just-added' : item.cardId
    this.scrollRevision++
    this.programmaticScrollTop = null
    const smooth = !!focus.title || days > 0
    if (smooth) {
      this.setData({ focusedCard: item.id })
      this.focusTimer = setTimeout(() => {
        this.focusTimer = undefined
        if (!this.unloaded && this.data.focusedCard === item.id) this.setData({ focusedCard: '' })
      }, 2400)
    }
    wx.pageScrollTo({ selector: `#${cardId}`, duration: smooth ? 320 : 0 })
  },

  async refresh(checkSession = false) {
    if (this.unloaded) return
    const version = ++this.refreshVersion
    const anchor = checkSession ? this.memoryReturn : null
    const restore = anchor ? () => this.restoreMemoryPosition(anchor, anchor.scrollRevision, version) : undefined
    const active = () => !this.unloaded && version === this.refreshVersion
    let session: ReturnType<typeof captureCoupleWriteSession> | undefined
    let requestScope: string | undefined
    const canApply = () => {
      if (!active()) return false
      const scope = this.syncScope()
      // 切回原账号时缓存作用域相同，旧列表请求仍已失效。
      if (!session || session.getCurrent()) {
        this.syncSavedDraftCleanup(scope)
        return true
      }
      const loadError = scope !== requestScope || !this.snapshot ? '当前会话已变化，请重试刷新' : this.data.loadError
      this.setData({ loading: false, loadError })
      return false
    }
    this.syncSavedDraftCleanup(this.syncScope())
    const memoryVersion = this.memoryVersion
    this.editCurrentSession = null
    this.setData({ loading: true, listVerified: false, editCurrent: null })
    let list: Anniversary[]
    try {
      if (checkSession) {
        await getAppInstance().waitBoot()
        if (!active()) return
        const ready = await ensureCloudReady(active)
        if (!active()) return
        this.syncScope()
        if (!ready) throw new Error('暂时连不上，请重试')
      }
      requestScope = this.syncScope()
      session = captureCoupleWriteSession()
      list = await listAnniversaries()
      if (!canApply()) {
        if (active()) this.entryFocus = null
        return
      }
      this.snapshot = { list, updatedAt: cacheAnniversaryList(requestScope, list) }
      // 保存时可能只看到较早的列表，等成功回查确认定位目标。
      const panel = this.data.dayMemories
      this.renderList(list, todayKey(), this.addedAnniversary?.id)
      const returnToLookup = anchor?.nameQuery && sameMemoryPanel(anchor.panel, panel) && !this.data.dayMemories
        ? () => {
          if (!active() || !anchor.session.getCurrent() || anchor.scrollRevision !== this.scrollRevision ||
              anchor.nameQuery !== this.data.nameQuery || this.data.dayMemories || this.data.empty) return
          wx.pageScrollTo({ selector: '#anniversary-name-lookup', duration: 0 })
        }
        : restore
      const item = this.data.editConflict && this.data.list.find(row => row.id === this.data.editingId)
      const editCurrent = item ? { title: item.title, date: item.date, yearly: item.yearly } : null
      this.editCurrentSession = editCurrent ? session : null
      const focus = this.entryFocus
      const couple = session.getCurrent()?.couple
      this.setData({
        loadError: '', loading: false, listVerified: true, editCurrent, deleteUnconfirmed: false, deleteNeedsRefresh: false,
        nameComposeStartDate: couple ? couple.startDate ?? '1970-01-01' : '',
      }, focus ? () => {
        this.focusEntryCard(focus, version)
      } : returnToLookup)
    } catch (err) {
      if (active()) this.entryFocus = null
      if (!canApply()) return
      const msg = err instanceof Error ? err.message : ''
      this.setData({ loadError: msg || '加载失败', listRefreshRevision: version, loading: false }, restore)
      return
    } finally {
      // 新的列表刷新接手重编的等待状态，只有当前刷新可以解除。
      if (active() && this.editRestarting) {
        this.editRestarting = false
        this.setData({ submitting: false })
      }
    }
    const panel = this.data.dayMemories
    if (checkSession && panel && memoryVersion === this.memoryVersion) {
      await this.loadDayMemories(panel.id, true, false, panel.history)
    }
    return list
  },

  applyMutation(id: string, saved?: Anniversary) {
    const list = (this.snapshot?.list ?? []).filter(item => item.id !== id)
    if (saved) list.push(saved)
    const updatedAt = this.snapshot?.updatedAt ?? 0
    this.snapshot = { list, updatedAt }
    if (updatedAt && this.scope) cacheAnniversaryList(this.scope, list, updatedAt)
    this.renderList(list)
  },

  closeDayMemories(e?: WechatMiniprogram.BaseEvent) {
    const panel = this.data.dayMemories
    if (this.unloaded || !panel || (e && e.currentTarget.dataset.revision !== panel.revision)) return
    this.dayMemorySession = null
    this.memoryReturn = null
    this.legacyHistoryEntries = null
    this.memoryVersion++
    this.setData({ dayMemories: null, failedDayMemoryCovers: {} })
  },

  onShowDayMemories(e: WechatMiniprogram.BaseEvent) {
    const { id, date } = e.currentTarget.dataset
    if (date !== this.data.list.find(item => item.id === id)?.date) return
    if (this.data.dayMemories?.id === id) lightHaptic()
    return this.loadDayMemories(id)
  },

  onShowHistoricalMemories(e: WechatMiniprogram.BaseEvent) {
    const { id, date, today } = e.currentTarget.dataset
    if (today !== todayKey() || date !== this.data.list.find(item => item.id === id)?.date) return
    if (this.data.dayMemories?.id === id) lightHaptic()
    return this.loadDayMemories(id, false, false, true)
  },

  onShowOccurrenceMemories(e: WechatMiniprogram.BaseEvent) {
    const { id, revision } = e.currentTarget.dataset
    if (this.data.occurrenceListRevision !== revision || this.data.historyBusinessDate !== todayKey() ||
        this.scope !== getAnniversaryScope() || !this.occurrenceListSession?.getCurrent()) return
    const item = this.data.list.find(row => row.id === id)
    if (!item?.hasDistinctOccurrenceDay) return
    return this.loadDayMemories(id, false, false, true, false, item.occurrenceDate)
  },

  onShowNeighborDayMemories(e: WechatMiniprogram.BaseEvent) {
    const scope = this.scope
    if (this.unloaded || this.pageHidden || !scope || this.syncScope() !== scope ||
        this.data.submitting || this.data.editingId || this.hasActiveDelete() || this.dayMemoryNavigation?.session.getCurrent()) return
    const { id, date, step, revision } = e.currentTarget.dataset
    const panel = this.data.dayMemories
    if (!panel || panel.revision !== revision) return
    const current = this.data.list.find(item => item.id === panel.id)
    const neighbor = current?.memoryNeighbors?.find(item => item.step === step)
    // 只打开按钮标明的日期；列表重排后不替用户改选新邻项。
    if (!neighbor || neighbor.id !== id || neighbor.date !== date) return
    if (this.data.nameMatchId === panel.id && this.data.nameMatches.some(match => match.id === neighbor.id)) {
      this.setData({ nameMatchId: neighbor.id })
    }
    return this.loadDayMemories(neighbor.id, false, false, false, true)
  },

  onSwitchDayMemories(e: WechatMiniprogram.BaseEvent) {
    const scope = this.scope
    if (this.unloaded || !scope || this.syncScope() !== scope || this.dayMemoryNavigation?.session.getCurrent()) return
    const { revision, today } = e.currentTarget.dataset
    const { dayMemories: panel, nameMatchId } = this.data
    if (panel?.status !== 'ready' || panel.revision !== revision || today !== todayKey() ||
        (panel.entries.length < 4 && panel.id !== nameMatchId)) return
    const item = this.data.list.find(row => row.id === panel.id)
    if (!item?.yearly || item.date !== panel.anniversaryDate || (panel.history && panel.date !== today)) return
    return this.loadDayMemories(panel.id, false, false, !panel.history, true)
  },

  onSelectMemoryYear(e: WechatMiniprogram.PickerChange) {
    if (this.unloaded || this.pageHidden || this.scope !== getAnniversaryScope() ||
        !this.dayMemorySession?.getCurrent() || this.dayMemoryNavigation?.session.getCurrent() ||
        this.data.submitting || this.data.editingId || this.hasActiveDelete()) return
    const panel = this.data.dayMemories
    if (!panel?.history || panel.date !== todayKey() || panel.revision !== e.currentTarget.dataset.revision ||
        (panel.status !== 'ready' && panel.status !== 'partial')) return
    const year = panel.years?.[Number(e.detail.value)]
    if (year === undefined || !panel.yearAnchors?.[year]) return
    this.scrollRevision++
    this.programmaticScrollTop = null
    wx.pageScrollTo?.({ selector: `#anniversary-memory-year-${year}`, duration: 0 })
  },

  onRefreshEmptyDayMemories(e: WechatMiniprogram.BaseEvent) {
    const panel = this.data.dayMemories
    if (panel?.status !== 'ready' || panel.entries.length || panel.revision !== e.currentTarget.dataset.revision) return
    return this.loadDayMemories(panel.id, true, false, panel.history)
  },

  onRetryDayMemories(e: WechatMiniprogram.BaseEvent) {
    const panel = this.data.dayMemories
    if (panel?.status !== 'error' || panel.revision !== e.currentTarget.dataset.revision) return
    return this.loadDayMemories(panel.id, true, false, panel.history)
  },

  onRetryStaleDayMemories(e: WechatMiniprogram.BaseEvent) {
    const { dayMemories: panel, loading, loadError } = this.data
    if (loading || loadError || panel?.status !== 'stale' || panel.revision !== e.currentTarget.dataset.revision) return
    return this.loadDayMemories(panel.id, true, false, panel.history)
  },

  onRetryMemoryAnniversaryList(e: WechatMiniprogram.BaseEvent) {
    if (this.unloaded) return
    const { revision, refreshRevision } = e.currentTarget.dataset
    const panel = this.data.dayMemories
    if (!panel || panel.status !== 'stale' || panel.revision !== revision ||
        this.data.listRefreshRevision !== refreshRevision || this.data.loading || !this.data.loadError) return
    const scope = this.scope
    if (!scope || this.syncScope() !== scope || this.data.dayMemories?.revision !== revision) return
    return this.onRetryRefresh()
  },

  onLoadMoreDayMemories(e: WechatMiniprogram.BaseEvent) {
    const panel = this.data.dayMemories
    if (!panel || panel.moreRevision !== e.currentTarget.dataset.revision) return
    return this.loadDayMemories(panel.id, false, true, panel.history)
  },

  onCopyOccurrenceDate(e: WechatMiniprogram.BaseEvent) {
    const { id, revision, query } = e.currentTarget.dataset
    const session = this.occurrenceListSession
    const hideVersion = this.hideVersion
    const isCurrent = () => !this.unloaded && !this.pageHidden && this.hideVersion === hideVersion &&
      this.data.occurrenceListRevision === revision && this.data.historyBusinessDate === todayKey() &&
      this.scope === getAnniversaryScope() && !!session?.getCurrent() &&
      (query === undefined || (query === this.data.nameQuery && this.data.nameMatches.some(item => item.id === id)))
    if (!isCurrent() || this.data.editingId === id) return
    const date = this.data.list.find(item => item.id === id)?.occurrenceDate
    if (!date) return
    const request = ++this.dateCopyRequest
    copyDateToClipboard(date, () => this.dateCopyRequest === request && isCurrent())
  },

  onCopyMemoryDate(e: WechatMiniprogram.BaseEvent) {
    if (this.unloaded || !this.syncScope()) return
    const { revision } = e.currentTarget.dataset
    const panel = this.data.dayMemories
    if (!panel || panel.revision !== revision || (panel.status !== 'ready' && !(panel.status === 'partial' && panel.entries.length)) ||
        (panel.history && panel.date !== todayKey())) return
    const session = this.dayMemorySession
    if (!session?.getCurrent()) return
    const request = ++this.dateCopyRequest
    copyDateToClipboard(panel.dateLabel, () => this.dateCopyRequest === request && !this.unloaded &&
      this.data.dayMemories?.revision === revision && !!session.getCurrent())
  },

  async loadDayMemories(id: string, refresh = false, more = false, history = false, reveal = false,
    requestedOccurrenceDate?: string) {
    if (this.unloaded || this.pageHidden || this.data.submitting || this.data.editingId || this.hasActiveDelete()) return
    const scope = this.scope
    if (!scope || this.syncScope() !== scope) return
    const item = this.data.list.find(row => row.id === id)
    if (!item || item.daysLeft === null) return
    const anniversaryDate = item.date
    if (history && !item.yearly) return
    const date = history ? todayKey() : anniversaryDate
    const panel = this.data.dayMemories
    const occurrenceDate = requestedOccurrenceDate ?? ((refresh || more) ? panel?.occurrenceDate : undefined)
    if (occurrenceDate && (!history || !item.hasDistinctOccurrenceDay || occurrenceDate !== item.occurrenceDate)) return
    const historyMonthDay = occurrenceDate?.slice(5) ?? (history ? historyMonthDayFor(item, date) : undefined)
    const current = sameMemoryPanel({ id, date, anniversaryDate, history, occurrenceDate }, panel) ? panel : null
    let position = more ? current?.continuation : undefined
    if (more && (!position || current?.status !== 'partial' || current.loadingMore)) return
    if (!more && current && !refresh) {
      if (reveal) wx.pageScrollTo?.({ selector: '#anniversary-day-memories', duration: 0 })
      return
    }

    if (!current) this.memoryReturn = null
    const anchor = this.memoryReturn
    const refreshVersion = this.refreshVersion
    const session = captureCoupleWriteSession()
    this.dayMemorySession = session
    const version = ++this.memoryVersion
    const restore = !more && anchor ? () => {
      if (version === this.memoryVersion) this.restoreMemoryPosition(anchor, anchor.scrollRevision, refreshVersion)
    } : undefined
    const active = () => {
      if (this.unloaded || version !== this.memoryVersion || this.syncScope() !== scope || version !== this.memoryVersion) return false
      if (history && date !== todayKey()) {
        this.closeDayMemories()
        return false
      }
      return true
    }
    const entries = more && current ? [...current.entries] : []
    const retained = current?.entries ?? []
    const refreshCount = refresh && current
      ? current.refreshCount ?? (current.status === 'loading' ? undefined : retained.length)
      : undefined
    const targetCount = refreshCount ?? 0
    const targetOffset = refresh ? current?.scannedOffset ?? 0 : 0
    let scannedOffset = current?.scannedOffset ?? 0
    const fresh = refresh
    const seen = new Set(entries.map(entry => entry.id))
    const reachedSelection = () => !anchor || seen.has(anchor.entryId)
    const selectedId = (items: DayMemoryEntry[]) => anchor && items.some(entry => entry.id === anchor.entryId) ? anchor.entryId : ''
    const previewKey = (entry: DayMemoryEntry) => `${entry.year ?? ''}:${entry.title}`
    const positionByPreview = new Map(entries.map((entry, index) => [previewKey(entry), index]))
    const append = (entry: DayMemoryEntry) => {
      if (seen.has(entry.id)) return
      seen.add(entry.id)
      const key = previewKey(entry)
      const earlier = positionByPreview.get(key)
      if (earlier === undefined) {
        positionByPreview.set(key, entries.length)
      } else {
        if (!entries[earlier].listPosition) entries[earlier] = { ...entries[earlier], listPosition: earlier + 1 }
        entry.listPosition = entries.length + 1
      }
      entries.push(entry)
    }
    // 分页不换卡片的事件代次，否则等待下一页时会丢掉对已有条目的点击。
    const revision = more && current ? current.revision : version
    const scrollRevision = this.scrollRevision
    const revealPanel = reveal ? () => {
      if (this.scrollRevision !== scrollRevision || this.data.dayMemories?.revision !== revision || !active()) return
      wx.pageScrollTo?.({ selector: '#anniversary-day-memories', duration: 0 })
    } : undefined
    const [year, month] = date.split('-').map(Number)
    const [historyMonth, historyDay] = (historyMonthDay || date.slice(5)).split('-').map(Number)
    const historyTitle = occurrenceDate ? '本次同日' : historyMonthDay ? '往年同日' : '往年今天'
    const dateLabel = history ? `${historyTitle} · ${historyMonth} 月 ${historyDay} 日` : `原始日期 ${date}`
    const couple = session.getCurrent()?.couple
    const query = { id, date, anniversaryDate, history, dateLabel, revision, moreRevision: version,
      ...(history ? { ...(occurrenceDate ? { occurrenceDate } : {}), historyMonthDay }
        : { canCompose: !!couple && canComposeOnDate(date, couple.startDate) }),
    }
    if (!more) this.legacyHistoryEntries = null
    this.setData({ ...(!current ? { failedDayMemoryCovers: {} } : {}), dayMemories: more && current
      ? { ...current, moreRevision: version, loadingMore: true, moreError: false }
      : { ...query, status: 'loading', entries: retained, selectedId: selectedId(retained), refreshCount, scannedOffset } }, revealPanel ?? restore)
    const markChanged = () => {
      const shown = retained.length ? retained : entries
      this.setData({ dayMemories: {
        ...query, status: 'stale', entries: shown, selectedId: selectedId(shown), timelineChanged: true, scannedOffset,
      } }, restore)
    }
    let status: DayMemories['status'] = 'partial'
    let next: DayMemories['continuation'] = null
    try {
      const pageSize = history ? HISTORY_PAGE_SIZE : MEMORY_PAGE_SIZE
      const pageBudget = Math.max(MEMORY_PAGE_BUDGET, 1 + Math.ceil(targetCount / pageSize), Math.ceil(targetOffset / pageSize))
      for (let index = 0; index < pageBudget; index++) {
        next = null
        const exact = position && 'cursor' in position ? position : null
        if (history) {
          const localOffset = position && 'historyOffset' in position ? position.historyOffset : 0
          const local = localOffset ? this.legacyHistoryEntries : null
          let page = local ? null : await readHistoricalMemories(session.coupleId, date, exact, historyMonthDay)
          if (!active()) return
          if (historyMonthDay && !local && (!page || Array.isArray(page) || page.historyMonthDay !== historyMonthDay)) {
            if (exact) { markChanged(); return }
            page = await readLegacyHistory(date, historyMonthDay, active)
            if (!active()) return
          }
          if (!page || Array.isArray(page)) {
            if (exact) { markChanged(); return }
            const all = local ?? historyMemoryEntries(page ?? [], date, session.role, historyMonthDay, true).sort((a, b) => b.year - a.year)
            this.legacyHistoryEntries = all
            const anchorIndex = !more && anchor ? all.findIndex(entry => entry.id === anchor.entryId) : -1
            const end = Math.max(localOffset + Math.max(HISTORY_PAGE_SIZE, targetCount), anchorIndex + 1)
            all.slice(localOffset, end).forEach(append)
            if (end >= all.length) status = 'ready'
            else next = { historyOffset: end }
            break
          }
          if (page.changed || page.date !== date || (exact && page.timelineVersion !== exact.version)) { markChanged(); return }
          historyMemoryEntries(page.items, date, session.role, historyMonthDay).forEach(append)
          if (!page.nextCursor) status = 'ready'
          else next = { cursor: page.nextCursor, version: page.timelineVersion }
          if (!next || (entries.length >= targetCount && reachedSelection())) break
        } else {
          const legacy = position && 'offset' in position ? position : null
          let page = legacy
            ? await listMomentsPage({ year, month, limit: MEMORY_PAGE_SIZE, skip: legacy.offset, fresh })
            : await listMomentsPage({ year, month, limit: MEMORY_PAGE_SIZE, dayMemoryDate: date, dayMemoryIncludeVoice: true,
              dayMemoryIncludeCover: true, dayMemoryCursor: exact?.cursor, expectedTimelineVersion: exact?.version, fresh })
          if (!active()) return
          const matchedDate = 'matchedDate' in page && page.matchedDate === date
          if (page.timelineChanged || (exact && (!matchedDate || page.timelineVersion !== exact.version))) {
            markChanged()
            return
          }
          const timelineVersion = page.timelineVersion
          const exactDay = matchedDate && typeof timelineVersion === 'number' && Number.isInteger(timelineVersion)
          if (!legacy && !exactDay && matchedDate) {
            // An older exact-day endpoint may omit its version or cursor. Restart on its offset route.
            page = await listMomentsPage({ year, month, limit: MEMORY_PAGE_SIZE, skip: 0, fresh })
            if (!active()) return
          }
          if (legacy && page.total !== legacy.total) {
            markChanged()
            return
          }
          const role = session.getCurrent()?.role
          for (const moment of page.items) {
            if (moment.momentDate !== date || moment.kind === 'system') continue
            const content = exactDay ? moment.content : (moment.content || '').trim().replace(/\s+/g, ' ')
            const mediaLabel = dayMemoryMedia(moment).join(' · ')
            const authorLabel = dayMemoryAuthorLabel(role, moment.authorRole)
            append({ id: moment.id, title: memoryTitle(content) || `第 ${entries.length + 1} 条回忆`,
              coverUrl: dayMemoryCover(moment),
              ...(mediaLabel ? { mediaLabel } : {}), ...(authorLabel ? { authorLabel } : {}) })
          }
          if (exactDay) {
            scannedOffset = 0
            if (!page.hasMore) status = 'ready'
            else if (page.nextCursor && Number.isFinite(page.nextCursor.createdAt)) {
              next = { cursor: page.nextCursor, version: timelineVersion }
            }
            if (!next || (entries.length >= targetCount && reachedSelection())) break
          } else {
            const scannedCount = page.scannedCount ?? page.items.length
            scannedOffset = (legacy?.offset ?? 0) + scannedCount
            const lastDate = page.items[page.items.length - 1]?.momentDate
            if ((!page.hasMore && scannedOffset === page.total) || (lastDate && lastDate < date)) status = 'ready'
            else if (scannedCount && page.total !== undefined && scannedOffset < page.total) next = { offset: scannedOffset, total: page.total }
            if (!next || (index + 1 >= MEMORY_PAGE_BUDGET && entries.length >= targetCount && scannedOffset >= targetOffset && reachedSelection())) break
          }
        }
        position = next
      }
      // Only a complete read can retire a missing return anchor. A partial page may still contain it later.
      if (!more && anchor && this.memoryReturn === anchor && status === 'ready' && !reachedSelection()) this.memoryReturn = null
      const confirmedId = selectedId(entries)
      const reopenId = entries.findIndex(entry => entry.id === confirmedId) >= 3 ? confirmedId : ''
      const yearAnchors = new Map<number, string>()
      if (history) {
        for (const entry of entries) {
          if (entry.year !== undefined && !yearAnchors.has(entry.year)) yearAnchors.set(entry.year, entry.id)
        }
      }
      const yearNavigation = yearAnchors.size > 1
        ? { years: Array.from(yearAnchors.keys()), yearAnchors: Object.fromEntries(yearAnchors) }
        : {}
      this.setData({ dayMemories: { ...query, status, entries, ...yearNavigation, selectedId: confirmedId, reopenId, continuation: next, scannedOffset } }, restore)
    } catch {
      const shown = retained.length ? retained : entries
      if (active()) this.setData({ dayMemories: more && current
        ? { ...current, moreRevision: version, loadingMore: false, moreError: true }
        : { ...query, status: 'error', entries: shown, selectedId: selectedId(shown), refreshCount, scannedOffset: targetOffset } }, restore)
    }
  },

  onDayMemoryCoverError(e: WechatMiniprogram.BaseEvent) {
    const { id, revision, cover } = e.currentTarget.dataset
    const { dayMemories: panel, failedDayMemoryCovers } = this.data
    if (this.unloaded || !panel || panel.revision !== revision || panel.status === 'stale' ||
        !this.dayMemorySession?.getCurrent() || !cover || failedDayMemoryCovers[id] === cover ||
        !panel.entries.some(entry => entry.id === id && entry.coverUrl === cover)) return
    this.setData({ failedDayMemoryCovers: { ...failedDayMemoryCovers, [id]: cover } })
  },

  onOpenLastDayMemory(e: WechatMiniprogram.BaseEvent) {
    const { id, panelId, revision } = e.currentTarget.dataset
    const { dayMemories: panel, loading, loadError, submitting, editingId } = this.data
    if (!panel || panel.id !== panelId || panel.revision !== revision || !id || panel.reopenId !== id ||
        panel.selectedId !== id || loading || loadError || submitting || editingId || this.hasActiveDelete() ||
        !this.memoryReturn?.session.getCurrent()) return
    return this.onOpenDayMemory(e)
  },

  onComposeDayMemory(e: WechatMiniprogram.BaseEvent) {
    if (this.unloaded || this.pageHidden || this.composeNavigation || this.dayMemoryNavigation?.session.getCurrent()) return
    if (!this.syncScope()) return
    const { revision } = e.currentTarget.dataset
    const { dayMemories: panel, loading, loadError, submitting, editingId } = this.data
    const session = this.dayMemorySession
    if (!panel || panel.revision !== revision || panel.history || !panel.canCompose ||
        (panel.status !== 'ready' && panel.status !== 'partial') || loading || loadError || submitting || editingId ||
        this.hasActiveDelete() || !session) return

    const hideVersion = this.hideVersion
    const memoryVersion = this.memoryVersion
    this.openDateComposer(panel.date, session, () => {
      const currentPanel = this.data.dayMemories
      return this.dayMemorySession === session && sameMemoryPanel(panel, currentPanel) &&
        (currentPanel?.revision === revision || (this.pageHidden && this.hideVersion === hideVersion + 1 &&
          currentPanel?.revision === memoryVersion + 1))
    })
  },

  openDateComposer(date: string, session: ReturnType<typeof captureCoupleWriteSession>, isSourceCurrent: () => boolean) {
    const canCompose = () => {
      const current = session.getCurrent()
      return !!current && canComposeOnDate(date, current.couple?.startDate)
    }
    if (!canCompose()) return
    const handoff = prepareAnniversaryDateDraft({ date, isCurrent: () =>
      this.composeNavigation === handoff && !this.unloaded && canCompose() && isSourceCurrent(),
    })
    this.composeNavigation = handoff
    let opened = false
    const fail = () => {
      if (opened || this.composeNavigation !== handoff) return
      handoff.cancel()
      this.composeNavigation = null
      if (!this.pageHidden && session?.getCurrent()) wx.showToast({ title: '未能打开记录，请重试', icon: 'none' })
    }
    try {
      wx.navigateTo({
        url: `/pages/compose/compose?anniversaryDateDraft=${handoff.token}`,
        success: () => { opened = true },
        fail,
        complete: result => {
          if (result?.errMsg !== 'navigateTo:ok') fail()
        },
      })
    } catch {
      fail()
    }
  },

  onOpenDayMemory(e: WechatMiniprogram.BaseEvent) {
    if (this.unloaded || this.composeNavigation) return
    const scope = this.syncScope()
    if (!scope || this.dayMemoryNavigation?.session.getCurrent()) return
    const { id, revision } = e.currentTarget.dataset
    const panel = this.data.dayMemories
    if (!panel || panel.revision !== revision || (panel.status !== 'ready' && panel.status !== 'partial') ||
        (panel.history && panel.date !== todayKey()) || !panel.entries.some(entry => entry.id === id)) return
    const sessionGuard = captureCoupleWriteSession()
    const session = panel.history ? sessionGuard.getCurrent() : null
    if (panel.history && !session) return
    const owner = session ? JSON.stringify([session.openid, session.role, session.coupleId]) : scope
    const snapshot = { owner, date: panel.date, ids: panel.entries.map(entry => entry.id),
      ...(panel.historyMonthDay ? { historyMonthDay: panel.historyMonthDay } : {}) }
    const navigation: MemoryReturnAnchor = {
      session: sessionGuard,
      panel,
      entryId: id,
      scrollRevision: this.scrollRevision,
      hideVersion: this.hideVersion,
      opened: false,
      nameQuery: this.data.nameMatchId === panel.id ? this.data.nameQuery : undefined,
    }
    this.dayMemoryNavigation = navigation
    this.measureMemoryEntry(id, row => {
      const hideDelta = this.hideVersion - navigation.hideVersion
      if (this.dayMemoryNavigation === navigation && hideDelta <= 1 && this.scrollRevision === navigation.scrollRevision + hideDelta) {
        navigation.top = row.top
      }
    })
    const fail = () => {
      if (navigation.opened || this.dayMemoryNavigation !== navigation) return
      this.dayMemoryNavigation = null
      if (this.hideVersion === navigation.hideVersion && sessionGuard.getCurrent()) {
        wx.showToast({ title: '未能打开回忆，请重试', icon: 'none' })
      }
    }
    try {
      wx.navigateTo({
        url: `/pages/moment-detail/moment-detail?id=${encodeURIComponent(id)}&${panel.history ? 'fromOnThisDay' : 'fromAnniversary'}=1`,
        success: ({ eventChannel }) => {
          if (navigation.opened || this.dayMemoryNavigation !== navigation || !sessionGuard.getCurrent()) return
          // 已打开时保留导航保护，直到返回纪念日页。
          navigation.opened = true
          eventChannel?.emit(panel.history ? 'onThisDayContext' : 'anniversaryMemoryContext', snapshot)
        },
        fail,
        complete: result => {
          if (result?.errMsg !== 'navigateTo:ok') fail()
        },
      })
    } catch {
      fail()
    }
  },

  onToggleAdd() {
    this.toggleAddForm()
  },

  onAddRomanticMilestone(event: WechatMiniprogram.BaseEvent) {
    const scope = this.scope
    if (!scope || this.unloaded || this.pageHidden || this.syncScope() !== scope || this.hasActiveDelete()) return
    const { showAdd, editingId, submitting, loading, savedDraftCleanup, saveUnconfirmed,
      titleDraft, dateDraft, addDateFixed, yearlyDraft, list } = this.data
    if (showAdd || editingId || submitting || loading || savedDraftCleanup || saveUnconfirmed) return
    const milestone = this.currentRomanticMilestone(list)
    if (!milestone || milestone.saved || event.currentTarget.dataset.date !== milestone.date) return
    if ((titleDraft || addDateFixed || !yearlyDraft) &&
      (titleDraft !== milestone.title || dateDraft !== milestone.date || yearlyDraft)) {
      wx.showToast({ title: '先完成当前的纪念日草稿', icon: 'none' })
      return
    }
    lightHaptic()
    this.milestoneDraft = { title: milestone.title, date: milestone.date }
    this.setData({
      showAdd: true, milestoneDrawerOpen: true, titleDraft: milestone.title,
      dateDraft: milestone.date, addDateFixed: true, yearlyDraft: false, saveError: '',
    })
  },

  onCloseMilestoneDrawer() {
    if (this.data.milestoneDrawerOpen) this.toggleAddForm()
  },

  onDiscardAddDraft() {
    if (this.unloaded || !this.data.showAdd || this.data.submitting || this.data.editingId ||
        this.data.savedDraftCleanup || this.data.saveUnconfirmed || this.pendingAdd || this.hasActiveDelete() ||
        this.scope !== getAnniversaryScope()) return
    this.milestoneDraft = null
    this.setData(closedForm)
  },

  onOpenAddFromList() {
    if (this.data.showAdd || this.data.list.length < 5) return
    this.toggleAddForm(true)
  },

  toggleAddForm(scrollToForm = false) {
    if (this.unloaded || this.data.submitting || this.data.savedDraftCleanup || this.data.editingId || this.hasActiveDelete()) return
    const scope = this.scope
    const nextScope = this.syncScope()
    // 首次初始化可打开空表单。已渲染的按钮只操作原作用域。
    if (this.data.savedDraftCleanup || (nextScope !== scope && (scope !== undefined || this.data.showAdd || this.data.editingId))) return
    const hideVersion = this.hideVersion
    const scrollToAdd = scrollToForm ? () => {
      if (this.unloaded || this.hideVersion !== hideVersion || this.scope !== getAnniversaryScope() || !this.data.showAdd) return
      this.scrollRevision++
      this.programmaticScrollTop = null
      wx.pageScrollTo({ selector: '#anniversary-add-form', duration: 0 })
    } : undefined
    const draft = this.milestoneDraft
    const { showAdd, milestoneDrawerOpen, titleDraft, dateDraft, yearlyDraft } = this.data
    if (showAdd && milestoneDrawerOpen && draft && titleDraft === draft.title && dateDraft === draft.date && !yearlyDraft &&
        !this.pendingAdd && !this.data.saveUnconfirmed) return this.onDiscardAddDraft()
    this.milestoneDraft = null
    if (!showAdd) lightHaptic()
    this.setData({
      showAdd: !showAdd,
      milestoneDrawerOpen: false,
      titleDraft: this.data.titleDraft,
      dateDraft: this.data.addDateFixed ? this.data.dateDraft : todayKey(),
    }, scrollToAdd)
  },

  onEdit(e: WechatMiniprogram.BaseEvent) {
    if (this.unloaded || this.data.submitting || this.data.savedDraftCleanup || this.data.editingId || this.hasActiveDelete()) return
    const scope = this.scope
    if (!scope || this.syncScope() !== scope || this.data.savedDraftCleanup) return
    const item = this.data.list.find(row => row.id === e.currentTarget.dataset.id)
    if (!item) return
    const { showAdd, titleDraft, dateDraft, addDateFixed, yearlyDraft, saveUnconfirmed, saveError } = this.data
    this.addDraft = { showAdd, titleDraft, dateDraft, addDateFixed, yearlyDraft, saveUnconfirmed, saveError, savedDraftCleanup: false }
    this.closeDayMemories()
    this.editBaseline = { title: item.title.trim(), date: item.date, yearly: item.yearly }
    this.setData({
      ...closedForm,
      editingId: item.id,
      titleDraft: item.title,
      dateDraft: isAnniversaryDate(item.date) ? item.date : '',
      yearlyDraft: item.yearly,
    })
  },

  onCancelEdit() {
    if (this.unloaded || this.data.submitting || this.data.savedDraftCleanup || !this.data.editingId) return
    const scope = this.scope
    if (!scope || this.syncScope() !== scope || this.data.savedDraftCleanup) return
    if (this.editRecord && !this.writeEditRecord(scope, null, { discard: true })) return
    this.closeEdit()
  },

  writeEditRecord(scope: string, next: ReturnType<typeof readPendingAnniversaryEdit>, {
    discard = false, rememberDeletion = false, onError = (saveError: string) => this.setData({ saveError }),
  } = {}) {
    try {
      if (!replacePendingAnniversaryEdit(scope, this.editRecord, next, { allowMissing: discard, rememberDeletion })) {
        onError(editSnapshotChanged)
        return false
      }
    } catch {
      onError(discard ? '无法在本机放弃纪念日草稿，请重试' : editStorageError)
      return false
    }
    this.editRecord = next
    return true
  },

  editDraftStatus(edit: AnniversaryEditDraft) {
    return { editPending: '' as const, editConflict: edit.conflict ?? '', editRestart: !!edit.restart,
      editNotice: edit.restart ? edit.notice ?? '' : '', saveError: edit.restart ? '' : edit.notice ?? '' }
  },

  closeEdit() {
    let draft = this.addDraft
    const pending = this.pendingAdd
    const scope = this.scope
    if (scope && draft && pending && isAnniversaryDraftMissing(scope, 'ADD')) {
      this.pendingAdd = null
      const unchanged = draft.titleDraft === pending.titleDraft && draft.dateDraft === pending.date && draft.yearlyDraft === pending.yearly
      draft = unchanged ? null : { ...draft, saveUnconfirmed: false, saveError: '', savedDraftCleanup: false }
    }
    this.addDraft = null
    this.editBaseline = null
    this.editCurrentSession = null
    this.rejectedEdit = null
    this.setData({ ...closedForm, ...draft, submitting: false })
    if (scope) this.syncDeletedAdd(scope)
    this.syncDefaultAddDate()
  },

  syncSavedDraftCleanup(scope: string) {
    if (!this.data.savedDraftCleanup || this.data.submitting) return
    if (this.editRecord) {
      if (isAnniversaryDraftMissing(scope, 'EDIT')) this.closeSavedDraft(true)
    } else if (this.pendingAdd && isAnniversaryDraftMissing(scope, 'ADD')) {
      this.closeSavedDraft(false)
    }
  },

  closeSavedDraft(editing: boolean) {
    if (editing) {
      this.editRecord = null
      this.closeEdit()
    } else {
      this.pendingAdd = null
      this.setData(closedForm)
    }
  },

  onRetrySavedDraftCleanup() {
    if (this.unloaded || !this.data.savedDraftCleanup) return
    const scope = this.scope
    if (!scope || this.syncScope() !== scope) return
    this.finishSavedDraft(scope)
  },

  rememberSavedLegacyEdit(scope: string, edit: PendingAnniversaryEdit) {
    // 旧版接口没有回执可供重开后查询，清理失败时保留已确认的结果。
    const { anniversaryId, requestId, baseline, draft } = edit
    const saved = { anniversaryId, requestId, baseline, draft, mode: 'saved' as const }
    try {
      if (replacePendingAnniversaryEdit(scope, edit, saved) && this.editRecord === edit) this.editRecord = saved
    } catch { /* 本机仍不可写时，保留原草稿和同页清理入口。 */ }
  },

  finishSavedDraft(scope: string) {
    const { editRecord, pendingAdd } = this
    if (!editRecord && !pendingAdd) return
    const deleted = !editRecord && pendingAdd?.creationDeleted
    const result = editRecord ? '修改已保存' : deleted ? addCreationDeleted : '纪念日已添加'
    try {
      const cleared = editRecord
        ? replacePendingAnniversaryEdit(scope, editRecord, null, { allowMissing: true })
        : !!pendingAdd && clearPendingAnniversaryAdd(scope, pendingAdd)
      if (!cleared) {
        this.setData({ savedDraftCleanup: true, saveUnconfirmed: false, saveError: `${result}。${editSnapshotChanged}` })
        return
      }
    } catch {
      if (editRecord?.mode === 'legacy') this.rememberSavedLegacyEdit(scope, editRecord)
      this.setData({ savedDraftCleanup: true, saveUnconfirmed: false, saveError: `${result}，无法在本机清除草稿，请重试` })
      return
    }
    this.closeSavedDraft(!!editRecord)
    if (!deleted) wx.showToast({ title: editRecord ? '已更新' : '已添加', icon: 'success' })
  },

  canChangeForm() {
    return !this.unloaded && !this.data.submitting && !this.data.savedDraftCleanup && !this.data.editPending && !this.data.editRestart &&
      (this.data.showAdd || !!this.data.editingId)
  },

  editFields(): AnniversaryFields {
    return { title: this.data.titleDraft, date: this.data.dateDraft, yearly: this.data.yearlyDraft }
  },

  changeFields(fields: Partial<Pick<typeof closedForm, 'titleDraft' | 'dateDraft' | 'yearlyDraft' | 'addDateFixed'>>, fromTitleInput = false) {
    if (!this.canChangeForm()) return
    const scope = this.scope
    if (!scope || this.syncScope() !== scope || !this.canChangeForm()) return
    const patch = { ...fields, saveError: '', editStorageRetry: this.data.editStorageRetry }
    if (fromTitleInput && fields.titleDraft !== undefined) {
      // The textarea already displays the typed value. Keep it in page data for synchronous draft writes.
      this.data.titleDraft = fields.titleDraft
      delete patch.titleDraft
    }
    const edit = this.editRecord
    if (edit?.mode === 'draft') {
      const draft = {
        title: fields.titleDraft ?? this.data.titleDraft,
        date: fields.dateDraft ?? this.data.dateDraft,
        yearly: fields.yearlyDraft ?? this.data.yearlyDraft,
      }
      const next = { ...edit, requestId: editRequestId(), notice: undefined, draft }
      patch.editStorageRetry = !this.writeEditRecord(scope, next, { onError: error => { patch.saveError = error } })
    }
    for (const key of Object.keys(patch) as Array<keyof typeof patch>) {
      if (patch[key] === this.data[key]) delete patch[key]
    }
    if (Object.keys(patch).length) this.setData(patch)
  },

  async onRetryEditStorage() {
    if (this.unloaded || this.data.submitting) return
    const scope = this.scope
    if (!scope || this.syncScope() !== scope) return
    if (this.rejectedEdit) await this.restoreRejectedEdit(scope, this.rejectedEdit)
    else if (this.editRecord?.mode === 'draft' && this.data.editStorageRetry) this.changeFields({})
  },

  onTitleInput(e: WechatMiniprogram.Input) {
    this.changeFields({ titleDraft: e.detail.value }, true)
  },

  onTitleBlur() {
    if (!this.unloaded && (this.data.showAdd || this.data.editingId)) {
      this.setData({ titleDraft: this.data.titleDraft })
    }
  },

  onPickDate(e: WechatMiniprogram.PickerChange) {
    this.changeFields({ dateDraft: String(e.detail.value), addDateFixed: this.data.showAdd })
  },

  onPickRepeat(e: WechatMiniprogram.PickerChange) {
    const choice = String(e.detail.value)
    if (choice === '0' || choice === '1') this.changeFields({ yearlyDraft: choice === '0' })
  },

  formFields() {
    const title = this.data.titleDraft.trim()
    const date = this.data.dateDraft
    if (!title || !isAnniversaryDate(date)) {
      wx.showToast({ title: title ? '请选择有效日期' : '写个名称', icon: 'none' })
      return null
    }
    return { title, date, yearly: this.data.yearlyDraft }
  },

  releaseStaleAddSubmission() {
    const submission = this.addSubmission
    if (!submission || (!submission.superseded && submission.session.getCurrent())) return
    this.addSubmission = null
    this.setData({ submitting: false, saveUnconfirmed: !!this.pendingAdd })
  },

  async onSubmitAdd() {
    if (!this.canChangeForm() || !this.data.showAdd || this.hasActiveDelete()) return
    const scope = this.scope
    if (!scope || this.syncScope() !== scope || !this.canChangeForm()) return
    this.syncDefaultAddDate()
    const fields = this.formFields()
    if (!fields) return
    const previous = this.pendingAdd
    const isRetry = previous?.title === fields.title && previous.date === fields.date && previous.yearly === fields.yearly
    const requestId = isRetry ? previous.requestId : `${Date.now()}_${Math.random().toString(36).slice(2, 12)}`
    const pending = { ...fields, requestId, titleDraft: this.data.titleDraft }
    try {
      if (!persistPendingAnniversaryAdd(scope, previous, pending)) {
        this.setData({ saveError: addSnapshotChanged })
        return
      }
    } catch {
      this.setData({ saveError: '无法在本机保存纪念日草稿，请重试' })
      return
    }
    this.pendingAdd = pending
    const snapshotBeforeSave = this.snapshot
    const submission = { session: captureCoupleWriteSession(), superseded: false }
    const earlier = addSubmissions.get(scope)
    if (earlier) earlier.superseded = true
    addSubmissions.set(scope, submission)
    this.addSubmission = submission
    this.setData({ submitting: true, addDateFixed: true, titleDraft: this.data.titleDraft, saveUnconfirmed: false, saveError: '' })
    const canRetry = () => !submission.superseded && !!submission.session.getCurrent()
    const active = () => !this.unloaded && this.addSubmission === submission && canRetry() &&
      this.scope === scope && getAnniversaryScope() === scope
    const settleStoredAdd = (record: NonNullable<ReturnType<typeof readPendingAnniversaryAdd>> = pending) => {
      // 离开作用域后仍可结算原草稿。回到同一作用域的新会话可用原编号重试。
      if (submission.superseded || (getAnniversaryScope() === scope && !submission.session.getCurrent())) return
      try { clearPendingAnniversaryAdd(scope, record) } catch {}
    }
    try {
      const saved = await addAnniversary({ ...fields, remind: false, requestId }, canRetry)
      if (!active()) {
        settleStoredAdd()
        return
      }
      // A list loaded while saving may already include later edits by the other member.
      if (this.snapshot === snapshotBeforeSave) this.applyMutation(saved.id, saved)
      const addedAnniversaryId = this.data.list.some(item => item.id === saved.id) ? saved.id : ''
      this.addedAnniversary = { id: saved.id, session: submission.session }
      this.setData({ addedAnniversaryId })
      this.finishSavedDraft(scope)
    } catch (err) {
      const failure = err as { creationDeleted?: boolean; anniversaryRejected?: boolean }
      const msg = err instanceof Error ? err.message : '添加失败'
      if (failure?.creationDeleted) {
        const deleted = { ...pending, creationDeleted: true as const }
        if (!active()) {
          settleStoredAdd(deleted)
          return
        }
        this.pendingAdd = deleted
        this.finishSavedDraft(scope)
        wx.showToast({ title: msg, icon: 'none' })
        await this.refresh()
        return
      }
      const rejected = !isRetry && failure?.anniversaryRejected
      if (rejected) settleStoredAdd()
      if (!active()) return
      if (rejected) this.pendingAdd = null
      this.setData({ saveUnconfirmed: !rejected, saveError: msg })
      wx.showToast({ title: msg, icon: 'none' })
      return
    } finally {
      if (addSubmissions.get(scope) === submission) addSubmissions.delete(scope)
      if (active()) {
        this.addSubmission = null
        this.setData({ submitting: false })
      } else if (!this.unloaded && this.addSubmission === submission && getAnniversaryScope() === scope) {
        this.releaseStaleAddSubmission()
      }
    }
    await this.refresh()
  },

  onContinueEdit() {
    if (!this.canChangeForm() || this.data.loading || this.data.editingMissing) return
    const scope = this.scope
    if (!scope || this.syncScope() !== scope) return
    if (this.data.editCurrent) this.rebaseEdit(scope, this.data.editCurrent)
  },

  rebaseEdit(scope: string, current: AnniversaryFields) {
    const baseline = this.editBaseline
    if (!baseline) return
    const { title, date, yearly } = this.editFields()
    const next: AnniversaryEditDraft = {
      anniversaryId: this.data.editingId, requestId: editRequestId(), mode: 'draft',
      baseline: { title: current.title.trim(), date: current.date, yearly: current.yearly },
      draft: {
        title: title.trim() === baseline.title ? current.title : title,
        date: date === (isAnniversaryDate(baseline.date) ? baseline.date : '')
          ? (isAnniversaryDate(current.date) ? current.date : '') : date,
        yearly: yearly === baseline.yearly ? current.yearly : yearly,
      },
    }
    if (!this.writeEditRecord(scope, next)) return
    this.editBaseline = next.baseline
    this.editCurrentSession = null
    this.setData({ ...this.editDraftStatus(next), editStorageRetry: false, editCurrent: null,
      titleDraft: next.draft.title, dateDraft: next.draft.date, yearlyDraft: next.draft.yearly })
  },

  async onRestartEdit() {
    const edit = this.editRecord
    if (!edit || this.rejectedEdit || this.data.savedDraftCleanup || (!this.data.editPending && !this.data.editRestart) ||
        this.unloaded || this.data.submitting || this.data.loading) return
    const scope = this.scope
    if (!scope || this.syncScope() !== scope || this.editRecord !== edit || this.rejectedEdit) return
    const session = captureCoupleWriteSession()
    this.editRestarting = true
    this.setData({ submitting: true })
    const refreshing = this.refresh()
    const version = this.refreshVersion
    const list = await refreshing
    if (!list || this.unloaded || version !== this.refreshVersion || this.syncScope() !== scope ||
        !session.getCurrent() || this.editRecord !== edit) return
    const current = this.data.list.find(item => item.id === edit.anniversaryId)
    if (current) this.rebaseEdit(scope, current)
  },

  async onSubmitEdit() {
    if (!this.canChangeForm() || !this.data.editingId || this.data.editingMissing || this.data.editConflict || this.hasActiveDelete()) return
    const scope = this.scope
    if (!scope || this.syncScope() !== scope) return
    const baseline = this.editBaseline
    if (!baseline) return
    const draft = this.editFields()
    const title = draft.title.trim()
    const { date, yearly } = draft
    const changes: Partial<AnniversaryFields> = {}
    if (title !== baseline.title) {
      if (!title) { this.setData({ saveError: '写个名称' }); return }
      changes.title = title
    }
    if (date !== (isAnniversaryDate(baseline.date) ? baseline.date : '')) {
      if (!isAnniversaryDate(date)) { this.setData({ saveError: '请选择有效日期' }); return }
      changes.date = date
    }
    if (yearly !== baseline.yearly) changes.yearly = yearly
    if (!Object.keys(changes).length) { this.onCancelEdit(); return }
    const pending: PendingAnniversaryEdit = {
      anniversaryId: this.data.editingId, baseline, changes, draft, requestId: editRequestId(), mode: 'once',
    }
    if (!this.writeEditRecord(scope, pending)) return
    this.setData({ editStorageRetry: false })
    await this.sendPendingEdit(scope, pending, true)
  },

  async onConfirmEdit() {
    const pending = this.editRecord
    if (pending?.mode !== 'once' || this.rejectedEdit || this.unloaded || this.data.submitting || this.data.savedDraftCleanup) return
    const scope = this.scope
    if (!scope || this.syncScope() !== scope || this.editRecord !== pending || this.rejectedEdit) return
    if (this.writeEditRecord(scope, pending)) await this.sendPendingEdit(scope, pending, false)
  },

  showRejectedEditStorageRetry(draft: AnniversaryEditDraft, saveError: string) {
    this.rejectedEdit = draft
    this.setData({ editStorageRetry: true, editNotice: draft.notice ?? draft.conflict ?? '', submitting: false, saveError })
  },

  async restoreRejectedEdit(scope: string, draft: AnniversaryEditDraft) {
    this.rejectedEdit = draft
    // 删除结果已确认，本机草稿写入失败时也应保留可复制视图。
    if (draft.conflict === editTargetDeleted && this.snapshot?.list.some(item => item.id === draft.anniversaryId)) {
      this.applyMutation(draft.anniversaryId)
    }
    if (!this.writeEditRecord(scope, draft, { rememberDeletion: draft.conflict === editTargetDeleted })) {
      this.showRejectedEditStorageRetry(draft, this.data.saveError)
      return
    }
    this.rejectedEdit = null
    this.setData({ ...this.editDraftStatus(draft), editStorageRetry: false, submitting: false })
    if (draft.conflict) await this.refresh()
  },

  async sendPendingEdit(scope: string, pending: PendingAnniversaryEdit, allowLegacy: boolean) {
    const { anniversaryId: id, baseline, changes, requestId } = pending
    const snapshotBeforeSave = this.snapshot
    const submission = { session: captureCoupleWriteSession(), superseded: false }
    const previous = editSubmissions.get(scope)
    if (previous) previous.superseded = true
    editSubmissions.set(scope, submission)
    this.editSubmission = submission
    this.setData({ submitting: true, editPending: pending.mode, titleDraft: this.data.titleDraft, saveError: '' })
    const active = () => !this.unloaded && this.editSubmission === submission && !submission.superseded &&
      !!submission.session.getCurrent() && this.scope === scope && getAnniversaryScope() === scope &&
      this.editRecord === pending
    const finish = () => {
      const applies = active()
      if (editSubmissions.get(scope) === submission) editSubmissions.delete(scope)
      if (this.editSubmission === submission) {
        this.editSubmission = null
        if (!applies && !this.unloaded) this.setData({ submitting: false })
      }
      return applies
    }
    const settleStoredEdit = (next: AnniversaryEditDraft | null) => {
      // A departed owner can settle its own record. The same owner in a newer session can retry it.
      if (submission.superseded || (getAnniversaryScope() === scope && !submission.session.getCurrent())) return
      try {
        replacePendingAnniversaryEdit(scope, pending, next, { rememberDeletion: next?.conflict === editTargetDeleted })
      } catch {
        if (!next && pending.mode === 'legacy') this.rememberSavedLegacyEdit(scope, pending)
      }
    }
    let saved: Anniversary | undefined
    try {
      const receipt = await updateAnniversaryOnce(id, { baseline, changes, requestId })
      saved = receipt?.saved
      if (!receipt) {
        if (!allowLegacy) throw new Error('当前云端无法确认上次修改，请刷新后重新编辑')
        if (!active()) {
          finish()
          return
        }
        const legacy: PendingAnniversaryEdit = { ...pending, mode: 'legacy' }
        if (!this.writeEditRecord(scope, legacy)) {
          finish()
          this.setData({ submitting: false })
          return
        }
        pending = legacy
        this.setData({ editPending: legacy.mode })
        saved = await updateAnniversary(id, { baseline, changes })
      }
    } catch (err) {
      const applies = finish()
      const msg = err instanceof Error ? err.message : '编辑失败'
      const conflict = /^(纪念日的(?:名称|日期|重复方式)(?:、(?:名称|日期|重复方式))*已被修改)，请刷新列表后重新编辑$/.exec(msg)
      const missingMessage = msg === '纪念日不存在'
      const unsupported = msg === '云端暂不支持编辑纪念日'
      const failure = err as { business?: boolean; anniversaryRejected?: boolean }
      const business = failure?.business === true
      const missing = business && missingMessage
      const capacity = business && msg === '空间近期的修改确认较多，请稍后重试'
      const expired = business && msg === '修改确认已超出有效时间，请刷新后重新编辑'
      const rejected = allowLegacy && failure?.anniversaryRejected === true
      if (conflict || missing || unsupported || capacity || expired || rejected) {
        const draft: AnniversaryEditDraft = {
          anniversaryId: id, baseline, draft: pending.draft, requestId: editRequestId(), mode: 'draft',
        }
        if (missing) draft.conflict = editTargetDeleted
        else if (conflict) draft.conflict = `${conflict[1]}。`
        if (unsupported || rejected) draft.notice = msg
        if (capacity || expired) {
          draft.restart = true
          draft.notice = capacity
            ? '空间近期的修改确认较多。本次修改未保存，草稿已保留，请稍后刷新重试。'
            : '确认有效期已过，无法确认上次是否保存。草稿已保留，可以刷新后重新编辑。'
        }
        if (applies) await this.restoreRejectedEdit(scope, draft)
        else settleStoredEdit(draft)
        return
      }
      if (applies) this.setData({ saveError: missingMessage ? '修改结果未确认，请重试' : msg, submitting: false })
      return
    }
    if (!finish()) {
      settleStoredEdit(null)
      return
    }
    if (saved) {
      const current = this.snapshot?.list.find(item => item.id === id)
      const unchanged = this.snapshot === snapshotBeforeSave
      const currentVersion = current?.version ?? 0
      const savedVersion = saved.version ?? 0
      // 回查可能读到旧版本，也可能已看到更新版本或删除。
      const useReceipt = current ? savedVersion > currentVersion || (unchanged && savedVersion === currentVersion) : unchanged
      if (useReceipt) this.applyMutation(id, saved)
    }
    this.finishSavedDraft(scope)
    this.setData({ submitting: false })
    await this.refresh()
  },

  async onDelete(e: WechatMiniprogram.BaseEvent) {
    const id = e.currentTarget.dataset.id as string
    if (this.unloaded || this.hasActiveDelete() || this.data.submitting || this.data.savedDraftCleanup || this.data.editingId) return
    const scope = this.scope
    if (!scope || this.syncScope() !== scope || this.data.savedDraftCleanup || this.data.deleteUnconfirmed || this.data.deleteNeedsRefresh) return
    const target = this.data.list.find(item => item.id === id)
    if (!target) return
    const { title, date, yearly, remind, version } = target
    const expected = { title, date, yearly, remind, version }
    const hideVersion = this.hideVersion
    const request: AnniversaryDeleteRequest = { session: captureCoupleWriteSession() }
    this.deleteRequest = request
    const active = () => !this.unloaded && this.deleteRequest === request && !!request.session.getCurrent()
    try {
      const confirmed = await new Promise<boolean>(resolve => {
        const settle = (confirmed: boolean) => {
          if (request.cancelConfirmation !== cancel) return
          request.cancelConfirmation = undefined
          resolve(confirmed)
          return true
        }
        const cancel = () => settle(false)
        const fail = (result?: { errMsg?: string }) => {
          if (cancel() && active() && hideVersion === this.hideVersion && !/\bcancel\b/i.test(result?.errMsg ?? '')) {
            wx.showToast({ title: '未能打开删除确认，请重试', icon: 'none' })
          }
        }
        request.cancelConfirmation = cancel
        try {
          wx.showModal({
            title: '删除这个纪念日？',
            content: [title, date, yearly ? '每年' : '仅一次'].filter(Boolean).join(' · '),
            success: result => settle(result.confirm),
            fail,
            complete: result => {
              if (result?.errMsg?.startsWith('showModal:fail')) fail(result)
              else cancel()
            },
          })
        } catch {
          fail()
        }
      })
      if (!confirmed || hideVersion !== this.hideVersion || !active() || !this.data.list.some(item => item.id === id)) return
      this.setData({ deletePending: true })
      try {
        await deleteAnniversary(id, expected)
      } catch (err) {
        if (!active()) return
        const failure = err as { business?: boolean; anniversaryDeleteConflict?: boolean }
        if (failure?.business) {
          const title = err instanceof Error ? err.message : '删除失败'
          wx.showToast({ title, icon: 'none' })
          if (failure.anniversaryDeleteConflict) {
            this.setData({ deleteNeedsRefresh: true })
            await this.refresh()
          }
          return
        }
        this.setData({ deleteUnconfirmed: true })
        const list = await this.refresh()
        if (active() && list?.some(item => item.id === id)) {
          wx.showToast({ title: '纪念日仍在列表，可重试删除', icon: 'none' })
        }
        return
      }
      if (!active()) return
      this.applyMutation(id)
    } finally {
      this.releaseDelete(request)
    }
    await this.refresh()
  },
})
