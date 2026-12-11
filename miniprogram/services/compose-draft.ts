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
type StoredComposeDraft = ComposeDraft & { ownerOpenid?: string }
type AccountDraftRecord = StoredComposeDraft | { ownerOpenid: string; requestId: '' }

export class DraftAccountUnverifiedError extends Error {}

const copied = new Map<string, Map<string, string>>()
const saveQueues = new Map<string, Promise<unknown>>()
const queuedMedia = new Map<string, Set<string[]>>()
// Register newer snapshots when queued, before their media copies finish.
const publishDraftRevisions = new Map<string, object>()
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

export function newPublishId(): string {
  return `${Date.now()}_${Math.random().toString(36).slice(2, 12)}`
}

function draftSlot(editId: string, session: DraftIdentity = requireSession(), draftId = ''): string {
  const slot = `OURS_DRAFT_V2_${session.coupleId}_${session.role}_${editId || 'new'}`
  if (!editId && draftId) {
    if (!/^[\w.-]+$/.test(draftId)) throw new Error('草稿编号无效')
    return `${accountDraftKey(slot, session.openid)}:draft:${draftId}`
  }
  return slot
}

function accountDraftKey(slot: string, openid: string): string {
  return `${slot}:account:${encodeURIComponent(openid)}`
}

function readStoredDraft(key: string): StoredComposeDraft | undefined {
  return wx.getStorageSync(key) as StoredComposeDraft | undefined
}

function draftOwner(draft: AccountDraftRecord | undefined): string | undefined {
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

function draftOperation(editId = '', draftId = '') {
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
  return { slot, openid, isCurrent, read }
}

// 离线仍可保存，只有校准后的会话能为新稿写入账号归属。
function verifiedDraftOwner(openid: string): string | undefined {
  return openid && getVerifiedReadySession?.()?.openid === openid ? openid : undefined
}

function folder(requestId: string): string {
  if (!/^[\w.-]+$/.test(requestId)) throw new Error('草稿编号无效')
  return `${wx.env.USER_DATA_PATH}/ours-draft-${requestId}`
}

function mediaPaths(draft: ComposeDraft): string[] {
  return [
    ...(draft.images || []), draft.video, draft.videoCover,
    ...(draft.livePhotos || []).flatMap(item => [item.cover, item.video]), draft.voice?.path || '', draft.voiceCandidate?.path || '',
  ]
}

function removeCopy(fs: WechatMiniprogram.FileSystemManager, file: string): void {
  try { fs.unlinkSync(file) } catch { /* next successful save can retry */ }
}

function pruneCopies(fs: WechatMiniprogram.FileSystemManager, directory: string, retained: Set<string>): void {
  let names: string[]
  try { names = fs.readdirSync(directory) } catch { return }
  for (const name of names) {
    if (!name || name === '.' || name === '..' || /[/\\]/.test(name)) continue
    const file = `${directory}/${name}`
    if (!retained.has(file)) removeCopy(fs, file)
  }
}

function fileExists(fs: WechatMiniprogram.FileSystemManager, file: string): boolean {
  if (!file) return false
  if (file.startsWith('cloud://')) return true
  try { fs.accessSync(file); return true } catch { return false }
}

export function recoverComposeDraftPhoto(requestId: string, source: string, fs: WechatMiniprogram.FileSystemManager): string {
  if (!/^[\w.-]+$/.test(requestId)) return source
  const copy = copied.get(folder(requestId))?.get(source)
  return copy && !fileExists(fs, source) && fileExists(fs, copy) ? copy : source
}

export function hasUnavailableComposeDraftMedia(draft: ComposeDraft): boolean {
  const fs = wx.getFileSystemManager()
  return mediaPaths(draft).some(file => !!file && !fileExists(fs, file))
}

function isVideoCoverPartOfPendingPublish(draft: ComposeDraft): boolean {
  return !!draft.videoCover && !!(draft.pendingResult || draft.publishCorrection)
}

export async function saveComposeDraft(
  snapshot: ComposeDraft, editId = '', onlyIfCurrent = false, replaceRequest = false,
  { canCommit, confirmVoiceCandidate = false, skipUnchangedWrite = false, restoredDraft = false, draftId = '' }:
    { canCommit?: () => boolean; confirmVoiceCandidate?: boolean; skipUnchangedWrite?: boolean; restoredDraft?: boolean; draftId?: string } = {},
): Promise<SavedComposeDraft | undefined> {
  const { slot, openid, read, isCurrent } = draftOperation(editId, draftId)
  const revisionKey = accountDraftKey(slot, openid)
  const revision = {}
  if (!editId) publishDraftRevisions.set(revisionKey, revision)
  const isLatest = () => !!editId || publishDraftRevisions.get(revisionKey) === revision
  const isSuperseded = () => onlyIfCurrent && !isLatest()
  const verifiedOwner = verifiedDraftOwner(openid)
  const directory = folder(snapshot.requestId)
  const files = mediaPaths(snapshot)
  const queued = queuedMedia.get(directory) || new Set<string[]>()
  queuedMedia.set(directory, queued)
  queued.add(files)

  const checkIdentity = () => {
    if (!isCurrent()) throw new Error('空间或账号已切换，草稿未保存')
  }
  const save = async () => {
    if (isSuperseded()) return
    checkIdentity()
    const fs = wx.getFileSystemManager()
    const cache = copied.get(directory) || new Map<string, string>()
    const created = new Map<string, string>()
    const hasVerifiedCopy = (file: string) => fileExists(fs, cache.get(file) || '')
    const copy = async (file: string) => {
      if (!file || file.startsWith('cloud://') || file.startsWith(directory + '/') || hasVerifiedCopy(file)) return
      try { fs.mkdirSync(directory, true) } catch { /* copy will report any storage error */ }
      const ext = file.match(/\.[a-zA-Z0-9]+$/)?.[0] || '.bin'
      const target = `${directory}/${newPublishId()}${ext}`
      try {
        await new Promise<void>((resolve, reject) => fs.copyFile({
          srcPath: file, destPath: target, success: () => resolve(), fail: reject,
        }))
        if (fileExists(fs, target)) {
          created.set(file, target)
          return
        }
      } catch { /* preserve the original path and check whether it is still available */ }
      removeCopy(fs, target)
    }
    const persist = (file: string) => created.get(file) || (hasVerifiedCopy(file) ? cache.get(file)! : file)
    let draft: StoredComposeDraft
    let key: string
    let missingMedia: boolean
    let temporaryMedia: boolean
    try {
      await Promise.all(Array.from(new Set(files), copy))
      if (isSuperseded()) {
        for (const target of created.values()) removeCopy(fs, target)
        return
      }
      draft = {
        ...snapshot,
        images: snapshot.images.map(persist),
        ...(snapshot.photosForRepair?.length && { photosForRepair: snapshot.photosForRepair.map(persist) }),
        ...(snapshot.editImages ? { editImages: snapshot.editImages.map(file => snapshot.editBase?.editImages?.includes(file) ? file : persist(file)) } : {}),
        video: persist(snapshot.video),
        videoCover: persist(snapshot.videoCover),
        livePhotos: snapshot.livePhotos.map(item => ({ ...item, cover: persist(item.cover), video: persist(item.video) })),
        ...(snapshot.editVideo ? { editVideo: {
          videos: snapshot.editVideo.videos.map(persist), videoCover: persist(snapshot.editVideo.videoCover),
        } } : {}),
        voice: snapshot.voice ? { ...snapshot.voice, path: persist(snapshot.voice.path) } : null,
        ...(snapshot.voiceCandidate ? { voiceCandidate: { ...snapshot.voiceCandidate, path: persist(snapshot.voiceCandidate.path) } } : {}),
      }
      if (draft.videoCover && !isVideoCoverPartOfPendingPublish(draft) && !fileExists(fs, draft.videoCover)) {
        draft.videoCover = fileExists(fs, snapshot.videoCover) ? snapshot.videoCover : ''
        if (!draft.videoCover && fileExists(fs, draft.video)) draft.videoCoverMissing = true
      }
      if (draft.editVideo && draft.editVideo.videoCover !== draft.videoCover) draft.editVideo.videoCover = draft.videoCover
      if (draft.videoCover) delete draft.videoCoverMissing
      // 替换录音与草稿写入使用同一份已核对的附件，复制失败时仍保留原录音。
      if (confirmVoiceCandidate && draft.voiceCandidate && fileExists(fs, draft.voiceCandidate.path)) {
        draft.voice = draft.voiceCandidate
        delete draft.voiceCandidate
        if (draft.missingAttachments?.voice) {
          const remaining = { ...draft.missingAttachments }
          const count = remaining.voice || 0
          if (count > 1) remaining.voice = count - 1
          else delete remaining.voice
          if (Object.keys(remaining).length) draft.missingAttachments = remaining
          else {
            delete draft.missingAttachments
            if (!draft.missingUnknownMedia) delete draft.missingMedia
          }
        }
      }
      const attachments = mediaPaths(draft)
      missingMedia = !!draft.missingMedia || attachments.some(file => !!file && !fileExists(fs, file))
      temporaryMedia = attachments.some(file => !!file && !file.startsWith('cloud://') &&
        !file.startsWith(directory + '/') && fileExists(fs, file))
      checkIdentity()
      const { key: targetKey, draft: stored } = read()
      key = targetKey
      const replacedId = replaceRequest ? stored?.requestId : undefined
      // 已恢复的草稿若已被移除或替换，旧表单不能重写当前稿件。
      if (restoredDraft && stored?.requestId !== draft.requestId) throw new Error('草稿已变化，请重新打开记录页')
      // 旧稿沿用原请求编号时，恢复、编辑和重试都保留其归属状态。
      const owner = stored?.requestId === draft.requestId ? draftOwner(stored) : verifiedOwner
      if (owner) draft.ownerOpenid = owner
      else delete draft.ownerOpenid
      if ((key !== slot || (!editId && draftId)) && !owner) throw new Error('请联网确认账号后再保存草稿')
      // 复制附件可能跨过页面转场或会话切换，替换前再检查确认归属。
      if (canCommit && !canCommit()) {
        for (const target of created.values()) removeCopy(fs, target)
        return
      }
      const alreadyStored = skipUnchangedWrite && !replaceRequest && !confirmVoiceCandidate && !missingMedia && !temporaryMedia &&
        !draft.videoCoverMissing && !created.size && JSON.stringify(stored) === JSON.stringify(draft)
      if (!alreadyStored) {
        wx.setStorageSync(key, draft)
        invalidateDraftCache()
      }
      if (replacedId && replacedId !== draft.requestId && /^[\w.-]+$/.test(replacedId)) {
        const replacedDirectory = folder(replacedId)
        try {
          const written = wx.getStorageSync(key) as ComposeDraft | undefined
          const referencesOldDirectory = (paths: string[]) => paths.some(file => file.startsWith(replacedDirectory + '/'))
          const queuedReference = [...queuedMedia.values()].some(batch => [...batch].some(paths => paths !== files && referencesOldDirectory(paths)))
          if (written?.requestId === draft.requestId && !queuedMedia.has(replacedDirectory) && !queuedReference &&
              !referencesOldDirectory(mediaPaths(written))) {
            fs.rmdirSync(replacedDirectory, true)
            copied.delete(replacedDirectory)
          }
        } catch { /* 保存成功，无法核实或清理时保留旧媒体 */ }
      }
    } catch (error) {
      for (const target of created.values()) removeCopy(fs, target)
      throw error
    }

    for (const [source, target] of created) cache.set(source, target)
    const retained = new Set(mediaPaths(draft))
    for (const pendingFiles of queued) {
      if (pendingFiles === files) continue
      for (const file of pendingFiles) retained.add(persist(file))
    }
    pruneCopies(fs, directory, retained)
    for (const [source, target] of cache) if (!retained.has(target)) cache.delete(source)
    if (cache.size) copied.set(directory, cache)
    else copied.delete(directory)
    const ownsSave = () => isCurrent() && isLatest()
    const { ownerOpenid, ...fields } = draft
    return { draft: fields, missingMedia, temporaryMedia, isCurrent: ownsSave, protectPublish(state: ComposePublishState) {
      if (!ownsSave()) throw new Error('发布草稿已变化，请重新打开发布页')
      const current = readStoredDraft(key)
      if (!current || current.requestId !== draft.requestId || draftOwner(current) !== draftOwner(draft)) {
        throw new Error('发布草稿已变化，请重新打开发布页')
      }
      wx.setStorageSync(key, { ...current, ...state })
      invalidateDraftCache()
    } }
  }

  const previous = saveQueues.get(slot)
  const pending = (previous ? previous.then(save, save) : save()).finally(() => {
    queued.delete(files)
    if (!queued.size) queuedMedia.delete(directory)
    if (saveQueues.get(slot) === pending) saveQueues.delete(slot)
  })
  saveQueues.set(slot, pending)
  return pending
}

export function protectComposePublishRequest(
  saved: SavedComposeDraft,
  state: ComposePublishState,
): void {
  saved.protectPublish(state)
}

export function captureLateComposeVoice(requestId: string, draftId = '') {
  const operation = draftOperation('', draftId)
  const revisionKey = accountDraftKey(operation.slot, operation.openid)
  const revision = publishDraftRevisions.get(revisionKey)
  const pending = saveQueues.get(operation.slot)
  return async (voice: NonNullable<ComposeDraft['voice']>, isCurrent: () => boolean): Promise<SavedComposeDraft | undefined> => {
    try { await pending } catch { return }
    const canCommit = () => operation.isCurrent() && isCurrent()
    if (!canCommit() || publishDraftRevisions.get(revisionKey) !== revision) return
    const { draft: stored } = operation.read()
    if (stored?.requestId !== requestId || stored.pendingResult) return
    return saveComposeDraft({ ...stored, voiceCandidate: voice,
      ...(!stored.voice && { pendingMediaReceipts: [], trustedUploadReceipts: [] }) }, '', true, false,
      { canCommit, restoredDraft: true, draftId, confirmVoiceCandidate: !stored.voice })
  }
}

function additionalDraftPrefix(identity: DraftIdentity) {
  return `${accountDraftKey(draftSlot('', identity), identity.openid)}:draft:`
}

export function isComposeDraftSavePending(editId = ''): boolean {
  const identity = requireSession()
  return saveQueues.has(draftSlot(editId, identity)) || (!editId &&
    [...saveQueues.keys()].some(key => key.startsWith(additionalDraftPrefix(identity))))
}

export async function waitForAdditionalComposeDraftSaves(): Promise<void> {
  const operation = draftOperation()
  const prefix = `${accountDraftKey(operation.slot, operation.openid)}:draft:`
  while (operation.isCurrent()) {
    const pending = [...saveQueues].filter(([key]) => key.startsWith(prefix)).map(([, save]) => save)
    if (!pending.length) return
    await Promise.allSettled(pending)
  }
}

export async function waitForComposeDraftSave(editId = '', draftId = ''): Promise<void> {
  const { slot, isCurrent } = draftOperation(editId, draftId)
  let pending = saveQueues.get(slot)
  while (pending && isCurrent()) {
    try { await pending } catch { /* read the last successfully saved draft */ }
    pending = saveQueues.get(slot)
  }
}

const legacyDraftKey = 'OURS_COMPOSE_DRAFT'

export function hasLegacyComposeDraft(): boolean {
  const legacy = wx.getStorageSync(legacyDraftKey)
  return typeof legacy?.content === 'string' && !!legacy.content
}

export function importLegacyComposeDraft(): ReturnType<typeof readComposeDraft> {
  const operation = draftOperation()
  const legacy = wx.getStorageSync(legacyDraftKey)
  const { key, draft: stored } = operation.read()
  const owner = verifiedDraftOwner(operation.openid)
  if (typeof legacy?.content !== 'string' || !legacy.content || stored || saveQueues.has(operation.slot) ||
      (key !== operation.slot && !owner)) return null
  const draft: StoredComposeDraft = {
    ...(owner ? { ownerOpenid: owner } : {}),
    requestId: newPublishId(), content: legacy.content, tagSelected: legacy.tag || 'daily',
    momentDate: todayKey(), location: '', locationFull: null,
    images: [], video: '', videoCover: '', livePhotos: [], voice: null,
  }
  wx.setStorageSync(key, draft)
  invalidateDraftCache()
  const written = readComposeDraft()
  if (written?.requestId !== draft.requestId) throw new Error('旧稿导入未确认')
  try { wx.removeStorageSync(legacyDraftKey) } catch { /* 已保存在当前空间 */ }
  return written
}

function checkedDraft(cache: DraftCache, key: string, stored: StoredComposeDraft, snapshot: string): DraftSummary {
  const cached = cache.checked.get(key)
  if (cached?.snapshot === snapshot) return cached.summary
  const fs = wx.getFileSystemManager()
  const summary = availableComposeDraft(stored, undefined, undefined, file => fileExists(fs, file))!
  // Clients without async probes must keep detecting expired files on each read.
  if (!summary.temporaryMedia && typeof fs.access === 'function') cache.checked.set(key, { snapshot, summary })
  return summary
}

export function listAdditionalComposeDrafts(deferMedia = false) {
  const identity = requireSession()
  if (!verifiedDraftOwner(identity.openid)) return []
  const cache = currentDraftCache(identity)
  const prefix = additionalDraftPrefix(identity)
  let keys = cache.keys
  if (!keys) {
    const info = wx.getStorageInfoSync?.()
    keys = Array.isArray(info?.keys)
      ? info.keys.filter(key => key.startsWith(prefix) && /^[\w.-]+$/.test(key.slice(prefix.length)))
      : []
    if (Array.isArray(info?.keys)) cache.keys = keys
  }
  return keys.flatMap(key => {
    // Re-read known keys so external deletion or replacement cannot leave stale cards.
    const stored = readStoredDraft(key)
    if (!stored?.requestId || draftOwner(stored) !== identity.openid) {
      cache.checked.delete(key)
      if (!stored) cache.keys = undefined
      return []
    }
    const snapshot = JSON.stringify(stored)
    const cached = cache.checked.get(key)
    const draft = deferMedia
      ? (cached?.snapshot === snapshot ? cached.summary : availableComposeDraft(stored, undefined, undefined, Boolean)!)
      : checkedDraft(cache, key, stored, snapshot)
    return [{ draftId: key.slice(prefix.length), draft,
      check: () => checkedDraft(cache, key, stored, snapshot),
      checkAsync: async () => {
        const fs = wx.getFileSystemManager()
        const summary = await checkAdditionalDraftMedia(stored, fs)
        if (summary && !summary.temporaryMedia && typeof fs.access === 'function') cache.checked.set(key, { snapshot, summary })
        return summary
      } }]
  }).sort((a, b) => b.draft.momentDate.localeCompare(a.draft.momentDate) || b.draftId.localeCompare(a.draftId))
}

async function checkAdditionalDraftMedia(draft: StoredComposeDraft, fs: WechatMiniprogram.FileSystemManager) {
  const files = [...new Set([...mediaPaths(draft), ...(draft.editImages ?? [])])]
    .filter(file => file && !file.startsWith('cloud://'))
  const available = new Set<string>()
  await Promise.all(files.map(path => new Promise<void>(resolve => {
    if (typeof fs.access !== 'function') {
      if (fileExists(fs, path)) available.add(path)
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
  const exists = probe ?? ((file: string) => fileExists(fs!, file))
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
  const directory = /^[\w.-]+$/.test(draft.requestId) ? folder(draft.requestId) : ''
  const temporaryMedia = mediaPaths(available).some(file =>
    file && !file.startsWith('cloud://') && !(directory && file.startsWith(directory + '/')))
  const { ownerOpenid, ...fields } = available
  return { ...fields, missingMedia, temporaryMedia }
}

export function queueUnchangedComposeDraftRemoval(
  requestId: string, editId: string, canCommit: () => boolean, draftId = '',
): Promise<boolean> {
  const { slot, read, isCurrent } = draftOperation(editId, draftId)
  const directory = folder(requestId)
  const previous = saveQueues.get(slot)
  // 返页读取要等本次清理完成，否则可能读到刚写入的旧快照。
  const remove = () => {
    if (saveQueues.get(slot) !== pending || !isCurrent() || !canCommit() || queuedMedia.has(directory)) return false
    const { key, draft: stored } = read()
    if (stored?.requestId !== requestId) return false
    removeStoredDraft(key, directory, slot, draftOwner(stored))
    return true
  }
  const pending: Promise<boolean> = Promise.resolve(previous).then(remove, remove).finally(() => {
    if (saveQueues.get(slot) === pending) saveQueues.delete(slot)
  })
  saveQueues.set(slot, pending)
  return pending
}

function removeStoredDraft(key: string, directory: string, slot: string, ownerOpenid?: string) {
  // 清除独立稿后保留账号槽，避免下一次冷启动又恢复共享槽里的旧稿。
  if (key !== slot && ownerOpenid) {
    const empty: AccountDraftRecord = { ownerOpenid, requestId: '' }
    wx.setStorageSync(key, empty)
  } else wx.removeStorageSync(key)
  invalidateDraftCache()
  try { wx.getFileSystemManager().rmdirSync(directory, true) } catch { /* no local files */ }
  copied.delete(directory)
}

export function clearComposeDraft(
  requestId: string,
  editId = '',
  discard?: { existingMomentId: string },
  draftId = '',
): boolean {
  const { slot, openid, read } = draftOperation(editId, draftId)
  const directory = folder(requestId)
  if (saveQueues.has(slot) || queuedMedia.has(directory)) return false
  const { key, draft: stored } = read()
  if (!stored?.requestId) return !!discard && !discard.existingMomentId
  if (stored.requestId !== requestId) return false
  if (discard && (stored.pendingResult || (stored.existingMomentId || '') !== discard.existingMomentId ||
    (stored.publishCorrection && !discard.existingMomentId))) return false
  removeStoredDraft(key, directory, slot, draftOwner(stored))
  if (discard && !editId) publishDraftRevisions.delete(accountDraftKey(slot, openid))
  return true
}
