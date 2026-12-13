import { getThemeStyle, subscribeThemeChange } from '../../services/theme'

const defaultMetrics = { statusBarHeight: 20, navHeight: 44, capsuleReserve: 96 }
const themeSubscriptions = new WeakMap<object, () => void>()

function getNavMetrics() {
  try {
    const windowInfo = wx.getWindowInfo?.() ?? wx.getSystemInfoSync?.()
    const menuRect = wx.getMenuButtonBoundingClientRect?.()
    if (!windowInfo || !menuRect || !(menuRect.width > 0 && menuRect.height > 0)) return defaultMetrics

    const { statusBarHeight, windowWidth } = windowInfo
    if (typeof statusBarHeight !== 'number' || !Number.isFinite(statusBarHeight) || statusBarHeight < 0 ||
        !Number.isFinite(menuRect.top) || menuRect.top < statusBarHeight - 2 ||
        !(menuRect.left > 0 && menuRect.left < windowWidth && menuRect.right <= windowWidth + 2)) return defaultMetrics

    const capsuleGap = Math.max(0, menuRect.top - statusBarHeight)
    return {
      statusBarHeight,
      navHeight: Math.max(44, menuRect.height + capsuleGap * 2),
      capsuleReserve: Math.ceil(windowWidth - menuRect.left + 8),
    }
  } catch {
    return defaultMetrics
  }
}

Component({
  properties: {
    fixed: { type: Boolean, value: true },
    placeholder: { type: Boolean, value: true },
    translucent: { type: Boolean, value: true },
    divider: { type: Boolean, value: true },
    borderless: { type: Boolean, value: false },
  },
  data: { ...defaultMetrics, themeStyle: '' },
  lifetimes: {
    attached() {
      this.refreshNav()
      themeSubscriptions.set(this, subscribeThemeChange(() => this.refreshNav()))
    },
    detached() {
      themeSubscriptions.get(this)?.()
      themeSubscriptions.delete(this)
    },
  },
  pageLifetimes: {
    show() { this.refreshNav() },
    resize() { this.refreshNav() },
  },
  methods: {
    refreshNav() {
      const { statusBarHeight, navHeight, capsuleReserve } = getNavMetrics()
      const themeStyle = getThemeStyle()
      const patch: Partial<typeof defaultMetrics & { themeStyle: string }> = {}
      if (statusBarHeight !== this.data.statusBarHeight) patch.statusBarHeight = statusBarHeight
      if (navHeight !== this.data.navHeight) patch.navHeight = navHeight
      if (capsuleReserve !== this.data.capsuleReserve) patch.capsuleReserve = capsuleReserve
      if (themeStyle !== this.data.themeStyle) patch.themeStyle = themeStyle
      if (Object.keys(patch).length) this.setData(patch)
    },
  },
})
