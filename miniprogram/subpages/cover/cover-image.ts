// 编辑器直接预览将要上传的 JPEG。两种画幅只改变焦点，不切掉衍生图里的像素。
type Canvas = WechatMiniprogram.Canvas
type Info = WechatMiniprogram.GetImageInfoSuccessCallbackResult
type Orientation = Info['orientation']
export type CoverImage = { path: string; width: number; height: number; bytes: number }
export type ImageJob = { current: () => boolean; cancel?: () => void }
const MAX_EDGE = 1440
const PRE_DOWNSAMPLE_EDGE = 1800
const MAX_PIXELS = 1310720
const MAX_BYTES = 307200
const BAD_IMAGE = '照片读不出来，请重新选一张'
const BAD_OUTPUT = '照片处理未完成，请重试'

function validSize(w: number, h: number) {
  return Number.isSafeInteger(w) && Number.isSafeInteger(h) && w > 0 && h > 0
}

function targetSize(w: number, h: number, reduction: number) {
  if (!validSize(w, h)) throw new Error(BAD_IMAGE)
  const ratio = Math.min(1, MAX_EDGE / Math.max(w, h), Math.sqrt(MAX_PIXELS / (w * h))) * reduction
  const edge = Math.max(1, Math.floor(Math.max(w, h) * ratio))
  const other = Math.min(Math.floor(MAX_PIXELS / edge), Math.max(1, Math.round(edge * Math.min(w, h) / Math.max(w, h))))
  return w >= h ? { width: edge, height: other } : { width: other, height: edge }
}

function step<T>(job: ImageJob, message: string, start: (ok: (value: T) => void, fail: () => void) => void): Promise<T> {
  return new Promise((resolve, reject) => {
    if (!job.current()) return reject(new Error('已取消'))
    let done = false
    const finish = (value?: T) => {
      if (done) return
      done = true
      clearTimeout(timer)
      job.cancel = undefined
      if (value === undefined || !job.current()) reject(new Error(message))
      else resolve(value)
    }
    const fail = () => finish()
    const timer = setTimeout(fail, 15000)
    job.cancel = fail
    try { start(finish, fail) } catch { fail() }
  })
}

function info(src: string, job: ImageJob) {
  return step<Info>(job, BAD_IMAGE, (success, fail) => wx.getImageInfo({ src, success, fail }))
}

async function inspect(path: string, width: number, height: number, job: ImageJob): Promise<CoverImage> {
  const output = await info(path, job)
  if (!validSize(output.width, output.height) || output.width !== width || output.height !== height ||
      Math.max(width, height) > MAX_EDGE || width * height > MAX_PIXELS ||
      (output.orientation && output.orientation !== 'up') || !/^jpe?g$/i.test(output.type)) throw new Error(BAD_OUTPUT)
  const bytes = await step<number>(job, BAD_OUTPUT, (ok, fail) => wx.getFileSystemManager().getFileInfo({
    filePath: path, success: result => ok(result.size), fail,
  }))
  if (!Number.isSafeInteger(bytes) || bytes <= 0) throw new Error(BAD_OUTPUT)
  return { path, width, height, bytes }
}

export async function verifyCoverImage(image: CoverImage, job: ImageJob) {
  const { path, width, height, bytes } = image
  const checked = await inspect(path, width, height, job)
  if (checked.bytes > MAX_BYTES || checked.bytes !== bytes) throw new Error(BAD_OUTPUT)
}

const swapsAxes = (orientation: Orientation) => /^(left|right)/.test(orientation)

// EXIF 2–4 和方图不能靠宽高判断解码器是否已转正。只改内存副本的 IFD0 方向，
// 让不同客户端在这些情况下都解码未经翻转的像素，原照片始终只读。
function resetJpegOrientation(data: ArrayBuffer) {
  const view = new DataView(data)
  const end = view.byteLength
  if (end < 4 || view.getUint16(0) !== 0xffd8) return false
  for (let p = 2; p + 4 <= end && view.getUint8(p) === 0xff;) {
    const marker = view.getUint8(p + 1), size = view.getUint16(p + 2)
    const next = p + 2 + size
    if (marker === 0xda || size < 2 || next > end) break
    if (marker === 0xe1 && size >= 16 && view.getUint32(p + 4) === 0x45786966 && view.getUint16(p + 8) === 0) {
      const base = p + 10, little = view.getUint16(base) === 0x4949
      if (view.getUint16(base + 2, little) !== 42) return false
      const ifd = base + view.getUint32(base + 4, little)
      if (ifd < base + 8 || ifd + 2 > next) return false
      const count = view.getUint16(ifd, little)
      for (let i = 0, at = ifd + 2; i < count && at + 12 <= next; i++, at += 12) {
        if (view.getUint16(at, little) === 0x112 && view.getUint16(at + 2, little) === 3 && view.getUint32(at + 4, little) === 1) {
          view.setUint16(at + 8, 1, little)
          return true
        }
      }
    }
    p = next
  }
  return false
}

async function decode(canvas: Canvas, input: Info, job: ImageJob) {
  let src = input.path
  if (input.type === 'jpeg' && input.orientation && input.orientation !== 'up' &&
      (!swapsAxes(input.orientation) || input.width === input.height)) {
    const fs = wx.getFileSystemManager()
    if (fs.readFile && wx.arrayBufferToBase64) {
      const copy = await step<ArrayBuffer>(job, BAD_IMAGE, (ok, fail) => fs.readFile({
        filePath: src, success: result => typeof result.data === 'string' ? fail() : ok(result.data), fail,
      }))
      if (resetJpegOrientation(copy)) src = `data:image/jpeg;base64,${wx.arrayBufferToBase64(copy)}`
    }
  }
  return step<WechatMiniprogram.Image>(job, BAD_IMAGE, (ok, fail) => {
    const image = canvas.createImage()
    image.onload = () => ok(image)
    image.onerror = fail
    image.src = src
  })
}

async function preDownsample(input: Info, job: ImageJob): Promise<Info> {
  const { width: w, height: h, orientation = 'up', type } = input
  if (type === 'gif' || Math.max(w, h) <= PRE_DOWNSAMPLE_EDGE || typeof wx.compressImage !== 'function') return input
  try {
    const compressedPath = await step<string>(job, BAD_IMAGE, (ok, fail) => wx.compressImage({
      src: input.path,
      quality: 92,
      ...(w >= h ? { compressedWidth: MAX_EDGE } : { compressedHeight: MAX_EDGE }),
      success: res => res.tempFilePath ? ok(res.tempFilePath) : fail(),
      fail,
    }))
    const next = await info(compressedPath, job)
    const nextOri = next.orientation || 'up'
    if (!next.path || !validSize(next.width, next.height) || !/^(up|down|left|right)(-mirrored)?$/.test(nextOri)) return input
    if (Math.max(next.width, next.height) > Math.max(w, h) || Math.max(next.width, next.height) < 200) return input
    const origRatio = swapsAxes(orientation) ? h / w : w / h
    const nextRatio = swapsAxes(nextOri) ? next.height / next.width : next.width / next.height
    if (Math.abs(origRatio - nextRatio) / Math.max(origRatio, nextRatio) > 0.05) return input
    return next
  } catch (error) {
    if (!job.current()) throw error
    return input
  }
}

function paint(canvas: Canvas, image: WechatMiniprogram.Image, orientation: Orientation, w: number, h: number) {
  canvas.width = w
  canvas.height = h
  const ctx = canvas.getContext('2d') as WechatMiniprogram.CanvasRenderingContext.CanvasRenderingContext2D
  const transforms: Record<Orientation, [number, number, number, number, number, number]> = {
    up: [1, 0, 0, 1, 0, 0], 'up-mirrored': [-1, 0, 0, 1, w, 0],
    down: [-1, 0, 0, -1, w, h], 'down-mirrored': [1, 0, 0, -1, 0, h],
    'left-mirrored': [0, 1, 1, 0, 0, 0], right: [0, 1, -1, 0, w, 0],
    'right-mirrored': [0, -1, -1, 0, w, h], left: [0, -1, 1, 0, 0, h],
  }
  ctx.fillStyle = '#F6F2EC'
  ctx.fillRect(0, 0, w, h)
  ctx.save()
  try {
    if (orientation !== 'up') ctx.transform(...transforms[orientation])
    const swap = swapsAxes(orientation)
    ctx.drawImage(image, 0, 0, swap ? h : w, swap ? w : h)
  } finally { ctx.restore() }
  return ctx
}

function verifyPaintedCanvas(ctx: WechatMiniprogram.CanvasRenderingContext.CanvasRenderingContext2D, w: number, h: number) {
  const read = (ctx as unknown as { getImageData?: (x: number, y: number, sw: number, sh: number) => { data?: Uint8ClampedArray | number[] } }).getImageData
  if (typeof read !== 'function') return
  let allBlack = true
  let allPaper = true
  for (const fy of [0.2, 0.5, 0.8]) {
    for (const fx of [0.2, 0.5, 0.8]) {
      const x = Math.min(w - 1, Math.max(0, Math.floor(w * fx)))
      const y = Math.min(h - 1, Math.max(0, Math.floor(h * fy)))
      let data: Uint8ClampedArray | number[] | undefined
      try {
        data = read.call(ctx, x, y, 1, 1)?.data
      } catch {
        return
      }
      if (!data || data.length < 4) return
      const [r, g, b, a] = data
      const black = a > 2 && r <= 2 && g <= 2 && b <= 2
      const paper = a <= 2 || (Math.abs(r - 246) <= 2 && Math.abs(g - 242) <= 2 && Math.abs(b - 236) <= 2)
      if (!black) allBlack = false
      if (!paper) allPaper = false
      if (!allBlack && !allPaper) return
    }
  }
  if (allBlack || allPaper) throw new Error('照片画面异常，请重新选一张')
}

export async function prepareCoverImage(canvas: Canvas, src: string, job: ImageJob): Promise<CoverImage> {
  const initial = await info(src, job)
  if (!initial.path || !validSize(initial.width, initial.height) ||
      !/^(up|down|left|right)(-mirrored)?$/.test(initial.orientation || 'up')) throw new Error(BAD_IMAGE)
  const input = await preDownsample(initial, job)
  const { width: w, height: h, orientation = 'up' } = input
  if (!input.path || !validSize(w, h) || !/^(up|down|left|right)(-mirrored)?$/.test(orientation)) throw new Error(BAD_IMAGE)
  const image = await decode(canvas, input, job)
  if (!validSize(image.width, image.height) || !job.current()) throw new Error(BAD_IMAGE)
  const swap = swapsAxes(orientation)
  // getImageInfo 报告未旋转宽高。部分基础库的 Canvas 解码器已经交换了宽高。
  const upright = swap && w !== h && image.width === h && image.height === w
  if (!upright && (image.width !== w || image.height !== h)) throw new Error(BAD_IMAGE)
  for (const reduction of [1, .8, .6]) {
    const { width, height } = targetSize(swap ? h : w, swap ? w : h, reduction)
    if (!job.current()) throw new Error('已取消')
    const ctx = paint(canvas, image, upright ? 'up' : orientation, width, height)
    verifyPaintedCanvas(ctx, width, height)
    for (const quality of [.80, .72, .64, .54, .44]) {
      const path = await step<string>(job, BAD_OUTPUT, (ok, fail) => wx.canvasToTempFilePath({
        canvas, x: 0, y: 0, width, height, destWidth: width, destHeight: height, fileType: 'jpg', quality,
        success: result => result.tempFilePath ? ok(result.tempFilePath) : fail(), fail,
      }))
      const output = await inspect(path, width, height, job)
      if (output.bytes <= MAX_BYTES) return output
    }
  }
  throw new Error('照片仍超过 300 KiB，请换一张试试')
}
