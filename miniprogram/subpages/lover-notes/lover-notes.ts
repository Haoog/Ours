import { getAppInstance } from '../../app'
import { captureCoupleWriteSession, getVerifiedReadySession, syncSession } from '../../services/session'
import { getThemeColor, getThemeStyle, syncTheme } from '../../services/theme'
import type { LoverNoteCategory, LoverNoteItem, LoverNoteListResponse } from '../../services/types'
import { lightHaptic as tapLight, mediumHaptic as tapMedium } from '../../utils/haptics'
import { addLoverNote, deleteLoverNote, listLoverNotes, LoverNotesConflictError, peekLoverNotes, updateLoverNote, type LoverNoteFields } from './lover-notes-store'

const categories: { id: LoverNoteCategory; label: string }[] = [
  { id: 'taste', label: '口味偏好' }, { id: 'size', label: '尺码数字' },
  { id: 'wishlist', label: '悄悄记下' }, { id: 'habit', label: '习惯暗号' },
]
const filters = [{ id: 'all', label: '全部' }, ...categories]
const inspirations: { category: LoverNoteCategory; label: string }[] = [
  { category: 'taste', label: '奶茶甜度' }, { category: 'size', label: '鞋码/戒圈' },
  { category: 'taste', label: '忌口清单' }, { category: 'wishlist', label: '想要的小礼物' },
]
type Role = LoverNoteItem['aboutRole']
type Card = LoverNoteItem & { categoryLabel: string; recorder: string; subjectName: string }
type Member = { role: Role; name: string; subjectLabel: string }
const fieldLabels = { aboutRole: '关于谁', category: '分类', label: '标题', value: '内容', pinned: '置顶' }
type Field = keyof LoverNoteFields
const noteFields = Object.keys(fieldLabels) as Field[]
type FieldChoice = 'mine' | 'latest'
type FieldConflict = { key: Field; label: string; mine: string; latest: string; mineValue: LoverNoteFields[Field]; latestValue: LoverNoteFields[Field]; choice: FieldChoice | '' }

function trimmedFields(form: LoverNoteFields): LoverNoteFields {
  return { ...form, label: form.label.trim(), value: form.value.trim() }
}

function withField<K extends Field>(form: LoverNoteFields, key: K, value: LoverNoteFields[K]): LoverNoteFields {
  return { ...form, [key]: value }
}
const emptyList: LoverNoteListResponse = { items: [], version: 0 }
const blankForm: LoverNoteFields = { aboutRole: 'A', category: 'taste', label: '', value: '', pinned: false }
const categoryName = (category: LoverNoteCategory) => categories.find(item => item.id === category)?.label ?? ''
const charCount = (value: string) => Array.from(value).length

Page({
  data: {
    themeStyle: getThemeStyle(), addIconColor: getThemeColor('--c-surface'), categories, inspirations,
    copiedId: '', keyword: '', subjectWord: '', restored: false,
    subjects: [] as Member[], aboutRole: '' as Role | '', category: 'all', query: '',
    tabs: filters.map(item => ({ ...item, count: 0 })), cards: [] as Card[], subjectTotal: 0,
    loading: true, ready: false, error: '', busy: false,
    editing: false, editId: '', form: blankForm, labelCount: 0, valueCount: 0,
    menuId: '', menuCard: null as Card | null,
    sheetError: '', conflict: false, conflictNeedsRead: false, latestCard: null as Card | null,
    fieldConflicts: [] as FieldConflict[], unresolvedFields: false,
  },
  model: emptyList,
  owner: null as ReturnType<typeof captureCoupleWriteSession> | null,
  editBase: undefined as LoverNoteItem | undefined,
  draftId: '',
  draftKey: '',
  original: blankForm,
  drafts: new Map<string, { original: LoverNoteFields; base?: LoverNoteItem; version: number; draftId: string; fields: LoverNoteFields; conflicts: FieldConflict[]; needsRead: boolean }>(),
  touch: null as { x: number; y: number } | null,
  suppressTap: '',
  copyRevision: 0,
  copyTimer: undefined as ReturnType<typeof setTimeout> | undefined,
  sheetVersion: 0,
  readRevision: 0,
  visible: false,

  onShow() {
    this.visible = true
    syncTheme(this)
    const addIconColor = getThemeColor('--c-surface')
    if (addIconColor !== this.data.addIconColor) this.setData({ addIconColor })
    if (!this.data.busy) return this.refresh()
  },
  onHide() {
    this.visible = false
    this.copyRevision++
    clearTimeout(this.copyTimer)
    if (this.data.copiedId) this.setData({ copiedId: '' })
    this.touch = null
    this.suppressTap = ''
  },
  onUnload() {
    this.onHide()
    this.drafts.clear()
    this.readRevision++
    this.owner = null
  },
  onBack() {
    tapLight()
    wx.navigateBack({ fail: () => wx.switchTab({ url: '/pages/home/home' }) })
  },
  resetSpace() {
    this.drafts.clear()
    this.copyRevision++
    this.owner = null
    this.model = emptyList
    this.editBase = undefined
    this.setData({ subjects: [], aboutRole: '', ready: false, query: '', category: 'all', editing: false, menuId: '' })
    this.updateCards()
  },
  async refresh(fresh = false) {
    const revision = ++this.readRevision
    this.setData({ loading: true, error: '' })
    try {
      await getAppInstance().waitBoot()
      await syncSession()
      if (revision !== this.readRevision) return
      const session = getVerifiedReadySession()
      if (!session?.couple || !session.coupleId) {
        this.resetSpace()
        this.setData({ error: '暂时无法打开手账，请重试' })
        return
      }
      if (!this.owner?.getCurrent()) this.resetSpace()
      const owner = this.owner ?? captureCoupleWriteSession()
      this.owner = owner
      const { role, couple } = session
      const partnerRole = role === 'A' ? 'B' : 'A'
      const me = role === 'A' ? couple.memberA : couple.memberB
      const partner = role === 'A' ? couple.memberB : couple.memberA
      const myName = me?.nickname?.trim() || '我'
      const subjects: Member[] = [{ role, name: myName, subjectLabel: `关于我（${myName}）` }]
      if (partner) {
        const name = partner.nickname?.trim() || 'TA'
        subjects.unshift({ role: partnerRole, name, subjectLabel: `关于 TA（${name}）` })
      }
      const enteredPair = this.data.subjects.length === 1 && subjects.length === 2
      const selection = subjects.find(item => item.role === this.data.aboutRole)
      this.setData({ subjects, aboutRole: !enteredPair && selection ? selection.role : subjects[0].role })
      const cached = peekLoverNotes()
      if (cached && !this.data.ready) this.applyList(cached)
      const list = await listLoverNotes({ fresh })
      if (revision === this.readRevision && owner.getCurrent() && getVerifiedReadySession()) this.applyList(list)
    } catch {
      if (revision === this.readRevision) {
        if (!this.owner?.getCurrent() || !getVerifiedReadySession()) this.resetSpace()
        this.setData({ error: '暂时读不到最新手账，请重试' })
      }
    } finally {
      if (revision === this.readRevision) this.setData({ loading: false })
    }
  },
  retryRead() { tapLight(); return this.refresh(true) },
  applyList(list: LoverNoteListResponse) {
    this.model = list
    this.setData({ ready: true })
    this.updateCards()
  },
  findNote(id: string) { return (this.model as LoverNoteListResponse).items.find(item => item.id === id) },
  toCard(item: LoverNoteItem): Card {
    const { subjects } = this.data
    return {
      ...item, categoryLabel: categoryName(item.category),
      recorder: subjects.find(member => member.role === item.updatedBy)?.name || 'TA',
      subjectName: subjects.find(member => member.role === item.aboutRole)?.subjectLabel || '关于 TA',
    }
  },
  updateCards() {
    const { aboutRole, category, query, menuId } = this.data
    const subjectNotes = (this.model as LoverNoteListResponse).items.filter(item => item.aboutRole === aboutRole)
    const keyword = query.trim().toLowerCase()
    const matches = subjectNotes.filter(item => !keyword || item.label.toLowerCase().includes(keyword) || item.value.toLowerCase().includes(keyword))
    const counts: Record<LoverNoteCategory, number> = { taste: 0, size: 0, wishlist: 0, habit: 0 }
    for (const item of matches) counts[item.category]++
    const cards = matches.filter(item => category === 'all' || item.category === category)
      .sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.updatedAt - a.updatedAt || b.createdAt - a.createdAt)
      .map(item => this.toCard(item))
    const menuNote = this.findNote(menuId)
    this.setData({ cards, keyword: query.trim(), subjectWord: aboutRole === getVerifiedReadySession()?.role ? '自己' : 'TA', subjectTotal: subjectNotes.length, menuCard: menuNote ? this.toCard(menuNote) : null,
      tabs: filters.map(item => ({ ...item, count: item.id === 'all' ? matches.length : counts[item.id as LoverNoteCategory] })) })
  },
  chooseSubject(event: WechatMiniprogram.BaseEvent) {
    const { role } = event.currentTarget.dataset
    if (!this.data.subjects.some(item => item.role === role) || role === this.data.aboutRole) return
    tapLight()
    this.setData({ aboutRole: role })
    this.updateCards()
  },
  chooseCategory(event: WechatMiniprogram.BaseEvent) {
    const { id } = event.currentTarget.dataset
    if (!filters.some(item => item.id === id) || id === this.data.category) return
    tapLight()
    this.setData({ category: id })
    this.updateCards()
  },
  search(event: WechatMiniprogram.Input) {
    this.setData({ query: event.detail.value })
    this.updateCards()
  },
  clearSearch() {
    tapLight()
    this.setData({ query: '' })
    this.updateCards()
  },
  canAct() {
    return this.visible && this.data.ready && !this.data.loading && !this.data.busy && !!this.owner?.getCurrent() && !!getVerifiedReadySession()
  },
  openEditor(item?: LoverNoteItem, inspiration?: typeof inspirations[number]) {
    if (!this.canAct() || !this.data.aboutRole) return
    tapLight()
    const { aboutRole, category } = this.data
    const form = item ? { aboutRole: item.aboutRole, category: item.category, label: item.label, value: item.value, pinned: item.pinned }
      : { ...blankForm, aboutRole, category: inspiration?.category ?? (category === 'all' ? blankForm.category : category as LoverNoteCategory), label: inspiration?.label ?? '' }
    this.draftKey = item?.id || [aboutRole, inspiration?.category, inspiration?.label].join(':')
    const draft = this.drafts.get(this.draftKey)
    this.drafts.delete(this.draftKey)
    this.original = draft?.original || { ...form }
    this.setData({ restored: !!draft })
    if (draft) {
      this.editBase = draft.base
      this.draftId = draft.draftId
      this.sheetVersion = draft.version
      this.setData({ editing: true, editId: item?.id || '', menuId: '', menuCard: null, form: draft.fields,
        labelCount: charCount(draft.fields.label), valueCount: charCount(draft.fields.value), sheetError: draft.needsRead ? '请刷新记录后继续' : '',
        conflict: draft.conflicts.length > 0, conflictNeedsRead: draft.needsRead, latestCard: item ? this.toCard(item) : null,
        fieldConflicts: draft.conflicts, unresolvedFields: draft.conflicts.some((row: FieldConflict) => !row.choice) })
      return
    }
    this.editBase = item
    this.draftId = item ? '' : `lover-${Date.now()}-${Math.random().toString(36).slice(2)}`
    this.sheetVersion = this.model.version
    this.setData({ editing: true, editId: item?.id ?? '', menuId: '', menuCard: null, form,
      labelCount: charCount(form.label), valueCount: charCount(form.value),
      sheetError: '', conflict: false, conflictNeedsRead: false, latestCard: null, fieldConflicts: [], unresolvedFields: false })
  },
  createFromSearch() {
    const { keyword, category, tabs } = this.data
    if (!keyword || tabs[0].count) return
    this.openEditor(undefined, { category: category === 'all' ? blankForm.category : category as LoverNoteCategory,
      label: Array.from(keyword).slice(0, 24).join('') })
  },
  stashEditor() {
    const { editing, busy, form, fieldConflicts, conflictNeedsRead } = this.data
    if (!editing || busy) return
    if (noteFields.some(key => form[key] !== this.original[key]) || fieldConflicts.length) {
      this.drafts.set(this.draftKey, { original: this.original, fields: { ...form }, base: this.editBase, version: this.sheetVersion,
        draftId: this.draftId, conflicts: fieldConflicts, needsRead: conflictNeedsRead })
      wx.showToast({ title: '已暂存，再打开可继续', icon: 'none' })
    }
    this.closeEditor()
  },
  newNote() { this.openEditor() },
  useInspiration(event: WechatMiniprogram.BaseEvent) {
    const inspiration = inspirations[Number(event.currentTarget.dataset.index)]
    if (inspiration) this.openEditor(undefined, inspiration)
  },
  closeEditor() {
    if (this.data.busy) return
    tapLight()
    this.setData({ editing: false })
  },
  formSubject(event: WechatMiniprogram.BaseEvent) {
    const { role } = event.currentTarget.dataset
    if (!this.data.busy && !this.data.unresolvedFields && this.data.subjects.some(item => item.role === role)) {
      tapLight()
      this.setData({ 'form.aboutRole': role })
    }
  },
  formCategory(event: WechatMiniprogram.BaseEvent) {
    const { id } = event.currentTarget.dataset
    if (!this.data.busy && !this.data.unresolvedFields && categories.some(item => item.id === id)) {
      tapLight()
      this.setData({ 'form.category': id })
    }
  },
  labelInput(event: WechatMiniprogram.Input) {
    if (this.data.busy || this.data.unresolvedFields) return this.data.form.label
    const label = Array.from(event.detail.value).slice(0, 24).join('')
    this.setData({ 'form.label': label, labelCount: charCount(label) })
    if (label !== event.detail.value) return label
  },
  valueInput(event: WechatMiniprogram.Input) {
    if (this.data.busy || this.data.unresolvedFields) return this.data.form.value
    const value = Array.from(event.detail.value).slice(0, 140).join('')
    this.setData({ 'form.value': value, valueCount: charCount(value) })
    if (value !== event.detail.value) return value
  },
  toggleFormPin() {
    if (this.data.busy || this.data.unresolvedFields) return
    tapLight()
    this.setData({ 'form.pinned': !this.data.form.pinned })
  },
  startCard(event: WechatMiniprogram.TouchEvent) {
    const point = event.touches[0]
    this.suppressTap = ''
    this.touch = point && event.touches.length === 1 ? { x: point.clientX, y: point.clientY } : null
  },
  moveCard(event: WechatMiniprogram.TouchEvent) {
    const point = event.touches[0]
    if (!point || event.touches.length !== 1 || !this.touch || Math.hypot(point.clientX - this.touch.x, point.clientY - this.touch.y) > 9) {
      this.touch = null
    }
  },
  cancelCard() { this.touch = null },
  longCopy(event: WechatMiniprogram.BaseEvent) {
    const item = this.findNote(event.currentTarget.dataset.id)
    if (!this.touch || !item || !this.canAct()) return
    this.touch = null
    this.suppressTap = item.id
    const revision = ++this.copyRevision
    wx.setClipboardData({ data: item.value, success: () => {
      if (revision !== this.copyRevision || !this.canAct()) return
      tapLight()
      clearTimeout(this.copyTimer)
      this.setData({ copiedId: item.id })
      this.copyTimer = setTimeout(() => this.setData({ copiedId: '' }), 1300)
    }, fail: () => {
      if (revision === this.copyRevision && this.visible) wx.showToast({ title: '暂时复制不了，请重试', icon: 'none' })
    } })
  },
  openMenu(event: WechatMiniprogram.BaseEvent) {
    if (this.suppressTap === event.currentTarget.dataset.id) { this.suppressTap = ''; return }
    if (!this.canAct()) return
    const item = this.findNote(event.currentTarget.dataset.id)
    if (!item) return
    tapLight()
    this.sheetVersion = this.model.version
    this.copyRevision++
    this.setData({ menuId: item.id, menuCard: this.toCard(item), sheetError: '', conflict: false, conflictNeedsRead: false })
  },
  closeMenu() {
    if (this.data.busy) return
    tapLight()
    this.setData({ menuId: '', menuCard: null })
  },
  editNote() {
    const item = this.data.menuCard
    if (item) this.openEditor(item)
  },
  copyNote() {
    const item = this.data.menuCard
    if (!item || !this.canAct()) return
    tapLight()
    const revision = ++this.copyRevision
    const version = this.sheetVersion
    const current = () => revision === this.copyRevision && this.data.menuId === item.id &&
      this.sheetVersion === version && this.canAct()
    wx.setClipboardData({ data: item.value,
      success: () => { if (current()) this.closeMenu() },
      fail: () => { if (current()) wx.showToast({ title: '暂时复制不了，请重试', icon: 'none' }) },
    })
  },
  togglePin() {
    const item = this.data.menuCard
    if (item) return this.write(() => updateLoverNote({ noteId: item.id, pinned: !item.pinned, version: this.sheetVersion }))
  },
  confirmDelete() {
    const item = this.data.menuCard
    if (!item || !this.canAct() || this.data.conflictNeedsRead) return
    tapLight()
    const version = this.sheetVersion
    wx.showModal({ title: '删除这条偏爱？', content: item.label, confirmText: '删除', success: ({ confirm }) => {
      if (confirm && this.data.menuId === item.id && this.sheetVersion === version) {
        void this.write(() => deleteLoverNote(item.id, version))
      }
    } })
  },
  saveNote() {
    if (!this.canAct() || this.data.conflictNeedsRead || this.data.unresolvedFields) return
    const { form, editing, conflict, latestCard } = this.data
    if (!editing || (conflict && !latestCard)) return
    const fields = trimmedFields(form)
    if (!this.data.subjects.some(item => item.role === fields.aboutRole)) {
      this.setData({ sheetError: '请选择这条偏爱是关于谁的' })
      return
    }
    if (!fields.label || charCount(fields.label) > 24 || !fields.value || charCount(fields.value) > 140) {
      this.setData({ sheetError: '请填写 1–24 字的标题和 1–140 字的内容' })
      return
    }
    const base = this.editBase
    if (!base) {
      const draftId = this.draftId
      return this.write(() => addLoverNote({ ...fields, noteId: draftId }), fields.aboutRole, (receipt: Awaited<ReturnType<typeof addLoverNote>>) => {
        const { item, version } = receipt
        if (noteFields.every(key => item[key] === fields[key])) return true
        this.editBase = item
        this.draftId = ''
        this.sheetVersion = version
        this.setData({ editId: item.id, sheetError: '原条目已保存，请确认以最新版本更新修改' })
        return false
      })
    }
    const changes = noteFields.filter(key => base[key] !== fields[key]).map(key => [key, fields[key]] as const)
    if (!changes.length) return this.closeEditor()
    return this.write(() => updateLoverNote({ ...Object.fromEntries(changes), noteId: base.id, version: this.sheetVersion }),
      fields.aboutRole !== base.aboutRole ? fields.aboutRole : undefined)
  },
  async write<T>(action: () => Promise<T>, showSubject?: Role, accept?: (receipt: T) => boolean) {
    if (!this.canAct() || this.data.conflictNeedsRead) return
    const owner = this.owner
    const isCurrent = () => !!owner?.getCurrent() && !!getVerifiedReadySession() && owner === this.owner
    this.setData({ busy: true, sheetError: '' })
    try {
      const receipt = await action()
      if (!isCurrent() || (accept && !accept(receipt))) return
      tapMedium()
      this.setData({ editing: false, menuId: '', menuCard: null })
      if (showSubject) {
        this.setData({ aboutRole: showSubject, category: 'all', query: '' })
        this.updateCards()
      }
      await this.refresh(true)
    } catch (error) {
      if (!isCurrent()) return
      if (error instanceof LoverNotesConflictError) {
        this.setData({ conflictNeedsRead: true })
        await this.loadConflict()
      } else {
        this.setData({ sheetError: error instanceof Error ? error.message : '暂时无法保存，请重试' })
      }
    } finally {
      this.finishWrite(owner)
    }
  },
  async retryConflict() {
    if (!this.canAct()) return
    const owner = this.owner
    tapLight()
    this.setData({ busy: true })
    try { await this.loadConflict() } finally { this.finishWrite(owner) }
  },
  finishWrite(owner: typeof this.owner) {
    if (owner && owner === this.owner && owner.getCurrent() && getVerifiedReadySession()) {
      this.setData({ busy: false })
    } else if (!this.owner || owner === this.owner) {
      this.setData({ busy: false })
      if (this.visible) return this.refresh(true)
    }
  },
  fieldText(key: Field, fields: LoverNoteFields): string {
    if (key === 'aboutRole') return this.data.subjects.find(member => member.role === fields.aboutRole)?.subjectLabel || '关于 TA'
    if (key === 'category') return categoryName(fields.category)
    if (key === 'pinned') return fields.pinned ? '置顶' : '不置顶'
    return fields[key]
  },
  mergeLatest(item: LoverNoteItem): FieldConflict[] {
    const base = this.editBase
    if (!base) return []
    const mine = trimmedFields(this.data.form)
    let form = this.data.form
    const conflicts: FieldConflict[] = []
    for (const key of noteFields) {
      if (mine[key] === base[key]) {
        form = withField(form, key, item[key])
      } else if (item[key] !== base[key] && item[key] !== mine[key]) {
        conflicts.push({ key, label: fieldLabels[key], mine: this.fieldText(key, mine), latest: this.fieldText(key, item),
          mineValue: mine[key], latestValue: item[key], choice: '' })
      }
    }
    this.editBase = item
    this.setData({ form, labelCount: charCount(form.label), valueCount: charCount(form.value) })
    return conflicts
  },
  chooseConflictField(event: WechatMiniprogram.BaseEvent) {
    if (!this.canAct() || !this.data.editing) return
    const { key, choice } = event.currentTarget.dataset
    if (choice !== 'mine' && choice !== 'latest') return
    const row = this.data.fieldConflicts.find(item => item.key === key)
    if (!row || row.choice === choice) return
    const form = withField(this.data.form, row.key, choice === 'latest' ? row.latestValue : row.mineValue)
    const fieldConflicts = this.data.fieldConflicts.map(item => item === row ? { ...item, choice } : item)
    this.setData({ form, labelCount: charCount(form.label), valueCount: charCount(form.value), fieldConflicts,
      unresolvedFields: fieldConflicts.some(item => !item.choice) })
  },
  async loadConflict() {
    const owner = this.owner
    const isCurrent = () => !!owner?.getCurrent() && !!getVerifiedReadySession() && owner === this.owner
    try {
      const latest = await listLoverNotes({ fresh: true })
      if (!isCurrent()) return
      this.applyList(latest)
      this.sheetVersion = latest.version
      const item = this.findNote(this.data.editId && this.data.editing ? this.data.editId : this.data.menuId)
      const fieldConflicts = item && this.data.editing ? this.mergeLatest(item) : []
      this.setData({ conflict: true, conflictNeedsRead: false, latestCard: item ? this.toCard(item) : null,
        fieldConflicts, unresolvedFields: fieldConflicts.length > 0,
        sheetError: item ? (this.data.editing
          ? (fieldConflicts.length ? '这些字段双方都改过，请逐项选择保留哪一版。' : '已合并对方的最新改动，请确认后保存。')
          : '手账有了新改动，请核对后再操作。') : '这条记录已被删除。' })
    } catch {
      if (isCurrent()) this.setData({ sheetError: '暂时读不到最新记录，请刷新后再操作' })
    }
  },
})
