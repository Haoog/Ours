// utils/media-url.ts — 列表/详情展示用临时链接

import { resolveCloudUrl } from '../services/store'
import { Moment } from '../services/types'
import { peekCachedUrl, resolveCloudUrlBatched, resolveCloudUrls } from './cloud-url-cache'

export async function toDisplayUrl(fileIDOrPath: string, options?: { batchCloudRequests?: boolean }): Promise<string> {
  if (!fileIDOrPath || !fileIDOrPath.startsWith('cloud://')) return fileIDOrPath || ''
  if (!options?.batchCloudRequests) return resolveCloudUrl(fileIDOrPath)
  const url = await resolveCloudUrlBatched(fileIDOrPath)
  if (!url) throw new Error('媒体加载失败')
  return url
}

export async function resolveMomentImages(images: string[]): Promise<string[]> {
  const urls = await resolveCloudUrls(images)
  return images.map(id => urls[id] || '').filter(Boolean)
}

export async function resolveMomentLivePhotos(
  livePhotos: { cover: string; video: string; duration: number }[],
): Promise<{ cover: string; video: string; duration: number }[]> {
  const covers = await resolveCloudUrls(livePhotos.map(item => item.cover))
  return livePhotos.map(lp => ({
      cover: covers[lp.cover] || '',
      video: lp.video,
      duration: lp.duration,
    }))
}

export async function pickMomentCover(m: Moment): Promise<string> {
  const raw = m.coverUrl || m.images?.[0] || m.livePhotos?.[0]?.cover || m.videoCover || ''
  return toDisplayUrl(raw)
}

const THUMBNAIL_CONCURRENCY = 3
const THUMBNAIL_CACHE_SIZE = 96
const THUMBNAIL_CLEANUP_PENDING_KEY = 'OURS_THUMBNAIL_CLEANUP_PENDING'
const thumbnails = new Map<string, string>()
interface ThumbnailJob {
  key: string
  src: string
  maxEdge: number
  consumers: number
  result: Promise<string>
  finish(path: string): void
  abort?: () => void
}
const pendingThumbnails = new Map<string, ThumbnailJob>()
const displayedPaths = new Map<string, number>()
const downloadingPaths = new Map<string, { count: number; shared: boolean }>()
let activeThumbnails = 0
let pendingOriginalReleases = 0
let pendingOriginalRelease = Promise.resolve()
const thumbnailQueue: ThumbnailJob[] = []

function fileSize(filePath: string): Promise<number> {
  return new Promise((resolve, reject) => wx.getFileSystemManager().getFileInfo({
    filePath, success: result => resolve(result.size), fail: reject,
  }))
}

export function retainThumbnailDisplay(path: string): () => void {
  if (/^https?:\/\//i.test(path)) return () => {}
  displayedPaths.set(path, (displayedPaths.get(path) ?? 0) + 1)
  return () => {
    const count = displayedPaths.get(path) ?? 0
    if (count > 1) displayedPaths.set(path, count - 1)
    else displayedPaths.delete(path)
  }
}

let checkedOriginalJournal = false

function isThumbnailOriginal(filePath: string): boolean {
  const root = wx.env?.USER_DATA_PATH
  if (!root || !filePath.startsWith(`${root}/`)) return false
  return /^ours-thumbnail-original-[a-z0-9]+-[a-z0-9]+$/.test(filePath.slice(root.length + 1))
}

function recoverThumbnailOriginal(): void {
  if (checkedOriginalJournal) return
  checkedOriginalJournal = true
  try {
    wx.getStorage({
      key: THUMBNAIL_CLEANUP_PENDING_KEY,
      success: ({ data }) => {
        if (!wx.env?.USER_DATA_PATH) return
        const clear = () => wx.removeStorage({ key: THUMBNAIL_CLEANUP_PENDING_KEY })
        if (typeof data !== 'string' || !isThumbnailOriginal(data)) { clear(); return }
        wx.getFileSystemManager().unlink?.({
          filePath: data, success: clear,
          fail: error => {
            if (/no such file/i.test(error.errMsg)) clear()
          },
        })
      },
    })
  } catch { /* Leave a legacy marker for the next launch. */ }
}

function releaseDownloadedOriginal(filePath: string): Promise<void> {
  return new Promise<void>(resolve => {
    const fs = wx.getFileSystemManager()
    if (!fs.unlink) { resolve(); return }
    fs.unlink({ filePath, complete: () => resolve() })
  }).catch(() => {})
}

function releaseDownloadOwnership(path: string, ownership: { count: number; shared: boolean }): void {
  if (--ownership.count === 0) downloadingPaths.delete(path)
}

function queueOriginalRelease(path: string, ownership: { count: number; shared: boolean }): void {
  // 缩略图可先返回。清理慢时跳过超出容量的原图，交给临时文件生命周期处理。
  if (ownership.shared || pendingOriginalReleases >= THUMBNAIL_CONCURRENCY) return
  pendingOriginalReleases++
  ownership.count++
  pendingOriginalRelease = pendingOriginalRelease.then(() => {
    // 等待期间，同一路径可能被其他下载或组件使用。
    if (!ownership.shared && !displayedPaths.has(path) && !Array.from(thumbnails.values()).includes(path)) {
      return releaseDownloadedOriginal(path)
    }
  }).finally(() => {
    pendingOriginalReleases--
    releaseDownloadOwnership(path, ownership)
  })
}

function cloudThumbnailUrl(src: string, maxEdge: number): string | undefined {
  // Keep the signed query intact when requesting image processing.
  const match = /^(https:\/\/[^/?#]+(?:\.tcb\.qcloud\.(?:la|com)|\.cos\.[a-z0-9-]+\.myqcloud\.com)\/[^?#]+)(\?[^#]*)?/i.exec(src)
  if (!match) return undefined
  if (/\.gif$/i.test(match[1]) || !Number.isInteger(maxEdge) || maxEdge <= 0 || /[?&]imageMogr2\//i.test(src)) return src
  return `${match[0]}${match[2] ? '&' : '?'}imageMogr2/thumbnail/${maxEdge}x${maxEdge}/quality/76/format/webp`
}

async function generateThumbnail(job: ThumbnailJob): Promise<{ path: string; cache?: boolean }> {
  const { src, maxEdge } = job
  if (!job.consumers) return { path: '' }
  if (!wx.compressImage || !wx.getFileSystemManager || !wx.downloadFile) return { path: src }
  let localPath = ''
  let ownership: { count: number; shared: boolean } | undefined
  try {
    const download = await new Promise<WechatMiniprogram.DownloadFileSuccessCallbackResult>((resolve, reject) => {
      const task = wx.downloadFile({ url: src, timeout: 8000, success: resolve, fail: reject })
      job.abort = () => task?.abort?.()
    }).finally(() => { job.abort = undefined })
    if (!job.consumers || download.statusCode !== 200 || !download.tempFilePath) return { path: src }
    localPath = download.tempFilePath
    ownership = downloadingPaths.get(localPath)
    if (ownership) {
      ownership.count++
      ownership.shared = true
    } else {
      ownership = { count: 1, shared: false }
      downloadingPaths.set(localPath, ownership)
    }
    const [original, originalBytes] = await Promise.all([
      wx.getImageInfo({ src: localPath }), fileSize(localPath),
    ])
    if (!job.consumers) return { path: src }
    const fallback = { path: localPath, cache: true }
    if (!Number.isSafeInteger(originalBytes) || originalBytes <= 0 ||
        !Number.isSafeInteger(original.width) || original.width <= 0 ||
        !Number.isSafeInteger(original.height) || original.height <= 0) return fallback
    const originalEdge = Math.max(original.width, original.height)
    if (originalEdge <= maxEdge) {
      return { path: localPath, cache: true }
    }
    if (original.type === 'gif') return fallback
    const edge = Math.min(originalEdge, maxEdge)
    const { tempFilePath } = await wx.compressImage({
      src: localPath,
      quality: 76,
      ...(original.width >= original.height ? { compressedWidth: edge } : { compressedHeight: edge }),
    })
    if (!job.consumers || !tempFilePath) return fallback
    const [thumbnail, thumbnailBytes] = await Promise.all([
      wx.getImageInfo({ src: tempFilePath }), fileSize(tempFilePath),
    ])
    if (job.consumers && Number.isSafeInteger(thumbnailBytes) && thumbnailBytes > 0 && thumbnailBytes < originalBytes &&
        Number.isSafeInteger(thumbnail.width) && thumbnail.width > 0 && thumbnail.width <= maxEdge &&
        Number.isSafeInteger(thumbnail.height) && thumbnail.height > 0 && thumbnail.height <= maxEdge) {
      if (tempFilePath !== localPath && !download.filePath) queueOriginalRelease(localPath, ownership)
      return { path: tempFilePath, cache: true }
    }
  } catch {} finally {
    if (ownership) releaseDownloadOwnership(localPath, ownership)
  }
  return { path: localPath || src, cache: !!localPath }
}

export function invalidateThumbnail(src: string, maxEdge: number, failedPath: string): void {
  const key = JSON.stringify([src.startsWith('cloud://') ? peekCachedUrl(src) : src, maxEdge])
  if (thumbnails.get(key) === failedPath) thumbnails.delete(key)
}

function startThumbnail(job: ThumbnailJob): void {
  activeThumbnails++
  void generateThumbnail(job).then(({ path, cache }) => {
    if (pendingThumbnails.get(job.key) === job) {
      pendingThumbnails.delete(job.key)
      if (cache) {
        thumbnails.set(job.key, path)
        if (thumbnails.size > THUMBNAIL_CACHE_SIZE) thumbnails.delete(thumbnails.keys().next().value!)
      }
    }
    job.finish(path)
  }).finally(() => {
    activeThumbnails--
    const next = thumbnailQueue.shift()
    if (next) startThumbnail(next)
  })
}

export function requestThumbnail(src: string, maxEdge: number): { result: Promise<string>; cancel(): void } {
  recoverThumbnailOriginal()
  if (src.startsWith('cloud://')) {
    let cancelled = false
    let local: ReturnType<typeof requestThumbnail> | undefined
    let finish!: (path: string) => void
    const result = new Promise<string>(resolve => { finish = resolve })
    void resolveCloudUrlBatched(src).then(url => {
      if (cancelled) return ''
      if (!url || url.startsWith('cloud://')) return ''
      local = requestThumbnail(url, maxEdge)
      return local.result
    }).then(finish, () => finish(''))
    return {
      result,
      cancel() {
        cancelled = true
        local?.cancel()
        finish('')
      },
    }
  }
  const cloudPreview = cloudThumbnailUrl(src, maxEdge)
  if (cloudPreview) return { result: Promise.resolve(cloudPreview), cancel() {} }
  const key = JSON.stringify([src, maxEdge])
  const immediate = /^https:\/\//i.test(src) ? thumbnails.get(key) : src
  if (immediate !== undefined) return { result: Promise.resolve(immediate), cancel() {} }
  let pending = pendingThumbnails.get(key)
  if (pending) {
    pending.consumers++
  } else {
    let finish!: (path: string) => void
    const result = new Promise<string>(resolve => { finish = resolve })
    pending = { key, src, maxEdge, consumers: 1, result, finish }
    pendingThumbnails.set(key, pending)
    if (activeThumbnails < THUMBNAIL_CONCURRENCY) startThumbnail(pending)
    else thumbnailQueue.push(pending)
  }
  const job = pending
  let cancelled = false
  return {
    result: job.result,
    cancel() {
      if (cancelled || pendingThumbnails.get(key) !== job) return
      cancelled = true
      if (--job.consumers > 0) return
      pendingThumbnails.delete(key)
      const index = thumbnailQueue.indexOf(job)
      if (index >= 0) thumbnailQueue.splice(index, 1)
      job.finish('')
      job.abort?.()
    },
  }
}
