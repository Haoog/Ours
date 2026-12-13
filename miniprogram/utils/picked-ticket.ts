export const PICKED_TICKET_STORAGE_KEY = 'ours_picked_ticket_v1'

const labels = { food: '今晚去吃', place: '今天去逛', movie: '今晚去看', wishes: '今天赴约' }
type TicketPatch = {
  day: string
  mode: keyof typeof labels
  id: string
  pickedAt: number
  coupleId?: string
  spaceId?: string
  title?: string
  address?: string
  note?: string
  latitude?: number | null
  longitude?: number | null
  photoFileId?: string
  photoUrl?: string
}

function readStorage() {
  const raw = wx.getStorageSync(PICKED_TICKET_STORAGE_KEY)
  const value = typeof raw === 'string' && raw.trim() ? JSON.parse(raw) : raw
  return value && typeof value === 'object' && !Array.isArray(value) ? { value, json: typeof raw === 'string' } : null
}

function matchesSpace(ticket: TicketPatch, coupleId: string) {
  return (!ticket.spaceId || ticket.spaceId === coupleId) && (!ticket.coupleId || ticket.coupleId === coupleId)
}

let initialScope = ''
function readEntry(coupleId: string, scope = '') {
  if (!coupleId) return null
  const session = scope && JSON.stringify([coupleId, scope])
  if (session && !initialScope) initialScope = session
  const storage = readStorage()
  if (!storage) return null
  const stored = storage.value
  const scoped = Object.prototype.hasOwnProperty.call(stored, coupleId)
  const raw = scoped ? stored[coupleId] : stored
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || !matchesSpace(raw, coupleId) ||
      typeof raw.mode !== 'string' || !Object.prototype.hasOwnProperty.call(labels, raw.mode) ||
      typeof raw.id !== 'string' || !raw.id.trim()) return null
  const unowned = !scoped && !raw.spaceId && !raw.coupleId
  if (unowned && (!session || session !== initialScope)) return null
  const pickedAt = typeof raw.pickedAt === 'string' && /^\d+$/.test(raw.pickedAt.trim())
    ? Number(raw.pickedAt) : raw.pickedAt
  if (!Number.isSafeInteger(pickedAt) || pickedAt <= 0) return null
  const ticket: TicketPatch = { ...raw, id: raw.id.trim(), pickedAt }
  const needsMigration = storage.json || !scoped || raw.id !== ticket.id || raw.pickedAt !== pickedAt
  return { stored, scoped, unowned, ticket, needsMigration }
}

// 旧版按空间存放的过日票根可能还没有 pickedAt，只按空间和日期清理。
export function clearPastPickedTicket(coupleId: string, today: string) {
  try {
    const stored = readStorage()?.value
    const ticket = stored?.[coupleId]
    if (!coupleId || !today || !Object.prototype.hasOwnProperty.call(stored ?? {}, coupleId) ||
        typeof ticket?.day !== 'string' || !ticket.day || ticket.day >= today || !matchesSpace(ticket, coupleId)) return
    const remaining = { ...stored }
    delete remaining[coupleId]
    wx.setStorageSync(PICKED_TICKET_STORAGE_KEY, remaining)
  } catch { /* 票根读写失败不阻断抽签。 */ }
}

// 无归属单张票根只允许最初会话重开，绝不固化成有归属的空间票根。
export function readPickedTicketForReopen(coupleId: string, today: string, scope = '', prepare = false) {
  try {
    const entry = readEntry(coupleId, scope)
    if (!entry || !today || entry.ticket.day !== today) return null
    const { ticket, stored, scoped, unowned } = entry
    if (typeof ticket.title !== 'string' || !ticket.title.trim()) return null
    const text = (value?: string) => typeof value === 'string' ? value.trim() : ''
    const coordinate = (value?: number | null) => typeof value === 'number' && Number.isFinite(value) ? value : null
    const normalized = { ...ticket, title: ticket.title.trim(), address: text(ticket.address), note: text(ticket.note),
      photoUrl: text(ticket.photoUrl), photoFileId: text(ticket.photoFileId), wishId: ticket.mode === 'wishes' ? ticket.id : '',
      latitude: coordinate(ticket.latitude), longitude: coordinate(ticket.longitude) }
    if (prepare && !unowned && entry.needsMigration) {
      wx.setStorageSync(PICKED_TICKET_STORAGE_KEY, { ...(scoped ? stored : {}), [coupleId]: normalized })
    }
    return normalized
  } catch { return null }
}

export function readTodayPickedTicket(coupleId: string, today: string, scope = '', prepare = false) {
  const ticket = readPickedTicketForReopen(coupleId, today, scope, prepare)
  return ticket ? { mode: ticket.mode, subtitle: labels[ticket.mode] + ' · ' + ticket.title } : null
}

export function pickedTicketTime(coupleId: string, mode: string, id: string) {
  try {
    const ticket = readEntry(coupleId)?.ticket
    return ticket && ticket.id === id && ticket.mode === mode ? ticket.pickedAt : undefined
  } catch { return undefined }
}

// 清理只需要抽签身份，兼容没有展示标题的旧票根。
export function readPickedTicketSnapshot(coupleId: string) {
  try { return readEntry(coupleId)?.ticket } catch { return undefined }
}

export function clearPickedTicketIfMatch(coupleId: string, match: { mode: string; id: string; pickedAt?: number; day?: string }): boolean {
  try {
    const entry = readEntry(coupleId)
    if (!entry || entry.ticket.mode !== match.mode || entry.ticket.id !== match.id ||
        (match.day !== undefined && entry.ticket.day !== match.day) ||
        (match.pickedAt !== undefined && entry.ticket.pickedAt !== match.pickedAt)) return false
    if (entry.scoped) {
      const remaining = { ...entry.stored }
      delete remaining[coupleId]
      wx.setStorageSync(PICKED_TICKET_STORAGE_KEY, remaining)
    } else wx.removeStorageSync(PICKED_TICKET_STORAGE_KEY)
    return true
  } catch { return false }
}

// 仅合并同一次抽签的回执。新抽取、已移除和旧版无归属票根均不能被迟到的响应写回。
export function syncTodayPickedTicket(coupleId: string, today: string, patch: TicketPatch): boolean {
  if (!coupleId || !today || !patch || patch.day !== today || !matchesSpace(patch, coupleId) ||
      typeof patch.id !== 'string' || !patch.id.trim() || !Number.isFinite(patch.pickedAt) ||
      !Object.prototype.hasOwnProperty.call(labels, patch.mode)) return false
  try {
    const entry = readEntry(coupleId)
    if (!entry || !entry.scoped) return false
    const { stored, ticket: current } = entry
    if (current.day !== today || current.mode !== patch.mode || current.id !== patch.id || current.pickedAt !== patch.pickedAt) return false
    wx.setStorageSync(PICKED_TICKET_STORAGE_KEY, { ...stored, [coupleId]: { ...current, ...patch } })
    return true
  } catch { return false }
}
