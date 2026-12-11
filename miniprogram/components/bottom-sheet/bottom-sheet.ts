type HideableTabBar = { setHidden?: (hidden: boolean) => void }

const attachedSheets = new WeakSet<object>()
const hiddenPages = new WeakSet<object>()
const hiddenTabBars = new WeakMap<object, HideableTabBar>()

Component({
  properties: {
    visible: { type: Boolean, value: false },
    title: { type: String, value: '' },
    subtitle: { type: String, value: '' },
    maxHeight: { type: String, value: '78vh' },
  },
  observers: {
    visible(visible: boolean) {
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
      this.syncTabBar(false)
    },
  },
  methods: {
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
