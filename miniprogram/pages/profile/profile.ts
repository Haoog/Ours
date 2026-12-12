// pages/profile/profile.ts —— 我们

import { cancelCuratedSheet, onCuratedSheetReady, openCuratedSheet } from '../../utils/curated-sheet'
import {
  getCouple,
  getIdentity,
  getRelationshipMembers,
  updateStartDate,
  updateProfile,
  uploadAvatar,
  daysBetween,
  isAnniversaryDate,
  peekWishCounts,
} from '../../services/store'
import { toDisplayUrl } from '../../utils/media-url'
import { invalidateCachedUrl, peekCachedUrl, resolveCloudUrl, resolveCloudUrls } from '../../utils/cloud-url-cache'
import { pickLocalAvatar } from '../../utils/avatar'
import { getAppInstance } from '../../app'
import { lightHaptic } from '../../utils/haptics'
import { getHomeWriteRevision } from '../../services/cloud-api'
import { openMomentsContext } from '../../services/moments-list-state'
import { getThemeId, getThemeStyle, isAutoDarkroomEnabled, setAutoDarkroomEnabled, setTheme, syncTheme, THEME_OPTIONS, ThemeId } from '../../services/theme'
import { captureCoupleWriteSession, captureSessionAccount, getSession, getVerifiedReadySession, isReadySessionFresh, syncSession } from '../../services/session'
import { msUntilNextBusinessDay, todayKey } from '../../services/date'

interface AvatarDraft {
  path: string
  fileID: string
  isSessionCurrent: () => boolean
  release?: (published: boolean) => void
  saving: boolean
  failed: boolean
  unconfirmed?: symbol
}

interface NicknameDraft {
  input: string
  isSessionCurrent: () => boolean
  needsSubmit?: boolean
  saving?: boolean
  unconfirmed?: boolean
  failed?: boolean
}

type EditFailureField = 'nickname' | 'avatar'

interface EditFailure {
  title: string
  isSessionCurrent: () => boolean
}

const PROFILE_READ_TTL_MS = 15_000
const nicknameModalFailure = '未能打开昵称编辑，请重试'
const nicknameSaveFailure = '昵称保存失败，点击编辑重试'
const profileWriteFields = ['startDate', 'nickname', 'avatar'] as const
type ProfileWriteField = typeof profileWriteFields[number]

interface ProfileWriteNotice {
  kind: 'unconfirmed' | 'conflict'
  isSessionCurrent: () => boolean
  startDate?: string
}

function isProfileConflict(err: unknown): boolean {
  return err instanceof Error && err.message === '资料已更新，请刷新后重试'
}

const avatarTokenFields = {
  youAvatarSrc: 'youAvatarToken',
  themAvatarSrc: 'themAvatarToken',
} as const

type AvatarField = keyof typeof avatarTokenFields

const avatarPreviewRetryFields = {
  youAvatarSrc: 'youAvatarPreviewRetry',
  themAvatarSrc: 'themAvatarPreviewRetry',
} as const

interface AvatarPreviewRetry {
  fileID: string
  failedSrc: string
  isSessionCurrent: () => boolean
  loading: boolean
}

function isExpiredAvatarPreview(errMsg: string): boolean {
  return /\b(?:RequestHasExpired|ExpiredToken|TokenExpired)\b|\b(?:signed (?:url|link)|signature) (?:has )?expired\b/i.test(errMsg)
}

function getSpaceStats(couple: NonNullable<ReturnType<typeof getCouple>>) {
  const { usage, expiresAt } = couple
  const validCount = (value: unknown) => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null
  const momentCount = validCount(usage?.momentCount)
  const mediaCount = validCount(usage?.mediaItems)
  const expiry = new Date(expiresAt ?? 0)
  const expiresText = typeof expiresAt === 'number' && expiresAt > 0 && Number.isFinite(expiry.getTime())
    ? todayKey(expiry) : ''
  const colophon = [
    momentCount === null ? '' : `已珍藏 ${momentCount} 篇`,
    mediaCount === null ? '' : `${mediaCount} 份影像`,
    expiresText ? `空间静候至 ${expiresText}` : '',
  ].filter(Boolean).join(' · ')
  return colophon ? { momentCount, colophon } : null
}

const emptyProfile = {
  spaceStats: null as ReturnType<typeof getSpaceStats>,
  milestoneTitle: '',
  hasProfile: false,
  youName: '你',
  themName: 'TA',
  youInitial: '我',
  themInitial: 'TA',
  youAvatarSrc: '',
  themAvatarSrc: '',
  youAvatarSource: '',
  themAvatarSource: '',
  youAvatarPreviewRetry: false,
  themAvatarPreviewRetry: false,
  startDate: '',
  startDateLabel: '',
  togetherAnniversaryText: '',
  spaceCreatedDate: '',
  days: 0,
  role: 'A' as 'A' | 'B',
  bound: false,
  partnerWechatId: '',
  wishProgress: '',
}

function getTogetherAnniversaryText(startDate: string, today: string, bound: boolean): string {
  if (!bound || !isAnniversaryDate(startDate) || startDate > today) return ''

  // Match yearly anniversaries: clamp Feb 29 to month end and keep today's occurrence.
  const [startYear, month, day] = startDate.split('-').map(Number)
  const todayEpoch = Date.parse(`${today}T00:00:00Z`)
  const year = new Date(todayEpoch).getUTCFullYear()
  const inYear = (year: number) => {
    const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate()
    return Date.UTC(year, month - 1, Math.min(day, lastDay))
  }
  const occurrence = inYear(Math.max(year, startYear + 1))
  const next = occurrence < todayEpoch ? inYear(year + 1) : occurrence
  const nextDate = new Date(next)
  const years = nextDate.getUTCFullYear() - startYear
  const date = nextDate.toISOString().split('T')[0].replace(/^\+0*/, '')
  const daysLeft = (next - todayEpoch) / 86_400_000
  return daysLeft === 0
    ? `今天是相伴 ${years} 周年（${date}）`
    : `下次相伴 ${years} 周年 · 还有 ${daysLeft} 天（${date}）`
}

function getProfileScope(): string {
  const session = getSession()
  if (session?.status !== 'ready' || !session.openid || !session.coupleId || session.couple?.id !== session.coupleId) return ''
  const member = session.role === 'A' ? session.couple.memberA : session.couple.memberB
  if (member?.openid !== session.openid) return ''
  return JSON.stringify([session.openid, session.coupleId, session.role])
}

function isLocalAvatarMissing(path: string): boolean {
  try {
    wx.getFileSystemManager().accessSync(path)
    return false
  } catch (err) {
    const failure = err as { errMsg?: string; message?: string } | null
    return /\bENOENT\b|no such file or directory/i.test(failure?.errMsg ?? failure?.message ?? String(err))
  }
}

function consumePendingProfilePostcard() {
  const data = getAppInstance().globalData as { pendingProfilePostcard?: { milestoneTitle?: string; isCurrent?: () => boolean } }
  const intent = data?.pendingProfilePostcard
  if (!intent) return null
  delete data.pendingProfilePostcard
  const scope = getProfileScope()
  const session = scope ? captureCoupleWriteSession() : null
  const title = typeof intent.milestoneTitle === 'string' ? intent.milestoneTitle.trim().slice(0, 32) : ''
  return { title, isCurrent: () => (!session || !!session.getCurrent()) && (intent.isCurrent?.() ?? true) }
}

function themeData(id: ThemeId, style = getThemeStyle(id)) {
  const theme = THEME_OPTIONS.find(option => option.id === id) ?? THEME_OPTIONS[0]
  return { themeId: theme.id, themeLabel: theme.label, themeHint: theme.hint, themeStyle: style }
}

let themeShowSequence = 0

Page({
  onCuratedSheetReady,
  data: {
    sheetAttempt: 0,
    ...emptyProfile,
    ...themeData(getThemeId()),
    autoDarkroom: isAutoDarkroomEnabled?.() ?? false,
    themeShowToken: 0,
    themes: THEME_OPTIONS,
    avatarSheetOpen: false,
    postcardOpen: false,
    profileError: '',
    profileLoading: true,
    profileConfirmation: 'checking' as 'checking' | 'cached' | 'confirmed',
    youAvatarToken: 0,
    themAvatarToken: 0,
    avatarSaving: false,
    avatarPicking: false,
    avatarRetry: false,
    avatarFailed: false,
    avatarUnconfirmed: false,
    avatarNeedsReselect: false,
    avatarNeedsRefresh: false,
    avatarPickFailureMessage: '',
    nicknameFailureMessage: '',
    nicknameNeedsSubmit: false,
    nicknameRetry: false,
    dateLocked: false,
    dateNeedsRefresh: false,
    dateSaveFailed: false,
    dateEnd: todayKey(),
    todayLabel: todayKey(),
  },

  refreshVersion: 0,
  editVersion: 0,
  visible: false,
  displayedScope: '',
  midnightTimer: undefined as ReturnType<typeof setTimeout> | undefined,
  navigation: null as { isCurrent: () => boolean; cancel?: ReturnType<typeof openMomentsContext>; discarded?: boolean } | null,
  avatarSources: {} as Partial<Record<AvatarField, string>>,
  avatarFailures: new Set<AvatarField>(),
  avatarPreviewRetries: new Map<AvatarField, AvatarPreviewRetry>(),
  avatarPreviewVersion: 0,
  pendingAvatarPreview: null as (() => boolean) | null,
  pendingAvatarErrors: new Map<AvatarField, number>(),
  avatarSequence: 0,
  profileReadIssue: null as 'offline' | 'unconfirmed' | null,
  profileConfirmationReceipt: null as { at: number; writes: number; isSessionCurrent: () => boolean } | null,
  profileWriteNotices: {} as Partial<Record<ProfileWriteField, ProfileWriteNotice>>,
  editFailures: {} as Partial<Record<EditFailureField, EditFailure>>,
  avatarPicker: null as (() => boolean) | null,
  avatarDraft: null as AvatarDraft | null,
  confirmedAvatar: null as Pick<AvatarDraft, 'path' | 'fileID' | 'isSessionCurrent'> | null,
  nicknameDraft: null as NicknameDraft | null,
  nicknameModal: null as (() => boolean) | null,
  unloaded: false,
  pendingPostcard: null as ReturnType<typeof consumePendingProfilePostcard>,
  postcardPreview: '' as '' | 'starting' | 'hidden',
  dateEdit: null as { isSessionCurrent: () => boolean; saving: boolean } | null,
  dateFailure: null as (() => boolean) | null,

  onShareAppMessage() {
    return { title: '打开我们的「Ours」', path: '/pages/home/home', imageUrl: '/assets/share-cover.png' }
  },

  onShow() {
    const tabBar = this.getTabBar?.() as { syncTab?: (index: number) => void; refreshTheme?: () => void } | undefined
    tabBar?.syncTab?.(2)
    this.visible = true
    this.pendingPostcard = consumePendingProfilePostcard() ?? this.pendingPostcard
    const returningFromPostcard = this.postcardPreview === 'hidden'
    this.postcardPreview = ''
    this.discardNavigation()
    if (typeof syncTheme === 'function') {
      syncTheme(this)
      this.onThemeBoundary()
    }
    this.syncWishProgress()
    this.updateCalendar()
    for (const [field, token] of this.pendingAvatarErrors) this.markAvatarImageFailed(field, token)
    this.pendingAvatarErrors.clear()
    const preview = this.confirmedAvatar
    if (preview?.isSessionCurrent() && isLocalAvatarMissing(preview.path)) {
      this.confirmedAvatar = null
      if (this.data.youAvatarSrc === preview.path) {
        this.avatarFailures.add('youAvatarSrc')
        this.setData({
          youAvatarSrc: '',
          youAvatarToken: ++this.avatarSequence,
          profileError: this.profileLoadError(),
        })
      }
    }
    this.syncEditControls()
    if (this.data.hasProfile) this.syncProfileError()
    if (returningFromPostcard && this.displayedScope === getProfileScope()) return
    if (this.canReuseProfile()) return this.openPendingPostcard()
    return this.refresh(true, false, true)
  },

  canReuseProfile() {
    const receipt = this.profileConfirmationReceipt
    if (!receipt || !this.data.bound || !this.data.hasProfile || this.data.profileConfirmation !== 'confirmed' ||
        this.data.profileError || !receipt.isSessionCurrent() || !getSession()?.couple?.memberB) return false
    const age = Date.now() - receipt.at
    return age >= 0 && age < PROFILE_READ_TTL_MS && receipt.writes === getHomeWriteRevision() &&
      !this.avatarPicker && !this.avatarDraft && !this.nicknameDraft && !this.dateEdit && !this.data.dateSaveFailed &&
      !this.data.avatarPickFailureMessage && !this.data.nicknameFailureMessage
  },

  onPullDownRefresh() {
    return this.refresh(true, false, true).finally(() => wx.stopPullDownRefresh())
  },

  onHide() {
    this.pendingPostcard = null
    cancelCuratedSheet(this, true)
    this.onCloseAvatarSheet()
    if (this.postcardPreview === 'starting') this.postcardPreview = 'hidden'
    if (this.visible) this.setData({ themeShowToken: ++themeShowSequence })
    this.visible = false
    clearTimeout(this.midnightTimer)
    this.refreshVersion++
    this.editVersion++
    if (!this.dateEdit?.saving) this.dateEdit = null
  },

  onUnload() {
    this.onHide()
    this.unloaded = true
    this.postcardPreview = ''
    this.discardNavigation()
    this.pendingAvatarErrors.clear()
    this.profileWriteNotices = {}
    this.editFailures = {}
    this.avatarPicker = null
    this.discardAvatar()
    this.confirmedAvatar = null
    this.nicknameDraft = null
    this.nicknameModal = null
    this.dateEdit = null
    this.dateFailure = null
  },

  discardNavigation() {
    // 成功切页后的交接只有在发起方失效时才能释放。
    if (this.navigation) this.navigation.discarded = true
    this.navigation?.cancel?.({ discardStale: true })
    this.navigation = null
  },

  syncWishProgress() {
    const counts = peekWishCounts?.()
    const wishProgress = counts ? `已赴约 ${counts.done} / ${counts.total}` : ''
    if (this.data.wishProgress !== wishProgress) this.setData({ wishProgress })
  },

  updateCalendar() {
    clearTimeout(this.midnightTimer)
    if (!this.visible) return
    this.clearOtherAccountProfile(getProfileScope())
    const now = new Date()
    const dateEnd = todayKey(now)
    const { startDate, bound } = this.data
    const days = startDate ? daysBetween(startDate, dateEnd) : 0
    const togetherAnniversaryText = getTogetherAnniversaryText(startDate, dateEnd, bound)
    if (dateEnd !== this.data.dateEnd || days !== this.data.days || togetherAnniversaryText !== this.data.togetherAnniversaryText) {
      this.setData({ dateEnd, todayLabel: dateEnd, days, togetherAnniversaryText })
    }
    this.midnightTimer = setTimeout(() => this.updateCalendar(), msUntilNextBusinessDay(now))
  },

  discardAvatar() {
    const draft = this.avatarDraft
    this.avatarDraft = null
    if (draft && !draft.saving) draft.release?.(false)
  },

  syncEditControls() {
    if (this.avatarPicker && !this.avatarPicker()) this.avatarPicker = null
    if (this.avatarDraft && !this.avatarDraft.isSessionCurrent()) this.discardAvatar()
    if (this.nicknameDraft && !this.nicknameDraft.isSessionCurrent()) this.nicknameDraft = null
    if (this.dateEdit && !this.dateEdit.isSessionCurrent()) this.dateEdit = null
    if (this.dateFailure && !this.dateFailure()) this.dateFailure = null
    if (!this.visible) return
    const draft = this.avatarDraft
    const avatarPicking = !!this.avatarPicker
    const avatarSaving = draft?.saving ?? false
    const avatarRetry = !!draft && !avatarSaving
    if (avatarRetry && !draft.fileID && draft.path && isLocalAvatarMissing(draft.path)) draft.path = ''
    const avatarFailed = draft?.failed ?? false
    const avatarUnconfirmed = !!draft?.unconfirmed
    const avatarNeedsReselect = !!draft && !draft.fileID && !draft.path
    const avatarNeedsRefresh = !!this.profileWriteNotices.avatar?.isSessionCurrent()
    const dateLocked = !!this.dateEdit
    const dateNotice = this.profileWriteNotices.startDate
    const dateNeedsRefresh = dateNotice?.kind === 'conflict' && dateNotice.isSessionCurrent()
    const dateSaveFailed = !!this.dateFailure
    const avatarPickFailure = this.editFailures.avatar
    const nicknameFailure = this.editFailures.nickname
    const avatarPickFailureMessage = avatarPickFailure?.isSessionCurrent() ? avatarPickFailure.title : ''
    const nicknameNeedsSubmit = !!this.nicknameDraft?.needsSubmit
    const nicknameRetry = !!this.nicknameDraft?.failed
    const nicknameFailureMessage = nicknameFailure?.isSessionCurrent() ? nicknameFailure.title : nicknameRetry ? nicknameSaveFailure : ''
    if (avatarPicking !== this.data.avatarPicking || avatarSaving !== this.data.avatarSaving ||
        avatarRetry !== this.data.avatarRetry || avatarFailed !== this.data.avatarFailed ||
        avatarUnconfirmed !== this.data.avatarUnconfirmed || avatarNeedsReselect !== this.data.avatarNeedsReselect ||
        avatarNeedsRefresh !== this.data.avatarNeedsRefresh || avatarPickFailureMessage !== this.data.avatarPickFailureMessage ||
        nicknameFailureMessage !== this.data.nicknameFailureMessage || nicknameRetry !== this.data.nicknameRetry ||
        nicknameNeedsSubmit !== this.data.nicknameNeedsSubmit ||
        dateLocked !== this.data.dateLocked || dateNeedsRefresh !== this.data.dateNeedsRefresh || dateSaveFailed !== this.data.dateSaveFailed) {
      this.setData({
        avatarPicking, avatarSaving, avatarRetry, avatarFailed, avatarUnconfirmed, avatarNeedsReselect, avatarNeedsRefresh,
        avatarPickFailureMessage, nicknameFailureMessage, nicknameNeedsSubmit, nicknameRetry, dateLocked, dateNeedsRefresh, dateSaveFailed,
      })
    }
  },

  setEditFailure(field: EditFailureField, failure?: EditFailure) {
    this.editFailures = { ...this.editFailures, [field]: failure }
    this.syncEditControls()
  },

  reportEditFailure(field: EditFailureField, isCurrent: () => boolean, isSessionCurrent: () => boolean, title: string) {
    if (this.unloaded || !isSessionCurrent()) return
    if (isCurrent()) wx.showToast({ title, icon: 'none' })
    else this.setEditFailure(field, { title, isSessionCurrent })
  },

  captureSession() {
    if (!getProfileScope()) return () => false
    const { getCurrent } = captureCoupleWriteSession()
    return () => !!getCurrent()
  },

  clearOtherAccountProfile(scope: string) {
    if (this.displayedScope && this.displayedScope !== scope) {
      this.displayedScope = ''
      this.profileConfirmationReceipt = null
      this.avatarSources = {}
      this.avatarFailures = new Set<AvatarField>()
      this.avatarPreviewRetries.clear()
      this.pendingAvatarErrors.clear()
      cancelCuratedSheet(this)
      this.setData({ ...emptyProfile, avatarSheetOpen: false, postcardOpen: false, profileError: '', profileLoading: true, profileConfirmation: 'checking' })
    }
  },

  onRetryProfile() {
    if (this.data.hasProfile && this.data.profileConfirmation === 'checking') return
    return this.refresh(true, true)
  },

  async refresh(checkCloudReady?: boolean, acknowledgeWriteNotice = false, enteringPage = false) {
    if (!this.visible) return
    checkCloudReady ??= this.data.profileConfirmation === 'checking'
    const version = ++this.refreshVersion
    const cachedScope = getProfileScope()
    this.clearOtherAccountProfile(cachedScope)
    let confirmation: typeof this.profileConfirmationReceipt = null
    if (checkCloudReady) {
      this.profileConfirmationReceipt = null
      const replacingRead = this.data.hasProfile && this.data.profileConfirmation === 'checking'
      this.setData({ profileConfirmation: 'checking' })
      if (cachedScope) {
        const cachedCouple = getCouple()
        if (cachedCouple) this.renderProfileSummary(cachedScope, cachedCouple, this.profileLoadError())
      }
      if (!this.data.hasProfile) this.setData({ profileLoading: true, profileError: '' })
      await getAppInstance().waitBoot()
      if (version !== this.refreshVersion) return
      const notices = this.profileWriteNotices
      const draft = this.nicknameDraft?.unconfirmed ? this.nicknameDraft : null
      const avatarDraft: AvatarDraft | null = this.avatarDraft
      // Keep an earlier read from clearing a newer attempt's pending result.
      const avatarUnconfirmed = avatarDraft?.saving ? undefined : avatarDraft?.unconfirmed
      const cachedSession = getSession()
      const verifiedSession = typeof getVerifiedReadySession === 'function' ? getVerifiedReadySession() : null
      const nicknameSaving = this.nicknameDraft?.saving && this.nicknameDraft.isSessionCurrent()
      const dateSaving = this.dateEdit?.saving && this.dateEdit.isSessionCurrent()
      // 动态写入不会更新本地会话，缓存失效后需重新确认篇数和绑定状态。
      const force = enteringPage || !cachedSession?.couple?.memberB || acknowledgeWriteNotice ||
        replacingRead || !!this.profileReadIssue || !verifiedSession ||
        !!this.avatarPicker?.() || nicknameSaving || dateSaving || !!draft?.isSessionCurrent() ||
        ((avatarDraft?.saving || avatarUnconfirmed) && !!avatarDraft?.isSessionCurrent()) ||
        profileWriteFields.some(field => notices[field]?.isSessionCurrent())
      const reusedSession = !force && isReadySessionFresh() ? cachedSession : null
      const writes = getHomeWriteRevision()
      const snapshot = await syncSession(force).catch(() => null)
      if (version !== this.refreshVersion) return
      // A superseded read can return the same snapshot, but only a fresh read reconciles writes.
      const currentSnapshot = snapshot && snapshot === getSession() ? snapshot : null
      const freshSnapshot = currentSnapshot !== cachedSession ? currentSnapshot : null
      const confirmed = freshSnapshot || (currentSnapshot && currentSnapshot === reusedSession)
      this.profileReadIssue = !snapshot ? 'offline' : !confirmed ? 'unconfirmed' : null
      if (freshSnapshot) {
        if (freshSnapshot.couple?.memberB && writes !== undefined && writes === getHomeWriteRevision()) {
          confirmation = { at: Date.now(), writes, isSessionCurrent: this.captureSession() }
        }
        const remainingNotices = { ...this.profileWriteNotices }
        const dateNotice = notices.startDate
        if (dateNotice?.kind === 'unconfirmed' && dateNotice.startDate &&
            remainingNotices.startDate === dateNotice && dateNotice.isSessionCurrent() &&
            freshSnapshot.couple?.startDate === dateNotice.startDate) {
          delete remainingNotices.startDate
        }
        if (acknowledgeWriteNotice) {
          for (const field of profileWriteFields) {
            if (notices[field] === remainingNotices[field]) delete remainingNotices[field]
          }
        }
        const member = freshSnapshot.role === 'A' ? freshSnapshot.couple?.memberA : freshSnapshot.couple?.memberB
        if (draft && this.nicknameDraft === draft && draft.isSessionCurrent() &&
            member?.nickname?.trim() === draft.input.trim()) {
          this.nicknameDraft = null
          delete remainingNotices.nickname
        }
        if (getProfileScope() &&
            avatarDraft?.fileID && avatarUnconfirmed && this.avatarDraft === avatarDraft &&
            !avatarDraft.saving && avatarDraft.unconfirmed === avatarUnconfirmed &&
            avatarDraft.isSessionCurrent() && member?.avatarUrl === avatarDraft.fileID) {
          this.confirmAvatarDraft(avatarDraft)
        }
        this.profileWriteNotices = remainingNotices
      }
    }

    const scope = getProfileScope()
    this.clearOtherAccountProfile(scope)
    this.syncEditControls()
    const couple = getCouple()
    if (!scope || !couple) {
      const session = getSession()
      if (checkCloudReady && !this.profileReadIssue && session && session.status !== 'ready') {
        const isAccountCurrent = captureSessionAccount()
        let settled = false
        const fail = () => {
          if (settled) return
          settled = true
          if (version === this.refreshVersion && isAccountCurrent() && getSession()?.status === session.status) {
            this.setData({ profileLoading: false, profileError: '未能打开连接页，点击重试' })
          }
        }
        try {
          wx.reLaunch({
            url: '/pages/setup/setup',
            success: () => { settled = true },
            fail,
            complete: result => {
              if (result?.errMsg === 'reLaunch:ok') settled = true
              else if (result?.errMsg?.startsWith('reLaunch:fail')) fail()
            },
          })
        } catch {
          fail()
        }
      } else {
        this.setData({ profileLoading: false, profileError: this.profileLoadError() || '资料暂时离线，点击重试' })
      }
      return
    }
    if (checkCloudReady) this.setData({ profileConfirmation: this.profileReadIssue ? 'cached' : 'confirmed' })
    if (this.avatarPreviewRetries.size) {
      this.avatarPreviewRetries.clear()
      this.setData({ youAvatarPreviewRetry: false, themAvatarPreviewRetry: false })
    }
    this.avatarFailures = new Set<AvatarField>()
    const { me, partner } = this.renderProfileSummary(scope, couple, this.profileLoadError())
    this.openPendingPostcard()

    const isSessionCurrent = this.captureSession()
    const cloudAvatars = [me.avatarUrl, partner?.avatarUrl].filter((url): url is string => !!url?.startsWith('cloud://'))
    const resolveAvatarUrl = typeof resolveCloudUrl === 'function' ? resolveCloudUrl : toDisplayUrl
    const signedAvatars = cloudAvatars.length
      ? typeof resolveCloudUrls === 'function'
        ? resolveCloudUrls(cloudAvatars).catch((): Record<string, string> => ({}))
        : Promise.all([...new Set(cloudAvatars)].map(async url =>
          [url, await resolveAvatarUrl(url).catch(() => '')] as const,
        )).then(entries => Object.fromEntries(entries))
      : null
    const signed = signedAvatars ? await signedAvatars : null
    if (version !== this.refreshVersion) return
    this.clearOtherAccountProfile(getProfileScope())
    if (!isSessionCurrent()) return
    const patch: WechatMiniprogram.IAnyObject = {}
    for (const [field, url] of [['youAvatarSrc', me.avatarUrl], ['themAvatarSrc', partner?.avatarUrl]] as const) {
      if (!url || this.avatarPreviewRetries.has(field)) continue
      const source = url.startsWith('cloud://') ? signed?.[url] || '' : url
      if (source) {
        if (source !== this.data[field] || this.avatarSources[field] !== url) {
          patch[field] = source
          patch[avatarTokenFields[field]] = ++this.avatarSequence
        }
        this.avatarSources[field] = url
        this.avatarFailures.delete(field)
      } else {
        this.avatarFailures.add(field)
      }
    }
    const profileError = this.profileLoadError()
    if (profileError !== this.data.profileError) patch.profileError = profileError
    if (Object.keys(patch).length) this.setData(patch)
    if (confirmation) this.profileConfirmationReceipt = confirmation
  },

  profileLoadError() {
    const writeNotices: Partial<Record<ProfileWriteField, ProfileWriteNotice>> = this.profileWriteNotices
    const notices = Object.values(writeNotices).filter(notice => notice.isSessionCurrent())
    if (notices.some(notice => notice.kind === 'unconfirmed')) return '保存结果未能确认，点击刷新资料'
    if (this.profileReadIssue === 'offline') return '资料暂时离线，点击重试'
    if (this.profileReadIssue === 'unconfirmed') return '资料尚未确认，点击刷新'
    if (notices.some(notice => notice.kind === 'conflict')) return '资料已更新，点击刷新'
    return this.avatarFailures.size ? '头像加载失败，点击重试' : ''
  },

  onAvatarImageError(e: WechatMiniprogram.BaseEvent) {
    if (this.unloaded) return
    const field: unknown = e.currentTarget.dataset.field
    const token = Number(e.currentTarget.dataset.token)
    if (field !== 'youAvatarSrc' && field !== 'themAvatarSrc') return
    if (!this.visible) {
      if (this.data[field] && this.data[avatarTokenFields[field]] === token) this.pendingAvatarErrors.set(field, token)
      return
    }
    this.clearOtherAccountProfile(getProfileScope())
    this.markAvatarImageFailed(field, token)
  },

  markAvatarImageFailed(field: AvatarField, token: number, retry?: AvatarPreviewRetry) {
    const src = this.data[field]
    if (!src || this.data[avatarTokenFields[field]] !== token) return
    const fileID = this.avatarSources[field]
    if (fileID?.startsWith('cloud://') && peekCachedUrl(fileID) === src) invalidateCachedUrl(fileID)
    const localAvatar = field === 'youAvatarSrc' ? this.confirmedAvatar : null
    let fallback = ''
    if (localAvatar && localAvatar.fileID === fileID && localAvatar.isSessionCurrent()) {
      if (src === localAvatar.path || isLocalAvatarMissing(localAvatar.path)) this.confirmedAvatar = null
      else fallback = localAvatar.path
    }
    if (retry && !fallback) this.avatarPreviewRetries.set(field, retry)
    const previewRetry = this.avatarPreviewRetries.has(field)
    if (!previewRetry) this.avatarFailures.add(field)
    this.setData({
      [field]: fallback,
      [avatarTokenFields[field]]: ++this.avatarSequence,
      ...(previewRetry ? { [avatarPreviewRetryFields[field]]: true } : {}),
      profileError: this.profileLoadError(),
    })
  },

  renderProfileSummary(scope: string, couple: NonNullable<ReturnType<typeof getCouple>>, profileError = '') {
    const id = getIdentity()
    const { me, partner } = getRelationshipMembers()
    const confirmed = this.confirmedAvatar
    if (confirmed && (!confirmed.isSessionCurrent() || confirmed.fileID !== me.avatarUrl)) this.confirmedAvatar = null
    const localAvatar = this.confirmedAvatar
    const avatarPatch: WechatMiniprogram.IAnyObject = {}
    for (const [field, url] of [['youAvatarSrc', me.avatarUrl], ['themAvatarSrc', partner?.avatarUrl]] as const) {
      const sameAvatar = this.avatarSources[field] === url
      const cached = url?.startsWith('cloud://') ? (typeof peekCachedUrl === 'function' ? peekCachedUrl(url) : '') : url
      const local = field === 'youAvatarSrc' ? localAvatar?.path : ''
      const src = cached || (sameAvatar && this.data[field]) || local || ''
      if (src !== this.data[field] || (src && !sameAvatar)) {
        avatarPatch[field] = src
        avatarPatch[avatarTokenFields[field]] = ++this.avatarSequence
      }
      this.avatarSources[field] = url
    }
    const created = new Date(couple.createdAt)
    const spaceCreatedDate = Number.isFinite(couple.createdAt) && couple.createdAt > 0 && Number.isFinite(created.getTime())
      ? todayKey(created) : ''
    const youNickname = me.nickname?.trim()
    const themNickname = partner?.nickname?.trim()
    this.displayedScope = scope
    this.syncWishProgress()
    this.setData({
      hasProfile: true,
      profileLoading: false,
      youName: youNickname || '你',
      themName: themNickname || 'TA',
      youInitial: Array.from(youNickname || '')[0] || '我',
      themInitial: Array.from(themNickname || '')[0] || 'TA',
      startDate: couple.startDate,
      startDateLabel: couple.startDate?.replace(/-/g, '.') || '',
      togetherAnniversaryText: getTogetherAnniversaryText(couple.startDate, this.data.dateEnd, !!couple.memberB),
      spaceCreatedDate,
      spaceStats: getSpaceStats(couple),
      days: daysBetween(couple.startDate),
      role: id.role,
      bound: !!couple.memberB,
      partnerWechatId: couple.partnerWechatId ?? '',
      profileError,
      ...avatarPatch,
    })
    return { me, partner }
  },

  captureEdit() {
    const isSessionCurrent = this.captureSession()
    const version = this.editVersion
    return () => this.visible && version === this.editVersion && isSessionCurrent()
  },

  captureAvatarPreview() {
    const isEditCurrent = this.captureEdit()
    const version = this.refreshVersion
    const previewVersion = this.avatarPreviewVersion
    const { bound, youAvatarToken, themAvatarToken } = this.data
    const { me, partner } = getRelationshipMembers()
    const ownFile = me.avatarUrl
    const partnerFile = partner?.avatarUrl
    return () => {
      const { avatarPicking, avatarSaving, avatarRetry, avatarPickFailureMessage } = this.data
      if (!isEditCurrent() || version !== this.refreshVersion || previewVersion !== this.avatarPreviewVersion ||
          this.displayedScope !== getProfileScope() || this.data.bound !== bound ||
          this.data.youAvatarToken !== youAvatarToken || this.data.themAvatarToken !== themAvatarToken ||
          avatarPicking || avatarSaving || avatarRetry || avatarPickFailureMessage) return false
      const members = getRelationshipMembers()
      return members.me.avatarUrl === ownFile && members.partner?.avatarUrl === partnerFile
    }
  },

  async onPreviewAvatars(e: WechatMiniprogram.TouchEvent) {
    const { youAvatarSrc, themAvatarSrc, youAvatarToken, themAvatarToken, youAvatarPreviewRetry } = this.data
    const { token, partnerToken, startAt } = e.currentTarget.dataset
    if (!this.visible || this.pendingAvatarPreview?.() || token !== youAvatarToken || partnerToken !== themAvatarToken ||
        !this.displayedScope || this.displayedScope !== getProfileScope()) return
    const { bound, avatarPicking, avatarSaving, avatarRetry, avatarPickFailureMessage, themAvatarPreviewRetry } = this.data
    if (avatarPicking || avatarSaving || avatarRetry || avatarPickFailureMessage) return
    const { me, partner } = getRelationshipMembers()
    if (((youAvatarSrc || youAvatarPreviewRetry) && this.avatarSources.youAvatarSrc !== me.avatarUrl) ||
        ((themAvatarSrc || themAvatarPreviewRetry) && this.avatarSources.themAvatarSrc !== partner?.avatarUrl)) return
    const field: AvatarField = startAt === 'partner' || (!youAvatarSrc && !youAvatarPreviewRetry) ? 'themAvatarSrc' : 'youAvatarSrc'
    if (!bound && field === 'themAvatarSrc') return
    const retry = this.avatarPreviewRetries.get(field)
    if (retry ? retry.loading || !retry.isSessionCurrent() : !this.data[field]) return
    this.onCloseAvatarSheet()
    this.avatarPreviewVersion++
    if (retry) {
      const isCurrent = this.captureAvatarPreview()
      retry.loading = true
      const src = await toDisplayUrl(retry.fileID).catch(() => '')
      retry.loading = false
      if (!isCurrent() || this.avatarPreviewRetries.get(field) !== retry) return
      if (!src || src === retry.failedSrc) {
        if (src && peekCachedUrl(retry.fileID) === src) invalidateCachedUrl(retry.fileID)
        wx.showToast({ title: '未能查看头像，请重试', icon: 'none' })
        return
      }
      this.avatarPreviewRetries.delete(field)
      this.avatarFailures.delete(field)
      this.setData({
        [field]: src,
        [avatarTokenFields[field]]: ++this.avatarSequence,
        [avatarPreviewRetryFields[field]]: false,
        profileError: this.profileLoadError(),
      })
    }
    this.openAvatarPreview(field)
  },

  openAvatarPreview(field: AvatarField) {
    const current = this.data[field]
    if (!current) return
    const { bound, youAvatarSrc, themAvatarSrc } = this.data
    const urls = Array.from(new Set((bound ? [youAvatarSrc, themAvatarSrc] : [youAvatarSrc]).filter(Boolean)))
    const token = this.data[avatarTokenFields[field]]
    const fileID = this.avatarSources[field]
    const isCurrent = this.pendingAvatarPreview = this.captureAvatarPreview()
    let settled = false
    const settle = () => {
      if (settled) return false
      settled = true
      if (this.pendingAvatarPreview === isCurrent) this.pendingAvatarPreview = null
      return true
    }
    const fail = (err?: WechatMiniprogram.GeneralCallbackResult) => {
      if (!settle()) return
      const errMsg = err?.errMsg ?? ''
      if (!isCurrent() || /\bcancel\b/i.test(errMsg)) return
      if (fileID?.startsWith('cloud://') && /^https?:\/\//i.test(current) && isExpiredAvatarPreview(errMsg) &&
          !urls.some(url => url !== current && errMsg.includes(url))) {
        this.markAvatarImageFailed(field, token, { fileID, failedSrc: current, isSessionCurrent: this.captureSession(), loading: false })
      }
      wx.showToast({ title: '未能查看头像，请重试', icon: 'none' })
    }
    try {
      wx.previewImage({
        current, urls, success: settle, fail,
        complete: result => {
          if (result?.errMsg === 'previewImage:ok') settle()
          else fail(result)
        },
      })
    } catch {
      fail()
    }
  },

  openPendingPostcard() {
    const pending = this.pendingPostcard
    if (!pending || !this.visible || this.data.profileConfirmation !== 'confirmed') return
    this.pendingPostcard = null
    if (pending.isCurrent() && this.data.bound) this.openPostcard(pending.title)
  },

  onOpenPostcard() { this.openPostcard('') },

  openPostcard(milestoneTitle: string) {
    if (!this.visible || !this.data.bound || this.data.postcardOpen || this.data.avatarSheetOpen) return
    const scope = getProfileScope()
    if (!scope || scope !== this.displayedScope) {
      this.clearOtherAccountProfile(scope)
      return
    }
    lightHaptic()
    const { me, partner } = getRelationshipMembers()
    const local = this.confirmedAvatar
    const localPath = local?.fileID === me.avatarUrl && local?.isSessionCurrent() && !isLocalAvatarMissing(local.path)
      ? local.path : ''
    this.setData({
      milestoneTitle, postcardOpen: true, sheetAttempt: openCuratedSheet(this, () => this.onClosePostcard()),
      youAvatarSource: localPath || me.avatarUrl || '',
      themAvatarSource: partner?.avatarUrl || '',
    })
  },

  onPostcardPreviewStart() {
    if (this.visible && this.data.postcardOpen) this.postcardPreview = 'starting'
  },

  onPostcardPreviewCancel() {
    if (this.postcardPreview === 'starting') this.postcardPreview = ''
  },

  onClosePostcard() {
    cancelCuratedSheet(this)
    this.postcardPreview = ''
    if (this.data.postcardOpen) this.setData({ postcardOpen: false, milestoneTitle: '' })
  },

  onOpenAvatarSheet(e: WechatMiniprogram.TouchEvent) {
    if (!this.visible || this.data.avatarSheetOpen || this.data.avatarPicking || this.data.avatarSaving ||
        e.currentTarget.dataset.slot !== getIdentity().role) return
    lightHaptic()
    this.setData({ avatarSheetOpen: true })
  },

  onCloseAvatarSheet() {
    if (!this.data.avatarSheetOpen) return
    this.setData({ avatarSheetOpen: false })
  },

  async onTapAvatar(e: WechatMiniprogram.TouchEvent) {
    this.onCloseAvatarSheet()
    this.syncEditControls()
    const isCurrent = this.captureEdit()
    if (!isCurrent() || this.avatarPicker || this.avatarDraft?.saving) return
    if (e.currentTarget.dataset.slot !== getIdentity().role) {
      wx.showToast({ title: '只能更换自己的头像', icon: 'none' })
      return
    }
    return this.chooseAvatar()
  },

  async chooseAvatar() {
    const isCurrent = this.captureEdit()
    const picker = this.captureSession()
    this.avatarPicker = picker
    this.setEditFailure('avatar')
    let path: string
    try {
      path = await pickLocalAvatar()
    } catch (err) {
      if (this.avatarPicker !== picker) return
      this.avatarPicker = null
      this.syncEditControls()
      if (!(err instanceof Error && err.message === 'cancel')) {
        this.reportEditFailure('avatar', isCurrent, picker, '未能选择头像，请重试')
      }
      return
    }
    if (this.avatarPicker !== picker) return
    this.avatarPicker = null
    if (!picker()) {
      this.syncEditControls()
      return
    }
    this.discardAvatar()
    this.avatarDraft = { path, fileID: '', isSessionCurrent: picker, saving: false, failed: false }
    this.syncEditControls()
    if (isCurrent() && this.avatarDraft.path) return this.onRetryAvatar()
  },

  confirmAvatarDraft(draft: AvatarDraft) {
    draft.release?.(true)
    draft.release = undefined
    if (this.avatarDraft !== draft) return
    this.avatarDraft = null
    // Use the selected image while the saved cloud file's display URL is unavailable.
    if (draft.isSessionCurrent() && !isLocalAvatarMissing(draft.path)) this.confirmedAvatar = draft
  },

  async onRetryAvatar() {
    this.syncEditControls()
    const draft = this.avatarDraft
    if (!this.visible || this.avatarPicker || !draft || draft.saving || this.data.avatarNeedsRefresh) return
    if (!draft.fileID && !draft.path) return this.chooseAvatar()
    const isCurrent = this.captureEdit()
    draft.saving = true
    draft.failed = false
    this.setEditFailure('avatar')
    let submitted = false
    let isCurrentDraft = false
    try {
      if (!draft.fileID) draft.fileID = await uploadAvatar(draft.path, release => { draft.release = release })
      if (!isCurrent() || this.avatarDraft !== draft) return
      submitted = true
      await updateProfile({ avatarUrl: draft.fileID })
      isCurrentDraft = this.avatarDraft === draft
      this.confirmAvatarDraft(draft)
    } catch (err) {
      const conflict = submitted && isProfileConflict(err)
      draft.failed = !conflict
      draft.unconfirmed = submitted && (err as { resultUncertain?: boolean } | undefined)?.resultUncertain === true ? Symbol() : undefined
      if (this.avatarDraft === draft && draft.isSessionCurrent()) {
        this.setProfileWriteNotice('avatar', conflict ? { kind: 'conflict', isSessionCurrent: draft.isSessionCurrent } : undefined)
      }
      return
    } finally {
      draft.saving = false
      if (this.avatarDraft !== draft) {
        draft.release?.(false)
        draft.release = undefined
      }
      this.syncEditControls()
    }
    if (!isCurrentDraft || !draft.isSessionCurrent()) return
    this.setProfileWriteNotice('avatar')
    if (isCurrent()) wx.showToast({ title: '头像已更新', icon: 'success' })
    if (this.visible) await this.refresh()
  },

  onThemeBoundary() {
    const themeId = getThemeId()
    const autoDarkroom = isAutoDarkroomEnabled?.() ?? false
    if (!this.visible || (themeId === this.data.themeId && autoDarkroom === this.data.autoDarkroom)) return
    const { themeLabel, themeHint } = themeData(themeId, this.data.themeStyle)
    this.setData({ themeId, themeLabel, themeHint, autoDarkroom, themeShowToken: ++themeShowSequence })
    const tabBar = this.getTabBar?.() as { refreshTheme?: () => void } | undefined
    tabBar?.refreshTheme?.()
  },

  onToggleAutoDarkroom(e: WechatMiniprogram.BaseEvent) {
    if (!this.visible || Number(e.currentTarget.dataset.themeShowToken) !== this.data.themeShowToken) return
    setAutoDarkroomEnabled(!this.data.autoDarkroom)
    lightHaptic()
    syncTheme(this)
    this.onThemeBoundary()
  },

  onSelectTheme(e: WechatMiniprogram.BaseEvent) {
    if (!this.visible) return
    const { theme, themeShowToken } = e.currentTarget.dataset
    if (Number(themeShowToken) !== this.data.themeShowToken) return
    const option = THEME_OPTIONS.find(option => option.id === theme)
    if (!option) return
    const wasAutomatic = this.data.autoDarkroom
    const themeStyle = setTheme(option.id)
    const themeId = getThemeId()
    const autoDarkroom = isAutoDarkroomEnabled?.() ?? false
    if (themeId === this.data.themeId && autoDarkroom === wasAutomatic) return
    lightHaptic()
    this.setData({ ...themeData(themeId, themeStyle), ...(autoDarkroom !== wasAutomatic && { autoDarkroom }) })
    const tabBar = this.getTabBar?.() as { refreshTheme?: () => void } | undefined
    tabBar?.refreshTheme?.()
    if (wasAutomatic && !autoDarkroom) wx.showToast({ title: '已切换为手动主题', icon: 'none' })
  },

  syncProfileError() {
    if (!this.visible) return
    const profileError = this.profileLoadError()
    if (profileError !== this.data.profileError) this.setData({ profileError })
  },

  setProfileWriteNotice(field: ProfileWriteField, notice?: ProfileWriteNotice) {
    const notices = { ...this.profileWriteNotices }
    if (notice) notices[field] = notice
    else delete notices[field]
    this.profileWriteNotices = notices
    if (field === 'avatar' || field === 'startDate') this.syncEditControls()
    this.syncProfileError()
  },

  onEditNickname() {
    this.syncEditControls()
    const isCurrent = this.captureEdit()
    // 同一前台期间只打开一个弹窗，返页时仍可接收同会话的旧确认以保留草稿。
    if (!isCurrent() || this.nicknameModal?.()) return
    const isSessionCurrent = this.captureSession()
    this.nicknameModal = isCurrent
    if (this.editFailures.nickname?.title === nicknameModalFailure) this.setEditFailure('nickname')
    const settle = () => {
      if (this.nicknameModal !== isCurrent) return false
      this.nicknameModal = null
      return !this.unloaded && isSessionCurrent()
    }
    const fail = (err: unknown) => {
      if (!settle()) return
      const failure = err as { errMsg?: string; message?: string } | null
      if (/\bcancel\b/i.test(failure?.errMsg ?? failure?.message ?? String(err))) return
      this.reportEditFailure('nickname', isCurrent, isSessionCurrent, nicknameModalFailure)
    }
    try {
      wx.showModal({
        title: '修改昵称',
        editable: true,
        placeholderText: '你的昵称',
        content: this.nicknameDraft?.input ?? getIdentity().nickname,
        success: res => {
          if (settle() && res.confirm) return this.saveNickname(res.content ?? '', isCurrent, isSessionCurrent)
        },
        fail,
        complete: res => {
          if (res?.errMsg?.startsWith('showModal:fail')) fail(res)
          else settle()
        },
      })
    } catch (err) {
      fail(err)
    }
  },

  async saveNickname(input: string, isCurrent: () => boolean, isSessionCurrent: () => boolean) {
    const nickname = input.trim()
    if (!nickname) {
      if (isCurrent()) wx.showToast({ title: '请输入昵称', icon: 'none' })
      return
    }
    if ([...nickname].length > 32) {
      if (isCurrent()) wx.showToast({ title: '昵称最多 32 个字哦', icon: 'none' })
      return
    }
    const draft: NicknameDraft = { input, isSessionCurrent, needsSubmit: !isCurrent() }
    this.nicknameDraft = draft
    this.setEditFailure('nickname')
    if (draft.needsSubmit) return
    draft.saving = true
    try {
      await updateProfile({ nickname })
    } catch (err) {
      if (this.nicknameDraft !== draft || !isSessionCurrent()) return
      draft.unconfirmed = (err as { resultUncertain?: boolean } | undefined)?.resultUncertain === true
      const conflict = isProfileConflict(err)
      if (draft.unconfirmed || conflict) {
        this.setEditFailure('nickname')
        this.setProfileWriteNotice('nickname', { kind: draft.unconfirmed ? 'unconfirmed' : 'conflict', isSessionCurrent })
      } else {
        draft.failed = true
        this.syncEditControls()
        this.setProfileWriteNotice('nickname')
        const title = err instanceof Error ? err.message : '昵称保存失败，请重试'
        if (isCurrent()) wx.showToast({ title, icon: 'none' })
      }
      return
    } finally {
      draft.saving = false
    }
    if (!isSessionCurrent() || this.unloaded) return
    if (this.nicknameDraft === draft) {
      this.nicknameDraft = null
      this.setProfileWriteNotice('nickname')
      if (isCurrent()) wx.showToast({ title: '已更新', icon: 'success' })
    }
    // A merged write invalidates any pre-write session read. Keep the saved name visible
    // and re-read while checking so the partner's profile can still become current.
    if (this.visible) {
      const nickname = getIdentity().nickname?.trim()
      const youName = nickname || '你'
      const youInitial = Array.from(nickname || '')[0] || '我'
      if (youName !== this.data.youName || youInitial !== this.data.youInitial) this.setData({ youName, youInitial })
      if (this.data.profileConfirmation === 'checking') void this.refresh(true)
    }
  },

  onPickStartDate(e: WechatMiniprogram.PickerChange) {
    this.syncEditControls()
    const isCurrent = this.captureEdit()
    const next = String(e.detail.value)
    if (!isCurrent() || this.dateEdit || this.data.dateNeedsRefresh || !next || next === this.data.startDate) return
    const edit = { isSessionCurrent: this.captureSession(), saving: false }
    this.dateEdit = edit
    this.syncEditControls()
    const release = () => {
      if (this.dateEdit !== edit) return
      this.dateEdit = null
      this.syncEditControls()
    }
    const releaseModal = () => {
      if (edit.saving || this.dateEdit !== edit) return false
      release()
      return true
    }
    const fail = (err: unknown) => {
      if (!releaseModal() || !isCurrent()) return
      const failure = err as { errMsg?: string; message?: string } | null
      if (/\bcancel\b/i.test(failure?.errMsg ?? failure?.message ?? String(err))) return
      wx.showToast({ title: '未能打开日期确认，请重新选择', icon: 'none' })
    }
    try {
      wx.showModal({
        title: '修改开始日期？',
        content: [
          `原日期：${this.data.startDate || '未设置'}`,
          `新日期：${next}`,
          `改后今天是你们在一起的第 ${daysBetween(next)} 天。`,
          '已有回忆的日期保持不变。',
        ].join('\n'),
        confirmText: '确认修改',
        cancelText: '再想想',
        success: async res => {
          if (edit.saving) return
          try {
            if (!isCurrent() || this.dateEdit !== edit || !res.confirm) return
            edit.saving = true
            this.dateFailure = null
            this.syncEditControls()
            await updateStartDate(next)
            if (this.dateEdit !== edit || !edit.isSessionCurrent()) return
            this.setProfileWriteNotice('startDate')
            if (isCurrent()) wx.showToast({ title: '已更新', icon: 'success' })
            // A write finished after a hide/show may need to replace the earlier read.
            if (this.visible) void this.refresh()
          } catch (err) {
            if (this.dateEdit !== edit || !edit.isSessionCurrent()) return
            const unconfirmed = (err as { resultUncertain?: boolean } | undefined)?.resultUncertain === true
            if (unconfirmed || isProfileConflict(err)) {
              this.setProfileWriteNotice('startDate', {
                kind: unconfirmed ? 'unconfirmed' : 'conflict',
                isSessionCurrent: edit.isSessionCurrent,
                startDate: unconfirmed ? next : undefined,
              })
            } else if (!isCurrent()) {
              this.dateFailure = edit.isSessionCurrent
            }
            if (isCurrent()) wx.showToast({ title: err instanceof Error ? err.message : '更新失败', icon: 'none' })
          } finally {
            release()
          }
        },
        fail,
        complete: res => {
          if (res?.errMsg?.startsWith('showModal:fail')) fail(res)
          else releaseModal()
        },
      })
    } catch (err) {
      fail(err)
    }
  },

  openPage(url: string, failure: string, reportMissingResult = false, haptic = false) {
    if (!this.visible) return
    if (this.navigation?.isCurrent()) return
    if (haptic) lightHaptic()
    let isCurrent: () => boolean
    if (getProfileScope()) {
      isCurrent = this.captureSession()
    } else {
      const isAccountCurrent = captureSessionAccount()
      isCurrent = () => isAccountCurrent() && !getProfileScope()
    }
    const navigation = this.navigation = { isCurrent }
    let opened = false
    const release = () => {
      if (opened || this.navigation !== navigation) return false
      this.navigation = null
      return true
    }
    const fail = () => {
      if (release() && this.visible && isCurrent()) wx.showToast({ title: failure, icon: 'none' })
    }
    try {
      wx.navigateTo({
        url,
        success: () => { opened = true },
        fail,
        complete: res => {
          if (res?.errMsg === 'navigateTo:ok') opened = true
          else if (reportMissingResult || res?.errMsg?.startsWith('navigateTo:fail')) fail()
          else release()
        },
      })
    } catch {
      fail()
    }
  },

  onTapAuthorMemories(e: WechatMiniprogram.BaseEvent) {
    if (typeof openMomentsContext !== 'function') return
    const { author } = e.currentTarget.dataset
    if (!this.visible || !this.data.hasProfile || this.displayedScope !== getProfileScope() ||
        (author !== 'me' && (author !== 'partner' || !this.data.bound)) || this.navigation?.isCurrent()) return
    this.discardNavigation()
    const isSessionCurrent = this.captureSession()
    const isCurrent = () => this.navigation === navigation && !navigation.discarded && !this.unloaded && isSessionCurrent()
    const navigation: NonNullable<typeof this.navigation> = this.navigation = { isCurrent }
    if (!isCurrent()) {
      this.navigation = null
      return
    }
    lightHaptic()
    navigation.cancel = openMomentsContext({ locationKey: '', label: '', authorFilter: author, isCurrent }, {
      fail: () => {
        if (isCurrent() && this.visible) wx.showToast({ title: '未能打开回忆，请重试', icon: 'none' })
        if (this.navigation === navigation) this.navigation = null
      },
    })
    if (navigation.discarded) navigation.cancel?.({ discardStale: true })
    if (!navigation.cancel && this.navigation === navigation) this.navigation = null
  },

  onTapInvite() {
    if (!this.data.hasProfile || this.data.profileConfirmation !== 'confirmed' || this.data.bound ||
        this.displayedScope !== getProfileScope()) return
    this.openPage('/pages/bind/bind', '未能打开邀请页，请重试', true)
  },

  onTapAnniversaries() {
    this.openPage('/subpages/anniversaries/anniversaries', '未能打开纪念日，请重试', true, true)
  },

  onTapWishes() {
    this.openPage('/subpages/wishes/wishes', '未能打开心愿清单，请重试', true, true)
  },

  onTapMap() {
    this.openPage('/subpages/map/map', '未能打开足迹，请重试', true, true)
  },

  onTapLoverNotes() {
    this.openPage('/subpages/lover-notes/lover-notes', '未能打开偏爱手账，请重试', true, true)
  },

  onTapPicks() {
    this.openPage('/subpages/picks/picks', '未能打开今日签筒，请重试', true, true)
  },

  onTapZine() {
    this.openPage('/subpages/zine/zine', '未能打开年度特刊，请重试', true, true)
  },

  onTapBackup() {
    this.openPage('/subpages/backup/backup', '未能打开备份，请重试')
  },

})
