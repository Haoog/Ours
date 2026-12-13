import { captureCoupleWriteSession, getSession } from '../services/session'
import { getThemeColor, getThemeId, getThemeStyle, subscribeThemeChange } from '../services/theme'
import { lightHaptic as tapLight } from '../utils/haptics'

const tabs = [
  { route: 'pages/home/home', label: '首页', icon: 'home' },
  { route: 'pages/moments/moments', label: '回忆', icon: 'album' },
  { route: 'pages/profile/profile', label: '我们', icon: 'rings' },
]
const themeSubscriptions = new WeakMap<object, () => void>()
const navigating = new WeakSet<object>()
const hideCounts = new WeakMap<object, number>()
const menus = new WeakMap<object, { isCurrent: () => boolean; draft: string | undefined }>()

// 首页已使用的只读摘要，按需读取，不让草稿正文进入底栏 data。
function draftRoute() {
  try {
    const { readHomeComposeDraft, listAdditionalComposeDrafts } = require('../services/compose-draft') as typeof import('../services/compose-draft')
    const { draft, owned } = readHomeComposeDraft()
    const primary = owned && draft?.requestId ? draft : undefined
    const extra = primary ? undefined : listAdditionalComposeDrafts(true)[0]
    const entry = primary ?? extra?.draft
    if (!entry?.requestId) return undefined
    const key = entry.pendingResult ? 'confirmRequest' : 'draftRequest'
    const prefix = extra ? '?draftId=' + encodeURIComponent(extra.draftId) + '&' : '?'
    return prefix + key + '=' + encodeURIComponent(entry.requestId)
  } catch { /* 存储不可用仍可新记 */ }
  return undefined
}

Component({
  data: {
    tabs,
    selected: -1,
    themeStyle: getThemeStyle(),
    selectedInk: getThemeColor('--c-accent-deep'),
    mutedInk: getThemeColor('--c-muted'),
    iconSize: 40,
    hidden: false,
    menuOpen: false, hasDraft: false, firstDay: '', today: '',
  },
  lifetimes: {
    attached() {
      this.syncCurrentRoute()
      this.refreshTheme()
      this.syncIconSize()
      themeSubscriptions.set(this, subscribeThemeChange(() => this.refreshTheme()))
    },
    detached() {
      menus.delete(this)
      themeSubscriptions.get(this)?.()
      themeSubscriptions.delete(this)
    },
  },
  pageLifetimes: {
    show() {
      this.syncCurrentRoute()
      this.refreshTheme()
      this.syncIconSize()
    },
    resize() { this.syncIconSize() },
    hide() { this.closeMenu() },
  },
  methods: {
    syncIconSize() {
      const width = wx.getWindowInfo?.().windowWidth || 375
      const iconSize = Math.max(18 * 750 / width, Math.min(40, 22 * 750 / width))
      if (this.data.iconSize !== iconSize) this.setData({ iconSize })
    },
    setHidden(hidden: boolean) {
      if (hidden) this.closeMenu()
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
      if (!tab || navigating.has(this) || this.data.hidden) return
      if (index === this.data.selected) {
        const page = getCurrentPages().slice(-1)[0] as { route?: string; onRetapCurrentTab?: () => void } | undefined
        if (page?.route !== tab.route) return
        if (page.onRetapCurrentTab) page.onRetapCurrentTab()
        else wx.pageScrollTo({ scrollTop: 0, duration: 220 })
        return
      }
      const session = getSession?.()
      if (session && session.status !== 'ready') return
      tapLight()
      navigating.add(this)
      try {
        wx.switchTab({ url: '/' + tab.route, complete: () => { navigating.delete(this) } })
      } catch { navigating.delete(this) }
    },
    onComposeTap() {
      if (!this.data.menuOpen) this.openCompose('')
    },
    onComposeLongPress() {
      const session = getSession()
      if (this.data.hidden || this.data.menuOpen || navigating.has(this) || session?.status !== 'ready' || !session.coupleId) return
      tapLight()
      const { getCurrent } = captureCoupleWriteSession()
      const { todayKey } = require('../services/date') as typeof import('../services/date')
      const draft = draftRoute()
      menus.set(this, { isCurrent: () => !!getCurrent(), draft })
      this.setData({ menuOpen: true, hasDraft: draft !== undefined, firstDay: session.couple?.startDate || '1970-01-01', today: todayKey() })
    },
    closeMenu() {
      menus.delete(this)
      if (this.data.menuOpen) this.setData({ menuOpen: false, hasDraft: false, firstDay: '', today: '' })
    },
    stopMove() {},
    chooseCompose(e: WechatMiniprogram.BaseEvent) {
      const menu = menus.get(this)
      this.closeMenu()
      if (!menu?.isCurrent()) return
      const query = e.currentTarget.dataset.action === 'resume' ? menu.draft : '?newDraft=1'
      if (query !== undefined) this.openCompose(query)
    },
    chooseDate(e: WechatMiniprogram.CustomEvent<{ value: string }>) {
      const menu = menus.get(this)
      const date = e.detail.value
      const { firstDay, today } = this.data
      this.closeMenu()
      if (!menu?.isCurrent() || !date || date < firstDay || date > today) return
      const { prepareAnniversaryDateDraft } = require('../services/moments-list-state') as typeof import('../services/moments-list-state')
      const route = getCurrentPages().slice(-1)[0]?.route
      const tab = tabs.find(item => item.route === route)
      if (!tab) return
      const fromTab = tab.route.split('/')[1]
      const handoff = prepareAnniversaryDateDraft({ date, isCurrent: menu.isCurrent })
      this.openCompose('?anniversaryDateDraft=' + handoff.token + '&fromTab=' + fromTab, handoff.cancel)
    },
    openCompose(query: string, cancel?: () => void) {
      const session = getSession?.()
      if (navigating.has(this) || this.data.hidden || (session && session.status !== 'ready')) return cancel?.()
      tapLight()
      navigating.add(this)
      try {
        wx.navigateTo({ url: '/pages/compose/compose' + query, fail: cancel, complete: () => { navigating.delete(this) } })
      } catch { cancel?.(); navigating.delete(this) }
    },
  },
})
