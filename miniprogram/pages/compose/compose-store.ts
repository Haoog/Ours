import { callOurs } from '../../services/cloud-api'
import { coupleId, getSession, requireSession, captureCoupleWriteSession } from '../../services/session'
import { holdUpload, releaseUploads, forgetUploadHolds, retryUploadCleanup, fallbackUploadCleanup } from '../../services/upload-cleanup'
import { getMoment } from '../../services/store'
import { fileExt, uploadOne, momentUploadTasks } from '../../services/media-upload'
import type {
  Moment, MomentEditBaseline, MomentEditFields, MomentImagePreview, MomentLivePhoto,
  MomentLocation, MomentMood, MomentTag, MomentVoice,
} from '../../services/types'
import { asyncPool } from '../../utils/async-pool'

export type { MomentEditBaseline } from '../../services/types'

export type UploadProgressFn = (percent: number, hint: string) => void

const UPLOAD_RETRY = 2
/** 仅在发布动态流程内跟踪上传任务，供「取消上传」中断 */
let uploadOwner: { openid: string; coupleId: string } | null = null

function ensureUploadOwner(): void {
  if (!uploadOwner) return
  const session = getSession()
  if (!session || session.status !== 'ready' || session.openid !== uploadOwner.openid || session.coupleId !== uploadOwner.coupleId) {
    throw new Error('空间或账号已变化，请重新发布')
  }
}
let draftUploads: { directory: string; files: Map<string, DraftUpload>; aliases: Map<string, string> } | undefined
interface DraftUpload { fileID: string; bytes: number; expiresAt: number }
const retryableDraftUploads = new Map<string, Map<string, DraftUpload>>()

function beginDraftUploads(owner: NonNullable<typeof uploadOwner>, requestId: string, editId = '', videoIntent = '') {
  if (momentUploadTasks.trackingUploads) throw new Error('上一条回忆仍在结束保存，请稍后重试')
  const key = JSON.stringify([owner.openid, owner.coupleId, editId, requestId, videoIntent])
  for (const [scope, saved] of retryableDraftUploads) {
    for (const [source, receipt] of saved) if (receipt.expiresAt <= Date.now()) saved.delete(source)
    if (!saved.size) retryableDraftUploads.delete(scope)
  }
  const files = retryableDraftUploads.get(key) || new Map<string, DraftUpload>()
  retryableDraftUploads.delete(key)
  const directory = /^[\w.-]+$/.test(requestId) && wx.env?.USER_DATA_PATH
    ? `${wx.env.USER_DATA_PATH}/ours-draft-${requestId}/` : ''
  draftUploads = { files, directory, aliases: new Map() }
  const uploaded = new Set<string>()
  const track = (fileID: string, _bytes: number) => {
    uploaded.add(fileID)
    try { holdUpload(owner, fileID) } catch {
      throw new Error('本地存储不可用，已停止发布，请检查存储空间后重试')
    }
  }
  resetUploadState()
  momentUploadTasks.trackingUploads = true
  uploadOwner = owner
  return {
    track,
    async finish(published: Set<string>, retain: boolean, allowCleanup = true) {
      const current = getSession()
      if (retain && !momentUploadTasks.uploadAborted && current?.openid === owner.openid && current.coupleId === owner.coupleId && files.size) {
        retryableDraftUploads.set(key, files)
      }
      // Released uploads remain reusable for ten minutes. Server cleanup waits
      // at least an hour before checking storage references.
      try {
        const release = [...uploaded]
        if (release.length) {
          try { releaseUploads(owner, release, published) } catch {
            const saved = await fallbackUploadCleanup(owner, release.filter(id => !published.has(id)))
            forgetUploadHolds(owner, release)
            if (!saved) wx.showModal({ title: '清理记录暂未保存', content: '请恢复网络和本地存储，并切回原账号和空间以重试。记录暂时仅保存在本次运行中，退出小程序后可能丢失。', showCancel: false })
            else wx.showToast({ title: '本地存储不可用', icon: 'none', duration: 3000 })
          }
        }
        if (allowCleanup && (release.length || !retain)) void retryUploadCleanup()
      } finally {
        draftUploads = undefined
        momentUploadTasks.trackingUploads = false
        uploadOwner = null
        resetUploadState()
      }
    },
  }
}

function ensureUploadActive(): void {
  if (momentUploadTasks.uploadAborted) throw new Error('已取消上传')
  ensureUploadOwner()
}

function resetUploadState() {
  momentUploadTasks.activeUploadTasks = []
  momentUploadTasks.uploadAborted = false
}

/** 取消当前发布的所有在途上传 */
export function cancelMomentUpload(): void {
  if (!momentUploadTasks.trackingUploads) return
  momentUploadTasks.uploadAborted = true
  for (const t of momentUploadTasks.activeUploadTasks) {
    try {
      t.abort()
    } catch (e) {}
  }
  momentUploadTasks.activeUploadTasks = []
}

function uploadDelay(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

async function uploadOneWithRetry(
  filePath: string,
  cloudPath: string,
  onFileProgress?: (percent: number) => void,
): Promise<string> {
  let lastErr: unknown
  for (let attempt = 0; attempt <= UPLOAD_RETRY; attempt++) {
    ensureUploadActive()
    try {
      return await uploadOne(filePath, cloudPath, onFileProgress)
    } catch (err) {
      lastErr = err
      if (momentUploadTasks.uploadAborted) throw new Error('已取消上传')
      if (attempt < UPLOAD_RETRY) await uploadDelay(600 * (attempt + 1))
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error('上传失败')
}

type ProgressCtx = {
  onProgress?: UploadProgressFn
  onUploaded?: (fileID: string, bytes: number) => void
  base: number
  span: number
  label: string
  formatHint?: (completed: number, total: number) => string
  attachmentLabel?: (index: number) => string
}

/** 上传并发数：多图/多实况时显著快于串行 */
const UPLOAD_CONCURRENCY = 4

function localFileSize(filePath: string): Promise<number> {
  return new Promise(resolve => {
    try {
      wx.getFileSystemManager().getFileInfo({
        filePath,
        success: res => resolve(Number(res.size) || 0),
        fail: () => resolve(0),
      })
    } catch {
      resolve(0)
    }
  })
}

const VIDEO_MAX_LONG_SIDE = 1280
const VIDEO_MAX_BITRATE_KBPS = 2500
const VIDEO_MAX_FPS = 30

function getVideoInfo(filePath: string): Promise<WechatMiniprogram.GetVideoInfoSuccessCallbackResult> {
  return new Promise((resolve, reject) => {
    wx.getVideoInfo({
      src: filePath,
      success: resolve,
      fail: reject,
    })
  })
}

/** 发布普通视频前统一压到适合移动端回忆播放的规格；失败时不回退原视频。 */
async function compressVideoFile(filePath: string): Promise<string> {
  if (filePath.startsWith('cloud://')) return filePath

  ensureUploadActive()
  try {
    const info = await getVideoInfo(filePath)
    ensureUploadActive()
    const width = Number(info.width) || 0
    const height = Number(info.height) || 0
    const longSide = Math.max(width, height)
    const resolution = longSide > VIDEO_MAX_LONG_SIDE
      ? Math.max(0.1, Math.min(1, VIDEO_MAX_LONG_SIDE / longSide))
      : 1
    const sourceBitrate = Number(info.bitrate)
    const bitrate = Number.isFinite(sourceBitrate) && sourceBitrate > 0
      ? Math.min(sourceBitrate, VIDEO_MAX_BITRATE_KBPS)
      : VIDEO_MAX_BITRATE_KBPS
    const sourceFps = Number(info.fps)
    const fps = Number.isFinite(sourceFps) && sourceFps > 0
      ? Math.min(sourceFps, VIDEO_MAX_FPS)
      : VIDEO_MAX_FPS

    return await new Promise<string>((resolve, reject) => {
      wx.compressVideo({
        src: filePath,
        bitrate,
        fps,
        resolution,
        success: res => {
          if (res?.tempFilePath) resolve(res.tempFilePath)
          else reject(new Error('视频压缩失败，请重试'))
        },
        fail: () => reject(new Error('视频压缩失败，请重试')),
      })
    })
  } catch {
    ensureUploadActive()
    throw new Error('视频压缩失败，请重试')
  }
}

async function compressMomentVideos(
  videos: string[],
  onProgress?: (percent: number, hint: string) => void,
): Promise<string[]> {
  const localCount = videos.filter(video => !video.startsWith('cloud://')).length
  if (!localCount) return videos

  let done = 0
  return Promise.all(videos.map(async video => {
    if (video.startsWith('cloud://')) return video
    onProgress?.(4 + Math.round((done / localCount) * 6), `压缩视频 ${done + 1}/${localCount}`)
    const reused = draftUploads?.files.has(`videos:${video}`)
    const compressed = reused ? video : await compressVideoFile(video)
    draftUploads?.aliases.set(compressed, video)
    ensureUploadActive()
    done += 1
    onProgress?.(4 + Math.round((done / localCount) * 6), `压缩视频 ${done}/${localCount}`)
    return compressed
  }))
}

type UploadFolder = 'images' | 'videos' | 'voices' | 'previews'
type UploadItem = { filePath: string; folder: UploadFolder; ext: string }
type UploadPlan = { paths: Map<string, string[]>; single: boolean }

function uploadKey(folder: UploadFolder, path: string): string {
  return `${folder}:${path}`
}

function newUploadPath(coupleId: string, folder: UploadFolder, filePath: string, ext: string): string {
  return `moments/${coupleId}/${folder}/${Date.now()}_${Math.random().toString(36).slice(2, 9)}.${fileExt(filePath, ext)}`
}

async function prepareUploadIntents(coupleId: string, items: UploadItem[], previews: UploadItem[] = []): Promise<UploadPlan> {
  const paths = new Map<string, string[]>()
  const maxBatch = 24
  const withPreviews = previews.slice(0, Math.max(0, maxBatch - items.length))
  const cloudPaths = [...items, ...withPreviews].map(({ filePath, folder, ext }) => {
    const key = uploadKey(folder, filePath)
    const cloudPath = newUploadPath(coupleId, folder, filePath, ext)
    const group = paths.get(key)
    if (group) group.push(cloudPath)
    else paths.set(key, [cloudPath])
    return cloudPath
  })
  if (cloudPaths.length <= 1) return { paths, single: true }
  ensureUploadActive()
  try {
    for (let offset = 0; offset < cloudPaths.length; offset += maxBatch) {
      const batch = cloudPaths.slice(offset, offset + maxBatch)
      const receipt = await callOurs<{ cloudPaths?: string[] }>('registerUploadIntent', { coupleId, cloudPaths: batch })
      ensureUploadActive()
      // 旧测试桩只回单条 cloudPath。新版批量回执必须确认每个路径。
      if (receipt && typeof receipt === 'object' && !Array.isArray(receipt) &&
          Object.keys(receipt).every(key => key === 'cloudPath')) return { paths, single: true }
      const confirmed = receipt?.cloudPaths
      if (!Array.isArray(confirmed) || confirmed.length !== batch.length || !batch.every(path => confirmed.includes(path))) {
        throw new Error('登记结果未确认')
      }
    }
    return { paths, single: false }
  } catch (error) {
    ensureUploadActive()
    const message = (error as Error)?.message
    if (message === '上传路径无效' || /cloudPaths.*(?:不支持|unsupported)|(?:不支持|unsupported).*cloudPaths/i.test(message)) {
      return { paths, single: true }
    }
    if (withPreviews.length && message === '媒体清理队列已满，请清理后重试') {
      return prepareUploadIntents(coupleId, items)
    }
    throw new Error(`媒体登记失败，请重试${message ? `（${message}）` : ''}`)
  }
}

function uploadItems(paths: string[], folder: UploadFolder, ext: string): UploadItem[] {
  return paths.flatMap(filePath => {
    const source = draftUploads?.aliases.get(filePath) || filePath
    return filePath.startsWith('cloud://') || draftUploads?.files.has(uploadKey(folder, source))
      ? [] : [{ filePath, folder, ext }]
  })
}

async function registerSingleUpload(coupleId: string, cloudPath: string): Promise<void> {
  const intent = await callOurs<{ cloudPath: string }>('registerUploadIntent', { coupleId, cloudPath })
  if (intent?.cloudPath !== cloudPath) throw new Error('登记结果未确认')
}

async function uploadLocalFiles(
  localPaths: string[],
  subfolder: 'images' | 'videos' | 'voices',
  defaultExt: string,
  progress?: ProgressCtx,
  plan?: UploadPlan,
): Promise<string[]> {
  if (momentUploadTasks.trackingUploads) ensureUploadOwner()
  const cid = momentUploadTasks.trackingUploads && uploadOwner ? uploadOwner.coupleId : coupleId()
  const intents = progress?.onUploaded && uploadOwner
    ? plan ?? await prepareUploadIntents(cid, uploadItems(localPaths, subfolder, defaultExt))
    : undefined
  const localCount = localPaths.filter(p => !p.startsWith('cloud://')).length
  let localDone = 0
  let totalProgress = 0
  if (localCount && progress?.formatHint && !momentUploadTasks.uploadAborted) {
    progress.onProgress?.(progress.base, progress.formatHint(0, localCount))
  }

  // asyncPool 保序：返回的 fileID 顺序与 localPaths 一致
  return asyncPool(localPaths, UPLOAD_CONCURRENCY, async (filePath, index) => {
    if (filePath.startsWith('cloud://')) return filePath
    let fileProgress = 0
    const reportFileProgress = (percent: number, completed = false) => {
      if (completed) localDone += 1
      if (!progress?.onProgress || momentUploadTasks.uploadAborted || !Number.isFinite(percent)) return
      const highest = Math.max(fileProgress, Math.min(100, percent))
      totalProgress += highest - fileProgress
      fileProgress = highest
      const overall = progress.base + progress.span * (totalProgress / (localCount * 100))
      const current = completed ? localDone : localDone + 1
      const hint = progress.formatHint?.(localDone, localCount) ?? `${progress.label} ${current}/${localCount}`
      progress.onProgress(Math.min(99, Math.round(overall)), hint)
    }
    const scope = progress?.onUploaded ? draftUploads : undefined
    const source = scope?.aliases.get(filePath) || filePath
    const key = `${subfolder}:${source}`
    const cached = scope?.files.get(key)
    if (cached) {
      ensureUploadActive()
      progress?.onUploaded?.(cached.fileID, cached.bytes)
      reportFileProgress(100, true)
      return cached.fileID
    }
    const bytes = await localFileSize(filePath)
    const cloudPath = intents ? intents.paths.get(uploadKey(subfolder, filePath))?.shift()
      : newUploadPath(cid, subfolder, filePath, defaultExt)
    if (!cloudPath) throw new Error('登记结果未确认')
    if (intents?.single) {
      ensureUploadActive()
      try {
        await registerSingleUpload(cid, cloudPath)
      } catch {
        ensureUploadActive()
        throw new Error(`${progress?.attachmentLabel?.(index) || `${progress?.label} · 第 ${index + 1} 个文件`}登记失败，请重试`)
      }
      ensureUploadActive()
    }
    let id: string
    try {
      id = await uploadOneWithRetry(filePath, cloudPath, reportFileProgress)
    } catch (error) {
      ensureUploadActive()
      if (!progress) throw error
      throw new Error(`${progress.label}失败 · 第 ${index + 1} 个文件，请重试`)
    }
    progress?.onUploaded?.(id, bytes)
    if (scope?.directory && source.startsWith(scope.directory)) {
      scope.files.set(key, { fileID: id, bytes, expiresAt: Date.now() + 10 * 60 * 1000 })
    }
    reportFileProgress(100, true)
    return id
  })
}

export async function uploadMomentImages(
  localPaths: string[],
  onProgress?: UploadProgressFn,
  onUploaded?: (fileID: string, bytes: number) => void,
): Promise<string[]> {
  return uploadLocalFiles(localPaths, 'images', 'jpg', {
    onProgress,
    onUploaded,
    base: 0,
    span: 70,
    label: '上传图片',
    attachmentLabel: index => `第 ${index + 1} 张照片`,
  })
}

const MAX_IMAGE_PREVIEWS = 12
const IMAGE_PREVIEW_LONG_SIDE = 640
const IMAGE_PREVIEW_BYTE_LIMIT = 256 * 1024
const IMAGE_PREVIEW_GRACE_MS = 250

function localImageInfo(src: string): Promise<WechatMiniprogram.GetImageInfoSuccessCallbackResult> {
  return new Promise((resolve, reject) => wx.getImageInfo({ src, success: resolve, fail: reject }))
}

async function releaseLateImagePreview(owner: NonNullable<typeof uploadOwner>, fileID: string): Promise<void> {
  try {
    holdUpload(owner, fileID)
    releaseUploads(owner, [fileID], new Set())
  } catch {
    await fallbackUploadCleanup(owner, [fileID])
    forgetUploadHolds(owner, [fileID])
  }
  void retryUploadCleanup()
}

function unlinkImagePreview(filePath: string): void {
  try { wx.getFileSystemManager().unlink({ filePath, fail: () => {} }) } catch { /* SDK temp file */ }
}

async function prepareImagePreviews(
  paths: string[], sourceSizes: Map<string, number>, owner: NonNullable<typeof uploadOwner>,
  onUploaded: (id: string, bytes: number) => void,
) {
  if (typeof wx.getImageInfo !== 'function' || typeof wx.compressImage !== 'function') return
  const candidates = [...new Set(paths.filter(source => !source.startsWith('cloud://')))].slice(0, MAX_IMAGE_PREVIEWS)
  if (!candidates.length) return
  const scope = draftUploads
  const ready = new Map<string, string>()
  let accepting = true
  const isActive = () => {
    const session = getSession()
    return accepting && draftUploads === scope && !momentUploadTasks.uploadAborted && session?.status === 'ready' &&
      session.openid === owner.openid && session.coupleId === owner.coupleId
  }
  const prepared: { source: string; filePath: string; bytes: number }[] = []
  let preparing = true
  const preparation = asyncPool(candidates, 2, async source => {
    if (!preparing || !isActive()) return
    let previewPath = ''
    try {
      const key = `previews:${source}`
      const cached = scope?.files.get(key)
      if (cached) {
        onUploaded(cached.fileID, cached.bytes)
        ready.set(source, cached.fileID)
        return
      }
      const { width, height } = await localImageInfo(source)
      if (!preparing || !isActive() || !(width > 0 && height > 0)) return
      const bytesBefore = sourceSizes.get(source) || 0
      const longSide = Math.max(width, height)
      if (longSide <= IMAGE_PREVIEW_LONG_SIDE && bytesBefore > 0 && bytesBefore <= IMAGE_PREVIEW_BYTE_LIMIT) return
      const edge = Math.min(IMAGE_PREVIEW_LONG_SIDE, longSide)
      previewPath = await new Promise<string>((resolve, reject) => wx.compressImage({
        src: source,
        quality: 72,
        ...(width >= height ? { compressedWidth: edge } : { compressedHeight: edge }),
        success: ({ tempFilePath }) => resolve(tempFilePath),
        fail: reject,
      }))
      if (!preparing || !isActive() || !previewPath || previewPath === source) return
      const [info, bytes] = await Promise.all([localImageInfo(previewPath), localFileSize(previewPath)])
      if (!preparing || !isActive() || !(info.width > 0 && info.height > 0 && Math.max(info.width, info.height) <= IMAGE_PREVIEW_LONG_SIDE &&
        bytes > 0 && bytes <= IMAGE_PREVIEW_BYTE_LIMIT)) return
      prepared.push({ source, filePath: previewPath, bytes })
      previewPath = ''
    } catch { /* 预览失败时仍保存原图。 */ } finally {
      if (previewPath && previewPath !== source) unlinkImagePreview(previewPath)
    }
  })
  // 预览图可选。只登记短时间内已生成且验证过的文件。
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    await Promise.race([preparation, new Promise<void>(resolve => { timer = setTimeout(resolve, IMAGE_PREVIEW_GRACE_MS) })])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
    preparing = false
  }
  let work: Promise<unknown> | undefined
  return {
    items: uploadItems(prepared.map(item => item.filePath), 'previews', 'jpg'),
    start(plan: UploadPlan) {
      work = asyncPool(prepared.splice(0), 2, async ({ source, filePath, bytes }) => {
        let untrackedFile = ''
        try {
          const cloudPath = plan.paths.get(uploadKey('previews', filePath))?.shift()
          if (!isActive() || !cloudPath) return
          if (plan.single) await registerSingleUpload(owner.coupleId, cloudPath)
          if (!isActive()) return
          untrackedFile = await uploadOne(filePath, cloudPath)
          if (!isActive() || !untrackedFile) return
          onUploaded(untrackedFile, bytes)
          ready.set(source, untrackedFile)
          if (scope?.directory && source.startsWith(scope.directory)) {
            scope.files.set(uploadKey('previews', source), { fileID: untrackedFile, bytes, expiresAt: Date.now() + 10 * 60 * 1000 })
          }
          untrackedFile = ''
        } catch { /* 预览失败时仍保存原图。 */ } finally {
          if (untrackedFile) void releaseLateImagePreview(owner, untrackedFile)
          unlinkImagePreview(filePath)
        }
      })
    },
    stop() {
      accepting = false
      for (const { filePath } of prepared.splice(0)) unlinkImagePreview(filePath)
    },
    async take(images: string[]): Promise<MomentImagePreview[]> {
      let timer: ReturnType<typeof setTimeout> | undefined
      try {
        await Promise.race([work, new Promise<void>(resolve => { timer = setTimeout(resolve, IMAGE_PREVIEW_GRACE_MS) })])
      } finally {
        if (timer !== undefined) clearTimeout(timer)
        accepting = false
      }
      const used = new Set<string>()
      return paths.flatMap((source, index) => {
        const fileID = ready.get(source)
        const image = images[index]
        if (!fileID || used.has(fileID) || used.has(image)) return []
        used.add(fileID)
        used.add(image)
        return [{ image, fileID }]
      })
    },
  }
}

export async function uploadMomentVideos(
  localPaths: string[],
  onProgress?: UploadProgressFn,
  onUploaded?: (fileID: string, bytes: number) => void,
  plan?: UploadPlan,
): Promise<string[]> {
  return uploadLocalFiles(localPaths, 'videos', 'mp4', {
    onProgress,
    onUploaded,
    base: 70,
    span: 20,
    label: '上传视频',
  }, plan)
}

export async function uploadMomentVoice(
  localPath: string,
  onProgress?: UploadProgressFn,
  onUploaded?: (fileID: string, bytes: number) => void,
  plan?: UploadPlan,
): Promise<string> {
  const ids = await uploadLocalFiles([localPath], 'voices', 'mp3', {
    onProgress,
    onUploaded,
    base: 90,
    span: 8,
    label: '上传语音',
  }, plan)
  return ids[0]
}

async function uploadLivePhotos(
  items: { cover: string; video: string; duration: number }[],
  onProgress?: UploadProgressFn,
  onUploaded?: (fileID: string, bytes: number) => void,
  plan?: UploadPlan,
): Promise<MomentLivePhoto[]> {
  const out: MomentLivePhoto[] = []
  const total = items.length
  for (let i = 0; i < items.length; i++) {
    const lp = items[i]
    const base = 50 + (40 * i) / Math.max(total, 1)
    const span = 40 / Math.max(total, 1)
    const cover = lp.cover.startsWith('cloud://')
      ? lp.cover
      : (await uploadLocalFiles([lp.cover], 'images', 'jpg', {
          onProgress,
          onUploaded,
          base,
          span: span * 0.4,
          label: `实况封面 ${i + 1}/${total}`,
          attachmentLabel: () => `第 ${i + 1} 个实况封面`,
        }, plan))[0]
    const video = lp.video.startsWith('cloud://')
      ? lp.video
      : (await uploadLocalFiles([lp.video], 'videos', 'mov', {
          onProgress,
          onUploaded,
          base: base + span * 0.4,
          span: span * 0.6,
          label: `实况视频 ${i + 1}/${total}`,
          attachmentLabel: () => `第 ${i + 1} 个实况视频`,
        }, plan))[0]
    out.push({ cover, video, duration: lp.duration })
  }
  return out
}

function countLocalUploads(input: {
  images: string[]
  videos?: string[]
  videoCover?: string
  livePhotos?: { cover: string; video: string; duration: number }[]
  voices?: { path: string; duration: number }[]
}): number {
  let n = 0
  for (const p of input.images) if (!p.startsWith('cloud://')) n++
  for (const p of input.videos ?? []) if (!p.startsWith('cloud://')) n++
  if (input.videoCover && !input.videoCover.startsWith('cloud://')) n++
  for (const lp of input.livePhotos ?? []) {
    if (!lp.cover.startsWith('cloud://')) n++
    if (!lp.video.startsWith('cloud://')) n++
  }
  if (input.voices?.[0] && !input.voices[0].path.startsWith('cloud://')) n++
  return n
}

type PublishState = ['sending', receipt: string] | ['uncertain'] | ['correctable'] | ['different', momentId: string] | ['notFound']

type PublishFields = Pick<Moment, 'content' | 'tag' | 'momentDate' | 'location' | 'mood' | 'unlockDate'>
type PublishMedia = Pick<Moment, 'images' | 'videos' | 'videoCover' | 'livePhotos' | 'voices'>

function samePublishFields(saved: PublishFields, draft: PublishFields): boolean {
  const savedLocation = saved.location
  const draftLocation = draft.location
  return saved.content.trim() === draft.content.trim() && (saved.tag || '') === (draft.tag || '') &&
    (!draft.momentDate || saved.momentDate === draft.momentDate) &&
    (draft.mood === undefined || (saved.mood ?? '') === draft.mood) &&
    (draft.unlockDate === undefined || (saved.unlockDate ?? null) === draft.unlockDate) &&
    (savedLocation && draftLocation
      ? savedLocation.name === draftLocation.name && savedLocation.address === draftLocation.address &&
        savedLocation.latitude === draftLocation.latitude && savedLocation.longitude === draftLocation.longitude
      : !savedLocation && !draftLocation)
}

function publishMediaReceipt({ images, videos, videoCover, livePhotos, voices }: PublishMedia): string {
  return JSON.stringify([
    images, videos || [], videoCover || '',
    (livePhotos || []).map(({ cover, video, duration }) => [cover, video, duration]),
    (voices || []).map(({ fileID, duration }) => [fileID, duration]),
  ])
}

// invoke marks every cloud ok=false as business, including service and database errors.
const correctableMomentValidationMessages = new Set([
  '已达到媒体数量额度，请联系管理员',
  '已达到存储空间额度，请联系管理员',
  '文字含有不合适的信息，请修改后重试',
  '日期格式不正确',
  '回忆日期不能晚于今天',
  '回忆日期不能早于「在一起」开始日',
])

function isCorrectableMomentValidation(error: unknown): boolean {
  const failure = error as { business?: boolean; message?: string } | undefined
  if (!failure?.business || !failure.message) return false
  return correctableMomentValidationMessages.has(failure.message) || /^一条动态最多添加 \d+ 个媒体文件$/.test(failure.message)
}

export async function addMoment(
  input: {
    content: string
    images: string[]
    videos?: string[]
    videoCover?: string
    livePhotos?: { cover: string; video: string; duration: number }[]
    voices?: { path: string; duration: number }[]
    location: MomentLocation | null
    tag?: MomentTag | ''
    momentDate?: string
    mood?: MomentMood
    unlockDate?: string | null
    requestId: string
  },
  onProgress?: UploadProgressFn,
  onCreateState?: (...event: PublishState) => void,
  pendingMediaReceipts: readonly string[] = [],
  blockedCreateReason = '',
  confirmOnly = false,
): Promise<Moment> {
  let reportedProgress = 0
  const tick = (pct: number, hint: string) => {
    reportedProgress = Math.max(reportedProgress, pct)
    onProgress?.(reportedProgress, hint)
  }
  const hasUpload = countLocalUploads(input) > 0
  if (hasUpload && !confirmOnly) tick(2, '准备上传…')

  const session = requireSession()
  const cid = session.coupleId!
  if (!session.openid) throw new Error('登录状态异常，请重新进入小程序')
  const owner = { openid: session.openid, coupleId: cid }
  const confirmationSession = confirmOnly ? captureCoupleWriteSession() : null
  const canConfirm = () => !confirmationSession || !!confirmationSession.getCurrent()
  const scope = beginDraftUploads(owner, input.requestId)
  let uploadedMediaBytes = 0
  let sent = false
  let published = new Set<string>()
  let previews: Awaited<ReturnType<typeof prepareImagePreviews>>
  const trackUploaded = (fileID: string, bytes: number) => {
    scope.track(fileID, bytes)
    uploadedMediaBytes += Math.max(0, Number(bytes) || 0)
  }
  try {
    const previous = await callOurs<Moment | null>('getPublishedMoment', { coupleId: cid, requestId: input.requestId },
      confirmOnly ? { canRetry: canConfirm } : undefined)
    if (!canConfirm()) throw new Error('空间或账号已变化，请重新打开草稿')
    ensureUploadActive()
    if (!confirmOnly) tick(3, '检查发布条件…')
    if (previous !== null) {
      if (!previous?.id) throw new Error('保存结果未确认，请重试')
      sent = true
      published = new Set([
        ...previous.images, ...(previous.imagePreviews || []).map(preview => preview.fileID), ...(previous.videos || []), previous.videoCover || '',
        ...(previous.livePhotos || []).flatMap(item => [item.cover, item.video]),
        ...(previous.voices || []).map(item => item.fileID),
      ])
      const receipt = publishMediaReceipt(previous)
      const current = publishMediaReceipt({
        ...input,
        videoCover: input.videos?.length ? input.videoCover : '',
        voices: input.voices?.slice(0, 1).map(({ path, duration }) => ({ fileID: path, duration })),
      })
      if (!samePublishFields(previous, input) || (receipt !== current && !pendingMediaReceipts.includes(receipt))) {
        onCreateState?.('different', previous.id)
      }
      return previous
    }
    if (confirmOnly) {
      onCreateState?.('notFound')
      throw new Error('暂未查到发布结果，已保留草稿，可重新提交这份回忆')
    }
    if (blockedCreateReason) {
      onCreateState?.('correctable')
      throw new Error(blockedCreateReason)
    }
    if (!input.content.trim() && !input.images.length && !input.videos?.length && !input.livePhotos?.length && !input.voices?.length) {
      onCreateState?.('correctable')
      throw new Error('请填写文字或添加媒体')
    }
    const validate = async (payload: Record<string, unknown>) => {
      try {
        await callOurs('validateMoment', payload)
      } catch (error) {
        if (isCorrectableMomentValidation(error)) onCreateState?.('correctable')
        throw error
      }
    }
    const localPaths = [
      ...input.images, ...(input.videos || []), ...(input.videoCover ? [input.videoCover] : []),
      ...(input.livePhotos || []).flatMap(item => [item.cover, item.video]),
      ...(input.voices || []).map(item => item.path),
    ]
    const videoSources = new Set(input.videos || [])
    const measuredPaths = localPaths.filter(file => !videoSources.has(file))
    const measuredSizes = await Promise.all(measuredPaths.map(localFileSize))
    const sourceSizes = new Map(measuredPaths.map((file, index) => [file, measuredSizes[index]]))
    const mediaBytes = measuredSizes.reduce((sum, size) => sum + size, 0)
    ensureUploadActive()
    await validate({
      coupleId: cid,
      content: input.content,
      tag: input.tag ?? '',
      momentDate: input.momentDate,
      mediaItems: localPaths.length,
      mediaBytes,
    })

    let images = input.images
    let videos = input.videos ?? []
    let videoCover = videos.length ? input.videoCover ?? '' : ''

    ensureUploadActive()
    if (videos.some(video => !video.startsWith('cloud://'))) {
      try {
        videos = await compressMomentVideos(videos, (p, h) => tick(p, h))
      } catch (error) {
        ensureUploadActive()
        onCreateState?.('correctable')
        throw error
      }
      ensureUploadActive()
      const compressedBytes = (await Promise.all(videos.map(video => {
        const cached = draftUploads?.files.get(`videos:${video}`)
        return cached ? cached.bytes : localFileSize(video)
      }))).reduce((sum, size) => sum + size, 0)
      ensureUploadActive()
      await validate({
        coupleId: cid, momentDate: input.momentDate, mediaItems: localPaths.length, mediaBytes: mediaBytes + compressedBytes,
      })
      ensureUploadActive()
    }

    const imageLocals = [
      ...images.filter(p => !p.startsWith('cloud://')),
      ...(videoCover && !videoCover.startsWith('cloud://') ? [videoCover] : []),
    ]
    if (imageLocals.length > 0) previews = await prepareImagePreviews(input.images, sourceSizes, owner, trackUploaded)
    ensureUploadActive()
    const live = input.livePhotos || []
    const voice = input.voices?.[0]
    const plan = await prepareUploadIntents(cid, [
      ...uploadItems(imageLocals, 'images', 'jpg'),
      ...uploadItems(videos, 'videos', 'mp4'),
      ...uploadItems(live.map(item => item.cover), 'images', 'jpg'),
      ...uploadItems(live.map(item => item.video), 'videos', 'mov'),
      ...uploadItems(voice ? [voice.path] : [], 'voices', 'mp3'),
    ], previews?.items)
    ensureUploadActive()
    previews?.start(plan)
    if (imageLocals.length > 0) {
      const imageNumbers = images.flatMap((path, index) => path.startsWith('cloud://') ? [] : [index + 1])
      const uploaded = await uploadLocalFiles(imageLocals, 'images', 'jpg', {
        onProgress: tick, onUploaded: trackUploaded, base: 10, span: 45, label: '上传图片',
        formatHint: (completed, total) => `上传图片 · 已完成 ${completed}/${total}`,
        attachmentLabel: index => index < imageNumbers.length ? `第 ${imageNumbers[index]} 张照片` : '第 1 个视频封面',
      }, plan)
      let u = 0
      images = images.map(p => (p.startsWith('cloud://') ? p : uploaded[u++]))
      if (videoCover && !videoCover.startsWith('cloud://')) videoCover = uploaded[u++]
    }

    if (videos.some(p => !p.startsWith('cloud://'))) {
      const locals = videos.filter(p => !p.startsWith('cloud://'))
      const uploaded = await uploadMomentVideos(locals, (p, h) => tick(55 + Math.min(25, p * 0.25), h), trackUploaded, plan)
      let u = 0
      videos = videos.map(p => (p.startsWith('cloud://') ? p : uploaded[u++]))
    }

    let livePhotos: MomentLivePhoto[] = []
    if (input.livePhotos && input.livePhotos.length > 0) {
      tick(80, '上传实况…')
      livePhotos = await uploadLivePhotos(input.livePhotos, (p, h) => tick(80 + Math.min(15, p * 0.15), h), trackUploaded, plan)
    }

    let voices: MomentVoice[] = []
    if (input.voices && input.voices.length > 0) {
      const v = input.voices[0]
      const fileID = v.path.startsWith('cloud://')
        ? v.path
        : await uploadMomentVoice(v.path, (p, h) => tick(95 + (p - 90) * 3 / 8, h), trackUploaded, plan)
      voices = [{ fileID, duration: v.duration }]
    }

    const imagePreviews = previews ? await previews.take(images) : []
    tick(98, '保存记录…')
    if (momentUploadTasks.uploadAborted) throw new Error('已取消上传')
    ensureUploadOwner()
    const payload = {
      requestId: input.requestId,
      coupleId: cid,
      content: input.content,
      images,
      ...(imagePreviews.length ? { imagePreviews } : {}),
      videos,
      videoCover,
      livePhotos,
      voices,
      mediaBytes: uploadedMediaBytes,
      location: input.location,
      tag: input.tag ?? '',
      momentDate: input.momentDate,
      ...(input.mood !== undefined ? { mood: input.mood } : {}),
      ...(input.unlockDate !== undefined ? { unlockDate: input.unlockDate } : {}),
    }
    const receipt = publishMediaReceipt(payload)
    onCreateState?.('sending', receipt)
    sent = true
    const moment = await callOurs<Moment>('addMoment', payload).then(result => {
      if (!result?.id) throw new Error('保存结果未确认，请重试')
      return result
    }).catch((err: unknown) => {
      const failure = err as { business?: boolean; resultUncertain?: boolean }
      if (!failure?.business || failure.resultUncertain) onCreateState?.('uncertain')
      throw err
    })
    published = new Set([
      ...moment.images, ...(moment.imagePreviews || []).map(preview => preview.fileID), ...(moment.videos || []), ...(moment.videoCover ? [moment.videoCover] : []),
      ...(moment.livePhotos || []).flatMap(item => [item.cover, item.video]),
      ...(moment.voices || []).map(item => item.fileID),
    ])
    const savedReceipt = publishMediaReceipt(moment)
    if (!samePublishFields(moment, payload) || (savedReceipt !== receipt && !pendingMediaReceipts.includes(savedReceipt))) {
      onCreateState?.('different', moment.id)
    }
    tick(100, '完成')
    return moment
  } catch (err) {
    if ((err as { creationDeleted?: boolean })?.creationDeleted) {
      sent = true
      onCreateState?.('correctable')
    }
    throw err
  } finally {
    previews?.stop()
    await scope.finish(published, !sent, !confirmOnly)
  }
}

type EditVideoMedia = NonNullable<MomentEditFields['videoMedia']>
type EditVideoReceipt = { intent: string; source: EditVideoMedia; uploaded: EditVideoMedia; unavailable?: boolean }

function editVideoReceiptKey(momentId: string, requestId: string): string {
  const { openid, coupleId, role } = requireSession()
  return `OURS_EDIT_VIDEO_V1_${JSON.stringify([openid, coupleId, role, momentId, requestId])}`
}

function readEditVideoReceipts(key: string): EditVideoReceipt[] {
  const receipts = wx.getStorageSync(key)
  return Array.isArray(receipts) ? receipts : []
}

function sameVideoMedia(a?: EditVideoMedia, b?: EditVideoMedia): boolean {
  return !!a && !!b && a.videoCover === b.videoCover && a.videos.length === b.videos.length &&
    a.videos.every((id, index) => id === b.videos[index])
}

function momentVideoMedia(moment: Moment): EditVideoMedia {
  return { videos: moment.videos || [], videoCover: moment.videoCover || '' }
}

function sameVideoIntent(receipt: EditVideoReceipt, intent: string, source?: EditVideoMedia): boolean {
  return receipt.intent === intent && (!!intent || sameVideoMedia(receipt.source, source))
}

export function confirmedMomentVideoEdit(moment: Moment, requestId: string, source: EditVideoMedia, intent = ''): EditVideoMedia | undefined {
  const current = momentVideoMedia(moment)
  return readEditVideoReceipts(editVideoReceiptKey(moment.id, requestId)).find(receipt =>
    sameVideoIntent(receipt, intent, source) && sameVideoMedia(receipt.uploaded, current))?.uploaded
}

export async function recoverMomentVideoEdit(momentId: string, requestId: string, intent: string): Promise<EditVideoMedia | undefined> {
  if (!intent) return
  const { openid, coupleId, role } = requireSession()
  const receipts = readEditVideoReceipts(editVideoReceiptKey(momentId, requestId)).filter(receipt => receipt.intent === intent)
  if (!receipts.length) return
  const moment = await getMoment(momentId)
  const session = getSession()
  if (session?.openid !== openid || session.coupleId !== coupleId || session.role !== role ||
      moment?.id !== momentId || moment.kind === 'system' || moment.authorRole !== role) return
  return receipts.find(receipt => sameVideoMedia(receipt.uploaded, momentVideoMedia(moment)))?.uploaded
}

export function clearMomentVideoEdit(momentId: string, requestId: string): void {
  try { wx.removeStorageSync(editVideoReceiptKey(momentId, requestId)) } catch { /* 已完成的回忆不受本地清理影响 */ }
  try { wx.removeStorageSync(editImageReceiptKey(momentId, requestId)) } catch { /* 同上 */ }
}

type EditImageReceipt = { source: string[]; uploaded: string[]; unavailable?: boolean }

function editImageReceiptKey(momentId: string, requestId: string) {
  return editVideoReceiptKey(momentId, requestId).replace('OURS_EDIT_VIDEO_V1_', 'OURS_EDIT_IMAGES_V1_')
}

function sameEditImages(left: string[], right: string[] | undefined) {
  return left.length === right?.length && left.every((file, index) => file === right[index])
}

function readEditImageReceipts(key: string): EditImageReceipt[] {
  const receipts = wx.getStorageSync(key)
  return Array.isArray(receipts) ? receipts : []
}

export function confirmedMomentImageEdit(moment: Moment, requestId: string, source: string[]): string[] | undefined {
  return readEditImageReceipts(editImageReceiptKey(moment.id, requestId)).find(receipt =>
    sameEditImages(receipt.source, source) && sameEditImages(receipt.uploaded, moment.images))?.uploaded
}

export async function updateMoment(
  momentId: string, input: MomentEditFields, baseline?: MomentEditBaseline,
  uploads?: { requestId: string; videoIntent?: string; onProgress: UploadProgressFn; onSending: () => void },
): Promise<Moment> {
  const video = input.videoMedia
  const needsVideo = video && [...video.videos, video.videoCover].some(id => id && !id.startsWith('cloud://'))
  const localImages = input.images?.filter(id => !id.startsWith('cloud://')) || []
  if (!uploads || (!needsVideo && !localImages.length)) {
    uploads?.onSending()
    const saved = await writeMomentFields(momentId, input, baseline)
    if (uploads && (video || input.images || input.livePhotos !== undefined || input.voices !== undefined)) void retryUploadCleanup()
    return saved
  }
  const { openid, coupleId: space } = requireSession()
  if (momentUploadTasks.trackingUploads) throw new Error('上一条回忆仍在结束保存，请稍后重试')
  if (!space) throw new Error('尚未完成空间初始化')
  const owner = { openid, coupleId: space }
  const key = editVideoReceiptKey(momentId, uploads.requestId)
  const receipts = readEditVideoReceipts(key)
  const intent = uploads.videoIntent || ''
  const sameIntent = (receipt: EditVideoReceipt) => receipt.intent === intent && sameVideoMedia(receipt.source, video)
  const imageKey = editImageReceiptKey(momentId, uploads.requestId)
  const imageReceipts = localImages.length ? readEditImageReceipts(imageKey) : []
  const scope = beginDraftUploads(owner, uploads.requestId, momentId, intent)
  let published: Set<string> | undefined
  const uploadedImages = new Set<string>()
  let imageReceipt: EditImageReceipt | undefined
  let reusedImageReceipt: EditImageReceipt | undefined
  try {
    if (localImages.length && input.images) {
      const source = input.images
      const retry = [...imageReceipts].reverse().find(receipt => !receipt.unavailable && sameEditImages(receipt.source, source))
      let images: string[]
      if (retry) {
        reusedImageReceipt = retry
        images = retry.uploaded
        images.forEach((file, index) => { if (!source[index].startsWith('cloud://')) scope.track(file, 0) })
      } else {
        const files = await uploadLocalFiles(localImages, 'images', 'jpg', {
          onProgress: uploads.onProgress, onUploaded: scope.track, base: 0, span: needsVideo ? 10 : 95, label: '上传照片',
          attachmentLabel: index => `第 ${index + 1} 张新增照片`,
        })
        let index = 0
        images = source.map(file => file.startsWith('cloud://') ? file : files[index++])
        imageReceipt = { source, uploaded: images }
      }
      images.forEach((file, index) => { if (!source[index].startsWith('cloud://')) uploadedImages.add(file) })
      input = { ...input, images }
    }
    const send = () => {
      ensureUploadActive()
      uploads.onSending()
      if (imageReceipt) wx.setStorageSync(imageKey, [...imageReceipts, imageReceipt])
    }
    const confirmImages = (saved: Moment) => {
      if (uploadedImages.size && !sameEditImages(input.images!, saved.images)) throw new Error('照片保存结果未确认，请重试')
    }
    const write = async (changes: MomentEditFields) => {
      try {
        return await writeMomentFields(momentId, changes, baseline)
      } catch (err) {
        const failure = err as { business?: boolean; resultUncertain?: boolean; message?: string }
        const invalid = reusedImageReceipt || imageReceipt
        if (invalid && failure.business && !failure.resultUncertain && failure.message === '媒体文件无法读取，请重新选择后重试') {
          const attempts = imageReceipt ? [...imageReceipts, imageReceipt] : imageReceipts
          wx.setStorageSync(imageKey, attempts.map(receipt => receipt === invalid ? { ...receipt, unavailable: true } : receipt))
          for (const [source, receipt] of draftUploads?.files || []) {
            if (uploadedImages.has(receipt.fileID)) draftUploads?.files.delete(source)
          }
        }
        throw err
      }
    }
    if (!needsVideo || !video) {
      send()
      const saved = await write(input)
      confirmImages(saved)
      published = new Set()
      uploads.onProgress(100, '完成')
      return saved
    }
    if (receipts.length) {
      const current = await getMoment(momentId)
      ensureUploadActive()
      const role = requireSession().role
      if (current?.id !== momentId || current.authorRole !== role || current.kind === 'system') {
        throw new Error('无法确认视频编辑结果，请重新打开回忆')
      }
      const currentMedia = momentVideoMedia(current)
      const applied = receipts.find(receipt => sameVideoIntent(receipt, intent, video) && sameVideoMedia(receipt.uploaded, currentMedia))
      if (applied) {
        send()
        // 只确认这组视频 ID，其余字段仍由服务端按原基线比较。
        const saved = Object.keys(input).length === 1 ? current
          : await write({ ...input, videoMedia: applied.uploaded })
        if (!sameVideoMedia(momentVideoMedia(saved), applied.uploaded)) throw new Error('视频保存结果未确认，请重试')
        confirmImages(saved)
        published = new Set([...applied.uploaded.videos, applied.uploaded.videoCover])
        uploads.onProgress(100, '完成')
        return saved
      }
      if (baseline && (!sameVideoMedia(currentMedia, baseline.fields.videoMedia) ||
          current.editVersions?.videoMedia !== baseline.versions?.videoMedia)) {
        throw Object.assign(new Error('回忆的同一字段已在别处修改，请重新打开后核对草稿'), { business: true })
      }
      const retry = [...receipts].reverse().find(receipt => !receipt.unavailable && sameIntent(receipt))
      if (retry && baseline) {
        const { uploaded } = retry
        const files = [...uploaded.videos, uploaded.videoCover].filter(Boolean)
        uploaded.videos.forEach((file, index) => { if (!video.videos[index].startsWith('cloud://')) scope.track(file, 0) })
        if (uploaded.videoCover && !video.videoCover.startsWith('cloud://')) scope.track(uploaded.videoCover, 0)
        send()
        try {
          // The compare endpoint validates newly referenced files before committing.
          const saved = await write({ ...input, videoMedia: uploaded })
          if (!sameVideoMedia(momentVideoMedia(saved), uploaded)) throw new Error('视频保存结果未确认，请重试')
          confirmImages(saved)
          published = new Set(files)
          uploads.onProgress(100, '完成')
          return saved
        } catch (error) {
          const failure = error as { business?: boolean; resultUncertain?: boolean; message?: string }
          if (!failure.business || failure.resultUncertain || failure.message !== '媒体文件无法读取，请重新选择后重试') throw error
          // Keep the attempted IDs for later read-back, but never upload over an in-flight comparison.
          wx.setStorageSync(key, receipts.map(receipt => receipt === retry ? { ...receipt, unavailable: true } : receipt))
          draftUploads?.files.clear()
          throw new Error('已上传的视频附件已失效，请再次保存或重新选择视频')
        }
      }
    }
    const { videos, videoCover } = video
    const compressed = await compressMomentVideos(videos, uploads.onProgress)
    ensureUploadActive()
    uploads.onProgress(12, '准备上传视频…')
    const plan = await prepareUploadIntents(owner.coupleId, [
      ...uploadItems(videoCover ? [videoCover] : [], 'images', 'jpg'),
      ...uploadItems(compressed, 'videos', 'mp4'),
    ])
    const cover = videoCover ? (await uploadLocalFiles([videoCover], 'images', 'jpg', {
      onProgress: (p, hint) => uploads.onProgress(12 + Math.round(p / 2), hint),
      onUploaded: scope.track, base: 0, span: 70, label: '上传封面', attachmentLabel: () => '第 1 个视频封面',
    }, plan))[0] : ''
    const files = await uploadMomentVideos(compressed, uploads.onProgress, scope.track, plan)
    ensureUploadActive()
    send()
    const uploaded = { videos: files, videoCover: cover }
    if (!receipts.some(receipt => sameIntent(receipt) && sameVideoMedia(receipt.uploaded, uploaded))) {
      wx.setStorageSync(key, [...receipts, { intent, source: video, uploaded }])
    }
    const saved = await write({ ...input, videoMedia: uploaded })
    if (!saved || !sameVideoMedia(momentVideoMedia(saved), uploaded)) throw new Error('视频保存结果未确认，请重试')
    confirmImages(saved)
    published = new Set([...files, cover])
    uploads.onProgress(100, '完成')
    return saved
  } finally {
    if (published) for (const file of uploadedImages) published.add(file)
    await scope.finish(published || new Set(), !published)
  }
}

async function writeMomentFields(momentId: string, input: MomentEditFields, baseline?: MomentEditBaseline): Promise<Moment> {
  const removingAttachments = input.livePhotos !== undefined || input.voices !== undefined
  if (removingAttachments && !baseline) throw new Error('缺少附件编辑基线，请重新打开回忆')
  // 旧的比较写入口会忽略陌生字段。专用入口沿用同一事务，但让旧云明确拒绝整笔修改。
  const action = removingAttachments ? 'compareAndRemoveMomentAttachments' : baseline ? 'compareAndUpdateMomentFields' : 'updateMomentFields'
  const { mood, unlockDate, ...fields } = input
  const saved = await callOurs<Moment>(action, {
    coupleId: coupleId(), momentId, ...fields,
    ...(mood !== undefined ? { mood } : {}),
    ...(unlockDate !== undefined ? { unlockDate } : {}),
    ...(baseline ? { baseline } : {}),
  }).catch(error => {
    if (removingAttachments && error?.business && !error.resultUncertain && error.message === `未知 action: ${action}`) {
      throw new Error('当前云端暂不支持移除实况或录音，编辑草稿已保留')
    }
    throw error
  })
  if (baseline && saved?.id !== momentId) throw new Error('保存结果未确认，请重试')
  if (baseline && input.videoMedia && (!Array.isArray(saved.videos) || !sameVideoMedia(momentVideoMedia(saved), input.videoMedia))) {
    throw new Error('视频保存结果未确认，请重试')
  }
  const { livePhotos, voices } = saved || {}
  if ((input.livePhotos && (!Array.isArray(livePhotos) || livePhotos.length !== input.livePhotos.length ||
      input.livePhotos.some((photo, i) => photo.cover !== livePhotos[i].cover || photo.video !== livePhotos[i].video || photo.duration !== livePhotos[i].duration))) ||
      (input.voices && (!Array.isArray(voices) || voices.length !== input.voices.length ||
      input.voices.some((voice, i) => voice.fileID !== voices[i].fileID || voice.duration !== voices[i].duration)))) {
    throw new Error('附件移除结果未确认，请重试')
  }
  return saved
}
