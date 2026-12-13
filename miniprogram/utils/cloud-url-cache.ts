import { captureCoupleWriteSession, getSession, registerCoverUrlInvalidator } from '../services/session'
const CACHE_TTL_MS = 90 * 60 * 1000
const CACHE_CAPACITY = 256
const BATCH_SIZE = 50
const SIGN_TIMEOUT_MS = 4000
const SIGN_QUEUE_TIMEOUT_MS = 4000
const SIGN_CONCURRENCY = 4
const MAX_QUEUED_BATCHES = 32
const STORAGE_KEY = 'OURS_URL_CACHE'
interface CachedUrl {
  url: string
  expires: number
}

interface PendingUrl {
  promise: Promise<string>
  resolve: (url: string) => void
}

interface RequestScope {
  storageOwner: string | null
  coupleId: string | null
  isCurrent: (session: ReturnType<typeof getSession>) => boolean
  urls: Map<string, CachedUrl>
  saveTimer?: ReturnType<typeof setTimeout>
  pending: Map<string, PendingUrl>
  collecting?: Map<string, PendingUrl>
  persisted: Set<string>
  pruneStorage: boolean
  cancelBatches: Map<() => void, () => boolean>
}

let activeScope: RequestScope | undefined
let inFlight = 0
const signingQueue: (() => void)[] = []

function currentScope(): RequestScope {
  const session = getSession()
  if (activeScope?.isCurrent(session)) return activeScope
  const coupleId = session?.status === 'ready' ? (session.coupleId || null) : null
  const capture = coupleId ? captureCoupleWriteSession() : undefined
  const previous = activeScope
  const scope: RequestScope = {
    storageOwner: coupleId ? JSON.stringify([session?.openid, coupleId, session?.role]) : null,
    coupleId,
    isCurrent: current => capture ? !!capture.getCurrent() : session === current,
    urls: new Map(),
    pending: new Map(),
    persisted: new Set(),
    pruneStorage: false,
    cancelBatches: new Map(),
  }
  activeScope = scope
  if (previous) {
    if (previous.saveTimer !== undefined) clearTimeout(previous.saveTimer)
    // 已发出的 SDK 请求可能仍会回包，这里只结束本地等待。
    for (const cancel of previous.cancelBatches.keys()) cancel()
    for (const request of previous.pending.values()) request.resolve('')
    previous.pending.clear()
  }
  loadCacheFromStorage(scope)
  return scope
}

function createPendingUrl(): PendingUrl {
  let resolve!: PendingUrl['resolve']
  const promise = new Promise<string>(done => { resolve = done })
  return { promise, resolve }
}
function writeCache(scope: RequestScope) {
  const now = Date.now()
  for (const [key, value] of scope.urls) {
    if (value.expires <= now) scope.urls.delete(key)
  }
  if (!scope.storageOwner) return
  try {
    wx.setStorageSync(STORAGE_KEY, JSON.stringify({ owner: scope.storageOwner, entries: Object.fromEntries(scope.urls) }))
    if (scope.saveTimer !== undefined) clearTimeout(scope.saveTimer)
    scope.saveTimer = undefined
    scope.persisted = new Set(scope.urls.keys())
    scope.pruneStorage = false
  } catch {
    // If rewriting the snapshot fails, try to discard any obsolete disk entries.
    if (scope.pruneStorage) {
      try {
        wx.removeStorageSync(STORAGE_KEY)
        scope.persisted.clear()
        scope.pruneStorage = false
      } catch {}
    }
  }
}

function evictOldest(scope: RequestScope): boolean {
  let evictedPersisted = false
  while (scope.urls.size > CACHE_CAPACITY) {
    const oldest = scope.urls.keys().next().value!
    scope.urls.delete(oldest)
    if (scope.persisted.has(oldest)) evictedPersisted = true
  }
  return evictedPersisted
}

function loadCacheFromStorage(scope: RequestScope) {
  if (!scope.storageOwner) return
  try {
    const data = wx.getStorageSync(STORAGE_KEY)
    if (!data) return
    const { owner, entries } = JSON.parse(data)
    // 老版本的缓存没有记录所属会话，无法确认归属。
    if (owner !== scope.storageOwner) return
    const now = Date.now()
    for (const [key, value] of Object.entries(entries)) {
      scope.persisted.add(key)
      const entry = value as CachedUrl | null
      if (entry && typeof entry.url === 'string' && entry.url && Number.isFinite(entry.expires) && entry.expires > now) {
        scope.urls.set(key, entry)
      } else scope.pruneStorage = true
    }
    if (evictOldest(scope) || scope.pruneStorage) writeCache(scope)
  } catch {}
}

function queueCacheSave(scope: RequestScope) {
  if (!scope.coupleId || scope.saveTimer !== undefined) return
  scope.saveTimer = setTimeout(() => {
    scope.saveTimer = undefined
    if (currentScope() === scope) writeCache(scope)
  }, 5000)
}

function cacheGet(scope: RequestScope, fileID: string): string | null {
  const hit = scope.urls.get(fileID)
  if (!hit) return null
  scope.urls.delete(fileID)
  if (hit.expires <= Date.now()) {
    if (scope.persisted.has(fileID)) {
      scope.pruneStorage = true
      writeCache(scope)
    }
    return null
  }
  scope.urls.set(fileID, hit)
  return hit.url
}
function cacheSet(scope: RequestScope, fileID: string, url: string, maxAgeSeconds?: number) {
  if (!url) return
  const lifetime = maxAgeSeconds && maxAgeSeconds > 0
    ? Math.max(0, maxAgeSeconds * 1000 - 30000)
    : CACHE_TTL_MS
  if (!lifetime) return
  scope.urls.delete(fileID)
  scope.urls.set(fileID, { url, expires: Date.now() + Math.min(CACHE_TTL_MS, lifetime) })
  evictOldest(scope)
  queueCacheSave(scope)
}
export function seedCachedUrls(entries: Array<{ fileID: string; url: string }>): void {
  const scope = currentScope()
  for (const { fileID, url } of entries) {
    if (!fileID.startsWith('cloud://') || !/^https:\/\/[^/?#\s]+/i.test(url)) continue
    cacheSet(scope, fileID, url)
    const request = scope.pending.get(fileID)
    scope.pending.delete(fileID)
    request?.resolve(url)
  }
  for (const [cancel, isNeeded] of scope.cancelBatches) {
    if (!isNeeded()) cancel()
  }
  if (scope.pruneStorage) writeCache(scope)
}

export function invalidateCachedUrl(fileID: string): void {
  const scope = currentScope()
  scope.urls.delete(fileID)
  const request = scope.pending.get(fileID)
  scope.pending.delete(fileID)
  request?.resolve('')
  if (request) {
    for (const [cancel, isNeeded] of scope.cancelBatches) {
      if (!isNeeded()) cancel()
    }
  }
  if (scope.persisted.has(fileID)) {
    scope.pruneStorage = true
    writeCache(scope)
  }
}

function drainSigningQueue() {
  while (inFlight < SIGN_CONCURRENCY && signingQueue.length) signingQueue.shift()!()
}

function scheduleBatch<T>(scope: RequestScope, isNeeded: () => boolean, sign: () => Promise<T>): Promise<T | undefined> {
  if (signingQueue.length >= MAX_QUEUED_BATCHES) return Promise.resolve(undefined)
  return new Promise(resolve => {
    let timer: ReturnType<typeof setTimeout>
    const finish = (result?: T) => {
      if (!scope.cancelBatches.delete(cancel)) return
      clearTimeout(timer)
      const index = signingQueue.indexOf(start)
      if (index >= 0) signingQueue.splice(index, 1)
      resolve(result)
    }
    const cancel = () => finish()
    const start = () => {
      if (currentScope() !== scope || !isNeeded()) {
        cancel()
        return
      }
      clearTimeout(timer)
      timer = setTimeout(cancel, SIGN_TIMEOUT_MS)
      inFlight++
      // Only SDK settlement frees the physical slot, even after the caller's deadline.
      void sign().then(finish, cancel).finally(() => {
        inFlight--
        drainSigningQueue()
      })
    }
    scope.cancelBatches.set(cancel, isNeeded)
    timer = setTimeout(cancel, SIGN_QUEUE_TIMEOUT_MS)
    signingQueue.push(start)
    drainSigningQueue()
  })
}

async function fetchCloudUrls(scope: RequestScope, requests: Map<string, PendingUrl>): Promise<void> {
  const fileIDs = [...requests.keys()]
  // 失效后，同一文件可能已经由新的请求负责。
  const pendingRequest = (id: string) => {
    const request = requests.get(id)
    return scope.pending.get(id) === request ? request : undefined
  }
  const accept = (id: string, url: string, maxAgeSeconds?: number) => {
    const request = pendingRequest(id)
    if (!request) return
    cacheSet(scope, id, url, maxAgeSeconds)
    scope.pending.delete(id)
    request.resolve(url)
  }
  const fetchBatches = async <T>(sign: (batch: string[]) => Promise<T>, receive: (batch: string[], result: T) => void) => {
    const ids = fileIDs.filter(pendingRequest)
    const batches: Promise<void>[] = []
    for (let i = 0; i < ids.length; i += BATCH_SIZE) {
      let batch = ids.slice(i, i + BATCH_SIZE)
      batches.push(scheduleBatch(scope, () => batch.some(pendingRequest), async () => {
        batch = batch.filter(pendingRequest)
        return sign(batch)
      }).then(result => {
        if (currentScope() !== scope || result === undefined) return
        receive(batch, result)
        if (scope.pruneStorage) writeCache(scope)
      }))
    }
    await Promise.all(batches)
  }
  const fetchSdkBatches = () => fetchBatches(
    batch => wx.cloud.getTempFileURL({ fileList: batch }),
    (batch, res) => {
      for (const item of res.fileList || []) {
        if (item.status === 0 && item.tempFileURL && batch.includes(item.fileID)) {
          accept(item.fileID, item.tempFileURL, item.maxAge)
        }
      }
    },
  )

  try {
    await fetchSdkBatches()
    const { coupleId } = scope
    if (coupleId) {
      await fetchBatches(
        async batch => {
          // callOurs has its own timeout race. Hold the slot against the underlying wx request.
          const response = await wx.cloud.callFunction({
            name: 'ours', data: { action: 'resolveMediaUrls', payload: { coupleId, fileIDs: batch } },
          })
          const result = response.result as { ok?: boolean; data?: Record<string, string> } | undefined
          return result?.ok ? result.data : undefined
        },
        (batch, urls) => {
          for (const id of batch) {
            const url = urls?.[id]
            if (url) accept(id, url)
          }
        },
      )
    }
    // 兜底后只重试仍待解析的文件。
    await fetchSdkBatches()
  } finally {
    for (const [id, request] of requests) {
      if (!pendingRequest(id)) continue
      scope.pending.delete(id)
      request.resolve('')
    }
  }
}

function collectCloudUrl(scope: RequestScope, id: string, request: PendingUrl): void {
  if (!scope.collecting) {
    const requests = new Map<string, PendingUrl>()
    scope.collecting = requests
    void Promise.resolve().then(() => {
      scope.collecting = undefined
      if (currentScope() === scope) return fetchCloudUrls(scope, requests)
    }).catch(() => {})
  }
  scope.collecting.set(id, request)
}

export function resolveCloudUrls(fileIDs: string[]): Promise<Record<string, string>> {
  return resolveUrls(currentScope(), fileIDs, false)
}

async function resolveUrls(scope: RequestScope, fileIDs: string[], batched: boolean): Promise<Record<string, string>> {
  const result = new Map<string, string>()
  const waiting: Promise<void>[] = []
  const immediate = new Map<string, PendingUrl>()
  const ids = [...new Set(fileIDs)]
  for (const id of ids) {
    if (!id) continue
    if (!id.startsWith('cloud://')) { result.set(id, id); continue }
    const cached = cacheGet(scope, id)
    if (cached) {
      result.set(id, cached)
      continue
    }
    let request = scope.pending.get(id)
    if (!request) {
      request = createPendingUrl()
      scope.pending.set(id, request)
      if (batched) collectCloudUrl(scope, id, request)
      else immediate.set(id, request)
    } else if (!batched && scope.collecting?.get(id) === request) {
      scope.collecting.delete(id)
      immediate.set(id, request)
    }
    waiting.push(request.promise.then(url => {
      if (url) result.set(id, url)
    }))
  }
  if (immediate.size) void fetchCloudUrls(scope, immediate).catch(() => {})
  // 每个调用只等自己要的链接，失效后无需等旧签名批次结束。
  await Promise.all(waiting)
  const isCurrent = currentScope() === scope
  return Object.fromEntries(ids.flatMap(id => {
    const url = result.get(id)
    return url && (isCurrent || !id.startsWith('cloud://')) ? [[id, url]] : []
  }))
}
export function resolveCloudUrl(fileID: string): Promise<string> {
  return resolveSingleUrl(fileID, false)
}

export function resolveCloudUrlBatched(fileID: string): Promise<string> {
  return resolveSingleUrl(fileID, true)
}

async function resolveSingleUrl(fileID: string, batched: boolean): Promise<string> {
  if (!fileID) return ''
  if (!fileID.startsWith('cloud://')) return fileID
  const scope = currentScope()
  const map = await resolveUrls(scope, [fileID], batched)
  return currentScope() === scope ? (map[fileID] || '') : ''
}

/** 同步读缓存（命中且未过期才返回），用于冷启动乐观渲染，不触发网络 */
export function peekCachedUrl(fileID: string): string {
  if (!fileID) return ''
  if (!fileID.startsWith('cloud://')) return fileID
  return cacheGet(currentScope(), fileID) || ''
}

registerCoverUrlInvalidator?.(invalidateCachedUrl)
