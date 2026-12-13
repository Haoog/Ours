import type { Couple, CoupleCover, CoverFrame, SessionState } from '../services/types'
import { invalidateCachedUrl, peekCachedUrl, resolveCloudUrls } from './cloud-url-cache'

type Cover = CoupleCover | null | undefined
type Identity = Pick<SessionState, 'openid' | 'coupleId' | 'role'>

export function defaultCoverFrame(w: number, h: number): CoverFrame {
  return { x: .5, y: .5, scale: 1, fit: h > w * 1.05 ? 'contain' : 'fill' }
}

export function normalizeCoverFrame(f?: Partial<CoverFrame> | null, base = defaultCoverFrame(1, 1)): CoverFrame {
  const clamp = (n: number | undefined, fallback: number, min = 0, max = 1) =>
    Math.min(max, Math.max(min, Number.isFinite(n) ? n! : Number.isFinite(fallback) ? fallback : min || .5))
  return {
    x: clamp(f?.x, base.x), y: clamp(f?.y, base.y), scale: clamp(f?.scale, base.scale, 1, 2.5),
    fit: f?.fit === 'contain' || f?.fit === 'fill' ? f.fit : base.fit === 'contain' ? 'contain' : 'fill',
  }
}

export function computeCoverImageLayout(frame: CoverFrame, w: number, h: number, boxW: number, boxH: number, u: 'rpx' | 'px' = 'rpx') {
  const { fit, x, y, scale } = normalizeCoverFrame(frame)
  if (![w, h, boxW, boxH].every(n => Number.isFinite(n) && n > 0)) {
    return { width: 0, height: 0, left: 0, top: 0, style: '', fit }
  }
  const contain = fit === 'contain'
  const bound = contain ? Math.min : Math.max
  const k = bound(boxW / w, boxH / h) * (contain ? 1 : scale)
  const width = bound(boxW, w * k), height = bound(boxH, h * k)
  const offset = (box: number, size: number, focus: number) => contain ? (box - size) / 2
    : Math.min(0, Math.max(box - size, box / 2 - focus * size))
  const left = offset(boxW, width, x), top = offset(boxH, height, y)
  const style = `width:${width}${u};height:${height}${u};transform:translate3d(${left}${u},${top}${u},0);transform-origin:0 0;`
  return { width, height, left, top, style, fit }
}

export function buildCoverRenderStyle(c: Cover, slot: 'home' | 'profile', w: number, h: number, unit?: 'rpx' | 'px') {
  if (!c?.fileID) return ''
  return computeCoverImageLayout(c[slot] ?? defaultCoverFrame(c.width, c.height), c.width, c.height, w, h, unit).style
}

export function peekCoupleCoverUrl(c: Cover) {
  return peekCachedUrl(c?.fileID || '')
}

export async function resolveCoupleCoverUrl(c: Cover, forceRefresh = false) {
  const id = c?.fileID
  if (!id) return ''
  if (forceRefresh) invalidateCachedUrl(id)
  return (await resolveCloudUrls([id]))[id] || ''
}

export { invalidateCachedUrl as invalidateCoupleCoverUrl }

const prefix = 'OURS_COVER_SEEN_'
const seen = new Set<string>()
const key = (i: Identity) => prefix + JSON.stringify([i.openid, i.coupleId, i.role])

export function shouldShowPartnerCoverNotice(i: Identity, c?: Couple | null): boolean {
  const v = c?.coverPhotoVersion || 0
  const photoRole = c?.coverPhotoByRole || c?.coverUpdatedByRole
  if (!i?.openid || !i.coupleId || (i.role !== 'A' && i.role !== 'B') || c?.id !== i.coupleId ||
    !c.cover?.fileID || !Number.isSafeInteger(v) || v <= 0 || photoRole !== (i.role === 'A' ? 'B' : 'A')) return false
  const k = key(i)
  if (seen.has(k + v)) return false
  try { return !(wx.getStorageSync(k) >= v) } catch { return true }
}

export function markPartnerCoverNoticeSeen(i: Identity, c: Couple) {
  if (!shouldShowPartnerCoverNotice(i, c)) return
  const k = key(i), v = c.coverPhotoVersion!
  seen.add(k + v)
  try { wx.setStorageSync(k, v) } catch {}
}
