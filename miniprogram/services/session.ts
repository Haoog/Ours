// services/session.ts — 登录态与双人空间会话

import { callOurs, registerCloudReadScope } from './cloud-api'
import { Couple } from './types'

export type SessionStatus = 'ready' | 'needsInviteCode' | 'expired' | 'suspended' | 'revoked'
export type InviteOutcome = 'sameSpace' | 'otherSpace' | 'invalid' | 'expired' | 'joined'

export interface Session {
  status: SessionStatus
  openid: string
  role: 'A' | 'B'
  couple: Couple | null
  coupleId: string | null
}

const SESSION_STORAGE_KEY = 'OURS_SESSION_V1'
const SESSION_REFRESH_TTL_MS = 15_000
const BOOT_FAILURE_TTL_MS = 2_500

/** 仅持久化 ready 态会话，用于冷启动乐观渲染（数据会在 bootstrap 后被刷新覆盖） */
function persist(session: Session | null): void {
  try {
    if (session && session.status === 'ready' && session.coupleId) {
      wx.setStorageSync(SESSION_STORAGE_KEY, session)
    } else {
      wx.removeStorageSync(SESSION_STORAGE_KEY)
    }
  } catch (e) {}
}

function loadPersisted(): Session | null {
  try {
    const s = wx.getStorageSync(SESSION_STORAGE_KEY)
    if (s && s.status === 'ready' && s.coupleId && s.couple) return s as Session
  } catch (e) {}
  return null
}

let cached: Session | null = loadPersisted()
let verifiedSession: Session | null = null
let refreshedAt = 0
let refreshPromise: Promise<Session> | null = null
let recentBootFailure: { at: number; error: unknown } | undefined
let sessionRevision = 0
let coupleWriteGeneration = 0
let accountGeneration = 0

registerCloudReadScope?.(() => {
  const session = getVerifiedReadySession()
  if (!session?.openid || !session.coupleId) return undefined
  const generation = coupleWriteGeneration
  return {
    key: JSON.stringify([session.openid, session.coupleId, session.role, generation]),
    coupleId: session.coupleId,
    isCurrent: () => generation === coupleWriteGeneration && !!getVerifiedReadySession(),
  }
})

export class StaleSessionError extends Error {}

export function captureSessionAccount(): () => boolean {
  const generation = accountGeneration
  return () => generation === accountGeneration
}

function invalidateSessionReads(): void {
  sessionRevision += 1
  recentBootFailure = undefined
  refreshPromise = null
}

function noteAccount(openid: string): boolean {
  if (!cached?.openid || cached.openid === openid) return false
  accountGeneration += 1
  return true
}

/** 兑换结果不明时直接向当前账号查询，无需等待此前的启动或刷新。 */
export function readActivationSession(): Promise<Session> {
  return bootstrapSession({ confirmIdentity: true, rejectStale: true })
}

function readySessionIdentity(session: Session | null): string {
  if (session?.status !== 'ready') return ''
  return JSON.stringify([session.openid, session.coupleId, session.role])
}

export function syncSession(force = false): Promise<Session> {
  if (refreshPromise) return refreshPromise
  if (!force && cached && Date.now() - refreshedAt < SESSION_REFRESH_TTL_MS) return Promise.resolve(cached)
  if (!force && recentBootFailure && Date.now() - recentBootFailure.at < BOOT_FAILURE_TTL_MS) {
    return Promise.reject(recentBootFailure.error)
  }
  recentBootFailure = undefined
  const pending = bootstrapSession().catch(error => {
    if (refreshPromise === pending) refreshedAt = 0
    throw error
  }).finally(() => {
    if (refreshPromise === pending) refreshPromise = null
  })
  refreshPromise = pending
  return pending
}

export function getSession(): Session | null {
  return cached
}

/** 冷启动读取的本地会话只能用于展示，后台维护要求云端已确认身份。 */
export function getVerifiedReadySession(): Session | null {
  return cached === verifiedSession && cached?.status === 'ready' ? cached : null
}

export function isReadySessionFresh(): boolean {
  const age = Date.now() - refreshedAt
  return !refreshPromise && !!getVerifiedReadySession() && age >= 0 && age < SESSION_REFRESH_TTL_MS
}

/** 资料写入生效后，先前开始的查询不能把新资料覆盖。 */
export function persistSession(): void {
  invalidateSessionReads()
  refreshedAt = Date.now()
  persist(cached)
}

export function requireSession(): Session {
  if (!cached || cached.status !== 'ready' || !cached.coupleId) {
    throw new Error('尚未完成空间初始化')
  }
  return cached
}

export function coupleId(): string {
  return requireSession().coupleId!
}

/** 同一身份的刷新会替换会话对象，写入须合并到刷新后的缓存。 */
export function captureCoupleWriteSession() {
  const { coupleId, role } = requireSession()
  const generation = coupleWriteGeneration
  return {
    coupleId: coupleId!,
    role,
    getCurrent: () => generation === coupleWriteGeneration && cached?.status === 'ready' ? cached : null,
  }
}

export async function bootstrapSession(opts?: {
  inviteToken?: string
  nickname?: string
  avatarUrl?: string
  confirmIdentity?: boolean
  rejectStale?: boolean
  reuseFailure?: boolean
  onInviteOutcome?: (outcome: InviteOutcome | undefined) => void
}): Promise<Session> {
  const generation = sessionRevision
  const currentIfStale = () => {
    if (generation === sessionRevision) return null
    if (opts?.rejectStale) throw new StaleSessionError()
    return cached
  }
  let data: {
    status: SessionStatus
    openid: string
    role?: 'A' | 'B'
    couple?: Couple
    inviteOutcome?: InviteOutcome
  }
  try {
    data = await callOurs<typeof data>('bootstrap', {
      inviteToken: opts?.inviteToken ?? '',
      nickname: opts?.nickname ?? '',
      avatarUrl: opts?.avatarUrl ?? '',
    })
  } catch (error) {
    // 迟到的邀请失败也不能覆盖激活后的会话或触发设置页跳转。
    const current = currentIfStale()
    if (current) return current
    if (opts?.reuseFailure && generation === sessionRevision) recentBootFailure = { at: Date.now(), error }
    throw error
  }

  // 激活或资料写入前开始的查询已过期，等待方也应拿到当前会话。
  const current = currentIfStale()
  if (current) return current

  recentBootFailure = undefined
  const accountChanged = noteAccount(data.openid)
  const previousIdentity = readySessionIdentity(cached)
  if (data.status === 'ready' && data.couple) {
    cached = {
      status: 'ready',
      openid: data.openid,
      role: data.role ?? 'A',
      couple: data.couple,
      coupleId: data.couple.id,
    }
  } else {
    cached = {
      status: data.status,
      openid: data.openid,
      role: data.role ?? 'A',
      couple: data.couple ?? null,
      coupleId: data.couple?.id ?? null,
    }
  }
  verifiedSession = cached
  if (previousIdentity !== readySessionIdentity(cached)) coupleWriteGeneration += 1
  if (accountChanged || ((opts?.inviteToken || opts?.confirmIdentity) && cached.status === 'ready')) {
    invalidateSessionReads()
  }
  persist(cached)
  refreshedAt = Date.now()
  opts?.onInviteOutcome?.(data.inviteOutcome)
  return cached
}

export async function redeemAccessCodeAndCache(input: {
  code: string
  startDate: string
  nickname: string
  avatarUrl?: string
}): Promise<Session> {
  const isCurrentAccount = captureSessionAccount()
  const startingOpenid = cached?.openid
  const { viewer, ...couple } = await callOurs<Couple & { viewer?: { openid: string; role: 'A' | 'B' } }>(
    'redeemAccessCode', { ...input, includeViewer: true },
  )
  if (!isCurrentAccount()) throw new StaleSessionError()
  // 旧云端的双人空间响应没有当前成员身份，需要重新确认。
  if (!viewer && couple.memberB) {
    const session = await bootstrapSession({ confirmIdentity: true, rejectStale: true })
    if (session.status !== 'ready' || session.coupleId !== couple.id) throw new Error('无法确认空间身份，请重试')
    return session
  }
  const openid = viewer?.openid ?? couple.memberA.openid
  if (!startingOpenid && cached?.openid && cached.openid !== openid) throw new StaleSessionError()
  noteAccount(openid)
  cached = {
    status: 'ready',
    openid,
    role: viewer?.role ?? 'A',
    couple,
    coupleId: couple.id,
  }
  verifiedSession = cached
  invalidateSessionReads()
  coupleWriteGeneration += 1
  refreshedAt = Date.now()
  persist(cached)
  return cached
}

/** 旧名称保留给其它开发期代码，正式入口统一走邀请码兑换。 */
export const createCoupleAndCache = redeemAccessCodeAndCache
