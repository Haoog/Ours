// pages/bind/bind.ts —— 邀请 TA

import {
  createPartnerInvite, getPartnerInviteBaseline, PartnerInvite, PartnerInviteRequest, PartnerInviteResult,
  PartnerInviteValidationUnavailableError, validatePartnerInvite,
} from './bind-store'
import { ensureCloudReady } from '../../services/page-boot'
import { captureCoupleWriteSession, getSession, syncSession } from '../../services/session'
import { getThemeStyle, syncTheme } from '../../services/theme'
import { lightHaptic } from '../../utils/haptics'

type InviteOperation = {
  key: string
  result: Promise<PartnerInviteResult['status'] | undefined>
  getCurrent: ReturnType<typeof captureCoupleWriteSession>['getCurrent']
}

const localInvites = new Map<string, PartnerInvite | null>()
const pendingRequests = new Map<string, PartnerInviteRequest | null>()
const pendingInvites = new Map<string, InviteOperation>()
const INVITE_REQUEST_LIFETIME_MS = 24 * 60 * 60 * 1000
const INVITE_CHECK_TIMEOUT_MS = 2500
const SHARE_CONFIRMATION_MS = 30000
const INVITE_CLOCK_ERROR = '设备时间比服务器快超过 5 分钟，请开启自动设置时间后重试邀请'
const appShareCard = { title: '打开我们的「Ours」', path: '/pages/home/home', imageUrl: '/assets/share-cover.png' }
const invitePermissionErrors = new Set([
  '无权访问该空间',
  '没有权限操作这个空间',
])
const inviteAccessErrors = new Set([
  ...invitePermissionErrors,
  '这个空间已被暂停使用，请联系管理员',
  '这个空间的授权已过期，请联系管理员',
])

function getInviteKey(session = getSession(), allowJoined = false): string {
  const couple = session?.couple
  if (session?.status !== 'ready' || session.role !== 'A' || !session.openid ||
      !session.coupleId || session.coupleId !== couple?.id || couple.memberA?.openid !== session.openid ||
      (!allowJoined && couple.memberB)) return ''
  return `OURS_PARTNER_INVITE_V1:${encodeURIComponent(session.openid)}:${encodeURIComponent(couple.id)}`
}

function isUsableInvite(value: unknown): value is PartnerInvite {
  const invite = value as Partial<PartnerInvite> | null
  return typeof invite?.token === 'string' && /^[A-Za-z0-9_-]+$/.test(invite.token) &&
    typeof invite.expiresAt === 'number' && Number.isSafeInteger(invite.expiresAt) && invite.expiresAt > Date.now()
}

const expiredInvites = new Set<string>()

function saveInvite(key: string, invite: PartnerInvite | null) {
  expiredInvites.delete(key)
  localInvites.set(key, invite)
  try {
    if (invite) wx.setStorageSync(key, invite)
    else wx.removeStorageSync(key)
    return true
  } catch { return false }
}

function readInvite(key: string): PartnerInvite | null {
  let invite: unknown = localInvites.get(key)
  if (invite === undefined) {
    try { invite = wx.getStorageSync(key) } catch { return null }
  }
  if (isUsableInvite(invite)) {
    localInvites.set(key, invite)
    return invite
  }
  if (invite) {
    const { expiresAt, token } = invite as Partial<PartnerInvite>
    saveInvite(key, null)
    if (token && typeof expiresAt === 'number' && Number.isSafeInteger(expiresAt) && expiresAt <= Date.now()) {
      expiredInvites.add(key)
    }
  }
  return null
}

function pendingStorageKey(key: string) {
  return `${key}:pending`
}

function readPendingRequest(key: string): PartnerInviteRequest | null {
  if (!key) return null
  const cached = pendingRequests.get(key)
  if (cached !== undefined) return cached
  let saved: Partial<PartnerInviteRequest> | undefined
  try { saved = wx.getStorageSync(pendingStorageKey(key)) } catch { return null }
  if (typeof saved?.requestId !== 'string' || !/^\d{13}-[a-f0-9]{32}$/.test(saved.requestId) ||
      typeof saved.token !== 'string' || !/^[a-f0-9]{48}$/.test(saved.token) ||
      typeof saved.baseline !== 'string' || !/^[a-f0-9]{64}$/.test(saved.baseline)) return null
  return { requestId: saved.requestId, token: saved.token, baseline: saved.baseline }
}

function clearPendingRequest(key: string, keepOnDisk = false) {
  pendingRequests.set(key, null)
  if (!keepOnDisk) {
    try { wx.removeStorageSync(pendingStorageKey(key)) } catch { /* 重进后仍可以安全确认同一请求。 */ }
  }
}

async function newInviteRequest(baseline: string): Promise<PartnerInviteRequest> {
  const random = await new Promise<ArrayBuffer>((resolve, reject) => {
    wx.getRandomValues({
      length: 40,
      success: result => resolve(result.randomValues),
      fail: reject,
      complete: result => {
        if (result?.errMsg?.startsWith('getRandomValues:fail')) reject(result)
      },
    })
  })
  const hex = Array.from(new Uint8Array(random), byte => byte.toString(16).padStart(2, '0')).join('')
  return { requestId: `${Date.now()}-${hex.slice(0, 32)}`, token: hex.slice(32), baseline }
}

function requestInvite(key: string, saved?: PartnerInviteRequest): InviteOperation {
  const pending = pendingInvites.get(key)
  if (pending) return pending
  const { getCurrent } = captureCoupleWriteSession()
  const result = (async (): Promise<PartnerInviteResult['status'] | undefined> => {
    const existing = saved ?? readPendingRequest(key)
    let operation = existing
    if (!operation) {
      const state = await getPartnerInviteBaseline()
      if (state?.status === 'joined') return 'joined'
      if (state?.status !== 'ready' || !/^[a-f0-9]{64}$/.test(state.baseline)) return 'rejected'
      operation = await newInviteRequest(state.baseline)
    }
    if (!getCurrent() || key !== getInviteKey()) throw new Error('当前空间已变化，请重试')
    if (Number(operation.requestId.slice(0, 13)) + INVITE_REQUEST_LIFETIME_MS <= Date.now()) {
      saveInvite(key, null)
      clearPendingRequest(key)
      return 'expired'
    }
    if (!existing) {
      // 先保存恢复所需的凭据，确认提交后才把它移入可分享缓存。
      wx.setStorageSync(pendingStorageKey(key), operation)
    }
    pendingRequests.set(key, operation)
    let result: PartnerInviteResult
    try {
      result = await createPartnerInvite(operation)
    } catch (err) {
      // A pause/expiry can be lifted, and may have blocked only the receipt lookup, not the original write.
      if (pendingRequests.get(key) === operation && err instanceof Error && 'business' in err && err.business === true &&
          (invitePermissionErrors.has(err.message) || err.message === '空间不存在' ||
           err.message === INVITE_CLOCK_ERROR || err.message === '未知 action: createPartnerInviteOnce')) {
        clearPendingRequest(key)
      }
      throw err
    }
    if (pendingRequests.get(key) !== operation) return undefined
    if (result?.status === 'created') {
      const invite = { token: operation.token, expiresAt: result.expiresAt }
      if (!isUsableInvite(invite)) throw new Error('邀请回执无效')
      clearPendingRequest(key, !saveInvite(key, invite))
      return 'created'
    }
    if (result?.status === 'joined' || result?.status === 'superseded' ||
        result?.status === 'expired' || result?.status === 'rejected') {
      if (result.status !== 'rejected') saveInvite(key, null)
      clearPendingRequest(key)
      return result.status
    }
    throw new Error('邀请回执无效')
  })().finally(() => { pendingInvites.delete(key) })
  const operation = { key, result, getCurrent }
  pendingInvites.set(key, operation)
  return operation
}

Page({
  data: {
    themeStyle: getThemeStyle(),
    membersReady: false,
    youName: '你',
    themName: 'TA',
    startDate: '',
    inviteAvailable: false,
    inviteReady: false,
    shareRevision: 0,
    shareConfirmationExpired: false,
    inviteExpired: false,
    offerInviteReshare: false,
    inviteLoading: true,
    invitePending: false,
    inviteError: '',
    inviteCheckFailed: false,
    inviteChecking: false,
    inviteNotice: '',
    joinedRevision: 0,
    checkingPartner: false,
    partnerCheckNotice: '',
    joinedRefreshing: false,
    joinedNavigating: false,
    joinedNavigationError: '',
  },
  memberScope: '',
  inviteKey: '',
  loadVersion: 0,
  expiryTimer: 0,
  shareSequence: 0,
  confirmedShare: null as { token: string; deadline: number; revision: number } | null,
  expiredShareToken: '',
  lastShareRequest: null as { key: string; token: string } | null,
  inviteConfirmation: null as symbol | null,
  inviteOperation: null as InviteOperation | null,
  inviteReceiptNotice: '',
  joinedScope: null as { key: string; getCurrent: InviteOperation['getCurrent'] } | null,
  joinedNavigation: null as symbol | null,
  inviteCheckFailure: null as { key: string; token: string; message: string } | null,
  pendingInviteCheck: null as { version: number; token: string; result: Promise<boolean> } | null,

  onLoad() {
    syncTheme(this)
    this.updateMembers(true)
  },

  onShow() {
    syncTheme(this)
    wx.hideShareMenu?.({ menus: ['shareAppMessage', 'shareTimeline'] })
    return this.refreshInvite(true)
  },

  onHide() {
    this.loadVersion++
    this.joinedNavigation = null
    this.inviteConfirmation = null
    this.pendingInviteCheck = null
    this.confirmedShare = null
    this.inviteKey = ''
    clearTimeout(this.expiryTimer)
  },

  onUnload() {
    this.inviteOperation = null
    this.onHide()
  },

  async refreshInvite(checkMembersOnShow = false) {
    const version = ++this.loadVersion
    this.joinedNavigation = null
    const cachedSession = getSession()
    this.updateMembers(true)
    const joinedKey = getInviteKey(cachedSession, true)
    if (joinedKey && joinedKey === this.joinedScope?.key && this.joinedScope.getCurrent()) {
      this.setData({ joinedRevision: version, joinedRefreshing: false, joinedNavigating: false, joinedNavigationError: '' })
      return this.refreshJoinedMembers(version, joinedKey)
    }
    if (this.joinedScope) wx.setNavigationBarTitle?.({ title: '邀请 TA' })
    this.joinedScope = null
    this.inviteConfirmation = null
    this.confirmedShare = null
    this.expiredShareToken = ''
    this.inviteKey = ''
    clearTimeout(this.expiryTimer)
    this.setData({
      inviteAvailable: false, inviteReady: false, shareRevision: 0, shareConfirmationExpired: false,
      inviteLoading: true, inviteError: '', inviteNotice: '',
      invitePending: false, inviteCheckFailed: false, inviteChecking: false, offerInviteReshare: false,
      joinedRevision: 0, checkingPartner: false, partnerCheckNotice: '',
      joinedRefreshing: false, joinedNavigating: false, joinedNavigationError: '',
    })
    const ready = await ensureCloudReady(() => version === this.loadVersion).catch(() => false)
    if (version !== this.loadVersion) return
    if (!ready) {
      this.updateMembers(true)
      this.setData({ inviteLoading: false, inviteError: '连接失败，请重试' })
      return
    }
    const candidateKey = getInviteKey()
    // Cloud readiness may reuse a fresh cache while a partner has just used the link.
    if (checkMembersOnShow === true && candidateKey && cachedSession === getSession() &&
        !pendingInvites.has(candidateKey) && !readPendingRequest(candidateKey) && readInvite(candidateKey)) {
      const { getCurrent } = captureCoupleWriteSession()
      await syncSession(true).catch(() => null)
      if (version !== this.loadVersion) return
      if (!getCurrent() || candidateKey !== getInviteKey(getSession(), true)) {
        this.updateMembers(true)
        this.setData({ inviteLoading: false, inviteError: '当前空间已变化，请重试' })
        return
      }
    }
    this.updateMembers()
    this.inviteKey = getInviteKey()
    const ownerKey = getInviteKey(getSession(), true)
    if (ownerKey && !this.inviteKey) {
      this.markPartnerJoined(version, ownerKey)
      return
    }
    const key = this.inviteKey
    const pending = readPendingRequest(key)
    const operation = pendingInvites.get(key) ?? (pending ? requestInvite(key, pending) : undefined)
    if (operation && operation !== this.inviteOperation) {
      this.inviteOperation = operation
      this.inviteReceiptNotice = ''
    }
    await this.finishInvite(version, key, operation)
  },

  async onCheckPartner() {
    const key = this.inviteKey
    const version = this.loadVersion
    if (!key || key !== getInviteKey(getSession(), true) || this.data.inviteLoading || this.data.checkingPartner) return
    const { getCurrent } = captureCoupleWriteSession()
    const active = () => version === this.loadVersion && key === this.inviteKey &&
      !!getCurrent() && key === getInviteKey(getSession(), true)
    this.setData({ checkingPartner: true, partnerCheckNotice: '' })
    try {
      if (!getSession()?.couple?.memberB) await syncSession(true)
      if (!active()) return
      if (getSession()?.couple?.memberB) {
        this.updateMembers()
        this.markPartnerJoined(version, key)
      } else {
        this.setData({ checkingPartner: false, partnerCheckNotice: '对方还未加入空间' })
      }
    } catch {
      if (active()) this.setData({ checkingPartner: false, partnerCheckNotice: '暂时无法确认加入状态，请重试' })
    }
  },

  updateMembers(preview = false) {
    const session = getSession()
    const couple = session?.couple
    const me = session?.role === 'A' ? couple?.memberA : couple?.memberB
    const partner = session?.role === 'A' ? couple?.memberB : couple?.memberA
    const scope = session && JSON.stringify([session.openid, session.role, session.coupleId])
    const trusted = (!preview || !this.memberScope || scope === this.memberScope) && session?.status === 'ready' && (session.role === 'A' || session.role === 'B') &&
      !!session.openid && !!session.coupleId && session.coupleId === couple?.id && me?.openid === session.openid &&
      !!couple.memberA?.openid && (!partner || (!!partner.openid && partner.openid !== session.openid))
    if (trusted && scope) this.memberScope = scope
    const name = (value?: string) => typeof value === 'string' ? value.trim() : ''
    const youName = (trusted && name(me?.nickname)) || '你'
    const themName = (trusted && name(partner?.nickname)) || 'TA'
    const startDate = trusted && typeof couple.startDate === 'string' ? couple.startDate : ''
    if (this.data.membersReady !== trusted || this.data.youName !== youName || this.data.themName !== themName ||
        this.data.startDate !== startDate) this.setData({ membersReady: trusted, youName, themName, startDate })
  },

  onGenerateInvite() {
    const key = this.inviteKey
    const version = this.loadVersion
    if (!key || key !== getInviteKey(getSession(), true) || this.data.inviteLoading ||
        this.data.invitePending || this.data.inviteChecking || this.inviteConfirmation) return
    if (!getInviteKey()) return this.showPartnerJoined(version, key)
    lightHaptic()
    const confirmation = Symbol()
    const { getCurrent } = captureCoupleWriteSession()
    this.inviteConfirmation = confirmation
    const confirmationError = '无法打开确认窗口，请重试'
    if (this.data.inviteError === confirmationError) this.setData({ inviteError: '' })
    const release = () => {
      if (this.inviteConfirmation !== confirmation) return false
      this.inviteConfirmation = null
      return true
    }
    const fail = () => {
      if (release() && getCurrent() && key === getInviteKey(getSession(), true)) {
        this.setData({ inviteError: confirmationError })
      }
    }
    try {
      wx.showModal({
        title: '生成新邀请链接？',
        content: '生成后，之前发出的邀请卡片会失效。',
        confirmText: '生成',
        success: async ({ confirm }) => {
          if (!release() || !confirm || !getCurrent() || key !== getInviteKey(getSession(), true) ||
              this.data.inviteChecking || this.data.invitePending || this.data.inviteLoading) return
          if (!getInviteKey()) return this.showPartnerJoined(version, key)
          this.confirmedShare = null
          this.expiredShareToken = ''
          clearTimeout(this.expiryTimer)
          this.setData({ inviteReady: false, shareRevision: 0, shareConfirmationExpired: false,
            inviteLoading: true, inviteError: '', inviteNotice: '' })
          this.inviteReceiptNotice = ''
          const operation = this.inviteOperation = requestInvite(key)
          await this.finishInvite(version, key, operation)
        },
        fail,
        complete: result => {
          if (result?.errMsg === 'showModal:ok') release()
          else fail()
        },
      })
    } catch {
      fail()
    }
  },

  async finishInvite(version: number, key: string, operation?: InviteOperation) {
    let inviteError = ''
    let inviteNotice = ''
    try {
      const status = await operation?.result
      if (status === 'joined' && operation?.getCurrent()) return this.showPartnerJoined(version, key)
      if (status === 'superseded') inviteNotice = '这张邀请卡已被另一次换发替换。'
      if (status === 'expired') inviteNotice = '已超过邀请恢复期限，请生成新的链接。'
      if (status === 'rejected') inviteError = '生成邀请失败，请重试。'
    } catch (err) {
      inviteError = readPendingRequest(key)
        ? '暂时无法确认生成结果，请联网后恢复邀请链接。'
        : '生成邀请失败，请重试。'
      if (err instanceof Error && 'business' in err && err.business === true) {
        if (inviteAccessErrors.has(err.message) || err.message === INVITE_CLOCK_ERROR) inviteError = err.message
        if (err.message === '未知 action: createPartnerInviteOnce' || err.message === '未知 action: getPartnerInviteBaseline') {
          inviteError = '当前环境的云端需要更新邀请功能。'
        }
      }
    }
    if (operation && operation === this.inviteOperation && operation.getCurrent() &&
        key === getInviteKey() && inviteNotice) {
      // 终态会清除待确认请求。为同一页返页保留这条提示。
      this.inviteReceiptNotice = inviteNotice
    }
    if (version !== this.loadVersion || (key && key !== getInviteKey(getSession(), true))) return
    if (key && !getInviteKey()) return this.showPartnerJoined(version, key)
    const invitePending = !!readPendingRequest(key)
    const inviteAvailable = !invitePending && !!this.inviteKey && this.inviteKey === getInviteKey()
    const invite = inviteAvailable ? readInvite(key) : null
    if (invite) this.inviteReceiptNotice = ''
    const failure = this.inviteCheckFailure
    const checkFailed = !!failure && inviteAvailable && failure.key === key && invite?.token === failure.token
    if (!checkFailed) this.inviteCheckFailure = null
    this.setData({
      inviteAvailable, invitePending, inviteLoading: false, inviteCheckFailed: checkFailed,
      inviteError: (operation?.getCurrent() ? inviteError : '') || (checkFailed ? failure.message : ''),
      inviteNotice: this.inviteOperation?.key === key && this.inviteOperation.getCurrent() ? this.inviteReceiptNotice : '',
    })
    this.refreshShareState()
  },

  markPartnerJoined(version: number, key: string) {
    this.joinedScope = { key, getCurrent: captureCoupleWriteSession().getCurrent }
    wx.setNavigationBarTitle?.({ title: '双人空间' })
    this.inviteOperation = null
    this.inviteReceiptNotice = ''
    this.confirmedShare = null
    this.expiredShareToken = ''
    this.lastShareRequest = null
    this.inviteCheckFailure = null
    this.pendingInviteCheck = null
    saveInvite(key, null)
    clearPendingRequest(key)
    this.inviteKey = ''
    clearTimeout(this.expiryTimer)
    this.setData({
      inviteReady: false, shareRevision: 0, shareConfirmationExpired: false, inviteAvailable: false,
      inviteLoading: false, inviteError: '', invitePending: false, inviteCheckFailed: false, inviteChecking: false,
      offerInviteReshare: false,
      inviteNotice: '对方已加入空间，无需再发邀请。', joinedRevision: version,
      checkingPartner: false, partnerCheckNotice: '',
    })
  },

  showPartnerJoined(version: number, key: string) {
    if (version !== this.loadVersion || key !== getInviteKey(getSession(), true)) return
    this.markPartnerJoined(version, key)
    return this.refreshJoinedMembers(version, key)
  },

  isCurrentJoinedPage(version: number, key: string) {
    return !!key && version === this.loadVersion && version === this.data.joinedRevision &&
      key === this.joinedScope?.key && !!this.joinedScope.getCurrent() && key === getInviteKey(getSession(), true)
  },

  async refreshJoinedMembers(version: number, key: string) {
    if (!this.isCurrentJoinedPage(version, key) || this.data.joinedRefreshing) return
    if (getSession()?.couple?.memberB) {
      this.updateMembers()
      this.setData({ inviteError: '' })
      return
    }
    this.setData({ joinedRefreshing: true, inviteError: '' })
    try {
      const refreshed = await syncSession(true)
      if (!this.isCurrentJoinedPage(version, key)) return
      // A refresh already in flight may have read the space before the partner joined.
      if (!refreshed.couple?.memberB) await syncSession(true)
    } catch { /* Keep the confirmed join visible when the member read fails. */ }
    if (!this.isCurrentJoinedPage(version, key)) return
    this.updateMembers()
    this.setData({
      joinedRefreshing: false,
      inviteError: getSession()?.couple?.memberB ? '' : '暂时无法刷新成员信息，请重试',
    })
  },

  onRetryJoinedMembers(e: WechatMiniprogram.TouchEvent) {
    if (!this.data.inviteError) return
    return this.refreshJoinedMembers(Number(e.currentTarget.dataset.joinedRevision), this.joinedScope?.key ?? '')
  },

  onContinueHome(e: WechatMiniprogram.TouchEvent) {
    const version = Number(e.currentTarget.dataset.joinedRevision)
    const key = this.joinedScope?.key ?? ''
    if (!this.isCurrentJoinedPage(version, key) || this.joinedNavigation) return
    lightHaptic()
    const navigation = this.joinedNavigation = Symbol()
    this.setData({ joinedNavigating: true, joinedNavigationError: '' })
    let opened = false
    const success = () => { opened = true }
    const fail = () => {
      if (opened || this.joinedNavigation !== navigation) return
      this.joinedNavigation = null
      if (this.isCurrentJoinedPage(version, key)) {
        this.setData({ joinedNavigating: false, joinedNavigationError: '未能打开首页，请重试' })
      }
    }
    try {
      wx.switchTab({
        url: '/pages/home/home', success, fail,
        complete: result => {
          if (result?.errMsg === 'switchTab:ok') success()
          else fail()
        },
      })
    } catch {
      fail()
    }
  },

  getShareInvite(): PartnerInvite | null {
    const key = this.inviteKey
    if (!key || key !== getInviteKey() || this.data.inviteLoading || pendingInvites.has(key) || readPendingRequest(key)) return null
    return readInvite(key)
  },

  refreshShareState() {
    clearTimeout(this.expiryTimer)
    const invite = this.getShareInvite()
    const failure = this.inviteCheckFailure
    if (failure && (failure.key !== this.inviteKey || failure.token !== invite?.token)) {
      this.inviteCheckFailure = null
      this.setData({ inviteCheckFailed: false, inviteError: '' })
    }
    const pending = this.pendingInviteCheck
    if (pending && (pending.version !== this.loadVersion || pending.token !== invite?.token)) {
      this.pendingInviteCheck = null
      this.setData({ inviteChecking: false })
    }
    const now = Date.now()
    const confirmed = this.confirmedShare
    if (confirmed && (confirmed.token !== invite?.token || confirmed.deadline <= now)) {
      if (confirmed.token === invite?.token) this.expiredShareToken = invite.token
      this.confirmedShare = null
    }
    if (this.expiredShareToken !== invite?.token) this.expiredShareToken = ''
    const lastShare = this.lastShareRequest
    if (lastShare && (lastShare.key !== this.inviteKey || lastShare.token !== invite?.token)) this.lastShareRequest = null
    this.setData({
      inviteReady: !!invite,
      inviteExpired: !invite && expiredInvites.has(this.inviteKey),
      shareRevision: this.confirmedShare?.revision ?? 0,
      shareConfirmationExpired: !!this.expiredShareToken,
      offerInviteReshare: !!this.lastShareRequest,
    })
    if (invite) {
      const deadline = this.confirmedShare?.deadline ?? invite.expiresAt
      this.expiryTimer = setTimeout(() => this.refreshShareState(), Math.min(deadline - now, 0x7fffffff))
    }
  },

  checkShareInvite(invite: PartnerInvite): Promise<boolean> {
    const version = this.loadVersion
    const pending = this.pendingInviteCheck
    if (pending?.version === version && pending.token === invite.token) return pending.result
    const result: Promise<boolean> = this.validateShareInvite(invite, version, this.inviteKey).finally(() => {
      if (version !== this.loadVersion || this.pendingInviteCheck?.result !== result) return
      this.pendingInviteCheck = null
      this.setData({ inviteChecking: false })
    })
    this.pendingInviteCheck = { version, token: invite.token, result }
    return result
  },

  async validateShareInvite(invite: PartnerInvite, version: number, key: string): Promise<boolean> {
    const isCurrent = () => version === this.loadVersion && key === this.inviteKey &&
      this.getShareInvite()?.token === invite.token
    this.expiredShareToken = ''
    this.setData({ inviteChecking: true, shareConfirmationExpired: false })
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeoutError = new Error('邀请链接校验超时，请重新校验')
    try {
      const { status } = await Promise.race([
        validatePartnerInvite(invite.token),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(timeoutError), INVITE_CHECK_TIMEOUT_MS)
        }),
      ])
      if (!isCurrent()) return false
      if (status === 'joined') {
        void this.showPartnerJoined(version, key)
        return false
      }
      if (status !== 'valid' && status !== 'invalid') throw new Error('邀请校验结果无效')
      this.inviteCheckFailure = null
      this.setData({ inviteError: '', inviteCheckFailed: false })
      if (status === 'invalid') {
        saveInvite(key, null)
        this.refreshShareState()
        this.setData({ inviteNotice: '旧邀请链接已失效，请生成新的链接。' })
        return false
      }
      this.confirmedShare = {
        token: invite.token,
        revision: ++this.shareSequence,
        deadline: Math.min(invite.expiresAt, Date.now() + SHARE_CONFIRMATION_MS),
      }
      this.refreshShareState()
      return true
    } catch (err) {
      if (isCurrent()) {
        let message = '暂时无法确认邀请链接，请联网后重试'
        if (err === timeoutError) {
          message = timeoutError.message
        } else if (err instanceof PartnerInviteValidationUnavailableError) {
          message = '当前环境的云端需要更新邀请校验，更新后请重新校验'
        } else if (err instanceof Error && 'business' in err && err.business === true && inviteAccessErrors.has(err.message)) {
          message = err.message
        }
        this.inviteCheckFailure = { key, token: invite.token, message }
        this.setData({ inviteCheckFailed: true, inviteError: message })
      }
      return false
    } finally {
      if (timer !== undefined) clearTimeout(timer)
    }
  },

  onPrepareInvite() {
    if (this.inviteConfirmation || this.confirmedShare) return
    const invite = this.getShareInvite()
    if (invite) {
      lightHaptic()
      return this.checkShareInvite(invite)
    }
    if (this.inviteKey) this.refreshShareState()
  },

  onRetryInviteValidation() {
    const invite = this.getShareInvite()
    const failure = this.inviteCheckFailure
    if (invite && failure?.key === this.inviteKey && failure.token === invite.token) return this.onPrepareInvite()
    if (this.inviteKey) this.refreshShareState()
  },

  onShareAppMessage(options: WechatMiniprogram.Page.IShareAppMessageOption): WechatMiniprogram.Page.ICustomShareContent {
    if (options?.from !== 'button') return appShareCard
    const invite = this.getShareInvite()
    const confirmed = this.confirmedShare
    if (!confirmed || confirmed.deadline <= Date.now() || confirmed.token !== invite?.token ||
        Number(options.target?.dataset?.shareRevision) !== confirmed.revision) {
      if (this.inviteKey) this.refreshShareState()
      return appShareCard
    }
    lightHaptic()
    this.confirmedShare = null
    // This callback provides the card before WeChat knows whether the user sends it.
    this.lastShareRequest = { key: this.inviteKey, token: invite.token }
    this.refreshShareState()
    const { youName } = this.data
    return {
      ...appShareCard,
      title: !youName || youName === '你' || youName === '我'
        ? '邀请你一起写我们的「Ours」'
        : `${youName} 邀请你一起写「Ours」`,
      path: `/pages/home/home?inviteToken=${invite.token}`,
    }
  },
})
