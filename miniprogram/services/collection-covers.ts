import { callOurs } from './cloud-api'
import { captureCoupleWriteSession, getSession } from './session'
import { resolveCloudUrls, seedCachedUrls } from '../utils/cloud-url-cache'

type Source = { id: string; excerpt: string; src: string; original?: string; fileID?: string }
export type CollectionCover = { excerpt: string; src: string; original: string; stored: boolean }
type Waiter = (value: CollectionCover | null) => void
type PendingCover = { id: string; waiters: Waiter[] }
const cache = new Map<string, { value: CollectionCover; until: number }>()
let scope = ''
let activeCapture: ReturnType<typeof captureCoupleWriteSession> | null = null
let pending = new Map<string, PendingCover>()
let inFlight = new Map<string, Waiter[]>()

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
    const same = queue.get(key)?.waiters || running.get(key)
    if (same) { same.push(resolve); return }
    queue.set(key, { id, waiters: [resolve] })
    if (queue.size !== 1) return
    setTimeout(async () => {
      if (pending === queue) pending = new Map()
      const keysById = new Map<string, string[]>()
      for (const [key, { id, waiters }] of queue) {
        running.set(key, waiters)
        const keys = keysById.get(id)
        if (keys) keys.push(key)
        else keysById.set(id, [key])
      }
      const ids = [...keysById.keys()]
      for (let start = 0; start < ids.length; start += 20) {
        const batch = ids.slice(start, start + 20)
        const values = new Map<string, CollectionCover>()
        try {
          if (running === inFlight && capture.getCurrent()) {
            const rows = await callOurs<Source[]>('getCollectionCovers', { coupleId: capture.coupleId, ids: batch, signUrls: true })
            const current = running === inFlight && capture.getCurrent()
            const unresolved = current ? rows.filter(row => row.src.startsWith('cloud://')).map(row => row.src) : []
            const signed = current ? rows.flatMap(row => row.fileID && row.src.startsWith('https://')
              ? [{ fileID: row.fileID, url: row.src }] : []) : []
            if (signed.length) seedCachedUrls(signed)
            const urls = unresolved.length ? await resolveCloudUrls(unresolved) : {}
            for (const row of rows) {
              const stored = Boolean(row.original && (!row.src.startsWith('cloud://') || urls[row.src]))
              values.set(row.id, { excerpt: row.excerpt, src: urls[row.src] || (stored ? row.src : row.original || row.src),
                stored, original: stored ? row.original! : '' })
            }
          }
        } catch { /* The group remains accessible when a cover is unavailable. */ }
        for (const id of batch) {
          const value = running === inFlight && capture.getCurrent() ? values.get(id) : undefined
          for (const key of keysById.get(id)!) {
            running.delete(key)
            if (value) {
              if (cache.size >= 128) cache.delete(cache.keys().next().value!)
              cache.set(key, { value, until: Date.now() + 60_000 })
            }
            for (const finish of queue.get(key)!.waiters) finish(value ?? null)
          }
        }
      }
    }, 24)
  })
}
