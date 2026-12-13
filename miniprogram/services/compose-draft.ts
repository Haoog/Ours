import type { MomentEditBaseline, MomentLivePhoto, MomentLocation, MomentMood, MomentTag, MomentVoice } from './types'
import { captureCoupleWriteSession, getVerifiedReadySession, requireSession, type Session } from './session'
import { todayKey } from './date'

import type { WishFulfillDraft } from './moments-list-state'

interface RitualDraftFields {
  mood?: MomentMood
  unlockDate?: string
  capsuleEnabled?: boolean
  wishFulfill?: WishFulfillDraft
}

export interface EditDraftFields extends RitualDraftFields {
  content: string
  tagSelected: MomentTag
  momentDate: string
  locationFull: MomentLocation | null
  editImages?: string[]
  editVideo?: { videos: string[]; videoCover: string }
  editLivePhotos?: MomentLivePhoto[]
  editVoices?: MomentVoice[]
}

export type DraftAttachmentKind = 'photo' | 'live' | 'video' | 'voice'
export type MissingDraftAttachments = Partial<Record<DraftAttachmentKind, number>>

export interface ComposeDraft extends RitualDraftFields {
  requestId: string
  content: string
  tagSelected: MomentTag
  tagExplicit?: boolean
  momentDate: string
  location: string
  locationFull: MomentLocation | null
  images: string[]
  photosForRepair?: string[]
  video: string
  videoCover: string
  videoCoverMissing?: boolean
  livePhotos: { id: string; cover: string; video: string; duration: number }[]
  voice: { path: string; duration: number } | null
  voiceCandidate?: ComposeDraft['voice']
  correctionMediaPending?: boolean
  pendingResult?: boolean
  missingMedia?: boolean
  missingAttachments?: MissingDraftAttachments
  missingUnknownMedia?: boolean
  publishCorrection?: boolean
  publishDeleted?: boolean
  pendingMediaReceipts?: string[]
  trustedUploadReceipts?: string[]
  existingMomentId?: string
  correctionRequestId?: string
  correctionDraftId?: string
  editImages?: EditDraftFields['editImages']
  editVideo?: EditDraftFields['editVideo']
  editLivePhotos?: EditDraftFields['editLivePhotos']
  editVoices?: EditDraftFields['editVoices']
  editVideoIntent?: string
  editBase?: EditDraftFields
  editVersions?: MomentEditBaseline['versions']
}

export type ComposePublishState = Pick<ComposeDraft, 'pendingResult' | 'publishCorrection' | 'publishDeleted' | 'pendingMediaReceipts' | 'trustedUploadReceipts'>

export interface SavedComposeDraft {
  draft: ComposeDraft
  missingMedia: boolean
  temporaryMedia: boolean
  isCurrent(): boolean
  protectPublish(state: ComposePublishState): void
}

type DraftIdentity = Pick<Session, 'coupleId' | 'role' | 'openid'>
export type StoredComposeDraft = ComposeDraft & { ownerOpenid?: string }
export type AccountDraftRecord = StoredComposeDraft | { ownerOpenid: string; requestId: '' }

interface ComposeDraftIndexEntry {
  draftId: string
  requestId: string
  date: string
  preview: string
  attachment: {
    images: number
    livePhotos: number
    video: boolean
    voice: boolean
    missingMedia: boolean
  }
  location: { name: string; address: string } | null
  updatedAt: number
  confirmRequest: string
  publishCorrection?: boolean
  publishDeleted?: boolean
  existingMomentId?: string
}

export class DraftAccountUnverifiedError extends Error {}

export const draftSaveQueues = new Map<string, Promise<unknown>>()
const firstSlotAccounts = new Map<string, string>()
type DraftSummary = NonNullable<ReturnType<typeof availableComposeDraft>>
type CheckedDraft = { snapshot: string; summary: DraftSummary }
type DraftCache = { scope: string; day: string; keys?: string[]; checked: Map<string, CheckedDraft> }
let draftCache: DraftCache | undefined

export function invalidateDraftCache(): void {
  draftCache = undefined
}

export function invalidateComposeDraftCheckCache(): void {
  invalidateDraftCache()
}

function draftScope({ coupleId, role, openid }: DraftIdentity): string {
  return JSON.stringify([coupleId, role, openid])
}

function currentDraftCache(identity: DraftIdentity): DraftCache {
  const scope = draftScope(identity)
  const day = todayKey()
  if (draftCache?.scope !== scope || draftCache.day !== day) draftCache = { scope, day, checked: new Map() }
  return draftCache
}

export function observeComposeDraftSession(session: Session | null | undefined): void {
  if (draftCache && (session?.status !== 'ready' || draftCache.scope !== draftScope(session))) invalidateDraftCache()
  if (session?.status !== 'ready' || !session.coupleId || !session.openid) return
  const scope = JSON.stringify([session.coupleId, session.role])
  // 保留无归属旧稿的兼容入口，当前进程发现同一空间角色换号后先隐藏共享旧稿。
  if (!firstSlotAccounts.has(scope)) firstSlotAccounts.set(scope, session.openid)
}

export function draftSlot(editId: string, session: DraftIdentity = requireSession(), draftId = ''): string {
  const slot = `OURS_DRAFT_V2_${session.coupleId}_${session.role}_${editId || 'new'}`
  if (!editId && draftId) {
    if (!/^[\w.-]+$/.test(draftId)) throw new Error('草稿编号无效')
    return `${accountDraftKey(slot, session.openid)}:draft:${draftId}`
  }
  return slot
}

export function accountDraftKey(slot: string, openid: string): string {
  return `${slot}:account:${encodeURIComponent(openid)}`
}

export function readStoredDraft(key: string): StoredComposeDraft | undefined {
  return wx.getStorageSync(key) as StoredComposeDraft | undefined
}

export function draftOwner(draft: AccountDraftRecord | undefined): string | undefined {
  return typeof draft?.ownerOpenid === 'string' && draft.ownerOpenid ? draft.ownerOpenid : undefined
}

function readSlotDraft(slot: string, openid: string, canReadAnonymous: boolean) {
  const accountKey = accountDraftKey(slot, openid)
  const matchingDraft = (key: string, draft: StoredComposeDraft) => {
    if (!verifiedDraftOwner(openid)) throw new DraftAccountUnverifiedError('请联网确认账号后再恢复草稿')
    return { key, draft }
  }
  const account = openid ? wx.getStorageSync(accountKey) as AccountDraftRecord | undefined : undefined
  if (account && draftOwner(account) === openid) {
    if ('content' in account && account.requestId) return matchingDraft(accountKey, account)
    return { key: accountKey, draft: undefined }
  }
  const first = readStoredDraft(slot)
  const owner = draftOwner(first)
  if (first && owner && owner === openid) return matchingDraft(slot, first)
  if (owner || (first && !canReadAnonymous)) return { key: accountKey, draft: undefined }
  return { key: slot, draft: first }
}

export function draftOperation(editId = '', draftId = '') {
  const identity = requireSession()
  const { coupleId, role, openid } = identity
  observeComposeDraftSession(identity)
  const first = firstSlotAccounts.get(JSON.stringify([coupleId, role]))
  const session = captureCoupleWriteSession?.()
  const slot = draftSlot(editId, identity, draftId)
  const canReadAnonymous = !first || first === openid
  const isCurrent = () => {
    try {
      const current = requireSession()
      return (!session || !!session.getCurrent()) && current.coupleId === coupleId && current.role === role && current.openid === openid
    } catch { return false }
  }
  const read = () => {
    if (!draftId || editId) return readSlotDraft(slot, openid, canReadAnonymous)
    if (!verifiedDraftOwner(openid)) throw new DraftAccountUnverifiedError('请联网确认账号后再恢复草稿')
    const draft = readStoredDraft(slot)
    return { key: slot, draft: draftOwner(draft) === openid ? draft : undefined }
  }
  return { identity, slot, openid, isCurrent, read }
}

// 离线仍可保存，只有校准后的会话能为新稿写入账号归属。
export function verifiedDraftOwner(openid: string): string | undefined {
  return openid && getVerifiedReadySession?.()?.openid === openid ? openid : undefined
}

export function composeDraftFolder(requestId: string): string {
  if (!/^[\w.-]+$/.test(requestId)) throw new Error('草稿编号无效')
  return `${wx.env.USER_DATA_PATH}/ours-draft-${requestId}`
}

export function composeDraftMediaPaths(draft: ComposeDraft): string[] {
  return [
    ...(draft.images || []), draft.video, draft.videoCover,
    ...(draft.livePhotos || []).flatMap(item => [item.cover, item.video]), draft.voice?.path || '', draft.voiceCandidate?.path || '',
  ]
}

export function draftFileExists(fs: WechatMiniprogram.FileSystemManager, file: string): boolean {
  if (!file) return false
  if (file.startsWith('cloud://')) return true
  try { fs.accessSync(file); return true } catch { return false }
}

export function isVideoCoverPartOfPendingPublish(draft: ComposeDraft): boolean {
  return !!draft.videoCover && !!(draft.pendingResult || draft.publishCorrection)
}

function additionalDraftPrefix(identity: DraftIdentity) {
  return `${accountDraftKey(draftSlot('', identity), identity.openid)}:draft:`
}

function additionalDraftIndexKey(identity: DraftIdentity): string {
  return `OURS_DRAFT_INDEX_V1_${identity.coupleId}_${identity.role}_${encodeURIComponent(identity.openid)}`
}

function buildIndexLocation(draft: ComposeDraft): ComposeDraftIndexEntry['location'] {
  const clean = (value: unknown) => typeof value === 'string' ? value.trim().replace(/\s+/g, ' ') : ''
  const name = clean(draft.locationFull?.name) || clean(draft.location)
  const address = clean(draft.locationFull?.address)
  return name || address ? { name: name || address, address: name && address !== name ? address : '' } : null
}

function buildIndexPreview(content: string): string {
  const normalized = (content || '').trim().replace(/\s+/g, ' ')
  const chars = Array.from(normalized)
  return chars.length > 80 ? chars.slice(0, 80).join('') : normalized
}

function hasMissingDraftFlag(draft: ComposeDraft, missingMedia?: boolean): boolean {
  if (missingMedia !== undefined) return missingMedia
  return !!(draft.missingMedia || draft.missingUnknownMedia ||
    (draft.missingAttachments && Object.values(draft.missingAttachments).some(count => (count || 0) > 0)))
}

function toAdditionalDraftIndexEntry(draftId: string, draft: ComposeDraft, missingMedia?: boolean): ComposeDraftIndexEntry {
  return {
    draftId,
    requestId: draft.requestId,
    date: draft.momentDate,
    preview: buildIndexPreview(draft.content),
    attachment: {
      images: draft.images?.length || 0,
      livePhotos: draft.livePhotos?.length || 0,
      video: !!draft.video,
      voice: !!(draft.voice || draft.voiceCandidate),
      missingMedia: hasMissingDraftFlag(draft, missingMedia),
    },
    location: buildIndexLocation(draft),
    updatedAt: Date.now(),
    confirmRequest: draft.pendingResult ? draft.requestId : '',
    ...(draft.publishCorrection ? { publishCorrection: true } : {}),
    ...(draft.publishDeleted ? { publishDeleted: true } : {}),
    ...(draft.existingMomentId ? { existingMomentId: draft.existingMomentId } : {}),
  }
}

function isValidIndexEntry(entry: unknown): entry is ComposeDraftIndexEntry {
  if (!entry || typeof entry !== 'object') return false
  const e = entry as ComposeDraftIndexEntry
  const validLocation = e.location === null || (typeof e.location === 'object' &&
    typeof e.location.name === 'string' && typeof e.location.address === 'string')
  return typeof e.draftId === 'string' && /^[\w.-]+$/.test(e.draftId) &&
    typeof e.requestId === 'string' && !!e.requestId &&
    typeof e.date === 'string' && typeof e.preview === 'string' &&
    typeof e.updatedAt === 'number' && Number.isFinite(e.updatedAt) &&
    typeof e.confirmRequest === 'string' && validLocation &&
    !!e.attachment && Number.isInteger(e.attachment.images) && e.attachment.images >= 0 &&
    Number.isInteger(e.attachment.livePhotos) && e.attachment.livePhotos >= 0 &&
    typeof e.attachment.video === 'boolean' && typeof e.attachment.voice === 'boolean' &&
    typeof e.attachment.missingMedia === 'boolean'
}

function readAdditionalDraftIndex(identity: DraftIdentity): ComposeDraftIndexEntry[] | null {
  try {
    const raw = wx.getStorageSync(additionalDraftIndexKey(identity)) as { v?: unknown; entries?: unknown } | undefined
    if (!raw || raw.v !== 1 || !Array.isArray(raw.entries) || !raw.entries.every(isValidIndexEntry)) return null
    return raw.entries
  } catch { return null }
}

function writeAdditionalDraftIndex(identity: DraftIdentity, entries: ComposeDraftIndexEntry[]): void {
  try {
    wx.setStorageSync(additionalDraftIndexKey(identity), { v: 1, entries })
  } catch { /* 索引写失败不影响主草稿存储 */ }
}

export function upsertAdditionalDraftIndex(identity: DraftIdentity, draftId: string, draft: ComposeDraft, missingMedia?: boolean): void {
  if (!draftId || !/^[\w.-]+$/.test(draftId) || !draft.requestId) return
  const entries = readAdditionalDraftIndex(identity)
  if (!entries) return
  const nextEntry = toAdditionalDraftIndexEntry(draftId, draft, missingMedia)
  const index = entries.findIndex(item => item.draftId === draftId)
  if (index >= 0) entries[index] = nextEntry
  else entries.push(nextEntry)
  writeAdditionalDraftIndex(identity, entries)
}

export function removeAdditionalDraftIndex(identity: DraftIdentity, draftId: string): void {
  if (!draftId) return
  const entries = readAdditionalDraftIndex(identity)
  if (!entries) return
  const next = entries.filter(item => item.draftId !== draftId)
  if (next.length !== entries.length) writeAdditionalDraftIndex(identity, next)
}

function summaryFromIndexEntry(entry: ComposeDraftIndexEntry): DraftSummary {
  return {
    requestId: entry.requestId,
    content: entry.preview,
    tagSelected: '',
    momentDate: entry.date,
    location: entry.location?.name || '',
    locationFull: entry.location ? { name: entry.location.name, address: entry.location.address, latitude: 0, longitude: 0 } : null,
    images: Array.from({ length: entry.attachment.images }, () => ''),
    video: entry.attachment.video ? '1' : '',
    videoCover: '',
    livePhotos: Array.from({ length: entry.attachment.livePhotos }, () => ({ id: '', cover: '', video: '', duration: 0 })),
    voice: entry.attachment.voice ? { path: '1', duration: 0 } : null,
    missingMedia: entry.attachment.missingMedia,
    temporaryMedia: false,
    ...(entry.confirmRequest ? { pendingResult: true } : {}),
    ...(entry.publishCorrection ? { publishCorrection: true } : {}),
    ...(entry.publishDeleted ? { publishDeleted: true } : {}),
    ...(entry.existingMomentId ? { existingMomentId: entry.existingMomentId } : {}),
  }
}

export function isComposeDraftSavePending(editId = ''): boolean {
  const identity = requireSession()
  return draftSaveQueues.has(draftSlot(editId, identity)) || (!editId &&
    [...draftSaveQueues.keys()].some(key => key.startsWith(additionalDraftPrefix(identity))))
}

export async function waitForAdditionalComposeDraftSaves(): Promise<void> {
  const operation = draftOperation()
  const prefix = `${accountDraftKey(operation.slot, operation.openid)}:draft:`
  while (operation.isCurrent()) {
    const pending = [...draftSaveQueues].filter(([key]) => key.startsWith(prefix)).map(([, save]) => save)
    if (!pending.length) return
    await Promise.allSettled(pending)
  }
}

export async function waitForComposeDraftSave(editId = '', draftId = ''): Promise<void> {
  const { slot, isCurrent } = draftOperation(editId, draftId)
  let pending = draftSaveQueues.get(slot)
  while (pending && isCurrent()) {
    try { await pending } catch { /* read the last successfully saved draft */ }
    pending = draftSaveQueues.get(slot)
  }
}

function checkedDraft(cache: DraftCache, key: string, stored: StoredComposeDraft, snapshot: string): DraftSummary {
  const cached = cache.checked.get(key)
  if (cached?.snapshot === snapshot) return cached.summary
  const fs = wx.getFileSystemManager()
  const summary = availableComposeDraft(stored, undefined, undefined, file => draftFileExists(fs, file))!
  // Clients without async probes must keep detecting expired files on each read.
  if (!summary.temporaryMedia && typeof fs.access === 'function') cache.checked.set(key, { snapshot, summary })
  return summary
}

function sortAdditionalDrafts<T extends { draftId: string; draft: { momentDate: string } }>(rows: T[]): T[] {
  return rows.sort((a, b) => b.draft.momentDate.localeCompare(a.draft.momentDate) || b.draftId.localeCompare(a.draftId))
}

export function listAdditionalComposeDrafts(deferMedia = false) {
  const identity = requireSession()
  if (!verifiedDraftOwner(identity.openid)) return []
  const cache = currentDraftCache(identity)
  const prefix = additionalDraftPrefix(identity)

  if (deferMedia) {
    const indexed = readAdditionalDraftIndex(identity)
    if (indexed) {
      return sortAdditionalDrafts(indexed.map(entry => {
        const key = `${prefix}${entry.draftId}`
        const fallback = summaryFromIndexEntry(entry)
        return {
          draftId: entry.draftId,
          draft: fallback,
          check: () => {
            const stored = readStoredDraft(key)
            if (!stored?.requestId || draftOwner(stored) !== identity.openid) {
              cache.checked.delete(key)
              removeAdditionalDraftIndex(identity, entry.draftId)
              return fallback
            }
            return checkedDraft(cache, key, stored, JSON.stringify(stored))
          },
          checkAsync: async () => {
            const stored = readStoredDraft(key)
            if (!stored?.requestId || draftOwner(stored) !== identity.openid) {
              cache.checked.delete(key)
              removeAdditionalDraftIndex(identity, entry.draftId)
              return null
            }
            const snapshot = JSON.stringify(stored)
            const cached = cache.checked.get(key)
            if (cached?.snapshot === snapshot) return cached.summary
            const fs = wx.getFileSystemManager()
            const summary = await checkAdditionalDraftMedia(stored, fs)
            if (summary && !summary.temporaryMedia && typeof fs.access === 'function') cache.checked.set(key, { snapshot, summary })
            return summary
          },
        }
      }))
    }
  }

  let keys = cache.keys
  if (!keys) {
    const info = wx.getStorageInfoSync?.()
    keys = Array.isArray(info?.keys)
      ? info.keys.filter(key => key.startsWith(prefix) && /^[\w.-]+$/.test(key.slice(prefix.length)))
      : []
    if (Array.isArray(info?.keys)) cache.keys = keys
  }
  const rebuilt: ComposeDraftIndexEntry[] = []
  let shouldRebuildIndex = !readAdditionalDraftIndex(identity)
  const rows = keys.flatMap(key => {
    // Re-read known keys so external deletion or replacement cannot leave stale cards.
    const stored = readStoredDraft(key)
    if (!stored?.requestId || draftOwner(stored) !== identity.openid) {
      cache.checked.delete(key)
      if (!stored) cache.keys = undefined
      return []
    }
    const draftId = key.slice(prefix.length)
    const snapshot = JSON.stringify(stored)
    const cached = cache.checked.get(key)
    const draft = deferMedia
      ? (cached?.snapshot === snapshot ? cached.summary : availableComposeDraft(stored, undefined, undefined, Boolean)!)
      : checkedDraft(cache, key, stored, snapshot)
    if (shouldRebuildIndex) rebuilt.push(toAdditionalDraftIndexEntry(draftId, stored, draft.missingMedia))
    return [{ draftId, draft,
      check: () => checkedDraft(cache, key, stored, snapshot),
      checkAsync: async () => {
        const fs = wx.getFileSystemManager()
        const summary = await checkAdditionalDraftMedia(stored, fs)
        if (summary && !summary.temporaryMedia && typeof fs.access === 'function') cache.checked.set(key, { snapshot, summary })
        return summary
      } }]
  })
  if (shouldRebuildIndex && cache.keys) writeAdditionalDraftIndex(identity, rebuilt)
  return sortAdditionalDrafts(rows)
}

async function checkAdditionalDraftMedia(draft: StoredComposeDraft, fs: WechatMiniprogram.FileSystemManager) {
  const files = [...new Set([...composeDraftMediaPaths(draft), ...(draft.editImages ?? [])])]
    .filter(file => file && !file.startsWith('cloud://'))
  const available = new Set<string>()
  await Promise.all(files.map(path => new Promise<void>(resolve => {
    if (typeof fs.access !== 'function') {
      if (draftFileExists(fs, path)) available.add(path)
      resolve()
      return
    }
    fs.access({ path, success: () => { available.add(path); resolve() }, fail: () => resolve() })
  })))
  return availableComposeDraft(draft, undefined, undefined, file => !!file && (file.startsWith('cloud://') || available.has(file)))
}

type ConfirmDraftVideo = (requestId: string, source: NonNullable<ComposeDraft['editVideo']>, intent?: string) => ComposeDraft['editVideo']
type ConfirmDraftImages = (requestId: string, source: string[]) => string[] | undefined

export function readComposeDraft(
  editId = '', confirmVideo?: ConfirmDraftVideo, draftId = '', confirmImages?: ConfirmDraftImages,
) {
  return availableComposeDraft(draftOperation(editId, draftId).read().draft, confirmVideo, confirmImages)
}

export function readHomeComposeDraft() {
  const identity = requireSession()
  const operation = draftOperation()
  const { key, draft } = operation.read()
  const cache = currentDraftCache(identity)
  if (!draft?.requestId) cache.checked.delete(key)
  // The compatibility fallback can return an ownerless record. A verified session
  // alone does not make that record safe to preview on the homepage.
  return {
    draft: draft?.requestId ? checkedDraft(cache, key, draft, JSON.stringify(draft)) : null,
    owned: !!operation.openid && draftOwner(draft) === operation.openid,
  }
}

function availableComposeDraft(
  draft: StoredComposeDraft | undefined, confirmVideo?: ConfirmDraftVideo, confirmImages?: ConfirmDraftImages,
  probe?: (file: string) => boolean,
): (ComposeDraft & { missingMedia: boolean; temporaryMedia: boolean }) | null {
  if (!draft?.requestId) return null
  if (confirmImages && draft.editImages?.some(file => !file.startsWith('cloud://'))) {
    const images = confirmImages(draft.requestId, draft.editImages)
    if (images) draft = { ...draft, images, editImages: images }
  }
  if (confirmVideo && draft.editVideo?.videos.some(file => !file.startsWith('cloud://'))) {
    const confirmed = confirmVideo(draft.requestId, draft.editVideo, draft.editVideoIntent)
    if (confirmed) draft = { ...draft, editVideo: confirmed, video: confirmed.videos[0] || '',
      videoCover: confirmed.videoCover, videoCoverMissing: false }
  }
  const fs = probe ? undefined : wx.getFileSystemManager()
  const exists = probe ?? ((file: string) => draftFileExists(fs!, file))
  const images = (draft.images || []).filter(exists)
  const video = exists(draft.video) ? draft.video : ''
  const videoCover = video && exists(draft.videoCover) ? draft.videoCover : ''
  const livePhotos = (draft.livePhotos || []).filter(item => exists(item.cover) && exists(item.video))
  const voice = draft.voice && exists(draft.voice.path) ? draft.voice : null
  const missingAttachments = { ...draft.missingAttachments }
  const expired: Record<DraftAttachmentKind, number> = {
    photo: (draft.images || []).length - images.length,
    live: (draft.livePhotos || []).length - livePhotos.length,
    video: Number((!video && !!draft.video) || (!videoCover && isVideoCoverPartOfPendingPublish(draft))),
    voice: Number((!voice && !!draft.voice) || (!!draft.voiceCandidate && !exists(draft.voiceCandidate.path))),
  }
  for (const kind of Object.keys(expired) as DraftAttachmentKind[]) {
    if (expired[kind]) missingAttachments[kind] = (missingAttachments[kind] || 0) + expired[kind]
  }
  const hasMissingAttachments = Object.values(missingAttachments).some(count => count > 0)
  // The old boolean can outlive the original file paths. Keep that unknown
  // portion until the user explicitly skips it.
  const missingUnknownMedia = !!(draft.missingUnknownMedia || (draft.missingMedia && !draft.missingAttachments))
  const missingMedia = hasMissingAttachments || missingUnknownMedia
  const videoCoverMissing = !!video && !videoCover && !isVideoCoverPartOfPendingPublish(draft) &&
    (!!draft.videoCover || !!draft.videoCoverMissing)
  const voiceCandidate = draft.voiceCandidate && exists(draft.voiceCandidate.path) ? draft.voiceCandidate : null
  const available = { ...draft, images, video, videoCover, videoCoverMissing, livePhotos, voice, voiceCandidate }
  const photosForRepair = missingAttachments.photo ? draft.photosForRepair?.filter(file => images.includes(file)) : undefined
  if (photosForRepair?.length) available.photosForRepair = photosForRepair
  else delete available.photosForRepair
  if (hasMissingAttachments) available.missingAttachments = missingAttachments
  if (missingUnknownMedia) available.missingUnknownMedia = true
  if (draft.editImages) available.editImages = draft.editImages.filter(file => draft.editBase?.editImages?.includes(file) || exists(file))
  if (draft.editVideo && (draft.video !== video || draft.videoCover !== videoCover)) {
    available.editVideo = draft.video && !video ? draft.editBase?.editVideo : { ...draft.editVideo, videoCover }
  }
  const directory = /^[\w.-]+$/.test(draft.requestId) ? composeDraftFolder(draft.requestId) : ''
  const temporaryMedia = composeDraftMediaPaths(available).some(file =>
    file && !file.startsWith('cloud://') && !(directory && file.startsWith(directory + '/')))
  const { ownerOpenid, ...fields } = available
  return { ...fields, missingMedia, temporaryMedia }
}
