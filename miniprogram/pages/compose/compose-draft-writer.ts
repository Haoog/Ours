import { todayKey } from '../../services/date'
import {
  type AccountDraftRecord,
  accountDraftKey,
  type ComposeDraft,
  composeDraftFolder,
  composeDraftMediaPaths,
  type ComposePublishState,
  draftFileExists,
  draftOperation,
  draftOwner,
  draftSaveQueues,
  draftSlot,
  invalidateDraftCache,
  isVideoCoverPartOfPendingPublish,
  readComposeDraft,
  readStoredDraft,
  removeAdditionalDraftIndex,
  type SavedComposeDraft,
  type StoredComposeDraft,
  upsertAdditionalDraftIndex,
  verifiedDraftOwner,
} from '../../services/compose-draft'

const copied = new Map<string, Map<string, string>>()
const queuedMedia = new Map<string, Set<string[]>>()
// Register newer snapshots when queued, before their media copies finish.
const publishDraftRevisions = new Map<string, object>()

export function newPublishId(): string {
  return `${Date.now()}_${Math.random().toString(36).slice(2, 12)}`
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

export function recoverComposeDraftPhoto(requestId: string, source: string, fs: WechatMiniprogram.FileSystemManager): string {
  if (!/^[\w.-]+$/.test(requestId)) return source
  const copy = copied.get(composeDraftFolder(requestId))?.get(source)
  return copy && !draftFileExists(fs, source) && draftFileExists(fs, copy) ? copy : source
}

export function hasUnavailableComposeDraftMedia(draft: ComposeDraft): boolean {
  const fs = wx.getFileSystemManager()
  return composeDraftMediaPaths(draft).some(file => !!file && !draftFileExists(fs, file))
}

export async function saveComposeDraft(
  snapshot: ComposeDraft, editId = '', onlyIfCurrent = false, replaceRequest = false,
  { canCommit, confirmVoiceCandidate = false, skipUnchangedWrite = false, restoredDraft = false, draftId = '' }:
    { canCommit?: () => boolean; confirmVoiceCandidate?: boolean; skipUnchangedWrite?: boolean; restoredDraft?: boolean; draftId?: string } = {},
): Promise<SavedComposeDraft | undefined> {
  const { identity, slot, openid, read, isCurrent } = draftOperation(editId, draftId)
  const revisionKey = accountDraftKey(slot, openid)
  const revision = {}
  if (!editId) publishDraftRevisions.set(revisionKey, revision)
  const isLatest = () => !!editId || publishDraftRevisions.get(revisionKey) === revision
  const isSuperseded = () => onlyIfCurrent && !isLatest()
  const verifiedOwner = verifiedDraftOwner(openid)
  const directory = composeDraftFolder(snapshot.requestId)
  const files = composeDraftMediaPaths(snapshot)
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
    const hasVerifiedCopy = (file: string) => draftFileExists(fs, cache.get(file) || '')
    const copy = async (file: string) => {
      if (!file || file.startsWith('cloud://') || file.startsWith(directory + '/') || hasVerifiedCopy(file)) return
      try { fs.mkdirSync(directory, true) } catch { /* copy will report any storage error */ }
      const ext = file.match(/\.[a-zA-Z0-9]+$/)?.[0] || '.bin'
      const target = `${directory}/${newPublishId()}${ext}`
      try {
        await new Promise<void>((resolve, reject) => fs.copyFile({
          srcPath: file, destPath: target, success: () => resolve(), fail: reject,
        }))
        if (draftFileExists(fs, target)) {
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
      if (draft.videoCover && !isVideoCoverPartOfPendingPublish(draft) && !draftFileExists(fs, draft.videoCover)) {
        draft.videoCover = draftFileExists(fs, snapshot.videoCover) ? snapshot.videoCover : ''
        if (!draft.videoCover && draftFileExists(fs, draft.video)) draft.videoCoverMissing = true
      }
      if (draft.editVideo && draft.editVideo.videoCover !== draft.videoCover) draft.editVideo.videoCover = draft.videoCover
      if (draft.videoCover) delete draft.videoCoverMissing
      // 替换录音与草稿写入使用同一份已核对的附件，复制失败时仍保留原录音。
      if (confirmVoiceCandidate && draft.voiceCandidate && draftFileExists(fs, draft.voiceCandidate.path)) {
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
      const attachments = composeDraftMediaPaths(draft)
      missingMedia = !!draft.missingMedia || attachments.some(file => !!file && !draftFileExists(fs, file))
      temporaryMedia = attachments.some(file => !!file && !file.startsWith('cloud://') &&
        !file.startsWith(directory + '/') && draftFileExists(fs, file))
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
        if (!editId && draftId) upsertAdditionalDraftIndex(identity, draftId, draft, missingMedia)
      }
      if (replacedId && replacedId !== draft.requestId && /^[\w.-]+$/.test(replacedId)) {
        const replacedDirectory = composeDraftFolder(replacedId)
        try {
          const written = wx.getStorageSync(key) as ComposeDraft | undefined
          const referencesOldDirectory = (paths: string[]) => paths.some(file => file.startsWith(replacedDirectory + '/'))
          const queuedReference = [...queuedMedia.values()].some(batch => [...batch].some(paths => paths !== files && referencesOldDirectory(paths)))
          if (written?.requestId === draft.requestId && !queuedMedia.has(replacedDirectory) && !queuedReference &&
              !referencesOldDirectory(composeDraftMediaPaths(written))) {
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
    const retained = new Set(composeDraftMediaPaths(draft))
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
      const next = { ...current, ...state }
      wx.setStorageSync(key, next)
      invalidateDraftCache()
      if (!editId && draftId) upsertAdditionalDraftIndex(identity, draftId, next, missingMedia)
    } }
  }

  const previous = draftSaveQueues.get(slot)
  const pending = (previous ? previous.then(save, save) : save()).finally(() => {
    queued.delete(files)
    if (!queued.size) queuedMedia.delete(directory)
    if (draftSaveQueues.get(slot) === pending) draftSaveQueues.delete(slot)
  })
  draftSaveQueues.set(slot, pending)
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
  const pending = draftSaveQueues.get(operation.slot)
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
  if (typeof legacy?.content !== 'string' || !legacy.content || stored || draftSaveQueues.has(operation.slot) ||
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

export function queueUnchangedComposeDraftRemoval(
  requestId: string, editId: string, canCommit: () => boolean, draftId = '',
): Promise<boolean> {
  const { identity, slot, read, isCurrent } = draftOperation(editId, draftId)
  const directory = composeDraftFolder(requestId)
  const previous = draftSaveQueues.get(slot)
  // 返页读取要等本次清理完成，否则可能读到刚写入的旧快照。
  const remove = () => {
    if (draftSaveQueues.get(slot) !== pending || !isCurrent() || !canCommit() || queuedMedia.has(directory)) return false
    const { key, draft: stored } = read()
    if (stored?.requestId !== requestId) return false
    removeStoredDraft(key, directory, slot, draftOwner(stored))
    if (!editId && draftId) removeAdditionalDraftIndex(identity, draftId)
    return true
  }
  const pending: Promise<boolean> = Promise.resolve(previous).then(remove, remove).finally(() => {
    if (draftSaveQueues.get(slot) === pending) draftSaveQueues.delete(slot)
  })
  draftSaveQueues.set(slot, pending)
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
  const { identity, slot, openid, read } = draftOperation(editId, draftId)
  const directory = composeDraftFolder(requestId)
  if (draftSaveQueues.has(slot) || queuedMedia.has(directory)) return false
  const { key, draft: stored } = read()
  if (!stored?.requestId) return !!discard && !discard.existingMomentId
  if (stored.requestId !== requestId) return false
  if (discard && (stored.pendingResult || (stored.existingMomentId || '') !== discard.existingMomentId ||
    (stored.publishCorrection && !discard.existingMomentId))) return false
  removeStoredDraft(key, directory, slot, draftOwner(stored))
  if (!editId && draftId) removeAdditionalDraftIndex(identity, draftId)
  if (discard && !editId) publishDraftRevisions.delete(accountDraftKey(slot, openid))
  return true
}
