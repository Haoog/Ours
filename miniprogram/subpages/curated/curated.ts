import { ensureCloudReadyState } from '../../services/page-boot'
import { getSession } from '../../services/session'
import { getThemeColor, getThemeStyle, syncTheme } from '../../services/theme'
import {
  Book, BookSummary, Entry, EntryAction, listBooks, readBook, listCandidates, editBook,
  addToCuratedBook, renameCuratedBook, deleteCuratedBook, removeEmptyCuratedBook,
} from './curated-service'
import { getCouple, getMoment, type MomentsCursor } from '../../services/store'
import { readCollectionCover } from '../../services/collection-covers'
import type { Moment } from '../../services/types'
import { asyncPool } from '../../utils/async-pool'
import { resolveCloudUrls } from '../../utils/cloud-url-cache'
import { lightHaptic } from '../../utils/haptics'
import { moodLabel } from '../../utils/moods'

type ReelEntry = Entry & Pick<Moment, 'capsuleLocked' | 'mood' | 'voices'>
type ReelSlide = {
  id: string; momentId: string; src: string; dateLabel: string; location: string; excerpt: string
  moodLabel?: string; voiceUrl?: string; voiceDuration?: number
}
type ReelEvent = WechatMiniprogram.CustomEvent<{ slide: ReelSlide }>
type Tap = WechatMiniprogram.TouchEvent
function message(error: unknown) { return error instanceof Error ? error.message : '暂时连不上，请重试' }
function newId() { return `book_${Date.now().toString(36)}_${Math.random().toString(36).slice(2)}` }
function readerKey(session: ReturnType<typeof getSession>) {
  return session?.status === 'ready' && session.coupleId ? JSON.stringify([session.openid, session.coupleId, session.role]) : ''
}

function filterRows(rows: Entry[], query: string) {
  const terms = query.trim().toLowerCase().split(/\s+/).filter(Boolean)
  if (!terms.length) return rows
  return rows.filter(row => {
    const text = [row.content, row.momentDate, row.location?.name, row.location?.address].join(' ').toLowerCase()
    return terms.every(term => text.includes(term))
  })
}

function mutationMessage(error: unknown) {
  const detail = message(error)
  return /合辑操作无效|未知操作|不支持/.test(detail) ? '当前云端暂不支持此操作，请更新后再试' : detail
}

Page({
  data: {
    themeStyle: getThemeStyle(), books: [] as BookSummary[], book: null as Book | null, picking: false, organizing: false,
    hasCandidates: false, visibleRows: [] as Entry[], query: '', cursor: null as MomentsCursor | null,
    role: '', nameA: '', nameB: '', titleSeed: '', canCreate: false, busy: false, error: '', ready: false,
    refreshingBook: false, addingFromDetail: false, creating: false,
    reelLoading: false, reelSlides: [] as ReelSlide[], postcardFrame: null as ReelSlide | null,
  },
  reelRequest: null as symbol | null,
  candidateRows: [] as Entry[],
  epoch: 0, space: '', reader: '', titleDraft: '', pendingTitle: '', pendingId: '', addMomentId: '',
  onLoad(options: Record<string, string | undefined>) {
    syncTheme(this)
    const raw = options?.addMomentId
    if (!raw) return
    try { this.addMomentId = decodeURIComponent(raw) }
    catch { this.addMomentId = raw }
    this.setData({ addingFromDetail: true })
    wx.setNavigationBarTitle({ title: '收录到合辑' })
  },
  navigating: null as (() => boolean) | null,
  onShow() { this.navigating = null; syncTheme(this); void this.refresh() },
  onHide() { this.epoch++; this.closeMedia() },
  onUnload() { this.epoch++; this.closeMedia() },
  onShareAppMessage(): WechatMiniprogram.Page.ICustomShareContent {
    return {
      title: '翻翻我们一起编的合辑 · Ours',
      path: '/pages/home/home',
      imageUrl: '/assets/share-cover.png',
    }
  },
  current(epoch: number) { return epoch === this.epoch && !!this.reader && readerKey(getSession()) === this.reader },
  async refresh() {
    const epoch = ++this.epoch
    // Removing the open book while it refreshes collapses the page and loses the reading position.
    const keepContent = this.data.ready && this.current(epoch)
    const refreshingBook = keepContent && !!this.data.book && !this.data.picking
    this.setData({ busy: true, error: '', ready: keepContent, refreshingBook })
    try {
      const state = await ensureCloudReadyState(() => epoch === this.epoch)
      if (epoch !== this.epoch) return
      const session = getSession()
      const reader = readerKey(session)
      if (state !== 'ready' || !session?.coupleId || !reader) throw new Error('暂时连不上，请重试')
      if (this.reader !== reader) {
        this.space = session.coupleId
        this.reader = reader
        this.pendingId = ''
        this.titleDraft = ''
        this.candidateRows = []
        this.setData({ ready: false, refreshingBook: false, book: null, books: [], picking: false, organizing: false,
          titleSeed: '', canCreate: false, creating: false, hasCandidates: false, visibleRows: [], query: '', cursor: null })
      }
      const id = this.data.book?.id
      if (id) {
        try {
          const book = await readBook(this.space, id)
          if (!this.current(epoch)) {
            if (epoch === this.epoch) this.setData({ ready: false })
            return
          }
          this.setData({ book })
        } catch (error) {
          if (message(error) !== '合辑不存在') throw error
          if (!this.current(epoch)) return
          this.candidateRows = []
          this.setData({ ready: false, book: null, picking: false, organizing: false, hasCandidates: false, visibleRows: [], cursor: null, query: '' })
        }
      }
      if (!this.data.book) {
        const books = await listBooks(this.space)
        if (!this.current(epoch)) {
          if (epoch === this.epoch) this.setData({ ready: false })
          return
        }
        this.setData({ books })
      }
      if (this.current(epoch)) {
        const couple = getCouple()
        this.setData({ ready: true, role: session.role, nameA: couple?.memberA?.nickname?.trim() || '', nameB: couple?.memberB?.nickname?.trim() || '' })
      }
    } catch (error) {
      if (epoch === this.epoch) this.setData({ ready: keepContent && this.current(epoch), titleSeed: this.titleDraft, error: message(error) })
    }
    finally { if (epoch === this.epoch) this.setData({ busy: false, refreshingBook: false }) }
  },
  async run(work: (epoch: number) => Promise<void>) {
    if (this.data.busy || !this.data.ready || !this.current(this.epoch)) return
    const epoch = this.epoch
    this.setData({ busy: true, error: '' })
    try { await work(epoch) }
    catch (error) { if (this.current(epoch)) this.setData({ error: message(error) }) }
    finally { if (this.current(epoch)) this.setData({ busy: false }) }
  },
  toggleCreate() {
    if (this.data.busy || !this.data.ready || this.data.book || !this.current(this.epoch)) return
    this.setData({ creating: !this.data.creating, titleSeed: this.titleDraft })
  },
  inputTitle(event: WechatMiniprogram.Input) {
    this.titleDraft = event.detail.value
    const canCreate = !!this.titleDraft.trim()
    if (canCreate !== this.data.canCreate) this.setData({ canCreate })
  },
  create() {
    const title = this.titleDraft.trim()
    if (!title) return
    void this.run(async epoch => {
      if (title !== this.pendingTitle || !this.pendingId) { this.pendingTitle = title; this.pendingId = newId() }
      const id = await editBook(this.space, this.pendingId, { op: 'create', title })
      if (!this.current(epoch)) return
      this.pendingId = ''
      this.pendingTitle = ''
      this.titleDraft = ''
      const books = this.data.books.some(item => item.id === id)
        ? this.data.books : [{ id, title, count: 0 }, ...this.data.books]
      this.setData({ books, titleSeed: '', canCreate: false, creating: false })
      const book = await readBook(this.space, id)
      if (!this.current(epoch)) return
      if (this.addMomentId) await this.collectFromDetail(book, epoch)
      else this.setData({ book })
    })
  },
  enter(event: Tap) {
    const id = event.currentTarget.dataset.id
    void this.run(async epoch => {
      const book = await readBook(this.space, id)
      if (!this.current(epoch)) return
      if (this.addMomentId) await this.collectFromDetail(book, epoch)
      else this.setData({ book, titleSeed: this.titleDraft, creating: false })
    })
  },
  async collectFromDetail(book: Book, epoch: number) {
    const id = this.addMomentId
    if (!book.items.some(item => item.id === id && !item.unavailable)) {
      await addToCuratedBook(book.id, book.version, id)
    }
    if (!this.current(epoch)) return
    lightHaptic()
    wx.showToast({ title: `已收录到《${book.title}》`, icon: 'none' })
    try {
      await wx.navigateBack({ delta: 1 })
    } catch {
      if (!this.current(epoch)) return
      this.addMomentId = ''
      this.setData({ book, addingFromDetail: false, creating: false })
      wx.setNavigationBarTitle({ title: '一起编的合辑' })
      try {
        const fresh = await readBook(this.space, book.id)
        if (this.current(epoch)) this.setData({ book: fresh })
      } catch {
        // Keep the open book if the follow-up read fails after a successful collection.
      }
    }
  },
  back() {
    if (this.data.busy) return
    if (this.data.picking) {
      this.candidateRows = []
      this.setData({ picking: false, hasCandidates: false, visibleRows: [], query: '', cursor: null, error: '' })
      return
    }
    this.closeMedia()
    this.setData({ book: null, organizing: false }); void this.refresh()
  },
  async openReel() {
    const { book, busy, picking, organizing, reelLoading } = this.data
    const epoch = this.epoch
    if (!book || busy || picking || organizing || reelLoading || !this.current(epoch)) return
    const items = (book.items as ReelEntry[]).filter(item => item.hasPhoto && !item.unavailable && !item.capsuleLocked)
    if (!items.length) return
    lightHaptic()
    const request = Symbol()
    this.reelRequest = request
    this.setData({ reelLoading: true })
    const isCurrent = () => this.reelRequest === request && this.current(epoch) &&
      this.data.book?.id === book.id && this.data.book.version === book.version && !this.data.picking && !this.data.organizing
    try {
      const covers = await Promise.all(items.map(item => readCollectionCover(item.id, book.version)))
      if (!isCurrent()) return
      const candidates = items.flatMap((item, index) => {
        const cover = covers[index]
        const src = cover?.src.trim() || ''
        return /^https?:\/\/[^\s/]+[^\s]*$/i.test(src) ? [{ item, src, excerpt: cover?.excerpt || '' }] : []
      })
      const frames = await asyncPool(candidates, 4, async ({ item, src, excerpt }) => {
        if (!isCurrent()) return null
        // Older book responses only include text and media kinds. Read the missing fields at play time.
        const details = item.mood === undefined || (!item.voices && item.mediaLabel?.includes('语音'))
          ? await getMoment(item.id).catch(() => undefined) : undefined
        if (details === null || details?.capsuleLocked) return null
        return { id: item.id, momentId: item.id, src, dateLabel: item.momentDate || '',
          location: item.location?.name || item.location?.address || '', excerpt: item.content || excerpt,
          moodLabel: moodLabel(details?.mood ?? item.mood), voice: (details?.voices ?? item.voices)?.[0] }
      })
      if (!isCurrent()) return
      const ready = frames.flatMap(frame => frame ? [frame] : [])
      const fileIDs = ready.map(frame => frame.voice?.fileID || '').filter(Boolean)
      const urls = fileIDs.length ? await resolveCloudUrls(fileIDs).catch(() => ({} as Record<string, string>)) : {}
      if (!isCurrent()) return
      const slides: ReelSlide[] = ready.map(({ voice, ...frame }) => {
        const voiceUrl = voice?.fileID ? urls[voice.fileID] || '' : ''
        return { ...frame, voiceUrl, voiceDuration: voiceUrl ? voice?.duration : undefined }
      })
      if (slides.length) this.setData({ reelSlides: slides })
      else wx.showToast({ title: '暂时没有可放映的照片', icon: 'none' })
    } catch {
      if (isCurrent()) wx.showToast({ title: '照片暂时无法加载', icon: 'none' })
    } finally {
      if (this.reelRequest === request) {
        this.reelRequest = null
        this.setData({ reelLoading: false })
      }
    }
  },
  closeMedia() {
    this.reelRequest = null
    if (this.data.reelLoading || this.data.reelSlides.length || this.data.postcardFrame) {
      this.setData({ reelLoading: false, reelSlides: [], postcardFrame: null })
    }
  },
  openReelMoment(event: ReelEvent) {
    const slide = event.detail.slide
    if (!this.data.reelSlides.some(frame => frame.id === slide.id)) return
    this.closeMedia()
    this.openMoment(slide.momentId)
  },
  openReelPostcard(event: ReelEvent) {
    const slide = this.data.reelSlides.find(frame => frame.id === event.detail.slide.id)
    if (slide) this.setData({ reelSlides: [], postcardFrame: slide })
  },
  toggleOrganizing() {
    if (this.data.busy || this.data.picking || !this.data.book) return
    this.setData({ organizing: !this.data.organizing })
  },
  inputQuery(event: WechatMiniprogram.Input) {
    const query = event.detail.value
    this.setData({ query, visibleRows: filterRows(this.candidateRows, query) })
  },
  pick() { void this.candidates(false) },
  more() { void this.candidates(true) },
  async candidates(append: boolean) {
    if (append && !this.data.cursor) return
    await this.run(async epoch => {
      const page = await listCandidates(this.space, append ? this.data.cursor : null)
      if (!this.current(epoch)) return
      const seen = new Set(append ? this.candidateRows.map(row => row.id) : [])
      const added: Entry[] = []
      for (const row of page.items) {
        if (seen.has(row.id)) continue
        added.push(row)
        seen.add(row.id)
      }
      const cursor = page.nextCursor || null
      // The candidate cache is only read by page logic.
      this.candidateRows = append ? this.candidateRows.concat(added) : added
      const hasCandidates = this.candidateRows.length > 0
      if (append) {
        const patch: Record<string, Entry | MomentsCursor | boolean | null> = { picking: true, organizing: false, hasCandidates, cursor }
        const start = this.data.visibleRows.length
        filterRows(added, this.data.query).forEach((row, index) => {
          patch[`visibleRows[${start + index}]`] = row
        })
        this.setData(patch)
      } else {
        this.setData({ picking: true, organizing: false, hasCandidates, query: '', visibleRows: added.slice(), cursor })
      }
    })
  },
  change(event: Tap) {
    const book = this.data.book
    if (!book) return
    const { id, op } = event.currentTarget.dataset as { id: string; op: EntryAction }
    void this.run(async epoch => {
      if (op === 'add' || op === 'up' || op === 'down') lightHaptic()
      let failure = ''
      try {
        try { await editBook(this.space, book.id, { op, momentId: id, version: book.version }) }
        catch (error) {
          failure = message(error)
          if (failure === '合辑不存在') throw error
        }
        if (!this.current(epoch)) return
        const fresh = await readBook(this.space, book.id)
        if (this.current(epoch)) this.setData({ book: fresh, error: failure })
      } catch (error) {
        if (message(error) !== '合辑不存在') throw error
        await this.returnToShelfAfterDeletion(book.id, epoch)
      }
    })
  },
  async returnToShelfAfterDeletion(id: string, epoch: number) {
    if (!this.current(epoch)) return
    this.candidateRows = []
    this.setData({ book: null, books: this.data.books.filter(entry => entry.id !== id),
      picking: false, organizing: false, hasCandidates: false, visibleRows: [], cursor: null, query: '' })
    wx.showToast({ title: '这本合辑已被删除', icon: 'none' })
    await this.refresh()
  },
  async reloadAfterMutation(id: string, epoch: number, failure: string) {
    if (!this.current(epoch)) return
    try {
      const book = await readBook(this.space, id)
      if (this.current(epoch)) this.setData({ book, error: failure })
    } catch (error) {
      if (message(error) !== '合辑不存在') throw error
      await this.returnToShelfAfterDeletion(id, epoch)
    }
  },
  async rename() {
    const book = this.data.book
    if (!book || !this.data.organizing || this.data.picking) return
    await this.run(async epoch => {
      const answer = await wx.showModal({ title: '重命名合辑', editable: true, content: book.title, confirmText: '保存' })
      const title = answer.content?.trim()
      if (!answer.confirm || !this.current(epoch) || title === book.title) return
      if (!title || title.length > 32) {
        this.setData({ error: '合辑名称需为 1 至 32 个字' })
        return
      }
      let failure = ''
      try { await renameCuratedBook(book.id, book.version, title) }
      catch (error) {
        if (message(error) === '合辑不存在') return this.returnToShelfAfterDeletion(book.id, epoch)
        failure = mutationMessage(error)
      }
      await this.reloadAfterMutation(book.id, epoch, failure)
    })
  },
  async removeBook() {
    const book = this.data.book
    if (!book || !this.data.organizing || this.data.picking) return
    const empty = book.items.length === 0
    await this.run(async epoch => {
      const answer = await wx.showModal({
        title: empty ? '删除空合辑？' : '删除合辑？',
        content: `《${book.title}》会从书架移除，原来的回忆会继续留在时光里。`,
        cancelText: '再想想', confirmText: '删除', confirmColor: getThemeColor?.('--c-them') || '#7A4458',
      })
      if (!answer.confirm || !this.current(epoch)) return
      try {
        if (empty) await removeEmptyCuratedBook(book.id, book.version)
        else await deleteCuratedBook(book.id, book.version)
      } catch (error) {
        if (message(error) === '合辑不存在') return this.returnToShelfAfterDeletion(book.id, epoch)
        return this.reloadAfterMutation(book.id, epoch, mutationMessage(error))
      }
      if (!this.current(epoch)) return
      this.setData({ book: null, books: this.data.books.filter(entry => entry.id !== book.id), organizing: false })
      await this.refresh()
    })
  },
  open(event: Tap) { this.openMoment(event.currentTarget.dataset.id) },
  openMoment(id: string) {
    if (this.data.busy || this.navigating) return
    const book = this.data.book
    const identity = getSession()
    const couple = getCouple()
    if (this.data.picking || this.data.organizing || this.data.refreshingBook ||
        !identity || !couple?.id || couple.id !== identity.coupleId || !this.current(this.epoch) || !book) return
    const ids = book.items.filter(item => !item.unavailable).map(item => item.id)
    if (!ids.includes(id)) return
    const owner = [identity.openid, identity.role, couple.id]
    const release = () => {
      if (this.navigating !== release) return false
      this.navigating = null
      return true
    }
    const epoch = this.epoch
    const fail = () => {
      if (release() && this.current(epoch)) wx.showToast({ title: '暂时无法打开回忆', icon: 'none' })
    }
    this.navigating = release
    try {
      wx.navigateTo({
        url: `/pages/moment-detail/moment-detail?id=${encodeURIComponent(id)}&fromCurated=1`,
        success: res => res.eventChannel.emit('curatedBook', { bookTitle: book.title, ids, owner }),
        fail,
        complete: result => {
          if (result?.errMsg !== 'navigateTo:ok') release()
        },
      })
    } catch {
      fail()
    }
  },
})
