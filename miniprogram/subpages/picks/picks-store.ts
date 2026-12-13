import { callOurs } from '../../services/cloud-api'
import { listWishes } from '../../services/store'
import { fileExt, uploadOne } from '../../services/media-upload'
import { fallbackUploadCleanup, holdUpload, releaseUploads, retryUploadCleanup } from '../../services/upload-cleanup'
import type { PickCategory, PickItem, PickListResponse, WishListResponse } from '../../services/types'

export type PickFields = Pick<PickItem, 'title' | 'address' | 'latitude' | 'longitude' | 'photoFileId' | 'note'>
export type PickWriteResult = { item: PickItem; version: number }

export function hasPickContent(title: string, address: string, photo: string): boolean {
  return Boolean(title.trim() || address.trim() || photo)
}

export function newPickId(): string {
  return `${Date.now()}_${Math.random().toString(36).slice(2, 14).padEnd(12, '0')}`
}

export function listPicks(coupleId: string): Promise<PickListResponse> {
  return callOurs('listPicks', { coupleId }, { fresh: true })
}

export function addPick(coupleId: string, pickId: string, category: PickCategory, fields: PickFields): Promise<PickWriteResult> {
  return callOurs('addPick', { coupleId, pickId, category, ...fields })
}

export function updatePick(coupleId: string, pickId: string, version: number, fields: PickFields): Promise<PickWriteResult> {
  return callOurs('updatePick', { coupleId, pickId, version, ...fields })
}

export function deletePick(coupleId: string, pickId: string, version: number): Promise<{ ok: boolean; version: number }> {
  return callOurs('deletePick', { coupleId, pickId, version })
}

export function recordPickDraw(coupleId: string, pickId: string): Promise<PickWriteResult> {
  return callOurs('recordPickDraw', { coupleId, pickId })
}

export async function listOpenWishes(): Promise<WishListResponse & { supported?: boolean }> {
  const model = await listWishes({ fresh: true, openOnly: true })
  return { ...model, items: model.items.filter(wish => !wish.fulfilled) }
}

export async function discardPickPhoto(owner: { coupleId: string; openid: string }, fileID: string): Promise<void> {
  try {
    holdUpload(owner, fileID)
    releaseUploads(owner, [fileID], new Set())
  } catch {
    await fallbackUploadCleanup(owner, [fileID])
    return
  }
  await retryUploadCleanup()
}

export async function uploadPickPhoto(coupleId: string, filePath: string, isCurrent: () => boolean): Promise<string> {
  const ext = fileExt(filePath, 'jpg').slice(0, 24)
  // Use the same filename format as moment uploads so the server accepts the intent.
  const cloudPath = `moments/${coupleId}/picks/${newPickId()}.${ext}`
  await callOurs('registerUploadIntent', { coupleId, cloudPath })
  if (!isCurrent()) throw new Error('空间已切换，照片未提交')
  // The intent also reaps abandoned uploads. The server checks live pick references before deletion.
  return uploadOne(filePath, cloudPath)
}
