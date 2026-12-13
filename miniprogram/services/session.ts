// services/session.ts — 登录态与双人空间会话

import { bumpCoupleCoverWriteRevision, callOurs, followMomentChanges, getCoupleCoverWriteRevision, registerCloudReadScope } from './cloud-api'
import type { BootstrapResult, Couple, InviteOutcome, SessionState } from './types'

export type { BootstrapResult, InviteOutcome, SessionState, SessionStatus } from './types'
export type Session = SessionState

const SESSION_STORAGE_KEY = 'OURS_SESSION_V1'
const SESSION_REFRESH_TTL_MS = 15_000
const BOOT_FAILURE_TTL_MS = 2_500

let lastPersistedJson: string | undefined

/** 仅持久化 ready 态会话，用于冷启动乐观渲染（数据会在 bootstrap 后被刷新覆盖） */
function persist(session: Session | null): void {
  try {
    if (session && session.status === 'ready' && session.coupleId) {
      const serialized = JSON.stringify(session)
      if (serialized === lastPersistedJson) return
      wx.setStorageSync(SESSION_STORAGE_KEY, session)
      lastPersistedJson = serialized
    } else {
      if (lastPersistedJson === '') return
      wx.removeStorageSync(SESSION_STORAGE_KEY)
      lastPersistedJson = ''
    }
  } catch (e) {}
}

function loadPersisted(): Session | null {
  try {
    const s = wx.getStorageSync(SESSION_STORAGE_KEY)
    if (s && s.status === 'ready' && s.coupleId && s.couple) {
      s.coupleCoverSupported = s.capabilities?.coupleCover === true
      return s as Session
    }
  } catch (e) {}
  return null
}

let cached: Session | null = loadPersisted()
let verifiedSession: Session | null = null
let refreshedAt = 0
let coverRevision = getCoupleCoverWriteRevision?.()
const coverIsCurrent = () => coverRevision === getCoupleCoverWriteRevision?.()
let refreshPromise: Promise<Session> | null = null
let recentBootFailure: { at: number; error: unknown } | undefined
let sessionRevision = 0
let coupleWriteGeneration = 0
let accountGeneration = 0
let invalidateCoverUrlCache: ((fileID: string) => void) | undefined

export function registerCoverUrlInvalidator(invalidator: (fileID: string) => void): void {
  invalidateCoverUrlCache = invalidator
}

export function clearDetachedCoverLocally(space: string, momentId: string): boolean {
  const cover = cached?.couple?.cover
  if (cached?.coupleId !== space || !cached.couple || cover?.source !== 'moment' || cover.sourceMomentId !== momentId) {
    return false
  }
  const fileID = cover.fileID
  cached.couple = { ...cached.couple, cover: null }
  invalidateSessionReads()
  refreshedAt = 0
  bumpCoupleCoverWriteRevision?.()
  if (fileID) invalidateCoverUrlCache?.(fileID)
  persist(cached)
  return true
}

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

followMomentChanges?.((space, moment, action?: string) => {
  const cover = cached?.couple?.cover
  if (cached?.coupleId !== space || cover?.source !== 'moment' || cover.sourceMomentId !== moment) return
  if (action === 'deleteMoment') {
    clearDetachedCoverLocally(space, moment)
    return
  }
  invalidateSessionReads()
  refreshedAt = 0
  bumpCoupleCoverWriteRevision()
})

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
  if (!force && cached && coverIsCurrent() && Date.now() - refreshedAt < SESSION_REFRESH_TTL_MS) return Promise.resolve(cached)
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
  return !refreshPromise && !!getVerifiedReadySession() && coverIsCurrent() && age >= 0 && age < SESSION_REFRESH_TTL_MS
}

/** 资料写入生效后，先前开始的查询不能把新资料覆盖。 */
export function persistSession(): void {
  invalidateSessionReads()
  refreshedAt = Date.now()
  persist(cached)
}

// 封面回执可能早于昵称、纪念日等并行写入，只合并本次涉及的字段。
function withCover(target: Couple, source: Couple): Couple {
  const { cover, coverVersion, coverPhotoVersion, coverUpdatedAt, coverUpdatedByRole, coverPhotoByRole, coverWriteId } = source
  return { ...target, cover, coverVersion, coverPhotoVersion, coverUpdatedAt, coverUpdatedByRole, coverPhotoByRole, coverWriteId,
    usage: source.usage ?? target.usage }
}

export function applyCoupleCoverUpdate(couple: Couple, owner?: ReturnType<typeof captureCoupleWriteSession>): boolean {
  const s = getVerifiedReadySession()
  if (!s?.openid || !s.coupleId || !s.couple || (owner && owner.getCurrent() !== s) ||
      (s.role !== 'A' && s.role !== 'B') || s.couple.id !== s.coupleId || couple.id !== s.coupleId ||
      couple.cover === undefined) return false
  const member = s.role === 'A' ? 'memberA' : 'memberB'
  const version = couple.coverVersion
  if (s.couple[member]?.openid !== s.openid || couple[member]?.openid !== s.openid ||
      version == null || !Number.isSafeInteger(version) || version < (s.couple.coverVersion ?? 0)) return false
  s.couple = withCover(s.couple, couple)
  coverRevision = getCoupleCoverWriteRevision?.()
  persistSession()
  return true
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

function pickVersion(primary: unknown, secondary: unknown): number | undefined {
  for (const value of [primary, secondary]) {
    if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return value
  }
  return undefined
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
  const readRevision = getCoupleCoverWriteRevision?.()
  const currentIfStale = () => {
    if (generation === sessionRevision) return null
    if (opts?.rejectStale) throw new StaleSessionError()
    return cached
  }
  let data: BootstrapResult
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
  const previous = getVerifiedReadySession()?.couple
  const wishVersion = pickVersion(data.wishVersion, data.couple?.wishVersion)
  const anniversaryVersion = pickVersion(data.anniversaryVersion, data.couple?.anniversaryVersion)
  const timelineVersion = pickVersion(data.timelineVersion, data.couple?.timelineVersion)
  cached = {
    status: data.status,
    openid: data.openid,
    role: data.role ?? 'A',
    couple: data.couple ?? null,
    coupleId: data.couple?.id ?? null,
    capabilities: data.capabilities,
    coupleCoverSupported: data.capabilities?.coupleCover === true,
    ...(wishVersion !== undefined ? { wishVersion } : {}),
    ...(anniversaryVersion !== undefined ? { anniversaryVersion } : {}),
    ...(timelineVersion !== undefined ? { timelineVersion } : {}),
  }
  if (previous && cached.couple && cached.coupleCoverSupported && previousIdentity === readySessionIdentity(cached) &&
      (previous.coverVersion ?? 0) > (cached.couple.coverVersion ?? 0)) {
    cached.couple = withCover(cached.couple, previous)
  }
  verifiedSession = cached
  coverRevision = readRevision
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
  const wishVersion = pickVersion(couple.wishVersion, undefined)
  const anniversaryVersion = pickVersion(couple.anniversaryVersion, undefined)
  const timelineVersion = pickVersion(couple.timelineVersion, undefined)
  cached = {
    status: 'ready',
    openid,
    role: viewer?.role ?? 'A',
    coupleCoverSupported: false,
    couple,
    coupleId: couple.id,
    ...(wishVersion !== undefined ? { wishVersion } : {}),
    ...(anniversaryVersion !== undefined ? { anniversaryVersion } : {}),
    ...(timelineVersion !== undefined ? { timelineVersion } : {}),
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
