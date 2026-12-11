const BUSINESS_OFFSET_MS = 8 * 3600000
const DAY_MS = 86400000

export function msUntilNextBusinessDay(now = new Date()): number {
  const elapsedToday = (now.getTime() + BUSINESS_OFFSET_MS) % DAY_MS
  return DAY_MS - elapsedToday
}

export function todayKey(now: Date = new Date()): string {
  return new Date(now.getTime() + BUSINESS_OFFSET_MS).toISOString().slice(0, 10)
}

export function daysBetween(startISO: string, end: Date | string = new Date()): number {
  const start = parseDay(startISO)
  const finish = typeof end === 'string'
    ? parseDay(end)
    : Math.floor(((end?.getTime?.() ?? NaN) + BUSINESS_OFFSET_MS) / DAY_MS) * DAY_MS
  if (!Number.isFinite(start) || !Number.isFinite(finish)) return 0
  return Math.max(0, Math.floor((finish - start) / DAY_MS)) + 1
}

function parseDay(value: string): number {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return NaN
  const epoch = Date.parse(`${value}T00:00:00Z`)
  return Number.isFinite(epoch) && new Date(epoch).toISOString().slice(0, 10) === value ? epoch : NaN
}
