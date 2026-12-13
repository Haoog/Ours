import { getThemeColor, getThemeId, getThemeStyle, subscribeThemeChange } from '../../../../services/theme'
import { todayKey } from '../../../../services/date'
import { invalidateCachedUrl, resolveCloudUrl } from '../../../../utils/cloud-url-cache'
import { fitText, wrapText } from './canvas-text'
import { truncateText } from '../../../../utils/truncate-text'
import { lightHaptic } from '../../../../utils/haptics'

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

type Layout = 'classic' | 'editorial' | 'lockscreen'
const wallpaper = { width: 900, height: 1950 } as const

const aperture = { x: 107, y: 650, width: 686, height: 604 }
const months = 'JAN FEB MAR APR MAY JUN JUL AUG SEP OCT NOV DEC'.split(' ')

function cropOptions(photo?: Photo) {
  if (!photo) return []
  const ratio = photo.width * aperture.height / (photo.height * aperture.width)
  // Hide the adjustment when less than 5% of the source would be lost.
  if (Math.min(ratio, 1 / ratio) > 0.95) return []
  return ratio > 1 ? ['偏左', '居中', '偏右', '完整'] : ['偏上', '居中', '偏下', '完整']
}

function supportsLockscreen(mode: string) { return mode === 'moment' || mode === 'couple' }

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
  metaLine: string, editionLabel: string, mediaHint = '', extras: {
    milestoneTitle?: string; passportPeriod?: string
    moodLabel?: string; passportCities?: PassportCity[]; passportSummary?: string; page?: number
  } = {}) {
  const names = [clean(you) || '我', clean(them) || 'TA']
  const count = String(Number.isFinite(days) ? Math.max(0, Math.floor(days)) : 0)
  const couple = mode === 'couple'
  const cardDate = clean(date) || (couple ? todayKey() : '')
  const stampDate = visitMonth(cardDate)
  const recap = mode === 'recap'
  const passport = mode === 'passport'
  const edition = visitMonth(clean(monthLabel)) || stampDate
  const [year, month] = edition.split('.')
  const issue = edition ? `OURS · ${months[Number(month) - 1]} ${year}` : 'OURS'
  const heading = passport ? '旅行护照' : couple ? clean(extras.milestoneTitle ?? '') || '两个人的纪念卡' :
    clean(editionLabel) || (recap ? issue : '回忆明信片')
  const cities = passport ? (extras.passportCities ?? []).filter(city => clean(city?.name)).map(city => ({
    name: clean(city.name),
    count: Number.isFinite(city.count) ? Math.max(0, Math.floor(city.count)) : 0,
    firstVisit: visitMonth(clean(city.firstDate ?? '')),
  })) : []
  const pages = Math.max(1, Math.ceil(cities.length / 9))
  const page = Math.max(1, Math.min(extras.page ?? 1, pages))
  const visibleCities = cities.slice((page - 1) * 9, page * 9)
  const pageLabel = pages > 1 ? `第 ${page} / ${pages} 页` : ''
  const passportSummary = clean(extras.passportSummary ?? '') ||
    `走过 ${cities.length} 座城 · ${cities.reduce((total, city) => total + city.count, 0)} 篇足迹`
  const mood = couple || passport ? '' : clean(extras.moodLabel ?? '').replace(/\s+/g, ' ')
  const monthTitle = clean(monthLabel) || clean(date) || '我们的这一月'
  const namesLabel = names.join(' 与 ')
  return {
    mode, couple,
    passportPeriod: clean(extras.passportPeriod ?? ''),
    canLockscreen: supportsLockscreen(mode),
    location: clean(location),
    recap,
    passport,
    cities: visibleCities,
    page, pages, pageLabel,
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
    description: (passport ? [heading, passportSummary, ...visibleCities.map(city => city.name), pageLabel, namesLabel]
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

function drawPhoto(ctx: Context, photo: Photo, x: number, y: number, w: number, h: number, r: number, crop = 1) {
  const fit = crop === 3
  const anchor = fit ? 0.5 : crop / 2
  const ratio = (fit ? Math.min : Math.max)(w / photo.width, h / photo.height)
  const drawWidth = photo.width * ratio
  const drawHeight = photo.height * ratio
  ctx.save()
  try {
    roundedPath(ctx, x, y, w, h, r)
    ctx.clip()
    if (fit) {
      ctx.fillStyle = getThemeColor('--c-surface-soft', getThemeId())
      ctx.fillRect(x, y, w, h)
    }
    ctx.drawImage(photo, x + (w - drawWidth) * anchor, y + (h - drawHeight) * anchor, drawWidth, drawHeight)
  } finally {
    ctx.restore()
  }
}

function drawWave(ctx: Context, center: number, top: number, unit: number) {
  ctx.save()
  ctx.globalAlpha = 0.78
  const bars = [6, 11, 16, 22, 16, 11, 6]
  bars.forEach((bar, index) => {
    roundedPath(ctx, center + ((index - 3) * 6 - 1) * unit, top + (22 - bar) * unit / 2, 2 * unit, bar * unit, unit)
    ctx.fill()
  })
  ctx.restore()
}

function drawLockscreen(ctx: Context, art: Artwork, preview: PostcardPreview, crop: number) {
  const themeId = getThemeId()
  const color = (name: string) => getThemeColor(`--c-${name}`, themeId)
  const { width, height } = wallpaper
  const center = width / 2
  const [cover, ...avatars] = preview.photos
  let drawn = 0
  ctx.setTransform(1, 0, 0, 1, 0, 0)
  ctx.fillStyle = color('surface')
  ctx.fillRect(0, 0, width, height)
  ctx.textBaseline = 'middle'
  ctx.textAlign = 'center'

  // Keep every mark below the first 585 pixels and leave room for the lock-screen controls at the bottom.
  function frame(x: number, y: number, w: number, h: number) {
    ctx.save()
    ctx.strokeStyle = color('muted')
    ctx.lineWidth = 1.5
    ctx.globalAlpha = 0.55
    ctx.strokeRect(x, y, w, h)
    ctx.globalAlpha = 0.27
    ctx.strokeRect(x + 9, y + 9, w - 18, h - 18)
    ctx.restore()
  }

  function text(value: string, y: number, size: number, ink: string, maxWidth: number, maxLines = 1, x = center, bottomAligned = false) {
    if (!value) return
    ctx.font = `${size}px ${serif}`
    ctx.fillStyle = color(ink)
    const lines = wrapText(s => ctx.measureText(s).width, value, maxWidth, maxLines)
    const offset = (lines.length - 1) * (bottomAligned ? 1 : 0.5)
    lines.forEach((line, index) => ctx.fillText(line, x, y + (index - offset) * size * 1.4))
  }

  function mount(photo: Photo | undefined, x: number, y: number, w: number, h: number, r: number) {
    if (photo) {
      try {
        drawPhoto(ctx, photo, x, y, w, h, r, art.couple ? 1 : crop)
        drawn++
        return true
      } catch { /* A decoded image can still fail when drawn by the host. */ }
    }
    ctx.fillStyle = color('surface-soft')
    roundedPath(ctx, x, y, w, h, r)
    ctx.fill()
    return false
  }

  if (art.couple) {
    frame(111, 644, 678, 858)
    const diameter = 206
    art.initials.forEach((initial, index) => {
      const x = index === 0 ? 200 : 494
      const y = 752
      const radius = diameter / 2
      if (!mount(avatars[index], x, y, diameter, diameter, radius)) {
        text(initial, y + radius, 66, 'text', diameter - 24, 1, x + radius)
      }
      ctx.save()
      ctx.strokeStyle = color(index === 0 ? 'you' : 'them')
      ctx.lineWidth = 2
      ctx.globalAlpha = 0.58
      ctx.beginPath()
      ctx.arc(x + radius, y + radius, radius + 8, 0, Math.PI * 2)
      ctx.stroke()
      ctx.restore()
    })
    ctx.font = `180px ${serif}`
    const countSize = Math.min(180, Math.floor(550 * 180 / ctx.measureText(art.count).width))
    text(art.count, 1156, countSize, 'text', 550)
    text(art.heading, 1300, 34, 'accent-deep', 540, 2)
    text(art.since, 1405, 26, 'muted', 520)
  } else if (preview.textOnly || !preview.expectsCover) {
    const copy = art.caption || (art.mediaHint ? '这一刻的声音，留在纸上' : '把这一刻留在纸上')
    if (art.mediaHint) {
      ctx.fillStyle = color('accent-deep')
      drawWave(ctx, center, 708, 2)
      text(art.mediaHint, 798, 29, 'accent-deep', 668)
    }
    const cy = art.mediaHint ? 1110 : 1030
    for (const [size, limit] of [[62, 3], [56, 4], [50, 5], [46, 6]]) {
      ctx.font = size + 'px ' + serif
      const lines = wrapText(s => ctx.measureText(s).width, copy, 672, limit + 1)
      if (lines.length > limit && limit < 6) continue
      const body = lines.length > limit ? wrapText(s => ctx.measureText(s).width, copy, 672, limit) : lines
      ctx.fillStyle = color('text')
      body.forEach((line, index) => ctx.fillText(line, center, cy + (index - (body.length - 1) / 2) * size * 1.65))
      break
    }
    text([art.date, art.mood].filter(Boolean).join(' · '), 1480, 28, 'muted', 676, 2)
  } else {
    frame(89, 632, 722, 640)
    if (!mount(cover, aperture.x, aperture.y, aperture.width, aperture.height, 0)) {
      text(preview.photoPending ? '正在冲洗相纸…' : '照片未加载成功', 952, 32, 'muted', 620)
    }
    text(art.caption, 1373, 40, 'text', 676, 2)
    text([art.location, art.mood].filter(Boolean).join(' · '), art.caption ? 1484 : 1386, 28, 'muted', 676)
  }
  text(art.couple ? art.namesLabel : art.author || art.stamp, 1700, 28, 'muted', 724, 3, center, true)
  return drawn
}

function stampPosition(count: number, index: number) {
  const center = width / 2
  if (count === 1) return { x: center, y: 251, radius: 62 }
  if (count === 2) return { x: center + (index ? 66 : -66), y: index ? 284 : 218, radius: 55 }
  const columns = count === 4 ? 2 : 3
  const row = Math.floor(index / columns)
  const rows = Math.ceil(count / columns)
  const inRow = Math.min(columns, count - row * columns)
  return {
    x: center + (index % columns - (inRow - 1) / 2) * (columns === 2 ? 138 : 104),
    y: 251 + (row - (rows - 1) / 2) * (columns === 2 ? 126 : 100),
    radius: columns === 2 ? 52 : 43,
  }
}

function drawCard(ctx: Context, art: Artwork, preview: PostcardPreview, layout: Layout) {
  const themeId = getThemeId()
  const color = (name: string) => getThemeColor(`--c-${name}`, themeId)
  const [cover, ...avatars] = preview.photos
  let drawn = 0
  function mount(photo: Photo, x: number, y: number, w: number, h: number, r: number) {
    try {
      drawPhoto(ctx, photo, x, y, w, h, r)
      drawn++
      return true
    } catch { return false }
  }
  const hasPhotoFrame = !preview.textOnly && preview.expectsCover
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
    ctx.globalAlpha = art.passport ? ruleAlpha : ruleAlpha * 0.45
    ctx.strokeRect(10.5, 10.5, 354, 509)
    ctx.restore()
  }
  ctx.textBaseline = 'middle'
  ctx.textAlign = 'center'

  function measure(value: string, size: number, maxWidth: number, maxLines: number) {
    ctx.font = size + 'px ' + serif
    const widthOf = (s: string) => ctx.measureText(s).width
    return maxLines === 1 && !/[\r\n]/.test(value) ? [fitText(widthOf, value, maxWidth)] :
      wrapText(widthOf, value, maxWidth, maxLines)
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

  function body(lines: string[], y: number, size: number, ink: string, allowPoem = false) {
    ctx.font = size + 'px ' + serif
    const poem = allowPoem && lines.length === 1 && ctx.measureText(lines[0]).width <= size * 6
    const left = editorial && !poem
    ctx.textAlign = left ? 'left' : 'center'
    const count = print(lines, y, size, ink, left ? margin : width / 2)
    ctx.textAlign = 'center'
    return count
  }

  function photoFrame(x: number, y: number, w: number, h: number, radius: number) {
    if (cover && mount(cover, x, y, w, h, radius)) return
    ctx.fillStyle = color('surface-soft')
    roundedPath(ctx, x, y, w, h, radius)
    ctx.fill()
    text(preview.photoPending ? '正在冲洗相纸…' : '照片未加载成功', y + h / 2 - 9.8, 14, 'muted', 1, w)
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
    text(art.passportPeriod || 'OURS · TRAVEL PASSPORT', 33, 12, 'accent-deep')
    text('旅行护照', 53, 23, 'text')
    rule(edge, width - edge, 91)
    rule(edge, width - edge, 95)

    art.cities.forEach((city, index) => {
      const { x, y, radius: outer } = stampPosition(art.cities.length, index)
      const shape = index % 3
      let hash = 0
      for (const char of city.name) hash = (hash * 31 + char.codePointAt(0)!) & 7
      ctx.save()
      ctx.translate(x, y)
      ctx.rotate((hash - 4) * Math.PI / 180)

      function stampPath(inset: number) {
        const radius = outer - inset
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
      // Measure the chord at the far edge of the glyph, inside the inner ink ring.
      function chord(cy: number, font: number) {
        const rx = outer - 6 + (shape === 1 ? 3 : 0)
        const ry = outer - 6 - (shape === 1 ? 6 : 0)
        const dy = Math.abs(cy) + font * 0.55
        return shape === 2 ? 2 * rx : 2 * rx * Math.sqrt(Math.max(0, 1 - (dy / ry) ** 2))
      }
      let size = outer === 62 ? 22 : 16
      ctx.font = size + 'px ' + serif
      while (size > 13 && ctx.measureText(city.name).width > chord(-11, size)) ctx.font = --size + 'px ' + serif
      const multiline = ctx.measureText(city.name).width > chord(-11, size)
      // Without a date, balance the outer edges of the city and count around the stamp centre.
      const firstY = city.firstVisit ? (multiline ? -18 : -11) : (multiline ? -14 : -6)
      const room = multiline ? Math.min(2 * outer - 34, chord(firstY, size)) : chord(firstY, size)
      print(measure(city.name, size, room, 2), firstY - size * 0.7, size, 'accent-deep', 0)
      const dateY = multiline ? 12 : 5
      const countY = city.firstVisit ? (multiline ? 22 : 17) : -firstY + (size - 9) / 2
      if (city.firstVisit) text(city.firstVisit, dateY - 6.3, 9, 'muted', 1, chord(dateY, 9), 0)
      text(city.count + ' 篇故事', countY - 6.3, 9, 'text', 1, chord(countY, 9), 0)
      ctx.restore()
    })
    if (!art.cities.length) text('旅程从第一枚印章开始', 233, 17, 'muted')
    if (art.pageLabel) text(art.pageLabel, 399, 10, 'muted')
    rule(edge, width - edge, 416)
    rule(edge, width - edge, 420)
    text(art.passportSummary, 436, 15, 'accent-deep', 1, width - edge * 2)
    text(art.namesLabel, 471, 17, 'text', 1, width - edge * 2)
    return drawn
  }

  const margin = editorial ? 42 : 24
  const innerWidth = width - 2 * margin
  if (editorial) {
    rule(margin, width - margin, 30)
    rule(margin, width - margin, 61)
  }
  const headingSize = editorial ? 12 : 14
  body(measure(art.heading, headingSize, innerWidth, 1), 36, headingSize, 'accent-deep')
  if (art.couple) {
    const diameter = editorial ? 58 : 72
    const avatarTop = editorial ? 132 : 123
    art.initials.forEach((initial, index) => {
      const photo = avatars[index]
      const x = (width - 2 * diameter - 21) / 2 + index * (diameter + 21)
      if (!photo || !mount(photo, x, avatarTop, diameter, diameter, diameter / 2)) {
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
    const titleLines = body(measure(art.monthTitle, titleSize, innerWidth, 2), monthTop, titleSize, 'text')
    const photoTop = monthTop + titleLines * titleSize * 1.4 + 14
    const photoHeight = editorial ? 168 : 182
    if (hasPhotoFrame) photoFrame(margin, photoTop, innerWidth, photoHeight, editorial ? 2 : 3)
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
    body(summary, summaryTop, 15, 'text')
    body(meta, metaTop(), 12, 'muted')
    body(caption, captionTop(), 13, 'accent-deep', true)
  } else if (hasPhotoFrame) {
    const photoHeight = editorial ? (art.caption ? 222 : 336) : (art.caption ? 263 : 360)
    const photoTop = editorial ? 92 : 77
    photoFrame(margin, photoTop, innerWidth, photoHeight, editorial ? 2 : 3)
    if (art.caption) {
      const size = editorial ? 22 : 20
      const caption = measure(art.caption, size, innerWidth, 3)
      const top = caption.length <= 2
        ? (photoTop + photoHeight + footerRule - caption.length * size * 1.4) / 2
        : editorial ? 346 : 359
      body(caption, top, size, 'text', true)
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
      drawWave(ctx, width / 2, markTop, 1)
      text(art.mediaHint, markTop + hintOffset, hintSize, 'accent-deep', 1, innerWidth)
    } else {
      text('—', markTop, dashSize, 'accent-deep')
    }
    body(captionLines, markTop + captionOffset, captionSize, 'text', true)
  }

  rule(margin, width - margin, footerRule)
  const stampRight = width - margin
  const stampWidth = editorial ? 92 : 108
  const stampLeft = stampRight - stampWidth
  const footerWidth = stampLeft - margin - (editorial ? 8 : 12)
  ctx.textAlign = 'left'
  const dateTop = art.author ? 474 : 482.6
  const dateSize = editorial ? 12 : 10
  const dateLine = editorial ? art.date : art.date.replace(/(\d)([.\/-])(?=\d)/g, '$1 $2 ')
  if (art.mood) {
    const mood = measure(art.mood, dateSize, art.date ? footerWidth * 0.45 : footerWidth, 1)[0]
    const suffix = art.date ? ` · ${mood}` : mood
    const date = art.date ? measure(dateLine, dateSize, footerWidth - ctx.measureText(suffix).width, 1)[0] : ''
    print([date + suffix], dateTop, dateSize, 'muted', margin)
  } else {
    text(dateLine, dateTop, dateSize, 'muted', 1, footerWidth, margin)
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
  return drawn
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
  expectsCover: boolean
  photoPending: boolean
  photoFailed: boolean
  requestedPhotos: number
  blocked: boolean
  textOnly: boolean
  pending: number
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
    mountAttempt: Number,
    mode: { type: String, value: 'moment' },
    title: { type: String, value: '存为相纸明信片' },
    editionLabel: String,
    milestoneTitle: { type: String, value: '' },
    expectPhoto: { type: Boolean, value: false },
    passportPeriod: { type: String, value: '' },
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
    crop: 1,
    cropLabels: [] as string[],
    busy: '',
    photoFailed: false,
    initialsOnly: false,
    blocked: false,
    textOnly: false,
  },
  observers: {
    'mode, caption, mediaHint, dateLabel, location, moodLabel, author, days, startDate, youName, themName, monthLabel, summaryLine, metaLine, editionLabel, milestoneTitle, passportPeriod, passportCities, passportSummary': function () {
      this.updateArt()
      this.paintPreview()
    },
    'visible, mode, imageUrl, youAvatar, themAvatar, expectPhoto': function (visible: boolean) {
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
      if (!this.properties.visible) return
      if (!previews.has(this) && !exportsInProgress.has(this)) this.refreshPreview()
      if (this.properties.mountAttempt) this.triggerEvent('sheetready', { attempt: this.properties.mountAttempt })
    },
    detached() {
      themeSubscriptions.get(this)?.()
      themeSubscriptions.delete(this)
      exportsInProgress.delete(this)
      cancelPreview(this)
    },
  },
  methods: {
    updateArt(page?: number) {
      const { milestoneTitle, passportPeriod } = this.properties
      const previous = this.data.art
      const sameIssue = previous.mode === this.properties.mode && previous.passportPeriod === clean(passportPeriod)
      page = page ?? (sameIssue ? previous.page : 1)
      const { mode, caption, dateLabel, location, author, days, startDate, youName, themName,
        monthLabel, summaryLine, metaLine, editionLabel, mediaHint, moodLabel, passportCities, passportSummary } = this.properties
      this.setData({ art: artwork(mode, caption, dateLabel, location, author, days, startDate, youName, themName,
        monthLabel, summaryLine, metaLine, editionLabel, mediaHint, { moodLabel, passportCities, passportSummary, milestoneTitle, passportPeriod, page }) })
    },
    refreshPreview() {
      if (!previews.has(this)) this.updateArt(1)
      this.setData({ crop: 1, cropLabels: [] })
      cancelPreview(this)
      const { imageUrl, youAvatar, themAvatar, mode } = this.properties
      const inputs = mode === 'passport' ? [] : mode === 'couple' ? ['', clean(youAvatar), clean(themAvatar)] : [clean(imageUrl)]
      if (!supportsLockscreen(mode) && this.data.layout === 'lockscreen') this.setData({ layout: 'classic' })
      const requestedPhotos = inputs.filter(Boolean).length
      const preview: PostcardPreview = {
        photos: [], expectsCover: !!inputs[0] || this.properties.expectPhoto, photoPending: !!inputs[0], photoFailed: false,
        requestedPhotos, pending: requestedPhotos, blocked: false, textOnly: false,
        ready: Promise.resolve(), aborted: false, cancelMedia: new Set(),
      }
      previews.set(this, preview)
      this.setData({ photoFailed: false, blocked: false, textOnly: false })
      preview.ready = (async () => {
        await new Promise<void>(resolve => wx.nextTick(resolve))
        if (previews.get(this) !== preview) return
        const canvas = await this.queryCanvas(preview)
        if (!canvas?.getContext || previews.get(this) !== preview) return
        preview.canvas = canvas
        this.paintPreview()
        await Promise.all(inputs.map(async (input, index) => {
          if (!input) return
          const photo = await loadCardPhoto(canvas, input, preview)
          if (preview.aborted) return
          if (index === 0) {
            preview.photoPending = false
            if (mode === 'moment') this.setData({ cropLabels: cropOptions(photo) })
          }
          preview.pending--
          if (!photo) preview.photoFailed = true
          preview.photos[index] = photo
          this.paintPreview()
        }))
      })().catch(() => {
        if (previews.get(this) === preview) preview.canvas = undefined
      })
    },
    paintPreview() {
      const preview = previews.get(this)
      const canvas = preview?.canvas
      if (!canvas || !preview) return
      const { art, layout } = this.data
      const lockscreen = layout === 'lockscreen' && supportsLockscreen(this.properties.mode)
      const targetWidth = lockscreen ? wallpaper.width : width * scale
      const targetHeight = lockscreen ? wallpaper.height : height * scale
      if (canvas.width !== targetWidth) canvas.width = targetWidth
      if (canvas.height !== targetHeight) canvas.height = targetHeight
      const context = canvas.getContext('2d')
      if (!context) {
        preview.canvas = undefined
        return
      }
      const drawn = lockscreen ? drawLockscreen(context, art, preview, this.data.crop)
        : drawCard(context, art, preview, layout)
      const expected = preview.requestedPhotos > 0 || !!this.properties.expectPhoto
      const blocked = !art.couple && !preview.textOnly && expected && drawn === 0
      preview.blocked = blocked
      const photoFailed = !preview.textOnly && !preview.pending &&
        (blocked || preview.photoFailed || drawn < preview.requestedPhotos)
      const initialsOnly = art.couple && photoFailed && drawn === 0
      if (photoFailed !== this.data.photoFailed || blocked !== this.data.blocked || initialsOnly !== this.data.initialsOnly) {
        this.setData({ photoFailed, blocked, initialsOnly })
      }
    },
    onCrop(event: WechatMiniprogram.BaseEvent) {
      const crop = Number(event.currentTarget.dataset.crop)
      if (this.data.busy || this.data.layout !== 'lockscreen' || !this.data.cropLabels[crop] || this.data.crop === crop) return
      lightHaptic()
      this.setData({ crop })
      this.paintPreview()
    },
    onPassportPage(event: WechatMiniprogram.BaseEvent) {
      const { art, busy } = this.data
      const step = Number(event.currentTarget.dataset.step)
      const page = art.page + step
      if (busy || !art.passport || Math.abs(step) !== 1 || page < 1 || page > art.pages) return
      lightHaptic()
      this.updateArt(page)
      this.paintPreview()
    },
    onRetryPhoto() {
      if (this.data.busy || !this.properties.visible || !this.data.photoFailed) return
      this.refreshPreview()
      if (!this.properties.imageUrl && this.properties.expectPhoto) this.triggerEvent('retryphoto')
    },
    onTextOnly() {
      const preview = previews.get(this)
      const art = this.data.art
      if (!preview?.blocked || this.data.busy || !this.data.photoFailed) return
      wx.showModal({
        title: '改存纯文字版？', content: '这版将不含照片。请确认排版后再保存到相册。', confirmText: '确认切换',
        success: result => {
          if (!result.confirm || previews.get(this) !== preview || !preview.blocked || this.data.busy ||
              !this.properties.visible || this.data.art !== art) return
          preview.textOnly = true
          preview.photos = []
          this.setData({ textOnly: true, cropLabels: [] })
          this.paintPreview()
        },
      })
    },
    onLayoutChange(event: WechatMiniprogram.BaseEvent) {
      const { layout } = event.currentTarget.dataset
      if (this.data.busy || layout === this.data.layout) return
      if (layout !== 'classic' && layout !== 'editorial' &&
          !(layout === 'lockscreen' && supportsLockscreen(this.properties.mode))) return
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
        if (preview?.blocked) {
          wx.showToast?.({ title: '照片未加载，请重试', icon: 'none' })
          return
        }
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
