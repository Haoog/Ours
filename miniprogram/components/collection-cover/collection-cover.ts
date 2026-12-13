import { discardFailedCover, readCollectionCover, type CollectionCover } from '../../services/collection-covers'
import { getSession } from '../../services/session'

type CoverState = {
  observer: WechatMiniprogram.IntersectionObserver
  visible: boolean; hidden: boolean; request: number; key: string
  phase: 'idle' | 'loading' | 'ready' | 'failed'
  retried: boolean; timer?: ReturnType<typeof setTimeout>; cover?: CollectionCover
}
const instances = new WeakMap<object, CoverState>()

function cancelRetry(state: CoverState) {
  if (state.timer !== undefined) clearTimeout(state.timer)
  state.timer = undefined
}

function coverKey({ sourceId, version, refreshKey }: { sourceId: string; version: number; refreshKey: number }) {
  const session = getSession()
  return JSON.stringify([session?.openid, session?.coupleId, session?.role, sourceId, version, refreshKey])
}

Component({
  properties: {
    sourceId: { type: String, value: '' }, version: { type: Number, value: 0 },
    refreshKey: { type: Number, value: 0 },
    photo: { type: Boolean, value: false }, lead: { type: Boolean, value: false },
    compact: { type: Boolean, value: false },
    fill: { type: Boolean, value: false },
    hideExcerpt: { type: Boolean, value: false },
  },
  data: { cover: null as CollectionCover | null, photoFailed: false, imageAttempt: 0 },
  observers: { 'sourceId, version, refreshKey'() { this.updateCover() } },
  lifetimes: {
    ready() {
      const observer = this.createIntersectionObserver({})
      const state: CoverState = { observer, visible: false, hidden: false, request: 0, key: '', phase: 'idle', retried: false }
      instances.set(this, state)
      observer.relativeToViewport({}).observe('.jacket', entry => {
        if (instances.get(this) !== state) return
        state.visible = entry.intersectionRatio > 0
        if (state.visible) this.updateCover()
        else cancelRetry(state)
      })
    },
    detached() {
      const state = instances.get(this)
      if (!state) return
      instances.delete(this)
      cancelRetry(state)
      state.observer.disconnect()
    },
  },
  pageLifetimes: {
    hide() {
      const state = instances.get(this)
      if (!state) return
      state.hidden = true
      cancelRetry(state)
    },
    show() {
      const state = instances.get(this)
      if (!state) return
      state.hidden = false
      this.updateCover()
    },
  },
  methods: {
    updateCover() {
      const state = instances.get(this)
      if (!state) return
      const { sourceId, version, refreshKey } = this.properties
      const key = coverKey(this.properties)
      if (state.key !== key) {
        cancelRetry(state)
        state.request++
        state.key = key
        state.phase = 'idle'
        state.retried = false
        state.cover = undefined
        this.setData({ cover: null, photoFailed: false })
      }
      if (!sourceId || !state.visible || state.hidden) return
      if (state.phase === 'failed') {
        if (state.retried || state.timer !== undefined) return
        state.timer = setTimeout(() => {
          if (instances.get(this) !== state || key !== state.key || key !== coverKey(this.properties) ||
              !state.visible || state.hidden || state.phase !== 'failed' || state.retried) return
          state.timer = undefined
          state.retried = true
          state.phase = 'idle'
          this.updateCover()
        }, 600)
        return
      }
      if (state.phase !== 'idle') return
      state.phase = 'loading'
      const request = ++state.request
      const finish = (cover: CollectionCover | null) => {
        if (instances.get(this) !== state || request !== state.request || key !== coverKey(this.properties)) return
        const failed = !cover || (this.properties.photo && !cover.src)
        state.cover = cover ?? undefined
        state.phase = failed ? 'failed' : 'ready'
        if (failed && cover) discardFailedCover(sourceId, refreshKey || version, cover)
        this.setData({ cover, photoFailed: failed, imageAttempt: request })
        if (failed) this.updateCover()
      }
      void readCollectionCover(sourceId, refreshKey || version).then(finish, () => finish(null))
    },
    onImageError(e: WechatMiniprogram.BaseEvent) {
      const state = instances.get(this)
      const { src, attempt } = e.currentTarget.dataset
      if (!state?.cover || state.phase !== 'ready' || state.request !== Number(attempt) ||
          state.key !== coverKey(this.properties) || state.cover.src !== src) return
      const { sourceId, version, refreshKey } = this.properties
      discardFailedCover(sourceId, refreshKey || version, state.cover)
      state.phase = 'failed'
      this.setData({ photoFailed: true })
      this.updateCover()
    },
  },
})
