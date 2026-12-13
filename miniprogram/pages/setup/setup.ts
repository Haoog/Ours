// pages/setup/setup.ts — 创建双人空间（你）

import { redeemAccessCode, updateProfile, uploadAvatar } from '../../services/store'
import {
  captureCoupleWriteSession, captureSessionAccount, getSession, getVerifiedReadySession, readActivationSession, StaleSessionError,
} from '../../services/session'
import { getAppInstance, SetupConnection } from '../../app'
import { getThemeStyle, syncTheme } from '../../services/theme'
import { msUntilNextBusinessDay, todayKey } from '../../services/date'
import { lightHaptic } from '../../utils/haptics'

type SubmissionError =
  | { field: 'code' | 'date' | 'nickname'; message: string; uncertain?: never }
  | { field: 'submit'; message: string; uncertain?: true }
type ActivationCheck = 'unconfirmed' | 'available' | 'finished'

function isMissingAvatar(error: unknown): boolean {
  const failure = error as { errMsg?: string; message?: string } | null
  return /\bENOENT\b|no such file or directory|file (?:does not exist|not found)/i.test(
    failure?.errMsg ?? failure?.message ?? String(error),
  )
}

function isAvatarPathMissing(path: string): boolean {
  try {
    wx.getFileSystemManager().accessSync(path)
    return false
  } catch (error) {
    return isMissingAvatar(error)
  }
}

function activationError(error: unknown): SubmissionError {
  const failure = error as (Error & { business?: boolean }) | undefined
  if (failure?.message === '无法确认空间身份，请重试') {
    return { field: 'submit', message: failure.message, uncertain: true }
  }
  if (!failure?.business) {
    return { field: 'submit', message: '暂时无法连接，请稍后重试', uncertain: true }
  }
  const message = failure.message
  switch (message) {
    case '请输入有效的邀请码':
    case '邀请码不存在':
    case '邀请码已使用或已失效':
    case '邀请码已过期':
      return { field: 'code', message }
    case '请选择在一起的开始日期':
    case '日期格式不正确':
    case '开始日期不能晚于今天':
      return { field: 'date', message }
    case '昵称无效，最多32个字':
      return { field: 'nickname', message }
    case '这个空间已被暂停使用，请联系管理员':
    case '这个空间的授权已过期，请联系管理员':
      return { field: 'submit', message }
    default:
      return { field: 'submit', message: '激活失败，请稍后重试', uncertain: true }
  }
}

Page({
  data: {
    themeStyle: getThemeStyle(),
    accessCode: '',
    nickname: '',
    avatarUrl: '',
    startDate: '',
    dateEnd: '',
    connection: 'connecting' as SetupConnection,
    submitting: false,
    activationChecking: false,
    homeNavigationPending: false,
    activated: false,
    returnToDetail: false,
    detailNavigationFailed: false,
    avatarRetry: false,
    avatarNeedsReselect: false,
    statusMessage: '',
    submissionError: null as SubmissionError | null,
  },

  /** chooseAvatar 返回的临时路径，建空间后再上传 */
  avatarTempPath: '',
  avatarRetryPath: '',
  avatarDraft: null as { path: string; fileID: string; saving: boolean; release?: (published: boolean) => void } | null,
  unloaded: false,
  hidden: false,
  visibilityVersion: 0,
  resumeSubmission: undefined as (() => void) | undefined,
  loadingVisible: false,
  resumeHome: false,
  homeNavigation: null as symbol | null,
  homeTimer: 0,
  midnightTimer: undefined as ReturnType<typeof setTimeout> | undefined,
  // 兑换前跟踪账号，确认激活后也跟踪当前空间。
  isActivationAccount: undefined as (() => boolean) | undefined,
  detailReturn: undefined as (() => string | undefined) | undefined,
  uncertainError: null as SubmissionError | null,
  uncertainOpenid: '',
  activationCheck: null as Promise<ActivationCheck> | null,
  recheckActivation: false,

  async onLoad() {
    syncTheme(this)
    const app = getAppInstance()
    this.detailReturn = app.takeDetailReturn()
    if (this.detailReturn?.()) this.setData({ returnToDetail: true })
    this.onSessionRecovered()
    await app.waitBoot()
    this.onSessionRecovered()
  },

  onShow() {
    syncTheme(this)
    this.hidden = false
    this.updateCalendar()
    const resume = this.resumeSubmission
    this.resumeSubmission = undefined
    resume?.()
    if ((this.data.activated || this.data.submissionError) && this.isActivationAccount?.() === false) this.resetActivation()
    this.checkAvatarRetryPath()
    if (!this.onActivationReconnect(true)) this.onSessionRecovered()
    if (this.resumeHome) {
      this.resumeHome = false
      this.enterHome()
    }
  },

  onHide() {
    this.hidden = true
    if (this.midnightTimer !== undefined) clearTimeout(this.midnightTimer)
    this.visibilityVersion++
    this.hideSubmissionLoading()
  },

  updateCalendar() {
    if (this.midnightTimer !== undefined) clearTimeout(this.midnightTimer)
    if (this.hidden || this.unloaded) return
    const now = new Date()
    const dateEnd = todayKey(now)
    if (dateEnd !== this.data.dateEnd) this.setData({ dateEnd })
    this.midnightTimer = setTimeout(() => this.updateCalendar(), msUntilNextBusinessDay(now))
  },

  onActivationReconnect(recheck = false): boolean {
    if (this.unloaded || !this.uncertainError) return false
    if (!this.hidden) {
      if (this.activationCheck && recheck) this.recheckActivation = true
      void this.confirmActivation()
    }
    return true
  },

  confirmActivation(): Promise<ActivationCheck> {
    if (this.activationCheck) return this.activationCheck
    const check = async (): Promise<ActivationCheck> => {
      if (this.unloaded || this.hidden || !this.uncertainError) return 'finished'
      if (!this.isActivationAccount?.()) {
        this.resetActivation()
        return 'finished'
      }
      const error = this.uncertainError
      const session = await readActivationSession().catch(() => null)
      if (this.unloaded) return 'finished'
      if (!this.isActivationAccount?.()) {
        this.updateWhenVisible(() => this.resetActivation())
        return 'finished'
      }
      if (session?.status === 'ready' && session.coupleId && session === getVerifiedReadySession()) {
        const { getCurrent } = captureCoupleWriteSession()
        // 回查期间仍可选头像，确认是发起兑换的账号后再取当前草稿。
        const avatarPath = this.uncertainOpenid && this.uncertainOpenid === session.openid ? this.avatarTempPath : ''
        this.uncertainError = null
        this.uncertainOpenid = ''
        this.isActivationAccount = () => !!getCurrent()
        const finish = async () => {
          if (!getCurrent()) {
            this.resetActivation()
            return
          }
          this.setData({ submissionError: null })
          if (avatarPath) await this.finishActivation(avatarPath)
          else this.onSessionRecovered()
        }
        if (this.hidden) this.updateWhenVisible(() => { void finish() })
        else await finish()
        return 'finished'
      }
      if (this.hidden) return 'unconfirmed'
      if (!session || session.status === 'ready') {
        this.setData({ submissionError: error })
        return 'unconfirmed'
      }
      if (session.status === 'needsInviteCode') {
        this.setData({ submissionError: error })
        return 'available'
      }
      this.uncertainError = null
      this.uncertainOpenid = ''
      this.setData({ submissionError: null })
      this.onSessionRecovered()
      return 'finished'
    }
    this.setData({ activationChecking: true })
    this.activationCheck = check().then(result => {
      const recheck = this.recheckActivation && result === 'unconfirmed'
      this.recheckActivation = false
      this.activationCheck = null
      if (!this.unloaded) this.setData({ activationChecking: false })
      if (recheck) this.onActivationReconnect()
      return result
    })
    return this.activationCheck
  },

  resetActivation() {
    this.isActivationAccount = () => false
    this.detailReturn = undefined
    this.resumeSubmission = undefined
    this.uncertainError = null
    this.uncertainOpenid = ''
    this.avatarTempPath = ''
    this.discardAvatar()
    this.resumeHome = false
    this.homeNavigation = null
    clearTimeout(this.homeTimer)
    this.hideSubmissionLoading()
    const dateEnd = todayKey()
    this.setData({
      accessCode: '', nickname: '', avatarUrl: '', startDate: dateEnd, dateEnd,
      connection: getAppInstance().getSetupConnection(),
      submitting: false, homeNavigationPending: false, activated: false, returnToDetail: false, detailNavigationFailed: false,
      avatarRetry: false, avatarNeedsReselect: false, statusMessage: '', submissionError: null,
    })
  },

  onSessionRecovered() {
    if (this.unloaded || this.hidden || this.uncertainError || this.data.submitting || this.data.activated) return
    if (this.isActivationAccount?.() !== false && getVerifiedReadySession()?.coupleId) {
      const { getCurrent } = captureCoupleWriteSession()
      this.isActivationAccount = () => !!getCurrent()
      this.setData({ activated: true, statusMessage: '', submissionError: null })
      this.enterHome()
      return
    }
    const connection = getAppInstance().getSetupConnection()
    if (connection === this.data.connection) return
    const dateEnd = todayKey()
    const startDate = connection === 'needsInviteCode' ? this.data.startDate || dateEnd : this.data.startDate
    this.setData({ connection, dateEnd, startDate })
  },

  onRetryConnection() {
    if (this.unloaded || this.hidden || (this.data.connection !== 'retry' && this.data.connection !== 'unavailable') ||
        this.data.submitting || this.uncertainError || this.data.activated) return
    lightHaptic()
    if (this.isActivationAccount?.() === false) this.isActivationAccount = undefined
    return getAppInstance().runBoot()
  },

  onUnload() {
    this.unloaded = true
    this.discardAvatar()
    this.resumeSubmission = undefined
    if (this.midnightTimer !== undefined) clearTimeout(this.midnightTimer)
    this.homeNavigation = null
    clearTimeout(this.homeTimer)
    this.hideSubmissionLoading()
  },

  updateWhenVisible(update: () => void) {
    if (this.unloaded) return
    if (this.hidden) this.resumeSubmission = update
    else update()
  },

  showSubmissionLoading(title: string) {
    this.loadingVisible = true
    wx.showLoading({ title })
  },

  hideSubmissionLoading() {
    if (!this.loadingVisible) return
    this.loadingVisible = false
    wx.hideLoading()
  },

  onFallbackHome() {
    if (this.unloaded || this.hidden || this.data.submitting || !this.data.activated || !this.data.detailNavigationFailed) return
    this.enterHome(0, true)
  },

  enterHome(delay = 0, useHome = false) {
    if (this.unloaded || this.data.homeNavigationPending || !this.isActivationAccount?.() || !getVerifiedReadySession()?.coupleId) return
    const navigation = Symbol()
    const isCurrentActivation = this.isActivationAccount
    const isCurrent = () => this.homeNavigation === navigation && isCurrentActivation()
    this.homeNavigation = navigation
    this.setData({ homeNavigationPending: true })
    const navigate = () => {
      if (!isCurrent() || !getVerifiedReadySession()) return
      if (this.hidden) {
        this.homeNavigation = null
        this.setData({ homeNavigationPending: false })
        this.resumeHome = true
        return
      }
      const detailUrl = this.detailReturn?.()
      const targetDetailUrl = useHome ? undefined : detailUrl
      if (!detailUrl && this.data.returnToDetail) {
        this.setData({ returnToDetail: false, detailNavigationFailed: false })
      }
      const success = () => {
        if (this.homeNavigation === navigation) this.homeNavigation = null
      }
      const fail = () => {
        if (!isCurrent()) return
        this.homeNavigation = null
        this.setData({ homeNavigationPending: false, detailNavigationFailed: !!targetDetailUrl || this.data.detailNavigationFailed })
        if (!this.hidden) {
          wx.showToast({ title: targetDetailUrl ? '未能打开原回忆，请重试' : '未能进入首页，请重试', icon: 'none' })
        }
      }
      try {
        const complete = (result: WechatMiniprogram.GeneralCallbackResult) => {
          if (result?.errMsg === (targetDetailUrl ? 'reLaunch:ok' : 'switchTab:ok')) success()
          else fail()
        }
        if (targetDetailUrl) wx.reLaunch({ url: targetDetailUrl, success, fail, complete })
        else wx.switchTab({ url: '/pages/home/home', success, fail, complete })
      } catch {
        fail()
      }
    }
    if (delay) this.homeTimer = setTimeout(navigate, delay)
    else navigate()
  },

  onCodeInput(e: WechatMiniprogram.Input) {
    if (this.unloaded || this.hidden || this.data.connection !== 'needsInviteCode' || this.data.submitting ||
        this.data.activated || this.activationCheck) return
    const accessCode = e.detail.value
    if (this.isActivationAccount?.() === false) {
      this.resetActivation()
      this.isActivationAccount = undefined
    }
    if (accessCode === this.data.accessCode) return
    if (this.data.submissionError?.field === 'code') this.setData({ accessCode, submissionError: null })
    else this.setData({ accessCode })
  },

  onChooseAvatar(e: WechatMiniprogram.CustomEvent<{ avatarUrl: string }>) {
    if (this.unloaded || this.hidden || this.data.connection !== 'needsInviteCode' || this.data.submitting || this.data.activated) return
    const avatarUrl = e.detail?.avatarUrl
    if (!avatarUrl) return
    this.avatarTempPath = avatarUrl
    this.setData({ avatarUrl })
  },

  onNicknameInput(e: WechatMiniprogram.Input) {
    if (this.unloaded || this.hidden || this.data.connection !== 'needsInviteCode' || this.data.submitting || this.data.activated) return
    const nickname = e.detail.value
    if (nickname === this.data.nickname) return
    if (this.data.submissionError?.field === 'nickname') this.setData({ nickname, submissionError: null })
    else this.setData({ nickname })
  },

  onPickDate(e: WechatMiniprogram.PickerChange) {
    if (this.unloaded || this.hidden || this.data.connection !== 'needsInviteCode' || this.data.submitting || this.data.activated) return
    const startDate = String(e.detail.value)
    if (startDate === this.data.startDate) return
    if (this.data.submissionError?.field === 'date') this.setData({ startDate, submissionError: null })
    else this.setData({ startDate })
  },

  async onSubmit() {
    if (this.unloaded || this.hidden || this.data.submitting || this.activationCheck ||
        (!this.data.activated && this.data.connection !== 'needsInviteCode')) return
    lightHaptic()
    if (this.isActivationAccount?.() === false) {
      this.resetActivation()
      this.isActivationAccount = undefined
      return
    }
    const version = this.visibilityVersion
    if (this.uncertainError) {
      const result = await this.confirmActivation()
      if (result !== 'available' || this.unloaded || this.hidden || version !== this.visibilityVersion ||
          this.isActivationAccount?.() === false) return
    }
    if (this.data.activated) {
      this.enterHome()
      return
    }
    const accessCode = this.data.accessCode.trim()
    const nickname = this.data.nickname.trim() || '你'
    if (!accessCode) {
      this.setData({ submissionError: { field: 'code', message: '请输入邀请码' } })
      return
    }
    if (!this.data.startDate) {
      this.setData({ submissionError: { field: 'date', message: '请选择开始日期' } })
      return
    }

    if ([...nickname].length > 32) {
      this.setData({ submissionError: { field: 'nickname', message: '昵称无效，最多32个字' } })
      return
    }

    const startDate = this.data.startDate
    const avatarPath = this.avatarTempPath
    const openid = getSession()?.openid
    const isCurrentAccount = this.isActivationAccount = captureSessionAccount()
    this.uncertainError = null
    this.uncertainOpenid = ''
    this.setData({ submitting: true, submissionError: null })
    this.showSubmissionLoading('创建中')
    try {
      const couple = await redeemAccessCode({ code: accessCode, startDate, nickname })
      if (!couple?.id) throw new Error('无法确认空间身份，请重试')
    } catch (err) {
      if (this.unloaded) return
      if (!isCurrentAccount() || err instanceof StaleSessionError) {
        this.updateWhenVisible(() => this.resetActivation())
        return
      }
      const error = activationError(err)
      if (error.uncertain) {
        this.uncertainError = error
        this.uncertainOpenid = openid || ''
      }
      this.updateWhenVisible(() => {
        if (!isCurrentAccount()) {
          this.resetActivation()
          return
        }
        this.hideSubmissionLoading()
        this.setData(error.uncertain ? { submitting: false } : { submitting: false, submissionError: error })
        this.onSessionRecovered()
      })
      if (error.uncertain && !this.hidden) await this.confirmActivation()
      return
    }
    // 兑换会写入会话。若页面暂时隐藏，返回后继续处理已选头像。
    if (this.unloaded) return
    if (isCurrentAccount() && getVerifiedReadySession()?.coupleId) {
      const { getCurrent } = captureCoupleWriteSession()
      this.isActivationAccount = () => !!getCurrent()
    }
    if (this.hidden) {
      this.updateWhenVisible(() => { void this.finishActivation(avatarPath) })
      return
    }
    await this.finishActivation(avatarPath)
  },

  async finishActivation(avatarPath: string) {
    if (!this.isActivationAccount?.() || !getVerifiedReadySession()?.coupleId) {
      this.resetActivation()
      return
    }
    this.setData({ activated: true, submitting: !!avatarPath, statusMessage: '' })
    if (avatarPath && !this.loadingVisible) this.showSubmissionLoading('保存头像中')
    await this.finishAvatar(avatarPath, true)
  },

  discardAvatar() {
    const draft = this.avatarDraft
    this.avatarDraft = null
    this.avatarRetryPath = ''
    if (draft && !draft.saving) draft.release?.(false)
  },

  async finishAvatar(path: string, activating: boolean) {
    const isCurrentAccount = this.isActivationAccount
    let saved = true
    let missing = false
    let unconfirmed = false
    if (path) {
      const draft = this.avatarDraft ?? { path, fileID: '', saving: false, release: undefined }
      this.avatarDraft = draft
      draft.saving = true
      const scope = captureCoupleWriteSession()
      try {
        if (!draft.fileID) {
          if (isAvatarPathMissing(path)) throw new Error('avatar file not found')
          draft.fileID = await uploadAvatar(path, release => { draft.release = release })
        }
        if (scope.getCurrent() && !this.unloaded && this.avatarDraft === draft) {
          await updateProfile({ avatarUrl: draft.fileID })
          draft.release?.(true)
          draft.release = undefined
          if (this.avatarDraft === draft) this.avatarDraft = null
        }
      } catch (error) {
        saved = false
        unconfirmed = (error as { resultUncertain?: boolean } | undefined)?.resultUncertain === true
        missing = !draft.fileID && (isMissingAvatar(error) || isAvatarPathMissing(path))
      } finally {
        draft.saving = false
        if (!scope.getCurrent() || this.avatarDraft !== draft) {
          if (this.avatarDraft === draft) this.avatarDraft = null
          draft.release?.(false)
          draft.release = undefined
        }
      }
      if (!scope.getCurrent() && this.isActivationAccount === isCurrentAccount) {
        this.updateWhenVisible(() => this.resetActivation())
        return
      }
    }
    this.updateWhenVisible(() => {
      if (!isCurrentAccount?.()) {
        this.resetActivation()
        return
      }
      if (missing) this.discardAvatar()
      this.avatarRetryPath = saved || missing ? '' : path
      this.hideSubmissionLoading()
      this.setData({
        submitting: false,
        avatarRetry: !saved,
        avatarNeedsReselect: missing,
        statusMessage: saved ? '' : missing ? '空间已激活，头像图片已失效，请重新选择。'
          : unconfirmed ? '空间已激活，头像保存结果未能确认，可以重试或重新选择。'
          : '空间已激活，头像保存失败，可以重试或重新选择。',
      })
      if (saved) {
        wx.showToast({ title: activating ? '已激活空间' : '头像已保存', icon: 'success' })
        if (activating) this.enterHome(400)
      }
    })
  },

  checkAvatarRetryPath() {
    if (this.avatarDraft?.fileID || !this.avatarRetryPath || !isAvatarPathMissing(this.avatarRetryPath)) return false
    this.discardAvatar()
    this.setData({ avatarNeedsReselect: true, statusMessage: '空间已激活，头像图片已失效，请重新选择。' })
    return true
  },

  async onChooseReplacementAvatar(e: WechatMiniprogram.CustomEvent<{ avatarUrl: string }>) {
    if (this.unloaded || this.hidden || this.data.submitting || this.data.homeNavigationPending ||
        !this.data.activated || !this.data.avatarRetry) return
    const path = e.detail?.avatarUrl
    if (path) {
      this.discardAvatar()
      await this.saveReplacementAvatar(path)
    }
  },

  async onRetryAvatar() {
    if (this.unloaded || this.hidden || this.data.submitting || this.data.homeNavigationPending ||
        !this.avatarRetryPath || this.checkAvatarRetryPath()) return
    await this.saveReplacementAvatar(this.avatarRetryPath)
  },

  async saveReplacementAvatar(path: string) {
    if (!this.isActivationAccount?.() || !getVerifiedReadySession()) {
      this.resetActivation()
      return
    }
    this.setData({ submitting: true })
    this.showSubmissionLoading('保存头像中')
    await this.finishAvatar(path, false)
  },
})
