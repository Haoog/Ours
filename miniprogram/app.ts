// app.ts — OursWXAPP 入口

import { CLOUD_ENV_ID } from './config/env'
import { bootstrapSession, captureSessionAccount, getSession, getVerifiedReadySession, InviteOutcome, StaleSessionError } from './services/session'
import * as composeDraft from './services/compose-draft'
import { applyThemeChrome } from './services/theme'
import { retryUploadCleanup, scheduleColdUploadCleanup } from './services/upload-cleanup'

export type SetupConnection = 'connecting' | 'retry' | 'needsInviteCode' | 'unavailable'

interface IAppOption {
  globalData: {
    envVersion: string
    booted: boolean
  }
  runBoot(inviteToken?: string): Promise<void>
  getSetupConnection(): SetupConnection
  waitBoot(): Promise<void>
  foregroundRevision(): number
  resolvePendingInvite(retry: boolean): Promise<'none' | 'pending' | 'resolved'>
  waitEntryNavigation(): Promise<void>
  openJoinedHome(inviteKey: string): void
  setupNavigationRevision(): number
  redirectToSetup(since?: number): Promise<EntryResult>
  takeDetailReturn(): (() => string | undefined) | undefined
}

const detailRoute = 'pages/moment-detail/moment-detail'
let launchDetailQuery: Record<string, string | undefined> | undefined
let pendingDetailReturn: (() => string | undefined) | undefined
let bootPromise: Promise<void> | null = null
let foregroundRevision = 0
let sessionVerified = false
let launching = false
let appHidden = false
let cancelColdCleanup: (() => void) | undefined
let reconnectPending = false
let pendingInvite: { token: string; hot: boolean } | null = null
const consumedInvites = new Set<string>()
const inviteRejections = new Set([
  '邀请链接无效', '邀请链接已失效', '邀请链接已过期', '该空间已满',
  '你已加入一个双人空间', '不能加入自己创建的空间', '空间不存在',
  '这个空间的授权已过期，请联系管理员', '这个空间已被暂停使用，请联系管理员',
])
const inviteOutcomeMessages = {
  otherSpace: '你已加入一个双人空间，无法加入邀请中的其他空间。',
  invalid: '邀请链接已失效',
  expired: '邀请链接已过期',
}
type EntryResult = 'success' | 'failed' | 'stale'
let entryNavigation: { url: string; result: Promise<EntryResult> } | null = null
let setupRevision = 0
let lastSetupResult: Promise<EntryResult> | undefined
let retryDetail: { id: string; target: () => string | undefined } | undefined
let retryHomeInviteKey: string | undefined

function consumedInviteKey(token: string, session = getSession()): string {
  return JSON.stringify([token, session?.openid, session?.coupleId, session?.role, session?.status])
}

function isValidDetailDate(value: unknown): value is string {
  if (typeof value !== 'string' || !/^[1-9]\d{3}-\d{2}-\d{2}$/.test(value)) return false
  const parsed = new Date(`${value}T00:00:00Z`)
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value
}

function currentPage() {
  const pages = getCurrentPages()
  return pages[pages.length - 1] as (WechatMiniprogram.Page.Instance<WechatMiniprogram.Page.DataOption, {
    onSessionRecovered?(): void
    onEntryNavigationFailed?(): void
    onActivationReconnect?(recheck?: boolean): boolean
    momentId?: string
  }>) | undefined
}

function relaunchEntry(url: string, onFinish: (result: EntryResult) => void): Promise<EntryResult> {
  if (entryNavigation) return entryNavigation.url === url ? entryNavigation.result : Promise.resolve('stale')
  const source = currentPage()
  const isCurrentAccount = captureSessionAccount()
  let settle!: (result: EntryResult) => void
  const task = { url, result: new Promise<EntryResult>(resolve => { settle = resolve }) }
  entryNavigation = task
  // 先登记再调用原生接口，兼容同步异常和 fail / complete 重复回执。
  const finish = (success: boolean) => {
    if (entryNavigation !== task) return
    entryNavigation = null
    const page = currentPage()
    const stale = !isCurrentAccount() || (!success && !!source && source !== page)
    const result = stale ? 'stale' : success ? 'success' : 'failed'
    settle(result)
    onFinish(result)
  }
  try {
    wx.reLaunch({
      url, success: () => finish(true), fail: () => finish(false),
      complete: result => finish(result?.errMsg === 'reLaunch:ok'),
    })
  } catch { finish(false) }
  return task.result
}

App<IAppOption>({
  globalData: {
    envVersion: '0.1.0',
    booted: false,
  },

  onLaunch(options) {
    try { wx.setInnerAudioOption?.({ obeyMuteSwitch: false }) } catch {}
    if (!wx.cloud) {
      console.error('请使用 2.2.3 及以上基础库，并开通云开发')
      return
    }
    wx.cloud.init({ env: CLOUD_ENV_ID, traceUser: true })
    applyThemeChrome()
    wx.onNetworkStatusChange?.(status => {
      if (status.isConnected && currentPage()?.onActivationReconnect?.(true)) return
      if (bootPromise) {
        reconnectPending = status.isConnected
      } else if (status.isConnected) {
        if (pendingInvite || !sessionVerified ||
            (currentPage()?.route === 'pages/setup/setup' && this.getSetupConnection() === 'unavailable')) {
          void this.runBoot()
        } else if (!appHidden && !cancelColdCleanup && getVerifiedReadySession()) void retryUploadCleanup()
      }
    })

    const info = wx.getAccountInfoSync?.()
    if (info?.miniProgram?.envVersion) {
      this.globalData.envVersion = info.miniProgram.envVersion
    }
    if (options?.path === detailRoute) launchDetailQuery = options.query
    launching = true
    void this.runBoot(options?.query?.inviteToken).finally(() => {
      launching = false
      launchDetailQuery = undefined
    })
  },

  foregroundRevision() {
    return foregroundRevision
  },

  onHide() {
    appHidden = true
    cancelColdCleanup?.()
    cancelColdCleanup = undefined
  },

  onShow(options) {
    appHidden = false
    foregroundRevision++
    composeDraft?.invalidateComposeDraftCheckCache?.()
    if (!launching && !cancelColdCleanup && (sessionVerified || getVerifiedReadySession())) void retryUploadCleanup()
    currentPage()?.onActivationReconnect?.(true)
    const token = options?.query?.inviteToken
    if (token) return this.runBoot(token)
  },

  runBoot(inviteToken?: string) {
    if (inviteToken) {
      const key = consumedInviteKey(inviteToken)
      if (!bootPromise && retryHomeInviteKey === key) {
        this.openJoinedHome(key)
        return this.waitEntryNavigation()
      }
      if (consumedInvites.has(key) || (bootPromise && pendingInvite?.token === inviteToken)) {
        return bootPromise ?? Promise.resolve()
      }
      retryHomeInviteKey = undefined
      pendingInvite = { token: inviteToken, hot: this.globalData.booted || bootPromise !== null }
    }
    if (bootPromise) return bootPromise
    cancelColdCleanup?.()
    cancelColdCleanup = undefined
    sessionVerified = false
    const showInviteRejection = (message: string, isCurrentAccount: () => boolean) => {
      void this.waitEntryNavigation().then(() => {
        if (isCurrentAccount()) wx.showModal({ title: '无法加入空间', content: message, showCancel: false })
      })
    }
    const run = async () => {
      const rejectedInviteTokens = new Set<string>()
      let deferredInviteRejection: { message: string; isCurrentAccount: () => boolean } | null = null
      const showDeferredInviteRejection = () => {
        if (!deferredInviteRejection) return
        const { message, isCurrentAccount } = deferredInviteRejection
        deferredInviteRejection = null
        showInviteRejection(message, isCurrentAccount)
      }
      for (;;) {
        reconnectPending = false
        const invite = pendingInvite
        const previousSession = getSession()
        const isCurrentAccount = captureSessionAccount()
        try {
          let outcome: InviteOutcome | undefined
          const session = await bootstrapSession({
            inviteToken: invite?.token, rejectStale: true, reuseFailure: launching && !invite,
            onInviteOutcome: value => { outcome = value },
          })
          this.globalData.booted = true
          if (invite) consumedInvites.add(consumedInviteKey(invite.token, session))
          for (const token of rejectedInviteTokens) consumedInvites.add(consumedInviteKey(token, session))
          rejectedInviteTokens.clear()
          if (pendingInvite !== invite) {
            if (pendingInvite) deferredInviteRejection = null
            continue
          }
          pendingInvite = null
          sessionVerified = true
          if (session.status === 'ready') {
            if (!appHidden) {
              const { openid, coupleId } = session
              if (launching && coupleId && scheduleColdUploadCleanup) {
                cancelColdCleanup = scheduleColdUploadCleanup({ openid, coupleId }, () => { cancelColdCleanup = undefined })
              } else void retryUploadCleanup()
            }
            const joined = outcome === 'joined' ||
              ((!outcome || outcome === 'sameSpace') && session.role === 'B' &&
               (previousSession?.status !== 'ready' || previousSession.openid !== session.openid))
            if (invite?.hot && joined) this.openJoinedHome(consumedInviteKey(invite.token, session))
          } else {
            this.redirectToSetup()
          }
          if (outcome && outcome in inviteOutcomeMessages) {
            const message = inviteOutcomeMessages[outcome as keyof typeof inviteOutcomeMessages]
            deferredInviteRejection = null
            showInviteRejection(message, captureSessionAccount())
          } else if (!invite) {
            showDeferredInviteRejection()
          } else {
            deferredInviteRejection = null
          }
          return
        } catch (err) {
          this.globalData.booted = true
          if (pendingInvite !== invite) {
            if (pendingInvite) deferredInviteRejection = null
            continue
          }
          if (!invite && deferredInviteRejection) {
            if (!(err instanceof StaleSessionError) && reconnectPending) continue
            const ready = getVerifiedReadySession()
            sessionVerified = !!ready
            if (!ready && getSession()?.status !== 'ready') this.redirectToSetup()
            for (const token of rejectedInviteTokens) consumedInvites.add(consumedInviteKey(token))
            rejectedInviteTokens.clear()
            showDeferredInviteRejection()
            return
          }
          if (err instanceof StaleSessionError) {
            const ready = getVerifiedReadySession()
            sessionVerified = !!ready
            // A refresh or profile write in the same space can race with invite validation.
            // An activation that entered a new space supersedes the earlier invite.
            const sameSpace = ready && previousSession?.status === 'ready' &&
              previousSession.coupleId === ready.coupleId && previousSession.role === ready.role
            if (invite && isCurrentAccount() && (!ready || sameSpace)) continue
            if (invite && ready && isCurrentAccount()) consumedInvites.add(consumedInviteKey(invite.token, ready))
            pendingInvite = null
            return
          }
          if (!invite && currentPage()?.onActivationReconnect?.()) return
          const message = err instanceof Error ? err.message : '云开发连接失败'
          if (invite && inviteRejections.has(message)) {
            consumedInvites.add(consumedInviteKey(invite.token, previousSession))
            const ready = getVerifiedReadySession()
            pendingInvite = null
            if (!ready) {
              // 确认当前账号的激活状态，并用新会话记下已拒绝的邀请。
              rejectedInviteTokens.add(invite.token)
              deferredInviteRejection = { message, isCurrentAccount }
              continue
            }
            deferredInviteRejection = null
            sessionVerified = true
            showInviteRejection(message, isCurrentAccount)
          } else {
            // 联网事件可能早于旧请求失败，每次尝试至多合并一次恢复。
            if (reconnectPending) continue
            if (invite || currentPage()?.route !== 'pages/setup/setup') {
              wx.showModal({
                title: '暂时连不上',
                content: `${message}\n\n请稍后重试；如果仍无法连接，请联系管理员。`,
                showCancel: false,
              })
            }
          }
          return
        }
      }
    }
    bootPromise = run().finally(() => {
      bootPromise = null
      currentPage()?.onSessionRecovered?.()
    })
    const page = currentPage()
    if (page?.route === 'pages/setup/setup') page.onSessionRecovered?.()
    return bootPromise
  },

  getSetupConnection() {
    if (bootPromise) return 'connecting'
    if (pendingInvite) return 'retry'
    // 只有 ready 会话可能来自本地缓存；其余状态来自云端查询。
    const status = getSession()?.status
    if (status === 'needsInviteCode') return status
    if (status === 'expired' || status === 'suspended' || status === 'revoked') return 'unavailable'
    return 'retry'
  },

  waitBoot() {
    // 激活成功后，页面可以使用已确认的会话，无需等待旧启动请求。
    if (bootPromise && (pendingInvite || !getVerifiedReadySession()?.coupleId)) return bootPromise
    return Promise.resolve()
  },

  async resolvePendingInvite(retry) {
    if (!pendingInvite) return 'none'
    if (!retry) return 'pending'
    await this.runBoot()
    await this.waitEntryNavigation()
    return pendingInvite ? 'pending' : 'resolved'
  },

  waitEntryNavigation() {
    return entryNavigation?.result.then(() => {}) ?? Promise.resolve()
  },

  openJoinedHome(inviteKey) {
    if (entryNavigation) return
    retryHomeInviteKey = undefined
    const route = currentPage()?.route
    if (route === 'pages/setup/setup' || route === 'pages/home/home') return
    relaunchEntry('/pages/home/home', result => {
      if (result !== 'failed') return
      retryHomeInviteKey = inviteKey
      wx.showToast({ title: '未能进入首页，可重新打开邀请卡重试', icon: 'none' })
    })
  },

  // 页面可能在 waitBoot 或 syncSession 期间错过原生接口的同步回执。
  setupNavigationRevision() {
    return entryNavigation?.url === '/pages/setup/setup' ? setupRevision - 1 : setupRevision
  },

  redirectToSetup(since) {
    if (since !== undefined && since < setupRevision && lastSetupResult) return lastSetupResult
    const page = currentPage()
    const setupUrl = '/pages/setup/setup'
    if (entryNavigation) return entryNavigation.url === setupUrl ? entryNavigation.result : Promise.resolve('stale')
    if (page?.route === 'pages/setup/setup') return Promise.resolve('success')
    if (pendingDetailReturn?.()) return Promise.resolve('success')
    pendingDetailReturn = undefined

    const query = page?.route === detailRoute ? page.options ?? launchDetailQuery
      : !page ? launchDetailQuery : undefined
    const id = (page?.route === detailRoute ? page.momentId : undefined) || query?.id
    if (id) {
      let url = `/${detailRoute}?id=${encodeURIComponent(id)}`
      if (query?.tag) url += `&tag=${encodeURIComponent(query.tag)}`
      if (query?.filters) url += `&filters=${encodeURIComponent(query.filters)}`
      const sameTarget = !query?.id || id === query.id
      if (sameTarget && query?.homeVoice === '1') url += '&homeVoice=1'
      if (sameTarget && isValidDetailDate(query?.homeSameDay)) url += `&homeSameDay=${encodeURIComponent(query.homeSameDay)}`
      const isCurrentAccount = captureSessionAccount()
      pendingDetailReturn = retryDetail?.id === id && retryDetail.target() ? retryDetail.target
        : () => isCurrentAccount() ? url : undefined
    }
    retryDetail = undefined
    const target = pendingDetailReturn
    setupRevision++
    lastSetupResult = relaunchEntry(setupUrl, result => {
      if (result !== 'success' && pendingDetailReturn === target) {
        pendingDetailReturn = undefined
        if (result === 'failed') {
          if (id && target) retryDetail = { id, target }
          currentPage()?.onEntryNavigationFailed?.()
        }
      }
    })
    return lastSetupResult
  },

  takeDetailReturn() {
    const detailReturn = pendingDetailReturn
    pendingDetailReturn = undefined
    return detailReturn
  },
})

export function getAppInstance(): IAppOption {
  return getApp<IAppOption>()
}
