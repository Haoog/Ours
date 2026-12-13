import { ensureCloudReadyState } from '../../services/page-boot'
import { getSession } from '../../services/session'
import { getThemeColor, getThemeStyle, syncTheme } from '../../services/theme'
import {
  Book, BookSummary, Entry, EntryAction, listBooks, readBook, listCandidates, editBook,
  addToCuratedBook, renameCuratedBook, deleteCuratedBook, removeEmptyCuratedBook,
} from './curated-service'
import { getCouple, getMoment, type MomentsCursor } from '../../services/store'
import { getHomeWriteRevision } from '../../services/cloud-api'
import { readCollectionCover } from '../../services/collection-covers'
import { followMomentEdits } from '../../services/moments-list-state'
import type { Moment } from '../../services/types'
import { asyncPool } from '../../utils/async-pool'
import { resolveCloudUrls } from '../../utils/cloud-url-cache'
import { lightHaptic } from '../../utils/haptics'
import { moodLabel } from '../../utils/moods'

type ReelEntry = Entry & Pick<Moment, 'capsuleLocked'>
const snapshotLifetime = 15_000
const CANDIDATE_WINDOW_SIZE = 50
type ReelSlide = {
  id: string; momentId: string; src: string; dateLabel: string; location: string; excerpt: string
  printSource: string; fileID?: string; moodLabel?: string; voiceUrl?: string; voiceDuration?: number
}
type ReelEvent = WechatMiniprogram.CustomEvent<{ slide: ReelSlide; pace?: string; ambient?: string; paused?: boolean }>
type Bookmark = { source: string; id: string; index: number; total: number; pace: string; ambient: string; paused: boolean }
type FilmDraft = {
  photos: { id: string; fileID?: string; url: string; caption: string; date: string; location: string }[]
  title: string; dateLabel: string; location: string; authorLine: string
}
type Tap = WechatMiniprogram.TouchEvent
const filmLoadError = '冲印组件加载失败，点击重试'
// Negative cache keys keep edited covers separate from persisted book versions.
let editedCoverKey = 0

function filmSubpackageError(event: Parameters<WechatMiniprogram.OnLazyLoadErrorCallback>[0]) {
  const isFilmPackage = (path: unknown) => typeof path === 'string' &&
    /^\/?(?:pages\/)?moment-detail(?:\/|$)/.test(path)
  const packages: unknown[] = Array.isArray(event.subpackage) ? event.subpackage : [event.subpackage]
  return event.type === 'subpackage' && packages.some(item => {
    if (isFilmPackage(item)) return true
    if (!item || typeof item !== 'object') return false
    const { name, root } = item as { name?: string; root?: string }
    return isFilmPackage(name) || isFilmPackage(root)
  })
}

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
    coverRefreshKeys: {} as Record<string, number>,
    reelLoading: false, bookmark: null as Bookmark | null, reelStart: null as Bookmark | null,
    reelSlides: [] as ReelSlide[], postcardFrame: null as ReelSlide | null,
    filmLoading: false, filmDraft: null as FilmDraft | null, filmError: '', filmAttempt: 0,
  },
  postcardSlides: [] as ReelSlide[],
  postcardPreviewing: '' as '' | 'starting' | 'hidden',
  reelRequest: null as symbol | null,
  bookSnapshot: null as { id: string; version: number; at: number; revision: number } | null,
  filmRequest: null as symbol | null,
  filmLoadTimer: undefined as ReturnType<typeof setTimeout> | undefined,
  filmLoadListener: undefined as WechatMiniprogram.OnLazyLoadErrorCallback | undefined,
  candidateRows: [] as Entry[],
  visibleLimit: CANDIDATE_WINDOW_SIZE,
  unfollowMomentEdits: undefined as (() => void) | undefined,
  epoch: 0, space: '', reader: '', titleDraft: '', pendingTitle: '', pendingId: '', addMomentId: '',
  onLoad(options: Record<string, string | undefined>) {
    syncTheme(this)
    this.unfollowMomentEdits = followMomentEdits(id => {
      if (!this.current(this.epoch)) return
      const { books, book, coverRefreshKeys } = this.data
      if (!books.some(entry => entry.coverId === id) && !book?.items.some(entry => entry.id === id)) return
      this.bookSnapshot = null
      this.setData({ coverRefreshKeys: { ...coverRefreshKeys, [id]: --editedCoverKey } })
    })
    const raw = options?.addMomentId
    if (!raw) return
    try { this.addMomentId = decodeURIComponent(raw) }
    catch { this.addMomentId = raw }
    this.setData({ addingFromDetail: true })
    wx.setNavigationBarTitle({ title: '收录到合辑' })
  },
  navigating: null as (() => boolean) | null,
  resumeAfterHide: false,
  onShow() {
    this.navigating = null
    this.postcardPreviewing = ''
    syncTheme(this)
    const resume = this.resumeAfterHide
    this.resumeAfterHide = false
    const refresh = this.refresh()
    const epoch = this.epoch
    if (resume) void refresh.then(() => {
      if (this.current(epoch) && this.data.ready && !this.data.error) return this.resumeReel()
    })
  },
  onHide() {
    if (this.data.reelSlides.length && this.current(this.epoch)) {
      const reel = this.selectComponent?.('#story-reel') as { bookmarkFrame?(): ReelEvent['detail'] } | null | undefined
      const detail = reel?.bookmarkFrame?.()
      if (detail) this.resumeAfterHide = !!this.rememberFrame({ detail })
    }
    this.epoch++
    if (this.postcardPreviewing) this.postcardPreviewing = 'hidden'
    else this.closeMedia()
    // Keep an open print while the system album settings are in front of this page.
    if (this.filmRequest) this.closeFilm()
  },
  onUnload() {
    this.epoch++
    this.unfollowMomentEdits?.()
    this.unfollowMomentEdits = undefined
    this.closeMedia()
    this.closeFilm()
  },
  onShareAppMessage(): WechatMiniprogram.Page.ICustomShareContent {
    return {
      title: '翻翻我们一起编的合辑 · Ours',
      path: '/pages/home/home',
      imageUrl: '/assets/share-cover.png',
    }
  },
  current(epoch: number) { return epoch === this.epoch && !!this.reader && readerKey(getSession()) === this.reader },
  async loadBook(id: string, epoch: number, accept?: () => boolean) {
    this.bookSnapshot = null
    const at = Date.now()
    const revision = getHomeWriteRevision()
    const book = await readBook(this.space, id)
    if (this.current(epoch) && (!accept || accept()) && revision !== undefined && revision === getHomeWriteRevision()) {
      this.bookSnapshot = { id, version: book.version, at, revision }
    }
    return book
  },
  freshForReel(book: Book) {
    const snapshot = this.bookSnapshot
    if (!snapshot || snapshot.id !== book.id || snapshot.version !== book.version) return false
    const age = Date.now() - snapshot.at
    return age >= 0 && age < snapshotLifetime && snapshot.revision === getHomeWriteRevision()
  },
  async refresh() {
    const epoch = ++this.epoch
    // Removing the open book while it refreshes collapses the page and loses the reading position.
    const keepContent = this.data.ready && this.current(epoch)
    if (!keepContent) this.closeMedia()
    if (!keepContent || this.filmRequest) this.closeFilm()
    const refreshingBook = keepContent && !!this.data.book && !this.data.picking
    this.setData({ busy: true, error: '', ready: keepContent, refreshingBook })
    try {
      const state = await ensureCloudReadyState(() => epoch === this.epoch)
      if (epoch !== this.epoch) return
      const session = getSession()
      const reader = readerKey(session)
      if (state !== 'ready' || !session?.coupleId || !reader) throw new Error('暂时连不上，请重试')
      if (this.reader !== reader) {
        this.setData({ coverRefreshKeys: {}, bookmark: null })
        this.closeMedia()
        this.closeFilm()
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
          const book = await this.loadBook(id, epoch)
          if (!this.current(epoch)) {
            if (epoch === this.epoch) this.setData({ ready: false })
            return
          }
          if (book.version !== this.data.book?.version) {
            this.closeMedia()
            this.closeFilm()
          }
          const mark = this.data.bookmark
          const keep = mark && mark.source === book.id && book.items.some((item: ReelEntry) => item.id === mark.id && item.hasPhoto && !item.unavailable && !item.capsuleLocked)
          this.setData({ book, bookmark: keep ? mark : null })
        } catch (error) {
          if (message(error) !== '合辑不存在') throw error
          if (!this.current(epoch)) return
          this.closeMedia()
          this.closeFilm()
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
    if (this.data.busy) return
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
      const book = await this.loadBook(id, epoch)
      if (!this.current(epoch)) return
      if (this.addMomentId) await this.collectFromDetail(book, epoch)
      else this.setData({ book })
    })
  },
  enter(event: Tap) {
    const id = event.currentTarget.dataset.id
    void this.run(async epoch => {
      const book = await this.loadBook(id, epoch)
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
        const fresh = await this.loadBook(book.id, epoch)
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
    this.closeFilm()
    this.setData({ bookmark: null, book: null, organizing: false }); void this.refresh()
  },
  async openFilm() {
    const { book, busy, picking, organizing, reelLoading, reelSlides, postcardFrame, filmLoading, filmDraft } = this.data
    const epoch = this.epoch
    if (!book || busy || picking || organizing || reelLoading || reelSlides.length || postcardFrame || filmLoading || filmDraft || !this.current(epoch)) return
    const items = (book.items as ReelEntry[]).filter(item => item.hasPhoto && !item.unavailable && !item.capsuleLocked)
    if (items.length < 2) return
    const request = Symbol()
    this.filmRequest = request
    this.setData({ filmLoading: true, filmError: '', filmAttempt: this.data.filmAttempt + 1 })
    const current = () => this.filmRequest === request && this.current(epoch) &&
      this.data.book?.id === book.id && this.data.book.version === book.version && !this.data.picking && !this.data.organizing
    let mounting = false
    this.filmLoadTimer = setTimeout(() => {
      if (this.filmRequest === request) this.closeFilm(current() ? '照片准备超时，点击重试' : '')
    }, 15_000)
    try {
      const photos: FilmDraft['photos'] = []
      const places = new Set<string>()
      for (let start = 0; start < items.length && photos.length < 20; start += 20) {
        const batch = items.slice(start, start + 20)
        const covers = await Promise.all(batch.map(item => readCollectionCover(item.id, this.data.coverRefreshKeys[item.id] || book.version)))
        if (!current()) return
        for (let index = 0; index < batch.length && photos.length < 20; index++) {
          const item = batch[index]
          const cover = covers[index]
          const url = cover?.original?.trim() || cover?.src?.trim() || ''
          if (!/^(?:https?:\/\/|cloud:\/\/)[^\s/]+[^\s]*$/i.test(url)) continue
          const fileID = url.startsWith('cloud://') ? url : url === cover?.src?.trim() ? cover.fileID : undefined
          const location = item.location?.name?.trim() || item.location?.address?.trim() || ''
          photos.push({ id: item.id, url, ...(fileID ? { fileID } : {}), caption: item.content ?? cover?.excerpt ?? '', date: item.momentDate || '', location })
          places.add(location)
        }
      }
      if (photos.length < 2) {
        wx.showToast({ title: '至少需要两张可用照片', icon: 'none' })
        return
      }
      clearTimeout(this.filmLoadTimer)
      const fail = () => {
        if (this.filmRequest === request) this.closeFilm(current() ? filmLoadError : '')
      }
      if (typeof wx.onLazyLoadError === 'function' && typeof wx.offLazyLoadError === 'function') {
        this.filmLoadListener = event => { if (filmSubpackageError(event)) fail() }
        wx.onLazyLoadError(this.filmLoadListener)
      }
      if (!current()) return
      this.filmLoadTimer = setTimeout(fail, 8000)
      const { nameA, nameB } = this.data
      this.setData({ filmDraft: { photos, title: book.title, dateLabel: photos.find(photo => photo.date)?.date || '',
        location: places.size === 1 ? [...places][0] : '', authorLine: [nameA, nameB].filter(Boolean).join(' 与 ') } })
      mounting = true
    } catch {
      if (current()) this.closeFilm('照片暂时无法加载，点击重试')
    } finally {
      if (!mounting && this.filmRequest === request) this.closeFilm()
    }
  },
  stopFilmLoading() {
    this.filmRequest = null
    if (this.filmLoadTimer !== undefined) clearTimeout(this.filmLoadTimer)
    this.filmLoadTimer = undefined
    if (this.filmLoadListener) {
      wx.offLazyLoadError?.(this.filmLoadListener)
      this.filmLoadListener = undefined
    }
  },
  onFilmReady(event: WechatMiniprogram.CustomEvent) {
    if (!this.filmRequest || !this.data.filmDraft || event.currentTarget.dataset.filmAttempt !== this.data.filmAttempt) return
    this.stopFilmLoading()
    this.setData({ filmLoading: false })
  },
  onFilmClose() { this.closeFilm() },
  closeFilm(error = '') {
    this.stopFilmLoading()
    if (this.data.filmLoading || this.data.filmDraft || this.data.filmError !== error) {
      this.setData({ filmLoading: false, filmDraft: null, filmError: error })
    }
  },
  rememberFrame(event: Pick<ReelEvent, 'detail'>) {
    const { reelSlides } = this.data
    const index = reelSlides.findIndex(frame => frame.id === event.detail.slide.id)
    if (index < 0) return
    const { pace = 'slow', ambient = 'off', paused = false } = event.detail
    const bookmark = { source: this.data.book?.id || '', id: reelSlides[index].id, index, total: reelSlides.length, pace, ambient, paused }
    this.setData({ bookmark })
    return reelSlides[index]
  },
  showReel(slides: ReelSlide[], resume: boolean) {
    const mark = resume ? this.data.bookmark : null
    const index = mark ? slides.findIndex(slide => slide.id === mark.id) : -1
    const reelStart = mark && index >= 0 ? { ...mark, index } : null
    this.setData({ reelSlides: slides, reelStart, bookmark: null })
  },
  resumeReel() {
    if (!this.data.bookmark || this.data.bookmark.source !== this.data.book?.id) return
    return this.openReel(true)
  },
  returnFromCard() {
    const slides = this.postcardSlides
    this.postcardSlides = []
    const mark = this.data.bookmark
    if (!slides.length || !mark || mark.source !== this.data.book?.id || !this.current(this.epoch)) return
    if (this.data.book && !this.freshForReel(this.data.book)) {
      this.setData({ bookmark: { ...mark, paused: true } })
      return this.openReel(true)
    }
    const valid = slides.filter((slide: ReelSlide) => this.data.book?.items.some((item: ReelEntry) =>
      item.id === slide.id && item.hasPhoto && !item.unavailable && !item.capsuleLocked))
    if (!valid.some((slide: ReelSlide) => slide.id === mark.id)) return this.setData({ bookmark: null })
    this.setData({ bookmark: { ...mark, paused: true } })
    this.showReel(valid, true)
  },
  async openReel(resume: boolean | Tap = false) {
    const { book, busy, picking, organizing, reelLoading, filmLoading, filmDraft } = this.data
    const epoch = this.epoch
    if (!book || busy || picking || organizing || reelLoading || filmLoading || filmDraft || !this.current(epoch)) return
    lightHaptic()
    const request = Symbol()
    this.reelRequest = request
    this.setData({ reelLoading: true })
    let source = book
    const revision = getHomeWriteRevision()
    const isCurrent = () => this.reelRequest === request && this.current(epoch) && !this.data.busy &&
      this.data.book?.id === source.id && this.data.book.version === source.version && !this.data.picking && !this.data.organizing &&
      revision === getHomeWriteRevision()
    try {
      // A cached cover can outlive a deletion or a new capsule lock. Revalidate the whole book once.
      if (!this.freshForReel(source)) {
        const fresh = await this.loadBook(source.id, epoch, isCurrent)
        if (!isCurrent()) return
        if (revision === undefined || !this.bookSnapshot) throw new Error('回忆正在更新')
        source = fresh
        const coverRefreshKeys = { ...this.data.coverRefreshKeys }
        const key = --editedCoverKey
        for (const item of fresh.items) if (item.hasPhoto && !item.unavailable) coverRefreshKeys[item.id] = key
        const mark = this.data.bookmark
        const keep = mark && mark.source === fresh.id && fresh.items.some((item: ReelEntry) =>
          item.id === mark.id && item.hasPhoto && !item.unavailable && !item.capsuleLocked)
        this.setData({ book: fresh, coverRefreshKeys, bookmark: keep ? mark : null })
        if (resume === true && !keep) return
      }
      const items = (source.items as ReelEntry[]).filter(item => item.hasPhoto && !item.unavailable && !item.capsuleLocked)
      const covers = await Promise.all(items.map(item => readCollectionCover(item.id, this.data.coverRefreshKeys[item.id] || source.version)))
      if (!isCurrent()) return
      const candidates = items.flatMap((item, index) => {
        const cover = covers[index]
        const src = cover?.src.trim() || ''
        const original = cover?.original?.trim() || ''
        const printSource = /^(?:https?:\/\/|cloud:\/\/)[^\s/]+[^\s]*$/i.test(original) ? original : cover?.fileID || src
        return /^https?:\/\/[^\s/]+[^\s]*$/i.test(src) ? [{ item, src, printSource, fileID: printSource.startsWith('cloud://') ? printSource : cover?.fileID, excerpt: cover?.excerpt || '' }] : []
      })
      const frames = await asyncPool(candidates, 4, async ({ item, src, printSource, fileID, excerpt }) => {
        if (!isCurrent()) return null
        // Older book responses only include text and media kinds. Read the missing fields at play time.
        const legacy = item.mood === undefined || (!Array.isArray(item.voices) && item.mediaLabel?.includes('语音'))
        const details = legacy ? await getMoment(item.id, { fresh: true }).catch(() => null) : undefined
        if (details === null || details?.capsuleLocked) return null
        return { id: item.id, momentId: item.id, src, printSource, ...(fileID ? { fileID } : {}), dateLabel: item.momentDate || '',
          location: details?.location?.name || details?.location?.address || item.location?.name || item.location?.address || '',
          excerpt: item.content ?? excerpt,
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
      if (slides.length) this.showReel(slides, resume === true)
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
  onPostcardPreviewStart() {
    if (this.current(this.epoch) && this.data.postcardFrame) this.postcardPreviewing = 'starting'
  },
  onPostcardPreviewCancel() {
    if (this.postcardPreviewing === 'starting') this.postcardPreviewing = ''
  },
  closeReelCard() {
    this.postcardPreviewing = ''
    this.setData({ postcardFrame: null })
    this.returnFromCard()
  },
  closeMedia() {
    this.postcardSlides = []
    this.postcardPreviewing = ''
    this.reelRequest = null
    if (this.data.reelLoading || this.data.reelSlides.length || this.data.postcardFrame) {
      this.setData({ reelLoading: false, reelSlides: [], postcardFrame: null })
    }
  },
  openReelMoment(event: ReelEvent) {
    const slide = this.rememberFrame(event)
    if (!slide) return
    this.closeMedia()
    this.openMoment(slide.momentId)
  },
  openReelPostcard(event: ReelEvent) {
    const slide = this.rememberFrame(event)
    if (!slide) return
    this.postcardSlides = this.data.reelSlides
    this.setData({ reelSlides: [], postcardFrame: slide })
  },
  toggleOrganizing() {
    if (this.data.busy || this.data.picking || !this.data.book) return
    this.setData({ organizing: !this.data.organizing })
  },
  inputQuery(event: WechatMiniprogram.Input) {
    const query = event.detail.value
    this.visibleLimit = CANDIDATE_WINDOW_SIZE
    this.setData({ query, visibleRows: filterRows(this.candidateRows, query).slice(0, this.visibleLimit) })
  },
  onReachBottom() {
    if (!this.data.ready || !this.data.picking || this.data.busy) return
    const matches = filterRows(this.candidateRows, this.data.query)
    const start = this.data.visibleRows.length
    if (start >= matches.length) return
    const nextLimit = Math.min(matches.length, start + CANDIDATE_WINDOW_SIZE)
    this.visibleLimit = nextLimit
    const patch: Record<string, Entry> = {}
    matches.slice(start, nextLimit).forEach((row, index) => {
      patch[`visibleRows[${start + index}]`] = row
    })
    this.setData(patch)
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
        const patch: Record<string, Entry | Entry[] | MomentsCursor | boolean | null> = { picking: true, organizing: false, hasCandidates, cursor }
        const start = this.data.visibleRows.length
        const priorMatches = filterRows(this.candidateRows.slice(0, this.candidateRows.length - added.length), this.data.query)
        if (start < priorMatches.length) {
          const nextLimit = Math.max(this.visibleLimit, start + CANDIDATE_WINDOW_SIZE)
          this.visibleLimit = nextLimit
          patch.visibleRows = filterRows(this.candidateRows, this.data.query).slice(0, nextLimit)
        } else {
          const addedMatches = filterRows(added, this.data.query)
          this.visibleLimit = Math.max(this.visibleLimit, start + addedMatches.length)
          addedMatches.forEach((row, index) => {
            patch[`visibleRows[${start + index}]`] = row
          })
        }
        this.setData(patch)
      } else {
        this.visibleLimit = CANDIDATE_WINDOW_SIZE
        this.setData({ picking: true, organizing: false, hasCandidates, query: '', visibleRows: added.slice(0, this.visibleLimit), cursor })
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
        const fresh = await this.loadBook(book.id, epoch)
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
      const book = await this.loadBook(id, epoch)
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
