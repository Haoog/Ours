import { getThemeColor, getThemeId, getThemeStyle, subscribeThemeChange } from '../../services/theme'
import { todayKey } from '../../services/date'
import { invalidateCachedUrl, resolveCloudUrl } from '../../utils/cloud-url-cache'
import { truncateText } from '../../utils/truncate-text'
import { lightHaptic } from '../../utils/haptics'

type Canvas = WechatMiniprogram.Canvas
type Context = WechatMiniprogram.CanvasRenderingContext.CanvasRenderingContext2D
type Photo = WechatMiniprogram.Image

const width = 375
const height = 530
const scale = 2
const serif = '"Songti SC", STSong, "Noto Serif CJK SC", serif'
const sans = '-apple-system, BlinkMacSystemFont, sans-serif'
const urlTimeout = 4000
const imageInfoTimeout = 5000
const cloudDownloadTimeout = 7000
const photoDecodeTimeout = 2500

function clean(value: string): string {
  return String(value ?? '').trim()
}

type Layout = 'classic' | 'editorial'

interface PassportCity {
  name: string
  count: number
  firstDate?: string
}

function visitMonth(date: string): string {
  const match = /\b(\d{4})\s*(?:[.\/-]|年)\s*(0?[1-9]|1[0-2])(?!\d)/.exec(date)
  return match ? `${match[1]}.${match[2].padStart(2, '0')}` : ''
}

function artwork(mode: string, caption: string, date: string, location: string, author: string,
  days: number, start: string, you: string, them: string, monthLabel: string, summaryLine: string,
  metaLine: string, title: string, mediaHint = '', extras: {
    moodLabel?: string; passportCities?: PassportCity[]; passportSummary?: string
  } = {}) {
  const names = [clean(you) || '我', clean(them) || 'TA']
  const count = String(Number.isFinite(days) ? Math.max(0, Math.floor(days)) : 0)
  const couple = mode === 'couple'
  const cardDate = clean(date) || (couple ? todayKey() : '')
  const stampDate = visitMonth(cardDate)
  const recap = mode === 'recap'
  const passport = mode === 'passport'
  const heading = passport ? '旅行护照' : recap ? clean(title) || '月回顾' : couple ? '两个人的纪念卡' : '回忆明信片'
  const cities = passport ? (extras.passportCities ?? []).filter(city => clean(city?.name)).map(city => ({
    name: clean(city.name),
    count: Number.isFinite(city.count) ? Math.max(0, Math.floor(city.count)) : 0,
    firstVisit: visitMonth(clean(city.firstDate ?? '')),
  })) : []
  const visibleCities = cities.slice(0, 9)
  const overflowLabel = cities.length > 9 ? `+ 其余 ${cities.length - 9} 座城市印记` : ''
  const passportSummary = clean(extras.passportSummary ?? '') ||
    `走过 ${cities.length} 座城 · ${cities.reduce((total, city) => total + city.count, 0)} 篇足迹`
  const mood = couple || passport ? '' : clean(extras.moodLabel ?? '').replace(/\s+/g, ' ')
  const monthTitle = clean(monthLabel) || clean(date) || '我们的这一月'
  const namesLabel = names.join(' 与 ')
  return {
    couple,
    recap,
    passport,
    cities: visibleCities,
    overflowLabel,
    passportSummary,
    mood,
    heading,
    monthTitle,
    summary: clean(summaryLine),
    meta: clean(metaLine),
    caption: clean(caption),
    mediaHint: clean(mediaHint),
    count,
    initials: names.map(name => truncateText(name, 1)),
    namesLabel,
    since: clean(start) ? `始于 ${clean(start)}` : '',
    date: couple ? `纪念于 ${cardDate.replace(/-/g, '.')}` : [cardDate, clean(location)].filter(Boolean).join(' · '),
    author: clean(author),
    stamp: stampDate ? `OURS · ${stampDate}` : 'OURS',
    description: (passport ? [heading, passportSummary, ...visibleCities.map(city => city.name), overflowLabel, namesLabel]
      : couple ? [heading, namesLabel, `在一起的第 ${count} 天`]
      : recap ? [heading, monthTitle, summaryLine, metaLine, caption, mood]
      : [heading, mediaHint, caption || date, mood]).filter(Boolean).join('，'),
  }
}

type Artwork = ReturnType<typeof artwork>

function roundedPath(ctx: Context, x: number, y: number, w: number, h: number, r: number) {
  ctx.beginPath()
  ctx.moveTo(x + r, y)
  ctx.arcTo(x + w, y, x + w, y + h, r)
  ctx.arcTo(x + w, y + h, x, y + h, r)
  ctx.arcTo(x, y + h, x, y, r)
  ctx.arcTo(x, y, x + w, y, r)
  ctx.closePath()
}

function drawPhoto(ctx: Context, photo: Photo, x: number, y: number, w: number, h: number, r: number) {
  const ratio = Math.max(w / photo.width, h / photo.height)
  const drawWidth = photo.width * ratio
  const drawHeight = photo.height * ratio
  ctx.save()
  roundedPath(ctx, x, y, w, h, r)
  ctx.clip()
  ctx.drawImage(photo, x + (w - drawWidth) / 2, y + (h - drawHeight) / 2, drawWidth, drawHeight)
  ctx.restore()
}

function* graphemes(text: string) {
  for (let offset = 0; offset < text.length;) {
    const cluster = truncateText(text.slice(offset), 1)
    yield cluster
    offset += cluster.length
  }
}

const noLineStart = /^[。，！？、；：”’」』》】）…·,.!?;:\])]+$/

// Canvas has no CSS line clamp. Measure each line, including Chinese text and explicit newlines.
function wrap(ctx: Context, text: string, maxWidth: number, maxLines: number): string[] {
  const lines: string[] = []
  let line = ''
  for (const character of graphemes(text.replace(/\r\n?/g, '\n').trimEnd())) {
    const overflows = line !== '' && ctx.measureText(line + character).width > maxWidth
    if (overflows && noLineStart.test(character)) {
      const clusters = [...graphemes(line)]
      const tail = clusters.pop() ?? ''
      const prefix = clusters.join('').trimEnd()
      if (lines.length + 1 < maxLines && prefix && !/^[\p{P}\s]/u.test(tail) &&
          ctx.measureText(tail + character).width <= maxWidth) {
        lines.push(prefix)
        line = tail + character
        continue
      } else if (ctx.measureText(line).width <= maxWidth) {
        line = line.trimEnd() + character
        continue
      }
    }
    if (character === '\n' || overflows) {
      lines.push(line.trimEnd())
      line = character.trimStart()
      if (lines.length === maxLines) {
        const last = [...graphemes(lines[maxLines - 1])]
        while (last.length && ctx.measureText(`${last.join('')}…`).width > maxWidth) last.pop()
        lines[maxLines - 1] = `${last.join('')}…`
        return lines
      }
    } else {
      line += character
    }
  }
  lines.push(line)
  return lines
}

function drawCard(ctx: Context, art: Artwork, preview: PostcardPreview, layout: Layout) {
  const themeId = getThemeId()
  const color = (name: string) => getThemeColor(`--c-${name}`, themeId)
  const [cover, ...avatars] = preview.photos
  const hasPhotoFrame = !!cover || preview.photoPending
  const editorial = !art.passport && layout === 'editorial'
  const ruleAlpha = themeId === 'darkroom' ? 0.24 : 0.18
  const footerRule = 460.5
  ctx.setTransform(scale, 0, 0, scale, 0, 0)
  ctx.fillStyle = color('surface')
  ctx.fillRect(0, 0, width, height)
  if (!editorial) {
    ctx.save()
    ctx.strokeStyle = color('muted')
    ctx.lineWidth = 0.75
    ctx.globalAlpha = ruleAlpha
    ctx.strokeRect(10.5, 10.5, 354, 509)
    ctx.restore()
  }
  ctx.textBaseline = 'middle'
  ctx.textAlign = 'center'

  function measure(value: string, size: number, maxWidth: number, maxLines: number) {
    ctx.font = size + 'px ' + serif
    return wrap(ctx, value, maxWidth, maxLines)
  }

  function print(lines: string[], y: number, size: number, ink: string, x = width / 2) {
    ctx.font = size + 'px ' + serif
    ctx.fillStyle = color(ink)
    lines.forEach((line, index) => {
      ctx.fillText(line, x, y + (index + 0.5) * size * 1.4)
    })
    return lines.length
  }

  function text(value: string, y: number, size: number, ink: string, lines = 1, maxWidth = 315, x = width / 2) {
    return print(measure(value, size, maxWidth, lines), y, size, ink, x)
  }

  function photoFrame(x: number, y: number, w: number, h: number, radius: number) {
    if (cover) {
      drawPhoto(ctx, cover, x, y, w, h, radius)
      return
    }
    ctx.fillStyle = color('surface-soft')
    roundedPath(ctx, x, y, w, h, radius)
    ctx.fill()
    text('正在冲洗相纸…', y + h / 2 - 9.8, 14, 'muted', 1, w)
  }

  function rule(left: number, right: number, y: number) {
    ctx.save()
    ctx.strokeStyle = color('muted')
    ctx.lineWidth = 0.75
    ctx.globalAlpha = ruleAlpha
    ctx.beginPath()
    ctx.moveTo(left, y)
    ctx.lineTo(right, y)
    ctx.stroke()
    ctx.restore()
  }

  if (art.passport) {
    const edge = 31
    text('OURS · TRAVEL PASSPORT', 33, 12, 'accent-deep')
    text('旅行护照', 53, 23, 'text')
    rule(edge, width - edge, 91)
    rule(edge, width - edge, 95)

    art.cities.forEach((city, index) => {
      const col = index % 3
      const row = Math.floor(index / 3)
      const shape = (col + row) % 3
      ctx.save()
      ctx.translate(width / 2 + (col - 1) * 104, 151 + row * 100)
      ctx.rotate((index % 2 ? 3 : -3) * Math.PI / 180)

      function stampPath(inset: number) {
        const radius = 43 - inset
        if (shape === 2) {
          roundedPath(ctx, -radius, -radius, radius * 2, radius * 2, 5)
        } else {
          ctx.beginPath()
          ctx.ellipse(0, 0, shape === 1 ? radius + 3 : radius, shape === 1 ? radius - 6 : radius, 0, 0, Math.PI * 2)
        }
      }

      stampPath(0)
      ctx.fillStyle = color('accent')
      ctx.globalAlpha = themeId === 'darkroom' ? 0.13 : 0.075
      ctx.fill()
      ctx.strokeStyle = color('accent')
      ctx.lineWidth = 1.15
      ctx.globalAlpha = 0.78
      ctx.stroke()
      stampPath(3.5)
      ctx.lineWidth = 0.55
      ctx.globalAlpha = 0.43
      ctx.stroke()
      ctx.globalAlpha = 1
      text(city.name, -21, 15, 'accent-deep', 1, 66, 0)
      text(city.firstVisit || '—', -1, 9, 'muted', 1, 66, 0)
      text(`${city.count} 篇故事`, 12, 9, 'text', 1, 58, 0)
      ctx.restore()
    })
    if (!art.cities.length) text('旅程从第一枚印章开始', 233, 17, 'muted')
    if (art.overflowLabel) text(art.overflowLabel, 399, 10, 'muted')
    rule(edge, width - edge, 416)
    rule(edge, width - edge, 420)
    text(art.passportSummary, 436, 15, 'accent-deep', 1, width - edge * 2)
    text(art.namesLabel, 471, 17, 'text', 1, width - edge * 2)
    return
  }

  const margin = editorial ? 42 : 24
  const innerWidth = width - 2 * margin
  if (editorial) {
    rule(margin, width - margin, 30)
    rule(margin, width - margin, 61)
  }
  text(art.heading, 36, editorial ? 12 : 14, 'accent-deep', 1, innerWidth)
  if (art.couple) {
    const diameter = editorial ? 58 : 72
    const avatarTop = editorial ? 132 : 123
    art.initials.forEach((initial, index) => {
      const photo = avatars[index]
      const x = (width - 2 * diameter - 21) / 2 + index * (diameter + 21)
      if (photo) {
        drawPhoto(ctx, photo, x, avatarTop, diameter, diameter, diameter / 2)
      } else {
        ctx.fillStyle = color('surface-soft')
        roundedPath(ctx, x, avatarTop, diameter, diameter, diameter / 2)
        ctx.fill()
        text(initial, avatarTop + diameter / 2 - 18.2, 26, 'accent-deep', 1, diameter, x + diameter / 2)
      }
      ctx.save()
      ctx.beginPath()
      ctx.arc(x + diameter / 2, avatarTop + diameter / 2, diameter / 2 + 2.5, 0, 2 * Math.PI)
      ctx.strokeStyle = color(index === 0 ? 'you' : 'them')
      ctx.lineWidth = 1
      ctx.globalAlpha = 0.28
      ctx.stroke()
      ctx.restore()
    })
    ctx.fillStyle = color('accent-deep')
    ctx.globalAlpha = 0.45
    ctx.font = `10px ${sans}`
    ctx.fillText('♡', width / 2, avatarTop + diameter / 2)
    ctx.globalAlpha = 1
    text(art.count, editorial ? 206 : 213, editorial ? 72 : 64, 'text')
    text('在一起的日子', 309, 14, 'accent-deep')
    ctx.font = `10px ${sans}`
    ctx.fillStyle = color('muted')
    const letters = [...'TOGETHER']
    const tracking = 2
    const widths = letters.map(letter => ctx.measureText(letter).width)
    let left = (width - widths.reduce((sum, w) => sum + w, 0) - tracking * (letters.length - 1)) / 2
    for (const [index, letter] of letters.entries()) {
      ctx.fillText(letter, left + widths[index] / 2, 339)
      left += widths[index] + tracking
    }
    const namesLines = text(art.namesLabel, 361, 22, 'text', 2, innerWidth)
    text(art.since, 372 + namesLines * 30.8, 13, 'muted', 1, innerWidth)
  } else if (art.recap) {
    const monthTop = hasPhotoFrame ? 74 : editorial ? 158 : 147
    const titleSize = editorial ? 29 : 27
    const titleLines = text(art.monthTitle, monthTop, titleSize, 'text', 2, innerWidth)
    const photoTop = monthTop + titleLines * titleSize * 1.4 + 14
    const photoHeight = editorial ? 168 : 182
    if (hasPhotoFrame) photoFrame(margin, photoTop, innerWidth, photoHeight, editorial ? 2 : 7)
    const summaryTop = hasPhotoFrame ? photoTop + photoHeight + 18 : photoTop + 9
    let summary = art.summary ? measure(art.summary, 15, innerWidth, 2) : []
    let meta = art.meta ? measure(art.meta, 12, innerWidth, 2) : []
    const caption = art.caption ? measure(art.caption, 13, innerWidth, hasPhotoFrame ? 2 : 3) : []
    const metaTop = () => summaryTop + summary.length * 21 + (summary.length ? 7 : 0)
    const captionTop = () => metaTop() + meta.length * 16.8 + (caption.length ? 6 : 0)
    const exceedsTextArea = () => captionTop() + caption.length * 18.2 >= 452
    // Preserve two caption lines when a long heading leaves less space for the supporting copy.
    if (hasPhotoFrame && exceedsTextArea() && meta.length > 1) meta = measure(art.meta, 12, innerWidth, 1)
    if (hasPhotoFrame && exceedsTextArea() && summary.length > 1) summary = measure(art.summary, 15, innerWidth, 1)
    print(summary, summaryTop, 15, 'text')
    print(meta, metaTop(), 12, 'muted')
    print(caption, captionTop(), 13, 'accent-deep')
  } else if (hasPhotoFrame) {
    const photoHeight = editorial ? (art.caption ? 222 : 336) : (art.caption ? 263 : 360)
    const photoTop = editorial ? 92 : 77
    photoFrame(margin, photoTop, innerWidth, photoHeight, editorial ? 2 : 9)
    if (art.caption) {
      const size = editorial ? 22 : 20
      const caption = measure(art.caption, size, innerWidth, 3)
      const top = caption.length <= 2
        ? (photoTop + photoHeight + footerRule - caption.length * size * 1.4) / 2
        : editorial ? 346 : 359
      print(caption, top, size, 'text')
    }
  } else {
    const boxTop = editorial ? 92 : 123
    const boxHeight = editorial ? 340 : 263
    if (!editorial) {
      ctx.fillStyle = color('surface-soft')
      roundedPath(ctx, margin, boxTop, innerWidth, boxHeight, 9)
      ctx.fill()
    }
    const captionSize = 24
    const fallback = art.mediaHint ? '这一刻的声音，留在纸上' : '把这一刻留在纸上'
    const captionLines = measure(art.caption || fallback, captionSize, innerWidth - 42, 5)
    const waveHeight = 22
    const hintOffset = waveHeight + 3
    const hintSize = 13
    const dashSize = 20
    const markHeight = art.mediaHint ? hintOffset + hintSize * 1.4 : dashSize * 1.4
    const captionOffset = markHeight + 12
    const blockHeight = captionOffset + captionLines.length * captionSize * 1.4
    const opticalLift = 6
    const markTop = boxTop + (boxHeight - blockHeight) / 2 - opticalLift
    if (art.mediaHint) {
      ctx.fillStyle = color('accent-deep')
      ctx.globalAlpha = 0.78
      const bars = [6, 11, 16, waveHeight, 16, 11, 6]
      bars.forEach((barHeight, index) => {
        roundedPath(ctx, width / 2 + (index - 3) * 6 - 1, markTop + (waveHeight - barHeight) / 2, 2, barHeight, 1)
        ctx.fill()
      })
      ctx.globalAlpha = 1
      text(art.mediaHint, markTop + hintOffset, hintSize, 'accent-deep', 1, innerWidth)
    } else {
      text('—', markTop, dashSize, 'accent-deep')
    }
    print(captionLines, markTop + captionOffset, captionSize, 'text')
  }

  rule(margin, width - margin, footerRule)
  const stampRight = width - margin
  const stampWidth = 108
  const stampLeft = stampRight - stampWidth
  const footerWidth = stampLeft - margin - (editorial ? 8 : 12)
  ctx.textAlign = 'left'
  const dateTop = art.author ? 474 : 482.6
  if (art.mood) {
    const mood = measure(art.mood, 12, art.date ? footerWidth * 0.45 : footerWidth, 1)[0]
    const suffix = art.date ? ` · ${mood}` : mood
    const date = art.date ? measure(art.date, 12, footerWidth - ctx.measureText(suffix).width, 1)[0] : ''
    print([date + suffix], dateTop, 12, 'muted', margin)
  } else {
    text(art.date, dateTop, 12, 'muted', 1, footerWidth, margin)
  }
  text(art.author, 492, 12, 'muted', 1, footerWidth, margin)
  ctx.save()
  ctx.strokeStyle = color('accent')
  ctx.lineWidth = 0.5
  ctx.globalAlpha = 0.78
  roundedPath(ctx, stampLeft, 477, stampWidth, 28, 3)
  ctx.stroke()
  roundedPath(ctx, stampLeft + 2.5, 479.5, stampWidth - 5, 23, 2)
  ctx.stroke()
  ctx.restore()
  ctx.textAlign = 'center'
  text(art.stamp, editorial ? 484 : 483.3, editorial ? 10 : 11, 'accent-deep', 1, stampWidth - 15, stampRight - stampWidth / 2)
}

async function loadCardPhoto(canvas: Canvas, source: string, preview: PostcardPreview): Promise<Photo | undefined> {
  if (!source) return
  function runStage<T>(timeout: number, start: (finish: (value?: T) => void) => void, cleanup?: () => void): Promise<T | undefined> {
    if (preview.aborted) return Promise.resolve(undefined)
    const deadline = Date.now() + timeout
    return new Promise(resolve => {
      let settled = false
      const finish = (value?: T) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        preview.cancelMedia.delete(cancel)
        cleanup?.()
        resolve(!preview.aborted && Date.now() < deadline ? value : undefined)
      }
      const cancel = () => finish()
      const timer = setTimeout(cancel, timeout)
      preview.cancelMedia.add(cancel)
      try { start(finish) } catch { finish() }
    })
  }

  const loadPhoto = (path: string) => {
    let photo: { onload: Photo['onload'] | null; onerror: Photo['onerror'] | null } | undefined
    return runStage<Photo>(photoDecodeTimeout, finish => {
      const image = canvas.createImage()
      photo = image
      image.onload = () => finish(image.width > 0 && image.height > 0 ? image : undefined)
      image.onerror = () => finish()
      image.src = path
    }, () => {
      if (photo) photo.onload = photo.onerror = null
    })
  }
  const loadSource = async (src: string) => {
    const path = await runStage<string>(imageInfoTimeout, finish => {
      wx.getImageInfo({ src, success: result => finish(result.path), fail: () => finish() })
    })
    if (path) return loadPhoto(path)
  }

  if (!source.startsWith('cloud://')) return loadSource(source)
  const resolveUrl = () => runStage<string>(urlTimeout, finish => {
    void resolveCloudUrl(source).then(finish, () => finish())
  })
  const url = await resolveUrl()
  if (url) {
    const photo = await loadSource(url)
    if (photo || preview.aborted) return photo

    invalidateCachedUrl(source)
    const renewed = await resolveUrl()
    if (renewed && renewed !== url) {
      const renewedPhoto = await loadSource(renewed)
      if (renewedPhoto) return renewedPhoto
    }
  }

  const path = await runStage<string>(cloudDownloadTimeout, finish => {
    if (!wx.cloud?.downloadFile) return finish()
    wx.cloud.downloadFile({
      fileID: source,
      success: result => finish(result.tempFilePath),
      fail: () => finish(),
    })
  })
  if (path) return loadPhoto(path)
}

function openAlbumSettings(stillOpen: () => boolean, previewStart: () => void, previewCancel: () => void): void {
  wx.showModal?.({
    title: '允许保存到相册',
    content: '请在小程序设置中开启相册权限，然后再次保存。',
    confirmText: '去设置',
    success: result => {
      if (!result.confirm || !stillOpen() || !wx.openSetting) return
      previewStart()
      try { wx.openSetting({ fail: previewCancel }) } catch { previewCancel() }
    },
  })
}

const themeSubscriptions = new WeakMap<object, () => void>()
const exportsInProgress = new WeakMap<object, object>()
interface PostcardPreview {
  canvas?: Canvas
  photos: (Photo | undefined)[]
  photoPending: boolean
  photoFailed: boolean
  ready: Promise<void>
  aborted: boolean
  cancelMedia: Set<() => void>
}

const previews = new WeakMap<object, PostcardPreview>()

function cancelPreview(owner: object) {
  const preview = previews.get(owner)
  if (!preview) return
  previews.delete(owner)
  preview.aborted = true
  for (const cancel of preview.cancelMedia) cancel()
}

Component({
  properties: {
    visible: Boolean,
    mode: { type: String, value: 'moment' },
    title: { type: String, value: '存为相纸明信片' },
    imageUrl: String,
    caption: String,
    mediaHint: { type: String, value: '' },
    dateLabel: String,
    location: String,
    moodLabel: String,
    passportCities: { type: Array, value: [] as PassportCity[] },
    passportSummary: String,
    author: String,
    days: Number,
    startDate: String,
    youName: String,
    themName: String,
    youAvatar: String,
    themAvatar: String,
    monthLabel: String,
    summaryLine: String,
    metaLine: String,
  },
  data: {
    art: artwork('moment', '', '', '', '', 0, '', '', '', '', '', '', ''),
    themeStyle: '',
    darkroom: false,
    layout: 'classic' as Layout,
    busy: '',
    photoFailed: false,
  },
  observers: {
    'mode, caption, mediaHint, dateLabel, location, moodLabel, author, days, startDate, youName, themName, monthLabel, summaryLine, metaLine, title, passportCities, passportSummary': function () {
      this.updateArt()
      this.paintPreview()
    },
    'visible, mode, imageUrl, youAvatar, themAvatar': function (visible: boolean) {
      if (visible) {
        this.refreshPreview()
      } else {
        cancelPreview(this)
        exportsInProgress.delete(this)
        this.setData({ busy: '', layout: 'classic', photoFailed: false })
      }
    },
  },
  lifetimes: {
    attached() {
      const sync = () => {
        const themeId = getThemeId()
        this.setData({ themeStyle: getThemeStyle(themeId), darkroom: themeId === 'darkroom' })
        this.paintPreview()
      }
      themeSubscriptions.set(this, subscribeThemeChange(sync))
      sync()
      if (this.properties.visible && !previews.has(this)) this.refreshPreview()
    },
    ready() {
      if (this.data.visible && !previews.has(this) && !exportsInProgress.has(this)) this.refreshPreview()
    },
    detached() {
      themeSubscriptions.get(this)?.()
      themeSubscriptions.delete(this)
      exportsInProgress.delete(this)
      cancelPreview(this)
    },
  },
  methods: {
    updateArt() {
      const { mode, caption, dateLabel, location, author, days, startDate, youName, themName,
        monthLabel, summaryLine, metaLine, title, mediaHint, moodLabel, passportCities, passportSummary } = this.properties
      this.setData({ art: artwork(mode, caption, dateLabel, location, author, days, startDate, youName, themName,
        monthLabel, summaryLine, metaLine, title, mediaHint, { moodLabel, passportCities, passportSummary }) })
    },
    refreshPreview() {
      if (!previews.has(this) && this.properties.mode === 'couple' && !clean(this.properties.dateLabel)) this.updateArt()
      cancelPreview(this)
      const { imageUrl, youAvatar, themAvatar, mode } = this.properties
      const inputs = mode === 'passport' ? [] : mode === 'couple' ? ['', clean(youAvatar), clean(themAvatar)] : [clean(imageUrl)]
      const preview: PostcardPreview = {
        photos: [], photoPending: !!inputs[0], photoFailed: false,
        ready: Promise.resolve(), aborted: false, cancelMedia: new Set(),
      }
      previews.set(this, preview)
      if (this.data.photoFailed) this.setData({ photoFailed: false })
      preview.ready = (async () => {
        await new Promise<void>(resolve => wx.nextTick(resolve))
        if (previews.get(this) !== preview) return
        const canvas = await this.queryCanvas(preview)
        if (!canvas?.getContext || previews.get(this) !== preview) return
        canvas.width = width * scale
        canvas.height = height * scale
        preview.canvas = canvas
        this.paintPreview()
        await Promise.all(inputs.map(async (input, index) => {
          if (!input) return
          const photo = await loadCardPhoto(canvas, input, preview)
          if (preview.aborted) return
          if (index === 0) preview.photoPending = false
          if (!photo && !preview.photoFailed) {
            preview.photoFailed = true
            this.setData({ photoFailed: true })
          }
          preview.photos[index] = photo
          this.paintPreview()
        }))
      })().catch(() => {
        if (previews.get(this) === preview) preview.canvas = undefined
      })
    },
    paintPreview() {
      const preview = previews.get(this)
      const context = preview?.canvas?.getContext('2d')
      if (context && preview) drawCard(context, this.data.art, preview, this.data.layout)
    },
    onRetryPhoto() {
      if (!this.data.busy && this.properties.visible && previews.get(this)?.photoFailed) this.refreshPreview()
    },
    onLayoutChange(event: WechatMiniprogram.BaseEvent) {
      const { layout } = event.currentTarget.dataset
      if (this.data.busy || (layout !== 'classic' && layout !== 'editorial') || layout === this.data.layout) return
      lightHaptic()
      this.setData({ layout })
      this.paintPreview()
    },
    onClose() {
      cancelPreview(this)
      exportsInProgress.delete(this)
      this.setData({ busy: '', photoFailed: false })
      this.triggerEvent('close')
    },
    onPreview() { return this.exportCard('preview') },
    onSave() { return this.exportCard('save') },
    async queryCanvas(preview: PostcardPreview): Promise<Canvas | undefined> {
      for (let attempt = 0; attempt < 3 && !preview.aborted; attempt++) {
        if (attempt > 0) await new Promise<void>(resolve => setTimeout(resolve, 32))
        if (preview.aborted) return
        const query = this.createSelectorQuery?.()
        if (!query) return
        const canvas = await new Promise<Canvas | undefined>(resolve => {
          query.select('#postcard-canvas').node(result => resolve(result?.node as Canvas | undefined)).exec()
        })
        if (canvas?.getContext && !preview.aborted) return canvas
      }
    },
    async exportCard(action: 'preview' | 'save') {
      if (typeof wx === 'undefined' || !this.properties.visible || exportsInProgress.has(this)) return
      const token = {}
      let preview = previews.get(this)
      const stillOpen = () => exportsInProgress.get(this) === token && this.properties.visible
      exportsInProgress.set(this, token)
      this.setData({ busy: action })
      try {
        if (action === 'save') lightHaptic()
        await preview?.ready
        if (!stillOpen() || previews.get(this) !== preview) return
        if (!preview?.canvas) {
          this.refreshPreview()
          preview = previews.get(this)
          await preview?.ready
          if (!stillOpen() || previews.get(this) !== preview) return
        }
        const canvas = preview?.canvas
        if (!canvas || !wx.canvasToTempFilePath) throw new Error('无法生成画布')
        const { art, layout } = this.data
        const themeId = getThemeId()
        const filePath = await new Promise<string>((resolve, reject) => wx.canvasToTempFilePath({
          canvas,
          x: 0, y: 0, width: canvas.width, height: canvas.height,
          destWidth: canvas.width, destHeight: canvas.height,
          fileType: 'png',
          success: result => resolve(result.tempFilePath),
          fail: reject,
        }, this))
        if (!stillOpen() || previews.get(this) !== preview || this.data.art !== art ||
            this.data.layout !== layout || getThemeId() !== themeId) return
        if (action === 'preview') {
          this.triggerEvent('previewstart')
          try {
            await new Promise<void>((resolve, reject) => wx.previewImage({
              current: filePath, urls: [filePath], success: () => resolve(), fail: reject,
            }))
          } catch (error) {
            if (stillOpen()) this.triggerEvent('previewcancel')
            throw error
          }
          return
        }
        await new Promise<void>((resolve, reject) => wx.saveImageToPhotosAlbum({ filePath, success: () => resolve(), fail: reject }))
        if (stillOpen()) wx.showToast?.({ title: '已保存到相册', icon: 'success' })
      } catch (error) {
        if (!stillOpen()) return
        const message = (error as { errMsg?: string } | undefined)?.errMsg ?? (error instanceof Error ? error.message : '')
        if (action === 'save' && /\bcancel\b/i.test(message)) return
        if (action === 'save' && /auth deny|auth denied|authorize.*fail|permission|scope\.writePhotosAlbum/i.test(message)) {
          openAlbumSettings(() => this.properties.visible && previews.get(this) === preview,
            () => this.triggerEvent('previewstart'), () => this.triggerEvent('previewcancel'))
        } else {
          wx.showToast?.({ title: action === 'save' ? '保存失败，请重试' : '预览失败，请重试', icon: 'none' })
        }
      } finally {
        if (exportsInProgress.get(this) === token) {
          exportsInProgress.delete(this)
          this.setData({ busy: '' })
        }
      }
    },
  },
})
