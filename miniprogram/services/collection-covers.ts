import { callOurs, followMomentChanges } from './cloud-api'
import { captureCoupleWriteSession, getSession } from './session'
import { invalidateCachedUrl, peekCachedUrl, resolveCloudUrls, seedCachedUrls } from '../utils/cloud-url-cache'

type Source = { id: string; excerpt: string; src: string; original?: string; fileID?: string }
export type CollectionCover = { excerpt: string; src: string; original: string; stored: boolean; readonly fileID?: string }
type Waiter = (value: CollectionCover | null) => void
type PendingCover = { id: string; waiters: Waiter[] }
const cache = new Map<string, { id: string; value: CollectionCover; until: number }>()
let scope = ''
let activeCapture: ReturnType<typeof captureCoupleWriteSession> | null = null
let pending = new Map<string, PendingCover>()
let inFlight = new Map<string, PendingCover>()

// An old image error must not evict a newer receipt or interrupt other readers.
export function discardFailedCover(id: string, version: number, failed: CollectionCover): void {
  const key = `${id}:${version}`
  if (cache.get(key)?.value !== failed) return
  cache.delete(key)
  if (failed.fileID && peekCachedUrl(failed.fileID) === failed.src) invalidateCachedUrl(failed.fileID)
}

export function invalidateCollectionCover(momentId?: string): void {
  for (const [key, entry] of cache) {
    if (momentId === undefined || entry.id === momentId) cache.delete(key)
  }
  for (const queue of [pending, inFlight]) {
    for (const [key, entry] of queue) {
      if (momentId !== undefined && entry.id !== momentId) continue
      queue.delete(key)
      for (const finish of entry.waiters) finish(null)
    }
  }
  if (!pending.size) pending = new Map()
}

followMomentChanges?.((coupleId, momentId) => {
  if (activeCapture?.coupleId === coupleId) invalidateCollectionCover(momentId)
})

export function readCollectionCover(id: string, version: number): Promise<CollectionCover | null> {
  const session = getSession()
  if (!id || !session?.coupleId || session.status !== 'ready') return Promise.resolve(null)
  const owner = JSON.stringify([session.openid, session.coupleId, session.role])
  if (owner !== scope || !activeCapture?.getCurrent()) {
    scope = owner
    activeCapture = captureCoupleWriteSession()
    cache.clear()
    pending = new Map()
    inFlight = new Map()
  }
  const key = `${id}:${version}`
  const cached = cache.get(key)
  if (cached && cached.until > Date.now()) return Promise.resolve(cached.value)
  const queue = pending
  const running = inFlight
  const capture = activeCapture
  return new Promise(resolve => {
    const same = queue.get(key) || running.get(key)
    if (same) { same.waiters.push(resolve); return }
    queue.set(key, { id, waiters: [resolve] })
    if (queue.size !== 1) return
    setTimeout(async () => {
      if (pending === queue) pending = new Map()
      const keysById = new Map<string, string[]>()
      for (const [key, entry] of queue) {
        running.set(key, entry)
        const keys = keysById.get(entry.id)
        if (keys) keys.push(key)
        else keysById.set(entry.id, [key])
      }
      const current = (id: string) => running === inFlight && capture.getCurrent() &&
        keysById.get(id)?.some(key => running.get(key) === queue.get(key))
      const ids = [...keysById.keys()]
      for (let start = 0; start < ids.length; start += 20) {
        const batch = ids.slice(start, start + 20)
        const values = new Map<string, CollectionCover>()
        try {
          const requested = batch.filter(current)
          if (requested.length) {
            const response = await callOurs<Source[]>('getCollectionCovers', {
              coupleId: capture.coupleId, ids: requested, signUrls: true,
            }, { fresh: true })
            const rows = response.filter(row => current(row.id))
            const unresolved = rows.filter(row => row.src.startsWith('cloud://')).map(row => row.src)
            const signed = rows.flatMap(row => row.fileID && row.src.startsWith('https://')
              ? [{ fileID: row.fileID, url: row.src }] : [])
            if (signed.length) seedCachedUrls(signed)
            const urls = unresolved.length ? await resolveCloudUrls(unresolved) : {}
            for (const row of rows) {
              const stored = Boolean(row.original && (!row.src.startsWith('cloud://') || urls[row.src]))
              const src = urls[row.src] || (stored ? row.src : row.original || row.src)
              const value: CollectionCover = { excerpt: row.excerpt, src, stored, original: stored ? row.original! : '' }
              // Preserve the cover's serialized fields. Print callers explicitly copy the ID matching src.
              const sourceID = src.startsWith('cloud://') ? src :
                src === row.src || src === urls[row.src] ? (row.fileID || row.src) : ''
              if (sourceID.startsWith('cloud://')) Object.defineProperty(value, 'fileID', { value: sourceID })
              values.set(row.id, value)
            }
          }
        } catch { /* The group remains accessible when a cover is unavailable. */ }
        for (const id of batch) {
          const value = current(id) ? values.get(id) : undefined
          for (const key of keysById.get(id)!) {
            const entry = queue.get(key)!
            if (running.get(key) !== entry) continue
            running.delete(key)
            if (value) {
              if (cache.size >= 128) cache.delete(cache.keys().next().value!)
              cache.set(key, { id, value, until: Date.now() + 60_000 })
            }
            for (const finish of entry.waiters) finish(value ?? null)
          }
        }
      }
    }, 24)
  })
}
