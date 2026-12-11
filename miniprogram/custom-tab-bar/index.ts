import { getSession } from '../services/session'
import { getThemeColor, getThemeId, getThemeStyle, subscribeThemeChange } from '../services/theme'
import { lightHaptic } from '../utils/haptics'

const tabs = [
  { route: 'pages/home/home', label: '首页', icon: 'home' },
  { route: 'pages/moments/moments', label: '回忆', icon: 'album' },
  { route: 'pages/profile/profile', label: '我们', icon: 'rings' },
]
const themeSubscriptions = new WeakMap<object, () => void>()
const navigating = new WeakSet<object>()
const hideCounts = new WeakMap<object, number>()

Component({
  data: {
    tabs,
    selected: -1,
    themeStyle: getThemeStyle(),
    selectedInk: getThemeColor('--c-accent-deep'),
    mutedInk: getThemeColor('--c-muted'),
    hidden: false,
  },
  lifetimes: {
    attached() {
      this.syncCurrentRoute()
      this.refreshTheme()
      themeSubscriptions.set(this, subscribeThemeChange(() => this.refreshTheme()))
    },
    detached() {
      themeSubscriptions.get(this)?.()
      themeSubscriptions.delete(this)
    },
  },
  pageLifetimes: {
    show() {
      this.syncCurrentRoute()
      this.refreshTheme()
    },
  },
  methods: {
    setHidden(hidden: boolean) {
      const count = Math.max(0, (hideCounts.get(this) ?? 0) + (hidden ? 1 : -1))
      hideCounts.set(this, count)
      if (this.data.hidden !== (count > 0)) this.setData({ hidden: count > 0 })
    },
    syncTab(selected: number) {
      if (Number.isInteger(selected) && tabs[selected] && selected !== this.data.selected) {
        this.setData({ selected })
      }
    },
    syncCurrentRoute() {
      const pages = getCurrentPages()
      const route = pages[pages.length - 1]?.route
      this.syncTab(tabs.findIndex(tab => tab.route === route))
    },
    refreshTheme() {
      const id = getThemeId()
      const themeStyle = getThemeStyle(id)
      const selectedInk = getThemeColor('--c-accent-deep', id)
      const mutedInk = getThemeColor('--c-muted', id)
      if (themeStyle !== this.data.themeStyle || selectedInk !== this.data.selectedInk || mutedInk !== this.data.mutedInk) {
        this.setData({ themeStyle, selectedInk, mutedInk })
      }
    },
    onTabTap(event: WechatMiniprogram.TouchEvent) {
      const index = Number(event.currentTarget.dataset.index)
      const tab = tabs[index]
      if (!tab || navigating.has(this)) return
      if (index === this.data.selected) return
      const session = getSession?.()
      if (session && session.status !== 'ready') return
      lightHaptic()
      navigating.add(this)
      try {
        wx.switchTab({ url: '/' + tab.route, complete: () => { navigating.delete(this) } })
      } catch { navigating.delete(this) }
    },
    onComposeTap() {
      if (navigating.has(this)) return
      const session = getSession?.()
      if (session && session.status !== 'ready') return
      lightHaptic()
      navigating.add(this)
      try {
        wx.navigateTo({ url: '/pages/compose/compose', complete: () => { navigating.delete(this) } })
      } catch { navigating.delete(this) }
    },
  },
})
