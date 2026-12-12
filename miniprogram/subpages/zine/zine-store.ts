import { callOurs, getHomeWriteRevision } from '../../services/cloud-api'
import { todayKey } from '../../services/date'
import { captureCoupleWriteSession, getVerifiedReadySession } from '../../services/session'
import type { AnnualZine } from '../../services/types'

export type ZineYear = AnnualZine['year']

const cacheLifetime = 5 * 60 * 1000
const cacheCapacity = 16
let owner: ReturnType<typeof captureCoupleWriteSession> | undefined
const cache = new Map<ZineYear, { expires: number; writeRevision: number; value: AnnualZine }>()
const pending = new Map<ZineYear, { writeRevision: number; request: Promise<AnnualZine> }>()

export function currentZineYear(): number {
  return Number(todayKey().slice(0, 4))
}

export function parseZineYear(value: unknown): ZineYear {
  if (value === 'all') return value
  const year = typeof value === 'string' && /^\d{4}$/.test(value) ? Number(value) : value
  return typeof year === 'number' && Number.isInteger(year) && year >= 1970 && year <= 2100
    ? year : currentZineYear()
}

export function hasFreshAnnualZine(year: ZineYear, displayed: AnnualZine | null): boolean {
  const saved = cache.get(year)
  return !!owner?.getCurrent() && !!getVerifiedReadySession() && !!saved && saved.value === displayed &&
    saved.writeRevision === getHomeWriteRevision() && saved.expires > Date.now()
}

export async function fetchAnnualZine(year: ZineYear = currentZineYear()): Promise<AnnualZine> {
  const session = getVerifiedReadySession()
  if (!session?.coupleId) throw new Error('尚未完成空间初始化')
  if (!owner?.getCurrent()) {
    cache.clear()
    pending.clear()
    owner = captureCoupleWriteSession()
  }
  const scope = owner
  const writeRevision = getHomeWriteRevision()
  const saved = cache.get(year)
  if (saved && saved.writeRevision === writeRevision && saved.expires > Date.now()) return saved.value
  const inFlight = pending.get(year)
  if (inFlight && inFlight.writeRevision === writeRevision) return inFlight.request

  const request = callOurs<AnnualZine>('getAnnualZine', { coupleId: session.coupleId, year }, { fresh: true }).then(value => {
    if (!scope.getCurrent() || scope !== owner) throw new Error('当前空间已变化，请重试')
    if (value?.year !== year) throw new Error('年刊暂不可用')
    const latestRevision = getHomeWriteRevision()
    if (latestRevision === undefined) return value
    if (latestRevision !== writeRevision) return fetchAnnualZine(year)
    cache.delete(year)
    if (cache.size >= cacheCapacity) {
      const oldest = cache.keys().next()
      if (!oldest.done) cache.delete(oldest.value)
    }
    cache.set(year, { expires: Date.now() + cacheLifetime, writeRevision: latestRevision, value })
    return value
  }).finally(() => {
    if (pending.get(year)?.request === request) pending.delete(year)
  })
  if (writeRevision !== undefined) pending.set(year, { writeRevision, request })
  return request
}
