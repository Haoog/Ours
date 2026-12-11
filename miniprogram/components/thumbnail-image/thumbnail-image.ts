import { invalidateCachedUrl, peekCachedUrl } from '../../utils/cloud-url-cache'
import { invalidateThumbnail, requestThumbnail, retainThumbnailDisplay, toDisplayUrl } from '../../utils/media-url'

type PreviewStatus = 'idle' | 'loading' | 'ready' | 'failed'

function matchesSignedUrl(displaySrc: string, sourceUrl: string): boolean {
  return !!sourceUrl && (displaySrc === sourceUrl || displaySrc.startsWith(sourceUrl + '&imageMogr2/') ||
    displaySrc.startsWith(sourceUrl + '?imageMogr2/'))
}

const previewStates = new WeakMap<object, {
  observer: WechatMiniprogram.IntersectionObserver
  visible: boolean
  pageHidden?: boolean
  request: number
  pending?: ReturnType<typeof requestThumbnail>
  complete?: boolean
  releaseDisplay?: () => void
  pendingDisplayReleases: Set<() => void>
  src?: string
  maxEdge?: number
  stored?: boolean
  original?: string
  fallback?: 'original' | 'source'
  usingCachedUrl?: string
  renewedCloudUrl?: string
}>()

Component({
  properties: {
    src: { type: String, value: '' },
    original: { type: String, value: '' },
    stored: { type: Boolean, value: false },
    maxEdge: { type: Number, value: 480 },
    photoLabel: { type: String, value: '回忆照片' },
    retryable: { type: Boolean, value: false },
  },
  data: { displaySrc: '', imageAttempt: 0, status: 'idle' as PreviewStatus },
  observers: {
    'src, maxEdge, stored'() { this.updatePreview() },
    original() { this.updatePreview() },
  },
  lifetimes: {
    ready() {
      const state = {
        visible: false, request: 0, observer: this.createIntersectionObserver({}),
        pendingDisplayReleases: new Set<() => void>(),
      }
      previewStates.set(this, state)
      state.observer.relativeToViewport({ top: 160, bottom: 160 }).observe('.thumbnail-image', ({ intersectionRatio }) => {
        const current = previewStates.get(this)
        const visible = intersectionRatio > 0
        if (current !== state || visible === state.visible) return
        state.visible = visible
        if (visible) this.updatePreview()
        else this.cancelPreview()
      })
    },
    detached() {
      const state = previewStates.get(this)
      if (!state) return
      previewStates.delete(this)
      state.observer.disconnect()
      state.pending?.cancel()
      state.releaseDisplay?.()
      for (const release of state.pendingDisplayReleases) release()
      state.pendingDisplayReleases.clear()
    },
  },
  pageLifetimes: {
    hide() {
      const state = previewStates.get(this)
      if (!state) return
      state.pageHidden = true
      this.cancelPreview()
    },
    show() {
      const state = previewStates.get(this)
      if (!state) return
      state.pageHidden = false
      this.updatePreview()
    },
  },
  methods: {
    cancelPreview() {
      const state = previewStates.get(this)
      if (!state?.pending) return
      state.pending.cancel()
      state.pending = undefined
      this.setPreview('', 'idle')
    },
    setPreview(displaySrc: string, status: PreviewStatus, imageAttempt?: number) {
      const state = previewStates.get(this)
      if (!state) return
      const previous = state.releaseDisplay
      state.releaseDisplay = displaySrc ? retainThumbnailDisplay(displaySrc) : undefined
      if (previous) state.pendingDisplayReleases.add(previous)
      this.setData({ displaySrc, imageAttempt: imageAttempt ?? this.data.imageAttempt, status }, () => {
        if (previous && state.pendingDisplayReleases.delete(previous)) previous()
      })
    },
    updatePreview() {
      const state = previewStates.get(this)
      if (!state) return
      const { src, maxEdge, stored, original } = this.properties
      if (state.src !== src || state.maxEdge !== maxEdge || state.stored !== stored || state.original !== original) {
        state.pending?.cancel()
        state.pending = undefined
        state.complete = false
        state.src = src
        state.maxEdge = maxEdge
        state.stored = stored
        state.original = original
        state.fallback = undefined
        state.renewedCloudUrl = undefined
        if (!state.visible || state.pageHidden || !src) this.setPreview('', 'idle', ++state.request)
      }
      if (!state.visible || state.pageHidden || !src || state.pending || state.complete) return
      if (original && state.fallback === 'original') {
        this.loadOriginal(original)
        return
      }
      state.usingCachedUrl = src.startsWith('cloud://') ? peekCachedUrl(src) : undefined
      if ((stored || state.fallback === 'source') && !src.startsWith('cloud://')) {
        state.complete = true
        this.setPreview(src, 'loading', ++state.request)
        return
      }
      this.setPreview('', 'loading', ++state.request)
      const pending = stored || state.fallback === 'source'
        ? { result: toDisplayUrl(src, { batchCloudRequests: true }).catch(() => ''), cancel() {} }
        : requestThumbnail(src, maxEdge)
      state.pending = pending
      void pending.result.then(displaySrc => {
        if (previewStates.get(this) !== state || state.pending !== pending) return
        state.pending = undefined
        if (!displaySrc && original) {
          this.loadOriginal(original)
          return
        }
        state.complete = true
        this.setPreview(displaySrc, displaySrc ? 'loading' : 'failed')
        if (!displaySrc) this.triggerEvent('error')
      })
    },
    loadOriginal(original: string) {
      const state = previewStates.get(this)
      if (!state) return
      state.fallback = 'original'
      state.usingCachedUrl = original.startsWith('cloud://') ? peekCachedUrl(original) : undefined
      state.complete = false
      this.setPreview('', 'loading', ++state.request)
      const pending = { result: toDisplayUrl(original, { batchCloudRequests: true }).catch(() => ''), cancel() {} }
      state.pending = pending
      void pending.result.then(displaySrc => {
        if (previewStates.get(this) !== state || state.pending !== pending) return
        state.pending = undefined
        state.complete = true
        this.setPreview(displaySrc, displaySrc ? 'loading' : 'failed')
        if (!displaySrc) this.triggerEvent('error')
      })
    },
    onRetry(e: WechatMiniprogram.BaseEvent) {
      const state = previewStates.get(this)
      if (!state?.visible || state.pageHidden || !this.properties.retryable || this.data.status !== 'failed' ||
          Number(e.currentTarget.dataset.attempt) !== this.data.imageAttempt) return
      state.complete = false
      state.fallback = undefined
      state.renewedCloudUrl = undefined
      this.updatePreview()
    },
    onImageLoad(e: WechatMiniprogram.BaseEvent) {
      if (this.isCurrentImage(e)) this.setData({ status: 'ready' })
    },
    onImageError(e: WechatMiniprogram.BaseEvent) {
      const state = previewStates.get(this)
      if (!state || !this.isCurrentImage(e)) return
      const { displaySrc } = this.data
      const { src, maxEdge, original } = this.properties
      const originalIsDisplayed = original && (displaySrc === original ||
        (original.startsWith('cloud://') && peekCachedUrl(original) === displaySrc))
      const sourceIsCloud = src.startsWith('cloud://')
      const sourceUrl = sourceIsCloud ? peekCachedUrl(src) : src
      const cloudId = state.fallback === 'original' ? original : src
      invalidateThumbnail(src, maxEdge, displaySrc)
      if (cloudId.startsWith('cloud://') && state.renewedCloudUrl !== cloudId &&
          matchesSignedUrl(displaySrc, state.usingCachedUrl ?? '')) {
        // Another image may already have replaced this signature. Reuse its fresh URL.
        if (peekCachedUrl(cloudId) === state.usingCachedUrl) invalidateCachedUrl(cloudId)
        state.renewedCloudUrl = cloudId
        state.complete = false
        if (state.visible && !state.pageHidden) this.updatePreview()
        else this.setPreview('', 'idle', ++state.request)
        return
      }
      if (sourceIsCloud && sourceUrl === displaySrc) invalidateCachedUrl(src)
      if (!state.fallback && (original ? !originalIsDisplayed : displaySrc !== sourceUrl)) {
        state.fallback = original ? 'original' : 'source'
        state.complete = false
        if (state.visible && !state.pageHidden) this.updatePreview()
        else this.setPreview('', 'idle', ++state.request)
      } else {
        if (originalIsDisplayed && original !== src && original.startsWith('cloud://')) invalidateCachedUrl(original)
        this.setPreview('', 'failed')
        this.triggerEvent('error')
      }
    },
    isCurrentImage(e: WechatMiniprogram.BaseEvent): boolean {
      const { displaySrc, imageAttempt } = this.data
      const { path, attempt } = e.currentTarget.dataset
      return previewStates.has(this) && !!displaySrc && path === displaySrc && Number(attempt) === imageAttempt
    },
  },
})
