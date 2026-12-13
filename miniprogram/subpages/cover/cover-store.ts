import { callOurs } from '../../services/cloud-api'
import { applyCoupleCoverUpdate, bootstrapSession, captureCoupleWriteSession, getSession, getVerifiedReadySession } from '../../services/session'
import { getMoment, isCoupleCoverSupported, listMomentsPage, resolveCloudUrl, todayKey, type MomentsCursor } from '../../services/store'
import type { BootstrapResult, Couple, CoupleCover, CoverFrame, Moment } from '../../services/types'
import { fallbackUploadCleanup, forgetUploadHolds, holdUpload, releaseUpload, scheduleCleanup } from '../../services/upload-cleanup'
import { invalidateCachedUrl, resolveCloudUrls } from '../../utils/cloud-url-cache'
import { invalidateCoupleCoverUrl } from '../../utils/couple-cover'
import { requestThumbnail } from '../../utils/media-url'
import { momentDateOf, UNKNOWN_MOMENT_DATE } from '../../utils/moment-time'
import { verifyCoverImage, type CoverImage, type ImageJob } from './cover-image'

export type PickMoment = {
  mode: 'pick-moment'; momentId: string; imageFileID: string; previewUrl: string; date: string; excerpt: string
}
export type AlbumPhoto = PickMoment & { key: string; thumbnailID: string; failed?: boolean }
export type AlbumPage = {
  photos: AlbumPhoto[]; cursor?: MomentsCursor | null; skip: number; version?: number; day?: string; hasMore: boolean; missed: number
  total?: number; reset?: boolean
}
export type Frames = { home: CoverFrame; profile: CoverFrame }
export type Change = { mode: 'clear' } | ({ mode: 'frame'; fileID: string } & Frames) |
  ({ mode: 'set'; image: CoverImage; origin?: PickMoment } & Frames)
type Receipt = { ok: true; applied: boolean; couple: Couple } | { ok: false; conflict: true; couple: Couple; message: string }
type Pending = { change: Change; expectedVersion: number; writeId: string; uploaded?: string; conflictVersion?: number }
type Owner = { openid: string; coupleId: string }
type Operation = ImageJob & { sent: boolean }
const stale = () => new Error('空间身份已变化，请重新进入扉页')
const missing = () => new Error('这张照片暂时不可用，请重新选择')
const validId = (id?: string) => !!id && /^[\w-]{1,128}$/.test(id)
const nonce = () => Math.random().toString(36).slice(2, 12) || '0'
const writeId = () => `cover:${Date.now()}:${nonce()}`

function inSpace(id: string, coupleId: string) {
  if (typeof id !== 'string' || id.length > 2048 || !/^cloud:\/\/[\w.-]+\//.test(id) || /[\s?#\\]/.test(id)) return false
  const path = id.slice(id.indexOf('/', 8) + 1)
  try {
    return path.startsWith(`moments/${coupleId}/`) && path.split('/').every(part => {
      const value = decodeURIComponent(part)
      return !!value && value !== '.' && value !== '..' && !/[/\\%\u0000-\u001f]/.test(value)
    })
  } catch { return false }
}

function isPhoto(id: string, coupleId: string) {
  return inSpace(id, coupleId) && !/\/(videos|voices|previews|picks)\//i.test(id.slice(id.indexOf('/', 8) + 1 + `moments/${coupleId}`.length)) &&
    !/\.(mp4|mov|m4v|webm|avi|mkv|3gp|mp3|m4a|aac|wav)$/i.test(id)
}

function photoIds(moment: Moment | null, space: string) {
  if (!moment || !validId(moment.id) || moment.kind === 'system' || moment.capsuleLocked ||
      (moment.unlockDate && moment.unlockDate > todayKey())) return []
  const live = Array.isArray(moment.livePhotos) ? moment.livePhotos.filter(Boolean) : []
  const videos = new Set([...(Array.isArray(moment.videos) ? moment.videos : []), ...live.map(photo => photo.video)])
  const covers = live.filter(item => inSpace(item.video, space) && inSpace(item.cover, space) &&
    item.video.slice(0, item.video.indexOf('/', 8)) === item.cover.slice(0, item.cover.indexOf('/', 8)))
  const files = [...(Array.isArray(moment.images) ? moment.images : []), ...covers.map(item => item.cover)]
  return Array.from(new Set(files)).filter(id => isPhoto(id, space) && !videos.has(id))
}

function pick(moment: Moment, imageFileID: string, previewUrl: string): PickMoment {
  const date = momentDateOf(moment)
  return { mode: 'pick-moment', momentId: moment.id, imageFileID, previewUrl,
    date: date === UNKNOWN_MOMENT_DATE ? '' : date,
    excerpt: Array.from((moment.content || '').trim()).slice(0, 28).join('') }
}

// 旧记录可能没有单独存缩略图。仅允许云端缩放，绝不回退到下载原图做本地压缩。
async function thumbnail(url: string) {
  if (!/^https:\/\/[^/?#]+(?:\.tcb\.qcloud\.(?:la|com)|\.cos\.[a-z0-9-]+\.myqcloud\.com)\//i.test(url)) return ''
  const preview = await requestThumbnail(url, 360).result
  return /[?&]imageMogr2\/thumbnail\//i.test(preview) ? preview : ''
}

export async function loadPhotoPage(store: CoverStore, current: () => boolean, previous?: AlbumPage): Promise<AlbumPage> {
  const space = store.requireCouple().id
  const live = () => current() && !!store.current()
  let reset = false
  const read = (page?: AlbumPage) => listMomentsPage({ mediaFilter: 'image', photoAlbum: true, fresh: true, limit: 12,
    ...(!page || page.cursor
      ? { cursor: page?.cursor ?? null, expectedTimelineVersion: page?.version, expectedDate: page?.day,
          ...(page?.cursor && page.total !== undefined ? { knownTotal: page.total } : {}) }
      : { skip: page.skip }),
  })
  let response = await read(previous)
  if (!live()) throw stale()
  if (response.timelineChanged || (previous?.version != null && response.timelineVersion !== previous.version) ||
      (previous?.day && previous.day !== todayKey())) {
    previous = undefined
    reset = true
    response = await read()
    if (!live()) throw stale()
  }
  if (response.timelineChanged || !Array.isArray(response.items)) throw new Error('回忆有更新，请重新加载')
  const before = previous?.photos || []
  const seen = new Set(before.map(photo => photo.key))
  const candidates = response.items.flatMap(moment => photoIds(moment, space).flatMap(id => {
    const key = `${moment.id}:${id}`
    if (seen.has(key)) return []
    seen.add(key)
    const small = moment.imagePreviews?.find(row => row?.image === id && inSpace(row.fileID, space) &&
      row.fileID.slice(row.fileID.indexOf('/', 8) + 1).startsWith(`moments/${space}/previews/`))?.fileID
    return [{ key, moment, id, small }]
  }))
  const urls = await resolveCloudUrls(candidates.map(row => row.small || row.id))
  if (!live()) throw stale()
  const batch = await Promise.all(candidates.map(async ({ key, moment, id, small }) => {
    const url = urls[small || id]
    if (!url) return null
    const preview = small ? url : await thumbnail(url)
    return { key, thumbnailID: small || id, ...pick(moment, id, preview) }
  }))
  if (!live()) throw stale()
  const valid = batch.filter((row): row is AlbumPhoto => !!row)
  const scanned = response.scannedCount ?? response.items.length
  if (response.hasMore && (!scanned || (response.nextCursor && previous?.cursor?.id === response.nextCursor.id))) {
    throw new Error('回忆暂时没能翻页，请重试')
  }
  const total = !(response as { totalUnconfirmed?: boolean }).totalUnconfirmed && typeof response.total === 'number'
    ? response.total : previous?.total
  return { photos: before.concat(valid), cursor: response.nextCursor, hasMore: response.hasMore,
    version: response.timelineVersion, day: response.cachedDate, skip: (previous?.skip || 0) + scanned,
    missed: (previous?.missed || 0) + batch.length - valid.length,
    ...(total !== undefined ? { total } : {}),
    ...(reset ? { reset: true } : {}) }
}

// 详情页交来的 URL 可能是缩图或已过期。重新确认照片仍属于这个未锁定的回忆。
export async function readOriginal(store: CoverStore, selection: PickMoment, current: () => boolean) {
  const space = store.requireCouple().id
  const { momentId, imageFileID } = selection
  if (selection.mode !== 'pick-moment' || !validId(momentId) || !isPhoto(imageFileID, space)) throw missing()
  const moment = await getMoment(momentId, { fresh: true })
  if (!current() || !store.current()) throw stale()
  if (!moment || moment.id !== momentId || !photoIds(moment, space).includes(imageFileID)) throw missing()
  const src = await resolveCloudUrl(imageFileID)
  if (!current() || !store.current()) throw stale()
  if (!src || /[?&]imageMogr2\//i.test(src)) { invalidateCachedUrl(imageFileID); throw missing() }
  return { src, origin: pick(moment, imageFileID, '') }
}

export function chooseAlbumPhoto(): Promise<string> {
  return new Promise((resolve, reject) => wx.chooseMedia({
    count: 1, mediaType: ['image'], sourceType: ['album'], sizeType: ['original'],
    success: res => {
      const file = res.tempFiles?.[0]
      if (file?.tempFilePath && file.fileType !== 'video') resolve(file.tempFilePath)
      else reject(missing())
    },
    fail: err => /cancel/i.test(err.errMsg) ? resolve('') : reject(new Error('相册暂时打不开，请再试一次')),
  }))
}

export function sourceTicket(cover?: CoupleCover | null) {
  if (cover?.source !== 'moment' || !validId(cover.sourceMomentId)) return ''
  const date = /^\d{4}-\d{2}-\d{2}$/.test(cover.sourceDate || '') ? cover.sourceDate!.replace(/-/g, '.') : ''
  return [date, cover.sourceExcerpt?.trim()].filter(Boolean).join(' · ') || '扉页背后的那一天'
}

export function openSource(store: CoverStore, cover: CoupleCover, alive: () => boolean, fail: () => void) {
  const id = cover.sourceMomentId, photo = cover.sourceImageFileID
  const isCurrent = () => {
    const active = store.current()?.cover
    return alive() && active?.fileID === cover.fileID && active.sourceMomentId === id && active.sourceImageFileID === photo
  }
  if (!sourceTicket(cover) || !id || !isCurrent()) return fail()
  try {
    wx.navigateTo({ url: `/pages/moment-detail/moment-detail?id=${encodeURIComponent(id)}&fromAlbumPhoto=1`,
      success: ({ eventChannel }) => {
        if (photo && isCurrent()) eventChannel.emit('albumOriginalPhoto', id, photo, isCurrent)
      }, fail })
  } catch { fail() }
}

function retire(owner: Owner, fileID: string, published: boolean) {
  try { releaseUpload(owner, fileID, published) } catch {
    if (published) forgetUploadHolds(owner, [fileID])
    else void fallbackUploadCleanup(owner, [fileID]).catch(() => {})
  }
  const session = getVerifiedReadySession()
  if (!published && session?.openid === owner.openid && session.coupleId === owner.coupleId) void scheduleCleanup()
}

async function probeUploaded(fileID: string, job: Operation): Promise<boolean> {
  try {
    const getTempFileURL = wx.cloud?.getTempFileURL
    if (typeof getTempFileURL !== 'function') return true
    const result = await getTempFileURL({ fileList: [fileID] })
    if (!job.current()) return false
    const item = result?.fileList?.find(row => row?.fileID === fileID)
    return !!item?.tempFileURL && (item.status === undefined || item.status === 0)
  } catch {
    return true
  }
}

function isMissingUploadedError(error: unknown): boolean {
  const failure = error as { message?: string; business?: boolean } | undefined
  const msg = failure?.message || ''
  return !!failure?.business && /媒体文件无法读取|媒体文件大小无法核验|文件不存在|不可读|已失效|not\s*exist/i.test(msg)
}

function upload(owner: Owner, path: string, cloudPath: string, job: Operation): Promise<string> {
  return new Promise((resolve, reject) => {
    let settled = false
    let received = ''
    let abort: (() => void) | undefined
    const finish = () => { settled = true; clearTimeout(timer); job.cancel = undefined }
    const fail = () => {
      if (settled) return
      finish()
      reject(new Error('照片上传未完成，请再试一次'))
    }
    const cancel = () => { fail(); try { abort?.() } catch {} }
    const timer = setTimeout(cancel, 45000)
    job.cancel = cancel
    try {
      const task = wx.cloud.uploadFile({ cloudPath, filePath: path, fail, success: ({ fileID }) => {
        if (!/^cloud:\/\/[^/\s]+\//.test(fileID) || fileID.slice(fileID.indexOf('/', 8) + 1) !== cloudPath) return fail()
        if (received) return
        received = fileID
        try { holdUpload(owner, fileID) } catch {
          void fallbackUploadCleanup(owner, [fileID]).catch(() => {})
          return fail()
        }
        if (settled || !job.current()) { retire(owner, fileID, false); return fail() }
        finish()
        resolve(fileID)
      } })
      abort = () => task?.abort?.()
    } catch { fail() }
  })
}

export type SaveState = 'idle' | 'uncertain' | 'retry' | 'conflict' | 'done'

export class CoverStore {
  private readonly visit = captureCoupleWriteSession()
  private readonly owner: Owner = { openid: getSession()!.openid, coupleId: this.visit.coupleId }
  private pending?: Pending
  private operation?: Operation
  private expired = false
  state: SaveState = 'idle'

  current(): Couple | undefined {
    const session = this.visit.getCurrent(), couple = session?.couple
    if (this.expired || !session || session !== getVerifiedReadySession() || !session.coupleCoverSupported || !isCoupleCoverSupported() ||
        !couple || session.openid !== this.owner.openid || session.coupleId !== this.owner.coupleId || couple.id !== session.coupleId ||
        !couple.memberA?.openid || !couple.memberB?.openid || couple.memberA.openid === couple.memberB.openid ||
        session.role !== this.visit.role || (session.role === 'A' ? couple.memberA : couple.memberB).openid !== session.openid ||
        (couple.status && couple.status !== 'active') || !validId(couple.id) || !Number.isSafeInteger(couple.coverVersion) ||
        couple.coverVersion! < 0 || couple.cover === undefined) return
    return couple
  }

  requireCouple() {
    const couple = this.current()
    if (!couple) throw stale()
    return couple
  }

  // 通用 bootstrapSession 对迟到的低版本会保留缓存。写入和丢回执查证必须看到这次返回的真实版本。
  async confirm(current: () => boolean = () => true) {
    this.requireCouple()
    const response = await callOurs<BootstrapResult>('bootstrap')
    if (!current()) throw stale()
    const local = this.requireCouple(), next = response?.couple
    if (response?.status !== 'ready' || response.openid !== this.owner.openid || response.role !== this.visit.role ||
        response.capabilities?.coupleCover !== true || next?.id !== this.owner.coupleId ||
        next.memberA?.openid !== local.memberA.openid || next.memberB?.openid !== local.memberB?.openid ||
        (next.status && next.status !== 'active')) {
      this.expired = true
      throw stale()
    }
    if (next.cover === undefined || !Number.isSafeInteger(next.coverVersion) || next.coverVersion! < local.coverVersion! ||
        typeof next.coverWriteId !== 'string' || !applyCoupleCoverUpdate(next, this.visit)) {
      throw new Error('扉页版本未能确认，请重试')
    }
    return this.requireCouple()
  }

  get canOverwrite() {
    const change = this.pending?.change, couple = this.current()
    return !!change && !!couple && this.state === 'conflict' && this.pending?.conflictVersion === couple.coverVersion &&
      (change.mode !== 'frame' || change.fileID === couple.cover?.fileID)
  }

  get canCancel() { return !!this.operation && !this.operation.sent }
  get needsUpload() { return this.pending?.change.mode === 'set' && !this.pending.uploaded }

  confirmClear(): Promise<boolean> {
    return new Promise(resolve => {
      const cancel = () => resolve(false)
      if (!this.current()?.cover || this.state !== 'idle') return cancel()
      try {
        wx.showModal({ title: '恢复纯净纸面？', content: '会同时恢复两个人的纸面，不会删除原回忆。', confirmText: '恢复纸面',
          success: result => resolve(result.confirm === true), fail: cancel })
      } catch { cancel() }
    })
  }

  private close(published: boolean) {
    const fileID = this.pending?.uploaded
    this.pending = undefined
    this.state = published ? 'done' : 'idle'
    if (fileID) retire(this.owner, fileID, published)
    return this.state
  }

  // 退到后台时保留已经发出的写入，回来先查证。退出页面交给服务端延迟检查引用。
  pause() {
    const job = this.operation
    if (!job) return
    this.operation = undefined
    job.cancel?.()
    if (job.sent) this.state = 'uncertain'
    else if (this.state === 'idle') this.close(false)
  }

  discard() {
    this.pause()
    this.close(false)
  }

  private conflict(couple: Couple) {
    this.pending!.conflictVersion = couple.coverVersion
    this.state = 'conflict'
    return this.state
  }

  // 仅在全新的 bootstrap 身份校验通过后调用。相同版本并不证明前一次已失败。
  reconcile(couple: Couple): SaveState {
    if (this.current() !== couple) throw stale()
    const request = this.pending
    if (!request || this.operation) return this.state
    if (couple.coverWriteId === request.writeId && couple.coverVersion === request.expectedVersion + 1) {
      if (!applyCoupleCoverUpdate(couple, this.visit)) throw stale()
      return this.close(true)
    }
    if (couple.coverVersion! > request.expectedVersion) return this.conflict(couple)
    if (this.state === 'uncertain' && couple.coverVersion === request.expectedVersion) this.state = 'retry'
    return this.state
  }

  async save(change: Change, expectedVersion: number, onDispatch?: () => void) {
    if (this.operation || this.pending || this.state !== 'idle') throw new Error('请先确认上次保存的结果')
    this.requireCouple()
    this.pending = { change, expectedVersion, writeId: writeId() }
    return this.send(onDispatch)
  }

  async resume(onDispatch?: () => void) {
    if (this.operation || !this.pending || (this.state !== 'retry' && !this.canOverwrite)) throw new Error('请先查看最新扉页')
    const fromConflict = this.state === 'conflict'
    if (fromConflict) {
      this.pending.expectedVersion = this.pending.conflictVersion!
      this.pending.writeId = writeId()
      this.state = 'idle'
    }
    return this.send(onDispatch, fromConflict)
  }

  private async send(onDispatch?: () => void, fromConflict = false): Promise<SaveState> {
    const pending = this.pending!
    const { change } = pending
    const hadUploaded = !!pending.uploaded
    let reuploadUsed = false
    const job: Operation = { sent: false, current: () => this.operation === job && !!this.current() }
    this.operation = job
    const check = () => { if (!job.current()) throw stale() }
    try {
      while (true) {
        const { expectedVersion, writeId: currentWriteId } = pending
        check()
        const couple = await this.confirm(job.current)
        check()
        const coupleId = couple.id
        if (couple.coverWriteId === currentWriteId && couple.coverVersion === expectedVersion + 1) {
          if (!applyCoupleCoverUpdate(couple, this.visit)) throw stale()
          return this.close(true)
        }
        if (couple.coverVersion !== expectedVersion || (change.mode === 'frame' && couple.cover?.fileID !== change.fileID)) {
          return this.conflict(couple)
        }
        const payload: Record<string, unknown> = { coupleId, mode: change.mode, expectedVersion, writeId: currentWriteId }
        if (change.mode === 'set') {
          const { origin, image } = change
          if (pending.uploaded && fromConflict && !reuploadUsed) {
            const readable = await probeUploaded(pending.uploaded, job)
            check()
            if (!readable) {
              const dead = pending.uploaded
              pending.uploaded = undefined
              reuploadUsed = true
              retire(this.owner, dead, false)
            }
          }
          if (!pending.uploaded) {
            await verifyCoverImage(image, job)
            check()
            const cloudPath = `covers/${coupleId}/${Date.now()}_${nonce()}.jpg`
            const intent = await callOurs<{ cloudPath: string }>('registerUploadIntent', { coupleId, cloudPath })
            check()
            if (intent?.cloudPath !== cloudPath) throw new Error('上传登记未完成，请重试')
            const fileID = await upload(this.owner, image.path, cloudPath, job)
            if (!job.current()) { retire(this.owner, fileID, false); throw stale() }
            pending.uploaded = fileID
          }
          payload.cover = { schemaVersion: 1, fileID: pending.uploaded, width: image.width, height: image.height,
            bytes: image.bytes, home: change.home, profile: change.profile,
            ...(origin ? { source: 'moment', sourceMomentId: origin.momentId, sourceImageFileID: origin.imageFileID } : { source: 'album' }) }
        } else if (change.mode === 'frame') payload.cover = { home: change.home, profile: change.profile }
        check()
        onDispatch?.()
        job.sent = true
        let result: Receipt
        try {
          result = await callOurs<Receipt>('updateCoupleCover', payload)
        } catch (error) {
          if (hadUploaded && !reuploadUsed && change.mode === 'set' && job.current() && isMissingUploadedError(error)) {
            const dead = pending.uploaded
            pending.uploaded = undefined
            reuploadUsed = true
            job.sent = false
            pending.writeId = writeId()
            if (dead) retire(this.owner, dead, false)
            continue
          }
          throw error
        }
        check()
        const next = result?.couple
        if (!next || (result.ok !== true && result.conflict !== true) ||
            (result.ok && !(change.mode === 'clear' && result.applied === false && next.cover === null && next.coverVersion === expectedVersion) &&
              (next.coverWriteId !== currentWriteId || next.coverVersion !== expectedVersion + 1))) throw new Error('保存结果待确认')
        if (!applyCoupleCoverUpdate(next, this.visit)) {
          const latest = this.requireCouple()
          if (latest.coverVersion! > expectedVersion) return this.conflict(latest)
          throw stale()
        }
        if (couple.cover?.fileID && couple.cover.fileID !== next.cover?.fileID) invalidateCoupleCoverUrl(couple.cover.fileID)
        if (!result.ok) return this.conflict(next)
        return this.close(true)
      }
    } catch (error) {
      if (this.operation !== job) throw stale()
      const failure = error as Error & { business?: boolean; resultUncertain?: boolean }
      if (job.sent && this.current() && (failure?.resultUncertain || !failure?.business || /timeout|超时/i.test(failure.message))) {
        this.state = 'uncertain'
        return this.state
      }
      if (this.state !== 'retry' || job.sent || !this.current()) this.close(false)
      throw error
    } finally { if (this.operation === job) this.operation = undefined }
  }
}

export async function refreshCover(store?: CoverStore, current?: () => boolean) {
  if (store && (store.state === 'uncertain' || store.state === 'retry')) return { store, couple: await store.confirm(current) }
  const prior = getSession()?.status === 'ready' ? captureCoupleWriteSession() : undefined
  const session = await bootstrapSession({ confirmIdentity: true, rejectStale: true })
  if (session !== getVerifiedReadySession() || (prior && prior.getCurrent() !== session)) throw stale()
  if (!session.coupleCoverSupported) throw new Error('当前空间暂不支持扉页')
  if (!session.couple?.memberB?.openid) throw new Error('双方绑定后才能更换扉页')
  const active = store || new CoverStore()
  const couple = active.requireCouple()
  return { store: active, couple }
}
