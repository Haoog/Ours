const assert = require('node:assert/strict')
const { execFileSync } = require('node:child_process')
const { createServer } = require('node:http')
const { EventEmitter, once } = require('node:events')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const test = require('node:test')
const vm = require('node:vm')
const ts = require('typescript')
const { loadCuratedSheet } = require('./curated-sheet-fixture.cjs')

const pagePath = path.join(__dirname, '../miniprogram/pages/moment-detail/moment-detail')
const source = ts.transpileModule(fs.readFileSync(`${pagePath}.ts`, 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText
const template = fs.readFileSync(`${pagePath}.wxml`, 'utf8')
const photoTapBinding = template.match(/<view class="widescreen[^"]*"[^>]+data-key="{{image.key}}"[^>]+bindtap="(\w+)"/)[1]
const imageTag = template.match(/<image\s[^>]+data-key="{{image.key}}"[^>]+>/)?.[0]
const videoTag = template.match(/<video\s[^>]+>/)?.[0]
assert.match(imageTag, /data-key="{{image.key}}"[\s\S]*bindload="onImgLoad"[\s\S]*binderror="onMediaError"/)
assert.match(videoTag, /data-key="{{video.key}}"[\s\S]*binderror="onMediaError"/)
assert.match(template, /wx:if="{{mediaError}}"[^>]+bindtap="onRetryMedia"/)

const flush = () => new Promise(resolve => setImmediate(resolve))

test('S14-C stops a live photo that starts during neighbor navigation or page refresh', async () => {
  for (const state of [{ neighborNavigation: { target: 'b', edited: false } }, { refreshOnShow: true }]) {
    const { page } = mount()
    let stops = 0
    page.selectAllComponents = selector => {
      assert.equal(selector, '.detail-live-player')
      return [{ stopForOtherMedia() { stops++ } }]
    }
    Object.assign(page, state)
    page.onLivePlaybackStart({ detail: { key: 1, video: liveVideo } })
    assert.equal(stops, 0)
    await flush()
    assert.equal(stops, 1)
  }
})
function deferred() {
  let resolve, reject
  const promise = new Promise((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGMQ7jkNAAIgAWtr50xiAAAAAElFTkSuQmCC', 'base64')
const sharedImageURL = 'https://media.test/shared.jpg'
const healthy = 'cloud://healthy'
const broken = 'cloud://broken'
const missing = 'cloud://missing'
const video = 'cloud://video'
const voice = 'cloud://voice'
const voiceURL = 'https://media.test/voice.mp3'
const liveCover = 'cloud://live-cover'
const liveVideo = 'cloud://live-video'
const poster = 'cloud://poster'
const neighbors = { prevId: null, nextId: 'b', index: 1, total: 2 }
const event = media => ({ currentTarget: { dataset: { key: media.key, src: media.src } } })
const retryMedia = page => page.onRetryMedia({ currentTarget: { dataset: { mediaRetryKey: page.data.mediaRetryKey } } })

function mount({
  cover = false, live = false, audioSupported = true, imageIDs = [healthy, missing, broken],
  livePhotos = live ? [{ cover: liveCover, video: liveVideo, duration: 2 }] : [],
  openerChannel, waitForMoment, staticMoment, nextMoment, listState, holdPreview = false, role = 'A',
  resolveVoice, downloadVoice, navigateBack, createVideoContext, deferAudioPause = false, audioTimeUpdates = true,
  resolveOriginal, storage = new Map(), lightHaptic = () => {}, clock = { setTimeout, clearTimeout },
} = {}) {
  let page
  const requests = []
  const comments = deferred()
  const adjacent = deferred()
  const added = deferred()
  const audios = []
  const invalidated = []
  const previews = []
  const pageScrolls = []
  const clipboard = []
  const toasts = []
  const momentReads = []
  const neighborReads = []
  const detailIO = []
  const downloads = []
  const voiceResolutions = []
  const audioInterruptions = new Set()
  const cache = new Map([
    [healthy, sharedImageURL], [broken, sharedImageURL], [video, 'https://media.test/old.mp4'], [voice, voiceURL],
  ])
  const store = {
    getIdentity: () => ({ role }),
    getAnniversaryScope: () => 'test-anniversary-owner',
    async getMoment(id) {
      momentReads.push(id)
      if (waitForMoment) await waitForMoment(id, momentReads.length)
      if (staticMoment?.id === id) return staticMoment
      if (nextMoment?.id === id) return nextMoment
      return {
        id, content: `正文 ${id}`, images: id === 'a' ? imageIDs : [healthy],
        videos: [video], voices: [{ fileID: voice, duration: 3 }],
        ...(cover ? { videoCover: poster } : {}),
        livePhotos,
        momentDate: '2026-01-02', authorRole: 'A', createdAt: Date.now(),
      }
    },
    commentDraftKey: id => `comment:${id}`,
    async listCommentsPage(id) {
      detailIO.push('listCommentsPage')
      return { items: id === 'a' ? await comments.promise : [], nextCursor: null }
    },
    async getMomentLikes() {
      detailIO.push('getMomentLikes')
      return { count: 1, likedByA: true }
    },
    getMomentNeighbors(id, filters) {
      neighborReads.push({ id, filters: structuredClone(filters) })
      return id === 'a' ? adjacent.promise : Promise.resolve({ ...neighbors, nextId: null })
    },
    addComment() {
      detailIO.push('addComment')
      return added.promise
    },
    async resolveCloudUrl(id) {
      voiceResolutions.push(id)
      return resolveVoice ? resolveVoice(id, voiceResolutions.length) : cache.get(id) ?? ''
    },
  }
  const modules = {
    '../../app': { getAppInstance: () => ({ waitBoot: async () => {} }) },
    '../../services/page-boot': { ensureCloudReadyState: async () => 'ready' },
    '../../services/session': {},
    '../../utils/haptics': { lightHaptic },
    '../../services/theme': { getThemeStyle: () => '', syncTheme() {} },
    '../../services/store': store,
    './detail-store': store,
    '../../services/format': { formatSlate: () => ({ md: '', dow: '' }) },
    '../../utils/moment-time': {
      momentDateOf: moment => moment.momentDate || '0000-00-00', momentDisplayAt: moment => moment.createdAt,
      UNKNOWN_MOMENT_DATE: '0000-00-00',
    },
    '../../utils/tags': { tagLabel: () => '' },
    '../../services/moments-list-state': listState ?? { markMomentsListStale() {}, followMomentEdits: () => () => {} },
    '../../utils/cloud-url-cache': {
      ...(resolveOriginal ? { resolveCloudUrl: resolveOriginal } : {}),
      peekCachedUrl: id => cache.get(id) ?? '',
      invalidateCachedUrl(id) { invalidated.push(id); cache.delete(id) },
      async resolveCloudUrls(ids) {
        const request = deferred()
        requests.push({ ids, ...request })
        const urls = await request.promise
        const resolved = {}
        for (const id of ids) {
          if (urls[id]) cache.set(id, urls[id])
          if (cache.has(id)) resolved[id] = cache.get(id)
        }
        return resolved
      },
    },
  }
  const wx = {
    navigateBack,
    createVideoContext,
    getStorageSync(key) {
      detailIO.push('getStorageSync')
      return storage.get(key)
    },
    setStorageSync(key, value) {
      detailIO.push('setStorageSync')
      return storage.set(key, value)
    },
    removeStorageSync(key) {
      detailIO.push('removeStorageSync')
      return storage.delete(key)
    },
    vibrateShort() {},
    cloud: { async downloadFile({ fileID }) {
      downloads.push(fileID)
      return downloadVoice ? downloadVoice(fileID, downloads.length) : { tempFilePath: '/tmp/voice.mp3' }
    } },
    onAudioInterruptionBegin(listener) { audioInterruptions.add(listener) },
    offAudioInterruptionBegin(listener) { audioInterruptions.delete(listener) },
    previewImage(options) {
      previews.push(options)
      if (!holdPreview) options.success?.()
    },
    showToast({ title }) { toasts.push(title) },
    setClipboardData(options) { clipboard.push(options) },
    pageScrollTo(options) { pageScrolls.push(options) },
    createInnerAudioContext() {
      const audio = {
        destroyed: false,
        onPlay(fn) { this.started = fn },
        onPause(fn) { this.paused = fn },
        onStop(fn) { this.stopped = fn },
        onEnded(fn) { this.ended = fn },
        onError(fn) { this.failed = fn },
        onTimeUpdate(fn) { this.timeUpdated = fn },
        currentTime: 0,
        duration: 0,
        emitTime(seconds) { this.currentTime = seconds; this.timeUpdated?.() },
        playedFrom: [],
        pauseCalls: 0,
        destroyCalls: 0,
        play() { this.playedFrom.push(this.currentTime) },
        pause() { this.pauseCalls++; if (!deferAudioPause) this.paused() },
        emitStop() { this.currentTime = 0; this.stopped?.() },
        destroy() { this.destroyCalls++; this.destroyed = true },
      }
      if (!audioTimeUpdates) delete audio.onTimeUpdate
      audios.push(audio)
      return audio
    },
  }
  if (!audioSupported) delete wx.createInnerAudioContext
  vm.runInNewContext(source, {
    require(id) {
      if (id === '../../utils/curated-sheet') return loadCuratedSheet(wx)
      assert.ok(modules[id], `Unexpected dependency ${id}`)
      return modules[id]
    },
    exports: {}, wx, Date: clock.Date || Date, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout, Page(definition) { page = definition },
  })
  if (openerChannel) page.getOpenerEventChannel = () => openerChannel
  page.setData = function (patch, onRender) {
    for (const [key, value] of Object.entries(patch)) {
      const fields = key.split('.')
      const target = fields.slice(0, -1).reduce((obj, field) => obj[field], this.data)
      target[fields.at(-1)] = structuredClone(value)
    }
    onRender?.()
  }
  const takeURLs = (...ids) => {
    const request = requests.shift()
    assert.deepEqual(Array.from(request?.ids ?? []).sort(), ids.sort())
    return request
  }
  return { page, adjacent, comments, added, cache, audios, invalidated, momentReads, neighborReads, previews,
    takeURLs, requests, downloads, voiceResolutions, toasts, audioInterruptions, pageScrolls, clipboard, detailIO, wx }
}

const root = path.join(__dirname, '../miniprogram')
const detailFile = 'pages/moment-detail/moment-detail'

function compileTemplates(t, ...templates) {
  const devToolsWcc = '/Applications/wechatwebdevtools.app/Contents/Resources/app.asar.unpacked/node_modules/wcc-exec/wcc'
  const bundledWcc = { darwin: 'mac/wcc', linux: 'linux/wcc', win32: 'windows/wcc.exe' }[process.platform]
  let compiler = process.env.WXML_COMPILER || (process.platform === 'darwin' && fs.existsSync(devToolsWcc)
    ? devToolsWcc : require.resolve(`miniprogram-compiler/bin/${bundledWcc}`))
  if (!process.env.WXML_COMPILER && process.platform !== 'win32' && !(fs.statSync(compiler).mode & 0o100)) {
    // Some npm installs unpack wcc without its executable bit.
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'ours-wcc-'))
    t.after(() => fs.rmSync(scratch, { recursive: true, force: true }))
    const executable = path.join(scratch, 'wcc')
    fs.copyFileSync(compiler, executable)
    fs.chmodSync(executable, 0o700)
    compiler = executable
  }
  const wxml = { window: {}, console }
  vm.runInNewContext(execFileSync(compiler, ['-d', '-cc', '0', ...templates], {
    cwd: root, encoding: 'utf8',
  }), wxml)
  return templates.map(file => wxml.$gwx(file))
}

const nodes = node => node && typeof node === 'object' ? [node, ...(node.children ?? []).flatMap(nodes)] : []
const withClass = (tree, name) => nodes(tree).filter(node => node.attr?.class?.split(/\s+/).includes(name))
const textContent = node => typeof node === 'string' ? node : (node?.children ?? []).map(textContent).join('')
const dispatch = (page, node, binding, detail) => {
  assert.ok(node?.attr[binding], `找不到编译后的 ${binding}`)
  const dataset = Object.fromEntries(Object.entries(node.attr)
    .filter(([name]) => name.startsWith('data-'))
    .map(([name, value]) => [name.slice(5).replace(/-([a-z])/g, (_, letter) => letter.toUpperCase()), value]))
  return page[node.attr[binding]]({ currentTarget: { dataset }, detail })
}

function openMore(page, render) {
  if (!page.data.moreOpen) dispatch(page, nodes(render(page.data)).find(node => node.attr?.bindtap === 'onToggleMore'), 'bindtap')
  return render(page.data)
}

const mixedMediaMoment = {
  id: 'a', content: '合成混合媒体回忆', authorRole: 'A', momentDate: '2026-01-02', createdAt: Date.UTC(2026, 0, 2),
  livePhotos: [{ cover: liveCover, video: liveVideo, duration: 2 }],
  videos: [video], voices: [{ fileID: voice, duration: 3 }],
}
const mixedMediaClasses = ['live-gallery__item', 'video-wrap', 'voice-play']

test('第231轮 混合媒体的第 3 张照片可在播放区前一键打开', async t => {
  const [render] = compileTemplates(t, `${detailFile}.wxml`)
  const ids = ['cloud://round-231-first', 'cloud://round-231-second', 'cloud://round-231-third']
  const second = 'https://media.test/second.jpg'
  const third = 'https://media.test/third.jpg'
  const { page, comments, adjacent, takeURLs, previews, requests, cache } = mount({
    staticMoment: { ...mixedMediaMoment, images: ids },
  })
  cache.set(liveCover, 'https://media.test/live.jpg')
  t.after(() => page.onUnload())
  comments.resolve([])
  adjacent.resolve(neighbors)
  const opening = page.onLoad({ id: 'a' })
  await flush()
  const pending = render(page.data)
  assert.equal(withClass(pending, 'widescreen').length, 0, '未签链的照片不能预览')
  assert.deepEqual(withClass(pending, 'gallery__loading').map(textContent), ids.map(() => ''))
  assert.deepEqual(withClass(pending, 'gallery__loading').map(node => node.attr.ariaLabel), ids.map(() => '正在加载照片'))
  assert.equal(withClass(pending, 'gallery__counter')[0].attr.ariaLabel, '第 1 张，共 4 张')
  assert.equal(withClass(pending, 'voice-play').length, 1)
  takeURLs(...ids, liveCover, video).resolve({ [ids[1]]: second, [ids[2]]: third })
  await opening

  const tree = render(page.data)
  const all = nodes(tree)
  const groups = withClass(tree, 'gallery')
  const [group] = groups
  assert.equal(withClass(tree, 'gallery__single-photo-jump').length, 0)
  const choices = withClass(group, 'widescreen')
  const target = choices.find(node => node.attr['data-photo-position'] === 3)
  const players = mixedMediaClasses.map(name => withClass(tree, name)[0])
  assert.ok(players.every(Boolean), '合成回忆须同时呈现实况、视频和语音')
  const playersBeforeChoice = players.filter(player => all.indexOf(player) < all.indexOf(group)).length
  assert.equal(withClass(tree, 'media-retry').length, 1, '缺失照片仍可重试签链')
  assert.equal(groups.length, 1)
  assert.deepEqual(choices.map(node => node.attr['data-photo-position']), [2, 3])
  assert.ok(!target.attr.disabled)
  assert.equal(target.attr.ariaLabel, '查看第 3 张照片')
  assert.doesNotMatch(textContent(group), /按编号|当前可预览/)
  assert.equal(Object.keys(page.data.loadedImgs).length, 0, '缩略图还没有触发加载事件')
  await dispatch(page, target, 'bindtap')
  assert.equal(previews.length, 1)
  assert.equal(previews[0].current, third)
  assert.deepEqual(Array.from(previews[0].urls), [second, third])
  assert.equal(requests.length, 0)
  t.diagnostic(`选片区之前的播放区 ${playersBeforeChoice} 个，选片区 ${groups.length} 个，未触发缩略图加载时点击第 3 张，预览 ${previews.length} 次、可滑看 ${previews[0].urls.length} 张`)
  assert.equal(playersBeforeChoice, 0)
})

test('混合媒体使用同一个单图缩略图，缺链和加载失败可恢复', async t => {
  const [render] = compileTemplates(t, `${detailFile}.wxml`)
  const { page, comments, adjacent, takeURLs, previews, cache } = mount({
    staticMoment: { ...mixedMediaMoment, livePhotos: [], videos: [], images: [healthy] },
  })
  cache.delete(healthy)
  t.after(() => page.onUnload())
  comments.resolve([])
  adjacent.resolve(neighbors)
  const opening = page.onLoad({ id: 'a' })
  await flush()
  takeURLs(healthy).resolve({})
  await opening
  const tree = () => render(page.data)
  assert.equal(withClass(tree(), 'widescreen').length, 0)
  const signing = dispatch(page, withClass(tree(), 'media-retry')[0], 'bindtap')
  const url = 'https://media.test/recovered.jpg'
  takeURLs(healthy).resolve({ [healthy]: url })
  await signing
  assert.equal(withClass(tree(), 'gallery--single').length, 1)
  const [tile] = withClass(tree(), 'widescreen')
  const image = () => nodes(tree()).find(node => node.attr?.binderror === 'onMediaError' && node.tag === 'wx-image')
  dispatch(page, image(), 'binderror')
  await dispatch(page, tile, 'bindtap')
  assert.equal(previews.length, 0)
  const retry = dispatch(page, withClass(tree(), 'gallery__retry')[0], 'catchtap')
  takeURLs(healthy).resolve({ [healthy]: url })
  await retry
  dispatch(page, image(), 'bindload', { width: 600, height: 1200 })
  const [portrait] = withClass(tree(), 'widescreen')
  assert.equal(portrait.attr.style, 'padding-top: min(200%, 900rpx);')
  await dispatch(page, portrait, 'bindtap')
  assert.deepEqual(Array.from(previews[0].urls), [url])
})

test('第264轮 纯单图保留唯一原图入口', async t => {
  const [render] = compileTemplates(t, `${detailFile}.wxml`)
  const url = 'https://media.test/round-264-photo-only.jpg'
  const { page, comments, adjacent, takeURLs, previews } = mount({
    staticMoment: { ...mixedMediaMoment, content: '', videos: [], voices: [], livePhotos: [], images: [healthy] },
  })
  t.after(() => page.onUnload())
  comments.resolve([])
  adjacent.resolve(neighbors)
  const opening = page.onLoad({ id: 'a' })
  await flush()
  takeURLs(healthy).resolve({ [healthy]: url })
  await opening
  const tree = render(page.data)
  assert.equal(withClass(tree, 'gallery__single-photo-jump').length, 0)
  assert.equal(withClass(tree, 'gallery').length, 1)
  const tiles = withClass(tree, 'widescreen')
  assert.equal(tiles.length, 1)
  const image = nodes(tiles[0]).find(node => node.attr?.bindload === 'onImgLoad')
  dispatch(page, image, 'bindload', { width: 1200, height: 600 })
  const [landscape] = withClass(render(page.data), 'widescreen')
  assert.equal(landscape.attr.style, 'padding-top: min(50%, 900rpx);')
  assert.equal(image.attr.mode, 'aspectFit')
  await dispatch(page, landscape, 'bindtap')
  assert.deepEqual(previews.map(preview => preview.current), [url])
})

test('第264轮 筛选时间线续页打开图文，单图重试与原图预览后回到原卡', async t => {
  const timelineFile = 'pages/moments/moments'
  const [renderDetail, renderTimeline] = compileTemplates(t, `${detailFile}.wxml`, `${timelineFile}.wxml`)
  const text = node => typeof node === 'string' ? node : (node.children ?? []).map(text).join('')

  const original = {
    id: 'a', kind: 'post', authorOpenid: 'fixture-author', authorRole: 'A',
    createdAt: Date.UTC(2026, 0, 2, 12), momentDate: '2026-01-02',
    content: '合成图文原文\n第二行保留', images: [healthy, broken, missing],
    previewImages: ['https://media.test/thumbnail.jpg'],
  }
  const photos = Array.from({ length: 41 }, (_, index) => ({
    ...original, id: `photo-${index}`, content: `合成照片 ${index}`,
  }))
  photos[23] = original
  const plain = { ...original, id: 'plain', content: '无照片，应被筛出', images: [], previewImages: [] }
  const listReads = []
  const briefReads = []
  const onThisDayReads = []
  const scrollCalls = []
  const navigations = []
  const channel = new EventEmitter()
  const wx = {
    pageScrollTo: options => scrollCalls.push(options),
    navigateTo(options) {
      navigations.push(options.url)
      for (const [name, handler] of Object.entries(options.events)) channel.on(name, handler)
      options.success({ eventChannel: channel })
    },
  }
  const store = {
    getIdentity: () => ({ role: 'A', openid: original.authorOpenid }),
    getCouple: () => ({ id: 'fixture-space', startDate: '2025-01-01' }),
    async getOnThisDayMoments() { onThisDayReads.push(true); return [] },
    async getMomentsBriefStats() { briefReads.push(true); return { total: 42 } },
    async listMomentsPage(query) {
      listReads.push(structuredClone(query))
      const { mediaFilter, skip, limit } = query
      const matches = mediaFilter === 'image' ? photos : [plain, ...photos]
      const end = skip + limit
      return {
        items: matches.slice(skip, end), total: matches.length, hasMore: end < matches.length,
        nextCursor: end < matches.length ? { id: matches[end - 1].id } : null,
      }
    },
  }
  let timeline
  const modules = new Map(Object.entries({
    'services/store': store,
    'services/cloud-api': { getHomeWriteRevision: () => 0 },
    'services/page-boot': { ensureCloudReadyState: async () => 'ready' },
    'services/session': { getSession: () => null },
    'services/theme': { getThemeStyle: () => '', getThemeId: () => '', syncTheme() {} },
  }))
  const localModules = new Set([
    timelineFile, 'services/moments-list-state', 'services/moments-feed-cache', 'services/date', 'services/format',
    'utils/place-labels',
    'utils/cloud-url-cache', 'utils/moments-timeline', 'utils/moment-time', 'utils/tags', 'utils/haptics', 'utils/curated-sheet',
  ])
  function load(name) {
    if (modules.has(name)) return modules.get(name)
    assert.ok(localModules.has(name), `意外依赖 ${name}`)
    const exports = {}
    const { outputText } = ts.transpileModule(fs.readFileSync(path.join(root, `${name}.ts`), 'utf8'), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
    })
    vm.runInNewContext(outputText, {
      exports, wx, Page: definition => { timeline = definition }, clearTimeout,
      setTimeout: (callback, delay) => setTimeout(callback, delay).unref(),
      require: id => load(path.posix.normalize(path.posix.join(path.posix.dirname(name), id))),
    }, { filename: `${name}.ts` })
    modules.set(name, exports)
    return exports
  }
  load(timelineFile)
  t.after(() => timeline.onHide())
  timeline.setData = function (patch, done) {
    for (const [key, value] of Object.entries(patch)) {
      const fields = key.replace(/\[(\d+)\]/g, '.$1').split('.')
      const field = fields.pop()
      fields.reduce((object, part) => object[part], this.data)[field] = value
    }
    done?.()
  }

  const feed = () => renderTimeline(timeline.data)
  const cards = () => withClass(feed(), 'scene')
  const cardIds = () => Array.from(cards(), node => node.attr['data-id'])
  const photoFilter = () => nodes(feed()).find(node => node.attr?.bindtap === 'onTogglePhotos')
  await timeline.onShow()
  assert.ok(cardIds().includes(plain.id))
  timeline.setData({ timelineFiltersOpen: true })
  await dispatch(timeline, photoFilter(), 'bindtap')
  assert.match(photoFilter().attr.class, /\bis-on\b/)
  assert.equal(cardIds().length, 20)
  assert.ok(!cardIds().includes(original.id))
  await timeline.onReachBottom()
  assert.deepEqual(listReads.slice(1).map(({ mediaFilter, skip, limit, cursor, knownTotal }) =>
    ({ mediaFilter, skip, limit, cursor, knownTotal })), [
    { mediaFilter: 'image', skip: 0, limit: 20, cursor: null, knownTotal: undefined },
    { mediaFilter: 'image', skip: 20, limit: 20, cursor: { id: 'photo-19' }, knownTotal: 41 },
  ])
  assert.deepEqual(cardIds(), photos.slice(0, 40).map(item => item.id))
  const targetCard = () => cards().find(node => node.attr['data-id'] === original.id)
  const cardBefore = structuredClone(targetCard())
  const requestsBefore = { list: listReads.length, brief: briefReads.length, onThisDay: onThisDayReads.length }
  timeline.onPageScroll({ scrollTop: 1740 })
  dispatch(timeline, targetCard(), 'bindtap')
  const route = new URL(navigations[0], 'https://fixture.invalid')
  assert.equal(route.pathname, `/${detailFile}`)
  assert.equal(route.searchParams.get('id'), original.id)
  assert.deepEqual(JSON.parse(route.searchParams.get('filters')), { mediaFilter: 'image' })
  timeline.onHide()

  const fixture = mount({ staticMoment: original, openerChannel: channel, listState: load('services/moments-list-state') })
  const { page, takeURLs, invalidated, previews, requests, momentReads, neighborReads } = fixture
  let failSecond = true
  const imageReads = []
  const server = createServer((req, res) => {
    imageReads.push(req.url)
    if (req.url === '/original-2.png' && failSecond) return res.writeHead(503).end()
    res.writeHead(200, { 'Content-Type': 'image/png' }).end(png)
  })
  t.after(() => new Promise((resolve, reject) => server.close(err => err ? reject(err) : resolve())))
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const origin = `http://127.0.0.1:${server.address().port}`
  const goodURL = `${origin}/original-1.png`
  const badURL = `${origin}/original-2.png`
  const lastURL = `${origin}/original-3.png`
  fixture.adjacent.resolve({ prevId: 'photo-22', nextId: 'photo-24', index: 24, total: 41 })
  fixture.comments.resolve([])
  const opening = page.onLoad(Object.fromEntries(route.searchParams))
  await page.onShow()
  await flush()
  takeURLs(healthy, broken, missing).resolve({ [healthy]: goodURL, [broken]: badURL, [missing]: lastURL })
  await opening
  const detail = () => renderDetail(page.data)
  const images = () => withClass(detail(), 'gallery__item').flatMap(node => nodes(node).filter(child => child.tag === 'wx-image'))
  const displayed = () => Array.from(images().filter(node => node.attr.class === 'is-loaded'), node => node.attr.src)
  const retryControl = () => withClass(detail(), 'gallery__retry')
  const assertCaption = () => assert.equal(text(withClass(detail(), 'caption')[0]), original.content)
  const preview = src => dispatch(page, withClass(detail(), 'widescreen').find(node => node.attr['data-src'] === src), 'bindtap')
  const requestImage = async (node, status) => {
    const response = await fetch(node.attr.src)
    assert.equal(response.status, status)
    const body = Buffer.from(await response.arrayBuffer())
    if (response.ok) assert.deepEqual(body, png)
    dispatch(page, node, response.ok ? 'bindload' : 'binderror')
  }
  const [first, second, third] = images()
  await requestImage(first, 200)
  await requestImage(third, 200)
  await requestImage(second, 503)
  assert.equal(retryControl().length, 1)
  assert.equal(retryControl()[0].tag, 'wx-button')
  assert.equal(retryControl()[0].attr.ariaLabel, '第 2 张照片未能加载，重试')
  assert.match(text(retryControl()[0]), /图片未能加载，点此重试/)
  assert.deepEqual(displayed(), [goodURL, lastURL])
  assertCaption()
  assert.deepEqual(invalidated, [broken])

  await preview(goodURL)
  assert.equal(previews[0].current, goodURL)
  assert.deepEqual(Array.from(previews[0].urls), [goodURL, lastURL])
  page.onHide()
  await page.onShow()
  assert.deepEqual(displayed(), [goodURL, lastURL])
  assert.equal(retryControl().length, 1)
  const retry = dispatch(page, retryControl()[0], 'catchtap')
  takeURLs(broken).resolve({ [broken]: badURL })
  await retry
  assert.equal(retryControl().length, 0)
  assert.deepEqual(displayed(), [goodURL, lastURL])
  failSecond = false
  await requestImage(images().find(node => node.attr.src === badURL), 200)
  assert.deepEqual(imageReads, ['/original-1.png', '/original-3.png', '/original-2.png', '/original-2.png'])
  assert.deepEqual(displayed(), [goodURL, badURL, lastURL])
  assertCaption()
  await preview(badURL)
  assert.equal(previews[1].current, badURL)
  assert.deepEqual(Array.from(previews[1].urls), [goodURL, badURL, lastURL])
  page.onHide()
  await page.onShow()
  assert.deepEqual(displayed(), [goodURL, badURL, lastURL])
  assert.deepEqual(momentReads, ['a'])
  assert.deepEqual(neighborReads, momentReads.map(id => ({ id, filters: { mediaFilter: 'image' } })))
  assert.equal(requests.length, 0)

  page.onHide()
  page.onUnload()
  await timeline.onShow()
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.deepEqual(scrollCalls.map(options => ({ ...options })), [{ scrollTop: 1740, duration: 0 }])
  assert.match(photoFilter().attr.class, /\bis-on\b/)
  assert.deepEqual(cardIds(), photos.slice(0, 40).map(item => item.id))
  const cardAfter = structuredClone(targetCard())
  const { 'data-feed-scene-revision': previousRevision, ...previousAttrs } = cardBefore.attr
  const { 'data-feed-scene-revision': currentRevision, ...currentAttrs } = cardAfter.attr
  assert.ok(Number.isInteger(previousRevision) && currentRevision > previousRevision)
  assert.deepEqual({ ...cardAfter, attr: currentAttrs }, { ...cardBefore, attr: previousAttrs })
  const navigationCount = navigations.length
  dispatch(timeline, cardBefore, 'bindtap')
  assert.equal(navigations.length, navigationCount)
  assert.deepEqual({ list: listReads.length, brief: briefReads.length, onThisDay: onThisDayReads.length }, requestsBefore)
  assert.equal(timeline.detailChannel, null)
  await timeline.onReachBottom()
  const { mediaFilter, skip, limit, cursor, knownTotal } = listReads.at(-1)
  assert.deepEqual({ mediaFilter, skip, limit, cursor, knownTotal }, {
    mediaFilter: 'image', skip: 40, limit: 20, cursor: { id: 'photo-39' }, knownTotal: 41,
  })
  assert.deepEqual(cardIds(), photos.map(item => item.id))
  t.diagnostic('单图报错时 2 张保持显示，原位重试后 3 张显示；返回滚动 1740、40 张卡、列表新增 0 请求，再触底沿 skip=40 续页')
})

test('G2-C: a fresh publication develops only its first loaded photo', async t => {
  const [render] = compileTemplates(t, `${detailFile}.wxml`)
  const observed = []
  const haptics = []
  const fixture = mount({ staticMoment: { id: 'fresh-test', content: '晒一张相纸', authorRole: 'A',
    createdAt: Date.UTC(2026, 0, 2), images: [healthy, broken] }, lightHaptic: () => haptics.push('light'),
  listState: { markMomentsListStale() {}, followMomentEdits: () => () => {},
    consumeFreshPublishPolaroid(id) { observed.push(id); return observed.length === 1 } } })
  const { page } = fixture
  t.after(() => page.onUnload())
  const opening = page.onLoad({ id: 'fresh-test' })
  await flush()
  fixture.takeURLs(healthy, broken).resolve({})
  await opening
  page.onImgLoad(event(page.data.item.images[0]))
  page.onImgLoad(event(page.data.item.images[1]))
  assert.deepEqual(observed, ['fresh-test'])
  assert.deepEqual(haptics, ['light'])
  const developing = withClass(render(page.data), 'gallery--developing')
  assert.equal(developing.length, 1)
  assert.equal(developing[0].attr['data-key'], page.data.item.images[0].key)
  dispatch(page, developing[0], 'bindanimationend')
  assert.equal(withClass(render(page.data), 'gallery--developing').length, 0)
})

test('G2-C: locked capsules hide payload media and the first unseal is persisted', async t => {
  const [render] = compileTemplates(t, `${detailFile}.wxml`)
  const storage = new Map()
  const haptics = []
  const item = { id: 'capsule-test', content: '拆封正文', authorRole: 'A', createdAt: Date.UTC(2026, 0, 2),
    images: [], voices: [{ fileID: voice, duration: 3 }], mood: 'healing', unlockDate: '2026-02-10' }
  const timers = new Map()
  let now = Date.parse('2026-01-29T23:59:59+08:00')
  const clock = {
    Date: class extends Date { static now() { return now } },
    setTimeout(fn, delay) { const id = Symbol(); timers.set(id, { fn, delay }); return id },
    clearTimeout(id) { timers.delete(id) },
  }
  const fire = (id, delay) => {
    const task = timers.get(id)
    assert.equal(task?.delay, delay)
    timers.delete(id)
    task.fn()
  }
  const open = async patch => {
    const fixture = mount({ staticMoment: { ...item, ...patch }, clock, storage, lightHaptic: () => haptics.push('light') })
    t.after(() => fixture.page.onUnload())
    await fixture.page.onLoad({ id: patch.id ?? item.id })
    return fixture
  }
  const locked = await open({ capsuleLocked: true, capsuleDaysLeft: 12 })
  let view = render(locked.page.data)
  assert.match(textContent(view), /寄给未来的信.*还有 12 天.*2026 年 2 月 10 日/)
  assert.doesNotMatch(textContent(view), /拆封正文/)
  assert.equal(withClass(view, 'detail-vinyl').length, 0)
  const interactions = fixture => fixture.detailIO.filter(action => ['listCommentsPage', 'getMomentLikes'].includes(action))
  assert.equal(locked.page.data.canInteract, false)
  assert.deepEqual(interactions(locked), [])
  locked.page.setData({ moreOpen: true })
  view = render(locked.page.data)
  assert.doesNotMatch(textContent(view), /收录到合辑/)
  const due = Date.parse('2026-02-10T00:00:00+08:00')
  const wait = due - now
  now = due
  fire(locked.page.capsuleRefreshTimer, wait)
  await flush()
  assert.deepEqual(locked.momentReads, [item.id, item.id])
  assert.equal(locked.page.capsuleRefreshTimer, undefined)
  assert.equal(locked.page.data.canInteract, false)
  assert.doesNotMatch(textContent(render(locked.page.data)), /拆封正文/)
  const ready = await open({ capsuleUnlocked: true })
  view = render(ready.page.data)
  assert.match(textContent(view), /轻点拆开火漆/)
  assert.doesNotMatch(textContent(view), /拆封正文/)
  assert.equal(ready.page.data.canInteract, false)
  assert.deepEqual(interactions(ready), [])
  await dispatch(ready.page, withClass(view, 'capsule-letter--ready')[0], 'bindtap')
  assert.equal(ready.page.data.capsuleOpening, true)
  assert.equal(storage.has('ours_capsule_opened_v1'), false)
  fire(ready.page.capsuleTimer, 420)
  await flush()
  assert.equal(ready.page.data.capsuleBurst, true)
  assert.equal(storage.get('ours_capsule_opened_v1').length, 1)
  assert.deepEqual(haptics, ['light'])
  view = render(ready.page.data)
  assert.match(textContent(view), /时光胶囊 · 已拆封.*拆封正文/)
  assert.equal(ready.page.data.moodLabel, '治愈')
  assert.equal(ready.page.data.canInteract, true)
  assert.deepEqual(interactions(ready).sort(), ['getMomentLikes', 'listCommentsPage'])
  const vinyl = withClass(view, 'detail-vinyl')[0]
  await dispatch(ready.page, vinyl, 'bindtap')
  ready.audios[0].started()
  assert.equal(withClass(render(ready.page.data), 'detail-vinyl--playing').length, 1)
  fire(ready.page.capsuleBurstTimer, 640)
  assert.equal(ready.page.data.capsuleBurst, false)
  assert.equal(storage.get('ours_capsule_opened_v1').length, 1)
  const reopened = await open({ capsuleUnlocked: true })
  assert.equal(reopened.page.data.capsuleCover, false)
  assert.equal(storage.get('ours_capsule_opened_v1').length, 1)

  for (const [index, exit] of ['onHide', 'onUnload'].entries()) {
    const id = 'capsule-exit-' + index
    const opening = await open({ id, capsuleUnlocked: true })
    await dispatch(opening.page, withClass(render(opening.page.data), 'capsule-letter--ready')[0], 'bindtap')
    assert.equal(storage.get('ours_capsule_opened_v1').length, index + 1)
    fire(opening.page.capsuleTimer, 420)
    const burst = opening.page.capsuleBurstTimer
    assert.equal(timers.get(burst)?.delay, 640)
    opening.page[exit]()
    assert.equal(timers.has(burst), false)
    assert.equal(storage.get('ours_capsule_opened_v1').length, index + 2)
    const returnPage = await open({ id, capsuleUnlocked: true })
    assert.equal(returnPage.page.data.capsuleCover, false)
  }
})

async function verify() {
  const { page, adjacent, comments, added, cache, audios, invalidated, momentReads, previews, takeURLs, requests } = mount()
  const opening = page.onLoad({ id: 'a' })
  await flush()
  takeURLs(healthy, broken, missing, video).resolve({})
  await flush()

  const [healthyImage, oldImage] = page.data.item.images
  const [oldVideo] = page.data.item.videos
  assert.equal(oldImage.src, healthyImage.src, 'the original IDs must survive a missing image and duplicate URLs')
  assert.ok(page.data.mediaError)
  page.onImgLoad(event(healthyImage))
  page.onImgLoad(event(oldImage))
  page.onTapImage(event(healthyImage))
  assert.equal(previews[0].current, sharedImageURL)
  assert.deepEqual(Array.from(previews[0].urls), [sharedImageURL, sharedImageURL])

  await page.onTapVoice()
  assert.equal(page.data.item.voiceLoading, true)
  page.onCommentInput({ detail: { value: 'new' } })
  const posting = page.onSubmitComment()
  added.resolve({ id: 'new', content: 'new', authorRole: 'A' })
  await posting
  comments.resolve([{ id: 'existing', content: 'existing', authorRole: 'A' }])
  adjacent.resolve(neighbors)
  await opening
  assert.equal(page.data.item.voiceLoading, true)
  assert.deepEqual(page.data.comments.map(comment => comment.id), ['existing', 'new'])
  assert.equal(page.data.nextId, 'b')
  audios[0].started()
  assert.equal(page.data.item.voicePlaying, true)

  page.onMediaError(event(oldImage))
  assert.deepEqual(invalidated, [broken])
  assert.equal(page.data.loadedImgs[oldImage.key], undefined)
  assert.equal(page.data.loadedImgs[healthyImage.key], true)
  page.onMediaError(event(oldVideo))
  assert.deepEqual(invalidated, [broken, video])
  page.onMediaError(event(oldVideo))
  assert.deepEqual(invalidated, [broken, video])

  const firstRetry = retryMedia(page)
  const firstURLs = takeURLs(broken, missing, video)
  await retryMedia(page)
  assert.equal(requests.length, 0)
  firstURLs.resolve({ [missing]: 'https://media.test/missing.jpg' })
  await firstRetry
  assert.ok(page.data.mediaError)
  assert.deepEqual(page.data.item.images[0], healthyImage)
  assert.deepEqual(page.data.item.images[2], { ...oldImage, failed: true })
  assert.deepEqual(page.data.item.videos[0], oldVideo)
  assert.equal(page.data.item.content, '正文 a')
  assert.equal(page.data.item.voicePlaying, true)
  assert.deepEqual(momentReads, ['a'])

  const secondRetry = retryMedia(page)
  takeURLs(broken, video).resolve({ [broken]: sharedImageURL, [video]: 'https://media.test/new.mp4' })
  await secondRetry
  assert.equal(page.data.mediaError, '')
  const newImage = page.data.item.images[2]
  const [newVideo] = page.data.item.videos
  assert.equal(newImage.src, oldImage.src)
  assert.notEqual(newImage.key, oldImage.key)
  assert.notEqual(newVideo.key, oldVideo.key)
  assert.equal(page.data.loadedImgs[healthyImage.key], true)
  page.onMediaError(event(oldImage))
  page.onMediaError(event(oldVideo))
  page.onImgLoad(event(oldImage))
  assert.equal(page.data.mediaError, '')
  assert.equal(page.data.loadedImgs[newImage.key], undefined)
  assert.deepEqual(invalidated, [broken, video])
  page.onImgLoad(event(newImage))
  assert.equal(page.data.loadedImgs[newImage.key], true)
  await page.onTapVoice()
  assert.equal(audios.length, 1)
  assert.equal(audios[0].pauseCalls, 1)
  assert.equal(audios[0].destroyed, false)
  assert.equal(page.data.item.voicePlaying, false)

  cache.set(video, 'https://media.test/newer.mp4')
  page.onMediaError(event(newVideo))
  assert.deepEqual(invalidated, [broken, video], 'an error must preserve a newer cached URL')
  const staleRetry = retryMedia(page)
  const staleURLs = takeURLs(video)
  const moving = page.goNeighbor('next')
  await flush()
  page.onMediaError(event(healthyImage))
  takeURLs(healthy, video).resolve({})
  await moving
  staleURLs.resolve({})
  await staleRetry
  page.onMediaError(event(healthyImage))
  page.onMediaError(event(newVideo))
  page.onImgLoad(event(healthyImage))
  assert.equal(page.data.item.content, '正文 b')
  assert.equal(page.data.item.videos[0].src, 'https://media.test/newer.mp4')
  assert.equal(page.data.mediaError, '')
  assert.deepEqual(page.data.loadedImgs, {})
  assert.deepEqual(invalidated, [broken, video])

  const currentVideo = page.data.item.videos[0]
  page.onMediaError(event(currentVideo))
  assert.ok(page.data.mediaError, 'a component error alone must expose media retry')
  const rejecting = retryMedia(page)
  takeURLs(video).reject(new Error('network unavailable'))
  await rejecting
  assert.equal(page.data.item.content, '正文 b')
  assert.ok(page.data.mediaError)
  const unloading = retryMedia(page)
  const lateURLs = takeURLs(video)
  page.onUnload()
  lateURLs.resolve({ [video]: 'https://media.test/too-late.mp4' })
  await unloading
  assert.deepEqual(page.data.item.videos[0], currentVideo)
  assert.deepEqual(invalidated, [broken, video, video])
  page.onMediaError(event(page.data.item.images[0]))
  assert.deepEqual(invalidated, [broken, video, video])
  assert.equal(requests.length, 0)
}

async function verifyPlayingDuringInteractionLoad() {
  const { page, adjacent, comments, audios, takeURLs } = mount()
  const opening = page.onLoad({ id: 'a' })
  await flush()
  takeURLs(healthy, broken, missing, video).resolve({ [missing]: 'https://media.test/missing.jpg' })
  await flush()

  await page.onTapVoice()
  audios[0].started()
  const oldVideo = page.data.item.videos[0]
  page.onMediaError(event(oldVideo))
  const retrying = retryMedia(page)
  takeURLs(video).resolve({ [video]: 'https://media.test/recovered.mp4' })
  await retrying
  comments.resolve([])
  adjacent.resolve(neighbors)
  await opening

  assert.equal(page.data.item.voicePlaying, true)
  assert.equal(page.data.item.videos[0].src, 'https://media.test/recovered.mp4')
  await page.onTapVoice()
  assert.equal(audios.length, 1)
  assert.equal(audios[0].pauseCalls, 1)
  assert.equal(audios[0].destroyed, false)
}

async function openMedia({ page, comments, adjacent, takeURLs }, imageIDs = [healthy, broken, missing], urls = {}) {
  comments.resolve([])
  adjacent.resolve(neighbors)
  const opening = page.onLoad({ id: 'a' })
  await flush()
  takeURLs(...imageIDs, video).resolve(urls)
  await opening
}

test('明信片补图优先选中格，关页、重开、换回忆、媒体换版和确认文字版均拒绝旧响应', async t => {
  assert.match(template, /<postcard-sheet[^>]*bind:retryphoto="onRetryPostcardPhoto"/)
  for (const scenario of ['current', 'closed', 'reopened', 'neighbor', 'revision', 'key', 'replacement', 'text', 'fallback']) {
    const f = mount()
    const { page } = f
    t.after(() => page.onUnload())
    f.cache.delete(healthy)
    f.cache.delete(broken)
    await openMedia(f)
    const sheet = { data: { textOnly: false } }
    page.selectComponent = selector => selector === '#detail-postcard' && sheet
    const open = () => page.onOpenPostcard({ currentTarget: { dataset: { postcardDirect: true, momentId: 'a',
      momentRevision: page.data.neighborMomentRevision } } })
    page.data.galleryIndex = 1
    open()
    assert.equal(page.data.postcardOpen, true)
    assert.equal(page.data.postcardImageUrl, '')
    const retrying = page.onRetryPostcardPhoto()
    const request = f.takeURLs(missing, healthy, broken)
    if (scenario === 'closed' || scenario === 'reopened') page.onClosePostcard()
    if (scenario === 'reopened') open()
    if (scenario === 'neighbor') page.momentId = 'b'
    if (scenario === 'revision') page.loadRevision++
    if (scenario === 'key') page.mediaState.images[1].key++
    if (scenario === 'replacement') page.mediaState.images[1] = { ...page.mediaState.images[1], fileID: 'cloud://new' }
    if (scenario === 'text') sheet.data.textOnly = true
    const before = structuredClone(page.data)
    request.resolve({ [healthy]: sharedImageURL, [missing]: scenario === 'fallback' ? '' : 'https://media.test/new.jpg' })
    await retrying
    const expected = scenario === 'current' ? missing : scenario === 'fallback' ? healthy : ''
    assert.deepEqual(structuredClone(page.data), { ...before, postcardImageUrl: expected }, scenario)
    page.onClosePostcard()
  }
})

test('明信片同址手动重试会重新交给组件，优先新地址，切图或选文字版后丢弃回执', async t => {
  for (const mode of ['https', 'cloud', 'fresh', 'switched', 'text', 'duplicate']) {
    const selected = mode === 'https' ? sharedImageURL : missing
    const imageIDs = [healthy, selected]
    const f = mount({ imageIDs })
    const { page } = f
    t.after(() => page.onUnload())
    await openMedia(f, imageIDs, { [healthy]: sharedImageURL, [selected]: sharedImageURL })
    for (const image of [...page.data.item.images]) page.onMediaError(event(image))
    const sheet = { data: { textOnly: false } }
    page.selectComponent = () => sheet
    page.data.galleryIndex = 1
    page.onOpenPostcard({ currentTarget: { dataset: { postcardDirect: true, momentId: 'a',
      momentRevision: page.data.neighborMomentRevision } } })
    assert.equal(page.data.postcardImageUrl, '')
    assert.equal(page.mediaState.images[1].failedImageSrc, sharedImageURL)
    const retry = page.onRetryPostcardPhoto()
    const request = f.takeURLs(...imageIDs)
    if (mode === 'switched') page.data.galleryIndex = 0
    if (mode === 'text') sheet.data.textOnly = true
    if (mode === 'duplicate') {
      const newer = page.onRetryPostcardPhoto()
      f.takeURLs(...imageIDs).resolve({ [healthy]: 'https://media.test/new.jpg' })
      await newer
    }
    request.resolve({ [healthy]: mode === 'fresh' ? 'https://media.test/new.jpg' : sharedImageURL, [selected]: sharedImageURL })
    await retry
    const expected = ['switched', 'text'].includes(mode) ? '' : ['fresh', 'duplicate'].includes(mode) ? healthy : selected
    assert.equal(page.data.postcardImageUrl, expected, mode)
    assert.equal(page.mediaState.images[1].failed, true, '不把画廊误标为已恢复')
    page.onClosePostcard()
  }
})

function openOriginalSaveAction(page) {
  const event = { currentTarget: { dataset: {
    momentId: page.data.item.id, momentRevision: page.data.neighborMomentRevision,
  } } }
  page.onToggleMore(event)
  assert.equal(page.data.moreOpen, true)
  assert.ok(page.data.item.imgCount > 0, '详情需有可见照片才能显示存原图入口')
  return event
}

for (const allowed of [true, false]) {
  test(allowed ? '首次允许相册权限后提示保存成功，返回不重读详情' : '首次拒绝相册权限后可打开设置，返回不重读详情', async () => {
    const context = mount({ imageIDs: [healthy], resolveOriginal: async () => sharedImageURL })
    const { page, wx, toasts, momentReads } = context
    await openMedia(context, [healthy], { [healthy]: sharedImageURL })
    const event = openOriginalSaveAction(page)
    const hideRevision = page.hideRevision
    const modals = []
    const settings = []
    let save
    Object.assign(wx, {
      showLoading() {}, hideLoading() {},
      downloadFile({ success }) { success({ statusCode: 200, tempFilePath: '/tmp/photo.jpg' }) },
      saveImageToPhotosAlbum(options) { save = options },
      showModal(options) { modals.push(options) },
      openSetting(options) { settings.push(options) },
    })
    const saving = page.onSaveOriginalPhoto(event)
    await flush()
    assert.equal(save?.filePath, '/tmp/photo.jpg')
    page.onHide()
    if (allowed) {
      save.success()
      await saving
      await page.onShow()
      assert.deepEqual(toasts, ['已保存到相册'])
      assert.equal(modals.length, 0)
    } else {
      await page.onShow()
      save.fail({ errMsg: 'saveImageToPhotosAlbum:fail auth deny' })
      await saving
      assert.equal(modals.length, 1)
      assert.equal(modals[0].title, '允许保存到相册')
      assert.equal(modals[0].confirmText, '去设置')
      modals[0].success({ confirm: true })
      assert.equal(settings.length, 1)
      page.onHide()
      settings[0].complete()
      await page.onShow()
      assert.deepEqual(toasts, [])
    }
    assert.equal(page.data.savingPhoto, false)
    assert.equal(page.hideRevision, hideRevision)
    assert.deepEqual(momentReads, ['a'])
    page.onHide()
    assert.equal(page.hideRevision, hideRevision + 1, '普通离页应恢复完整的隐藏处理')
  })
}

test('下载原图途中离页立即取消下载并关闭遮罩，迟到回包不再关闭遮罩', async () => {
  for (const leave of ['onHide', 'onUnload']) {
    const context = mount({ imageIDs: [healthy], resolveOriginal: async () => sharedImageURL })
    const { page, wx, downloads, toasts } = context
    await openMedia(context, [healthy], { [healthy]: sharedImageURL })
    const events = []
    let download
    const task = { abort() { events.push('abort') } }
    Object.assign(wx, {
      showLoading(options) { assert.equal(options.mask, true); events.push('show') },
      hideLoading() { events.push('hide') },
      downloadFile(options) { download = options; return task },
      saveImageToPhotosAlbum() { events.push('save') },
    })
    const saving = page.onSaveOriginalPhoto(openOriginalSaveAction(page))
    await flush()
    assert.equal(download?.timeout, 20000)

    page[leave]()
    assert.deepEqual(events, ['show', 'abort', 'hide'], leave)
    assert.equal(page.savePhotoTask, null, leave)
    assert.equal(page.savePhotoLoading, false, leave)

    if (leave === 'onHide') {
      download.fail({ errMsg: 'downloadFile:fail abort' })
    } else {
      download.success({ statusCode: 200, tempFilePath: '/tmp/late-photo.jpg' })
    }
    await saving
    assert.deepEqual(events, ['show', 'abort', 'hide'], leave)
    assert.deepEqual(downloads, [], leave)
    assert.deepEqual(toasts, [], leave)
  }
})

test('原图签名失败且没有显示链接时，直接下载云文件并保存', async () => {
  const signed = []
  const context = mount({ imageIDs: [healthy, missing], resolveOriginal: async id => {
    signed.push(id)
    throw new Error('签名失败')
  } })
  const { page, wx, downloads, toasts } = context
  await openMedia(context, [healthy, missing], { [healthy]: sharedImageURL })
  const signCount = signed.length
  page.onTapGalleryDot({ currentTarget: { dataset: { index: 1, momentRevision: page.data.neighborMomentRevision } } })
  assert.equal(page.data.galleryIndex, 1)
  assert.equal(page.currentMedia().images[1].src, '')
  const savedFiles = []
  const httpDownloads = []
  Object.assign(wx, {
    showLoading() {}, hideLoading() {},
    downloadFile({ url, fail }) { httpDownloads.push(url); fail(new Error('没有可用链接')) },
    saveImageToPhotosAlbum({ filePath, success }) { savedFiles.push(filePath); success() },
  })
  wx.cloud.downloadFile = async ({ fileID }) => {
    downloads.push(fileID)
    return { tempFilePath: '/tmp/original.jpg' }
  }
  await page.onSaveOriginalPhoto(openOriginalSaveAction(page))
  assert.deepEqual(signed.slice(signCount), [missing])
  assert.deepEqual(httpDownloads, [])
  assert.deepEqual(downloads, [missing])
  assert.deepEqual(savedFiles, ['/tmp/original.jpg'])
  assert.deepEqual(toasts, ['已保存到相册'])
})

test('原生视频报错后在原位重试，连续点按只重签该视频', async () => {
  const context = mount()
  const { page, takeURLs, requests, momentReads } = context
  await openMedia(context)
  const [oldVideo] = page.data.item.videos
  const videoWrap = template.match(/<view class="video-wrap"[^>]*>/)?.[0]
  const retryTag = template.match(/<button wx:if="{{videoFailed}}"[^>]+bindtap="(\w+)"[^>]*>/)
  assert.ok(retryTag, '视频错误需提供原位重试入口')
  assert.match(videoWrap, /wx:key="key"/)
  assert.match(videoTag, /wx:if="{{!videoFailed}}"/)

  const images = structuredClone(page.data.item.images)
  page.onMediaError(event(oldVideo))
  assert.equal(page.data.videoFailed, true)
  const failedRetry = page[retryTag[1]](event(oldVideo))
  const failed = takeURLs(video)
  await page[retryTag[1]](event(oldVideo))
  assert.equal(requests.length, 0)
  failed.reject(new Error('offline'))
  await failedRetry
  assert.equal(page.data.videoFailed, true)
  const retry = page[retryTag[1]](event(oldVideo))
  takeURLs(video).resolve({ [video]: oldVideo.src })
  await retry
  assert.equal(page.data.videoFailed, false)
  assert.notEqual(page.data.item.videos[0].key, oldVideo.key)
  assert.equal(page.data.item.videos[0].src, oldVideo.src)
  page.onMediaError(event(oldVideo))
  assert.equal(page.data.videoFailed, false)
  assert.deepEqual(page.data.item.images, images)
  assert.deepEqual(momentReads, ['a'])
})

test('缺少原生语音能力时直接反馈，不解析或下载语音', async () => {
  const context = mount({ audioSupported: false })
  await openMedia(context)
  await context.page.onTapVoice()
  await context.page.onTapVoice()
  assert.deepEqual(context.voiceResolutions, [])
  assert.deepEqual(context.downloads, [])
  assert.deepEqual(context.invalidated, [])
  assert.equal(context.page.data.item.voiceLoading, false)
  assert.deepEqual(context.toasts, ['当前微信不支持语音播放', '当前微信不支持语音播放'])
})

test('详情语音按钮从原位置续播，原生暂停也保留进度，播放结束后从头播放', async () => {
  const context = mount()
  const { page, audios, voiceResolutions, downloads, toasts } = context
  const voiceControl = template.match(/<button\s[^>]+aria-role="button"[^>]+bindtap="onTapVoice"[^>]*>/)?.[0]
  assert.match(voiceControl, /aria-role="button"/)
  assert.match(voiceControl, /aria-label="{{item.voiceLoading \? '语音加载中，取消加载' : \(item.voicePlaying \? '暂停语音'/)
  await openMedia(context)
  await page.onTapVoice()
  const [audio] = audios
  audio.started()
  assert.equal(page.data.item.voicePlaying, true)

  audio.currentTime = 1.5
  await page.onTapVoice()
  assert.equal(audio.pauseCalls, 1)
  assert.equal(page.data.item.voicePlaying, false)
  assert.equal(page.data.item.voiceLoading, false)
  assert.equal(audio.destroyed, false)
  await page.onTapVoice()
  audio.started()
  assert.equal(page.data.item.voicePlaying, true)

  audio.currentTime = 2
  audio.paused()
  assert.equal(page.data.item.voicePlaying, false)
  await page.onTapVoice()
  audio.started()
  assert.equal(page.data.item.voicePlaying, true)
  assert.equal(audios.length, 1)
  assert.deepEqual(audio.playedFrom, [0, 1.5, 2])
  assert.deepEqual(voiceResolutions, [voice])
  assert.deepEqual(downloads, [])
  assert.deepEqual(toasts, [])

  audio.ended()
  assert.equal(audio.destroyed, true)
  assert.equal(page.data.item.voicePlaying, false)
  assert.equal(page.data.item.voiceLoading, false)
  await page.onTapVoice()
  assert.deepEqual(audios[1].playedFrom, [0])
  audios[1].started()
  audio.paused()
  audio.failed()
  assert.equal(page.data.item.voicePlaying, true)
  assert.deepEqual(downloads, [])
})

test('加载时第二次点按取消，忽略迟到的语音回调', async () => {
  const context = mount()
  const { page, audios, downloads } = context
  await openMedia(context)
  const pending = page.onTapVoice()
  assert.equal(page.data.item.voiceLoading, true)
  await page.onTapVoice()
  await pending
  assert.equal(audios.length, 0)
  assert.equal(page.data.item.voiceLoading, false)

  await page.onTapVoice()
  const [audio] = audios
  await page.onTapVoice()
  assert.equal(audio.destroyed, true)
  audio.started()
  audio.failed()
  assert.equal(page.data.item.voicePlaying, false)
  assert.equal(page.data.item.voiceLoading, false)
  assert.deepEqual(downloads, [])
})

for (const action of ['切后台', '下一条回忆']) {
  test(`${action}时销毁暂停的语音实例，忽略迟到的回调`, async () => {
    const context = mount()
    const { page, audios, takeURLs, downloads } = context
    await openMedia(context)
    await page.onTapVoice()
    const [audio] = audios
    audio.started()
    await page.onTapVoice()
    assert.equal(audio.destroyed, false)
    if (action === '切后台') {
      page.onHide()
    } else {
      const moving = page.onTapNext()
      await flush()
      takeURLs(healthy, video).resolve({})
      await moving
      assert.equal(page.data.item.id, 'b')
    }
    assert.equal(audio.destroyed, true)
    audio.started()
    audio.failed()
    assert.equal(page.data.item.voicePlaying, false)
    assert.equal(page.data.item.voiceLoading, false)
    assert.deepEqual(downloads, [])
  })
}

function voiceWaves(tree) {
  return nodes(tree).filter(node => node.tag === 'wx-voice-wave').map(node => node.attr)
}

function voiceWaveFeedback({ loading, notice, label, elapsed, duration }) {
  return loading ? '语音加载中…' : notice || `${label} · ${elapsed} / ${duration} 秒`
}

function voiceControl(t, page) {
  const [render] = compileTemplates(t, `${detailFile}.wxml`)
  const tree = () => render(page.data)
  const control = () => withClass(tree(), 'voice-play__control')[0]
  return {
    control,
    tap: (node = control()) => dispatch(page, node, 'bindtap'),
    feedback: () => ({ text: voiceWaveFeedback(voiceWaves(tree())[0]), label: control().attr.ariaLabel }),
  }
}

for (const segments of [1, 2]) {
  test(`第354轮 ${segments} 段语音显示原生进度，暂停续播且旧回包无效`, async t => {
    const [render] = compileTemplates(t, `${detailFile}.wxml`)
    const voices = [{ fileID: voice, duration: 36 }, { fileID: 'cloud://voice-second', duration: 48 }].slice(0, segments)
    const secondLink = deferred()
    const { page, comments, adjacent, audios, takeURLs, requests, downloads, voiceResolutions, momentReads, neighborReads } = mount({
      staticMoment: { ...mixedMediaMoment, images: [], livePhotos: [], videos: [], voices },
      resolveVoice: (_id, count) => count === 2 && segments === 2 ? secondLink.promise : voiceURL,
    })
    t.after(() => page.onUnload())
    comments.resolve([])
    adjacent.resolve(neighbors)
    await page.onLoad({ id: 'a' })

    const tree = () => render(page.data)
    const controls = () => withClass(tree(), 'voice-play__control')
    const display = () => voiceWaves(tree()).map(({ playing, loading, label, elapsed, duration }) =>
      [!!playing, !!loading, label, elapsed, duration])
    const tap = (node = controls()[0]) => dispatch(page, node, 'bindtap')
    const budget = () => [voiceResolutions.length, requests.length, downloads.length, momentReads.length, neighborReads.length]
    const idle = display()
    await tap()
    const [audio] = audios
    audio.started()
    const pauseButton = controls()[0]
    const loadedBudget = budget()
    const writes = []
    const setData = page.setData
    page.setData = function (patch, callback) {
      writes.push(Object.keys(patch))
      setData.call(this, patch, callback)
    }
    audio.duration = 39.2
    audio.emitTime(12.4)
    audio.emitTime(12.9)
    const tickWrites = writes.slice()
    const playing = display()
    await tap(pauseButton)
    const paused = display()
    audio.emitTime(14.1)
    const latePause = display()
    audio.currentTime = 12.9
    await tap()
    audio.started()
    const resumed = display()
    const resumeBudget = budget()
    const playedFrom = [...audio.playedFrom]

    let switched, lateSwitch, ended
    if (segments === 2) {
      const loading = tap(controls()[1])
      audio.emitTime(20)
      switched = display()
      const moving = dispatch(page, nodes(openMore(page, render)).find(node => node.attr?.bindtap === 'onTapNext'), 'bindtap')
      await flush()
      takeURLs(healthy, video).resolve({})
      await moving
      secondLink.resolve(voiceURL)
      await loading
      audio.emitTime(21)
      lateSwitch = display()
      assert.equal(audios.length, 1, '旧签链不能创建播放器')
    } else {
      audio.ended()
      audio.emitTime(20)
      ended = display()
    }
    t.diagnostic(JSON.stringify({ idle, playing, paused, latePause, resumed, switched, lateSwitch, ended,
      tickWrites, playedFrom, extraReads: resumeBudget.map((count, i) => count - loadedBudget[i]) }))
    assert.deepEqual(playing, segments === 1
      ? [[true, false, '语音', 12, 39]]
      : [[true, false, '第 1 段语音', 12, 39], [false, false, '第 2 段语音', 0, 48]])
    assert.deepEqual(paused, playing.map(([, ...rest]) => [false, ...rest]))
    assert.deepEqual(latePause, paused)
    assert.deepEqual(resumed, playing)
    assert.deepEqual(tickWrites, [['item.voiceElapsedSeconds', 'item.voiceDuration']])
    assert.deepEqual(resumeBudget, loadedBudget)
    assert.deepEqual(playedFrom, [0, 12.9])
    if (segments === 1) {
      assert.deepEqual(idle, [[false, false, '语音', 0, 36]])
      assert.deepEqual(ended, [[false, false, '语音', 0, 39]])
    } else {
      assert.deepEqual(switched, [[false, false, '第 1 段语音', 0, 36], [false, true, '第 2 段语音', 0, 48]])
      assert.deepEqual(lateSwitch, [[false, false, '语音', 0, 3]])
    }
  })
}

test('第354轮 缺少原生进度订阅时仍可暂停和原位续播', async t => {
  const fixture = mount({ audioTimeUpdates: false })
  const { page, audios, voiceResolutions, downloads } = fixture
  await openMedia(fixture)
  const { tap, feedback } = voiceControl(t, page)
  await tap()
  const [audio] = audios
  audio.started()
  audio.currentTime = 1.5
  await tap()
  assert.equal(feedback().text, '语音 · 1 / 3 秒')
  await tap()
  audio.started()
  assert.equal(feedback().text, '语音 · 1 / 3 秒')
  assert.deepEqual(audio.playedFrom, [0, 1.5])
  assert.deepEqual([voiceResolutions, downloads], [[voice], []])
})

test('第321轮 原生语音按钮按段切换，忽略切段和翻条后的签链及旧音频回调', async t => {
  const [render] = compileTemplates(t, `${detailFile}.wxml`)
  const secondVoice = 'cloud://voice-second'
  const secondURL = 'https://media.test/voice-second.mp3'
  const firstLink = deferred()
  const secondLink = deferred()
  const leavingLink = deferred()
  const { page, comments, adjacent, audios, audioInterruptions, takeURLs, voiceResolutions,
    downloads, invalidated, toasts, pageScrolls } = mount({
    staticMoment: { ...mixedMediaMoment, images: [], livePhotos: [], videos: [],
      voices: [...mixedMediaMoment.voices, { fileID: secondVoice, duration: 8 }] },
    resolveVoice: (fileID, count) => [firstLink.promise, secondLink.promise, voiceURL, leavingLink.promise][count - 1]
      ?? (fileID === secondVoice ? secondURL : voiceURL),
  })
  t.after(() => page.onUnload())
  comments.resolve([])
  adjacent.resolve(neighbors)
  await page.onLoad({ id: 'a' })

  const tree = () => render(page.data)
  const controls = () => withClass(tree(), 'voice-play__control').filter(node => node.attr['data-voice-index'] !== undefined)
  const tap = node => dispatch(page, node, 'bindtap')
  const labels = () => controls().map(node => node.attr.ariaLabel)
  const [first, second] = controls()
  assert.deepEqual(controls().map(node => [node.tag, node.attr['data-voice-index']]), [['wx-button', 0], ['wx-button', 1]])
  assert.deepEqual(voiceWaves(tree()).map(({ label, elapsed, duration, playing }) => [label, elapsed, duration, !!playing]), [
    ['第 1 段语音', 0, 3, false], ['第 2 段语音', 0, 8, false],
  ])
  assert.ok(nodes(tree()).find(node => node.attr?.id === 'detail-voice-player'))
  assert.equal(nodes(tree()).some(node => node.attr?.['data-destination'] === 'voice'), false)
  assert.deepEqual(pageScrolls, [])
  assert.deepEqual(voiceResolutions, [])

  const loadingFirst = tap(first)
  assert.deepEqual(labels(), ['取消加载第 1 段语音，3 秒', '播放第 2 段语音，8 秒'])
  const loadingSecond = tap(controls()[1])
  assert.deepEqual(labels(), ['播放第 1 段语音，3 秒', '取消加载第 2 段语音，8 秒'])
  firstLink.resolve(voiceURL)
  await loadingFirst
  await tap(second)
  assert.equal(audios.length, 0)
  assert.equal(voiceWaves(tree())[1].loading, true)
  secondLink.resolve(secondURL)
  await loadingSecond
  const [secondAudio] = audios
  assert.equal(secondAudio.src, secondURL)
  assert.deepEqual(secondAudio.playedFrom, [0])
  secondAudio.started()
  assert.deepEqual(labels(), ['播放第 1 段语音，3 秒', '暂停第 2 段语音，8 秒'])

  const oldInterruption = [...audioInterruptions][0]
  await tap(controls()[0])
  const [, firstAudio] = audios
  assert.equal(secondAudio.destroyCalls, 1)
  assert.equal(firstAudio.src, voiceURL)
  secondAudio.started()
  secondAudio.paused()
  secondAudio.ended()
  secondAudio.failed()
  secondAudio.emitStop()
  oldInterruption()
  assert.deepEqual(labels(), ['取消加载第 1 段语音，3 秒', '播放第 2 段语音，8 秒'])
  firstAudio.started()
  assert.deepEqual(labels(), ['暂停第 1 段语音，3 秒', '播放第 2 段语音，8 秒'])

  const loadingBeforeLeaving = tap(controls()[1])
  const oldButton = controls()[1]
  const moving = tap(nodes(openMore(page, render)).find(node => node.attr?.bindtap === 'onTapNext'))
  await flush()
  takeURLs(healthy, video).resolve({})
  await moving
  await tap(oldButton)
  assert.equal(page.data.item.id, 'b')
  assert.equal(firstAudio.destroyCalls, 1)
  assert.equal(controls().length, 0)
  const [single] = withClass(tree(), 'voice-play__control')
  assert.equal(withClass(tree(), 'voice-play')[0].attr.id, 'detail-voice-player')
  assert.equal(single.attr.ariaLabel, '播放语音，3 秒')
  await tap(single)
  leavingLink.resolve(secondURL)
  await loadingBeforeLeaving
  firstAudio.started()
  firstAudio.failed()
  firstAudio.emitStop()
  assert.equal(withClass(tree(), 'voice-play__control')[0].attr.ariaLabel, '语音加载中，取消加载')
  assert.deepEqual(audios.map(audio => audio.src), [secondURL, voiceURL, voiceURL])
  assert.deepEqual(voiceResolutions, [voice, secondVoice, voice, secondVoice, voice])
  assert.equal(audioInterruptions.size, 1)
  audios[2].started()
  assert.equal(withClass(tree(), 'voice-play__control')[0].attr.ariaLabel, '暂停语音，3 秒')
  await tap(withClass(tree(), 'voice-play__control')[0])
  assert.equal(audios[2].pauseCalls, 1)
  assert.deepEqual([downloads, invalidated, toasts], [[], [], []])
})

for (const playing of [false, true]) {
  test(`第195轮 原生停止${playing ? '（播放中）' : '（等待播放回执）'}后首击恢复，不接纳旧回调`, async t => {
    const fixture = mount()
    const { page, audios, downloads, voiceResolutions, toasts } = fixture
    await openMedia(fixture)
    const { tap, feedback } = voiceControl(t, page)
    await tap()
    const [old] = audios
    if (playing) old.started()
    old.emitStop()
    await flush()
    const stopped = { ...feedback(), plays: audios.map(audio => [...audio.playedFrom]), destroyed: old.destroyCalls }
    await tap()
    const afterTap = { plays: audios.map(audio => [...audio.playedFrom]), pauses: old.pauseCalls }
    old.started()
    old.failed()
    old.emitStop()
    await flush()
    const beforeNewPlay = feedback()
    audios[1]?.started()
    const observed = { stopped, afterTap, beforeNewPlay, finalLabel: feedback().label, voiceResolutions, downloads, toasts }
    t.diagnostic(JSON.stringify(observed))
    assert.deepEqual(observed, {
      stopped: { text: '播放已停止，点此重播', label: '播放已停止，重播语音，3 秒', plays: [[0]], destroyed: 1 },
      afterTap: { plays: [[0], [0]], pauses: 0 },
      beforeNewPlay: { text: '语音加载中…', label: '语音加载中，取消加载' },
      finalLabel: '暂停语音，3 秒', voiceResolutions: [voice, voice], downloads: [], toasts: [],
    })
  })
}

for (const stage of ['取链', '下载', '播放']) {
  test(`第195轮 系统中断在${stage}时取消，迟到回执不自行播放`, async t => {
    const link = deferred()
    const download = deferred()
    const fixture = mount({
      resolveVoice: (_, count) => stage === '取链' && count === 1 ? link.promise : voiceURL,
      downloadVoice: () => download.promise,
    })
    const { page, audios, audioInterruptions, invalidated, downloads, toasts } = fixture
    await openMedia(fixture)
    const { tap, feedback } = voiceControl(t, page)
    const pending = tap()
    if (stage !== '取链') await pending
    const old = audios[0]
    if (stage === '下载') old.failed()
    if (stage === '播放') old.started()
    const interruption = [...audioInterruptions][0]
    interruption?.()
    link.resolve(voiceURL)
    download.resolve({ tempFilePath: '/tmp/interrupted-voice.mp3' })
    await pending
    await flush()
    if (old) old.started()
    const interrupted = {
      ...feedback(), plays: audios.map(audio => [...audio.playedFrom]), destroyed: audios.map(audio => audio.destroyCalls),
      listeners: audioInterruptions.size,
    }
    await tap()
    const current = audios[1] ?? audios[0]
    interruption?.()
    current?.started()
    const observed = { interrupted, finalLabel: feedback().label, plays: audios.map(audio => [...audio.playedFrom]),
      listeners: audioInterruptions.size, invalidated, downloads, toasts }
    t.diagnostic(JSON.stringify(observed))
    assert.deepEqual(observed, {
      interrupted: { text: '播放已中断，点此重播', label: '播放已中断，重播语音，3 秒',
        plays: stage === '取链' ? [] : [[0]], destroyed: stage === '取链' ? [] : [1], listeners: 0 },
      finalLabel: '暂停语音，3 秒', plays: stage === '取链' ? [[0]] : [[0], [0]], listeners: 1,
      invalidated: stage === '下载' ? [voice] : [], downloads: stage === '下载' ? [voice] : [], toasts: [],
    })
    page.onHide()
    assert.equal(audioInterruptions.size, 0)
  })
}

test('第195轮 本地音频最终失败留在原位，同一个旧重试按钮连点只启动一次', async t => {
  const retried = deferred()
  const fixture = mount({
    resolveVoice: (_, count) => count === 1 ? voiceURL : retried.promise,
  })
  const { page, audios, downloads, voiceResolutions, invalidated, toasts, momentReads, requests } = fixture
  await openMedia(fixture)
  const { control, tap, feedback } = voiceControl(t, page)
  await tap()
  const [stream] = audios
  stream.failed()
  await flush()
  const local = audios[1]
  assert.equal(local.src, '/tmp/voice.mp3')
  local.failed()
  local.failed()
  local.started()
  await flush()
  const failed = feedback()
  const retryButton = control()
  const retry = tap(retryButton)
  await tap(retryButton)
  const whileRetrying = feedback()
  retried.resolve('https://media.test/voice-fresh.mp3')
  await retry
  const recovered = audios[2]
  stream.failed()
  local.emitStop()
  local.failed()
  const beforeConfirmed = feedback()
  recovered?.started()
  const observed = { failed, whileRetrying, beforeConfirmed, finalLabel: feedback().label,
    plays: audios.map(audio => [...audio.playedFrom]), destroyed: audios.map(audio => audio.destroyCalls),
    downloads, voiceResolutions, invalidated, toasts, momentReads, otherMediaRequests: requests.length }
  t.diagnostic(JSON.stringify(observed))
  assert.deepEqual(observed, {
    failed: { text: '语音播放失败，点此重试', label: '语音播放失败，重试播放，3 秒' },
    whileRetrying: { text: '语音加载中…', label: '语音加载中，取消加载' },
    beforeConfirmed: { text: '语音加载中…', label: '语音加载中，取消加载' },
    finalLabel: '暂停语音，3 秒', plays: [[0], [0], [0]], destroyed: [1, 1, 0],
    downloads: [voice], voiceResolutions: [voice, voice], invalidated: [voice],
    toasts: ['语音播放失败，请重试'], momentReads: ['a'], otherMediaRequests: 0,
  })
  assert.equal(recovered.src, 'https://media.test/voice-fresh.mp3')
})

test('第195轮 暂停和续播的原生回执未到，重复派发旧按钮不重复调用', async t => {
  const fixture = mount({ deferAudioPause: true })
  const { page, audios, voiceResolutions, downloads } = fixture
  await openMedia(fixture)
  const { control, tap, feedback } = voiceControl(t, page)
  await tap()
  const [audio] = audios
  audio.started()
  audio.currentTime = 1.5
  const pause = control()
  await tap(pause)
  await tap(pause)
  audio.paused()
  const resume = control()
  await tap(resume)
  await tap(resume)
  const pendingLabel = feedback().label
  audio.started()
  const observed = { pauses: audio.pauseCalls, plays: audio.playedFrom, pendingLabel, finalLabel: feedback().label,
    players: audios.length, voiceResolutions, downloads }
  t.diagnostic(JSON.stringify(observed))
  assert.deepEqual(observed, { pauses: 1, plays: [0, 1.5], pendingLabel: '语音加载中，取消加载',
    finalLabel: '暂停语音，3 秒，已播放 1 秒', players: 1, voiceResolutions: [voice], downloads: [] })
})

test('第195轮 已暂停的流音频迟报错，不擅自下载或恢复播放', async t => {
  const fixture = mount()
  const { page, audios, downloads, invalidated, toasts } = fixture
  await openMedia(fixture)
  const { tap, feedback } = voiceControl(t, page)
  await tap()
  const [audio] = audios
  audio.started()
  await tap()
  audio.failed()
  await flush()
  const observed = { ...feedback(), plays: audios.map(audio => [...audio.playedFrom]),
    pauses: audio.pauseCalls, destroyed: audio.destroyCalls, downloads, invalidated, toasts }
  t.diagnostic(JSON.stringify(observed))
  assert.deepEqual(observed, {
    text: '语音播放失败，点此重试', label: '语音播放失败，重试播放，3 秒', plays: [[0]],
    pauses: 1, destroyed: 1, downloads: [], invalidated: [voice], toasts: ['语音播放失败，请重试'],
  })
})

for (const action of ['主动取消', '隐藏', '切条', '卸载']) {
  test(`第195轮 本地下载在途时${action}，旧回执不播放或改写当前卡`, async t => {
    const download = deferred()
    const fixture = mount({ downloadVoice: () => download.promise })
    const { page, audios, audioInterruptions, takeURLs, toasts } = fixture
    await openMedia(fixture)
    const { control, tap, feedback } = voiceControl(t, page)
    await tap()
    const [audio] = audios
    audio.failed()
    const oldLoading = control()
    const lateInterruption = [...audioInterruptions][0]
    if (action === '主动取消') await tap()
    if (action === '隐藏') page.onHide()
    if (action === '切条') {
      const moving = page.onTapNext()
      await flush()
      takeURLs(healthy, video).resolve({})
      await moving
      assert.equal(page.data.item.id, 'b')
      void tap(oldLoading)
    }
    let unloadWrites = 0
    if (action === '卸载') {
      const setData = page.setData.bind(page)
      page.setData = (...args) => { unloadWrites++; return setData(...args) }
      page.onUnload()
    }
    download.resolve({ tempFilePath: '/tmp/voice-late.mp3' })
    await flush()
    audio.started()
    audio.failed()
    audio.emitStop()
    lateInterruption?.()
    const observed = { label: feedback().label, plays: audios.map(audio => [...audio.playedFrom]),
      destroyed: audio.destroyCalls, listeners: audioInterruptions.size, toasts }
    t.diagnostic(JSON.stringify(observed))
    const label = action === '卸载' ? oldLoading.attr.ariaLabel : '播放语音，3 秒'
    assert.deepEqual(observed, { label, plays: [[0]], destroyed: 1, listeners: 0, toasts: [] })
    assert.equal(unloadWrites, 0, '卸载及迟到的语音回调不能写入页面')
  })
}

test('第195轮 同条同语音返页后保留失败提示，翻条不继承', async t => {
  const fixture = mount()
  const { page, audios, takeURLs, toasts } = fixture
  await openMedia(fixture)
  const { tap, feedback } = voiceControl(t, page)
  await tap()
  audios[0].failed()
  await flush()
  audios[1].failed()
  const failed = feedback()
  page.onHide()
  const showing = page.onShow()
  await flush()
  takeURLs(missing, video).resolve({})
  await showing
  const returned = feedback()
  const moving = page.onTapNext()
  await flush()
  takeURLs(healthy, video).resolve({})
  await moving
  assert.equal(page.data.item.id, 'b')
  const observed = { failed, returned, next: feedback(), plays: audios.map(audio => [...audio.playedFrom]), toasts }
  t.diagnostic(JSON.stringify(observed))
  const failure = { text: '语音播放失败，点此重试', label: '语音播放失败，重试播放，3 秒' }
  assert.deepEqual(observed, { failed: failure, returned: failure, next: { text: '语音 · 0 / 3 秒', label: '播放语音，3 秒' },
    plays: [[0], [0]], toasts: ['语音播放失败，请重试'] })
})

for (const removed of [false, true]) {
  test(`第333轮 返页期间录音${removed ? '被删除' : '被移动'}，旧按钮不会播放错段`, async t => {
    const [render] = compileTemplates(t, `${detailFile}.wxml`)
    const second = { fileID: 'cloud://second-recording', duration: 8 }
    const third = { fileID: 'cloud://third-recording', duration: 12 }
    const moment = { ...mixedMediaMoment, images: [], videos: [], livePhotos: [],
      voices: [...mixedMediaMoment.voices, second, third] }
    const returning = deferred()
    const { page, comments, adjacent, audios, momentReads, voiceResolutions } = mount({
      staticMoment: moment,
      waitForMoment: (_id, count) => count === 2 ? returning.promise : undefined,
      resolveVoice: fileID => `https://media.test/${fileID.split('/').at(-1)}.mp3`,
    })
    t.after(() => page.onUnload())
    comments.resolve([])
    adjacent.resolve(neighbors)
    await page.onLoad({ id: 'a' })
    const controls = () => withClass(render(page.data), 'voice-play__control')
    const waves = () => voiceWaves(render(page.data))
    const tap = node => dispatch(page, node, 'bindtap')
    const failure = /播放失败，点此重试/

    await tap(controls()[1])
    audios[0].failed()
    await flush()
    audios[1].failed()
    assert.match(waves()[1].notice, failure)

    page.onHide()
    const showing = page.onShow()
    await flush()
    const stale = controls()[1]
    await tap(stale)
    assert.deepEqual(voiceResolutions, [second.fileID])
    moment.voices = removed ? [moment.voices[0], third] : [moment.voices[0], third, second]
    returning.resolve()
    await showing

    const notices = waves().flatMap((wave, index) => failure.test(wave.notice) ? [index] : [])
    await tap(stale)
    const staleReads = voiceResolutions.slice(1)
    const stalePlays = audios.length - 2
    await tap(controls()[removed ? 0 : 2])
    const expectedFile = removed ? voice : second.fileID
    const observed = { notices, staleReads, stalePlays, lastRead: voiceResolutions.at(-1), detailReads: momentReads }
    t.diagnostic(JSON.stringify(observed))
    assert.deepEqual(observed, { notices: removed ? [] : [2], staleReads: [], stalePlays: 0,
      lastRead: expectedFile, detailReads: ['a', 'a'] })
    assert.equal(audios.at(-1).src, `https://media.test/${expectedFile.split('/').at(-1)}.mp3`)
  })
}

test('媒体失败、局部恢复、重复重试与过时事件', verify)
test('延迟互动回包保留正在播放的语音和已恢复的视频', verifyPlayingDuringInteractionLoad)

test('#62 签名挂起时正文、评论、点赞和邻条照常显示，翻页后忽略旧签名', async () => {
  const { page, comments, adjacent, takeURLs } = mount()
  const opening = page.onLoad({ id: 'a' })
  await flush()
  const signA = takeURLs(healthy, broken, missing, video)
  assert.equal(page.data.item.content, '正文 a')
  assert.equal(page.data.loading, false)
  assert.equal(page.data.mediaLoading, true)
  assert.match(template, /wx:elif="{{mediaLoading}}"/)
  comments.resolve([{ id: 'visible', content: '评论已到', authorRole: 'A', createdAt: 1 }])
  adjacent.resolve(neighbors)
  await flush()
  assert.equal(page.data.comments[0].content, '评论已到')
  assert.equal(page.data.liked, true)
  assert.equal(page.data.likeCount, 1)
  assert.equal(page.data.nextId, 'b')
  assert.equal(page.data.mediaLoading, true)

  const moving = page.goNeighbor('next')
  await flush()
  takeURLs(healthy, video).resolve({})
  await moving
  const latest = structuredClone(page.data.item)
  signA.resolve({ [missing]: 'https://media.test/late.jpg' })
  await opening
  assert.equal(page.data.item.id, 'b')
  assert.deepEqual(page.data.item, latest)
})

test('#63 实况坏封面向详情报告，局部重签支持相同 URL 并忽略旧事件', async t => {
  const { page, comments, adjacent, takeURLs, invalidated } = mount({ live: true })
  comments.resolve([])
  adjacent.resolve(neighbors)
  const opening = page.onLoad({ id: 'a' })
  await flush()
  const url = 'https://media.test/live.jpg'
  takeURLs(healthy, broken, missing, video, liveCover).resolve({ [missing]: '/ok.jpg', [liveCover]: url })
  await opening
  const old = page.data.item.livePhotos[0].cover
  const liveTags = template.match(/<live-photo\s[^>]+>/g)
  const liveTag = liveTags.find(tag => tag.includes('cover-key="{{item.livePhotos[slot.liveIndex].cover.key}}"'))
  const single = liveTags.find(tag => tag.includes('cover-key="{{item.cover.key}}"'))
  assert.ok(liveTag && single)
  const error = liveTag.match(/bind:covererror="(\w+)"/)[1]
  const retry = liveTag.match(/bind:coverretry="(\w+)"/)[1]
  assert.ok(single.includes(`bind:covererror="${error}"`) && single.includes(`bind:coverretry="${retry}"`))

  const componentPath = path.join(__dirname, '../miniprogram/pages/moment-detail/components/live-photo/live-photo.ts')
  const componentSource = ts.transpileModule(fs.readFileSync(componentPath, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText
  let definition, retrying
  vm.runInNewContext(componentSource, { exports: {}, require: () => ({}), Component: value => { definition = value } })
  const component = {
    ...definition.methods,
    data: { ...definition.data, cover: old.src },
    properties: { cover: old.src, coverKey: old.key },
    setData(patch) { Object.assign(this.data, patch) },
    triggerEvent(name, detail) {
      if (name === 'covererror') page[error]({ detail })
      else if (name === 'coverretry') retrying = page[retry]({ detail })
      else assert.fail(name)
    },
  }
  definition.lifetimes.created.call(component)
  const oldEvent = { currentTarget: { dataset: { coverAttempt: component.data.coverAttempt } } }
  component.onCoverError(oldEvent)
  assert.equal(component.data.coverFailed, true)
  assert.deepEqual(invalidated, [liveCover])
  assert.ok(page.data.mediaError)
  const [renderComponent] = compileTemplates(t, 'pages/moment-detail/components/live-photo/live-photo.wxml')
  const retryNode = () => withClass(renderComponent(component.data), 'live-photo__retry')[0]
  dispatch(component, retryNode(), 'catchtap')
  component.data.playing = true
  assert.equal(retryNode(), undefined)
  assert.equal(component.data.coverFailed, true)
  takeURLs(liveCover).resolve({ [liveCover]: url })
  await retrying
  const refreshed = page.data.item.livePhotos[0].cover
  assert.equal(refreshed.src, old.src)
  assert.notEqual(refreshed.key, old.key)
  component.properties.coverKey = refreshed.key
  definition.properties.coverKey.observer.call(component, refreshed.key, old.key)
  component.onCoverError(oldEvent)
  page[error]({ detail: old })
  assert.equal(component.data.coverFailed, false)
  assert.equal(component.data.playing, true)
  assert.equal(page.data.mediaError, '')
  assert.deepEqual(invalidated, [liveCover])
})

test('#66 预览排除已坏图片，点击坏图只重试对应文件', async () => {
  const { page, comments, adjacent, takeURLs, previews } = mount()
  comments.resolve([])
  adjacent.resolve(neighbors)
  const opening = page.onLoad({ id: 'a' })
  await flush()
  takeURLs(healthy, broken, missing, video).resolve({})
  await opening
  const [good, bad] = page.data.item.images
  page.onImgLoad(event(good))
  page.onMediaError(event(bad))
  await page.onTapImage(event(good))
  assert.deepEqual(Array.from(previews[0].urls), [good.src])
  const retrying = page.onTapImage(event(bad))
  assert.equal(previews.length, 1)
  takeURLs(broken).resolve({ [broken]: '/recovered.jpg' })
  await retrying
  await page.onTapImage(event(bad))
  assert.equal(previews.length, 1, 'a stale tap must not preview the new image')
  const recovered = page.data.item.images[1]
  assert.equal(page.data.loadedImgs[recovered.key], undefined)
  await page.onTapImage(event(good))
  assert.deepEqual(Array.from(previews[1].urls), [good.src, '/recovered.jpg'])
  page.onImgLoad(event(recovered))
  await page.onTapImage(event(recovered))
  assert.equal(previews[2].current, '/recovered.jpg')
  assert.deepEqual(Array.from(previews[2].urls), [good.src, '/recovered.jpg'])
})

test('#69 已签链的懒加载好图可滑看，排除已报错和未签出的图片', async t => {
  const received = []
  const server = createServer((req, res) => {
    received.push(req.url)
    if (req.url === '/bad.png') {
      res.writeHead(404).end()
    } else {
      res.writeHead(200, { 'Content-Type': 'image/png' }).end(png)
    }
  })
  t.after(() => new Promise((resolve, reject) => server.close(err => err ? reject(err) : resolve())))
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const origin = `http://127.0.0.1:${server.address().port}`
  const leftURL = `${origin}/left.png`
  const goodURL = `${origin}/good.png`
  const pendingURL = `${origin}/lazy.png`
  const badURL = `${origin}/bad.png`
  const leftID = 'cloud://left'
  const lazyID = 'cloud://lazy'
  const { page, comments, adjacent, takeURLs, previews, requests, invalidated } = mount({
    imageIDs: [leftID, healthy, broken, missing, lazyID],
  })
  assert.match(imageTag, /\blazy-load\b/)
  assert.match(template, /data-key="{{image.key}}" data-src="{{image.src}}"[^>]* bindtap="onTapImage"/)
  comments.resolve([])
  adjacent.resolve(neighbors)
  const opening = page.onLoad({ id: 'a' })
  await flush()
  takeURLs(leftID, healthy, broken, missing, lazyID, video).resolve({
    [leftID]: leftURL, [healthy]: goodURL, [broken]: badURL, [lazyID]: pendingURL,
  })
  await opening
  assert.deepEqual(Array.from(page.data.item.images, image => image.src), [leftURL, goodURL, badURL, pendingURL])
  const [, good, bad, pending] = page.data.item.images
  const goodResponse = await fetch(good.src)
  assert.equal(goodResponse.status, 200)
  assert.deepEqual(Buffer.from(await goodResponse.arrayBuffer()), png)
  page.onImgLoad(event(good))
  const badResponse = await fetch(bad.src)
  assert.equal(badResponse.status, 404)
  await badResponse.arrayBuffer()
  page.onMediaError(event(bad))
  assert.equal(page.data.item.images[2].failed, true)
  assert.deepEqual(invalidated, [broken])
  assert.equal(page.data.loadedImgs[pending.key], undefined)

  const tap = page.onTapImage(event(good))
  assert.equal(previews.length, 1, '预览同步发起')
  assert.equal(requests.length, 0, '预览无需重新签链')
  assert.deepEqual(received, ['/good.png', '/bad.png'], '打开时两侧懒加载图片均未请求')
  const { current, urls } = previews[0]
  assert.equal(current, goodURL)
  assert.deepEqual(Array.from(urls), [leftURL, goodURL, pendingURL])
  const index = urls.indexOf(current)
  for (const src of [urls[index - 1], urls[index + 1]]) {
    const response = await fetch(src)
    assert.equal(response.status, 200)
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), png)
  }
  assert.deepEqual(received, ['/good.png', '/bad.png', '/left.png', '/lazy.png'])
  assert.equal(page.data.loadedImgs[pending.key], undefined)
  await tap
  await page.onTapImage(event(pending))
  assert.equal(previews.length, 1, '尚未加载的缩略图不会直接起播')

  page.onImgLoad(event(pending))
  await page.onTapImage(event(pending))
  assert.equal(previews[1].current, pendingURL)
  assert.deepEqual(Array.from(previews[1].urls), Array.from(urls))
})

test('坏图原位显示重试，等待期间好图可预览且正文可读', async () => {
  const { page, comments, adjacent, takeURLs, previews, requests, momentReads } = mount()
  comments.resolve([])
  adjacent.resolve(neighbors)
  const opening = page.onLoad({ id: 'a' })
  await flush()
  takeURLs(healthy, broken, missing, video).resolve({ [broken]: 'https://media.test/bad.jpg' })
  await opening
  const [good, bad] = page.data.item.images
  page.onImgLoad(event(good))
  page.onMediaError(event(bad))

  assert.equal(page.data.item.images[1].failed, true)
  assert.match(template, /<button wx:if="{{image.failed}}"[^>]*data-key="{{image.key}}"[^>]*data-src="{{image.src}}"[^>]*catchtap="onTapImage"[^>]*>图片未能加载，点此重试/)
  assert.match(imageTag, /<image\s+wx:else\b/)
  const retry = page.onTapImage(event(bad))
  const retryURLs = takeURLs(broken)
  await page.onTapImage(event(bad))
  assert.equal(requests.length, 0)
  assert.equal(page.data.item.images[1].failed, true)
  assert.equal(page.data.loading, false)
  assert.equal(page.data.item.content, '正文 a')
  assert.deepEqual(momentReads, ['a'])
  await page.onTapImage(event(good))
  assert.deepEqual(Array.from(previews[0].urls), [good.src])

  retryURLs.resolve({})
  await retry
  assert.equal(page.data.item.images[1].failed, true)
  const recovering = page.onTapImage(event(bad))
  takeURLs(broken).resolve({ [broken]: bad.src })
  await recovering
  const recovered = page.data.item.images[1]
  assert.equal(recovered.failed, false)
  assert.notEqual(recovered.key, bad.key)
  page.onMediaError(event(bad))
  assert.equal(page.data.item.images[1].failed, false)
  await page.onTapImage(event(good))
  assert.deepEqual(Array.from(previews[1].urls), [good.src])
  page.onImgLoad(event(recovered))
  await page.onTapImage(event(recovered))
  assert.deepEqual(Array.from(previews[2].urls), [good.src, recovered.src])
})

for (const flow of ['预览', '转发', '朋友圈分享']) {
  test(`有坏图时验证${flow}入口及原位重试坏图`, async () => {
    const { page, adjacent, comments, momentReads, previews, requests, takeURLs, toasts } = mount({
      imageIDs: [healthy, broken],
    })
    const opening = page.onLoad({ id: 'a' })
    await flush()
    takeURLs(healthy, broken, video).resolve({ [broken]: 'https://media.test/bad.jpg' })
    comments.resolve([])
    adjacent.resolve(neighbors)
    await opening
    const [good, bad] = page.data.item.images
    page.onImgLoad(event(good))
    page.onMediaError(event(bad))
    if (flow === '预览') await page.onTapImage(event(good))
    if (flow === '转发') page.onShareAppMessage({ from: 'menu' })
    if (flow === '朋友圈分享') assert.equal(page.onShareTimeline, undefined)

    const commentInputRevision = page.data.commentInputRevision
    page.onHide()
    const returning = page.onShow()
    await flush()
    assert.deepEqual(momentReads, flow === '预览' ? ['a'] : ['a', 'a'])
    if (flow === '预览') assert.equal(page.data.commentInputRevision, commentInputRevision)
    assert.equal(requests.length, 0, '返回阶段的媒体解析批次')
    await returning
    assert.equal(page.data.item.content, '正文 a')
    assert.equal(page.data.item.images[0].key, good.key)
    assert.equal(page.data.loadedImgs[good.key], true)
    assert.equal(page.data.item.images[1].key, bad.key)
    assert.equal(page.data.item.images[1].failed, true)
    previews[0]?.fail({ errMsg: 'previewImage:fail' })
    assert.deepEqual(toasts, [])

    const retrying = page.onTapImage(event(bad))
    takeURLs(broken).resolve({ [broken]: 'https://media.test/recovered.jpg' })
    await retrying
    assert.deepEqual(momentReads, flow === '预览' ? ['a'] : ['a', 'a'])
    assert.equal(page.data.loadedImgs[good.key], true)
    assert.equal(page.data.item.images[1].failed, false)
    assert.equal(requests.length, 0)
  })
}

for (const [entry, route] of [
  ['普通列表', {}],
  ['同地点子详情', { fromPlace: '1' }],
  ['那年今日', { fromOnThisDay: '1' }],
]) {
  test(`从${entry}进入详情后返回前台，已加载图片可在视频重新签链期间预览`, async () => {
    const { page, adjacent, comments, momentReads, previews, requests, takeURLs } = mount({ imageIDs: [healthy] })
    const tapImage = photoTapBinding
    const loadImage = imageTag.match(/bindload="(\w+)"/)[1]
    const videoError = videoTag.match(/binderror="(\w+)"/)[1]
    comments.resolve([])
    adjacent.resolve(neighbors)
    const opening = page.onLoad({ id: 'a', ...route })
    await flush()
    takeURLs(healthy, video).resolve({})
    await opening
    const [image] = page.data.item.images
    page[loadImage](event(image))
    page[videoError](event(page.data.item.videos[0]))

    page.onHide()
    const returning = page.onShow()
    await flush()
    assert.deepEqual(page.data.item.images[0], image, '视频签链挂起时保留同一图片节点')
    assert.equal(page.data.loadedImgs[image.key], true)
    void page[tapImage](event(page.data.item.images[0]))
    assert.equal(previews.length, 1, '点击后同步打开预览')
    assert.equal(previews[0].current, image.src)
    assert.deepEqual(Array.from(previews[0].urls), [image.src])
    assert.equal(requests.length, 1)
    takeURLs(video).resolve({ [video]: 'https://media.test/recovered.mp4' })
    await returning
    assert.deepEqual(page.data.item.images[0], image)
    assert.equal(page.data.loadedImgs[image.key], true)
    assert.equal(page.data.item.videos[0].src, 'https://media.test/recovered.mp4')
    assert.deepEqual(momentReads, ['a', 'a'])
    assert.equal(requests.length, 0)
  })
}

test('返回时图片清单已变更，丢弃旧清单的在途重试', async () => {
  const imageIDs = [healthy, broken]
  const { page, adjacent, comments, takeURLs } = mount({ imageIDs })
  const opening = page.onLoad({ id: 'a' })
  await flush()
  takeURLs(healthy, broken, video).resolve({ [broken]: 'https://media.test/bad.jpg' })
  comments.resolve([])
  adjacent.resolve(neighbors)
  await opening
  const [good, bad] = page.data.item.images
  page.onImgLoad(event(good))
  page.onMediaError(event(bad))
  const retrying = page.onTapImage(event(bad))
  const oldRequest = takeURLs(broken)

  page.onHide()
  imageIDs[1] = missing
  const returning = page.onShow()
  await flush()
  takeURLs(missing, video).resolve({ [missing]: 'https://media.test/replacement.jpg' })
  await returning
  oldRequest.resolve({ [broken]: 'https://media.test/stale.jpg' })
  await retrying
  assert.deepEqual(Array.from(page.data.item.images, image => image.src), [good.src, 'https://media.test/replacement.jpg'])
})

test('云图预览失败后手动重签，连点只开一次，失败可继续重试且屏内图片保留', async () => {
  const fixture = mount({ holdPreview: true })
  const { page, invalidated, previews, takeURLs, requests, toasts } = fixture
  await openMedia(fixture)
  const [cloud] = page.data.item.images
  page.onImgLoad(event(cloud))
  const snapshot = structuredClone(page.data)
  const tap = () => page.onTapImage(event(cloud))
  const fail = index => previews[index].fail({ errMsg: 'previewImage:fail' })
  await tap()
  await tap()
  assert.equal(previews.length, 1)
  fail(0)
  assert.deepEqual(toasts, ['图片预览失败，请重试'])
  assert.deepEqual(invalidated, [])
  assert.equal(requests.length, 0)

  const firstRetry = tap()
  await tap()
  assert.equal(requests.length, 1)
  assert.equal(previews.length, 1)
  assert.deepEqual(invalidated, [healthy])
  assert.deepEqual(structuredClone(page.data), {
    ...snapshot, item: { ...snapshot.item, availableImageCount: snapshot.item.availableImageCount - 1 },
  })
  takeURLs(healthy).reject(new Error('sign failed'))
  await firstRetry
  assert.equal(toasts.length, 2)
  assert.equal(previews.length, 1)

  const secondRetry = tap()
  const freshURL = 'https://media.test/fresh.jpg'
  takeURLs(healthy).resolve({ [healthy]: freshURL })
  await secondRetry
  assert.equal(previews[1].current, freshURL)
  assert.deepEqual(Array.from(previews[1].urls), [freshURL, sharedImageURL])
  fail(0)
  assert.equal(toasts.length, 2)
  fail(1)
  assert.equal(toasts.length, 3)

  const thirdRetry = tap()
  const newerURL = 'https://media.test/newer.jpg'
  takeURLs(healthy).resolve({ [healthy]: newerURL })
  await thirdRetry
  previews[2].success()
  await tap()
  assert.equal(previews[3].current, newerURL)
  assert.deepEqual(invalidated, [healthy, healthy])
  assert.equal(requests.length, 0)
  assert.deepEqual(structuredClone(page.data), snapshot)
})

async function openRound165Preview(t, directImage) {
  const [render] = compileTemplates(t, `${detailFile}.wxml`)
  const imageIDs = directImage ? [directImage, healthy, broken, missing] : undefined
  const f = mount({ imageIDs, holdPreview: true })
  if (directImage) f.cache.set(directImage, directImage)
  await openMedia(f, imageIDs)
  const activate = (binding, handler) => dispatch(f.page,
    nodes(render(f.page.data)).find(node => node.attr?.[binding] === handler), binding)
  const loadPhoto = () => activate('bindload', 'onImgLoad')
  loadPhoto()
  return { ...f, loadPhoto, tapPhoto: () => activate('bindtap', 'onTapImage'), next: () => {
    openMore(f.page, render)
    return activate('bindtap', 'onTapNext')
  } }
}

for (const reportFailure of [false, true]) {
  test(`第165轮 云图预览失败后可重试 · ${reportFailure ? 'fail 后 complete' : '仅 complete'}`, async t => {
    const f = await openRound165Preview(t)
    const snapshot = structuredClone(f.page.data)
    const failure = { errMsg: 'previewImage:fail unavailable' }
    await f.tapPhoto()
    await f.tapPhoto()
    assert.equal(f.previews.length, 1)
    const first = f.previews[0]
    if (reportFailure) first.fail(failure)
    first.complete?.(failure)
    const retry = f.tapPhoto()
    const signaturesOnRetry = f.requests.length
    first.fail(failure)
    first.complete?.(failure)
    first.success()
    const repeated = f.tapPhoto()
    const signatures = f.requests.map(({ ids }) => Array.from(ids))
    const recovered = 'https://media.test/round165-fresh.jpg'
    for (const request of f.requests.splice(0)) request.resolve({ [healthy]: recovered })
    await Promise.all([retry, repeated])
    const observed = { signaturesOnRetry, signatures, previews: f.previews.length, invalidated: f.invalidated, toasts: f.toasts }
    t.diagnostic(JSON.stringify(observed))
    assert.deepEqual(observed, {
      signaturesOnRetry: 1, signatures: [[healthy]], previews: 2, invalidated: [healthy], toasts: ['图片预览失败，请重试'],
    })
    assert.equal(f.previews[1].current, recovered)
    assert.deepEqual(structuredClone(f.page.data), snapshot)
  })
}

for (const reportSuccess of [true, false]) {
  test(`第165轮 原图预览成功后释放本次锁 · ${reportSuccess ? 'success 后 complete' : '仅 complete'}`, async t => {
    const f = await openRound165Preview(t)
    const success = { errMsg: 'previewImage:ok' }
    const failure = { errMsg: 'previewImage:fail late' }
    await f.tapPhoto()
    const first = f.previews[0]
    if (reportSuccess) first.success()
    first.complete?.(success)
    await f.tapPhoto()
    assert.equal(f.previews.length, 2, '成功回执后可以再次打开')
    first.fail(failure)
    first.complete?.(failure)
    first.success()
    const repeated = f.tapPhoto()
    assert.deepEqual(f.requests, [])
    await repeated
    assert.equal(f.previews.length, 2)
    assert.deepEqual(f.toasts, [])
    assert.deepEqual(f.invalidated, [])
  })
}

test('第165轮 非云原图预览仅收到失败 complete 后可重试，签名保持为零', async t => {
  const direct = 'https://media.test/round165-direct.jpg'
  const f = await openRound165Preview(t, direct)
  const failure = { errMsg: 'previewImage:fail unavailable' }
  await f.tapPhoto()
  const first = f.previews[0]
  assert.equal(first.current, direct)
  first.complete?.(failure)
  await f.tapPhoto()
  assert.equal(f.previews.length, 2, '失败 complete 后可立即重开原链接')
  first.fail(failure)
  first.complete?.(failure)
  await f.tapPhoto()
  assert.deepEqual(f.previews.map(({ current }) => current), [direct, direct])
  assert.deepEqual(f.toasts, ['图片预览失败，请重试'])
  assert.deepEqual(f.requests, [])
  assert.deepEqual(f.invalidated, [])
})

test('第165轮 翻条后同文件原图的旧回执不能释放预览或触发重签', async t => {
  const f = await openRound165Preview(t)
  await f.tapPhoto()
  const first = f.previews[0]
  const moving = f.next()
  await flush()
  f.takeURLs(healthy, video).resolve({})
  await moving
  assert.equal(f.page.data.item.id, 'b')
  f.loadPhoto()
  await f.tapPhoto()
  const current = f.previews[1]
  assert.equal(current.current, first.current)
  const failure = { errMsg: 'previewImage:fail late' }
  first.complete?.(failure)
  first.fail(failure)
  first.success()
  const repeated = f.tapPhoto()
  assert.deepEqual(f.requests, [])
  await repeated
  assert.equal(f.previews.length, 2)
  current.success()
  current.complete?.({ errMsg: 'previewImage:ok' })
  await f.tapPhoto()
  assert.equal(f.previews[2].current, current.current)
  assert.deepEqual(f.toasts, [])
  assert.deepEqual(f.requests, [])
  assert.deepEqual(f.invalidated, [])
})

test('详情原图滑看排除刚失败的地址，点原图重签成功后恢复', async t => {
  const [renderDetail] = compileTemplates(t, `${detailFile}.wxml`)
  const { page, adjacent, comments, invalidated, previews, requests, takeURLs, toasts } = mount({
    holdPreview: true, imageIDs: [healthy, broken],
  })
  const a = 'https://media.test/a.jpg'
  const b = 'https://media.test/b.jpg'
  const retryURL = 'https://media.test/b-retry.jpg'
  const freshURL = 'https://media.test/b-fresh.jpg'
  comments.resolve([])
  adjacent.resolve(neighbors)
  const opening = page.onLoad({ id: 'a' })
  await flush()
  takeURLs(healthy, broken, video).resolve({ [healthy]: a, [broken]: b })
  await opening

  const detail = () => renderDetail(page.data)
  const thumbnails = () => nodes(detail()).filter(node => node.tag === 'wx-image' && node.attr.bindload)
  const tapTarget = src => withClass(detail(), 'widescreen').find(node => node.attr['data-src'] === src)
  const tap = src => dispatch(page, tapTarget(src), 'bindtap')
  const nativePreview = () => {
    const { current, urls } = previews.at(-1)
    return { current, urls: Array.from(urls) }
  }
  const fail = () => previews.at(-1).fail({ errMsg: 'previewImage:fail' })
  await tap(b)
  assert.deepEqual(nativePreview(), { current: b, urls: [a, b] })
  previews.pop().success()
  dispatch(page, thumbnails()[0], 'bindload')
  await tap(a)
  assert.deepEqual(nativePreview(), { current: a, urls: [a, b] }, '已签链的懒加载 B 仍可滑看')
  previews.at(-1).success()
  dispatch(page, thumbnails()[1], 'bindload')
  const thumbnailState = () => Array.from(thumbnails(), node => [node.attr['data-key'], node.attr.src, node.attr.class])
  const loaded = thumbnailState()
  assert.deepEqual(loaded.map(([, src, cls]) => [src, cls]), [[a, 'is-loaded'], [b, 'is-loaded']])

  await tap(b)
  assert.deepEqual(nativePreview(), { current: b, urls: [a, b] })
  await tap(a)
  assert.equal(previews.length, 2, '原生预览回调前的连点只打开一次')
  fail()
  await tap(a)
  assert.deepEqual(nativePreview(), { current: a, urls: [a] }, '滑看列表必须排除刚失败的 B')
  assert.equal(requests.length, 0)
  assert.deepEqual(invalidated, [])
  previews.at(-1).success()

  const retry = tap(b)
  await tap(b)
  assert.equal(requests.length, 1, '重签期间连点同一张只签一次')
  assert.equal(previews.length, 3)
  takeURLs(broken).resolve({ [broken]: retryURL })
  await retry
  assert.deepEqual(nativePreview(), { current: retryURL, urls: [a, retryURL] })
  fail()
  await tap(a)
  assert.deepEqual(nativePreview(), { current: a, urls: [a] }, '也排除失败的重签地址')
  previews.at(-1).success()

  const recover = tap(b)
  takeURLs(broken).resolve({ [broken]: freshURL })
  await recover
  assert.deepEqual(nativePreview(), { current: freshURL, urls: [a, freshURL] })
  previews.at(-1).success()
  await tap(a)
  assert.deepEqual(nativePreview(), { current: a, urls: [a, freshURL] })
  assert.deepEqual(thumbnailState(), loaded)
  assert.deepEqual(invalidated, [broken, broken])
  assert.equal(requests.length, 0)
  const oldPreview = previews.at(-1)
  const oldTap = tapTarget(a)
  openMore(page, renderDetail)
  const next = withClass(detail(), 'nav-bar__btn').find(node => node.attr.bindtap === 'onTapNext')
  const moving = dispatch(page, next, 'bindtap')
  await flush()
  const nextURL = 'https://media.test/next.jpg'
  takeURLs(healthy, video).resolve({ [healthy]: nextURL })
  await moving
  assert.equal(page.data.item.id, 'b')
  dispatch(page, thumbnails()[0], 'bindload')
  await tap(nextURL)
  assert.deepEqual(nativePreview(), { current: nextURL, urls: [nextURL] })
  oldPreview.fail({ errMsg: 'previewImage:fail (late)' })
  const previewCount = previews.length
  await dispatch(page, oldTap, 'bindtap')
  await tap(nextURL)
  assert.equal(previews.length, previewCount, '旧节点与旧回调不能影响新页面的预览')
  previews.at(-1).success()
  assert.equal(requests.length, 0)
  assert.deepEqual(toasts, ['图片预览失败，请重试', '图片预览失败，请重试'])
})

test('第170轮 首页原图预览失败后，从详情仍可选其他照片及重试原图', async t => {
  const [render] = compileTemplates(t, `${detailFile}.wxml`)
  const channel = new EventEmitter()
  const { page, previews, takeURLs, comments, adjacent, requests, toasts } = mount({
    holdPreview: true, openerChannel: channel, imageIDs: [healthy, broken, missing],
  })
  const first = 'https://media.test/01-original.jpg'
  const selected = 'https://media.test/02-original.jpg'
  const fresh = 'https://media.test/02-fresh.jpg'
  comments.resolve([])
  adjacent.resolve(neighbors)
  const opening = page.onLoad({ id: 'a', fromHomePhoto: '1' })
  channel.emit('homePhotoAlbum', 'a', broken, () => true)
  await flush()
  takeURLs(healthy, broken, missing, video).resolve({ [healthy]: first, [broken]: selected })
  await opening
  assert.equal(previews[0]?.current, selected)
  assert.deepEqual(Array.from(previews[0].urls), [first, selected], '只滑看可用照片，不含未签出原图或视频')
  assert.deepEqual(Object.keys(page.data.loadedImgs), [], '首页交接不阻塞在详情懒加载上')
  previews[0].complete({ errMsg: 'previewImage:fail' })
  assert.equal(page.data.item.availableImageCount, 1)

  const tile = src => withClass(render(page.data), 'widescreen').find(node => node.attr['data-src'] === src)
  const load = src => dispatch(page, nodes(tile(src)).find(node => node.attr?.bindload === 'onImgLoad'), 'bindload')
  load(first)
  await dispatch(page, tile(first), 'bindtap')
  assert.equal(previews[1]?.current, first)
  assert.deepEqual(Array.from(previews[1].urls), [first])
  previews[0].fail({ errMsg: 'previewImage:fail late' })
  load(selected)
  await dispatch(page, tile(selected), 'bindtap')
  assert.equal(requests.length, 0, '旧回执不能解除第二次预览的锁')
  previews[1].success()
  const retrying = dispatch(page, tile(selected), 'bindtap')
  takeURLs(broken).resolve({ [broken]: fresh })
  await retrying
  assert.equal(previews[2]?.current, fresh)
  assert.deepEqual(Array.from(previews[2].urls), [first, fresh])
  assert.equal(page.data.item.availableImageCount, 2)
  assert.deepEqual(toasts, ['图片预览失败，请重试'])
  page.onUnload()
})

test('长正文前只有一个照片组，默认界面没有图文互跳或编号排', async t => {
  const [render] = compileTemplates(t, `${detailFile}.wxml`)
  const urls = ['https://media.test/one.gif', 'https://media.test/two.jpg', 'https://media.test/three.jpg']
  const content = '合成长正文\n'.repeat(45).trim()
  const { page, adjacent, comments, previews, takeURLs } = mount({
    staticMoment: { ...mixedMediaMoment, content, images: urls, videos: [], livePhotos: [], voices: [] },
  })
  t.after(() => page.onUnload())
  comments.resolve([])
  adjacent.resolve(neighbors)
  const opening = page.onLoad({ id: 'a' })
  await flush()
  takeURLs(...urls).resolve(Object.fromEntries(urls.map(url => [url, url])))
  await opening
  const tree = render(page.data)
  const all = nodes(tree)
  const [gallery] = withClass(tree, 'gallery')
  assert.equal(withClass(tree, 'gallery').length, 1)
  assert.equal(textContent(withClass(tree, 'caption')[0]), content)
  assert.ok(all.indexOf(gallery) < all.indexOf(withClass(tree, 'caption')[0]))
  assert.equal(all.some(node => node.attr?.bindtap === 'onJumpBetweenCaptionAndPhotos'), false)
  assert.equal(withClass(tree, 'gallery__photo-choice').length, 0)
  assert.equal(withClass(tree, 'gallery__photo-number').length, 0)
  const tiles = withClass(gallery, 'widescreen')
  assert.deepEqual(tiles.map(node => node.attr['data-photo-position']), [1, 2, 3])
  assert.equal(withClass(tiles[0], 'gallery__gif').length, 0)
  assert.equal(withClass(gallery, 'gallery__gif').length, 1)
  assert.ok(nodes(gallery).some(node => node.tag === 'wx-image' && node.attr?.mode === 'aspectFit'))
  await dispatch(page, tiles[2], 'bindtap')
  assert.equal(previews[0].current, urls[2])
  assert.deepEqual(Array.from(previews[0].urls), urls)
})

test('第473批 相邻读取期间旧图片重试不签链，返回原条可恢复', async t => {
  const [render] = compileTemplates(t, `${detailFile}.wxml`)
  const incoming = deferred()
  const { page, comments, adjacent, requests, takeURLs } = mount({ imageIDs: [healthy],
    async waitForMoment(id) { if (id !== 'a') await incoming.promise },
    staticMoment: { id: 'a', content: '合成图文', images: [healthy], authorRole: 'B',
      momentDate: '2026-01-02', createdAt: Date.UTC(2026, 0, 2) },
  })
  t.after(() => page.onUnload())
  comments.resolve([])
  adjacent.resolve(neighbors)
  const opening = page.onLoad({ id: 'a' })
  await flush()
  for (const request of requests.splice(0)) request.resolve({ [healthy]: sharedImageURL })
  await opening
  const action = (attribute, value) => nodes(render(page.data)).find(node => node.attr?.[attribute] === value)
  await dispatch(page, action('binderror', 'onMediaError'), 'binderror')
  const retry = action('catchtap', 'onTapImage')
  openMore(page, render)
  const switching = dispatch(page, action('bindtap', 'onTapNext'), 'bindtap')
  await flush()
  const disabled = action('catchtap', 'onTapImage').attr.disabled
  const stale = dispatch(page, retry, 'catchtap')
  const staleReads = requests.length
  for (const request of requests.splice(0)) request.resolve({})
  await stale
  incoming.reject(new Error('合成相邻读取失败'))
  await switching
  t.diagnostic(`相邻读取在途时，旧图片重试签链 ${staleReads} 次`)
  assert.equal(staleReads, 0)
  assert.equal(disabled, true)
  const fixing = dispatch(page, action('catchtap', 'onTapImage'), 'catchtap')
  takeURLs(healthy).resolve({ [healthy]: 'https://media.test/recovered-473.jpg' })
  await fixing
  assert.equal(page.data.item.id, 'a')
  assert.equal(page.data.item.images[0].src, 'https://media.test/recovered-473.jpg')
})

test('第355轮 长正文一键复制原文，旧入口和迟到失败不影响新回忆', async t => {
  const [render] = compileTemplates(t, `${detailFile}.wxml`)
  const content = Array.from({ length: 20 }, (_, i) => `第 ${i + 1} 行：合成海边回忆 🌊`).join('\n')
  const { page, comments, adjacent, clipboard, toasts, momentReads, neighborReads, requests, takeURLs } = mount({
    staticMoment: { id: 'a', content, authorRole: 'B', momentDate: '2026-01-02', createdAt: Date.UTC(2026, 0, 2), images: [] },
  })
  t.after(() => page.onUnload())
  comments.resolve([])
  adjacent.resolve(neighbors)
  await page.onLoad({ id: 'a' })
  const findControl = binding => nodes(render(page.data)).find(node => node.attr?.bindtap === binding)
  assert.equal(findControl('onCopyCaption'), undefined)
  openMore(page, render)
  const control = findControl('onCopyCaption')
  t.diagnostic(`长正文直接复制入口=${Number(!!control)}，初始剪贴板调用=${clipboard.length}`)
  assert.equal(textContent(control), '复制正文')
  assert.equal(clipboard.length, 0)
  const before = [momentReads.length, neighborReads.length, requests.length]
  dispatch(page, control, 'bindtap')
  assert.deepEqual(clipboard.map(call => call.data), [content])
  assert.deepEqual([momentReads.length, neighborReads.length, requests.length], before)
  clipboard[0].fail()
  assert.deepEqual(toasts, ['未能复制正文，请重试'])
  dispatch(page, control, 'bindtap')
  const moving = dispatch(page, findControl('onTapNext'), 'bindtap')
  await flush()
  takeURLs(healthy, video).resolve({})
  await moving
  assert.equal(page.data.item.id, 'b')
  assert.equal(findControl('onCopyCaption'), undefined)
  clipboard[1].fail()
  dispatch(page, control, 'bindtap')
  assert.deepEqual(clipboard.map(call => call.data), [content, content])
  assert.deepEqual(toasts, ['未能复制正文，请重试'])
})

test('第433轮 详情连续复制正文和地址时只提示最新操作的失败', async t => {
  const [render] = compileTemplates(t, `${detailFile}.wxml`)
  const content = Array.from({ length: 20 }, (_, index) => `合成第 ${index + 1} 行`).join('\n')
  const address = '合成北门 9 号'
  const { page, comments, adjacent, clipboard, toasts } = mount({
    staticMoment: {
      id: 'a', content, authorRole: 'B', momentDate: '2026-01-02', createdAt: Date.UTC(2026, 0, 2), images: [],
      location: { name: '合成公园', address, latitude: 12.345678, longitude: 98.765432 },
    },
  })
  t.after(() => page.onUnload())
  comments.resolve([])
  adjacent.resolve(neighbors)
  await page.onLoad({ id: 'a' })
  const copy = field => dispatch(page, nodes(render(page.data)).find(node => node.attr?.bindtap === field), 'bindtap')
  openMore(page, render)
  copy('onCopyCaption')
  copy('onCopyLocationAddress')
  clipboard[1].complete({ errMsg: 'setClipboardData:ok' })
  clipboard[0].fail()
  const obsoleteToasts = toasts.splice(0)
  copy('onCopyLocationAddress')
  clipboard[2].fail()
  clipboard[2].complete({ errMsg: 'setClipboardData:fail' })
  copy('onCopyLocationAddress')
  clipboard[3].complete({ errMsg: 'setClipboardData:ok' })
  assert.deepEqual(clipboard.map(call => call.data), [content, address, address, address])
  assert.deepEqual(toasts, ['未能复制地址，请重试'])
  t.diagnostic(`较早正文失败提示 ${obsoleteToasts.length} 次，当前地址失败提示 ${toasts.length} 次，可立即重试`)
  assert.deepEqual(obsoleteToasts, [])
})

test('第359轮 normal 详情一键复制完整可见地址，失败可重试，旧按钮失效', async t => {
  const [render] = compileTemplates(t, `${detailFile}.wxml`)
  const address = '合成市镜湖区长风路 88 号 · 北门二层（近风铃广场）'
  const nextAddress = '合成市镜湖区长风路 90 号'
  const fixture = mount({
    staticMoment: {
      id: 'a', content: '合成正文', authorRole: 'B', momentDate: '2026-01-02', createdAt: Date.UTC(2026, 0, 2), images: [],
      location: { name: '合成地点', address: ` ${address} `, latitude: 12.345678, longitude: 98.765432 },
    },
    nextMoment: { id: 'b', content: '下一条合成回忆', authorRole: 'B', images: [], location: { address: nextAddress } },
  })
  const { page, comments, adjacent, clipboard, toasts } = fixture
  t.after(() => page.onUnload())
  comments.resolve([])
  adjacent.resolve(neighbors)
  await page.onLoad({ id: 'a' })

  const closed = render(page.data)
  assert.match(textContent(withClass(closed, 'detail-location')[0]), new RegExp(address))
  assert.equal(nodes(closed).some(node => node.attr?.bindtap === 'onCopyLocationAddress'), false)
  const tree = openMore(page, render)
  const copyButtons = nodes(tree).filter(node => node.attr?.bindtap === 'onCopyLocationAddress')
  const [copy] = copyButtons
  assert.equal(copyButtons.length, 1)
  assert.equal(copy.tag, 'wx-button')
  assert.equal(textContent(copy), '复制地址')
  assert.equal(clipboard.length, 0)

  const countIO = () => ['momentReads', 'neighborReads', 'detailIO', 'requests', 'voiceResolutions', 'downloads', 'invalidated']
    .reduce((count, key) => count + fixture[key].length, 0)
  const before = countIO()
  const beforeData = structuredClone(page.data)
  dispatch(page, copy, 'bindtap')
  assert.deepEqual(clipboard.map(call => call.data), [address])
  clipboard[0].fail()
  assert.deepEqual(toasts, ['未能复制地址，请重试'])
  dispatch(page, copy, 'bindtap')
  await flush()
  assert.deepEqual(clipboard.map(call => call.data), [address, address])
  assert.equal(countIO() - before, 0)
  assert.deepEqual(structuredClone(page.data), beforeData)
  t.diagnostic('首次点击剪贴板调用=1，失败后可重试，额外详情、评论、点赞、媒体和存储读写=0')

  const next = nodes(tree).find(node => node.attr?.bindtap === 'onTapNext')
  const moving = dispatch(page, next, 'bindtap')
  dispatch(page, copy, 'bindtap')
  await moving
  assert.equal(page.data.item.id, 'b')
  clipboard[1].fail()
  dispatch(page, copy, 'bindtap')
  assert.equal(clipboard.length, 2)
  assert.deepEqual(toasts, ['未能复制地址，请重试'])
  const nextTree = openMore(page, render)
  const [nextCopy] = withClass(nextTree, 'detail-place__copy')
  assert.equal(textContent(withClass(nextTree, 'detail-location')[0]).includes(nextAddress), true)
  dispatch(page, nextCopy, 'bindtap')
  page.onHide()
  clipboard[2].fail()
  dispatch(page, nextCopy, 'bindtap')
  assert.deepEqual(clipboard.map(call => call.data), [address, address, nextAddress])
  assert.deepEqual(toasts, ['未能复制地址，请重试'])
})

test('第359轮 normal 详情缺少独立可见地址时不显示复制入口', async t => {
  const [render] = compileTemplates(t, `${detailFile}.wxml`)
  for (const location of [
    { name: '合成地点', latitude: 12.345678, longitude: 98.765432 },
    { name: '合成地点', address: '   ' },
    { name: '合成地点', address: ' 合成地点 ' },
    { latitude: 12.345678, longitude: 98.765432 },
  ]) {
    const { page, comments, adjacent, clipboard } = mount({
      staticMoment: { id: 'a', content: '合成回忆', authorRole: 'A', images: [], location },
    })
    t.after(() => page.onUnload())
    comments.resolve([])
    adjacent.resolve(neighbors)
    await page.onLoad({ id: 'a' })
    assert.equal(page.data.found, true)
    const tree = render(page.data)
    assert.equal(withClass(tree, 'detail-place').length, 0)
    assert.equal(withClass(tree, 'detail-place__address').length, 0)
    assert.equal(nodes(tree).filter(node => node.attr?.bindtap === 'onCopyLocationAddress').length, 0)
    assert.equal(clipboard.length, 0)
  }
})

test('第349轮 实况播放失败后可浏览同条其他附件，读完正文回到实况重试并返列表', async t => {
  const [render, renderLive] = compileTemplates(t, `${detailFile}.wxml`, 'pages/moment-detail/components/live-photo/live-photo.wxml')
  const channel = new EventEmitter()
  const back = []
  const content = Array.from({ length: 40 }, (_, index) => `合成正文第 ${index + 1} 行`).join('\n')
  const liveCoverURL = 'https://media.test/live.jpg'
  const videoURL = 'https://media.test/regular.mp4'
  const imageURL = 'https://media.test/photo.jpg'
  const { page, comments, audios, previews, pageScrolls, momentReads, requests, takeURLs } = mount({
    openerChannel: channel,
    staticMoment: {
      ...mixedMediaMoment, authorRole: 'B', content, images: [imageURL], videos: [videoURL],
      livePhotos: [{ cover: liveCoverURL, video: liveVideo, duration: 2 }],
    },
    navigateBack: async options => { back.push(options.delta) },
  })
  t.after(() => page.onUnload())
  comments.resolve([])
  const opening = page.onLoad({ id: 'a', fromAnniversary: '1' })
  channel.emit('anniversaryMemoryContext', { owner: 'test-anniversary-owner', date: '2026-01-02', ids: ['a'] })
  const resolveDetailMedia = async (...mediaURLs) => {
    await flush()
    takeURLs(...mediaURLs).resolve(Object.fromEntries(mediaURLs.map(url => [url, url])))
  }
  await resolveDetailMedia(imageURL, videoURL, liveCoverURL)
  await opening
  const detail = () => render(page.data)
  const player = nodes(detail()).find(node => node.tag === 'wx-live-photo')
  assert.equal(player?.attr.video, liveVideo)
  assert.equal(player.attr.cover, liveCoverURL)
  const playableURLs = ['https://media.test/live-failed.mp4', 'https://media.test/live-retry.mp4']
  const liveReads = []
  const mounted = mountLiveCover(t, { src: player.attr.cover, key: player.attr['cover-key'] }, () => {}, {
    render: renderLive, video: player.attr.video,
    async resolveCloudUrl(id) { return playableURLs[liveReads.push(id) - 1] },
  })
  await mounted.start()
  const failedPlayer = mounted.player()
  assert.equal(failedPlayer.attr.src, playableURLs[0])
  mounted.playError(failedPlayer)
  assert.equal(textContent(mounted.retry()), '轻触重试播放')

  assert.equal(withClass(detail(), 'video-wrap__player')[0]?.attr.src, videoURL)
  await dispatch(page, withClass(detail(), 'voice-play__control')[0], 'bindtap')
  audios[0].started()
  assert.equal(audios[0].src, voiceURL)
  await dispatch(page, withClass(detail(), 'voice-play__control')[0], 'bindtap')
  assert.equal(audios[0].pauseCalls, 1)
  const photo = nodes(detail()).find(node => node.attr?.bindtap === 'onTapImage' && node.attr['data-photo-position'] === 1)
  await dispatch(page, photo, 'bindtap')
  assert.equal(previews[0].current, imageURL)
  page.onHide()
  await page.onShow()
  page.onHide()
  mounted.hide()
  mounted.show()
  const returning = page.onShow()
  await resolveDetailMedia(videoURL, liveCoverURL)
  await returning
  assert.equal(nodes(detail()).find(node => node.tag === 'wx-live-photo')?.attr.video, liveVideo)
  assert.equal(textContent(mounted.retry()), '轻触重试播放')

  assert.equal(textContent(withClass(detail(), 'caption')[0]), content)
  assert.deepEqual(pageScrolls, [])
  await dispatch(page, withClass(detail(), 'gallery__dot-control')[1], 'bindtap')
  const gallery = withClass(detail(), 'gallery__swiper')[0]
  assert.equal(gallery.attr.current, 1)
  assert.equal(withClass(gallery, 'live-gallery__item')[0].attr.id, 'detail-photo-2')
  assert.deepEqual(liveReads, [liveVideo])

  await mounted.tap()
  const recovered = mounted.player()
  assert.equal(recovered.attr.src, playableURLs[1])
  mounted.playError(failedPlayer)
  mounted.playStarted(recovered)
  assert.equal(mounted.retry(), undefined)
  assert.deepEqual(liveReads, [liveVideo, liveVideo])
  await dispatch(page, nodes(detail()).find(node => node.attr?.bindtap === 'onReturnToDayMemoryList'), 'bindtap')
  assert.deepEqual(back, [1])
  page.onHide()
  assert.equal(pageScrolls.length, 0)
  assert.deepEqual(momentReads, ['a', 'a'])
  assert.equal(requests.length, 0)
  t.diagnostic('关闭照片预览后实况失败提示仍在；实况签链 2 次，主动重试 1 次，返回原列表 1 层')
})

test('T3 O8/V2 四类摘要定位，六向切换的合成回调结束后仅一个播放器活跃', async t => {
  const [render, renderLive] = compileTemplates(t, `${detailFile}.wxml`, 'pages/moment-detail/components/live-photo/live-photo.wxml')
  const image = 'https://media.test/t3-photo.jpg'
  const cover = 'https://media.test/t3-cover.jpg'
  const regular = 'https://media.test/t3-video.mp4'
  let videoActive = false
  let liveActive = false
  let videoPauses = 0
  let livePauses = 0
  const { page, comments, adjacent, takeURLs, pageScrolls, audios, detailIO } = mount({
    staticMoment: { ...mixedMediaMoment, id: 'a', content: '合成正文', images: [image], videos: [regular],
      livePhotos: [{ cover, video: 'https://media.test/t3-live.mp4', duration: 2 }] },
    createVideoContext: id => ({ pause() {
      assert.equal(id, 'detail-native-video')
      videoActive = false
      videoPauses++
    } }),
  })
  t.after(() => page.onUnload())
  comments.resolve([])
  adjacent.resolve(neighbors)
  const opening = page.onLoad({ id: 'a' })
  await flush()
  takeURLs(image, cover, regular).resolve({ [image]: image, [cover]: cover, [regular]: regular })
  await opening
  const tree = () => render(page.data)
  const ordered = nodes(tree())
  const position = id => ordered.findIndex(node => node.attr?.id === id)
  const caption = position('detail-caption')
  const ids = ['detail-photo-gallery', 'detail-photo-2', 'detail-video-player', 'detail-voice-player']
  assert.equal(withClass(ordered[position('detail-photo-gallery')], 'live-gallery__item')[0].attr.id, 'detail-photo-2')
  assert.ok(caption >= 0)
  for (const id of ids) assert.ok(position(id) >= 0 && position(id) < caption, id)
  assert.equal(withClass(tree(), 'detail-media-summary__button').length, 0)
  assert.deepEqual(pageScrolls, [])

  const live = ordered.find(node => node.tag === 'wx-live-photo')
  const normal = ordered.find(node => node.attr?.id === 'detail-native-video')
  const mounted = mountLiveCover(t, { src: live.attr.cover, key: live.attr.coverKey ?? live.attr['cover-key'] }, (name, detail) => {
    page[live.attr[`bind:${name}`]]({ detail })
  }, { render: renderLive, video: live.attr.video, createVideoContext: id => ({ pause() {
    assert.equal(id, 'live-photo-player')
    liveActive = false
    livePauses++
  } }) })
  page.selectAllComponents = selector => {
    assert.equal(selector, '.detail-live-player')
    return [mounted.component]
  }
  const start = {
    async live() {
      await mounted.start()
      const player = mounted.player()
      assert.ok(player)
      liveActive = true
      mounted.playStarted(player)
    },
    video() {
      videoActive = true
      dispatch(page, normal, 'bindplay')
    },
    async voice() {
      await dispatch(page, withClass(tree(), 'voice-play__control')[0], 'bindtap')
      audios.at(-1).started()
    },
  }
  const active = () => [Number(liveActive), Number(videoActive),
    audios.filter(audio => audio.playedFrom.length && !audio.destroyed).length].join('')
  const steps = [['live', '100'], ['voice', '001'], ['video', '010'], ['live', '100'],
    ['video', '010'], ['voice', '001'], ['live', '100']]
  for (const [kind, expected] of steps) {
    await start[kind]()
    assert.equal(active(), expected, kind)
    assert.equal(!!mounted.player(), liveActive)
    assert.equal(page.data.item.voicePlaying, expected.endsWith('1'))
  }
  page.onHide()
  assert.equal(active(), '000')
  assert.equal(videoPauses, 2)
  assert.equal(livePauses, 3)
  assert.equal(audios.filter(audio => audio.destroyed).length, 2)
  t.diagnostic(`实况/普通视频/语音：${steps.map(([, state]) => state).join('→')}→000；合成回调后最大同时活跃数 1`)
})

test('第422轮 三张照片部分缺签时仍可在照片编号和正文间往返', async t => {
  const [render] = compileTemplates(t, `${detailFile}.wxml`)
  const images = ['cloud://round-422-first', 'cloud://round-422-second', 'cloud://round-422-third']
  const content = '一段需要读完再回看照片的正文\n'.repeat(40).trim()
  for (const signed of [2, 0]) {
    const { page, comments, adjacent, takeURLs, pageScrolls, requests, momentReads, previews } = mount({
      staticMoment: { id: 'a', content, images, authorRole: 'A', momentDate: '2026-01-02', createdAt: Date.UTC(2026, 0, 2) },
    })
    t.after(() => page.onUnload())
    comments.resolve([])
    adjacent.resolve(neighbors)
    const opening = page.onLoad({ id: 'a' })
    await flush()
    const urls = signed ? { [images[0]]: 'https://media.test/first.jpg', [images[2]]: 'https://media.test/third.jpg' } : {}
    takeURLs(...images).resolve(urls)
    await opening

    const tree = render(page.data)
    const entries = nodes(tree)
    const choices = entries.find(node => node.attr?.id === 'detail-photo-gallery')
    const jumps = entries.filter(node => ['caption', 'photos'].includes(node.attr?.['data-destination']))
    assert.equal(textContent(entries.find(node => node.attr?.id === 'detail-caption')), content)
    assert.equal(withClass(choices, 'widescreen').length, signed)
    assert.deepEqual(withClass(choices, 'gallery__loading').map(textContent), Array(3 - signed).fill('照片暂不可用'))
    assert.equal(withClass(choices, 'gallery__dot-control').length, 3)
    for (const jump of jumps) await dispatch(page, jump, 'bindtap')
    const scrolls = pageScrolls.map(({ selector }) => selector)
    t.diagnostic(`可用照片 ${signed}/3，往返入口 ${jumps.length} 个，定位 ${JSON.stringify(scrolls)}`)
    assert.deepEqual(scrolls, [])
    assert.equal(withClass(tree, 'media-retry').length, 1)
    if (signed) {
      const third = withClass(choices, 'widescreen').find(node => node.attr['data-photo-position'] === 3)
      await dispatch(page, third, 'bindtap')
      assert.equal(previews[0]?.current, urls[images[2]])
      assert.deepEqual(Array.from(previews[0].urls), [urls[images[0]], urls[images[2]]])
    }
    assert.deepEqual(momentReads, ['a'])
    assert.equal(requests.length, 0)
  }
})

test('第313轮 只有当前回忆正文可原生选取，搜索高亮和空正文仍按原样呈现', async t => {
  const [render] = compileTemplates(t, `${detailFile}.wxml`)
  const content = `合成首行  保留双空格\n\n${'　校对合成正文，附带 <文字> & 表情 🌿\n'.repeat(12)}合成末行`
  const observed = []
  const states = []
  for (const [role, text, keyword] of [['A', content, ''], ['B', content, '校对'], ['B', '', '']]) {
    const { page, adjacent, comments, takeURLs, pageScrolls, momentReads } = mount({
      role,
      staticMoment: { id: 'a', content: text, images: [healthy], authorRole: 'A',
        momentDate: '2026-01-02', createdAt: Date.UTC(2026, 0, 2) },
    })
    t.after(() => page.onUnload())
    comments.resolve([])
    adjacent.resolve(neighbors)
    const opening = page.onLoad({ id: 'a', ...(keyword && { filters: JSON.stringify({ keyword }) }) })
    await flush()
    takeURLs(healthy).resolve({})
    await opening

    const inspect = (id, expected, highlights = 0) => {
      assert.equal(page.data.item.id, id)
      const tree = render(page.data)
      const all = nodes(tree)
      const captions = all.filter(node => node.attr?.id === 'detail-caption')
      const [caption] = captions
      const selectable = all.filter(node => node.attr?.userSelect === true || node.attr?.['user-select'] === true)
      observed.push(`${role}/${id}：正文容器 ${captions.length} 个，可选节点 ${selectable.length} 个`)
      assert.equal(captions.length, Number(Boolean(expected)))
      assert.equal(textContent(caption), expected)
      assert.equal(withClass(tree, 'caption__search-match').length, highlights)
      if (caption) assert.ok(withClass(tree, 'caption').includes(caption))
      return { tree, selectable, caption }
    }
    const initial = inspect('a', text, keyword ? page.data.item.searchMatch.parts.length : 0)
    if (keyword) {
      assert.ok(withClass(initial.tree, 'caption__search-match').length > 1)
      assert.ok(nodes(initial.caption).some(node => node.attr?.id === 'detail-search-match'))
      dispatch(page, withClass(initial.tree, 'detail-search-jump')[0], 'bindtap')
      assert.equal(pageScrolls.at(-1)?.selector, '#detail-search-match')
    }
    states.push([initial, text])
    if (!keyword) {
      const next = nodes(openMore(page, render)).find(node => node.attr?.bindtap === 'onTapNext' && !node.attr.disabled)
      const moving = dispatch(page, next, 'bindtap')
      await flush()
      takeURLs(healthy, video).resolve({})
      await moving
      assert.deepEqual(momentReads, ['a', 'b'])
      states.push([inspect('b', '正文 b'), '正文 b'])
    }
  }
  t.diagnostic(observed.join('；'))
  for (const [{ selectable, caption }, expected] of states) {
    assert.equal(selectable.length, Number(Boolean(expected)), '整页只应允许选取当前记录的正文')
    if (!expected) continue
    const [body] = selectable
    assert.equal(body.tag, 'wx-text')
    assert.ok(caption.children.includes(body))
    assert.equal(textContent(body), expected)
  }
})

async function openSharedPhotoGroup(role, firstURL, waitForMoment) {
  const fixture = mount({ role, waitForMoment, holdPreview: true, imageIDs: [missing, healthy, broken] })
  fixture.comments.resolve([])
  fixture.adjacent.resolve(neighbors)
  const opening = fixture.page.onLoad({ id: 'a' })
  await flush()
  fixture.takeURLs(missing, healthy, broken, video).resolve({
    ...(firstURL ? { [missing]: firstURL } : {}),
    [healthy]: 'https://media.test/second.jpg',
    [broken]: 'https://media.test/third.jpg',
  })
  await opening
  return fixture
}

test('第173轮 双人从相册开头一键打开约好的第 3 张，沿用原生预览', async t => {
  const [render] = compileTemplates(t, `${detailFile}.wxml`)
  const urls = ['https://media.test/first.jpg', 'https://media.test/second.jpg', 'https://media.test/third.jpg']
  for (const [role, firstURL] of [['A', urls[0]], ['B', '']]) {
    const returnRead = deferred()
    const { page, previews, requests, momentReads } = await openSharedPhotoGroup(role, firstURL,
      (_id, count) => count === 2 ? returnRead.promise : undefined)
    const detail = () => render(page.data)
    const choices = () => withClass(detail(), 'widescreen')
    const photoTiles = withClass(detail(), 'gallery__item')
    const buttons = choices()
    const target = buttons.find(node => node.attr.ariaLabel === '查看第 3 张照片')
    const expectedURLs = role === 'A' ? urls : urls.slice(1)
    let taps = 0
    if (target) {
      taps++
      await dispatch(page, target, 'bindtap')
    }
    t.diagnostic(`${role} 相册顶部编号控件 ${buttons.length} 个，照片锚点 ${photoTiles.length} 个，预览调用 ${previews.length} 次`)
    assert.deepEqual(buttons.map(node => node.attr['data-photo-position']), role === 'A' ? [1, 2, 3] : [2, 3])
    assert.deepEqual(photoTiles.map(node => node.attr.id), (role === 'A' ? [1, 2, 3] : [2, 3]).map(position => `detail-photo-${position}`))
    assert.equal(withClass(detail(), 'gallery__photo-number').length, 0)
    assert.equal(taps, 1)
    assert.deepEqual(Array.from(previews[0].urls), expectedURLs)
    assert.equal(previews[0].current, urls[2])
    assert.equal(requests.length, 0)
    await dispatch(page, target, 'bindtap')
    assert.equal(previews.length, 1, '原生调用待确认时，连点只打开一次')
    page.onHide()
    await page.onShow()
    page.onHide()
    const returning = page.onShow()
    assert.deepEqual(momentReads, ['a', 'a'])
    const second = choices().find(node => node.attr.ariaLabel === '查看第 2 张照片')
    await dispatch(page, second, 'bindtap')
    assert.equal(previews[1].current, urls[1])
    previews[0].success({ errMsg: 'previewImage:ok' })
    await dispatch(page, target, 'bindtap')
    assert.equal(previews.length, 2, '迟到的上一轮预览回执不会解除新预览的锁')
    previews[1].complete({ errMsg: 'previewImage:ok' })
    assert.equal(requests.length, 0, '详情回读未返回时选片没有额外签链')
    returnRead.resolve()
    await flush()
    for (const request of requests.splice(0)) request.resolve({
      ...(firstURL ? { [missing]: firstURL } : {}), [healthy]: urls[1], [broken]: urls[2],
    })
    await returning
    page.onUnload()
  }
})

for (const [role, removeMiddle] of [['A', false], ['B', true]]) {
  test(`第198轮 原生看图返回，${role} 端已显示照片换链时仍可接着看`, async t => {
    const [render] = compileTemplates(t, `${detailFile}.wxml`)
    const returnRead = deferred()
    const addedID = 'cloud://round-198-added'
    const first = 'https://media.test/round-198-first.jpg'
    const middle = 'https://media.test/round-198-middle.jpg'
    const last = 'https://media.test/round-198-last.jpg'
    const freshLast = `https://media.test/round-198-last-${role}.jpg`
    const added = 'https://media.test/round-198-added.jpg'
    const moment = {
      id: 'a', content: '三张照片', images: [healthy, missing, broken],
      authorRole: 'A', momentDate: '2026-01-02', createdAt: Date.now(),
    }
    const { page, previews, comments, adjacent, cache, takeURLs, requests, momentReads, toasts } = mount({
      role, staticMoment: moment, holdPreview: true,
      waitForMoment: (_id, count) => count === 2 ? returnRead.promise : undefined,
    })
    t.after(() => page.onUnload())
    comments.resolve([])
    adjacent.resolve(neighbors)
    const opening = page.onLoad({ id: 'a' })
    await flush()
    takeURLs(healthy, missing, broken).resolve({ [healthy]: first, [missing]: middle, [broken]: last })
    await opening

    const tree = () => render(page.data)
    const tiles = () => withClass(tree(), 'widescreen')
    const tile = src => tiles().find(node => node.attr['data-src'] === src)
    const choice = position => withClass(tree(), 'widescreen')
      .find(node => node.attr['data-photo-position'] === position)
    const call = index => previews[index] && {
      current: previews[index].current, urls: Array.from(previews[index].urls),
    }
    for (const node of tiles()) dispatch(page, nodes(node).find(child => child.attr?.bindload === 'onImgLoad'), 'bindload')
    const lastKey = tile(last).attr['data-key']
    await dispatch(page, choice(2), 'bindtap')
    assert.deepEqual(call(0), { current: middle, urls: [first, middle, last] })
    previews[0].success()

    page.onHide()
    await page.onShow()
    page.onHide()
    const returning = page.onShow()
    cache.set(broken, freshLast)
    moment.images = removeMiddle ? [healthy, broken, addedID] : [healthy, missing, broken, addedID]
    returnRead.resolve()
    await flush()

    // Hold the new attachment's lookup. Returning from the viewer must not make a loaded photo wait for it.
    const batches = requests.splice(0)
    const lookupIDs = batches.flatMap(batch => Array.from(batch.ids))
    const positions = removeMiddle ? 2 : 3
    const target = choice(positions)
    const renderedTile = tile(last)
    const retained = renderedTile?.attr['data-key'] === lastKey &&
      Boolean(nodes(renderedTile).find(node => node.attr?.class === 'is-loaded'))
    const removedVisible = !!tile(middle)
    if (target && !target.attr.disabled) await dispatch(page, target, 'bindtap')
    const immediate = call(1)
    previews[1]?.success()
    for (const batch of batches) batch.resolve({}) // Only the new attachment has no cached URL.
    await returning

    const retry = nodes(tree()).find(node => node.attr?.bindtap === 'onRetryMedia')
    const retrying = dispatch(page, retry, 'bindtap')
    takeURLs(addedID).resolve({ [addedID]: added })
    await retrying
    await dispatch(page, choice(positions), 'bindtap')
    const recovered = call(previews.length - 1)
    previews.at(-1).success()
    // B 端另有一张照片原位待重试，第二次返回会走同一份媒体清单的复用分支。
    if (removeMiddle) dispatch(page, nodes(tile(first)).find(node => node.attr?.binderror === 'onMediaError'), 'binderror')
    page.onHide()
    await page.onShow()
    page.onHide()
    const newestLast = `https://media.test/round-198-last-newer-${role}.jpg`
    cache.set(broken, newestLast)
    const returningAgain = page.onShow()
    await flush()
    const secondLookups = requests.splice(0)
    for (const batch of secondLookups) batch.resolve({})
    await returningAgain
    const beforeReopen = previews.length
    await dispatch(page, choice(positions), 'bindtap')
    const reopened = call(beforeReopen)
    let afterEviction
    if (removeMiddle) {
      // 缓存容量淘汰不等于地址报错。仍有坏图时复用相册，不倒退到旧屏内地址。
      previews.at(-1).success()
      page.onHide()
      await page.onShow()
      page.onHide()
      cache.delete(broken)
      const returningAfterEviction = page.onShow()
      await flush()
      const lookups = requests.splice(0)
      for (const batch of lookups) batch.resolve({})
      await returningAfterEviction
      const beforeEvictionPreview = previews.length
      await dispatch(page, choice(positions), 'bindtap')
      afterEviction = { preview: call(beforeEvictionPreview), lookups: lookups.length }
    }
    const stable = removeMiddle ? [first, freshLast] : [first, middle, freshLast]
    t.diagnostic(JSON.stringify({ retained, removedVisible, lookupIDs, immediate, recovered, reopened, afterEviction,
      secondLookups: secondLookups.length, calls: previews.length }))
    assert.deepEqual(recovered, { current: freshLast, urls: [...stable, added] })
    assert.equal(removedVisible, !removeMiddle)
    assert.equal(requests.length, 0)
    assert.deepEqual(momentReads, removeMiddle ? ['a', 'a', 'a', 'a'] : ['a', 'a', 'a'])
    assert.deepEqual(toasts, [])
    assert.deepEqual({ retained, lookupIDs, immediate, reopened, secondLookups: secondLookups.length }, {
      retained: true, lookupIDs: [addedID], immediate: { current: freshLast, urls: stable },
      reopened: { current: newestLast, urls: [...(removeMiddle ? [] : [first, middle]), newestLast, added] },
      secondLookups: 0,
    })
    if (removeMiddle) {
      assert.deepEqual(afterEviction, { preview: { current: newestLast, urls: [newestLast, added] }, lookups: 0 })
    }
  })
}

for (const loaded of [true, false]) {
  test(`第366轮 原图手动重签后再次返页，编号使用共享缓存新链 · ${loaded ? '屏内图已加载' : '屏内图仍懒加载'}`, async t => {
    const [render] = compileTemplates(t, `${detailFile}.wxml`)
    const first = 'https://media.test/first.jpg'
    const second = 'https://media.test/second.jpg'
    const third = 'https://media.test/third.jpg'
    const renewed = 'https://media.test/second-renewed.jpg'
    const newest = 'https://media.test/second-newest.jpg'
    const { page, previews, requests, cache, invalidated, takeURLs, toasts, comments, adjacent } = mount({
      holdPreview: true, staticMoment: {
        id: 'a', content: '三张照片', images: [missing, healthy, broken],
        authorRole: 'A', momentDate: '2026-01-02', createdAt: Date.now(),
      },
    })
    t.after(() => page.onUnload())
    comments.resolve([])
    adjacent.resolve(neighbors)
    const opening = page.onLoad({ id: 'a' })
    await flush()
    takeURLs(missing, healthy, broken).resolve({ [missing]: first, [healthy]: second, [broken]: third })
    await opening
    const returnToDetail = async () => {
      const returning = page.onShow()
      await flush()
      assert.deepEqual(requests, [], '已有预览链接时返页无需额外请求签链')
      await returning
    }
    const tap = position => dispatch(page, withClass(render(page.data), 'widescreen')
      .find(node => node.attr['data-photo-position'] === position), 'bindtap')
    const tile = () => nodes(render(page.data)).find(node => node.attr?.bindload === 'onImgLoad' && node.attr.src === second)
    const lastPreview = () => {
      const { current, urls } = previews.at(-1)
      return [current, Array.from(urls)]
    }
    if (loaded) dispatch(page, tile(), 'bindload')
    const tileBefore = tile().attr
    await tap(2)
    previews.at(-1).fail({ errMsg: 'previewImage:fail' })
    const retrying = tap(2)
    takeURLs(healthy).resolve({ [healthy]: renewed })
    await retrying
    assert.deepEqual(lastPreview(), [renewed, [first, renewed, third]])
    previews.at(-1).success()

    page.onHide()
    await page.onShow()
    page.onHide()
    cache.set(healthy, newest)
    await returnToDetail()
    await tap(1)
    const album = lastPreview()
    previews.at(-1).success()
    await tap(2)
    const selected = lastPreview()
    previews.at(-1).success()

    page.onHide()
    await page.onShow()
    page.onHide()
    cache.delete(healthy)
    await returnToDetail()
    await tap(2)
    const afterEviction = lastPreview()
    t.diagnostic(JSON.stringify({ album, selected, afterEviction }))
    assert.deepEqual({ album, selected, afterEviction }, {
      album: [first, [first, newest, third]],
      selected: [newest, [first, newest, third]],
      afterEviction: [newest, [first, newest, third]],
    })
    assert.deepEqual(tile().attr, tileBefore, '返页和换链保留原屏内图片节点')
    assert.equal(page.data.item.availableImageCount, 3)
    assert.deepEqual(requests, [])
    assert.deepEqual(invalidated, [healthy])
    assert.deepEqual(toasts, ['图片预览失败，请重试'])
  })
}

for (const outcome of ['成功', '失败']) {
  test(`第178轮 看图返页后改选照片，忽略旧原图重签${outcome}回执`, async t => {
    const [render] = compileTemplates(t, `${detailFile}.wxml`)
    const urls = ['https://media.test/first.jpg', 'https://media.test/second.jpg', 'https://media.test/third.jpg']
    const returnRead = deferred()
    const { page, previews, requests, takeURLs, momentReads, toasts } = await openSharedPhotoGroup('A', urls[0],
      (_id, count) => count === 2 ? returnRead.promise : undefined)
    const tap = position => dispatch(page, withClass(render(page.data), 'widescreen')
      .find(node => node.attr['data-photo-position'] === position), 'bindtap')
    await tap(1)
    previews[0].success()
    page.onHide()
    await page.onShow()
    page.onHide()
    const returning = page.onShow()
    assert.deepEqual(momentReads, ['a', 'a'])

    await tap(2)
    previews[1].fail({ errMsg: 'previewImage:fail' })
    const retrying = tap(2)
    const signing = takeURLs(healthy)
    await tap(2)
    assert.equal(requests.length, 0, '连点同一张只请求一次')
    await tap(3)
    const immediate = previews.slice(2).map(({ current, urls }) => ({ current, urls: Array.from(urls) }))
    t.diagnostic(`旧重签未回包时，点第三张新增原生预览 ${immediate.length} 次`)
    if (outcome === '成功') signing.resolve({ [healthy]: 'https://media.test/fresh.jpg' })
    else signing.reject(new Error('offline'))
    await retrying
    const toastsAfterSigning = [...toasts]
    const albumSizeAfterSigning = page.data.item.availableImageCount
    await tap(1)
    const callsWhileWaiting = previews.length
    previews.at(-1).success()
    await tap(1)
    const finalURL = previews.at(-1).current

    returnRead.resolve()
    await flush()
    for (const request of requests.splice(0)) request.resolve({ [missing]: urls[0], [healthy]: urls[1], [broken]: urls[2] })
    await returning
    page.onUnload()
    assert.deepEqual(immediate, [{ current: urls[2], urls: [urls[0], urls[2]] }])
    assert.deepEqual(toastsAfterSigning, ['图片预览失败，请重试'])
    assert.equal(albumSizeAfterSigning, 2, '已放弃的重签不会改写当前相册')
    assert.equal(callsWhileWaiting, 3, '旧回执不能解除新原生预览的锁')
    assert.equal(finalURL, urls[0], '新原生预览确认后可继续选片')
  })
}

for (const callback of ['fail', 'complete']) {
  test(`第350轮 详情取消原图预览保持三张可滑看 · ${callback}`, async t => {
    const [render] = compileTemplates(t, `${detailFile}.wxml`)
    const urls = ['https://media.test/first.jpg', 'https://media.test/second.jpg', 'https://media.test/third.jpg']
    const { page, previews, requests, invalidated, toasts, momentReads, takeURLs } = await openSharedPhotoGroup('A', urls[0])
    t.after(() => page.onUnload())
    const choices = () => withClass(render(page.data), 'gallery')[0]
    const label = () => textContent(withClass(choices(), 'gallery__photo-choice-label')[0])
    const tap = position => dispatch(page, withClass(choices(), 'widescreen')
      .find(node => node.attr['data-photo-position'] === position), 'bindtap')
    const before = label()
    await tap(2)
    assert.equal(previews[0].current, urls[1])
    assert.deepEqual(Array.from(previews[0].urls), urls)

    const cancelled = { errMsg: 'previewImage:fail cancel' }
    previews[0][callback](cancelled)
    if (callback === 'fail') previews[0].complete(cancelled)
    const after = label()
    await tap(3)
    const next = previews[1]
    next?.success()
    const retry = tap(2)
    if (requests.length) takeURLs(healthy).resolve({ [healthy]: 'https://media.test/re-signed-second.jpg' })
    await retry
    const reopened = previews[2]
    t.diagnostic(JSON.stringify({ before, after, toasts, invalidated, momentReads,
      next: next && [next.current, Array.from(next.urls)], reopened: reopened && [reopened.current, Array.from(reopened.urls)] }))
    assert.deepEqual({ after, toasts, invalidated, momentReads, next: next && [next.current, Array.from(next.urls)],
      reopened: reopened && [reopened.current, Array.from(reopened.urls)] }, {
      after: before, toasts: [], invalidated: [], momentReads: ['a'], next: [urls[2], urls], reopened: [urls[1], urls],
    })
  })
}

test('缩略图预览失败时隔离原图，重试成功后恢复滑看且不显示张数', async t => {
  const [render] = compileTemplates(t, `${detailFile}.wxml`)
  const { page, previews, requests, takeURLs } = await openSharedPhotoGroup('A', 'https://media.test/first.jpg')
  const choices = () => withClass(render(page.data), 'gallery')[0]
  const label = () => textContent(choices())
  const tap = position => dispatch(page, withClass(choices(), 'widescreen')
    .find(node => node.attr['data-photo-position'] === position), 'bindtap')
  const before = label()
  await tap(2)
  previews[0].fail({ errMsg: 'previewImage:fail' })
  const partial = label()
  await tap(3)
  assert.equal(previews[1].urls.length, 2)
  previews[1].success()
  const retrying = tap(2)
  takeURLs(healthy).resolve({ [healthy]: 'https://media.test/fresh.jpg' })
  await retrying
  assert.equal(previews[2].urls.length, 3)
  const recovered = label()
  t.diagnostic(`选片区文案 ${JSON.stringify([before, partial, recovered])}，重试后剩余签链请求 ${requests.length} 次`)
  assert.equal(requests.length, 0)
  page.onUnload()
  assert.doesNotMatch(before, /按编号|当前可预览/)
  assert.equal(partial, before)
  assert.equal(recovered, before)
})

test('第173轮 前一张签链失败及恢复时，两人对同一张照片使用同一编号', async t => {
  const [render] = compileTemplates(t, `${detailFile}.wxml`)
  const firstURL = 'https://media.test/first.jpg'
  const first = await openSharedPhotoGroup('A', firstURL)
  const second = await openSharedPhotoGroup('B', '')
  const labelThird = ({ page }) => {
    const tree = () => render(page.data)
    const thirdURL = 'https://media.test/third.jpg'
    const thirdImage = nodes(tree()).find(node => node.attr?.src === thirdURL && node.attr.bindload === 'onImgLoad')
    dispatch(page, thirdImage, 'bindload')
    return withClass(tree(), 'widescreen').find(node => node.attr['data-src'] === thirdURL)?.attr.ariaLabel
  }
  const before = [labelThird(first), labelThird(second)]
  const retry = nodes(render(second.page.data)).find(node => node.attr?.bindtap === 'onRetryMedia')
  const recovering = dispatch(second.page, retry, 'bindtap')
  second.takeURLs(missing).resolve({ [missing]: firstURL })
  await recovering
  const after = labelThird(second)
  t.diagnostic(`两端第三张照片读屏标签 ${JSON.stringify(before)}，B 恢复第一张后 ${after}`)
  assert.deepEqual([...before, after], Array(3).fill('查看第 3 张照片'))
})

test('第169轮 编译照片入口可发现滑看，照片加载及失败时仅当前控件响应', async t => {
  const [render] = compileTemplates(t, `${detailFile}.wxml`)
  const fixture = mount({ holdPreview: true, imageIDs: [healthy, broken] })
  const { page, previews, takeURLs } = fixture
  fixture.comments.resolve([])
  fixture.adjacent.resolve(neighbors)
  const opening = page.onLoad({ id: 'a' })
  await flush()
  const url = 'https://media.test/second.jpg'
  takeURLs(healthy, broken, video).resolve({ [broken]: url })
  await opening
  const detail = () => render(page.data)
  const tile = index => withClass(detail(), 'widescreen')[index]
  const image = index => withClass(detail(), 'gallery__item')[index].children.flatMap(nodes)
    .find(node => node.attr?.bindload === 'onImgLoad')
  const hint = () => withClass(detail(), 'gallery__hint')[0]
  const photoChoice = () => withClass(detail(), 'widescreen')[1]
  assert.equal(tile(1).attr.ariaRole, 'button')
  dispatch(page, image(0), 'bindload')
  dispatch(page, image(1), 'bindload')
  const controls = [tile(0), tile(1)].map(node => [node.attr.ariaRole, node.attr.ariaLabel, node.attr.hoverClass])
  await dispatch(page, tile(1), 'bindtap')
  assert.deepEqual({ current: previews[0].current, urls: Array.from(previews[0].urls) }, { current: url, urls: [sharedImageURL, url] })
  const hintText = hint()?.children.join('')
  previews[0].fail({ errMsg: 'previewImage:fail' })
  const hintAfterPreviewFailure = hint()
  const previewRetry = dispatch(page, tile(1), 'bindtap')
  takeURLs(broken).resolve({ [broken]: url })
  await previewRetry
  assert.equal(previews[1]?.current, url)
  previews[1].success()
  const hintAfterPreviewRetry = hint()?.children.join('')
  const staleChoice = photoChoice()
  dispatch(page, image(1), 'binderror')
  const hintAfterImageFailure = hint()
  const retry = withClass(detail(), 'gallery__retry')[0]
  assert.equal(retry.tag, 'wx-button')
  assert.equal(retry.attr.ariaLabel, '第 2 张照片未能加载，重试')
  assert.equal(tile(1).attr.ariaRole, undefined)
  assert.equal(photoChoice().attr.ariaRole, undefined)
  await dispatch(page, staleChoice, 'bindtap')
  assert.equal(fixture.requests.length, 0)
  assert.equal(previews.length, 2)
  const retrying = dispatch(page, retry, 'catchtap')
  takeURLs(broken).resolve({ [broken]: url })
  await retrying
  assert.equal(tile(1).attr.ariaRole, undefined)
  assert.equal(photoChoice().attr.ariaRole, undefined, '相同失败地址等屏内照片确认加载')
  const hintWhileLoading = hint()
  dispatch(page, image(1), 'bindload')
  assert.equal(Boolean(photoChoice().attr.disabled), false)
  await dispatch(page, tile(1), 'bindtap')
  assert.equal(previews[2]?.current, url)
  assert.deepEqual(Array.from(previews[2].urls), [sharedImageURL, url])
  t.diagnostic(JSON.stringify({ hintText, controls, previewCalls: previews.length }))
  assert.equal(hintText, undefined)
  assert.equal(hintAfterPreviewFailure, undefined)
  assert.equal(hintAfterImageFailure, undefined)
  assert.equal(hintWhileLoading, undefined)
  assert.equal(hintAfterPreviewRetry, hintText)
  assert.equal(hint()?.children.join(''), hintText)
  assert.deepEqual(controls, [['button', '查看第 1 张照片', 'u-press'], ['button', '查看第 2 张照片', 'u-press']])
})

test('编译 WXML 的重复 B 原图共用失败链接，任一附件可重签恢复', async t => {
  const [renderDetail] = compileTemplates(t, `${detailFile}.wxml`)
  const { page, adjacent, comments, invalidated, previews, requests, takeURLs } = mount({
    holdPreview: true, imageIDs: [healthy, broken, broken],
  })
  const a = 'https://media.test/a.jpg'
  const b = 'https://media.test/b.jpg'
  const fresh = 'https://media.test/b-fresh.jpg'
  comments.resolve([])
  adjacent.resolve(neighbors)
  const opening = page.onLoad({ id: 'a' })
  await flush()
  takeURLs(healthy, broken, video).resolve({ [healthy]: a, [broken]: b })
  await opening

  const detail = () => renderDetail(page.data)
  const thumbnails = nodes(detail()).filter(node => node.tag === 'wx-image' && node.attr.bindload)
  const targets = () => withClass(detail(), 'widescreen')
  for (const thumbnail of thumbnails) dispatch(page, thumbnail, 'bindload')
  assert.deepEqual(thumbnails.map(node => node.attr.src), [a, b, b])
  assert.equal(new Set(targets().map(node => node.attr['data-key'])).size, 3)
  const loaded = structuredClone(page.data)
  const tap = index => dispatch(page, targets()[index], 'bindtap')
  const nativePreview = () => {
    const { current, urls } = previews.at(-1)
    return { current, urls: Array.from(urls) }
  }

  await tap(1)
  assert.deepEqual(nativePreview(), { current: b, urls: [a, b, b] })
  previews.at(-1).fail({ errMsg: 'previewImage:fail' })
  await tap(0)
  const afterFailure = nativePreview()
  const afterFailureSigns = requests.length
  previews.at(-1).success()

  const beforeAlias = previews.length
  const retry = tap(2)
  const aliasSigns = requests.length
  const aliasImmediate = previews.length === beforeAlias ? null : nativePreview()
  if (aliasSigns) takeURLs(broken).resolve({ [broken]: fresh })
  await retry
  const afterAlias = nativePreview()
  previews.at(-1).success()
  await tap(0)
  const afterRecovery = nativePreview()
  t.diagnostic(JSON.stringify({ afterFailure, afterFailureSigns, aliasImmediate, aliasSigns, afterAlias, afterRecovery }))

  assert.deepEqual(afterFailure, { current: a, urls: [a] })
  assert.equal(afterFailureSigns, 0)
  assert.equal(aliasImmediate, null)
  assert.equal(aliasSigns, 1)
  assert.deepEqual(afterAlias, { current: fresh, urls: [a, fresh, fresh] })
  assert.deepEqual(afterRecovery, { current: a, urls: [a, fresh, fresh] })
  assert.deepEqual(invalidated, [broken])
  assert.equal(requests.length, 0)
  assert.deepEqual(structuredClone(page.data), loaded)
  previews.at(-1).success()

  await tap(2)
  previews.at(-1).fail({ errMsg: 'previewImage:fail' })
  const beforeMissing = previews.length
  const missingRetry = tap(1)
  takeURLs(broken).resolve({})
  await missingRetry
  assert.equal(previews.length, beforeMissing, '签不回链接时维持隔离')
  await tap(0)
  assert.deepEqual(nativePreview(), { current: a, urls: [a] })
  previews.at(-1).success()
  const final = 'https://media.test/b-final.jpg'
  const finalRetry = tap(2)
  takeURLs(broken).resolve({ [broken]: final })
  await finalRetry
  assert.deepEqual(nativePreview(), { current: final, urls: [a, final, final] })
  assert.deepEqual(invalidated, [broken, broken])
  assert.equal(requests.length, 0)
  assert.deepEqual(structuredClone(page.data), loaded)
  previews.at(-1).success()

  const firstB = nodes(detail()).filter(node => node.tag === 'wx-image' && node.attr.binderror)[1]
  dispatch(page, firstB, 'binderror')
  const renderRetry = dispatch(page, withClass(detail(), 'gallery__retry')[0], 'catchtap')
  const alternate = 'https://media.test/b-alternate.jpg'
  takeURLs(broken).resolve({ [broken]: alternate })
  await renderRetry
  const reloadedB = nodes(detail()).filter(node => node.tag === 'wx-image' && node.attr.bindload)[1]
  dispatch(page, reloadedB, 'bindload')
  await tap(1)
  assert.deepEqual(nativePreview(), { current: alternate, urls: [a, alternate, final] })
  previews.at(-1).fail({ errMsg: 'previewImage:fail' })
  await tap(2)
  assert.deepEqual(nativePreview(), { current: final, urls: [a, final] })
  assert.equal(requests.length, 0, '同文件仍有效的原图不重签')
  previews.at(-1).success()
  const alternateRetry = tap(1)
  takeURLs(broken).resolve({ [broken]: fresh })
  await alternateRetry
  assert.deepEqual(nativePreview(), { current: fresh, urls: [a, fresh, final] })
  assert.equal(requests.length, 0)
})

for (const callback of ['success', 'complete']) {
  test(`第189轮：失败外链从其他照片的滑看列表隔离，手动重试由 ${callback} 确认恢复`, async t => {
    const [renderDetail] = compileTemplates(t, `${pagePath}.wxml`)
    const external = 'https://media.test/external.jpg'
    const first = 'https://media.test/first.jpg'
    const last = 'https://media.test/last.jpg'
    const { page, adjacent, comments, invalidated, previews, requests, takeURLs, toasts } = mount({
      holdPreview: true, imageIDs: [healthy, external, broken],
    })
    const opening = page.onLoad({ id: 'a' })
    await flush()
    takeURLs(healthy, external, broken, video).resolve({ [healthy]: first, [external]: external, [broken]: last })
    comments.resolve([])
    adjacent.resolve(neighbors)
    await opening

    const controls = () => withClass(renderDetail(page.data), 'widescreen')
    const tap = index => dispatch(page, controls()[index], 'bindtap')
    const label = () => textContent(withClass(renderDetail(page.data), 'gallery')[0])
    const urls = () => Array.from(previews.at(-1).urls)
    const fail = () => {
      const preview = previews.at(-1)
      const result = { errMsg: 'previewImage:fail' }
      preview.fail(result)
      preview.complete(result)
    }
    await tap(1)
    assert.deepEqual(urls(), [first, external, last])
    fail()
    const failedLabel = label()
    assert.equal(Boolean(controls()[1].attr.disabled), false)
    await tap(0)
    const afterFailure = urls()
    previews.at(-1).success()

    await tap(1)
    assert.equal(previews.at(-1).current, external)
    const retryUrls = urls()
    const pendingLabel = label()
    fail()
    await tap(2)
    const afterRetryFailure = urls()
    previews.at(-1).success()

    await tap(1)
    const retry = previews.at(-1)
    retry[callback]({ errMsg: 'previewImage:ok' })
    retry.fail({ errMsg: 'previewImage:fail (late)' })
    await tap(0)
    const restored = urls()
    const restoredLabel = label()
    t.diagnostic(JSON.stringify({ failedLabel, pendingLabel, afterFailure, retryUrls, afterRetryFailure, restored, restoredLabel, nativeCalls: previews.length, requests: requests.length }))

    assert.doesNotMatch(failedLabel, /当前可预览|按编号/)
    assert.equal(pendingLabel, failedLabel)
    assert.deepEqual(afterFailure, [first, last])
    assert.deepEqual(retryUrls, [first, external, last])
    assert.deepEqual(afterRetryFailure, [first, last])
    assert.deepEqual(restored, [first, external, last])
    assert.doesNotMatch(restoredLabel, /当前可预览/)
    assert.equal(previews.length, 6)
    assert.equal(toasts.length, 2)
    assert.deepEqual(invalidated, [])
    assert.equal(requests.length, 0)
  })
}

test('非云图可重试且不干扰云图重签', async () => {
  const external = 'https://media.test/external.jpg'
  const { page, adjacent, comments, invalidated, previews, requests, takeURLs, toasts } = mount({
    holdPreview: true, imageIDs: [healthy, external],
  })
  const opening = page.onLoad({ id: 'a' })
  await flush()
  takeURLs(healthy, external, video).resolve({ [external]: external })
  comments.resolve([])
  adjacent.resolve(neighbors)
  await opening
  const [cloud, local] = page.data.item.images
  for (const image of [cloud, local]) page.onImgLoad(event(image))
  await page.onTapImage(event(cloud))
  previews[0].fail({ errMsg: 'previewImage:fail' })
  await page.onTapImage(event(local))
  previews[1].fail({ errMsg: 'previewImage:fail' })
  await page.onTapImage(event(local))
  assert.equal(previews[2].current, external)
  previews[2].success()
  assert.equal(toasts.length, 2)
  assert.deepEqual(invalidated, [])
  assert.equal(requests.length, 0)

  const retry = page.onTapImage(event(cloud))
  takeURLs(healthy).resolve({ [healthy]: 'https://media.test/fresh.jpg' })
  await retry
  assert.deepEqual(invalidated, [healthy])
  assert.deepEqual(Array.from(previews[3].urls), ['https://media.test/fresh.jpg', external])
})

for (const transition of ['隐藏后返回', '切到下一条', '卸载']) {
  test(`云图重签回包迟到，${transition}时忽略旧操作`, async () => {
    const neighbor = deferred()
    const fixture = mount({ holdPreview: true, waitForMoment: id => id === 'b' ? neighbor.promise : undefined })
    const { page, previews, takeURLs, requests, toasts } = fixture
    await openMedia(fixture)
    const [cloud, other] = page.data.item.images
    for (const image of [cloud, other]) page.onImgLoad(event(image))
    await page.onTapImage(event(cloud))
    previews[0].fail({ errMsg: 'previewImage:fail' })
    const retry = page.onTapImage(event(cloud))
    const late = takeURLs(healthy)
    const freshURL = 'https://media.test/later.jpg'
    if (transition === '隐藏后返回') {
      page.onHide()
      await page.onTapImage(event(cloud))
      assert.equal(requests.length, 0)
      late.resolve({ [healthy]: freshURL })
      await retry
      const returning = page.onShow()
      await flush()
      takeURLs(missing, video).resolve({})
      await returning
      assert.deepEqual(page.data.item.images[0], cloud)
      assert.equal(page.data.loadedImgs[cloud.key], true)
    } else if (transition === '切到下一条') {
      const moving = page.goNeighbor('next')
      late.resolve({ [healthy]: freshURL })
      await retry
      await page.onTapImage(event(cloud))
      assert.equal(previews.length, 1)
      assert.equal(requests.length, 0)
      neighbor.resolve()
      await flush()
      takeURLs(healthy, video).resolve({ [healthy]: 'https://media.test/neighbor.jpg' })
      await moving
      assert.equal(page.data.item.id, 'b')
    } else {
      page.onUnload()
    }
    const snapshot = structuredClone(page.data)
    late.resolve({ [healthy]: freshURL })
    await retry
    previews[0].fail({ errMsg: 'previewImage:fail (late)' })
    assert.deepEqual(structuredClone(page.data), snapshot)
    assert.equal(previews.length, 1)
    assert.deepEqual(toasts, ['图片预览失败，请重试'])
    if (transition === '隐藏后返回') {
      const returningRetry = page.onTapImage(event(cloud))
      takeURLs(healthy).resolve({})
      await returningRetry
      assert.equal(previews[1].current, freshURL)
    }
  })
}

test('隐藏后的原生预览失败回调不会提示或标记云图', async () => {
  const fixture = mount({ holdPreview: true })
  const { page, previews, requests, momentReads, toasts, invalidated } = fixture
  await openMedia(fixture)
  const [cloud, other] = page.data.item.images
  for (const image of [cloud, other]) page.onImgLoad(event(image))
  await page.onTapImage(event(cloud))
  page.onHide()
  previews[0].fail({ errMsg: 'previewImage:fail' })
  await page.onShow()
  assert.deepEqual(momentReads, ['a'])
  await page.onTapImage(event(cloud))
  previews[0].fail({ errMsg: 'previewImage:fail (late)' })
  assert.equal(previews.length, 2)
  assert.equal(requests.length, 0)
  assert.deepEqual(toasts, [])
  assert.deepEqual(invalidated, [])
})

test('#67 语音和视频只失效与报错 URL 相符的缓存', async () => {
  const { page, comments, adjacent, takeURLs, cache, audios, downloads, invalidated } = mount()
  comments.resolve([])
  adjacent.resolve(neighbors)
  const opening = page.onLoad({ id: 'a' })
  await flush()
  takeURLs(healthy, broken, missing, video).resolve({})
  await opening
  await page.onTapVoice()
  assert.equal(audios[0].src, voiceURL)
  const newVoice = 'https://media.test/new-voice.mp3'
  const newVideo = 'https://media.test/new-video.mp4'
  cache.set(voice, newVoice)
  cache.set(video, newVideo)
  const oldVideo = page.data.item.videos[0]
  page.onMediaError(event(oldVideo))
  audios[0].failed()
  await flush()
  assert.deepEqual(invalidated, [])
  assert.equal(cache.get(voice), newVoice)
  assert.equal(cache.get(video), newVideo)
  const localAudio = audios[1]
  assert.equal(localAudio.src, '/tmp/voice.mp3')
  localAudio.started()
  localAudio.currentTime = 1
  await page.onTapVoice()
  await page.onTapVoice()
  localAudio.started()
  assert.equal(audios.length, 2)
  assert.equal(localAudio.destroyed, false)
  assert.deepEqual(localAudio.playedFrom, [0, 1])
  assert.deepEqual(downloads, [voice])

  const retrying = retryMedia(page)
  takeURLs(missing, video).resolve({})
  await retrying
  page.onMediaError(event(oldVideo))
  audios[0].failed()
  assert.deepEqual(invalidated, [])
  page.onMediaError(event(page.data.item.videos[0]))
  page.stopVoice()
  await page.onTapVoice()
  assert.equal(audios[2].src, newVoice)
  audios[2].failed()
  await flush()
  assert.deepEqual(invalidated, [video, voice])
})

test('第336轮 回忆详情首次取不到视频，在原播放器位置重试且不影响照片', async t => {
  const [render] = compileTemplates(t, `${detailFile}.wxml`)
  const { page, comments, adjacent, cache, takeURLs, requests, momentReads, previews } = mount({ imageIDs: [healthy] })
  cache.delete(video)
  comments.resolve([])
  adjacent.resolve(neighbors)
  const opening = page.onLoad({ id: 'a' })
  await flush()
  takeURLs(healthy, video).resolve({})
  await opening
  const tree = () => render(page.data)
  const localRetry = () => withClass(tree(), 'video-wrap__retry')[0]
  const retry = localRetry()
  t.diagnostic(`无初始视频地址时原位重试入口=${Number(!!retry)}`)
  assert.ok(retry)
  assert.equal(retry.tag, 'wx-button')
  assert.equal(withClass(tree(), 'video-wrap__player').filter(node => node.tag === 'wx-video').length, 0)
  const first = dispatch(page, retry, 'bindtap')
  const failed = takeURLs(video)
  await dispatch(page, retry, 'bindtap')
  assert.equal(requests.length, 0)
  failed.resolve({})
  await first
  assert.ok(localRetry())
  const second = dispatch(page, localRetry(), 'bindtap')
  takeURLs(video).resolve({ [video]: 'https://media.test/recovered-336.mp4' })
  await second
  assert.equal(localRetry(), undefined)
  const player = withClass(tree(), 'video-wrap__player').find(node => node.tag === 'wx-video')
  assert.equal(player?.attr.src, 'https://media.test/recovered-336.mp4')
  const photo = nodes(tree()).find(node => node.attr?.bindtap === 'onTapImage' && node.attr['data-photo-position'] === 1)
  await dispatch(page, photo, 'bindtap')
  assert.equal(previews.at(-1)?.current, sharedImageURL)
  assert.deepEqual(momentReads, ['a'])
})

test('第458轮 切相邻回忆时旧视频和实况封面重试不再读，切换失败后仍可逐项恢复', async t => {
  const [render] = compileTemplates(t, `${detailFile}.wxml`)
  const incoming = deferred()
  const { page, comments, adjacent, cache, takeURLs, requests, momentReads } = mount({
    imageIDs: [healthy], live: true,
    async waitForMoment(id) { if (id !== 'a') await incoming.promise },
  })
  cache.delete(video)
  comments.resolve([])
  adjacent.resolve(neighbors)
  const opening = page.onLoad({ id: 'a' })
  await flush()
  takeURLs(healthy, video, liveCover).resolve({ [healthy]: sharedImageURL })
  await opening
  const control = handler => nodes(render(page.data)).find(node => node.attr?.bindtap === handler)
  const retryVideo = control('onRetryVideo')
  const retryLive = control('onRetryMissingLiveCover')
  assert.ok(retryVideo && retryLive)
  openMore(page, render)
  const switching = dispatch(page, control('onTapNext'), 'bindtap')
  await flush()
  const disabled = [control('onRetryVideo'), control('onRetryMissingLiveCover')].map(node => Boolean(node.attr.disabled))
  const retries = [dispatch(page, retryVideo, 'bindtap'), dispatch(page, retryLive, 'bindtap')]
  const staleReads = requests.length
  for (const request of requests.splice(0)) request.resolve({})
  await Promise.all(retries)
  incoming.reject(new Error('合成相邻读取失败'))
  await switching
  t.diagnostic(`切换中旧签链 ${staleReads} 次，两个按钮禁用 ${disabled.join('/')}`)
  assert.equal(staleReads, 0)
  assert.deepEqual(disabled, [true, true])
  assert.equal(page.data.item.id, 'a')
  const fixingVideo = dispatch(page, control('onRetryVideo'), 'bindtap')
  takeURLs(video).resolve({ [video]: '/fixed-video.mp4' })
  await fixingVideo
  assert.equal(control('onRetryVideo'), undefined)
  assert.ok(control('onRetryMissingLiveCover'))
  const fixingCover = dispatch(page, control('onRetryMissingLiveCover'), 'bindtap')
  takeURLs(liveCover).resolve({ [liveCover]: '/fixed-live.jpg' })
  await fixingCover
  assert.equal(control('onRetryMissingLiveCover'), undefined)
  assert.equal(page.data.item.livePhotos[0].cover.src, '/fixed-live.jpg')
  assert.deepEqual(momentReads, ['a', neighbors.nextId])
  page.onUnload()
})

test('视频与两张实况封面签链失败时，各自在原位重试', async t => {
  const otherCover = 'cloud://other-live-cover'
  const context = mount({ cover: true, livePhotos: [
    { cover: liveCover, video: liveVideo, duration: 2 },
    { cover: otherCover, video: 'cloud://other-live-video', duration: 2 },
  ] })
  const { page, comments, adjacent, requests, takeURLs, momentReads, previews } = context
  comments.resolve([])
  adjacent.resolve(neighbors)
  const opening = page.onLoad({ id: 'a' })
  await flush()
  takeURLs(healthy, broken, missing, video, poster, liveCover, otherCover).resolve({ [missing]: '/ok.jpg' })
  await opening
  const [good] = page.data.item.images
  const images = page.data.item.images
  const videos = page.data.item.videos
  const liveItems = structuredClone(page.data.item.livePhotos)
  page.onImgLoad(event(good))

  const posterRetryTag = template.match(/<button wx:if="{{videoCoverFailed}}"[^>]+bindtap="(\w+)"[^>]*>/)
  const posterRetry = page[posterRetryTag[1]](event(page.data.item.videoCover))
  takeURLs(poster).resolve({})
  await posterRetry
  assert.equal(page.data.videoCoverFailed, true)
  assert.strictEqual(page.data.item.videos, videos)
  assert.deepEqual(page.data.item.livePhotos, liveItems)

  const liveRetry = template.match(/<button wx:if="{{item.cover.failed && !item.cover.src && !mediaLoading}}"[^>]+data-key="{{item.cover.key}}"[^>]+bindtap="(\w+)"[^>]*>/)
  const visibleLiveRetries = page.data.item.livePhotos.filter(({ cover }) =>
    liveRetry && cover.failed && !cover.src && !page.data.mediaLoading).length
  t.diagnostic(`可单独重试的实况封面 ${visibleLiveRetries}/2，视频封面重试目标 1 个`)
  assert.equal(visibleLiveRetries, 2)

  const firstCover = page.data.item.livePhotos[0].cover
  const secondCover = page.data.item.livePhotos[1].cover
  const tapCover = cover => page[liveRetry[1]]({ currentTarget: { dataset: { key: cover.key } } })
  const failedRetry = tapCover(secondCover)
  const failedRequest = takeURLs(otherCover)
  await tapCover(secondCover)
  assert.equal(requests.length, 0)
  failedRequest.reject(new Error('offline'))
  await failedRetry
  assert.deepEqual(page.data.item.livePhotos, liveItems)
  assert.equal(page.data.videoCoverFailed, true)

  const successfulRetry = tapCover(secondCover)
  takeURLs(otherCover).resolve({ [otherCover]: '/recovered-live.jpg' })
  await successfulRetry
  assert.deepEqual(page.data.item.livePhotos[0].cover, firstCover)
  assert.equal(page.data.item.livePhotos[1].cover.src, '/recovered-live.jpg')
  assert.equal(page.data.item.livePhotos[1].cover.failed, false)
  await tapCover(secondCover)
  assert.equal(page.data.videoCoverFailed, true)
  assert.strictEqual(page.data.item.images, images)
  assert.equal(page.data.loadedImgs[good.key], true)
  await page[photoTapBinding](event(good))
  assert.equal(previews[0].current, good.src)
  assert.equal(previews[0].urls.length, 3)
  assert.deepEqual(momentReads, ['a'])
  assert.equal(requests.length, 0)
  t.diagnostic('实况重试 2 次，各只请求选中的 1 个资源；额外详情读取 0，保留可预览图片 3/3')
})

const otherLiveCover = 'cloud://other-live-cover'
const coverBindings = {
  missing: template.match(/<button wx:if="{{item.cover.failed && !item.cover.src && !mediaLoading}}"[^>]+data-key="{{item.cover.key}}"[^>]+bindtap="(\w+)"/)[1],
  component: template.match(/<live-photo\s[^>]+bind:covererror="(\w+)"[^>]+bind:coverretry="(\w+)"/),
  loadImage: imageTag.match(/bindload="(\w+)"/)[1],
  preview: photoTapBinding,
  next: template.match(/<button[^>]+aria-label="下一条回忆" bindtap="(\w+)"/)[1],
}

async function openCoverRetryDetail({ signed = false, withContext = false, imageIDs = [healthy, missing, broken], waitForMoment, loadImages = true, livePhotos = [
  { cover: liveCover, video: liveVideo, duration: 2 },
  { cover: otherLiveCover, video: 'cloud://other-live-video', duration: 3 },
] } = {}) {
  const openerChannel = withContext ? new EventEmitter() : undefined
  const context = mount({ livePhotos, openerChannel, imageIDs, waitForMoment })
  const { page, comments, adjacent, takeURLs } = context
  comments.resolve([])
  adjacent.resolve(neighbors)
  const opening = page.onLoad({ id: 'a', ...(withContext ? { fromAnniversary: '1' } : {}) })
  openerChannel?.emit('anniversaryMemoryContext', {
    owner: 'test-anniversary-owner', date: '2026-01-02', ids: ['a', 'b'],
  })
  await flush()
  takeURLs(...imageIDs, video, liveCover, otherLiveCover).resolve({
    [missing]: '/third.jpg', [otherLiveCover]: '/other-live.jpg', ...(signed ? { [liveCover]: '/bad-live.jpg' } : {}),
  })
  await opening
  if (loadImages) {
    for (const image of page.data.item.images) page[coverBindings.loadImage](event(image))
  }
  return context
}

function failedCoverControl(page, signed, t) {
  const { cover } = page.data.item.livePhotos[0]
  if (!signed) {
    return {
      visible: () => page.data.item.livePhotos[0].cover.failed && !page.data.item.livePhotos[0].cover.src && !page.data.mediaLoading,
      tap: () => page[coverBindings.missing](event(cover)),
    }
  }
  const component = mountLiveCover(t, cover, (name, detail) => {
    if (name === 'covererror') return page[coverBindings.component[1]]({ detail })
    assert.equal(name, 'coverretry')
    return page[coverBindings.component[2]]({ detail })
  })
  component.fail()
  return {
    visible: () => Boolean(component.retry()) && page.data.item.livePhotos[0].cover.key === cover.key,
    tap: () => component.tap(),
  }
}

function mountLiveCover(t, cover, triggerEvent, { render, video = '', resolveCloudUrl, createVideoContext } = {}) {
  const componentPath = path.join(__dirname, '../miniprogram/pages/moment-detail/components/live-photo/live-photo')
  const componentSource = ts.transpileModule(fs.readFileSync(`${componentPath}.ts`, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText
  const renderComponent = render ?? compileTemplates(t, 'pages/moment-detail/components/live-photo/live-photo.wxml')[0]
  let definition, retrying
  vm.runInNewContext(componentSource, {
    exports: {}, setTimeout, clearTimeout, wx: { showToast() {}, createVideoContext },
    require: () => ({ resolveCloudUrl, peekCachedUrl: () => '' }),
    Component: value => { definition = value },
  })
  const component = {
    ...definition.methods,
    data: { ...definition.data, cover: cover.src },
    properties: { cover: cover.src, coverKey: cover.key, video },
    setData(patch) { Object.assign(this.data, patch) },
    triggerEvent(name, detail) { retrying = triggerEvent(name, detail) },
  }
  definition.lifetimes.created.call(component)
  t.after(() => definition.lifetimes.detached.call(component))
  const tree = () => renderComponent(component.data)
  const retry = () => withClass(tree(), 'live-photo__retry')[0]
  return {
    component,
    start: () => dispatch(component, withClass(tree(), 'live-photo')[0], 'bindtap'),
    player: () => withClass(tree(), 'live-photo__video')[0],
    playStarted: node => dispatch(component, node, 'bindplay'),
    playError: node => dispatch(component, node, 'binderror'),
    hide: () => definition.pageLifetimes.hide.call(component),
    show: () => definition.pageLifetimes.show.call(component),
    fail: () => dispatch(component, withClass(tree(), 'live-photo__cover')[0], 'binderror'),
    retry,
    update(cover) {
      for (const [name, value] of [['cover', cover.src], ['coverKey', cover.key]]) {
        const previous = component.properties[name]
        if (previous === value) continue
        component.properties[name] = value
        component.data[name] = value
        definition.properties[name].observer.call(component, value, previous)
      }
    },
    tap(node = retry()) {
      retrying = undefined
      const result = dispatch(component, node, 'catchtap')
      return result ?? retrying
    },
  }
}

for (const entry of ['继续预览另一张已加载图片', '实况封面报错后原位重试', '普通图片报错后原位重试']) {
  test(`第150轮 关闭原图预览，详情慢读期间${entry}`, async t => {
    const detailRead = deferred()
    const [render] = compileTemplates(t, `${detailFile}.wxml`)
    const { page, requests, takeURLs, previews, momentReads, invalidated } = await openCoverRetryDetail({
      signed: true, imageIDs: [healthy, missing], loadImages: false,
      waitForMoment: (id, count) => id === 'a' && count === 2 ? detailRead.promise : undefined,
    })
    const tree = () => render(page.data)
    const tile = index => withClass(tree(), 'widescreen')[index]
    const image = index => nodes(tile(index)).find(node => node.tag === 'wx-image')
    const preview = index => dispatch(page, tile(index), 'bindtap')
    const original = structuredClone(page.data.item)
    const coverEntry = entry.startsWith('实况')
    const previewEntry = entry.startsWith('继续')
    dispatch(page, image(0), 'bindload')
    if (previewEntry) dispatch(page, image(1), 'bindload')
    const coverNode = nodes(tree()).find(node => node.attr?.video === liveVideo && node.attr?.['bind:covererror'])
    const component = coverEntry ? mountLiveCover(t, {
      src: coverNode.attr.cover, key: Number(coverNode.attr['cover-key'] ?? coverNode.attr.coverKey),
    }, (name, detail) => page[coverNode.attr[`bind:${name}`]]({ detail })) : null

    await preview(0)
    assert.equal(previews[0].current, original.images[0].src)
    page.onHide()
    await page.onShow()
    page.onHide()
    component?.hide()
    const returning = page.onShow()
    component?.show()
    assert.equal(page.data.loading, true)
    assert.deepEqual(momentReads, ['a', 'a'])
    assert.equal(requests.length, 0)

    let retrying
    let actionable = false
    if (previewEntry) {
      await preview(1)
      actionable = previews.length === 2
      if (actionable) {
        assert.equal(previews[1].current, original.images[1].src)
        assert.deepEqual(Array.from(previews[1].urls), original.images.map(image => image.src))
      }
    } else if (component) {
      component.fail()
      assert.equal(component.retry()?.tag, 'wx-button')
      retrying = component.tap()
      actionable = requests.length === 1
    } else {
      dispatch(page, image(1), 'binderror')
      const retry = withClass(tree(), 'gallery__retry')[0]
      actionable = Boolean(retry)
      if (retry) retrying = dispatch(page, retry, 'catchtap')
    }

    const file = coverEntry ? liveCover : missing
    const restored = 'https://media.test/restored-on-return.jpg'
    const pending = !previewEntry && requests.length ? takeURLs(file) : null
    t.diagnostic(`慢读期间：新增预览 ${previews.length - 1} 次，单项重签 ${Number(Boolean(pending))} 次，旧链接失效 ${invalidated.length} 次`)
    // 普通图片先恢复再交付详情，实况封面则让详情先返回。
    if (!coverEntry && pending) {
      pending.resolve({ [file]: restored })
      await retrying
    }
    detailRead.resolve()
    await flush()
    const automatic = requests.splice(0)
    for (const request of automatic) request.resolve({})
    await returning
    if (coverEntry && pending) {
      pending.resolve({ [file]: restored })
      await retrying
    }
    assert.equal(actionable, true, '已经显示的媒体入口应在详情慢读期间立即响应')
    if (!previewEntry) {
      assert.ok(pending)
      assert.deepEqual(invalidated, [file])
      assert.equal(automatic.length, 0, '详情返回不应额外签链')
      const source = coverEntry ? page.data.item.livePhotos[0].cover : page.data.item.images[1]
      assert.equal(source.src, restored)
      assert.equal(source.failed, false)
      assert.equal(page.data.mediaError, '')
      assert.deepEqual(page.data.item.images[0], original.images[0])
      assert.deepEqual(page.data.item.livePhotos[1], original.livePhotos[1])
    }
  })
}

for (const signed of [false, true]) {
  test(`单张实况封面在途${signed ? '渲染失败' : '缺签链'}重试，前台返回保留原位和三张好图`, async t => {
    const { page, takeURLs, requests, momentReads, previews } = await openCoverRetryDetail({ signed })
    const control = failedCoverControl(page, signed, t)
    const before = structuredClone(page.data.item)
    const loaded = structuredClone(page.data.loadedImgs)
    assert.equal(control.visible(), true)
    const retrying = control.tap()
    const first = takeURLs(liveCover)

    page.onHide()
    const returning = page.onShow()
    await flush()
    assert.deepEqual(requests.map(request => Array.from(request.ids)), [], '返回时不重复解析实况封面或其他媒体')
    await returning
    assert.equal(control.visible(), true)
    await control.tap()
    assert.equal(requests.length, 0, '返回后重复点按沿用在途请求')
    assert.deepEqual(page.data.item.images, before.images)
    assert.deepEqual(page.data.loadedImgs, loaded)
    await page[coverBindings.preview](event(page.data.item.images[0]))
    assert.deepEqual(Array.from(previews[0].urls), before.images.map(image => image.src))
    assert.equal(previews[0].urls.length, 3)

    if (signed) {
      first.reject(new Error('offline'))
      await retrying
      assert.equal(control.visible(), true)
      assert.ok(page.data.mediaError)
      const again = control.tap()
      takeURLs(liveCover).resolve({ [liveCover]: '/restored-live.jpg' })
      await again
    } else {
      first.resolve({ [liveCover]: '/restored-live.jpg' })
      await retrying
    }
    assert.equal(page.data.item.livePhotos[0].cover.src, '/restored-live.jpg')
    assert.notEqual(page.data.item.livePhotos[0].cover.key, before.livePhotos[0].cover.key)
    assert.deepEqual(page.data.item.livePhotos[1], before.livePhotos[1])
    assert.deepEqual(page.data.item.images, before.images)
    assert.deepEqual(page.data.item.videos, before.videos)
    assert.deepEqual(page.data.loadedImgs, loaded)
    assert.equal(page.data.mediaError, '')
    assert.deepEqual(momentReads, ['a', 'a'])
    assert.equal(requests.length, 0)
    t.diagnostic(`详情读取 2 次（首次和返回各 1 次），返回额外媒体批次 0，单封面批次 ${signed ? 2 : 1} 次，每次 1 个文件，保留可预览图片 3/3`)
  })
}

for (const leaveDuringRetry of [false, true]) {
  test(`两静态两实况，关闭原图后单封面慢重试${leaveDuringRetry ? '时翻到下一条' : '并保留当前原图'}`, async t => {
    const detailRead = deferred()
    const { page, takeURLs, requests, momentReads, previews, toasts, invalidated } = await openCoverRetryDetail({
      signed: true, withContext: true, imageIDs: [healthy, missing],
      waitForMoment: (id, count) => id === 'a' && count === 2 ? detailRead.promise : undefined,
    })
    const control = failedCoverControl(page, true, t)
    assert.equal(control.visible(), true)
    const { images, livePhotos } = structuredClone(page.data.item)
    const loaded = structuredClone(page.data.loadedImgs)
    const preview = index => page[coverBindings.preview](event(page.data.item.images[index]))
    await preview(0)
    assert.equal(previews[0].current, images[0].src)
    assert.deepEqual(Array.from(previews[0].urls), images.map(image => image.src))

    page.onHide()
    await page.onShow()
    page.onHide()
    const returning = page.onShow()
    assert.deepEqual(momentReads, ['a', 'a'])
    assert.equal(page.data.loading, true)
    const retrying = control.tap()
    assert.equal(requests.length, 1, '关闭预览后，详情仍在读取时点击一次就应发出单封面请求')
    const slowCover = takeURLs(liveCover)
    detailRead.resolve()
    await flush()
    assert.equal(requests.length, 0, '返回读取详情时不应额外签链')
    await returning
    assert.deepEqual(page.data.item.images, images)
    assert.deepEqual(page.data.item.livePhotos, [
      { ...livePhotos[0], cover: { ...livePhotos[0].cover, failed: true } },
      livePhotos[1],
    ])
    assert.deepEqual(page.data.loadedImgs, loaded)
    await preview(1)
    assert.equal(previews[1].current, images[1].src)
    assert.deepEqual(Array.from(previews[1].urls), images.map(image => image.src))
    previews[0].fail({ errMsg: 'previewImage:fail' })
    assert.deepEqual(toasts, [], '关闭的预览迟到回执不应打断当前原图')

    if (leaveDuringRetry) {
      page.onHide()
      await page.onShow()
      const moving = page[coverBindings.next]()
      await flush()
      takeURLs(healthy, video, liveCover, otherLiveCover).resolve({
        [liveCover]: '/neighbor-live.jpg', [otherLiveCover]: '/other-neighbor-live.jpg',
      })
      await moving
      assert.equal(page.data.item.id, 'b')
      const snapshot = structuredClone(page.data)
      slowCover.resolve({ [liveCover]: '/obsolete-live.jpg' })
      await retrying
      assert.deepEqual(structuredClone(page.data), snapshot, '已离开的实况重试回执不应改写下一条详情')
    } else {
      slowCover.resolve({ [liveCover]: '/restored-live.jpg' })
      await retrying
      const [restored, untouched] = page.data.item.livePhotos
      assert.equal(restored.cover.src, '/restored-live.jpg')
      assert.notEqual(restored.cover.key, livePhotos[0].cover.key)
      assert.deepEqual(page.data.item.livePhotos.map(photo => photo.video), livePhotos.map(photo => photo.video))
      assert.deepEqual(untouched, livePhotos[1])
      page[coverBindings.component[1]]({ detail: livePhotos[0].cover })
      assert.equal(page.data.mediaError, '', '旧的封面渲染回执不应标记新封面失败')
      assert.deepEqual(page.data.item.images, images)
      assert.deepEqual(page.data.loadedImgs, loaded)
      assert.deepEqual(invalidated, [liveCover])
    }
    assert.equal(requests.length, 0)
  })
}

for (const transition of ['纪念日上下文下一条', '退出后重进']) {
  test(`实况单封面重试回包迟到，${transition}后不覆盖当前媒体`, async t => {
    const original = await openCoverRetryDetail({ withContext: true })
    const { page, takeURLs } = original
    const control = failedCoverControl(page, false)
    assert.equal(control.visible(), true)
    const retrying = control.tap()
    const late = takeURLs(liveCover)
    let current
    if (transition === '纪念日上下文下一条') {
      assert.equal(page.data.nextId, 'b')
      const moving = page[coverBindings.next]()
      await flush()
      takeURLs(healthy, video, liveCover, otherLiveCover).resolve({
        [liveCover]: '/neighbor-live.jpg', [otherLiveCover]: '/other-neighbor-live.jpg',
      })
      await moving
      current = original
      assert.equal(page.data.item.id, 'b')
      assert.deepEqual(original.momentReads, ['a', 'b'])
    } else {
      page.onHide()
      page.onUnload()
      current = await openCoverRetryDetail({ signed: true, withContext: true })
      assert.deepEqual(original.momentReads, ['a'])
      assert.deepEqual(current.momentReads, ['a'])
    }
    const currentPage = current.page
    for (const image of currentPage.data.item.images) currentPage[coverBindings.loadImage](event(image))
    const snapshot = structuredClone(currentPage.data)
    const oldSnapshot = structuredClone(page.data)
    late.resolve({ [liveCover]: '/obsolete-live.jpg' })
    await retrying
    await control.tap()
    assert.deepEqual(structuredClone(page.data), oldSnapshot)
    assert.deepEqual(structuredClone(currentPage.data), snapshot)
    assert.equal(original.requests.length + (current === original ? 0 : current.requests.length), 0)
    t.diagnostic(`迟到回包 1 次，旧按钮额外媒体批次 0，当前已加载图片保留 ${snapshot.item.images.length}/${snapshot.item.images.length}`)
  })
}

for (const [label, media, hasComments = false] of [
  ['纯视频', { videos: [video] }],
  ['纯实况', { livePhotos: [{ cover: liveCover, video: liveVideo, duration: 2 }] }],
  ['纯文字无留言', {}],
  ['语音和正文无留言', { voices: mixedMediaMoment.voices }],
  ['语音无正文无留言', { voices: mixedMediaMoment.voices, content: '' }],
  ['语音有留言', { voices: mixedMediaMoment.voices }, true],
  ['有图无留言', { images: [healthy] }],
  ['无图有留言', {}, true],
  ['有图有留言', { images: [healthy] }, true],
]) {
  const round = label.startsWith('语音') ? '第292轮' : label === '纯视频' || label === '纯实况' ? '第220轮' : '第238轮'
  test(`${round} ${label}回忆可读完后翻到下一条`, async t => {
    const [render] = compileTemplates(t, `${detailFile}.wxml`)
    const { page, comments, adjacent, requests, takeURLs, momentReads } = mount({ staticMoment: {
      id: 'a', authorRole: 'A', momentDate: '2026-01-02', createdAt: Date.UTC(2026, 0, 2),
      content: Array.from({ length: 40 }, (_, index) => `合成正文第 ${index + 1} 行`).join('\n'), images: [], ...media,
    } })
    comments.resolve(hasComments ? [{ id: 'visible', content: '合成留言', authorRole: 'A', createdAt: 1 }] : [])
    adjacent.resolve(neighbors)
    const opening = page.onLoad({ id: 'a' })
    await page.onShow()
    await flush()
    for (const request of requests.splice(0)) request.resolve({})
    await opening
    const tree = nodes(render(page.data))
    const section = tree.findIndex(node => node.attr?.id === (media.content === '' ? 'detail-voice-player' : 'detail-caption'))
    assert.ok(section >= 0)
    if (media.content !== '') assert.equal(textContent(tree[section]).split('\n').length, 40)
    const pagination = tree.find(node => node.attr?.class?.split(/\s+/).includes('detail-pagination'))
    assert.ok(tree.indexOf(pagination) > section, '翻页条在正文或播放区后方')
    const controls = nodes(pagination).filter(node => ['onTapPrev', 'onTapNext'].includes(node.attr?.bindtap))
    assert.equal(controls.length, 2)
    const next = controls.find(node => node.attr.bindtap === 'onTapNext')
    assert.equal(next.tag, 'wx-button')
    assert.equal(next.attr.disabled, false)
    const moving = dispatch(page, next, 'bindtap')
    await flush()
    takeURLs(healthy, video).resolve({})
    await moving
    assert.equal(page.data.item.id, 'b')
    await dispatch(page, next, 'bindtap')
    assert.deepEqual(momentReads, ['a', 'b'])
  })
}

for (const media of [
  { label: '视频', fileID: video, nodeClass: 'video-wrap__player', retry: 'onRetryVideo' },
  { label: '视频封面', fileID: poster, nodeClass: 'video-wrap__poster-check', retry: 'onRetryVideoCover' },
]) {
  for (const sameURL of [true, false]) {
    test(`第147轮和第210轮 ${media.label}再次报错时可用原生按钮且忽略${sameURL ? '同地址' : '换地址'}前的旧重试`, async t => {
      const [render] = compileTemplates(t, `${detailFile}.wxml`)
      const { page, comments, adjacent, requests, takeURLs, momentReads } = mount({ cover: true, imageIDs: [] })
      comments.resolve([])
      adjacent.resolve(neighbors)
      const opening = page.onLoad({ id: 'a' })
      await flush()
      takeURLs(video, poster).resolve({ [poster]: 'https://media.test/poster.jpg' })
      await opening

      const tree = () => render(page.data)
      const retryNode = () => nodes(tree()).find(node => node.attr?.bindtap === media.retry)
      const errorNode = () => withClass(tree(), media.nodeClass).find(node => node.attr.binderror)
      const firstNode = errorNode()
      const firstURL = firstNode.attr['data-src']
      dispatch(page, firstNode, 'binderror')
      const staleRetry = retryNode()
      const firstRetry = dispatch(page, staleRetry, 'bindtap')
      const secondURL = sameURL ? firstURL : `${firstURL}?renewed=1`
      takeURLs(media.fileID).resolve({ [media.fileID]: secondURL })
      await firstRetry
      assert.equal(retryNode(), undefined)

      const renewedNode = errorNode()
      assert.equal(renewedNode.attr['data-src'], secondURL)
      assert.notEqual(renewedNode.attr['data-key'], firstNode.attr['data-key'])
      dispatch(page, renewedNode, 'binderror')
      assert.ok(retryNode(), '新的失败有自己的重试入口')
      const unexpected = dispatch(page, staleRetry, 'bindtap')
      const extraRequests = requests.length
      for (const request of requests.splice(0)) request.resolve({})
      await unexpected
      t.diagnostic(`旧按钮额外签名 ${extraRequests} 次`)
      assert.equal(extraRequests, 0, '旧按钮不能为新一轮失败发起签名')
      assert.ok(retryNode(), '忽略旧点击后保留当前重试入口')

      const currentRetry = retryNode()
      const recovery = dispatch(page, currentRetry, 'bindtap')
      await dispatch(page, currentRetry, 'bindtap')
      const recovered = 'https://media.test/recovered'
      takeURLs(media.fileID).resolve({ [media.fileID]: recovered })
      await recovery
      assert.equal(requests.length, 0, '当前按钮连点仅发起一次签名')
      assert.equal(retryNode(), undefined)
      assert.equal(errorNode().attr['data-src'], recovered)
      assert.deepEqual(momentReads, ['a'])
      assert.equal(staleRetry.tag, 'wx-button')
      assert.equal(currentRetry.tag, 'wx-button')
    })
  }
}

for (const [entry, fileID, mediaClass, retryBinding, change] of [
  ['视频仍在重签', video, 'video-wrap__player', 'onRetryVideo', 'none'],
  ['视频封面仍在重签', poster, 'video-wrap__poster-check', 'onRetryVideoCover', 'none'],
  ['新增图片时视频仍在重签', video, 'video-wrap__player', 'onRetryVideo', 'addImage'],
  ['媒体清单移除旧视频时忽略迟到回执', video, 'video-wrap__player', 'onRetryVideo', 'removeVideo'],
]) {
  test(`第151轮 关闭原图后详情慢读，${entry}`, async t => {
    const detailRead = deferred()
    const [render] = compileTemplates(t, `${detailFile}.wxml`)
    const moment = {
      id: 'a', content: '原正文', images: [healthy], videos: [video], videoCover: poster,
      authorRole: 'A', momentDate: '2026-01-02', createdAt: Date.now(),
    }
    const { page, comments, adjacent, requests, takeURLs, previews, invalidated, momentReads } = mount({
      staticMoment: moment,
      waitForMoment: (id, count) => id === 'a' && count === 2 ? detailRead.promise : undefined,
    })
    comments.resolve([])
    adjacent.resolve(neighbors)
    const opening = page.onLoad({ id: 'a' })
    await flush()
    takeURLs(healthy, video, poster).resolve({ [poster]: 'https://media.test/poster.jpg' })
    await opening

    const tree = () => render(page.data)
    const renderedMedia = () => withClass(tree(), mediaClass).find(node => node.attr.binderror)
    const retryNode = () => nodes(tree()).find(node => node.attr?.bindtap === retryBinding)
    const originalMedia = renderedMedia()
    const image = withClass(tree(), 'widescreen')[0]
    dispatch(page, nodes(image).find(node => node.tag === 'wx-image'), 'bindload')
    await dispatch(page, image, 'bindtap')
    assert.equal(previews.length, 1)
    page.onHide()
    await page.onShow()
    page.onHide()
    const returning = page.onShow()
    assert.equal(page.data.loading, true)
    dispatch(page, originalMedia, 'binderror')
    const retry = retryNode()
    const retrying = dispatch(page, retry, 'bindtap')
    await dispatch(page, retry, 'bindtap')
    const first = takeURLs(fileID)
    assert.deepEqual(invalidated, [fileID])
    assert.equal(requests.length, 0)
    moment.content = '回读后的正文'
    if (change === 'addImage') moment.images.push(missing)
    if (change === 'removeVideo') {
      moment.videos = []
      delete moment.videoCover
    }
    detailRead.resolve()
    await flush()

    const batches = requests.splice(0)
    const retryAfterRead = retryNode()
    const hasRetryAfterRead = Boolean(retryAfterRead)
    const extraRetryBatches = batches.filter(request => request.ids.includes(fileID)).length
    const initialLoading = page.data.mediaLoading
    const recovered = 'https://media.test/recovered-on-return'
    first.resolve({ [fileID]: recovered })
    await retrying
    const afterRetry = renderedMedia()
    const stillLoading = page.data.mediaLoading
    // The real URL service shares pending results by file ID. Settle the first
    // call before releasing any synthetic batch that also asked for that ID.
    for (const batch of batches) batch.resolve({ [missing]: 'https://media.test/new-image.jpg' })
    await returning
    await dispatch(page, retry, 'bindtap')
    assert.equal(requests.length, 0)
    assert.deepEqual(momentReads, ['a', 'a'])
    assert.equal(page.data.item.content, moment.content)
    t.diagnostic(`详情回执后原位重试 ${Number(hasRetryAfterRead)} 个，重复请求同一文件 ${extraRetryBatches} 次，新媒体准备中 ${Number(initialLoading)}→${Number(stillLoading)}`)
    if (change === 'removeVideo') {
      assert.equal(hasRetryAfterRead, false)
      assert.equal(extraRetryBatches, 0)
      assert.equal(afterRetry, undefined)
      assert.equal(renderedMedia(), undefined)
      assert.equal(page.data.mediaError, '')
      return
    }
    assert.equal(extraRetryBatches, 0, '回读不应重新请求已经在途的文件')
    assert.equal(retryAfterRead?.attr['data-key'], retry.attr['data-key'], '保留同一原位重试入口')
    assert.equal(afterRetry?.attr['data-src'], recovered, '用户点击发出的回执应直接恢复可见节点')
    assert.equal(renderedMedia().attr['data-src'], recovered)
    assert.equal(retryNode(), undefined)
    assert.equal(page.data.mediaLoading, false)
    if (change === 'addImage') {
      assert.equal(initialLoading, true)
      assert.equal(stillLoading, true, '视频回执不能提前清除新增图片的加载状态')
      assert.equal(page.data.item.images[1].src, 'https://media.test/new-image.jpg')
    }
    assert.equal(page.data.loadedImgs[image.attr['data-key']], true)
  })
}

for (const [kind, change] of [
  ['普通图', '移位且重签在途'], ['普通图', '移位且重签已成功'], ['普通图', '移除在途目标'],
  ['实况封面', '移位且重签在途'], ['实况封面', '移位且重签已成功'], ['实况封面', '移除在途目标'],
  ['实况封面', '同封面文件换实况视频'],
]) {
  test(`第152轮 关闭原图后详情慢读，${kind}${change}`, async t => {
    const detailRead = deferred()
    const [render] = compileTemplates(t, `${detailFile}.wxml`)
    const addedImage = 'cloud://round-152-added'
    const replacementVideo = 'cloud://round-152-replacement-video'
    const photo = { cover: liveCover, video: liveVideo, duration: 2 }
    const otherPhoto = { cover: otherLiveCover, video: 'cloud://other-live-video', duration: 3 }
    const moment = {
      id: 'a', content: '原正文', images: [healthy, missing], videos: [], livePhotos: [photo, otherPhoto],
      authorRole: 'A', momentDate: '2026-01-02', createdAt: Date.now(),
    }
    const { page, comments, adjacent, requests, takeURLs, previews, invalidated, momentReads } = mount({
      staticMoment: moment,
      waitForMoment: (id, count) => id === 'a' && count === 2 ? detailRead.promise : undefined,
    })
    comments.resolve([])
    adjacent.resolve(neighbors)
    const opening = page.onLoad({ id: 'a' })
    await flush()
    const startingImage = 'https://media.test/round-152-image.jpg'
    const startingCover = 'https://media.test/round-152-cover.jpg'
    takeURLs(healthy, missing, liveCover, otherLiveCover).resolve({
      [missing]: startingImage, [liveCover]: startingCover, [otherLiveCover]: '/other-live.jpg',
    })
    await opening

    const tree = () => render(page.data)
    const tiles = () => withClass(tree(), 'widescreen')
    const coverNode = (id = liveVideo) => nodes(tree()).find(node => node.attr?.video === id && node.attr?.['bind:coverretry'])
    const readCover = node => ({ src: node.attr.cover, key: Number(node.attr['cover-key'] ?? node.attr.coverKey) })
    const imageNode = tile => nodes(tile).find(node => node.tag === 'wx-image')
    const targetIsLive = kind === '实况封面'
    const file = targetIsLive ? liveCover : missing
    const originalCover = coverNode()
    const originalTile = tiles()[1]
    const originalKey = targetIsLive ? readCover(originalCover).key : originalTile.attr['data-key']
    const component = targetIsLive ? mountLiveCover(t, readCover(originalCover), (name, detail) =>
      page[originalCover.attr[`bind:${name}`]]({ detail })) : null
    const healthyTile = tiles()[0]
    dispatch(page, imageNode(healthyTile), 'bindload')
    await dispatch(page, healthyTile, 'bindtap')
    assert.equal(previews.length, 1)
    assert.equal(previews[0].current, sharedImageURL)
    page.onHide()
    await page.onShow()
    page.onHide()
    component?.hide()
    const returning = page.onShow()
    component?.show()
    assert.equal(page.data.loading, true)
    assert.deepEqual(momentReads, ['a', 'a'])
    assert.equal(requests.length, 0)

    const imageRetry = () => withClass(tree(), 'gallery__retry')[0]
    if (component) component.fail()
    else dispatch(page, imageNode(originalTile), 'binderror')
    const retry = component ? component.retry() : imageRetry()
    const tap = () => component ? component.tap(retry) : dispatch(page, retry, 'catchtap')
    assert.ok(retry)
    const retrying = tap()
    await tap()
    const manual = takeURLs(file)
    assert.equal(requests.length, 0)
    assert.deepEqual(invalidated, [file])

    const recovered = 'https://media.test/round-152-recovered.jpg'
    const successFirst = change.endsWith('已成功')
    const replaces = change.startsWith('同封面')
    const removes = change.startsWith('移除') || replaces
    const activeTarget = () => {
      if (targetIsLive) {
        const node = coverNode()
        return node && readCover(node)
      }
      // 保留时目标移到第一位。移除时通过原地址、重签地址与原键检查旧图未复活。
      const tile = removes ? tiles().find(node => [startingImage, recovered].includes(node.attr['data-src']) ||
        node.attr['data-key'] === originalKey) : tiles()[0]
      return tile && { key: tile.attr['data-key'], src: tile.attr['data-src'] }
    }
    if (successFirst) {
      manual.resolve({ [file]: recovered })
      await retrying
      if (component) component.update(readCover(coverNode()))
    }
    const successKey = successFirst ? (targetIsLive ? readCover(coverNode()).key : tiles()[1].attr['data-key']) : undefined
    if (successFirst && !targetIsLive) dispatch(page, imageNode(tiles()[1]), 'bindload')
    moment.content = '新正文'
    moment.images = targetIsLive || removes ? [healthy, addedImage] : [missing, healthy, addedImage]
    if (targetIsLive) {
      moment.livePhotos = removes ? [otherPhoto] : [otherPhoto, { ...photo, duration: 4 }]
      if (replaces) moment.livePhotos.push({ ...photo, video: replacementVideo })
    }
    detailRead.resolve()
    await flush()

    const automatic = requests.splice(0)
    const extra = automatic.flatMap(batch => Array.from(batch.ids)).filter(id => id === file).length
    const afterRead = activeTarget()
    if (component && afterRead) component.update(afterRead)
    const retryAfterRead = Boolean(component ? afterRead && component.retry() : imageRetry())
    const loadingAfterRead = page.data.mediaLoading
    const keyKept = afterRead?.key === (successKey ?? originalKey)
    const loadedAfterRead = Boolean(afterRead && page.data.loadedImgs[afterRead.key])
    if (!successFirst) {
      manual.resolve({ [file]: recovered })
      await retrying
    }
    const afterManual = activeTarget()
    if (component && afterManual) component.update(afterManual)
    const resolvedByManual = afterManual?.src === recovered
    const replacementBeforeInitial = replaces ? coverNode(replacementVideo)?.attr.cover : undefined
    const loadingAfterManual = page.data.mediaLoading
    // 页面层计调用次数。先交付手动请求，再放行包含相同文件的自动批次。
    const addedURL = 'https://media.test/round-152-added.jpg'
    const replacementURL = 'https://media.test/round-152-replacement.jpg'
    for (const batch of automatic) batch.resolve({
      [addedImage]: addedURL, ...(replaces ? { [liveCover]: replacementURL } : {}),
    })
    await returning
    if (component && coverNode()) component.update(readCover(coverNode()))
    const staleTap = tap()
    const staleRequests = requests.splice(0)
    for (const batch of staleRequests) batch.resolve({})
    await staleTap
    assert.equal(staleRequests.length, 0, '过期原位按钮不再重签')
    t.diagnostic(`回读后原目标键保留 ${Number(keyKept)}，原位按钮 ${Number(retryAfterRead)}，额外请求目标 ${extra}，原图已加载标记 ${Number(loadedAfterRead)}，手动回执后恢复原目标 ${Number(resolvedByManual)}，新增媒体加载 ${Number(loadingAfterRead)}→${Number(loadingAfterManual)}→${Number(page.data.mediaLoading)}${replaces ? `，新实况封面在独立回执前 ${JSON.stringify(replacementBeforeInitial)}` : ''}`)
    assert.equal(page.data.item.content, '新正文')
    assert.equal(page.data.mediaLoading, false)
    assert.equal(loadingAfterRead, true)
    assert.equal(loadingAfterManual, true)
    assert.equal(page.data.mediaError, '')
    assert.equal(page.data.item.images.at(-1).src, addedURL)
    assert.equal(extra, Number(replaces), '只有新实况组件可为同文件发起自己的解析')
    assert.equal(retryAfterRead, !successFirst && !removes)
    assert.equal(resolvedByManual, !removes)
    if (removes) {
      assert.equal(afterRead, undefined)
      assert.equal(afterManual, undefined)
      assert.equal(activeTarget(), undefined)
      if (replaces) {
        assert.equal(replacementBeforeInitial, '', '原组件回执不能填充新实况组件')
        assert.equal(coverNode(replacementVideo)?.attr.cover, replacementURL)
        assert.notEqual(readCover(coverNode(replacementVideo)).key, originalKey)
      }
      return
    }
    assert.equal(keyKept, true)
    assert.equal(activeTarget().src, recovered)
    if (targetIsLive) {
      assert.equal(page.data.item.livePhotos[1].video, liveVideo)
      assert.equal(page.data.item.livePhotos[1].duration, 4)
      assert.equal(component.retry(), undefined)
    } else {
      assert.equal(page.data.item.images[1].src, sharedImageURL)
      assert.equal(loadedAfterRead, successFirst)
      assert.equal(imageRetry(), undefined)
    }
  })
}

for (const transition of ['同地址普通图再次失败', '缺失实况封面恢复后普通图失败', '普通图恢复后实况封面失败']) {
  test(`第148轮和第213轮 ${transition}时通用重试使用原生按钮并忽略旧点击`, async t => {
    const [render] = compileTemplates(t, `${detailFile}.wxml`)
    const { page, takeURLs, requests, previews, momentReads } = await openCoverRetryDetail({
      signed: transition !== '缺失实况封面恢复后普通图失败', imageIDs: [healthy, broken],
    })
    const tree = () => render(page.data)
    const findBinding = (binding, handler) => nodes(tree()).find(node => node.attr?.[binding] === handler)
    const banner = () => findBinding('bindtap', 'onRetryMedia')
    const imageNode = index => withClass(tree(), 'gallery__item')[index].children.flatMap(nodes)
      .find(node => node.attr?.binderror === 'onMediaError')
    const imageRetry = () => withClass(tree(), 'gallery__retry')[0]
    const initialImage = imageNode(1)
    const initialImageURL = initialImage.attr['data-src']
    const missingCoverRetry = findBinding('bindtap', 'onRetryMissingLiveCover')
    if (!missingCoverRetry) dispatch(page, initialImage, 'binderror')
    const oldBanner = banner()
    const oldImageRetry = imageRetry()
    const firstRetry = missingCoverRetry
      ? dispatch(page, missingCoverRetry, 'bindtap')
      : dispatch(page, oldImageRetry, 'catchtap')
    const coverURL = '/bad-live.jpg'
    if (missingCoverRetry) takeURLs(liveCover).resolve({ [liveCover]: coverURL })
    else takeURLs(broken).resolve({ [broken]: initialImageURL })
    await firstRetry
    assert.equal(banner(), undefined)

    const component = nodes(tree()).find(node => node.attr?.['bind:covererror'] === 'onLiveCoverError')
    const nextFile = transition === '普通图恢复后实况封面失败' ? liveCover : broken
    if (nextFile === liveCover) {
      assert.equal(component.attr.cover, coverURL)
      // 自定义组件的 coverKey 属性由微信按 Number 类型传入。
      const key = Number(component.attr['cover-key'] ?? component.attr.coverKey)
      assert.equal(key, page.data.item.livePhotos[0].cover.key, JSON.stringify(component.attr))
      page[component.attr['bind:covererror']]({ detail: { key, src: component.attr.cover } })
    } else {
      assert.equal(imageNode(1).attr['data-src'], initialImageURL)
      dispatch(page, imageNode(1), 'binderror')
    }
    const currentBanner = banner()
    assert.ok(currentBanner)
    if (missingCoverRetry) await dispatch(page, missingCoverRetry, 'bindtap')
    if (oldImageRetry) await dispatch(page, oldImageRetry, 'catchtap')
    assert.equal(requests.length, 0, '已恢复的单项按钮不会重签')

    const before = structuredClone(page.data)
    const ignored = dispatch(page, oldBanner, 'bindtap')
    const extraRequests = requests.map(request => Array.from(request.ids))
    for (const request of requests.splice(0)) request.resolve({})
    await ignored
    t.diagnostic(`旧通用按钮额外签名 ${extraRequests.length} 次 ${JSON.stringify(extraRequests)}`)
    assert.deepEqual(extraRequests, [], '旧通用按钮不能重试当前失败项')
    assert.deepEqual(structuredClone(page.data), before)

    const currentRetry = dispatch(page, currentBanner, 'bindtap')
    await dispatch(page, currentBanner, 'bindtap')
    const recovered = '/recovered.jpg'
    takeURLs(nextFile).resolve({ [nextFile]: recovered })
    await currentRetry
    assert.equal(requests.length, 0, '当前通用按钮连点只重签目标一次')
    assert.equal(banner(), undefined)
    assert.equal(nextFile === liveCover ? page.data.item.livePhotos[0].cover.src : imageNode(1).attr['data-src'], recovered)
    assert.equal(previews.length, 0)
    assert.deepEqual(momentReads, ['a'])
    assert.equal(oldBanner.tag, 'wx-button')
    assert.equal(currentBanner.tag, 'wx-button')
  })
}

test('#68 海报签名或渲染单独失败时只重试海报，保留播放器', async () => {
  const { page, comments, adjacent, takeURLs, invalidated } = mount({ cover: true })
  comments.resolve([])
  adjacent.resolve(neighbors)
  const opening = page.onLoad({ id: 'a' })
  await flush()
  takeURLs(healthy, broken, missing, video, poster).resolve({ [missing]: '/ok.jpg' })
  await opening
  assert.equal(page.data.videoCoverFailed, true)
  assert.equal(page.data.mediaError, '')
  assert.match(template, /wx:if="{{videoCoverFailed}}"[^>]+bindtap="onRetryVideoCover"/)
  assert.match(template, /data-key="{{poster.key}}"[^>]+binderror="onMediaError"/)
  const playingVideo = page.data.item.videos
  const first = page.onRetryVideoCover(event(page.data.item.videoCover))
  takeURLs(poster).resolve({ [poster]: 'https://media.test/poster.jpg' })
  await first
  const badPoster = page.data.item.videoCover
  assert.equal(page.data.videoCoverFailed, false)
  page.onMediaError(event(badPoster))
  assert.equal(page.data.videoCoverFailed, true)
  assert.equal(page.data.mediaError, '')
  assert.deepEqual(invalidated, [poster])
  const second = page.onRetryVideoCover(event(badPoster))
  takeURLs(poster).resolve({ [poster]: 'https://media.test/new-poster.jpg' })
  await second
  assert.equal(page.data.videoCoverFailed, false)
  assert.equal(page.data.item.videoCover.src, 'https://media.test/new-poster.jpg')
  assert.strictEqual(page.data.item.videos, playingVideo)
  page.onMediaError(event(badPoster))
  assert.equal(page.data.videoCoverFailed, false)
  assert.deepEqual(invalidated, [poster])
})
