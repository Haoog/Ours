const assert = require('node:assert/strict')
const { execFileSync } = require('node:child_process')
const fs = require('node:fs')
const path = require('node:path')
const test = require('node:test')
const vm = require('node:vm')
const ts = require('typescript')

const root = path.join(__dirname, '../miniprogram')
const postcard = 'subpages/curated/components/postcard-sheet/postcard-sheet'
const read = file => fs.readFileSync(path.join(root, file), 'utf8')
const compile = file => ts.transpileModule(read(`${file}.ts`), {
  compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.CommonJS },
}).outputText
const source = compile(postcard)
function exported(file, deps = {}) {
  const exports = {}
  vm.runInNewContext(compile(file), { exports, require: id => deps[id] })
  return exports
}
const theme = exported('services/theme')
const textUtils = exported('utils/truncate-text')
const typography = exported('utils/canvas-text', { './truncate-text': textUtils })
const target = layout => ({ currentTarget: { dataset: { layout } } })
const tick = () => new Promise(resolve => setImmediate(resolve))
const guide = '上方已为锁屏时钟留白'

function canvasFixture(failDraw) {
  let ops = []
  let currentPath = []
  let clip, radius
  const stack = []
  const textWidth = (line, size) => Array.from(line).reduce((width, char) => width + size * (/^[\x00-\x7F]$/.test(char) ? 0.55 : 1), 0)
  const ctx = {
    font: '10px serif', globalAlpha: 1,
    setTransform() { ops = []; clip = undefined },
    fillRect(...rect) { ops.push({ type: 'fillRect', rect, color: this.fillStyle }) },
    strokeRect(...rect) { ops.push({ type: 'strokeRect', rect }) },
    fillText(value, x, y) {
      const size = parseFloat(this.font)
      ops.push({ type: 'text', value, size, align: this.textAlign, width: textWidth(value, size), x, y, color: this.fillStyle })
    },
    measureText(value) { return { width: textWidth(value, parseFloat(this.font)) } },
    beginPath() { currentPath = [] },
    moveTo(x, y) { currentPath.push([x, y]) },
    lineTo(x, y) { currentPath.push([x, y]) },
    translate(x, y) { ops.push({ type: 'translate', x, y }) },
    rotate(angle) { ops.push({ type: 'rotate', angle }) },
    ellipse(x, y, rx, ry) { currentPath.push([x - rx, y - ry], [x + rx, y + ry]) },
    arcTo(x, y, nextX, nextY, r) { radius = r; currentPath.push([x, y], [nextX, nextY]) },
    arc(x, y, radius) { currentPath.push([x - radius, y - radius], [x + radius, y + radius]) },
    closePath() {},
    clip() { clip = bounds(currentPath) },
    drawImage(photo, ...rect) {
      if (failDraw(photo.src)) throw new Error('drawImage failed')
      ops.push({ type: 'image', src: photo.src, rect, clip, radius })
    },
    fill() { ops.push({ type: 'fill', bounds: bounds(currentPath), color: this.fillStyle }) },
    stroke() { ops.push({ type: 'stroke', bounds: bounds(currentPath) }) },
    save() { stack.push({ clip, globalAlpha: this.globalAlpha }) },
    restore() {
      const stored = stack.pop()
      clip = stored.clip
      this.globalAlpha = stored.globalAlpha
    },
  }
  function bounds(points) {
    return [Math.min(...points.map(([x]) => x)), Math.min(...points.map(([, y]) => y)),
      Math.max(...points.map(([x]) => x)), Math.max(...points.map(([, y]) => y))]
  }
  return {
    get ops() { return ops }, width: 0, height: 0,
    getContext: () => ctx,
    createImage() {
      return {
        set src(src) {
          this.path = src
          if (src.includes('bad-decode')) return this.onerror()
          const [width, height] = src.includes('portrait') ? [400, 1000] : src.includes('near') ? [690, 604] : [1200, 600]
          Object.assign(this, { width, height })
          this.onload()
        },
        get src() { return this.path },
      }
    },
  }
}

function fixture(properties = {}, options = {}) {
  const canvas = canvasFixture(options.failDraw || (() => false))
  const calls = [], notes = [], events = [], exports = []
  let component
  let themeId = options.themeId || 'lavender'
  let themeListener
  const wx = {
    nextTick: callback => queueMicrotask(callback),
    getImageInfo({ src, success, fail }) {
      calls.push(['imageInfo', src])
      if (src.includes('missing')) return fail()
      if (options.delaySource === src) {
        options.delayed.push(() => success({ path: src }))
        return
      }
      success({ path: src })
    },
    canvasToTempFilePath({ canvas, success, fail, ...params }) {
      assert.equal(typeof fail, 'function')
      exports.push({ ...params, ops: structuredClone(canvas.ops) })
      success({ tempFilePath: '/wallpaper.png' })
    },
    saveImageToPhotosAlbum({ filePath, success, fail }) {
      calls.push(['save', filePath])
      if (options.holdAlbum) return options.holdAlbum.push(success)
      if (options.cancelAlbum) return fail({ errMsg: 'saveImageToPhotosAlbum:fail cancel' })
      success()
    },
    previewImage({ current, success, fail }) {
      calls.push(['preview', current])
      if (options.cancelPreview) return fail({ errMsg: 'previewImage:fail cancel' })
      success()
    },
    showToast({ title }) { notes.push(title) },
    cloud: { downloadFile({ fail }) { fail() } },
  }
  const dependencies = {
    theme: { ...theme, getThemeId: () => themeId, subscribeThemeChange(listener) {
      themeListener = listener
      return () => { themeListener = undefined }
    } },
    date: { todayKey: () => '2026-12-11' },
    'truncate-text': textUtils,
    'canvas-text': typography,
    haptics: { lightHaptic() {} },
    'cloud-url-cache': {
      resolveCloudUrl: async id => { calls.push(['sign', id]); return options.signed?.shift() || '' },
      invalidateCachedUrl: id => calls.push(['invalidate', id]),
    },
  }
  vm.runInNewContext(source, {
    exports: {}, wx, setTimeout, clearTimeout, Component: config => { component = config },
    require: name => dependencies[name.split('/').at(-1)],
  })
  const defaults = { Boolean: false, Number: 0, String: '' }
  const props = Object.fromEntries(Object.entries(component.properties).map(([name, spec]) => [name,
    typeof spec === 'function' ? defaults[spec.name] : spec.value]))
  const instance = {
    ...component.methods, data: structuredClone(component.data),
    properties: { ...props, visible: true, ...properties },
    setData(patch) { Object.assign(this.data, patch) },
    triggerEvent(name) { events.push(name) },
    createSelectorQuery() {
      return { select: id => {
        assert.equal(id, '#postcard-canvas')
        return { node: callback => ({ exec: () => callback({ node: canvas }) }) }
      } }
    },
  }
  function update(patch) {
    Object.assign(instance.properties, patch)
    for (const [fields, observe] of Object.entries(component.observers)) {
      const keys = fields.split(', ')
      if (keys.some(key => Object.hasOwn(patch, key))) observe.call(instance, ...keys.map(key => instance.properties[key]))
    }
  }
  update(instance.properties)
  component.lifetimes.attached.call(instance)
  component.lifetimes.ready.call(instance)
  return { instance, canvas, calls, notes, events, exports, update,
    pick: () => instance.onLayoutChange(target('lockscreen')),
    changeTheme(id) { themeId = id; themeListener?.() },
    detach: () => component.lifetimes.detached.call(instance),
  }
}

let nativeRuntime
function render(instance) {
  if (!nativeRuntime) {
    const installed = '/Applications/wechatwebdevtools.app/Contents/Resources/app.asar.unpacked/node_modules/wcc-exec/wcc'
    const platform = { darwin: 'mac/wcc', linux: 'linux/wcc', win32: 'windows/wcc.exe' }[process.platform]
    const compiler = process.env.WXML_COMPILER || (fs.existsSync(installed) ? installed : require.resolve(`miniprogram-compiler/bin/${platform}`))
    const code = execFileSync(compiler, ['-d', '-cc', '0', `${postcard}.wxml`], { cwd: root, encoding: 'utf8' })
    nativeRuntime = vm.createContext({ window: {}, console })
    vm.runInContext(code, nativeRuntime)
  }
  const tree = vm.runInContext(`$gwx(${JSON.stringify(`${postcard}.wxml`)})(${JSON.stringify({ ...instance.data, ...instance.properties })})`, nativeRuntime)
  const nodes = node => typeof node === 'string' ? [node] : [node, ...(node.children || []).flatMap(nodes)]
  return Array.from(nodes(tree))
}

function checkSafeArea(ops) {
  assert.deepEqual(ops[0].rect, [0, 0, 900, 1950])
  const marks = ops.slice(1)
  assert.ok(marks.length > 0)
  for (const mark of marks) {
    const [top, bottom] = mark.type === 'text' ? [mark.y - mark.size / 2, mark.y + mark.size / 2]
      : mark.type === 'image' ? [mark.clip[1], mark.clip[3]]
        : mark.bounds ? [mark.bounds[1], mark.bounds[3]] : [mark.rect[1] - 1, mark.rect[1] + mark.rect[3] + 1]
    assert.ok(top >= 585 && bottom <= 1950 * 0.89, JSON.stringify(mark))
  }
  assert.ok(!marks.some(({ value }) => value?.includes(guide)))
}

function closeTo(actual, expected) { assert.ok(Math.abs(actual - expected) < 0.001, `${actual} / ${expected}`) }

function luminance(hex) {
  const channels = hex.slice(1).match(/../g).map(part => parseInt(part, 16) / 255)
  return channels.map(value => value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4)
    .reduce((sum, value, index) => sum + value * [0.2126, 0.7152, 0.0722][index], 0)
}

function contrast(a, b) {
  const levels = [luminance(a), luminance(b)].sort((x, y) => y - x)
  return (levels[0] + 0.05) / (levels[1] + 0.05)
}

test('仅回忆与双人模式显示锁屏版式，时钟说明只在抽屉中显示', async () => {
  for (const [mode, count] of [['moment', 3], ['couple', 3], ['recap', 2], ['passport', 0]]) {
    const f = fixture({ mode })
    await tick()
    const initial = render(f.instance)
    assert.equal(initial.filter(node => node.attr?.bindtap === 'onLayoutChange').length, count)
    assert.ok(!initial.includes(guide))
    f.pick()
    assert.equal(f.instance.data.layout, count === 3 ? 'lockscreen' : 'classic')
    const after = render(f.instance)
    assert.equal(after.includes(guide), count === 3)
    assert.equal(after.some(node => node.attr?.['data-layout'] === 'lockscreen' && node.attr.ariaPressed === true), count === 3)
    if (count === 3) {
      f.instance.onLayoutChange(target('editorial'))
      assert.deepEqual([f.canvas.width, f.canvas.height], [750, 1060])
      assert.ok(!render(f.instance).includes(guide))
      f.pick()
      f.update({ mode: 'recap' })
      await tick()
      assert.equal(f.instance.data.layout, 'classic')
    }
    f.detach()
  }
  const css = read(`${postcard}.wxss`)
  assert.match(css, /\.postcard-clock-guide\s*\{[^}]*height:\s*30%[^}]*border-bottom:\s*1px dashed/)
  assert.match(css, /\.postcard-preview--lockscreen\s+\.postcard\s*\{[^}]*1950\s*\/\s*900/)
})

test('回忆 PNG 为 900×1950，横竖图等比居中裁切，顶部预留 585px', async () => {
  for (const [imageUrl, size] of [['landscape.jpg', [1200, 600]], ['portrait.jpg', [400, 1000]]]) {
    const f = fixture({ imageUrl, caption: '晚霞落下的时候我们才到湖边。'.repeat(4), location: '拱桥', moodLabel: '自在', author: '阿禾' })
    f.pick()
    await f.instance.onSave()
    assert.equal(f.exports.length, 1)
    const { ops, ...params } = f.exports[0]
    assert.deepEqual(params, { x: 0, y: 0, width: 900, height: 1950, destWidth: 900, destHeight: 1950, fileType: 'png' })
    checkSafeArea(ops)
    const image = ops.find(({ type }) => type === 'image')
    assert.deepEqual(image.clip, [107, 650, 793, 1254])
    const [x, y, width, height] = image.rect
    closeTo(width / height, size[0] / size[1])
    closeTo(x + width / 2, 450)
    closeTo(y + height / 2, 952)
    assert.ok(width >= 686 && height >= 604)
    assert.equal(ops.filter(({ type, y }) => type === 'text' && y > 1272 && y < 1450).length, 2)
    assert.ok(ops.some(({ value, y }) => value === '拱桥 · 自在' && y < 1560))
    assert.ok(ops.some(({ value, y }) => value === '阿禾' && y === 1700))
    assert.deepEqual(f.calls.at(-1), ['save', '/wallpaper.png'])
  }
})

test('双人壁纸保留成功头像，坏图回退首字，长中文昵称按测宽折行', async () => {
  const youName = '秋天和松果一起走到海边的人'.repeat(2)
  const themName = '黎明路过海上灯塔时的风'.repeat(2)
  const f = fixture({ mode: 'couple', youName, themName, youAvatar: 'portrait.jpg', themAvatar: 'bad-decode.jpg', days: 650, startDate: '2025-03-01' })
  f.pick()
  await f.instance.onPreview()
  assert.equal(f.instance.data.photoFailed, true)
  assert.deepEqual(f.events, ['previewstart'])
  assert.deepEqual(f.calls.at(-1), ['preview', '/wallpaper.png'])
  const { ops, destWidth, destHeight } = f.exports[0]
  assert.deepEqual([destWidth, destHeight], [900, 1950])
  checkSafeArea(ops)
  const images = ops.filter(({ type }) => type === 'image')
  assert.deepEqual(images.map(({ clip }) => clip), [[200, 752, 406, 958]])
  assert.ok(ops.some(({ value, x, y }) => value === '黎' && x === 597 && y === 855))
  assert.ok(ops.some(({ value, size, y }) => value === '650' && size >= 160 && y < 1560))
  const signature = ops.filter(({ type, y }) => type === 'text' && y >= 1650)
  assert.equal(signature.length, 2)
  closeTo(signature[0].y, 1660.8)
  closeTo(signature[1].y, 1700)
  assert.equal(signature.map(({ value }) => value).join('').replace(/\s/g, ''), `${youName}与${themName}`)
  assert.ok(signature.every(({ x, width }) => x === 450 && width <= 724))
})

test('五套实际主题中画布文字对比度达到 4.5:1', async () => {
  const f = fixture({ mode: 'couple', youName: '秋天', themName: '黎明', days: 650, startDate: '2025-03-01' })
  f.pick()
  await tick()
  for (const { id } of theme.THEME_OPTIONS) {
    f.changeTheme(id)
    const { ops } = f.canvas
    const background = ops[0].color
    const initialsBackground = ops.find(({ type }) => type === 'fill').color
    assert.equal(background, theme.getThemeColor('--c-surface', id))
    const texts = ops.filter(({ type }) => type === 'text')
    assert.ok(texts.length >= 5)
    for (const { value, color, y } of texts) {
      const ratio = contrast(color, y === 855 ? initialsBackground : background)
      assert.ok(ratio >= 4.5, `${id} ${value} ${ratio}`)
    }
  }
})

test('提供的照片全坏则拦截预览与保存，文字回忆和无头像双人卡仍可导出', async () => {
  for (const [properties, options] of [
    [{ imageUrl: 'missing.jpg' }, {}],
    [{ imageUrl: 'draw-error.jpg' }, { failDraw: () => true }],
    [{ mode: 'couple', youAvatar: 'missing.jpg', themAvatar: 'bad-decode.jpg' }, {}],
  ]) {
    const f = fixture(properties, options)
    f.pick()
    await f.instance.onSave()
    await f.instance.onPreview()
    assert.equal(f.exports.length, 0)
    assert.equal(f.instance.data.photoFailed, true)
    assert.deepEqual(f.notes, ['照片未加载，请重试', '照片未加载，请重试'])
    assert.equal(f.instance.data.busy, '')
    assert.deepEqual(f.events, [])
  }
  for (const properties of [{ caption: '只记下这句话' }, { mode: 'couple', youName: '小雨', themName: '阿禾' }]) {
    const f = fixture(properties)
    f.pick()
    await f.instance.onSave()
    assert.equal(f.instance.data.photoFailed, false)
    assert.equal(f.exports.length, 1)
    checkSafeArea(f.exports[0].ops)
  }
})

test('关闭后重新打开时，旧照片回执和旧导出都不会覆盖新壁纸', async () => {
  const delayed = []
  const f = fixture({ imageUrl: 'old.jpg' }, { delaySource: 'old.jpg', delayed })
  f.pick()
  const oldSave = f.instance.onSave()
  await tick()
  assert.equal(delayed.length, 1)
  const component = JSON.parse(read(`${postcard}.json`))
  assert.equal(component.usingComponents['bottom-sheet'], '/components/bottom-sheet/bottom-sheet')
  f.instance.onClose()
  f.update({ visible: false })
  f.update({ visible: true, imageUrl: 'new.jpg' })
  f.pick()
  await f.instance.onSave()
  delayed[0]()
  await oldSave
  assert.deepEqual(f.events, ['close'])
  assert.equal(f.exports.length, 1)
  assert.deepEqual(f.canvas.ops.filter(({ type }) => type === 'image').map(({ src }) => src), ['new.jpg'])
  assert.equal(f.instance.data.busy, '')
  f.detach()
})

test('失效云图续签，取消相册不弹错误，原生预览失败仍发恢复事件', async () => {
  const fileID = 'cloud://space/cover.jpg'
  const f = fixture({ imageUrl: fileID }, { signed: ['missing.jpg', 'renewed.jpg'], cancelAlbum: true, cancelPreview: true })
  f.pick()
  await f.instance.onSave()
  assert.deepEqual(f.calls.slice(0, 5), [
    ['sign', fileID], ['imageInfo', 'missing.jpg'], ['invalidate', fileID], ['sign', fileID], ['imageInfo', 'renewed.jpg'],
  ])
  assert.deepEqual(f.notes, [])
  assert.equal(f.instance.data.busy, '')
  await f.instance.onPreview()
  assert.deepEqual(f.events, ['previewstart', 'previewcancel'])
  assert.equal(f.exports.length, 2)
  f.instance.onClose()
  f.update({ visible: false })
  assert.equal(f.instance.data.layout, 'classic')
  assert.deepEqual(f.events, ['previewstart', 'previewcancel', 'close'])
})

test('共享排印源码小于 1.5 KB，Emoji 字素、组合音标、标点与末行省略可共存', () => {
  assert.ok(Buffer.byteLength(read('utils/canvas-text.ts')) < 1500)
  const { fitText, wrapText } = typography
  const segmenter = new Intl.Segmenter('zh', { granularity: 'grapheme' })
  const width = s => Array.from(segmenter.segment(s)).length
  for (const unit of ['👨‍👩‍👧‍👦', '👩🏽‍🚀', '🇨🇳', 'e\u0301', '1️⃣']) {
    assert.equal(fitText(width, unit + '甲乙丙', 2), unit + '…')
    assert.equal(fitText(width, unit + '甲乙丙', 3, '..'), unit + '..')
    assert.deepEqual(Array.from(wrapText(width, '甲乙' + unit + '丙丁戊', 2, 2)), ['甲乙', unit + '…'])
  }
  assert.equal(fitText(width, '甲乙', 0), '')
  assert.equal(fitText(width, '甲乙，丙', 3), '甲乙…')
  assert.deepEqual(Array.from(wrapText(width, '（甲，乙', 2, 3)), ['（', '甲，', '乙'])
  assert.deepEqual(Array.from(wrapText(width, '甲，乙', 1, 3)), ['…'])
  assert.deepEqual(Array.from(wrapText(width, '山海月。》', 4, 2)), ['山海', '月。》'])
  assert.deepEqual(Array.from(wrapText(width, '山海湖，月', 3, 2)), ['山海', '湖，月'])
  assert.deepEqual(Array.from(wrapText(width, '山海《月》', 3, 2)), ['山海', '《月》'])
  assert.deepEqual(Array.from(wrapText(width, '山海\r\n月\n潮', 3, 2)), ['山海', '月…'])
  assert.deepEqual(Array.from(wrapText(width, '甲乙', 2, 0)), [])
})

const bound = (f, name) => render(f.instance).filter(node => node.attr?.bindtap === name)
function click(f, node, key) {
  assert.ok(node && !node.attr.disabled)
  f.instance[node.attr.bindtap]({ currentTarget: { dataset: { [key]: node.attr['data-' + key] } } })
}

test('锁屏两轴的首中尾裁切和完整留边与导出逐档一致，近比例及双人卡不显示胶囊', async () => {
  for (const [imageUrl, labels, natural] of [
    ['landscape.jpg', ['偏左', '居中', '偏右', '完整'], [1200, 600]],
    ['portrait.jpg', ['偏上', '居中', '偏下', '完整'], [400, 1000]],
  ]) {
    const f = fixture({ imageUrl, author: '名字'.repeat(40) })
    f.pick()
    await tick()
    assert.deepEqual(bound(f, 'onCrop').map(node => node.children.join('')), labels)
    assert.ok(render(f.instance).some(n => n.attr?.class === 'postcard-bottom-guide'))
    for (let i = 0; i < 4; i++) {
      click(f, bound(f, 'onCrop')[i], 'crop')
      assert.equal(bound(f, 'onCrop')[i].attr.ariaPressed, true)
      const preview = structuredClone(f.canvas.ops)
      await f.instance.onSave()
      const { ops, destWidth, destHeight } = f.exports[i]
      assert.deepEqual(ops, preview)
      assert.deepEqual([destWidth, destHeight], [900, 1950])
      checkSafeArea(ops)
      const signature = ops.filter(op => op.type === 'text' && op.y > 1600)
      assert.equal(signature.length, 3)
      closeTo(signature[0].y, 1621.6)
      closeTo(signature[2].y, 1700)
      const image = ops.find(op => op.type === 'image')
      assert.deepEqual(image.clip, [107, 650, 793, 1254])
      const [x, y, w, h] = image.rect
      closeTo(w / h, natural[0] / natural[1])
      if (i === 3) {
        closeTo(x + w / 2, 450)
        closeTo(y + h / 2, 952)
        assert.ok(w <= 686 && h <= 604 && (w === 686 || h === 604))
        assert.ok(ops.some(op => op.type === 'fillRect' && op.rect[0] === 107))
      } else {
        assert.ok(w >= 686 && h >= 604)
        closeTo(x + i * w / 2, 107 + i * 343)
        closeTo(y + i * h / 2, 650 + i * 302)
        closeTo(natural[0] === 1200 ? h : w, natural[0] === 1200 ? 604 : 686)
      }
    }
    f.update({ imageUrl: 'near.jpg' })
    await tick()
    assert.equal(f.instance.data.crop, 1)
    assert.equal(bound(f, 'onCrop').length, 0)
    f.detach()
  }
  const f = fixture({ mode: 'couple', youAvatar: 'portrait.jpg' })
  f.pick()
  await tick()
  assert.equal(bound(f, 'onCrop').length, 0)
  assert.match(read(postcard + '.wxss'), /postcard-bottom-guide\s*\{[^}]*bottom: 11%[^}]*border-top: 1px dashed/)
  f.detach()
})

test('相纸低圆角小日期，信笺左齐与短诗居中，月刊与单帧使用出版眉标', async () => {
  const f = fixture({ imageUrl: 'landscape.jpg', dateLabel: '2026-12-12', author: '小海', caption: '第一行\n第二行' })
  await f.instance.onSave()
  const classic = f.exports[0].ops
  assert.equal(classic.find(op => op.type === 'image').radius, 3)
  assert.ok(classic.some(op => op.size === 10 && op.value.replace(/\s/g, '') === '2026-12-12'))
  assert.ok(classic.some(op => op.value === '第一行' && op.align === 'center'))
  f.instance.onLayoutChange(target('editorial'))
  await f.instance.onSave()
  const editorial = f.exports[1].ops
  assert.equal(editorial.find(op => op.type === 'image').clip[0], 42)
  for (const text of ['回忆明信片', '第一行', '第二行']) {
    assert.ok(editorial.some(op => op.value === text && op.x === 42 && op.align === 'left'))
  }
  const stamp = editorial.filter(op => op.type === 'stroke' && op.bounds[1] >= 477)
  assert.deepEqual(stamp.map(op => op.bounds[2] - op.bounds[0]), [92, 87])
  f.update({ caption: '海风', editionLabel: 'OURS · 城市漫游' })
  await f.instance.onSave()
  assert.ok(f.exports[2].ops.some(op => op.value === '海风' && op.align === 'center' && op.x === 187.5))
  assert.ok(f.exports[2].ops.some(op => op.value === 'OURS · 城市漫游' && op.x === 42))
  const recap = fixture({ mode: 'recap', title: '月度画册明信片', monthLabel: '2026年12月', imageUrl: 'landscape.jpg' })
  await recap.instance.onSave()
  assert.ok(recap.exports[0].ops.some(op => op.value === 'OURS · DEC 2026'))
  assert.ok(!recap.exports[0].ops.some(op => op.value?.includes('明信片')))
  f.detach()
  recap.detach()
})

const cities = Array.from({ length: 10 }, (_, i) => ({ name: '城' + i, count: i + 1, firstDate: '2026-01-01' }))
const centers = ops => ops.filter(op => op.type === 'translate').map(({ x, y }) => [x, y])
const angles = ops => ops.filter(op => op.type === 'rotate').map(op => op.angle)

test('护照 1 至 9 城居中排版、长名换行和按城市固定的微倾角', async () => {
  const f = fixture({ mode: 'passport' })
  await tick()
  assert.ok(f.canvas.ops.some(op => op.value === '旅程从第一枚印章开始'))
  for (let count = 1; count <= 9; count++) {
    f.update({ passportCities: cities.slice(0, count) })
    await f.instance.onSave()
    const { ops } = f.exports.at(-1)
    const points = centers(ops)
    assert.equal(points.length, count)
    assert.equal(bound(f, 'onPassportPage').length, 0)
    assert.ok(angles(ops).every(a => a >= -4 * Math.PI / 180 && a <= 3 * Math.PI / 180))
    if (count === 1) {
      assert.deepEqual(points, [[187.5, 251]])
      assert.deepEqual(ops.find(op => op.type === 'fill').bounds, [-62, -62, 62, 62])
    } else if (count === 2) {
      assert.ok(points[0][0] < 187.5 && points[1][0] > 187.5 && points[0][1] < points[1][1])
    } else {
      const rows = [...new Set(points.map(p => p[1]))]
      assert.equal(rows.length, count === 4 ? 2 : Math.ceil(count / 3))
      for (const y of rows) {
        const xs = points.filter(p => p[1] === y).map(p => p[0])
        assert.equal(xs[0] + xs.at(-1), 375)
        if (count === 4) assert.equal(xs.length, 2)
      }
    }
  }
  const previous = angles(f.canvas.ops)
  assert.ok(new Set(previous).size > 1)
  f.update({ passportCities: cities.slice(0, 9).reverse() })
  assert.deepEqual(angles(f.canvas.ops), previous.reverse())
  f.update({ passportCities: [cities[0], cities[1], { name: '呼和浩特美丽的草原', count: 1 }] })
  const name = f.canvas.ops.filter(op => op.type === 'text' && op.size === 13)
  assert.equal(name.length, 2)
  assert.ok(name.every(op => op.width <= 52))
  assert.ok(name.at(-1).value.endsWith('…'))
  f.detach()
})

test('10 城两页分别保存，防重复提交，返回第一页及重开不残留末页', async () => {
  const options = { holdAlbum: [] }
  const f = fixture({ mode: 'passport', passportCities: cities }, options)
  await tick()
  const buttons = () => bound(f, 'onPassportPage')
  assert.deepEqual(buttons().map(n => !!n.attr.disabled), [true, false])
  assert.ok(render(f.instance).includes('第 1 / 2 页'))
  const save = f.instance.onSave()
  await tick()
  assert.equal(options.holdAlbum.length, 1)
  assert.equal(f.instance.data.busy, 'save')
  assert.ok(buttons().every(node => node.attr.disabled))
  await f.instance.onSave()
  f.instance.onPassportPage({ currentTarget: { dataset: { step: 1 } } })
  assert.equal(f.instance.data.art.page, 1)
  assert.equal(options.holdAlbum.length, 1)
  options.holdAlbum[0]()
  options.holdAlbum = null
  await save
  click(f, buttons()[1], 'step')
  assert.deepEqual(buttons().map(n => !!n.attr.disabled), [false, true])
  assert.ok(render(f.instance).includes('第 2 / 2 页'))
  await f.instance.onSave()
  assert.equal(f.exports.length, 2)
  assert.equal(f.calls.filter(([type]) => type === 'save').length, 2)
  for (const [page, png] of f.exports.entries()) {
    assert.deepEqual([png.destWidth, png.destHeight, png.fileType], [750, 1060, 'png'])
    assert.ok(png.ops.some(op => op.value === '第 ' + (page + 1) + ' / 2 页'))
    assert.deepEqual(png.ops.filter(op => /^城/.test(op.value)).map(op => op.value), cities.slice(page * 9, page * 9 + 9).map(c => c.name))
  }
  assert.deepEqual(centers(f.exports[1].ops), [[187.5, 251]])
  click(f, buttons()[0], 'step')
  assert.deepEqual(centers(f.canvas.ops), centers(f.exports[0].ops))
  click(f, buttons()[1], 'step')
  f.update({ visible: false })
  f.update({ visible: true })
  await tick()
  assert.equal(f.instance.data.art.page, 1)
  f.detach()
})
