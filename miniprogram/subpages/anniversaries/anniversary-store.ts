import { callOurs } from '../../services/cloud-api'
import { coupleId } from '../../services/session'
import type { Anniversary, AnniversaryFields, AnniversaryListCache, PendingAnniversaryAdd } from '../../services/types'

function anniversaryStorageKey(kind: 'LIST' | 'ADD' | 'EDIT', scope: string): string {
  return `OURS_ANNIVERSARY_${kind}_V1:${scope}`
}

export function isAnniversaryDraftMissing(scope: string, kind: 'ADD' | 'EDIT'): boolean {
  if (!scope) return false
  try {
    const stored = wx.getStorageSync(anniversaryStorageKey(kind, scope))
    return stored == null || stored === ''
  } catch { return false }
}

export function readAnniversaryListCache(scope: string): AnniversaryListCache | null {
  if (!scope) return null
  try {
    const cache = wx.getStorageSync(anniversaryStorageKey('LIST', scope)) as AnniversaryListCache
    return Array.isArray(cache?.list) && Number.isFinite(cache.updatedAt) && cache.updatedAt > 0 ? cache : null
  } catch { return null }
}

export function cacheAnniversaryList(scope: string, list: Anniversary[], updatedAt = Date.now()): number {
  if (scope) {
    try { wx.setStorageSync(anniversaryStorageKey('LIST', scope), { list, updatedAt }) } catch {}
  }
  return updatedAt
}

type StoredAnniversaryAdd = PendingAnniversaryAdd & { creationDeleted?: true }

const deletedAnniversaryAdds = new Map<string, PendingAnniversaryAdd>()

function samePendingAnniversaryAdd(stored: StoredAnniversaryAdd | null | undefined, expected: PendingAnniversaryAdd): boolean {
  return stored?.requestId === expected.requestId && stored.titleDraft === expected.titleDraft &&
    sameAnniversaryFields(stored, expected)
}

export function readPendingAnniversaryAdd(scope: string, expected?: PendingAnniversaryAdd): StoredAnniversaryAdd | null {
  if (!scope) return null
  try {
    const pending = wx.getStorageSync(anniversaryStorageKey('ADD', scope)) as StoredAnniversaryAdd
    const deleted = deletedAnniversaryAdds.get(scope)
    if (deleted && !samePendingAnniversaryAdd(pending, deleted)) deletedAnniversaryAdds.delete(scope)
    if (!pending?.requestId || typeof pending.titleDraft !== 'string' ||
        (expected && !samePendingAnniversaryAdd(pending, expected))) return null
    return deletedAnniversaryAdds.has(scope) ? { ...pending, creationDeleted: true } : pending
  } catch { return null }
}

export function persistPendingAnniversaryAdd(scope: string, expected: PendingAnniversaryAdd | null, next: PendingAnniversaryAdd): boolean {
  if (!scope) throw new Error('尚未完成空间初始化')
  const key = anniversaryStorageKey('ADD', scope)
  const stored = wx.getStorageSync(key) as StoredAnniversaryAdd | undefined
  if (expected ? !samePendingAnniversaryAdd(stored, expected) : stored?.requestId) return false
  const deleted = deletedAnniversaryAdds.get(scope)
  if (stored?.creationDeleted || (deleted && samePendingAnniversaryAdd(stored, deleted))) return false
  wx.setStorageSync(key, next)
  deletedAnniversaryAdds.delete(scope)
  return true
}

export function clearPendingAnniversaryAdd(scope: string, expected: StoredAnniversaryAdd): boolean {
  const key = anniversaryStorageKey('ADD', scope)
  let stored: StoredAnniversaryAdd | undefined
  try {
    stored = wx.getStorageSync(key) as StoredAnniversaryAdd | undefined
    if (stored?.requestId) {
      if (!samePendingAnniversaryAdd(stored, expected)) return false
      wx.removeStorageSync(key)
    }
  } catch (error) {
    if (expected.creationDeleted) {
      // 同进程可恢复；本机可写时也保留状态，供完整重启恢复。
      deletedAnniversaryAdds.set(scope, expected)
      if (stored && !stored.creationDeleted) {
        try { wx.setStorageSync(key, expected) } catch {}
      }
    }
    throw error
  }
  deletedAnniversaryAdds.delete(scope)
  return true
}

interface AnniversaryEditPatch {
  baseline: AnniversaryFields
  changes: Partial<AnniversaryFields>
}

interface AnniversaryEditForm {
  anniversaryId: string
  requestId: string
  baseline: AnniversaryFields
  draft: AnniversaryFields
}

export interface PendingAnniversaryEdit extends AnniversaryEditForm, AnniversaryEditPatch {
  mode: 'once' | 'legacy'
}

export interface AnniversaryEditDraft extends AnniversaryEditForm {
  mode: 'draft'
  conflict?: string
  notice?: string
  restart?: boolean
}

type StoredAnniversaryEdit = PendingAnniversaryEdit | AnniversaryEditDraft | (AnniversaryEditForm & { mode: 'saved' })

const deletedAnniversaryEdits = new Map<string, { pending: PendingAnniversaryEdit; draft: AnniversaryEditDraft }>()

function sameAnniversaryFields(a: Partial<AnniversaryFields>, b: Partial<AnniversaryFields>): boolean {
  return a.title === b.title && a.date === b.date && a.yearly === b.yearly
}

function samePendingAnniversaryEdit(stored: StoredAnniversaryEdit | null, expected: PendingAnniversaryEdit): boolean {
  return (stored?.mode === 'once' || stored?.mode === 'legacy') && stored.mode === expected.mode &&
    stored.requestId === expected.requestId && stored.anniversaryId === expected.anniversaryId &&
    sameAnniversaryFields(stored.baseline, expected.baseline) && sameAnniversaryFields(stored.draft, expected.draft) &&
    sameAnniversaryFields(stored.changes, expected.changes)
}

function matchingDeletedAnniversaryEdit(scope: string, stored: StoredAnniversaryEdit | null) {
  const rejected = deletedAnniversaryEdits.get(scope)
  if (rejected && samePendingAnniversaryEdit(stored, rejected.pending)) return rejected
  if (rejected) deletedAnniversaryEdits.delete(scope)
}

export function readDeletedAnniversaryEdit(scope: string, expected: PendingAnniversaryEdit): AnniversaryEditDraft | undefined {
  if (!deletedAnniversaryEdits.has(scope)) return
  try {
    const stored = loadAnniversaryEdit(anniversaryStorageKey('EDIT', scope))
    const rejected = matchingDeletedAnniversaryEdit(scope, stored)
    if (rejected && samePendingAnniversaryEdit(stored, expected)) return rejected.draft
  } catch { /* A read failure cannot establish which edit is still on disk. */ }
}

function loadAnniversaryEdit(key: string): StoredAnniversaryEdit | null {
  const edit = wx.getStorageSync(key) as StoredAnniversaryEdit
  if (!edit?.anniversaryId || !edit.requestId || !edit.baseline || typeof edit.draft?.title !== 'string') return null
  if (edit.mode === 'saved' || edit.mode === 'draft' || ((edit.mode === 'once' || edit.mode === 'legacy') && edit.changes)) return edit
  return null
}

export function readPendingAnniversaryEdit(scope: string): StoredAnniversaryEdit | null {
  if (!scope) return null
  try { return loadAnniversaryEdit(anniversaryStorageKey('EDIT', scope)) } catch { return null }
}

export function replacePendingAnniversaryEdit(
  scope: string, expected: StoredAnniversaryEdit | null, next: StoredAnniversaryEdit | null,
  { allowMissing = false, rememberDeletion = false } = {},
): boolean {
  if (!scope) throw new Error('尚未完成空间初始化')
  const key = anniversaryStorageKey('EDIT', scope)
  const stored = loadAnniversaryEdit(key)
  const rejected = matchingDeletedAnniversaryEdit(scope, stored)
  if (allowMissing && !next && !stored) return true
  const pending = expected?.mode === 'once' || expected?.mode === 'legacy' ? expected : null
  if (pending && !samePendingAnniversaryEdit(stored, pending)) return false
  if (stored?.requestId !== expected?.requestId || stored?.mode !== expected?.mode) return false
  if (rejected && next && !rememberDeletion) return false
  if (next === expected) return true
  try {
    if (next) wx.setStorageSync(key, next)
    else if (stored) wx.removeStorageSync(key)
  } catch (error) {
    if (rememberDeletion && pending && next?.mode === 'draft' && !rejected) {
      deletedAnniversaryEdits.set(scope, { pending, draft: next })
    }
    throw error
  }
  deletedAnniversaryEdits.delete(scope)
  return true
}

export async function updateAnniversaryOnce(anniversaryId: string, input: AnniversaryEditPatch & { requestId: string }):
  Promise<{ saved?: Anniversary } | null> {
  const action = 'updateAnniversaryOnce'
  try {
    const receipt = await callOurs<{ requestId: string; saved?: Anniversary }>(action, {
      coupleId: coupleId(), anniversaryId, ...input,
    })
    if (receipt?.requestId !== input.requestId || (receipt.saved && receipt.saved.id !== anniversaryId)) {
      throw new Error('修改结果未确认，请重试')
    }
    return receipt
  } catch (err) {
    if (err instanceof Error && (err as { business?: boolean }).business && err.message === `未知 action: ${action}`) return null
    throw err
  }
}

export async function listAnniversaries(): Promise<Anniversary[]> {
  return callOurs<Anniversary[]>('listAnniversaries', { coupleId: coupleId() })
}

export async function addAnniversary(input: {
  title: string
  date: string
  yearly?: boolean
  remind?: boolean
  requestId: string
}, canRetry: () => boolean): Promise<Anniversary> {
  try {
    const anniversary = await callOurs<Anniversary>('addAnniversaryOnce', { coupleId: coupleId(), ...input }, { canRetry })
    if (typeof anniversary?.id !== 'string' || !anniversary.id) throw new Error('保存结果未确认，请重试')
    return anniversary
  } catch (err) {
    if (err instanceof Error && err.message === '未知 action: addAnniversaryOnce') {
      throw new Error('云端暂不支持保存，请稍后重试')
    }
    throw err
  }
}

export async function updateAnniversary(anniversaryId: string, input: AnniversaryFields | {
  baseline: AnniversaryFields
  changes: Partial<AnniversaryFields>
}): Promise<Anniversary> {
  try {
    const saved = await callOurs<Anniversary>('updateAnniversary', { coupleId: coupleId(), anniversaryId, ...input })
    if (saved?.id !== anniversaryId) throw new Error('保存结果未确认，请刷新列表')
    return saved
  } catch (err) {
    if (err instanceof Error && err.message === '未知 action: updateAnniversary') {
      throw new Error('云端暂不支持编辑纪念日')
    }
    throw err
  }
}

export async function deleteAnniversary(
  anniversaryId: string, expected?: Pick<Anniversary, 'title' | 'date' | 'yearly' | 'remind' | 'version'>,
): Promise<void> {
  await callOurs('deleteAnniversary', { coupleId: coupleId(), anniversaryId, ...(expected && { expected }) })
}
