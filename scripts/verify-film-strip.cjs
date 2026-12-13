const assert = require('node:assert/strict')
const { execFileSync } = require('node:child_process')
const fs = require('node:fs')
const path = require('node:path')
const test = require('node:test')
const vm = require('node:vm')
const ts = require('typescript')

const root = path.join(__dirname, '../miniprogram')
const film = 'pages/moment-detail/components/film-strip-sheet/film-strip-sheet'
const detail = 'pages/moment-detail/moment-detail'
const curated = 'subpages/curated/curated'
const bottomSheet = 'components/bottom-sheet/bottom-sheet'
const read = file => fs.readFileSync(path.join(root, file), 'utf8')
const script = file => ts.transpileModule(read(`${file}.ts`), {
  compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.CommonJS },
}).outputText
const graphemes = {}
vm.runInNewContext(script('utils/truncate-text'), { exports: graphemes })
const sources = { film: script(film), curated: script(curated), bottomSheet: script(bottomSheet), covers: script('services/collection-covers') }
const tap = dataset => ({ currentTarget: { dataset } })
const plain = data => JSON.parse(JSON.stringify(data))
const tick = () => new Promise(resolve => setImmediate(resolve))
function testClock() {
  let next = 0
  const pending = new Map()
  return {
    setTimeout(action, delay) { pending.set(++next, { action, delay }); return next },
    clearTimeout(id) { pending.delete(id) },
    has(delay) { return [...pending.values()].some(timer => timer.delay === delay) },
    fire(delay) {
      for (const [id, timer] of [...pending]) {
        if (timer.delay === delay && pending.delete(id)) timer.action()
      }
    },
  }
}
const candidates = (count = 6) => Array.from({ length: count }, (_, index) => ({
  id: `photo-${index}`, url: `https://media.test/${index}.jpg`, caption: `照片 ${index + 1}`, date: '2026-12-11',
}))

function nativeCompiler() {
  const installed = '/Applications/wechatwebdevtools.app/Contents/Resources/app.asar.unpacked/node_modules/wcc-exec/wcc'
  if (fs.existsSync(installed)) return installed
  const platform = { darwin: 'mac/wcc', linux: 'linux/wcc', win32: 'windows/wcc.exe' }[process.platform]
  return require.resolve(`miniprogram-compiler/bin/${platform}`)
}

const renderFixture = (() => {
  let runtime
  return () => {
    if (!runtime) {
      runtime = vm.createContext({ window: {}, console })
      const compiler = process.env.WXML_COMPILER || nativeCompiler()
      const code = execFileSync(compiler, ['-d', '-cc', '0', `${film}.wxml`, `${curated}.wxml`], { cwd: root, encoding: 'utf8' })
      vm.runInContext(code, runtime)
    }
    return file => data => vm.runInContext(`$gwx(${JSON.stringify(`${file}.wxml`)})(${JSON.stringify(data)})`, runtime)
  }
})()

function nodes(node) {
  return node && typeof node === 'object' ? [node, ...(node.children || []).flatMap(nodes)] : []
}

function canvasFixture(sizes = {}, failDraw = () => false, pixelMode) {
  const ops = []
  const tones = [40, 40, 40, 255, 128, 128, 128, 245, 220, 220, 220, 254, 210, 100, 40, 255]
  const ctx = {
    measureText: value => ({ width: Array.from(value).length * 20 }),
    fillText(value, ...args) { ops.push(['text', this.fillStyle, value, ...args]) },
    fillRect(...args) { ops.push(['rect', this.fillStyle, ...args]) },
    drawImage(image, ...args) {
      if (failDraw(image)) throw Error('模拟画布无法绘制图片')
      ops.push(['image', image.src, ...args])
    },
    strokeRect(...args) { ops.push(['stroke', this.strokeStyle, ...args]) },
    save() {}, restore() {}, scale() {}, translate() {}, rotate(angle) { ops.push(['rotate', angle]) },
    createRadialGradient(...args) {
      const stops = []
      ops.push(['gradient', args, stops])
      return { stops, addColorStop: (at, color) => stops.push([at, color]) }
    },
  }
  if (pixelMode) {
    ctx.getImageData = (x, y, width, height) => {
      ops.push(['read', x, y, width, height])
      if (pixelMode === 'security') throw Error('SecurityError')
      const data = new Uint8ClampedArray(pixelMode === 'full' ? width * height * 4 : 64)
      for (let offset = 0; offset < data.length; offset++) data[offset] = tones[offset % tones.length]
      return { data }
    }
    ctx.putImageData = ({ data }, x, y) => ops.push(['write', x, y, Array.from(data.slice(0, 64))])
  }
  return {
    ops, width: 0, height: 0, getContext: () => ctx,
    createImage() {
      return {
        set src(path) {
          this.path = path
          if (path.includes('bad-decode')) return this.onerror()
          const [width, height] = sizes[path] || [800, 800]
          Object.assign(this, { width, height })
          this.onload()
        },
        get src() { return this.path },
      }
    },
  }
}

function filmFixture(photos = candidates(), options = {}) {
  let definition
  let haptics = 0
  let unsubscribed = false
  const notes = [], calls = [], events = [], exports = [], queries = []
  const preview = canvasFixture(options.sizes, undefined, options.pixelMode)
  const print = canvasFixture(options.sizes, options.failDraw, options.pixelMode)
  const wx = {
    nextTick: fn => queueMicrotask(fn),
    getImageInfo({ src, success, fail }) {
      calls.push(['info', src])
      if (src.includes('unavailable') || src.includes('download-only')) return fail()
      success({ path: src.startsWith('/assets/') ? src.slice(1) : `/local/${src.split('/').at(-1)}` })
    },
    downloadFile({ url, success, fail }) {
      calls.push(['download', url])
      if (url.includes('unavailable')) return fail()
      success({ statusCode: 200, tempFilePath: '/local/downloaded.jpg' })
    },
    cloud: { downloadFile({ fileID, success }) {
      calls.push(['cloud-download', fileID])
      success({ tempFilePath: '/local/cloud-original.jpg' })
    } },
    canvasToTempFilePath({ success, fail, ...params }) {
      exports.push(params)
      success({ tempFilePath: '/tmp/film.png' })
    },
    saveImageToPhotosAlbum({ filePath, success, fail }) {
      calls.push(['save', filePath])
      if (options.reject && calls.filter(([type]) => type === 'save').length === 1) {
        return fail({ errMsg: 'saveImageToPhotosAlbum:fail auth deny' })
      }
      success()
    },
    showModal(params) {
      calls.push(['modal', params.title])
      params.success({ confirm: options.confirm !== false })
    },
    openSetting(params) {
      calls.push(['setting'])
      params.success({ authSetting: { 'scope.writePhotosAlbum': options.granted !== false } })
    },
    showToast: ({ title }) => notes.push(title),
  }
  Object.assign(wx, options.wx)
  const modules = {
    'truncate-text': graphemes,
    theme: { getThemeStyle: () => 'theme', subscribeThemeChange: () => () => { unsubscribed = true } },
    haptics: { lightHaptic: () => { haptics++ } },
    'cloud-url-cache': {
      resolveCloudUrl: async id => {
        calls.push(['sign', id])
        return typeof options.signed === 'function' ? options.signed(id) : options.signed || ''
      },
      resolveCloudUrls: async ids => Object.fromEntries(ids.map(id => [id, 'https://media.test/signed.jpg'])),
      invalidateCachedUrl: id => calls.push(['invalidate', id]),
    },
  }
  vm.runInNewContext(sources.film, {
    exports: {}, Component: config => { definition = config }, wx, setTimeout, clearTimeout, ...options.clock,
    require: name => modules[name.split('/').at(-1)],
  })
  const instance = {
    ...definition.methods, data: structuredClone(definition.data),
    properties: { visible: true, initialIndex: options.initialIndex || 0, photos, title: '午后散步', location: '公园', authorLine: '小雨 与 阿禾', dateLabel: '2026.12.11' },
    setData(patch, callback) {
      Object.assign(this.data, patch)
      if (callback && !options.skipInitialCallback?.(patch)) queueMicrotask(callback)
    },
    triggerEvent(name) { events.push(name) },
    createSelectorQuery() {
      let selected
      return { select(id) { selected = id; return this }, node(callback) {
        return { exec() {
          queries.push(selected)
          if (options.missingCanvas?.(selected, queries.length)) return callback(undefined)
          callback({ node: selected === '#film-preview' ? preview : print })
        } }
      } }
    },
  }
  definition.lifetimes.attached.call(instance)
  if (options.runReady) definition.lifetimes.ready.call(instance)
  return { instance, definition, preview, print, calls, events, exports, notes, queries, haptics: () => haptics, unsubscribed: () => unsubscribed }
}

test('原生 WXML 呈现版式、片基、次序及关闭绑定，抽屉复用底栏协议', async () => {
  const { instance, definition, events, unsubscribed } = filmFixture(candidates(5))
  await tick()
  const component = JSON.parse(read(`${film}.json`))
  assert.equal(component.usingComponents['bottom-sheet'], `/${bottomSheet}`)
  const detailConfig = JSON.parse(read(`${detail}.json`))
  assert.equal(path.posix.join(path.posix.dirname(detail), detailConfig.usingComponents['film-strip-sheet']), film)
  const render = renderFixture()(film)
  const tree = nodes(render(instance.data))
  const sheet = tree.find(node => node.tag === 'wx-bottom-sheet')
  assert.equal(sheet.attr.visible, true)
  assert.equal(sheet.attr['bind:close'], 'onClose')
  assert.equal(tree.find(node => node.attr?.['data-layout'] === 'strip').attr.ariaPressed, true)
  assert.equal(tree.find(node => node.attr?.['data-stock'] === 'warm').attr.ariaPressed, false)
  assert.equal(tree.filter(node => node.attr?.bindtap === 'onLayout').length, 6)
  assert.deepEqual(tree.filter(node => node.attr?.bindtap === 'onFilmStock').map(node => node.attr['data-film-stock']),
    ['original', 'portra', 'ilford', 'cinestill'])
  assert.equal(tree.find(node => node.attr?.bindtap === 'onToggleGrain').attr.ariaPressed, false)
  assert.equal(tree.filter(node => node.attr?.bindtap === 'onSelectPhoto').length, 5)
  assert.equal(tree.filter(node => node.attr?.bindtap === 'onMovePhoto').length, 3)
  const previewTargets = tree.filter(node => node.attr?.bindtap === 'onPreviewLarge')
  assert.deepEqual(previewTargets.map(node => node.tag).sort(), ['wx-button'])
  assert.equal(tree.filter(node => node.attr?.bindtap === 'onSlot').length, 4)
  assert.equal(tree.filter(node => node.attr?.binderror === 'onThumbnailError').length, 5)
  assert.equal(tree.filter(node => node.attr?.openType === 'share').length, 0)
  instance.onClose()
  assert.deepEqual(events, ['ready', 'close'])
  assert.ok(!nodes(render(instance.data)).some(node => node.tag === 'wx-bottom-sheet'))
  definition.lifetimes.detached.call(instance)
  assert.ok(unsubscribed())

  let config
  let depth = 1
  const tabBar = { setHidden(show) { depth += show ? 1 : -1 } }
  vm.runInNewContext(sources.bottomSheet, {
    Component: value => { config = value }, getCurrentPages: () => [{ getPageId: () => 'owner', getTabBar: () => tabBar }],
  })
  const drawer = { ...config.methods, data: { ...config.data }, setData(patch) { Object.assign(this.data, patch) },
    properties: { visible: true }, getPageId: () => 'owner' }
  config.lifetimes.attached.call(drawer)
  config.observers.visible.call(drawer, true)
  assert.equal(depth, 2)
  config.pageLifetimes.hide.call(drawer)
  assert.equal(depth, 1)
  config.pageLifetimes.show.call(drawer)
  assert.equal(depth, 2)
  config.lifetimes.detached.call(drawer)
  assert.equal(depth, 1)
})

test('四档胶片有独立光色曲线，物理像素与装饰绘制顺序正确', async () => {
  const { instance, preview, print, haptics } = filmFixture(candidates(2), { pixelMode: 'sample' })
  await tick()
  assert.equal(instance.data.filmStock, 'original')
  assert.equal(instance.data.grain, false)
  assert.ok(!preview.ops.some(([op]) => op === 'read' || op === 'gradient'))
  const samples = {}
  for (const filmStock of ['portra', 'ilford', 'cinestill']) {
    preview.ops.length = 0
    instance.onFilmStock(tap({ filmStock }))
    await tick()
    const reads = preview.ops.filter(([op]) => op === 'read')
    assert.deepEqual(reads, [['read', 24, 24, 402, 292], ['read', 24, 330, 402, 292]])
    samples[filmStock] = preview.ops.find(([op]) => op === 'write')[3]
    assert.deepEqual([samples[filmStock][3], samples[filmStock][7], samples[filmStock][11]], [255, 245, 254])
    const lastWrite = preview.ops.findLastIndex(([op]) => op === 'write')
    assert.ok(lastWrite < preview.ops.findIndex(([op]) => op === 'stroke' || op === 'text'))
    assert.ok(!preview.ops.some(([op]) => op === 'gradient'))
  }
  const { portra, ilford, cinestill } = samples
  assert.ok(portra[8] > portra[9] && portra[9] > portra[10], '暖高光')
  assert.ok(portra[12] - portra[14] < 210 - 40, '高饱和回落')
  assert.ok(ilford[0] < 40 && ilford[4] > 128 && ilford[8] > 220, '黑白反差与中间调')
  assert.equal(new Set(ilford.slice(12, 15)).size, 1, '黑白通道相等')
  assert.ok(cinestill[0] < cinestill[1] && cinestill[1] < cinestill[2], '暗部青蓝')
  assert.ok(cinestill[8] > cinestill[9] && cinestill[9] > cinestill[10], '高光暖橙')
  assert.equal(haptics(), 3)
  await instance.onSave()
  assert.deepEqual(print.ops.filter(([op]) => op === 'read'), [
    ['read', 48, 48, 804, 584], ['read', 48, 660, 804, 584],
  ])
  assert.ok(print.ops.some(([op, ink, text]) => op === 'text' && ink === '#E86A42' && text === '26 12 11'))
})

test('颗粒和暗角一起开关，同一照片格反复渲染的颗粒一致', async () => {
  const { instance, preview, haptics } = filmFixture(candidates(2), { pixelMode: 'sample' })
  await tick()
  const draw = async () => {
    preview.ops.length = 0
    instance.onToggleGrain()
    await tick()
    return preview.ops.filter(([op]) => op === 'write')
  }
  const first = await draw()
  assert.equal(instance.data.grain, true)
  assert.equal(first.length, 2)
  assert.equal(preview.ops.filter(([op]) => op === 'gradient').length, 2)
  const noise = first[0][3].filter((_, index) => index % 16 === 0).map(value => value - 40)
  assert.ok(noise.some(value => value !== 0) && noise.every(value => Math.abs(value) <= 4))
  assert.notDeepEqual(first[0][3], first[1][3], '各照片格的噪点种子独立')
  assert.deepEqual(await draw(), [])
  assert.ok(!preview.ops.some(([op]) => op === 'gradient'))
  assert.deepEqual(await draw(), first)
  assert.equal(haptics(), 3)
})

test('无像素读取和 SecurityError 均回退为照片内色罩和暗角', async () => {
  for (const pixelMode of [undefined, 'security']) {
    const { instance, preview, print, exports } = filmFixture(candidates(2), { pixelMode })
    await tick()
    preview.ops.length = 0
    instance.onFilmStock(tap({ filmStock: 'portra' }))
    await tick()
    assert.equal(instance.data.canvasError, false)
    assert.equal(preview.ops.filter(([op]) => op === 'read').length, pixelMode ? 2 : 0)
    assert.equal(preview.ops.filter(([op]) => op === 'write').length, 0)
    assert.deepEqual(preview.ops.filter(([op, style]) => op === 'rect' && style === 'rgba(238, 169, 106, 0.15)'), [
      ['rect', 'rgba(238, 169, 106, 0.15)', 48, 48, 804, 584],
      ['rect', 'rgba(238, 169, 106, 0.15)', 48, 660, 804, 584],
    ])
    assert.equal(preview.ops.filter(([op]) => op === 'gradient').length, 2)
    await instance.onSave()
    assert.equal(exports.length, 1)
    assert.equal(print.ops.filter(([op]) => op === 'gradient').length, 2)
  }
})

test('照片慢加载期间快速连切只绘制最终胶片及颗粒状态', async () => {
  const pending = []
  const { instance, preview, haptics, exports } = filmFixture(candidates(2), { pixelMode: 'sample', wx: {
    getImageInfo({ src, success }) { pending.push(() => success({ path: src })) },
    previewImage({ success }) { success() },
  } })
  await tick()
  assert.equal(pending.length, 2)
  instance.onFilmStock(tap({ filmStock: 'portra' }))
  instance.onToggleGrain()
  instance.onFilmStock(tap({ filmStock: 'cinestill' }))
  instance.onToggleGrain()
  instance.onFilmStock(tap({ filmStock: 'ilford' }))
  await tick()
  assert.equal(pending.length, 2)
  preview.ops.length = 0
  pending[1]()
  await tick()
  pending[0]()
  await tick()
  assert.equal(instance.data.loading, false)
  assert.equal(instance.data.filmStock, 'ilford')
  assert.ok(!preview.ops.some(([op]) => op === 'gradient'))
  const writes = preview.ops.filter(([op]) => op === 'write')
  assert.ok(writes.length >= 2)
  assert.ok(writes.every(([, , , pixels]) => new Set(pixels.slice(12, 15)).size === 1))
  assert.equal(haptics(), 5)
  await instance.onPreviewLarge()
  assert.equal(exports[0].canvas.width, preview.width * 2)
})

test('九格切组与换片基共用两路预览解码，逐格绘制，正式冲印只用原图', async () => {
  const photos = candidates(18).map((photo, i) => ({ ...photo, thumbnail: `https://media.test/thumb-${i}.jpg` }))
  const f = filmFixture(photos)
  const pending = []
  let peak = 0
  f.preview.createImage = () => ({ width: 600, height: 400,
    set src(value) {
      this.path = value
      pending.push(() => this.onload())
      peak = Math.max(peak, pending.length)
    }, get src() { return this.path },
  })
  await tick()
  assert.equal(pending.length, 2)
  f.instance.onNextGroup()
  f.instance.onStock(tap({ stock: 'warm' }))
  await tick()
  for (let n = 0; n < 20 && pending.length; n++) {
    pending.shift()()
    await tick()
  }
  assert.equal(peak, 2)
  assert.equal(f.instance.data.loading, false)
  const drawn = canvas => canvas.ops.filter(([op]) => op === 'image').map(op => op[1]).sort()
  const paths = prefix => Array.from({ length: 9 }, (_, i) => `/local/${prefix}${9 + i}.jpg`).sort()
  assert.deepEqual(drawn(f.preview), paths('thumb-'))
  await f.instance.onSave()
  assert.deepEqual(drawn(f.print), paths(''))
})

test('大图预览降采样，压缩失败回退本地原件，存图不复用小图', async () => {
  const f = filmFixture(candidates(2), { wx: {
    getImageInfo({ src, success }) { success({ path: '/local/' + src.split('/').at(-1), width: 3024, height: 4032 }) },
    compressImage({ src, compressedHeight, success, fail }) {
      if (src.endsWith('1.jpg')) return fail()
      success({ tempFilePath: `/local/small-${compressedHeight}.jpg` })
    },
  } })
  await tick()
  const images = canvas => canvas.ops.filter(([op]) => op === 'image').map(op => op[1]).sort()
  assert.deepEqual(images(f.preview), ['/local/1.jpg', '/local/small-900.jpg'])
  await f.instance.onSave()
  assert.deepEqual(images(f.print), ['/local/0.jpg', '/local/1.jpg'])
})

test('高清坏格直接指明格号，普通保存不复用已确认的残片', async () => {
  const f = filmFixture(candidates(3), { failDraw: image => image.src.endsWith('/1.jpg') })
  await tick()
  await f.instance.onPreviewLarge()
  assert.ok(f.notes.includes('第 2 格未冲印成功，请重试或确认保留空格'))
  const button = nodes(renderFixture()(film)(f.instance.data)).find(node => node.attr?.bindtap === 'onPreviewLarge')
  assert.match(JSON.stringify(button), /重试冲印/)
  assert.equal(f.exports.length, 0)
  await f.instance.onSaveWithBlanks(tap({ token: f.instance.data.failureToken }))
  await f.instance.onSave()
  assert.equal(f.calls.filter(([op]) => op === 'save').length, 1)
  assert.equal(f.exports.length, 1)
  assert.ok(f.instance.data.failureToken)
})

test('九格完整像素缓冲只处理九个照片槽位', async t => {
  const { instance, preview, print, exports } = filmFixture(candidates(9), { pixelMode: 'full' })
  await tick()
  assert.equal(preview.ops.filter(([op]) => op === 'image').length, 9, '同批冷加载只重绘九格')
  instance.onFilmStock(tap({ filmStock: 'cinestill' }))
  instance.onToggleGrain()
  await tick()
  const start = performance.now()
  await instance.onSave()
  const elapsed = performance.now() - start
  const reads = print.ops.filter(([op]) => op === 'read')
  assert.equal(reads.length, 9)
  assert.ok(reads.every(([, , , width, height]) => width === 304 && height === 320))
  assert.equal(print.ops.filter(([op]) => op === 'write').length, 9)
  assert.deepEqual([exports[0].destWidth, exports[0].destHeight], [1080, 1440])
  t.diagnostic(`九格调色与颗粒实尺寸缓冲，模拟画布与 PNG 回调耗时 ${elapsed.toFixed(1)} ms`)
  assert.ok(elapsed < 1000)
})

test('双版式与双片基重绘预览，同一照片只查一次本地路径', async () => {
  const { instance, preview, print, calls, exports } = filmFixture(candidates(4))
  const selected = (a, b, place = '北海') => instance.inscription([{ date: a, location: '北海' }, { date: b, location: place }])
  assert.equal(selected('2026-12-11', '2026-12-11').dateLabel, '26 12 11')
  assert.equal(selected('2026-12-11', '2026-12-01').dateLabel, 'DEC 2026')
  assert.equal(selected('2026-12-11', '2026-01-01').dateLabel, 'JAN — DEC 2026')
  assert.equal(selected('2026-12-11', '2025-01-01').dateLabel, '2025 — 2026')
  assert.equal(selected('', '2026-02-30').dateLabel, 'OURS FILM')
  assert.equal(selected('', '').location, '北海')
  assert.equal(selected('', '', '上海').location, '')
  await tick()
  assert.deepEqual([preview.width, preview.height], [360, 1080])
  assert.ok(preview.ops.some(op => op[0] === 'rect' && op[1] === '#161413'))
  instance.onLayout(tap({ layout: 'grid' }))
  instance.onStock(tap({ stock: 'warm' }))
  await tick()
  assert.deepEqual([preview.width, preview.height], [540, 675])
  assert.ok(preview.ops.some(op => op[0] === 'rect' && op[1] === '#F6F2EC'))
  await instance.onSave()
  assert.equal(exports.length, 1)
  assert.equal(exports[0].canvas, print)
  assert.deepEqual([exports[0].width, exports[0].height, exports[0].destWidth, exports[0].destHeight, exports[0].fileType],
    [1080, 1350, 1080, 1350, 'png'])
  assert.deepEqual(print.ops.find(op => op[0] === 'rect'), ['rect', '#F6F2EC', 0, 0, 1080, 1350])
  assert.ok(print.ops.some(op => op[0] === 'text' && op[1] === '#9A4A36' && op[2] === '26 12 11'))
  assert.equal(calls.filter(([type]) => type === 'info').length, 4)
})

test('竖版胶片条按导出像素计算齿孔、四格和横竖图居中裁切', async () => {
  const { instance, print, exports } = filmFixture(candidates(4), {
    sizes: { '/local/0.jpg': [1600, 400], '/local/1.jpg': [400, 1600], '/local/2.jpg': [536, 438] },
  })
  await instance.onSave()
  assert.deepEqual([exports[0].destWidth, exports[0].destHeight], [720, 2160])
  const images = print.ops.filter(([type]) => type === 'image')
  assert.deepEqual(images.map(op => op.slice(-4)), [[92, 46, 536, 438], [92, 528, 536, 438], [92, 1010, 536, 438], [92, 1492, 536, 438]])
  const close = (actual, expected) => assert.ok(Math.abs(actual - expected) < 1e-7, `${actual} ≠ ${expected}`)
  const wide = 400 * 536 / 438
  const tall = 400 * 438 / 536
  const expected = [[(1600 - wide) / 2, 0, wide, 400], [0, (1600 - tall) / 2, 400, tall], [0, 0, 536, 438]]
  expected.forEach((crop, i) => crop.forEach((value, j) => close(images[i][j + 2], value)))
  const holes = print.ops.filter(op => op[0] === 'rect' && op[1] === '#655B54')
  assert.ok(holes.length > 50)
  assert.deepEqual(holes.slice(0, 3).map(op => op.slice(2)), [[19, 54, 23, 30], [678, 54, 23, 30], [19, 117, 23, 30]])
  assert.deepEqual(print.ops.filter(op => op[1] === '#DDB578').map(op => op[2]),
    ['OURS 400 · 01A', 'OURS 400 · 02A', 'OURS 400 · 03A', 'OURS 400 · 04A'])
})

test('四宫格各格边距、留白和页脚位置符合尺寸，极宽和极高的原图不拉伸', async () => {
  const { instance, print } = filmFixture(candidates(4), {
    sizes: { '/local/0.jpg': [1, 10000], '/local/1.jpg': [10000, 1] },
  })
  instance.onLayout(tap({ layout: 'grid' }))
  await instance.onSave()
  const images = print.ops.filter(([type]) => type === 'image')
  assert.deepEqual(images.map(op => op.slice(-4)), [[80, 78, 442, 465], [558, 78, 442, 465], [80, 579, 442, 465], [558, 579, 442, 465]])
  for (const [image, sourceWidth, sourceHeight] of [[images[0], 1, 10000], [images[1], 10000, 1]]) {
    const [x, y, width, height] = image.slice(2, 6)
    assert.ok(x >= 0 && x + width <= sourceWidth && y >= 0 && y + height <= sourceHeight)
    assert.ok(Math.abs(width / height - 442 / 465) < 1e-10)
    assert.ok(Math.abs(x + width / 2 - sourceWidth / 2) < 1e-10)
    assert.ok(Math.abs(y + height / 2 - sourceHeight / 2) < 1e-10)
  }
  assert.ok(print.ops.some(op => op[0] === 'text' && op[2] === '午后散步' && op[3] === 80 && op[4] > 1100))
  assert.ok(print.ops.some(op => op[0] === 'text' && op[2] === 'OURS FILM' && op[3] > 713 && op[4] > 1100))
})

test('超过四张可取消、补选、前移和换组，20 张上限与末组循环稳定', async () => {
  const { instance, print, notes } = filmFixture(candidates(22))
  assert.equal(instance.data.candidates.length, 20)
  assert.equal(instance.data.layout, 'nine')
  instance.onLayout(tap({ layout: 'strip' }))
  assert.deepEqual(plain(instance.data.selected), [0, 1, 2, 3])
  instance.onSelectPhoto(tap({ index: 5 }))
  assert.match(notes[0], /先取消一张/)
  instance.onSelectPhoto(tap({ index: 1 }))
  instance.onSelectPhoto(tap({ index: 5 }))
  instance.onMovePhoto(tap({ index: 5 }))
  assert.deepEqual(plain(instance.data.selected), [0, 2, 5, 3])
  assert.deepEqual([0, 2, 5, 3].map(index => instance.data.tray[index].mark), ['①', '②', '③', '④'])
  await instance.onSave()
  assert.deepEqual(print.ops.filter(op => op[0] === 'image').map(op => op[1]), ['/local/0.jpg', '/local/2.jpg', '/local/5.jpg', '/local/3.jpg'])
  instance.onNextGroup()
  assert.deepEqual(plain(instance.data.selected), [4, 5, 6, 7])
  for (let i = 0; i < 4; i++) instance.onNextGroup()
  assert.deepEqual(plain(instance.data.selected), [0, 1, 2, 3])
  const shorter = filmFixture(candidates(6)).instance
  shorter.onLayout(tap({ layout: 'strip' }))
  shorter.onNextGroup()
  assert.deepEqual(plain(shorter.data.selected), [4, 5, 0, 1])
})

test('两张照片可冲印，坏图需明确确认留白，网络与云原图下载路径可回退', async () => {
  const { instance, calls, print, notes, haptics, exports } = filmFixture([
    { url: 'https://media.test/bad-decode.jpg' }, { url: 'cloud://bucket/original.jpg' },
    { url: 'https://media.test/download-only.jpg' },
  ], { signed: 'https://media.test/unavailable.jpg' })
  await tick()
  assert.equal(instance.data.failedCount, 1)
  await instance.onSave()
  assert.deepEqual(print.ops.filter(op => op[0] === 'image').map(op => op[1]), ['/local/cloud-original.jpg', '/local/downloaded.jpg'])
  assert.ok(print.ops.some(op => op[0] === 'rect' && op[1] === '#E7D4BF' && op[3] === 46))
  assert.ok(calls.some(([type]) => type === 'invalidate'))
  assert.equal(calls.filter(([type]) => type === 'cloud-download').length, 1)
  assert.equal(calls.filter(([kind]) => kind === 'save').length, 0)
  assert.equal(exports.length, 0, '未确认的残片不得导出或缓存')
  const blocked = nodes(renderFixture()(film)(instance.data))
  assert.match(JSON.stringify(blocked), /第 1 格未冲印成功/)
  assert.match(JSON.stringify(blocked), /重试失败照片/)
  const keep = blocked.find(node => node.attr?.bindtap === 'onSaveWithBlanks')
  assert.match(JSON.stringify(keep), /保留空格保存/)
  const oldToken = keep.attr['data-token']
  instance.onRetryPhotos()
  await tick()
  await instance.onSaveWithBlanks(tap({ token: oldToken }))
  assert.equal(exports.length, 0)
  await instance.onSave()
  assert.equal(exports.length, 0)
  await instance.onSaveWithBlanks(tap({ token: instance.data.failureToken }))
  assert.equal(exports.length, 1)
  assert.equal(calls.filter(([kind]) => kind === 'save').length, 1)
  assert.ok(notes.includes('已保存，1 张未冲印'))
  assert.equal(haptics(), 1)
  const broken = new Set(['/local/2.jpg', '/local/6.jpg'])
  const grid = filmFixture(candidates(9), { failDraw: image => broken.has(image.src) })
  grid.instance.select([0, -1, 2, 3, 4, 5, 6, 7, 8])
  await tick()
  await grid.instance.onPreviewLarge()
  assert.equal(grid.instance.data.failedSlots, '3、7')
  broken.add('/local/4.jpg')
  await grid.instance.onSaveWithBlanks(tap({ token: grid.instance.data.failureToken }))
  assert.equal(grid.instance.data.failedSlots, '3、5、7')
  assert.equal(grid.exports.length, 0, '新增失败格位后旧授权不得生成残片')
  assert.ok(!grid.calls.some(([kind]) => kind === 'save'))
  const two = filmFixture([{ url: '/assets/share-cover.png' }, { url: '/assets/footprint-pin.png' }])
  assert.deepEqual(plain(two.instance.data.selected), [0, 1])
  await two.instance.onSave()
  assert.deepEqual(two.print.ops.filter(op => op[0] === 'image').map(op => op[1]), ['/assets/share-cover.png', '/assets/footprint-pin.png'])
  assert.equal(two.print.ops.filter(op => op[0] === 'rect' && op[1] === '#E7D4BF').length, 0)
  two.instance.onLayout(tap({ layout: 'grid' }))
  await two.instance.onSave()
  assert.equal(two.print.ops.filter(op => op[0] === 'rect' && op[1] === '#E7D4BF').length, 2)
  const tree = JSON.stringify(renderFixture()(film)(two.instance.data))
  assert.match(tree, /已选 2 \/ 4 格 · 留白 2 格/)
  assert.doesNotMatch(tree, /加载失败/)
})

test('相册拒权提示后可开设置并重试同一张 PNG，取消或再次拒绝会停止', async () => {
  const opened = filmFixture(candidates(2), { reject: true })
  await opened.instance.onSave()
  assert.deepEqual(opened.calls.filter(([type]) => ['save', 'modal', 'setting'].includes(type)), [
    ['save', '/tmp/film.png'], ['modal', '允许保存到相册'], ['setting'], ['save', '/tmp/film.png'],
  ])
  assert.equal(opened.exports.length, 1)
  assert.equal(opened.instance.data.busy, false)
  assert.deepEqual(opened.notes, ['已冲印并存入相册'])
  for (const options of [{ confirm: false }, { granted: false }]) {
    const refused = filmFixture(candidates(2), { reject: true, ...options })
    await refused.instance.onSave()
    assert.equal(refused.calls.filter(([type]) => type === 'save').length, 1)
    assert.equal(refused.calls.filter(([type]) => type === 'setting').length, options.confirm === false ? 0 : 1)
    assert.equal(refused.instance.data.busy, false)
    assert.equal(refused.haptics(), 0)
  }
})

test('胶片预览使用正式画布，连点只开一次，失败后发取消事件且可重试', async () => {
  const previews = []
  const f = filmFixture(candidates(2), { wx: { previewImage: options => previews.push(options) } })
  await tick()
  const first = f.instance.onPreviewLarge()
  await f.instance.onPreviewLarge()
  await tick()
  assert.equal(previews.length, 1)
  assert.equal(f.exports[0].canvas, f.print)
  assert.equal(f.exports[0].fileType, 'png')
  assert.equal(previews[0].current, '/tmp/film.png')
  assert.deepEqual(Array.from(previews[0].urls), ['/tmp/film.png'])
  assert.deepEqual(f.events, ['ready', 'previewstart'])
  previews[0].fail({ errMsg: 'previewImage:fail cancel' })
  await first
  assert.deepEqual(f.events, ['ready', 'previewstart', 'previewcancel'])
  const second = f.instance.onPreviewLarge()
  await tick()
  previews[1].success()
  await second
  assert.equal(f.instance.data.opened, true)
  assert.equal(f.instance.data.previewing, false)
  assert.deepEqual(f.notes, [])
  const ops = f.print.ops.length
  await f.instance.onSave()
  assert.equal(f.exports.length, 1)
  assert.equal(f.print.ops.length, ops)
  f.instance.onToggleGrain()
  await tick()
  await f.instance.onSave()
  assert.equal(f.exports.length, 2)
})

test('相册主动取消在首次及授权后重试均静默', async () => {
  for (const denyFirst of [false, true]) {
    let saves = 0
    const f = filmFixture(candidates(2), { wx: { saveImageToPhotosAlbum({ fail }) {
      const message = ++saves === 1 && denyFirst ? 'auth deny' : 'CANCEL'
      fail({ errMsg: 'saveImageToPhotosAlbum:fail ' + message })
    } } })
    await f.instance.onSave()
    assert.equal(saves, denyFirst ? 2 : 1)
    assert.deepEqual(f.notes, [])
    assert.equal(f.instance.data.busy, false)
  }
})

test('未选入托盘过期图按原文件 ID 续签一次，过期回执不碰下一抽屉', async () => {
  const photos = [...candidates(9), { fileID: 'cloud://tenth', url: 'https://media.test/expired.jpg' }]
  let finishSigning
  const f = filmFixture(photos, { signed: () => new Promise(resolve => { finishSigning = resolve }) })
  await tick()
  const event = tap({ index: 9, src: photos[9].url })
  const first = f.instance.onThumbnailError(event)
  await f.instance.onThumbnailError(event)
  finishSigning('https://media.test/fresh.jpg')
  await first
  assert.equal(f.instance.data.tray[9].url, 'https://media.test/fresh.jpg')
  await f.instance.onThumbnailError(tap({ index: 9, src: 'https://media.test/fresh.jpg' }))
  assert.deepEqual(f.calls.filter(([kind]) => kind === 'sign' || kind === 'invalidate'), [
    ['invalidate', 'cloud://tenth'], ['sign', 'cloud://tenth'],
  ])
  f.instance.startPrint()
  await tick()
  const late = f.instance.onThumbnailError(event)
  f.instance.startPrint()
  finishSigning('https://media.test/stale-response.jpg')
  await late
  assert.equal(f.instance.data.tray[9].url, photos[9].url)
})

test('权限弹窗未结束就关闭时，不会再打开设置或继续保存', async () => {
  let modal
  const { instance, calls } = filmFixture(candidates(2), { reject: true, wx: { showModal: params => { modal = params } } })
  const pending = instance.onSave()
  await tick()
  assert.ok(modal)
  instance.onClose()
  modal.success({ confirm: true })
  await pending
  assert.equal(calls.filter(([type]) => type === 'setting').length, 0)
  assert.equal(calls.filter(([type]) => type === 'save').length, 1)
})

function curatedFixture(items, coverFor, lazyLoadApi = true) {
  let page
  const covers = [], notes = [], listeners = new Set(), clock = testClock()
  const wx = { showToast: ({ title }) => notes.push(title) }
  if (lazyLoadApi) Object.assign(wx, {
    onLazyLoadError: listener => listeners.add(listener),
    offLazyLoadError: listener => listeners.delete(listener),
  })
  const modules = {
    theme: { getThemeStyle: () => '' }, session: { getSession: () => ({ status: 'ready', openid: 'reader', coupleId: 'home', role: 'A' }) },
    'collection-covers': { readCollectionCover(id, version) { covers.push([id, version]); return coverFor(id) } },
  }
  vm.runInNewContext(sources.curated, {
    exports: {}, Page: config => { page = config }, wx, ...clock,
    require: name => modules[name.split('/').at(-1)],
  })
  page.setData = patch => Object.assign(page.data, patch)
  page.reader = JSON.stringify(['reader', 'home', 'A'])
  page.setData({ ready: true, book: { id: 'book', version: 7, title: '我们的秋天', items }, nameA: '小雨', nameB: '阿禾' })
  return { page, covers, notes, listeners, clock }
}

test('合辑需两条照片回忆才显示冲印，入口使用高清原图并保留顺序和落款', async () => {
  const items = [
    { id: 'one', hasPhoto: true, content: '旧路', momentDate: '2026-10-01', location: { name: '北海' } },
    { id: 'hidden', hasPhoto: true, unavailable: true }, { id: 'locked', hasPhoto: true, capsuleLocked: true },
    { id: 'text' }, { id: 'two', hasPhoto: true, momentDate: '2026-10-02', location: { name: '北海' } },
  ]
  const values = {
    one: { original: 'cloud://bucket/one.jpg', src: 'https://media.test/preview.jpg', fileID: 'cloud://bucket/thumb-one.jpg' },
    two: { src: 'https://media.test/two.jpg', fileID: 'cloud://bucket/two.jpg', excerpt: '去看海' },
  }
  const { page, covers } = curatedFixture(items, id => values[id])
  const render = renderFixture()(curated)
  const action = data => nodes(render(data)).find(node => node.attr?.bindtap === 'openFilm')
  assert.ok(action(page.data))
  assert.equal(action({ ...page.data, organizing: true }), undefined)
  assert.equal(action({ ...page.data, picking: true }), undefined)
  assert.equal(action({ ...page.data, book: { ...page.data.book, items: items.slice(0, -1) } }), undefined)
  const curatedConfig = JSON.parse(read(`${curated}.json`))
  assert.equal(path.posix.join(path.posix.dirname(curated), curatedConfig.usingComponents['film-strip-sheet']), film)
  assert.equal(curatedConfig.componentPlaceholder['film-strip-sheet'], 'view')
  await page[action(page.data).attr.bindtap]()
  assert.deepEqual(covers, [['one', 7], ['two', 7]])
  assert.deepEqual(plain(page.data.filmDraft), {
    photos: [
      { id: 'one', fileID: 'cloud://bucket/one.jpg', url: 'cloud://bucket/one.jpg', caption: '旧路', date: '2026-10-01', location: '北海' },
      { id: 'two', fileID: 'cloud://bucket/two.jpg', url: 'https://media.test/two.jpg', caption: '去看海', date: '2026-10-02', location: '北海' },
    ],
    title: '我们的秋天', dateLabel: '2026-10-01', location: '北海', authorLine: '小雨 与 阿禾',
  })
  const sheet = nodes(render(page.data)).find(node => node.tag === 'wx-film-strip-sheet')
  assert.equal(sheet.attr.visible, true)
  assert.equal(sheet.attr['bind:close'], 'onFilmClose')
  assert.equal(sheet.attr['bind:ready'], 'onFilmReady')
  assert.equal(page.data.filmLoading, true)
  assert.match(JSON.stringify(render(page.data)), /正在准备冲印/)
  page[sheet.attr['bind:ready']](tap({ filmAttempt: sheet.attr['data-film-attempt'] }))
  assert.equal(page.data.filmLoading, false)
  page.onHide()
  assert.ok(page.data.filmDraft, '打开相册设置时保留草稿')
  page.onUnload()
  assert.equal(page.data.filmDraft, null)
})

test('合辑照片缺失可继续取下一批，离页后的异步响应不会打开抽屉', async () => {
  const items = Array.from({ length: 24 }, (_, index) => ({ id: `item-${index}`, hasPhoto: true }))
  const batch = curatedFixture(items, id => id === 'item-0' ? null : { src: `https://media.test/${id}.jpg` })
  await batch.page.openFilm()
  assert.equal(batch.page.data.filmDraft.photos.length, 20)
  assert.equal(batch.page.data.filmDraft.photos.at(-1).id, 'item-20')
  const finish = []
  const stale = curatedFixture(items.slice(0, 2), () => new Promise(resolve => { finish.push(resolve) }))
  const pending = stale.page.openFilm()
  stale.page.onHide()
  finish.forEach(resolve => resolve({ src: 'https://media.test/latest.jpg' }))
  await pending
  assert.equal(stale.page.data.filmDraft, null)
  assert.equal(stale.page.data.filmLoading, false)
})

test('智能默认版式覆盖全部照片数量边界，12 种组合按指定尺寸输出 PNG', async () => {
  for (const [count, layout, capacity] of [[2, 'duo', 2], [3, 'trio', 3], [4, 'strip', 4], [5, 'strip', 4],
    [6, 'six', 6], [7, 'six', 6], [8, 'six', 6], [9, 'nine', 9], [20, 'nine', 9]]) {
    const { instance } = filmFixture(candidates(count))
    assert.equal(instance.data.layout, layout)
    assert.equal(instance.data.selected.length, capacity)
    instance.onClose()
  }
  const { instance, preview, print, exports } = filmFixture(candidates(20))
  const sizes = [['duo', 900, 1480, 2, 1], ['trio', 720, 1760, 3, 1], ['strip', 720, 2160, 4, 1],
    ['grid', 1080, 1350, 4, 2], ['six', 1080, 1620, 6, 2], ['nine', 1080, 1440, 9, 3]]
  for (const [layout, width, height, capacity, columns] of sizes) {
    instance.onLayout(tap({ layout }))
    assert.equal(instance.data.capacity, capacity)
    assert.deepEqual(plain(instance.data.selected), Array.from({ length: capacity }, (_, index) => index))
    instance.onSelectPhoto(tap({ index: capacity }))
    assert.equal(instance.data.selected.length, capacity)
    for (const [stock, paper] of [['darkroom', '#161413'], ['warm', '#F6F2EC']]) {
      instance.onStock(tap({ stock }))
      await tick()
      assert.deepEqual([preview.width, preview.height], [width / 2, height / 2])
      print.ops.length = 0
      await instance.onSave()
      const { destWidth, destHeight, fileType } = exports.at(-1)
      assert.deepEqual([destWidth, destHeight, fileType], [width, height, 'png'])
      assert.deepEqual(print.ops[0], ['rect', paper, 0, 0, width, height])
      const rendered = print.ops.filter(op => op[0] === 'image').map(op => op.slice(-4))
      assert.equal(rendered.length, capacity)
      assert.equal(new Set(rendered.map(([x]) => x)).size, columns)
      assert.equal(new Set(rendered.map(([, y]) => y)).size, capacity / columns)
      assert.ok(rendered.every(([x, y, w, h]) => x > 0 && y > 0 && x + w < width && y + h < height))
      if (layout === 'trio' || layout === 'strip') {
        const edges = print.ops.filter(op => op[0] === 'text' && /OURS 400/.test(op[2]))
        assert.deepEqual(edges.map(op => op[2]), Array.from({ length: capacity }, (_, index) => `OURS 400 · 0${index + 1}A`))
        for (const x of [19, 678]) assert.ok(print.ops.some(op => op[0] === 'rect' && op[2] === x && op[4] === 23))
      }
      if (layout === 'six') assert.equal(print.ops.filter(op => op[0] === 'text' && /^0[1-6]A$/.test(op[2])).length, 6)
    }
  }
  assert.equal(exports.length, 12)
  assert.equal(instance.data.tray[8].mark, '⑨')
  instance.onNextGroup()
  assert.deepEqual(plain(instance.data.selected), [9, 10, 11, 12, 13, 14, 15, 16, 17])
  instance.onNextGroup()
  assert.deepEqual(plain(instance.data.selected), [18, 19, 0, 1, 2, 3, 4, 5, 6])
  instance.onLayout(tap({ layout: 'duo' }))
  assert.deepEqual(plain(instance.data.selected), [18, 19])
  instance.onMovePhoto(tap({ index: 19 }))
  assert.deepEqual(plain(instance.data.selected), [19, 18])
  instance.onSelectPhoto(tap({ index: 18 }))
  instance.onLayout(tap({ layout: 'nine' }))
  assert.deepEqual(plain(instance.data.selected), [19], '切换版式保留主动留白')
})

test('暖纸空白编号取实际填色和编号墨色，对比度至少 4.5:1', async () => {
  const { instance, print } = filmFixture(candidates(2))
  instance.onLayout(tap({ layout: 'nine' }))
  instance.onStock(tap({ stock: 'warm' }))
  await instance.onSave()
  function luminance(color) {
    return color.slice(1).match(/../g).map(byte => parseInt(byte, 16) / 255)
      .map(srgb => srgb <= 0.04045 ? srgb / 12.92 : ((srgb + 0.055) / 1.055) ** 2.4)
      .reduce((result, channel, index) => result + channel * [0.2126, 0.7152, 0.0722][index], 0)
  }
  const [, ink, , cx, cy] = print.ops.find(op => op[0] === 'text' && op[2] === '03')
  const [, paper] = print.ops.findLast(([type, , x, y, w, h]) => type === 'rect' && x < cx && cx < x + w && y < cy && cy < y + h)
  const contrast = (luminance(paper) + 0.05) / (luminance(ink) + 0.05)
  assert.ok(contrast >= 4.5, `暖纸编号对比度 ${contrast.toFixed(2)}:1`)
})

test('两张全坏、只成功一张、以及导出画布绘制失败都不创建 PNG', async () => {
  const bad = { url: 'https://media.test/bad-decode.jpg' }
  const good = { url: 'https://media.test/valid.jpg' }
  for (const [photos, failures, failDraw] of [[[bad, bad], 2], [[bad, good], 1], [[good, good], 2, () => true]]) {
    const { instance, print, exports, calls, notes } = filmFixture(photos, { failDraw })
    await tick()
    await instance.onSave()
    assert.equal(instance.data.failedCount, failures)
    assert.equal(instance.data.busy, false)
    assert.ok(print.ops.filter(op => op[0] === 'image').length < 2)
    assert.equal(exports.length, 0)
    assert.ok(!calls.some(op => op[0] === 'save'))
    assert.ok(!notes.some(note => note.includes('已冲印')))
    const tree = nodes(renderFixture()(film)(instance.data))
    assert.match(JSON.stringify(tree), new RegExp(`有 ${failures} 张照片加载失败`))
    assert.ok(tree.some(node => node.attr?.bindtap === 'onRetryPhotos'))
    assert.equal(tree.find(node => node.attr?.bindtap === 'onSave').attr.disabled, true)
    assert.equal(tree.find(node => node.attr?.bindtap === 'onPreviewLarge').attr.disabled, true)
    assert.ok(!tree.some(node => node.attr?.bindtap === 'onSaveWithBlanks'))
  }
})

test('首次 setData 回调丢失时 ready 兜底；三次查询失败后可重新加载画布', async () => {
  const clock = testClock()
  const { instance, definition, preview, events, queries } = filmFixture(candidates(2), {
    clock, runReady: true, skipInitialCallback: patch => patch.opened,
    missingCanvas: (id, count) => id === '#film-preview' && count <= 3,
  })
  await tick()
  for (let i = 0; i < 2; i++) {
    clock.fire(40)
    await tick()
  }
  assert.deepEqual(queries, Array(3).fill('#film-preview'))
  assert.deepEqual(events, ['ready'])
  assert.equal(instance.data.canvasError, true)
  assert.equal(instance.data.loading, false)
  const tree = nodes(renderFixture()(film)(instance.data))
  const retry = tree.find(node => node.attr?.bindtap === 'onRetryCanvas')
  assert.match(JSON.stringify(retry), /重新加载画布/)
  instance[retry.attr.bindtap]()
  definition.lifetimes.ready.call(instance)
  await tick()
  assert.equal(queries.length, 4)
  assert.deepEqual(events, ['ready'])
  assert.equal(instance.data.canvasError, false)
  assert.deepEqual([preview.width, preview.height], [450, 740])
  assert.ok(preview.ops.some(op => op[0] === 'image'))
})

test('HTTPS 过期时按各自稳定 fileID 续签，换链不可用时用云下载', async () => {
  const a = 'cloud://bucket/a.jpg', b = 'cloud://bucket/b.jpg'
  const { instance, calls, exports, print } = filmFixture([
    { fileID: a, url: 'https://media.test/unavailable-a.jpg' },
    { fileID: b, url: 'https://media.test/unavailable-b.jpg' },
  ], { signed: id => id === a ? 'https://media.test/renewed-a.jpg' : 'https://media.test/unavailable-b.jpg' })
  await tick()
  assert.equal(instance.data.failedCount, 0)
  assert.deepEqual(plain(instance.data.tray.map(photo => photo.url)), ['/local/renewed-a.jpg', '/local/cloud-original.jpg'])
  await instance.onSave()
  assert.deepEqual(calls.filter(([kind]) => kind === 'invalidate'), [['invalidate', a], ['invalidate', b]])
  assert.deepEqual(calls.filter(([kind]) => kind === 'cloud-download'), [['cloud-download', b]])
  assert.ok(calls.some(op => op[0] === 'info' && op[1] === 'https://media.test/renewed-a.jpg'))
  assert.deepEqual(print.ops.filter(op => op[0] === 'image').map(op => op[1]), ['/local/renewed-a.jpg', '/local/cloud-original.jpg'])
  assert.equal(exports.length, 1)
})

test('冲印导出与相册保存分别超时可恢复，迟到的成功回调不报成功', async () => {
  for (const [api, time, message] of [['canvasToTempFilePath', 10_000, '生成胶片超时'], ['saveImageToPhotosAlbum', 12_000, '保存到相册超时']]) {
    const clock = testClock()
    let finish
    let calls = 0
    const fixture = filmFixture(candidates(2), { clock, wx: {
      [api]: params => { if (++calls === 1) finish = params.success; else params.success({ tempFilePath: '/tmp/retry.png' }) },
    } })
    await tick()
    const pending = fixture.instance.onSave()
    await tick()
    assert.equal(fixture.instance.data.busy, true)
    assert.equal(clock.has(time), true)
    clock.fire(time)
    await pending
    assert.equal(fixture.instance.data.busy, false)
    finish({ tempFilePath: '/tmp/late.png' })
    await tick()
    assert.equal(fixture.haptics(), 0)
    assert.match(fixture.notes.at(-1), new RegExp(message))
    await fixture.instance.onSave()
    assert.equal(fixture.haptics(), 1)
    assert.equal(calls, 2)
  }
})

test('宿主返回无权限关键字的错误时，getSetting 可识别拒权并重试保存', async () => {
  let checks = 0
  let saves = 0
  const { instance, calls, notes } = filmFixture(candidates(2), { wx: {
    saveImageToPhotosAlbum({ success, fail }) { if (++saves === 1) fail({ errMsg: 'saveImageToPhotosAlbum:fail native 130200' }); else success() },
    getSetting({ success }) { checks++; success({ authSetting: { 'scope.writePhotosAlbum': false } }) },
  } })
  await instance.onSave()
  assert.equal(checks, 1)
  assert.equal(saves, 2)
  assert.ok(calls.some(([kind]) => kind === 'modal'))
  assert.deepEqual(notes, ['已冲印并存入相册'])
})

test('封面服务把对应的稳定 ID 随签名地址透出，并继续保留原图字段', async () => {
  const clock = testClock()
  const exported = {}
  const signed = 'https://media.test/thumb.jpg'
  const fileID = 'cloud://bucket/thumb.jpg'
  const original = 'cloud://bucket/original.jpg'
  const defaultSource = 'cloud://bucket/legacy.jpg'
  const session = { status: 'ready', openid: 'reader', coupleId: 'home', role: 'A' }
  const modules = {
    'cloud-api': { callOurs: async () => [
      { id: 'signed', excerpt: '旧路', src: signed, fileID, original },
      { id: 'legacy', excerpt: '旧路', src: defaultSource },
      { id: 'fallback', excerpt: '旧路', src: fileID, original },
    ] },
    session: { getSession: () => session, captureCoupleWriteSession: () => ({ coupleId: 'home', getCurrent: () => session }) },
    'cloud-url-cache': { resolveCloudUrls: async () => ({ [defaultSource]: 'https://media.test/legacy.jpg' }), seedCachedUrls() {} },
  }
  vm.runInNewContext(sources.covers, { exports: exported, ...clock, require: name => modules[name.split('/').at(-1)] })
  const results = ['signed', 'legacy', 'fallback'].map(id => exported.readCollectionCover(id, 1))
  clock.fire(24)
  const [signedCover, legacy, fallback] = await Promise.all(results)
  assert.equal(signedCover.fileID, fileID)
  assert.deepEqual(plain(signedCover), { excerpt: '旧路', src: signed, stored: true, original })
  assert.equal(legacy.fileID, defaultSource)
  assert.equal(legacy.src, 'https://media.test/legacy.jpg')
  assert.equal(fallback.fileID, original)
  assert.equal(fallback.src, original)
})

test('合辑只处理冲印分包失败，释放准备锁并让新一轮 ready 完成', async () => {
  const items = ['a', 'b'].map(id => ({ id, hasPhoto: true }))
  const { page, listeners, clock } = curatedFixture(items, id => ({ src: `https://media.test/${id}.jpg` }))
  await page.openFilm()
  const firstAttempt = page.data.filmAttempt
  const [notify] = listeners
  notify({ type: 'subpackage', subpackage: ['pages/moment-detail-extra', { name: 'compose', root: 'pages/compose' }] })
  assert.equal(page.data.filmLoading, true)
  assert.equal(clock.has(8000), true)
  notify({ type: 'subpackage', subpackage: [{ root: 'pages/moment-detail/' }], errMsg: 'loadSubpackage: fail' })
  assert.equal(page.filmRequest, null)
  assert.equal(page.data.filmDraft, null)
  assert.equal(page.data.filmLoading, false)
  assert.equal(listeners.size, 0)
  assert.equal(clock.has(8000), false)
  const tree = nodes(renderFixture()(curated)(page.data))
  const retry = tree.find(node => node.attr?.class === 'reader-film-error')
  assert.match(JSON.stringify(retry), /冲印组件加载失败，点击重试/)
  await page[retry.attr.bindtap]()
  notify({ type: 'subpackage', subpackage: ['moment-detail'] })
  page.onFilmReady(tap({ filmAttempt: firstAttempt }))
  assert.equal(page.data.filmLoading, true, '旧尝试的回调不能解除新准备态')
  page.onFilmReady(tap({ filmAttempt: page.data.filmAttempt }))
  assert.equal(page.filmRequest, null)
  assert.equal(page.data.filmLoading, false)
  assert.equal(page.data.filmError, '')
  assert.ok(page.data.filmDraft)
  assert.equal(listeners.size, 0)
  assert.equal(clock.has(8000), false)
})

test('宿主无懒加载错误事件时，合辑超时可重新挂载，离页会取消超时', async () => {
  const items = ['a', 'b'].map(id => ({ id, hasPhoto: true }))
  const { page, clock } = curatedFixture(items, id => ({ src: `https://media.test/${id}.jpg` }), false)
  await page.openFilm()
  assert.ok(page.data.filmDraft)
  clock.fire(8000)
  assert.equal(page.data.filmError, '冲印组件加载失败，点击重试')
  assert.equal(page.data.filmDraft, null)
  assert.equal(page.data.filmLoading, false)
  await page.openFilm()
  assert.equal(page.data.filmError, '')
  assert.equal(page.data.filmLoading, true)
  page.onHide()
  assert.equal(clock.has(8000), false)
  assert.equal(page.data.filmDraft, null)
})


test('原照片优先、直接替换与交换、换组可撤销，复开清缓存', async () => {
  const f = filmFixture(candidates(10), { initialIndex: 6 })
  const p = f.instance
  assert.equal(p.data.trayIndex, 6)
  assert.deepEqual(plain(p.data.selected.slice(0, 5)), [6, 7, 8, 9, 0])
  p.onLayout(tap({ layout: 'grid' }))
  p.onSlot(tap({ slot: 2 }))
  p.onSelectPhoto(tap({ index: 4 }))
  p.onSlot(tap({ slot: 1 }))
  p.onSelectPhoto(tap({ index: 6 }))
  p.onNextGroup()
  p.onUndoGroup()
  assert.deepEqual(plain(p.data.selected), [7, 6, 4, 9])
  await tick()
  await p.onSave()
  assert.ok(f.print.ops.some(([op, angle]) => op === 'rotate' && angle === -1.5 * Math.PI / 180))
  p.onClose()
  p.startPrint()
  await tick()
  await p.onSave()
  assert.equal(f.exports.length, 2)
  assert.equal(1256 - (f.print.ops.filter(([op]) => op === 'image').at(-1).at(-3) + 320), 82)
})

test('末格可单独填入，六格编号线为 26px，长标题保留完整字素', async () => {
  const f = filmFixture(candidates(3))
  const p = f.instance
  p.properties.title = '，' + '春'.repeat(35) + '👨‍👩‍👧‍👦' + '夏'.repeat(20)
  p.onLayout(tap({ layout: 'six' }))
  p.onSlot(tap({ slot: 5 }))
  p.onSelectPhoto(tap({ index: 1 }))
  assert.equal(p.data.tray[1].order, 6)
  assert.equal(p.data.selectedCount, 3)
  await p.onSave()
  assert.ok(f.print.ops.some(([op, , , , w, h]) => op === 'rect' && w === 26 && h === 2))
  const last = f.print.ops.filter(([op]) => op === 'image').at(-1)
  assert.equal(last[1], '/local/1.jpg')
  assert.deepEqual(last.slice(-4), [556, 968, 468, 354])
  const line = f.print.ops.find(([op, , text]) => op === 'text' && text.includes('春'))[2]
  assert.equal(line, '春'.repeat(35) + '…')
})

test('夜色肩部保留 235+ 层次，颗粒保护黑白两端，暖阳暗角止于 18%', async () => {
  const { instance, print } = filmFixture(candidates(2), { pixelMode: 'sample' })
  const levels = [0, 128, 235, 240, 245, 250, 255]
  print.getContext().getImageData = () => ({ data: Uint8ClampedArray.from(levels.flatMap(v => [v, v, v, 255])) })
  const draw = async filmStock => {
    print.ops.length = 0
    instance.onFilmStock(tap({ filmStock }))
    await instance.onSave()
    return print.ops.find(([op]) => op === 'write')[3].filter((_, i) => i % 4 === 0)
  }
  const red = await draw('cinestill')
  assert.ok(red.slice(2).every((v, i) => i === 0 || v > red[i + 1]))
  assert.equal(red.at(-1), 255)
  instance.onToggleGrain()
  const grains = await draw('original')
  assert.equal(grains[0], 0)
  assert.equal(grains.at(-1), 255)
  await draw('portra')
  assert.match(print.ops.find(([op]) => op === 'gradient')[2].at(-1)[1], /0\.18\)$/)
})

test('小画布可读但正式画布拒读时仍拦截黑白，换照片与版式均重新出图', async () => {
  const f = filmFixture(candidates(5), { pixelMode: 'sample', wx: { previewImage: o => o.success() } })
  const p = f.instance
  await tick()
  p.onFilmStock(tap({ filmStock: 'ilford' }))
  await tick()
  assert.equal(p.data.filmError, '')
  f.print.getContext().getImageData = () => { throw Error('SecurityError') }
  await p.onPreviewLarge()
  assert.match(p.data.filmError, /请切换原色或暖阳胶片/)
  assert.equal(f.exports.length, 0)
  p.onFilmStock(tap({ filmStock: 'original' }))
  await tick()
  await p.onPreviewLarge()
  p.onSlot(tap({ slot: 2 }))
  p.onSelectPhoto(tap({ index: 4 }))
  await tick()
  await p.onPreviewLarge()
  p.onLayout(tap({ layout: 'grid' }))
  await tick()
  await p.onSave()
  assert.deepEqual(f.exports.map(png => png.destWidth), [720, 720, 1080])
})

test('像素读取缺失或拒绝时不导出伪黑白，切回原色恢复', async () => {
  for (const pixelMode of [undefined, 'security']) {
    const f = filmFixture(candidates(2), { pixelMode })
    await tick()
    f.instance.onFilmStock(tap({ filmStock: 'ilford' }))
    await tick()
    assert.equal(f.instance.data.filmError, '当前设备暂不支持银盐黑白，请切换原色或暖阳胶片')
    await f.instance.onSave()
    assert.equal(f.exports.length, 0)
    f.instance.onFilmStock(tap({ filmStock: 'original' }))
    await tick()
    await f.instance.onSave()
    assert.equal(f.exports.length, 1)
  }
})
