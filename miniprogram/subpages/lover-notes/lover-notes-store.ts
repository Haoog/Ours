import { callOurs } from '../../services/cloud-api'
import { captureCoupleWriteSession, getVerifiedReadySession, StaleSessionError } from '../../services/session'
import { getCouple } from '../../services/store'
import type { LoverNoteItem, LoverNoteListResponse } from '../../services/types'

export type LoverNoteFields = Pick<LoverNoteItem, 'aboutRole' | 'category' | 'label' | 'value' | 'pinned'>
type NoteReceipt = { item: LoverNoteItem; version: number }
type DeleteReceipt = { ok: boolean; version: number }

const CACHE_TTL_MS = 10_000
let cache: { owner: ReturnType<typeof captureCoupleWriteSession>; at: number; list: LoverNoteListResponse } | undefined
let readRevision = 0

function requireOwner() {
  const session = getVerifiedReadySession()
  if (!session?.coupleId || getCouple()?.id !== session.coupleId) throw new StaleSessionError('请重新进入手账')
  return captureCoupleWriteSession()
}

export function peekLoverNotes(): LoverNoteListResponse | undefined {
  if (!getVerifiedReadySession() || !cache?.owner.getCurrent()) return undefined
  return cache.list
}

export async function listLoverNotes({ fresh = false } = {}): Promise<LoverNoteListResponse> {
  const owner = requireOwner()
  const cached = peekLoverNotes()
  if (!fresh && cached && cache && Date.now() - cache.at < CACHE_TTL_MS) return cached
  const revision = ++readRevision
  const list = await callOurs<LoverNoteListResponse>('listLoverNotes', { coupleId: owner.coupleId }, { fresh: true })
  if (!owner.getCurrent() || !getVerifiedReadySession()) throw new StaleSessionError('请重新进入手账')
  if (revision === readRevision) cache = { owner, at: Date.now(), list }
  return list
}

export class LoverNotesConflictError extends Error {
  constructor() {
    super('手账有了新改动，请先查看最新记录')
  }
}

async function write<T>(action: 'addLoverNote' | 'updateLoverNote' | 'deleteLoverNote', input: Record<string, unknown>): Promise<T> {
  const owner = requireOwner()
  const isCurrent = () => !!owner.getCurrent() && !!getVerifiedReadySession()
  try {
    // 在调用前生成一次，网络层重试沿用同一请求编号与记录版本。
    const request = action === 'addLoverNote' ? input : { ...input, requestId: `lover-${Date.now()}-${Math.random().toString(36).slice(2)}` }
    const result = await callOurs<T>(action, { ...request, coupleId: owner.coupleId }, { canRetry: isCurrent })
    if (!isCurrent()) throw new StaleSessionError('请重新进入手账')
    return result
  } catch (error) {
    if (error instanceof Error && error.message.includes('偏爱手账版本冲突')) throw new LoverNotesConflictError()
    throw error
  } finally {
    if (isCurrent()) {
      readRevision++
      cache = undefined
    }
  }
}

export function addLoverNote(input: LoverNoteFields & { noteId: string }): Promise<NoteReceipt> {
  return write('addLoverNote', input)
}

export function updateLoverNote(input: Partial<LoverNoteFields> & { noteId: string; version: number }): Promise<NoteReceipt> {
  return write('updateLoverNote', input)
}

export function deleteLoverNote(noteId: string, version: number): Promise<DeleteReceipt> {
  return write('deleteLoverNote', { noteId, version })
}
