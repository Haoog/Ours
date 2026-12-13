import { applyThemeChrome, invalidateThemeChrome, subscribeThemeChange } from '../../../../services/theme'
import { invalidateCachedUrl, resolveCloudUrl } from '../../../../utils/cloud-url-cache'
import { lightHaptic } from '../../../../utils/haptics'
import { ensureAmbientAudio, type AmbientSound } from './ambient-audio'

type AmbientMode = 'off' | AmbientSound
type AmbientStatus = 'idle' | 'starting' | 'playing' | 'retry'
const nextAmbient: Record<AmbientMode, AmbientMode> = { off: 'rain', rain: 'vinyl', vinyl: 'off' }

interface ReelSlide {
  id: string
  momentId?: string
  fileID?: string
  source?: string
  src: string
  dateLabel?: string
  location?: string
  excerpt?: string
  moodLabel?: string
  voiceUrl?: string
  voiceDuration?: number
}

type Framing = 'portrait' | 'letterbox' | 'print' | 'gallery' | 'wide' | 'panorama'
type Frame = {
  index: number; id: string; src: string; source: string; version: number
  framing: Framing | 'pending' | 'failed'
  ratio?: number
  style?: string
}

function viewportRatio() {
  try {
    const info = wx.getWindowInfo?.() ?? wx.getSystemInfoSync?.()
    if (info && info.windowWidth > 0 && info.windowHeight > 0) return info.windowWidth / info.windowHeight
  } catch { /* Fall back to a typical portrait window. */ }
  return 375 / 812
}

function composeFrame(frame: Frame, ratio: number, viewport: number): Framing {
  frame.ratio = ratio
  frame.style = ''
  const retained = Math.min(viewport / ratio, ratio / viewport)
  if (ratio > 0.35 && ratio < 0.85) {
    if (retained >= 0.8) {
      const tight = retained < 0.9
      frame.style = tight ? '--reel-zoom:1.025;--reel-pan:0.25%;' : '--reel-zoom:1.04;--reel-pan:0.9%;'
      return 'portrait'
    }
    if (ratio > viewport && retained >= 0.65) {
      // Reserve the push-in too, so even the last frame retains 80% of the width.
      const zoom = 1.008
      const height = 100 * retained / (0.8 * zoom)
      frame.style = `height:${height}%;top:${(100 - height) / 2}%;--reel-zoom:${zoom};`
      return 'letterbox'
    }
    if (ratio >= 0.7) return 'print'
  }
  return ratio < 1.15 ? 'gallery' : ratio < 2 ? 'wide' : 'panorama'
}
let frameVersion = 0
const frameTimeout = 6500
const audioTimeout = 5000
function sourceOf(slide: ReelSlide) { return slide.fileID || slide.source || slide.src || '' }

type TabBar = { setHidden?: (hidden: boolean) => void; getPageId?: () => string }
type ReelPage = { getPageId?: () => string; getTabBar?: () => TabBar | undefined }
type FrameBookmark = { slide: ReelSlide; pace: 'slow' | 'brisk'; ambient: AmbientMode; paused: boolean }
interface ReelSession {
  hiddenBookmark?: FrameBookmark
  active: boolean
  hidden: boolean
  dismissed: boolean
  needsStart: boolean
  index: number
  elapsed: number
  startedAt?: number
  timer?: ReturnType<typeof setTimeout>
  revision: number
  ended: boolean
  owner?: ReelPage
  tabBar?: TabBar
  unsubscribeTheme?: () => void
  interruptionBegin?: () => void
  interrupted?: boolean
  audio?: WechatMiniprogram.InnerAudioContext
  ambient?: WechatMiniprogram.InnerAudioContext
  slides: ReelSlide[]
  frames: Frame[]
  moreRequest?: { type: string; at: number; slides: ReelSlide[] }
  photoTimer?: ReturnType<typeof setTimeout>
  voiceTimer?: ReturnType<typeof setTimeout>
  ambientTimer?: ReturnType<typeof setTimeout>
  readingResume?: boolean
  afterVoice?: ReturnType<typeof setTimeout>
  voiceProgress?: number
  voicePlaying?: boolean
  voicePausedForReel?: boolean
  ambientRequested?: boolean
  ambientPausing?: boolean
  touch?: { x: number; y: number; longPressed?: boolean }
  lastGesture?: number
  resumeAfterHold?: { playing: boolean; voice: boolean }
}

const sessions = new WeakMap<object, ReelSession>()
// Slides are cloned per volume. Keep decode failures beyond the three mounted images.
const failedSlides = new WeakSet<ReelSlide>()
function unavailable(slide: ReelSlide) { return !slide.src || failedSlides.has(slide) }
const slow = 5500
const brisk = 3200
const motion = ['in', 'pan', 'out']
const dark = '#141210'

function applyDarkroom() {
  try {
    wx.setNavigationBarColor?.({ frontColor: '#ffffff', backgroundColor: dark, fail() {} })
  } catch {
    // Custom-navigation pages still have the reel's own dark header.
  }
}

function safeHeader() {
  let top = 28
  let rowHeight = 44
  let right = 108
  try {
    const info = wx.getWindowInfo?.() ?? wx.getSystemInfoSync?.()
    const status = Math.max(0, info?.statusBarHeight ?? 24)
    top = status + 4
    const width = info?.windowWidth || 375
    const menu = wx.getMenuButtonBoundingClientRect?.()
    const android = wx.getDeviceInfo?.()?.platform === 'android' ||
      (info && 'platform' in info && info.platform === 'android')
    const tolerance = android ? 2 : 0
    if (menu && menu.width > 0 && menu.height > 0 && menu.top >= status - tolerance &&
        menu.bottom >= menu.top && menu.left > width / 2 && menu.right <= width + tolerance) {
      top = Math.max(status, menu.top - tolerance)
      rowHeight = Math.max(44, menu.bottom + tolerance - top)
      right = Math.max(16, width - menu.left + 12 + tolerance)
    }
  } catch {
    // Use the fallback when the current runtime cannot measure the capsule.
  }
  return `padding-top:${top}px;--reel-header-height:${rowHeight}px;--reel-capsule:${right}px;`
}

function voiceStyle(progress: number) {
  return `--reel-from:${progress};--reel-to:${progress};animation-duration:0ms;`
}

function stopClock(session: ReelSession, duration: number) {
  if (session.timer !== undefined) clearTimeout(session.timer)
  if (session.startedAt !== undefined) {
    session.elapsed = Math.min(duration, session.elapsed + Math.max(0, Date.now() - session.startedAt))
  }
  session.timer = session.startedAt = undefined
}

function destroyAudio(audio?: WechatMiniprogram.InnerAudioContext) {
  if (!audio) return
  try { audio.stop() } catch {}
  try { audio.destroy() } catch {}
}

function clearPhotoTimer(session: ReelSession) {
  if (session.photoTimer !== undefined) clearTimeout(session.photoTimer)
  session.photoTimer = undefined
}

function cancelStart(session: ReelSession, key: 'voiceTimer' | 'ambientTimer') {
  const timer = session[key]
  if (timer !== undefined) clearTimeout(timer)
  session[key] = undefined
}

function disposeAudio(session: ReelSession) {
  cancelStart(session, 'voiceTimer')
  if (session.afterVoice !== undefined) clearTimeout(session.afterVoice)
  session.afterVoice = session.voiceProgress = undefined
  const audio = session.audio
  session.audio = undefined
  session.voicePlaying = session.voicePausedForReel = false
  destroyAudio(audio)
}

function disposeAmbient(session: ReelSession) {
  cancelStart(session, 'ambientTimer')
  const audio = session.ambient
  session.ambient = undefined
  session.ambientRequested = session.ambientPausing = false
  destroyAudio(audio)
}

Component({
  properties: {
    visible: { type: Boolean, value: false },
    mountAttempt: Number,
    initialIndex: { type: Number, value: 0 },
    initialPaused: { type: Boolean, value: false },
    initialPace: { type: String, value: 'slow' as 'slow' | 'brisk' },
    initialAmbient: { type: String, value: 'off' as AmbientMode },
    title: { type: String, value: '' },
    subtitle: { type: String, value: '' },
    hasMore: { type: Boolean, value: false },
    loadMoreFailed: { type: Boolean, value: false },
    loadingMore: { type: Boolean, value: false },
    restartRequired: { type: Boolean, value: false },
    volumeLabel: { type: String, value: '' },
    slides: { type: Array, value: [] as ReelSlide[] },
  },
  data: {
    active: false,
    headerStyle: '',
    index: 0,
    total: 0,
    frames: [] as Frame[],
    reading: false,
    listening: false,
    current: null as ReelSlide | null,
    metadata: '',
    segments: [] as number[],
    progressKeys: [] as number[],
    motion: 'in',
    duration: slow,
    progressStyle: '',
    playing: false,
    holdingPause: false,
    ended: false,
    voiceOn: false,
    voicePercent: 0,
    waiting: false,
    failed: false,
    allUnavailable: false,
    ambientMode: 'off' as AmbientMode,
    ambientStatus: 'idle' as AmbientStatus,
  },
  observers: {
    visible(visible: boolean) {
      const session = sessions.get(this)
      if (!session) return
      if (visible) {
        this.enterReel()
      } else {
        this.leaveReel()
        session.dismissed = false
        session.needsStart = true
        this.setData({ ambientMode: 'off', ambientStatus: 'idle' })
      }
    },
    loadingMore(loading: boolean) {
      const session = sessions.get(this)
      if (session && !loading) session.moreRequest = undefined
    },
    slides() {
      const session = sessions.get(this)
      if (!session) return
      if (!session.active) {
        session.needsStart = true
        return
      }
      const next = this.properties.slides as ReelSlide[]
      // Ignore append-only updates. A new volume replaces the list or reopens the reel.
      const samePrefix = session.slides.length && next.length >= session.slides.length &&
        session.slides.every((slide, i) => slide.id === next[i].id && sourceOf(slide) === sourceOf(next[i]))
      const atBoundary = session.ended || this.data.allUnavailable
      const replacing = !!session.moreRequest && this.properties.loadingMore && next !== session.moreRequest.slides
      if (!replacing && samePrefix && (next.length > session.slides.length || atBoundary)) return
      const newVolume = replacing || (atBoundary && next[0]?.id !== session.slides[0]?.id)
      session.slides = next.map(slide => ({ ...slide }))
      session.frames = []
      if (newVolume) return this.showFrame(0, true)
      const playing = this.data.total ? session.resumeAfterHold?.playing ?? this.data.playing : !this.properties.initialPaused
      this.showFrame(this.data.total ? session.index : this.properties.initialIndex, playing)
    },
  },
  lifetimes: {
    attached() {
      sessions.set(this, {
        active: false, hidden: false, dismissed: false, needsStart: true,
        index: 0, elapsed: 0, revision: 0, ended: false, slides: [], frames: [],
      })
      if (this.properties.visible) this.enterReel()
    },
    ready() {
      if (this.properties.visible) this.enterReel()
      if (sessions.get(this)?.active) {
        applyDarkroom()
        if (this.properties.mountAttempt) this.triggerEvent('sheetready', { attempt: this.properties.mountAttempt })
      }
    },
    detached() {
      this.leaveReel(false)
      sessions.delete(this)
    },
  },
  pageLifetimes: {
    show() {
      const session = sessions.get(this)
      if (!session) return
      session.hidden = false
      session.hiddenBookmark = undefined
      if (this.properties.visible) this.enterReel()
    },
    resize() {
      const session = sessions.get(this)
      if (!session?.active) return
      const viewport = viewportRatio()
      for (const frame of session.frames) {
        if (frame.ratio && frame.framing !== 'failed' && frame.framing !== 'pending') {
          frame.framing = composeFrame(frame, frame.ratio, viewport)
        }
      }
      this.setData({ headerStyle: safeHeader(), frames: session.frames })
    },
    hide() {
      const session = sessions.get(this)
      if (!session) return
      session.hiddenBookmark = this.bookmarkFrame()
      session.hidden = true
      this.leaveReel()
    },
  },
  methods: {
    bookmarkFrame(): FrameBookmark | undefined {
      const session = sessions.get(this)
      if (session?.hidden) return session.hiddenBookmark
      const { current: slide, duration, ambientMode: ambient, playing } = this.data
      if (session?.active && slide) return { slide, pace: duration === brisk ? 'brisk' : 'slow', ambient, paused: !playing }
    },
    enterReel() {
      const session = sessions.get(this)
      if (!session || session.active || session.hidden || session.dismissed) return
      session.active = true
      const pageId = this.getPageId?.()
      const pages: ReelPage[] = typeof getCurrentPages === 'function' ? getCurrentPages() : []
      session.owner = pages.find(page => !!pageId &&
        (page.getPageId?.() ?? page.getTabBar?.()?.getPageId?.()) === pageId)
      const tabBar = session.owner?.getTabBar?.()
      if (tabBar?.setHidden) {
        session.tabBar = tabBar
        tabBar.setHidden(true)
      }
      applyDarkroom()
      session.unsubscribeTheme = subscribeThemeChange(applyDarkroom)
      if (session.needsStart) session.interrupted = false
      if (typeof wx.onAudioInterruptionBegin === 'function' && typeof wx.offAudioInterruptionBegin === 'function') {
        const interrupt = () => {
          if (!session.active || session.interruptionBegin !== interrupt) return
          session.interrupted = true
          session.resumeAfterHold = session.readingResume = undefined
          stopClock(session, this.data.duration)
          disposeAudio(session)
          disposeAmbient(session)
          this.setData({ holdingPause: false, ambientStatus: 'idle' })
          this.renderFrame(false)
        }
        session.interruptionBegin = interrupt
        wx.onAudioInterruptionBegin(interrupt)
      }
      wx.nextTick?.(() => {
        if (sessions.get(this) === session && session.active) applyDarkroom()
      })
      this.setData({ active: true, holdingPause: false, headerStyle: safeHeader() })
      if (session.needsStart) {
        session.needsStart = false
        const { initialIndex, initialPace, initialAmbient } = this.properties
        this.setData({
          duration: initialPace === 'brisk' ? brisk : slow,
          ambientMode: initialAmbient === 'rain' || initialAmbient === 'vinyl' ? initialAmbient : 'off',
          ambientStatus: 'idle',
        })
        session.slides = (this.properties.slides as ReelSlide[]).map(slide => ({ ...slide }))
        this.showFrame(initialIndex, !this.properties.initialPaused)
      } else {
        this.renderFrame(false)
      }
    },
    leaveReel(updateView = true) {
      const session = sessions.get(this)
      if (!session?.active) return
      session.active = false
      if (session.interruptionBegin) {
        wx.offAudioInterruptionBegin(session.interruptionBegin)
        session.interruptionBegin = undefined
      }
      stopClock(session, this.data.duration)
      disposeAudio(session)
      disposeAmbient(session)
      clearPhotoTimer(session)
      session.frames = []
      session.revision++
      session.readingResume = undefined
      session.touch = session.lastGesture = session.resumeAfterHold = undefined
      session.unsubscribeTheme?.()
      session.unsubscribeTheme = undefined
      const { tabBar, owner } = session
      session.tabBar = session.owner = undefined
      tabBar?.setHidden?.(false)
      if (owner) invalidateThemeChrome(owner)
      applyThemeChrome()
      if (updateView) this.setData({
        active: false, playing: false, holdingPause: false, voiceOn: false, frames: [], listening: false, reading: false,
        ...(this.data.ambientStatus !== 'retry' ? { ambientStatus: 'idle' as const } : {}),
      })
    },
    showFrame(index: number, playing: boolean) {
      const session = sessions.get(this)
      if (!session?.active) return
      stopClock(session, this.data.duration)
      disposeAudio(session)
      if (session.resumeAfterHold) {
        session.resumeAfterHold = undefined
        this.setData({ holdingPause: false })
      }
      session.readingResume = undefined
      clearPhotoTimer(session)
      session.index = Number.isFinite(index) ? Math.max(0, Math.floor(index)) : 0
      session.elapsed = 0
      session.ended = false
      session.moreRequest = undefined
      this.renderFrame(playing)
    },
    photoReceipt(event: WechatMiniprogram.BaseEvent) {
      const session = sessions.get(this)
      const { index, id, src, source, version } = event.currentTarget.dataset
      if (!session?.active) return
      return session.frames.find(frame => frame.index === Number(index) && frame.id === id &&
        frame.src === src && frame.source === source && frame.version === Number(version))
    },
    settleFrame(frame: Frame, framing: Framing | 'failed') {
      const session = sessions.get(this)
      if (!session?.active || !session.frames.includes(frame) || frame.framing === 'failed') return
      const pending = frame.framing === 'pending'
      frame.framing = framing
      const slide = session.slides[frame.index]
      if (framing === 'failed') failedSlides.add(slide)
      else failedSlides.delete(slide)
      if (frame.index !== session.index || (!pending && framing !== 'failed')) {
        this.setData({ frames: session.frames, allUnavailable: this.data.failed && session.slides.every(unavailable) })
        return
      }
      clearPhotoTimer(session)
      stopClock(session, this.data.duration)
      this.renderFrame(this.data.playing)
    },
    onPhotoError(event: WechatMiniprogram.BaseEvent) {
      const frame = this.photoReceipt(event)
      if (frame) this.settleFrame(frame, 'failed')
    },
    onPhotoLoad(event: WechatMiniprogram.CustomEvent<{ width: number; height: number }>) {
      const frame = this.photoReceipt(event)
      if (!frame) return
      const { width, height } = event.detail
      if (!(width > 0 && height > 0)) return this.settleFrame(frame, 'failed')
      if (frame.framing !== 'failed') this.settleFrame(frame, composeFrame(frame, width / height, viewportRatio()))
    },
    async onRetry() {
      const session = sessions.get(this)
      if (!session?.active || !this.data.failed || this.properties.loadingMore) return
      const index = session.index
      const slide = session.slides[index]
      const source = sourceOf(slide)
      const previous = session.frames.find(item => item.index === index)
      if (!previous || previous.framing !== 'failed') return
      const version = ++frameVersion
      const frame: Frame = { ...previous, version, src: '', framing: 'pending' }
      session.frames = session.frames.map(item => item === previous ? frame : item)
      this.renderFrame(this.data.playing)
      let src = source
      try {
        if (source.startsWith('cloud://')) {
          invalidateCachedUrl(source)
          src = await resolveCloudUrl(source)
        }
      } catch { src = '' }
      if (sessions.get(this) !== session || !session.active || session.index !== index ||
          session.slides[index] !== slide || !session.frames.includes(frame) || frame.version !== version ||
          frame.id !== slide.id || frame.source !== source || this.data.failed) return
      if (!src) return this.settleFrame(frame, 'failed')
      frame.src = slide.src = src
      frame.source = sourceOf(slide)
      this.setData({ frames: session.frames, current: slide })
    },
    onSkip() {
      const session = sessions.get(this)
      if (!session?.active || !this.data.failed || this.properties.loadingMore) return
      if (session.index + 1 < this.data.total) return this.moveFrame(1)
      disposeAudio(session)
      session.ended = true
      session.elapsed = this.data.duration
      this.renderFrame(false)
    },
    onMore() {
      const session = sessions.get(this)
      if (!session?.active || this.properties.loadingMore || (!session.ended && !this.data.allUnavailable)) return
      const type = this.properties.loadMoreFailed ? 'retrymore' : this.properties.hasMore ? 'loadmore' : ''
      const at = Date.now()
      if (!type || (session.moreRequest?.type === type && at - session.moreRequest.at < 600)) return
      session.moreRequest = { type, at, slides: this.properties.slides }
      this.triggerEvent(type)
    },
    renderFrame(playing: boolean, tempo?: number) {
      const session = sessions.get(this)
      if (!session?.active) return
      const duration = tempo ?? this.data.duration
      const slides = session.slides
      const total = slides.length
      const index = session.index = Math.min(session.index, Math.max(0, total - 1))
      const current = slides[index] ?? null
      const start = Math.max(0, index - 1)
      const frames: Frame[] = slides.slice(start, index + 2).map((slide, offset) => {
        const position = start + offset
        const prior = session.frames.find(frame => frame.index === position && frame.id === slide.id &&
          frame.source === sourceOf(slide) && (frame.src || position === index))
        return prior ?? { index: position, id: slide.id, src: slide.src, source: sourceOf(slide),
          version: ++frameVersion, framing: slide.src ? 'pending' : 'failed' }
      })
      session.frames = frames
      const frame = frames[index - start]
      const failed = !session.ended && frame?.framing === 'failed'
      const waiting = !session.ended && frame?.framing === 'pending'
      if (waiting && session.photoTimer === undefined) {
        const version = frame.version
        const timer = session.photoTimer = setTimeout(() => {
          if (session.photoTimer === timer && session.index === index && frame.version === version && frame.framing === 'pending') {
            this.settleFrame(frame, 'failed')
          }
        }, frameTimeout)
      }
      const listening = !!session.audio || session.afterVoice !== undefined
      const fraction = session.elapsed / duration
      const from = total > 24 ? (index + fraction) / total : fraction
      const to = total > 24 ? (index + 1) / total : 1
      const remaining = Math.max(0, duration - session.elapsed)
      const revision = ++session.revision
      playing = playing && !!current && !session.interrupted
      this.setData({
        frames, index, total, current, duration, playing, ended: session.ended, waiting, failed,
        allUnavailable: failed && slides.every(unavailable),
        voicePercent: Math.round((session.voiceProgress ?? 0) * 100),
        listening, reading: session.readingResume !== undefined,
        voiceOn: !!session.voicePlaying,
        metadata: [current?.location, current?.dateLabel, current?.moodLabel].filter(Boolean).join(' · '),
        segments: total <= 24 ? Array.from({ length: total }, (_, frame) => frame) : [],
        motion: motion[index % motion.length],
        progressKeys: [revision],
        progressStyle: listening ? voiceStyle(total > 24 ? from : session.voiceProgress ?? 0) :
          waiting || failed ? voiceStyle(from) :
          `--reel-from:${from};--reel-to:${playing ? to : from};animation-duration:${remaining}ms;`,
      })
      this.syncAmbient(playing)
      if (!playing || listening || waiting || failed || session.ended) return
      session.startedAt = Date.now()
      session.timer = setTimeout(() => {
        if (!session.active || session.revision !== revision) return
        if (index + 1 < total) {
          this.showFrame(index + 1, true)
        } else {
          stopClock(session, duration)
          disposeAudio(session)
          session.elapsed = duration
          session.ended = true
          this.renderFrame(false)
        }
      }, remaining)
    },
    moveFrame(direction: number) {
      const next = this.data.index + direction
      if (next < 0 || next >= this.data.total) return
      lightHaptic()
      this.showFrame(next, this.data.playing)
    },
    onFrameTap(event: WechatMiniprogram.BaseEvent) {
      const session = sessions.get(this)
      if (!session?.active || session.touch?.longPressed ||
          (session.lastGesture !== undefined && Date.now() - session.lastGesture < 350)) return
      const direction = Number(event.currentTarget.dataset.direction)
      if (direction === -1 || direction === 1) this.moveFrame(direction)
    },
    onTouchStart(event: WechatMiniprogram.TouchEvent) {
      const session = sessions.get(this)
      const point = event.touches[0]
      if (!session?.active || !point || session.touch || session.resumeAfterHold) return
      session.lastGesture = undefined
      session.touch = { x: point.clientX, y: point.clientY }
    },
    onLongPress() {
      const session = sessions.get(this)
      if (!session?.active || !session.touch || session.touch.longPressed) return
      session.touch.longPressed = true
      session.resumeAfterHold = { playing: this.data.playing, voice: !!session.audio && !session.voicePausedForReel }
      this.setData({ holdingPause: true })
      this.setPlayback(false)
    },
    onTouchEnd(event: WechatMiniprogram.TouchEvent) {
      const session = sessions.get(this)
      if (!session?.active) return
      const start = session.touch
      this.onTouchCancel()
      const point = event.changedTouches[0]
      if (!start || start.longPressed || !point) return
      const dx = point.clientX - start.x
      const dy = point.clientY - start.y
      if (Math.abs(dx) < 32 || Math.abs(dx) < Math.abs(dy) * 1.25) return
      session.lastGesture = Date.now()
      this.moveFrame(dx < 0 ? 1 : -1)
    },
    onTouchCancel() {
      const session = sessions.get(this)
      if (!session?.active) return
      if (session.touch?.longPressed) session.lastGesture = Date.now()
      session.touch = undefined
      const resume = session.resumeAfterHold
      if (!resume) return
      session.resumeAfterHold = undefined
      this.setData({ holdingPause: false })
      this.setPlayback(resume.playing, resume.voice)
    },
    onTouchMove() {},
    onCaption() {
      const session = sessions.get(this)
      if (!session?.active || !this.data.current || session.resumeAfterHold) return
      const resume = session.readingResume
      session.readingResume = resume === undefined ? this.data.playing : undefined
      this.setPlayback(resume ?? false)
    },
    onPlayback() {
      const session = sessions.get(this)
      if (!session?.active || !this.data.current || session.resumeAfterHold) return
      lightHaptic()
      session.interrupted = false
      if (session.ended) {
        this.showFrame(0, true)
        return
      }
      session.readingResume = undefined
      this.setPlayback(!this.data.playing)
    },
    startVoice(session: ReelSession, audio: WechatMiniprogram.InnerAudioContext) {
      cancelStart(session, 'voiceTimer')
      const timer = session.voiceTimer = setTimeout(() => {
        if (session.audio !== audio || session.voiceTimer !== timer || !session.active) return
        disposeAudio(session)
        this.renderFrame(this.data.playing)
        wx.showToast?.({ title: '现场声未能启动，请重试', icon: 'none' })
      }, audioTimeout)
      audio.play()
    },
    setPlayback(playing: boolean, playVoice = playing) {
      const session = sessions.get(this)
      if (!session?.active) return
      stopClock(session, this.data.duration)
      const audio = session.audio
      if (audio && session.voicePausedForReel !== !playVoice) {
        session.voicePausedForReel = !playVoice
        if (!playVoice) session.voicePlaying = false
        try {
          if (playVoice) this.startVoice(session, audio)
          else {
            cancelStart(session, 'voiceTimer')
            audio.pause()
          }
        } catch { disposeAudio(session) }
      }
      this.renderFrame(playing)
    },
    onTempo() {
      const session = sessions.get(this)
      if (!session?.active) return
      lightHaptic()
      const previous = this.data.duration
      const duration = previous === slow ? brisk : slow
      stopClock(session, previous)
      session.elapsed = session.elapsed / previous * duration
      this.renderFrame(this.data.playing, duration)
    },
    syncAmbient(playing?: boolean) {
      const session = sessions.get(this)
      const mode = this.data.ambientMode
      if (!session?.active || mode === 'off' || this.data.ambientStatus === 'retry') return
      const shouldPlay = (playing ?? this.data.playing) && !session.audio
      if (!!session.ambientRequested === shouldPlay) return
      const unavailable = () => {
        disposeAmbient(session)
        this.setData({ ambientStatus: 'retry' })
      }
      try {
        if (!shouldPlay) {
          cancelStart(session, 'ambientTimer')
          session.ambientRequested = false
          session.ambientPausing = true
          this.setData({ ambientStatus: 'idle' })
          session.ambient?.pause()
          return
        }
        if (!session.ambient) {
          const src = ensureAmbientAudio(mode)
          if (!src) return unavailable()
          const audio = wx.createInnerAudioContext()
          session.ambient = audio
          const interrupted = () => {
            if (session.ambient === audio && session.ambientRequested) unavailable()
          }
          audio.onPlay(() => {
            if (session.ambient !== audio || !session.ambientRequested) return
            cancelStart(session, 'ambientTimer')
            session.ambientPausing = false
            this.setData({ ambientStatus: 'playing' })
          })
          audio.onPause(() => {
            if (session.ambient !== audio) return
            if (session.ambientPausing) session.ambientPausing = false
            else interrupted()
          })
          audio.onStop(interrupted)
          audio.onError(() => { if (session.ambient === audio) unavailable() })
          try { audio.obeyMuteSwitch = false } catch {}
          audio.loop = true
          audio.volume = 0.4
          audio.src = src
        }
        const audio = session.ambient
        if (!audio) return
        session.ambientRequested = true
        this.setData({ ambientStatus: 'starting' })
        const timer = session.ambientTimer = setTimeout(() => {
          if (session.ambient === audio && session.ambientTimer === timer && session.ambientRequested) unavailable()
        }, audioTimeout)
        audio.play()
      } catch {
        unavailable()
      }
    },
    onAmbient() {
      const session = sessions.get(this)
      if (!session?.active) return
      lightHaptic()
      const { ambientMode, ambientStatus } = this.data
      disposeAmbient(session)
      this.setData({ ambientMode: ambientStatus === 'retry' ? ambientMode : nextAmbient[ambientMode], ambientStatus: 'idle' })
      this.syncAmbient()
    },
    onVoice() {
      const session = sessions.get(this)
      const url = this.data.current?.voiceUrl
      if (!session?.active || session.interrupted || !url) return
      lightHaptic()
      stopClock(session, this.data.duration)
      const stopping = !!session.audio
      disposeAudio(session)
      if (stopping) return this.renderFrame(this.data.playing)
      try {
        const audio = wx.createInnerAudioContext()
        session.audio = audio
        session.voiceProgress = 0
        this.renderFrame(this.data.playing)
        const finish = (ended = false) => {
          if (session.audio !== audio) return
          disposeAudio(session)
          if (ended) {
            session.voiceProgress = 1
            const tail = session.afterVoice = setTimeout(() => {
              if (!session.active || tail !== session.afterVoice) return
              session.afterVoice = session.voiceProgress = undefined
              this.renderFrame(this.data.playing)
            }, 450)
          }
          this.renderFrame(this.data.playing)
        }
        audio.onTimeUpdate(() => {
          if (session.audio !== audio || session.voicePausedForReel || !(audio.duration > 0)) return
          const progress = Math.min(1, Math.max(0, audio.currentTime / audio.duration))
          if (!Number.isFinite(progress) || progress === session.voiceProgress) return
          session.voiceProgress = progress
          this.setData({ voicePercent: Math.round(progress * 100),
            ...(this.data.total <= 24 ? { progressStyle: voiceStyle(progress) } : {}) })
        })
        audio.onPlay(() => {
          if (session.audio !== audio || session.voicePausedForReel) return
          cancelStart(session, 'voiceTimer')
          session.voicePlaying = true
          this.setData({ voiceOn: true })
        })
        audio.onPause(() => { if (!session.voicePausedForReel) finish() })
        audio.onStop(() => finish())
        audio.onEnded(() => finish(true))
        audio.onError(() => {
          if (session.audio !== audio || !session.active) return
          finish()
          wx.showToast?.({ title: '这段声音暂时播不了', icon: 'none' })
        })
        try { audio.obeyMuteSwitch = false } catch {}
        audio.src = url
        if (session.audio === audio) this.startVoice(session, audio)
      } catch {
        disposeAudio(session)
        this.renderFrame(this.data.playing)
      }
    },
    onAction(event: WechatMiniprogram.BaseEvent) {
      const action = event.currentTarget.dataset.action
      const slide = this.data.current
      const session = sessions.get(this)
      if (!session?.active || !slide || (action !== 'postcard' && action !== 'open')) return
      lightHaptic()
      const { index, duration, ambientMode: ambient, playing } = this.data
      if (playing || this.data.listening) {
        stopClock(session, this.data.duration)
        disposeAudio(session)
        this.renderFrame(false)
      }
      this.triggerEvent(action, { slide, index, pace: duration === brisk ? 'brisk' : 'slow', ambient, paused: !playing })
    },
    onClose() {
      const session = sessions.get(this)
      if (!session?.active) return
      lightHaptic()
      session.dismissed = true
      this.leaveReel()
      this.setData({ ambientMode: 'off', ambientStatus: 'idle' })
      this.triggerEvent('close')
    },
  },
})
