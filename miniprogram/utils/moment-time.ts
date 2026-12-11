import { todayKey } from '../services/date'

export const UNKNOWN_MOMENT_DATE = '0000-00-00'
const MOMENT_TIMESTAMP_LIMIT = Date.UTC(10000, 0, 1) - 8 * 3600000

export interface MomentTiming {
  momentDate?: string
  sortAt?: number
  time?: number
  createdAt: number
}

export function dateKeyFromTs(ts: number): string {
  return todayKey(new Date(ts))
}

export function sortAtForMomentDate(momentDate: string, createdAt: number): number {
  const base = new Date(`${momentDate}T00:00:00+08:00`).getTime()
  return base + (createdAt > 0 ? (createdAt + 8 * 3600000) % 86400000 : 0)
}

export function momentDateOf(m: MomentTiming): string {
  if (m.momentDate && /^\d{4}-\d{2}-\d{2}$/.test(m.momentDate)) return m.momentDate
  const time = [m.sortAt, m.createdAt, m.time].find(value => typeof value === 'number' && Number.isFinite(value) && value > 0 && value < MOMENT_TIMESTAMP_LIMIT)
  return time === undefined ? UNKNOWN_MOMENT_DATE : dateKeyFromTs(time)
}

export function momentDisplayAt(m: MomentTiming): number {
  return new Date(`${momentDateOf(m)}T12:00:00`).getTime()
}

export function isBackdatedMoment(m: MomentTiming): boolean {
  const date = momentDateOf(m)
  return date !== UNKNOWN_MOMENT_DATE && Number.isFinite(m.createdAt) && m.createdAt > 0 &&
    m.createdAt < MOMENT_TIMESTAMP_LIMIT && date !== dateKeyFromTs(m.createdAt)
}

export function formatMomentDateLabel(dateKey: string): string {
  if (dateKey === UNKNOWN_MOMENT_DATE) return '日期未知'
  const today = todayKey()
  if (dateKey === today) return '今天'
  const [y, m, d] = dateKey.split('-')
  return `${y}年${Number(m)}月${Number(d)}日`
}

export function monthDayKeyFromMoment(m: MomentTiming): string {
  const key = momentDateOf(m)
  const [, mo, da] = key.split('-')
  return `${mo}-${da}`
}
