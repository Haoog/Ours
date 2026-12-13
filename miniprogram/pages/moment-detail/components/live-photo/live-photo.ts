import { resolveCloudUrl } from '../../../../services/store'
import { invalidateCachedUrl, peekCachedUrl } from '../../../../utils/cloud-url-cache'

const VIDEO_START_TIMEOUT_MS = 15_000

interface PlaybackState {
  id: number
  hidden: boolean
  retrying?: boolean
  usingCachedUrl?: boolean
  observer?: WechatMiniprogram.IntersectionObserver
  exitTimer?: ReturnType<typeof setTimeout>
  startupTimer?: ReturnType<typeof setTimeout>
}

// The ID ties each URL request, timer and native video event to its playback attempt.
const playbackStates = new WeakMap<object, PlaybackState>()
let activePlayback: { stop(preserveRetry?: boolean): void } | null = null

function disconnectViewport(playback: PlaybackState) {
  const observer = playback.observer
  playback.observer = undefined
  if (playback.exitTimer !== undefined) clearTimeout(playback.exitTimer)
  playback.exitTimer = undefined
  try { observer?.disconnect() } catch { /* The host may already have removed the node. */ }
}

function clearStartupTimer(playback: PlaybackState) {
  if (playback.startupTimer === undefined) return
  clearTimeout(playback.startupTimer)
  playback.startupTimer = undefined
}

function showPlaybackError() {
  wx.showToast({ title: '实况播放失败', icon: 'none' })
}

Component({
  properties: {
    cover: {
      type: String,
      value: '',
      observer(cover: string, previous: string) {
        if (cover !== previous) this.resetCover()
      },
    },
    // 详情用签链版本区分 URL 相同的两次加载，其他页面仍可本地重建封面。
    coverKey: {
      type: Number,
      value: 0,
      observer(key: number, previous: number) {
        if (key !== previous) this.resetCover()
      },
    },
    video: {
      type: String,
      value: '',
      observer(video: string, previous: string) {
        if (video !== previous) this.stop()
      },
    },
    duration: { type: Number, value: 0 },
  },

  data: {
    playing: false,
    starting: false,
    resolving: false,
    playSrc: '',
    playbackId: 0,
    playbackFailed: false,
    coverAttempt: 0,
    coverFailed: false,
    coverReady: false,
  },

  lifetimes: {
    created() { playbackStates.set(this, { id: 0, hidden: false }) },
    ready() { this.triggerEvent('mediaready') },
    detached() {
      if (this.data.playing) {
        try {
          const player = wx.createVideoContext?.('live-photo-player', this)
          if (player?.stop) player.stop()
          else player?.pause()
        } catch { /* 节点可能已卸载 */ }
      }
      if (activePlayback === this) activePlayback = null
      const playback = playbackStates.get(this)
      if (playback) {
        disconnectViewport(playback)
        clearStartupTimer(playback)
      }
      playbackStates.delete(this)
    },
  },

  pageLifetimes: {
    show() {
      const playback = playbackStates.get(this)
      if (playback) playback.hidden = false
    },
    hide() {
      const playback = playbackStates.get(this)
      if (!playback) return
      playback.hidden = true
      if (this.data.playing || this.data.resolving) this.stop(true)
    },
  },

  methods: {
    onTap() {
      const playback = playbackStates.get(this)
      if (!playback || playback.hidden) return
      if (this.data.playing || this.data.resolving) {
        this.stop(true)
        return
      }
      const video = this.properties.video
      if (!video) return
      try { wx.vibrateShort?.({ type: 'light', fail() {} }) } catch {}
      activePlayback?.stop(true)
      activePlayback = this
      playback.retrying = this.data.playbackFailed
      const coverKey = this.properties.coverKey || ''
      this.triggerEvent('playbackstart', { coverKey, key: coverKey, video })
      const cachedUrl = video.startsWith('cloud://') ? peekCachedUrl(video) : ''
      return this.startPlayback(playback, video, cachedUrl)
    },

    watchViewport(playback: PlaybackState) {
      // Cached-link retries are part of the same tap and keep the same exit deadline.
      if (playback.observer) return
      try {
        const options = { thresholds: [0], initialRatio: 1 }
        const observer = this.createIntersectionObserver?.(options) ?? wx.createIntersectionObserver?.(this, options)
        if (!observer) return
        playback.observer = observer
        observer.relativeToViewport().observe('.live-photo', result => {
          if (playback.observer !== observer) return
          if (result.intersectionRatio > 0) {
            if (playback.exitTimer !== undefined) clearTimeout(playback.exitTimer)
            playback.exitTimer = undefined
          } else if (result.intersectionRatio === 0 && playback.exitTimer === undefined) {
            const timer = setTimeout(() => {
              if (playback.observer === observer && playback.exitTimer === timer) this.stop(true)
            }, 200)
            playback.exitTimer = timer
          }
        })
      } catch { disconnectViewport(playback) }
    },

    async startPlayback(playback: PlaybackState, video: string, cachedUrl = '') {
      const playbackId = ++playback.id
      this.watchViewport(playback)
      const isCurrent = () => playbackStates.get(this) === playback &&
        playback.id === playbackId && this.properties.video === video
      const needsCloudUrl = video.startsWith('cloud://')
      if (needsCloudUrl) {
        this.setData({ resolving: true, playing: false, starting: false, playSrc: '', playbackId, playbackFailed: false })
      }
      try {
        const playSrc = needsCloudUrl ? await resolveCloudUrl(video) : video
        if (!isCurrent()) return
        if (!playSrc) throw new Error('媒体加载失败')
        playback.usingCachedUrl = playSrc === cachedUrl
        playback.startupTimer = setTimeout(() => {
          if (!isCurrent() || !this.data.starting) return
          this.evictFailedVideoUrl()
          this.failPlayback()
        }, VIDEO_START_TIMEOUT_MS)
        this.setData({ resolving: false, starting: true, playing: true, playSrc, playbackId, playbackFailed: false })
      } catch {
        if (isCurrent()) this.failPlayback()
      }
    },

    cancelResolving(event: WechatMiniprogram.BaseEvent) {
      const playback = playbackStates.get(this)
      if (!playback || !this.data.resolving || Number(event.currentTarget.dataset.playbackId) !== playback.id) return
      this.stop(true)
    },

    onTapVideoOverlay(event: WechatMiniprogram.BaseEvent) {
      const playback = playbackStates.get(this)
      if (!playback || !this.data.playing || Number(event.currentTarget.dataset.playbackId) !== playback.id) return
      this.stop(true)
    },

    retryPlayback(event: WechatMiniprogram.BaseEvent) {
      if (!this.data.playbackFailed || Number(event.currentTarget.dataset.playbackId) !== this.data.playbackId) return
      return this.onTap()
    },

    onVideoPlay(event: WechatMiniprogram.BaseEvent) {
      const playback = playbackStates.get(this)
      if (!playback || !this.data.starting || Number(event.currentTarget.dataset.playbackId) !== playback.id) return
      clearStartupTimer(playback)
      playback.retrying = false
      this.setData({ starting: false })
    },

    onVideoPause(event: WechatMiniprogram.BaseEvent) {
      const playback = playbackStates.get(this)
      if (!playback || !this.data.playing || this.data.starting || Number(event.currentTarget?.dataset?.playbackId) !== playback.id) return
      this.stop(true)
    },

    onVideoError(event: WechatMiniprogram.BaseEvent) {
      const playback = playbackStates.get(this)
      if (!playback || !this.data.playing || Number(event.currentTarget.dataset.playbackId) !== playback.id) return
      this.evictFailedVideoUrl()
      if (this.data.starting && playback.usingCachedUrl) {
        clearStartupTimer(playback)
        // Retry a cached URL once within this tap. A freshly resolved URL gets the normal retry UI on failure.
        return this.startPlayback(playback, this.properties.video)
      }
      this.failPlayback()
    },

    evictFailedVideoUrl() {
      const { video } = this.properties
      const { playSrc } = this.data
      if (playSrc && video.startsWith('cloud://') && peekCachedUrl(video) === playSrc) invalidateCachedUrl(video)
    },

    failPlayback() {
      this.stop()
      this.setData({ playbackFailed: true })
      showPlaybackError()
    },

    onCoverLoad(event: WechatMiniprogram.BaseEvent) {
      if (!playbackStates.has(this) || !this.properties.cover || this.data.coverFailed ||
        Number(event.currentTarget.dataset.coverAttempt) !== this.data.coverAttempt) return
      this.setData({ coverReady: true })
    },

    onCoverError(event: WechatMiniprogram.BaseEvent) {
      if (!playbackStates.has(this) || !this.properties.cover ||
        Number(event.currentTarget.dataset.coverAttempt) !== this.data.coverAttempt) return
      this.setData({ coverFailed: true, coverReady: false })
      const { coverKey, cover } = this.properties
      if (coverKey) this.triggerEvent('covererror', { key: coverKey, src: cover })
    },

    retryCover(event: WechatMiniprogram.BaseEvent) {
      const playback = playbackStates.get(this)
      if (!playback || playback.hidden || !this.data.coverFailed || this.data.playing ||
        Number(event.currentTarget.dataset.coverAttempt) !== this.data.coverAttempt) return
      const { coverKey, cover } = this.properties
      if (coverKey) {
        this.triggerEvent('coverretry', { key: coverKey, src: cover })
        return
      }
      this.resetCover()
    },

    resetCover() {
      this.setData({ coverFailed: false, coverReady: false, coverAttempt: this.data.coverAttempt + 1 })
    },

    stopForOtherMedia() {
      if (this.data.playing || this.data.resolving) this.stop(true)
    },

    stop(preserveRetry = false) {
      if (activePlayback === this) activePlayback = null
      const playback = playbackStates.get(this)
      if (!playback) return
      const playbackId = ++playback.id
      const playbackFailed = preserveRetry && !!playback.retrying
      playback.retrying = false
      disconnectViewport(playback)
      clearStartupTimer(playback)
      if (this.data.playing) {
        try { wx.createVideoContext?.('live-photo-player', this).pause() } catch { /* 节点可能已卸载 */ }
      }
      if (this.data.playing || this.data.resolving || this.data.playbackFailed) {
        this.setData({ resolving: false, starting: false, playing: false, playSrc: '', playbackId, playbackFailed })
      }
    },
  },
})
