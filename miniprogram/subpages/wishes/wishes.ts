import { getAppInstance } from '../../app'
import { clearPickedTicketIfMatch, readPickedTicketSnapshot, syncTodayPickedTicket } from '../../utils/picked-ticket'
import { todayKey } from '../../services/date'
import { prepareWishFulfillDraft } from '../../services/moments-list-state'
import { captureCoupleWriteSession, getVerifiedReadySession, syncSession } from '../../services/session'
import { fulfillWish, listWishes } from '../../services/store'
import { addWish, deleteWish, updateWish } from './wish-store'
import { getThemeStyle, syncTheme } from '../../services/theme'
import type { WishCategory, WishItem, WishListResponse } from '../../services/types'
import { lightHaptic, mediumHaptic as tapMedium } from '../../utils/haptics'

const categories: { id: WishCategory; label: string }[] = [
  { id: 'travel', label: '旅行' }, { id: 'food', label: '美食' },
  { id: 'home', label: '宅家' }, { id: 'ritual', label: '仪式感' },
]
const states = [{ id: 'all', label: '全部' }, { id: 'open', label: '未赴约' }, { id: 'done', label: '已赴约' }]
type WishFields = { title: string; category: WishCategory; note: string }
type WishCard = WishItem & { categoryLabel: string; stampDate: string }
function fulfillmentSnapshot({ id, fulfilledAt, fulfilledByRole, fulfilledDate, momentId }: WishItem) {
  return Object.freeze({ id, fulfilledAt, fulfilledByRole, fulfilledDate, momentId })
}
type Fulfillment = ReturnType<typeof fulfillmentSnapshot>
function sameFulfillment(item: WishItem | undefined, snapshot: Fulfillment) {
  return !!item?.fulfilled && item.id === snapshot.id && item.fulfilledAt === snapshot.fulfilledAt &&
    item.fulfilledByRole === snapshot.fulfilledByRole && item.fulfilledDate === snapshot.fulfilledDate && item.momentId === snapshot.momentId
}

const blankFields: WishFields = { title: '', category: 'travel', note: '' }
const emptyList: WishListResponse = { items: [], version: 0, counts: { total: 0, done: 0, open: 0 } }

Page({
  data: {
    themeStyle: getThemeStyle(), categories, states,
    categoryFilters: [{ id: 'all', label: '全部' }, ...categories],
    category: 'all', state: 'all', cards: [] as WishCard[], counts: emptyList.counts,
    loading: true, ready: false, bound: false, error: '', busy: false,
    canSave: false, editing: false, editBaseId: '', form: blankFields, menuId: '',
    menuWish: null as WishItem | null, stampId: '', recentId: '', restored: false,
  },
  model: emptyList,
  owner: null as ReturnType<typeof captureCoupleWriteSession> | null,
  editBase: undefined as WishItem | undefined,
  newWishId: '',
  readRevision: 0,
  navigating: null as symbol | null,
  visible: false,
  drafts: new Map<string, { form: WishFields; base?: WishItem; id: string }>(),
  failedCovers: new Map<string, string>(),
  recent: undefined as Fulfillment | undefined,
  stampIndex: -1,
  recentTimer: undefined as ReturnType<typeof setTimeout> | undefined,
  stampTimer: undefined as ReturnType<typeof setTimeout> | undefined,

  onShow() {
    this.visible = true
    syncTheme(this)
    if (!this.data.busy) return this.refresh()
  },
  onHide() {
    this.visible = false
    this.navigating = null
    this.clearRecent()
    this.updateCards()
  },
  onBack() {
    wx.navigateBack({ fail: () => wx.switchTab({ url: '/pages/home/home' }) })
  },
  onUnload() {
    this.visible = false
    this.navigating = null
    this.clearRecent()
    this.drafts.clear()
    this.readRevision++
    this.owner = null
  },
  applyList(model: WishListResponse) {
    this.model = model
    this.updateCards()
  },
  clearRecent() {
    clearTimeout(this.stampTimer)
    clearTimeout(this.recentTimer)
    this.stampTimer = this.recentTimer = undefined
    this.recent = undefined
    if (this.data.stampId || this.data.recentId) this.setData({ stampId: '', recentId: '' })
  },
  updateCards() {
    if (this.recent && !sameFulfillment(this.findWish(this.recent.id), this.recent)) this.clearRecent()
    const { state, category } = this.data
    const cards = (this.model as WishListResponse).items.filter(item => (category === 'all' || item.category === category) &&
      (state === 'all' || item.id === this.data.stampId || item.fulfilled === (state === 'done'))).map(item => ({
        ...item,
        coverUrl: this.failedCovers.get(item.id) === item.coverUrl ? '' : item.coverUrl || '',
        categoryLabel: categories.find(({ id }) => id === item.category)?.label || '',
        stampDate: (item.fulfilledDate || (item.fulfilledAt ? todayKey(new Date(item.fulfilledAt)) : '')).replace(/-/g, '.'),
      }))
    const index = cards.findIndex(card => card.id === this.data.stampId)
    if (state === 'open' && index >= 0 && this.stampIndex >= 0) cards.splice(this.stampIndex, 0, ...cards.splice(index, 1))
    this.setData({ cards, counts: this.model.counts, menuWish: this.findWish(this.data.menuId) ?? null })
  },
  onCoverError(event: WechatMiniprogram.BaseEvent) {
    const { id, src } = event.currentTarget.dataset
    if (!src || this.findWish(id)?.coverUrl !== src) return
    this.failedCovers.set(id, src)
    this.updateCards()
  },
  invitePartner() {
    if (!this.visible || this.data.loading || !this.data.ready || this.data.bound) return
    const session = getVerifiedReadySession()
    if (session?.status !== 'ready' || !session.openid || !session.coupleId || !session.couple || session.couple.memberB) return this.refresh()
    this.navigate('/pages/bind/bind')
  },
  emptyAction() {
    if (!this.data.counts.total) return this.newWish()
    this.setData({ category: 'all', state: 'all' })
    this.updateCards()
  },
  async refresh() {
    const revision = ++this.readRevision
    this.setData({ loading: true, error: '' })
    try {
      await getAppInstance().waitBoot()
      const session = getVerifiedReadySession() ?? await syncSession()
      if (revision !== this.readRevision) return
      const connected = session.status === 'ready' && !!session.openid && !!session.coupleId && !!session.couple
      const bound = connected && !!session.couple?.memberB
      if (!bound || !this.owner?.getCurrent()) {
        this.owner = null
        this.drafts.clear()
        this.failedCovers.clear()
        this.clearRecent()
        this.editBase = undefined
        this.applyList(emptyList)
        this.setData({ bound: false, ready: false, busy: false, editing: false, menuId: '' })
      }
      if (!bound) {
        this.setData({ ready: connected, error: connected ? '' : '连接尚未就绪，请恢复连接' })
        return
      }
      const owner = this.owner ?? captureCoupleWriteSession()
      this.owner = owner
      const snapshot = readPickedTicketSnapshot(owner.coupleId)
      const model = await listWishes({ fresh: true })
      if (revision !== this.readRevision || !owner.getCurrent()) return
      this.applyList(model)
      if (model.supported !== false && snapshot?.mode === 'wishes' &&
          !model.items.some(item => item.id === snapshot.id && !item.fulfilled)) {
        clearPickedTicketIfMatch(owner.coupleId, snapshot)
      }
      this.setData({ ready: true, bound: true })
    } catch {
      if (revision === this.readRevision) {
        if (!this.owner?.getCurrent()) {
          this.applyList(emptyList)
          this.setData({ ready: false, bound: false, editing: false, menuId: '' })
        }
        this.setData({ error: '暂时读不到心愿清单' })
      }
    } finally {
      if (revision === this.readRevision) this.setData({ loading: false })
    }
  },
  filterState(event: WechatMiniprogram.BaseEvent) {
    this.setData({ state: String(event.currentTarget.dataset.id) })
    this.updateCards()
  },
  filterCategory(event: WechatMiniprogram.BaseEvent) {
    this.setData({ category: String(event.currentTarget.dataset.id) })
    this.updateCards()
  },
  findWish(id: string) { return (this.model as WishListResponse).items.find(item => item.id === id) },
  showEditor(item?: WishItem) {
    if (!this.owner?.getCurrent() || this.data.busy || this.data.loading) return
    const key = item?.id || ''
    const draft = this.drafts.get(key)
    this.drafts.delete(key)
    this.setData({ restored: !!draft, canSave: !!(draft?.form.title ?? item?.title ?? '').trim() })
    if (draft) {
      this.editBase = draft.base
      this.newWishId = draft.id
      return this.setData({ editing: true, editBaseId: key, menuId: '', form: draft.form })
    }
    this.editBase = item
    this.newWishId = item ? '' : `wish-${Date.now()}-${Math.random().toString(36).slice(2)}`
    this.setData({ menuId: '', editing: true, editBaseId: item?.id || '', form: item ? { title: item.title, category: item.category, note: item.note || '' } : { ...blankFields } })
  },
  newWish() { this.showEditor() },
  editWish() {
    const item = this.findWish(this.data.menuId)
    if (item) this.showEditor(item)
  },
  stashEditor() {
    const { busy, editing, editBaseId, form } = this.data
    if (busy || !editing) return
    const base = this.editBase || blankFields
    if (form.title !== base.title || form.category !== base.category || form.note !== (base.note || '')) {
      this.drafts.set(editBaseId, { form: { ...form }, id: this.newWishId, base: this.editBase })
      wx.showToast({ title: '已暂存，再打开可继续', icon: 'none' })
    }
    this.closeEditor()
  },
  closeEditor() { if (!this.data.busy) this.setData({ editing: false }) },
  titleInput(event: WechatMiniprogram.Input) { this.setData({ 'form.title': event.detail.value, canSave: !!event.detail.value.trim() }) },
  noteInput(event: WechatMiniprogram.Input) { this.setData({ 'form.note': event.detail.value }) },
  chooseCategory(event: WechatMiniprogram.BaseEvent) {
    this.setData({ 'form.category': event.currentTarget.dataset.id })
  },
  openMenu(event: WechatMiniprogram.BaseEvent) {
    if (this.data.loading || this.data.busy || !this.owner?.getCurrent()) return
    const item = this.findWish(event.currentTarget.dataset.id)
    if (item) this.setData({ menuId: item.id, menuWish: item })
  },
  closeMenu() { if (!this.data.busy) this.setData({ menuId: '' }) },
  async saveWish() {
    const { title, category, note } = this.data.form
    const fields = { title: title.trim(), category, note: note.trim() }
    if (!fields.title) return
    const base = this.editBase
    const wishId = this.newWishId
    if (!base) return this.write(() => addWish({ ...fields, wishId }))
    const coupleId = this.owner?.coupleId || ''
    const day = todayKey()
    const ticket = readPickedTicketSnapshot(coupleId)
    const pickedAt = ticket?.mode === 'wishes' && ticket.day === day && ticket.id === base.id ? ticket.pickedAt : undefined
    const patch: Partial<WishFields> = {}
    if (fields.title !== base.title) patch.title = fields.title
    if (fields.category !== base.category) patch.category = fields.category
    if (fields.note !== (base.note || '')) patch.note = fields.note
    if (!Object.keys(patch).length) return this.closeEditor()
    return this.write(async (version: number, current?: WishItem) => {
      if (!current ||
          (patch.title !== undefined && current.title !== base.title && current.title !== fields.title) ||
          (patch.category !== undefined && current.category !== base.category && current.category !== fields.category) ||
          (patch.note !== undefined && (current.note || '') !== (base.note || '') && (current.note || '') !== fields.note)) {
        throw new Error('这条心愿已变动，请重新打开后编辑')
      }
      const { item } = await updateWish({ ...patch, wishId: base.id, version })
      if (pickedAt !== undefined && this.owner?.getCurrent()?.coupleId === coupleId && !item.fulfilled) {
        syncTodayPickedTicket(coupleId, todayKey(), { day, mode: 'wishes', id: item.id, pickedAt, title: item.title, note: item.note || '' })
      }
    }, base.id)
  },
  markFulfilled(event?: WechatMiniprogram.BaseEvent) {
    const id = this.data.menuId || event?.currentTarget.dataset.id
    if (!id) return
    let saved: Awaited<ReturnType<typeof fulfillWish>> | undefined
    return this.write(async (version: number, current?: WishItem) => {
      if (current && !current.fulfilled) saved = await fulfillWish({ wishId: id, version })
    }, id, () => {
      if (!saved?.item.fulfilled || saved.item.id !== id || saved.applied !== true ||
          saved.version !== this.model.version + 1) return
      const { item, version } = saved
      const { items, counts }: WishListResponse = this.model
      if (this.visible && !item.momentId) {
        this.clearRecent()
        this.recent = fulfillmentSnapshot(item)
        this.stampIndex = this.data.cards.findIndex(card => card.id === id)
        this.setData({ stampId: id, recentId: id })
        tapMedium()
        this.stampTimer = setTimeout(() => {
          this.stampTimer = undefined
          this.setData({ stampId: '' })
          this.updateCards()
        }, 720)
      }
      this.applyList({ version, items: items.map(row => row.id === id ? item : row),
        counts: { ...counts, open: counts.open - 1, done: counts.done + 1 } })
    })
  },
  undoRecent() {
    const snapshot = this.recent
    if (!snapshot || snapshot.id !== this.data.recentId || !sameFulfillment(this.findWish(snapshot.id), snapshot)) {
      this.clearRecent()
      return this.updateCards()
    }
    return this.restoreFulfillment(snapshot)
  },
  restoreWish() {
    const item = this.findWish(this.data.menuId)
    if (item?.fulfilled) return this.restoreFulfillment(fulfillmentSnapshot(item))
  },
  restoreFulfillment(snapshot: Fulfillment) {
    const { id, momentId } = snapshot
    return this.write((version: number, current?: WishItem) => {
      if (!sameFulfillment(current, snapshot)) {
        if (this.data.recentId === id) this.clearRecent()
        this.setData({ menuId: '' })
        throw new Error(current?.momentId && current.momentId !== momentId
          ? 'TA 刚刚补记了这次赴约，已为你更新' : '这条心愿已变动，请重新查看')
      }
      return fulfillWish({ wishId: id, fulfilled: false, version })
    }, id)
  },
  confirmDelete() {
    const id = this.data.menuId
    const base = this.findWish(id)
    if (!base || this.data.busy || this.data.loading) return
    wx.showModal({ title: '删除这条心愿？', content: base.momentId ? '关联回忆会保留。' : base.title, confirmText: '删除', success: ({ confirm }) => {
      if (confirm && this.data.menuId === id) void this.write((version: number, current?: WishItem) => {
        if (!current) return
        if (current.fulfilled !== base.fulfilled || current.momentId !== base.momentId ||
            current.title !== base.title || current.note !== base.note || current.category !== base.category) {
          throw new Error('这条心愿已变动，请重新查看')
        }
        return deleteWish(id, version)
      }, id)
    } })
  },
  async write(action: (version: number, item?: WishItem) => unknown, id = '', onSaved?: () => void) {
    const owner = this.owner
    if (!owner?.getCurrent() || !this.visible || this.data.busy || this.data.loading) return
    const isCurrent = () => owner === this.owner && !!owner.getCurrent()
    this.setData({ busy: true })
    if (!onSaved) lightHaptic()
    try {
      try {
        await action(this.model.version, this.findWish(id))
      } catch (error) {
        if (!(error instanceof Error) || !error.message.includes('心愿清单版本冲突') || !isCurrent()) throw error
        const latest = await listWishes({ fresh: true })
        if (!isCurrent()) return
        this.applyList(latest)
        await action(latest.version, this.findWish(id))
      }
      if (!isCurrent()) return
      this.setData({ editing: false, menuId: '' })
      onSaved?.()
      await this.refresh()
    } catch (error) {
      if (isCurrent()) wx.showToast({ title: error instanceof Error ? error.message : '暂时无法保存，请重试', icon: 'none' })
    } finally {
      if (owner === this.owner) this.setData({ busy: false }, () => {
        if (!onSaved || !isCurrent() || !this.visible || this.data.busy || this.data.loading || this.data.recentId !== id) return
        clearTimeout(this.recentTimer)
        this.recentTimer = setTimeout(() => this.clearRecent(), 6000)
        ;(this.recentTimer as { unref?: () => void })?.unref?.()
      })
    }
  },
  openPicks() {
    if (!this.visible || !this.owner?.getCurrent() || !this.data.counts.open || this.data.loading || this.data.busy) return
    this.navigate('/subpages/picks/picks?mode=wishes')
  },
  writeMoment(event: WechatMiniprogram.BaseEvent) {
    const owner = this.owner
    const item = this.findWish(event.currentTarget.dataset.id)
    if (!owner?.getCurrent() || !item || (item.fulfilled && !!item.momentId) || this.data.busy || this.data.loading || this.navigating) return
    const draft = prepareWishFulfillDraft({ coupleId: owner.coupleId, wishId: item.id, title: item.title, version: this.model.version })
    lightHaptic()
    if (this.data.menuId) this.setData({ menuId: '' })
    this.navigate(`/pages/compose/compose?wishFulfill=${encodeURIComponent(draft.token)}`, draft.cancel)
  },
  openMoment(event: WechatMiniprogram.BaseEvent) {
    const item = this.findWish(event.currentTarget.dataset.id)
    if (this.owner?.getCurrent() && item?.fulfilled && item.momentId) {
      this.navigate(`/pages/moment-detail/moment-detail?id=${encodeURIComponent(item.momentId)}`)
    }
  },
  navigate(url: string, cancel?: () => void) {
    if (this.navigating) return
    const request = Symbol()
    this.navigating = request
    let opened = false
    wx.navigateTo({ url, success: () => { opened = true }, fail: () => {
      cancel?.()
      if (this.visible && this.navigating === request) wx.showToast({ title: '未能打开，请重试', icon: 'none' })
    }, complete: () => {
      if (!opened && this.navigating === request) this.navigating = null
    } })
  },
})
