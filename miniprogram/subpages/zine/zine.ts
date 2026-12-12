import { getAppInstance } from '../../app'
import { captureCoupleWriteSession, getVerifiedReadySession, syncSession } from '../../services/session'
import { getThemeColor, getThemeId, getThemeStyle, syncTheme, type ThemeId } from '../../services/theme'
import type { AnnualZine } from '../../services/types'
import { lightHaptic as tapLight } from '../../utils/haptics'
import { truncateText } from '../../utils/truncate-text'
import { moodIcon, moodLabel } from '../../utils/moods'
import { currentZineYear, fetchAnnualZine, hasFreshAnnualZine, parseZineYear, type ZineYear } from './zine-store'

const FOLIOS = ['cover', 'numbers', 'voices', 'places', 'gallery', 'colophon']
const PAGE_COUNT = FOLIOS.length
const WIDTH = 900
const HEIGHT = 1600
const SERIF = '"Songti SC", STSong, "Noto Serif CJK SC", Georgia, serif'
type Context = WechatMiniprogram.CanvasRenderingContext.CanvasRenderingContext2D
type Canvas = WechatMiniprogram.Canvas | WechatMiniprogram.OffscreenCanvas
type Photo = WechatMiniprogram.Image
type Status = 'loading' | 'ready' | 'empty' | 'error'

class HighlightsUnavailableError extends Error {}

const clean = (value?: string) => value?.trim() || ''
const count = (value = 0) => Number.isFinite(value) ? Math.max(0, Math.floor(value)) : 0
const numberLabel = (value?: number) => String(count(value)).replace(/\B(?=(\d{3})+(?!\d))/g, ',')
const dateLabel = (value = '') => /^\d{4}-\d{2}-\d{2}$/.test(value) ? value.replace(/-/g, '.') : ''
const editionLabel = (year: ZineYear) => year === 'all' ? '全部时光' : `${year} 年刊`
const metric = (value: number | undefined, unit: string, label: string) => ({ value: numberLabel(value), unit, label })

function editions(selected: ZineYear, available: number[] = []) {
  const years = [...new Set([currentZineYear(), ...available, ...(selected === 'all' ? [] : [selected])])]
    .filter(year => Number.isInteger(year) && year >= 1970 && year <= 2100).sort((a, b) => b - a)
  const values: ZineYear[] = ['all', ...years]
  return { yearValues: values, yearOptions: values.map(editionLabel), yearIndex: values.indexOf(selected), edition: editionLabel(selected) }
}

function makeSplit(a: number, b: number, label: string, unit: string) {
  const left = count(a)
  const right = count(b)
  return { label, unit, a: numberLabel(left), b: numberLabel(right), total: left + right,
    aRatio: left + right ? Math.round(left / (left + right) * 1000) / 10 : 0 }
}

type Slot = { index: number; style: string }
export function mapZine(data: AnnualZine, preferred: string[] = []) {
  const { year, couple, summary, authorSplit, topCity, firstMoment, latestMoment } = data
  const aName = clean(couple?.memberAName) || '我'
  const bName = clean(couple?.memberBName) || '你'
  const champion = authorSplit?.lateNightChampion
  const lateCount = count(champion?.count)
  const lateRole = champion?.role
  const highlights = (data.highlightMoments || []).filter(item => item.id && (item.coverUrl || item.coverFileId)).slice(0, 6)
    .map(item => ({ id: item.id, fileId: item.coverFileId || '', src: item.coverUrl || item.coverFileId,
      date: dateLabel(item.date), caption: clean(item.caption), failed: false }))
  const moods = (data.topMoods || []).map(item => ({ key: item.mood, label: moodLabel(item.mood), icon: moodIcon(item.mood), count: numberLabel(item.count) }))
    .filter(item => item.label).slice(0, 3)
  const places = (data.topPlaces || []).filter(item => clean(item.name)).slice(0, 3)
    .map(item => ({ name: clean(item.name), count: numberLabel(item.count) }))
  const isAll = year === 'all'
  const noMoments = count(summary?.momentCount) === 0
  const pending = count(summary?.pendingCapsuleCount)
  const capsuleOnly = noMoments && pending > 0
  return {
    slots: photoSlots(highlights.map(item => item.id), preferred), custom: preferred.length > 0,
    isAll, volume: isAll ? 'VOL. ∞' : `VOL. ${year}`, coverNumber: isAll ? '∞' : String(year),
    title: isAll ? '我们的时光年鉴' : '我们的年度特刊', names: `${aName} × ${bName}`, aName, bName,
    together: count(couple?.daysTogether) ? `一起走过 ${numberLabel(couple.daysTogether)} 天` : '从两个人的第一页开始',
    empty: noMoments && !capsuleOnly, capsuleOnly,
    capsuleMessage: capsuleOnly ? `${isAll ? '我们' : '本年'}已封存 ${numberLabel(pending)} 枚时光胶囊，静待未来拆封` : '',
    metrics: [
      metric(summary?.momentCount, '篇', '写下回忆'), metric(summary?.totalChars, '字', '累计字数'),
      metric(summary?.photoCount, '张', '留存照片'), metric(summary?.voiceCount, '段', '留存声音'),
      metric(summary?.activeDays, '天', '记录的日子'), metric(summary?.wishesFulfilled, '个', '实现未赴之约'),
    ],
    unlocked: numberLabel(summary?.unlockedCapsuleCount), pending: numberLabel(summary?.pendingCapsuleCount),
    splits: [makeSplit(authorSplit?.aCount, authorSplit?.bCount, '写下的回忆', '篇'),
      makeSplit(authorSplit?.aChars, authorSplit?.bChars, '写下的字', '字')],
    lateTitle: !lateCount ? '夜深了，纸页也睡了' : lateRole ? clean(champion?.name) || (lateRole === 'A' ? aName : bName) : '两个人并列',
    lateDetail: lateCount ? `${lateRole ? '' : '各写了 '}${numberLabel(lateCount)} 篇深夜回忆` : '这一期没有深夜写下的回忆。',
    lateNote: lateCount ? '有些话，等夜安静下来才落在纸上。' : '',
    city: clean(topCity?.name), cityCount: numberLabel(topCity?.count), places, moods, highlights,
    first: dateLabel(firstMoment?.date), latest: dateLabel(latestMoment?.date),
  }
}

type ZineArt = ReturnType<typeof mapZine>

function layoutMetrics() {
  let windowHeight = 640
  let headerTop = 24
  let headerRight = 105
  let safeBottom = 0
  try {
    const info = wx.getWindowInfo?.() ?? wx.getSystemInfoSync?.()
    if (info) {
      windowHeight = info.windowHeight || info.screenHeight || windowHeight
      headerTop = Math.max(0, info.statusBarHeight ?? 20)
      safeBottom = Math.max(0, info.screenHeight - (info.safeArea?.bottom ?? info.screenHeight))
      const capsule = wx.getMenuButtonBoundingClientRect?.()
      if (capsule && capsule.width > 0 && capsule.height > 0 && capsule.left > info.windowWidth / 2 &&
          capsule.right <= info.windowWidth + 2 && capsule.top >= headerTop - 2) {
        headerTop = Math.max(headerTop, Math.round(capsule.top + capsule.height / 2 - 22))
        headerRight = Math.ceil(info.windowWidth - capsule.left + 8)
      }
    }
  } catch {
    // Keep the capsule clearance on runtimes without window metrics.
  }
  const folioHeight = Math.max(0, windowHeight - headerTop - safeBottom - 94)
  return { headerTop, headerRight, safeBottom, folioHeight, compactLayout: windowHeight < 560 }
}

function photoStage<T>(start: (finish: (value?: T) => void) => void, timeout: number) {
  return new Promise<T | undefined>(resolve => {
    const finish = (value?: T) => { clearTimeout(timer); resolve(value) }
    const timer = setTimeout(finish, timeout)
    try { start(finish) } catch { finish() }
  })
}

async function loadPhoto(canvas: Canvas, item: ZineArt['highlights'][number]): Promise<Photo | undefined> {
  const decode = (path: string) => photoStage<Photo>(finish => {
    const image = canvas.createImage()
    image.onload = () => finish(image.width > 0 && image.height > 0 ? image : undefined)
    image.onerror = () => finish()
    image.src = path
  }, 3000)
  if (item.src && !item.src.startsWith('cloud://')) {
    const path = await photoStage<string>(finish => wx.getImageInfo({ src: item.src,
      success: result => finish(result.path), fail: () => finish() }), 4000)
    if (path) {
      const photo = await decode(path)
      if (photo) return photo
    }
  }
  if (item.fileId.startsWith('cloud://') && wx.cloud?.downloadFile) {
    const path = await photoStage<string>(finish => wx.cloud.downloadFile({ fileID: item.fileId,
      success: result => finish(result.tempFilePath), fail: () => finish() }), 5000)
    if (path) return decode(path)
  }
}

// All coordinates refer to the same 900 × 1600 print, including the hit targets.
const photoLayouts = [
  [], [[70, 572, 760, 716]],
  [[70, 572, 760, 351], [70, 937, 760, 351]],
  [[70, 572, 760, 410], [70, 996, 373, 292], [457, 996, 373, 292]],
  [[70, 572, 458, 412], [542, 572, 288, 412], [70, 998, 288, 290], [372, 998, 458, 290]],
]
function photoFrames(count: number, portraits: boolean) {
  const frames = count === 2 && portraits ? [[70, 572, 373, 716], [457, 572, 373, 716]] : photoLayouts[Math.min(count, 4)]
  return frames.map(([x, y, w, h]) => [x / WIDTH, y / HEIGHT, w / WIDTH, h / HEIGHT])
}
function photoSlots(ids: string[], preferred: string[], portraits = false): Slot[] {
  const selected = [...new Set([...preferred, ...ids])].filter(id => ids.includes(id)).slice(0, 4)
  return photoFrames(selected.length, portraits).map(([x, y, w, h], i) => ({
    index: ids.indexOf(selected[i]), style: `left:${x * 100}%;top:${y * 100}%;width:${w * 100}%;height:${h * 100}%`,
  }))
}
function fitLine(ctx: Context, text: string, width: number, wrap = false) {
  const right = /^[，。！？、；：）》】」』”’…]+/u
  const value = text.trim().replace(right, '')
  if (ctx.measureText(value).width <= width) return [value, '']
  let count = 0, line = ''
  while (count < value.length) {
    const next = truncateText(value, count + 1)
    if (ctx.measureText(next + (wrap ? '' : '…')).width > width || next === line) break
    count++
    line = next
  }
  if (!wrap) return [line.trimEnd() + '…', '']
  while (count > 1 && right.test(value.slice(line.length).trimStart())) line = truncateText(value, --count)
  return [line.trimEnd(), value.slice(line.length).trimStart()]
}

export function drawZineCard(ctx: Context, art: ZineArt, theme: ThemeId, photos: (Photo | undefined)[]) {
  const color = (key: string) => getThemeColor(`--c-${key}`, theme)
  const text = (value: string, x: number, y: number, size: number, key = 'text', maxWidth = 750, serif = true) => {
    ctx.font = `${size}px ${serif ? SERIF : 'sans-serif'}`
    ctx.fillStyle = color(key)
    ctx.fillText(fitLine(ctx, value, maxWidth)[0], x, y)
  }
  const names = (y: number, size: number) => {
    const maxWidth = 744
    ctx.font = `${size}px ${SERIF}`
    ctx.fillStyle = color('text')
    if (ctx.measureText(art.names).width <= maxWidth) {
      ctx.fillText(art.names, 450, y)
      return
    }
    const suffix = ' ×'
    ctx.fillText(fitLine(ctx, art.aName, maxWidth - ctx.measureText(suffix).width)[0] + suffix, 450, y - 12)
    ctx.fillText(fitLine(ctx, art.bName, maxWidth)[0], 450, y - 12 + Math.ceil(size * 1.15))
  }
  const line = (y: number) => {
    ctx.fillStyle = color('accent-light')
    ctx.fillRect(70, y, 760, 1)
  }
  ctx.fillStyle = color('bg')
  ctx.fillRect(0, 0, WIDTH, HEIGHT)
  ctx.strokeStyle = color('accent-light')
  ctx.lineWidth = 1
  ctx.strokeRect(37, 38, 826, 1524)
  ctx.textBaseline = 'top'
  ctx.textAlign = 'center'
  text('O U R S   A N N U A L   E D I T I O N', 450, 65, 21, 'accent-deep', 760, false)
  ctx.font = `111px ${SERIF}`
  const volumeSize = Math.min(111, Math.floor(111 * 750 / ctx.measureText(art.volume).width))
  text(art.volume, 450, 98, volumeSize)
  ctx.font = `36px ${SERIF}`
  const [title, rest] = fitLine(ctx, art.title, 750, true)
  text(title, 450, rest ? 213 : 236, 36, 'accent-deep')
  if (rest) text(rest, 450, 252, 36, 'accent-deep')
  names(308, 32)
  line(374)
  const stats = [art.metrics[0], art.metrics[2], art.metrics[4]]
  stats.forEach((item, index) => {
    const x = 196 + 254 * index
    text(item.value, x, 388, 54, 'text', 235)
    text(`${item.label} · ${item.unit}`, x, 452, 24, 'muted', 235)
  })
  line(498)
  const tags = [art.city, art.moods[0]?.label].filter(Boolean)
  text(tags.join('   /   ') || '日常也值得装帧', 450, 515, 29, 'accent-deep')

  const frames = photoFrames(photos.length, photos.every(photo => !!photo && photo.height > photo.width))
  frames.forEach(([left, top, width, height], index) => {
    const x = Math.round(left * WIDTH), y = Math.round(top * HEIGHT)
    const w = Math.round(width * WIDTH), h = Math.round(height * HEIGHT)
    const photo = photos[index]
    if (photo) {
      const scale = Math.max(w / photo.width, h / photo.height)
      const sw = w / scale
      const sh = h / scale
      ctx.drawImage(photo, (photo.width - sw) / 2, (photo.height - sh) / 2, sw, sh, x, y, w, h)
    } else {
      ctx.fillStyle = color('surface-soft')
      ctx.fillRect(x, y, w, h)
      text(art.highlights[index]?.date || '时光留影', x + w / 2, y + (h - 24) / 2, 23, 'muted', w - 24)
    }
  })
  if (!frames.length && !art.slots.length) {
    ctx.fillStyle = color('surface-soft')
    ctx.fillRect(70, 572, 760, 716)
    text('∞', 450, 822, 128, 'accent-light')
    text(art.capsuleMessage || '回忆也可以只用字写下', 450, 1000, 33, 'muted')
  }
  line(1330)
  text([art.first, art.latest].filter(Boolean).join('  —  ') || '两个人的生活档案', 450, 1370, 30, 'muted')
  names(1423, 40)
  text('编者、作者与读者', 450, 1501, 24, 'accent-deep')
}

function exportPng(canvas: Canvas) {
  return new Promise<string>((resolve, reject) => wx.canvasToTempFilePath({ canvas, x: 0, y: 0,
    width: WIDTH, height: HEIGHT, destWidth: WIDTH, destHeight: HEIGHT, fileType: 'png',
    success: result => resolve(result.tempFilePath), fail: reject,
  }))
}

function pageCanvas() {
  return new Promise<WechatMiniprogram.Canvas>((resolve, reject) => {
    wx.createSelectorQuery().select('#zine-export').node(result => {
      const node = result?.node as WechatMiniprogram.Canvas | undefined
      if (node?.getContext) resolve(node)
      else reject(new Error('无法生成年度长签'))
    }).exec()
  })
}

async function makePng(art: ZineArt, theme: ThemeId, isCurrent: () => boolean) {
  let offscreen: Canvas | undefined
  try {
    const candidate = wx.createOffscreenCanvas?.({ type: '2d', width: WIDTH, height: HEIGHT })
    if (candidate?.getContext('2d')) offscreen = candidate
  } catch {
    // Some base libraries expose the API but only provide a WebGL canvas.
  }
  const canvas = offscreen ?? await pageCanvas()
  canvas.width = WIDTH
  canvas.height = HEIGHT
  const context = canvas.getContext('2d') as Context
  const selected = art.slots.map(slot => art.highlights[slot.index])
  let card = { ...art, highlights: selected }
  let photos = await Promise.all(selected.map(item => loadPhoto(canvas, item)))
  if (!isCurrent()) return
  if (art.custom && photos.some(photo => !photo)) throw new HighlightsUnavailableError()
  if (art.highlights.length > 4 && !photos.some(Boolean)) {
    card = { ...art, highlights: art.highlights.slice(4) }
    photos = await Promise.all(card.highlights.map(item => loadPhoto(canvas, item)))
    if (!isCurrent()) return
  }
  if (art.highlights.length > 0 && !photos.some(Boolean)) throw new HighlightsUnavailableError()
  drawZineCard(context, card, theme, photos)
  try {
    return await exportPng(canvas)
  } catch (error) {
    if (!offscreen || !isCurrent()) throw error
    // Older clients only accept a page canvas in canvasToTempFilePath.
    const target = await pageCanvas()
    target.width = WIDTH
    target.height = HEIGHT
    const output = target.getContext('2d') as Context
    output.putImageData(context.getImageData(0, 0, WIDTH, HEIGHT), 0, 0)
    if (isCurrent()) return exportPng(target)
  }
}

Page({
  data: {
    themeStyle: getThemeStyle(), ...layoutMetrics(), ...editions(currentZineYear()), status: 'loading' as Status,
    art: null as ZineArt | null, folios: FOLIOS, current: 0, pageCount: PAGE_COUNT, pageNumber: '01', progress: 100 / PAGE_COUNT, saving: false,
  },
  selectionKey: '',
  portraits: new Set<string>(),
  year: currentZineYear() as ZineYear,
  available: [] as number[],
  revision: 0,
  loadingEdition: false,
  displayed: null as AnnualZine | null,
  owner: null as ReturnType<typeof captureCoupleWriteSession> | null,
  navigation: null as symbol | null,

  onLoad(query) {
    syncTheme(this)
    return this.loadEdition(parseZineYear(query?.year))
  },
  onShow() {
    this.navigation = null
    syncTheme(this)
    this.updateLayout()
    this.paintLongmark()
    if (!this.owner || this.loadingEdition) return
    if (!this.owner.getCurrent() || !getVerifiedReadySession()) return this.loadEdition(this.year)
    if (!hasFreshAnnualZine(this.year, this.displayed)) return this.loadEdition(this.year, this.data.status !== 'error')
  },
  onResize() { this.updateLayout() },
  updateLayout() {
    const metrics = layoutMetrics()
    if ((Object.keys(metrics) as (keyof typeof metrics)[]).some(key => metrics[key] !== this.data[key])) this.setData(metrics, () => this.paintLongmark())
  },
  onUnload() { this.revision++; this.owner = null; this.navigation = null },
  async loadEdition(year: ZineYear, silent = false) {
    const revision = ++this.revision
    this.loadingEdition = true
    if (this.owner && !this.owner.getCurrent()) this.available = []
    this.year = year
    if (!silent) {
      this.owner = null
      this.displayed = null
      this.setData({ ...editions(year, this.available), status: 'loading', art: null,
        current: 0, pageCount: PAGE_COUNT, pageNumber: '01', progress: 100 / PAGE_COUNT })
    }
    this.setData({ saving: false })
    try {
      await getAppInstance().waitBoot()
      const session = getVerifiedReadySession() ?? await syncSession()
      if (revision !== this.revision) return
      if (silent && !this.owner?.getCurrent()) return this.loadEdition(year)
      if (session.status !== 'ready' || !getVerifiedReadySession()?.coupleId) throw new Error('空间暂不可用')
      const owner = captureCoupleWriteSession()
      this.owner = owner
      const data = await fetchAnnualZine(year)
      if (revision !== this.revision) return
      if (!owner.getCurrent() || !getVerifiedReadySession()) throw new Error('当前空间已变化')
      this.selectionKey = 'ours:zine:photos:' + JSON.stringify([session.coupleId, session.openid, year])
      let preferred: string[] = []
      try {
        const saved = wx.getStorageSync(this.selectionKey)
        if (Array.isArray(saved)) preferred = saved.filter(id => typeof id === 'string').slice(0, 4)
      } catch { /* Selection is optional even if storage is full or unavailable. */ }
      this.portraits = new Set()
      const art = mapZine(data, preferred)
      this.displayed = data
      this.available = data.availableYears || []
      const pageCount = art.capsuleOnly ? 1 : PAGE_COUNT
      const current = art.empty ? 0 : Math.min(this.data.current, pageCount - 1)
      this.setData({ ...editions(year, this.available), art: art.empty ? null : art, status: art.empty ? 'empty' : 'ready',
        current, pageCount, pageNumber: `0${current + 1}`, progress: (current + 1) * 100 / pageCount }, () => this.paintLongmark())
    } catch {
      if (revision === this.revision && (!silent || !this.owner?.getCurrent() || !getVerifiedReadySession())) {
        this.setData({ status: 'error', art: null })
      }
    } finally {
      if (revision === this.revision) this.loadingEdition = false
    }
  },
  onYearChange(event: WechatMiniprogram.CustomEvent<{ value: string | number }>) {
    const year = this.data.yearValues[Number(event.detail.value)]
    if (year !== undefined && year !== this.year) return this.loadEdition(year)
  },
  onRetry() { return this.loadEdition(this.year) },
  onPageChange(event: WechatMiniprogram.SwiperChange) { this.turnPage(event.detail.current) },
  onCoverNext() { this.turnPage(1) },
  onPreviousPage() { this.turnPage(this.data.current - 1) },
  onNextPage() { this.turnPage(this.data.current + 1) },
  turnPage(current: number) {
    if (this.data.status !== 'ready' || !Number.isInteger(current) || current < 0 || current >= this.data.pageCount || current === this.data.current) return
    this.setData({ current, pageNumber: `0${current + 1}`, progress: (current + 1) * 100 / this.data.pageCount }, () => this.paintLongmark())
    tapLight()
  },
  paintLongmark() {
    const art = this.data.art
    if (!art || this.data.current !== PAGE_COUNT - 1 || !this.owner?.getCurrent()) return
    const revision = this.revision
    wx.createSelectorQuery().select('#longmark-preview').node(result => {
      if (this.revision !== revision || !this.owner?.getCurrent() || !result?.node) return
      const canvas = result.node as WechatMiniprogram.Canvas
      canvas.width = WIDTH / 2
      canvas.height = HEIGHT / 2
      const ctx = canvas.getContext('2d')
      ctx.save()
      try {
        ctx.scale(0.5, 0.5)
        // Native aspectFill images use the print rectangles and remain tappable.
        drawZineCard(ctx, art, getThemeId(), [])
      } finally { ctx.restore() }
    }).exec()
  },
  onLongmarkLoad(event: WechatMiniprogram.CustomEvent<{ width: number; height: number }>) {
    const art = this.data.art
    const { index, src } = event.currentTarget.dataset
    const photo = art?.highlights[Number(index)]
    if (!art || art.slots.length !== 2 || !photo || src !== photo.src) return
    if (event.detail.height > event.detail.width) this.portraits.add(photo.id)
    else this.portraits.delete(photo.id)
    this.setData({ 'art.slots': photoSlots(art.highlights.map(item => item.id), [], this.portraits.size === 2) })
  },
  onReplaceHighlight(event: WechatMiniprogram.BaseEvent) {
    const art = this.data.art
    const slot = Number(event.currentTarget.dataset.slot)
    if (!art || !art.slots[slot] || this.data.saving || !this.owner?.getCurrent() || art.highlights.length <= 4) return
    const ids = art.highlights.map(item => item.id)
    const chosen = art.slots.map(item => ids[item.index])
    for (let offset = 1; offset < ids.length; offset++) {
      const next = ids[(art.slots[slot].index + offset) % ids.length]
      if (chosen.includes(next)) continue
      chosen[slot] = next
      this.setData({ 'art.slots': photoSlots(ids, chosen), 'art.custom': true })
      try { wx.setStorageSync(this.selectionKey, chosen) } catch { /* Retain the page selection. */ }
      tapLight()
      break
    }
  },
  onPhotoError(event: WechatMiniprogram.BaseEvent) {
    const index = Number(event.currentTarget.dataset.index)
    const photo = this.data.art?.highlights[index]
    if (!photo || photo.failed || event.currentTarget.dataset.src !== photo.src) return
    const path = `art.highlights[${index}]`
    if (photo.fileId && photo.src !== photo.fileId) this.setData({ [`${path}.src`]: photo.fileId })
    else this.setData({ [`${path}.failed`]: true })
  },
  onBack() { wx.navigateBack({ fail: () => wx.switchTab({ url: '/pages/home/home' }) }) },
  navigate(options: WechatMiniprogram.NavigateToOption, errorMessage: string) {
    if (this.navigation) return
    const navigation = Symbol()
    this.navigation = navigation
    const fail = () => {
      if (this.navigation !== navigation) return
      this.navigation = null
      wx.showToast({ title: errorMessage, icon: 'none' })
    }
    try { wx.navigateTo({ ...options, fail }) } catch { fail() }
  },
  onCompose() { this.navigate({ url: '/pages/compose/compose' }, '暂时打不开编辑页，请重试') },
  onHighlight(event: WechatMiniprogram.BaseEvent) {
    const id = event.currentTarget.dataset.id
    const session = this.owner?.getCurrent()
    const ids = this.data.art?.highlights.map(item => item.id)
    if (typeof id !== 'string' || !session || !ids?.includes(id)) return
    const owner = [session.openid, session.role, session.coupleId]
    const bookTitle = `${this.data.edition} · 高光回忆`
    // 复用详情页接收合辑翻页顺序的事件协议。
    this.navigate({ url: `/pages/moment-detail/moment-detail?id=${encodeURIComponent(id)}&fromCurated=1`,
      success: (result: WechatMiniprogram.NavigateToSuccessCallbackResult) => result.eventChannel.emit('curatedBook', { bookTitle, ids, owner }),
    }, '暂时无法打开回忆，请重试')
  },
  async onSave() {
    const art = this.data.art
    const owner = this.owner
    if (!art || !owner?.getCurrent() || this.data.saving) return
    const revision = this.revision
    const theme = getThemeId()
    const isCurrent = () => revision === this.revision && !!owner.getCurrent() && getThemeId() === theme
    this.setData({ saving: true })
    try {
      const filePath = await makePng(art, theme, isCurrent)
      if (!filePath || !isCurrent()) return
      await new Promise<void>((resolve, reject) => wx.saveImageToPhotosAlbum({ filePath, success: () => resolve(), fail: reject }))
      if (isCurrent()) wx.showToast({ title: '已保存到相册', icon: 'success' })
    } catch (error) {
      if (!isCurrent()) return
      if (error instanceof HighlightsUnavailableError) {
        wx.showModal({ title: '无法生成长签', content: '高光照片加载失败，请检查网络后重试',
          confirmText: '重试', success: result => { if (result.confirm && isCurrent()) void this.onSave() },
        })
        return
      }
      const message = (error as { errMsg?: string } | undefined)?.errMsg || ''
      if (/\bcancel\b/i.test(message)) return
      const permissionDenied = /auth\s+deny|auth\s+denied|authorize.*fail|permission|scope\.writePhotosAlbum/i.test(message)
      const albumDisabled = !permissionDenied && !!wx.getSetting && await new Promise<boolean>(resolve => wx.getSetting({
        success: result => resolve(result.authSetting['scope.writePhotosAlbum'] === false), fail: () => resolve(false),
      }))
      if (!isCurrent()) return
      if (permissionDenied || albumDisabled) {
        wx.showModal({ title: '允许保存到相册', content: '请在小程序设置中开启相册权限，再回来保存这张长签。',
          confirmText: '去设置', success: result => { if (result.confirm && isCurrent()) wx.openSetting?.() },
        })
      } else {
        wx.showToast({ title: '长签保存失败，请重试', icon: 'none' })
      }
    } finally {
      if (revision === this.revision) this.setData({ saving: false })
    }
  },
})
