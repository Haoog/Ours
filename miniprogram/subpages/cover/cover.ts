import { daysBetween, getRelationshipMembers } from '../../services/store'
import { captureCoupleWriteSession, getSession } from '../../services/session'
import { getThemeColor, getThemeId, getThemeStyle, subscribeThemeChange, syncTheme } from '../../services/theme'
import type { Couple, CoupleCover, CoverFrame } from '../../services/types'
import { invalidateCachedUrl, peekCachedUrl, resolveCloudUrls } from '../../utils/cloud-url-cache'
import { computeCoverImageLayout, defaultCoverFrame, invalidateCoupleCoverUrl, normalizeCoverFrame,
  peekCoupleCoverUrl, resolveCoupleCoverUrl } from '../../utils/couple-cover'
import { lightHaptic } from '../../utils/haptics'
import { prepareCoverImage, type CoverImage, type ImageJob } from './cover-image'
import { chooseAlbumPhoto, CoverStore, loadPhotoPage, openSource, readOriginal, refreshCover, sourceTicket,
  type AlbumPage, type AlbumPhoto, type Change, type Frames, type PickMoment, type SaveState } from './cover-store'

type Slot = keyof Frames
type Target = Slot | 'both'
type Screen = 'overview' | 'photos' | 'edit'
type Tile = { key: string; src: string; date: string; failed?: boolean }
type Draft = { width: number; height: number; version: number; frames: Frames; fileID?: string; image?: CoverImage; origin?: PickMoment }
type Point = { clientX: number; clientY: number }
type Drag =
  | { mode: 'drag'; start: Point; unit: number; slot: Slot; layout: ReturnType<typeof computeCoverImageLayout> }
  | { mode: 'pinch'; startDistance: number; startScale: number; unit: number; slot: Slot }
const TILE_WINDOW_SIZE = 48
const toTile = (photo: AlbumPhoto): Tile => ({ key: photo.key, src: photo.failed ? '' : photo.previewUrl, date: photo.date, ...(photo.failed ? { failed: true } : {}) })
const distance = (a: Point, b: Point) => Math.hypot(b.clientX - a.clientX, b.clientY - a.clientY)
type Avatar = { slot: number; src: string; initial: string; name: string }
const boxes = { home: [434, 200], profile: [676, 280] } as const
const targets = [{ id: 'both', label: '联动调整' }, { id: 'home', label: '首页' }, { id: 'profile', label: '我们页' }]
const tip = (title: string) => wx.showToast({ title, icon: 'none' })
const top = () => wx.pageScrollTo?.({ scrollTop: 0, duration: 0 })
function message(error: unknown, fallback: string) {
  const text = (error as Error)?.message
  return text && /^[\u4e00-\u9fa5，。 、0-9KiB]{1,42}$/.test(text) ? text : fallback
}

function originalFrame(width: number, height: number) {
  const frame = defaultCoverFrame(width, height)
  if (height > width) frame.fit = 'contain'
  return frame
}
function layout(draft: Draft, slot: Slot) {
  const [w, h] = boxes[slot]
  return computeCoverImageLayout(draft.frames[slot], draft.width, draft.height, w, h)
}
function soft(draft: Draft, slot: Slot, rendered: ReturnType<typeof layout>) {
  const frame = draft.frames[slot], [w, h] = boxes[slot]
  return frame.fit === 'fill' && frame.scale > 1 && Math.min(w * draft.width / rendered.width, h * draft.height / rendered.height) < 220
}
function coverStyle(cover: CoupleCover) {
  return computeCoverImageLayout(cover.profile, cover.width, cover.height, 624, 260).style
}

Page({
  data: {
    themeStyle: getThemeStyle(), darkStyle: '', darkPreviewLabel: getThemeId() === 'darkroom' ? '预览暖纸效果' : '预览暗房效果', accent: getThemeColor('--c-accent'),
    screen: 'overview' as Screen, ready: false, loading: true, busy: '', error: '', navigating: false,
    hasCover: false, coverSrc: '', coverStyle: '', coverFailed: false, ticket: '', firstTicket: false,
    days: 0, people: [] as Avatar[], tiles: [] as Tile[], more: false, prevWindow: false, missed: false,
    src: '', imageFailed: false, editingFrame: false, homeStyle: '', profileStyle: '', targets,
    target: 'both' as Target, fit: 'fill' as CoverFrame['fit'], zoom: 100, soft: false,
    homeInteractive: false, profileInteractive: false,
    state: 'idle' as SaveState, canOverwrite: false, latest: false, canCancel: false,
  },
  store: undefined as CoverStore | undefined,
  entry: undefined as ReturnType<typeof captureCoupleWriteSession> | undefined,
  channel: undefined as WechatMiniprogram.EventChannel | undefined,
  listener: undefined as ((pick: PickMoment) => void) | undefined,
  unbind: undefined as (() => void) | undefined,
  incoming: undefined as PickMoment | undefined,
  picker: undefined as { path?: string; failed?: boolean } | undefined,
  album: undefined as AlbumPage | undefined,
  windowStart: 0,
  draft: undefined as Draft | undefined,
  drag: undefined as Drag | undefined,
  frameTimer: undefined as ReturnType<typeof setTimeout> | undefined,
  frameLastAt: 0,
  pendingPatch: undefined as Partial<CoverFrame> | undefined,
  job: undefined as ImageJob | undefined,
  cover: null as CoupleCover | null,
  version: 0, cycle: 0, urlRevision: 0, visible: false, mounted: false, disposed: false,
  presentedTicket: false, leaving: false, requestedPick: false,

  onLoad() {
    if (getSession()?.status === 'ready') this.entry = captureCoupleWriteSession()
    this.channel = this.getOpenerEventChannel?.()
    this.listener = (selection: PickMoment) => {
      if (this.disposed || this.requestedPick || selection?.mode !== 'pick-moment' || this.data.screen !== 'overview') return
      this.requestedPick = true
      this.incoming = selection
      this.acceptPick()
    }
    this.channel?.on?.('pickMoment', this.listener)
  },
  onReady() {
    this.mounted = true
    this.acceptPick()
  },
  bindTheme() {
    this.unbind?.()
    const refresh = () => {
      if (!this.visible) return
      syncTheme(this)
      const darkroom = getThemeId() === 'darkroom'
      this.setData({ accent: getThemeColor('--c-accent'),
        darkPreviewLabel: darkroom ? '预览暖纸效果' : '预览暗房效果',
        darkStyle: this.data.darkStyle ? getThemeStyle(darkroom ? 'lavender' : 'darkroom') : '' })
    }
    refresh()
    this.unbind = subscribeThemeChange(refresh)
  },
  onShow() {
    this.visible = true
    this.leaving = false
    this.bindTheme()
    return this.refresh()
  },
  onSessionRecovered() {
    if (!this.visible || !this.store) return
    if (!this.store.current()) this.retire()
    else if (this.data.ready && !this.data.busy && this.store.current()?.coverVersion !== this.version) void this.refresh()
  },
  onHide() {
    this.visible = false
    ++this.cycle
    ++this.urlRevision
    this.unbind?.()
    this.unbind = undefined
    this.clearFrameThrottle()
    this.drag = undefined
    this.stopJob()
    this.store?.pause()
    this.setData({ ready: false, busy: '', navigating: false, canCancel: false, firstTicket: false })
  },
  onUnload() {
    this.disposed = true
    this.visible = false
    ++this.cycle
    this.unbind?.()
    if (this.listener) this.channel?.off?.('pickMoment', this.listener)
    this.clearFrameThrottle()
    this.stopJob()
    this.store?.discard()
    this.windowStart = 0
    this.draft = this.drag = this.album = this.incoming = this.picker = undefined
  },
  active(cycle: number) { return this.visible && !this.disposed && this.cycle === cycle },
  owns(cycle: number) {
    if (!this.active(cycle)) return false
    if (this.store?.current() && (!this.entry || this.entry.getCurrent())) return true
    this.retire()
    return false
  },
  retire() {
    ++this.cycle
    this.clearFrameThrottle()
    this.stopJob()
    this.store?.discard()
    this.cover = null
    this.windowStart = 0
    this.draft = this.drag = this.album = this.incoming = this.picker = undefined
    this.setData({ ready: false, loading: false, busy: '', navigating: false, screen: 'overview',
      src: '', coverSrc: '', hasCover: false, people: [], tiles: [], prevWindow: false, ticket: '',
      homeInteractive: false, profileInteractive: false, error: '空间身份已变化，请返回后重新进入' })
  },
  available() {
    return this.visible && this.data.ready && !this.data.loading && !this.data.busy && !this.data.navigating &&
      !this.leaving && this.owns(this.cycle)
  },
  async refresh() {
    if (!this.visible || this.data.busy) return
    const cycle = ++this.cycle
    this.setData({ loading: true, error: '', ready: false, navigating: false })
    try {
      const { store, couple } = await refreshCover(this.store, () => this.active(cycle))
      if (!this.active(cycle)) return
      this.store = store
      if (!this.owns(cycle)) return
      const state = store.reconcile(couple)
      if (state === 'done') return this.finish()
      this.paint(couple)
      this.setData({ ready: true, loading: false, state, canOverwrite: store.canOverwrite })
      if (this.draft && this.data.screen === 'edit') this.renderFrames()
      if (this.picker) {
        this.setData({ busy: '正在打开相册…' })
        return this.acceptPick()
      }
      if (this.data.screen === 'photos') return this.photos(true)
      this.acceptPick()
    } catch (error) {
      if (!this.active(cycle)) return
      if (this.store && !this.store.current()) return this.retire()
      this.setData({ ready: false, loading: false, error: message(error, '没能确认当前扉页，请重新连接') })
    }
  },
  paint(couple: Couple) {
    const previous = this.cover
    const cover = couple.cover || null
    this.cover = cover
    this.version = couple.coverVersion!
    if (previous && previous.fileID !== cover?.fileID) invalidateCoupleCoverUrl(previous.fileID)
    const { me, partner } = getRelationshipMembers()
    const members = [me, partner!]
    const people = members.map(({ nickname, avatarUrl }, i) => {
      const name = nickname?.trim() || (i ? 'TA' : '我')
      return { slot: i, name, initial: Array.from(name)[0], src: peekCachedUrl(avatarUrl) || '' }
    })
    const cycle = this.cycle
    this.setData({ days: daysBetween(couple.startDate), people, hasCover: !!cover,
      coverStyle: cover ? coverStyle(cover) : '', coverSrc: peekCoupleCoverUrl(cover) || '', coverFailed: false,
      ticket: sourceTicket(cover), firstTicket: !this.presentedTicket && !this.incoming })
    if (this.data.ticket && this.data.screen === 'overview' && !this.incoming) this.presentedTicket = true
    const avatars = members.map(member => member.avatarUrl || '')
    void resolveCloudUrls(avatars).then(urls => {
      if (this.owns(cycle)) this.setData({ people: people.map((person, i) => ({ ...person, src: urls[avatars[i]] || person.src })) })
    }).catch(() => {})
    ++this.urlRevision
    if (cover && !this.data.coverSrc) void this.readCover(false)
    else if (cover && this.draft?.fileID === cover.fileID) this.setData({ src: this.data.coverSrc })
  },
  async readCover(retry: boolean) {
    const cover = this.cover, cycle = this.cycle, revision = ++this.urlRevision
    if (!cover || !this.owns(cycle)) return
    this.setData({ coverFailed: false })
    const src = await resolveCoupleCoverUrl(cover, retry).catch(() => '')
    if (revision !== this.urlRevision || !this.owns(cycle) || this.store?.current()?.cover?.fileID !== cover.fileID) return
    this.setData({ coverSrc: src, coverFailed: !src })
    if (src && cover.fileID === this.draft?.fileID) {
      if (this.data.screen === 'edit') this.renderFrames({ src, imageFailed: false })
      else this.setData({ src, imageFailed: false })
    }
  },
  onAvatarError(e: WechatMiniprogram.BaseEvent) {
    const { index, src } = e.currentTarget.dataset
    if (this.visible && src && this.data.people[index]?.src === src) this.setData({ [`people[${index}].src`]: '' })
  },
  onImageError(e: WechatMiniprogram.BaseEvent) {
    const { src, draft } = e.currentTarget.dataset
    if (!src || !this.visible) return
    if (draft && this.data.src === src) this.setData({ imageFailed: true, homeInteractive: false, profileInteractive: false })
    if (this.cover && src === this.data.coverSrc) {
      invalidateCoupleCoverUrl(this.cover.fileID)
      this.setData({ coverSrc: '', coverFailed: true })
    }
  },
  onRetryCover() { if (this.available()) return this.readCover(true) },
  onTicket() {
    if (!this.available() || !this.cover || this.data.screen !== 'overview' || this.data.state !== 'idle') return
    const cycle = this.cycle
    this.setData({ navigating: true })
    openSource(this.store!, this.cover, () => !this.disposed && (this.cycle === cycle || (!this.visible && this.cycle === cycle + 1)), () => {
      if (this.active(cycle)) { this.setData({ navigating: false }); tip('回忆暂时打不开，请重试') }
    })
  },

  showWindow() {
    const album = this.album
    if (!album) return
    const slice = album.photos.slice(this.windowStart, this.windowStart + TILE_WINDOW_SIZE)
    this.setData({
      tiles: slice.map(toTile),
      prevWindow: this.windowStart > 0,
      more: album.hasMore || this.windowStart + slice.length < album.photos.length,
      missed: album.missed > 0 || album.photos.some((photo: AlbumPhoto) => photo.failed),
    })
  },
  async photos(reset: boolean) {
    if (!this.available() || this.data.state !== 'idle') return
    if (!reset && this.album && this.windowStart + this.data.tiles.length < this.album.photos.length) {
      this.windowStart += TILE_WINDOW_SIZE
      this.showWindow()
      top()
      return
    }
    if (!reset && this.album && !this.album.hasMore) return
    const cycle = this.cycle
    if (reset) {
      this.album = undefined
      this.windowStart = 0
      this.setData({ screen: 'photos', tiles: [], more: false, prevWindow: false, missed: false })
      top()
    }
    const previousCount = reset ? 0 : (this.album?.photos.length || 0)
    this.setData({ busy: '正在翻阅回忆…', error: '' })
    try {
      const page = await loadPhotoPage(this.store!, () => this.active(cycle), this.album)
      if (!this.owns(cycle)) return
      this.album = page
      const baseCount = page.reset ? 0 : previousCount
      if (page.reset) this.windowStart = 0
      if (baseCount >= this.windowStart + TILE_WINDOW_SIZE && page.photos.length > baseCount) {
        this.windowStart = baseCount
        this.showWindow()
        top()
        return
      }
      const windowEnd = Math.min(page.photos.length, this.windowStart + TILE_WINDOW_SIZE)
      const added = page.photos.slice(baseCount, windowEnd)
      const patch: Record<string, unknown> = {
        prevWindow: this.windowStart > 0,
        more: page.hasMore || windowEnd < page.photos.length,
        missed: page.missed > 0 || page.photos.some((photo: AlbumPhoto) => photo.failed),
      }
      if (page.reset || baseCount === 0) {
        if (added.length > 0 || this.data.tiles.length > 0) patch.tiles = added.map(toTile)
      } else {
        const baseIndex = baseCount - this.windowStart
        added.forEach((photo, i) => {
          patch[`tiles[${baseIndex + i}]`] = toTile(photo)
        })
      }
      this.setData(patch)
    } catch {
      if (this.owns(cycle)) this.setData({ error: '这页回忆暂时没能打开' })
    } finally { if (this.active(cycle)) this.setData({ busy: '' }) }
  },
  onPhotos() { return this.photos(true) },
  onMore() { return this.photos(!this.album) },
  onPrevWindow() {
    if (!this.available() || !this.album || this.data.screen !== 'photos' || this.windowStart <= 0) return
    this.windowStart = Math.max(0, this.windowStart - TILE_WINDOW_SIZE)
    this.showWindow()
    top()
  },
  onTileError(e: WechatMiniprogram.BaseEvent) {
    const { key, src } = e.currentTarget.dataset
    if (!this.visible || !this.album || this.data.screen !== 'photos') return
    const idx = this.data.tiles.findIndex(tile => tile.key === key && tile.src === src)
    const failed = idx >= 0 ? this.album.photos.find((photo: AlbumPhoto) => photo.key === key && photo.previewUrl === src) : undefined
    if (!failed || failed.failed || !this.owns(this.cycle)) return
    const signed = peekCachedUrl(failed.thumbnailID)
    if (signed && (src === signed || src.startsWith(signed + '&imageMogr2/') || src.startsWith(signed + '?imageMogr2/'))) {
      invalidateCachedUrl(failed.thumbnailID)
    }
    failed.failed = true
    const patch: Record<string, unknown> = {
      [`tiles[${idx}].src`]: '',
      [`tiles[${idx}].failed`]: true,
    }
    if (!this.data.missed) patch.missed = true
    this.setData(patch)
  },
  onTile(e: WechatMiniprogram.BaseEvent) {
    if (this.data.screen !== 'photos' || !this.available()) return
    const selected = this.album?.photos.find((photo: AlbumPhoto) => photo.key === e.currentTarget.dataset.key)
    if (selected && !selected.failed) return this.prepare(selected)
  },
  async onPhone() {
    if (!this.available() || this.picker || this.data.state !== 'idle') return
    // 系统相册可能先触发 onHide，回到前台且会话重新确认后再接收它的结果。
    const picker: { path?: string; failed?: boolean } = {}
    this.picker = picker
    this.setData({ busy: '正在打开相册…', error: '' })
    try { picker.path = await chooseAlbumPhoto() } catch { picker.failed = true }
    if (this.picker !== picker || this.disposed) return
    this.acceptPick()
  },
  acceptPick() {
    if (!this.mounted || !this.visible || !this.data.ready || this.data.loading || !this.owns(this.cycle)) return
    if (this.picker) {
      const picker = this.picker
      if (!picker.failed && picker.path === undefined) return
      this.picker = undefined
      this.setData({ busy: '' })
      if (picker.failed) return tip('相册暂时打不开，请重试')
      if (picker.path) void this.prepare(picker.path)
    } else if (this.incoming && this.available()) {
      const pick = this.incoming
      this.incoming = undefined
      void this.prepare(pick)
    }
  },
  stopJob() {
    const job = this.job
    this.job = undefined
    job?.cancel?.()
  },
  async prepare(input: string | PickMoment) {
    if (!this.available() || this.data.state !== 'idle') return
    const cycle = this.cycle, version = this.version
    const job: ImageJob = { current: () => this.job === job && this.active(cycle) && !!this.store?.current() }
    this.job = job
    this.setData({ busy: '正在准备照片…', error: '', canCancel: true })
    try {
      const { src, origin } = typeof input === 'string' ? { src: input, origin: undefined } :
        await readOriginal(this.store!, input, job.current)
      if (!job.current()) return
      const canvas = await new Promise<WechatMiniprogram.Canvas>((resolve, reject) => {
        const fail = () => { clearTimeout(timer); reject(new Error('画布未就绪，请重试')) }
        const timer = setTimeout(fail, 4000)
        job.cancel = fail
        wx.createSelectorQuery().in(this).select('#cover-canvas').node(res => {
          clearTimeout(timer)
          if (res?.node && job.current()) resolve(res.node as WechatMiniprogram.Canvas)
          else fail()
        }).exec()
      })
      const image = await prepareCoverImage(canvas, src, job)
      if (job.current()) this.beginEdit(image.path, { width: image.width, height: image.height, version, image, origin })
    } catch (error) {
      if (!job.current()) return
      if (typeof input !== 'string') invalidateCachedUrl(input.imageFileID)
      tip(message(error, '没能打开照片，请重新选择'))
    } finally {
      if (this.job === job && this.owns(cycle)) {
        this.job = undefined
        this.setData({ busy: '', canCancel: false })
      }
    }
  },
  onAdjust() {
    const cover = this.cover
    if (!this.available() || !cover || !this.data.coverSrc || this.data.state !== 'idle') return
    this.beginEdit(this.data.coverSrc, { width: cover.width, height: cover.height, fileID: cover.fileID, version: this.version }, cover)
  },
  beginEdit(src: string, info: Omit<Draft, 'frames'>, saved?: Frames) {
    this.clearFrameThrottle()
    this.drag = undefined
    const base = originalFrame(info.width, info.height)
    this.draft = { ...info, frames: { home: normalizeCoverFrame(saved?.home, base), profile: normalizeCoverFrame(saved?.profile, base) } }
    this.album = undefined
    this.windowStart = 0
    this.setData({ screen: 'edit', src, tiles: [], prevWindow: false, target: 'both', imageFailed: false, editingFrame: !!info.fileID,
      darkStyle: '', error: '', firstTicket: false })
    this.renderFrames()
    top()
  },
  renderFrames(extra?: Record<string, unknown>) {
    const draft = this.draft!
    const target = (extra?.target as Target | undefined) ?? this.data.target
    const home = layout(draft, 'home'), profile = layout(draft, 'profile')
    const frame = draft.frames[target === 'profile' ? 'profile' : 'home']
    const state = (extra?.state as SaveState | undefined) ?? this.data.state
    const imageFailed = (extra?.imageFailed as boolean | undefined) ?? this.data.imageFailed
    const interactive = state === 'idle' && !imageFailed
    const candidate: Record<string, unknown> = {
      ...extra,
      homeStyle: home.style,
      profileStyle: profile.style,
      fit: frame.fit,
      zoom: Math.round(frame.scale * 100),
      soft: soft(draft, 'home', home) || soft(draft, 'profile', profile),
      homeInteractive: interactive && draft.frames.home.fit === 'fill' && (target === 'both' || target === 'home'),
      profileInteractive: interactive && draft.frames.profile.fit === 'fill' && (target === 'both' || target === 'profile'),
    }
    const diff: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(candidate)) {
      if ((this.data as Record<string, unknown>)[k] !== v) diff[k] = v
    }
    if (Object.keys(diff).length > 0) this.setData(diff)
  },
  editable() { return this.available() && !!this.draft && this.data.state === 'idle' && !this.data.imageFailed },
  clearFrameThrottle() {
    if (this.frameTimer !== undefined) {
      clearTimeout(this.frameTimer)
      this.frameTimer = undefined
    }
    this.pendingPatch = undefined
  },
  applyFramePatch(patch: Partial<CoverFrame>) {
    if (!this.editable()) return
    const frames = this.draft!.frames
    for (const slot of ['home', 'profile'] as const) {
      if (this.data.target === 'both' || this.data.target === slot) frames[slot] = normalizeCoverFrame({ ...frames[slot], ...patch })
    }
    this.renderFrames()
  },
  flushFramePatch() {
    if (this.frameTimer !== undefined) {
      clearTimeout(this.frameTimer)
      this.frameTimer = undefined
    }
    const patch = this.pendingPatch
    this.pendingPatch = undefined
    if (patch) this.applyFramePatch(patch)
  },
  scheduleFramePatch(patch: Partial<CoverFrame>) {
    if (!this.editable()) return
    const now = Date.now()
    if (this.frameLastAt === 0 || now - this.frameLastAt >= 16) {
      if (this.frameTimer !== undefined) {
        clearTimeout(this.frameTimer)
        this.frameTimer = undefined
      }
      this.pendingPatch = undefined
      this.frameLastAt = now
      this.applyFramePatch(patch)
      return
    }
    this.pendingPatch = { ...this.pendingPatch, ...patch }
    if (this.frameTimer === undefined) {
      const wait = Math.max(1, 16 - (now - this.frameLastAt))
      this.frameTimer = setTimeout(() => {
        this.frameTimer = undefined
        if (!this.editable()) { this.pendingPatch = undefined; return }
        this.frameLastAt = Date.now()
        this.flushFramePatch()
      }, wait)
      ;(this.frameTimer as unknown as { unref?: () => void })?.unref?.()
    }
  },
  changeFrame(patch: Partial<CoverFrame>) {
    this.clearFrameThrottle()
    this.applyFramePatch(patch)
  },
  onTarget(e: WechatMiniprogram.BaseEvent) {
    const { target } = e.currentTarget.dataset as { target?: Target }
    if (!this.editable() || !target || !targets.some(t => t.id === target) || target === this.data.target) return
    this.clearFrameThrottle()
    this.drag = undefined
    const prevTarget = this.data.target
    if (target === 'both' && prevTarget !== 'both') {
      const leader = this.draft!.frames[prevTarget === 'profile' ? 'profile' : 'home']
      for (const slot of ['home', 'profile'] as const) {
        this.draft!.frames[slot] = normalizeCoverFrame({ ...this.draft!.frames[slot], fit: leader.fit, scale: leader.scale })
      }
    }
    this.renderFrames({ target })
  },
  onFit() { this.drag = undefined; this.changeFrame({ fit: this.data.fit === 'fill' ? 'contain' : 'fill' }) },
  onReset() {
    this.drag = undefined
    if (this.draft) this.changeFrame(originalFrame(this.draft.width, this.draft.height))
  },
  onZoom(e: WechatMiniprogram.CustomEvent<{ value: number }>) {
    this.drag = undefined
    if (this.data.fit !== 'fill' || !Number.isFinite(e.detail.value)) return
    const scale = e.detail.value / 100
    if (e.type === 'changing') {
      this.scheduleFramePatch({ scale })
    } else {
      this.clearFrameThrottle()
      this.applyFramePatch({ scale })
    }
  },
  onDragStart(e: WechatMiniprogram.TouchEvent) {
    const slot = e.currentTarget.dataset.slot as Slot
    if (!this.editable() || (slot !== 'home' && slot !== 'profile') ||
        (this.data.target !== 'both' && this.data.target !== slot) || this.draft!.frames[slot].fit !== 'fill') {
      this.drag = undefined
      return
    }
    const width = wx.getWindowInfo().windowWidth
    if (!(width > 0)) { this.drag = undefined; return }
    this.flushFramePatch()
    this.frameLastAt = 0
    if (e.touches.length >= 2) {
      this.drag = {
        mode: 'pinch',
        startDistance: distance(e.touches[0], e.touches[1]),
        startScale: this.draft!.frames[slot].scale,
        unit: 750 / width,
        slot,
      }
    } else if (e.touches.length === 1) {
      this.drag = { mode: 'drag', start: e.touches[0], slot, unit: 750 / width, layout: layout(this.draft!, slot) }
    } else {
      this.drag = undefined
    }
  },
  onDrag(e: WechatMiniprogram.TouchEvent) {
    const drag: Drag | undefined = this.drag
    if (!drag || !this.editable()) { this.drag = undefined; return }
    if (e.touches.length >= 2) {
      if (drag.mode !== 'pinch') {
        this.flushFramePatch()
        this.drag = {
          mode: 'pinch',
          startDistance: distance(e.touches[0], e.touches[1]),
          startScale: this.draft!.frames[drag.slot].scale,
          unit: drag.unit,
          slot: drag.slot,
        }
        return
      }
      const dist = distance(e.touches[0], e.touches[1])
      if (dist <= 0) return
      if (drag.startDistance <= 0) { drag.startDistance = dist; return }
      const scale = Math.min(2.5, Math.max(1, drag.startScale * (dist / drag.startDistance)))
      this.scheduleFramePatch({ scale })
      return
    }
    if (e.touches.length !== 1) {
      this.flushFramePatch()
      this.drag = undefined
      return
    }
    if (drag.mode === 'pinch') {
      this.flushFramePatch()
      this.frameLastAt = 0
      this.drag = { mode: 'drag', start: e.touches[0], slot: drag.slot, unit: drag.unit, layout: layout(this.draft!, drag.slot) }
      return
    }
    const { start, layout: boxLayout, unit, slot } = drag, point = e.touches[0]
    const [w, h] = boxes[slot]
    const patch: Partial<CoverFrame> = {}
    if (boxLayout.width > w) patch.x = (w / 2 - boxLayout.left - (point.clientX - start.clientX) * unit) / boxLayout.width
    if (boxLayout.height > h) patch.y = (h / 2 - boxLayout.top - (point.clientY - start.clientY) * unit) / boxLayout.height
    this.scheduleFramePatch(patch)
  },
  onDragEnd(e?: WechatMiniprogram.TouchEvent) {
    this.flushFramePatch()
    const drag = this.drag
    if (drag && e?.type !== 'touchcancel' && this.editable()) {
      if (e?.touches?.length === 1) {
        this.frameLastAt = 0
        this.drag = { mode: 'drag', start: e.touches[0], slot: drag.slot, unit: drag.unit, layout: layout(this.draft!, drag.slot) }
        return
      }
      if ((e?.touches?.length ?? 0) >= 2) {
        this.drag = {
          mode: 'pinch',
          startDistance: distance(e!.touches[0], e!.touches[1]),
          startScale: this.draft!.frames[drag.slot].scale,
          unit: drag.unit,
          slot: drag.slot,
        }
        return
      }
    }
    this.drag = undefined
  },
  onDark() {
    if (this.available()) this.setData({ darkStyle: this.data.darkStyle ? '' : getThemeStyle(getThemeId() === 'darkroom' ? 'lavender' : 'darkroom') })
  },

  onSave() {
    if (!this.editable()) return
    const { fileID, frames, version, image, origin } = this.draft!
    const change: Change = fileID ? { mode: 'frame', fileID, ...frames } : { mode: 'set', image: image!, origin, ...frames }
    return this.write(change, version)
  },
  async onClear() {
    if (!this.available() || !this.cover || this.data.state !== 'idle') return
    const cycle = this.cycle, version = this.version
    this.setData({ busy: '等待确认…' })
    const confirmed = await this.store!.confirmClear()
    if (!this.owns(cycle)) return
    this.setData({ busy: '' })
    if (confirmed) return this.write({ mode: 'clear' }, version)
  },
  async write(change?: Change, version?: number) {
    if (!this.available()) return
    this.flushFramePatch()
    this.drag = undefined
    const cycle = this.cycle, store = this.store!
    this.setData({ busy: '正在保存…', canCancel: change?.mode === 'set' || store.needsUpload, error: '',
      homeInteractive: false, profileInteractive: false })
    try {
      const dispatched = () => { if (this.active(cycle)) this.setData({ canCancel: false, busy: '正在确认保存结果…' }) }
      const state = await (change ? store.save(change, version!, dispatched) : store.resume(dispatched))
      if (!this.owns(cycle)) return
      if (state === 'done') return this.finish()
      if (state === 'conflict') this.paint(store.requireCouple())
      this.setData({ state, canOverwrite: store.canOverwrite, latest: false })
    } catch (error) {
      if (this.owns(cycle)) {
        const next = { state: store.state, latest: false, error: message(error, '扉页没能保存，请重试') }
        if (this.draft && this.data.screen === 'edit') this.renderFrames(next)
        else this.setData(next)
      }
    } finally { if (this.active(cycle)) this.setData({ busy: '', canCancel: false }) }
  },
  onResume() { return this.write() },
  onLatest() {
    if (this.available() && this.data.state === 'conflict') {
      this.setData({ latest: !this.data.latest })
      top()
    }
  },
  onCancel() {
    if (!this.data.canCancel || !this.visible) return
    if (this.job) this.stopJob()
    else if (this.store?.canCancel) this.store.pause()
    else return tip('正在确认保存结果')
    ++this.cycle
    const next = { busy: '', canCancel: false, state: this.store!.state, latest: false }
    if (this.draft && this.data.screen === 'edit') this.renderFrames(next)
    else this.setData(next)
    if (this.owns(this.cycle)) this.paint(this.store!.requireCouple())
  },
  finish() {
    this.setData({ state: 'done', busy: '', loading: false, ready: true })
    lightHaptic()
    tip('扉页已更新')
    this.leave()
  },
  leave() {
    if (this.leaving || !this.visible) return
    this.leaving = true
    const fail = () => { if (this.visible) { this.leaving = false; tip('暂时无法返回，请重试') } }
    if (getCurrentPages().length > 1) wx.navigateBack({ fail })
    else wx.switchTab({ url: '/pages/profile/profile', fail })
  },
  onOverview() {
    if (this.data.busy || !this.visible) return
    this.clearFrameThrottle()
    this.store?.discard()
    this.windowStart = 0
    this.draft = this.drag = this.album = undefined
    this.setData({ screen: 'overview', src: '', tiles: [], prevWindow: false, imageFailed: false, editingFrame: false, latest: false,
      firstTicket: false, state: 'idle', homeInteractive: false, profileInteractive: false, error: '', darkStyle: '' })
    top()
    if (this.store?.current()?.coverVersion !== this.version) void this.refresh()
  },
  onBack() {
    if (this.data.navigating) return
    if (this.data.busy) { if (this.data.canCancel) this.onCancel(); return }
    if (!this.data.ready || this.data.state === 'done') return this.leave()
    if (this.data.latest) return this.onLatest()
    if (this.data.state === 'uncertain') return this.refresh()
    if (this.data.screen !== 'overview' || this.data.state !== 'idle') return this.onOverview()
    this.leave()
  },
})
