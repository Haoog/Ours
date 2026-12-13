import { callOurs } from '../../services/cloud-api'
import type { MomentsCursor } from '../../services/store'
import type { Moment } from '../../services/types'
import { getSession } from '../../services/session'

export interface CuratedBookSummary {
  id: string
  title: string
  count: number
  version?: number
  updatedAt?: number
  coverId?: string
}
export type BookSummary = CuratedBookSummary
export interface Entry {
  id: string
  content?: string
  momentDate?: string
  authorRole?: 'A' | 'B'
  hasPhoto?: boolean
  mediaLabel?: string
  unavailable?: boolean
  mood?: Moment['mood']
  voices?: Moment['voices']
  location?: Pick<NonNullable<Moment['location']>, 'name' | 'address'>
}
export interface Book { id: string; title: string; version: number; items: Entry[] }
export type EntryAction = 'add' | 'remove' | 'up' | 'down'
export type Change = { op: 'create'; title: string } | { op: 'removeEmpty' | 'removeBook'; version: number } |
  { op: 'rename'; title: string; version: number } | { op: EntryAction; momentId: string; version: number }

export function listBooks(coupleId: string) {
  return callOurs<BookSummary[]>('readCuratedBooks', { coupleId }, { fresh: true })
}
export function readBook(coupleId: string, bookId: string) {
  return callOurs<Book>('readCuratedBooks', { coupleId, bookId }, { fresh: true })
}
export function editBook(coupleId: string, bookId: string, change: Change) {
  return callOurs<string>('editCuratedBook', { coupleId, bookId, ...change })
}
function writeCuratedBook(bookId: string, change: Change) {
  const session = getSession()
  if (session?.status !== 'ready' || !session.coupleId) throw new Error('空间暂不可用，请重试')
  return editBook(session.coupleId, bookId, change)
}
export function renameCuratedBook(bookId: string, version: number, title: string) {
  return writeCuratedBook(bookId, { op: 'rename', version, title })
}
export function deleteCuratedBook(bookId: string, version: number) {
  return writeCuratedBook(bookId, { op: 'removeBook', version })
}
export function removeEmptyCuratedBook(bookId: string, version: number) {
  return writeCuratedBook(bookId, { op: 'removeEmpty', version })
}
export function addToCuratedBook(bookId: string, version: number, momentId: string) {
  return writeCuratedBook(bookId, { op: 'add', version, momentId })
}
export async function listCandidates(coupleId: string, cursor: MomentsCursor | null) {
  const page = await callOurs<{ items: Array<Moment & Pick<Entry, 'hasPhoto' | 'mediaLabel'>>; nextCursor?: MomentsCursor | null; timelineChanged?: boolean }>('listMoments',
    { coupleId, cursor, limit: 20, curatedPreview: true, timelineListProjection: true, includeTotal: false }, { fresh: true })
  if (page.timelineChanged) throw new Error('回忆列表已更新，请重新选入')
  const items: Entry[] = page.items.filter(item => item.systemKind !== 'checkin' && !item.capsuleLocked).map(item => ({
    id: item.id, content: item.content, momentDate: item.momentDate, authorRole: item.authorRole,
    location: item.location ? { name: item.location.name, address: item.location.address } : undefined,
    hasPhoto: item.hasPhoto ?? Boolean(item.images?.length || item.livePhotos?.length),
    mediaLabel: item.mediaLabel ?? [item.images?.length && '照片', item.livePhotos?.length && '实况',
      item.videos?.length && '视频', item.voices?.length && '语音'].filter(Boolean).join(' · '),
  }))
  return { items, nextCursor: page.nextCursor }
}
