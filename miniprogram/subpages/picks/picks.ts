import { getAppInstance } from '../../app'
import { prepareCollectionTagDraft, prepareWishFulfillDraft } from '../../services/moments-list-state'
import { captureCoupleWriteSession, getVerifiedReadySession, syncSession } from '../../services/session'
import { getThemeStyle, syncTheme } from '../../services/theme'
import type { MomentLocation, PickCategory, PickItem, PickListResponse } from '../../services/types'
import { readPartnerNoteHints } from '../../utils/partner-note-hints'
import { resolveCloudUrl } from '../../utils/cloud-url-cache'
import { lightHaptic, mediumHaptic } from '../../utils/haptics'
import {
  addPick, deletePick, discardPickPhoto, hasPickContent, listOpenWishes, listPicks, newPickId, recordPickDraw, updatePick, uploadPickPhoto,
  type PickFields,
} from './picks-store'

import { todayKey } from '../../services/date'
import {
  clearPastPickedTicket, clearPickedTicketIfMatch, PICKED_TICKET_STORAGE_KEY as ticketKey,
  readPickedTicketForReopen, syncTodayPickedTicket,
} from '../../utils/picked-ticket'
type Ticket = PickFields & { id: string; mode: Mode; photoUrl: string; wishId: string; day: string; pickedAt: number }
function tickets(): Record<string, Ticket> {
  try {
    const raw = wx.getStorageSync(ticketKey)
    const value = typeof raw === 'string' && raw.trim() ? JSON.parse(raw) : raw
    return value && typeof value === 'object' && !Array.isArray(value) ? { ...value } : {}
  } catch { return {} }
}

type Mode = PickCategory | 'wishes'
type AccelerationListener = Parameters<typeof wx.onAccelerometerChange>[0]
type Owner = ReturnType<typeof captureCoupleWriteSession>
type PoolEntry = PickFields & { id: string; photoUrl: string; photoSrc: string; pickedCount: number; label: string; numbered: string; hasCoordinates: boolean }
type PhotoState = { src: string; failed: boolean; retrying?: boolean; attempt: number }
type PendingPhoto = { path: string; id: string; uploadedAt: number; owner: { coupleId: string; openid: string } }
type Form = PickFields & { addressEdited?: boolean; photoUrl: string; localPhoto: string }
const modes: { id: Mode; label: string; stamp: string; placeholder: string }[] = [
  { id: 'food', label: '今晚吃什么', stamp: '晚餐签', placeholder: '商家名' },
  { id: 'place', label: '周末去哪', stamp: '出门签', placeholder: '地点名' },
  { id: 'movie', label: '看什么电影', stamp: '电影签', placeholder: '片名' },
  { id: 'wishes', label: '未赴之约', stamp: '赴约签', placeholder: '' },
]
const blank: Form = { title: '', address: '', latitude: null, longitude: null, photoFileId: '', note: '', photoUrl: '', localPhoto: '' }
const drawIntervals = [70, 95, 125, 165, 220, 280]
const shakeThreshold = 1.6
const shakeCooldownMs = 1500

function within(value: string, length: number): string {
  return Array.from(value).slice(0, length).join('')
}

function coordinates(fields: PickFields): MomentLocation | null {
  const { title, address, latitude, longitude } = fields
  return address && latitude !== null && longitude !== null && Number.isFinite(latitude) && Number.isFinite(longitude) &&
    Math.abs(latitude) <= 90 && Math.abs(longitude) <= 180
    ? { name: title || address, address, latitude, longitude } : null
}

function pickFields(form: PickFields): PickFields {
  const location = coordinates(form)
  return { title: form.title.trim(), address: form.address.trim(), note: form.note.trim(), photoFileId: form.photoFileId,
    latitude: location?.latitude ?? null, longitude: location?.longitude ?? null }
}

function sameFields(left: PickFields, right: PickFields): boolean {
  return JSON.stringify(pickFields(left)) === JSON.stringify(pickFields(right))
}

function poolEntry(item: PickFields & { id: string; pickedCount: number; photoUrl: string }, index: number): PoolEntry {
  const photoSrc = item.photoUrl || item.photoFileId
  return { ...item, photoSrc, label: item.title || item.address || (photoSrc ? `照片签 #${index + 1}` : '一支签'),
    numbered: String(index + 1).padStart(3, '0'), hasCoordinates: !!coordinates(item) }
}

function cancelled(error: WechatMiniprogram.GeneralCallbackResult): boolean {
  return /cancel/i.test(error?.errMsg || '')
}

function toast(title: string): void {
  wx.showToast({ title, icon: 'none' })
}

Page({
  data: {
    themeStyle: getThemeStyle(), modes, mode: modes[0], pool: [] as PoolEntry[],
    loading: true, ready: false, single: false, drawable: false, error: '', editing: false, editId: '', form: blank, canSave: false,
    busy: false, picking: false, drawing: false, rolling: null as PoolEntry | null, result: null as (PoolEntry & { serial: string }) | null, navigating: false,
    ticket: null as Ticket | null, sensorUnavailable: false, restored: false,
    photoStates: {} as Record<string, PhotoState>, formPhotoFailed: false, tasteHints: [] as string[],
  },
  owner: null as Owner | null,
  pickModel: null as PickListResponse | null,
  wishVersion: 0,
  visible: false,
  unloaded: false,
  readRevision: 0,
  poolSource: null as { owner: Owner; mode: Mode; revision: number } | null,
  canDraw(): boolean {
    const { mode, pool, ready, loading, error } = this.data
    const source = this.poolSource
    return this.visible && !this.unloaded && !!source && source.owner === this.owner &&
      source.owner.getCurrent()?.coupleId === source.owner.coupleId && source.mode === mode.id &&
      source.revision === this.readRevision && ready && !loading && !error && pool.length > 0
  },
  syncTicket(ticket: Ticket | null | undefined, mode: Mode, item: PickFields & { id: string; photoUrl?: string; label?: string }) {
    const owner = this.owner
    if (!owner?.getCurrent() || !ticket || ticket.mode !== mode || ticket.id !== item.id) return
    const next = { ...ticket, ...pickFields(item), title: item.title.trim() || item.address.trim() || item.label || '照片签', photoUrl: item.photoUrl ?? (item.photoFileId === ticket.photoFileId ? ticket.photoUrl : '') }
    if (syncTodayPickedTicket(owner.coupleId, todayKey(), next)) this.setData({ ticket: next })
  },
  invitePartner() {
    const session = getVerifiedReadySession()
    if (!this.visible || this.data.loading || this.data.navigating || !this.data.single) return
    if (session?.status !== 'ready' || !session.openid || !session.coupleId || !session.couple || session.couple.memberB) return this.refresh()
    this.setData({ navigating: true })
    wx.navigateTo({ url: '/pages/bind/bind', fail: () => toast('暂时无法打开邀请'),
      complete: () => { if (!this.unloaded) this.setData({ navigating: false }) } })
  },
  previewRequest: null as symbol | null,
  drawTimer: undefined as ReturnType<typeof setTimeout> | undefined,
  lastDraws: {} as Partial<Record<Mode, string>>,
  wishDrawCounts: new Map<string, number>(),
  accelerationListener: null as AccelerationListener | null,
  lastDrawAt: -Infinity,
  drawWrites: Promise.resolve(),
  editBase: undefined as PickItem | undefined,
  addId: '',
  pendingPhoto: undefined as PendingPhoto | undefined,

  drafts: new Map<string, { base?: PickItem; form: Form; addId: string; photo?: PendingPhoto }>(),
  showTicket: false,
  explicitMode: false,
  onLoad(query?: { mode?: string; ticket?: string }) {
    this.showTicket = query?.ticket === '1'
    const mode = modes.find(item => item.id === query?.mode)
    this.explicitMode = !!mode
    if (mode) this.setData({ mode })
  },
  onShow() {
    this.visible = true
    this.startShakeSensor()
    syncTheme(this)
    if (this.data.loading || !this.owner?.getCurrent() || (!this.data.busy && !this.data.editing && !this.data.result &&
        (this.data.ticket || this.data.mode.id === 'wishes' || !this.pickModel))) return this.refresh()
    this.setData({ drawable: this.canDraw() })
    this.refreshTasteHints()
  },
  onHide() {
    this.visible = false
    this.clearTasteHints()
    this.stopShakeSensor()
    if (this.data.loading) this.readRevision++
    this.previewRequest = null
    this.stopDraw()
  },
  onUnload() {
    this.unloaded = true
    this.visible = false
    this.stopShakeSensor()
    this.readRevision++
    this.stopDraw()
    this.discardPendingPhoto()
    this.clearDrafts()
    this.owner = null
  },
  tasteRequest: null as symbol | null,
  clearTasteHints() {
    this.tasteRequest = null
    if (this.data.tasteHints.length) this.setData({ tasteHints: [] })
  },
  refreshTasteHints() {
    this.clearTasteHints()
    const owner = this.owner
    if (!this.visible || this.data.mode.id !== 'food' || !owner?.getCurrent()) return
    const request = Symbol()
    this.tasteRequest = request
    const isCurrent = () => this.visible && this.tasteRequest === request && this.owner === owner &&
      !!owner.getCurrent() && this.data.mode.id === 'food'
    void readPartnerNoteHints('taste', isCurrent).then(tasteHints => {
      if (tasteHints.length && isCurrent()) this.setData({ tasteHints })
    })
  },
  openTasteNotes() {
    if (!this.visible || this.data.navigating || this.data.mode.id !== 'food' || !this.data.tasteHints.length || !this.owner?.getCurrent()) return
    this.setData({ navigating: true })
    const unlock = () => { if (!this.unloaded) this.setData({ navigating: false }) }
    try { wx.navigateTo({ url: '/subpages/lover-notes/lover-notes', fail: unlock, complete: unlock }) }
    catch { unlock() }
  },
  onBack() {
    wx.navigateBack({ fail: () => wx.switchTab({ url: '/pages/home/home' }) })
  },

  async onPullDownRefresh() {
    try {
      if (!this.data.busy && !this.data.navigating) await this.refresh()
    } finally {
      wx.stopPullDownRefresh()
    }
  },

  async refresh() {
    const revision = ++this.readRevision
    let mode = this.data.mode.id
    this.stopDraw()
    this.clearTasteHints()
    this.poolSource = null
    this.setData({ loading: true, drawable: false, single: false, error: '' })
    try {
      await getAppInstance().waitBoot()
      const session = getVerifiedReadySession() ?? await syncSession()
      if (revision !== this.readRevision) return
      const connected = session.status === 'ready' && !!session.openid && !!session.coupleId && !!session.couple
      const ready = connected && !!session.couple?.memberB
      if (!ready || !this.owner?.getCurrent()) {
        this.owner = null
        this.pickModel = null
        this.lastDraws = {}
        this.wishDrawCounts.clear()
        this.clearDrafts()
        this.resetEditor()
        this.setData({ ticket: null, ready: false, pool: [], result: null, busy: false, navigating: false, photoStates: {} })
      }
      if (!ready) {
        const single = connected && !session.couple?.memberB
        this.setData({ single, error: single ? '' : '连接尚未就绪' })
        return
      }
      mode = this.data.mode.id
      const owner = this.owner ?? captureCoupleWriteSession()
      this.owner = owner
      const day = todayKey()
      const scope = JSON.stringify([session.openid, owner.coupleId, session.role])
      const ticket = readPickedTicketForReopen(owner.coupleId, day, scope, true)
      const target = modes.find(row => row.id === ticket?.mode)
      if (target && (this.showTicket || (!this.data.ready && !this.explicitMode))) {
        mode = target.id
        if (target.id !== this.data.mode.id) this.setData({ mode: target, pool: [], result: null, photoStates: {} })
      }
      if (!ticket) clearPastPickedTicket(owner.coupleId, day)
      this.setData({ ticket })
      let wishesSupported = true
      if (mode === 'wishes') {
        const model = await listOpenWishes()
        if (revision !== this.readRevision || !owner.getCurrent()) return
        wishesSupported = model.supported !== false
        this.wishVersion = model.version
        this.setData({ pool: model.items.map((wish, index) => poolEntry({ ...blank, id: wish.id, title: wish.title,
          note: wish.note || '', pickedCount: 0 }, index)) })
      } else {
        await this.drawWrites
        if (revision !== this.readRevision || !owner.getCurrent()) return
        const model = await listPicks(owner.coupleId)
        if (revision !== this.readRevision || !owner.getCurrent()) return
        mode = this.data.mode.id
        this.applyPicks(model)
      }
      this.poolSource = { owner, mode, revision }
      this.refreshTasteHints()
      const previous = this.data.result
      const latest = previous && this.data.pool.find(row => row.id === previous.id)
      this.setData({ ready: true, result: previous && latest ? { ...latest, serial: previous.serial, pickedCount: Math.max(previous.pickedCount, latest.pickedCount) } : null })
      if (ticket) {
        const found = this.data.pool.find(row => row.id === ticket?.id)
        let entry = found
        if (ticket.mode !== mode) {
          try {
            if (ticket.mode === 'wishes') {
              const wishes = await listOpenWishes()
              wishesSupported = wishes.supported !== false
              const wish = wishes.items.find(row => row.id === ticket?.id)
              entry = wish && poolEntry({ ...blank, id: wish.id, title: wish.title, note: wish.note || '', pickedCount: 0 }, 0)
            } else {
              const model = mode === 'wishes' ? await listPicks(owner.coupleId) : this.pickModel
              entry = model?.items.filter((row: PickItem) => row.category === ticket?.mode).map(poolEntry).find((row: PoolEntry) => row.id === ticket?.id)
            }
          } catch { return }
          if (revision !== this.readRevision || !owner.getCurrent()) return
        }
        if (entry) this.syncTicket(ticket, ticket.mode, entry)
        else if (ticket.mode !== 'wishes' || wishesSupported) this.expireTicket(ticket)
        if (this.showTicket && found && ticket.mode === mode) {
          this.setData({ result: { ...found, pickedCount: Math.max(1, found.pickedCount, this.wishDrawCounts.get(found.id) || 0), serial: found.numbered.padStart(4, '0') } })
        }
      }
      this.showTicket = false
    } catch {
      if (revision === this.readRevision) this.setData({ error: mode === 'wishes' ? '暂时读不到心愿清单' : '暂时读不到签筒' })
    } finally {
      if (revision === this.readRevision) {
        this.setData({ loading: false })
        this.setData({ drawable: this.canDraw() })
      }
    }
  },
  applyPicks(model: PickListResponse, mode?: (typeof modes)[number]) {
    this.pickModel = model
    mode ??= this.data.mode as (typeof modes)[number]
    if (mode.id === 'wishes') return
    const pool = model.items.filter(item => item.category === mode.id).map(poolEntry)
    const photoStates: Record<string, PhotoState> = {}
    const previousPool = new Map(this.data.pool.map(item => [item.id, item]))
    for (const item of pool) {
      const previous = previousPool.get(item.id)
      const state = this.data.photoStates[item.id]
      if (state && previous?.photoSrc === item.photoSrc && previous.photoFileId === item.photoFileId) photoStates[item.id] = state
    }
    this.setData({ mode, pool, photoStates })
  },
  switchMode(event: WechatMiniprogram.BaseEvent) {
    const mode = modes.find(item => item.id === event.currentTarget.dataset.id)
    if (!mode || mode.id === this.data.mode.id || this.data.busy || this.data.navigating || this.data.editing) return
    this.stopDraw()
    this.clearTasteHints()
    this.showTicket = false
    this.explicitMode = true
    this.poolSource = null
    this.setData({ drawable: false })
    if (mode.id !== 'wishes' && this.pickModel && this.owner?.getCurrent() && !this.data.error) {
      const revision = ++this.readRevision
      this.setData({ loading: false, error: '', result: null })
      this.applyPicks(this.pickModel, mode)
      this.poolSource = { owner: this.owner, mode: mode.id, revision }
      this.refreshTasteHints()
      this.setData({ drawable: this.canDraw() })
      return
    }
    const readingPicks = this.data.loading && this.data.mode.id !== 'wishes' && mode.id !== 'wishes'
    this.setData({ mode, pool: [], result: null, photoStates: {} })
    if (!readingPicks) return this.refresh()
  },

  startShakeSensor() {
    if (this.accelerationListener) return
    if (typeof wx.startAccelerometer !== 'function' ||
        typeof wx.onAccelerometerChange !== 'function' || typeof wx.offAccelerometerChange !== 'function' ||
        typeof wx.stopAccelerometer !== 'function') return this.setData({ sensorUnavailable: true })
    let previous: Parameters<AccelerationListener>[0] | undefined
    const listener: AccelerationListener = sample => {
      if (!this.visible || this.accelerationListener !== listener) return
      const last = previous
      previous = sample
      const { result, editing, drawing } = this.data
      if (!this.canDraw() || !last || result || editing || drawing || Date.now() - this.lastDrawAt <= shakeCooldownMs) return
      if (Math.hypot(sample.x - last.x, sample.y - last.y, sample.z - last.z) > shakeThreshold) this.shake()
    }
    this.accelerationListener = listener
    const fail = () => {
      if (this.accelerationListener !== listener) return
      this.setData({ sensorUnavailable: true })
      this.stopShakeSensor()
    }
    try {
      this.setData({ sensorUnavailable: false })
      wx.onAccelerometerChange(listener)
      wx.startAccelerometer({ interval: 'ui', fail })
    } catch { fail() }
  },
  stopShakeSensor() {
    const listener = this.accelerationListener
    if (!listener) return
    this.accelerationListener = null
    wx.offAccelerometerChange(listener)
    wx.stopAccelerometer({ fail() {} })
  },
  stopDraw() {
    if (this.drawTimer !== undefined) clearTimeout(this.drawTimer)
    this.drawTimer = undefined
    if (!this.unloaded && this.data.drawing) this.setData({ drawing: false, rolling: null })
  },
  shake() {
    const { pool, mode, drawing, busy, editing, navigating } = this.data
    const owner = this.owner
    if (!owner || !this.canDraw() || drawing || busy || editing || navigating) return
    const source = this.poolSource
    this.lastDrawAt = Date.now()
    const alternatives = pool.filter(item => item.id !== this.lastDraws[mode.id])
    const eligible = alternatives.length ? alternatives : pool
    const next = eligible[Math.floor(Math.random() * eligible.length)]
    const first = pool.findIndex(item => item.id === next.id)
    if (pool.length > 1) this.setData({ drawing: true, result: null, rolling: pool[(first + 1) % pool.length] })
    lightHaptic()
    let step = 0
    const tick = () => {
      this.drawTimer = undefined
      if (source !== this.poolSource || !this.canDraw()) {
        this.stopDraw()
        return
      }
      step++
      if (pool.length > 1 && step < drawIntervals.length) {
        this.setData({ rolling: pool[(first + step + 1) % pool.length] })
        this.drawTimer = setTimeout(tick, drawIntervals[step])
        return
      }
      this.lastDraws[mode.id] = next.id
      const pickedCount = (mode.id === 'wishes' ? this.wishDrawCounts.get(next.id) ?? 0 : next.pickedCount) + 1
      if (mode.id === 'wishes') this.wishDrawCounts.set(next.id, pickedCount)
      this.setData({ drawing: false, rolling: null,
        result: { ...next, serial: next.numbered.padStart(4, '0'), pickedCount } })
      mediumHaptic()
      if (mode.id !== 'wishes') this.queueDraw(owner, next.id)
    }
    if (pool.length === 1) return tick()
    this.drawTimer = setTimeout(tick, drawIntervals[0])
  },
  queueDraw(owner: Owner, pickId: string) {
    this.drawWrites = this.drawWrites.then(async () => {
      if (!owner.getCurrent()) return
      const { item, version } = await recordPickDraw(owner.coupleId, pickId)
      if (this.unloaded || this.owner !== owner || !owner.getCurrent()) return
      const model: PickListResponse | null = this.pickModel
      if (!model || version <= model.version) return
      this.applyPicks({ ...model, version: version === model.version + 1 ? version : model.version,
        items: model.items.map(row => row.id === item.id ? { ...row, pickedCount: item.pickedCount, lastPickedAt: item.lastPickedAt } : row) })
    }).catch(() => { /* The result is usable even if the count couldn't be recorded. */ })
  },
  closeResult() {
    if (!this.data.navigating) this.setData({ result: null })
  },
  expireTicket(ticket: Ticket) {
    const owner = this.owner
    if (!owner?.getCurrent()) return
    this.setData({ ticket: null, result: this.data.result?.id === ticket.id ? null : this.data.result })
    clearPickedTicketIfMatch(owner.coupleId, ticket)
  },
  reopenTicket() {
    if (!this.data.ticket || this.data.loading || this.data.drawing || this.data.busy || this.data.editing) return
    this.showTicket = true
    return this.refresh()
  },
  takeResult() {
    const { result, mode, navigating } = this.data
    const owner = this.owner
    if (!owner || !this.canDraw() || !result || navigating || !this.data.pool.some(row => row.id === result.id)) return
    const ticket: Ticket = { ...pickFields(result), title: result.title.trim() || result.label, mode: mode.id, id: result.id, photoUrl: result.photoUrl || '',
      wishId: mode.id === 'wishes' ? result.id : '', day: todayKey(), pickedAt: Date.now() }
    try {
      wx.setStorageSync(ticketKey, { ...tickets(), [owner.coupleId]: ticket })
    } catch { return toast('票根暂时没存下，请重试') }
    this.setData({ ticket })
    lightHaptic()
    this.closeResult()
  },
  openAddress() {
    const item = this.data.result
    if (!item?.address) return
    const copy = () => wx.setClipboardData({ data: item.address, fail: () => toast('地址没能复制') })
    const location = coordinates(item)
    if (location) wx.openLocation({ ...location, fail: error => { if (!cancelled(error)) copy() } })
    else copy()
  },
  previewPhoto(event: WechatMiniprogram.BaseEvent) {
    const { url } = event.currentTarget.dataset
    return this.showPhoto(url, () => this.data.editing && this.data.form.photoUrl === url)
  },
  async showPhoto(url: unknown, isSourceCurrent: () => boolean) {
    if (typeof url !== 'string' || !url) return
    const request = Symbol()
    this.previewRequest = request
    const revision = this.readRevision
    const owner = this.owner
    const isCurrent = () => this.visible && this.previewRequest === request && revision === this.readRevision &&
      this.owner === owner && (!owner || !!owner.getCurrent()) && isSourceCurrent()
    const showFailure = () => { if (isCurrent()) toast('暂时打不开这张照片，请重试') }
    try {
      let current = url
      if (url.startsWith('cloud://')) {
        current = await resolveCloudUrl(url)
        if (!current.startsWith('https://')) return showFailure()
      }
      if (!isCurrent()) return
      wx.previewImage({ current, urls: [current], fail: error => { if (!cancelled(error)) showFailure() } })
    } catch {
      showFailure()
    }
  },
  findPhotoEntry(id: string): PoolEntry | undefined {
    return this.data.result?.id === id ? this.data.result : this.data.pool.find(item => item.id === id)
  },
  setPhotoState(id: string, state: PhotoState) {
    this.setData({ photoStates: { ...this.data.photoStates, [id]: state } })
  },
  onPhotoError(event: WechatMiniprogram.BaseEvent) {
    const { id, src, attempt } = event.currentTarget.dataset
    const entry = this.findPhotoEntry(id)
    const state = this.data.photoStates[id]
    if (!entry || state?.failed || src !== (state?.src || entry.photoSrc) || Number(attempt) !== (state?.attempt ?? 0)) return
    this.setPhotoState(id, { src, attempt: Number(attempt), failed: true })
  },
  async openPickPhoto(event: WechatMiniprogram.BaseEvent) {
    const { id } = event.currentTarget.dataset
    const entry = this.findPhotoEntry(id)
    const state = this.data.photoStates[id]
    const owner = this.owner
    if (!entry?.photoSrc || state?.retrying || !owner?.getCurrent()) return
    if (!state?.failed) {
      const fromResult = this.data.result?.id === id
      const url = state?.src || entry.photoSrc
      return this.showPhoto(url, () => {
        const currentEntry = fromResult ? this.data.result : this.findPhotoEntry(id)
        return currentEntry?.id === id && (this.data.photoStates[id]?.src || currentEntry.photoSrc) === url
      })
    }
    const attempt = state.attempt + 1
    this.setPhotoState(id, { ...state, attempt, retrying: true })
    const isCurrent = () => !this.unloaded && this.owner === owner && !!owner.getCurrent() &&
      this.data.photoStates[id]?.attempt === attempt && this.findPhotoEntry(id)?.photoSrc === entry.photoSrc
    let src = entry.photoSrc
    try {
      if (entry.photoFileId) {
        const { items } = await listPicks(owner.coupleId)
        const photo = items.find(item => item.id === id && item.photoFileId === entry.photoFileId)
        src = photo?.photoUrl || entry.photoFileId
      }
    } catch {
      src = entry.photoFileId || src
    }
    if (isCurrent()) this.setPhotoState(id, { src, attempt, failed: false })
  },
  openWishes() {
    wx.navigateTo({ url: '/subpages/wishes/wishes', fail: () => toast('暂时打不开愿望清单') })
  },
  async writeMemory() {
    const owner = this.owner
    const result = this.data.result
    if (!owner || !this.canDraw() || !result || this.data.navigating || !this.data.pool.some(row => row.id === result.id)) return
    this.setData({ navigating: true })
    const mode = this.data.mode.id
    const isCurrent = () => !this.unloaded && this.owner === owner && !!owner.getCurrent()
    let handoff: ReturnType<typeof prepareCollectionTagDraft> | undefined
    try {
      handoff = mode === 'wishes'
        ? prepareWishFulfillDraft({ coupleId: owner.coupleId, wishId: result.id, title: result.title, version: this.wishVersion })
        : prepareCollectionTagDraft({
          tag: mode === 'food' ? 'food' : 'date',
          prefill: {
            content: [result.title, result.note, result.address].filter(Boolean).join('\n'),
            images: result.photoFileId ? [result.photoFileId] : [],
            location: coordinates(result),
          },
          isCurrent,
        })
      const entry = mode === 'wishes' ? 'wishFulfill' : 'collectionTagDraft'
      const query = `${entry}=${encodeURIComponent(handoff.token)}`
      await new Promise<void>((resolve, reject) => wx.navigateTo({ url: `/pages/compose/compose?${query}`,
        success: () => resolve(), fail: reject }))
      if (isCurrent()) this.setData({ result: null })
    } catch {
      handoff?.cancel()
      if (this.visible) toast('暂时打不开回忆，稍后再试')
    } finally {
      if (!this.unloaded) this.setData({ navigating: false })
    }
  },

  openEditor(event: WechatMiniprogram.BaseEvent) {
    if (this.data.mode.id === 'wishes' || this.data.busy || this.data.loading || this.data.drawing || !this.owner?.getCurrent()) return
    const id = event.currentTarget.dataset.id
    const item = this.pickModel?.items.find((row: PickItem) => row.id === id)
    if (id && !item) return
    const key = this.data.mode.id + ':' + (id || '')
    const draft = this.drafts.get(key)
    if (draft) {
      this.drafts.delete(key)
      this.editBase = draft.base
      this.addId = draft.addId
      this.pendingPhoto = draft.photo
      this.setData({ editing: true, restored: true, editId: id || '', result: null })
      return this.setForm(draft.form)
    }
    this.editBase = item
    this.addId = item ? '' : newPickId()
    this.discardPendingPhoto()
    this.setData({ editing: true, editId: item?.id || '', result: null })
    this.setForm(item ? { ...pickFields(item), photoUrl: item.photoUrl || item.photoFileId, localPhoto: '' } : blank)
  },
  discardPendingPhoto() {
    const pending = this.pendingPhoto
    this.pendingPhoto = undefined
    if (pending) this.queuePhotoCleanup(pending)
  },
  queuePhotoCleanup(photo: PendingPhoto) {
    void Promise.resolve().then(() => discardPickPhoto(photo.owner, photo.id)).catch(() => {
      // The registered upload intent remains as a server-side fallback.
    })
  },
  clearDrafts() {
    this.drafts.forEach((draft: { photo?: PendingPhoto }) => { if (draft.photo) this.queuePhotoCleanup(draft.photo) })
    this.drafts.clear()
  },
  stashEditor() {
    const { busy, picking, editing, mode, editId, form } = this.data
    if (busy || picking || !editing) return
    if (form.localPhoto || !sameFields(form, this.editBase || blank)) {
      this.drafts.set(mode.id + ':' + editId, { base: this.editBase, form, addId: this.addId, photo: this.pendingPhoto })
      this.pendingPhoto = undefined
      toast('已暂存，再打开可继续')
    }
    this.resetEditor()
  },
  resetEditor() {
    this.editBase = undefined
    this.addId = ''
    this.discardPendingPhoto()
    this.setData({ restored: false, editing: false, editId: '', form: blank, canSave: false, picking: false })
  },
  closeEditor() {
    if (!this.data.busy && !this.data.picking) this.resetEditor()
  },
  onFormPhotoError(event: WechatMiniprogram.BaseEvent) {
    if (this.visible && this.data.editing && event.currentTarget.dataset.url === this.data.form.photoUrl) {
      this.setData({ formPhotoFailed: true })
    }
  },
  setForm(form: Form) {
    this.setData({ form, formPhotoFailed: this.data.form.photoUrl === form.photoUrl && this.data.formPhotoFailed, canSave: hasPickContent(form.title, form.address, form.localPhoto || form.photoFileId) })
  },
  editText(event: WechatMiniprogram.Input) {
    if (!this.data.editing || this.data.busy) return
    const key = event.currentTarget.dataset.field
    const form = this.data.form
    const value = event.detail.value
    if (key === 'title') this.setForm({ ...form, title: within(value, 50) })
    if (key === 'note') this.setForm({ ...form, note: within(value, 120) })
    if (key === 'address') {
      const address = within(value, 120)
      this.setForm({ ...form, address, addressEdited: !!address.trim() && form.latitude !== null,
        ...(!address.trim() ? { latitude: null, longitude: null } : {}) })
    }
  },
  clearCoordinates() {
    if (!this.data.busy) this.setForm({ ...this.data.form, latitude: null, longitude: null })
  },
  async chooseLocation() {
    const owner = this.owner
    if (!owner?.getCurrent() || !this.data.editing || this.data.busy || this.data.picking) return
    this.setData({ picking: true })
    try {
      const result = await new Promise<WechatMiniprogram.ChooseLocationSuccessCallbackResult>((success, fail) => wx.chooseLocation({ success, fail }))
      if (this.unloaded || !owner.getCurrent() || this.owner !== owner) return
      const form = this.data.form
      this.setForm({ ...form, title: form.title.trim() ? form.title : within(result.name, 50),
        address: within(result.address || result.name, 120), addressEdited: false, latitude: result.latitude, longitude: result.longitude })
    } catch (error) {
      if (this.visible && !cancelled(error as WechatMiniprogram.GeneralCallbackResult)) toast('暂时无法选点，可以手填地址')
    } finally {
      if (!this.unloaded) this.setData({ picking: false })
    }
  },
  async choosePhoto() {
    const owner = this.owner
    if (!owner?.getCurrent() || !this.data.editing || this.data.busy || this.data.picking) return
    this.setData({ picking: true })
    try {
      const result = await new Promise<WechatMiniprogram.ChooseMediaSuccessCallbackResult>((success, fail) => wx.chooseMedia({
        count: 1, mediaType: ['image'], sizeType: ['compressed'], success, fail,
      }))
      const path = result.tempFiles[0]?.tempFilePath
      if (!path || this.unloaded || !owner.getCurrent() || this.owner !== owner) return
      this.discardPendingPhoto()
      this.setForm({ ...this.data.form, localPhoto: path, photoUrl: path })
    } catch (error) {
      if (this.visible && !cancelled(error as WechatMiniprogram.GeneralCallbackResult)) toast('暂时选不了照片')
    } finally {
      if (!this.unloaded) this.setData({ picking: false })
    }
  },
  removePhoto() {
    if (!this.data.editing || this.data.busy || this.data.picking) return
    const form = this.data.form
    if (this.editBase && !hasPickContent(form.title, form.address, '')) return toast('请先填写名称或地址后再移除照片')
    this.discardPendingPhoto()
    this.setForm({ ...form, photoFileId: '', localPhoto: '', photoUrl: '' })
  },
  async savePick() {
    const { form, mode, editing, busy, picking } = this.data
    const owner = this.owner
    const session = owner?.getCurrent()
    if (!owner || !session || !editing || busy || picking || mode.id === 'wishes' ||
      !hasPickContent(form.title, form.address, form.localPhoto || form.photoFileId)) return
    const base = this.editBase
    if (!this.pickModel) return
    const id = base?.id || this.addId
    const isCurrent = () => !this.unloaded && this.owner === owner && !!owner.getCurrent()
    const payload = pickFields(form)
    const ticket = this.data.ticket
    this.setData({ busy: true })
    try {
      await this.drawWrites
      if (!isCurrent() || !this.pickModel) return
      if (base && !this.canChange(base)) throw new Error('这条签已变更，请关闭后重新打开')
      const version = this.pickModel.version
      if (form.localPhoto) {
        const pending = this.pendingPhoto
        if (pending?.path === form.localPhoto && Date.now() - pending.uploadedAt < 60 * 60 * 1000) payload.photoFileId = pending.id
        else {
          this.discardPendingPhoto()
          payload.photoFileId = await uploadPickPhoto(owner.coupleId, form.localPhoto, isCurrent)
          if (!payload.photoFileId) throw new Error('照片上传失败，请重试')
          const uploaded = { path: form.localPhoto, id: payload.photoFileId, uploadedAt: Date.now(),
            owner: { coupleId: owner.coupleId, openid: session.openid } }
          if (!isCurrent()) {
            this.queuePhotoCleanup(uploaded)
            return
          }
          this.pendingPhoto = uploaded
        }
      }
      if (!isCurrent()) return
      const { item } = base ? await updatePick(owner.coupleId, id, version, payload) : await addPick(owner.coupleId, id, mode.id, payload)
      if (this.pendingPhoto && item.photoFileId === this.pendingPhoto.id) {
        this.pendingPhoto = undefined
        if (isCurrent() && this.data.form.localPhoto) this.setForm({ ...this.data.form, photoFileId: item.photoFileId, localPhoto: '',
          photoUrl: item.photoUrl || item.photoFileId })
      }
      if (!isCurrent()) return
      if (base) this.syncTicket(ticket, mode.id, item)
      if (!sameFields(item, payload)) {
        this.editBase = item
        this.setData({ editId: id })
        await this.refresh()
        if (isCurrent()) toast('上次保存已生效，再点保存可更新')
        return
      }
      this.resetEditor()
      await this.refresh()
    } catch (error) {
      if (!isCurrent()) return
      const message = error instanceof Error ? error.message : '暂时存不了，请再试一次'
      if (message.includes('版本冲突')) await this.refresh()
      if (this.visible && isCurrent()) toast(message)
    } finally {
      if (!this.unloaded && this.owner === owner) this.setData({ busy: false })
    }
  },
  canChange(base: PickItem) {
    const latest = this.pickModel?.items.find((item: PickItem) => item.id === base.id)
    return !!latest && sameFields(latest, base)
  },
  async removePick(event: WechatMiniprogram.BaseEvent) {
    const owner = this.owner
    const base = this.pickModel?.items.find((item: PickItem) => item.id === event.currentTarget.dataset.id)
    if (!this.pickModel || !owner?.getCurrent() || !base || this.data.busy || this.data.loading || this.data.editing || this.data.drawing) return
    const isCurrent = () => !this.unloaded && this.owner === owner && !!owner.getCurrent()
    this.setData({ busy: true })
    try {
      const confirm = await new Promise<boolean>((resolve, reject) => wx.showModal({ title: '取出这支签？', content: '取出后，它将从你们的签筒移除。',
        confirmText: '取出', success: result => resolve(result.confirm), fail: reject }))
      if (!confirm || !isCurrent()) return
      await this.drawWrites
      if (!isCurrent() || !this.pickModel) return
      if (!this.canChange(base)) throw new Error('这条签已变更，请重新查看')
      await deletePick(owner.coupleId, base.id, this.pickModel.version)
      if (isCurrent()) {
        const ticket = this.data.ticket
        if (ticket && ticket.id === base.id && ticket.mode === base.category) this.expireTicket(ticket)
        const key = base.category + ':' + base.id
        const draft = this.drafts.get(key)
        if (draft?.photo) this.queuePhotoCleanup(draft.photo)
        this.drafts.delete(key)
        await this.refresh()
      }
    } catch (error) {
      if (!isCurrent()) return
      const message = error instanceof Error ? error.message : '暂时取不出这支签，请重试'
      if (message.includes('版本冲突')) await this.refresh()
      if (this.visible && isCurrent()) toast(message)
    } finally {
      if (!this.unloaded && this.owner === owner) this.setData({ busy: false })
    }
  },
})
