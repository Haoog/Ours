import { applyThemeChrome, invalidateThemeChrome, subscribeThemeChange } from '../../services/theme'
import { lightHaptic } from '../../utils/haptics'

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
  touch?: { x: number; y: number }
  lastSwipe?: number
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

function stopClock(session: ReelSession, duration: number) {
  if (session.timer !== undefined) clearTimeout(session.timer)
  if (session.startedAt !== undefined) {
    session.elapsed = Math.min(duration, session.elapsed + Math.max(0, Date.now() - session.startedAt))
  }
  session.timer = session.startedAt = undefined
}

function disposeAudio(session: ReelSession) {
  const audio = session.audio
  session.audio = undefined
  if (!audio) return
  try { audio.stop() } catch {}
  try { audio.destroy() } catch {}
}

Component({
  properties: {
    visible: { type: Boolean, value: false },
    title: { type: String, value: '' },
    subtitle: { type: String, value: '' },
    slides: { type: Array, value: [] as ReelSlide[] },
  },
  data: {
    active: false,
    headerStyle: '',
    index: 0,
    total: 0,
    frames: [] as { index: number; src: string }[],
    current: null as ReelSlide | null,
    metadata: '',
    segments: [] as number[],
    progressKeys: [] as number[],
    motion: 'in',
    duration: slow,
    progressStyle: '',
    playing: false,
    ended: false,
    voiceOn: false,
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
      }
    },
    slides() {
      const session = sessions.get(this)
      if (!session) return
      if (!session.active) {
        session.needsStart = true
        return
      }
      const playing = this.data.playing || !this.data.total
      this.showFrame(Math.min(session.index, Math.max(0, this.properties.slides.length - 1)), playing)
    },
  },
  lifetimes: {
    attached() {
      sessions.set(this, {
        active: false, hidden: false, dismissed: false, needsStart: true,
        index: 0, elapsed: 0, revision: 0, ended: false,
      })
      if (this.properties.visible) this.enterReel()
    },
    ready() {
      if (sessions.get(this)?.active) applyDarkroom()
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
      this.setData({ active: true, headerStyle: safeHeader() })
      if (session.needsStart) {
        session.needsStart = false
        this.showFrame(0, true)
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
      session.touch = session.lastSwipe = undefined
      session.unsubscribeTheme?.()
      session.unsubscribeTheme = undefined
      const { tabBar, owner } = session
      session.tabBar = session.owner = undefined
      tabBar?.setHidden?.(false)
      if (owner) invalidateThemeChrome(owner)
      applyThemeChrome()
      if (updateView) this.setData({ active: false, playing: false, voiceOn: false, frames: [] })
    },
    showFrame(index: number, playing: boolean) {
      const session = sessions.get(this)
      if (!session?.active) return
      stopClock(session, this.data.duration)
      disposeAudio(session)
      session.index = index
      session.elapsed = 0
      session.ended = false
      this.renderFrame(playing)
    },
    renderFrame(playing: boolean, tempo?: number) {
      const session = sessions.get(this)
      if (!session?.active) return
      const duration = tempo ?? this.data.duration
      const slides = this.properties.slides as ReelSlide[]
      const total = slides.length
      const index = session.index = Math.min(session.index, Math.max(0, total - 1))
      const current = slides[index] ?? null
      const frames = slides.slice(Math.max(0, index - 1), index + 2)
        .map((slide, offset) => ({ index: Math.max(0, index - 1) + offset, src: slide.src }))
      const fraction = session.elapsed / duration
      const from = total > 24 ? (index + fraction) / total : fraction
      const to = total > 24 ? (index + 1) / total : 1
      const remaining = Math.max(0, duration - session.elapsed)
      const revision = ++session.revision
      playing = playing && !!current
      this.setData({
        frames, index, total, current, duration, playing, ended: session.ended,
        voiceOn: !!session.audio,
        metadata: [current?.location, current?.moodLabel].filter(Boolean).join(' · '),
        segments: total <= 24 ? Array.from({ length: total }, (_, frame) => frame) : [],
        motion: motion[index % motion.length],
        progressKeys: [revision],
        progressStyle: `--reel-from:${from};--reel-to:${playing ? to : from};animation-duration:${remaining}ms;`,
      })
      if (!playing) return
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
      if (!session?.active || (session.lastSwipe !== undefined && Date.now() - session.lastSwipe < 350)) return
      const direction = Number(event.currentTarget.dataset.direction)
      if (direction) this.moveFrame(direction)
      else this.onPlayback()
    },
    onTouchStart(event: WechatMiniprogram.TouchEvent) {
      const session = sessions.get(this)
      const point = event.touches[0]
      if (session && point) session.touch = { x: point.clientX, y: point.clientY }
    },
    onTouchEnd(event: WechatMiniprogram.TouchEvent) {
      const session = sessions.get(this)
      const point = event.changedTouches[0]
      const start = session?.touch
      this.onTouchCancel()
      if (!session?.active || !start || !point) return
      const dx = point.clientX - start.x
      const dy = point.clientY - start.y
      if (Math.abs(dx) < 32 || Math.abs(dx) < Math.abs(dy) * 1.25) return
      session.lastSwipe = Date.now()
      this.moveFrame(dx < 0 ? 1 : -1)
    },
    onTouchCancel() {
      const session = sessions.get(this)
      if (session) session.touch = undefined
    },
    onTouchMove() {},
    onPlayback() {
      const session = sessions.get(this)
      if (!session?.active || !this.data.current) return
      lightHaptic()
      if (session.ended) {
        this.showFrame(0, true)
        return
      }
      const playing = !this.data.playing
      stopClock(session, this.data.duration)
      try {
        if (playing) session.audio?.play()
        else session.audio?.pause()
      } catch { disposeAudio(session) }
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
    onVoice() {
      const session = sessions.get(this)
      const url = this.data.current?.voiceUrl
      if (!session?.active || !url) return
      lightHaptic()
      if (session.audio) {
        disposeAudio(session)
        this.setData({ voiceOn: false })
        return
      }
      try {
        const audio = wx.createInnerAudioContext()
        session.audio = audio
        const finish = () => {
          if (session.audio !== audio) return
          disposeAudio(session)
          this.setData({ voiceOn: false })
        }
        audio.onEnded(finish)
        audio.onError(finish)
        try { audio.obeyMuteSwitch = false } catch {}
        audio.src = url
        this.setData({ voiceOn: true })
        audio.play()
      } catch {
        disposeAudio(session)
        this.setData({ voiceOn: false })
      }
    },
    onAction(event: WechatMiniprogram.BaseEvent) {
      const action = event.currentTarget.dataset.action
      const slide = this.data.current
      const session = sessions.get(this)
      if (!session?.active || !slide || (action !== 'postcard' && action !== 'open')) return
      lightHaptic()
      if (this.data.playing || session.audio) {
        stopClock(session, this.data.duration)
        disposeAudio(session)
        this.renderFrame(false)
      }
      this.triggerEvent(action, { slide, index: this.data.index })
    },
    onClose() {
      const session = sessions.get(this)
      if (!session?.active) return
      lightHaptic()
      session.dismissed = true
      this.leaveReel()
      this.triggerEvent('close')
    },
  },
})
