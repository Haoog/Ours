import { getThemeStyle, subscribeThemeChange } from '../../../../services/theme'
import { invalidateCachedUrl, resolveCloudUrl, resolveCloudUrls } from '../../../../utils/cloud-url-cache'
import { lightHaptic as tapLight } from '../../../../utils/haptics'

import { truncateText } from '../../../../utils/truncate-text'

type Canvas = WechatMiniprogram.Canvas
type Image = WechatMiniprogram.Image
type Context = WechatMiniprogram.CanvasRenderingContext.CanvasRenderingContext2D
type Stock = 'darkroom' | 'warm'
const filmStocks = [
  { key: 'original', label: '原色' },
  { key: 'portra', label: '暖阳胶片' },
  { key: 'ilford', label: '银盐黑白' },
  { key: 'cinestill', label: '夜色青橙' },
] as const
type FilmStock = typeof filmStocks[number]['key']
type FilmEffects = { filmStock: FilmStock; grain: boolean }
type FilmPhoto = { id?: string; fileID?: string; url: string; caption?: string; date?: string }
type Frame = { x: number; y: number; width: number; height: number }
type Inscription = { title: string; dateLabel: string; location: string; authorLine: string }

function cells(count: number, columns: number, x: number, y: number, width: number, height: number, gutter: number, rowGap = gutter): Frame[] {
  return Array.from({ length: count }, (_, index) => ({
    x: x + index % columns * (width + gutter), y: y + Math.floor(index / columns) * (height + rowGap), width, height,
  }))
}

const formats = {
  duo: { label: '双联胶片', width: 900, height: 1480, cells: cells(2, 1, 48, 48, 804, 584, 28) },
  trio: { label: '电影三格', width: 720, height: 1760, cells: cells(3, 1, 92, 46, 536, 455, 48) },
  strip: { label: '人生四格', width: 720, height: 2160, cells: cells(4, 1, 92, 46, 536, 438, 44) },
  grid: { label: '拍立得四宫格', width: 1080, height: 1350, cells: cells(4, 2, 80, 78, 442, 465, 36) },
  six: { label: '暗房六格', width: 1080, height: 1620, cells: cells(6, 2, 56, 100, 468, 354, 32, 80) },
  nine: { label: '九宫格相纸', width: 1080, height: 1440, cells: cells(9, 3, 56, 110, 304, 320, 28, 52) },
}
type Layout = keyof typeof formats
const layouts = (Object.keys(formats) as Layout[]).map(key => ({ key, label: formats[key].label, count: formats[key].cells.length }))

function defaultLayout(count: number): Layout {
  if (count >= 9) return 'nine'
  if (count >= 6) return 'six'
  if (count >= 4) return 'strip'
  return count === 3 ? 'trio' : 'duo'
}
const stocks = {
  darkroom: { paper: '#161413', hole: '#655B54', edge: '#776052', ink: '#FAEADB',
    muted: '#CBB8A8', number: '#DDB578', stamp: '#E86A42', light: '#E7D4BF', shade: '#6F4C38' },
  warm: { paper: '#F6F2EC', hole: '#DCC8B9', edge: '#C2917E', ink: '#402C24',
    muted: '#715548', number: '#78513D', stamp: '#9A4A36', light: '#EFE4D7', shade: '#674637' },
}
const serif = '"Songti SC", STSong, "Noto Serif CJK SC", serif'
const monospace = 'Menlo, monospace'
const orderMarks = ['', '①', '②', '③', '④', '⑤', '⑥', '⑦', '⑧', '⑨']
const photoLimit = 20

function aspectFill(width: number, height: number, frame: Frame): Frame {
  const scale = Math.max(frame.width / width, frame.height / height)
  const cropWidth = Math.min(width, frame.width / scale)
  const cropHeight = Math.min(height, frame.height / scale)
  return { x: (width - cropWidth) / 2, y: (height - cropHeight) / 2, width: cropWidth, height: cropHeight }
}

function dateStamp(value: string) {
  const parts = /^(\d{4})[.\/年-](\d{1,2})[.\/月-](\d{1,2})(?:日|$)/.exec(value)
  return parts ? [parts[1].slice(-2), parts[2].padStart(2, '0'), parts[3].padStart(2, '0')].join(' ') : value
}

function filmLut(saturation: number, curve: (value: number) => [number, number, number]) {
  const chroma = new Float32Array(256)
  const tones = [new Float32Array(256), new Float32Array(256), new Float32Array(256)]
  for (let level = 0; level < 256; level++) {
    chroma[level] = level * saturation
    const values = curve(level / 255)
    for (let channel = 0; channel < 3; channel++) tones[channel][level] = values[channel] - chroma[level]
  }
  return { chroma, tones }
}

const grades = {
  portra: filmLut(0.82, value => {
    const tone = 7 + 239 * value + 19 * value * (1 - value)
    const warmth = 4 + 10 * value
    return [tone + warmth, tone + warmth * 0.28, tone - warmth * 0.8]
  }),
  ilford: filmLut(0, value => {
    const tone = 255 * value * value * (3 - 2 * value) + 8 * 4 * value * (1 - value)
    return [tone, tone, tone]
  }),
  cinestill: filmLut(0.92, value => {
    const shadow = 1 - value
    const shoulder = Math.max(0, (value - 0.82) / 0.18)
    const warmth = value * value * (1 - shoulder * shoulder * (3 - 2 * shoulder))
    return [255 * value - 20 * shadow * shadow + 25 * warmth,
      255 * value + 13 * shadow * shadow + 4 * warmth,
      255 * value + 23 * shadow * shadow - 19 * warmth]
  }),
}
const unsupportedSilver = '当前设备暂不支持银盐黑白，请切换原色或暖阳胶片'
const grainWeight = Float32Array.from({ length: 256 }, (_, i) => 4 * i * (255 - i) / (255 * 255))
const tint = {
  portra: 'rgba(238, 169, 106, 0.15)',
  cinestill: 'rgba(22, 82, 103, 0.18)',
}

function treatPhoto(ctx: Context, frame: Frame, scale: number, { filmStock, grain }: FilmEffects) {
  if (filmStock === 'original' && !grain) return
  const { x, y, width, height } = frame
  // ImageData uses physical pixels, independently of the preview transform.
  const left = Math.ceil(x * scale)
  const top = Math.ceil(y * scale)
  const right = Math.floor((x + width) * scale)
  const bottom = Math.floor((y + height) * scale)
  let applied = false
  if (typeof ctx.getImageData === 'function' && typeof ctx.putImageData === 'function') {
    try {
      const image = ctx.getImageData(left, top, right - left, bottom - top)
      const pixels = image.data
      if (!pixels?.length) throw new Error('无像素数据')
      const grade = filmStock === 'original' ? undefined : grades[filmStock]
      const [red, green, blue] = grade?.tones ?? []
      let seed = ((x + 1) * 65537 + y) | 0
      for (let offset = 0; offset < pixels.length; offset += 4) {
        const r = pixels[offset], g = pixels[offset + 1], b = pixels[offset + 2]
        const luma = (54 * r + 183 * g + 19 * b + 128) >> 8
        let noise = 0
        if (grain) {
          seed = (Math.imul(seed, 1664525) + 1013904223) | 0
          noise = ((seed >>> 24) / 255 - 0.5) * (filmStock === 'ilford' ? 9 : 7) * grainWeight[luma]
        }
        if (grade) {
          pixels[offset] = grade.chroma[r] + red[luma] + noise
          pixels[offset + 1] = grade.chroma[g] + green[luma] + noise
          pixels[offset + 2] = grade.chroma[b] + blue[luma] + noise
        } else {
          pixels[offset] = r + noise
          pixels[offset + 1] = g + noise
          pixels[offset + 2] = b + noise
        }
      }
      ctx.putImageData(image, left, top)
      applied = true
    } catch { /* Some hosts disallow reading pixels from downloaded images. */ }
  }
  if (!applied && filmStock !== 'original') {
    if (filmStock === 'ilford') throw new Error(unsupportedSilver)
    ctx.fillStyle = tint[filmStock]
    ctx.fillRect(x, y, width, height)
  }
  if (grain || (!applied && filmStock !== 'original')) {
    ctx.save()
    try {
      ctx.translate(x + width / 2, y + height / 2)
      ctx.scale(width / 2, height / 2)
      const shade = ctx.createRadialGradient(0, 0, 0, 0, 0, Math.SQRT2)
      const color = filmStock === 'ilford' ? '16, 16, 16' : '22, 16, 13'
      const edge = !grain ? 0.1 : filmStock === 'portra' ? 0.18 : 0.24
      shade.addColorStop(0.42, `rgba(${color}, 0)`)
      shade.addColorStop(0.72, `rgba(${color}, ${grain ? 0.055 : 0.025})`)
      shade.addColorStop(1, `rgba(${color}, ${edge})`)
      ctx.fillStyle = shade
      ctx.fillRect(-1, -1, 2, 2)
    } catch { /* Keep the photo or tint when radial gradients are unavailable. */ }
    finally { ctx.restore() }
  }
}

function drawFilm(canvas: Canvas, layout: Layout, stock: Stock, photos: (Image | undefined)[], selected: number[], inscription: Inscription, effects: FilmEffects, preview = false) {
  const { width, height, cells, label } = formats[layout]
  let rendered = 0
  const scale = preview ? 0.5 : 1
  if (canvas.width !== width * scale) canvas.width = width * scale
  if (canvas.height !== height * scale) canvas.height = height * scale
  const ctx = canvas.getContext('2d')
  const palette = stocks[stock]
  ctx.save()
  try {
    ctx.scale(scale, scale)

    ctx.textBaseline = 'middle'
    const text = (value: string, x: number, y: number, size: number, color: string, maxWidth: number, font = monospace) => {
      const clean = value.trim().replace(/^[，。；：！？、）】》」』”’\s]+/u, '')
      if (!clean) return
      ctx.font = `${size}px ${font}`
      let line = clean
      if (ctx.measureText(line).width > maxWidth) {
        let low = 0, high = Math.min(clean.length, 256)
        while (low < high) {
          const mid = Math.ceil((low + high) / 2)
          if (ctx.measureText(truncateText(clean, mid, '…')).width <= maxWidth) low = mid
          else high = mid - 1
        }
        line = truncateText(clean, low, '…')
      }
      ctx.fillStyle = color
      ctx.fillText(line, x, y)
    }
    ctx.fillStyle = palette.paper
    ctx.fillRect(0, 0, width, height)
    // Decoding skips blank slots. Advance only when a slot actually has a photo.
    let cursor = 0
    const drawn = cells.map((frame, index) => {
      const { x, y, width: w, height: h } = frame
      const photo = selected[index] >= 0 ? photos[cursor++] : undefined
      if (photo) {
        const crop = aspectFill(photo.width, photo.height, frame)
        try {
          ctx.drawImage(photo, crop.x, crop.y, crop.width, crop.height, x, y, w, h)
          rendered++
          return true
        } catch { /* Treat a frame the canvas cannot draw as a failed photo. */ }
      }
      return false
    })
    cells.forEach((frame, index) => {
      if (drawn[index]) treatPhoto(ctx, frame, scale, effects)
    })
    cells.forEach(({ x, y, width: w, height: h }, index) => {
      ctx.strokeStyle = palette.edge
      ctx.lineWidth = 2
      ctx.strokeRect(x - 1, y - 1, w + 2, h + 2)
      if (drawn[index]) return
      ctx.fillStyle = palette.light
      ctx.fillRect(x, y, w, h)
      ctx.strokeStyle = palette.shade
      ctx.lineWidth = 1
      ctx.strokeRect(x + 20, y + 20, w - 40, h - 40)
      ctx.textAlign = 'center'
      const mark = preview && selected[index] >= 0 ? '—' : `0${index + 1}`
      text(mark, x + w / 2, y + h / 2, 28, palette.shade, w - 40)
    })
    const date = dateStamp(inscription.dateLabel.trim())
    const title = inscription.title.trim() || label
    const byline = [inscription.location.trim(), inscription.authorLine.trim()].filter(Boolean).join(' · ')
    if (layout === 'strip' || layout === 'trio') {
      const footer = height - 190
      ctx.fillStyle = palette.hole
      for (let y = 54; y + 30 < footer - 10; y += 63) {
        ctx.fillRect(19, y, 23, 30)
        ctx.fillRect(678, y, 23, 30)
      }
      ctx.textAlign = 'center'
      cells.forEach(({ y, height: h }, index) => {
        ctx.save()
        ctx.translate(65, y + h / 2)
        ctx.rotate(-Math.PI / 2)
        text(`OURS 400 · 0${index + 1}A`, 0, 0, 19, palette.number, h - 32)
        ctx.restore()
      })
      ctx.fillStyle = palette.edge
      ctx.fillRect(278, footer, 164, 1)
      text(title, 360, footer + 48, 39, palette.ink, 600, serif)
      text(date || 'OURS FILM', 360, footer + 100, 28, palette.stamp, 520)
      text(byline, 360, footer + 146, 21, palette.muted, 590, serif)
    } else if (layout === 'grid') {
      ctx.fillStyle = palette.edge
      ctx.fillRect(80, 1101, 920, 1)
      ctx.textAlign = 'left'
      text(title, 80, 1174, 50, palette.ink, 590, serif)
      text(inscription.location, 82, 1235, 26, palette.muted, 590, serif)
      text(inscription.authorLine, 82, 1277, 24, palette.muted, 590, serif)
      ctx.strokeStyle = palette.stamp
      ctx.lineWidth = 2
      ctx.save()
      ctx.translate(856.5, 1212)
      ctx.rotate(-1.5 * Math.PI / 180)
      ctx.translate(-856.5, -1212)
      ctx.strokeRect(713, 1148, 287, 128)
      ctx.strokeRect(721, 1156, 271, 112)
      ctx.textAlign = 'center'
      text(date || '400', 856.5, 1197, 36, palette.stamp, 242)
      text('OURS FILM', 856.5, 1240, 21, palette.stamp, 242)
      ctx.restore()
    } else {
      const margin = cells[0].x
      const footer = height - 184
      ctx.textAlign = 'left'
      if (layout === 'six') {
        text('OURS 400 / CONTACT PRINT', margin, 62, 24, palette.number, 580)
        ctx.textAlign = 'right'
        text('120 / 06', width - margin, 62, 24, palette.number, 190)
        ctx.textAlign = 'left'
        cells.forEach(({ x, y, width: w, height: h }, index) => {
          ctx.fillStyle = palette.edge
          ctx.fillRect(x, y + h + 23, 26, 2)
          text(`0${index + 1}A`, x + 36, y + h + 25, 22, palette.number, w - 54)
        })
      }
      ctx.fillStyle = palette.edge
      ctx.fillRect(margin, footer, width - 2 * margin, 1)
      text(title, margin, footer + 58, 44, palette.ink, width - 2 * margin - 220, serif)
      text(byline, margin, footer + 112, 25, palette.muted, width - 2 * margin - 220, serif)
      ctx.textAlign = 'right'
      text(date || 'OURS FILM', width - margin, footer + 58, 25, palette.stamp, 195)
    }
    return rendered
  } finally { ctx.restore() }
}

function slotStyles(layout: Layout) {
  const { cells, width, height } = formats[layout]
  return cells.map(frame => `left:${100 * frame.x / width}%;top:${100 * frame.y / height}%;width:${100 * frame.width / width}%;height:${100 * frame.height / height}%`)
}

interface PrintSession {
  full?: { key: string; filePath: string; failedCount: number }
  previous?: { group: number; selected: number[] }
  cancel: Set<() => void>
  paths: Map<string, Promise<string | undefined>>
  previewImages: Map<string, { pending: Promise<Image | undefined>; image?: Image }>
  thumbnailUrls: Record<string, string>
  retriedThumbnails: Set<string>
  renderedRevision?: number
  previewNode?: Promise<Canvas | undefined>
  previewStarted: boolean
  readySent: boolean
  closed: boolean
  revision: number
}
const sessions = new WeakMap<object, PrintSession>()
const attached = new WeakMap<object, () => void>()

function stage<T>(session: PrintSession, timeout: number, start: (finish: (result?: T) => void) => void) {
  return new Promise<T | undefined>(resolve => {
    if (session.closed) return resolve(undefined)
    const finish = (result?: T) => {
      if (!session.cancel.delete(cancel)) return
      clearTimeout(timer)
      resolve(result)
    }
    const cancel = () => finish()
    const timer = setTimeout(cancel, timeout)
    session.cancel.add(cancel)
    try { start(finish) } catch { finish() }
  })
}

function cloudID(photo: FilmPhoto) {
  if (photo.fileID?.startsWith('cloud://')) return photo.fileID
  return photo.url.startsWith('cloud://') ? photo.url : ''
}

async function localPhoto(session: PrintSession, photo: FilmPhoto, renew = false) {
  const source = photo.url
  const fileID = cloudID(photo)
  const info = (src: string) => stage<string>(session, 5000, finish => {
    wx.getImageInfo({ src, success: ({ path }) => {
      // Bundled assets come back as mini-program-root relative paths.
      finish(path && !/^(?:\/|[\w-]+:\/\/)/.test(path) ? `/${path}` : path)
    }, fail: () => finish() })
  })
  const remote = async (url: string) => (await info(url)) || stage<string>(session, 6500, finish => {
    wx.downloadFile({ url, success: result => finish(result.statusCode === 200 ? result.tempFilePath : undefined), fail: () => finish() })
  })
  const signed = () => stage<string>(session, 4000, finish => { void resolveCloudUrl(fileID).then(finish, () => finish()) })
  const firstUrl = /^https?:\/\//i.test(source) ? source : ''
  if (!renew) {
    if (!firstUrl && !source.startsWith('cloud://')) return info(source)
    const url = firstUrl ? (session.thumbnailUrls[fileID] || firstUrl) : await signed()
    if (url) {
      const path = await remote(url)
      if (path || !fileID || session.closed) return path
      invalidateCachedUrl(fileID)
      const fresh = await signed()
      if (fresh && fresh !== url) {
        const renewedPath = await remote(fresh)
        if (renewedPath) {
          session.thumbnailUrls[fileID] = fresh
          return renewedPath
        }
      }
    }
  } else if (fileID && !session.closed) {
    // A downloaded file can still fail decoding. Bypass its cached path and temporary link.
    invalidateCachedUrl(fileID)
    delete session.thumbnailUrls[fileID]
  }
  if (!fileID) return
  return stage<string>(session, 7000, finish => {
    if (!wx.cloud?.downloadFile) return finish()
    wx.cloud.downloadFile({ fileID, success: result => finish(result.tempFilePath), fail: () => finish() })
  })
}

async function imageAtPath(canvas: Canvas, session: PrintSession, path: string | undefined) {
  if (!path) return
  let photo: { onload: Image['onload'] | null; onerror: Image['onerror'] | null } | undefined
  const image = await stage<Image>(session, 3000, finish => {
    const candidate = canvas.createImage()
    photo = candidate
    candidate.onload = () => finish(candidate.width > 0 && candidate.height > 0 ? candidate : undefined)
    candidate.onerror = () => finish()
    candidate.src = path
  })
  if (photo) photo.onload = photo.onerror = null
  return image
}

function photoKey(photo: FilmPhoto) { return cloudID(photo) || photo.url }

async function decodePhoto(canvas: Canvas, session: PrintSession, photo: FilmPhoto) {
  const key = photoKey(photo)
  let pending = session.paths.get(key)
  if (!pending) {
    pending = localPhoto(session, photo)
    session.paths.set(key, pending)
  }
  const path = await pending
  let image = await imageAtPath(canvas, session, path)
  if (image || session.closed) return image
  if (path && cloudID(photo)) {
    let renewed = session.paths.get(key)
    if (!renewed || renewed === pending) {
      renewed = localPhoto(session, photo, true)
      session.paths.set(key, renewed)
    }
    pending = renewed
    image = await imageAtPath(canvas, session, await pending)
  }
  if (!image && session.paths.get(key) === pending) session.paths.delete(key)
  return image
}

function isCancelled(error: unknown) {
  return /\bcancel\b/i.test((error as { errMsg?: string } | undefined)?.errMsg || '')
}

async function albumPermission(session: PrintSession, error: unknown) {
  const message = (error as { errMsg?: string } | undefined)?.errMsg || (error instanceof Error ? error.message : '')
  if (/auth(?:orization)?\s+(?:deny|denied)|authorize.*fail|permission|scope\.writePhotosAlbum/i.test(message)) return true
  return stage<boolean>(session, 2500, finish => {
    if (!wx.getSetting) return finish(false)
    wx.getSetting({ success: ({ authSetting }) => finish(authSetting['scope.writePhotosAlbum'] === false), fail: () => finish(false) })
  })
}

function albumSettings(session: PrintSession) {
  return stage<boolean>(session, 120_000, finish => wx.showModal({
    title: '允许保存到相册', content: '开启相册权限后，这张胶片会继续保存。', confirmText: '去设置',
    fail: () => finish(false),
    success: result => {
      if (!result.confirm || session.closed) return finish(false)
      if (!wx.openSetting) return finish(false)
      try {
        wx.openSetting({ success: setting => finish(!!setting.authSetting['scope.writePhotosAlbum']), fail: () => finish(false) })
      } catch { finish(false) }
    },
  }))
}

Component({
  properties: {
    visible: Boolean,
    initialIndex: { type: Number, value: 0 },
    photos: { type: Array, value: [] as FilmPhoto[] },
    title: String,
    dateLabel: String,
    location: String,
    authorLine: String,
  },
  data: {
    opened: false, themeStyle: '', layouts, layout: 'duo' as Layout, layoutLabel: '', capacity: 2, stock: 'darkroom' as Stock,
    filmStocks, filmStock: 'original' as FilmStock, grain: false,
    activeSlot: -1, slots: slotStyles('duo'), trayIndex: 0, canUndo: false, filmError: '',
    candidates: [] as FilmPhoto[], selected: [] as number[], selectedCount: 0, group: 0,
    tray: [] as { index: number; url: string; label: string; order: number; mark: string }[],
    busy: false, previewing: false, loading: false, failedCount: 0, canvasError: false,
  },
  observers: {
    'visible, photos, initialIndex': function (visible: boolean) {
      if (!attached.has(this)) return
      if (visible) this.startPrint()
      else this.stopPrint()
    },
    'title, dateLabel, location, authorLine': function () {
      if (sessions.get(this)?.previewStarted) void this.paintPreview()
    },
  },
  lifetimes: {
    attached() {
      const sync = () => this.setData({ themeStyle: getThemeStyle() })
      attached.set(this, subscribeThemeChange(sync))
      sync()
      if (this.properties.visible) this.startPrint()
    },
    ready() { this.beginPreview() },
    detached() {
      attached.get(this)?.()
      attached.delete(this)
      this.stopPrint(false)
    },
  },
  methods: {
    startPrint() {
      this.stopPrint(false)
      const photos: FilmPhoto[] = Array.isArray(this.properties.photos) ? this.properties.photos : []
      const valid = photos.filter(photo => typeof photo?.url === 'string' && photo.url.trim())
      const initial = valid.indexOf(photos[this.properties.initialIndex])
      const bounded = valid.slice(0, photoLimit)
      if (initial >= photoLimit) bounded[photoLimit - 1] = valid[initial]
      const trayIndex = Math.max(0, Math.min(initial, photoLimit - 1))
      const candidates = bounded.map(photo => ({ ...photo, url: photo.url.trim(), fileID: typeof photo.fileID === 'string' ? photo.fileID.trim() : undefined }))
      const layout = defaultLayout(candidates.length)
      const { label, cells } = formats[layout]
      const capacity = cells.length
      const selected = candidates.map((_, index) => (trayIndex + index) % candidates.length).slice(0, capacity)
      const session: PrintSession = { closed: false, cancel: new Set(), paths: new Map(), previewImages: new Map(), thumbnailUrls: {},
        retriedThumbnails: new Set(), previewStarted: false, readySent: false, revision: 0 }
      sessions.set(this, session)
      this.setData({ opened: true, candidates, selected, selectedCount: selected.length, trayIndex, slots: slotStyles(layout), activeSlot: -1, canUndo: false, filmError: '', tray: this.makeTray(selected, candidates), layout, layoutLabel: label, capacity,
        stock: 'darkroom', filmStock: 'original', grain: false, group: 0, busy: false, previewing: false, loading: true, failedCount: 0, canvasError: false }, () => {
        if (!session.closed) this.beginPreview()
      })
      const cloudIds = [...new Set(candidates.map(photo => photo.url).filter(url => url.startsWith('cloud://')))]
      if (cloudIds.length) void resolveCloudUrls(cloudIds).then(urls => {
        if (session.closed) return
        session.thumbnailUrls = { ...urls, ...session.thumbnailUrls }
        this.setData({ tray: this.makeTray(this.data.selected) })
      }).catch(() => {})
    },
    beginPreview() {
      const session = sessions.get(this)
      if (!session || session.previewStarted) return
      session.previewStarted = true
      void this.paintPreview()
    },
    notifyReady(session: PrintSession) {
      if (session.closed || session.readySent) return
      session.readySent = true
      this.triggerEvent('ready')
    },
    stopPrint(update = true) {
      const session = sessions.get(this)
      if (session) {
        sessions.delete(this)
        session.closed = true
        session.full = undefined
        for (const cancel of session.cancel) cancel()
      }
      if (update && this.data.opened) this.setData({ opened: false, busy: false, previewing: false, loading: false })
    },
    onClose() {
      this.stopPrint()
      this.triggerEvent('close')
    },
    onLayout(event: WechatMiniprogram.BaseEvent) {
      const { layout } = event.currentTarget.dataset
      const format = layouts.find(option => option.key === layout)
      if (this.data.busy || !format || format.key === this.data.layout) return
      const { capacity, candidates, selected: previous } = this.data
      const selected = previous.filter(index => index >= 0).slice(0, format.count)
      if (format.count > capacity && selected.length === Math.min(capacity, candidates.length)) {
        for (let index = 0; index < candidates.length && selected.length < format.count; index++) {
          if (!selected.includes(index)) selected.push(index)
        }
      }
      const session = sessions.get(this)
      if (session) session.previous = undefined
      this.setData({ slots: slotStyles(format.key), activeSlot: -1, canUndo: false, trayIndex: selected[0] || 0, layout: format.key, layoutLabel: format.label, capacity: format.count, group: 0 })
      this.select(selected)
    },
    onStock(event: WechatMiniprogram.BaseEvent) {
      const { stock } = event.currentTarget.dataset
      if (this.data.busy || (stock !== 'darkroom' && stock !== 'warm') || stock === this.data.stock) return
      this.setData({ stock })
      void this.paintPreview()
    },
    onFilmStock(event: WechatMiniprogram.BaseEvent) {
      const option = filmStocks.find(({ key }) => key === event.currentTarget.dataset.filmStock)
      if (this.data.busy || !option || option.key === this.data.filmStock) return
      tapLight()
      this.setData({ filmStock: option.key })
      void this.paintPreview()
    },
    onToggleGrain() {
      if (this.data.busy) return
      tapLight()
      this.setData({ grain: !this.data.grain })
      void this.paintPreview()
    },
    makeTray(selected: number[], candidates?: FilmPhoto[]) {
      const session = sessions.get(this)
      return (candidates ?? this.data.candidates).map((photo, index) => {
        const order = selected.indexOf(index) + 1
        const local = session?.previewImages.get(photoKey(photo))?.image?.src
        const url = local || session?.thumbnailUrls[cloudID(photo)] || photo.url
        return { index, url, order, mark: orderMarks[order], label: photo.caption?.trim() || `照片 ${index + 1}` }
      })
    },
    async onThumbnailError(event: WechatMiniprogram.BaseEvent) {
      const { index, src } = event.currentTarget.dataset
      const session = sessions.get(this)
      const photo = this.data.candidates[Number(index)]
      if (!session || !photo || !src || this.data.tray[Number(index)]?.url !== src) return
      const fileID = cloudID(photo)
      if (!fileID || session.retriedThumbnails.has(fileID)) return
      session.retriedThumbnails.add(fileID)
      invalidateCachedUrl(fileID)
      const url = await stage<string>(session, 4000, finish => { void resolveCloudUrl(fileID).then(finish, () => finish()) })
      if (!session.closed && url && url !== src && this.data.tray[Number(index)]?.url === src) {
        session.thumbnailUrls[fileID] = url
        const entry = session.previewImages.get(photoKey(photo))
        if (entry?.image?.src === src) session.previewImages.delete(photoKey(photo))
        this.setData({ tray: this.makeTray(this.data.selected) })
      }
    },
    select(selected: number[]) {
      const selectedCount = selected.filter(index => index >= 0).length
      this.setData({ selected, selectedCount, tray: this.makeTray(selected) })
      void this.paintPreview()
    },
    onSlot(event: WechatMiniprogram.BaseEvent) {
      const slot = Number(event.currentTarget.dataset.slot)
      if (this.data.busy || !Number.isInteger(slot) || slot < 0 || slot >= this.data.capacity) return
      const activeSlot = slot === this.data.activeSlot ? -1 : slot
      this.setData({ activeSlot, trayIndex: this.data.selected[activeSlot] >= 0 ? this.data.selected[activeSlot] : this.data.trayIndex })
    },
    onSelectPhoto(event: WechatMiniprogram.BaseEvent) {
      const index = Number(event.currentTarget.dataset.index)
      const { selected, candidates, capacity, busy } = this.data
      if (busy || !Number.isInteger(index) || !candidates[index]) return
      const slot = this.data.activeSlot
      if (slot >= 0) {
        const next = selected.slice()
        const from = next.indexOf(index)
        while (next.length <= slot) next.push(-1)
        if (from >= 0) next[from] = next[slot]
        next[slot] = index
        this.setData({ activeSlot: -1 })
        this.select(next)
        return
      }
      if (selected.includes(index)) this.select(selected.filter(value => value !== index))
      else if (selected.includes(-1)) {
        const next = selected.slice()
        next[next.indexOf(-1)] = index
        this.select(next)
      } else if (selected.length < capacity) this.select([...selected, index])
      else wx.showToast({ title: '先取消一张，再选新照片', icon: 'none' })
    },
    onMovePhoto(event: WechatMiniprogram.BaseEvent) {
      if (this.data.busy) return
      const selected = this.data.selected.slice()
      const position = selected.indexOf(Number(event.currentTarget.dataset.index))
      if (position < 1) return
      const earlier = selected[position - 1]
      selected[position - 1] = selected[position]
      selected[position] = earlier
      this.select(selected)
    },
    onNextGroup() {
      const { busy, group, candidates, capacity } = this.data
      if (busy || candidates.length <= capacity) return
      const groups = Math.ceil(candidates.length / capacity)
      let next = (group + 1) % groups
      if (this.data.selected[0] === next * capacity) next = (next + 1) % groups
      const start = next * capacity
      const session = sessions.get(this)
      if (!session) return
      session.previous = { group, selected: this.data.selected.slice() }
      this.setData({ group: next, trayIndex: start, activeSlot: -1, canUndo: true })
      this.select(Array.from({ length: capacity }, (_, index) => (start + index) % candidates.length))
    },
    onUndoGroup() {
      const session = sessions.get(this)
      if (!session?.previous || this.data.busy) return
      const { group, selected } = session.previous
      session.previous = undefined
      this.setData({ group, trayIndex: selected.find(i => i >= 0) ?? 0, canUndo: false, activeSlot: -1 })
      this.select(selected)
    },
    selectedPhotos() { return this.data.selected.filter(index => index >= 0).map(index => this.data.candidates[index]) },
    inscription(photos: FilmPhoto[]): Inscription {
      const { title, dateLabel, location, authorLine } = this.properties
      return { title, dateLabel: dateLabel.trim() || photos.find(photo => photo.date?.trim())?.date || '', location, authorLine }
    },
    async queryCanvas(session: PrintSession, id: string) {
      for (let attempt = 0; attempt < 3 && !session.closed; attempt++) {
        const canvas = await stage<Canvas>(session, 500, finish => wx.nextTick(() => {
          if (session.closed) return finish()
          this.createSelectorQuery().select(id).node(result => finish(result?.node as Canvas | undefined)).exec()
        }))
        if (canvas?.getContext) return canvas
        if (attempt < 2) await stage<void>(session, 80, finish => { setTimeout(finish, 40) })
      }
    },
    async paintPreview() {
      const session = sessions.get(this)
      if (!session) return
      session.full = undefined
      if (this.data.filmError) this.setData({ filmError: '' })
      const revision = ++session.revision
      const current = () => !session.closed && session.revision === revision
      const { layout, stock, filmStock, grain } = this.data
      const photos = this.selectedPhotos()
      const art = this.inscription(photos)
      if (photos.some(photo => !session.previewImages.get(photoKey(photo))?.image)) {
        this.setData({ loading: true, failedCount: 0 })
      }
      try {
        const canvas = await (session.previewNode ??= this.queryCanvas(session, '#film-preview'))
        if (!current()) return
        if (!canvas) throw new Error('无法加载预览画布')
        const keys = photos.map(photoKey)
        for (const key of session.previewImages.keys()) {
          if (!keys.includes(key)) session.previewImages.delete(key)
        }
        const images = keys.map(key => session.previewImages.get(key)?.image)
        let rendered = drawFilm(canvas, layout, stock, images, this.data.selected, art, { filmStock, grain }, true)
        this.notifyReady(session)
        await Promise.all(photos.map(async (photo, index) => {
          if (images[index]) return
          const key = keys[index]
          let entry = session.previewImages.get(key)
          if (!entry) {
            entry = { pending: decodePhoto(canvas, session, photo) }
            session.previewImages.set(key, entry)
          }
          images[index] = entry.image = await entry.pending
          if (current() && images[index]) rendered = drawFilm(canvas, layout, stock, images, this.data.selected, art, { filmStock, grain }, true)
        }))
        if (current()) {
          session.renderedRevision = revision
          this.setData({ failedCount: photos.length - rendered, tray: this.makeTray(this.data.selected) })
        }
      } catch (error) {
        if (current()) {
          if (error instanceof Error && error.message === unsupportedSilver) {
            session.revision++
            this.setData({ filmError: unsupportedSilver, loading: false })
          } else this.setData({ canvasError: true })
          // The component is mounted and can now offer its own canvas recovery.
          this.notifyReady(session)
        }
      } finally {
        if (current()) this.setData({ loading: false })
      }
    },
    onRetryCanvas() {
      const session = sessions.get(this)
      if (!session || this.data.busy || this.data.loading) return
      session.previewNode = undefined
      session.previewImages.clear()
      this.setData({ canvasError: false, loading: true }, () => { if (!session.closed) void this.paintPreview() })
    },
    onRetryPhotos() {
      const session = sessions.get(this)
      if (!session || this.data.busy || this.data.loading) return
      for (const photo of this.selectedPhotos()) {
        const key = photoKey(photo)
        session.paths.delete(key)
        session.previewImages.delete(key)
      }
      void this.paintPreview()
    },
    async onPreviewLarge() {
      const session = sessions.get(this)
      const { busy, previewing, loading, canvasError } = this.data
      if (!session || busy || previewing || loading || canvasError || session.renderedRevision !== session.revision) return
      const revision = session.revision
      const current = () => !session.closed && session.revision === revision
      this.setData({ previewing: true })
      try {
        const result = await this.fullPrint(session)
        if (!result || !current()) return
        const { filePath } = result
        this.triggerEvent('previewstart')
        try {
          await new Promise<void>((resolve, reject) => wx.previewImage({
            current: filePath, urls: [filePath], success: () => resolve(), fail: reject,
          }))
        } catch (error) {
          if (!session.closed) this.triggerEvent('previewcancel')
          throw error
        }
      } catch (error) {
        if (current() && !isCancelled(error)) wx.showToast({ title: error instanceof Error && error.message === unsupportedSilver ? unsupportedSilver : '暂时无法预览，请重试', icon: 'none' })
      } finally {
        if (!session.closed) this.setData({ previewing: false })
      }
    },
    async exportPng(session: PrintSession, canvas: Canvas) {
      const filePath = await stage<string>(session, 10_000, finish => wx.canvasToTempFilePath({
        canvas, x: 0, y: 0, width: canvas.width, height: canvas.height,
        destWidth: canvas.width, destHeight: canvas.height, fileType: 'png',
        success: result => finish(result.tempFilePath), fail: () => finish(''),
      }, this))
      if (!filePath) throw new Error(filePath === undefined ? '生成胶片超时，请重试' : '生成胶片失败，请重试')
      return filePath
    },
    async fullPrint(session: PrintSession) {
      const revision = session.revision
      const current = () => !session.closed && revision === session.revision
      const photos = this.selectedPhotos()
      const { layout, stock, filmStock, grain } = this.data
      const art = this.inscription(photos)
      const key = JSON.stringify([layout, stock, filmStock, grain, this.data.selected, photos.map(photoKey), art])
      if (session.full?.key === key) return session.full
      const canvas = await this.queryCanvas(session, '#film-print')
      if (!current()) return
      if (!canvas) throw new Error('冲印画布暂不可用，请重试')
      const images = await Promise.all(photos.map(photo => decodePhoto(canvas, session, photo)))
      if (!current()) return
      let rendered: number
      try {
        rendered = drawFilm(canvas, layout, stock, images, this.data.selected, art, { filmStock, grain })
      } catch (error) {
        if (current() && error instanceof Error && error.message === unsupportedSilver) {
          this.setData({ filmError: unsupportedSilver })
        }
        throw error
      }
      const failedCount = photos.length - rendered
      this.setData({ failedCount })
      if (rendered < 2) {
        wx.showToast({ title: '至少需要两张照片加载成功', icon: 'none' })
        return
      }
      const filePath = await this.exportPng(session, canvas)
      if (!current()) return
      return session.full = { key, filePath, failedCount }
    },
    async onSave() {
      const session = sessions.get(this)
      if (!session || this.data.busy || this.data.previewing || this.data.selectedCount < 2) return
      if (this.data.filmError) return wx.showToast({ title: this.data.filmError, icon: 'none' })
      this.beginPreview()
      this.setData({ busy: true })
      try {
        const resultFile = await this.fullPrint(session)
        if (!resultFile || session.closed) return
        const { filePath, failedCount } = resultFile
        const save = () => stage<{ ok: true } | { ok: false; error: unknown }>(session, 12_000, finish => {
          wx.saveImageToPhotosAlbum({ filePath, success: () => finish({ ok: true }), fail: error => finish({ ok: false, error }) })
        })
        let result = await save()
        if (session.closed) return
        if (result?.ok === false && isCancelled(result.error)) return
        if (result?.ok === false && await albumPermission(session, result.error)) {
          if (!(await albumSettings(session)) || session.closed) return
          result = await save()
        }
        if (result?.ok === false && isCancelled(result.error)) return
        if (!result?.ok) throw new Error(result ? '保存失败，请重试' : '保存到相册超时，请重试')
        if (!session.closed) {
          tapLight()
          wx.showToast({ title: failedCount ? `已保存，${failedCount} 张未冲印` : '已冲印并存入相册', icon: 'none' })
        }
      } catch (error) {
        session.full = undefined
        if (!session.closed) wx.showToast({ title: error instanceof Error ? error.message : '保存失败，请重试', icon: 'none' })
      } finally {
        if (!session.closed) this.setData({ busy: false })
      }
    },
  },
})
