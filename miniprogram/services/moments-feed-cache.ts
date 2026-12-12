import { captureCoupleWriteSession, getSession } from './session'
import { todayKey } from './date'

// 回忆列表预取：在进入列表前用空闲时间提前发起首屏请求，命中后秒开
const DEFAULT_KEY = 'default'
const PREFETCH_MAX_AGE_MS = 15_000

type PrefetchResult = { value: unknown }
type PrefetchEntry = {
  key: string
  startedAt: number
  cachedDate: string
  getCurrent: ReturnType<typeof captureCoupleWriteSession>['getCurrent']
  result?: PrefetchResult
  deliver?: (result: PrefetchResult) => void
}

let prefetch: PrefetchEntry | null = null
let cancelWaiting: (() => void) | undefined
let revision = 0

export function feedCacheKey(options?: { tag?: string; keyword?: string; locationName?: string }): string {
  const tag = options?.tag || ''
  const kw = (options?.keyword || '').trim()
  const loc = (options?.locationName || '').trim()
  if (!tag && !kw && !loc) return DEFAULT_KEY
  return 't:' + tag + '|k:' + kw + '|l:' + loc
}

export function prefetchMomentsFeed<T>(key: string, load: () => Promise<T>): void {
  const session = getSession()
  prefetch = null
  if (session?.status !== 'ready' || !session.coupleId) return
  const entry: PrefetchEntry = { key, startedAt: Date.now(), cachedDate: todayKey(),
    getCurrent: captureCoupleWriteSession().getCurrent }
  prefetch = entry
  const settle = (value: unknown) => {
    entry.result = { value }
    entry.deliver?.(entry.result)
  }
  void load().then(settle, () => settle(null))
}

export async function takePrefetchedFeed<T>(key: string): Promise<T | null> {
  const entry = prefetch
  // 每次刷新只消费一次预取，并结束上一次刷新对预取的等待。
  invalidateMomentsFeedPrefetch(true)
  if (!entry || entry.key !== key || entry.cachedDate !== todayKey() || !entry.getCurrent()) return null
  const remaining = PREFETCH_MAX_AGE_MS - (Date.now() - entry.startedAt)
  if (remaining <= 0) return null

  const takenAtRevision = revision
  const result = await (entry.result ?? new Promise<PrefetchResult | null>(resolve => {
    const finish = (result: PrefetchResult | null) => {
      clearTimeout(timer)
      entry.deliver = undefined
      cancelWaiting = undefined
      resolve(result)
    }
    const timer = setTimeout(() => finish(null), remaining)
    entry.deliver = finish
    cancelWaiting = () => finish(null)
  }))
  if (!result || takenAtRevision !== revision || entry.cachedDate !== todayKey() || !entry.getCurrent()
    || Date.now() - entry.startedAt >= PREFETCH_MAX_AGE_MS) return null
  return result.value as T | null
}

export function invalidateMomentsFeedPrefetch(cancelSupersededWait = false): void {
  revision++
  prefetch = null
  // 发布只标记失效，由取得刷新所有权的新请求释放旧等待。
  if (cancelSupersededWait) cancelWaiting?.()
}
