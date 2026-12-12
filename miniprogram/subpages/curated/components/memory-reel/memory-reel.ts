import { applyThemeChrome, invalidateThemeChrome, subscribeThemeChange } from '../../../../services/theme'
import { lightHaptic } from '../../../../utils/haptics'
import { ensureAmbientAudio, type AmbientSound } from './ambient-audio'

type AmbientMode = 'off' | AmbientSound
type AmbientStatus = 'idle' | 'starting' | 'playing' | 'retry'
const nextAmbient: Record<AmbientMode, AmbientMode> = { off: 'rain', rain: 'vinyl', vinyl: 'off' }

interface ReelSlide {
  id: string
  momentId?: string
  src: string
  dateLabel?: string
  location?: string
  excerpt?: string
  moodLabel?: string
  voiceUrl?: string
  voiceDuration?: number
}

type Framing = 'portrait' | 'gallery' | 'wide' | 'panorama'
type Frame = { index: number; src: string; framing: Framing | 'pending' }

type TabBar = { setHidden?: (hidden: boolean) => void; getPageId?: () => string }
type ReelPage = { getPageId?: () => string; getTabBar?: () => TabBar | undefined }
interface ReelSession {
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
  audio?: WechatMiniprogram.InnerAudioContext
  ambient?: WechatMiniprogram.InnerAudioContext
  framing: Map<string, Framing>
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

function disposeAudio(session: ReelSession) {
  if (session.afterVoice !== undefined) clearTimeout(session.afterVoice)
  session.afterVoice = session.voiceProgress = undefined
  const audio = session.audio
  session.audio = undefined
  session.voicePlaying = session.voicePausedForReel = false
  destroyAudio(audio)
}

function disposeAmbient(session: ReelSession) {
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
    initialPace: { type: String, value: 'slow' as 'slow' | 'brisk' },
    initialAmbient: { type: String, value: 'off' as AmbientMode },
    title: { type: String, value: '' },
    subtitle: { type: String, value: '' },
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
    slides() {
      const session = sessions.get(this)
      if (!session) return
      if (!session.active) {
        session.needsStart = true
        return
      }
      const playing = (session.resumeAfterHold?.playing ?? this.data.playing) || !this.data.total
      this.showFrame(this.data.total ? session.index : this.properties.initialIndex, playing)
    },
  },
  lifetimes: {
    attached() {
      sessions.set(this, {
        active: false, hidden: false, dismissed: false, needsStart: true,
        index: 0, elapsed: 0, revision: 0, ended: false, framing: new Map(),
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
      if (this.properties.visible) this.enterReel()
    },
    resize() {
      if (sessions.get(this)?.active) this.setData({ headerStyle: safeHeader() })
    },
    hide() {
      const session = sessions.get(this)
      if (!session) return
      session.hidden = true
      this.leaveReel()
    },
  },
  methods: {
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
        this.showFrame(initialIndex, true)
      } else {
        this.renderFrame(false)
      }
    },
    leaveReel(updateView = true) {
      const session = sessions.get(this)
      if (!session?.active) return
      session.active = false
      stopClock(session, this.data.duration)
      disposeAudio(session)
      disposeAmbient(session)
      session.framing.clear()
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
      session.index = Number.isFinite(index) ? Math.max(0, Math.floor(index)) : 0
      session.elapsed = 0
      session.ended = false
      this.renderFrame(playing)
    },
    onPhotoLoad(event: WechatMiniprogram.CustomEvent<{ width: number; height: number }>) {
      const session = sessions.get(this)
      const { src, index } = event.currentTarget.dataset
      const { width, height } = event.detail
      if (!session?.active || !(width > 0 && height > 0) ||
          !this.data.frames.some(frame => frame.src === src && frame.index === Number(index))) return
      const ratio = width / height
      const framing = ratio <= 0.72 ? 'portrait' : ratio < 1.15 ? 'gallery' : ratio < 2 ? 'wide' : 'panorama'
      if (session.framing.get(src) === framing) return
      session.framing.set(src, framing)
      this.setData({ frames: this.data.frames.map(frame => frame.src === src ? { ...frame, framing } : frame) })
    },
    renderFrame(playing: boolean, tempo?: number) {
      const session = sessions.get(this)
      if (!session?.active) return
      const duration = tempo ?? this.data.duration
      const slides = this.properties.slides as ReelSlide[]
      const total = slides.length
      const index = session.index = Math.min(session.index, Math.max(0, total - 1))
      const current = slides[index] ?? null
      const frames: Frame[] = slides.slice(Math.max(0, index - 1), index + 2)
        .map((slide, offset) => ({ index: Math.max(0, index - 1) + offset, src: slide.src, framing: session.framing.get(slide.src) ?? 'pending' }))
      // playing tracks the user's intent while the recording owns the progress bar.
      const listening = !!session.audio || session.afterVoice !== undefined
      const fraction = session.voiceProgress ?? session.elapsed / duration
      const from = total > 24 ? (index + fraction) / total : fraction
      const to = total > 24 ? (index + 1) / total : 1
      const remaining = Math.max(0, duration - session.elapsed)
      const revision = ++session.revision
      playing = playing && !!current
      this.setData({
        frames, index, total, current, duration, playing, ended: session.ended,
        listening, reading: session.readingResume !== undefined,
        voiceOn: !!session.voicePlaying,
        metadata: [current?.location, current?.dateLabel, current?.moodLabel].filter(Boolean).join(' · '),
        segments: total <= 24 ? Array.from({ length: total }, (_, frame) => frame) : [],
        motion: motion[index % motion.length],
        progressKeys: [revision],
        progressStyle: listening ? voiceStyle(fraction) :
          `--reel-from:${from};--reel-to:${playing ? to : from};animation-duration:${remaining}ms;`,
      })
      this.syncAmbient(playing)
      if (!playing || listening) return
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
      if (session.ended) {
        this.showFrame(0, true)
        return
      }
      session.readingResume = undefined
      this.setPlayback(!this.data.playing)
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
          if (playVoice) audio.play()
          else audio.pause()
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
          audio.loop = true
          audio.volume = 0.4
          audio.src = src
        }
        const audio = session.ambient
        if (!audio) return
        session.ambientRequested = true
        this.setData({ ambientStatus: 'starting' })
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
      if (!session?.active || !url) return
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
            session.afterVoice = setTimeout(() => {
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
          this.setData({ progressStyle: voiceStyle(progress) })
        })
        audio.onPlay(() => {
          if (session.audio !== audio || session.voicePausedForReel) return
          session.voicePlaying = true
          this.setData({ voiceOn: true })
        })
        audio.onPause(() => { if (!session.voicePausedForReel) finish() })
        audio.onStop(() => finish())
        audio.onEnded(() => finish(true))
        audio.onError(() => finish())
        try { audio.obeyMuteSwitch = false } catch {}
        audio.src = url
        if (session.audio === audio) audio.play()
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
