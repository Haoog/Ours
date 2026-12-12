import { readCollectionCover, type CollectionCover } from '../../services/collection-covers'

const instances = new WeakMap<object, { observer: WechatMiniprogram.IntersectionObserver; visible: boolean; request: number; key: string }>()

Component({
  properties: {
    sourceId: { type: String, value: '' }, version: { type: Number, value: 0 },
    refreshKey: { type: Number, value: 0 },
    photo: { type: Boolean, value: false }, lead: { type: Boolean, value: false },
    compact: { type: Boolean, value: false },
    fill: { type: Boolean, value: false },
    hideExcerpt: { type: Boolean, value: false },
  },
  data: { cover: null as CollectionCover | null, photoFailed: false },
  observers: { 'sourceId, version, refreshKey'() { this.updateCover() } },
  lifetimes: {
    ready() {
      const observer = this.createIntersectionObserver({})
      const state = { observer, visible: false, request: 0, key: '' }
      instances.set(this, state)
      observer.relativeToViewport({ top: 140, bottom: 220 }).observe('.jacket', entry => {
        state.visible = entry.intersectionRatio > 0
        if (state.visible) this.updateCover()
      })
    },
    detached() { instances.get(this)?.observer.disconnect(); instances.delete(this) },
  },
  methods: {
    updateCover() {
      const state = instances.get(this)
      if (!state) return
      const { sourceId, version, refreshKey } = this.properties
      const key = JSON.stringify([sourceId, version, refreshKey])
      if (state.key !== key) {
        state.request++
        state.key = ''
        this.setData({ cover: null, photoFailed: false })
      }
      if (!sourceId || !state.visible || state.key === key) return
      state.key = key
      const request = ++state.request
      void readCollectionCover(sourceId, refreshKey || version).then(cover => {
        if (instances.get(this) !== state || request !== state.request) return
        if (!cover) state.key = ''
        this.setData({ cover })
      })
    },
    onImageError(e: WechatMiniprogram.BaseEvent) {
      if (e.currentTarget.dataset.src === this.data.cover?.src) this.setData({ photoFailed: true })
    },
  },
})
