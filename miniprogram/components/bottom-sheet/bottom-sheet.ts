type HideableTabBar = { setHidden?: (hidden: boolean) => void }

const attachedSheets = new WeakSet<object>()
const hiddenPages = new WeakSet<object>()
const hiddenTabBars = new WeakMap<object, HideableTabBar>()

const grips = new WeakMap<object, { x: number; y: number; time: number; id: number }>()

Component({
  data: { dragY: 0 },
  properties: {
    draggable: { type: Boolean, value: false },
    visible: { type: Boolean, value: false },
    title: { type: String, value: '' },
    subtitle: { type: String, value: '' },
    maxHeight: { type: String, value: '78vh' },
  },
  observers: {
    draggable(enabled: boolean) {
      if (!enabled && grips.has(this)) this.resetGrip()
    },
    visible(visible: boolean) {
      if (!visible && grips.has(this)) this.resetGrip()
      if (attachedSheets.has(this)) this.syncTabBar(visible)
    },
  },
  lifetimes: {
    attached() {
      attachedSheets.add(this)
      this.syncTabBar(this.properties.visible)
    },
    detached() {
      attachedSheets.delete(this)
      grips.delete(this)
      this.syncTabBar(false)
      hiddenPages.delete(this)
    },
  },
  pageLifetimes: {
    show() {
      hiddenPages.delete(this)
      if (this.properties.visible) this.syncTabBar(true)
    },
    hide() {
      hiddenPages.add(this)
      if (grips.has(this)) this.resetGrip()
      this.syncTabBar(false)
    },
  },
  methods: {
    resetGrip() {
      grips.delete(this)
      if (this.data.dragY) this.setData({ dragY: 0 })
    },
    onGripStart(e: WechatMiniprogram.TouchEvent) {
      this.resetGrip()
      if (!this.properties.draggable || !this.properties.visible || hiddenPages.has(this) || e.touches.length !== 1) return
      const { clientX: x, clientY: y, identifier: id } = e.touches[0]
      grips.set(this, { x, y, time: e.timeStamp, id })
    },
    onGripMove(e: WechatMiniprogram.TouchEvent) {
      const start = grips.get(this)
      if (!start) return
      const point = e.touches[0]
      if (e.touches.length !== 1 || point.identifier !== start.id) return this.resetGrip()
      const dy = point.clientY - start.y
      if (Math.abs(point.clientX - start.x) > Math.max(6, dy) || dy < -6) return this.resetGrip()
      const dragY = Math.max(0, Math.round(dy))
      if (dragY !== this.data.dragY) this.setData({ dragY })
    },
    onGripEnd(e: WechatMiniprogram.TouchEvent) {
      const start = grips.get(this)
      this.resetGrip()
      const point = e.changedTouches[0]
      if (!start || !point || point.identifier !== start.id || e.touches.length) return
      const dy = point.clientY - start.y
      const ms = e.timeStamp - start.time
      if (dy > Math.abs(point.clientX - start.x) && (dy > 64 || (dy >= 20 && ms > 0 && dy / ms >= 0.6))) this.onClose()
    },
    syncTabBar(visible: boolean) {
      const hidden = hiddenTabBars.get(this)
      if (!visible) {
        hiddenTabBars.delete(this)
        hidden?.setHidden?.(false)
        return
      }
      if (hidden || hiddenPages.has(this) || typeof getCurrentPages !== 'function') return
      const pages = getCurrentPages()
      const pageId = this.getPageId?.()
      const owner = typeof this.getPageId === 'function'
        ? pages.find(page => pageId && ((page as { getPageId?: () => string }).getPageId?.() ??
            page.getTabBar?.()?.getPageId?.()) === pageId)
        : pages[pages.length - 1]
      const tabBar = owner?.getTabBar?.() as HideableTabBar | undefined
      if (typeof tabBar?.setHidden !== 'function') return
      tabBar.setHidden(true)
      hiddenTabBars.set(this, tabBar)
    },
    onClose() {
      this.triggerEvent('close')
    },
    onBackdropTouchMove() {},
  },
})
