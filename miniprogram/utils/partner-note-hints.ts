import { callOurs } from '../services/cloud-api'
import { captureCoupleWriteSession, getVerifiedReadySession } from '../services/session'
import type { LoverNoteListResponse } from '../services/types'
import { truncateText } from './truncate-text'

export async function readPartnerNoteHints(kind: 'taste' | 'gift', isCurrent: () => boolean): Promise<string[]> {
  try {
    const session = getVerifiedReadySession()
    if (!session?.coupleId || !session.couple?.memberB || !session.role || !isCurrent()) return []
    const owner = captureCoupleWriteSession()
    const partner = session.role === 'A' ? 'B' : 'A'
    const { items } = await callOurs<LoverNoteListResponse>('listLoverNotes', { coupleId: owner.coupleId }, { fresh: true, canRetry: isCurrent })
    if (!owner.getCurrent() || !isCurrent()) return []
    const hints = items.filter(item => item.aboutRole === partner && (kind === 'taste'
      ? item.category === 'taste'
      : item.pinned && (item.category === 'size' || item.category === 'wishlist')))
      .sort((a, b) => Number(Boolean(b.pinned)) - Number(Boolean(a.pinned)) || b.updatedAt - a.updatedAt)
      .flatMap(item => {
        const label = item.label.trim().replace(/\s+/g, ' ')
        const value = item.value.trim().replace(/\s+/g, ' ')
        if (!label && !value) return []
        return [truncateText([label, value].filter(Boolean).join(' '), 22, '…')]
      })
    return [...new Set(hints)].slice(0, kind === 'taste' ? 3 : 2)
  } catch {
    return []
  }
}
