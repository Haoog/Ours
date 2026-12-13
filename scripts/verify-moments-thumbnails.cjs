const assert = require('node:assert/strict')
const { execFileSync } = require('node:child_process')
const { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } = require('node:fs')
const { createServer } = require('node:http')
const { once } = require('node:events')
const { tmpdir } = require('node:os')
const path = require('node:path')
const { test } = require('node:test')
const vm = require('node:vm')
const ts = require('typescript')
const { loadCuratedSheet } = require('./curated-sheet-fixture.cjs')

const root = path.join(__dirname, '../miniprogram')
const template = './pages/moments/moments.wxml'
const thumbnailTemplate = './components/thumbnail-image/thumbnail-image.wxml'
const emptyTemplate = './components/empty-state/empty-state.wxml'
const devToolsCompiler = '/Applications/wechatwebdevtools.app/Contents/Resources/app.asar.unpacked/node_modules/wcc-exec/wcc'
const bundledCompiler = { darwin: 'mac/wcc', linux: 'linux/wcc', win32: 'windows/wcc.exe' }[process.platform]
let compiler = process.env.WXML_COMPILER
if (!compiler && process.platform === 'darwin' && existsSync(devToolsCompiler)) compiler = devToolsCompiler
if (!compiler && bundledCompiler) {
  compiler = require.resolve(`miniprogram-compiler/bin/${bundledCompiler}`)
  // npm can unpack the bundled binaries without their executable bit.
  if (process.platform !== 'win32') {
    const mode = statSync(compiler).mode & 0o777
    if ((mode & 0o100) === 0) chmodSync(compiler, mode | 0o100)
  }
}
assert.ok(compiler, 'Set WXML_COMPILER to the path of a WeChat WXML compiler')
const context = vm.createContext({ window: {}, console })
vm.runInContext(execFileSync(compiler, [template, thumbnailTemplate, emptyTemplate], { cwd: root, encoding: 'utf8' }), context)
const render = context.$gwx(template)
const renderThumbnail = context.$gwx(thumbnailTemplate)
const renderEmptyState = context.$gwx(emptyTemplate)
const css = readFileSync(path.join(root, 'pages/moments/moments.wxss'), 'utf8')

const localModules = new Set([
  'services/date', 'services/format', 'utils/async-pool', 'utils/moment-time', 'utils/moments-timeline', 'utils/tags',
  'utils/haptics', 'utils/truncate-text', 'utils/place-labels',
])
function loadTs(file, globals = {}, stubs = {}) {
  const source = readFileSync(path.join(root, `${file}.ts`), 'utf8')
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  })
  const exports = {}
  vm.runInNewContext(outputText, {
    ...globals, exports,
    require(id) {
      if (id === '../../utils/curated-sheet') return loadCuratedSheet(globals.wx)
      if (Object.hasOwn(stubs, id)) return stubs[id]
      if (file === 'components/thumbnail-image/thumbnail-image' && id === '../../utils/cloud-url-cache') {
        return { peekCachedUrl: () => undefined, invalidateCachedUrl() {} }
      }
      const dependency = path.posix.normalize(path.posix.join(path.posix.dirname(file), id))
      assert.ok(localModules.has(dependency), `Unexpected import ${id} in ${file}`)
      return loadTs(dependency)
    },
  }, { filename: `${file}.ts` })
  return exports
}

const timeline = loadTs('utils/moments-timeline')
const preview = index => `https://preview.example.test/${index}.jpg`
const photos = count => Array.from({ length: count }, (_, index) => `cloud://test/photos/${index}.jpg`)
const previews = count => Array.from({ length: count }, (_, index) => preview(index))
const moment = (id, attributes = {}) => ({
  id, kind: 'post', authorOpenid: 'test-author', authorRole: 'A', location: null,
  createdAt: Date.UTC(2026, 10, 20, 12), momentDate: '2026-11-20', content: '一段测试回忆',
  // enrichMomentsList preserves the original IDs when signing returns no URLs.
  images: [], previewImages: [], coverUrl: '',
  ...attributes,
})

function nodes(node) {
  if (typeof node !== 'object' || !node) return []
  return [node, ...(node.children ?? []).flatMap(nodes)]
}
const byClass = (node, name) => nodes(node).filter(n => n.attr?.class?.split(/\s+/).includes(name))
const imageSources = node => nodes(node).filter(n => n.tag === 'wx-thumbnail-image').map(n => n.attr.src)
function text(node) {
  if (typeof node === 'string') return node.trim()
  if (node.tag === 'wx-empty-state') return text(renderEmptyState(node.attr))
  return (node.children ?? []).map(text).join('')
}
const likeDisplay = node => [nodes(node).find(child => child.tag === 'wx-ui-icon')?.attr.name, text(node), node.attr.ariaPressed]

function renderPage(data) {
  return render({
    themeStyle: '', briefStats: { total: 0 }, viewMode: 'timeline', bootState: 'ready',
    rows: [], onThisDay: [], tagFilters: [], expandedTexts: {}, ...data,
  })
}

function renderMoment(item) {
  const rows = timeline.buildTimelineRows([item], 1, 0, 'A', '2026-01-01')
  const row = rows.find(row => row.type === 'moment')
  assert.ok(row)
  const cards = byClass(renderPage({ rows }), 'scene')
  assert.equal(cards.length, 1)
  return { scene: row.scene, card: cards[0] }
}

function loadComposeStore(globals, stubs) {
  return loadTs('pages/compose/compose-store', globals, {
    ...stubs, '../../services/store': {},
    '../../services/media-upload': loadTs('services/media-upload', globals),
  })
}

function loadPage(name, wx = {}, store = {}, overrides = {}, clock = {}) {
  let page
  loadTs(`pages/${name}/${name}`, {
    wx, Page: definition => { page = definition },
    setTimeout: (callback, delay) => setTimeout(callback, delay).unref(), clearTimeout, ...clock,
  }, {
    '../../app': {},
    '../../services/store': store,
    './detail-store': store,
    '../../services/cloud-api': { getHomeWriteRevision: () => 0 },
    '../../services/page-boot': {},
    '../../services/session': { getSession: () => null },
    '../../services/date': loadTs('services/date', clock),
    '../../services/moments-list-state': {},
    '../../services/moments-feed-cache': {},
    '../../services/theme': { getThemeStyle: () => '', getThemeId: () => '' },
    '../../utils/cloud-url-cache': {},
    ...overrides,
  })
  page.setData = patch => {
    for (const [key, value] of Object.entries(patch)) {
      const parts = key.replace(/\[(\d+)\]/g, '.$1').split('.')
      const field = parts.pop()
      const target = parts.reduce((object, part) => object[part], page.data)
      target[field] = value
    }
  }
  return page
}

function renderCinemaFallback(item, previewUrl) {
  const page = loadPage('moments')
  page.data.rows = timeline.buildTimelineRows([item], 1, 0, 'A', '2026-01-01')
  const [poster] = byClass(renderPage({ rows: page.data.rows }), 'scene__cinema-img--adaptive')
  assert.ok(poster, 'a stored single photo starts on the adaptive native-image path')
  assert.equal(poster.tag, 'wx-image')
  assert.equal(poster.attr.src, previewUrl)
  assert.equal(poster.attr.binderror, 'onCinemaImageError')
  const dataset = { id: poster.attr['data-id'], src: poster.attr['data-src'] }
  const load = (width, height, src = dataset.src) => page[poster.attr.bindload]({
    currentTarget: { dataset: { ...dataset, src } }, detail: { width, height },
  })
  const row = page.data.rows.find(row => row.scene?.id === dataset.id)
  load(0, 10)
  load(50, 80, 'stale')
  assert.equal(row.cinemaReadySrc, undefined)
  for (const [width, height, fit] of [[200, 100], [100, 100], [100, 201], [100, 200, 340], [100, 125, 544]]) {
    delete row.cinemaReadySrc
    delete row.cinemaFit
    load(width, height)
    assert.equal(row.cinemaReadySrc, previewUrl)
    assert.equal(row.cinemaFit?.width, fit)
    const [image] = byClass(renderPage({ rows: page.data.rows }), 'scene__cinema-img--adaptive')
    assert.match(image.attr.class, /is-ready/)
    assert.equal(Boolean(image.attr.style), Boolean(fit))
  }
  page[poster.attr.binderror]({ currentTarget: { dataset: { id: poster.attr['data-id'], src: poster.attr['data-src'] } } })
  const [fallback] = byClass(renderPage({ rows: page.data.rows }), 'scene__cinema-img')
  assert.equal(fallback.tag, 'wx-thumbnail-image')
  assert.equal(fallback.attr.src, previewUrl)
  assert.equal(fallback.attr.stored, true)
  return fallback
}

function tap(page, node) {
  assert.equal(node.attr.bindtap, 'onTapScene')
  const dataset = Object.fromEntries(Object.entries(node.attr).filter(([key]) => key.startsWith('data-'))
    .map(([key, value]) => [key.slice(5).replace(/-([a-z])/g, (_, letter) => letter.toUpperCase()), value]))
  page[node.attr.bindtap]({ currentTarget: { dataset } })
}

for (const count of [2, 5]) {
  test(`签链返回空数组与空封面：原有 ${count} 张照片`, t => {
    const id = `unsigned-${count}`
    const { card, scene } = renderMoment(moment(id, { images: photos(count) }))
    const twoColumnGrid = byClass(card, 'scene__bento--2').length > 0
    const gridColumns = twoColumnGrid ? css.match(/\.scene__bento--2\s*\{\s*grid-template-columns:\s*([^;]+)/)?.[1] : undefined
    const more = byClass(card, 'scene__frame-more').map(text).join(',')
    const placeholders = byClass(card, 'scene__photo-placeholder')
    t.diagnostic(`layout=${scene.layout} 拼贴列=${gridColumns || '无'} 胶片条=${byClass(card, 'scene__filmstrip').length} 缩略图=${imageSources(card).length} 溢出=${more || '无'} 照片占位=${placeholders.length}`)
    assert.equal(placeholders.length, 1)
    assert.match(text(placeholders[0]), /照片预览暂不可用.*查看详情/)
    assert.equal(byClass(card, 'scene__bento').length, 0)
    assert.equal(byClass(card, 'scene__filmstrip').length, 0)
    assert.equal(imageSources(card).length, 0)
    assert.equal(more, '')
    assert.equal(byClass(card, 'scene__caption').length, 1)

    const routes = []
    const page = loadPage('moments', { navigateTo: ({ url }) => routes.push(url) })
    page.pageVisible = true
    page.rawMoments = [moment(id, { images: photos(count) })]
    page.setData({ bootState: 'ready', empty: false, filterTag: 'daily', feedActionRevision: 1,
      rows: timeline.buildTimelineRows(page.rawMoments, 1, 0, 'A', '2026-01-01') })
    tap(page, byClass(renderPage(page.data), 'scene')[0])
    assert.equal(routes.length, 1)
    const route = new URL(routes[0], 'https://mini.test')
    assert.equal(route.pathname, '/pages/moment-detail/moment-detail')
    assert.equal(route.searchParams.get('id'), id)
    assert.deepEqual(JSON.parse(route.searchParams.get('filters')), { tag: 'daily' })
  })
}

test('实际预览数决定单图、拼贴列和胶片条，未签链原图不计入溢出', () => {
  for (const count of [1, 2, 3, 4, 5, 9]) {
    const signed = previews(count)
    const { scene, card } = renderMoment(moment(`partial-${count}`, { images: photos(15), previewImages: signed }))
    assert.equal(scene.layout, count === 1 ? 'cinema' : count < 5 ? 'collage' : 'reel')
    if (count >= 2 && count <= 4) assert.equal(byClass(card, `scene__bento--${count}`).length, 1)
    assert.deepEqual(imageSources(card), signed)
    assert.equal(byClass(card, 'scene__frame-more').length, 0)
    assert.equal(byClass(card, 'scene__photo-placeholder').length, 0)
  }

  const many = renderMoment(moment('many-signed', { images: photos(15), previewImages: ['', ...previews(11)] }))
  assert.deepEqual(imageSources(many.card), previews(9))
  assert.deepEqual(byClass(many.card, 'scene__frame-more').map(text), ['+2'])
  const coverOnly = renderMoment(moment('legacy-cover', { images: photos(5), coverUrl: preview(5) }))
  assert.equal(coverOnly.scene.layout, 'cinema')
  assert.deepEqual(imageSources(coverOnly.card), [preview(5)])
})

test('视频、实况、语音、纯文字及特别记录各自保持展示分支', () => {
  const base = { images: photos(5) }
  const video = { videos: ['cloud://test/video.mp4'] }
  const live = { livePhotos: [{ cover: 'cloud://test/live.jpg', video: 'cloud://test/live.mp4', duration: 2 }] }
  const fallback = attributes => renderMoment(moment('media', attributes)).card
  const videoCard = fallback({ ...base, ...live, ...video })
  assert.match(text(byClass(videoCard, 'scene__cinema-empty')[0]), /视频记录/)
  assert.equal(byClass(videoCard, 'scene__photo-placeholder').length, 0)
  const liveCard = fallback({ ...base, ...live })
  assert.match(text(byClass(liveCard, 'scene__cinema-empty')[0]), /实况照片/)
  assert.ok(byClass(liveCard, 'scene__badge').some(badge => text(badge) === '实况'))
  assert.equal(byClass(liveCard, 'scene__photo-placeholder').length, 0)
  const signedVideo = fallback({ ...video, videoCover: 'cloud://test/video.jpg', coverUrl: preview(0) })
  assert.deepEqual(imageSources(signedVideo), [preview(0)])
  assert.equal(byClass(signedVideo, 'scene__cinema-play').length, 1)
  const signedLive = fallback({ ...live, previewImages: [preview(0)] })
  assert.deepEqual(imageSources(signedLive), [preview(0)])
  assert.ok(byClass(signedLive, 'scene__badge').some(badge => text(badge) === '实况'))
  const mixedVideo = fallback({ ...base, ...video, previewImages: previews(2) })
  assert.deepEqual(imageSources(mixedVideo), previews(2))
  assert.equal(byClass(mixedVideo, 'scene__bento-video-mark').length, 0)
  assert.match(text(byClass(mixedVideo, 'scene__meta')[0]), /含视频/)
  const voice = fallback({ voices: [{ fileID: 'cloud://test/voice', duration: 3 }] })
  assert.deepEqual(byClass(voice, 'scene__badge').map(text), ['语音 3″'])
  const verse = fallback({ content: '只有文字' })
  assert.deepEqual(byClass(verse, 'scene__verse-text').map(text), ['只有文字'])
  assert.equal(byClass(verse, 'scene__cinema').length, 0)
  assert.equal(byClass(verse, 'scene__caption').length, 0)
  assert.equal(byClass(fallback({ ...base, kind: 'system' }), 'scene__signal').length, 1)
})

test('#44 单图、拼贴、胶片及那年今日的照片没有视频角标', () => {
  for (const count of [1, 2, 6]) {
    const { scene, card } = renderMoment(moment(`mixed-${count}`, {
      images: photos(count), previewImages: previews(count),
      videos: ['cloud://test/video.mp4'], videoCover: 'cloud://test/video.jpg',
    }))
    assert.deepEqual(imageSources(card), previews(count))
    for (const overlay of ['scene__cinema-play', 'scene__bento-video-mark', 'scene__frame-video-mark']) {
      assert.equal(byClass(card, overlay).length, 0)
    }
    assert.match(text(byClass(card, 'scene__meta')[0]), /含视频/)
    const ticket = byClass(renderPage({ onThisDay: [scene] }), 'otd-ticket')[0]
    assert.equal(byClass(ticket, 'otd-ticket__play').length, 0)
    assert.equal(byClass(ticket, 'otd-ticket__badge').length, 0)
    assert.match(text(ticket), /含视频/)
  }
})

test('月回顾使用真实页面数据与模板，保留封面、文字摘要及详情入口', async () => {
  const items = [
    moment('recap-signed', { images: photos(5), previewImages: [preview(0), preview(1)], storedPreviewURLs: [preview(0)] }),
    moment('recap-unsigned', { images: photos(2), content: '回顾文字' }),
  ]
  const routes = []
  let closed
  const page = loadPage('moments', { navigateTo: ({ url, events }) => { routes.push(url); closed = events.momentDetailClosed } }, {
    getCouple: () => ({ startDate: '2026-01-01' }),
    getMomentsStats: async () => ({ total: 2, countA: 1, countB: 1, placeCount: 0 }),
    listMomentsPage: async () => ({ items, total: 2, hasMore: false }),
  }, { '../../services/date': { todayKey: () => '2026-11-20' } })
  page.pageVisible = true
  page.likeOwner = page.currentLikeOwner()
  page.setData({ bootState: 'ready', viewMode: 'recap', recapYear: 2026, recapMonth: 11 })
  page.updateRecapYears()
  await page.loadRecap()
  const tree = renderPage(page.data)
  const panel = byClass(tree, 'recap-panel')[0]
  const grid = byClass(panel, 'recap-photo-grid')[0]
  assert.deepEqual(imageSources(grid), [preview(0)])
  assert.deepEqual(byClass(grid, 'recap-photo-placeholder').map(text), items.map(item => item.content))
  assert.equal(byClass(grid, 'scene__photo-placeholder').length, 0)
  assert.equal(nodes(panel).some(node => node.tag === 'wx-bottom-sheet'), false)
  const covers = byClass(panel, 'recap-cover')
  const [cover, ...extraVisibleCovers] = covers.filter(node => !node.attr.ariaHidden)
  assert.equal(extraVisibleCovers.length, 0)
  assert.equal(cover.attr['data-key'], '2026-11')
  for (const card of covers) {
    const [open, ...extraActions] = byClass(card, 'recap-cover__open')
    assert.equal(extraActions.length, 0)
    assert.equal(open.tag, 'wx-button')
    assert.equal(open.attr.bindtap, 'onTapRecapCover')
    assert.equal(open.attr['data-key'], card.attr['data-key'])
    assert.equal(card.attr.ariaHidden, card !== cover)
    assert.equal(open.attr.disabled, card !== cover)
  }
  assert.equal(byClass(cover, 'recap-cover__open')[0].attr.ariaLabel, '查看 2026 年 11 月全部回忆')
  expandRecapDetails(page)
  assert.equal(nodes(renderPage(page.data)).find(node => node.tag === 'wx-bottom-sheet')?.attr.visible, true)
  assert.deepEqual(byClass(cover, 'recap-cover__number').map(text), ['2'])
  assert.deepEqual(imageSources(cover), [preview(0)])
  const previewNode = nodes(cover).find(node => node.tag === 'wx-thumbnail-image')
  assert.equal(previewNode.attr.stored, true)
  assert.equal(byClass(tree, 'reel-stream').length, 0)
  byClass(grid, 'recap-photo-card').forEach(node => { tap(page, node); closed() })
  assert.deepEqual(routes.map(url => {
    const route = new URL(url, 'https://mini.test')
    assert.equal(route.pathname, '/pages/moment-detail/moment-detail')
    assert.deepEqual(JSON.parse(route.searchParams.get('filters')), { year: 2026, month: 11 })
    return route.searchParams.get('id')
  }), items.map(item => item.id))
})

test('详情的好友分享保留通用文案与静态封面，朋友圈入口关闭', () => {
  const page = loadPage('moment-detail')
  const id = 'fixture~?&'
  page.momentId = id
  page.data.item = { id, content: '仅出现在详情的测试文字', images: [{ src: preview(0) }] }
  const expected = { title: '来看看我们留下的这一页 · Ours', imageUrl: '/assets/share-cover.png' }
  assert.deepEqual({ ...page.onShareAppMessage() }, {
    ...expected, path: `/pages/moment-detail/moment-detail?id=${encodeURIComponent(id)}`,
  })
  assert.equal(page.onShareTimeline, undefined)
})

const tick = () => new Promise(resolve => setImmediate(resolve))
const deferred = () => {
  let resolve, reject
  const promise = new Promise((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}
const emittedEvent = node => ({ currentTarget: { dataset: Object.fromEntries(
  Object.entries(node.attr).filter(([key]) => key.startsWith('data-'))
    .map(([key, value]) => [key.slice(5).replace(/-([a-z])/g, (_, letter) => letter.toUpperCase()), value]),
) } })
function expandRecapDetails(page) {
  if (page.data.recapDetailsExpanded) return
  const button = nodes(renderPage(page.data)).find(node => node.attr?.bindtap === 'onToggleRecapDetails')
  assert.ok(button)
  page[button.attr.bindtap](emittedEvent(button))
  assert.equal(page.data.recapDetailsExpanded, true)
}
const pageOf = (items, total = items.length, nextCursor) => ({ items, total, hasMore: Boolean(nextCursor), nextCursor })

function timelinePage(store, wx = {}, clock = {}) {
  return loadPage('moments', { showToast() {}, stopPullDownRefresh() {}, vibrateShort() {}, ...wx }, {
    getIdentity: () => ({ role: 'A', openid: 'test-author' }),
    getCouple: () => ({ id: 'fixture-space', startDate: '2026-01-01' }),
    getMomentsBriefStats: async () => ({ total: 0 }), getOnThisDayMoments: async () => [],
    ...store,
  }, {
    '../../services/page-boot': { ensureCloudReadyState: async () => 'ready' },
    '../../services/theme': { getThemeStyle: () => '', getThemeId: () => '', syncTheme() {} },
    '../../services/moments-list-state': {
      peekMomentsListStale: () => false, consumeMomentsListStale: () => false,
      takeMomentsContext: () => null, consumeMomentsScrollTop: () => 0,
    },
    '../../services/moments-feed-cache': {
      feedCacheKey: () => '', invalidateMomentsFeedPrefetch() {}, takePrefetchedFeed: async () => null,
    },
  }, clock)
}

const midnight = Date.parse('2026-11-21T00:00:00+08:00')

function midnightTimeline(store = {}) {
  let now = midnight - 1000
  let timerId = 0
  const timers = new Map()
  class Clock extends Date {
    constructor(value = now) { super(value) }
    static now() { return now }
  }
  const dayRequests = []
  const feedRequests = []
  const navigations = []
  const opened = []
  const yesterday = moment('nov20', { momentDate: '2025-11-20', content: '旧日原文' })
  const today = moment('nov21', { momentDate: '2025-11-21', content: '新日原文' })
  const page = timelinePage({
    listMomentsPage: async options => {
      feedRequests.push(options)
      const items = Array.from({ length: 20 }, (_, index) => moment(`feed-${index}`))
      return pageOf(items, 21, { id: 'feed-19', momentDate: '2026-11-20' })
    },
    getOnThisDayMoments: (...args) => {
      assert.equal(args.length, 0, '保留既有查询范围')
      const request = deferred()
      dayRequests.push({ ...request, at: now })
      return request.promise
    },
    ...store,
  }, {
    navigateTo: options => navigations.push(options),
  }, {
    Date: Clock,
    setTimeout: (callback, delay) => {
      timers.set(++timerId, { callback, at: now + delay })
      return timerId
    },
    clearTimeout: id => timers.delete(id),
  })
  const cards = () => byClass(renderPage(page.data), 'otd-ticket')
  return {
    page, timers, dayRequests, feedRequests, navigations, opened, yesterday, today, cards,
    ids: () => cards().map(card => card.attr['data-id']).join(','),
    advanceTo(at) {
      now = at
      for (const [id, timer] of timers) {
        if (timer.at > now) continue
        timers.delete(id)
        timer.callback()
      }
    },
    openYesterday() {
      const ticket = cards()[0]
      assert.equal(ticket.attr['data-id'], yesterday.id)
      assert.equal(ticket.attr.bindtap, 'onTapScene')
      const event = emittedEvent(ticket)
      event.currentTarget.dataset.detailScope = ticket.attr['data-detail-scope']
      page[ticket.attr.bindtap](event)
      const navigation = navigations.at(-1)
      assert.equal(navigation.url, '/pages/moment-detail/moment-detail?id=nov20&fromOnThisDay=1')
      navigation.success({ eventChannel: { emit: (name, payload) => opened.push({ name, payload }) } })
    },
  }
}

test('#198 可见跨北京午夜只换那年今日横条', async t => {
  const run = midnightTimeline()
  await run.page.onShow()
  run.dayRequests[0].resolve([run.yesterday])
  await tick()
  const rows = run.page.data.rows
  const cursor = run.page.nextCursor
  const before = run.ids()
  run.advanceTo(midnight)
  t.diagnostic(`午夜前/午夜时卡片=${before}/${run.ids() || '空'}；主列表=${run.feedRequests.length}；横条=${run.dayRequests.length}`)
  assert.equal(before, 'nov20')
  assert.equal(run.ids(), '')
  assert.equal(run.dayRequests.length, 2)
  assert.equal(run.dayRequests[1].at, midnight)
  run.dayRequests[1].resolve([run.today])
  await tick()
  assert.equal(run.ids(), 'nov21')
  assert.match(text(run.cards()[0]), /新日原文/)
  assert.equal(run.feedRequests.length, 1)
  assert.equal(run.page.data.rows, rows)
  assert.equal(run.page.nextCursor, cursor)
  run.page.onUnload()
  assert.equal(run.timers.size, 0)
})

test('#198 隐藏跨日再返回保留已打开原文的详情上下文', async t => {
  const run = midnightTimeline()
  await run.page.onShow()
  run.dayRequests[0].resolve([run.yesterday])
  await tick()
  run.openYesterday()
  run.page.onHide()
  run.advanceTo(midnight + 20000)
  assert.equal(run.dayRequests.length, 1, '隐藏期无读请求')
  const shown = run.page.onShow()
  const immediate = run.ids()
  await shown
  t.diagnostic(`返回即刻卡片=${immediate || '空'}；主列表=${run.feedRequests.length}；横条=${run.dayRequests.length}`)
  assert.equal(immediate, '')
  assert.equal(run.feedRequests.length, 1)
  assert.equal(run.dayRequests.length, 2)
  run.dayRequests[1].resolve([run.today])
  await tick()
  assert.equal(run.ids(), 'nov21')
  assert.equal(run.navigations.length, 1)
  assert.equal(run.opened.length, 1)
  assert.equal(run.opened[0].name, 'onThisDayContext')
  assert.equal(run.opened[0].payload.date, '2026-11-20')
  assert.equal(run.opened[0].payload.ids.join(','), run.yesterday.id)
})

test('#198 午夜前请求晚到时不能盖掉新卡或空结果', async t => {
  for (const hasMatch of [true, false]) {
    const run = midnightTimeline()
    await run.page.onShow()
    run.advanceTo(midnight)
    assert.equal(run.dayRequests.length, 2)
    run.dayRequests[1].resolve(hasMatch ? [run.today] : [])
    await tick()
    const beforeLate = run.ids()
    run.dayRequests[0].resolve([run.yesterday])
    await tick()
    t.diagnostic(`旧请求完成前/后=${beforeLate || '空'}/${run.ids() || '空'}；主列表=${run.feedRequests.length}；横条=${run.dayRequests.length}`)
    assert.equal(beforeLate, hasMatch ? 'nov21' : '')
    assert.equal(run.ids(), beforeLate)
    assert.equal(run.feedRequests.length, 1)
    assert.equal(byClass(renderPage(run.page.data), 'reel-stream').length, 1)
  }
})

test('#198 筛选时间线跨午夜不提前读取横条', async () => {
  const run = midnightTimeline()
  run.page.setData({ filterTag: 'travel' })
  await run.page.onShow()
  run.advanceTo(midnight)
  assert.equal(run.ids(), '')
  assert.equal(run.dayRequests.length, 0)
  assert.equal(run.feedRequests.length, 1)
  await run.page.onClearAllFilters()
  assert.equal(run.dayRequests.length, 1)
  assert.equal(run.dayRequests[0].at, midnight)
})

const dayRetryNodes = run => byClass(renderPage(run.page.data), 'otd-retry')
function tapDayRetry(run, retrying = false) {
  const [button] = dayRetryNodes(run)
  assert.ok(button, '编译后的横条原位有重试入口')
  if (retrying) assert.equal(text(button), '正在重试那年今日…')
  else assert.match(text(button), /那年今日.*重试/)
  assert.equal(button.attr.bindtap, 'onRetryOnThisDay')
  const tap = () => run.page[button.attr.bindtap](emittedEvent(button))
  tap()
  return tap
}

test('#200 同日失败可原位重试，空结果无入口，有结果可打开原文', async t => {
  const run = midnightTimeline()
  await run.page.onShow()
  const { rows } = run.page.data
  const cursor = run.page.nextCursor
  assert.equal(dayRetryNodes(run).length, 0, '初次等待无占位')
  run.dayRequests[0].reject(new Error('synthetic read failure'))
  await tick()
  t.diagnostic(`失败后编译重试节点=${dayRetryNodes(run).length}；主列表=${run.feedRequests.length}；横条=${run.dayRequests.length}`)
  for (const state of [{ hasActiveFilters: true }, { filterTag: 'travel' }, { searchActive: true }, { viewMode: 'map' }, { bootState: 'offline' }]) {
    assert.equal(byClass(renderPage({ ...run.page.data, ...state }), 'otd-retry').length, 0)
  }
  tapDayRetry(run)
  tapDayRetry(run, true)
  assert.equal(run.dayRequests.length, 2, '连点只发一次')
  run.dayRequests[1].reject(new Error('synthetic retry failure'))
  await tick()
  tapDayRetry(run)
  run.dayRequests[2].resolve([run.yesterday])
  await tick()
  assert.equal(dayRetryNodes(run).length, 0)
  run.openYesterday()
  assert.equal(run.opened[0].payload.ids.join(','), 'nov20')
  assert.equal(run.feedRequests.length, 1)
  assert.equal(run.page.data.rows, rows)
  assert.equal(run.page.nextCursor, cursor)
  t.diagnostic(`两次有效重试后主列表=${run.feedRequests.length}；横条=${run.dayRequests.length}；原文点击=${run.navigations.length}`)

  const empty = midnightTimeline()
  await empty.page.onShow()
  empty.dayRequests[0].resolve([])
  await tick()
  assert.equal(dayRetryNodes(empty).length, 0)
  assert.equal(byClass(renderPage(empty.page.data), 'otd-strip').length, 0)
  empty.page.onHide()
  await empty.page.onShow()
  assert.equal(empty.dayRequests.length, 1, '同日空结果不触发重试')
  assert.equal(empty.feedRequests.length, 1)
})

test('#200 同日久置后返回原位只重试横条', async t => {
  const run = midnightTimeline()
  run.advanceTo(midnight - 60000)
  await run.page.onShow()
  const { rows } = run.page.data
  const cursor = run.page.nextCursor
  run.page.onHide()
  run.dayRequests[0].reject(new Error('synthetic read failure while hidden'))
  await tick()
  assert.equal(run.dayRequests.length, 1, '隐藏期不启动横条重试')
  run.advanceTo(midnight - 1000)
  await run.page.onShow()
  t.diagnostic(`同日 59 秒后返回主列表=${run.feedRequests.length}；横条=${run.dayRequests.length}`)
  assert.equal(run.feedRequests.length, 1)
  assert.equal(run.dayRequests.length, 2)
  tapDayRetry(run, true)
  assert.equal(run.dayRequests.length, 2, '前台重试和点击合并')
  run.dayRequests[1].resolve([])
  await tick()
  assert.equal(dayRetryNodes(run).length, 0)
  assert.equal(run.ids(), '')
  assert.equal(run.page.data.rows, rows)
  assert.equal(run.page.nextCursor, cursor)
})

test('#200 照片筛选开启后不显示横条失败或发起重试', async () => {
  const run = midnightTimeline()
  await run.page.onShow()
  run.dayRequests[0].reject(new Error('synthetic read failure'))
  await tick()
  const tapOldRetry = tapDayRetry(run)
  run.page.setData({ timelineFiltersOpen: true })
  const [photo] = byClass(renderPage(run.page.data), 'photo-filter')
  assert.equal(photo.attr.bindtap, 'onTogglePhotos')
  await run.page[photo.attr.bindtap](emittedEvent(photo))
  assert.equal(run.feedRequests.at(-1).mediaFilter, 'image')
  assert.equal(dayRetryNodes(run).length, 0)
  run.dayRequests[1].reject(new Error('synthetic late failure in filter'))
  await tick()
  tapOldRetry()
  assert.equal(dayRetryNodes(run).length, 0)
  assert.equal(run.dayRequests.length, 2)
})

test('#200 换日或切空间后迟到的失败不会恢复重试入口', async t => {
  for (const boundary of ['换日', '切空间']) {
    let space = 'fixture-space'
    const run = midnightTimeline({ getCouple: () => ({ id: space, startDate: '2026-01-01' }) })
    await run.page.onShow()
    run.dayRequests[0].reject(new Error('synthetic read failure'))
    await tick()
    const tapOldRetry = tapDayRetry(run)
    if (boundary === '换日') run.advanceTo(midnight)
    else {
      run.page.onHide()
      space = 'new-fixture-space'
      await run.page.onShow()
    }
    assert.equal(dayRetryNodes(run).length, 0)
    assert.equal(run.dayRequests.length, 3)
    const current = boundary === '换日' ? run.today : { ...run.yesterday, id: 'new-space-nov20' }
    run.dayRequests[2].resolve([current])
    await tick()
    assert.equal(run.ids(), current.id)
    run.dayRequests[1].reject(new Error('synthetic late failure'))
    await tick()
    assert.equal(run.ids(), current.id)
    assert.equal(dayRetryNodes(run).length, 0)
    tapOldRetry()
    assert.equal(run.dayRequests.length, 3, '旧入口事件不能新增请求')
    assert.equal(run.feedRequests.length, boundary === '换日' ? 1 : 2)
    t.diagnostic(`${boundary}后主列表=${run.feedRequests.length}；横条=${run.dayRequests.length}；迟到错误后入口=${dayRetryNodes(run).length}`)
  }
})

test('#41 空态展示地点、标签和已提交关键词，单独清除后保留其他条件', async () => {
  const queries = []
  const page = timelinePage({ listMomentsPage: async options => {
    queries.push(options)
    return pageOf([])
  } })
  await page.onShow()
  page.onTapCollectionPlace({ currentTarget: { dataset: { name: '人民公园' } } })
  await tick()
  page.onPickFilter({ currentTarget: { dataset: { key: 'travel' } } })
  await tick()
  page.onSearchInput({ detail: { value: ' 晚餐 ' } })
  page.onSearchConfirm()
  await tick()
  page.onSearchInput({ detail: { value: '尚未提交' } })
  const empty = () => byClass(renderPage(page.data), 'empty-stage')[0]
  const press = async caption => {
    const button = nodes(empty()).find(node => node.attr?.bindtap && text(node) === caption)
    assert.ok(button, caption)
    page[button.attr.bindtap](emittedEvent(button))
    await tick()
  }
  assert.match(text(empty()), /没有符合条件的回忆.*人民公园.*旅行.*晚餐/)
  assert.doesNotMatch(text(empty()), /尚未提交|第一段/)
  await press('清除标签 ×')
  assert.deepEqual([queries.at(-1).tag, queries.at(-1).locationName, queries.at(-1).keyword], [undefined, '人民公园', '晚餐'])
  await press('清除地点 ×')
  assert.deepEqual([queries.at(-1).locationName, queries.at(-1).keyword], [undefined, '晚餐'])
  await press('清除关键词 ×')
  assert.equal(queries.at(-1).keyword, undefined)
  assert.match(text(empty()), /写下第一段回忆吧/)

  page.setData({ recapYear: 2026, recapMonth: 4 })
  page.onOpenRecap()
  await tick()
  assert.match(text(empty()), /月份 · 2026 年 4 月/)
  await press('清除月份 ×')
  assert.deepEqual([queries.at(-1).year, queries.at(-1).month], [undefined, undefined])
})

test('#42 500 条模拟长列表的续页只发送新行', async t => {
  const items = Array.from({ length: 500 }, (_, i) => moment(`long-${i}`, {
    images: photos(6), previewImages: previews(6), content: '一段回忆'.repeat(40),
  }))
  const page = timelinePage({ listMomentsPage: async ({ skip, limit }) =>
    pageOf(items.slice(skip, skip + limit), items.length, skip + limit < items.length ? { skip } : undefined),
  })
  await page.onShow()
  let beforeBytes = 0
  let afterBytes = 0
  let oldRowsBefore = 0
  let oldRowsAfter = 0
  const patches = []
  const apply = page.setData
  page.setData = patch => {
    patches.push(patch)
    apply(patch)
  }
  while (page.data.hasMore) {
    const previousCount = page.data.rows.length
    patches.length = 0
    await page.onReachBottom()
    const patch = patches.find(entry => Object.hasOwn(entry, 'skip'))
    assert.ok(patch)
    const rowPaths = Object.keys(patch).filter(key => key.startsWith('rows['))
    assert.equal(rowPaths.filter(key => patch[key].type === 'moment').length, 20)
    oldRowsBefore += previousCount
    oldRowsAfter += patch.rows ? Math.min(previousCount, patch.rows.length) : 0
    for (const key of rowPaths) {
      if (Number(key.match(/\d+/)[0]) < previousCount) oldRowsAfter++
    }
    const previousImplementation = { rows: page.data.rows, hasMore: patch.hasMore, skip: patch.skip }
    beforeBytes += Buffer.byteLength(JSON.stringify(previousImplementation))
    afterBytes += Buffer.byteLength(JSON.stringify(patch))
  }
  const renderedIds = byClass(renderPage(page.data), 'scene').map(card => card.attr['data-id'])
  assert.deepEqual(renderedIds, items.map(item => item.id))
  assert.equal(oldRowsAfter, 0)
  assert.ok(afterBytes < beforeBytes)
  t.diagnostic(`24 次续页：重发旧行 ${oldRowsBefore} → ${oldRowsAfter}；续页 JSON ${beforeBytes} → ${afterBytes} bytes`)
})

test('#43 全量编号跨页，筛选标签的第 50 条不生成全局编号，同天跨页相伴里程碑只出现一次', async () => {
  const make = (skip, count) => Array.from({ length: count }, (_, i) => moment(`milestone-${skip + i}`, {
    createdAt: Date.UTC(2026, 3, 10, 12),
    momentDate: skip + i === 19 ? undefined : '2026-04-10',
  }))
  const page = timelinePage({ listMomentsPage: async ({ tag, skip }) => {
    const total = tag ? 50 : 70
    const count = Math.min(20, total - skip)
    return pageOf(make(skip, count), total, skip + count < total ? { skip } : undefined)
  } })
  const countMilestones = title => page.data.rows.filter(row => row.type === 'milestone' && row.title === title).length
  const sceneNumbers = () => page.data.rows.filter(row => row.type === 'moment').map(row => row.scene.sceneNo)
  await page.onShow()
  assert.deepEqual(Array.from(sceneNumbers().slice(-2)), ['52', '51'])
  await page.onReachBottom()
  assert.equal(sceneNumbers()[20], '50')
  assert.equal(countMilestones('第 50 条回忆'), 1)
  assert.equal(countMilestones('在一起 100 天'), 1)
  assert.equal(page.data.rows.filter(row => row.type === 'month').length, 1)

  page.onPickFilter({ currentTarget: { dataset: { key: 'travel' } } })
  await tick()
  await page.onReachBottom()
  assert.ok(sceneNumbers().every(number => number === ''))
  assert.equal(countMilestones('第 50 条回忆'), 0)
  assert.equal(countMilestones('在一起 100 天'), 1)
  assert.equal(byClass(renderPage(page.data), 'scene__index').length, 0)
})

test('#45 筛选总数与全局页头分开，变版补查失败时暂不显示旧总数并可在同版回访重试', async () => {
  let version = 1
  let offline = false
  const totals = []
  const checks = []
  const page = timelinePage({
    listMomentsPage: async ({ tag, expectedTimelineVersion }) => {
      if (expectedTimelineVersion === version) {
        checks.push(expectedTimelineVersion)
        return { items: [], hasMore: false, timelineVersion: version, timelineUnchanged: true }
      }
      return { ...pageOf([moment('known')], tag ? 3 : 81), timelineVersion: version }
    },
    getMomentsBriefStats: async totalOnly => {
      totals.push([totalOnly, version])
      if (offline) throw new Error('offline')
      return { total: 84, timelineVersion: version }
    },
  })
  const headline = (data = page.data) => byClass(renderPage(data), 'moments-tools__edition').map(text).join('')
  const unfilteredHeadline = () => headline({
    ...page.data, hasActiveFilters: false, searchActive: false, submittedKeyword: '', resultSearchKeyword: '',
  })
  await page.onShow()
  assert.match(headline(), /^共 81 篇/)
  assert.equal(page.data.briefStats.total, 81)
  page.onPickFilter({ currentTarget: { dataset: { key: 'travel' } } })
  await tick()
  await page.onPullDownRefresh()
  assert.equal(page.data.total, 3)
  assert.equal(headline(), '筛选中的回忆')
  assert.match(unfilteredHeadline(), /^共 81 篇/)
  assert.equal(page.data.briefStats.total, 81)
  assert.deepEqual(totals, [])

  version++
  offline = true
  await page.onPullDownRefresh()
  assert.equal(page.data.total, 3)
  assert.equal(headline(), '筛选中的回忆')
  assert.equal(unfilteredHeadline(), '回忆目录')
  assert.equal(page.data.briefStats.total, null)
  assert.deepEqual(totals, [[true, 2]])

  offline = false
  page.onHide()
  page.lastRefreshedAt = 0
  await page.onShow()
  await tick()
  assert.deepEqual(checks, [2])
  assert.deepEqual(totals, [[true, 2], [true, 2]])
  assert.equal(page.data.total, 3)
  assert.equal(headline(), '筛选中的回忆')
  assert.match(unfilteredHeadline(), /^共 84 篇/)
  assert.equal(page.data.briefStats.total, 84)
})

test('单图、拼贴和胶片都保留失败照片槽位，刷新照常替换链接', async () => {
  for (const count of [1, 3, 6]) {
    const id = `native-${count}`
    let urls = previews(count)
    const routes = []
    const page = timelinePage({ listMomentsPage: async () => pageOf([moment(id, { images: photos(count), previewImages: urls })]) }, {
      navigateTo: ({ url }) => routes.push(url),
    })
    await page.onShow()
    const card = () => byClass(renderPage(page.data), 'scene')[0]
    const gallery = nodes(card()).filter(node => node.tag === 'wx-thumbnail-image')
    assert.equal(gallery.length, count)
    assert.ok(gallery.every(image => !image.attr.binderror), 'the component retains the failed gallery slot')
    tap(page, card())
    assert.deepEqual(routes, [`/pages/moment-detail/moment-detail?id=${id}`])
    urls = [preview(99)]
    await page.onPullDownRefresh()
    assert.deepEqual(imageSources(card()), urls)
  }
})

test('月回顾的 12 个月都可直接点选，切走再回来仍高亮所选月', async () => {
  const [, monthGrid] = css.match(/\.recap-months\s*\{([^}]+)\}/)
  assert.match(monthGrid, /display:\s*grid;/)
  assert.match(monthGrid, /grid-template-columns:\s*repeat\(4,\s*minmax\(0,\s*1fr\)\);/)
  const page = timelinePage({
    getOldestRecapYear: async () => null,
    getMomentsStats: async () => ({ total: 0, countA: 0, countB: 0, placeCount: 0 }),
    listMomentsPage: async () => pageOf([]),
  })
  page.pageVisible = true
  page.likeOwner = page.currentLikeOwner()
  page.setData({ bootState: 'ready', recapYear: 2026, recapMonth: 12, recapYears: [2026] })
  page.updateRecapYears(true, '2026-12-20')
  const tree = () => renderPage(page.data)
  const switchTo = mode => {
    const tab = byClass(tree(), 'seg-sticker').find(node => node.attr['data-mode'] === mode)
    page[tab.attr.bindtap](emittedEvent(tab))
  }
  const months = () => {
    expandRecapDetails(page)
    const picker = byClass(tree(), 'recap-months')[0]
    assert.equal(picker.tag, 'wx-view')
    const options = byClass(picker, 'recap-month')
    assert.deepEqual(Array.from(options, option => Number(option.attr['data-month'])),
      Array.from({ length: 12 }, (_, index) => index + 1))
    return options
  }
  const active = () => Array.from(months().filter(option => option.attr.class.split(/\s+/).includes('is-on')),
    option => Number(option.attr['data-month']))

  switchTo('recap')
  assert.deepEqual(active(), [12])
  const october = months()[9]
  page[october.attr.bindtap](emittedEvent(october))
  assert.deepEqual(active(), [10])
  switchTo('timeline')
  switchTo('recap')
  await tick()
  assert.deepEqual(active(), [10])
})

for (const [surface, label] of [
  ['onThisDay', '那年今日'], ['recap', '月回顾卡片'], ['recapAlbum', '月相册封面'],
]) {
  for (const unload of [true, false]) {
    test(`第146轮 ${label}：${unload ? '卸载后忽略迟到图片错误' : '隐藏期仍处理当前图片错误'}`, async t => {
      const now = Date.parse('2026-11-20T12:00:00+08:00')
      class Clock extends Date {
        constructor(value = now) { super(value) }
        static now() { return now }
      }
      const src = preview(146)
      const photo = (id, momentDate) => moment(id, { momentDate, images: photos(1), previewImages: [src] })
      const inRecap = surface !== 'onThisDay'
      const page = timelinePage({
        getOnThisDayMoments: async () => [photo('history-photo', '2025-11-20')],
        getOldestRecapYear: async () => null,
        getMomentsStats: async () => ({ total: 1, countA: 1, countB: 0, placeCount: 0 }),
        listMomentsPage: async options => pageOf(options?.month === 11 ? [photo('recap-photo', '2026-11-20')] : []),
      }, {}, { Date: Clock })
      await page.onShow()
      if (inRecap) {
        const tab = byClass(renderPage(page.data), 'seg-sticker').find(node => node.attr['data-mode'] === 'recap')
        page[tab.attr.bindtap](emittedEvent(tab))
      }
      await tick()
      if (surface === 'recapAlbum') expandRecapDetails(page)
      const image = () => nodes(renderPage(page.data)).find(node =>
        node.attr?.['data-surface'] === surface && node.attr.src === src)
      const mounted = image()
      assert.ok(mounted, '应先在编译后的页面中挂载合成封面')
      assert.equal(mounted.attr.binderror, 'onPreviewError')
      const event = emittedEvent(mounted)
      const monthKey = '2026-11'
      page.onHide()
      if (unload) page.onUnload()
      const cached = page.recapCache[monthKey]
      if (inRecap) assert.ok(cached?.expiresAt > now)
      let writes = 0
      const setData = page.setData
      page.setData = patch => { writes++; setData(patch) }
      page[mounted.attr.binderror](event)
      const observation = {
        writes,
        coverMounted: Boolean(image()),
        cacheChanged: cached !== page.recapCache[monthKey],
        failedPreviews: page.failedRecapPreviews.get(monthKey)?.size ?? 0,
      }
      t.diagnostic(JSON.stringify(observation))
      assert.deepEqual(observation, {
        writes: unload ? 0 : inRecap ? 2 : 1,
        coverMounted: unload,
        cacheChanged: !unload && inRecap,
        failedPreviews: !unload && inRecap ? 1 : 0,
      })
    })
  }
}

test('月回顾下拉只刷新所选月，失败仍能看上次卡片，点击错误横幅重新请求', async () => {
  const requests = []
  let monthResult = pageOf([moment('recap-cached', { images: photos(1), previewImages: previews(1) })])
  const page = timelinePage({
    getMomentsStats: async () => ({ total: 1, countA: 1, countB: 0, placeCount: 0 }),
    listMomentsPage: async options => {
      requests.push({ ...options })
      if (options.month !== 11) return pageOf([])
      if (!monthResult) throw new Error('回顾离线')
      return monthResult
    },
  })
  await page.onShow()
  page.setData({ recapYear: 2026, recapMonth: 11, recapYears: [] })
  const tree = () => renderPage(page.data)
  const recapTab = byClass(tree(), 'seg-sticker').find(node => node.attr['data-mode'] === 'recap')
  page[recapTab.attr.bindtap](emittedEvent(recapTab))
  await tick()
  const grid = () => byClass(tree(), 'recap-photo-grid')[0]
  const image = nodes(grid()).find(node => node.tag === 'wx-thumbnail-image')
  assert.equal(image.attr.binderror, 'onPreviewError')
  page[image.attr.binderror](emittedEvent(image))
  assert.equal(byClass(grid(), 'recap-photo-placeholder').length, 1)
  requests.length = 0
  monthResult = null
  await page.onPullDownRefresh()
  assert.deepEqual(requests.map(request => [request.year, request.month]), [[2026, 11]])
  assert.ok(grid())
  assert.match(page.data.secondaryError, /当前显示该月缓存/)
  const retry = byClass(tree(), 'err-banner').find(node => node.attr.bindtap === 'onRetrySecondary')
  monthResult = pageOf([moment('recap-recovered')])
  page[retry.attr.bindtap]()
  await tick()
  assert.deepEqual(requests.map(request => [request.year, request.month]), [[2026, 11], [2026, 11]])
  assert.equal(byClass(grid(), 'recap-photo-card')[0].attr['data-id'], 'recap-recovered')
  assert.equal(page.data.secondaryError, '')
})

test('#205 旧月份回顾签链暂缺时保留同一照片封面，换图和原图报错后仍能恢复', async t => {
  let now = Date.parse('2026-11-23T12:00:00Z')
  class Clock extends Date { static now() { return now } }
  const src = preview(205)
  const recovered = preview(206)
  const original = photos(1)
  const record = (images, cover = '') => moment('older-photo', {
    momentDate: '2024-10-20', content: '旧月份原文', images,
    previewImages: cover ? [cover] : [],
  })
  let reply = pageOf([record(original, src)])
  const pulls = []
  const routes = []
  const page = timelinePage({
    getOldestRecapYear: async () => 2024,
    getMomentsStats: async (year, month) => {
      const total = Number(year === 2024 && month === 10)
      return { total, countA: total, countB: 0, placeCount: 0 }
    },
    listMomentsPage: async ({ year, month }) => {
      if (year !== 2024 || month !== 10) return pageOf([])
      pulls.push([year, month])
      return reply
    },
  }, { navigateTo: ({ url }) => routes.push(url) }, { Date: Clock })
  await page.onShow()
  const tree = () => renderPage(page.data)
  const panel = () => byClass(tree(), 'recap-panel')[0]
  const grid = () => byClass(panel(), 'recap-photo-grid')[0]
  const pickMonth = month => {
    const node = byClass(panel(), 'recap-month').find(node => Number(node.attr['data-month']) === month)
    page[node.attr.bindtap](emittedEvent(node))
  }
  const tab = byClass(tree(), 'seg-sticker').find(node => node.attr['data-mode'] === 'recap')
  page[tab.attr.bindtap](emittedEvent(tab))
  await tick()
  expandRecapDetails(page)
  const picker = nodes(panel()).find(node => node.tag === 'wx-picker' && node.attr.bindchange === 'onPickRecapYear')
  assert.ok(picker, '年份列表应保留跨年选择入口')
  page[picker.attr.bindchange]({ ...emittedEvent(picker), detail: { value: page.data.recapYears.indexOf(2024) } })
  pickMonth(10)
  await tick()
  assert.deepEqual(imageSources(grid()), [src])

  const card = byClass(grid(), 'recap-photo-card')[0]
  page[card.attr.bindtap](emittedEvent(card))
  const route = new URL(routes.at(-1), 'https://mini.test')
  assert.equal(route.searchParams.get('id'), 'older-photo')
  assert.deepEqual(JSON.parse(route.searchParams.get('filters')), { year: 2024, month: 10 })
  page.onHide()
  now += 1000
  await page.onShow()
  assert.deepEqual(imageSources(grid()), [src])
  assert.equal(pulls.length, 1, 'a return within the cache lifetime reuses the month')

  now += 15000
  const delayed = deferred()
  reply = delayed.promise
  pickMonth(11)
  await tick()
  assert.deepEqual(imageSources(grid()), [])
  pickMonth(10)
  await tick()
  assert.deepEqual(imageSources(grid()), [src], 'keep the known cover while the refresh waits')
  delayed.resolve(pageOf([record(original)]))
  await tick()
  assert.deepEqual(imageSources(grid()), [src], 'a successful response with unchanged photos and missing signed URLs must retain the cover')
  assert.equal(page.data.secondaryError, '')
  assert.equal(pulls.length, 2)

  const offline = deferred()
  reply = offline.promise
  const refresh = page.onPullDownRefresh()
  await tick()
  assert.deepEqual(imageSources(grid()), [src])
  offline.reject(new Error('合成回顾读取失败'))
  await refresh
  assert.deepEqual(imageSources(grid()), [src])
  assert.match(page.data.secondaryError, /当前显示该月缓存/)

  reply = pageOf([record(original)])
  const nativeError = nodes(grid()).find(node => node.tag === 'wx-thumbnail-image')
  page[nativeError.attr.binderror](emittedEvent(nativeError))
  assert.deepEqual(imageSources(grid()), [])
  assert.deepEqual(byClass(grid(), 'recap-photo-placeholder').map(text), ['旧月份原文'])
  await page.onPullDownRefresh()
  assert.deepEqual(imageSources(grid()), [], 'a failed cover must stay out of the cache')

  reply = pageOf([record(original, recovered)])
  await page.onPullDownRefresh()
  assert.deepEqual(imageSources(grid()), [recovered])
  reply = pageOf([record([photos(2)[1]])])
  await page.onPullDownRefresh()
  assert.deepEqual(imageSources(grid()), [], 'a replaced photo must never show the previous photo')
  t.diagnostic(`2024-10 详情返回 1 s 命中缓存，16 s 后切月回切复用封面，错误回退与新签链恢复；该月列表共 ${pulls.length} 次`)
})

for (const errorDuringRefresh of [false, true]) {
  test(`#206 换图复用 URL，${errorDuringRefresh ? '刷新中原图报错' : '刷新后旧事件迟到'}保留新封面`, async t => {
    const src = preview(206)
    const record = file => moment('edited-recap', {
      momentDate: '2024-10-20', images: [file], previewImages: [src],
    })
    const requests = []
    const replacement = deferred()
    const page = timelinePage({
      getMomentsStats: async (year, month) => {
        requests.push(['stats', year, month])
        return { total: 1, countA: 1, countB: 0, placeCount: 0 }
      },
      listMomentsPage: async ({ year, month }) => {
        requests.push(['list', year, month])
        return requests.length === 2 ? pageOf([record(photos(2)[0])]) : replacement.promise
      },
    })
    page.likeOwner = page.currentLikeOwner()
    page.setData({ bootState: 'ready', viewMode: 'recap', recapYear: 2024, recapMonth: 10, recapYears: [] })
    const grid = () => byClass(renderPage(page.data), 'recap-photo-grid')[0]
    const cover = () => byClass(grid(), 'recap-photo-image')[0]
    await page.loadRecap(true)
    const previous = cover()
    assert.equal(previous.attr.src, src)
    const refresh = page.onPullDownRefresh()
    assert.deepEqual(imageSources(grid()), [src])
    const dispatchPreviousError = () => page[previous.attr.binderror](emittedEvent(previous))
    if (errorDuringRefresh) {
      dispatchPreviousError()
      assert.deepEqual(imageSources(grid()), [])
      assert.deepEqual(byClass(grid(), 'recap-photo-placeholder').map(text), ['一段测试回忆'])
    }
    replacement.resolve(pageOf([record(photos(2)[1])]))
    await refresh
    if (!errorDuringRefresh) dispatchPreviousError()
    t.diagnostic(`列表与统计请求 ${JSON.stringify(requests)}；新图 ${imageSources(grid()).length} 张，月错误 ${page.data.secondaryError || '无'}`)
    assert.deepEqual(imageSources(grid()), [src])
    const current = cover()
    assert.notEqual(current.attr['data-cover-attempt'], previous.attr['data-cover-attempt'])
    assert.equal(page.data.secondaryError, '')
    page[current.attr.binderror](emittedEvent(current))
    assert.deepEqual(imageSources(grid()), [])
    assert.deepEqual(requests, [['stats', 2024, 10], ['list', 2024, 10], ['stats', 2024, 10], ['list', 2024, 10]])
  })
}

test('#206 换账号或空间后，旧回顾的封面错误不会写入当前月份缓存', async t => {
  const src = preview(206)
  let openid = 'fixture-a'
  let space = 'fixture-space-a'
  const requests = []
  const page = timelinePage({
    getIdentity: () => ({ role: 'A', openid }),
    getCouple: () => ({ id: space, startDate: '2024-10-01' }),
    getMomentsStats: async (year, month) => {
      requests.push(['stats', space, openid, year, month])
      const total = Number(year === 2024 && month === 10)
      return { total, countA: total, countB: 0, placeCount: 0 }
    },
    listMomentsPage: async ({ year, month }) => {
      requests.push(['list', space, openid, year, month])
      if (year !== 2024 || month !== 10) return pageOf([])
      return pageOf([moment(space, { momentDate: '2024-10-20', images: photos(1), previewImages: [src] })])
    },
  })
  await page.onShow()
  requests.length = 0
  page.setData({ viewMode: 'recap', recapYear: 2024, recapMonth: 10 })
  await page.loadRecap(true)
  const grid = () => byClass(renderPage(page.data), 'recap-photo-grid')[0]
  const cover = () => byClass(grid(), 'recap-photo-image')[0]
  const original = cover()
  assert.equal(original.attr.src, src)
  page.onHide()
  openid = 'fixture-b'
  await page.onShow()
  const sameSpace = cover()
  page[original.attr.binderror](emittedEvent(original))
  const afterAccount = imageSources(grid())
  page.onHide()
  space = 'fixture-space-b'
  await page.onShow()
  page[sameSpace.attr.binderror](emittedEvent(sameSpace))
  const afterSpace = imageSources(grid())
  const monthlyReads = requests.filter(([, , , year, month]) => year === 2024 && month === 10)
  const beforeReturn = requests.length
  page.onHide()
  await page.onShow()
  const returnReads = requests.length - beforeReturn
  t.diagnostic(`换账号封面 ${afterAccount.length} 张；换空间封面 ${afterSpace.length} 张；直接返回新增请求 ${returnReads}；月请求 ${JSON.stringify(monthlyReads)}`)
  assert.deepEqual(afterAccount, [src])
  assert.deepEqual(afterSpace, [src])
  assert.deepEqual(imageSources(grid()), [src])
  assert.equal(page.data.secondaryError, '')
  assert.equal(returnReads, 0)
  assert.deepEqual(monthlyReads, [
    ['stats', 'fixture-space-a', 'fixture-a', 2024, 10], ['list', 'fixture-space-a', 'fixture-a', 2024, 10],
    ['stats', 'fixture-space-a', 'fixture-b', 2024, 10], ['list', 'fixture-space-a', 'fixture-b', 2024, 10],
    ['stats', 'fixture-space-b', 'fixture-b', 2024, 10], ['list', 'fixture-space-b', 'fixture-b', 2024, 10],
  ])
})

test('月回顾保留空月份缓存，失败后从月份下方重试并恢复新内容', async () => {
  let pending
  let items = []
  const page = timelinePage({
    getMomentsStats: async () => ({ total: items.length, countA: items.length, countB: 0, placeCount: 0 }),
    listMomentsPage: async () => pending?.promise ?? pageOf(items),
  })
  page.likeOwner = page.currentLikeOwner()
  page.setData({ bootState: 'ready', viewMode: 'recap', recapYear: 2026, recapMonth: 11 })
  page.updateRecapYears()
  await page.loadRecap(true)
  const panel = () => byClass(renderPage(page.data), 'recap-panel')[0]
  const empty = () => byClass(panel(), 'recap-empty')[0]
  assert.match(text(empty()), /这个月还很安静/)

  pending = deferred()
  const refresh = page.onPullDownRefresh()
  assert.match(text(empty()), /上次查看时，该月还没有回忆/)
  assert.match(text(panel()), /正在翻看这一月…/)
  pending.reject(new Error('回顾离线'))
  await refresh
  assert.match(text(empty()), /上次查看时，该月还没有回忆/)
  const retry = byClass(panel(), 'err-banner').find(node => node.attr.bindtap === 'onRetrySecondary')
  assert.ok(retry)
  assert.match(text(retry), /当前显示该月缓存/)

  pending = undefined
  items = [moment('new-recap')]
  page[retry.attr.bindtap]()
  await tick()
  assert.equal(empty(), undefined)
  assert.equal(byClass(panel(), 'err-banner').length, 0)
  assert.equal(byClass(panel(), 'recap-photo-card')[0].attr['data-id'], 'new-recap')
})

test('续页失败后多次触底不重试，点页脚按钮才沿原游标继续', async t => {
  const cursor = { momentDate: '2026-11-20', createdAt: 1, id: 'a' }
  const requests = []
  const firstPage = Array.from({ length: 20 }, (_, index) => moment(`a${index}`))
  const recovery = deferred()
  const page = timelinePage({ listMomentsPage: async options => {
    requests.push(options)
    if (requests.length === 1) return pageOf(firstPage, 21, cursor)
    if (requests.length === 2) throw new Error('尾页返回失败')
    if (options.skip === 0) throw new Error('刷新暂不可用')
    return recovery.promise
  } })
  const footer = () => byClass(renderPage(page.data), 'load-more')[0]
  const action = () => byClass(footer(), 'load-more__action')[0]
  await page.onShow()
  const beforeFailure = footer()
  await page.onReachBottom()
  assert.equal(page.data.skip, 20)
  const bottomEvents = Array.from({ length: 3 }, () => page.onReachBottom())
  const extraRequests = requests.length - 2
  t.diagnostic(`失败后 3 次触底额外请求=${extraRequests}`)
  assert.equal(extraRequests, 0)
  await Promise.all(bottomEvents)
  assert.match(text(beforeFailure), /加载更多/)
  assert.match(text(footer()), /加载更多失败/)
  await page.onPullDownRefresh()
  assert.match(text(byClass(renderPage(page.data), 'err-banner')[0]), /刷新失败/)
  await page.onReachBottom()
  assert.equal(requests.length, 3)
  const retry = action()
  assert.equal(retry.tag, 'wx-button')
  assert.equal(text(retry), '重试加载更多')
  const pending = page[retry.attr.bindtap]()
  assert.match(text(footer()), /正在加载更多回忆/)
  assert.equal(action(), undefined)
  await page[retry.attr.bindtap]()
  await page.onReachBottom()
  assert.equal(requests.length, 4)
  assert.deepEqual([requests[3].cursor, requests[3].skip], [cursor, 20])
  recovery.resolve(pageOf([moment('b')]))
  await pending
  assert.equal(page.data.skip, 21)
  assert.equal(page.data.loadMoreError, '')
  assert.match(text(footer()), /故事暂时翻到这里/)
  assert.ok(byClass(renderPage(page.data), 'scene').some(node => node.attr['data-id'] === 'b'))
})

test('长列表刷新期间暂停续页，换筛选后旧续页失败不污染新页脚', async t => {
  const requests = []
  const batch = start => Array.from({ length: 20 }, (_, index) => moment(`old-${start + index}`))
  const cursor = id => ({ momentDate: '2026-11-20', createdAt: 1, id })
  const refreshBatch = deferred()
  const oldContinuation = deferred()
  const page = timelinePage({ listMomentsPage: options => {
    requests.push(options)
    if (options.tag === 'daily') return Promise.resolve(pageOf([moment('daily')]))
    if (requests.length === 5 && options.skip === 40) return refreshBatch.promise
    if (options.skip === 60) return oldContinuation.promise
    const items = Array.from({ length: options.limit / 20 }, (_, index) => batch(options.skip + index * 20)).flat()
    return Promise.resolve(pageOf(items, 80, cursor(items.at(-1).id)))
  } })
  const tree = () => renderPage(page.data)
  const footer = () => byClass(tree(), 'load-more')[0]
  const action = () => byClass(footer(), 'load-more__action')[0]
  await page.onShow()
  await page.onReachBottom()
  await page.onReachBottom()
  const pull = page.onPullDownRefresh()
  await tick()
  t.diagnostic(`刷新第二批等待时页脚=${text(footer())}`)
  assert.match(text(footer()), /正在刷新，当前显示上次加载的回忆/)
  assert.equal(action(), undefined)
  assert.equal(byClass(tree(), 'scene').length, 60)
  await page.onReachBottom()
  await page.onRetryMore()
  assert.equal(requests.length, 5)
  refreshBatch.reject(new Error('刷新第二批超时'))
  await pull
  assert.match(text(byClass(tree(), 'err-banner')[0]), /刷新失败.*当前显示上次加载的内容/)

  assert.equal(action().tag, 'wx-button')
  assert.equal(text(action()), '加载更多')
  const continuation = page[action().attr.bindtap]()
  assert.deepEqual([requests.at(-1).skip, requests.at(-1).cursor.id], [60, 'old-59'])
  page.onPickFilter({ currentTarget: { dataset: { key: 'daily' } } })
  await tick()
  oldContinuation.reject(new Error('旧筛选续页超时'))
  await continuation
  assert.deepEqual(byClass(tree(), 'scene').map(node => node.attr['data-id']), ['daily'])
  assert.equal(page.data.loadMoreError, '')
  assert.equal(action(), undefined)
  assert.match(text(footer()), /故事暂时翻到这里/)
})

test('时间线点赞回包按 ID 回写，读取晚到、刷新重排及下一次写入失败都保留正确计数', async () => {
  const requests = []
  const writes = []
  const page = timelinePage({
    listMomentsPage: () => { const request = deferred(); requests.push(request); return request.promise },
    setMomentLike: (id, liked) => { const request = deferred(); writes.push({ request, id, liked }); return request.promise },
  })
  const a = moment('a', { likedByMe: false, likeCount: 0 })
  const b = moment('b', { likedByMe: false, likeCount: 0 })
  const show = page.onShow()
  await tick()
  requests.shift().resolve(pageOf([a, b]))
  await show
  const button = id => byClass(renderPage(page.data), 'scene__pulse-like').find(node => node.attr['data-id'] === id)
  const scene = id => page.data.rows.find(row => row.type === 'moment' && row.scene.id === id).scene
  const tapLike = id => {
    const control = button(id)
    return page[control.attr.catchtap](emittedEvent(control))
  }
  const firstWrite = tapLike('a')
  assert.equal(button('a').attr.ariaDisabled, true)
  assert.equal(button('b').attr.ariaDisabled, false)
  await tapLike('a')
  assert.equal(writes.length, 1)
  const rewriting = page.onPullDownRefresh()
  await tick()
  const first = writes.shift()
  assert.deepEqual([first.id, first.liked], ['a', true])
  first.request.resolve({ likedByA: true, likedByB: true, count: 2 })
  await firstWrite
  requests.shift().resolve(pageOf([b, a]))
  await rewriting
  assert.deepEqual([scene('a').likedByMe, scene('a').likeCount, scene('b').likeCount], [true, 2, 0])
  assert.equal(button('a').attr.ariaDisabled, false)
  const secondWrite = tapLike('a')
  page.collectionsLoaded = true
  page.onSwitchView({ currentTarget: { dataset: { mode: 'collections' } } })
  assert.equal(button('a'), undefined)
  page.onSwitchView({ currentTarget: { dataset: { mode: 'timeline' } } })
  await page.onShow()
  assert.equal(button('a').attr.ariaDisabled, true)
  const latestRefresh = page.onPullDownRefresh()
  await tick()
  requests.shift().resolve(pageOf([{ ...a, likedByMe: true, likeCount: 1 }, b]))
  await latestRefresh
  assert.deepEqual([scene('a').likedByMe, scene('a').likeCount], [false, 0])
  assert.equal(button('a').attr.ariaDisabled, true)
  assert.equal(button('b').attr.ariaDisabled, false)
  const second = writes.shift()
  assert.deepEqual([second.id, second.liked], ['a', false])
  second.request.reject(Object.assign(new Error('取消失败'), { business: true }))
  await secondWrite
  assert.deepEqual([scene('a').likedByMe, scene('a').likeCount], [true, 1])
  assert.equal(button('a').attr.ariaDisabled, false)
})


test('时间线打开详情后，两页接收迟到的点赞成功回包并忽略较早读取', async () => {
  const listeners = new Map()
  const channel = {
    on(name, fn) { listeners.set(name, fn) },
    off(name, fn) { if (listeners.get(name) === fn) listeners.delete(name) },
    emit(name, ...args) { listeners.get(name)?.(...args) },
  }
  const read = deferred()
  const writeFromList = deferred()
  const writeFromDetail = deferred()
  const record = moment('shared', { likedByMe: false, likeCount: 0 })
  let opening
  const detail = loadPage('moment-detail', { getStorageSync() {}, vibrateShort() {} }, {
    getIdentity: () => ({ role: 'A' }), getMoment: async () => record,
    commentDraftKey: id => `comment:${id}`,
    listCommentsPage: async () => ({ items: [], nextCursor: null }), getMomentLikes: () => read.promise,
    getMomentNeighbors: async () => ({ index: 1, total: 1 }),
    setMomentLike(id, liked) { assert.deepEqual([id, liked], ['shared', false]); return writeFromDetail.promise },
  }, {
    '../../services/page-boot': { ensureCloudReadyState: async () => 'ready' },
    '../../services/theme': { getThemeStyle: () => '', syncTheme() {} },
    '../../services/moments-list-state': { markMomentsListStale() {}, followMomentEdits: () => () => {} },
  })
  detail.getOpenerEventChannel = () => channel
  const feed = timelinePage({
    listMomentsPage: async () => pageOf([record]),
    setMomentLike(id, liked) { assert.deepEqual([id, liked], ['shared', true]); return writeFromList.promise },
  }, {
    navigateTo({ url, events, success }) {
      assert.equal(url, '/pages/moment-detail/moment-detail?id=shared')
      for (const [name, fn] of Object.entries(events)) channel.on(name, fn)
      success({ eventChannel: channel })
      opening = detail.onLoad({ id: 'shared' })
    },
  })
  await feed.onShow()
  const card = byClass(renderPage(feed.data), 'scene')[0]
  const listLike = () => byClass(renderPage(feed.data), 'scene__pulse-like')[0]
  const like = listLike()
  const listWrite = feed[like.attr.catchtap](emittedEvent(like))
  assert.equal(listLike().attr.ariaDisabled, true)
  tap(feed, card)
  await tick()
  writeFromList.resolve({ likedByA: true, likedByB: true, count: 2 })
  await listWrite
  read.resolve({ likedByA: false, likedByB: false, count: 0 })
  await opening
  assert.deepEqual([detail.data.liked, detail.data.likeCount], [true, 2])

  const detailWrite = detail.onToggleLike()
  detail.onUnload()
  await feed.onShow()
  assert.equal(listLike().attr.ariaDisabled, false)
  writeFromDetail.resolve({ likedByA: false, likedByB: true, count: 1 })
  await detailWrite
  const scene = feed.data.rows.find(row => row.type === 'moment').scene
  assert.deepEqual([scene.likedByMe, scene.likeCount], [false, 1])
})


test('列表保留已知点赞，未知项先读取，写成功后只在统计失败时补读', async () => {
  const known = moment('known', { likedByMe: true, likeCount: 2 })
  const reads = []
  const writes = []
  const toasts = []
  let items = [known, moment('zero', { likedByMe: false, likeCount: 0 })]
  const page = timelinePage({
    listMomentsPage: async () => pageOf(items),
    getMomentLikes(id) { const request = deferred(); reads.push({ id, request }); return request.promise },
    setMomentLike(id, liked) { const request = deferred(); writes.push({ id, liked, request }); return request.promise },
  }, { showToast: ({ title }) => toasts.push(title) })
  const button = id => byClass(renderPage(page.data), 'scene__pulse-like').find(node => node.attr['data-id'] === id)
  const tapLike = id => page.onToggleSceneLike(emittedEvent(button(id)))
  await page.onShow()
  assert.deepEqual(likeDisplay(button('zero')), ['heart', '', false])
  assert.equal(reads.length, 0)
  items = [moment('unknown', { likesUnknown: true }), moment('known', { likesUnknown: true })]
  await page.onPullDownRefresh()
  assert.deepEqual(likeDisplay(button('known')), ['heart-fill', '2', true])
  assert.equal(text(button('unknown')), '重试')
  const retry = tapLike('unknown')
  assert.equal(button('unknown').attr.ariaDisabled, true)
  await page.onPullDownRefresh()
  assert.equal(button('unknown').attr.ariaDisabled, true)
  await tapLike('unknown')
  assert.deepEqual(reads.map(request => request.id), ['unknown'])
  assert.equal(writes.length, 0)
  reads.shift().request.reject(new Error('读失败'))
  await retry
  assert.equal(button('unknown').attr.ariaDisabled, false)
  assert.equal(text(button('unknown')), '重试')
  assert.deepEqual(toasts, ['点赞状态未加载，请重试'])
  const recovered = tapLike('unknown')
  reads.shift().request.resolve({ likedByA: true, likedByB: false, count: 1 })
  await recovered
  assert.equal(button('unknown').attr.ariaDisabled, false)
  assert.deepEqual(likeDisplay(button('unknown')), ['heart-fill', '1', true])
  assert.equal(writes.length, 0)
  const cancel = tapLike('known')
  const write = writes.shift()
  assert.deepEqual([write.id, write.liked], ['known', false])
  write.request.resolve({ likedByA: false, likedByB: false, count: 0, summaryUnavailable: true })
  await cancel
  assert.deepEqual(likeDisplay(button('known')), ['heart', '1', false])
  assert.equal(reads[0].id, 'known')
  assert.equal(button('known').attr.ariaDisabled, false)
  reads.shift().request.resolve({ likedByA: false, likedByB: false, count: 0 })
  await tick()
  assert.deepEqual(likeDisplay(button('known')), ['heart', '', false])
  const like = tapLike('known')
  writes.shift().request.resolve({ likedByA: true, likedByB: false, count: 1 })
  await like
  assert.equal(reads.length, 0)
  assert.deepEqual(likeDisplay(button('known')), ['heart-fill', '1', true])
})

test('#103 跨九个月浏览和筛选，时间线仅保留当前记录与有限的历史点赞', async t => {
  const months = Array.from({ length: 9 }, (_, index) => index + 1)
  const records = months.flatMap(month => Array.from({ length: 60 }, (_, index) => moment(`${month}-${index}`, {
    momentDate: `2026-${String(month).padStart(2, '0')}-12`,
    tag: index % 2 ? 'travel' : 'daily',
    likedByMe: index % 3 === 0, likeCount: index % 3 === 0 ? 2 : index % 2,
  })))
  const select = ({ month, tag }) => records.filter(item => (!month || Number(item.id.split('-')[0]) === month) && (!tag || item.tag === tag))
  let returnUnknown = false
  let openid = 'test-author'
  const page = timelinePage({
    getIdentity: () => ({ role: 'A', openid }),
    listMomentsPage: async options => {
      const items = select(options)
      const skip = options.skip ?? 0
      const batch = items.slice(skip, skip + options.limit)
      return pageOf(returnUnknown ? batch.map(item => ({ ...item, likesUnknown: true })) : batch,
        items.length, skip + batch.length < items.length ? { offset: skip + batch.length } : undefined)
    },
    getMomentsStats: async (year, month) => ({ total: select({ month }).length, countA: 60, countB: 0, placeCount: 0 }),
    getOldestRecapYear: async () => 2026,
    listMapPlaces: async () => ({ places: [], cities: [] }),
    listMomentCollections: async () => ({ tags: [], places: [] }),
  })
  const event = dataset => ({ currentTarget: { dataset } })
  const drain = async () => { while (page.data.hasMore) await page.onReachBottom() }
  const verify = expected => {
    assert.deepEqual(Array.from(page.data.rows.filter(row => row.type === 'moment'), row =>
      [row.key, row.scene.likedByMe, row.scene.likeCount, Boolean(row.likesUnknown)]),
    expected.map(item => [item.id, item.likedByMe, item.likeCount, false]))
    expected.forEach(item => assert.ok(page.confirmedLikes.has(item.id), item.id))
  }
  const sizes = []
  await page.onShow()
  for (const month of months) {
    page.setData({ recapYear: 2026, recapMonth: month })
    page.onOpenRecap()
    await tick()
    await drain()
    verify(select({ month }))
    sizes.push(page.confirmedLikes.size)
  }
  t.diagnostic(`九个月各显示 60 条时，缓存大小：${sizes.join(' → ')}`)
  assert.equal(sizes[0], 60)
  assert.equal(Math.max(...sizes), 140)
  assert.equal(page.confirmedLikes.has('1-0'), false)
  for (const mode of ['map', 'collections', 'recap', 'timeline']) {
    page.onSwitchView(event({ mode }))
    await tick()
    assert.equal(page.data.secondaryError, '')
    assert.equal(page.data.secondaryLoading || page.data.recapLoading, false)
    assert.equal(byClass(renderPage(page.data), 'scene').length, mode === 'timeline' ? 60 : 0)
    assert.equal(page.confirmedLikes.size, 140)
  }
  verify(select({ month: 9 }))
  returnUnknown = true
  page.onPickFilter(event({ key: 'travel' }))
  await tick()
  await drain()
  verify(select({ month: 9, tag: 'travel' }))
  assert.ok(page.confirmedLikes.size <= 30 + 80)
  returnUnknown = false
  await page.onClearAllFilters()
  await drain()
  verify(records)
  assert.equal(page.confirmedLikes.size, 540, '当前长列表的点赞不得被淘汰')
  page.onPickFilter(event({ key: 'daily' }))
  await tick()
  verify(select({ tag: 'daily' }).slice(0, 20))
  assert.equal(page.confirmedLikes.size, 100)
  openid = 'different-synthetic-author'
  returnUnknown = true
  await page.onShow()
  assert.equal(page.confirmedLikes.size, 0)
  assert.ok(page.data.rows.filter(row => row.type === 'moment').every(row => row.likesUnknown))
})

test('#103 淘汰历史时保留离屏点赞读写及等待读取的详情确认', async () => {
  const older = Array.from({ length: 120 }, (_, index) => moment(`old-${index}`, { likedByMe: true, likeCount: 2 }))
  const shared = moment('shared', { likedByMe: false, likeCount: 0 })
  const write = deferred()
  const likeRead = deferred()
  const feedRead = deferred()
  const emitted = []
  let detailEvents
  const page = timelinePage({
    listMomentsPage: async ({ month, skip = 0, limit }) => {
      if (month === 3) return feedRead.promise
      const items = month === 2 ? [moment('other', { likedByMe: false, likeCount: 0 })] : older
      return pageOf(items.slice(skip, skip + limit), items.length, skip + limit < items.length ? { offset: skip + limit } : undefined)
    },
    setMomentLike: id => id === 'old-0' ? write.promise : Promise.resolve({ likedByA: false, count: 0, summaryUnavailable: true }),
    getMomentLikes: id => {
      assert.equal(id, 'old-1')
      return likeRead.promise
    },
  }, {
    navigateTo({ events, success }) {
      detailEvents = events
      success({ eventChannel: { emit: (...args) => emitted.push(args) } })
    },
  })
  const event = dataset => ({ currentTarget: { dataset } })
  const openMonth = async month => {
    page.setData({ recapYear: 2026, recapMonth: month })
    page.onOpenRecap()
    await tick()
  }
  await page.onShow()
  const pendingWrite = page.onToggleSceneLike(event({ id: 'old-0' }))
  await page.onToggleSceneLike(event({ id: 'old-1' }))
  const pinnedRead = page.confirmedLikes.get('old-1')
  while (page.data.hasMore) await page.onReachBottom()
  await openMonth(2)
  assert.equal(page.confirmedLikes.size, 83)
  assert.equal(page.confirmedLikes.has('old-0'), true)
  assert.equal(page.confirmedLikes.get('old-1'), pinnedRead)
  assert.equal(page.confirmedLikes.has('old-2'), false)
  tap(page, byClass(renderPage(page.data), 'scene').find(card => card.attr['data-id'] === 'other'))
  await openMonth(3)
  detailEvents.momentLikeChanged('shared', true, 2)
  for (const { id } of older) {
    if (id !== 'old-1') detailEvents.momentLikeChanged(id, false, 1)
  }
  feedRead.resolve(pageOf([shared]))
  await tick()
  const row = page.data.rows.find(row => row.key === shared.id)
  assert.deepEqual([row.scene.likedByMe, row.scene.likeCount], [true, 2])
  assert.equal(page.confirmedLikes.size, 83)
  write.reject(Object.assign(new Error('测试写入失败'), { business: true }))
  await pendingWrite
  assert.equal(page.confirmedLikes.has('old-0'), false)
  likeRead.resolve({ likedByA: true, count: 2 })
  await tick()
  assert.deepEqual(emitted, [['timelineLikeChanged', 'old-1', true, 2]])
  assert.equal(page.confirmedLikes.size, 81)
  assert.equal(page.likePending.size + page.likeReads.size, 0)
})

test('#143 回切时两个旧列表读取不能覆盖已淘汰记录的点赞补读', async t => {
  for (const order of [[0, 1], [1, 0]]) {
    await t.test(`列表回包顺序 ${order.join(' → ')}`, async () => {
      const records = Array.from({ length: 120 }, (_, index) => moment(`history-${index}`, {
        momentDate: '2026-04-10', likedByMe: true, likeCount: 1,
      }))
      const target = records[0]
      const current = moment('current', { momentDate: '2026-04-09', likedByMe: true, likeCount: 2 })
      const couple = { id: 'fixture-space', startDate: '2026-01-01' }
      const reading = deferred()
      const writing = deferred()
      const feeds = []
      const reads = []
      const writes = []
      let source = records
      let holdFeeds = false
      const page = timelinePage({
        getCouple: () => couple,
        listMomentCollections: async () => ({ tags: [], places: [] }),
        listMomentsPage: async ({ skip = 0, limit }) => {
          if (holdFeeds) {
            const request = deferred()
            feeds.push(request)
            return request.promise
          }
          const items = source.slice(skip, skip + limit)
          return pageOf(items, source.length, skip + items.length < source.length ? { offset: skip + items.length } : undefined)
        },
        getMomentLikes(id) { reads.push(id); return reading.promise },
        setMomentLike(id, liked) { writes.push([id, liked]); return writing.promise },
      })
      const event = dataset => ({ currentTarget: { dataset } })
      const button = id => byClass(renderPage(page.data), 'scene__pulse-like').find(node => node.attr['data-id'] === id)
      const tapLike = () => {
        const control = button(target.id)
        return page[control.attr.catchtap](emittedEvent(control))
      }
      const milestones = () => Array.from(page.data.rows.filter(row => row.title === '在一起 100 天'), row => row.key)
      const openMonth = async month => {
        page.setData({ recapYear: 2026, recapMonth: month })
        page.onOpenRecap()
        await tick()
      }
      await page.onShow()
      while (page.data.hasMore) await page.onReachBottom()
      assert.equal(page.confirmedLikes.size, 120)
      assert.deepEqual(likeDisplay(button(target.id)), ['heart-fill', '1', true])
      assert.deepEqual(milestones(), ['rel-2026-04-10'])
      source = [current]
      await openMonth(4)
      assert.equal(page.confirmedLikes.size, 1 + 80)
      assert.equal(page.confirmedLikes.has(target.id), false)
      couple.startDate = '2025-12-31'
      await page.onShow()
      assert.deepEqual(milestones(), ['rel-2026-04-09'])
      assert.deepEqual(likeDisplay(button(current.id)), ['heart-fill', '2', true])

      source = [{ ...target, likedByMe: undefined, likeCount: undefined, likesUnknown: true }]
      await openMonth(3)
      assert.equal(text(button(target.id)), '重试')
      holdFeeds = true
      const refreshes = [page.onPullDownRefresh()]
      await tick()
      refreshes.push(page.onPullDownRefresh())
      await tick()
      assert.equal(feeds.length, 2)
      const read = tapLike()
      page.onSwitchView(event({ mode: 'collections' }))
      await tick()
      assert.equal(button(target.id), undefined)
      page.onSwitchView(event({ mode: 'timeline' }))
      couple.startDate = '2026-01-01'
      await page.onShow()
      for (const index of order) {
        feeds[index].resolve(pageOf([target]))
        await refreshes[index]
        assert.deepEqual(milestones(), ['rel-2026-04-10'])
        assert.equal(text(button(target.id)), '重试')
        assert.doesNotMatch(button(target.id).attr.class, /\bis-on\b/)
        assert.equal(button(target.id).attr.ariaDisabled, true)
      }
      await tapLike()
      assert.deepEqual(reads, [target.id])
      assert.deepEqual(writes, [])
      reading.resolve({ likedByA: true, likedByB: true, count: 2 })
      await read
      assert.deepEqual(likeDisplay(button(target.id)), ['heart-fill', '2', true])

      const refreshDuringWrite = page.onPullDownRefresh()
      await tick()
      assert.equal(feeds.length, 3)
      const write = tapLike()
      assert.deepEqual(likeDisplay(button(target.id)), ['heart', '1', false])
      feeds[2].resolve(pageOf([target]))
      await refreshDuringWrite
      assert.deepEqual(likeDisplay(button(target.id)), ['heart', '1', false])
      assert.equal(button(target.id).attr.ariaDisabled, true)
      await tapLike()
      assert.deepEqual(writes, [[target.id, false]])
      writing.resolve({ likedByA: false, likedByB: true, count: 1 })
      await write
      assert.deepEqual(likeDisplay(button(target.id)), ['heart', '1', false])
      assert.equal(button(target.id).attr.ariaDisabled, false)
    })
  }
})

test('#105 回忆组件只在接近可视区加载，旧缩略不可覆盖新图，缩略失效回退到原图', async () => {
  const requests = []
  const invalidations = []
  let component
  let intersect
  let disconnected = 0
  const src = preview(1)
  const newer = preview(2)
  const errors = []
  loadTs('components/thumbnail-image/thumbnail-image', { Component(options) { component = options } }, {
    '../../utils/media-url': {
      requestThumbnail: (url, maxEdge) => ({
        result: new Promise(resolve => requests.push({ url, maxEdge, resolve })),
        cancel() {},
      }),
      invalidateThumbnail: (...args) => invalidations.push(args),
      retainThumbnailDisplay: () => () => {},
    },
  })
  const image = {
    ...component.methods,
    properties: { src, maxEdge: 480 },
    data: { src, displaySrc: '' },
    setData(patch) { Object.assign(this.data, patch) },
    triggerEvent(event) { errors.push(event) },
    createIntersectionObserver() {
      return {
        relativeToViewport() { return this },
        observe(_selector, callback) { intersect = callback },
        disconnect() { disconnected++ },
      }
    },
  }
  component.lifetimes.ready.call(image)
  intersect({ intersectionRatio: 0 })
  assert.equal(requests.length, 0)
  intersect({ intersectionRatio: 0.4 })
  assert.equal(disconnected, 0, 'keep observing so queued previews can be cancelled')
  assert.equal(requests[0].url, src)
  assert.equal(requests[0].maxEdge, 480)
  image.data.src = image.properties.src = newer
  component.observers['src, maxEdge, stored'].call(image)
  requests[0].resolve('wxfile://stale.jpg')
  await Promise.resolve()
  assert.equal(image.data.displaySrc, '')
  requests[1].resolve('wxfile://current.jpg')
  await Promise.resolve()
  assert.equal(image.data.displaySrc, 'wxfile://current.jpg')
  const errorEvent = () => {
    const node = nodes(renderThumbnail(image.data)).find(node => node.tag === 'wx-image')
    assert.equal(node?.attr.binderror, 'onImageError')
    return emittedEvent(node)
  }
  image.onImageError(errorEvent())
  assert.equal(image.data.displaySrc, newer)
  assert.deepEqual(invalidations, [[newer, 480, 'wxfile://current.jpg']])
  assert.deepEqual(errors, [])

  const oldOriginalError = errorEvent()
  image.properties.maxEdge = 640
  component.observers['src, maxEdge, stored'].call(image)
  requests[2].resolve(newer)
  await Promise.resolve()
  image.onImageError(oldOriginalError)
  assert.deepEqual(errors, [], 'a late native error cannot discard a new image using the same URL')
  image.onImageError(errorEvent())
  assert.deepEqual(errors, ['error'])
})

function mountTimelineThumbnail(cardNode, overrides = {}, cloudUrls) {
  let component
  let intersect
  const requests = []
  const errors = []
  loadTs('components/thumbnail-image/thumbnail-image', { Component(options) { component = options } }, {
    ...(cloudUrls && { '../../utils/cloud-url-cache': cloudUrls }),
    '../../utils/media-url': {
      requestThumbnail(url) {
        requests.push(url)
        return { result: Promise.resolve('wxfile://synthetic-thumb.jpg'), cancel() {} }
      },
      invalidateThumbnail() {},
      retainThumbnailDisplay: () => () => {},
      ...overrides,
    },
  })
  const image = {
    ...component.methods,
    properties: { ...Object.fromEntries(Object.entries(component.properties).map(([key, prop]) => [key, prop.value])),
      src: cardNode.attr.src, stored: Boolean(cardNode.attr.stored), original: cardNode.attr.original || '',
      maxEdge: cardNode.attr['max-edge'], photoLabel: cardNode.attr['photo-label'] || '回忆照片',
      retryable: Boolean(cardNode.attr.retryable) },
    data: { ...component.data },
    setData(patch) { Object.assign(this.data, patch) },
    triggerEvent(name) { errors.push(name) },
    createIntersectionObserver() {
      return { relativeToViewport() { return this }, observe(_selector, callback) { intersect = callback }, disconnect() {} }
    },
  }
  component.lifetimes.ready.call(image)
  return {
    image, errors, requests,
    intersect(visible) { intersect({ intersectionRatio: Number(visible) }) },
    page(event) { component.pageLifetimes[event].call(image) },
    detach() { component.lifetimes.detached.call(image) },
    render() { return renderThumbnail({ ...image.properties, ...image.data }) },
  }
}

const nativeThumbnail = run => nodes(run.render()).find(node => node.tag === 'wx-image')
const thumbnailRetries = run => byClass(run.render(), 'thumbnail-image__retry')
const emitThumbnail = (run, node, binding) => run.image[node.attr[binding]](emittedEvent(node))

test('空缩略结果回退一次，同源仍先按缩略策略请求', async () => {
  for (const sameSource of [false, true]) {
    const original = 'cloud://fixture/original.jpg'
    const src = sameSource ? original : 'cloud://fixture/preview.jpg'
    const calls = []
    const run = mountTimelineThumbnail({ attr: { src, original, 'max-edge': 320 } }, {
      requestThumbnail(source, edge) {
        calls.push(['thumbnail', source, edge])
        return { result: Promise.resolve(''), cancel() {} }
      },
      async toDisplayUrl(source) {
        calls.push(['original', source])
        return 'wxfile://fixture-original.jpg'
      },
    })
    run.intersect(true)
    await new Promise(resolve => setImmediate(resolve))
    const native = nativeThumbnail(run)
    assert.equal(native.attr.src, 'wxfile://fixture-original.jpg')
    emitThumbnail(run, native, 'bindload')
    assert.equal(run.image.data.status, 'ready')
    emitThumbnail(run, native, 'binderror')
    assert.equal(run.image.data.status, 'failed')
    assert.deepEqual(calls, [['thumbnail', src, 320], ['original', original]])
    run.detach()
  }
})

test('第182轮 时间线缩略图仅失败时原位重试，同 URL 的迟到回调和重复点击无效', async t => {
  const actionCounts = []
  for (const count of [1, 2, 5]) {
    const urls = previews(count)
    const { card } = renderMoment(moment(`thumbnail-${count}`, { images: photos(count), previewImages: urls, coverUrl: urls[0] }))
    const mounts = nodes(card).filter(node => node.tag === 'wx-thumbnail-image')
    const run = mountTimelineThumbnail(mounts[0])
    const sibling = mounts[1] && mountTimelineThumbnail(mounts[1])
    run.intersect(true)
    sibling?.intersect(true)
    await tick()
    const oldThumb = nativeThumbnail(run)
    assert.equal(thumbnailRetries(run).length, 0)
    emitThumbnail(run, oldThumb, 'binderror')
    const oldSource = nativeThumbnail(run)
    assert.equal(oldSource.attr.src, urls[0])
    assert.equal(thumbnailRetries(run).length, 0)
    emitThumbnail(run, oldSource, 'binderror')
    assert.equal(run.image.data.status, 'failed')
    if (sibling) {
      emitThumbnail(sibling, nativeThumbnail(sibling), 'bindload')
      assert.equal(thumbnailRetries(sibling).length, 0)
    }
    const actions = thumbnailRetries(run)
    actionCounts.push(actions.length)
    t.diagnostic(`${count} 张图布局：失败后重试入口=${actions.length}，失败链后请求=${run.requests.length}`)
    const [retry] = actions
    if (!retry) {
      run.detach()
      sibling?.detach()
      continue
    }
    assert.equal(card.attr.bindtap, 'onTapScene')
    assert.equal(retry.tag, 'wx-button')
    assert.equal(retry.attr.catchtap, 'onRetry')
    run.page('hide')
    emitThumbnail(run, retry, 'catchtap')
    assert.equal(run.requests.length, 1, '隐藏期间的迟到点击没有重试')
    run.page('show')
    assert.equal(run.requests.length, 1, '返回页面不重复请求已失败照片')
    emitThumbnail(run, retry, 'catchtap')
    emitThumbnail(run, retry, 'catchtap')
    assert.equal(run.requests.length, 2, '连续点击合并为一次重试')
    await tick()
    assert.equal(thumbnailRetries(run).length, 0)
    assert.equal(nativeThumbnail(run).attr.src, oldThumb.attr.src)
    emitThumbnail(run, oldThumb, 'bindload')
    emitThumbnail(run, oldThumb, 'binderror')
    emitThumbnail(run, oldSource, 'binderror')
    assert.equal(run.image.data.status, 'loading')
    emitThumbnail(run, nativeThumbnail(run), 'binderror')
    emitThumbnail(run, nativeThumbnail(run), 'binderror')
    const [newRetry] = thumbnailRetries(run)
    assert.ok(newRetry, '恢复失败后继续提供重试')
    emitThumbnail(run, retry, 'catchtap')
    assert.equal(run.requests.length, 2, '上一轮按钮不能重试本轮失败')
    emitThumbnail(run, newRetry, 'catchtap')
    await tick()
    emitThumbnail(run, nativeThumbnail(run), 'bindload')
    assert.equal(run.image.data.status, 'ready')
    assert.equal(thumbnailRetries(run).length, 0)
    assert.equal(run.requests.length, 3)
    assert.equal(run.errors.length, 2)
    assert.equal(sibling?.requests.length ?? 1, 1)
    run.detach()
    emitThumbnail(run, newRetry, 'catchtap')
    assert.equal(run.requests.length, 3)
    sibling?.detach()
    t.diagnostic(`${count} 张图布局：两次有效点击共 3 次缩略请求，恢复 1 张，迟到事件额外请求 0 次`)
  }
  assert.deepEqual(actionCounts, [1, 1, 1])
})

test('第182轮 隐藏或滚出后迟到的缩略图错误，等可见才加载原始 URL', async t => {
  const fallbackCounts = []
  for (const boundary of ['hide', 'scroll']) {
    const { card } = renderMoment(moment(boundary, { images: photos(1), previewImages: previews(1), coverUrl: preview(0) }))
    const run = mountTimelineThumbnail(nodes(card).find(node => node.tag === 'wx-thumbnail-image'))
    run.intersect(true)
    await tick()
    const obsolete = nativeThumbnail(run)
    if (boundary === 'hide') run.page('hide')
    else run.intersect(false)
    emitThumbnail(run, obsolete, 'binderror')
    const hiddenFallbacks = Number(Boolean(nativeThumbnail(run)))
    fallbackCounts.push(hiddenFallbacks)
    t.diagnostic(`${boundary}：后台原始 URL 节点=${hiddenFallbacks}`)
    assert.equal(thumbnailRetries(run).length, 0)
    if (boundary === 'hide') run.page('show')
    else run.intersect(true)
    const source = nativeThumbnail(run)
    assert.equal(source.attr.src, preview(0))
    emitThumbnail(run, obsolete, 'binderror')
    emitThumbnail(run, source, 'bindload')
    assert.equal(run.image.data.status, 'ready')
    assert.equal(run.requests.length, 1)
    run.detach()
  }
  assert.deepEqual(fallbackCounts, [0, 0])
})

test('第182轮 已存缩略图重试后忽略隐藏期间迟到的原图签链', async t => {
  const src = preview(0)
  const [original] = photos(1)
  const fallback = renderCinemaFallback(moment('stored-retry', {
    images: [original], previewImages: [src], coverUrl: src, storedPreviewURLs: [src], previewOriginals: { [src]: original },
  }), src)
  const signings = []
  const run = mountTimelineThumbnail(fallback, {
    toDisplayUrl(fileID) {
      signings.push({ fileID, ...deferred() })
      return signings.at(-1).promise
    },
  })
  run.intersect(true)
  const firstStored = nativeThumbnail(run)
  assert.equal(firstStored.attr.src, src)
  emitThumbnail(run, firstStored, 'binderror')
  signings[0].reject(new Error('synthetic network failure'))
  await tick()
  const [retry] = thumbnailRetries(run)
  assert.ok(retry)
  emitThumbnail(run, retry, 'catchtap')
  const retriedStored = nativeThumbnail(run)
  assert.equal(retriedStored.attr.src, src)
  assert.notEqual(retriedStored.attr['data-attempt'], firstStored.attr['data-attempt'])
  emitThumbnail(run, firstStored, 'binderror')
  assert.equal(signings.length, 1)
  emitThumbnail(run, retriedStored, 'binderror')
  run.page('hide')
  run.page('show')
  assert.deepEqual(signings.map(signing => signing.fileID), [original, original, original])
  signings[1].resolve(preview(1))
  await tick()
  assert.equal(nativeThumbnail(run), undefined)
  assert.equal(run.image.data.status, 'loading')
  signings[2].resolve(preview(2))
  await tick()
  const currentOriginal = nativeThumbnail(run)
  assert.equal(currentOriginal.attr.src, preview(2))
  emitThumbnail(run, currentOriginal, 'bindload')
  assert.equal(run.image.data.status, 'ready')
  assert.equal(run.errors.length, 1)
  assert.equal(run.requests.length, 0, '已存缩略图没有启动本地缩略生成')
  assert.equal(thumbnailRetries(run).length, 0)
  run.detach()
  t.diagnostic('已存缩略图：本地缩略生成 0 次，原图解析调用 3 次，迟到回执挂载 0 次，恢复 1 张')
})

test('#105 缩略下载失败后重复写入相同属性，保留原图且不再下载', async () => {
  const src = preview(105)
  const downloads = []
  const media = loadTs('utils/media-url', {
    wx: {
      downloadFile({ url, fail }) {
        downloads.push(url)
        fail(new Error('thumbnail download unavailable'))
      },
      compressImage() {},
      getFileSystemManager() {},
    },
  }, { '../services/store': {}, './cloud-url-cache': {} })
  let component
  let intersect
  loadTs('components/thumbnail-image/thumbnail-image', { Component(options) { component = options } }, {
    '../../utils/media-url': media,
  })
  const image = {
    ...component.methods,
    properties: { src, maxEdge: 480 },
    data: { ...component.data },
    setData(patch) { Object.assign(this.data, patch) },
    createIntersectionObserver() {
      return {
        relativeToViewport() { return this },
        observe(_selector, callback) { intersect = callback },
        disconnect() {},
      }
    },
  }
  const show = () => {
    component.lifetimes.ready.call(image)
    intersect({ intersectionRatio: 1 })
  }
  const renderedImage = () => nodes(renderThumbnail(image.data)).find(node => node.tag === 'wx-image')?.attr
  const update = () => component.observers['src, maxEdge, stored'].call(image)
  const detach = () => component.lifetimes.detached.call(image)

  show()
  await tick()
  const fallback = renderedImage()
  assert.equal(fallback?.src, src)
  assert.deepEqual(downloads, [src])

  update()
  const afterUpdate = renderedImage()
  await tick()
  assert.deepEqual({ src: afterUpdate?.src, attempt: afterUpdate?.['data-attempt'], downloads }, {
    src, attempt: fallback['data-attempt'], downloads: [src],
  })

  const temporaryPath = 'wxfile://tmp/synthetic-cover.jpg'
  image.properties.src = temporaryPath
  update()
  await tick()
  assert.equal(renderedImage()?.src, temporaryPath)
  assert.deepEqual(downloads, [src])

  image.properties.src = src
  update()
  detach()
  detach()
  await tick()
  assert.equal(renderedImage(), undefined, 'a result arriving after detach must not update the image')
  show()
  await tick()
  assert.equal(renderedImage()?.src, src)
  assert.deepEqual(downloads, [src, src, src], 'a source change and a new lifecycle can each try again')
})

function memoryThumbnailFiles({
  cleanup = true, sharedPath = '', sharedFrom = 0, mode = 'compressed', removeFails = false, pauseRemoval = false, userPath = '',
} = {}) {
  const files = new Map()
  const storage = new Map()
  const removalAttempts = []
  const removed = []
  const original = index => (index >= sharedFrom && sharedPath) || `wxfile://tmp/original-${index}.jpg`
  const thumbnail = index => `wxfile://tmp/thumbnail-${index}.jpg`
  let downloads = 0
  let compression = 0
  let finishRemoval
  const fs = {
    getFileInfo({ filePath, success, fail }) {
      const file = files.get(filePath)
      if (file) success({ size: file.size })
      else fail(new Error('missing file'))
    },
  }
  if (cleanup) Object.assign(fs, {
    saveFileSync() { assert.fail('thumbnail cleanup must not copy the download') },
    unlink({ filePath, success, fail, complete }) {
      assert.equal(files.get(filePath)?.kind, 'original')
      removalAttempts.push(filePath)
      const finish = () => {
        if (removeFails) fail?.({ errCode: 1300005, errMsg: 'removeSavedFile:fail Input/output error' })
        else {
          assert.ok(files.delete(filePath))
          removed.push(filePath.replace('/store/', '/tmp/'))
          success?.({ errMsg: 'removeSavedFile:ok' })
        }
        complete?.()
      }
      if (pauseRemoval && removalAttempts.length === 1) finishRemoval = finish
      else queueMicrotask(finish)
    },
  })
  const wx = {
    ...(userPath ? { env: { USER_DATA_PATH: userPath } } : {}),
    getStorage({ key, success }) { queueMicrotask(() => success({ data: storage.get(key) })) },
    removeStorage({ key }) { storage.delete(key) },
    getStorageSync() { assert.fail('unexpected synchronous storage read') },
    setStorageSync() { assert.fail('unexpected synchronous storage write') },
    downloadFile({ filePath, success }) {
      assert.equal(filePath, undefined)
      const tempFilePath = original(downloads++)
      files.set(tempFilePath, { kind: 'original', width: 1600, height: 1200, size: 10000 })
      success({ tempFilePath, statusCode: 200 })
    },
    async getImageInfo({ src }) {
      const file = files.get(src)
      if (!file || (mode === 'invalid' && file.kind === 'thumbnail')) throw new Error('invalid image')
      return file
    },
    async compressImage({ src }) {
      if (mode === 'failure') throw new Error('compression failed')
      const tempFilePath = mode === 'same-path' ? src : thumbnail(compression++)
      files.set(tempFilePath, {
        kind: mode === 'same-path' ? 'original' : 'thumbnail', width: 480, height: 360, size: 1000,
      })
      return { tempFilePath }
    },
    getFileSystemManager: () => fs,
  }
  const start = () => loadTs('utils/media-url', { wx }, { '../services/store': {}, './cloud-url-cache': {} })
  return {
    files, storage, removalAttempts, removed, original, thumbnail, media: start(), start,
    allowRemoval: () => { removeFails = false },
    downloads: () => downloads, resumeRemoval: () => finishRemoval(),
  }
}

test('#79 删除无回调时，缩略图仍可显示，持久占用保持有界', async t => {
  const { files, removalAttempts, removed, original, media, start, thumbnail, downloads, resumeRemoval } =
    memoryThumbnailFiles({ pauseRemoval: true })
  const paths = []
  const load = index => media.requestThumbnail(preview(index), 480).result.then(filePath => { paths[index] = filePath })
  const savedBytes = () => [...files].reduce((bytes, [filePath, file]) =>
    bytes + (filePath.includes('/store/') ? file.size : 0), 0)

  const firstBatch = Array.from({ length: 7 }, (_, index) => load(index))
  await tick()
  assert.equal(removalAttempts.length, 1)
  const initial = savedBytes()
  assert.deepEqual(paths, firstBatch.map((_, index) => thumbnail(index)), 'more than three requests must finish without a deletion callback')
  await Promise.all(firstBatch)
  const warm = savedBytes()
  media.invalidateThumbnail(preview(0), 480, paths[0])
  assert.equal(await media.requestThumbnail(preview(0), 480).result, thumbnail(7))
  assert.equal(await start().requestThumbnail(preview(8), 480).result, thumbnail(8))
  for (let index = 0; index < 9; index++) assert.equal(files.get(thumbnail(index))?.kind, 'thumbnail')
  assert.equal(downloads(), 9)
  assert.deepEqual(removalAttempts, [original(0), original(8)], 'a new process can unlink its own original')
  const restarted = savedBytes()
  assert.deepEqual([initial, warm, restarted], [0, 0, 0])
  t.diagnostic(`无回调时 9 张缩略返回，删除尝试 ${removalAttempts.length} 次，持久占用 ${restarted} B`)

  resumeRemoval()
  await tick()
  assert.equal(removalAttempts.length, 4, 'only two candidates can wait behind the old process’s active removal')
  assert.deepEqual(removed, [original(8), original(0), original(1), original(2)])
  assert.equal(savedBytes(), 0)
  assert.equal(await media.requestThumbnail(preview(9), 480).result, thumbnail(9))
  await tick()
  assert.deepEqual(removed, [original(8), original(0), original(1), original(2), original(9)])
})

test('#79 等待清理期间被另一次下载复用的原图仍保留', async () => {
  const sharedPath = 'wxfile://tmp/shared.jpg'
  const { files, removed, original, media, thumbnail, resumeRemoval } =
    memoryThumbnailFiles({ pauseRemoval: true, sharedPath, sharedFrom: 1 })
  for (let index = 0; index < 3; index++) {
    assert.equal(await media.requestThumbnail(preview(index), 480).result, thumbnail(index))
  }
  resumeRemoval()
  await tick()
  assert.deepEqual(removed, [original(0)])
  assert.equal(files.get(sharedPath)?.kind, 'original')
})

test('#77 删除缓存失败后，并发、重试和冷启动的持久占用不增长', async t => {
  const { files, removalAttempts, media, start } = memoryThumbnailFiles({ removeFails: true })
  const savedBytes = () => [...files].reduce((bytes, [filePath, file]) =>
    bytes + (filePath.includes('/store/') ? file.size : 0), 0)
  const first = await media.requestThumbnail(preview(0), 480).result
  const initial = savedBytes()
  media.invalidateThumbnail(preview(0), 480, first)
  const paths = await Promise.all([
    media.requestThumbnail(preview(0), 480).result,
    media.requestThumbnail(preview(1), 480).result,
    media.requestThumbnail(preview(2), 480).result,
  ])
  const warm = savedBytes()
  const cold = await start().requestThumbnail(preview(3), 480).result
  for (const filePath of [first, ...paths, cold]) assert.equal(files.get(filePath)?.kind, 'thumbnail')
  const restarted = savedBytes()
  t.diagnostic(`持久文件占用：首次 ${initial} B，重试与并发后 ${warm} B，冷启动后 ${restarted} B`)
  assert.deepEqual([initial, warm, restarted], [0, 0, 0])
  assert.equal(removalAttempts.length, 5, 'failed unlink must not block later temporary-file cleanup')
})

test('#37 冷启按日志中的原图路径补偿，保留缩略图和无关文件', async () => {
  const userPath = 'wxfile://usr'
  const key = 'OURS_THUMBNAIL_CLEANUP_PENDING'
  const f = memoryThumbnailFiles({ removeFails: true, userPath })
  const unrelated = userPath + '/other-original.jpg'
  f.files.set(unrelated, { kind: 'original', size: 8800 })
  const show = async (media, src) => {
    let component
    loadTs('components/thumbnail-image/thumbnail-image', { Component(options) { component = options } }, {
      '../../utils/media-url': media,
    })
    const image = {
      ...component.methods,
      properties: { src, maxEdge: 480 },
      data: { ...component.data },
      setData(patch, done) { Object.assign(this.data, patch); done?.() },
      createIntersectionObserver() {
        return {
          relativeToViewport() { return this },
          observe(_selector, callback) { callback({ intersectionRatio: 1 }) },
          disconnect() {},
        }
      },
    }
    component.lifetimes.ready.call(image)
    await tick()
    const result = image.data.displaySrc
    component.lifetimes.detached.call(image)
    return result
  }
  const pending = userPath + '/ours-thumbnail-original-legacy-1'
  f.storage.set(key, pending)
  f.files.set(pending, { kind: 'original', size: 10000 })
  const first = await show(f.media, preview(0))
  assert.equal(f.storage.get(key), pending)
  assert.equal(f.files.get(pending)?.kind, 'original')
  assert.deepEqual(f.removalAttempts, [pending, f.original(0)])
  f.allowRemoval()
  const cold = f.start()
  const second = await show(cold, preview(1))
  assert.equal(f.removalAttempts[2], pending)
  assert.equal(f.files.has(pending), false)
  assert.equal(f.storage.has(key), false)
  assert.equal(f.files.get(unrelated)?.size, 8800)
  assert.equal(f.files.get(first)?.kind, 'thumbnail')
  assert.equal(f.files.get(second)?.kind, 'thumbnail')
  f.storage.set(key, unrelated)
  await f.start().requestThumbnail(first, 480).result
  assert.equal(f.files.has(unrelated), true)
})

test('#75 连续加载 97 图，释放独占原图，缓存淘汰保留显示路径', async t => {
  for (const cleanup of [false, true]) {
    const { files, removed, original, thumbnail, media, downloads } = memoryThumbnailFiles({ cleanup })
    const first = await media.requestThumbnail(preview(0), 480).result
    const release = media.retainThumbnailDisplay(first)
    assert.deepEqual(await Promise.all([1, 2, 3].map(index => media.requestThumbnail(preview(index), 480).result)),
      [thumbnail(1), thumbnail(2), thumbnail(3)])
    for (let index = 4; index < 97; index++) {
      assert.equal(await media.requestThumbnail(preview(index), 480).result, thumbnail(index))
    }
    await tick()
    const remaining = [...files.values()]
    const originals = remaining.filter(file => file.kind === 'original').length
    const thumbnails = remaining.filter(file => file.kind === 'thumbnail').length
    assert.equal(originals, cleanup ? 0 : 97)
    assert.equal(thumbnails, 97)
    assert.deepEqual(removed, cleanup ? Array.from({ length: 97 }, (_, index) => original(index)) : [])
    assert.ok(files.has(first), 'an evicted mapping cannot remove a displayed thumbnail')
    release()
    assert.equal(await media.requestThumbnail(preview(96), 480).result, thumbnail(96))
    assert.equal(downloads(), 97)
    assert.equal(await media.requestThumbnail(preview(0), 480).result, thumbnail(97))
    assert.equal(downloads(), 98, '97 entries must evict the first mapping')
    t.diagnostic(`${cleanup ? '清理启用' : '清理不可用对照'}：${originals} 原图 + ${thumbnails} 缩略图，${remaining.reduce((bytes, file) => bytes + file.size, 0)} B`)
  }
})

test('#75 压缩失败、压缩产物验证失败及同路径产物均保留原路径', async () => {
  for (const mode of ['failure', 'invalid', 'same-path']) {
    const { files, removed, original, media } = memoryThumbnailFiles({ mode })
    const result = await media.requestThumbnail(preview(0), 480).result
    assert.equal(result, original(0), mode)
    assert.equal(files.get(result).size, mode === 'same-path' ? 1000 : 10000, mode)
    assert.deepEqual(removed, [], mode)
  }
})

test('#75 其他尺寸仍缓存原图回退时保留该文件', async () => {
  const sharedPath = 'wxfile://tmp/shared.jpg'
  const { files, removed, media, thumbnail } = memoryThumbnailFiles({ sharedPath })
  const src = preview(0)
  assert.equal(await media.requestThumbnail(src, 1600).result, sharedPath)
  assert.equal(await media.requestThumbnail(src, 480).result, thumbnail(0))
  assert.equal(await media.requestThumbnail(src, 1600).result, sharedPath)
  assert.ok(files.has(sharedPath))
  assert.deepEqual(removed, [])
})

test('#77 同源组件一方缩略报错时保留另一方正在显示的文件', async () => {
  const sharedPath = 'wxfile://tmp/shared.jpg'
  const src = preview(0)
  const { files, removalAttempts, media, downloads, thumbnail } = memoryThumbnailFiles({ sharedPath })
  let component
  loadTs('components/thumbnail-image/thumbnail-image', { Component(options) { component = options } }, {
    '../../utils/media-url': media,
  })
  const mount = () => {
    let intersect
    const image = {
      ...component.methods,
      properties: { src, maxEdge: 1600 },
      data: { ...component.data },
      setData(patch, callback) {
        Object.assign(this.data, patch)
        callback?.()
      },
      createIntersectionObserver() {
        return {
          relativeToViewport() { return this },
          observe(_selector, callback) { intersect = callback },
          disconnect() {},
        }
      },
    }
    component.lifetimes.ready.call(image)
    intersect({ intersectionRatio: 1 })
    return image
  }
  const first = mount()
  const second = mount()
  await tick()
  assert.equal(downloads(), 1, 'two components share the same source and size request')
  for (const image of [first, second]) assert.equal(image.data.displaySrc, sharedPath)
  first.onImageError({ currentTarget: { dataset: { path: sharedPath, attempt: first.data.imageAttempt } } })
  assert.equal(first.data.displaySrc, src)
  component.lifetimes.detached.call(first)
  assert.equal(await media.requestThumbnail(src, 480).result, thumbnail(0))
  assert.ok(files.has(second.data.displaySrc))
  assert.deepEqual(removalAttempts, [])
  assert.equal(await media.requestThumbnail(src, 1600).result, sharedPath)
  assert.equal(downloads(), 3, 'the failed shared cache entry was invalidated')
  component.lifetimes.detached.call(second)
})

test('#75 已显示的原图在组件换图渲染完成前保留，共享下载也不清理', async () => {
  const sharedPath = 'wxfile://tmp/shared.jpg'
  const { files, removed, media, thumbnail } = memoryThumbnailFiles({ sharedPath })
  let component
  let intersect
  let finishRender
  loadTs('components/thumbnail-image/thumbnail-image', { Component(options) { component = options } }, {
    '../../utils/media-url': media,
  })
  const image = {
    ...component.methods,
    properties: { src: sharedPath, maxEdge: 480 },
    data: { ...component.data },
    setData(patch, callback) {
      Object.assign(this.data, patch)
      if (patch.displaySrc) callback?.()
      else finishRender = callback
    },
    createIntersectionObserver() {
      return {
        relativeToViewport() { return this },
        observe(_selector, callback) { intersect = callback },
        disconnect() {},
      }
    },
  }
  component.lifetimes.ready.call(image)
  intersect({ intersectionRatio: 1 })
  await tick()
  assert.equal(image.data.displaySrc, sharedPath)
  image.properties.src = ''
  component.observers['src, maxEdge, stored'].call(image)
  assert.equal(await media.requestThumbnail(preview(0), 480).result, thumbnail(0))
  assert.ok(files.has(sharedPath))
  assert.deepEqual(removed, [])
  finishRender()
  const concurrent = await Promise.all([media.requestThumbnail(preview(1), 480).result, media.requestThumbnail(preview(2), 480).result])
  assert.deepEqual(concurrent, [thumbnail(1), thumbnail(2)])
  assert.ok(files.has(sharedPath))
  assert.deepEqual(removed, [])
  assert.equal(await media.requestThumbnail(preview(3), 480).result, thumbnail(3))
  await tick()
  assert.deepEqual(removed, [sharedPath], 'once unshared and offscreen, the original can be released')
  component.lifetimes.detached.call(image)
})

test('#105 本地 HTTP 实际下载原图，生成文件实测尺寸和编码字节', { skip: process.platform !== 'darwin' }, async t => {
  const dir = mkdtempSync(path.join(tmpdir(), 'ours-thumbnail-'))
  const source = path.join(dir, 'original.jpg')
  const downloaded = path.join(dir, 'downloaded.jpg')
  const thumbnail = path.join(dir, 'thumbnail.jpg')
  const sips = (...args) => execFileSync('/usr/bin/sips', args, { encoding: 'utf8' })
  const width = 2400
  const height = 1800
  const bmp = Buffer.alloc(54 + width * height * 3)
  bmp.write('BM')
  bmp.writeUInt32LE(bmp.length, 2)
  bmp.writeUInt32LE(54, 10)
  bmp.writeUInt32LE(40, 14)
  bmp.writeUInt32LE(width, 18)
  bmp.writeUInt32LE(height, 22)
  bmp.writeUInt16LE(1, 26)
  bmp.writeUInt16LE(24, 28)
  let pixel = 1979
  for (let i = 54; i < bmp.length; i++) {
    pixel ^= pixel << 13
    pixel ^= pixel >>> 17
    pixel ^= pixel << 5
    bmp[i] = pixel & 255
  }
  const bitmap = path.join(dir, 'original.bmp')
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  writeFileSync(bitmap, bmp)
  sips('-s', 'format', 'jpeg', '-s', 'formatOptions', '95', bitmap, '--out', source)
  const original = readFileSync(source)
  const requestPath = '/photo.jpg?signature=original%2Btoken&expires=1234'
  const derivativePath = `${requestPath}&imageMogr2/thumbnail/480x480/quality/76/format/webp`
  const derivative = path.join(dir, 'derivative.jpg')
  sips('--resampleWidth', '480', '-s', 'formatOptions', '76', source, '--out', derivative)
  const derivativeBytes = readFileSync(derivative)
  const transfers = []
  const publishedFiles = new Map()
  let hits = 0
  const server = createServer((req, res) => {
    if (req.method === 'PUT') {
      const chunks = []
      req.on('data', chunk => chunks.push(chunk))
      req.on('end', () => {
        publishedFiles.set(req.url, Buffer.concat(chunks))
        res.writeHead(201).end()
      })
      return
    }
    hits++
    const body = publishedFiles.get(req.url) || (req.url === derivativePath ? derivativeBytes : req.url === requestPath ? original : null)
    if (!body) return res.writeHead(403).end()
    transfers.push({ url: req.url, bytes: body.length })
    res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Content-Length': body.length }).end(body)
  })
  t.after(() => new Promise(resolve => server.close(resolve)))
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const signedUrl = `https://storage.example.test${requestPath}`
  let mode = 'resize'
  let compressed = 0
  const storage = new Map()
  const wx = {
    getStorageSync: key => storage.get(key),
    setStorageSync: (key, value) => storage.set(key, value),
    removeStorageSync: key => storage.delete(key),
    downloadFile({ url, success, fail }) {
      assert.equal(url, signedUrl)
      void (async () => {
        const response = await fetch(`http://127.0.0.1:${server.address().port}${new URL(url).pathname}${new URL(url).search}`)
        writeFileSync(downloaded, Buffer.from(await response.arrayBuffer()))
        success({ tempFilePath: downloaded, statusCode: response.status })
      })().catch(fail)
    },
    async getImageInfo({ src }) {
      const output = sips('-g', 'pixelWidth', '-g', 'pixelHeight', src)
      return { width: Number(output.match(/pixelWidth: (\d+)/)[1]), height: Number(output.match(/pixelHeight: (\d+)/)[1]) }
    },
    async compressImage({ src, quality, compressedWidth, compressedHeight }) {
      compressed++
      assert.equal(src, downloaded)
      assert.equal(compressedHeight, undefined)
      if (mode === 'unchanged') return { tempFilePath: src }
      sips('--resampleWidth', String(compressedWidth), '-s', 'formatOptions', String(quality), src, '--out', thumbnail)
      return { tempFilePath: thumbnail }
    },
    getFileSystemManager: () => ({
      getFileInfo({ filePath, success }) { success({ size: statSync(filePath).size }) },
      unlink({ filePath, complete }) {
        assert.equal(filePath, downloaded)
        assert.deepEqual(readFileSync(filePath), original)
        rmSync(filePath)
        complete()
      },
    }),
  }
  const media = loadTs('utils/media-url', { wx }, { '../services/store': {}, './cloud-url-cache': {} })
  const request = media.requestThumbnail(signedUrl, 480).result
  assert.equal(media.requestThumbnail(signedUrl, 480).result, request)
  const result = await request
  assert.equal(result, thumbnail)
  assert.ok(!existsSync(downloaded))
  assert.deepEqual(readFileSync(source), original)
  const resizedBytes = statSync(result).size
  assert.deepEqual(await wx.getImageInfo({ src: result }), { width: 480, height: 360 })
  assert.ok(resizedBytes > 0 && resizedBytes < original.length)
  assert.equal(await media.requestThumbnail(signedUrl, 480).result, result)
  assert.equal(hits, 1)
  assert.equal(compressed, 1)
  t.diagnostic(`真实文件 ${width}×${height} ${original.length} B → 480×360 ${resizedBytes} B（本地 HTTP + macOS sips）`)

  media.invalidateThumbnail(signedUrl, 480, 'wxfile://stale.jpg')
  assert.equal(await media.requestThumbnail(signedUrl, 480).result, result)
  assert.equal(hits, 1)
  rmSync(result)
  media.invalidateThumbnail(signedUrl, 480, result)
  assert.equal(await media.requestThumbnail(signedUrl, 480).result, result)
  assert.equal(hits, 2)
  assert.equal(compressed, 2)
  assert.equal(statSync(result).size, resizedBytes)

  mode = 'unchanged'
  assert.equal(await media.requestThumbnail(signedUrl, 320).result, downloaded)
  assert.deepEqual(readFileSync(downloaded), original)
  wx.downloadFile = ({ fail }) => fail(new Error('download unavailable'))
  assert.equal(await media.requestThumbnail(signedUrl, 640).result, signedUrl)

  // Route a synthetic CloudBase signed URL to the local HTTP fixture without using a real bucket.
  const cloudUrl = `https://synthetic-1250000000.tcb.qcloud.la${requestPath}`
  const cold = loadTs('utils/media-url', { wx }, { '../services/store': {}, './cloud-url-cache': {} })
  wx.downloadFile = () => assert.fail('native cloud URL must bypass AppService download')
  transfers.length = 0
  const previousHits = hits
  const previousCompressions = compressed
  const nativeUrl = await cold.requestThumbnail(cloudUrl, 480).result
  assert.equal(nativeUrl, `https://synthetic-1250000000.tcb.qcloud.la${derivativePath}`)
  assert.equal(hits, previousHits)
  const derivativeResponse = await fetch(`http://127.0.0.1:${server.address().port}${derivativePath}`)
  const deliveredBytes = (await derivativeResponse.arrayBuffer()).byteLength
  assert.equal(derivativeResponse.status, 200)
  assert.ok(deliveredBytes < original.length / 5)
  assert.deepEqual(transfers, [{ url: derivativePath, bytes: deliveredBytes }])
  assert.equal(compressed, previousCompressions)
  t.diagnostic(`E2 模拟原生加载：原图 ${original.length} B，云缩略响应 ${deliveredBytes} B，AppService 下载 0 次`)

  const base = `http://127.0.0.1:${server.address().port}`
  const publishPreview = path.join(dir, 'publish-preview.jpg')
  const session = { status: 'ready', openid: 'synthetic', coupleId: 'space' }
  let idSequence = 0
  const store = loadComposeStore({ setTimeout, clearTimeout, wx: {
    getImageInfo({ src, success, fail }) { void wx.getImageInfo({ src }).then(success, fail) },
    compressImage({ src, quality, compressedWidth, success }) {
      sips('--resampleWidth', String(compressedWidth), '-s', 'formatOptions', String(quality), src, '--out', publishPreview)
      success({ tempFilePath: publishPreview })
    },
    getFileSystemManager: () => ({
      getFileInfo({ filePath, success }) { success({ size: statSync(filePath).size }) },
    }),
    cloud: { uploadFile({ cloudPath, filePath, success, fail }) {
      const remotePath = `/published/${cloudPath}`
      void fetch(`${base}${remotePath}`, { method: 'PUT', body: readFileSync(filePath) }).then(response => {
        assert.equal(response.status, 201)
        success({ fileID: `cloud://fixture${remotePath}` })
      }).catch(fail)
      return { abort() {} }
    } },
  } }, {
    '../../services/cloud-api': { async callOurs(action, payload) {
      if (action === 'registerUploadIntent') return { cloudPath: payload.cloudPath }
      if (action === 'addMoment') return { id: `published-${++idSequence}`, ...payload }
      return null
    } },
    '../../services/session': { coupleId: () => 'space', requireSession: () => session, getSession: () => session },
    '../../services/upload-cleanup': { holdUpload() {}, releaseUploads() {}, async retryUploadCleanup() {} },
    '../../utils/async-pool': loadTs('utils/async-pool'),
    '../utils/cloud-url-cache': {},
  })
  const published = await store.addMoment({ requestId: 'e2-http-test-1', images: [source], content: 'fixture', location: null })
  const rawURL = `${base}${new URL(published.images[0]).pathname}`
  const independentURL = `${base}${new URL(published.imagePreviews[0].fileID).pathname}`
  assert.notEqual(independentURL, rawURL)
  assert.deepEqual(publishedFiles.get(new URL(rawURL).pathname), original)
  const independentBytes = statSync(publishPreview).size
  assert.deepEqual(await wx.getImageInfo({ src: publishPreview }), { width: 640, height: 480 })
  const previewNode = renderCinemaFallback(moment('published', {
    images: published.images, previewImages: [independentURL], storedPreviewURLs: [independentURL],
  }), independentURL)
  let component, visible
  loadTs('components/thumbnail-image/thumbnail-image', { Component(options) { component = options } }, {
    '../../utils/media-url': {
      ...media,
      requestThumbnail() { assert.fail('stored preview must bypass URL transformation and local derivation') },
    },
  })
  const image = {
    ...component.methods,
    properties: { src: previewNode.attr.src, stored: previewNode.attr.stored, maxEdge: previewNode.attr['max-edge'] },
    data: { ...component.data },
    setData(patch, done) { Object.assign(this.data, patch); done?.() },
    createIntersectionObserver() {
      return { relativeToViewport() { return this }, observe(_selector, callback) { visible = callback }, disconnect() {} }
    },
  }
  component.lifetimes.ready.call(image)
  assert.equal(nodes(renderThumbnail(image.data)).filter(node => node.tag === 'wx-image').length, 0)
  visible({ intersectionRatio: 1 })
  const nativeImage = nodes(renderThumbnail(image.data)).find(node => node.tag === 'wx-image')
  assert.equal(nativeImage.attr.src, independentURL)
  transfers.length = 0
  const response = await fetch(nativeImage.attr.src)
  assert.equal(response.status, 200)
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), readFileSync(publishPreview))
  assert.deepEqual(transfers, [{ url: new URL(independentURL).pathname, bytes: independentBytes }])
  component.lifetimes.detached.call(image)
  t.diagnostic(`E2 独立文件 ${width}×${height} ${original.length} B → 640×480 ${independentBytes} B，列表 GET 预览 1 次、原图 0 次`)
})

test('多图发布跳过足够小的照片，迟到的预览不阻塞保存并登记清理', async t => {
  const photos = ['/local/small-a.jpg', '/local/small-b.jpg', '/local/small-c.jpg', '/local/large.jpg']
  const derivative = '/local/preview.jpg'
  const session = { status: 'ready', openid: 'sample-author', coupleId: 'sample-space' }
  const compressed = []
  const uploads = []
  const released = []
  const unlinked = []
  let previewUpload, deadline, saved
  const store = loadComposeStore({
    setTimeout(callback, delay) { deadline = { callback, delay }; return deadline },
    clearTimeout() {},
    wx: {
      getImageInfo({ src, success }) {
        success(src === photos[3] ? { width: 1600, height: 1200 } : { width: 640, height: 480 })
      },
      compressImage({ src, success }) {
        compressed.push(src)
        success({ tempFilePath: derivative })
      },
      getFileSystemManager: () => ({
        getFileInfo({ filePath, success }) { success({ size: filePath === photos[3] ? 800000 : 102400 }) },
        unlink({ filePath }) { unlinked.push(filePath) },
      }),
      cloud: { uploadFile({ cloudPath, filePath, success }) {
        const fileID = `cloud://fixture/${cloudPath}`
        uploads.push({ filePath, fileID })
        if (filePath === derivative) previewUpload = () => success({ fileID })
        else success({ fileID })
      } },
    },
  }, {
    '../../services/cloud-api': { async callOurs(action, payload) {
      if (action === 'registerUploadIntent') return { cloudPath: payload.cloudPath }
      if (action === 'addMoment') return (saved = { id: 'moment-with-photos', ...payload })
      return null
    } },
    '../../services/session': { coupleId: () => session.coupleId, requireSession: () => session, getSession: () => session },
    '../../services/upload-cleanup': {
      holdUpload() {},
      releaseUploads(_owner, files, published) { released.push(...files.filter(file => !published.has(file))) },
      async retryUploadCleanup() {},
    },
    '../../utils/async-pool': loadTs('utils/async-pool'),
    '../utils/cloud-url-cache': {},
  })
  const sending = store.addMoment({ requestId: 'small-and-slow', images: photos, content: 'fixture', location: null })
  await tick()
  assert.deepEqual(compressed, [photos[3]])
  assert.deepEqual(uploads.filter(upload => upload.filePath !== derivative).map(upload => upload.filePath), photos)
  assert.ok(previewUpload)
  assert.ok(deadline.delay <= 250)
  deadline.callback()
  await sending
  assert.equal(saved.images.length, 4)
  assert.equal(saved.imagePreviews, undefined)
  assert.deepEqual(released, [])
  previewUpload()
  await tick()
  assert.deepEqual(released, [uploads.find(upload => upload.filePath === derivative).fileID])
  assert.deepEqual(unlinked, [derivative])
  t.diagnostic(`4 张原图均上传，3 张小图压缩与预览上传 0 次，慢预览等待上限 ${deadline.delay} ms`)
})

test('T2:B1 旧照片引用仅在进入视口后解析，签链失败可重试', async () => {
  const original = 'cloud://fixture/legacy-photo.jpg'
  const signed = 'https://fixture.invalid/legacy-photo.jpg'
  const requests = []
  const media = loadTs('utils/media-url', { wx: {} }, {
    '../services/store': {},
    './cloud-url-cache': {
      async resolveCloudUrlBatched(src) {
        requests.push(src)
        return requests.length === 1 ? '' : signed
      },
    },
  })
  let definition, intersect
  loadTs('components/thumbnail-image/thumbnail-image', { Component(options) { definition = options } }, {
    '../../utils/media-url': media, '../../utils/cloud-url-cache': { peekCachedUrl: () => '' },
  })
  const component = {
    ...definition.methods,
    properties: { src: original, maxEdge: 320, retryable: true },
    data: { ...definition.data, retryable: true, photoLabel: '回忆照片' },
    setData(patch, callback) { Object.assign(this.data, patch); callback?.() },
    triggerEvent(name) { assert.equal(name, 'error') },
    createIntersectionObserver() {
      return { relativeToViewport() { return this }, observe(_, callback) { intersect = callback }, disconnect() {} }
    },
  }
  definition.lifetimes.ready.call(component)
  try {
    assert.deepEqual(requests, [])
    intersect({ intersectionRatio: 1 })
    await tick()
    assert.equal(component.data.status, 'failed')
    const retry = nodes(renderThumbnail(component.data)).find(node => node.attr?.catchtap === 'onRetry')
    assert.ok(retry)
    component[retry.attr.catchtap]({ currentTarget: { dataset: { attempt: retry.attr['data-attempt'] } } })
    await tick()
    assert.deepEqual(requests, [original, original])
    assert.equal(component.data.displaySrc, signed)
  } finally {
    definition.lifetimes.detached.call(component)
  }
})

test('缩略和原图命中旧签名时自动续签一次，随后才降级或报错', async () => {
  const file = 'cloud://fixture/photo.jpg'
  for (const mode of ['question', 'ampersand', 'original']) {
    const original = mode === 'original'
    const base = 'https://fixture.invalid/photo.jpg'
    const stale = mode === 'ampersand' ? base + '?sign=old' : base
    const fresh = base + '?sign=new'
    const suffix = original ? '' : (mode === 'ampersand' ? '&' : '?') + 'imageMogr2/thumbnail/320x320'
    let cached = stale
    let signatures = 0
    const resolve = id => {
      assert.equal(id, file)
      if (!cached) { signatures++; cached = fresh }
      return cached
    }
    const run = mountTimelineThumbnail({ attr: { src: original ? '/local-thumb.jpg' : file,
      original: original ? file : '/fallback.jpg', 'max-edge': 320 } }, {
      requestThumbnail: id => ({ result: Promise.resolve(original ? '' : resolve(id) + (cached.includes('?') ? '&' : '?') + 'imageMogr2/thumbnail/320x320'), cancel() {} }),
      toDisplayUrl: async id => id === file ? resolve(id) : id,
    }, {
      peekCachedUrl: id => id === file ? cached : '',
      invalidateCachedUrl(id) { assert.equal(id, file); cached = '' },
    })
    try {
      run.intersect(true)
      await tick()
      assert.equal(run.image.data.displaySrc, stale + suffix)
      emitThumbnail(run, nativeThumbnail(run), 'binderror')
      await tick()
      assert.equal(signatures, 1)
      assert.equal(run.image.data.displaySrc, original ? fresh : fresh + '&imageMogr2/thumbnail/320x320')
      assert.deepEqual(run.errors, [])
      emitThumbnail(run, nativeThumbnail(run), 'binderror')
      await tick()
      assert.equal(signatures, 1)
      assert.equal(run.image.data.displaySrc, original ? '' : '/fallback.jpg')
      assert.deepEqual(run.errors, original ? ['error'] : [])
    } finally { run.detach() }
  }
})

test('E2 TCB 和 COS 缩略保留签名并由原生 image 请求 WebP', async () => {
  const media = loadTs('utils/media-url', { wx: {
    downloadFile() { assert.fail('unexpected AppService download') },
    compressImage() { assert.fail('unexpected AppService compression') },
  } }, { '../services/store': {}, './cloud-url-cache': {} })
  for (const host of ['synthetic-1250000000.tcb.qcloud.la', 'bucket-1250000000.cos.ap-shanghai.myqcloud.com']) {
    const src = `https://${host}/photo.jpg?sign=a%2Bb&t=123`
    const displaySrc = await media.requestThumbnail(src, 480).result
    assert.equal(displaySrc, `${src}&imageMogr2/thumbnail/480x480/quality/76/format/webp`)
    const image = byClass(renderThumbnail({ displaySrc, imageAttempt: 1 }), 'thumbnail-image__img')[0]
    assert.equal(image.attr.webp, true)
    assert.equal(image.attr['lazy-load'] ?? image.attr.lazyLoad, true)
  }
})

test('E2 下载后校验中取消，不压缩迟到的原图也不缓存候选', async () => {
  const src = 'https://preview.example.test/photo.jpg?sign=synthetic'
  const entered = deferred()
  const dimensions = deferred()
  let downloads = 0
  let compressions = 0
  const media = loadTs('utils/media-url', { wx: {
    downloadFile({ success }) {
      success({ statusCode: 200, tempFilePath: `wxfile://candidate-${++downloads}` })
    },
    getImageInfo({ src }) {
      if (src === 'wxfile://candidate-1') {
        entered.resolve()
        return dimensions.promise
      }
      return Promise.resolve({ width: 480, height: 360 })
    },
    getFileSystemManager: () => ({
      getFileInfo({ filePath, success }) {
        success({ size: filePath === 'wxfile://candidate-1' ? 2000000 : 23000 })
      },
    }),
    async compressImage() { compressions++; return { tempFilePath: 'wxfile://compressed' } },
  } }, { '../services/store': {}, './cloud-url-cache': {} })
  const cancelled = media.requestThumbnail(src, 480)
  await entered.promise
  cancelled.cancel()
  assert.equal(await cancelled.result, '')
  const next = media.requestThumbnail(src, 480)
  dimensions.resolve({ width: 2400, height: 1800 })
  assert.equal(await next.result, 'wxfile://candidate-2')
  await tick()
  assert.equal(compressions, 0)
  assert.equal(await media.requestThumbnail(src, 480).result, 'wxfile://candidate-2')
  assert.equal(downloads, 2)
})

test('E2 滚出视口和销毁取消无人等待的队列与在途任务，并保留共享任务', async t => {
  const tasks = []
  const src = index => `https://preview.example.test/${index}.jpg?sign=synthetic&t=123`
  const media = loadTs('utils/media-url', { wx: {
    downloadFile({ url, success, fail }) {
      const id = Number(new URL(url).pathname.slice(1).split('.')[0])
      const task = { id, complete: (statusCode = 200) => success({ statusCode, tempFilePath: `wxfile://thumb-${id}` }), aborted: false }
      tasks.push(task)
      return { abort() { task.aborted = true; fail(new Error('aborted')) } }
    },
    async getImageInfo() { return { width: 480, height: 360 } },
    compressImage() { assert.fail('size already fits') },
    getFileSystemManager: () => ({ getFileInfo({ success }) { success({ size: 23000 }) } }),
  } }, { '../services/store': {}, './cloud-url-cache': {} })
  let component
  loadTs('components/thumbnail-image/thumbnail-image', { Component(value) { component = value } }, {
    '../../utils/media-url': media,
  })
  function mount(id) {
    let observer
    const image = {
      ...component.methods,
      properties: { src: src(id), maxEdge: 480, photoLabel: '合成照片' },
      data: { ...component.data },
      errors: 0,
      setData(patch, done) { Object.assign(this.data, patch); done?.() },
      triggerEvent(event) { if (event === 'error') this.errors++ },
      createIntersectionObserver() {
        return { relativeToViewport() { return this }, observe(_selector, callback) { observer = callback }, disconnect() {} }
      },
      show(visible = true) { observer({ intersectionRatio: visible ? 1 : 0 }) },
      hidePage() { component.pageLifetimes.hide.call(this) },
      detach() { component.lifetimes.detached.call(this) },
      native(event) { this[event]({ currentTarget: { dataset: { path: this.data.displaySrc, attempt: this.data.imageAttempt } } }) },
      render() { return renderThumbnail({ ...this.properties, ...this.data }) },
    }
    component.lifetimes.ready.call(image)
    image.show()
    return image
  }
  const first = mount(0)
  const second = mount(1)
  const third = mount(2)
  const outOfView = mount(3)
  const hidden = mount(4)
  const sharedA = mount(5)
  const sharedB = mount(5)
  const active = () => tasks.map(task => task.id)
  const placeholder = image => byClass(image.render(), 'thumbnail-image').at(0)
  const imageLabels = ['aria-label', 'ariaLabel']
  const label = image => imageLabels.map(name => placeholder(image).attr[name]).find(Boolean)
  assert.deepEqual(active(), [0, 1, 2])
  assert.equal(label(first), '合成照片加载中')
  assert.equal(placeholder(first).children.length, 0)
  outOfView.show(false)
  hidden.hidePage()
  sharedA.detach()
  third.detach()
  await tick()
  assert.deepEqual(active(), [0, 1, 2, 5])
  assert.deepEqual(tasks.filter(task => task.aborted).map(task => task.id), [2])
  tasks.find(task => task.id === 5).complete()
  await tick()
  sharedB.native('onImageLoad')
  assert.equal(label(sharedB), '合成照片')
  assert.equal(sharedB.data.displaySrc, 'wxfile://thumb-5')
  assert.equal(sharedA.data.displaySrc, '')
  assert.deepEqual(active(), [0, 1, 2, 5])
  t.diagnostic('E2 7 个消费者、6 个唯一任务，首次仅启动 4 个下载，取消 2 个排队任务和 1 个在途任务，共享任务下载 1 次')

  outOfView.show()
  const reentered = tasks.find(task => task.id === 3)
  assert.ok(reentered, 're-entering can start the cancelled preview again')
  reentered.complete(403)
  await tick()
  assert.equal(outOfView.data.displaySrc, src(3), 'HTTP failure offers the unchanged signed URL')
  outOfView.native('onImageError')
  assert.equal(label(outOfView), '合成照片暂不可用')
  assert.equal(text(byClass(outOfView.render(), 'thumbnail-image__status')[0]), '照片暂不可用')
  assert.equal(outOfView.errors, 1)
  first.detach()
  second.detach()
})
