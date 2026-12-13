// services/cloud-api.ts — 调用云函数 ours（含超时、重试与统一错误）

export interface CloudResult<T> {
  ok: boolean
  data?: T
  error?: string
  transient?: boolean
  commentRejected?: boolean
  anniversaryRejected?: boolean
  creationDeleted?: boolean
  anniversaryDeleteConflict?: boolean
  resultUncertain?: boolean
}

/** 单次请求超时（毫秒）。云函数冷启动可能偏慢，留足余量 */
const TIMEOUT_MS = 20000
const PAGE_READ_TIMEOUT_MS = 5000
const HEAVY_READ_TIMEOUT_MS = 11000
const HEAVY_READ_ACTIONS = new Set([
  'getAnnualZine', 'listMapPlaces', 'listMomentCollections', 'getYearHeatmap', 'getMomentsStats',
])
const RETRY_DELAY_MS = 400
/** 网络类错误的最大重试次数（业务错误不重试） */
const MAX_RETRY = 1
// 分页、筛选等均携带原始参数。启动、写入和写后确认保持独立。
const PAGE_READ_ACTIONS = new Set([
  'listMoments', 'searchMoments', 'getMoment', 'getMomentDetail', 'getOnThisDay', 'getMomentsStats',
  'listMomentCollections', 'getCollectionCovers', 'getMomentNeighbors', 'getMomentsBriefStats', 'listAnniversaries',
  'getNextAnniversary', 'listMapPlaces', 'listMapPlaceVisits', 'listComments', 'listLatestComments', 'listCommentsPage', 'getCommentDeleteStatus', 'getMomentLikes', 'getMomentInteractions',
  'listRants', 'listNotes', 'getLatestNote', 'listWishes', 'getYearHeatmap', 'getCapsuleSummary',
  'resolveMediaUrls', 'readCuratedBooks', 'listLoverNotes', 'listPicks', 'getAnnualZine',
])
const RETRYABLE_ACTIONS = new Set([
  ...PAGE_READ_ACTIONS, 'bootstrap', 'validateMoment', 'getPublishedMoment', 'editCuratedBook',
  'deleteMoment', 'deleteComment', 'deleteAnniversary', 'setMomentLike',
  'addLoverNote', 'updateLoverNote', 'deleteLoverNote',
])
RETRYABLE_ACTIONS.delete('resolveMediaUrls') // 签名失败由调用方处理。
RETRYABLE_ACTIONS.delete('listLatestComments') // 末页读取失败由页面显式重试控制。

interface CloudReadScope {
  key: string
  coupleId: string
  isCurrent(): boolean
}

let readScope: (() => CloudReadScope | undefined) | undefined
let readsByPage = new WeakMap<object, Map<string, Promise<unknown>>>()

const HOME_WRITE_ACTIONS = new Set([
  'updateProfile', 'updateStartDate', 'seedDemoData',
  'addMoment', 'updateMoment', 'updateMomentFields', 'compareAndUpdateMomentFields', 'compareAndRemoveMomentAttachments', 'deleteMoment',
  'addAnniversary', 'addAnniversaryOnce', 'updateAnniversary', 'updateAnniversaryOnce', 'deleteAnniversary',
  'addWish', 'updateWish', 'fulfillWish', 'deleteWish', 'addPick', 'updatePick', 'deletePick',
])
let homeWriteRevision = 0
let pendingHomeWrites = 0
const COVER_WRITE = 'updateCoupleCover'
let coverWriteRevision = 0
let pendingCoverWrites = 0

export function getCoupleCoverWriteRevision(): number | undefined {
  return pendingCoverWrites ? undefined : coverWriteRevision
}

export function bumpCoupleCoverWriteRevision(): void {
  coverWriteRevision++
}

const MOMENT_CHANGE_ACTIONS = new Set([
  'updateMoment', 'updateMomentFields', 'compareAndUpdateMomentFields', 'compareAndRemoveMomentAttachments', 'deleteMoment',
])
const momentChangeListeners = new Set<(coupleId: string, momentId: string, action?: string) => void>()

export function followMomentChanges(listener: (coupleId: string, momentId: string, action?: string) => void): void {
  momentChangeListeners.add(listener)
}

function notifyMomentChange(action: string, { coupleId, momentId }: Record<string, unknown>): void {
  if (MOMENT_CHANGE_ACTIONS.has(action) && typeof coupleId === 'string' && typeof momentId === 'string') {
    momentChangeListeners.forEach(listener => listener(coupleId, momentId, action))
  }
}

export function getHomeWriteRevision(): number | undefined {
  return pendingHomeWrites ? undefined : homeWriteRevision
}

export function registerCloudReadScope(provider: () => CloudReadScope | undefined): void {
  readScope = provider
  readsByPage = new WeakMap()
}

function readPayloadKey(payload: Record<string, unknown>): string | undefined {
  try {
    return JSON.stringify(payload, (_key, value) => {
      if (Object.prototype.toString.call(value) !== '[object Object]') return value
      return Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]]))
    })
  } catch {
    return undefined
  }
}

interface OursError extends Error {
  /** 业务错误（云函数 ok=false）不应重试 */
  business?: boolean
  commentRejected?: boolean
  anniversaryRejected?: boolean
  creationDeleted?: boolean
  anniversaryDeleteConflict?: boolean
  resultUncertain?: boolean
}

function delay(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

function actionTimeout(action: string): number {
  if (action === 'resolveMediaUrls') return 4000
  if (action === 'exportBackupPart' || action === 'startBackup') return 120000
  if (HEAVY_READ_ACTIONS.has(action)) return HEAVY_READ_TIMEOUT_MS
  if (PAGE_READ_ACTIONS.has(action)) return PAGE_READ_TIMEOUT_MS
  return TIMEOUT_MS
}

async function invoke<T>(
  action: string, payload: Record<string, unknown>, onLateSuccess?: () => void,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  let timedOut = false
  let res: { result?: CloudResult<T> }
  try {
    const request = wx.cloud.callFunction({ name: 'ours', data: { action, payload } })
    if (onLateSuccess) {
      // 客户端超时不会取消云端修改，底层成功回包仍可使缓存失效。
      void request.then(response => {
        if (timedOut && (response as { result?: CloudResult<T> })?.result?.ok === true) onLateSuccess()
      }).catch(() => {})
    }
    res = (await Promise.race([
      request,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          timedOut = true
          reject(new Error('网络较慢，请稍后重试'))
        }, actionTimeout(action))
      }),
    ])) as { result?: CloudResult<T> }
  } finally {
    if (timer) clearTimeout(timer)
  }
  return unwrapResult(action, res)
}

function isProfileWrite(action: string): boolean {
  return action === 'updateProfile' || action === 'updateStartDate'
}

function unwrapResult<T>(action: string, res: { result?: CloudResult<T> }): T {
  const result = res?.result
  if (!result) throw new Error('云函数无响应，请重试')
  if (!result.ok) {
    const err: OursError = new Error(result.error || '云函数调用失败')
    const coupleWrite = isProfileWrite(action) || action === COVER_WRITE
    err.business = !((PAGE_READ_ACTIONS.has(action) || coupleWrite) && result.transient === true)
    if (coupleWrite && result.resultUncertain) err.resultUncertain = true
    if (action === 'addCommentOnce' && result.commentRejected === true) err.commentRejected = true
    if (result.anniversaryRejected === true) err.anniversaryRejected = true
    if (result.creationDeleted === true) err.creationDeleted = true
    if ((action === 'addMoment' || action === 'deleteMoment' || action === 'setMomentLike') &&
        result.resultUncertain === true) err.resultUncertain = true
    if (action === 'deleteAnniversary' && result.anniversaryDeleteConflict === true) err.anniversaryDeleteConflict = true
    throw err
  }
  return result.data as T
}

function currentPage(): object | undefined {
  const pages = typeof getCurrentPages === 'function' ? getCurrentPages() : []
  return pages[pages.length - 1]
}

function invokePageRead<T>(
  action: string, payload: Record<string, unknown>, page?: object, scope?: CloudReadScope,
): Promise<T> {
  if (!RETRYABLE_ACTIONS.has(action)) return invokeWithRetry<T>(action, payload, scope)

  const timeout = actionTimeout(action)
  return new Promise<T>((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout>
    let settled = false
    let retryState: 'waiting' | 'scheduled' | 'started' = 'waiting'
    let inFlight = 0

    function finish(outcome: () => void): void {
      settled = true
      clearTimeout(timer)
      outcome()
    }

    function rejectStale(): boolean {
      if (!scope || scope.isCurrent()) return false
      finish(() => reject(new Error('当前空间已变化，请重试')))
      return true
    }

    async function request(): Promise<void> {
      inFlight++
      let data: T
      try {
        const response = await wx.cloud.callFunction({ name: 'ours', data: { action, payload } })
        data = unwrapResult<T>(action, response as { result?: CloudResult<T> })
      } catch (err) {
        if (settled || rejectStale()) return
        inFlight--
        if ((err as OursError)?.business) {
          finish(() => reject(err))
        } else if (retryState === 'waiting') {
          scheduleRetry()
        } else if (retryState === 'started' && inFlight === 0) {
          finish(() => reject(err instanceof Error ? err : new Error('网络异常，请重试')))
        }
        return
      }
      if (!settled && !rejectStale()) finish(() => resolve(data))
    }

    function scheduleRetry(): void {
      retryState = 'scheduled'
      clearTimeout(timer)
      timer = setTimeout(() => {
        if (rejectStale()) return
        retryState = 'started'
        timer = setTimeout(() => {
          if (!rejectStale()) finish(() => reject(new Error('网络较慢，请稍后重试')))
        }, timeout)
        void request()
      }, RETRY_DELAY_MS)
    }

    // 首读超时后提示并安排补读，两个请求在最终期限前都可交付结果。
    timer = setTimeout(() => {
      if (rejectStale()) return
      scheduleRetry()
      if (page && currentPage() === page) {
        wx.showToast?.({ title: '网络较慢，正在加载', icon: 'none' })
      }
    }, timeout)
    void request()
  })
}

export function callOurs<T>(
  action: string, payload: Record<string, unknown> = {},
  { fresh = false, readDate, canRetry, onLateDeleteMomentSuccess }: {
    fresh?: boolean
    readDate?: string
    canRetry?: () => boolean
    onLateDeleteMomentSuccess?: () => boolean
  } = {},
): Promise<T> {
  if (!PAGE_READ_ACTIONS.has(action)) {
    // 之后的读取必须发新请求，避免写后刷新加入写之前的快照。
    readsByPage = new WeakMap()
    const homeWrite = HOME_WRITE_ACTIONS.has(action)
    if (homeWrite) pendingHomeWrites++
    const coverWrite = action === COVER_WRITE
    const owner = coverWrite ? readScope?.() : undefined
    if (owner && owner.coupleId !== payload.coupleId) return Promise.reject(new Error('当前空间已变化，请重试'))
    if (coverWrite) pendingCoverWrites++
    const onLateSuccess = MOMENT_CHANGE_ACTIONS.has(action)
      ? () => {
        notifyMomentChange(action, payload)
        if (action === 'deleteMoment' && onLateDeleteMomentSuccess && !onLateDeleteMomentSuccess()) return
        readsByPage = new WeakMap()
        homeWriteRevision++
      }
      : coverWrite ? bumpCoupleCoverWriteRevision : undefined
    return invokeWithRetry<T>(action, payload, owner, canRetry, onLateSuccess).then(data => {
      notifyMomentChange(action, payload)
      return data
    }).finally(() => {
      readsByPage = new WeakMap()
      if (coverWrite) {
        pendingCoverWrites--
        bumpCoupleCoverWriteRevision()
      }
      if (homeWrite) {
        pendingHomeWrites--
        homeWriteRevision++
      }
    })
  }
  const page = currentPage()
  const currentScope = readScope?.()
  const scope = currentScope?.coupleId === payload.coupleId ? currentScope : undefined
  if (fresh || !page || !scope) return invokePageRead<T>(action, payload, page, scope)

  const serialized = readPayloadKey(payload)
  if (!serialized) return invokePageRead<T>(action, payload, page, scope)
  const key = JSON.stringify([scope.key, action, serialized, readDate])
  let reads = readsByPage.get(page)
  if (!reads) {
    reads = new Map()
    readsByPage.set(page, reads)
  }
  const existing = reads.get(key)
  if (existing) return existing as Promise<T>

  const pending = invokePageRead<T>(action, JSON.parse(serialized), page, scope).finally(() => { reads.delete(key) })
  reads.set(key, pending)
  return pending
}

async function invokeWithRetry<T>(
  action: string, payload: Record<string, unknown>, scope?: CloudReadScope, canRetry?: () => boolean,
  onLateSuccess?: () => void,
): Promise<T> {
  const checkScope = () => {
    if (scope && !scope.isCurrent()) throw new Error('当前空间已变化，请重试')
  }
  let lastErr: unknown
  const hasRequestId = typeof payload.requestId === 'string' && !!payload.requestId
  const retryComment = action === 'addCommentOnce' && hasRequestId
  const retryAnniversary = action === 'addAnniversaryOnce' && hasRequestId
  const retryInvite = action === 'createPartnerInviteOnce' && hasRequestId
  const retryPublish = action === 'addMoment' && hasRequestId
  const retryEdit = (action === 'compareAndUpdateMomentFields' || action === 'compareAndRemoveMomentAttachments') && !!payload.baseline
  const retryProfileWrite = isProfileWrite(action) &&
    typeof payload.writeId === 'string' && !!payload.writeId && !!payload.writeBase
  const retries = RETRYABLE_ACTIONS.has(action) || retryComment || retryAnniversary ||
    retryInvite || retryPublish || retryEdit || retryProfileWrite ? MAX_RETRY : 0
  for (let attempt = 0; attempt <= retries; attempt++) {
    checkScope()
    if (attempt > 0 && canRetry && !canRetry()) break
    try {
      const data = await invoke<T>(action, payload, onLateSuccess)
      checkScope()
      return data
    } catch (err) {
      checkScope()
      lastErr = err
      // 业务错误直接抛出，不重试
      const failure = err as OursError
      if (failure?.business) {
        if (attempt > 0 && !failure.creationDeleted) {
          if (retryComment) failure.commentRejected = false
          if (retryAnniversary) failure.anniversaryRejected = false
          if (retryProfileWrite || retryPublish || action === 'deleteComment' || action === 'deleteMoment' ||
              action === 'setMomentLike') failure.resultUncertain = true
        }
        throw err
      }
      if (attempt < retries && (!canRetry || canRetry())) {
        await delay(400 * (attempt + 1))
        continue
      }
    }
  }
  const error = lastErr instanceof Error ? lastErr : new Error('网络异常，请重试')
  // 扉页即便带 writeId 也只发一次，丢失回执由调用方查证。
  if (action === COVER_WRITE) throw Object.assign(new Error(error.message), { business: false, resultUncertain: true })
  throw error
}
