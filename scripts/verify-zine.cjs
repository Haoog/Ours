const assert = require('node:assert/strict')
const { execFileSync } = require('node:child_process')
const fs = require('node:fs')
const path = require('node:path')
const test = require('node:test')
const vm = require('node:vm')
const ts = require('typescript')

const root = path.join(__dirname, '../miniprogram')
const page = 'subpages/zine/zine'
const component = 'components/ui-icon/ui-icon'
const installed = '/Applications/wechatwebdevtools.app/Contents/Resources/app.asar.unpacked/node_modules/wcc-exec'
const platform = { darwin: 'mac', linux: 'linux', win32: 'windows' }[process.platform]
const extension = process.platform === 'win32' ? '.exe' : ''
const compilers = process.env.OURS_WECHAT_COMPILER_DIR || (fs.existsSync(installed) ? installed :
  path.dirname(require.resolve(`miniprogram-compiler/bin/${platform}/wcc${extension}`)))
const template = `${page}.wxml`
const compile = (tool, args) => execFileSync(path.join(compilers, tool + extension), args, { cwd: root, encoding: 'utf8' })
const wccArgs = ['-cc', '1', `${template}:1:ui-icon`, template, `${component}.wxml`]
const renderContext = { window: {}, console }
vm.runInNewContext(compile('wcc', ['-d', ...wccArgs]), renderContext)
const render = renderContext.$gwx(template)
const nodes = node => node && typeof node === 'object' ? [node, ...(node.children || []).flatMap(nodes)] : []
const markupText = node => typeof node === 'string' ? node : (node.children || []).map(markupText).join('')
const byTap = (tree, handler) => nodes(tree).filter(node => node.attr?.bindtap === handler)
const byClass = (tree, name) => nodes(tree).find(node => node.attr?.class?.split(/\s+/).includes(name))

function annual(year = 2026, overrides = {}) {
  const first = year === 'all' ? 2023 : year
  const highlights = Array.from({ length: 7 }, (_, index) => ({
    id: `m/${index}?`, date: `${first}-01-0${index + 1}`, caption: `第 ${index + 1} 段回忆`, locationName: '河岸',
    coverFileId: `cloud://space/moments/couple/photos/${index}.jpeg`, coverUrl: `https://photos.invalid/${index}.jpeg`, mood: 'sunny',
  }))
  return {
    year, availableYears: [2023, 2026, 2023],
    couple: { startDate: '2023-01-01', daysTogether: 1418, memberAName: '小琴', memberBName: '阿记' },
    summary: { momentCount: 25, totalChars: 13346, photoCount: 67, voiceCount: 8, videoCount: 9,
      activeDays: 17, activeMonths: 7, wishesFulfilled: 5, anniversaryCount: 1, unlockedCapsuleCount: 4, pendingCapsuleCount: 3 },
    authorSplit: { aCount: 20, bCount: 5, aChars: 3346, bChars: 10000,
      lateNightChampion: { role: 'B', name: '阿记', count: 3 } },
    topCity: { name: '杭州', count: 12 }, topPlaces: [{ name: '河岸', count: 9 }, { name: '银杏路', count: 5 }, { name: '图书馆', count: 3 }],
    topMoods: [{ mood: 'sunny', count: 8 }, { mood: 'healing', count: 4 }, { mood: 'cozy', count: 2 }],
    highlightMoments: highlights, firstMoment: highlights[0], latestMoment: highlights[5], ...overrides,
  }
}

function fixture(options = {}) {
  const calls = [], photos = [], exports = [], saves = [], modals = [], toasts = [], navigations = [], haptics = [], drawings = [], backgrounds = []
  let session = { openid: 'author', coupleId: 'couple', role: options.role || 'A', status: 'ready' }
  let themeId = options.theme || 'lavender'
  let settings = 0
  let writeRevision = 0
  let now = Date.now()
  class Clock extends Date { static now() { return now } }
  let config
  const preview = []
  const printOps = drawings
  const canvas = (kind, drawings = printOps) => {
    const context = {
      save() {}, restore() {}, scale(x, y) { drawings.push(['scale', x, y]) },
      measureText(text) { return { width: Array.from(text).length * Number.parseInt(this.font) } },
      fillText(text, x, y, maxWidth) { drawings.push(['text', text, x, y, maxWidth, this.fillStyle, this.measureText(text).width, parseInt(this.font)]) },
      drawImage(img, ...rect) { drawings.push(['image', img.src, ...rect]) },
      fillRect(x, y, w, h) { drawings.push(['fill', x, y, w, h, this.fillStyle]) },
      strokeRect(x, y, w, h) { drawings.push(['border', x, y, w, h]) },
      getImageData(x, y, width, height) { return { x, y, width, height } },
      putImageData(content, x, y) { drawings.push(['pixels', content, x, y]) },
    }
    return { kind, width: 0, height: 0, getContext: () => context, createImage: () => ({ width: 600, height: options.portrait ? 1000 : 420,
      set src(value) {
        this.path = value
        if (options.decodeFails?.(value)) this.onerror?.()
        else this.onload?.()
      },
      get src() { return this.path },
    }) }
  }
  const native = canvas('native')
  const storage = new Map()
  const wx = {
    setStorageSync: (key, value) => storage.set(key, value),
    getWindowInfo: () => options.windowInfo || ({ windowWidth: 375, statusBarHeight: 44, screenHeight: 812, safeArea: { bottom: 778 } }),
    getMenuButtonBoundingClientRect: () => options.capsule || ({ left: 280, right: 363, width: 83, height: 32, top: 51 }),
    getStorageSync: key => storage.get(key) ?? themeId,
    setNavigationBarColor() {}, setBackgroundColor() {}, setTabBarStyle() {},
    vibrateShort: data => haptics.push(data.type),
    createOffscreenCanvas(info) { exports.push(['create', info]); return canvas('offscreen') },
    createSelectorQuery() {
      return { select(selector) {
        assert.ok(['#zine-export', '#longmark-preview'].includes(selector))
        this.canvas = selector === '#zine-export' ? native : canvas('preview', preview)
        return this
      }, node(callback) { this.callback = callback; return this }, exec() { this.callback({ node: this.canvas }) } }
    },
    getImageInfo({ src, success, fail }) {
      photos.push(src)
      if (options.badUrl === src) return fail({ errMsg: 'expired' })
      success({ path: src.replace('https://photos.invalid/', 'wxfile://') })
    },
    cloud: { downloadFile({ fileID, success, fail }) {
      photos.push(fileID)
      if (options.downloadFails?.(fileID)) return fail({ errMsg: 'expired' })
      success({ tempFilePath: 'wxfile://download.jpeg' })
    } },
    canvasToTempFilePath({ canvas, width, height, destWidth, destHeight, fileType, success, fail }) {
      exports.push(['png', canvas.kind, canvas.width, canvas.height, width, height, destWidth, destHeight, fileType])
      if (options.rejectOffscreen && canvas.kind === 'offscreen') return fail({ errMsg: 'native canvas required' })
      success({ tempFilePath: 'wxfile://year.png' })
    },
    previewImage({ current, urls, success }) {
      assert.deepEqual(Array.from(urls), [current])
      options.proofs.push(current)
      success()
    },
    saveImageToPhotosAlbum({ filePath, success, fail }) {
      saves.push(filePath)
      if (options.saveError) fail({ errMsg: options.saveError })
      else success()
    },
    getSetting: ({ success }) => success({ authSetting: { 'scope.writePhotosAlbum': options.albumSetting } }),
    showModal: data => modals.push(data), openSetting: () => { settings++ }, showToast: data => toasts.push(data),
    setBackgroundColor: ({ backgroundColor, backgroundColorTop, backgroundColorBottom }) => backgrounds.push([backgroundColor, backgroundColorTop, backgroundColorBottom]),
    navigateTo(data) { navigations.push(data.url); options.navigateTo?.(data) }, navigateBack: ({ fail }) => fail(), switchTab: data => navigations.push(data.url),
  }
  const stubs = {
    '../../app': { getAppInstance: () => ({ waitBoot: async () => {} }) },
    '../../services/moments-list-state': { isOpeningMomentsContext: () => false, openMomentsContext: options.openMoments },
    '../../services/date': { todayKey: () => '2026-12-11' },
    '../../services/session': { syncSession: async () => session, getVerifiedReadySession: () => session,
      captureCoupleWriteSession() { const identity = session; return { getCurrent: () => identity === session ? session : null } },
    },
    '../../services/cloud-api': { getHomeWriteRevision: () => writeRevision, async callOurs(action, payload) {
      calls.push([action, payload.coupleId, payload.year])
      return options.read ? options.read(payload.year, payload.coupleId) : annual(payload.year)
    } },
  }
  const loaded = new Map()
  const sandbox = vm.createContext({ wx, console, Date: Clock, setTimeout, clearTimeout, Page: value => { config = value } })
  function load(file) {
    if (loaded.has(file)) return loaded.get(file).exports
    const mod = { exports: {} }
    loaded.set(file, mod)
    const source = ts.transpileModule(fs.readFileSync(file, 'utf8'), { compilerOptions: {
      target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.CommonJS,
    } }).outputText
    const entry = vm.runInContext(`(function(exports, require, module) {${source}\n})`, sandbox, { filename: file })
    entry(mod.exports, name => stubs[name] || load(path.resolve(path.dirname(file), `${name}.ts`)), mod)
    return mod.exports
  }
  const { mapZine, drawZineCard } = load(path.join(root, `${page}.ts`))
  const { fetchAnnualZine, parseZineYear } = load(path.join(root, 'subpages/zine/zine-store.ts'))
  const view = { ...config, data: structuredClone(config.data), setData(patch, ready) {
    for (const [key, value] of Object.entries(patch)) {
      const segments = key.replace(/\[(\d+)\]/g, '.$1').split('.')
      const last = segments.pop()
      segments.reduce((object, segment) => object[segment], this.data)[last] = value
    }
    ready?.()
  } }
  const selectYear = year => view.onYearChange({ detail: { value: String(view.data.yearValues.indexOf(year)) } })
  return { view, preview, mapZine, drawZineCard, fetchAnnualZine, parseZineYear, selectYear, calls, drawings, exports, photos, saves, modals, toasts, navigations, haptics, backgrounds,
    setWriteRevision: revision => { writeRevision = revision }, advanceClock: delta => { now += delta },
    setOwner: coupleId => { session = { ...session, coupleId } }, settingCount: () => settings,
    changeTheme: id => {
      const theme = load(path.join(root, 'services/theme.ts'))
      theme.setTheme(id)
      theme.syncTheme(view)
    }, theme: load(path.join(root, 'services/theme.ts')) }
}

test('微信原生编译普通与调试 WXML，以及包含全局样式的 WXSS', () => {
  assert.match(compile('wcc', wccArgs), /\$gwx/)
  assert.equal(typeof render, 'function')
  assert.match(compile('wcsc', ['-db', '-pc', '2', 'app.wxss', `${page}.wxss`]), /zine__book/)
  const css = fs.readFileSync(path.join(root, page + '.wxss'), 'utf8')
  assert.match(css, /^page\s*{[^}]+background: transparent;/m)
  const config = JSON.parse(fs.readFileSync(path.join(root, `${page}.json`), 'utf8'))
  assert.equal(config.navigationStyle, 'custom')
  assert.equal(config.disableScroll, true)
  assert.equal(config.usingComponents['ui-icon'], `/${component}`)
})

test('云端聚合字段进入六页实编译模板，足迹和心情沿用已有图标', async () => {
  const { view, calls } = fixture()
  await view.onLoad({ year: '2026' })
  const tree = render(view.data)
  const text = markupText(tree)
  assert.deepEqual(calls, [['getAnnualZine', 'couple', 2026]])
  assert.equal(nodes(tree).filter(node => node.tag === 'wx-swiper-item').length, 6)
  const swiper = nodes(tree).find(node => node.tag === 'wx-swiper')
  assert.equal(swiper.attr.vertical, true)
  assert.equal(swiper.attr.disableTouch, false)
  assert.equal(nodes(swiper).filter(node => node.tag === 'wx-scroll-view').length, 0)
  assert.equal(nodes(swiper).filter(node => node.tag === 'wx-view' && node.attr?.class === 'zine-page').length, 6)
  for (const label of ['OURS ANNUAL EDITION', '2026', '小琴 × 阿记', '1,418 天', '数字印记', '13,346', '留存声音',
    '拆封 4 枚', '封存 3 枚', '深夜记录王', '3 篇深夜回忆', '杭州', '河岸', '图书馆', '晴', '治愈',
    '高光画廊', '2026.01.01', '2026.01.06', '预览长签', '保存到相册']) assert.ok(text.includes(label), label)
  assert.deepEqual(Array.from(view.data.art.splits, row => row.aRatio), [80, 25.1])
  const icons = nodes(tree).filter(node => node.tag === 'wx-ui-icon').map(node => node.attr.name)
  assert.deepEqual(icons, ['chevron-left', 'sun', 'sparkles', 'coffee'])
  assert.equal(byTap(tree, 'onHighlight').length, 6)
  assert.equal(byTap(tree, 'onSave').length, 1)
  assert.equal(nodes(tree).some(node => node.attr?.openType === 'share'), false)
  assert.doesNotMatch(text, /NaN|undefined/)
  assert.equal(view.data.headerTop, 45)
  assert.equal(view.data.headerRight, 103)
  assert.equal(view.data.safeBottom, 34)
})

test('当年、历史年、全部时光按年份缓存，点击封面和滑动更新进度', async () => {
  const { view, calls, selectYear, haptics, parseZineYear, navigations } = fixture()
  assert.equal(parseZineYear('2026年'), 2026)
  assert.equal(parseZineYear('2023'), 2023)
  assert.equal(parseZineYear('all'), 'all')
  await view.onLoad({})
  assert.equal(view.data.edition, '2026 年刊')
  view.onCoverNext()
  assert.equal(view.data.pageNumber, '02')
  view.onPageChange({ detail: { current: 5 } })
  view.onPageChange({ detail: { current: 5 } })
  assert.deepEqual(haptics, ['light', 'light'])
  assert.equal(view.data.pageNumber, '06')
  assert.equal(view.data.progress, 100)
  await selectYear(2023)
  assert.equal(view.data.art.volume, 'VOL. 2023')
  assert.equal(view.data.pageNumber, '01')
  await selectYear('all')
  assert.equal(view.data.edition, '全部时光')
  assert.equal(view.data.art.volume, 'VOL. ∞')
  assert.match(markupText(render(view.data)), /我们的时光年鉴/)
  view.onHighlight({ currentTarget: { dataset: { id: 'm/0?' } } })
  assert.deepEqual(navigations, ['/pages/moment-detail/moment-detail?id=m%2F0%3F&fromCurated=1'])
  await selectYear(2026)
  await selectYear(2023)
  assert.deepEqual(calls, [2026, 2023, 'all'].map(year => ['getAnnualZine', 'couple', year]))
})

test('高光与去记录共用导航锁，失败可再点，成功后移交当期六条的顺序', async () => {
  const attempts = [], context = []
  const { view, toasts } = fixture({ navigateTo: options => attempts.push(options) })
  await view.onLoad({})
  const highlight = { currentTarget: { dataset: { id: view.data.art.highlights[1].id } } }
  view.onHighlight(highlight)
  view.onCompose()
  assert.equal(attempts.length, 1)
  attempts[0].fail({ errMsg: 'navigateTo:fail busy' })
  assert.match(toasts[0].title, /请重试/)
  view.onHighlight(highlight)
  attempts[1].success({ eventChannel: { emit: (...args) => context.push(args) } })
  assert.equal(context[0][0], 'curatedBook')
  assert.deepEqual(Array.from(context[0][1].ids), Array.from(view.data.art.highlights, row => row.id))
  assert.equal(context[0][1].ids.length, 6)
  assert.deepEqual(Array.from(context[0][1].owner), ['author', 'A', 'couple'])
  view.onCompose()
  assert.equal(attempts.length, 2)
  const patches = []
  const setData = view.setData
  view.setData = function(patch) { patches.push(patch); setData.call(this, patch) }
  await view.onShow()
  view.onResize()
  assert.equal(patches.some(patch => 'folioHeight' in patch), false)
  view.data.folioHeight--
  view.onResize()
  assert.equal(patches.filter(patch => 'folioHeight' in patch).length, 1)
  view.onCompose()
  assert.equal(attempts[2].url, '/pages/compose/compose')
  attempts[2].fail({})
  view.onCompose()
  assert.equal(attempts.length, 4)
})

test('加载、失败重试及 0 条回忆出口在实编译模板可见', async () => {
  let unavailable = true
  const { view, selectYear, navigations } = fixture({ read: year => {
    if (unavailable) throw new Error('fixture timeout')
    return year === 2023 ? annual(year) : annual(year, { summary: { momentCount: 0 } })
  } })
  const ready = view.onLoad({ year: 'all' })
  assert.ok(byClass(render(view.data), 'zine-skeleton'))
  await ready
  assert.equal(view.data.status, 'error')
  assert.equal(byTap(render(view.data), 'onRetry').length, 1)
  unavailable = false
  await view.onRetry()
  assert.equal(view.data.status, 'empty')
  const empty = render(view.data)
  assert.ok(markupText(empty).includes('这一期还没落笔'))
  assert.ok(markupText(empty).includes('翻翻其他年份'))
  assert.equal(byTap(empty, 'onCompose').length, 1)
  assert.equal(byTap(empty, 'onSave').length, 0)
  view.onCompose()
  assert.deepEqual(navigations, ['/pages/compose/compose'])
  await selectYear(2023)
  assert.equal(view.data.status, 'ready')
})

test('从空态去记一条之后，以写版本差和五分钟到期分别触发静默刷新', async () => {
  let current = annual(2026, { summary: { momentCount: 0 } })
  let fail = false
  const { view, calls, fetchAnnualZine, setWriteRevision, advanceClock, navigations } = fixture({ read: () => {
    if (fail) throw new Error('弱网暂时读不到')
    return current
  } })
  await view.onLoad({ year: '2026' })
  assert.equal(view.data.status, 'empty')
  view.onCompose()
  assert.deepEqual(navigations, ['/pages/compose/compose'])
  await view.onShow()
  assert.equal(calls.length, 1)
  current = annual(2026, { summary: { momentCount: 1, totalChars: 42 } })
  setWriteRevision(1)
  const returned = view.onShow()
  assert.equal(view.data.status, 'empty')
  await returned
  assert.equal(view.data.status, 'ready')
  assert.equal(view.data.art.metrics[0].value, '1')
  view.onNextPage()
  advanceClock(5 * 60 * 1000)
  fail = true
  await view.onShow()
  assert.equal(view.data.status, 'ready')
  assert.equal(view.data.current, 1)
  fail = false
  current = annual(2026, { summary: { momentCount: 1, totalChars: 100 } })
  await view.onShow()
  assert.equal(calls.length, 4)
  assert.equal(view.data.current, 1)
  assert.equal(view.data.art.metrics[1].value, '100')
  current = annual(2026, { summary: { momentCount: 2 } })
  setWriteRevision(2)
  await fetchAnnualZine(2026)
  assert.equal(view.data.art.metrics[0].value, '1')
  await view.onShow()
  assert.equal(view.data.art.metrics[0].value, '2')
  assert.equal(calls.length, 5)
})

test('跨写入的旧特刊回执不能覆盖新版本缓存', async () => {
  let finish
  const older = new Promise(resolve => { finish = resolve })
  let reads = 0
  const { fetchAnnualZine, calls, setWriteRevision } = fixture({ read: () => ++reads === 1 ? older : annual(2026) })
  const pending = fetchAnnualZine(2026)
  setWriteRevision(1)
  const newer = await fetchAnnualZine(2026)
  finish(annual(2026, { summary: { momentCount: 0 } }))
  assert.equal(await pending, newer)
  assert.equal(await fetchAnnualZine(2026), newer)
  assert.equal(calls.length, 2)
})

test('胶囊独占年份可由选择器打开，封存只展示数量且可以切回普通刊', async () => {
  const { view, selectYear, drawings, theme, exports } = fixture({ theme: 'darkroom', read: year => year === 2023 ? annual(year, {
    summary: { momentCount: 0, pendingCapsuleCount: 4 }, highlightMoments: [], firstMoment: null, latestMoment: null,
  }) : annual(year) })
  await view.onLoad({ year: '2026' })
  assert.ok(view.data.yearValues.includes(2023))
  await selectYear(2023)
  assert.equal(view.data.status, 'ready')
  const tree = render(view.data)
  assert.equal(nodes(tree).filter(node => node.tag === 'wx-swiper-item').length, 1)
  assert.match(markupText(tree), /本年已封存 4 枚时光胶囊，静待未来拆封/)
  assert.equal(byTap(tree, 'onHighlight').length, 0)
  assert.equal(byTap(tree, 'onNextPage').length, 0)
  await view.onSave()
  assert.deepEqual(drawings[0], ['fill', 0, 0, 900, 1600, theme.getThemeColor('--c-bg', 'darkroom')])
  assert.ok(drawings.some(item => item[1] === '本年已封存 4 枚时光胶囊，静待未来拆封'))
  assert.equal(drawings.filter(item => item[0] === 'image').length, 0)
  assert.deepEqual(exports.at(-1), ['png', 'offscreen', 900, 1600, 900, 1600, 900, 1600, 'png'])
  await selectYear(2026)
  assert.equal(view.data.pageCount, 6)
})

test('比例条仅双方都有贡献时显示 4rpx 纸色间隔，极小比例不被四舍五入抹掉', async () => {
  const { view, mapZine } = fixture()
  await view.onLoad({ year: '2026' })
  const gaps = () => nodes(render(view.data)).filter(node => node.attr?.class === 'voices__gap').length
  assert.equal(gaps(), 2)
  for (const [aCount, bCount, expected] of [[0, 0, 0], [1, 0, 0], [0, 1, 0], [1, 99999, 1], [99999, 1, 1]]) {
    view.data.art = mapZine(annual(2026, { authorSplit: { aCount, bCount, aChars: 0, bChars: 0 } }))
    assert.equal(gaps(), expected)
  }
  const styles = fs.readFileSync(path.join(root, page + '.wxss'), 'utf8')
  assert.match(styles, /\.voices__gap\s*\{[^}]*flex: 0 0 4rpx;[^}]*background: var\(--z-paper\)/)
  assert.match(styles, /\.voices__a\s*\{[^}]*background: var\(--z-a\)/)
  assert.match(styles, /\.voices__b\s*\{[^}]*background: var\(--z-b\)/)
})

test('窄屏至少五张才放大，四格热区均在 40px 以上且不相交，换图只淡入新格', async () => {
  const windowInfo = { windowWidth: 320, windowHeight: 360, screenHeight: 360, statusBarHeight: 20 }
  const data = annual()
  data.highlightMoments = data.highlightMoments.slice(0, 5)
  const { view, mapZine } = fixture({ windowInfo, read: () => data })
  await view.onLoad({ year: '2026' })
  const styles = fs.readFileSync(path.join(root, page + '.wxss'), 'utf8')
  assert.match(styles, /\.zine--swap \.longmark\s*\{[^}]*width: var\(--z-swap-width\); height: var\(--z-swap-height\)/)
  assert.match(styles, /\.longmark__photo--replaced\s*\{ animation: longmark-replace 150ms/)
  assert.match(styles, /prefers-reduced-motion: reduce[\s\S]*?\.longmark__photo--replaced\s*\{ animation: none/)
  for (const [width, height] of [[320, 360], [320, 568], [360, 640], [375, 812], [390, 844]]) {
    Object.assign(windowInfo, { windowWidth: width, windowHeight: height, screenHeight: height })
    view.onResize()
    const tree = render(view.data)
    assert.ok(byClass(tree, 'zine--swap'))
    const w = view.data.swapWidth
    assert.ok(w >= 125 && w <= 138)
    const slots = byTap(tree, 'onReplaceHighlight')
    assert.equal(slots.length, 4)
    const rects = slots.map(node => {
      const [x, y, dx, dy] = Array.from(node.attr.style.matchAll(/([0-9.]+)%/g), m => Number(m[1]) / 100)
      return [x * w, y * w * 16 / 9, dx * w, dy * w * 16 / 9]
    })
    const minimum = Math.min(...rects.flatMap(rect => rect.slice(2)))
    assert.ok(minimum >= 40 && minimum <= 44)
    rects.forEach(([x, y, dx, dy], i) => {
      for (const [a, b, da, db] of rects.slice(i + 1)) assert.ok(x + dx <= a || a + da <= x || y + dy <= b || b + db <= y)
    })
  }
  const before = view.data.art.slots.map(slot => slot.rect)
  view.onReplaceHighlight({ currentTarget: { dataset: { slot: 2 } } })
  assert.deepEqual(view.data.art.slots.map(slot => slot.rect), before)
  assert.deepEqual(byTap(render(view.data), 'onReplaceHighlight').map(node => node.attr.class.includes('--replaced')), [false, false, true, false])
  windowInfo.windowWidth = 430
  view.onResize()
  assert.ok(!byClass(render(view.data), 'zine--swap'))
  windowInfo.windowWidth = 320
  view.onResize()
  view.data.art = mapZine({ ...data, highlightMoments: data.highlightMoments.slice(0, 4) })
  assert.ok(!byClass(render(view.data), 'zine--swap'))
})

test('320px 短屏每页有纵向滚动窗，画廊热区与翻页按钮不依赖 rpx 下限', async () => {
  const { view } = fixture({ windowInfo: { windowWidth: 320, windowHeight: 360, screenHeight: 360, statusBarHeight: 20,
    safeArea: { bottom: 346 } }, capsule: { left: 230, right: 309, width: 79, height: 30, top: 24 } })
  await view.onLoad({ year: '2026' })
  const tree = render(view.data)
  const folios = nodes(tree).filter(node => node.tag === 'wx-swiper-item')
  assert.equal(folios.length, 6)
  assert.ok(folios.every(folio => nodes(folio).some(node => node.tag === 'wx-scroll-view' && node.attr.scrollY === true)))
  assert.equal(nodes(tree).find(node => node.tag === 'wx-swiper').attr.disableTouch, true)
  assert.ok(byClass(tree, 'zine--compact'))
  assert.match(markupText(folios[1]), /数字印记/)
  assert.equal(byTap(folios[4], 'onHighlight').length, 6)
  const styles = fs.readFileSync(path.join(root, page + '.wxss'), 'utf8')
  assert.match(styles, /\.zine__folio-scroll\s*\{[^}]*height:\s*100%/)
  assert.match(styles, /\.zine--compact button\.zine__turn\s*\{[^}]*background:/)
  assert.match(styles, /button\.gallery__frame\s*\{[^}]*min-height:\s*44px;\s*min-width:\s*44px/)
  assert.match(styles, /grid-template-rows:\s*repeat\(3,\s*minmax\(44px,\s*1fr\)\)/)
  assert.equal(view.data.headerRight, 98)
  assert.equal(view.data.folioHeight, 232)
  assert.equal(byTap(tree, 'onPreviousPage')[0].attr.disabled, true)
  for (let page = 0; page < 7; page++) view.onNextPage()
  assert.equal(view.data.current, 5)
  assert.equal(byTap(render(view.data), 'onNextPage')[0].attr.disabled, true)
  view.onPreviousPage()
  assert.equal(view.data.current, 4)
})

test('559px 窗口保留页内滚动，拉到 560px 后原生竖滑接管且保留当前页', async () => {
  const windowInfo = { windowWidth: 375, windowHeight: 559, screenHeight: 812, statusBarHeight: 44, safeArea: { bottom: 778 } }
  const { view } = fixture({ windowInfo })
  await view.onLoad({ year: '2026' })
  view.onNextPage()
  const folioNodes = () => nodes(render(view.data)).filter(node => node.tag === 'wx-swiper-item').flatMap(nodes)
  assert.equal(view.data.compactLayout, true)
  assert.equal(folioNodes().filter(node => node.tag === 'wx-scroll-view').length, 6)
  windowInfo.windowHeight = 560
  view.onResize()
  assert.equal(view.data.compactLayout, false)
  assert.equal(folioNodes().filter(node => node.tag === 'wx-scroll-view').length, 0)
  assert.equal(folioNodes().filter(node => node.attr?.class === 'zine-page').length, 6)
  assert.equal(view.data.current, 1)
})

test('无深夜、城市、地点、心情与图片时保留六页，并正确展示深夜并列', async () => {
  const bare = annual(2026, { couple: { daysTogether: 0 }, topCity: null, topPlaces: [], topMoods: [],
    highlightMoments: [], firstMoment: null, latestMoment: null,
    authorSplit: { aCount: 0, bCount: 0, aChars: 0, bChars: 0, lateNightChampion: { role: null, name: '', count: 0 } },
  })
  const { view, mapZine, drawings, saves, theme } = fixture({ read: () => bare })
  await view.onLoad({ year: '2026' })
  const tree = render(view.data)
  const text = markupText(tree)
  for (const fallback of ['从两个人的第一页开始', '夜深了，纸页也睡了', '还没有一座城留下名字', '还没有留下具名的地点',
    '这期的心情', '没有装裱进来的照片', '日期未落款']) assert.ok(text.includes(fallback), fallback)
  assert.equal(nodes(tree).filter(node => node.tag === 'wx-swiper-item').length, 6)
  assert.equal(byTap(tree, 'onHighlight').length, 0)
  assert.doesNotMatch(text, /NaN|undefined/)
  await view.onSave()
  assert.equal(drawings.filter(item => item[0] === 'image').length, 0)
  assert.deepEqual(drawings[0], ['fill', 0, 0, 900, 1600, theme.getThemeColor('--c-bg', 'lavender')])
  assert.ok(drawings.some(item => item[1] === '回忆也可以只用字写下'))
  assert.deepEqual(saves, ['wxfile://year.png'])
  const tied = mapZine({ ...bare, authorSplit: { ...bare.authorSplit, lateNightChampion: { role: null, name: '', count: 2 } } })
  assert.equal(tied.lateTitle, '两个人并列')
  assert.equal(tied.lateDetail, '各写了 2 篇深夜回忆')
})

test('地点与心情印章用当前刊的地点、心情及年份交接，失败后解锁', async () => {
  const moments = []
  let placeFail
  const { view, navigations, selectYear, setOwner } = fixture({ navigateTo: options => { placeFail = options.fail },
    openMoments: (context, hooks) => moments.push({ context, hooks }),
  })
  await view.onLoad({ year: '2026' })
  const tree = render(view.data)
  const place = byTap(tree, 'onPlaceStamp')[0]
  const mood = byTap(tree, 'onMoodStamp')[0]
  assert.equal(place.tag, 'wx-button')
  assert.equal(mood.tag, 'wx-button')
  view.onPlaceStamp({ currentTarget: { dataset: { name: place.attr['data-name'] } } })
  view.onMoodStamp({ currentTarget: { dataset: { mood: mood.attr['data-mood'] } } })
  assert.deepEqual(navigations, ['/subpages/map/map?search=' + encodeURIComponent('河岸')])
  assert.equal(moments.length, 0)
  placeFail()
  const event = { currentTarget: { dataset: { mood: mood.attr['data-mood'] } } }
  view.onMoodStamp(event)
  view.onMoodStamp(event)
  assert.equal(moments.length, 1)
  assert.equal(moments[0].context.mood, 'sunny')
  assert.equal(moments[0].context.label, '晴回忆')
  assert.equal(moments[0].context.dateFilter.year, 2026)
  moments[0].hooks.fail()
  await selectYear('all')
  view.onMoodStamp(event)
  assert.equal(moments[1].context.dateFilter, undefined)
  view.onUnload()
  assert.equal(moments[1].context.isCurrent(), true, '切 Tab 后源页卸载也保留交接')
  setOwner('other')
  assert.equal(moments[1].context.isCurrent(), false)
})

test('快速换刊忽略晚到的旧请求，同年去重且换空间后重新取数', async () => {
  let finish
  const waiting = new Promise(resolve => { finish = resolve })
  const { view, fetchAnnualZine, calls, setOwner, selectYear } = fixture({ read: (year, id) =>
    year === 2026 && id === 'couple' ? waiting : annual(year),
  })
  const first = view.onLoad({ year: '2026' })
  const second = fetchAnnualZine(2026)
  await selectYear('all')
  assert.equal(view.data.art.isAll, true)
  finish(annual(2026))
  await Promise.all([first, second])
  assert.equal(view.data.art.isAll, true)
  assert.deepEqual(calls, [['getAnnualZine', 'couple', 2026], ['getAnnualZine', 'couple', 'all']])
  setOwner('other')
  await view.onShow()
  assert.deepEqual(calls.at(-1), ['getAnnualZine', 'other', 'all'])
})

test('长签绘制 900 × 1600 PNG，按顺序挑至多四张图并能从云文件补取', async () => {
  const { view, drawings, photos, exports, saves, toasts } = fixture({ theme: 'darkroom', badUrl: 'https://photos.invalid/1.jpeg' })
  await view.onLoad({ year: '2026' })
  const pending = view.onSave()
  assert.equal(view.data.saving, true)
  await view.onSave()
  await pending
  assert.equal(view.data.saving, false)
  assert.deepEqual({ ...exports[0][1] }, { type: '2d', width: 900, height: 1600 })
  assert.deepEqual(exports[1], ['png', 'offscreen', 900, 1600, 900, 1600, 900, 1600, 'png'])
  assert.deepEqual(saves, ['wxfile://year.png'])
  assert.equal(toasts[0].title, '已保存到相册')
  assert.ok(photos.includes('cloud://space/moments/couple/photos/1.jpeg'))
  assert.deepEqual(drawings.filter(item => item[0] === 'image').map(item => item[1]),
    ['wxfile://0.jpeg', 'wxfile://download.jpeg', 'wxfile://2.jpeg', 'wxfile://3.jpeg'])
  for (const label of ['VOL. 2026', '小琴 × 阿记', '25', '67', '17', '杭州   /   晴', '2026.01.01  —  2026.01.06']) {
    assert.ok(drawings.some(item => item[0] === 'text' && item[1] === label), label)
  }
})

test('有高光但六张图全部失效时不绘制、不导出、不保存，确认重试后恢复', async () => {
  let failPhotos = true
  const { view, drawings, exports, photos, saves, toasts, modals } = fixture({
    decodeFails: () => failPhotos, downloadFails: () => failPhotos,
  })
  await view.onLoad({ year: '2026' })
  await view.onSave()
  assert.equal(view.data.art.highlights.length, 6)
  assert.equal(photos.filter(src => src.startsWith('https://')).length, 2)
  assert.equal(photos.filter(src => src.startsWith('cloud://')).length, 2)
  assert.deepEqual(drawings, [])
  assert.equal(exports.filter(([type]) => type === 'png').length, 0)
  assert.deepEqual(saves, [])
  assert.deepEqual(toasts, [])
  assert.equal(view.data.saving, false)
  assert.equal(modals.length, 1)
  assert.equal(modals[0].content, '高光照片加载失败，请检查网络后重试')
  assert.equal(modals[0].confirmText, '重试')
  modals[0].success({ confirm: false })
  assert.equal(view.data.saving, false)
  failPhotos = false
  modals[0].success({ confirm: true })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(drawings.filter(([type]) => type === 'image').length, 4)
  assert.equal(exports.filter(([type]) => type === 'png').length, 1)
  assert.deepEqual(saves, ['wxfile://year.png'])
  assert.equal(toasts.at(-1).title, '已保存到相册')
})

test('前四张损坏时不得偷偷换成候补照片，保留预览待用户换图', async () => {
  const { view, drawings, exports, saves, modals, photos } = fixture({
    decodeFails: src => !src.endsWith('/4.jpeg'), downloadFails: () => true,
  })
  await view.onLoad({ year: '2026' })
  await view.onSave()
  assert.equal(photos.some(src => /[45]\.jpeg$/.test(src)), false)
  assert.equal(drawings.length, 0)
  assert.equal(exports.filter(([type]) => type === 'png').length, 0)
  assert.equal(saves.length, 0)
  assert.equal(modals.length, 1)
  assert.deepEqual(Array.from(view.data.art.slots, slot => slot.index), [0, 1, 2, 3])
})

test('900 × 1600 长签在首尾各用两行显示超长中文名字并实测所有文字宽度', async () => {
  const { view, exports, drawings } = fixture({ read: () => annual(2026, {
    couple: { daysTogether: 2, memberAName: '甲'.repeat(60), memberBName: '乙'.repeat(75) },
  }) })
  await view.onLoad({ year: '2026' })
  await view.onSave()
  assert.deepEqual(exports[1].slice(2, 8), [900, 1600, 900, 1600, 900, 1600])
  const names = drawings.filter(item => item[0] === 'text' && /^[甲乙]/.test(item[1]))
  assert.deepEqual(names.map(item => item[1][0]), ['甲', '乙', '甲', '乙'])
  assert.ok(names.every(item => item[2] === 450 && item[4] === undefined && item[6] <= 744 && item[1].includes('…')))
  assert.ok(names[1][3] - names[0][3] >= 32 && names[1][3] + 32 < 398)
  assert.ok(names.every(n => n[7] >= 34 && n[7] <= 36))
  assert.ok(names[3][3] - names[2][3] >= 40)
  const gap = drawings.find(d => d[1] === '编者、作者与读者')[3] - names[3][3] - names[3][7]
  assert.ok(gap >= 14 && gap <= 18)
})

test('离屏导出受限时复制像素至页面 Canvas，再执行相册拒权流程', async () => {
  const { view, exports, drawings, modals, settingCount, toasts } = fixture({ rejectOffscreen: true,
    saveError: 'saveImageToPhotosAlbum:fail auth deny' })
  await view.onLoad({ year: 'all' })
  await view.onSave()
  assert.deepEqual(exports.slice(1).map(item => item[1]), ['offscreen', 'native'])
  assert.ok(drawings.some(item => item[0] === 'pixels' && item[1].width === 900 && item[1].height === 1600))
  assert.equal(modals.length, 1)
  assert.equal(modals[0].confirmText, '去设置')
  modals[0].success({ confirm: false })
  assert.equal(settingCount(), 0)
  modals[0].success({ confirm: true })
  assert.equal(settingCount(), 1)
  assert.equal(view.data.saving, false)
  assert.equal(toasts.length, 0)
})

test('展示签名过期后回退同一张图，重复错误不会覆盖回退结果', async () => {
  const { view } = fixture()
  await view.onLoad({ year: '2026' })
  const photo = view.data.art.highlights[0]
  const stale = photo.src
  const error = src => ({ currentTarget: { dataset: { index: 0, src } } })
  view.onPhotoError(error(stale))
  assert.equal(photo.src, photo.fileId)
  view.onPhotoError(error(stale))
  assert.equal(photo.failed, false)
  view.onPhotoError(error(photo.fileId))
  assert.equal(photo.failed, true)
  assert.match(markupText(render(view.data)), /影像待续 · 重试/)
  assert.equal(byTap(render(view.data), 'onRetryPhoto').length, 1)
  view.onRetryPhoto({ currentTarget: { dataset: { index: 0, id: photo.id } } })
  assert.equal(photo.failed, false)
  assert.equal(byTap(render(view.data), 'onHighlight').length, 6)
})

test('五套主题下页面与导出使用同一背景与正文色', async () => {
  const colors = ['lavender', 'peach', 'mint', 'sky', 'darkroom']
  for (const id of colors) {
    const { view, drawings, theme, backgrounds } = fixture({ theme: id })
    await view.onLoad({})
    view.onShow()
    const background = theme.getThemeColor('--c-bg')
    const foreground = theme.getThemeColor('--c-text')
    assert.deepEqual(backgrounds, [[background, background, background]], id)
    const tree = render(view.data)
    assert.ok(byClass(tree, 'zine').attr.style.includes(`--c-bg:${background}`), id)
    await view.onSave()
    assert.ok(drawings.some(item => item[0] === 'fill' && item[1] === 0 && item[2] === 0 && item[3] === 900 && item[4] === 1600 && item[5] === background), id)
    assert.ok(drawings.some(item => item[0] === 'text' && item[1] === 'VOL. 2026' && item[5] === foreground), id)
  }
})


test('尾页换图按 ID 跨刷新保留，缺失的选中图拦截保存', async () => {
  let fail = false
  const { view, drawings, saves, modals } = fixture({ decodeFails: src => fail && src.endsWith('4.jpeg'), downloadFails: () => fail })
  await view.onLoad({ year: '2026' })
  assert.equal(byTap(render(view.data), 'onReplaceHighlight').length, 4)
  view.onReplaceHighlight({ currentTarget: { dataset: { slot: 1 } } })
  await view.loadEdition(2026)
  assert.deepEqual(Array.from(view.data.art.slots, item => item.index), [0, 4, 2, 3])
  await view.onSave()
  assert.deepEqual(drawings.filter(d => d[0] === 'image').map(d => d[1]), ['wxfile://0.jpeg','wxfile://4.jpeg','wxfile://2.jpeg','wxfile://3.jpeg'])
  fail = true
  await view.loadEdition(2026) // 新版次重新解码，不能复用上一次的 PNG
  await view.onSave()
  assert.equal(saves.length, 1)
  assert.equal(modals.length, 1)
})

test('双竖图预览与正式并列矩形逐坐标一致，标题不拆字素、不挤压、不以右标点开行', async () => {
  const { view, drawings } = fixture({ portrait: true, read: () => annual(2026, { highlightMoments: annual(2026).highlightMoments.slice(0, 2) }) })
  await view.onLoad({ year: '2026' })
  const art = view.data.art
  art.title = '春'.repeat(20) + '，👨‍👩‍👧‍👦' + '夏'.repeat(30)
  art.highlights.forEach(({ src }, index) => view.onLongmarkLoad({ currentTarget: { dataset: { src, index } }, detail: { width: 600, height: 1000 } }))
  await view.onSave()
  const rects = drawings.filter(d => d[0] === 'image').map(d => d.slice(-4))
  assert.deepEqual(rects, [[70,572,373,716], [457,572,373,716]])
  art.slots.forEach(({ style }, i) => assert.deepEqual(Array.from(style.matchAll(/([\d.]+)%/g), ([, n], k) => Math.round(n * (k % 2 ? 16 : 9))), rects[i]))
  const texts = drawings.filter(d => d[0] === 'text')
  assert.ok(texts.every(d => d[4] === undefined && !d[1].startsWith('，')))
  assert.ok(texts.some(d => d[1].includes('春，👨‍👩‍👧‍👦')))
})


test('进入尾页使用同一排版函数，缩略文字、颜色、字号测宽与正式成图完全一致', async () => {
  const { view, preview, drawings, photos } = fixture()
  await view.onLoad({ year: '2026' })
  assert.equal(preview.length, 0)
  view.turnPage(5)
  assert.deepEqual(preview[0], ['scale', 0.5, 0.5])
  assert.equal(photos.length, 0)
  await view.onSave()
  const text = ops => ops.filter(d => d[0] === 'text')
  assert.ok(text(preview).length > 10)
  assert.deepEqual(text(preview), text(drawings))
  assert.ok(text(drawings).some(d => d[1] === '25' && d[6] === 108))
})

test('校样与保存共用完整 PNG，自动暗房重绘保页保选图，署名、选图、刊期使缓存失效', async () => {
  const proofs = []
  const { view, preview, exports, saves, changeTheme, selectYear, theme } = fixture({ proofs })
  const prints = () => exports.filter(op => op[0] === 'png').length
  await view.onLoad({})
  view.turnPage(5)
  view.onReplaceHighlight({ currentTarget: { dataset: { slot: 0 } } })
  const ids = () => Array.from(view.data.art.slots, s => s.id)
  const chosen = ids()
  await view.onPreview()
  await view.onSave()
  assert.deepEqual(proofs, ['wxfile://year.png'])
  assert.deepEqual(saves, proofs)
  assert.equal(prints(), 1)
  const start = preview.length
  changeTheme('darkroom')
  view.onThemeBoundary()
  assert.equal(view.data.current, 5)
  assert.deepEqual(ids(), chosen)
  assert.ok(preview.slice(start).some(op => op[0] === 'fill' && op[5] === theme.getThemeColor('--c-bg', 'darkroom')))
  assert.ok(byClass(render(view.data), 'zine--darkroom'))
  await view.onSave()
  assert.equal(prints(), 2)
  view.data.art.names = '新署名'
  await view.onPreview()
  assert.equal(prints(), 3)
  view.onReplaceHighlight({ currentTarget: { dataset: { slot: 0 } } })
  await view.onSave()
  assert.equal(prints(), 4)
  await selectYear(2023)
  await view.onSave()
  assert.equal(prints(), 5)
})

test('导出途中切换暗房和晚到竖图不改本次横排成品', async () => {
  const { view, drawings, saves, theme, changeTheme } = fixture({ portrait: true,
    read: () => annual(2026, { highlightMoments: annual().highlightMoments.slice(0, 2) }) })
  await view.onLoad({})
  view.turnPage(5)
  const pending = view.onSave()
  changeTheme('darkroom')
  view.onThemeBoundary()
  view.data.art.highlights.forEach(({ src }, index) => view.onLongmarkLoad({ currentTarget: { dataset: { src, index } }, detail: { width: 600, height: 1000 } }))
  await pending
  assert.deepEqual(saves, ['wxfile://year.png'])
  assert.equal(drawings[0][5], theme.getThemeColor('--c-bg', 'lavender'))
  assert.deepEqual(drawings.filter(op => op[0] === 'image').map(op => op.slice(-4)), [[70,572,760,351], [70,937,760,351]])
  assert.equal(view.proof, null)
})

test('默认选图中仅一张失败也不得印出占位图，用户换图后才恢复', async () => {
  const { view, saves, modals, drawings } = fixture({ decodeFails: src => src.endsWith('/1.jpeg'), downloadFails: () => true })
  await view.onLoad({})
  await view.onSave()
  assert.equal(saves.length, 0)
  assert.equal(modals.length, 1)
  view.onReplaceHighlight({ currentTarget: { dataset: { slot: 1 } } })
  modals[0].success({ confirm: true })
  assert.equal(view.data.saving, false)
  await view.onSave()
  assert.equal(saves.length, 1)
  assert.deepEqual(drawings.filter(op => op[0] === 'image').map(op => op[1]), ['wxfile://0.jpeg', 'wxfile://4.jpeg', 'wxfile://2.jpeg', 'wxfile://3.jpeg'])
})

test('A/B 固定左右，自称随角色变化，空昵称和同名不影响深夜归属', async () => {
  for (const role of ['A', 'B']) {
    const { view, drawings, mapZine } = fixture({ role, read: () => annual(2026, { couple: {},
      authorSplit: { aCount: 7, bCount: 3, lateNightChampion: { role: 'B', name: '', count: 2 } } }) })
    await view.onLoad({})
    const names = role === 'A' ? '你 × TA' : 'TA × 你'
    assert.equal(view.data.art.names, names)
    assert.equal(view.data.art.lateTitle, role === 'A' ? 'TA' : '你')
    assert.equal(view.data.art.splits[0].aRatio, 70)
    assert.equal(!!byClass(render(view.data), 'zine--viewer-b'), role === 'B')
    await view.onSave()
    assert.equal(drawings.filter(op => op[1] === names).length, 2)
    const same = mapZine(annual(2026, { couple: { memberAName: '月', memberBName: '月' } }), [], role)
    assert.equal(same.lateRole, 'B')
    assert.equal(same.lateTitle, '月')
  }
})

test('后台或切刊后在途印制不得写入相册，重入可以重新印制', async () => {
  for (const action of ['hide', 'year', 'unload']) {
    const { view, saves, selectYear } = fixture()
    await view.onLoad({})
    const pending = view.onSave()
    view.onReplaceHighlight({ currentTarget: { dataset: { slot: 1 } } })
    assert.equal(view.data.art.slots[1].index, 1)
    if (action === 'hide') {
      view.onHide()
      await view.onShow()
    } else if (action === 'year') await selectYear(2023)
    else view.onUnload()
    await pending
    assert.equal(saves.length, 0)
    if (action !== 'unload') {
      assert.equal(view.data.saving, false)
      await view.onSave()
      assert.equal(saves.length, 1)
    }
  }
})

test('自动暗房跨时段只重绘可见末页，已选图不动', async () => {
  const { view, preview, theme, advanceClock } = fixture()
  await view.onLoad({})
  theme.setAutoDarkroomEnabled(true)
  const initial = theme.getThemeId()
  view.turnPage(5)
  const before = preview.length
  const slots = structuredClone(view.data.art.slots)
  for (let i = 0; i < 24 && theme.getThemeId() === initial; i++) advanceClock(3600000)
  assert.notEqual(theme.getThemeId(), initial)
  view.onThemeBoundary()
  assert.equal(view.data.darkroom, theme.getThemeId() === 'darkroom')
  assert.ok(preview.slice(before).some(op => op[0] === 'fill' && op[5] === theme.getThemeColor('--c-bg')))
  assert.deepEqual(structuredClone(view.data.art.slots), slots)
  view.turnPage(4)
  const count = preview.length
  view.onThemeBoundary()
  assert.equal(preview.length, count)
})

test('P8：年度特刊导出两张一组串行解码绘制，首组绘制完成前不启动第二组解码', async () => {
  let stageLog = []
  const { view, photos, drawings, exports, saves } = fixture()
  await view.onLoad({ year: '2026' })
  // Test failure in batch 2 stops export after batch 1 already decoded (2+2, not simultaneous)
  const f2 = fixture({ decodeFails: src => src.endsWith('/2.jpeg'), downloadFails: fileID => fileID.includes('/2.') })
  await f2.view.onLoad({ year: '2026' })
  await f2.view.onSave()
  assert.equal(f2.saves.length, 0)
  assert.equal(f2.modals.length, 1)
  assert.deepEqual(f2.drawings.filter(([type]) => type === 'image').map(item => item[1]), ['wxfile://0.jpeg', 'wxfile://1.jpeg'])
  // Full 4-photo export succeeds sequentially
  await view.onSave()
  assert.equal(saves.length, 1)
  assert.equal(exports.filter(([type]) => type === 'png').length, 1)
  const imageEvents = drawings.filter(([type]) => type === 'image').map(item => item[1])
  assert.deepEqual(imageEvents, ['wxfile://0.jpeg', 'wxfile://1.jpeg', 'wxfile://2.jpeg', 'wxfile://3.jpeg'])
  assert.equal(photos.length, 4)
  void stageLog
})
