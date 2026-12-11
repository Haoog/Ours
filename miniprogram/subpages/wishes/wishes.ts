import { getAppInstance } from '../../app'
import { todayKey } from '../../services/date'
import { prepareWishFulfillDraft } from '../../services/moments-list-state'
import { captureCoupleWriteSession, getVerifiedReadySession, syncSession } from '../../services/session'
import { fulfillWish, listWishes } from '../../services/store'
import { addWish, deleteWish, updateWish } from './wish-store'
import { getThemeStyle, syncTheme } from '../../services/theme'
import type { WishCategory, WishItem, WishListResponse } from '../../services/types'
import { lightHaptic } from '../../utils/haptics'

const categories: { id: WishCategory; label: string }[] = [
  { id: 'travel', label: '旅行' }, { id: 'food', label: '美食' },
  { id: 'home', label: '宅家' }, { id: 'ritual', label: '仪式感' },
]
const states = [{ id: 'all', label: '全部' }, { id: 'open', label: '未赴约' }, { id: 'done', label: '已赴约' }]
type WishFields = { title: string; category: WishCategory; note: string }
type WishCard = WishItem & { categoryLabel: string; stampDate: string }
const blankFields: WishFields = { title: '', category: 'travel', note: '' }
const emptyList: WishListResponse = { items: [], version: 0, counts: { total: 0, done: 0, open: 0 } }

Page({
  data: {
    themeStyle: getThemeStyle(), categories, states,
    categoryFilters: [{ id: 'all', label: '全部' }, ...categories],
    category: 'all', state: 'all', cards: [] as WishCard[], counts: emptyList.counts,
    loading: true, ready: false, bound: false, error: '', busy: false,
    editing: false, editBaseId: '', form: blankFields, menuId: '',
    menuWish: null as WishItem | null,
  },
  model: emptyList,
  owner: null as ReturnType<typeof captureCoupleWriteSession> | null,
  editBase: undefined as WishItem | undefined,
  newWishId: '',
  readRevision: 0,
  navigating: false,
  visible: false,

  onShow() {
    this.visible = true
    syncTheme(this)
    if (!this.data.busy) return this.refresh()
  },
  onHide() { this.visible = false },
  onBack() {
    wx.navigateBack({ fail: () => wx.switchTab({ url: '/pages/home/home' }) })
  },
  onUnload() {
    this.visible = false
    this.readRevision++
    this.owner = null
  },
  applyList(model: WishListResponse) {
    this.model = model
    this.updateCards()
  },
  updateCards() {
    const { state, category } = this.data
    const cards = (this.model as WishListResponse).items.filter(item => (category === 'all' || item.category === category) &&
      (state === 'all' || item.fulfilled === (state === 'done'))).map(item => ({
        ...item,
        categoryLabel: categories.find(({ id }) => id === item.category)?.label || '',
        stampDate: (item.fulfilledDate || (item.fulfilledAt ? todayKey(new Date(item.fulfilledAt)) : '')).replace(/-/g, '.'),
      }))
    this.setData({ cards, counts: this.model.counts, menuWish: this.findWish(this.data.menuId) ?? null })
  },
  async refresh() {
    const revision = ++this.readRevision
    this.setData({ loading: true, error: '' })
    try {
      await getAppInstance().waitBoot()
      const session = getVerifiedReadySession() ?? await syncSession()
      if (revision !== this.readRevision) return
      const bound = session.status === 'ready' && !!session.couple?.memberB
      if (!bound || !this.owner?.getCurrent()) {
        this.owner = null
        this.editBase = undefined
        this.applyList(emptyList)
        this.setData({ bound: false, ready: false, editing: false, menuId: '' })
      }
      if (!bound) {
        this.setData({ ready: true })
        return
      }
      const owner = this.owner ?? captureCoupleWriteSession()
      this.owner = owner
      const model = await listWishes({ fresh: true })
      if (revision !== this.readRevision || !owner.getCurrent()) return
      this.applyList(model)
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
    this.editBase = item
    this.newWishId = item ? '' : `wish-${Date.now()}-${Math.random().toString(36).slice(2)}`
    this.setData({ menuId: '', editing: true, editBaseId: item?.id || '', form: item ? { title: item.title, category: item.category, note: item.note || '' } : { ...blankFields } })
  },
  newWish() { this.showEditor() },
  editWish() {
    const item = this.findWish(this.data.menuId)
    if (item) this.showEditor(item)
  },
  closeEditor() { if (!this.data.busy) this.setData({ editing: false }) },
  titleInput(event: WechatMiniprogram.Input) { this.setData({ 'form.title': event.detail.value }) },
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
    const patch: Partial<WishFields> = {}
    if (fields.title !== base.title) patch.title = fields.title
    if (fields.category !== base.category) patch.category = fields.category
    if (fields.note !== (base.note || '')) patch.note = fields.note
    if (!Object.keys(patch).length) return this.closeEditor()
    return this.write((version: number, current?: WishItem) => {
      if (!current ||
          (patch.title !== undefined && current.title !== base.title && current.title !== fields.title) ||
          (patch.category !== undefined && current.category !== base.category && current.category !== fields.category) ||
          (patch.note !== undefined && (current.note || '') !== (base.note || '') && (current.note || '') !== fields.note)) {
        throw new Error('这条心愿已变动，请重新打开后编辑')
      }
      return updateWish({ ...patch, wishId: base.id, version })
    }, base.id)
  },
  markFulfilled() {
    const id = this.data.menuId
    if (id) return this.write((version: number, current?: WishItem) => current && !current.fulfilled ? fulfillWish({ wishId: id, version }) : undefined, id)
  },
  restoreWish() {
    const id = this.data.menuId
    if (id) return this.write((version: number, current?: WishItem) => current?.fulfilled
      ? fulfillWish({ wishId: id, fulfilled: false, version }) : undefined, id)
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
  async write(action: (version: number, item?: WishItem) => unknown, id = '') {
    const owner = this.owner
    if (!owner?.getCurrent() || !this.visible || this.data.busy || this.data.loading) return
    const isCurrent = () => owner === this.owner && !!owner.getCurrent()
    this.setData({ busy: true })
    lightHaptic()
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
      await this.refresh()
    } catch (error) {
      if (isCurrent()) wx.showToast({ title: error instanceof Error ? error.message : '暂时无法保存，请重试', icon: 'none' })
    } finally {
      if (owner === this.owner || !this.owner) this.setData({ busy: false })
    }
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
    this.navigating = true
    wx.navigateTo({ url, fail: () => {
      cancel?.()
      if (this.visible) wx.showToast({ title: '未能打开，请重试', icon: 'none' })
    }, complete: () => { this.navigating = false } })
  },
})
