import { getAppInstance } from '../../app'
import { isOpeningMomentsContext, openMomentsContext } from '../../services/moments-list-state'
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
  return { label, unit, shared: left > 0 && right > 0, a: numberLabel(left), b: numberLabel(right), total: left + right,
    aRatio: left + right ? Math.round(left / (left + right) * 1000) / 10 : 0 }
}

type Slot = { id: string; index: number; rect: number[]; style: string; replaced?: boolean }
export function mapZine(data: AnnualZine, preferred: string[] = [], role: 'A' | 'B' = 'A') {
  const { year, couple, summary, authorSplit, topCity, firstMoment, latestMoment } = data
  const viewerB = role === 'B'
  const aName = clean(couple?.memberAName) || (viewerB ? 'TA' : '你')
  const bName = clean(couple?.memberBName) || (viewerB ? '你' : 'TA')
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
    viewerB, lateRole,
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
    lateTitle: !lateCount ? '夜深了，纸页也睡了' : lateRole ? (lateRole === 'A' ? aName : bName) : '两个人并列',
    lateDetail: lateCount ? `${lateRole ? '' : '各写了 '}${numberLabel(lateCount)} 篇深夜回忆` : '这一期没有深夜写下的回忆。',
    lateNote: lateCount ? '有些话，等夜安静下来才落在纸上。' : '',
    city: clean(topCity?.name), cityCount: numberLabel(topCity?.count), places, moods, highlights,
    first: dateLabel(firstMoment?.date), latest: dateLabel(latestMoment?.date),
  }
}

type ZineArt = ReturnType<typeof mapZine>

function layoutMetrics() {
  let windowWidth = 375
  let windowHeight = 640
  let headerTop = 24
  let headerRight = 105
  let safeBottom = 0
  try {
    const info = wx.getWindowInfo?.() ?? wx.getSystemInfoSync?.()
    if (info) {
      windowWidth = info.windowWidth || windowWidth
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
  // The narrowest slot is 288 / 900 of the print width. Reserve room for the heading and actions.
  const swapWidth = windowWidth <= 390 ? Math.max(125, Math.min(137, Math.floor((folioHeight - 214) * WIDTH / HEIGHT))) : 0
  return { headerTop, headerRight, safeBottom, folioHeight, compactLayout: windowHeight < 560,
    swapWidth, tightSave: folioHeight < 440 }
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
    const cleanup = () => {
      image.onload = () => {}
      image.onerror = () => {}
    }
    image.onload = () => {
      cleanup()
      finish(image.width > 0 && image.height > 0 ? image : undefined)
    }
    image.onerror = () => {
      cleanup()
      finish()
    }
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
  return count === 2 && portraits ? [[70, 572, 373, 716], [457, 572, 373, 716]] : photoLayouts[Math.min(count, 4)]
}
function photoSlots(ids: string[], preferred: string[], portraits = false): Slot[] {
  const selected = [...new Set([...preferred, ...ids])].filter(id => ids.includes(id)).slice(0, 4)
  return photoFrames(selected.length, portraits).map(([x, y, w, h], i) => ({
    id: selected[i], index: ids.indexOf(selected[i]), rect: [x, y, w, h],
    style: `left:${x / WIDTH * 100}%;top:${y / HEIGHT * 100}%;width:${w / WIDTH * 100}%;height:${h / HEIGHT * 100}%`,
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

function drawZineBackdrop(ctx: Context, theme: ThemeId) {
  ctx.fillStyle = getThemeColor('--c-bg', theme)
  ctx.fillRect(0, 0, WIDTH, HEIGHT)
}

function drawZineSlotPhoto(ctx: Context, photo: Photo | undefined, rect: number[]) {
  const [x, y, w, h] = rect
  if (!photo) throw new HighlightsUnavailableError()
  const scale = Math.max(w / photo.width, h / photo.height)
  const sw = w / scale
  const sh = h / scale
  try {
    ctx.drawImage(photo, (photo.width - sw) / 2, (photo.height - sh) / 2, sw, sh, x, y, w, h)
  } catch { throw new HighlightsUnavailableError() }
}

function drawZineChrome(ctx: Context, art: ZineArt, theme: ThemeId) {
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
      return y + size
    }
    const top = size > 34 ? y : y - 14
    const lineSize = size > 34 ? 35 : 34
    const second = top + lineSize + 6
    ctx.font = lineSize + 'px ' + SERIF
    const suffix = ' ×'
    ctx.fillText(fitLine(ctx, art.aName, maxWidth - ctx.measureText(suffix).width)[0] + suffix, 450, top)
    ctx.fillText(fitLine(ctx, art.bName, maxWidth)[0], 450, second)
    return second + lineSize
  }
  const line = (y: number) => {
    ctx.fillStyle = color('accent-light')
    ctx.fillRect(70, y, 760, 1)
  }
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

  if (!art.slots.length) {
    ctx.fillStyle = color('surface-soft')
    ctx.fillRect(70, 572, 760, 716)
    text('∞', 450, 822, 128, 'accent-light')
    text(art.capsuleMessage || '回忆也可以只用字写下', 450, 1000, 33, 'muted')
  }
  line(1330)
  text([art.first, art.latest].filter(Boolean).join('  —  ') || '两个人的生活档案', 450, 1370, 30, 'muted')
  const signatureBottom = names(1423, 40)
  text('编者、作者与读者', 450, signatureBottom + 16, 24, 'accent-deep')
}

export function drawZineCard(ctx: Context, art: ZineArt, theme: ThemeId, photos: (Photo | undefined)[]) {
  drawZineBackdrop(ctx, theme)
  photos.forEach((photo, index) => drawZineSlotPhoto(ctx, photo, art.slots[index].rect))
  drawZineChrome(ctx, art, theme)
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
  const selected = art.slots.map(slot => {
    const photo = art.highlights[slot.index]
    if (!photo || photo.id !== slot.id || photo.failed) throw new HighlightsUnavailableError()
    return photo
  })
  // Check the first pair before painting, then release each pair before decoding the next one.
  const decodePair = (offset: number) => Promise.all(selected.slice(offset, offset + 2).map(item => loadPhoto(canvas, item)))
  let images = selected.length ? await decodePair(0) : []
  if (!isCurrent()) return
  if (images.some(photo => !photo)) throw new HighlightsUnavailableError()
  drawZineBackdrop(context, theme)
  for (let i = 0; i < selected.length; i += 2) {
    if (i > 0) {
      images = await decodePair(i)
      if (!isCurrent()) return
      if (images.some(photo => !photo)) throw new HighlightsUnavailableError()
    }
    images.forEach((photo, j) => drawZineSlotPhoto(context, photo, art.slots[i + j].rect))
    images.length = 0
  }
  drawZineChrome(context, art, theme)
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

function printKey(year: ZineYear, art: ZineArt, theme: ThemeId) {
  return JSON.stringify([year, theme, art.names, art.aName, art.bName, art.title, art.volume,
    art.slots.map(({ id, index, rect }) => [id, rect, art.highlights[index]?.src, art.highlights[index]?.failed])])
}

Page({
  data: {
    darkroom: getThemeId() === 'darkroom', proofing: false, themeStyle: getThemeStyle(), ...layoutMetrics(), ...editions(currentZineYear()), status: 'loading' as Status,
    art: null as ZineArt | null, folios: FOLIOS, current: 0, pageCount: PAGE_COUNT, pageNumber: '01', progress: 100 / PAGE_COUNT, saving: false,
  },
  selectionKey: '',
  proof: null as { key: string; filePath: string } | null,
  hidden: false,
  layoutConfirmed: false,
  paintVersion: 0,
  visibilityVersion: 0,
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
    this.onThemeBoundary()
    return this.loadEdition(parseZineYear(query?.year))
  },
  onHide() {
    this.hidden = true
    this.paintVersion++
    this.visibilityVersion++
  },
  onThemeBoundary() {
    const darkroom = getThemeId() === 'darkroom'
    if (this.data.darkroom !== darkroom) this.setData({ darkroom })
    if (this.proof && (!this.data.art || this.proof.key !== printKey(this.year, this.data.art, getThemeId()))) this.proof = null
    this.paintLongmark()
  },
  onShow() {
    this.hidden = false
    this.navigation = null
    syncTheme(this)
    this.updateLayout()
    this.onThemeBoundary()
    if (!this.owner || this.loadingEdition) return
    if (!this.owner.getCurrent() || !getVerifiedReadySession()) return this.loadEdition(this.year)
    if (!hasFreshAnnualZine(this.year, this.displayed)) return this.loadEdition(this.year, this.data.status !== 'error')
  },
  onResize() { this.updateLayout() },
  updateLayout() {
    const metrics = layoutMetrics()
    if ((Object.keys(metrics) as (keyof typeof metrics)[]).some(key => metrics[key] !== this.data[key])) this.setData(metrics, () => this.paintLongmark())
  },
  onUnload() { this.hidden = true; this.proof = null; this.revision++; this.owner = null; this.navigation = null },
  async loadEdition(year: ZineYear, silent = false) {
    const revision = ++this.revision
    this.loadingEdition = true
    this.proof = null
    this.layoutConfirmed = false
    if (this.owner && !this.owner.getCurrent()) this.available = []
    this.year = year
    if (!silent) {
      this.owner = null
      this.displayed = null
      this.setData({ ...editions(year, this.available), status: 'loading', art: null,
        current: 0, pageCount: PAGE_COUNT, pageNumber: '01', progress: 100 / PAGE_COUNT })
    }
    this.setData({ saving: false, proofing: false })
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
      const art = mapZine(data, preferred, session.role)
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
    const paint = ++this.paintVersion
    if (this.hidden || !art || this.data.current !== PAGE_COUNT - 1 || !this.owner?.getCurrent()) return
    const revision = this.revision
    wx.createSelectorQuery().select('#longmark-preview').node(result => {
      if (paint !== this.paintVersion || this.hidden || this.data.current !== PAGE_COUNT - 1 ||
          this.revision !== revision || !this.owner?.getCurrent() || !result?.node) return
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
    if (this.layoutConfirmed || !this.owner?.getCurrent() || !art || art.slots.length !== 2 || !photo ||
        photo.failed || src !== photo.src || !art.slots.some(slot => slot.id === photo.id)) return
    if (event.detail.height > event.detail.width) this.portraits.add(photo.id)
    else this.portraits.delete(photo.id)
    const chosen = art.slots.map(slot => slot.id)
    const slots = photoSlots(art.highlights.map(item => item.id), chosen, chosen.every(id => this.portraits.has(id)))
    if (slots[0].style !== art.slots[0].style) {
      this.proof = null
      this.setData({ 'art.slots': slots })
    }
  },
  onReplaceHighlight(event: WechatMiniprogram.BaseEvent) {
    const art = this.data.art
    const slot = Number(event.currentTarget.dataset.slot)
    if (!art || !art.slots[slot] || this.data.saving || !this.owner?.getCurrent() || art.highlights.length <= 4) return
    const ids = art.highlights.map(item => item.id)
    const chosen = art.slots.map(item => ids[item.index])
    for (let offset = 1; offset < ids.length; offset++) {
      const next = ids[(art.slots[slot].index + offset) % ids.length]
      if (chosen.includes(next) || art.highlights.find(item => item.id === next)?.failed) continue
      this.proof = null
      this.layoutConfirmed = false
      chosen[slot] = next
      const slots = photoSlots(ids, chosen)
      slots[slot].replaced = true
      this.setData({ 'art.slots': slots, 'art.custom': true })
      try { wx.setStorageSync(this.selectionKey, chosen) } catch { /* Retain the page selection. */ }
      tapLight()
      break
    }
  },
  onRetryPhoto(event: WechatMiniprogram.BaseEvent) {
    const { index, id } = event.currentTarget.dataset
    const photo = this.data.art?.highlights[Number(index)]
    if (!photo?.failed || photo.id !== id || !this.owner?.getCurrent() || this.data.saving) return
    this.proof = null
    this.setData({ [`art.highlights[${Number(index)}].failed`]: false })
  },
  onPhotoError(event: WechatMiniprogram.BaseEvent) {
    const index = Number(event.currentTarget.dataset.index)
    const photo = this.data.art?.highlights[index]
    if (!photo || photo.failed || !this.owner?.getCurrent() || event.currentTarget.dataset.src !== photo.src) return
    this.proof = null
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
  onPlaceStamp(event: WechatMiniprogram.BaseEvent) {
    const name = event.currentTarget.dataset.name
    if (this.hidden || !this.owner?.getCurrent() || !this.data.art?.places.some(item => item.name === name)) return
    this.navigate({ url: `/subpages/map/map?search=${encodeURIComponent(name)}` }, '暂时打不开足迹，请重试')
  },
  onMoodStamp(event: WechatMiniprogram.BaseEvent) {
    const owner = this.owner
    const mood = this.data.art?.moods.find(item => item.key === event.currentTarget.dataset.mood)
    if (this.hidden || this.navigation || isOpeningMomentsContext() || !owner?.getCurrent() || !mood) return
    const navigation = Symbol()
    this.navigation = navigation
    const year = this.year
    // switchTab can unload this page before the timeline consumes the handoff.
    const isCurrent = () => !!owner.getCurrent()
    openMomentsContext({ locationKey: '', label: `${mood.label}回忆`, mood: mood.key,
      ...(year === 'all' ? {} : { dateFilter: { year } }), isCurrent }, {
      fail: () => {
        if (this.navigation !== navigation) return
        this.navigation = null
        if (!this.hidden && isCurrent()) wx.showToast({ title: '暂时打不开回忆，请重试', icon: 'none' })
      },
    })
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
  onSave() { return this.publish('save') },
  onPreview() { return this.publish('preview') },
  async publish(action: 'preview' | 'save') {
    const art = this.data.art
    const owner = this.owner
    if (!art || !owner?.getCurrent() || this.loadingEdition || this.data.saving || this.hidden) return
    const revision = this.revision
    const theme = getThemeId()
    const preview = action === 'preview'
    const visibility = this.visibilityVersion
    const isCurrent = () => revision === this.revision && visibility === this.visibilityVersion && !!owner.getCurrent()
    // Preserve the exact slot order, rectangles and sources visible at tap time.
    const snapshot = { ...art, highlights: art.highlights.map(item => ({ ...item })),
      slots: art.slots.map(slot => ({ ...slot, rect: slot.rect.slice() })) }
    const key = printKey(this.year, snapshot, theme)
    const unchanged = () => !!this.data.art && key === printKey(this.year, this.data.art, getThemeId())
    const confirmed = this.layoutConfirmed
    this.layoutConfirmed = true
    this.setData({ saving: true, proofing: preview })
    try {
      const filePath = this.proof?.key === key ? this.proof.filePath : await makePng(snapshot, theme, isCurrent)
      if (!filePath || !isCurrent() || this.hidden) return
      if (unchanged()) this.proof = { key, filePath }
      if (preview) {
        await new Promise<void>((resolve, reject) => wx.previewImage({
          current: filePath, urls: [filePath], success: () => resolve(), fail: reject,
        }))
        return
      }
      await new Promise<void>((resolve, reject) => wx.saveImageToPhotosAlbum({ filePath, success: () => resolve(), fail: reject }))
      if (isCurrent()) wx.showToast({ title: '已保存到相册', icon: 'success' })
    } catch (error) {
      if (!isCurrent() || this.hidden) return
      if (error instanceof HighlightsUnavailableError) {
        wx.showModal({ title: '无法生成长签', content: '高光照片加载失败，请检查网络后重试',
          confirmText: '重试', success: result => {
            if (!result.confirm || !isCurrent() || !unchanged()) return
            if (snapshot.slots.some(slot => snapshot.highlights[slot.index].failed)) this.turnPage(4)
            else void this.publish(action)
          },
        })
        return
      }
      const message = (error as { errMsg?: string } | undefined)?.errMsg || ''
      if (/\bcancel\b/i.test(message)) return
      if (/no such file|not found|invalid file/i.test(message)) this.proof = null
      if (preview) {
        wx.showToast({ title: '长签预览失败，请重试', icon: 'none' })
        return
      }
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
      if (revision === this.revision) {
        if (!this.proof && !confirmed) this.layoutConfirmed = false
        this.setData({ saving: false, proofing: false })
      }
    }
  },
})
