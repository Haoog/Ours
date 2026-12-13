const assert = require('node:assert/strict')
const { execFileSync } = require('node:child_process')
const fs = require('node:fs')
const http = require('node:http')
const { EventEmitter, once } = require('node:events')
const path = require('node:path')
const test = require('node:test')
const { isDeepStrictEqual } = require('node:util')
const vm = require('node:vm')
const ts = require('typescript')
const { loadCuratedSheet } = require('./curated-sheet-fixture.cjs')
const { chooseComposeExit, exitBinding, mockComposeExitSheets } = require('./compose-exit-fixture.cjs')
const { loadCloud, post } = require('./verify-map-boundaries.cjs')

const files = [
  'app.ts', 'services/cloud-api.ts', 'services/store.ts', 'services/media-upload.ts', 'services/session.ts', 'services/page-boot.ts',
  'services/moments-list-state.ts', 'services/date.ts', 'services/compose-draft.ts', 'utils/moment-time.ts', 'utils/truncate-text.ts',
  'services/format.ts', 'pages/compose/compose.ts', 'pages/compose/compose-store.ts', 'pages/compose/compose-draft-writer.ts', 'pages/moment-detail/moment-detail.ts', 'pages/moments/moments.ts',
  'utils/cloud-url-cache.ts', 'utils/tags.ts', 'pages/moment-detail/detail-store.ts',
]
const sources = new Map(files.map(file => [file, ts.transpileModule(
  fs.readFileSync(path.join(__dirname, '../miniprogram', file), 'utf8'),
  { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } },
).outputText]))
const template = fs.readFileSync(path.join(__dirname, '../miniprogram/pages/moment-detail/moment-detail.wxml'), 'utf8')
const flush = () => new Promise(resolve => setImmediate(resolve))
const ready = { status: 'ready', openid: 'partner', role: 'B', couple: { id: 'test-space' } }
const route = { id: 'test-moment', tag: 'travel' }
const neighbors = { prevId: null, nextId: 'next-moment', index: 1, total: 2 }

function deferred() {
  let resolve, reject
  const promise = new Promise((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}

const moment = (id, authorRole = 'B', images = []) => ({ id, content: `正文 ${id}`, authorRole, images, createdAt: 1767225600000 })

function mount({
  cached = null, getNeighbors = async () => neighbors,
  getMoment = async id => moment(id), listComments = async () => [], resolveCloudUrls,
  deleteMoment, delayRender = false, invokeCloud, navigateTo, openerChannel, timelineStore = {}, clock = Date,
  cloudTimer = setTimeout, mergeCloudReads = false, timelineTags = [], switchTab, showModal,
  timelineTimer = () => 1, mediaCloud, previewImage, pageScroll, clipboard, aggregate = false,
} = {}) {
  const requests = []
  const redirects = []
  const detailReads = []
  const neighborReads = []
  const patches = []
  const renderCallbacks = []
  const shareMenus = []
  const scrolls = []
  const modals = []
  const edits = []
  const deletes = []
  const exits = []
  const toasts = []
  const cloudCalls = []
  let staleMarks = 0
  const storage = new Map(cached ? [['OURS_SESSION_V1', cached]] : [])
  let bootWaits = 0
  let app, page, networkChange, back
  const wx = {
    cloud: {
      init() {},
      async callFunction({ name, data: { action, payload } }) {
        assert.equal(name, 'ours')
        cloudCalls.push({ action, payload: structuredClone(payload) })
        return { result: await invokeCloud(action, payload) }
      },
      ...mediaCloud,
    },
    previewImage,
    onNetworkStatusChange: callback => { networkChange = callback },
    getStorageSync: key => storage.get(key),
    setStorageSync: (key, value) => storage.set(key, value),
    removeStorageSync: key => storage.delete(key),
    reLaunch: ({ url, success }) => { redirects.push(url); success?.() },
    showShareMenu: ({ menus }) => shareMenus.push(['show', ...menus]),
    hideShareMenu: ({ menus }) => shareMenus.push(['hide', ...menus]),
    showModal: modal => {
      modals.push(modal)
      showModal?.(modal)
    },
    navigateTo: options => {
      edits.push(options.url)
      if (navigateTo) navigateTo(options)
      else options.complete?.({ errMsg: 'navigateTo:ok' })
    },
    async navigateBack() { exits.push('back'); return back?.() },
    switchTab: options => {
      exits.push(options.url)
      if (switchTab) switchTab(options)
      else options.success?.({ errMsg: 'switchTab:ok' })
    },
    showToast: ({ title }) => toasts.push(title),
    stopPullDownRefresh() {},
    pageScrollTo({ success, fail, complete, ...options }) {
      scrolls.push(structuredClone(options))
      if (pageScroll) pageScroll({ ...options, success, fail, complete })
      else success?.({ errMsg: 'pageScrollTo:ok' })
    },
    setClipboardData: clipboard,
  }
  function load(file, modules, globals = {}) {
    const exports = {}
    vm.runInNewContext(sources.get(file), {
      exports, wx, Date: clock, ...globals,
      require(id) {
        if (id === '../../utils/curated-sheet') return loadCuratedSheet(wx)
        assert.ok(Object.hasOwn(modules, id), `Unexpected dependency ${id} in ${file}`)
        return modules[id]
      },
    }, { filename: file })
    return exports
  }
  const cloudApi = invokeCloud && load('services/cloud-api.ts', {}, {
    Error, setTimeout: cloudTimer, clearTimeout,
    getCurrentPages: () => mergeCloudReads && page ? [page] : [],
  })
  const session = load('services/session.ts', {
    './cloud-api': {
      registerCloudReadScope: mergeCloudReads ? cloudApi.registerCloudReadScope : undefined,
      callOurs(action) {
        assert.equal(action, 'bootstrap')
        return new Promise((resolve, reject) => requests.push({ resolve, reject }))
      },
    },
  })
  const appModule = load('app.ts', {
    './config/env': { CLOUD_ENV_ID: 'local-stub' },
    './services/session': session,
    './services/compose-draft': { invalidateComposeDraftCheckCache() {} },
    './services/theme': { applyThemeChrome() {} },
    './services/upload-cleanup': { async retryUploadCleanup() {} },
  }, {
    App(definition) { app = definition },
    getApp: () => app,
    getCurrentPages: () => [{ route: 'pages/moment-detail/moment-detail' }],
  })
  const waitBoot = app.waitBoot.bind(app)
  app.waitBoot = () => {
    bootWaits++
    return waitBoot()
  }
  const pageBoot = load('services/page-boot.ts', { '../app': appModule, './session': session })
  const listState = load('services/moments-list-state.ts', {
    './moments-feed-cache': { invalidateMomentsFeedPrefetch() { staleMarks++ } },
  })
  const dates = load('services/date.ts', {})
  const timing = load('utils/moment-time.ts', { '../services/date': dates })
  const tags = load('utils/tags.ts', {})
  const getIdentity = () => ({ openid: session.requireSession().openid, role: session.requireSession().role })
  const getCouple = () => session.getSession()?.couple ?? null
  const mediaCache = mediaCloud ? load('utils/cloud-url-cache.ts', { '../services/session': session }, {
    setTimeout: () => 1, clearTimeout() {},
  }) : { resolveCloudUrls }
  const mediaUpload = invokeCloud && load('services/media-upload.ts', {})
  const store = invokeCloud && load('services/store.ts', {
    './cloud-api': cloudApi,
    './session': session, './media-upload': mediaUpload,
    './upload-cleanup': {}, '../utils/cloud-url-cache': mediaCache, '../utils/async-pool': {}, './date': dates,
    '../utils/truncate-text': load('utils/truncate-text.ts', {}),
  }, { Error })
  const composeStore = invokeCloud && load('pages/compose/compose-store.ts', {
    '../../services/cloud-api': cloudApi, '../../services/session': session, '../../services/store': store,
    '../../services/media-upload': mediaUpload, '../../services/upload-cleanup': {}, '../../utils/async-pool': {},
  }, { Error })
  const detailStore = invokeCloud && load('pages/moment-detail/detail-store.ts', {
    '../../services/cloud-api': cloudApi, '../../services/session': session, '../../services/store': store,
    '../../utils/cloud-url-cache': mediaCache,
  }, { Error })
  let detailDefinition
  load('pages/moment-detail/moment-detail.ts', {
    '../../app': appModule,
    '../../services/page-boot': pageBoot,
    '../../services/session': session,
    '../../utils/haptics': { lightHaptic() {} },
    '../../services/theme': { getThemeStyle: () => '', syncTheme() {} },
    '../../services/store': {
      getIdentity, getCouple,
      peekCachedUrl: store?.peekCachedUrl,
      getAnniversaryScope: () => JSON.stringify([getIdentity().openid, getCouple()?.id]),
      getMoment(id, options) {
        detailReads.push(id)
        return store ? store.getMoment(id, options) : getMoment(id)
      },
      listMomentsPage: store?.listMomentsPage,
      getMomentLikes: aggregate ? store.getMomentLikes : async () => ({ count: 1, likedByB: true }),
    },
    './detail-store': {
      getMomentDetail: aggregate ? detailStore.getMomentDetail : undefined,
      commentDraftKey: id => {
        const { openid, coupleId } = session.requireSession()
        return JSON.stringify([openid, coupleId, id])
      },
      listCommentsPage: aggregate ? detailStore.listCommentsPage : async id => ({ items: await listComments(id), nextCursor: null }),
      getMomentNeighbors(id, tag, hint, options) {
        neighborReads.push([id, tag])
        return getNeighbors ? getNeighbors(id, tag) : detailStore.getMomentNeighbors(id, tag, hint, options)
      },
      deleteMoment(id, options) {
        deletes.push(id)
        return deleteMoment ? deleteMoment(id) : detailStore?.deleteMoment(id, options)
      },
    },
    '../../services/format': load('services/format.ts', {}, { Date: clock }),
    '../../utils/moment-time': timing,
    '../../utils/tags': tags,
    '../../services/moments-list-state': listState,
    '../../utils/cloud-url-cache': mediaCache,
  }, { Page(definition) { detailDefinition = definition }, Error, setTimeout, clearTimeout })
  function mountDetail(channel = openerChannel) {
    const detail = {
      ...detailDefinition, data: structuredClone(detailDefinition.data),
      pendingCommentWrites: new Map(), pendingLikeWrites: new Map(),
    }
    if (channel) detail.getOpenerEventChannel = () => channel
    detail.setData = (patch, onRender) => {
      patches.push(patch)
      for (const [key, value] of Object.entries(patch)) {
        const fields = key.split('.')
        const target = fields.slice(0, -1).reduce((obj, field) => obj[field], detail.data)
        target[fields.at(-1)] = value
      }
      if (onRender && delayRender) renderCallbacks.push(onRender)
      else onRender?.()
    }
    return detail
  }
  page = mountDetail()
  function mountTimeline() {
    let timeline
    load('pages/moments/moments.ts', {
      '../../utils/haptics': { lightHaptic() {} },
      '../../services/store': { ...store, getIdentity, getCouple, ...timelineStore },
      '../../services/cloud-api': { getHomeWriteRevision: () => 0 },
      '../../utils/cloud-url-cache': mediaCache,
      '../../services/session': session, '../../services/page-boot': pageBoot,
      '../../services/moments-list-state': listState,
      '../../services/moments-feed-cache': {
        invalidateMomentsFeedPrefetch() {}, feedCacheKey: () => '', takePrefetchedFeed: async () => null,
      },
      '../../services/theme': { getThemeStyle: () => '', getThemeId: () => '', syncTheme() {} },
      '../../utils/tags': { tagLabel: () => '', MOMENT_TAG_FILTERS: timelineTags },
      '../../utils/moments-timeline': {
        buildTimelineRows: items => items.map(item => ({
          key: item.id, type: 'moment', scene: { ...item, location: item.location?.name ?? '' },
        })),
        scenesFromMoments: items => items.map(({ id, content }) => ({ id, content })),
      },
      '../../utils/moment-time': timing, '../../services/date': dates,
      '../../utils/place-labels': load('utils/place-labels.ts', {}),
    }, { Page(definition) { timeline = definition }, Error, setTimeout: timelineTimer, clearTimeout() {} })
    timeline.setData = (patch, onRender) => {
      for (const [key, value] of Object.entries(patch)) {
        const row = /^rows\[(\d+)\]$/.exec(key)
        if (row) timeline.data.rows[Number(row[1])] = value
        else timeline.data[key] = value
      }
      onRender?.()
    }
    return timeline
  }
  const composeDraft = load('services/compose-draft.ts', { './session': session, './date': dates })
  const composeDraftWriter = load('pages/compose/compose-draft-writer.ts', {
    '../../services/date': dates, '../../services/compose-draft': composeDraft,
  })
  function mountCompose({ getMoment = store?.getMoment, updateMoment = composeStore?.updateMoment, addMoment,
    navigateBack, chooseLocation, tags = [], useRealDraft = false }) {
    let compose
    back = navigateBack
    if (useRealDraft) Object.assign(wx, { env: { USER_DATA_PATH: '/synthetic' }, getFileSystemManager: () => ({}) })
    Object.assign(wx, {
      chooseLocation,
      getSystemInfoSync: () => ({ platform: 'ios' }),
      setNavigationBarTitle() {},
    })
    load('pages/compose/compose.ts', {
      '../../app': appModule,
      '../../services/page-boot': pageBoot,
      '../../services/session': session,
      '../../services/store': { getIdentity, getCouple, getMoment },
      './compose-store': { updateMoment, addMoment },
      '../../services/compose-draft': useRealDraft ? composeDraft : {
        newPublishId: () => 'synthetic-edit', readComposeDraft: () => null,
        waitForComposeDraftSave: async () => {}, saveComposeDraft: async () => {}, clearComposeDraft() {},
      },
      './compose-draft-writer': useRealDraft ? composeDraftWriter : {
        newPublishId: () => 'synthetic-edit', saveComposeDraft: async () => {}, clearComposeDraft() {},
        hasLegacyComposeDraft: () => false, hasUnavailableComposeDraftMedia: () => false,
        recoverComposeDraftPhoto: (_id, src) => src, protectComposePublishRequest() {},
        captureLateComposeVoice() {}, importLegacyComposeDraft: async () => null, queueUnchangedComposeDraftRemoval() {},
      },
      '../../services/date': dates,
      '../../utils/moment-time': timing,
      '../../utils/haptics': { lightHaptic() {} },
    '../../services/theme': { getThemeStyle: () => '', syncTheme() {} },
      '../../services/moments-list-state': listState,
      '../../services/moments-feed-cache': { feedCacheKey: () => '', prefetchMomentsFeed() {} },
      '../../utils/cloud-url-cache': {}, './live-photo-util': {},
      '../../utils/tags': { MOMENT_TAG_POST: tags },
    }, { Page(definition) { compose = definition }, Error, setTimeout: () => 1, clearTimeout() {} })
    mockComposeExitSheets(compose, wx)
    compose.setData = patch => Object.assign(compose.data, patch)
    return compose
  }
  function takeBootstrap() {
    assert.equal(requests.length, 1, 'expected exactly one pending session request')
    return requests.shift()
  }
  function launch() {
    app.onLaunch({})
    return takeBootstrap()
  }
  return {
    page, session, store, mountDetail, mountTimeline, mountCompose, composeDraft, cloudCalls, requests, redirects, detailReads, neighborReads, patches, launch, takeBootstrap,
    renderCallbacks, shareMenus, scrolls, modals, edits, deletes, exits, toasts, mediaCache, takeMomentsContext: listState.takeMomentsContext,
    openMomentsContext: listState.openMomentsContext,
    staleMarks: () => staleMarks, peekListStale: listState.peekMomentsListStale, bootWaits: () => bootWaits,
    reconnect: () => networkChange({ isConnected: true }),
    navigateBack: () => wx.navigateBack(), onBack: callback => { back = callback },
  }
}

test('P2-C 首开和翻页各只发聚合请求，签名与缓存直接进入首帧', async t => {
  const target = neighbors.nextId
  const signed = 'cloud://fixture/moments/test-space/original.jpg'
  const warm = 'cloud://fixture/moments/test-space/warm.jpg'
  const signedUrl = 'https://media.test/original.jpg'
  const warmUrl = 'https://media.test/warm.jpg'
  const timelineOriginal = 'cloud://fixture/moments/test-space/timeline.jpg'
  const timelineUrl = 'https://media.test/timeline.jpg'
  const thumbnail = 'cloud://fixture/moments/test-space/previews/thumb.jpg'
  const thumbnailUrl = 'https://media.test/thumb.jpg'
  const f = mount({
    aggregate: true,
    mediaCloud: { getTempFileURL() { assert.fail('signed and cached media must not be requested again') } },
    async invokeCloud(action, payload) {
      if (action === 'listMoments' && payload.recentPreview) return { ok: true, data: { items: [
        { id: 'warm', coverFileID: warm, coverSource: warmUrl },
        { id: 'preview', coverFileID: thumbnail, coverSource: thumbnailUrl, coverOriginalSource: signed },
      ] } }
      if (action === 'listMoments') return { ok: true, data: { total: 1, hasMore: false, items: [{
        ...moment('timeline', 'B', [signed, timelineOriginal]), coverUrl: thumbnailUrl,
        previewImages: [thumbnailUrl, timelineUrl], storedPreviewURLs: [thumbnailUrl], previewOriginals: { [thumbnailUrl]: signed },
      }] } }
      assert.equal(action, 'getMomentDetail')
      const first = payload.momentId === route.id
      assert.equal(payload.includeNeighbors, true)
      assert.equal(payload.filters.tag, 'travel')
      return { ok: true, data: {
        moment: moment(payload.momentId, 'B', first ? [signed, warm] : [warm]),
        comments: { items: [{ id: `comment-${payload.momentId}`, authorRole: 'A', content: '已确认的留言', createdAt: 1 }], nextCursor: null },
        likes: { count: 2, likedByB: true, likedByA: true },
        neighbors: first ? neighbors : { prevId: route.id, nextId: null, index: 2, total: 2 },
        signedMediaUrls: first ? { [signed]: signedUrl } : {},
      } }
    },
  })
  f.launch().resolve(ready)
  await flush()
  await f.store.listHomeRecentMoments()
  await f.store.listMomentsPage()
  assert.equal(f.mediaCache.peekCachedUrl(warm), warmUrl)
  assert.equal(f.mediaCache.peekCachedUrl(timelineOriginal), timelineUrl)
  assert.equal(f.mediaCache.peekCachedUrl(signed), '')
  assert.equal(f.mediaCache.peekCachedUrl(thumbnail), '')
  f.cloudCalls.length = 0
  await f.page.onLoad(route)
  t.after(() => f.page.onUnload())
  const first = f.patches.find(patch => patch.item?.id === route.id)
  assert.deepEqual(Array.from(first.item.images, image => image.src), [signedUrl, warmUrl])
  assert.equal(first.mediaLoading, false)
  assert.equal(f.page.data.comments[0].id, `comment-${route.id}`)
  assert.equal(f.page.data.likeCount, 2)
  assert.equal(f.mediaCache.peekCachedUrl(signed), signedUrl)
  assert.deepEqual(f.cloudCalls.map(call => call.action), ['getMomentDetail'])
  await f.page.onTapNext()
  const next = f.patches.find(patch => patch.item?.id === target)
  assert.equal(next.item.images[0].src, warmUrl)
  assert.equal(f.page.data.comments[0].id, `comment-${target}`)
  assert.deepEqual(f.cloudCalls.map(call => [call.action, call.payload.momentId]),
    [['getMomentDetail', route.id], ['getMomentDetail', target]])
})

test('聚合翻页的相邻数据局部失败时保留下一条入口，重试成功后翻页', async t => {
  const target = neighbors.nextId
  let attempts = 0
  const f = mount({ aggregate: true, async invokeCloud(action, { momentId }) {
    assert.equal(action, 'getMomentDetail')
    return { ok: true, data: {
      moment: moment(momentId), comments: { items: [], nextCursor: null }, likes: { count: 0 }, signedMediaUrls: {},
      neighbors: momentId === route.id ? neighbors : (++attempts === 1 ? null : { prevId: route.id, nextId: null, index: 2, total: 2 }),
    } }
  } })
  f.launch().resolve(ready)
  await f.page.onLoad(route)
  t.after(() => f.page.onUnload())
  const { prevId, nextId } = f.page.data
  assert.equal(nextId, target)
  await f.page.onTapNext()
  assert.equal(f.page.data.item.id, route.id)
  assert.equal(f.page.data.neighborNavigationStatus, 'error')
  assert.equal(f.page.data.prevId, prevId)
  assert.equal(f.page.data.nextId, nextId)
  await f.page.onTapNext()
  assert.equal(f.page.data.item.id, target)
  assert.equal(f.page.data.neighborNavigationStatus, 'idle')
  assert.equal(attempts, 2)
})

test('P2-C 旧云翻页并行读取详情和邻条，确认可互动后才读取留言与点赞', async t => {
  const target = neighbors.nextId
  const targetMoment = deferred()
  const targetNeighbors = deferred()
  const f = mount({ aggregate: true, getNeighbors: null, async invokeCloud(action, { momentId }) {
    switch (action) {
      case 'getMomentDetail': return { ok: false, error: '未知 action: getMomentDetail' }
      case 'getMoment': return momentId === target ? targetMoment.promise : { ok: true, data: moment(momentId) }
      case 'getMomentNeighbors': return momentId === target ? targetNeighbors.promise : { ok: true, data: neighbors }
      case 'getMomentLikes': return { ok: true, data: { count: 1, likedByB: true } }
      case 'listCommentsPage': return { ok: true, data: { items: [], nextCursor: null } }
      default: assert.fail(`Unexpected action ${action}`)
    }
  } })
  f.launch().resolve(ready)
  await f.page.onLoad(route)
  t.after(() => f.page.onUnload())
  assert.equal(f.page.data.item.id, route.id)
  f.cloudCalls.length = 0
  const moving = f.page.onTapNext()
  await flush()
  assert.deepEqual(f.cloudCalls.map(call => call.action).sort(),
    ['getMoment', 'getMomentDetail', 'getMomentNeighbors'])
  targetMoment.resolve({ ok: true, data: moment(target) })
  targetNeighbors.resolve({ ok: true, data: { prevId: route.id, nextId: null, index: 2, total: 2 } })
  await moving
  assert.equal(f.page.data.item.id, target)
  assert.deepEqual(f.cloudCalls.map(call => call.action).sort(),
    ['getMoment', 'getMomentDetail', 'getMomentLikes', 'getMomentNeighbors', 'listCommentsPage'])
})

const thisDay = new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 10)
const sameDay = id => ({ ...moment(id), momentDate: `2020-${thisDay.slice(5)}` })
const sceneTap = (timeline, id, detailScope) => timeline.onTapScene({ currentTarget: { dataset: { id, detailScope } } })

async function mountOnThisDay({ order = 'listener-first', ids = ['first', 'second'], getMoment, getNeighbors, clock,
  invokeCloud, mergeCloudReads, renderTimeline } = {}) {
  const channel = new EventEmitter()
  let queued
  const events = {
    emit(name, context) {
      if (name === 'onThisDayContext' && channel.listenerCount(name) === 0) queued = context
      else channel.emit(name, context)
    },
    on(name, listener) {
      channel.on(name, listener)
      if (name === 'onThisDayContext' && queued) {
        const context = queued
        queued = undefined
        channel.emit(name, context)
      }
    },
    off: (name, listener) => channel.off(name, listener),
  }
  let navigation
  const f = mount({
    getMoment: getMoment ?? (async id => id === 'ordinary' ? { ...moment(id), momentDate: thisDay } : sameDay(id)),
    getNeighbors, openerChannel: events, clock, invokeCloud, mergeCloudReads,
    navigateTo: options => { navigation = options },
    timelineStore: {
      getOnThisDayMoments: async () => ids.map(sameDay),
      getMomentsBriefStats: async () => ({ total: 3 }),
      listMomentsPage: async () => ({ items: [sameDay('first'), moment('ordinary'), sameDay('second')], total: 3 }),
    },
  })
  f.launch().resolve({ ...ready, couple: { ...ready.couple, startDate: '2024-01-01' } })
  await flush()
  const timeline = f.mountTimeline()
  await timeline.onShow()
  assert.deepEqual(Array.from(timeline.data.onThisDay, scene => scene.id), ids)
  const start = (scope = 'onThisDay', id = ids[0]) => {
    if (renderTimeline) tap(timeline, renderTimeline(timeline.data), 'onTapScene', 'id', id)
    else sceneTap(timeline, id, scope)
    assert.ok(navigation)
    for (const [name, handler] of Object.entries(navigation.events)) events.on(name, handler)
    const route = Object.fromEntries(new URL(navigation.url, 'https://test.invalid').searchParams)
    if (order === 'emit-first') navigation.success({ eventChannel: events })
    const opened = [f.page.onLoad(route), f.page.onShow()]
    return {
      opened,
      deliver: () => navigation.success({ eventChannel: events }),
    }
  }
  return { ...f, timeline, events, start }
}

for (const order of ['emit-first', 'listener-first']) {
  test(`那年今日按卡片顺序翻页，EventChannel ${order}`, async () => {
    const f = await mountOnThisDay({ order })
    const { page } = f
    const { opened, deliver } = f.start()
    if (order === 'listener-first') {
      await Promise.all(opened)
      assert.deepEqual(f.detailReads, ['first'])
      assert.equal(page.data.item.id, 'first')
      assert.equal(page.data.nextId, '')
      assert.equal(page.data.navTotal, 0)
      await page.onTapNext()
      assert.deepEqual(f.detailReads, ['first'])
      assert.deepEqual(f.neighborReads, [])
      deliver()
    }
    await Promise.all(opened)
    await flush()
    assert.match(f.edits[0], /id=first&fromOnThisDay=1$/)
    assert.deepEqual(f.detailReads, ['first'])
    assert.equal(page.data.prevId, '')
    assert.equal(page.data.nextId, 'second')
    assert.equal(page.data.navIndex, 1)
    assert.equal(page.data.navTotal, 2)
    await page.onTapNext()
    assert.equal(page.data.item.id, 'second', 'one tap from the first same-day detail')
    assert.equal(page.data.nextId, '')
    assert.equal(page.data.navIndex, 2)
    assert.deepEqual(f.detailReads, ['first', 'second'])
    assert.deepEqual(f.neighborReads, [])
    assert.equal(f.edits.length, 1, 'same page stack, one original timeline entry')
    await page.onTapPrev()
    assert.equal(page.data.item.id, 'first')
    page.onUnload()
    assert.equal(f.timeline.detailChannel, null)
  })
}

const restoredRoute = { id: 'first', fromOnThisDay: '1' }

for (const openerChannel of [undefined, new EventEmitter()]) {
  test(`恢复同日详情缺少来源事件（${openerChannel ? '空通道' : '无通道'}）仍按 id 打开`, async () => {
    const f = mount({ openerChannel, getMoment: async id => id === 'first' ? sameDay(id) : null })
    f.launch().resolve(ready)
    await Promise.all([f.page.onLoad(restoredRoute), f.page.onShow()])
    assert.equal(f.page.data.loading, false)
    assert.equal(f.page.data.loadError, '')
    assert.equal(f.page.data.item?.id, 'first')
    assert.equal(f.page.data.liked, true)
    assert.equal(f.page.data.commentsStatus, 'empty')
    assert.equal(f.page.data.navTotal, 0)
    await f.page.onTapNext()
    assert.deepEqual(f.detailReads, ['first'])
    assert.deepEqual(f.neighborReads, [])
    f.page.onUnload()
    assert.equal(openerChannel?.listenerCount('onThisDayContext') ?? 0, 0)
  })
}

function bootFailureClock() {
  let now = Date.now()
  return {
    clock: class extends Date { static now() { return now } },
    expireFailure() { now += 2_501 },
  }
}

test('恢复同日详情断网后可用原链接重试，晚到来源复用已加载的详情', async () => {
  const openerChannel = new EventEmitter()
  const { clock, expireFailure } = bootFailureClock()
  const f = mount({ clock, openerChannel, getMoment: async id => sameDay(id) })
  f.launch().reject(new Error('boot offline'))
  await Promise.all([f.page.onLoad(restoredRoute), f.page.onShow()])
  assert.equal(f.requests.length, 0)
  expireFailure()
  assert.match(f.page.data.loadError, /连不上/)
  assert.deepEqual(f.detailReads, [])
  const retry = tap(f.page, renderCompiledPage('moment-detail')(f.page.data), 'onRetry')
  await flush()
  f.takeBootstrap().resolve(ready)
  await retry
  assert.equal(f.page.data.item?.id, 'first')
  assert.equal(f.page.data.navTotal, 0)
  openerChannel.emit('onThisDayContext', {
    owner: JSON.stringify([ready.openid, ready.role, ready.couple.id]), date: thisDay, ids: ['first', 'second'],
  })
  assert.equal(f.page.data.nextId, 'second')
  assert.deepEqual(f.detailReads, ['first'])
  assert.deepEqual(f.neighborReads, [])
})

test('真实入口跨过北京时间午夜，详情请求期间送达的事件沿用原快照日期', async () => {
  let now = Date.parse(`${thisDay}T15:59:59Z`)
  class Clock extends Date {
    constructor(...args) { super(...(args.length ? args : [now])) }
    static now() { return now }
  }
  const first = deferred()
  const f = await mountOnThisDay({ clock: Clock, getMoment: async id => id === 'first' ? first.promise : sameDay(id) })
  const { opened, deliver } = f.start()
  await flush()
  assert.deepEqual(f.detailReads, ['first'])
  now += 2_000
  sceneTap(f.timeline, 'first', 'onThisDay')
  assert.equal(f.edits.length, 1, 'the stale timeline card cannot open a new detail after midnight')
  deliver()
  assert.equal(f.page.data.navTotal, 0)
  first.resolve(sameDay('first'))
  await Promise.all(opened)
  assert.equal(f.page.data.item?.content, sameDay('first').content)
  assert.equal(f.page.data.nextId, 'second')
  await f.page.onTapNext()
  assert.equal(f.page.data.item?.id, 'second')
  assert.deepEqual(f.detailReads, ['first', 'second'])
  assert.deepEqual(f.neighborReads, [])
})

test('坏事件和其他空间的事件不会占用来源，合法晚到事件仍校验当前回忆是否同日', async () => {
  const openerChannel = new EventEmitter()
  const f = mount({ openerChannel, getMoment: async id => ({ ...moment(id), momentDate: thisDay }) })
  const owner = JSON.stringify([ready.openid, ready.role, ready.couple.id])
  const context = { owner, date: thisDay, ids: ['first', 'second'] }
  const foreign = { ...context, owner: JSON.stringify([ready.openid, ready.role, 'other-space']) }
  const boot = f.launch()
  const opened = Promise.all([f.page.onLoad(restoredRoute), f.page.onShow()])
  openerChannel.emit('onThisDayContext', foreign)
  boot.resolve(ready)
  await opened
  assert.equal(f.page.data.item?.id, 'first')
  for (const bad of [null, foreign, { ...context, date: '2026-02-30' }, { ...context, ids: ['second'] },
    { ...context, ids: ['first', 42] }]) {
    openerChannel.emit('onThisDayContext', bad)
    assert.equal(f.page.data.navTotal, 0)
    assert.equal(openerChannel.listenerCount('onThisDayContext'), 1)
  }
  openerChannel.emit('onThisDayContext', context)
  assert.equal(openerChannel.listenerCount('onThisDayContext'), 0)
  assert.equal(f.page.data.item?.id, 'first')
  assert.equal(f.page.data.navTotal, 0)
  await f.page.onTapNext()
  assert.deepEqual(f.detailReads, ['first'])
  assert.deepEqual(f.neighborReads, [])
})

test('普通时间线保留全局邻条，原来需要返回后再点同日卡片', async () => {
  const f = await mountOnThisDay({ order: 'emit-first', getNeighbors: async id => ({
    ...neighbors, nextId: id === 'first' ? 'ordinary' : 'second',
  }) })
  await Promise.all(f.start('timeline').opened)
  assert.equal(f.page.data.nextId, 'ordinary')
  assert.doesNotMatch(f.edits[0], /fromOnThisDay/)
  // The old card used the same route as a regular timeline item.
  await f.navigateBack()
  f.page.onUnload()
  const reopened = await mountOnThisDay({ order: 'emit-first', getNeighbors: async () => ({
    prevId: 'ordinary', nextId: null, index: 3, total: 3,
  }) })
  await Promise.all(reopened.start('timeline', 'second').opened)
  assert.equal(reopened.page.data.item.id, 'second')
  assert.equal(f.exits.length + reopened.edits.length, 2)
  assert.deepEqual([...f.neighborReads, ...reopened.neighborReads], [['first', undefined], ['second', undefined]])
  await reopened.page.onTapPrev()
  assert.equal(reopened.page.data.item.id, 'ordinary')
})

test('同日快照只有一条时禁用翻页，返回刷新也不查询邻条', async () => {
  const f = await mountOnThisDay({ ids: ['first'], order: 'emit-first' })
  await Promise.all(f.start().opened)
  f.page.onHide()
  await f.page.onShow()
  assert.equal(f.page.data.navTotal, 1)
  assert.equal(f.page.data.prevId, '')
  assert.equal(f.page.data.nextId, '')
  await f.page.onTapNext()
  assert.deepEqual(f.detailReads, ['first', 'first'])
  assert.deepEqual(f.neighborReads, [])
})

test('同日翻页跳过已删除和改期的候选，返回刷新后检查当前日期', async () => {
  let moved = false
  const f = await mountOnThisDay({
    ids: ['first', 'deleted', 'rescheduled', 'second'], order: 'emit-first',
    getMoment: async id => id === 'deleted' ? null : {
      ...sameDay(id), ...(id === 'rescheduled' || (id === 'second' && moved) ? { momentDate: thisDay } : {}),
    },
  })
  await Promise.all(f.start().opened)
  assert.deepEqual(f.detailReads, ['first'], 'no prefetch before a tap')
  await f.page.onTapNext()
  assert.deepEqual(f.detailReads, ['first', 'deleted', 'rescheduled', 'second'])
  assert.equal(f.page.data.item.id, 'second')
  assert.equal(f.page.data.navTotal, 2)
  assert.equal(f.page.data.prevId, 'first')
  f.page.onHide()
  moved = true
  await f.page.onShow()
  assert.equal(f.page.data.item.id, 'second')
  assert.equal(f.page.data.navTotal, 0)
  assert.deepEqual(f.neighborReads, [])
})

test('同日快照换空间后停用，旧时间线卡片也无法再打开详情', async () => {
  const f = await mountOnThisDay({ order: 'emit-first' })
  await Promise.all(f.start().opened)
  f.page.onHide()
  const syncing = f.session.syncSession(true)
  f.takeBootstrap().resolve({ ...ready, couple: { id: 'new-space' } })
  await syncing
  await f.page.onShow()
  assert.equal(f.page.data.found, false)
  assert.equal(f.page.data.item, null)
  assert.equal(f.page.data.navTotal, 0)
  await f.page.onShow()
  await f.page.onTapNext()
  assert.equal(f.page.data.item, null, 'an accepted context remains bound to its original space')
  sceneTap(f.timeline, 'first', 'onThisDay')
  assert.deepEqual(f.detailReads, ['first'])
  assert.deepEqual(f.neighborReads, [])
  assert.equal(f.edits.length, 1)
})

test('同日翻页遇到空间切换时丢弃已发出的详情响应', async () => {
  const pending = deferred()
  const f = await mountOnThisDay({ order: 'emit-first', getMoment: async id => id === 'second' ? pending.promise : sameDay(id) })
  await Promise.all(f.start().opened)
  const next = f.page.onTapNext()
  const syncing = f.session.syncSession(true)
  f.takeBootstrap().resolve({ ...ready, couple: { id: 'new-space' } })
  await syncing
  pending.resolve(sameDay('second'))
  await next
  assert.equal(f.page.momentId, 'first')
  await f.page.onShow()
  assert.equal(f.page.data.item, null)
  assert.deepEqual(f.detailReads, ['first', 'second'])
  assert.deepEqual(f.neighborReads, [])
})

const placePost = (id, latitude, name = '同名站', fields = {}) => post(id, latitude, latitude == null ? null : 121, {
  location: { latitude, longitude: latitude == null ? null : 121, name },
  authorRole: 'B', images: [], content: `到站 ${id}`, ...fields,
})
const placeRoute = id => ({ id })
const placeIds = page => Array.from(page.data.placeMemories.items, item => item.id)
const tapPlace = (page, id) => page.onTapPlaceMemory({ currentTarget: { dataset: { id, rowRevision: page.data.placeMemories.rowRevision } } })
const tapPlacePage = (page, actionRevision = page.data.placeMemories.actionRevision) =>
  page.onLoadPlaceMemories({ currentTarget: { dataset: { actionRevision } } })

async function openPlaceFixture(invokeCloud, id, { route = placeRoute(id), startDate, ...options } = {}) {
  const fixture = mount({ invokeCloud, ...options })
  fixture.launch().resolve({ ...ready, couple: { id: 'space', ...(startDate && { startDate }) } })
  await Promise.all([fixture.page.onLoad(route), fixture.page.onShow()])
  return fixture
}

const previousCloudRef = process.env.OURS_PREVIOUS_CLOUD_REF
for (const byName of [false, true]) {
  test(`上一版云：${byName ? '名称' : '坐标'}分组跨过第 2 页边界`, { skip: !previousCloudRef && '需要 OURS_PREVIOUS_CLOUD_REF' }, async () => {
    const sourceText = execFileSync('git', ['show', `${previousCloudRef}:cloudfunctions/ours/index.js`], {
      cwd: path.join(__dirname, '..'), encoding: 'utf8',
    })
    const latitude = byName ? null : 30
    const rows = ['z', 'y', 'x', 'w', 'v'].map(id => placePost(id, latitude, id === 'y' ? ' 同名站 ' : '同名站'))
    rows.push(placePost('wrong', 31), placePost('system', latitude, '同名站', { kind: 'system' }))
    if (byName) {
      // The old endpoint can only match an exact name. A trimmed-name group needs a paged scan.
      for (let i = 0; i < 16; i++) rows.push(placePost(`zy-${i}`, 31))
    } else {
      rows.push(placePost('name-only', null), placePost('u', 30, '旧招牌'))
    }
    const cloud = loadCloud(rows, [], { sourceText })
    const raw = await cloud.call('getMoment', { momentId: 'z' })
    assert.equal(raw.locationKey, undefined)
    const f = await openPlaceFixture(cloud.invoke, 'z')
    const { page } = f
    assert.equal(page.data.item.locationKey, byName ? 'name:同名站' : '30.0000,121.0000')
    assert.deepEqual(f.cloudCalls.map(({ action }) => action), ['getMoment'])
    await page.onTogglePlaceMemories()
    assert.deepEqual(placeIds(page), ['y', 'x'])
    if (!byName) rows.push(placePost('zz-new', 30))
    await tapPlacePage(page)
    assert.deepEqual(placeIds(page), ['y', 'x', 'w', 'v'])
    assert.equal(page.data.placeMemories.hasMore, !byName)
    if (!byName) {
      await tapPlacePage(page)
      assert.deepEqual(placeIds(page), ['y', 'x', 'w', 'v', 'u'])
    }
    await tapPlacePage(page)
    const requests = f.cloudCalls.slice(1)
    assert.deepEqual(requests.map(({ action }) => action), Array(byName ? 2 : 3).fill('listMoments'))
    if (byName) {
      assert.equal(requests[0].payload.cursor, null)
      assert.equal(requests[1].payload.cursor.id, 'wrong')
    } else {
      assert.deepEqual(requests.map(({ payload }) => payload.skip), [0, 3, 6])
      assert.ok(requests.every(({ payload }) => payload.locationKey === '30.0000,121.0000'))
    }
  })
}

test('编辑地点后隐藏返回期间，屏蔽旧行和旧续页，重开只请求新地点', async () => {
  const rows = ['z', 'y', 'x', 'w'].map(id => placePost(id, 30))
  rows.push(placePost('other', 31))
  const cloud = loadCloud(rows)
  const read = deferred()
  let returning = false
  const f = await openPlaceFixture(async (action, payload) => {
    if (returning && action === 'getMoment') await read.promise
    return cloud.invoke(action, payload)
  }, 'z')
  const { page } = f
  await page.onTogglePlaceMemories()
  assert.deepEqual(placeIds(page), ['y', 'x'])
  page.onTapEdit({ currentTarget: { dataset: { momentId: 'z', momentRevision: page.data.neighborMomentRevision } } })
  const oldActionRevision = page.data.placeMemories.actionRevision
  page.onHide()
  rows[0].location.latitude = 31
  rows[0].locationKey = '31.0000,121.0000'
  returning = true
  const showing = page.onShow()
  tapPlace(page, 'y')
  await tapPlacePage(page, oldActionRevision)
  read.resolve()
  await showing
  assert.deepEqual(f.edits, ['/pages/compose/compose?id=z'])
  assert.equal(page.data.item.locationKey, '31.0000,121.0000')
  assert.equal(page.data.placeMemories.expanded, false)
  await page.onTogglePlaceMemories()
  assert.deepEqual(placeIds(page), ['other'])
  assert.deepEqual(f.cloudCalls.map(({ action, payload }) => [action, payload.locationKey]), [
    ['getMoment', undefined], ['listMoments', '30.0000,121.0000'],
    ['getMoment', undefined], ['listMoments', '31.0000,121.0000'],
  ])
})

test('连续打开同地点回忆只占一个额外页面，返回原详情时复用已展开列表', async () => {
  const cloud = loadCloud([placePost('z', 30), placePost('y', 30)])
  const stack = [{ id: 'z' }]
  let pending
  const routeFor = url => Object.fromEntries(new URL(url, 'https://local.test').searchParams)
  const navigation = {
    navigateTo(options) {
      assert.equal(pending, undefined, '一次导航完成前忽略重复点击')
      pending = options
    },
  }
  const parent = await openPlaceFixture(cloud.invoke, 'z', navigation)
  await parent.page.onTogglePlaceMemories()
  tapPlace(parent.page, 'y')
  tapPlace(parent.page, 'y')
  pending.fail?.()
  pending.complete?.()
  pending = undefined
  assert.deepEqual(parent.toasts, ['未能打开这条回忆，请重试'])
  tapPlace(parent.page, 'y')
  stack.push(routeFor(pending.url))
  parent.page.onHide()
  pending.complete?.()
  pending = undefined
  const route = stack.at(-1)
  const child = await openPlaceFixture(cloud.invoke, route.id, { ...navigation, route })
  for (let i = 0; i < 12; i++) {
    const start = child.cloudCalls.length
    await child.page.onTogglePlaceMemories()
    const target = child.page.data.item.id === 'z' ? 'y' : 'z'
    await tapPlace(child.page, target)
    assert.equal(pending, undefined)
    assert.equal(stack.length, 2)
    assert.equal(child.page.data.item.id, target)
    assert.equal(child.page.data.placeMemories.expanded, false)
    assert.equal(child.page.onShareAppMessage({ from: 'menu' }).path, `/pages/moment-detail/moment-detail?id=${target}`)
    assert.equal(child.page.onShareTimeline, undefined)
    assert.deepEqual(child.cloudCalls.slice(start).map(({ action }) => action), ['listMoments', 'getMoment'])
  }
  child.page.onUnload()
  stack.pop()
  await parent.page.onShow()
  assert.equal(parent.page.data.item.id, stack[0].id)
  assert.deepEqual(placeIds(parent.page), ['y'])
  assert.deepEqual(parent.cloudCalls.map(({ action }) => action), ['getMoment', 'listMoments', 'getMoment'])
})

test('第337轮 同地点连续回看失败保留当前原文，重试成功后返回父列表', async () => {
  const render = renderCompiledPage('moment-detail')
  const cloud = loadCloud(['z', 'y', 'x'].map(id => placePost(id, 30)))
  const channel = new EventEmitter()
  let navigation
  const parent = await openPlaceFixture(cloud.invoke, 'z', {
    navigateTo(options) { navigation = options },
  })
  const click = (page, handler, id) => tap(page, render(page.data), handler, id === undefined ? undefined : 'id', id)
  await click(parent.page, 'onTogglePlaceMemories')
  click(parent.page, 'onTapPlaceMemory', 'y')
  const route = Object.fromEntries(new URL(navigation.url, 'https://local.test').searchParams)
  for (const [name, listener] of Object.entries(navigation.events)) channel.on(name, listener)
  parent.page.onHide()
  navigation.complete?.()

  const offline = deferred()
  let targetReads = 0
  const child = await openPlaceFixture(async (action, payload) => {
    if (action === 'getMoment' && payload.momentId === 'x' && ++targetReads === 1) {
      await offline.promise
      return { ok: false, message: '合成读取拒绝' }
    }
    return cloud.invoke(action, payload)
  }, route.id, { route, openerChannel: channel })
  const { page } = child
  await click(page, 'onTogglePlaceMemories')
  const row = findTap(render(page.data), 'onTapPlaceMemory', 'id', 'x')
  const opening = dispatchCompiled(page, row, 'bindtap')
  dispatchCompiled(page, row, 'bindtap')
  assert.match(JSON.stringify(render(page.data)), /正在打开/)
  offline.resolve()
  await opening
  assert.equal(page.data.item?.id, 'y', '读取失败后原文仍可回看')
  assert.equal(targetReads, 1)
  assert.deepEqual(placeIds(page), ['z', 'x'])
  const retry = findTap(render(page.data), 'onTapPlaceMemory', 'id', 'x')
  assert.match(JSON.stringify(retry), /打开失败，点此重试/)
  await click(page, 'onTapPlaceMemory', 'x')
  assert.equal(targetReads, 2, '每次有效点击仅一次目标详情读取')
  assert.equal(page.data.item?.id, 'x')
  page.onUnload()
  await parent.page.onShow()
  assert.equal(parent.page.data.item?.id, 'z')
  assert.deepEqual(placeIds(parent.page), ['y', 'x'])
  assert.equal(parent.cloudCalls.filter(({ action }) => action === 'listMoments').length, 1)
})

test('第337轮 同地点回看隔离关闭前的回执，确认移站后保留其余原文', async () => {
  const render = renderCompiledPage('moment-detail')
  const cloud = loadCloud(['z', 'y', 'x'].map(id => placePost(id, 30)))
  const moved = loadCloud([placePost('x', 31)])
  const late = deferred()
  let reads = 0
  const child = await openPlaceFixture(async (action, payload) => {
    if (action !== 'getMoment' || payload.momentId !== 'x') return cloud.invoke(action, payload)
    if (++reads === 1) {
      await late.promise
      return cloud.invoke(action, payload)
    }
    return moved.invoke(action, payload)
  }, 'y', { route: { id: 'y', fromPlace: '1' } })
  const { page } = child
  const click = (handler, id) => tap(page, render(page.data), handler, id === undefined ? undefined : 'id', id)
  await click('onTogglePlaceMemories')
  const opening = click('onTapPlaceMemory', 'x')
  await click('onTogglePlaceMemories')
  await click('onTogglePlaceMemories')
  await click('onTapPlaceMemory', 'x')
  late.resolve()
  await opening
  assert.equal(reads, 2)
  assert.equal(page.data.item?.id, 'y')
  assert.deepEqual(placeIds(page), ['z'])
  assert.deepEqual(child.toasts, ['这条回忆已不在此地点'])
  assert.equal(child.cloudCalls.filter(({ action }) => action === 'listMoments').length, 1)
  await click('onTapPlaceMemory', 'z')
  assert.equal(page.data.item?.id, 'z')
  page.onUnload()
})

test('子详情编辑后移出同组，返回原详情时清除旧成员且无额外列表请求', async () => {
  const rows = [placePost('z', 30), placePost('y', 30), placePost('x', 30)]
  const cloud = loadCloud(rows)
  const channel = new EventEmitter()
  const parent = await openPlaceFixture(cloud.invoke, 'z', {
    navigateTo({ events, complete }) {
      for (const [name, listener] of Object.entries(events ?? {})) channel.on(name, listener)
      complete?.()
    },
  })
  await parent.page.onTogglePlaceMemories()
  assert.deepEqual(placeIds(parent.page), ['y', 'x'])
  tapPlace(parent.page, 'y')
  parent.page.onHide()
  const route = Object.fromEntries(new URL(parent.edits[0], 'https://local.test').searchParams)
  const child = await openPlaceFixture(cloud.invoke, route.id, { route, openerChannel: channel })
  child.page.onTapEdit({ currentTarget: { dataset: { momentId: 'y', momentRevision: child.page.data.neighborMomentRevision } } })
  child.page.onHide()
  rows[1].location.latitude = 31
  rows[1].locationKey = '31.0000,121.0000'
  await child.page.onShow()
  child.page.onUnload()
  await parent.page.onShow()
  assert.deepEqual(placeIds(parent.page), [])
  assert.deepEqual(parent.cloudCalls.map(({ action }) => action), ['getMoment', 'listMoments', 'getMoment'])
  await parent.page.onTogglePlaceMemories()
  assert.deepEqual(placeIds(parent.page), ['x'])
  assert.deepEqual(parent.cloudCalls.map(({ action }) => action), ['getMoment', 'listMoments', 'getMoment', 'listMoments'])
})

test('#34 同地点子详情删除回执透传父列表，父详情的旧同地成员也失效', async () => {
  const rows = ['z', 'y', 'x'].map(id => placePost(id, 30))
  const cloud = loadCloud(rows)
  const channel = new EventEmitter()
  const root = new EventEmitter()
  const changes = []
  root.on('momentDeleted', id => changes.push(id))
  const parent = await openPlaceFixture(cloud.invoke, 'z', { openerChannel: root,
    navigateTo({ events, complete }) {
      for (const [event, listener] of Object.entries(events)) channel.on(event, listener)
      complete?.()
    },
  })
  await parent.page.onTogglePlaceMemories()
  tapPlace(parent.page, 'y')
  parent.page.onHide()
  const route = Object.fromEntries(new URL(parent.edits[0], 'https://local.test').searchParams)
  const child = await openPlaceFixture(cloud.invoke, 'y', { route, openerChannel: channel,
    async deleteMoment() { rows.splice(1, 1) },
  })
  child.page.onTapDelete({ currentTarget: { dataset: { momentId: 'y', momentRevision: child.page.data.neighborMomentRevision } } })
  await child.modals.shift().success({ confirm: true })
  assert.deepEqual(changes, ['y'])
  child.page.onUnload()
  await parent.page.onShow()
  assert.equal(parent.page.data.placeMemories.expanded, false)
  await parent.page.onTogglePlaceMemories()
  assert.deepEqual(placeIds(parent.page), ['x'])
})

test('第 2 页沿用三个排序键，边界行移到异地且同组新增置顶仍只读一次，完整列表协议照常', async () => {
  const rows = ['z', 'y', 'x', 'w', 'v'].map(id => placePost(id, 30))
  const cloud = loadCloud(rows)
  const f = await openPlaceFixture(cloud.invoke, 'z')
  await f.page.onTogglePlaceMemories()
  assert.deepEqual(placeIds(f.page), ['y', 'x'])
  rows[2].location.latitude = 31
  rows[2].locationKey = '31.0000,121.0000'
  rows.push(placePost('zz-new', 30, '新招牌', { locationKey: '30.0000,121.0000' }))
  cloud.queries.length = 0
  await tapPlacePage(f.page)
  assert.deepEqual(placeIds(f.page), ['y', 'x', 'w', 'v'])
  assert.equal(f.page.data.placeMemories.nextCursor, null)
  assert.equal(cloud.queries.length, 1)
  assert.deepEqual(structuredClone(f.cloudCalls.at(-1).payload.cursor), {
    id: 'x', momentDate: '2024-10-12', createdAt: 1728720000000,
  })
  const oldDetail = await cloud.call('getMoment', { momentId: 'z' })
  assert.equal(oldDetail.location.name, '同名站')
  assert.deepEqual(oldDetail.images, [])
  assert.equal(oldDetail.content, '到站 z')
  const oldClient = await cloud.call('listMoments', { locationKey: '30,121', skip: 3, limit: 3 })
  assert.deepEqual(oldClient.items.map(row => row.id), ['w', 'v'])
  assert.equal(oldClient.total, 5)
  assert.equal(oldClient.nextCursor, undefined)
  assert.ok(oldClient.items.every(row => row.location && Array.isArray(row.images)))
})

test('详情无地点预取，首次展开只读一页文本，更多沿用游标，打开子详情后返回保留折叠区', async t => {
  const signed = []
  const stationRows = [
    placePost('station-z', 30), placePost('station-y', 30, '改名站'), placePost('station-x', 30, '同名站', {
      content: '  多行\n正文  ', images: ['cloud://local/station-x.jpg'],
    }),
    placePost('station-w', 30), placePost('station-v', 30),
    placePost('other-station', 31), placePost('legacy', null),
  ]
  const cloud = loadCloud(stationRows, [], { async sign({ fileList }) {
    signed.push(...fileList)
    return { fileList: [] }
  } })
  const responseBytes = []
  const statsReceived = deferred()
  const server = http.createServer(async (request, response) => {
    try {
      request.setEncoding('utf8')
      let body = ''
      for await (const chunk of request) body += chunk
      const { action, payload } = JSON.parse(body)
      response.end(JSON.stringify(await cloud.invoke(action, payload)))
    } catch (err) {
      response.writeHead(500).end(String(err))
    }
  })
  server.listen(0, '127.0.0.1')
  t.after(() => new Promise(resolve => server.close(resolve)))
  await once(server, 'listening')
  const invoke = async (action, payload) => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}`, {
      method: 'POST', body: JSON.stringify({ action, payload }),
    })
    assert.equal(response.status, 200)
    const body = Buffer.from(await response.arrayBuffer())
    responseBytes.push({ action, bytes: body.length })
    if (action === 'getMomentsBriefStats') statsReceived.resolve()
    return JSON.parse(body.toString('utf8'))
  }
  const f = await openPlaceFixture(invoke, 'station-z')
  const { page } = f
  assert.equal(page.data.item.locationKey, '30.0000,121.0000')
  assert.equal(page.data.placeMemories.expanded, false)
  assert.deepEqual(f.cloudCalls.map(call => call.action), ['getMoment'])
  assert.deepEqual(cloud.queries, [], 'detail doc must not run a list query or backfill')
  assert.ok(stationRows.every(row => row.locationKey === undefined))

  await page.onTogglePlaceMemories()
  assert.deepEqual(placeIds(page), ['station-y', 'station-x'])
  assert.equal(page.data.placeMemories.items[1].summary, '多行 正文')
  assert.ok(stationRows.every(row => row.locationKey !== undefined), 'existing backfill runs on first filtered list')
  const firstCursor = structuredClone(page.data.placeMemories.nextCursor)
  assert.equal(firstCursor.id, 'station-x')
  assert.deepEqual(f.cloudCalls.at(-1).payload, {
    coupleId: 'space', locationKey: '30.0000,121.0000', locationPreview: true, cursor: null, limit: 3, skip: 0,
  })
  assert.equal(cloud.queries.at(-1).limit, 4)
  assert.ok(cloud.queries.every(query => query.name === 'moments' && query.type === 'get'))
  assert.deepEqual(signed, [])

  cloud.queries.length = 0
  await tapPlacePage(page)
  assert.deepEqual(placeIds(page), ['station-y', 'station-x', 'station-w', 'station-v'])
  assert.deepEqual(f.cloudCalls.at(-1).payload.cursor, firstCursor)
  assert.equal(page.data.placeMemories.nextCursor, null)
  assert.equal(cloud.queries.length, 1)
  const callsBeforeReturn = f.cloudCalls.length
  tapPlace(page, 'station-y')
  assert.deepEqual(f.edits, ['/pages/moment-detail/moment-detail?id=station-y&fromPlace=1'])
  page.onHide()
  const child = await openPlaceFixture(cloud.invoke, 'station-y')
  assert.deepEqual(child.cloudCalls.map(call => call.action), ['getMoment'])
  assert.equal(child.page.data.placeMemories.expanded, false)
  child.page.onUnload()
  await page.onShow()
  assert.equal(page.data.item.id, 'station-z')
  assert.equal(page.data.placeMemories.expanded, true)
  assert.deepEqual(placeIds(page), ['station-y', 'station-x', 'station-w', 'station-v'])
  assert.deepEqual(f.cloudCalls.slice(callsBeforeReturn).map(call => call.action), ['getMoment'])
  await page.onTogglePlaceMemories()
  await page.onTogglePlaceMemories()
  assert.deepEqual(f.cloudCalls.slice(callsBeforeReturn).map(call => call.action), ['getMoment'])

  cloud.queries.length = 0
  responseBytes.length = 0
  const start = f.cloudCalls.length
  const timeline = f.mountTimeline()
  const { loadCollections, refresh } = timeline
  let collectionsLoaded, timelineRefreshed
  timeline.loadCollections = () => (collectionsLoaded = loadCollections.call(timeline))
  timeline.refresh = () => (timelineRefreshed = refresh.call(timeline))
  timeline.onSwitchView({ currentTarget: { dataset: { mode: 'collections' } } })
  await collectionsLoaded
  const selected = timeline.data.collections.places.find(place => place.key === '30.0000,121.0000')
  timeline.onTapCollectionPlace({ currentTarget: { dataset: { name: selected.name, locationKey: selected.key } } })
  await timelineRefreshed
  assert.deepEqual(Array.from(timeline.data.rows, row => row.key), ['station-z', 'station-y', 'station-x', 'station-w', 'station-v'])
  // The timeline also refreshes global stats in the background after showing the list.
  assert.deepEqual(f.cloudCalls.slice(start).map(call => call.action), ['listMomentCollections', 'listMoments', 'getMomentsBriefStats'])
  await statsReceived.promise
  const oldReads = cloud.queries.length
  const oldBytes = cloud.queries.reduce((sum, query) => sum + (query.bytes ?? 0), 0)
  assert.deepEqual(f.cloudCalls.slice(start).map(call => call.action), ['listMomentCollections', 'listMoments', 'getMomentsBriefStats'])
  assert.ok(signed.includes('cloud://local/station-x.jpg'))
  const oldHttpBytes = responseBytes.reduce((sum, call) => sum + call.bytes, 0)

  cloud.queries.length = 0
  signed.length = 0
  const comparison = await openPlaceFixture(invoke, 'station-z')
  responseBytes.length = 0
  await comparison.page.onTogglePlaceMemories()
  const previewReads = cloud.queries.length
  const previewBytes = cloud.queries.reduce((sum, query) => sum + (query.bytes ?? 0), 0)
  assert.equal(previewReads, 1)
  assert.ok(previewReads < oldReads && previewBytes < oldBytes)
  assert.deepEqual(signed, [])
  assert.deepEqual(responseBytes.map(call => call.action), ['listMoments'])
  const previewHttpBytes = responseBytes[0].bytes
  assert.ok(previewHttpBytes < oldHttpBytes)
  console.log(`地点索引已就绪时，从详情到看到同地点回忆：云函数调用（含旧路线后台统计）3→1，DB 查询 ${oldReads}→${previewReads}，桩返回行 JSON ${oldBytes}→${previewBytes} 字节，本机 HTTP 响应体 ${oldHttpBytes}→${previewHttpBytes} 字节`)
})

test('名称旧回忆只匹配名称组，失败可重试，旧地点的迟到响应不会覆盖下一条详情', async () => {
  const cloud = loadCloud([
    placePost('legacy-z', null, ' 同名站 '), placePost('legacy-a', null), placePost('coordinate', 31),
    placePost('no-location', null, ''),
  ])
  const held = deferred()
  const started = deferred()
  let attempt = 0
  const f = await openPlaceFixture(async (action, payload) => {
    if (action === 'listMoments' && payload.locationKey === 'name:同名站') {
      attempt++
      if (attempt === 1) return { ok: false, error: '合成失败' }
      if (attempt === 3) {
        const result = await cloud.invoke(action, payload)
        started.resolve()
        await held.promise
        return result
      }
    }
    return cloud.invoke(action, payload)
  }, 'legacy-z')
  const { page } = f
  assert.equal(page.data.item.locationKey, 'name:同名站')
  await page.onTogglePlaceMemories()
  assert.equal(page.data.placeMemories.status, 'error')
  assert.deepEqual(placeIds(page), [])

  await tapPlacePage(page)
  assert.equal(page.data.placeMemories.status, 'ready')
  assert.deepEqual(placeIds(page), ['legacy-a'])
  assert.deepEqual(f.cloudCalls[1].payload, f.cloudCalls[2].payload)

  page.setData({ nextId: 'coordinate' })
  await page.goNeighbor('next')
  page.setData({ prevId: 'legacy-z' })
  await page.goNeighbor('prev')
  const pending = page.onTogglePlaceMemories()
  await started.promise
  await tapPlacePage(page)
  assert.equal(attempt, 3, 'in-flight double tap must not send another request')
  page.setData({ nextId: 'coordinate' })
  await page.goNeighbor('next')
  assert.equal(page.data.item.locationKey, '31.0000,121.0000')
  assert.equal(page.data.placeMemories.expanded, false)
  assert.equal(f.cloudCalls.filter(call => call.action === 'listMoments').length, 3)
  await page.onTogglePlaceMemories()
  held.resolve()
  await pending
  assert.equal(page.data.placeMemories.status, 'ready')
  assert.deepEqual(placeIds(page), [], 'coordinates only match the current post, never the old name group')

  page.setData({ prevId: 'legacy-z' })
  await page.goNeighbor('prev')
  await page.onTogglePlaceMemories()
  assert.deepEqual(placeIds(page), ['legacy-a'])
  page.setData({ nextId: 'no-location' })
  await page.goNeighbor('next')
  assert.equal(page.data.item.locationKey, '')
  const callCount = f.cloudCalls.length
  await page.onTogglePlaceMemories()
  assert.equal(page.data.placeMemories.expanded, false)
  assert.equal(f.cloudCalls.length, callCount)
})

for (const [entry, recover] of [['返回详情', 'onShow'], ['点击重试评论', 'onRetryComments']]) {
  test(`#135 断网缓存打开详情后，重连确认当前账号，${entry}只显示当前角色的删除按钮`, async () => {
    const previous = { ...ready, openid: 'previous', role: 'A', coupleId: ready.couple.id }
    const comments = [
      { id: 'old-owner', authorRole: 'A', authorOpenid: previous.openid, createdAt: 1 },
      { id: 'current-owner', authorRole: 'B', authorOpenid: ready.openid, createdAt: 2 },
    ]
    const listRoles = []
    const f = mount({
      cached: previous,
      async listComments() {
        const { role } = f.session.requireSession()
        listRoles.push(role)
        if (role === 'A') throw new Error('comments offline')
        return comments
      },
    })
    const { page } = f
    const boot = f.launch()
    const opening = page.onLoad(route)
    boot.reject(new Error('boot offline'))
    await opening
    assert.equal(f.requests.length, 0)
    assert.equal(page.data.commentsStatus, 'error')

    if (recover === 'onShow') page.onHide()
    f.reconnect()
    f.takeBootstrap().resolve(ready)
    await flush()
    assert.equal(f.session.requireSession().openid, ready.openid)
    await page[recover]()
    assert.deepEqual(listRoles, ['A', 'B'])
    assert.deepEqual(Array.from(page.data.comments, comment => [comment.id, comment.authorRole, comment.canDelete]), [
      ['old-owner', 'A', false],
      ['current-owner', 'B', true],
    ])
    assert.match(template, /wx:if="{{comment.canDelete \|\| comment.canCopy \|\| comment.responsePreview}}"[^>]+bindtap="onCommentActions"/)
  })
}

for (const retry of ['onShow', 'onRetry']) {
  test(`首次断网且没有缓存后，${retry} 用原路由恢复详情`, async () => {
    const { clock, expireFailure } = bootFailureClock()
    const f = mount({ clock })
    const boot = f.launch()
    const opening = f.page.onLoad(route)
    const firstShow = f.page.onShow()
    assert.equal(f.session.getSession(), null)
    boot.reject(new Error('app boot offline'))
    await Promise.all([opening, firstShow])
    assert.equal(f.requests.length, 0)
    expireFailure()

    assert.equal(f.page.data.loading, false, 'offline startup must leave the skeleton')
    assert.match(f.page.data.loadError, /连不上/)
    assert.equal(f.page.momentId, route.id)
    assert.deepEqual(f.detailReads, [])
    assert.deepEqual(f.redirects, [])
    assert.equal(f.bootWaits(), 1)

    const recovery = retry === 'onShow' ? f.page.onShow()
      : tap(f.page, renderCompiledPage('moment-detail')(f.page.data), 'onRetry')
    await flush()
    f.takeBootstrap().resolve(ready)
    await recovery
    assert.equal(f.page.data.loading, false)
    assert.equal(f.page.data.loadError, '')
    assert.equal(f.page.data.item.id, route.id)
    assert.equal(f.page.data.item.author, '我')
    assert.equal(f.page.data.liked, true)
    assert.deepEqual(f.detailReads, [route.id])
    assert.deepEqual(f.neighborReads, [[route.id, route.tag]])
    assert.equal(f.bootWaits(), 2)
    assert.deepEqual(f.redirects, [])
  })
}

test('首次 onLoad 与 onShow 共享检查，互动请求未结束时也只加载一次', async () => {
  let finishNeighbors
  const pendingNeighbors = new Promise(resolve => { finishNeighbors = resolve })
  const f = mount({ getNeighbors: () => pendingNeighbors })
  const boot = f.launch()
  const opening = f.page.onLoad(route)
  const firstShow = f.page.onShow()
  assert.deepEqual(f.detailReads, [])
  boot.resolve(ready)
  await flush()
  assert.equal(f.page.data.found, true)
  assert.equal(f.page.data.loading, false)
  const showingDuringLoad = f.page.onShow()
  const retryDuringLoad = f.page.onRetry()
  await flush()
  assert.equal(f.bootWaits(), 1)
  assert.deepEqual(f.requests, [])
  assert.deepEqual(f.detailReads, [route.id])
  assert.deepEqual(f.neighborReads, [[route.id, route.tag]])
  finishNeighbors(neighbors)
  await Promise.all([opening, firstShow, showingDuringLoad, retryDuringLoad])

  f.page.onHide()
  await f.page.onShow()
  assert.deepEqual(f.detailReads, [route.id, route.id])
  assert.equal(f.bootWaits(), 1)
})

test('第465批 翻相邻回忆期间不展开旧地点，同地点仍可在读取失败后展开', async t => {
  const firstRead = deferred()
  const secondRead = deferred()
  const pending = [firstRead, secondRead]
  const location = { name: '合成公园', latitude: 30, longitude: 121 }
  const other = { id: 'partner-at-park', content: '伴侣写的公园回忆', authorRole: 'A' }
  const f = mount({ async invokeCloud(action, payload) {
    if (action === 'getMoment') {
      if (payload.momentId === neighbors.nextId) return pending.shift().promise
      return { ok: true, data: { ...moment(payload.momentId), location } }
    }
    assert.equal(action, 'listMoments')
    return { ok: true, data: { items: payload.skip ? [] : [other], hasMore: !payload.skip } }
  } })
  const { page } = f
  f.launch().resolve(ready)
  await page.onLoad(route)
  t.after(() => page.onUnload())
  const render = renderCompiledPage('moment-detail')
  const control = (binding, key, value) => findTap(render(page.data), binding, key, value)
  openDetailMore(page, render)
  const old = control('onTogglePlaceMemories')
  const paging = dispatchCompiled(page, control('onTapNext', 'neighbor-id', neighbors.nextId), 'bindtap')
  const disabled = control('onTogglePlaceMemories').attr.disabled
  await dispatchCompiled(page, old, 'bindtap')
  const during = { disabled, expanded: page.data.placeMemories.expanded,
    reads: f.cloudCalls.filter(call => call.action === 'listMoments').length }
  firstRead.resolve({ ok: false, message: '合成翻页失败' })
  await paging
  t.diagnostic(JSON.stringify(during))
  assert.deepEqual(during, { disabled: true, expanded: false, reads: 0 })
  await dispatchCompiled(page, control('onTogglePlaceMemories'), 'bindtap')
  assert.deepEqual(placeIds(page), [other.id])
  assert.equal(f.cloudCalls.filter(call => call.action === 'listMoments').length, 1)

  const more = control('onLoadPlaceMemories')
  const row = control('onTapPlaceMemory', 'id', other.id)
  const retry = dispatchCompiled(page, control('onTapNext', 'neighbor-id', neighbors.nextId), 'bindtap')
  assert.equal(control('onLoadPlaceMemories').attr.disabled, true)
  assert.equal(control('onTapPlaceMemory', 'id', other.id).attr.disabled, true)
  await dispatchCompiled(page, more, 'bindtap')
  await dispatchCompiled(page, row, 'bindtap')
  assert.equal(f.cloudCalls.filter(call => call.action === 'listMoments').length, 1)
  assert.deepEqual(f.edits, [])
  secondRead.resolve({ ok: false, message: '合成翻页第二次失败' })
  await retry
  await dispatchCompiled(page, control('onLoadPlaceMemories'), 'bindtap')
  assert.equal(f.cloudCalls.filter(call => call.action === 'listMoments').length, 2)
  await dispatchCompiled(page, control('onTapPlaceMemory', 'id', other.id), 'bindtap')
  assert.match(f.edits[0], /id=partner-at-park/)
})

test('#58 上下条的详情和操作同批提交，切回原回忆后旧删除确认仍失效', async () => {
  const detail = deferred()
  const media = deferred()
  const deletion = deferred()
  const nextId = 'next~?&'
  const fileID = 'cloud://test/photo'
  const f = mount({
    getMoment: async id => id === nextId ? detail.promise : moment(id),
    getNeighbors: async id => id === nextId
      ? { prevId: route.id, nextId: null, index: 2, total: 2 }
      : { ...neighbors, nextId },
    resolveCloudUrls: () => media.promise,
    deleteMoment: () => deletion.promise,
    delayRender: true,
  })
  const { page } = f
  const event = momentId => ({ currentTarget: { dataset: { momentId, momentRevision: page.data.neighborMomentRevision } } })
  const shareButton = momentId => ({ from: 'button', target: { dataset: { momentId } } })
  const sharePath = id => `/pages/moment-detail/moment-detail?id=${encodeURIComponent(id)}`
  const fallbackSharePath = '/pages/moments/moments'
  const menu = { from: 'menu' }
  const expectMenuShares = id => {
    assert.equal(page.onShareAppMessage(menu).path, id ? sharePath(id) : fallbackSharePath)
    assert.equal(page.onShareTimeline, undefined)
  }
  const boot = f.launch()
  const opening = page.onLoad(route)
  boot.resolve(ready)
  await opening
  f.renderCallbacks.shift()()
  expectMenuShares(route.id)
  assert.equal(page.onShareAppMessage(shareButton(route.id)).path, sharePath(route.id))
  page.onTapEdit(event(route.id))
  assert.deepEqual(f.edits, [`/pages/compose/compose?id=${route.id}`])
  page.onTapDelete(event(route.id))
  const oldDelete = f.modals.shift()

  page.onTapNext()
  assert.equal(page.data.neighborNavigationStatus, 'loading')
  assert.equal(page.data.item.id, route.id)
  expectMenuShares(route.id)
  page.onTapNext()
  assert.deepEqual(f.detailReads, [route.id, nextId])
  assert.deepEqual(f.deletes, [])
  assert.equal(f.modals.length, 0)
  assert.equal(f.edits.length, 1)

  detail.resolve(moment(nextId, 'A', [fileID]))
  await flush()
  assert.equal(page.data.item.id, nextId)
  assert.equal(page.data.mediaLoading, true)
  media.resolve({ [fileID]: 'https://example.test/photo' })
  await flush()
  assert.equal(page.data.mediaLoading, false)
  assert.equal(page.data.canEdit, false, 'a partner moment is not editable')
  expectMenuShares('')
  f.renderCallbacks.shift()()
  expectMenuShares(nextId)
  assert.deepEqual(f.shareMenus.at(-1), ['show', 'shareAppMessage'])
  assert.equal(page.onShareAppMessage(shareButton(nextId)).path, sharePath(nextId))
  assert.equal(page.onShareAppMessage(shareButton(route.id)).path, fallbackSharePath)
  page.onTapEdit(event(nextId))
  page.onTapDelete(event(route.id))
  assert.equal(f.edits.length, 1)
  assert.equal(f.modals.length, 0)
  page.onTapDelete(event(nextId))
  const deleting = f.modals.shift().success({ confirm: true })
  assert.deepEqual(f.deletes, [nextId])

  page.onTapPrev()
  assert.equal(page.data.neighborNavigationStatus, 'loading')
  assert.equal(page.data.item.id, nextId)
  await flush()
  f.renderCallbacks.shift()()
  expectMenuShares(route.id)
  deletion.resolve()
  await deleting
  assert.deepEqual(f.exits, [], 'deleting the previous record must not close the current detail')
  await oldDelete.success({ confirm: true })
  assert.deepEqual(f.deletes, [nextId], 'a confirmation from the previous visit must not delete the current record')
  assert.deepEqual(f.exits, [])
  page.onTapEdit(event(nextId))
  assert.equal(f.edits.length, 1)
  page.onTapEdit(event(route.id))
  assert.equal(f.edits.length, 2)
  page.onTapDelete(event(route.id))
  await f.modals.shift().success({ confirm: true })
  assert.deepEqual(f.deletes, [nextId, route.id])
  assert.deepEqual(f.exits, ['back'])
})

function renderCompiledPage(name) {
  const compiler = process.env.WXML_COMPILER || (process.platform === 'darwin' &&
    fs.existsSync('/Applications/wechatwebdevtools.app/Contents/Resources/app.asar.unpacked/node_modules/wcc-exec/wcc')
    ? '/Applications/wechatwebdevtools.app/Contents/Resources/app.asar.unpacked/node_modules/wcc-exec/wcc'
    : require.resolve(`miniprogram-compiler/bin/${{ darwin: 'mac/wcc', linux: 'linux/wcc', win32: 'windows/wcc.exe' }[process.platform]}`))
  if (process.platform !== 'win32') fs.accessSync(compiler, fs.constants.X_OK)
  const file = `${name}.wxml`
  const context = { window: {}, console }
  vm.runInNewContext(execFileSync(compiler, [file], {
    cwd: path.join(__dirname, '../miniprogram/pages', name), encoding: 'utf8',
  }), context)
  return context.$gwx(file)
}

function findTap(node, handler, key, value, binding = 'bindtap', matches = () => true) {
  if (node.attr?.[binding] === handler && (key === undefined || node.attr[`data-${key}`] === value) && matches(node)) return node
  for (const child of node.children ?? []) {
    const match = findTap(child, handler, key, value, binding, matches)
    if (match) return match
  }
}

function openDetailMore(page, render, root = render(page.data)) {
  if (!page.data.moreOpen) dispatchCompiled(page, findTap(root, 'onToggleMore'), 'bindtap')
  return render(page.data)
}

const detailMoreBindings = new Set([
  'onTapEdit', 'onTapDelete', 'onTapPrev', 'onTapNext', 'onTogglePlaceMemories',
  'onToggleSameDayMemories', 'onBrowseMomentTag', 'onCopyCaption', 'onCopyLocationAddress',
  'onRecordPartnerMemory', 'onRecordPlaceVisit',
])
let renderMoreDetail
function tap(page, root, handler, key, value) {
  let node = findTap(root, handler, key, value)
  const toggle = findTap(root, 'onToggleMore')
  if (!node && detailMoreBindings.has(handler) && toggle && !toggle.attr.disabled && !page.data.moreOpen) {
    renderMoreDetail ||= renderCompiledPage('moment-detail')
    node = findTap(openDetailMore(page, renderMoreDetail, root), handler, key, value)
  }
  assert.ok(node, `compiled binding ${handler}${key === undefined ? '' : ` for ${value}`}`)
  return dispatchCompiled(page, node, 'bindtap')
}

test('第284轮 同地点同日同摘要按查看者区分我和TA，并兼容旧回包', async t => {
  const render = renderCompiledPage('moment-detail')
  const station = '合成站'
  const date = '2024-10-12'
  const summary = '同一站下车'
  const ids = ['memory-a', 'memory-b']
  const viewers = { A: 'owner', B: 'synthetic-member-b' }
  const rows = [
    placePost('origin', 30, station, { locationKey: '30.0000,121.0000' }),
    ...ids.map((id, index) => placePost(id, 30, station, {
      momentDate: date, content: summary, authorRole: index === 0 ? 'A' : 'B', locationKey: '30.0000,121.0000',
      authorOpenid: index === 0 ? viewers.A : viewers.B,
      location: { name: station, latitude: 30, longitude: 121, address: '合成地址' },
      images: ['https://media.test/synthetic.jpg'],
    })),
  ]
  for (const [role, legacy] of [['A', false], ['B', false], ['A', true], ['B', true]]) {
    const docReads = []
    const commentReads = []
    const mediaReads = []
    const cloud = loadCloud(rows, [], {
      memberB: { openid: viewers.B }, momentQueryVersion: 1, onMomentDocRead: id => docReads.push(id),
    })
    let preview
    const f = mount({
      async invokeCloud(action, payload) {
        const response = await cloud.invokeAs(viewers[role], action, payload)
        if (!payload.locationPreview || !response.ok) return response
        preview = structuredClone(response.data)
        if (!legacy) return response
        return { ...response, data: {
          ...preview, items: preview.items.map(({ id, momentDate, content }) => ({ id, momentDate, content })),
        } }
      },
      listComments: async id => { commentReads.push(id); return [] },
      resolveCloudUrls: async ids => { mediaReads.push(ids); return {} },
      // A failed navigation leaves the expanded panel and its row bindings active.
      navigateTo({ fail, complete }) {
        const result = { errMsg: 'navigateTo:fail mock' }
        fail(result)
        complete(result)
      },
    })
    t.after(() => f.page.onUnload())
    f.launch().resolve({ ...ready, openid: viewers[role], role, couple: { id: 'space' } })
    await f.page.onLoad(placeRoute('origin'))
    const readCounts = () => [
      f.cloudCalls.length, cloud.queries.length, docReads.length, commentReads.length, f.neighborReads.length, mediaReads.length,
    ]
    const before = readCounts()
    await tap(f.page, render(f.page.data), 'onTogglePlaceMemories')
    const tree = render(f.page.data)
    const buttons = ids.map(id => findTap(tree, 'onTapPlaceMemory', 'id', id))
    buttons.forEach(button => assert.ok(button))
    assert.equal(findTap(tree, 'onTapPlaceMemory', 'id', 'origin'), undefined)
    const labels = Array.from(buttons, button => Array.from(button.children, node => node.children.join('')))
    t.diagnostic(`查看者 ${role}，${legacy ? '旧回包' : '当前回包'}，编译行 ${JSON.stringify(labels)}`)
    const expected = legacy ? [date, date] : ['A', 'B'].map(author => `${date} · ${role === author ? '我' : 'TA'}`)
    assert.deepEqual(labels, expected.map(label => [label, summary]))
    assert.deepEqual(preview.items.sort((a, b) => a.id.localeCompare(b.id)), [
      { id: ids[0], momentDate: date, content: summary, authorRole: 'A' },
      { id: ids[1], momentDate: date, content: summary, authorRole: 'B' },
      { id: 'origin', momentDate: date, content: '到站 origin', authorRole: 'B' },
    ])
    assert.deepEqual(readCounts(), [before[0] + 1, before[1] + 1, ...before.slice(2)])
    assert.equal(f.cloudCalls.at(-1).action, 'listMoments')
    assert.equal(f.cloudCalls.at(-1).payload.locationPreview, true)
    const { name, type, fields } = cloud.queries.at(-1)
    assert.equal(name, 'moments')
    assert.equal(type, 'get')
    assert.deepEqual(Object.keys(fields).sort(), ['_id', 'authorRole', 'content', 'createdAt', 'momentDate', 'mood', 'unlockDate'])
    const afterList = readCounts()
    for (const button of buttons) dispatchCompiled(f.page, button, 'bindtap')
    assert.deepEqual(f.edits, ids.map(id => `/pages/moment-detail/moment-detail?id=${id}&fromPlace=1`))
    assert.deepEqual(readCounts(), afterList)
  }
})

test('第304轮 同地点续页跨年后显示年份分组，保留记录顺序和打开动作', async t => {
  const dated = (id, date) => placePost(id, 30, '同一站', {
    momentDate: date, createdAt: Date.parse(`${date}T12:00:00+08:00`), locationKey: '30.0000,121.0000',
  })
  const rows = [dated('origin', '2026-11-20'), dated('this-year-newer', '2026-09-10'),
    dated('this-year-older', '2026-02-01'), dated('prior-year-newer', '2025-12-10'), dated('prior-year-older', '2025-01-01')]
  const cloud = loadCloud(rows, [], { momentQueryVersion: 1 })
  const f = await openPlaceFixture(cloud.invoke, 'origin', {
    navigateTo({ fail, complete }) {
      const result = { errMsg: 'navigateTo:fail mock' }
      fail(result)
      complete(result)
    },
  })
  const { page } = f
  t.after(() => page.onUnload())
  const render = renderCompiledPage('moment-detail')
  const tree = () => render(page.data)
  const visit = node => typeof node === 'object' ? [node, ...(node.children ?? []).flatMap(visit)] : []
  const displayOrder = () => visit(tree()).flatMap(node => {
    if (node.attr?.class === 'place-memories__year') return [node.children.join('')]
    if (node.attr?.bindtap === 'onTapPlaceMemory') return [node.attr['data-id']]
    return []
  })
  await tap(page, tree(), 'onTogglePlaceMemories')
  assert.deepEqual(displayOrder(), ['this-year-newer', 'this-year-older'])
  await tap(page, tree(), 'onLoadPlaceMemories')
  const calls = f.cloudCalls.filter(({ payload }) => payload.locationPreview).length
  assert.equal(calls, 2)
  assert.deepEqual(placeIds(page), ['this-year-newer', 'this-year-older', 'prior-year-newer', 'prior-year-older'])
  assert.deepEqual(displayOrder(), ['2026 年', 'this-year-newer', 'this-year-older', '2025 年', 'prior-year-newer', 'prior-year-older'])
  await tap(page, tree(), 'onTapPlaceMemory', 'id', 'prior-year-older')
  assert.equal(f.edits.at(-1), '/pages/moment-detail/moment-detail?id=prior-year-older&fromPlace=1')
  assert.equal(f.cloudCalls.filter(({ payload }) => payload.locationPreview).length, calls)
})

test('第262轮 详情同地点原文预览与合辑照片入口使用同一组记录对照', async t => {
  const key = '30.0000,121.0000'
  const otherKey = '31.0000,121.0000'
  const name = '同名站'
  const rows = [
    placePost('origin', 30),
    placePost('text-only', 30),
    placePost('own-photo', 30, name, { images: ['https://example.test/own.jpg'] }),
    placePost('partner-photo', 30, name, { authorRole: 'A', images: ['https://example.test/partner.jpg'] }),
    placePost('other-place-photo', 31, name, { images: ['https://example.test/other.jpg'] }),
  ]
  const cloud = loadCloud(rows)
  const detailChannel = new EventEmitter()
  const closed = []
  detailChannel.on('momentDetailClosed', () => closed.push('origin'))
  const tabRequests = []
  const f = await openPlaceFixture(cloud.invoke, 'origin', {
    startDate: '2024-01-01',
    openerChannel: detailChannel,
    switchTab: request => tabRequests.push(request),
    timelineStore: {
      getOnThisDayMoments: async () => [],
      getMomentsBriefStats: async () => ({ total: rows.length }),
    },
  })
  const renderDetail = renderCompiledPage('moment-detail')
  const renderTimeline = renderCompiledPage('moments')
  await tap(f.page, renderDetail(f.page.data), 'onTogglePlaceMemories')
  const panel = renderDetail(f.page.data)
  const previewIds = ['text-only', 'own-photo', 'partner-photo', 'other-place-photo']
    .filter(id => findTap(panel, 'onTapPlaceMemory', 'id', id))
  assert.deepEqual(previewIds, ['text-only', 'own-photo', 'partner-photo'])
  assert.deepEqual(f.exits, [])
  const previewRead = f.cloudCalls.filter(({ action, payload }) => action === 'listMoments' && payload.locationKey === key)
  assert.equal(previewRead.length, 1)
  assert.equal(previewRead[0].payload.mediaFilter, undefined)

  const timeline = f.mountTimeline()
  await timeline.onShow()
  tap(timeline, renderTimeline(timeline.data), 'onSwitchView', 'mode', 'collections')
  await flush()
  tap(timeline, renderTimeline(timeline.data), 'onPickCollectionSection', 'collection-section', 'places')
  const collections = renderTimeline(timeline.data)
  const placeButton = locationKey => findTap(collections, 'onTapCollectionPlace', 'location-key', locationKey)
  const target = placeButton(key)
  assert.ok(target)
  assert.ok(placeButton(otherKey), '同名地点必须分别按位置进入')
  const assertPhotoResults = before => {
    const reads = f.cloudCalls.slice(before).filter(({ action }) => action === 'listMoments')
    assert.equal(reads.length, 1)
    assert.equal(reads[0].payload.locationKey, key)
    assert.equal(reads[0].payload.mediaFilter, 'image')
    const results = renderTimeline(timeline.data)
    assert.equal(reads[0].payload.photoAlbum, true)
    const photoIds = rows.map(row => row._id).filter(id => findTap(results, 'onTapAlbumPhoto', 'id', id))
    assert.deepEqual(photoIds, ['own-photo', 'partner-photo'])
    return photoIds
  }
  const beforePlace = f.cloudCalls.length
  dispatchCompiled(timeline, target, 'bindtap')
  await flush()
  assert.equal(timeline.data.locationKey, key)
  const placeReads = f.cloudCalls.slice(beforePlace).filter(({ action }) => action === 'listMoments')
  assert.equal(placeReads.length, 1)
  assert.equal(placeReads[0].payload.locationKey, key)
  assert.equal(placeReads[0].payload.mediaFilter, undefined)
  const beforeCollection = f.cloudCalls.length
  await tap(timeline, renderTimeline(timeline.data), 'onTogglePhotos')
  await flush()
  const photoIds = assertPhotoResults(beforeCollection)
  assert.equal(timeline.data.canReturnToCollections, true)
  t.diagnostic(`详情展开：1 次地点读取，原文 ${previewIds.join('、')}；进入地点后：1 次照片筛选、1 次地点照片读取，结果 ${photoIds.join('、')}`)

  // 用现有交接评估候选路线，按 wx.switchTab 的契约模拟关闭非 Tab 页。
  const config = require('../miniprogram/app.json')
  const tabPages = config.tabBar.list.map(item => item.pagePath)
  const registeredPages = [
    ...config.pages,
    ...config.subpackages.flatMap(({ root, pages }) => pages.map(page => path.posix.join(root, page))),
  ]
  assert.ok(registeredPages.includes('pages/moment-detail/moment-detail'))
  assert.ok(!tabPages.includes('pages/moment-detail/moment-detail'))
  timeline.onHide()
  const beforeHandoff = f.cloudCalls.length
  f.openMomentsContext({ locationKey: key, label: name, mediaFilter: 'image' })
  assert.equal(tabRequests.length, 1)
  const [request] = tabRequests
  assert.equal(request.url, '/pages/moments/moments')
  assert.ok(tabPages.includes(request.url.slice(1)))
  f.page.onHide()
  f.page.onUnload()
  await Promise.all([timeline.onShow(), Promise.resolve().then(() => request.success())])
  assertPhotoResults(beforeHandoff)
  assert.deepEqual(closed, ['origin'])
  assert.equal(timeline.data.canReturnToCollections, false)
  t.diagnostic('候选交接：1 次切 Tab、1 次正确地点照片读取；按原生契约模拟后原详情发出关闭事件，现有合辑回程也被清除')
})

test('第475批 从搜索卡片的地点线索浏览整站、读原文并返回查找', async t => {
  const place = '合成同名站'
  const key = '30.0000,121.0000'
  const rows = [
    placePost('clue', 30, place, { content: '暗号：那班车' }),
    placePost('partner', 30, place, { content: '伴侣的旧日原文', authorRole: 'A', momentDate: '2024-06-09' }),
    placePost('namesake', 31, place, { content: '另一座同名站' }),
  ]
  const cloud = loadCloud(rows)
  let navigation
  let failPlace = false
  const f = mount({
    async invokeCloud(action, payload) {
      if (failPlace && action === 'listMoments' && payload.locationKey === key && !payload.locationPreview) {
        failPlace = false
        return { ok: false, error: '合成地点读取断线' }
      }
      return cloud.invoke(action, payload)
    },
    getNeighbors: null,
    navigateTo: options => { navigation = options },
    timelineStore: { getOnThisDayMoments: async () => [] },
  })
  f.launch().resolve({ ...ready, couple: { id: 'space', startDate: '2024-01-01' } })
  const list = f.mountTimeline()
  const renderList = renderCompiledPage('moments')
  const renderDetail = renderCompiledPage('moment-detail')
  t.after(() => { list.onUnload(); f.page.onUnload() })
  const tree = () => renderList(list.data)
  const enter = value => dispatchCompiled(list, findTap(tree(), 'onSearchInput', undefined, undefined, 'bindinput'),
    'bindinput', { value })
  const openDetail = async id => {
    tap(list, tree(), 'onTapScene', 'id', id)
    const options = Object.fromEntries(new URL(navigation.url, 'https://local.test').searchParams)
    list.onHide()
    await f.page.onLoad(options)
    return options
  }
  await list.onShow()
  enter('暗号')
  confirmTimelineSearch(list, tree())
  await flush()
  enter('未提交的线索')
  list.onPageScroll({ scrollTop: 480 })
  assert.ok(findTap(tree(), 'onTapScene', 'id', 'clue'))
  assert.equal(findTap(tree(), 'onTapScene', 'id', 'partner'), undefined)
  const shortcut = findTap(tree(), 'onOpenSearchCardPlace', 'id', 'clue', 'catchtap')
  t.diagnostic(`搜索卡片整站入口 ${Number(!!shortcut)}/1`)
  if (!shortcut) {
    await openDetail('clue')
    await tap(f.page, renderDetail(f.page.data), 'onTogglePlaceMemories')
    const panel = renderDetail(f.page.data)
    assert.ok(findTap(panel, 'onTapPlaceMemory', 'id', 'partner'))
    assert.equal(findTap(panel, 'onTapPlaceMemory', 'id', 'namesake'), undefined)
    const reads = f.cloudCalls.filter(({ action, payload }) => action === 'listMoments' && payload.locationKey === key)
    assert.equal(reads.length, 1)
    assert.deepEqual(f.detailReads, ['clue'])
    t.diagnostic('旧路径点搜索卡再展开同地点，共 2 次点按、1 次线索原文读取、1 次地点读取，才看到同站伴侣回忆')
  }
  assert.ok(shortcut, '地点线索应可直接进入整站列表')
  assert.equal(shortcut.attr.ariaLabel, `查看「${place}」的回忆`)
  const placeReads = () => f.cloudCalls.filter(({ action, payload }) => action === 'listMoments' && payload.locationKey === key).length
  failPlace = true
  dispatchCompiled(list, shortcut, 'catchtap')
  dispatchCompiled(list, shortcut, 'catchtap')
  await flush()
  assert.equal(placeReads(), 1)
  assert.equal(navigation, undefined)
  assert.deepEqual(f.detailReads, [])
  tap(list, tree(), 'onRetry')
  await flush()
  assert.equal(placeReads(), 2)
  assert.ok(findTap(tree(), 'onTapScene', 'id', 'clue'))
  assert.equal(findTap(tree(), 'onTapScene', 'id', 'namesake'), undefined)
  const options = await openDetail('partner')
  assert.deepEqual(JSON.parse(options.filters), { locationKey: key })
  assert.equal(f.page.data.item.content, '伴侣的旧日原文')
  assert.deepEqual(f.detailReads, ['partner'])
  f.page.onUnload()
  await list.onShow()
  assert.equal(placeReads(), 2)
  assert.ok(findTap(tree(), 'onTapScene', 'id', 'partner'))
  tap(list, tree(), 'onReturnToCollectionSearch')
  await flush()
  assert.equal(list.data.submittedKeyword, '暗号')
  assert.equal(list.data.draftKeyword, '未提交的线索')
  assert.equal(list.data.locationKey, '')
  assert.ok(findTap(tree(), 'onTapScene', 'id', 'clue'))
  assert.equal(findTap(tree(), 'onTapScene', 'id', 'partner'), undefined)
  assert.equal(f.scrolls.at(-1).scrollTop, 480)
  assert.equal(placeReads(), 2)
  t.diagnostic('整站入口点按 1，线索原文读取 0；断线首读和重试各 1，打开伴侣原文 1，返整站 0，回查找恢复 480 px 和未提交输入')
})

test('第475批 断线回看保留正文，点开同站另一篇时忽略旧正文重试', async t => {
  const next = deferred()
  const id = 'partner-at-station'
  const location = { name: '合成站', latitude: 30, longitude: 121 }
  let originReads = 0
  let offline = false
  const f = mount({ async invokeCloud(action, payload) {
    if (action === 'listMoments') return { ok: true, data: { items: [{ ...moment(id, 'A'), location }], hasMore: false } }
    assert.equal(action, 'getMoment')
    if (payload.momentId === id) return next.promise
    originReads++
    if (offline) throw new Error('合成返页断线')
    return { ok: true, data: { ...moment(route.id), location } }
  } })
  const { page } = f
  t.after(() => page.onUnload())
  f.launch().resolve(ready)
  await page.onLoad({ ...route, fromPlace: '1' })
  page.onHide()
  offline = true
  await page.onShow()
  offline = false
  const render = renderCompiledPage('moment-detail')
  const tree = () => render(page.data)
  const old = findTap(tree(), 'onRetry')
  assert.ok(old)
  assert.equal(page.data.item.content, `正文 ${route.id}`)
  await tap(page, tree(), 'onTogglePlaceMemories')
  const opening = tap(page, tree(), 'onTapPlaceMemory', 'id', id)
  assert.equal(page.data.placeMemories.openingId, id)
  const disabled = findTap(tree(), 'onRetry').attr.disabled
  const before = originReads
  await dispatchCompiled(page, old, 'bindtap')
  const extra = originReads - before
  next.resolve({ ok: false, message: '合成另一篇断线' })
  await opening
  t.diagnostic(`打开同站另一篇时，旧正文重试额外读取 ${extra} 次，按钮禁用 ${Boolean(disabled)}`)
  assert.equal(extra, 0)
  assert.equal(disabled, true)
  assert.equal(page.data.placeMemories.failedId, id)
  assert.equal(page.data.item.content, `正文 ${route.id}`)
  await tap(page, tree(), 'onRetry')
  assert.equal(originReads, before + 1)
  assert.equal(findTap(tree(), 'onRetry'), undefined)
  assert.equal(page.data.item.content, `正文 ${route.id}`)
})

function confirmTimelineSearch(page, root) {
  const input = findTap(root, 'onSearchConfirm', undefined, undefined, 'bindconfirm')
  assert.ok(input, 'compiled keyboard search')
  return dispatchCompiled(page, input, 'bindconfirm', { value: page.data.searchKeyword })
}

function openTimelineFilters(page, render) {
  const root = render(page.data)
  if (!page.data.timelineFiltersOpen) tap(page, root, 'onToggleTimelineFilters')
  return render(page.data)
}

function applyTravelFilter(page, render) {
  tap(page, openTimelineFilters(page, render), 'onPickFilter', 'key', 'travel')
  return tap(page, render(page.data), 'onApplyTimelineFilters')
}

function dispatchCompiled(page, node, binding, detail) {
  const dataset = Object.fromEntries(Object.entries(node.attr).filter(([attr]) => attr.startsWith('data-'))
    .map(([attr, value]) => [attr.slice(5).replace(/-([a-z])/g, (_, letter) => letter.toUpperCase()), value]))
  return page[node.attr[binding]]({ currentTarget: { dataset }, detail })
}

test('第283轮、第307轮 搜索结果打开详情，定位首处并标出每处字面命中', async t => {
  const renderList = renderCompiledPage('moments')
  const renderDetail = renderCompiledPage('moment-detail')
  const nodes = node => node && typeof node === 'object' ? [node, ...(node.children ?? []).flatMap(nodes)] : []
  const text = node => typeof node === 'string' ? node : (node?.children ?? []).map(text).join('')
  const prefix = 'AAAb 只是相似字串。\n' + '合成回忆的开头，沿河走了很久。\n'.repeat(22)
  const suffix = '  后接原样符号 < & >。\n' + '完整保留后文。\n'.repeat(20) + '再出现一次 A+B。'
  const content = `${prefix}a+B${suffix}`
  const photos = Array.from({ length: 3 }, (_, i) => `https://media.test/283-${i}.jpg`)
  const rows = [
    placePost('z-match', 30, '合成地点', { content, images: photos, tag: 'travel', authorRole: 'A' }),
    placePost('y-next', 30, '合成地点', { content: `${prefix}A+b\n另一条的结尾。`, tag: 'travel' }),
    placePost('short', 30, '合成地点', { content: '短正文 a+b', tag: 'daily' }),
    placePost('no-hit', 30, '合成地点', { content: `${prefix}没有字面命中。` }),
    placePost('other-space', 30, '合成地点', { content, coupleId: 'another-synthetic-space' }),
    placePost('repeated', 30, '合成地点', { content: '重复文字 a+B。\n'.repeat(110) + '尾段仍完整。' }),
  ]
  const cloud = loadCloud(rows)
  const mediaReads = []
  const commentReads = []
  let navigation
  const f = mount({
    invokeCloud: cloud.invoke,
    getNeighbors: null,
    listComments: async id => { commentReads.push(id); return [] },
    resolveCloudUrls: async ids => {
      mediaReads.push(Array.from(ids))
      return Object.fromEntries(ids.map(id => [id, id]))
    },
    navigateTo: options => { navigation = options },
    timelineTags: [{ key: 'travel', label: '旅行' }],
    timelineStore: { getOnThisDayMoments: async () => [] },
  })
  f.launch().resolve({ ...ready, couple: { id: 'space', startDate: '2024-01-01' } })
  const list = f.mountTimeline()
  await list.onShow()
  t.after(() => { list.onUnload(); f.page.onUnload() })
  const listTree = () => renderList(list.data)
  applyTravelFilter(list, renderList)
  await flush()
  const enter = value => dispatchCompiled(list, findTap(listTree(), 'onSearchInput', undefined, undefined, 'bindinput'), 'bindinput', { value })
  enter(' A+b ')
  confirmTimelineSearch(list, listTree())
  await flush()
  enter('尚未提交的新词')
  const card = findTap(listTree(), 'onTapScene', 'id', 'z-match')
  assert.ok(card, '编译后的搜索结果包含目标回忆')
  const snippet = nodes(card).find(node => node.attr?.class === 'scene__search-keyword')
  assert.equal(text(snippet), 'a+B', '列表已经展示原文命中片段')
  dispatchCompiled(list, card, 'bindtap')
  const url = new URL(navigation.url, 'https://local.test')
  const options = Object.fromEntries(url.searchParams)
  assert.equal(url.pathname, '/pages/moment-detail/moment-detail')
  assert.deepEqual(JSON.parse(options.filters), { tag: 'travel', keyword: 'A+b' })
  list.onHide()

  const page = f.page
  await page.onLoad({ ...options, filters: encodeURIComponent(options.filters) })
  const detailTree = () => renderDetail(page.data)
  const byId = (tree, id) => nodes(tree).find(node => node.attr?.id === id)
  const jump = tree => findTap(tree, 'onJumpToSearchMatch')
  const caption = byId(detailTree(), 'detail-caption')
  assert.equal(text(caption), content)
  const highlights = nodes(caption).filter(node => node.attr?.class === 'caption__search-match').map(text)
  assert.deepEqual(highlights, ['a+B', 'A+B'], '完整正文应标出两处字面命中并保留原大小写')
  assert.equal(findTap(detailTree(), 'onTapEdit'), undefined, '对方记录维持原有编辑权限')
  t.diagnostic(`实际列表路由 ${url.search}，列表原文命中 ${text(snippet)}，详情正文 ${text(caption).length} 字符，定位入口 ${Number(!!jump(detailTree()))}`)
  const firstJump = jump(detailTree())
  assert.ok(firstJump, '长正文已有命中，但详情编译模板缺少「读到标记处」')
  assert.equal(firstJump.tag, 'wx-button')
  assert.equal(text(firstJump), '读到第一处 · 共 2 处')
  assert.equal(findTap(detailTree(), 'onJumpToSearchMatch', 'search-edge', 'last'), undefined)
  const readCounts = () => [f.cloudCalls.length, f.detailReads.length, f.neighborReads.length, mediaReads.length, commentReads.length]
  const beforeJump = readCounts()
  const firstScroll = f.scrolls.length
  dispatchCompiled(page, firstJump, 'bindtap')
  await flush()
  const [scroll] = f.scrolls.slice(firstScroll)
  assert.equal(scroll?.selector, '#detail-search-match')
  const target = byId(caption, scroll.selector.slice(1))
  assert.equal(text(target), 'a+B')
  assert.equal(nodes(detailTree()).filter(node => node.attr?.id === target.attr.id).length, 1)
  assert.equal(nodes(caption).some(node => node.tag === 'wx-rich-text'), false)
  assert.equal(findTap(detailTree(), 'onJumpBetweenCaptionAndPhotos'), undefined)
  assert.deepEqual(f.scrolls.slice(firstScroll).map(({ selector }) => selector), ['#detail-search-match'])
  assert.deepEqual(readCounts(), beforeJump)
  t.diagnostic(`命中原文 ${text(target)}，命中位于字符 ${prefix.length}，完整正文 ${content.length} 字符，定位一次，新增读取 0`)

  await tap(page, detailTree(), 'onTapNext')
  assert.equal(page.data.item?.id, 'y-next')
  assert.equal(text(byId(detailTree(), 'detail-search-match')), 'A+b')
  const secondJump = jump(detailTree())
  const beforeStale = readCounts()
  const beforeStaleScroll = f.scrolls.length
  dispatchCompiled(page, firstJump, 'bindtap')
  assert.equal(f.scrolls.length, beforeStaleScroll)
  dispatchCompiled(page, secondJump, 'bindtap')
  assert.equal(f.scrolls.length, beforeStaleScroll + 1)
  assert.deepEqual(readCounts(), beforeStale)
  t.diagnostic('翻到另一条仍命中的回忆后，上一条旧按钮滚动 0 次、读取 0 次')

  for (const [id, filters, expected] of [
    ['short', options.filters, rows[2].content],
    ['no-hit', options.filters, rows[3].content],
    ['z-match', undefined, content],
    ['z-match', '%malformed', content],
    ['z-match', '{"keyword":42}', content],
    ['missing', options.filters, ''],
    ['other-space', options.filters, ''],
  ]) {
    const detail = f.mountDetail()
    await detail.onLoad({ id, filters })
    const tree = renderDetail(detail.data)
    assert.equal(text(byId(tree, 'detail-caption')), expected, `${id} ${filters}`)
    assert.equal(jump(tree), undefined, `${id} ${filters}`)
    assert.equal(byId(tree, 'detail-search-match'), undefined, `${id} ${filters}`)
    detail.onUnload()
  }
  t.diagnostic('短文、无字面命中、无筛选词、损坏筛选、非字符串词、记录丢失及跨空间记录均无定位入口与锚点')
  const repeated = f.mountDetail()
  try {
    await repeated.onLoad({ id: 'repeated', filters: options.filters })
    const tree = renderDetail(repeated.data)
    const fullCaption = byId(tree, 'detail-caption')
    assert.equal(text(fullCaption), rows.at(-1).content)
    assert.equal(nodes(fullCaption).filter(node => node.attr?.class === 'caption__search-match').length, 100)
    assert.equal(text(jump(tree)), '读到第一处 · 前 100 处高亮')
    const lastJump = findTap(tree, 'onJumpToSearchMatch', 'search-edge', 'last')
    assert.equal(text(lastJump), '读到最后一处标记')
    const beforeLast = f.scrolls.length
    dispatchCompiled(repeated, lastJump, 'bindtap')
    assert.equal(f.scrolls.length, beforeLast + 1)
    assert.equal(f.scrolls.at(-1).selector, '#detail-search-match-100')
  } finally {
    repeated.onUnload()
  }
})

test('第396轮、第440轮 搜索长正文逐处或直达末处，失败重试并回到筛选', async t => {
  const phrase = '合成回忆段落，沿着河流走了很远。\n'.repeat(20)
  const body = `${phrase}海边一${phrase}海边二${phrase}海边三`
  const cloud = loadCloud([placePost('search-three', 30, '合成地点', { content: body })])
  let navigation
  const scrolls = []
  const f = mount({ invokeCloud: cloud.invoke, getNeighbors: null, navigateTo: opts => { navigation = opts },
    timelineStore: { getOnThisDayMoments: async () => [] },
    pageScroll(options) {
      if (options.selector?.startsWith('#detail-search-match')) scrolls.push(options)
    },
  })
  f.launch().resolve({ ...ready, couple: { id: 'space', startDate: '2024-01-01' } })
  const list = f.mountTimeline()
  await list.onShow()
  const listTree = () => renderCompiledPage('moments')(list.data)
  const type = value => dispatchCompiled(list, findTap(listTree(), 'onSearchInput', undefined, undefined, 'bindinput'), 'bindinput', { value })
  type('海边')
  confirmTimelineSearch(list, listTree())
  await flush()
  type('尚未提交')
  tap(list, listTree(), 'onTapScene', 'id', 'search-three')
  list.onHide()
  const { page } = f
  t.after(() => { page.onUnload(); list.onUnload() })
  const options = Object.fromEntries(new URL(navigation.url, 'https://local.test').searchParams)
  await page.onLoad({ ...options, filters: encodeURIComponent(options.filters) })
  const render = renderCompiledPage('moment-detail')
  const tree = () => render(page.data)
  const click = (handler, key, value) => tap(page, tree(), handler, key, value)
  const readCounts = () => [f.cloudCalls.length, f.detailReads.length, f.neighborReads.length]
  const before = readCounts()
  click('onJumpToSearchMatch')
  assert.equal(scrolls[0].selector, '#detail-search-match')
  scrolls[0].success?.({ errMsg: 'pageScrollTo:ok' })
  const next = () => findTap(tree(), 'onStepSearchMatch', 'step', 1)
  t.diagnostic(`首处之外的直接定位入口=${Number(!!next())}`)
  assert.ok(next(), '无需手动越过正文即可定位第二处')
  const ids = node => typeof node === 'object' && node ? [node.attr?.id, ...node.children.flatMap(ids)] : []
  assert.deepEqual(ids(tree()).filter(id => id?.startsWith('detail-search-match')), [
    'detail-search-match', 'detail-search-match-2', 'detail-search-match-3',
  ])
  click('onStepSearchMatch', 'step', 1)
  const failed = scrolls[1]
  assert.equal(failed.selector, '#detail-search-match-2')
  failed.fail({ errMsg: 'pageScrollTo:fail synthetic' })
  assert.match(f.toasts.at(-1), /未能定位/)
  click('onStepSearchMatch', 'step', 1)
  assert.equal(scrolls[2].selector, '#detail-search-match-2')
  scrolls[2].success({ errMsg: 'pageScrollTo:ok' })
  click('onStepSearchMatch', 'step', 1)
  assert.equal(scrolls[3].selector, '#detail-search-match-3')
  scrolls[3].success({ errMsg: 'pageScrollTo:ok' })
  click('onStepSearchMatch', 'step', -1)
  assert.equal(scrolls[4].selector, '#detail-search-match-2')
  scrolls[4].success({ errMsg: 'pageScrollTo:ok' })
  const stale = next()
  click('onStepSearchMatch', 'step', 1)
  click('onCloseSearchMatches')
  scrolls[5].success({ errMsg: 'pageScrollTo:ok' })
  dispatchCompiled(page, stale, 'bindtap')
  assert.equal(scrolls.length, 6)
  assert.equal(next(), undefined)
  const last = () => findTap(tree(), 'onJumpToSearchMatch', 'search-edge', 'last')
  t.diagnostic(`首处加两次下一处可到第三处，末处直达入口=${Number(!!last())}`)
  assert.ok(last(), '正文顶部应能一步定位第三处')
  dispatchCompiled(page, last(), 'bindtap')
  assert.equal(scrolls[6].selector, '#detail-search-match-3')
  scrolls[6].complete({ errMsg: 'pageScrollTo:fail synthetic' })
  assert.match(f.toasts.at(-1), /未能定位/)
  assert.equal(page.data.searchMatchIndex, -1)
  dispatchCompiled(page, last(), 'bindtap')
  assert.equal(scrolls[7].selector, '#detail-search-match-3')
  scrolls[7].success({ errMsg: 'pageScrollTo:ok' })
  assert.equal(page.data.searchMatchIndex, 2)
  click('onStepSearchMatch', 'step', -1)
  assert.equal(scrolls[8].selector, '#detail-search-match-2')
  scrolls[8].success({ errMsg: 'pageScrollTo:ok' })
  assert.equal(page.data.searchMatchIndex, 1)
  assert.deepEqual(readCounts(), before)
  const staleLast = last()
  page.onHide()
  dispatchCompiled(page, staleLast, 'bindtap')
  assert.equal(scrolls.length, 9)
  await list.onShow()
  assert.equal(list.data.submittedKeyword, '海边')
  assert.equal(list.data.draftKeyword, '尚未提交')
  assert.ok(findTap(listTree(), 'onTapScene', 'id', 'search-three'))
})

test('第396轮 只收到复制失败完成回执时提示一次，正文仍可复制', async t => {
  const body = Array(30).fill('合成正文用于测试复制，不提交云端。').join('\n')
  const copies = []
  const f = mount({ getMoment: async id => ({ ...moment(id), content: body }), clipboard: options => copies.push(options) })
  f.launch().resolve(ready)
  const { page } = f
  t.after(() => page.onUnload())
  await page.onLoad({ id: 'copy-body' })
  const render = renderCompiledPage('moment-detail')
  const copy = () => tap(page, render(page.data), 'onCopyCaption')
  const failure = { errMsg: 'setClipboardData:fail synthetic' }
  copy()
  copies[0].complete?.(failure)
  t.diagnostic(`只回失败 complete 的提示=${f.toasts.length}`)
  assert.deepEqual(f.toasts, ['未能复制正文，请重试'])
  copies[0].fail(failure)
  copy()
  copies[1].complete({ errMsg: 'setClipboardData:ok' })
  assert.deepEqual(copies.map(entry => entry.data), [body, body])
  assert.equal(f.toasts.length, 1)
  copy()
  page.onHide()
  copies[2].complete(failure)
  assert.equal(f.toasts.length, 1)
  assert.deepEqual(f.detailReads, ['copy-body'])
})

test('第257轮 详情首屏按地址辨认同名地点且跟随编辑更新', async t => {
  const render = renderCompiledPage('moment-detail')
  const name = '同名公园'
  const makeLocation = (latitude, address) => ({ name, address, latitude, longitude: 121 })
  let current = placePost('z', 30, name, { authorRole: 'B', location: makeLocation(30, '合成北路 10 号') })
  const partner = placePost('y', 31, name, { location: makeLocation(31, '合成南路 20 号') })
  const sameStation = placePost('x', 31, name)
  const invoke = (action, payload) => loadCloud([current, partner, sameStation]).invoke(action, payload)
  let child
  const north = await openPlaceFixture(invoke, 'z', { navigateTo: options => { child = options } })
  const south = await openPlaceFixture(invoke, 'y')
  t.after(() => { north.page.onUnload(); south.page.onUnload() })
  const flat = node => node && typeof node === 'object' ? [node, ...(node.children ?? []).flatMap(flat)] : []
  const addressOf = fixture => flat(render(fixture.page.data)).find(node => node.attr?.class?.split(/\s+/).includes('detail-location'))?.children
    .flatMap(node => node.children ?? []).join('').split(' · ')[1]
  const initial = [addressOf(north), addressOf(south)]
  t.diagnostic(`同名地点详情首屏可按地址区分 ${initial.filter(Boolean).length}/2`)
  assert.deepEqual(initial, ['合成北路 10 号', '合成南路 20 号'])
  assert.deepEqual(north.cloudCalls.map(({ action }) => action), ['getMoment'])
  assert.deepEqual(south.cloudCalls.map(({ action }) => action), ['getMoment'])

  tap(north.page, render(north.page.data), 'onTapEdit', 'moment-id', 'z')
  assert.equal(child.url, '/pages/compose/compose?id=z')
  child.success?.()
  north.page.onHide()
  current = placePost('z', 31, name, { authorRole: 'B', location: makeLocation(31, '合成南路 20 号') })
  await north.page.onShow()
  assert.equal(addressOf(north), '合成南路 20 号')
  await tap(north.page, render(north.page.data), 'onTogglePlaceMemories')
  assert.deepEqual(placeIds(north.page), ['y', 'x'])
  assert.deepEqual(north.cloudCalls.map(({ action }) => action), ['getMoment', 'getMoment', 'listMoments'])
  assert.equal(north.cloudCalls.at(-1).payload.locationKey, '31.0000,121.0000')

  const withoutAddress = await openPlaceFixture(invoke, 'x')
  t.after(() => withoutAddress.page.onUnload())
  assert.equal(addressOf(withoutAddress), undefined)
  assert.ok(findTap(openDetailMore(withoutAddress.page, render), 'onTogglePlaceMemories'))

  current = placePost('z', 31, name, { location: makeLocation(31, ` ${name} `) })
  const duplicateAddress = await openPlaceFixture(invoke, 'z')
  t.after(() => duplicateAddress.page.onUnload())
  assert.equal(addressOf(duplicateAddress), undefined, '地址与名称相同时只需显示一次')
})

test('第241轮 同地点列表给相似正文的辨认词留出第二行', async () => {
  const render = renderCompiledPage('moment-detail')
  const prefix = '我们沿着江边慢慢走到老码头又在同一张长椅上坐了一会儿然后去看'
  const cloud = loadCloud([
    placePost('z', 30),
    placePost('y', 30, '同名站', { content: `${prefix}日落` }),
    placePost('x', 30, '同名站', { content: `${prefix}烟花` }),
  ])
  let navigation
  const f = await openPlaceFixture(cloud.invoke, 'z', { navigateTo: options => { navigation = options } })
  const { page } = f
  await tap(page, render(page.data), 'onTogglePlaceMemories')
  const tree = render(page.data)
  const labels = ['y', 'x'].map(id => {
    const row = findTap(tree, 'onTapPlaceMemory', 'id', id)
    const label = row.children.find(node => node.attr?.class === 'place-memories__summary')
    return label.children.join('')
  })
  assert.deepEqual(labels, [`${prefix}日落`, `${prefix}烟花`])
  tap(page, tree, 'onTapPlaceMemory', 'id', 'x')
  assert.equal(navigation.url, '/pages/moment-detail/moment-detail?id=x&fromPlace=1')
  assert.deepEqual(f.cloudCalls.map(({ action }) => action), ['getMoment', 'listMoments'])

  const css = fs.readFileSync(path.join(__dirname, '../miniprogram/pages/moment-detail/moment-detail.wxss'), 'utf8')
  const rowStyle = css.match(/\.place-memories__row\s*\{([^{}]*)\}/g).at(-1)
  const summaryStyle = css.match(/\.place-memories__summary\s*\{([^{}]*)\}/)[1]
  const stacked = /flex-direction:\s*column/.test(rowStyle)
  const lines = Number(summaryStyle.match(/-webkit-line-clamp:\s*(\d+)/)?.[1] ?? 1)
  console.log(`第241轮 同地点摘要：日期独占一行 ${stacked}、摘要行数 ${lines}、列表读取 1 次、直接打开 ${navigation.url}`)
  assert.equal(stacked, true)
  assert.equal(lines, 2)
  assert.doesNotMatch(summaryStyle, /white-space:\s*nowrap/)
})

test('第227轮 长详情首图与地点层次、同地点回看和旧地点回退', async t => {
  const render = renderCompiledPage('moment-detail')
  const flatten = node => node && typeof node === 'object' ? [node, ...(node.children ?? []).flatMap(flatten)] : []
  const text = node => typeof node === 'string' ? node : (node?.children ?? []).map(text).join('')
  const name = '沿江步道'
  const images = Array.from({ length: 4 }, (_, i) => `https://media.test/round-227-${i}.jpg`)
  const content = '沿江走了很久，想起上一次来这里。\n'.repeat(80).trim()

  for (const scenario of ['坐标地点', '无地点', '旧版只有地点文字']) await t.test(scenario, async t => {
    const hasPlace = scenario !== '无地点'
    const legacy = scenario === '旧版只有地点文字'
    const latitude = legacy ? null : 30
    const longMoment = placePost('z', latitude, name, { images, content })
    if (!hasPlace) longMoment.location = null
    const cloud = loadCloud([longMoment, placePost('y', latitude, name), placePost('x', 31, '另一站')])
    const invoke = async (action, payload) => {
      const result = await cloud.invoke(action, payload)
      if (legacy && action === 'getMoment') delete result.data.locationKey
      return result
    }
    let navigation
    const f = await openPlaceFixture(invoke, 'z', {
      navigateTo: options => { navigation = options },
      resolveCloudUrls: async ids => Object.fromEntries(ids.map(id => [id, id])),
    })
    const { page } = f
    const root = () => render(page.data)
    const frame = flatten(root())
    const lead = frame.findIndex(node => node.attr?.id === 'detail-photo-gallery')
    const gallery = frame[lead]
    const caption = frame.findIndex(node => node.attr?.id === 'detail-caption')
    assert.ok(lead >= 0 && lead < caption, '默认页按日期、照片、正文展示')
    const photoTiles = flatten(gallery).filter(node => node.attr?.bindtap === 'onTapImage')
    assert.deepEqual(photoTiles.map(node => node.attr['data-src']), images)
    const location = frame.find(node => node.attr?.class?.split(/\s+/).includes('detail-location'))
    assert.equal(text(location).includes(name), hasPlace)
    assert.equal(findTap(root(), 'onTogglePlaceMemories'), undefined)
    assert.deepEqual(f.cloudCalls.map(({ action }) => action), ['getMoment'])

    if (hasPlace) {
      assert.equal(page.data.item.locationKey, legacy ? `name:${name}` : '30.0000,121.0000')
      assert.ok(findTap(openDetailMore(page, render), 'onTogglePlaceMemories'))
      assert.equal(page.data.placeMemories.expanded, false)
      const opening = tap(page, root(), 'onTogglePlaceMemories')
      await tap(page, root(), 'onTogglePlaceMemories')
      await opening
      await tap(page, root(), 'onTogglePlaceMemories')
      assert.deepEqual(placeIds(page), ['y'])
      assert.ok(findTap(root(), 'onTapPlaceMemory', 'id', 'y'))
      assert.deepEqual(f.cloudCalls.map(({ action }) => action), ['getMoment', 'listMoments'])
      assert.equal(f.cloudCalls[1].payload.locationKey, legacy ? undefined : '30.0000,121.0000')
      assert.equal(f.cloudCalls[1].payload.locationPreview, legacy ? undefined : true)

      tap(page, root(), 'onTapPlaceMemory', 'id', 'y')
      assert.equal(navigation?.url, '/pages/moment-detail/moment-detail?id=y&fromPlace=1')
      page.onHide()
      const child = await openPlaceFixture(invoke, 'y', { route: { id: 'y', fromPlace: '1' } })
      assert.equal(child.page.data.item.id, 'y')
      assert.deepEqual(child.cloudCalls.map(({ action }) => action), ['getMoment'])
      child.page.onUnload()
      await page.onShow()
      assert.equal(page.data.item.id, 'z')
      assert.equal(findTap(root(), 'onTapPlaceMemory', 'id', 'y'), undefined)
      assert.ok(findTap(openDetailMore(page, render), 'onTapPlaceMemory', 'id', 'y'))
      assert.deepEqual(f.cloudCalls.map(({ action }) => action), ['getMoment', 'listMoments', 'getMoment'])
    }
    assert.equal(page.data.item.content, content)
    assert.deepEqual(Array.from(page.data.item.images, image => image.src), images)
    assert.deepEqual(f.scrolls, [])
    const reads = f.cloudCalls.map(({ action }) => action)
    page.onUnload()
    t.diagnostic(JSON.stringify({ hasPlace, photos: photoTiles.length, reads }))
  })
})

function detailHeaderDates(root) {
  const nodes = node => node && typeof node === 'object' ? [node, ...(node.children ?? []).flatMap(nodes)] : []
  const text = node => typeof node === 'string' ? node : (node?.children ?? []).map(text).join('')
  const dates = nodes(root).filter(node => node.attr?.class?.split(/\s+/).some(name =>
    ['head__date', 'head__note', 'head__published'].includes(name)))
    .map(node => text(node).replace(/\s+/g, ' ').trim())
  assert.ok(dates.length, 'compiled primary date header')
  return dates
}

test('第218轮 编译详情页头显示当前回忆的年份', async t => {
  const render = renderCompiledPage('moment-detail')
  const header = page => detailHeaderDates(render(page.data))

  for (const role of ['A', 'B']) {
    await t.test(`第316轮 角色 ${role} 翻阅往年今天时更新或移除发布日期`, async t => {
      const openerChannel = new EventEmitter()
      const records = {
        newer: { momentDate: '2024-06-12', createdAt: Date.parse('2025-12-31T16:05:00Z') },
        older: { authorRole: 'A', momentDate: '2022-06-12', createdAt: Date.parse('2022-06-17T04:00:00Z') },
        ordinary: { momentDate: '2021-06-12', createdAt: Date.parse('2021-06-11T16:15:00Z') },
      }
      const viewer = { ...ready, role, openid: role === 'A' ? 'owner' : ready.openid }
      const f = mount({ openerChannel, getMoment: async id => ({ ...moment(id), ...records[id] }) })
      const root = () => render(f.page.data)
      f.launch().resolve(viewer)
      await f.page.onLoad({ id: 'newer', fromOnThisDay: '1' })
      openerChannel.emit('onThisDayContext', {
        owner: JSON.stringify([viewer.openid, viewer.role, viewer.couple.id]),
        date: '2026-06-12', ids: ['newer', 'older', 'ordinary'],
      })
      t.diagnostic(`跨年补记页头 ${header(f.page).join(' / ')}`)
      assert.deepEqual(header(f.page), ['2024年6月12日 · 补记'])
      assert.equal(Boolean(findTap(openDetailMore(f.page, render), 'onTapEdit', 'moment-id', 'newer')), role === 'B')
      assert.equal(findTap(root(), 'onJumpToComments', 'moment-id', 'newer'), undefined)
      await tap(f.page, root(), 'onTapNext', 'neighbor-id', 'older')
      assert.deepEqual(header(f.page), ['2022年6月12日 · 补记'])
      assert.equal(Boolean(findTap(openDetailMore(f.page, render), 'onTapEdit', 'moment-id', 'older')), role === 'A')
      await tap(f.page, root(), 'onTapNext', 'neighbor-id', 'ordinary')
      assert.deepEqual(header(f.page), ['2021年6月12日 · 00:15'])
      assert.equal(Boolean(findTap(openDetailMore(f.page, render), 'onTapEdit', 'moment-id', 'ordinary')), role === 'B')
      assert.equal(findTap(root(), 'onJumpToComments', 'moment-id', 'ordinary'), undefined)
      await tap(f.page, root(), 'onTapPrev', 'neighbor-id', 'older')
      assert.deepEqual(header(f.page), ['2022年6月12日 · 补记'])
      f.page.onUnload()
    })
  }

  const cases = [
    {
      name: '历史搜索中的旧记录按北京时间确定年份，保留个人记录时间',
      fields: { createdAt: Date.parse('2023-12-31T16:05:00Z') },
      routeOptions: { filters: encodeURIComponent(JSON.stringify({ keyword: '正文' })) },
      expected: '2024年1月1日 · 00:05',
    },
    {
      name: '系统记录保留原有时间',
      fields: { kind: 'system', momentDate: '2021-01-01', createdAt: Date.parse('2021-01-01T00:15:00Z') },
      expected: '2021年1月1日 · 08:15',
    },
    {
      name: '日期未知但有实际记录时间时只显示一个分隔符',
      fields: { momentDate: '0000-00-00' },
      expected: '日期未知 · 08:00',
    },
    {
      name: '旧记录归一为零时间戳时不显示虚假的 08:00',
      fields: { momentDate: '0000-00-00', createdAt: 0 },
      expected: '日期未知',
    },
    {
      name: '旧记录只有回忆日期时保留年、月日和星期',
      fields: { momentDate: '2024-06-12', createdAt: 0 },
      expected: '2024年6月12日',
    },
    {
      name: '第316轮 仅有排序时间推断发生日时保留旧标签',
      fields: { sortAt: Date.parse('2024-06-12T04:00:00Z') },
      expected: '2024年6月12日 · 补记',
    },
    {
      name: '第316轮 不存在的发生日期不会滚动为次月',
      fields: { momentDate: '2025-02-29' },
      expected: '日期未知',
    },
    {
      name: '第316轮 超出四位年份的发布时间不显示',
      fields: { momentDate: '2024-06-12', createdAt: Date.parse('9999-12-31T16:00:00Z') },
      expected: '2024年6月12日',
    },
    {
      name: '第316轮 非数值的发布时间不显示',
      fields: { momentDate: '2024-06-12', createdAt: '1767225600000' },
      expected: '2024年6月12日',
    },
  ]
  for (const { name, fields, routeOptions, expected } of cases) {
    await t.test(name, async () => {
      const f = mount({ getMoment: async id => ({ ...moment(id), ...fields }) })
      f.launch().resolve(ready)
      await f.page.onLoad({ id: 'historical', ...routeOptions })
      assert.deepEqual(header(f.page), [expected])
      f.page.onUnload()
    })
  }
})

test('第224轮 回看同文评论时按北京时间辨认，旧评论缺时间仍显示', async t => {
  const render = renderCompiledPage('moment-detail')
  const nodes = node => node && typeof node === 'object' ? [node, ...(node.children ?? []).flatMap(nodes)] : []
  const f = mount({ listComments: async () => [
    { id: 'a', authorRole: 'A', content: '想念这一天', createdAt: Date.parse('2025-12-31T15:58:00Z') },
    { id: 'b', authorRole: 'A', content: '想念这一天', createdAt: Date.parse('2025-12-31T16:03:00Z') },
    { id: 'legacy', authorRole: 'B', content: '旧评论' },
  ] })
  try {
    f.launch().resolve(ready)
    await f.page.onLoad({ id: 'historical' })
    await flush()
    const rows = nodes(render(f.page.data)).filter(node => node.attr?.class === 'comment')
    const field = (row, className) => nodes(row).find(node => node.attr?.class === className)?.children.join('')
    assert.deepEqual(rows.map(row => row.attr['data-comment-id']).sort(), ['a', 'b', 'legacy'])
    const [first, second, legacy] = ['a', 'b', 'legacy'].map(id => rows.find(row => row.attr['data-comment-id'] === id))
    assert.equal(field(first, 'comment__text'), '想念这一天')
    assert.equal(field(second, 'comment__text'), '想念这一天')
    assert.equal(field(legacy, 'comment__text'), '旧评论')
    const dates = [first, second, legacy].map(row => field(row, 'comment__date'))
    t.diagnostic(`同文评论可见时间 ${dates.slice(0, 2).filter(Boolean).length}/2，旧评论无日期 ${dates[2] === undefined}`)
    assert.deepEqual(dates, ['2025-12-31 23:58', '2026-01-01 00:03', undefined])
  } finally {
    f.page.onUnload()
  }
})

const round162Photo = 'cloud://round162/photo.jpg'
const round162Other = 'cloud://round162/other.jpg'
const round162Video = 'cloud://round162/video.mp4'
const round162NextPhoto = 'cloud://round162/next.jpg'
const round162NextVideo = 'cloud://round162/next.mp4'
const oldPhotoUrl = 'https://media.test/photo-old.jpg'
const newPhotoUrl = 'https://media.test/photo-new.jpg'
const otherPhotoUrl = 'https://media.test/other.jpg'
const oldVideoUrl = 'https://media.test/video-old.mp4'
const nextVideoUrl = 'https://media.test/next.mp4'
const nextPhotoUrl = 'https://media.test/next.jpg'

async function openRound162Media(getMoment, urls) {
  const sdk = []
  const fallback = []
  const previews = []
  const f = mount({
    getMoment, getNeighbors: async id => id === 'a'
      ? { nextId: 'b', index: 1, total: 2 } : { prevId: 'a', index: 2, total: 2 },
    previewImage: options => previews.push(options),
    mediaCloud: {
      getTempFileURL({ fileList }) {
        const reply = deferred()
        const ids = Array.from(fileList)
        sdk.push({ ids, answer: urls => reply.resolve({ fileList: ids.map(fileID => ({
          fileID, status: urls[fileID] ? 0 : -1, tempFileURL: urls[fileID],
        })) }) })
        return reply.promise
      },
      callFunction({ name, data: { action, payload: { coupleId, fileIDs } } }) {
        assert.deepEqual([name, action, coupleId], ['ours', 'resolveMediaUrls', ready.couple.id])
        const reply = deferred()
        fallback.push({ ids: Array.from(fileIDs), answer: urls => reply.resolve({ result: { ok: true, data: urls } }) })
        return reply.promise
      },
    },
  })
  const render = renderCompiledPage('moment-detail')
  const { page } = f
  const find = (handler, binding = 'bindtap', src) =>
    findTap(render(page.data), handler, src === undefined ? undefined : 'src', src, binding)
  const fire = (node, binding = 'bindtap') => {
    assert.ok(node?.attr?.[binding], `expected compiled ${binding}`)
    return dispatchCompiled(page, node, binding)
  }
  const tap = (handler, src) => {
    if (handler === 'onTapNext' && !find(handler)) openDetailMore(page, render)
    return fire(find(handler, 'bindtap', src))
  }
  const loadPhoto = src => fire(find('onImgLoad', 'bindload', src), 'bindload')
  async function failPreview(src) {
    loadPhoto(src)
    await tap('onTapImage', src)
    assert.equal(previews.at(-1)?.current, src)
    previews.at(-1).fail({ errMsg: 'previewImage:fail' })
  }
  f.launch().resolve(ready)
  const opening = page.onLoad({ id: 'a' })
  await flush()
  assert.equal(sdk.length, 1)
  sdk[0].answer(urls)
  await opening
  return { ...f, sdk, fallback, previews, find, fire, tap, loadPhoto, failPreview }
}

const previewOptions = ({ current, urls }) => ({ current, urls: Array.from(urls) })

for (const outcome of ['详情后交接', '手动预览后交接', '网络重试', '目标移除', '隐藏', '卸载', '翻条', '换账号再切回']) {
  test(`第170轮 首页原图交接 · ${outcome}`, async t => {
    const channel = new EventEmitter()
    const signing = deferred()
    const previews = []
    const requests = []
    let reads = 0
    const photos = outcome === '目标移除' ? [round162Other] : [round162Other, round162Photo]
    const f = mount({
      openerChannel: channel,
      getMoment: id => {
        reads++
        if (outcome === '网络重试' && reads === 1) throw new Error('合成网络中断')
        return moment(id, 'B', id === 'a' ? photos : [nextPhotoUrl])
      },
      resolveCloudUrls(ids) {
        requests.push(Array.from(ids))
        return ids.includes(round162Other) ? signing.promise : Promise.resolve({ [nextPhotoUrl]: nextPhotoUrl })
      },
      previewImage: options => previews.push(options),
      getNeighbors: async id => id === 'a' ? { nextId: 'b', index: 1, total: 2 } : { prevId: 'a', index: 2, total: 2 },
    })
    const { page } = f
    const render = renderCompiledPage('moment-detail')
    f.launch().resolve(ready)
    const opening = page.onLoad({ id: 'a', fromHomePhoto: '1' })
    await flush()
    const owner = f.session.captureCoupleWriteSession()
    const openPhoto = (id = 'a', fileID = round162Photo) =>
      channel.emit('homePhotoAlbum', id, fileID, () => !!owner.getCurrent())
    openPhoto('different-moment')
    const deliverLate = outcome === '详情后交接'
    const manual = outcome === '手动预览后交接'
    if (!deliverLate && !manual) openPhoto()
    if (outcome === '网络重试') {
      await opening
      assert.match(page.data.loadError, /合成网络中断/)
      void tap(page, render(page.data), 'onRetry')
      await flush()
    }
    const changeAccount = async account => {
      const changing = f.session.syncSession(true)
      f.takeBootstrap().resolve(account)
      await changing
    }
    if (outcome === '隐藏') page.onHide()
    if (outcome === '卸载') page.onUnload()
    if (outcome === '翻条') await tap(page, render(page.data), 'onTapNext')
    if (outcome === '换账号再切回') {
      await changeAccount({ ...ready, openid: 'fixture-different-account' })
      await changeAccount(ready)
    }
    assert.equal(previews.length, 0)
    signing.resolve({ [round162Other]: otherPhotoUrl, [round162Photo]: oldPhotoUrl })
    await opening
    await flush()
    if (manual) {
      const image = findTap(render(page.data), 'onImgLoad', 'src', otherPhotoUrl, 'bindload')
      dispatchCompiled(page, image, 'bindload')
      await tap(page, render(page.data), 'onTapImage', 'src', otherPhotoUrl)
      previews[0].success()
      openPhoto()
    }
    if (deliverLate) {
      assert.equal(previews.length, 0)
      openPhoto()
    }
    openPhoto('a', round162Other)
    const shouldPreview = deliverLate || manual || outcome === '网络重试'
    t.diagnostic(JSON.stringify({ detailReads: f.detailReads, signBatches: requests.length,
      screens: previews.map(previewOptions), detail: page.data.item?.id }))
    assert.deepEqual(previews.map(previewOptions), shouldPreview
      ? [{ current: manual ? otherPhotoUrl : oldPhotoUrl, urls: [otherPhotoUrl, oldPhotoUrl] }] : [])
    if (outcome === '隐藏') {
      await page.onShow()
      openPhoto()
      assert.equal(previews.length, 0)
    }
    assert.equal(channel.listenerCount('homePhotoAlbum'), 0)
    if (outcome === '目标移除') assert.ok(findTap(render(page.data), 'onTapImage', 'src', otherPhotoUrl))
    assert.deepEqual(f.toasts, [])
    page.onUnload()
  })
}

for (const outcome of ['瞬时失败后恢复', '瞬时失败后确认删除', '明确拒绝', '换空间后旧读失败']) {
  test(`第169轮 关闭照片预览后的详情回读 · ${outcome}`, async t => {
    const read = deferred()
    const original = moment('a', 'B', [round162Photo, round162Other])
    let reads = 0
    const f = await openRound162Media(() => {
      if (++reads === 1) return original
      if (reads === 2) return read.promise
      if (outcome === '换空间后旧读失败') assert.equal(f.session.getSession().coupleId, 'round169-new-space')
      return outcome === '瞬时失败后确认删除' ? null : { ...original, content: '回读后的合成正文' }
    }, { [round162Photo]: oldPhotoUrl, [round162Other]: otherPhotoUrl })
    const render = renderCompiledPage('moment-detail')
    const root = () => render(f.page.data)
    f.loadPhoto(oldPhotoUrl)
    f.loadPhoto(otherPhotoUrl)
    await f.tap('onTapImage', otherPhotoUrl)
    const first = f.previews[0]
    assert.deepEqual(previewOptions(first), { current: otherPhotoUrl, urls: [oldPhotoUrl, otherPhotoUrl] })
    f.page.onHide()
    await f.page.onShow()
    assert.deepEqual(f.detailReads, ['a'])
    f.page.onHide()
    const returning = f.page.onShow()
    const firstTile = f.find('onTapImage', 'bindtap', oldPhotoUrl)
    assert.ok(firstTile)
    await f.fire(firstTile)
    const second = f.previews[1]
    assert.deepEqual(previewOptions(second), { current: oldPhotoUrl, urls: [oldPhotoUrl, otherPhotoUrl] })
    first.complete({ errMsg: 'previewImage:fail late' })
    await f.tap('onTapImage', otherPhotoUrl)
    assert.equal(f.previews.length, 2, '旧回执不能释放当前预览')
    second.success()

    const denied = outcome === '明确拒绝'
    const switched = outcome === '换空间后旧读失败'
    if (switched) {
      const changing = f.session.syncSession(true)
      f.takeBootstrap().resolve({ ...ready, couple: { id: 'round169-new-space' } })
      await changing
    }
    read.reject(Object.assign(new Error(denied ? '无权访问该空间' : '合成回读网络失败'), { business: denied }))
    await returning
    const tiles = [oldPhotoUrl, otherPhotoUrl].map(url => f.find('onTapImage', 'bindtap', url)).filter(Boolean)
    const previousText = JSON.stringify(root()).includes(original.content)
    if (tiles.length) await f.fire(tiles[1])
    t.diagnostic(JSON.stringify({ visiblePhotos: tiles.length, previousText, previews: f.previews.length,
      detailReads: f.detailReads.length, signingBatches: f.sdk.length }))
    const stillVisible = !denied && !switched
    assert.equal(previousText, stillVisible)
    assert.equal(tiles.length, stillVisible ? 2 : 0)
    assert.equal(f.previews.length, stillVisible ? 3 : 2)
    assert.match(JSON.stringify(root()), denied ? /无权访问该空间/ : /合成回读网络失败/)
    assert.deepEqual(f.toasts, [])
    if (switched) {
      await f.fire(firstTile)
      assert.equal(f.previews.length, 2)
      const retrying = f.fire(f.find('onRetry'))
      await flush()
      assert.deepEqual(f.sdk.at(-1).ids, [round162Photo, round162Other])
      f.sdk.at(-1).answer({ [round162Photo]: newPhotoUrl, [round162Other]: otherPhotoUrl })
      await retrying
      assert.equal(f.session.getSession().coupleId, 'round169-new-space')
      assert.match(JSON.stringify(root()), /回读后的合成正文/)
      await f.fire(firstTile)
      assert.equal(f.previews.length, 2)
    }
    if (!stillVisible) return
    assert.deepEqual(previewOptions(f.previews[2]), { current: otherPhotoUrl, urls: [oldPhotoUrl, otherPhotoUrl] })
    f.previews[2].success()
    const retryButton = f.find('onRetry')
    const retrying = f.fire(retryButton)
    assert.equal(f.find('onRetry')?.attr.disabled, true)
    await f.fire(retryButton)
    await retrying
    assert.equal(f.find('onRetry'), undefined)
    assert.deepEqual(f.detailReads, ['a', 'a', 'a'])
    assert.equal(f.sdk.length, 1)
    if (outcome === '瞬时失败后确认删除') {
      assert.match(JSON.stringify(root()), /找不到这条了/)
      assert.equal(f.find('onTapImage'), undefined)
      await f.fire(firstTile)
      assert.equal(f.previews.length, 3)
    } else {
      assert.match(JSON.stringify(root()), /回读后的合成正文/)
      const keptTile = f.find('onTapImage', 'bindtap', oldPhotoUrl)
      assert.equal(keptTile.attr['data-key'], firstTile.attr['data-key'])
      await f.fire(keptTile)
      assert.deepEqual(previewOptions(f.previews[3]), { current: oldPhotoUrl, urls: [oldPhotoUrl, otherPhotoUrl] })
    }
  })
}

for (const order of ['详情先回', '原图先回', '详情移除原图', '详情调整图片顺序']) {
  test(`第162轮 原图续签与返页回读 · ${order}`, async t => {
    const read = deferred()
    let count = 0
    const f = await openRound162Media(() => ++count === 1 ? moment('a', 'B', [round162Photo, round162Other]) : read.promise,
      { [round162Photo]: oldPhotoUrl, [round162Other]: otherPhotoUrl })
    await f.failPreview(oldPhotoUrl)
    const originalTile = f.find('onTapImage', 'bindtap', oldPhotoUrl)
    f.page.onHide()
    const showing = f.page.onShow()
    assert.equal(f.page.data.loading, true)
    const restoring = f.fire(originalTile)
    await f.fire(originalTile)
    assert.deepEqual(f.sdk.slice(1).map(batch => batch.ids), [[round162Photo]])
    const restoringRequest = f.sdk.at(-1)
    if (order === '原图先回') {
      restoringRequest.answer({ [round162Photo]: newPhotoUrl })
      await restoring
    }
    const removed = order === '详情移除原图'
    const reordered = order === '详情调整图片顺序'
    const images = reordered ? [round162Other, round162Photo] : [round162Photo, round162Other]
    read.resolve(moment('a', 'B', removed ? [round162Other] : images))
    await showing
    if (order !== '原图先回') {
      restoringRequest.answer({ [round162Photo]: newPhotoUrl })
      await restoring
    }
    const newPreviews = f.previews.slice(1).map(previewOptions)
    const oldTileStillMounted = !!f.find('onTapImage', 'bindtap', oldPhotoUrl)
    t.diagnostic(JSON.stringify({ newPreviews, oldTileStillMounted, detailReads: f.detailReads.length,
      retrySdkBatches: f.sdk.length - 1, fallbackBatches: f.fallback.length }))
    assert.equal(f.mediaCache.peekCachedUrl(round162Photo), newPhotoUrl)
    assert.deepEqual(f.detailReads, ['a', 'a'])
    assert.equal(f.sdk.length, 2)
    assert.equal(f.fallback.length, 0)
    assert.equal(oldTileStillMounted, !removed)
    const previewUrls = reordered ? [otherPhotoUrl, newPhotoUrl] : [newPhotoUrl, otherPhotoUrl]
    assert.deepEqual(newPreviews, removed ? [] : [{ current: newPhotoUrl, urls: previewUrls }])
  })
}

for (const reorder of [false, true]) {
  test(`第162轮 返页前已报错且未重签的照片 · ${reorder ? '原图移位' : '位置不变'}`, async t => {
    let count = 0
    const f = await openRound162Media(() => moment('a', 'B', ++count === 1 || !reorder
      ? [round162Photo, round162Other] : [round162Other, round162Photo]),
    { [round162Photo]: oldPhotoUrl, [round162Other]: otherPhotoUrl })
    f.fire(f.find('onMediaError', 'binderror', oldPhotoUrl), 'binderror')
    assert.ok(f.find('onTapImage', 'catchtap', oldPhotoUrl))
    f.loadPhoto(otherPhotoUrl)
    await f.tap('onTapImage', otherPhotoUrl)
    f.previews.at(-1).success()
    f.page.onHide()
    await f.page.onShow()
    f.page.onHide()
    const showing = f.page.onShow()
    await flush()
    const retryAfterDetail = f.find('onTapImage', 'catchtap', oldPhotoUrl)
    const automaticBatches = f.sdk.slice(1)
    for (const batch of automaticBatches) batch.answer({ [round162Photo]: newPhotoUrl })
    await showing
    if (retryAfterDetail) {
      const retrying = f.fire(retryAfterDetail, 'catchtap')
      await f.fire(retryAfterDetail, 'catchtap')
      assert.deepEqual(f.sdk.slice(1).map(batch => batch.ids), [[round162Photo]])
      f.sdk.at(-1).answer({ [round162Photo]: newPhotoUrl })
      await retrying
      f.loadPhoto(newPhotoUrl)
      await f.tap('onTapImage', newPhotoUrl)
      assert.deepEqual(previewOptions(f.previews.at(-1)), {
        current: newPhotoUrl, urls: reorder ? [otherPhotoUrl, newPhotoUrl] : [newPhotoUrl, otherPhotoUrl],
      })
    }
    t.diagnostic(JSON.stringify({ retryAfterDetail: Number(!!retryAfterDetail), automaticSdkBatches: automaticBatches.length,
      manualSdkBatches: f.sdk.length - 1 - automaticBatches.length, detailReads: f.detailReads.length }))
    assert.ok(f.find('onTapImage', 'bindtap', newPhotoUrl))
    assert.deepEqual(f.detailReads, ['a', 'a'])
    assert.equal(f.fallback.length, 0)
    assert.deepEqual([Number(!!retryAfterDetail), automaticBatches.length], [1, 0])
  })
}

for (const removed of [true, false]) {
  test(`第169轮 返页重试原图时回读${removed ? '移除' : '移位'}该照片`, async t => {
    const read = deferred()
    const original = moment('a', 'B', [round162Photo, round162Other])
    let reads = 0
    const f = await openRound162Media(() => ++reads === 1 ? original : read.promise,
      { [round162Photo]: oldPhotoUrl, [round162Other]: otherPhotoUrl })
    f.loadPhoto(otherPhotoUrl)
    await f.failPreview(oldPhotoUrl)
    f.page.onHide()
    const returning = f.page.onShow()
    const retrying = f.tap('onTapImage', oldPhotoUrl)
    const signing = f.sdk.at(-1)
    assert.deepEqual(signing.ids, [round162Photo])
    read.resolve({ ...original, images: removed ? [round162Other] : [round162Other, round162Photo] })
    const phases = []
    await flush()
    // 移除时直接改选；移位时继续等原重签，覆盖回执能按原图身份落到新位置。
    const tile = f.find('onTapImage', 'bindtap', otherPhotoUrl)
    if (tile && removed) await f.fire(tile)
    phases.push(f.previews.length)
    signing.answer({ [round162Photo]: newPhotoUrl })
    await Promise.all([returning, retrying])
    phases.push(f.previews.length)
    const current = f.previews.at(-1)
    await f.tap('onTapImage', otherPhotoUrl)
    phases.push(f.previews.length)
    t.diagnostic(JSON.stringify({ otherTileVisible: !!tile, previewsByPhase: phases,
      latest: previewOptions(current), sdkBatches: f.sdk.length }))
    assert.ok(tile)
    assert.deepEqual(phases, removed ? [2, 2, 2] : [1, 2, 2])
    assert.deepEqual(previewOptions(current), removed
      ? { current: otherPhotoUrl, urls: [otherPhotoUrl] }
      : { current: newPhotoUrl, urls: [otherPhotoUrl, newPhotoUrl] })
    assert.equal(f.sdk.length, 2)
    assert.deepEqual(f.toasts, ['图片预览失败，请重试'])
    current.success()
    await f.tap('onTapImage', otherPhotoUrl)
    assert.equal(f.previews.length, 3)
    assert.deepEqual(previewOptions(f.previews.at(-1)), {
      current: otherPhotoUrl, urls: removed ? [otherPhotoUrl] : [otherPhotoUrl, newPhotoUrl],
    })
  })
}

test('第162轮 切到下一条后，旧原图续签不能抢占当前预览', async t => {
  const f = await openRound162Media(id => moment(id, 'B', [id === 'a' ? round162Photo : round162NextPhoto]),
    { [round162Photo]: oldPhotoUrl })
  await f.failPreview(oldPhotoUrl)
  const oldTile = f.find('onTapImage', 'bindtap', oldPhotoUrl)
  const recovering = f.fire(oldTile)
  const oldBatch = f.sdk.at(-1)
  assert.deepEqual(oldBatch.ids, [round162Photo])
  const turning = f.tap('onTapNext')
  await flush()
  assert.deepEqual(f.sdk.at(-1).ids, [round162NextPhoto])
  f.sdk.at(-1).answer({ [round162NextPhoto]: nextPhotoUrl })
  await turning
  f.loadPhoto(nextPhotoUrl)
  await f.tap('onTapImage', nextPhotoUrl)
  const writes = f.patches.length
  oldBatch.answer({ [round162Photo]: newPhotoUrl })
  await recovering
  await f.fire(oldTile)
  t.diagnostic(JSON.stringify({ lateWrites: f.patches.length - writes, extraSdkBatches: f.sdk.length - 3,
    detailReads: f.detailReads.length, currentPreview: f.previews.at(-1).current }))
  assert.equal(f.page.data.item.id, 'b')
  assert.equal(f.patches.length, writes)
  assert.equal(f.sdk.length, 3)
  assert.deepEqual(f.previews.map(previewOptions), [
    { current: oldPhotoUrl, urls: [oldPhotoUrl] }, { current: nextPhotoUrl, urls: [nextPhotoUrl] },
  ])
})

for (const [description, delayedFile, earlyPhoto, earlyVideo] of [
  ['同时签出', null, true, true],
  ['视频单独走慢兜底', round162NextVideo, true, false],
  ['照片单独走慢兜底', round162NextPhoto, false, false],
]) {
  test(`第162轮 下一条照片和视频 · ${description}`, async t => {
    const f = await openRound162Media(id => id === 'a'
      ? { ...moment(id, 'B', [round162Photo]), videos: [round162Video] }
      : { ...moment(id, 'B', [round162NextPhoto]), videos: [round162NextVideo] },
    { [round162Photo]: oldPhotoUrl, [round162Video]: oldVideoUrl })
    const player = f.find('onMediaError', 'binderror', oldVideoUrl)
    f.fire(player, 'binderror')
    f.fire(player, 'binderror')
    const oldRetry = f.find('onRetryVideo')
    const oldRestoring = f.fire(oldRetry)
    await f.fire(oldRetry)
    assert.deepEqual(f.sdk.slice(1).map(batch => batch.ids), [[round162Video]])
    const oldRequest = f.sdk.at(-1)
    const turning = f.tap('onTapNext')
    await flush()
    const nextBatch = f.sdk.at(-1)
    assert.deepEqual(nextBatch.ids, [round162NextVideo, round162NextPhoto])
    const nextUrls = { [round162NextPhoto]: nextPhotoUrl, [round162NextVideo]: nextVideoUrl }
    nextBatch.answer(Object.fromEntries(Object.entries(nextUrls).filter(([fileID]) => fileID !== delayedFile)))
    await flush()
    assert.equal(f.page.data.item.id, 'b')
    assert.deepEqual(f.fallback.map(batch => batch.ids), delayedFile ? [[delayedFile]] : [])
    if (delayedFile) {
      const signedFile = delayedFile === round162NextVideo ? round162NextPhoto : round162NextVideo
      assert.equal(f.mediaCache.peekCachedUrl(signedFile), nextUrls[signedFile])
    }
    const photoTile = f.find('onTapImage', 'bindtap', nextPhotoUrl)
    const videoVisible = !!f.find('onMediaError', 'binderror', nextVideoUrl)
    const loading = f.page.data.mediaLoading
    if (photoTile) {
      f.loadPhoto(nextPhotoUrl)
      await f.tap('onTapImage', nextPhotoUrl)
      if (f.previews.length) f.previews.at(-1).success()
    }
    const previewsBeforeRelease = f.previews.map(previewOptions)
    const writes = f.patches.length
    const menuWrites = f.shareMenus.length
    oldRequest.answer({ [round162Video]: 'https://media.test/stale.mp4' })
    await oldRestoring
    f.fire(player, 'binderror')
    await f.fire(oldRetry)
    const lateWrites = f.patches.length - writes
    const lateMenuWrites = f.shareMenus.length - menuWrites
    if (delayedFile) f.fallback[0].answer({ [delayedFile]: nextUrls[delayedFile] })
    await turning
    const finalVideo = !!f.find('onMediaError', 'binderror', nextVideoUrl)
    const finalPhotoTile = f.find('onTapImage', 'bindtap', nextPhotoUrl)
    const photoKey = photoTile?.attr['data-key']
    const photoKept = !!photoTile && finalPhotoTile?.attr['data-key'] === photoKey && f.page.data.loadedImgs[photoKey] === true
    if (!photoTile && finalPhotoTile) {
      f.loadPhoto(nextPhotoUrl)
      await f.tap('onTapImage', nextPhotoUrl)
    }
    const sharePath = f.page.onShareAppMessage({ from: 'menu' }).path
    const timelineShareEnabled = typeof f.page.onShareTimeline === 'function'
    t.diagnostic(JSON.stringify({ photoVisible: !!photoTile, previewsBeforeRelease, videoVisible, loading, finalVideo, photoKept,
      sdkBatches: f.sdk.map(batch => batch.ids), fallbackBatches: f.fallback.map(batch => batch.ids),
      lateWrites, lateMenuWrites, sharePath, timelineShareEnabled, detailReads: f.detailReads.length }))
    assert.equal(f.sdk.length, 3)
    assert.equal(f.fallback.length, Number(!!delayedFile))
    assert.deepEqual(f.detailReads, ['a', 'b'])
    assert.equal(lateWrites, 0)
    assert.equal(lateMenuWrites, 0)
    assert.deepEqual([videoVisible, loading, finalVideo, f.page.data.mediaLoading], [earlyVideo, !!delayedFile, true, false])
    assert.equal(f.page.data.mediaError, '')
    assert.deepEqual(f.shareMenus.at(-1), ['show', 'shareAppMessage'])
    assert.equal(sharePath, '/pages/moment-detail/moment-detail?id=b')
    assert.equal(timelineShareEnabled, false)
    assert.ok(finalPhotoTile)
    assert.equal(!!photoTile, earlyPhoto)
    assert.equal(photoKept, earlyPhoto)
    const expectedPreview = { current: nextPhotoUrl, urls: [nextPhotoUrl] }
    assert.deepEqual(previewsBeforeRelease, earlyPhoto ? [expectedPreview] : [])
    assert.deepEqual(f.previews.map(previewOptions), [expectedPreview])
  })
}

test('第156轮 编译详情：默认详情精简，更多按角色展示操作且翻条后收起', async t => {
  const render = renderCompiledPage('moment-detail')
  const nodes = node => node && typeof node === 'object' ? [node, ...(node.children ?? []).flatMap(nodes)] : []
  const byClass = (items, name) => items.find(node => node.attr?.class?.split(/\s+/).includes(name))
  const editControls = items => items.filter(node => node.attr?.bindtap === 'onTapEdit')
  const photos = ['a', 'b', 'c'].map(name => `cloud://local/${name}.jpg`)
  const partner = deferred()
  const f = mount({
    getMoment: async id => id === neighbors.nextId ? partner.promise : moment(id, 'B', photos),
    getNeighbors: async id => id === route.id ? neighbors : { prevId: route.id, nextId: null, index: 2, total: 2 },
    resolveCloudUrls: async ids => Object.fromEntries(ids.map(id => [id, id.replace('cloud://local', 'https://local.test')])),
  })
  const { page } = f
  const root = () => render(page.data)
  f.launch().resolve(ready)
  await page.onLoad({ id: route.id })

  const closed = root()
  const ordered = nodes(closed)
  const caption = byClass(ordered, 'caption')
  const gallery = byClass(ordered, 'gallery')
  assert.ok(ordered.indexOf(gallery) < ordered.indexOf(caption))
  assert.equal(nodes(gallery).filter(node => node.tag === 'wx-image').length, 3)
  assert.equal(ordered.filter(node => node.tag === 'wx-textarea').length, 1)
  assert.doesNotMatch(ordered.flatMap(node => (node.children ?? []).filter(child => typeof child === 'string')).join(' '),
    /记的|按编号|看评论|写评论|暂无新留言/)
  assert.equal(findTap(closed, 'onTapNext').attr.disabled, false)
  for (const handler of ['onTapEdit', 'onTapDelete', 'onUpdateComments', 'onBrowseMomentTag', 'onToggleSameDayMemories']) {
    assert.equal(findTap(closed, handler), undefined, handler)
  }
  assert.equal(findTap(closed, 'onToggleMore').attr.ariaExpanded, false)
  tap(page, closed, 'onToggleMore')
  const opened = root()
  const panel = nodes(opened).find(node => node.tag === 'wx-bottom-sheet')
  assert.equal(panel.attr.visible, true)
  assert.equal(panel.attr['bind:close'], 'onToggleMore')
  assert.equal(panel.attr.title, '这条回忆')
  const [edit] = editControls(nodes(panel))
  assert.equal(edit.attr['data-moment-id'], route.id)
  assert.ok(findTap(panel, 'onTapDelete', 'moment-id', route.id))
  assert.equal(nodes(panel).filter(node => node.tag === 'wx-button' && node.attr?.openType === 'share').length, 1)
  const turning = tap(page, opened, 'onTapNext')
  partner.resolve(moment(neighbors.nextId, 'A', photos))
  await turning
  assert.equal(page.data.item.id, neighbors.nextId)
  assert.equal(page.data.moreOpen, false)
  dispatchCompiled(page, edit, 'bindtap')
  assert.deepEqual(f.edits, [])
  tap(page, root(), 'onToggleMore')
  assert.equal(editControls(nodes(root())).length, 0)
  await tap(page, root(), 'onTapPrev')
  assert.equal(page.data.moreOpen, false)
  tap(page, root(), 'onToggleMore')
  tap(page, root(), 'onTapEdit', 'moment-id', route.id)
  assert.deepEqual(f.edits, [`/pages/compose/compose?id=${route.id}`])
  page.onHide()
  assert.equal(page.data.moreOpen, false)
  page.onUnload()

  const system = mount({ getMoment: async id => ({ ...moment(id), kind: 'system' }) })
  system.launch().resolve(ready)
  await system.page.onLoad({ id: 'system' })
  const systemView = render(system.page.data)
  assert.equal(findTap(systemView, 'onToggleMore'), undefined)
  assert.equal(nodes(systemView).some(node => node.attr?.openType === 'share'), false)
  system.page.onUnload()
})

test('详情编辑连点只导航一次，栈满时给反馈并可重试', async () => {
  const render = renderCompiledPage('moment-detail')
  const requests = []
  const f = mount({ navigateTo: options => requests.push(options) })
  const boot = f.launch()
  const opening = f.page.onLoad({ id: route.id })
  boot.resolve(ready)
  await opening
  const edit = () => tap(f.page, render(f.page.data), 'onTapEdit', 'moment-id', route.id)
  const stackFull = { errMsg: 'navigateTo:fail webview count limit' }
  edit()
  edit()
  for (const request of requests) {
    request.fail?.(stackFull)
    request.complete?.(stackFull)
  }
  assert.deepEqual([requests.length, f.toasts.length], [1, 1], '导航次数、失败提示次数')
  edit()
  assert.deepEqual(f.edits, Array(2).fill(`/pages/compose/compose?id=${route.id}`))
})

for (const reportFailure of [false, true]) {
  test(`第165轮 编辑导航失败后可重试 · ${reportFailure ? 'fail 后 complete' : '仅 complete'}`, async t => {
    const render = renderCompiledPage('moment-detail')
    const requests = []
    const f = mount({ navigateTo: request => requests.push(request) })
    f.launch().resolve(ready)
    await f.page.onLoad({ id: route.id })
    const edit = () => tap(f.page, render(f.page.data), 'onTapEdit', 'moment-id', route.id)
    edit()
    edit()
    assert.equal(requests.length, 1)
    const first = requests[0]
    const failure = { errMsg: 'navigateTo:fail webview count limit' }
    if (reportFailure) first.fail(failure)
    first.complete?.(failure)
    edit()
    const afterRetry = requests.length
    first.fail(failure)
    first.complete?.(failure)
    edit()
    t.diagnostic(JSON.stringify({ afterRetry, navigations: f.edits, toasts: f.toasts }))
    assert.equal(afterRetry, 2)
    assert.deepEqual(f.edits, Array(2).fill(`/pages/compose/compose?id=${route.id}`))
    assert.deepEqual(f.toasts, ['未能打开编辑页，请重试'])
  })
}

for (const reportSuccess of [true, false]) {
  test(`第165轮 编辑导航成功后防止重复打开 · ${reportSuccess ? 'success 后 complete' : '仅 complete'}`, async t => {
    const render = renderCompiledPage('moment-detail')
    const requests = []
    const f = mount({ navigateTo: request => requests.push(request) })
    f.launch().resolve(ready)
    await f.page.onLoad({ id: route.id })
    const edit = () => tap(f.page, render(f.page.data), 'onTapEdit', 'moment-id', route.id)
    edit()
    const first = requests[0]
    const success = { errMsg: 'navigateTo:ok' }
    const failure = { errMsg: 'navigateTo:fail late' }
    if (reportSuccess) first.success?.(success)
    first.complete?.(success)
    first.fail(failure)
    first.complete?.(failure)
    edit()
    const beforeHide = requests.length
    f.page.onHide()
    await f.page.onShow()
    edit()
    t.diagnostic(JSON.stringify({ beforeHide, afterReturn: requests.length, toasts: f.toasts }))
    assert.deepEqual({ beforeHide, afterReturn: requests.length, toasts: f.toasts },
      { beforeHide: 1, afterReturn: 2, toasts: [] })
  })
}

test('第165轮 翻条后的旧编辑回执不能释放当前编辑导航', async () => {
  const render = renderCompiledPage('moment-detail')
  const requests = []
  const f = mount({ navigateTo: request => requests.push(request) })
  f.launch().resolve(ready)
  await f.page.onLoad({ id: route.id })
  const edit = () => tap(f.page, render(f.page.data), 'onTapEdit', 'moment-id', f.page.data.item.id)
  edit()
  await tap(f.page, render(f.page.data), 'onTapNext')
  assert.equal(f.page.data.item.id, neighbors.nextId)
  edit()
  const failure = { errMsg: 'navigateTo:fail late' }
  requests[0].complete?.(failure)
  requests[0].fail(failure)
  requests[0].success?.({ errMsg: 'navigateTo:ok' })
  edit()
  assert.deepEqual(f.edits, [route.id, neighbors.nextId].map(id => `/pages/compose/compose?id=${id}`))
  assert.deepEqual(f.toasts, [])
})

for (const timing of ['后台成功后返页', '返页读完后成功', '返页旧读晚于成功', '返页后再次切入后台才成功', '返页后翻页期间成功']) {
  const turning = timing === '返页后翻页期间成功'
  test(`编辑保存回执：${timing}，${turning ? '继续打开下一条回忆' : '详情显示已保存的正文和地点'}`, async () => {
    const renderDetail = renderCompiledPage('moment-detail')
    const renderCompose = renderCompiledPage('compose')
    const requests = []
    const opener = new EventEmitter()
    const membership = []
    opener.on('placeMembershipChanged', (...args) => membership.push(args))
    const oldLocation = { name: '旧站', address: '', latitude: 30, longitude: 121 }
    const newLocation = { name: '新站', address: '', latitude: 31, longitude: 121 }
    const original = { ...moment(route.id), content: '修改前正文', location: oldLocation, locationKey: '30.0000,121.0000' }
    const updated = { ...original, content: '合成修改后的正文', location: newLocation, locationKey: '31.0000,121.0000' }
    let current = original
    let holdReturnRead = false
    const writeStarted = deferred()
    const writeReceipt = deferred()
    const returnReadStarted = deferred()
    const returnRead = deferred()
    const nextRead = deferred()
    const f = mount({ openerChannel: opener, navigateTo: options => requests.push(options), mergeCloudReads: true,
      async invokeCloud(action, payload) {
        if (turning && action === 'getMoment' && payload.momentId === neighbors.nextId) {
          await nextRead.promise
          return { ok: true, data: moment(neighbors.nextId) }
        }
        assert.equal(payload.momentId, route.id)
        if (action === 'getMoment') {
          const snapshot = current
          if (holdReturnRead) {
            holdReturnRead = false
            returnReadStarted.resolve()
            await returnRead.promise
          }
          return { ok: true, data: snapshot }
        }
        assert.equal(action, 'compareAndUpdateMomentFields')
        assert.equal(payload.content, updated.content)
        assert.deepEqual(structuredClone(payload.location), newLocation)
        writeStarted.resolve()
        await writeReceipt.promise
        current = updated
        return { ok: true, data: current }
      },
    })
    const boot = f.launch()
    const opening = f.page.onLoad({ id: route.id, fromPlace: '1' })
    boot.resolve(ready)
    await opening
    tap(f.page, renderDetail(f.page.data), 'onTapEdit', 'moment-id', route.id)
    const editChannel = new EventEmitter()
    for (const [event, listener] of Object.entries(requests[0].events ?? {})) editChannel.on(event, listener)
    f.page.onHide()
    let showing
    const compose = f.mountCompose({ chooseLocation: ({ success }) => success(newLocation),
      navigateBack: () => { showing = f.page.onShow() },
    })
    compose.getOpenerEventChannel = () => editChannel
    await compose.onLoad({ id: route.id })
    const input = findTap(renderCompose(compose.data), 'onContentInput', undefined, undefined, 'bindinput')
    assert.ok(input, 'compiled content binding')
    compose[input.attr.bindinput]({ detail: { value: updated.content } })
    tap(compose, renderCompose(compose.data), 'onPickLocation')
    const saving = tap(compose, renderCompose(compose.data), 'onSubmit')
    await Promise.race([writeStarted.promise, saving.then(() => assert.fail(`编辑未写入：${f.toasts.join(', ')}`))])
    compose.onHide()
    if (timing === '后台成功后返页') {
      writeReceipt.resolve()
      await saving
      assert.equal(compose.data.saved, true)
      assert.deepEqual(f.exits, [], '后台成功时不自动返回')
      compose.onShow()
      await tap(compose, renderCompose(compose.data), 'onReturnAfterSave')
      compose.onUnload()
    } else {
      compose.onUnload()
      editChannel.removeAllListeners()
      const hidesAgain = timing === '返页后再次切入后台才成功'
      const staleReadPending = timing === '返页旧读晚于成功' || hidesAgain
      holdReturnRead = staleReadPending
      showing = f.page.onShow()
      if (staleReadPending) await returnReadStarted.promise
      else {
        await showing
        assert.equal(f.page.data.item.content, original.content)
      }
      if (hidesAgain) f.page.onHide()
      const next = turning ? tap(f.page, renderDetail(f.page.data), 'onTapNext') : undefined
      writeReceipt.resolve()
      await saving
      await flush()
      if (hidesAgain) {
        assert.equal(f.cloudCalls.filter(call => call.action === 'getMoment').length, 3,
          '详情在后台时不发额外请求')
      }
      const resuming = hidesAgain ? f.page.onShow() : undefined
      returnRead.resolve()
      await resuming
      if (turning) {
        nextRead.resolve()
        await next
        assert.equal(f.page.data.item.id, neighbors.nextId)
        assert.equal(f.cloudCalls.filter(call => call.action === 'getMoment' && call.payload.momentId === route.id).length, 3)
        f.page.onUnload()
        return
      }
    }
    await showing
    await flush()
    const rendered = JSON.stringify(renderDetail(f.page.data))
    assert.deepEqual({ location: f.page.data.item.locationKey, body: rendered.includes(updated.content),
      place: rendered.includes(newLocation.name), membership: structuredClone(membership.at(-1)),
      reads: f.cloudCalls.filter(call => call.action === 'getMoment').length,
      writes: f.cloudCalls.filter(call => call.action === 'compareAndUpdateMomentFields').length }, {
      location: updated.locationKey, body: true, place: true,
      membership: [original.locationKey, updated.locationKey, route.id, { before: oldLocation.name, after: newLocation.name }],
      reads: timing === '后台成功后返页' ? 3 : 4,
      writes: 1,
    })
    f.page.onUnload()
  })
}

async function openEditReadRecovery(readEdited, { originalContent, editEntryClass } = {}) {
  const render = renderCompiledPage('moment-detail')
  const renderCompose = renderCompiledPage('compose')
  const channel = new EventEmitter()
  const original = sameDay('first')
  if (originalContent) original.content = originalContent
  const updated = { ...original, content: '合成已保存正文' }
  let saved = false
  let editWrites = 0
  let editedReads = 0
  const f = mount({ openerChannel: channel, mergeCloudReads: true,
    cloudTimer: (callback, delay) => setTimeout(callback, delay === 400 ? 0 : delay),
    async invokeCloud(action, payload) {
      if (action === 'getMoment') {
        if (payload.momentId === 'second') return { ok: true, data: sameDay('second') }
        assert.equal(payload.momentId, original.id)
        assert.equal(payload.coupleId, ready.couple.id, '原范围失效后不能从另一空间读取同 ID')
        return saved ? readEdited(++editedReads, updated) : { ok: true, data: original }
      }
      assert.equal(action, 'compareAndUpdateMomentFields')
      assert.equal(payload.content, updated.content)
      editWrites++
      saved = true
      return { ok: true, data: updated }
    },
  })
  const boot = f.launch()
  const opening = f.page.onLoad(restoredRoute)
  channel.emit('onThisDayContext', {
    owner: JSON.stringify([ready.openid, ready.role, ready.couple.id]), date: thisDay, ids: ['first', 'second'],
  })
  boot.resolve(ready)
  await opening
  const root = () => render(f.page.data)
  const text = () => JSON.stringify(root())
  const press = (handler, key, value) => tap(f.page, root(), handler, key, value)
  openDetailMore(f.page, render)
  const editEntry = findTap(root(), 'onTapEdit', 'moment-id', original.id, 'bindtap',
    node => !editEntryClass || node.attr.class.split(/\s+/).includes(editEntryClass))
  assert.ok(editEntry, '通过更多打开当前回忆编辑页')
  dispatchCompiled(f.page, editEntry, 'bindtap')
  if (editEntryClass) dispatchCompiled(f.page, editEntry, 'bindtap')
  assert.deepEqual(f.edits, [`/pages/compose/compose?id=${original.id}`])
  f.page.onHide()
  let showing
  const compose = f.mountCompose({ navigateBack: () => { showing = f.page.onShow() } })
  await compose.onLoad({ id: original.id })
  const input = findTap(renderCompose(compose.data), 'onContentInput', undefined, undefined, 'bindinput')
  assert.ok(input)
  assert.equal(compose.data.content, original.content)
  compose[input.attr.bindinput]({ detail: { value: updated.content } })
  await tap(compose, renderCompose(compose.data), 'onSubmit')
  assert.equal(compose.data.saved, true)
  await tap(compose, renderCompose(compose.data), 'onReturnAfterSave')
  compose.onUnload()
  return { ...f, root, text, press, showing, updated, editWrites, editedReads: () => editedReads }
}

const editReadFailure = { ok: false, transient: true, error: '合成回读网络失败' }

async function saveSyntheticEdit(f, original, content) {
  const render = renderCompiledPage('compose')
  const compose = f.mountCompose({ getMoment: async () => original,
    updateMoment: async () => ({ ...original, content }),
  })
  await compose.onLoad({ id: original.id })
  const input = findTap(render(compose.data), 'onContentInput', undefined, undefined, 'bindinput')
  assert.ok(input)
  compose[input.attr.bindinput]({ detail: { value: content } })
  await tap(compose, render(compose.data), 'onSubmit')
  assert.equal(f.staleMarks(), 1, `编辑保存发出一次列表失效通知：${f.toasts.join(', ')}`)
  compose.onUnload()
}

for (const entry of ['首次进入', '同日翻页']) {
  test(`第106轮 编译详情：${entry}读取期间保存，显示已提交的正文`, async () => {
    const render = renderCompiledPage('moment-detail')
    const channel = new EventEmitter()
    const first = sameDay('first')
    const original = entry === '首次进入' ? first : sameDay('second')
    const fresh = '第106轮合成新正文'
    const staleRead = deferred()
    const readStarted = deferred()
    let targetReads = 0
    const f = mount({ openerChannel: channel, getMoment: async id => {
      if (id !== original.id) return first
      if (++targetReads === 1) {
        readStarted.resolve()
        return staleRead.promise
      }
      return { ...original, content: fresh }
    } })
    const boot = f.launch()
    const opening = f.page.onLoad(restoredRoute)
    channel.emit('onThisDayContext', {
      owner: JSON.stringify([ready.openid, ready.role, ready.couple.id]), date: thisDay, ids: ['first', 'second'],
    })
    boot.resolve(ready)
    let reading = opening
    if (entry === '同日翻页') {
      await opening
      reading = tap(f.page, render(f.page.data), 'onTapNext')
    }
    await readStarted.promise
    await saveSyntheticEdit(f, original, fresh)
    staleRead.resolve(original)
    await reading
    await flush()
    assert.deepEqual({ body: f.page.data.item?.content, reads: targetReads,
      staleRendered: f.patches.some(patch => patch.item?.id === original.id && patch.item.content === original.content) },
    { body: fresh, reads: 2, staleRendered: false })
    f.page.onUnload()
  })
}

test('第106轮 编译详情：隐藏及再次回读失败后，旧重试点击不发起读取', async () => {
  const f = await openEditReadRecovery((attempt, updated) => attempt <= 4
    ? editReadFailure : { ok: true, data: updated })
  await f.showing
  const oldRoot = f.root()
  assert.ok(findTap(oldRoot, 'onRetry'))
  f.page.onHide()
  await tap(f.page, oldRoot, 'onRetry')
  const readsWhileHidden = f.editedReads()
  await f.page.onShow()
  const readsAfterReturn = f.editedReads()
  const currentRoot = f.root()
  const currentRetry = !!findTap(currentRoot, 'onRetry')
  await tap(f.page, oldRoot, 'onRetry')
  const readsAfterOldClick = f.editedReads()
  if (findTap(f.root(), 'onRetry')) await f.press('onRetry')
  assert.deepEqual({ readsWhileHidden, readsAfterReturn, readsAfterOldClick, currentRetry,
    readsAfterCurrentClick: f.editedReads(), recovered: f.text().includes(f.updated.content) },
  { readsWhileHidden: 2, readsAfterReturn: 4, readsAfterOldClick: 4, currentRetry: true,
    readsAfterCurrentClick: 5, recovered: true })
  f.page.onUnload()
})

for (const scenario of ['旧重算成功', '旧重算断网', '手动重算成功',
  '自动重算旧成功先到', '自动重算旧失败后到', '手动重算返回读失败后恢复']) {
  const returning = ['自动重算旧成功先到', '自动重算旧失败后到', '手动重算返回读失败后恢复'].includes(scenario)
  const outcome = returning ? '切到后台再返回，翻页只采用返回后的邻条' : '期间第二条候选移出，更新实际可翻页的邻条'
  test(`第${returning ? 108 : 107}轮 编译筛选详情：${scenario}${outcome}`, async () => {
    const renderTimeline = renderCompiledPage('moments')
    const renderDetail = renderCompiledPage('moment-detail')
    const renderCompose = renderCompiledPage('compose')
    const anchor = 'filtered-anchor'
    const first = 'filtered-first'
    const second = 'filtered-second'
    const replacement = 'filtered-replacement'
    const backwards = scenario.startsWith('手动')
    const oldFirst = scenario === '自动重算旧成功先到'
    const oldFails = scenario === '自动重算旧失败后到'
    const returnFails = scenario === '手动重算返回读失败后恢复'
    const direction = backwards ? 'prevId' : 'nextId'
    const handler = backwards ? 'onTapPrev' : 'onTapNext'
    const ids = [anchor, first, second, replacement]
    const records = new Map((backwards ? ids.slice().reverse() : ids).map(id => [id, { ...moment(id), tag: 'travel' }]))
    const writes = new Map([first, second].map(id => [id, deferred()]))
    const staleDetail = deferred()
    const staleNeighbors = deferred()
    const returnNeighbors = deferred()
    const failedRead = { ok: false, transient: true, error: '合成邻条读取断网' }
    const rejectedRead = { ok: false, error: '合成邻条读取失败' }
    const tags = [{ key: 'travel', label: '旅行' }, { key: 'daily', label: '日常' }]
    const filteredRecords = tag => [...records.values()].filter(record => !tag || record.tag === tag)
    let version = 0
    let anchorReads = 0
    let holdFirst = false
    const ok = data => ({ ok: true, data })
    const heldAnchorRead = backwards ? 4 : 2
    const f = mount({ getNeighbors: null, timelineTags: tags, mergeCloudReads: true,
      cloudTimer: (callback, delay) => setTimeout(callback, delay === 400 ? 0 : delay),
      navigateTo: options => options.success?.({ eventChannel: new EventEmitter() }),
      async invokeCloud(action, { momentId, tag, versioned, positionHint }) {
        if (action === 'getMoment') {
          const snapshot = records.get(momentId)
          if (momentId === first && holdFirst) {
            holdFirst = false
            await staleDetail.promise
          }
          return ok(snapshot)
        }
        if (action === 'compareAndUpdateMomentFields') {
          assert.equal(tag, 'daily')
          await writes.get(momentId).promise
          const updated = { ...records.get(momentId), tag }
          records.set(momentId, updated)
          version++
          return ok(updated)
        }
        assert.equal(action, 'getMomentNeighbors')
        assert.equal(tag, 'travel')
        assert.equal(versioned, true)
        if (momentId === first && version > 0) assert.equal(positionHint?.fromId, anchor)
        const members = filteredRecords(tag)
        const index = members.findIndex(record => record.id === momentId)
        const snapshot = { index: index + 1, total: members.length, timelineVersion: version, filterKey: 'travel',
          prevId: index < 0 ? null : members[index - 1]?.id ?? null,
          nextId: index < 0 ? null : members[index + 1]?.id ?? null }
        if (momentId === anchor) {
          const attempt = ++anchorReads
          if (attempt === heldAnchorRead) {
            assert.equal(snapshot[direction], second)
            await staleNeighbors.promise
            if (scenario === '旧重算断网') return failedRead
            if (oldFails) return rejectedRead
          }
          if (returning && attempt === heldAnchorRead + 1) {
            await returnNeighbors.promise
            if (returnFails) return rejectedRead
          }
          if ((backwards && (attempt === 2 || attempt === 3)) ||
              (scenario === '旧重算断网' && attempt === 3)) return failedRead
        }
        return ok(snapshot)
      },
      timelineStore: {
        getOnThisDayMoments: async () => [], getMomentsBriefStats: async () => ({ total: ids.length }),
        listMomentCollections: async () => ({ tags: [], places: [] }),
        async listMomentsPage({ tag }) {
          const items = filteredRecords(tag)
          return { items, total: items.length, hasMore: false, nextCursor: null }
        },
      },
    })
    const timeline = f.mountTimeline()
    f.launch().resolve({ ...ready, couple: { ...ready.couple, startDate: '2024-01-01' } })
    await timeline.onShow()
    await applyTravelFilter(timeline, renderTimeline)
    await flush()
    const routeOfLastNavigation = () => Object.fromEntries(new URL(f.edits.at(-1), 'https://local.test').searchParams)
    async function openDetail(id, page) {
      tap(timeline, renderTimeline(timeline.data), 'onTapScene', 'id', id)
      timeline.onHide()
      const options = routeOfLastNavigation()
      assert.deepEqual(JSON.parse(options.filters), { tag: 'travel' })
      await page.onLoad(options)
      assert.equal(page.data.item.id, id)
    }
    async function beginEdit(id) {
      const detail = f.mountDetail()
      await openDetail(id, detail)
      tap(detail, renderDetail(detail.data), 'onTapEdit', 'moment-id', id)
      detail.onHide()
      const compose = f.mountCompose({ tags })
      await compose.onLoad(routeOfLastNavigation())
      tap(compose, renderCompose(compose.data), 'onPickTag', 'key', 'daily')
      const saving = tap(compose, renderCompose(compose.data), 'onSubmit')
      await flush()
      assert.equal(f.cloudCalls.at(-1).action, 'compareAndUpdateMomentFields')
      assert.equal(f.cloudCalls.at(-1).payload.momentId, id)
      compose.onUnload()
      detail.onUnload()
      await timeline.onShow()
      return { saving }
    }
    const firstEdit = await beginEdit(first)
    const secondEdit = returning ? null : await beginEdit(second)
    await openDetail(anchor, f.page)
    const root = () => renderDetail(f.page.data)
    const press = name => tap(f.page, root(), name)
    assert.equal(findTap(root(), handler).attr.disabled, false)
    holdFirst = true
    const turning = press(handler)
    await flush()
    assert.equal(f.cloudCalls.at(-1).payload.momentId, first)
    assert.equal(findTap(root(), handler).attr.disabled, true)
    writes.get(first).resolve()
    await firstEdit.saving
    staleDetail.resolve()
    let recomputing = turning
    if (backwards) {
      await turning
      assert.equal(f.page.data.item.id, anchor)
      assert.equal(findTap(root(), handler).attr.disabled, true)
      assert.ok(findTap(root(), 'onRetryInteractions'))
      recomputing = press('onRetryInteractions')
    }
    await flush()
    assert.equal(anchorReads, heldAnchorRead, '旧重算已经请求，仍在等回执')
    const patchStart = f.patches.length
    if (returning) {
      f.page.onHide()
      // 另一台设备的修改不会发出本地编辑通知，也不会清掉本机的在途云读。
      records.set(second, { ...records.get(second), tag: 'daily' })
      version++
      const showing = f.page.onShow()
      await flush()
      const navigation = () => ({
        candidate: f.page.data[direction], enabled: findTap(root(), handler)?.attr.disabled === false,
        retry: !!findTap(root(), 'onRetryInteractions'),
      })
      const pending = navigation()
      const readsOnReturn = anchorReads
      const readsBeforeBlockedTap = f.detailReads.length
      if (findTap(root(), handler)) await press(handler)
      const readsFromBlockedTap = f.detailReads.length - readsBeforeBlockedTap
      if (oldFirst) {
        staleNeighbors.resolve()
        await recomputing
      } else {
        returnNeighbors.resolve()
      }
      await flush()
      const afterFirstReceipt = navigation()
      if (returnFails && findTap(root(), 'onRetryInteractions')) await press('onRetryInteractions')
      const afterManualRetry = navigation()
      if (oldFirst) returnNeighbors.resolve()
      else staleNeighbors.resolve()
      await Promise.all([showing, recomputing])
      const recovered = navigation()
      const position = [f.page.data.navIndex, f.page.data.navTotal]
      const readsBeforePaging = f.detailReads.length
      if (recovered.enabled) await press(handler)
      assert.deepEqual({ readsOnReturn, readsFromBlockedTap, pending, afterFirstReceipt, afterManualRetry, recovered, position,
        stalePatches: f.patches.slice(patchStart).filter(patch => patch[direction] === second).length,
        retryPatches: f.patches.slice(patchStart).filter(patch => patch.interactionError).length,
        id: f.page.data.item.id, reads: anchorReads, openedSecond: f.detailReads.slice(readsBeforePaging).includes(second) }, {
        readsOnReturn: heldAnchorRead + 1, readsFromBlockedTap: 0,
        pending: { candidate: '', enabled: false, retry: false },
        afterFirstReceipt: oldFirst || returnFails ? { candidate: '', enabled: false, retry: returnFails }
          : { candidate: replacement, enabled: true, retry: false },
        afterManualRetry: oldFirst ? { candidate: '', enabled: false, retry: false }
          : { candidate: replacement, enabled: true, retry: false },
        recovered: { candidate: replacement, enabled: true, retry: false },
        position: [backwards ? 2 : 1, 2], stalePatches: 0, retryPatches: returnFails ? 2 : 0,
        id: replacement, reads: heldAnchorRead + (returnFails ? 2 : 1), openedSecond: false,
      })
      f.page.onUnload()
      timeline.onUnload()
      return
    }
    writes.get(second).resolve()
    await secondEdit.saving
    assert.equal(f.staleMarks(), 2, '两次保存均发出实际编辑通知')
    staleNeighbors.resolve()
    await recomputing
    assert.deepEqual({ id: f.page.data.item.id, position: [f.page.data.navIndex, f.page.data.navTotal],
      candidate: f.page.data[direction], stalePatches: f.patches.slice(patchStart).filter(patch => patch[direction] === second).length,
      retry: !!findTap(root(), 'onRetryInteractions'), enabled: findTap(root(), handler)?.attr.disabled === false,
      reads: anchorReads }, {
      id: anchor, position: [backwards ? 2 : 1, 2], candidate: replacement, stalePatches: 0, retry: false, enabled: true,
      reads: heldAnchorRead + (scenario === '旧重算断网' ? 2 : 1),
    })
    await press(handler)
    assert.equal(f.page.data.item.id, replacement)
    assert.deepEqual(f.detailReads.slice(-4), [anchor, first, first, replacement])
    assert.equal(f.patches.slice(patchStart).some(patch => patch.item?.id === second), false)
    f.page.onUnload()
    timeline.onUnload()
  })
}

for (const heldAction of ['getMoment', 'getMomentNeighbors']) {
  const holdsBody = heldAction === 'getMoment'
  test(`第109轮 编译筛选详情：返回后重按下一条，使用新${holdsBody ? '正文' : '邻条'}`, async () => {
    const renderTimeline = renderCompiledPage('moments')
    const renderDetail = renderCompiledPage('moment-detail')
    const [anchor, target, removed, replacement] = ['anchor', 'target', 'removed', 'replacement']
    const oldBody = '切到后台前的合成正文'
    const newBody = '返回后重新读取的合成正文'
    const records = new Map([anchor, target, removed, replacement].map(id => [id, { ...moment(id), tag: 'travel' }]))
    records.get(target).content = oldBody
    const members = tag => [...records.values()].filter(record => !tag || record.tag === tag)
    const stale = deferred()
    const fresh = deferred()
    let heldReads = 0
    let version = 1
    const f = mount({ getNeighbors: null, mergeCloudReads: true, timelineTags: [{ key: 'travel', label: '旅行' }],
      navigateTo: options => options.success?.({ eventChannel: new EventEmitter() }),
      async invokeCloud(action, { momentId, tag, versioned }) {
        let data
        if (action === 'getMoment') {
          data = records.get(momentId)
        } else {
          assert.equal(action, 'getMomentNeighbors')
          assert.equal(tag, 'travel')
          assert.equal(versioned, true)
          const ids = members(tag).map(record => record.id)
          const index = ids.indexOf(momentId)
          data = { index: index + 1, total: ids.length, timelineVersion: version, filterKey: 'travel',
            prevId: ids[index - 1] ?? null, nextId: ids[index + 1] ?? null }
        }
        if (action === heldAction && momentId === target) {
          const attempt = ++heldReads
          if (attempt <= 2) await (attempt === 1 ? stale.promise : fresh.promise)
        }
        return { ok: true, data }
      },
      timelineStore: {
        getOnThisDayMoments: async () => [], getMomentsBriefStats: async () => ({ total: records.size }),
        listMomentCollections: async () => ({ tags: [], places: [] }),
        async listMomentsPage({ tag }) {
          const items = members(tag)
          return { items, total: items.length, hasMore: false, nextCursor: null }
        },
      },
    })
    const timeline = f.mountTimeline()
    const { page } = f
    f.launch().resolve({ ...ready, couple: { ...ready.couple, startDate: '2024-01-01' } })
    await timeline.onShow()
    await applyTravelFilter(timeline, renderTimeline)
    await flush()
    tap(timeline, renderTimeline(timeline.data), 'onTapScene', 'id', anchor)
    timeline.onHide()
    const options = Object.fromEntries(new URL(f.edits.at(-1), 'https://local.test').searchParams)
    assert.deepEqual(JSON.parse(options.filters), { tag: 'travel' })
    await page.onLoad(options)
    const root = () => renderDetail(page.data)
    const next = () => {
      assert.equal(findTap(root(), 'onTapNext').attr.disabled, false)
      return tap(page, root(), 'onTapNext')
    }
    const first = next()
    await flush()
    assert.equal(heldReads, 1)
    assert.equal(page.data.neighborNavigationStatus, 'loading')
    page.onHide()
    if (holdsBody) records.set(target, { ...records.get(target), content: newBody })
    await page.onShow()
    assert.deepEqual([page.data.item.id, page.data.nextId], [anchor, target])
    if (!holdsBody) {
      // 另一设备在锚点刷新后更新筛选集合，第二次点击仍携带相同的位置提示。
      records.set(removed, { ...records.get(removed), tag: 'daily' })
      version++
    }
    const patchStart = f.patches.length
    const second = next()
    await flush()
    const callsBeforeReceipt = f.cloudCalls.filter(({ action, payload }) => action === heldAction && payload.momentId === target)
    const view = () => ({
      id: page.data.item.id, status: page.data.neighborNavigationStatus, next: page.data.nextId, total: page.data.navTotal,
    })
    if (holdsBody) {
      stale.resolve()
      await first
    } else {
      fresh.resolve()
    }
    await flush()
    const afterFirstReceipt = view()
    stale.resolve()
    fresh.resolve()
    await Promise.all([first, second])
    const final = view()
    const stalePatches = f.patches.slice(patchStart).filter(patch => holdsBody
      ? patch.item?.id === target && patch.item.content === oldBody : patch.nextId === removed).length
    const finalHasNewBody = JSON.stringify(root()).includes(newBody)
    page.onUnload()
    timeline.onUnload()
    assert.deepEqual({ reads: callsBeforeReceipt.length, samePayload: isDeepStrictEqual(callsBeforeReceipt[0]?.payload,
      callsBeforeReceipt[1]?.payload), afterFirstReceipt, final, stalePatches, finalHasNewBody }, {
      reads: 2, samePayload: true, stalePatches: 0, finalHasNewBody: holdsBody,
      afterFirstReceipt: holdsBody ? { id: anchor, status: 'loading', next: target, total: 4 }
        : { id: target, status: 'idle', next: replacement, total: 3 },
      final: { id: target, status: 'idle', next: holdsBody ? removed : replacement, total: holdsBody ? 4 : 3 },
    })
  })
}

for (const direction of ['next', 'prev']) {
  const backwards = direction === 'prev'
  test(`第110轮 编译那年今日：连续两次返页后${backwards ? '上一条跳过已改期回忆' : '下一条显示最新正文'}`, async () => {
    const renderDetail = renderCompiledPage('moment-detail')
    const anchor = 'anchor'
    const target = 'target'
    const replacement = 'replacement'
    const ids = backwards ? [replacement, target, anchor] : [anchor, target, replacement]
    const records = new Map(ids.map(id => [id, sameDay(id)]))
    const receipts = [deferred(), deferred(), deferred()]
    let targetReads = 0
    const f = await mountOnThisDay({ ids, renderTimeline: renderCompiledPage('moments'), mergeCloudReads: true,
      async invokeCloud(action, { momentId }) {
        assert.equal(action, 'getMoment')
        const data = records.get(momentId)
        if (momentId === target) await receipts[targetReads++]?.promise
        return { ok: true, data }
      },
    })
    const { page, timeline } = f
    const entry = f.start('onThisDay', anchor)
    entry.deliver()
    await Promise.all(entry.opened)
    timeline.onHide()
    const handler = backwards ? 'onTapPrev' : 'onTapNext'
    const root = () => renderDetail(page.data)
    const turn = () => {
      assert.equal(findTap(root(), handler).attr.disabled, false)
      return tap(page, root(), handler)
    }
    const attempts = [turn()]
    await flush()
    assert.equal(targetReads, 1)
    const latestBody = '第二次返页后的正文'
    const movedDate = thisDay.endsWith('-01-01') ? '2020-01-02' : '2020-01-01'
    for (const content of ['第一次返页后的正文', latestBody]) {
      page.onHide()
      records.set(target, { ...records.get(target), content,
        ...(backwards && content === latestBody ? { momentDate: movedDate } : {}),
      })
      await page.onShow()
      assert.equal(page.data.item.id, anchor)
      attempts.push(turn())
      await flush()
    }
    const readsBeforeReceipt = targetReads
    const patchStart = f.patches.length
    if (!backwards) receipts[0].resolve()
    else receipts[2].resolve()
    await flush()
    const firstVisible = [page.data.item.id, page.data.neighborNavigationStatus]
    for (const receipt of receipts) receipt.resolve()
    await Promise.all(attempts)
    const finalVisible = [page.data.item.id, page.data.navIndex, page.data.navTotal]
    const obsoleteRenders = f.patches.slice(patchStart).filter(patch => patch.item?.id === target &&
      (backwards || patch.item.content !== latestBody)).length
    const latestBodyVisible = JSON.stringify(root()).includes(latestBody)
    page.onUnload()
    timeline.onUnload()
    assert.deepEqual({ readsBeforeReceipt, firstVisible, finalVisible, obsoleteRenders, latestBodyVisible,
      globalNeighborReads: f.neighborReads.length }, {
      readsBeforeReceipt: 3, firstVisible: backwards ? [replacement, 'idle'] : [anchor, 'loading'],
      finalVisible: backwards ? [replacement, 1, 2] : [target, 2, 3],
      obsoleteRenders: 0, latestBodyVisible: !backwards, globalNeighborReads: 0,
    })
  })
}

test('第339轮 读完自己的长回忆可就地编辑，保存后读回失败可重试看修改版', async t => {
  const longBody = Array.from({ length: 40 }, (_, i) => `一起散步的第 ${i + 1} 行。`).join('\n')
  const editEntryClass = 'detail-more__action'
  const f = await openEditReadRecovery((attempt, updated) => attempt <= 2
    ? editReadFailure
    : { ok: true, data: updated }, { originalContent: longBody, editEntryClass })
  t.after(() => f.page.onUnload())
  await f.showing
  assert.match(f.text(), /合成回读网络失败/)
  await f.press('onRetry')
  assert.match(f.text(), /合成已保存正文/)
  assert.equal(f.page.data.item.id, 'first')
  assert.equal(findTap(f.root(), 'onTapEdit', undefined, undefined, 'bindtap',
    node => node.attr.class.split(/\s+/).includes(editEntryClass)), undefined)
  assert.deepEqual(f.edits, ['/pages/compose/compose?id=first'])
  assert.equal(f.editWrites, 1)
  assert.equal(f.editedReads(), 3)
  assert.equal(f.page.data.nextId, 'second')
})

test('第105轮 编译详情：编辑回读失败后手动重试，同日邻条只在确认详情后启用', async () => {
  const failure = deferred()
  const f = await openEditReadRecovery((attempt, updated) => attempt <= 2 ? failure.promise : { ok: true, data: updated })
  const nextDuringRead = findTap(f.root(), 'onTapNext')
  await f.page.onTapNext()
  failure.resolve(editReadFailure)
  await f.showing
  assert.match(f.text(), /合成回读网络失败/)
  assert.doesNotMatch(f.text(), /找不到这条了|正文 first/)
  assert.equal(findTap(f.root(), 'onTapNext'), undefined)
  await f.press('onRetry')
  assert.match(f.text(), /合成已保存正文/)
  assert.equal(findTap(f.root(), 'onRetry'), undefined)
  assert.equal(findTap(f.root(), 'onTapNext').attr.disabled, false)
  await f.press('onTapNext')
  assert.match(f.text(), /正文 second/)
  assert.deepEqual(f.neighborReads, [], '同日详情不查询全局邻条')
  assert.deepEqual(f.detailReads, ['first', 'first', 'first', 'second'])
  assert.equal(f.editedReads(), 3, '修前修后都验证两次云读取失败和一次手动恢复')
  assert.equal(nextDuringRead?.attr.disabled ?? true, true, '回读进行中不能展示可点的旧邻条')
  f.page.onUnload()
})

test('第105轮 编译详情：编辑回读在再次返页后才失败，当前详情自动补读一次', async () => {
  const failure = deferred()
  const f = await openEditReadRecovery((attempt, updated) => attempt <= 2 ? failure.promise : { ok: true, data: updated })
  assert.equal(f.editedReads(), 1)
  f.page.onHide()
  await flush()
  assert.equal(f.editedReads(), 1, '隐藏期间不会另外发起详情请求')
  const returning = f.page.onShow()
  failure.resolve(editReadFailure)
  await Promise.all([f.showing, returning])
  assert.deepEqual({ body: f.text().includes(f.updated.content), retry: !!findTap(f.root(), 'onRetry'), reads: f.editedReads() },
    { body: true, retry: false, reads: 3 })
  assert.equal(f.page.data.nextId, 'second')
  await f.press('onTapNext')
  assert.match(f.text(), /正文 second/)
  f.page.onUnload()
})

test('第105轮 编译详情：回读失败后原同日范围失效，返页撤下旧错误和重试', async () => {
  const f = await openEditReadRecovery(() => editReadFailure)
  await f.showing
  assert.match(f.text(), /合成回读网络失败/)
  assert.ok(findTap(f.root(), 'onRetry'))
  f.page.onHide()
  const switching = f.session.syncSession(true)
  f.takeBootstrap().resolve({ ...ready, couple: { id: 'new-space' } })
  await switching
  await f.page.onShow()
  assert.deepEqual({ retry: !!findTap(f.root(), 'onRetry'), oldError: f.text().includes('合成回读网络失败'),
    oldBody: f.text().includes('正文 first'), reads: f.editedReads() },
  { retry: false, oldError: false, oldBody: false, reads: 2 })
  assert.match(f.text(), /当前空间无法查看/)
  assert.equal(findTap(f.root(), 'onTapNext'), undefined)
  f.page.onUnload()
})

test('第105轮 编译详情：编辑回读后端拒绝与空回执分流，重试可确认缺失', async () => {
  const f = await openEditReadRecovery(attempt => attempt === 1
    ? { ok: false, error: '无权访问该空间' } : { ok: true, data: null })
  await f.showing
  assert.match(f.text(), /无权访问该空间/)
  assert.doesNotMatch(f.text(), /找不到这条了/)
  await f.press('onRetry')
  assert.match(f.text(), /找不到这条了/)
  assert.equal(findTap(f.root(), 'onRetry'), undefined)
  assert.equal(findTap(f.root(), 'onTapNext'), undefined)
  assert.equal(f.editedReads(), 2)
  f.page.onUnload()
})

test('足迹筛选详情保留地点通知，返回后可编辑且忽略旧导航失败', async () => {
  const render = renderCompiledPage('moment-detail')
  const requests = []
  const opener = new EventEmitter()
  const changes = []
  const oldKey = '30.0000,121.0000'
  const newKey = '31.0000,121.0000'
  let key = oldKey
  const returning = deferred()
  opener.on('placeMembershipChanged', (...args) => changes.push(args))
  const f = mount({ openerChannel: opener, navigateTo: options => requests.push(options),
    async getMoment(id) {
      if (key === newKey) await returning.promise
      return { ...moment(id), locationKey: key }
    },
  })
  const boot = f.launch()
  const opening = f.page.onLoad({ id: route.id, filters: JSON.stringify({ locationKey: oldKey }) })
  boot.resolve(ready)
  await opening
  const edit = () => tap(f.page, render(f.page.data), 'onTapEdit', 'moment-id', route.id)
  edit()
  edit()
  assert.equal(requests.length, 1)
  const first = requests[0]
  const staleEdit = findTap(render(f.page.data), 'onTapEdit')
  f.page.onHide()
  dispatchCompiled(f.page, staleEdit, 'bindtap')
  assert.equal(requests.length, 1)
  first.events.momentLocationSaved({ id: 'other', key: newKey })
  first.events.momentLocationSaved({ id: route.id, key: oldKey })
  first.fail?.()
  key = newKey
  first.events.momentLocationSaved({ id: route.id, key })
  assert.deepEqual(changes, [[oldKey, newKey, route.id]])
  assert.deepEqual(f.toasts, [])
  const showing = f.page.onShow()
  await flush()
  assert.equal(f.page.data.loading, true)
  assert.equal(findTap(render(f.page.data), 'onTapEdit', 'moment-id', route.id), undefined,
    '回读期间不渲染尚不可用的编辑按钮')
  returning.resolve()
  await showing
  assert.equal(f.page.data.item.locationKey, newKey)
  const changesAfterReturn = [...changes]
  edit()
  first.fail?.()
  edit()
  assert.equal(requests.length, 2)
  f.page.onUnload()
  requests[1].fail?.()
  requests[1].events.momentLocationSaved({ id: route.id, key: oldKey })
  assert.deepEqual(f.toasts, [])
  assert.deepEqual(changes, changesAfterReturn)
})

for (const { readBack, change, legacy = false } of [
  { readBack: '迟到', change: '清除' },
  { readBack: '失败', change: '清除' },
  { readBack: '迟到', change: '改选' },
  { readBack: '失败', change: '改选' },
  { readBack: '迟到', change: '改选', legacy: true },
  { readBack: '成功', change: '另一端改选' },
  { readBack: '成功', change: '改回' },
]) {
  test(`地点返回：${legacy ? '旧名称合辑，' : ''}子详情${change}地点后回读${readBack}，核对原站与新站`, async () => {
    const renderTimeline = renderCompiledPage('moments')
    const renderDetail = renderCompiledPage('moment-detail')
    const renderCompose = renderCompiledPage('compose')
    const key = '30.0000,121.0000'
    const newKey = '31.0000,121.0000'
    const oldName = '同一站'
    const newName = '新一站'
    const newLocation = { name: newName, address: '合成地址', latitude: 31, longitude: 121 }
    const rows = ['z', 'y', 'x'].map(id => placePost(id, 30, oldName, { locationKey: key }))
    rows.push(placePost('w', 31, newName, { locationKey: newKey }))
    const cloud = loadCloud(rows)
    const detailRead = deferred()
    const listRead = deferred()
    const parentChannel = new EventEmitter()
    const childChannel = new EventEmitter()
    const parentRequests = []
    const childRequests = []
    const open = (request, channel) => {
      for (const [event, listener] of Object.entries(request.events ?? {})) channel.on(event, listener)
      request.success?.({ eventChannel: channel })
      return Object.fromEntries(new URL(request.url, 'https://local.test').searchParams)
    }
    let saved = false
    const parent = mount({
      invokeCloud: cloud.invoke, openerChannel: parentChannel,
      navigateTo: request => parentRequests.push(request),
      timelineStore: {
        getOnThisDayMoments: async () => [],
        getMomentsBriefStats: async () => ({ total: rows.length }),
        ...(legacy ? {
          listMomentCollections: async () => ({ tags: [], places: [
            { name: oldName, count: 3 }, { name: newName, count: 1 },
          ] }),
        } : {}),
        async listMomentsPage(filters) {
          if (saved && (filters.locationKey === key || filters.locationName === oldName)) await listRead.promise
          const items = rows.filter(row => (!filters.locationKey || row.locationKey === filters.locationKey) &&
            (!filters.locationName || row.location?.name === filters.locationName))
            .map(row => ({ ...row, id: row._id }))
          return { items, total: items.length, hasMore: false, nextCursor: null }
        },
      },
    })
    const timeline = parent.mountTimeline()
    parent.launch().resolve({ ...ready, couple: { id: 'space', startDate: '2024-01-01' } })
    await timeline.onShow()
    async function openCollection(name) {
      tap(timeline, renderTimeline(timeline.data), 'onSwitchView', 'mode', 'collections')
      await flush()
      tap(timeline, renderTimeline(timeline.data), 'onPickCollectionSection', 'collection-section', 'places')
      tap(timeline, renderTimeline(timeline.data), 'onTapCollectionPlace', 'name', name)
      await flush()
    }
    await openCollection(oldName)
    const timelineRow = id => findTap(renderTimeline(timeline.data), 'onTapScene', 'id', id)
    const oldTimelineRow = timelineRow('y')
    assert.ok(oldTimelineRow)
    tap(timeline, renderTimeline(timeline.data), 'onTapScene', 'id', 'z')
    const parentRoute = open(parentRequests[0], parentChannel)
    assert.deepEqual(JSON.parse(parentRoute.filters), legacy ? { locationName: oldName } : { locationKey: key })
    timeline.onHide()
    await parent.page.onLoad(parentRoute)
    const parentTap = (handler, id) => tap(parent.page, renderDetail(parent.page.data), handler, id && 'id', id)
    await parentTap('onTogglePlaceMemories')
    assert.deepEqual(placeIds(parent.page), ['y', 'x'])
    const oldChildPanel = renderDetail(parent.page.data)
    parentTap('onTapPlaceMemory', 'y')
    const childRoute = open(parentRequests[1], childChannel)
    assert.deepEqual(childRoute, { id: 'y', fromPlace: '1' })
    parent.page.onHide()
    const child = await openPlaceFixture(async (action, payload) => {
      if (saved && action === 'getMoment') {
        if (readBack === '失败') return { ok: false, error: '合成回读失败' }
        if (readBack === '迟到') await detailRead.promise
      }
      return cloud.invoke(action, payload)
    }, 'y', { route: childRoute, openerChannel: childChannel, navigateTo: request => childRequests.push(request) })
    let showingChild
    const location = change === '清除' ? null : newLocation
    const oldLocation = { address: '', ...rows.find(item => item._id === 'y').location }
    const applySave = (location, locationKey) => {
      const row = rows.find(item => item._id === 'y')
      Object.assign(row, { location, locationKey })
      saved = true
      return { ...row, id: 'y' }
    }
    async function editLocation(location, locationKey) {
      tap(child.page, renderDetail(child.page.data), 'onTapEdit', 'moment-id', 'y')
      const editChannel = new EventEmitter()
      const editRoute = open(childRequests.at(-1), editChannel)
      child.page.onHide()
      const compose = parent.mountCompose({
        async getMoment(id) { return (await cloud.invoke('getMoment', { momentId: id })).data },
        async updateMoment(id, patch) {
          assert.equal(id, 'y')
          assert.deepEqual(structuredClone(patch), { location })
          return applySave(location, locationKey)
        },
        chooseLocation({ success }) { success(location) },
        navigateBack() { showingChild = child.page.onShow() },
      })
      compose.getOpenerEventChannel = () => editChannel
      await compose.onLoad(editRoute)
      tap(compose, renderCompose(compose.data), location ? 'onPickLocation' : 'onClearLocation')
      await tap(compose, renderCompose(compose.data), 'onSubmit')
      assert.equal(compose.data.saved, true, `合成保存失败：${parent.toasts.join(', ')}`)
      assert.equal(parent.peekListStale(), true)
      await tap(compose, renderCompose(compose.data), 'onReturnAfterSave')
      compose.onUnload()
    }
    if (change === '另一端改选') {
      child.page.onHide()
      applySave(newLocation, newKey)
      assert.equal(parent.peekListStale(), false)
      await (showingChild = child.page.onShow())
    } else {
      await editLocation(location, location ? newKey : '')
      if (change === '改回') {
        await showingChild
        assert.equal(child.page.data.item.locationKey, newKey)
        assert.equal(timeline.data.pendingPlaceScenes.y, true)
        await editLocation(oldLocation, key)
      }
    }
    await flush()
    assert.equal(child.page.data.loading, readBack === '迟到')
    if (readBack === '失败') assert.ok(child.page.data.loadError)

    child.page.onUnload()
    await parent.page.onShow()
    const staleChildVisible = Boolean(findTap(renderDetail(parent.page.data), 'onTapPlaceMemory', 'id', 'y'))
    tap(parent.page, oldChildPanel, 'onTapPlaceMemory', 'id', 'y')
    const routesAfterChildTap = parentRequests.length
    const movedBack = change === '改回'
    await parentTap('onTogglePlaceMemories')
    assert.deepEqual(placeIds(parent.page), movedBack ? ['y', 'x'] : ['x'])
    parent.page.onUnload()
    parentChannel.emit('placeMembershipChanged', key, newKey, 'x', { before: oldName, after: newName })
    const showingTimeline = timeline.onShow()
    await flush()
    const staleTimelineVisible = Boolean(timelineRow('y'))
    const unchangedTimelineVisible = Boolean(timelineRow('x'))
    const idsWhilePending = Array.from(timeline.data.rows, row => row.key)
    tap(timeline, oldTimelineRow, 'onTapScene', 'id', 'y')
    assert.equal(parentRequests.length, 2, '离开合辑前的点击已过期')
    if (movedBack) tap(timeline, renderTimeline(timeline.data), 'onTapScene', 'id', 'y')
    const routesAfterTimelineTap = parentRequests.length
    listRead.resolve()
    await showingTimeline
    detailRead.resolve()
    await showingChild
    assert.deepEqual({ staleChildVisible, staleTimelineVisible, unchangedTimelineVisible, idsWhilePending,
      routesAfterChildTap, routesAfterTimelineTap, oldStationIds: Array.from(timeline.data.rows, row => row.key) }, {
      staleChildVisible: false, staleTimelineVisible: movedBack, unchangedTimelineVisible: true,
      idsWhilePending: ['z', 'y', 'x'], routesAfterChildTap: 2, routesAfterTimelineTap: movedBack ? 3 : 2,
      oldStationIds: movedBack ? ['z', 'y', 'x'] : ['z', 'x'],
    })
    if (movedBack) {
      assert.equal(new URL(parentRequests[2].url, 'https://local.test').searchParams.get('id'), 'y')
      parentRequests[2].fail?.()
    }
    await openCollection(newName)
    const belongsToNewStation = !!location && !movedBack
    assert.equal(Boolean(timelineRow('y')), belongsToNewStation)
    assert.ok(timelineRow('w'))
    if (belongsToNewStation) {
      tap(timeline, renderTimeline(timeline.data), 'onTapScene', 'id', 'y')
      const newRoute = open(parentRequests[2], new EventEmitter())
      const relocated = await openPlaceFixture(cloud.invoke, 'y', { route: newRoute })
      assert.equal(relocated.page.data.item.locationKey, newKey)
      await tap(relocated.page, renderDetail(relocated.page.data), 'onTogglePlaceMemories')
      assert.deepEqual(placeIds(relocated.page), ['w'])
      relocated.page.onUnload()
    }
    timeline.onUnload()
  })
}

test('第461批 翻邻条和切回同条后只接受当前的编辑按钮', async () => {
  const render = renderCompiledPage('moment-detail')
  let neighbor = deferred()
  const f = mount({
    getMoment: async id => id === 'next' ? neighbor.promise : moment(id),
    getNeighbors: async id => id === 'next'
      ? { prevId: route.id, nextId: null, index: 2, total: 2 }
      : { prevId: null, nextId: 'next', index: 1, total: 2 },
  })
  const { page } = f
  const boot = f.launch()
  const opening = page.onLoad(route)
  boot.resolve(ready)
  await opening
  const oldFrame = openDetailMore(page, render)
  const oldEdit = () => tap(page, oldFrame, 'onTapEdit', 'moment-id', route.id)
  const failedTurn = page.onTapNext()
  oldEdit()
  assert.equal(f.edits.length, 0, '相邻读取中不能打开上一条的编辑页')
  neighbor.reject(new Error('offline'))
  await failedTurn
  oldEdit()
  assert.equal(f.edits.length, 1, '相邻读取失败后仍可原位编辑')
  page.onHide()
  await page.onShow()
  neighbor = deferred()
  const next = page.onTapNext()
  neighbor.resolve(moment('next', 'A'))
  await next
  await page.onTapPrev()
  assert.equal(page.data.item.id, route.id)
  oldEdit()
  assert.equal(f.edits.length, 1, '同一个 ID 的旧按钮不能开编辑页')
  tap(page, render(page.data), 'onTapEdit', 'moment-id', route.id)
  assert.equal(f.edits.length, 2)
  page.onUnload()
})

test('详情编辑同步失败可重试，账号变更后丢弃旧失败提示', async () => {
  const requests = []
  const f = mount({ navigateTo(options) {
    requests.push(options)
    if (requests.length === 1) throw new Error('native navigation unavailable')
  } })
  const boot = f.launch()
  const opening = f.page.onLoad({ id: route.id })
  boot.resolve(ready)
  await opening
  const event = { currentTarget: { dataset: { momentId: route.id, momentRevision: f.page.data.neighborMomentRevision } } }
  f.page.onTapEdit(event)
  assert.deepEqual(f.toasts, ['未能打开编辑页，请重试'])
  f.page.onTapEdit(event)
  assert.equal(requests.length, 2)
  const switching = f.session.syncSession(true)
  f.takeBootstrap().resolve({ ...ready, openid: 'new-account' })
  await switching
  requests[1].fail?.()
  f.page.onTapEdit(event)
  assert.equal(requests.length, 2)
  assert.deepEqual(f.toasts, ['未能打开编辑页，请重试'])
})

async function openCompiledPlace(navigateTo) {
  const render = renderCompiledPage('moment-detail')
  const cloud = loadCloud(['z', 'y', 'x', 'w', 'v'].map(id => placePost(id, 30)))
  const requests = []
  const f = await openPlaceFixture(cloud.invoke, 'z', {
    navigateTo(options) {
      requests.push(options)
      navigateTo?.(options, requests.length)
    },
  })
  const { page } = f
  const click = (handler, key, value) => tap(page, render(page.data), handler, key, value)
  await click('onTogglePlaceMemories', 'id', undefined)
  assert.deepEqual(placeIds(page), ['y', 'x'])
  return {
    ...f, requests,
    row: (id, root = render(page.data)) => tap(page, root, 'onTapPlaceMemory', 'id', id),
    more: () => click('onLoadPlaceMemories', 'id', undefined),
    edit: () => click('onTapEdit', 'moment-id', 'z'),
  }
}

async function openPlaceReadFixture(readPage, ids = ['z', 'y', 'x', 'w', 'v']) {
  const render = renderCompiledPage('moment-detail')
  const cloud = loadCloud(ids.map(id => placePost(id, 30)))
  const f = await openPlaceFixture((action, payload) => action === 'listMoments'
    ? readPage(payload, cloud.invoke) : cloud.invoke(action, payload), 'z', { mergeCloudReads: true })
  const { page } = f
  const root = () => render(page.data)
  return {
    ...f,
    root,
    toggle: () => tap(page, root(), 'onTogglePlaceMemories'),
    loadPage: () => tap(page, root(), 'onLoadPlaceMemories'),
    reads: () => f.cloudCalls.filter(({ action }) => action === 'listMoments').map(({ payload }) => payload),
    view: () => ({
      loading: JSON.stringify(root()).includes('正在加载同地点的回忆'),
      retry: JSON.stringify(root()).includes('回忆未能加载，点此重试'),
      ids: placeIds(page),
    }),
  }
}

test('第111轮 同地点首读返页后独立发起，迟到成功不显示旧摘要', async () => {
  const oldPage = deferred()
  const newPage = deferred()
  const current = loadCloud(['z', 'r', 'q'].map(id => placePost(id, 30)))
  let requests = 0
  const f = await openPlaceReadFixture(async (payload, invoke) => {
    if (++requests === 1) {
      const stale = await invoke('listMoments', payload)
      await oldPage.promise
      return stale
    }
    await newPage.promise
    return current.invoke('listMoments', payload)
  })
  const opening = f.toggle()
  await flush()
  f.page.onHide()
  await f.page.onShow()
  openDetailMore(f.page, renderCompiledPage('moment-detail'))
  const reads = f.reads()
  oldPage.resolve()
  await opening
  const afterOld = f.view()
  newPage.resolve()
  await flush()
  const final = f.view()
  f.page.onUnload()
  assert.deepEqual({ reads: reads.length, samePage: isDeepStrictEqual(reads[0], reads[1]), afterOld, final }, {
    reads: 2, samePage: true,
    afterOld: { loading: true, retry: false, ids: [] },
    final: { loading: false, retry: false, ids: ['r', 'q'] },
  })
})

test('第111轮 同地点续页隐藏时丢弃失败，返页用原游标保留已读回忆', async () => {
  const oldPage = deferred()
  const newPage = deferred()
  let requests = 0
  const f = await openPlaceReadFixture(async (payload, invoke) => {
    if (++requests === 2) return oldPage.promise
    if (requests === 3) await newPage.promise
    return invoke('listMoments', payload)
  })
  await f.toggle()
  assert.deepEqual(placeIds(f.page), ['y', 'x'])
  const more = f.loadPage()
  f.page.onHide()
  const patchStart = f.patches.length
  oldPage.resolve({ ok: false, error: '旧续页未能加载' })
  await more
  const hiddenErrors = f.patches.slice(patchStart).filter(patch => patch.placeMemories?.status === 'error').length
  await f.page.onShow()
  openDetailMore(f.page, renderCompiledPage('moment-detail'))
  const whileReturning = f.view()
  const reads = f.reads()
  newPage.resolve()
  await flush()
  const final = f.view()
  f.page.onUnload()
  assert.deepEqual({ reads: reads.length, sameCursor: !!reads[1]?.cursor && isDeepStrictEqual(reads[1], reads[2]),
    hiddenErrors, whileReturning, final }, {
    reads: 3, sameCursor: true, hiddenErrors: 0,
    whileReturning: { loading: true, retry: false, ids: ['y', 'x'] },
    final: { loading: false, retry: false, ids: ['y', 'x', 'w', 'v'] },
  })
})

test('第111轮 同地点续页重复重试时，迟到失败不能释放当前加载状态', async () => {
  const oldRetry = deferred()
  const currentRetry = deferred()
  const finalRetry = deferred()
  let requests = 0
  const f = await openPlaceReadFixture(async (payload, invoke) => {
    switch (++requests) {
      case 2: return { ok: false, error: '续页未能加载' }
      case 3: return oldRetry.promise
      case 4: return currentRetry.promise
      case 5: await finalRetry.promise; break
    }
    return invoke('listMoments', payload)
  })
  await f.toggle()
  await f.loadPage()
  assert.equal(f.view().retry, true)
  const retryRoot = f.root()
  const tapRetry = () => tap(f.page, retryRoot, 'onLoadPlaceMemories')
  const retry = tapRetry()
  tapRetry()
  f.page.onHide()
  await f.page.onShow()
  openDetailMore(f.page, renderCompiledPage('moment-detail'))
  oldRetry.resolve({ ok: false, error: '旧重试迟到失败' })
  await retry
  const afterOld = f.view()
  const readsBeforeRepeat = f.reads().length
  // 模拟已排入事件队列的重复点击。
  const repeated = tapRetry()
  const readsAfterRepeat = f.reads().length
  currentRetry.resolve({ ok: false, error: '当前续页仍未加载' })
  await repeated
  await flush()
  const afterCurrent = f.view()
  const final = f.loadPage()
  finalRetry.resolve()
  await final
  const completed = f.view()
  const reads = f.reads()
  f.page.onUnload()
  assert.deepEqual({ afterOld, readsBeforeRepeat, readsAfterRepeat, afterCurrent, completed, reads: reads.length,
    sameCursor: reads.slice(2).every(payload => isDeepStrictEqual(payload, reads[1])) }, {
    afterOld: { loading: true, retry: false, ids: ['y', 'x'] },
    readsBeforeRepeat: 4, readsAfterRepeat: 4,
    afterCurrent: { loading: false, retry: true, ids: ['y', 'x'] },
    completed: { loading: false, retry: false, ids: ['y', 'x', 'w', 'v'] },
    reads: 5, sameCursor: true,
  })
})

test('第112轮 已消费的加载更多点击不能读下一页', async () => {
  const f = await openPlaceReadFixture((payload, invoke) => invoke('listMoments', payload),
    ['z', 'y', 'x', 'w', 'v', 'u', 't'])
  await f.toggle()
  const firstMore = f.root()
  await tap(f.page, firstMore, 'onLoadPlaceMemories')
  const nextMore = f.root()
  assert.deepEqual(placeIds(f.page), ['y', 'x', 'w', 'v', 'u'])
  await tap(f.page, firstMore, 'onLoadPlaceMemories')
  const afterQueued = { reads: f.reads().length, ids: placeIds(f.page) }
  await f.page.onLoadPlaceMemories()
  const afterMissingEvent = f.reads().length
  if (findTap(f.root(), 'onLoadPlaceMemories')) await tap(f.page, nextMore, 'onLoadPlaceMemories')
  const afterCurrent = { reads: f.reads().length, ids: placeIds(f.page) }
  f.page.onUnload()
  assert.deepEqual({ afterQueued, afterMissingEvent, afterCurrent }, {
    afterQueued: { reads: 2, ids: ['y', 'x', 'w', 'v', 'u'] }, afterMissingEvent: 2,
    afterCurrent: { reads: 3, ids: ['y', 'x', 'w', 'v', 'u', 't'] },
  })
})

for (const resumedFailure of [true, false]) {
  test(`第112轮 已消费的重试点击不能触发返页后的${resumedFailure ? '新重试' : '加载更多'}`, async () => {
    const oldRetry = deferred()
    const resumed = deferred()
    let requests = 0
    const f = await openPlaceReadFixture(async (payload, invoke) => {
      switch (++requests) {
        case 2: return { ok: false, error: '首次续页失败' }
        case 3: return oldRetry.promise
        case 4:
          await resumed.promise
          if (resumedFailure) return { ok: false, error: '返页续页失败' }
      }
      return invoke('listMoments', payload)
    }, ['z', 'y', 'x', 'w', 'v', 'u', 't'])
    await f.toggle()
    await f.loadPage()
    assert.equal(f.view().retry, true)
    const retryRoot = f.root()
    const retry = tap(f.page, retryRoot, 'onLoadPlaceMemories')
    f.page.onHide()
    await f.page.onShow()
    openDetailMore(f.page, renderCompiledPage('moment-detail'))
    assert.equal(f.view().loading, true)
    resumed.resolve()
    await flush()
    oldRetry.resolve({ ok: false, error: '旧重试迟到失败' })
    await retry
    assert.equal(f.view().retry, resumedFailure)
    const current = f.root()
    assert.ok(findTap(current, 'onLoadPlaceMemories'))
    const readsBeforeQueued = f.reads().length
    await tap(f.page, retryRoot, 'onLoadPlaceMemories')
    const readsAfterQueued = f.reads().length
    if (readsAfterQueued === readsBeforeQueued) await tap(f.page, current, 'onLoadPlaceMemories')
    const reads = f.reads()
    const ids = placeIds(f.page)
    f.page.onUnload()
    assert.deepEqual({ readsBeforeQueued, readsAfterQueued, finalReads: reads.length, ids,
      resumedWithOriginalCursor: isDeepStrictEqual(reads[1], reads[3]), usedCurrentCursor: reads[4]?.cursor?.id }, {
      readsBeforeQueued: 4, readsAfterQueued: 4, finalReads: 5,
      ids: resumedFailure ? ['y', 'x', 'w', 'v', 'u'] : ['y', 'x', 'w', 'v', 'u', 't'],
      resumedWithOriginalCursor: true, usedCurrentCursor: resumedFailure ? 'x' : 'u',
    })
  })
}

for (const moved of [true, false]) {
  test(`第112轮 子详情首次读到跨设备${moved ? '改地点' : '同站改名'}后，父面板的旧行按地点键处理`, async () => {
    const render = renderCompiledPage('moment-detail')
    const rows = ['z', 'y', 'x'].map(id => placePost(id, 30))
    const cloud = loadCloud(rows)
    const requests = []
    const root = new EventEmitter()
    const observed = []
    root.on('placeMembershipObserved', (...args) => observed.push(args))
    const parent = await openPlaceFixture(cloud.invoke, 'z', {
      openerChannel: root, navigateTo: options => requests.push(options),
    })
    const { page } = parent
    await tap(page, render(page.data), 'onTogglePlaceMemories')
    const oldPanel = render(page.data)
    tap(page, oldPanel, 'onTapPlaceMemory', 'id', 'y')
    page.onHide()
    const channel = new EventEmitter()
    for (const [event, listener] of Object.entries(requests[0].events)) channel.on(event, listener)
    const route = Object.fromEntries(new URL(requests[0].url, 'https://local.test').searchParams)
    const key = moved ? '31.0000,121.0000' : '30.0000,121.0000'
    rows[1].location.name = '合成更新后的地名'
    rows[1].location.latitude = moved ? 31 : 30
    rows[1].locationKey = key
    const child = await openPlaceFixture(cloud.invoke, 'y', { route, openerChannel: channel })
    assert.equal(child.page.data.item.locationKey, key)
    child.page.onUnload()
    await page.onShow()
    const visibleBeforeQueued = Boolean(findTap(render(page.data), 'onTapPlaceMemory', 'id', 'y'))
    tap(page, oldPanel, 'onTapPlaceMemory', 'id', 'y')
    const queuedNavigations = requests.length - 1
    const listReadsBeforeReopen = parent.cloudCalls.filter(({ action }) => action === 'listMoments').length
    openDetailMore(page, render)
    if (!page.data.placeMemories.expanded) await tap(page, render(page.data), 'onTogglePlaceMemories')
    const remaining = placeIds(page)
    assert.ok(findTap(render(page.data), 'onTapPlaceMemory', 'id', 'x'))
    if (!queuedNavigations) tap(page, render(page.data), 'onTapPlaceMemory', 'id', moved ? 'x' : 'y')
    page.onUnload()
    assert.deepEqual({ observed, visibleBeforeQueued, queuedNavigations, listReadsBeforeReopen, remaining, urls: requests.map(r => r.url) }, {
      observed: [['y', key, '合成更新后的地名']], visibleBeforeQueued: false, queuedNavigations: 0,
      listReadsBeforeReopen: 1, remaining: moved ? ['x'] : ['y', 'x'],
      urls: [placeRouteUrl('y'), placeRouteUrl(moved ? 'x' : 'y')],
    })
  })
}

for (const returning of [false, true]) {
  test(`第113轮 ${returning ? '子详情原位切换后返页' : '子详情首次打开'}读到空记录，父面板不再打开旧行`, async () => {
    const render = renderCompiledPage('moment-detail')
    const rows = ['z', 'y', 'x'].map(id => placePost(id, 30))
    const cloud = loadCloud(rows)
    const requests = []
    const parent = await openPlaceFixture(cloud.invoke, 'z', { navigateTo: request => requests.push(request) })
    const { page } = parent
    await tap(page, render(page.data), 'onTogglePlaceMemories')
    const oldPanel = render(page.data)
    tap(page, oldPanel, 'onTapPlaceMemory', 'id', 'y')
    page.onHide()
    const channel = new EventEmitter()
    for (const [event, listener] of Object.entries(requests[0].events)) channel.on(event, listener)
    const route = Object.fromEntries(new URL(requests[0].url, 'https://local.test').searchParams)
    const removed = returning ? 'x' : 'y'
    const remove = () => rows.splice(rows.findIndex(row => row._id === removed), 1)
    if (!returning) remove()
    const { page: child } = await openPlaceFixture(cloud.invoke, 'y', { route, openerChannel: channel })
    if (returning) {
      await tap(child, render(child.data), 'onTogglePlaceMemories')
      await tap(child, render(child.data), 'onTapPlaceMemory', 'id', removed)
      assert.equal(child.data.item.id, removed)
      child.onHide()
      remove()
      await child.onShow()
    }
    assert.equal(child.data.found, false)
    assert.equal(child.data.loadError, '')
    child.onUnload()
    await page.onShow()
    const oldRowVisible = !!findTap(render(page.data), 'onTapPlaceMemory', 'id', removed)
    tap(page, oldPanel, 'onTapPlaceMemory', 'id', removed)
    const extraNavigations = requests.length - 1
    requests[1]?.fail?.()
    if (!page.data.placeMemories.expanded) await tap(page, render(page.data), 'onTogglePlaceMemories')
    const remaining = placeIds(page)
    const survivor = returning ? 'y' : 'x'
    await tap(page, render(page.data), 'onTapPlaceMemory', 'id', survivor)
    page.onUnload()
    assert.deepEqual({ oldRowVisible, extraNavigations, remaining, urls: requests.map(request => request.url) }, {
      oldRowVisible: false, extraNavigations: 0, remaining: [survivor],
      urls: [placeRouteUrl('y'), placeRouteUrl(survivor)],
    })
  })
}

for (const inFlight of [false, true]) {
  test(`第113轮 同站正文保存后淘汰${inFlight ? '在途旧首页' : '已经展示的旧摘要'}`, async () => {
    const render = renderCompiledPage('moment-detail')
    const rows = ['z', 'y', 'x'].map(id => placePost(id, 30))
    const cloud = loadCloud(rows)
    const release = deferred()
    const captured = deferred()
    let listReads = 0
    const f = await openPlaceFixture(async (action, payload) => {
      const result = await cloud.invoke(action, payload)
      if (action === 'listMoments' && ++listReads === 1 && inFlight) {
        captured.resolve()
        await release.promise
      }
      return result
    }, 'z')
    const { page } = f
    const visibleText = () => JSON.stringify(render(page.data))
    const toggle = () => tap(page, render(page.data), 'onTogglePlaceMemories')
    const reading = toggle()
    if (inFlight) await captured.promise
    else {
      await reading
      assert.ok(visibleText().includes('到站 y'))
    }
    const original = (await cloud.invoke('getMoment', { momentId: 'y' })).data
    const fresh = '第113轮合成的同站新正文'
    rows[1].content = fresh
    await saveSyntheticEdit(f, original, fresh)
    release.resolve()
    await reading
    const oldVisibleAfterSave = visibleText().includes('到站 y')
    if (page.data.placeMemories.expanded) await toggle()
    await toggle()
    const freshVisibleAfterReopen = visibleText().includes(fresh)
    const ids = placeIds(page)
    page.onUnload()
    assert.deepEqual({ oldVisibleAfterSave, freshVisibleAfterReopen, listReads, ids }, {
      oldVisibleAfterSave: false, freshVisibleAfterReopen: true, listReads: 2, ids: ['y', 'x'],
    })
  })
}

test('第113轮 同地点面板关闭重开后只接受本次展示的同 ID 行', async () => {
  const render = renderCompiledPage('moment-detail')
  const f = await openCompiledPlace()
  const { page, requests } = f
  const oldPanel = render(page.data)
  await tap(page, oldPanel, 'onTogglePlaceMemories')
  await tap(page, render(page.data), 'onTogglePlaceMemories')
  const reopened = render(page.data)
  assert.ok(findTap(reopened, 'onTapPlaceMemory', 'id', 'y'))
  tap(page, oldPanel, 'onTapPlaceMemory', 'id', 'y')
  const queuedNavigations = requests.length
  requests[0]?.fail?.()
  tap(page, reopened, 'onTapPlaceMemory', 'id', 'y')
  page.onUnload()
  assert.deepEqual({ queuedNavigations, urls: requests.map(request => request.url) }, {
    queuedNavigations: 0, urls: [placeRouteUrl('y')],
  })
})

for (const outcome of ['直接确认缺失', '弱网后确认缺失', '弱网后确认搬离']) {
  test(`第114轮 父锚点${outcome}后，足迹合辑等待刷新期间拦截旧行`, async () => {
    const renderDetail = renderCompiledPage('moment-detail')
    const renderTimeline = renderCompiledPage('moments')
    const key = '30.0000,121.0000'
    const moved = outcome.endsWith('搬离')
    const weak = outcome.startsWith('弱网')
    const rows = ['z', 'y', 'x'].map(id => placePost(id, 30))
    const cloud = loadCloud(rows)
    const root = new EventEmitter()
    const channel = new EventEmitter()
    const observations = []
    const deletions = []
    root.on('placeMembershipObserved', (...args) => observations.push(args))
    root.on('momentDeleted', id => deletions.push(id))
    const requests = []
    const refreshed = deferred()
    let changed = false
    let failDetail = false
    let refreshReads = 0
    const f = mount({
      openerChannel: root,
      navigateTo: request => requests.push(request),
      invokeCloud(action, payload) {
        if (failDetail && action === 'getMoment' && payload.momentId === 'z') {
          throw new Error('合成详情暂不可读')
        }
        return cloud.invoke(action, payload)
      },
      timelineStore: {
        getOnThisDayMoments: async () => [],
        getMomentsBriefStats: async () => ({ total: rows.length }),
        listMomentCollections: async () => ({ tags: [], places: [{ key, name: '同名站', count: 3 }] }),
        async listMomentsPage(filters) {
          if (changed && filters.locationKey) {
            refreshReads++
            await refreshed.promise
          }
          const items = rows.filter(row => !filters.locationKey || row.location.latitude === 30)
            .map(row => ({ ...row, id: row._id }))
          return { items, total: items.length, hasMore: false, nextCursor: null }
        },
      },
    })
    const timeline = f.mountTimeline()
    f.launch().resolve({ ...ready, couple: { id: 'space', startDate: '2024-01-01' } })
    await timeline.onShow()
    tap(timeline, renderTimeline(timeline.data), 'onSwitchView', 'mode', 'collections')
    await flush()
    tap(timeline, renderTimeline(timeline.data), 'onPickCollectionSection', 'collection-section', 'places')
    tap(timeline, renderTimeline(timeline.data), 'onTapCollectionPlace', 'name', '同名站')
    await flush()
    const oldTimeline = renderTimeline(timeline.data)
    tap(timeline, oldTimeline, 'onTapScene', 'id', 'z')
    const connect = (request, eventChannel) => {
      for (const [event, listener] of Object.entries(request.events)) eventChannel.on(event, listener)
      request.success?.({ eventChannel })
      return Object.fromEntries(new URL(request.url, 'https://local.test').searchParams)
    }
    const parentRoute = connect(requests[0], root)
    assert.equal(JSON.parse(parentRoute.filters).locationKey, key)
    timeline.onHide()
    const parent = f.page
    await parent.onLoad(parentRoute)
    observations.length = 0
    await tap(parent, renderDetail(parent.data), 'onTogglePlaceMemories')
    tap(parent, renderDetail(parent.data), 'onTapPlaceMemory', 'id', 'y')
    parent.onHide()
    const child = f.mountDetail(channel)
    await child.onLoad(connect(requests[1], channel))
    if (moved) {
      rows[0].location.latitude = 31
      rows[0].location.name = '新站'
    } else rows.shift()
    changed = true
    failDetail = weak
    child.onUnload()
    await parent.onShow()
    if (weak) {
      const failure = renderDetail(parent.data)
      assert.match(JSON.stringify(failure), /合成详情暂不可读/)
      assert.ok(findTap(failure, 'onRetry'))
      assert.deepEqual(observations.filter(([id]) => id === 'z'), [])
      assert.equal(timeline.data.pendingPlaceScenes.z, undefined)
      failDetail = false
      await tap(parent, failure, 'onRetry')
    }
    const detail = renderDetail(parent.data)
    assert.match(JSON.stringify(detail), moved ? /新站/ : /找不到这条了/)
    assert.equal(findTap(detail, 'onTapPlaceMemory', 'id', 'y'), undefined)
    parent.onUnload()
    const showing = timeline.onShow()
    await flush()
    const timelineBeforeRefresh = renderTimeline(timeline.data)
    const rowVisible = Boolean(findTap(timelineBeforeRefresh, 'onTapScene', 'id', 'z'))
    assert.ok(findTap(timelineBeforeRefresh, 'onTapScene', 'id', 'x'))
    tap(timeline, oldTimeline, 'onTapScene', 'id', 'z')
    const result = {
      rowVisible, extraNavigations: requests.length - 2, refreshReads,
      observations: observations.filter(([id]) => id === 'z'), deletions,
    }
    refreshed.resolve()
    await showing
    assert.deepEqual(result, {
      rowVisible: false, extraNavigations: 0, refreshReads: 1,
      observations: moved ? [] : [['z', '', '']], deletions: [],
    })
    assert.equal(findTap(renderTimeline(timeline.data), 'onTapScene', 'id', 'z'), undefined)
  })
}

test('第114轮 子详情原位切回父锚点并确认删除后，父详情弱网返回直接显示缺失', async () => {
  const render = renderCompiledPage('moment-detail')
  const rows = ['z', 'y', 'x'].map(id => placePost(id, 30))
  const cloud = loadCloud(rows)
  const root = new EventEmitter()
  const channel = new EventEmitter()
  const deletions = []
  root.on('momentDeleted', id => deletions.push(id))
  let request
  let weakReads = 0
  const f = await openPlaceFixture((action, payload) => {
    if (action === 'getMoment' && payload.momentId === 'z' && !rows.some(row => row._id === 'z')) {
      weakReads++
      return { ok: false, error: '合成详情暂不可读' }
    }
    return cloud.invoke(action, payload)
  }, 'z', {
    openerChannel: root, navigateTo: options => { request = options },
    async deleteMoment(id) {
      assert.equal(id, 'z')
      rows.shift()
    },
  })
  const parent = f.page
  await tap(parent, render(parent.data), 'onTogglePlaceMemories')
  tap(parent, render(parent.data), 'onTapPlaceMemory', 'id', 'y')
  parent.onHide()
  for (const [event, listener] of Object.entries(request.events)) channel.on(event, listener)
  const child = f.mountDetail(channel)
  await child.onLoad(Object.fromEntries(new URL(request.url, 'https://local.test').searchParams))
  await tap(child, render(child.data), 'onTogglePlaceMemories')
  await tap(child, render(child.data), 'onTapPlaceMemory', 'id', 'z')
  tap(child, render(child.data), 'onTapDelete', 'moment-id', 'z')
  f.onBack(() => child.onUnload())
  await f.modals.shift().success({ confirm: true })
  await parent.onShow()
  const detail = render(parent.data)
  parent.onUnload()
  assert.deepEqual({ weakReads, deletions, missing: JSON.stringify(detail).includes('找不到这条了'),
    retry: Boolean(findTap(detail, 'onRetry')) }, {
    weakReads: 0, deletions: ['z'], missing: true, retry: false,
  })
})

test('第114轮 子详情返回后忽略退栈前排队的同行点击，当前行仍可打开', async () => {
  const f = await openCompiledPlace()
  const render = renderCompiledPage('moment-detail')
  const oldPanel = render(f.page.data)
  tap(f.page, oldPanel, 'onTapPlaceMemory', 'id', 'y')
  f.page.onHide()
  await f.page.onShow()
  const currentPanel = openDetailMore(f.page, render)
  tap(f.page, oldPanel, 'onTapPlaceMemory', 'id', 'y')
  const extraNavigations = f.edits.length - 1
  f.requests[1]?.fail?.()
  tap(f.page, currentPanel, 'onTapPlaceMemory', 'id', 'y')
  const panelReads = f.cloudCalls.filter(({ action }) => action === 'listMoments').length
  f.page.onUnload()
  assert.deepEqual({ extraNavigations, panelReads, urls: f.edits }, {
    extraNavigations: 0, panelReads: 1, urls: [placeRouteUrl('y'), placeRouteUrl('y')],
  })
})

for (const exit of ['退栈后合辑仍在隐藏', '返回同一合辑', '返回后清除地点']) {
  test(`第115轮 ${exit}时忽略原足迹合辑的排队行点击`, async () => {
    const renderDetail = renderCompiledPage('moment-detail')
    const renderTimeline = renderCompiledPage('moments')
    const key = '30.0000,121.0000'
    const rows = ['z', 'y', 'x'].map(id => placePost(id, 30))
    const cloud = loadCloud(rows)
    const root = new EventEmitter()
    const childChannel = new EventEmitter()
    const requests = []
    const f = mount({
      openerChannel: root,
      navigateTo: request => requests.push(request),
      invokeCloud: (action, payload) => cloud.invoke(action, payload),
      timelineStore: {
        getOnThisDayMoments: async () => [],
        getMomentsBriefStats: async () => ({ total: rows.length }),
        listMomentCollections: async () => ({ tags: [], places: [{ key, name: '同名站', count: 3 }] }),
        async listMomentsPage() {
          const items = rows.map(row => ({ ...row, id: row._id }))
          return { items, total: items.length, hasMore: false, nextCursor: null }
        },
      },
    })
    const connect = (request, eventChannel) => {
      for (const [event, listener] of Object.entries(request.events)) eventChannel.on(event, listener)
      request.success?.({ eventChannel })
      return Object.fromEntries(new URL(request.url, 'https://local.test').searchParams)
    }
    const timeline = f.mountTimeline()
    f.launch().resolve({ ...ready, couple: { id: 'space', startDate: '2024-01-01' } })
    await timeline.onShow()
    tap(timeline, renderTimeline(timeline.data), 'onSwitchView', 'mode', 'collections')
    await flush()
    tap(timeline, renderTimeline(timeline.data), 'onPickCollectionSection', 'collection-section', 'places')
    tap(timeline, renderTimeline(timeline.data), 'onTapCollectionPlace', 'name', '同名站')
    await flush()
    const oldAlbum = renderTimeline(timeline.data)
    tap(timeline, oldAlbum, 'onTapScene', 'id', 'z')
    const parentRoute = connect(requests[0], root)
    assert.equal(JSON.parse(parentRoute.filters).locationKey, key)
    timeline.onHide()
    const parent = f.page
    await parent.onLoad(parentRoute)
    await tap(parent, renderDetail(parent.data), 'onTogglePlaceMemories')
    tap(parent, renderDetail(parent.data), 'onTapPlaceMemory', 'id', 'y')
    parent.onHide()
    const child = f.mountDetail(childChannel)
    await child.onLoad(connect(requests[1], childChannel))
    child.onUnload()
    await parent.onShow()
    assert.equal(parent.data.item.id, 'z')
    parent.onUnload()

    const stillHidden = exit === '退栈后合辑仍在隐藏'
    const cleared = exit === '返回后清除地点'
    if (!stillHidden) await timeline.onShow()
    if (cleared) {
      tap(timeline, renderTimeline(timeline.data), 'onClearContext')
      await flush()
    }
    tap(timeline, oldAlbum, 'onTapScene', 'id', 'z')
    const queuedNavigations = requests.length - 2
    requests[2]?.fail?.()
    if (stillHidden) await timeline.onShow()
    tap(timeline, renderTimeline(timeline.data), 'onTapScene', 'id', 'z')
    const liveRoute = new URL(requests.at(-1).url, 'https://local.test').searchParams
    timeline.onUnload()
    assert.deepEqual({ queuedNavigations, currentNavigations: requests.length - 2 - queuedNavigations,
      currentId: liveRoute.get('id'), currentFilters: JSON.parse(liveRoute.get('filters') ?? '{}') }, {
      queuedNavigations: 0, currentNavigations: 1, currentId: 'z', currentFilters: cleared ? {} : { locationKey: key },
    })
  })
}

async function openFootprintRefreshFixture() {
  const render = renderCompiledPage('moments')
  const places = [
    { key: '30.0000,121.0000', name: '甲站', count: 1 },
    { key: '31.0000,121.0000', name: '乙站', count: 1 },
  ]
  const rows = [placePost('a', 30, '甲站'), placePost('b', 31, '乙站')]
  const cloud = loadCloud(rows)
  const reads = []
  const navigations = []
  let hold = false
  const f = mount({
    mergeCloudReads: true,
    navigateTo: options => navigations.push(options),
    async invokeCloud(action, payload) {
      const snapshot = await cloud.invoke(action, payload)
      if (action !== 'listMoments' || !payload.locationKey) return snapshot
      const reply = hold ? deferred() : null
      reads.push({ key: payload.locationKey, month: payload.month, snapshot, reply })
      return reply ? reply.promise : snapshot
    },
    timelineStore: {
      getOnThisDayMoments: async () => [],
      listMomentCollections: async () => ({ tags: [], places }),
    },
  })
  const page = f.mountTimeline()
  f.launch().resolve({ ...ready, couple: { id: 'space', startDate: '2024-01-01' } })
  await page.onShow()
  const root = () => render(page.data)
  async function open(index) {
    tap(page, root(), 'onSwitchView', 'mode', 'collections')
    await flush()
    tap(page, root(), 'onPickCollectionSection', 'collection-section', 'places')
    tap(page, root(), 'onTapCollectionPlace', 'name', places[index].name)
    await flush()
  }
  await open(0)
  assert.deepEqual(page.data.rows.map(row => row.key), ['a'])
  hold = true
  return {
    page, open, root, reads, navigations, keys: places.map(place => place.key),
    moveFirstMoment() {
      rows[0].location = { ...rows[1].location }
      rows[0].locationKey = places[1].key
      cloud.setTimelineVersion(2)
    },
  }
}

test('第116轮 同地点重入期间不展示或打开旧快照，晚到成功不能覆盖当前列表', async () => {
  const { page, open, root, reads, navigations, moveFirstMoment, keys } = await openFootprintRefreshFixture()
  const oldRefresh = page.onPullDownRefresh()
  await flush()
  assert.equal(reads.length, 2)
  moveFirstMoment()
  await open(0)
  assert.deepEqual(reads.map(read => read.key), [keys[0], keys[0], keys[0]])
  const pending = root()
  const oldRow = findTap(pending, 'onTapScene', 'id', 'a')
  const visibleWhileLoading = Array.from(page.data.rows, row => row.key)
  if (oldRow) tap(page, pending, 'onTapScene', 'id', 'a')
  const openedWhileLoading = navigations.length
  navigations.at(-1)?.fail?.()
  reads[2].reply.resolve(reads[2].snapshot)
  await flush()
  reads[1].reply.resolve(reads[1].snapshot)
  await oldRefresh
  assert.equal(page.data.rows.length, 0)
  assert.equal(page.data.loadError, '')
  assert.equal(page.data.loading, false)
  page.onUnload()
  assert.deepEqual({ visibleWhileLoading, openedWhileLoading }, { visibleWhileLoading: [], openedWhileLoading: 0 })
})

for (const index of [0, 1]) {
  test(`第116轮 清除再进入${index === 0 ? '原地点' : '另一地点'}时忽略旧清除点击和旧刷新失败`, async () => {
    const { page, open, root, reads, navigations, keys } = await openFootprintRefreshFixture()
    const oldRefresh = page.onPullDownRefresh()
    await flush()
    const previous = root()
    tap(page, previous, 'onClearContext')
    await flush()
    await open(index)
    const next = reads[2]
    assert.equal(next.key, keys[index])
    reads[1].reply.resolve({ ok: false, error: '旧合辑刷新失败' })
    await oldRefresh
    assert.equal(page.data.loading, true)
    assert.equal(page.data.loadError, '')
    next.reply.resolve(next.snapshot)
    await flush()
    const current = root()
    const id = index === 0 ? 'a' : 'b'
    assert.ok(findTap(current, 'onTapScene', 'id', id))
    tap(page, previous, 'onClearContext')
    await flush()
    const retainedKey = page.data.locationKey
    tap(page, current, 'onTapScene', 'id', id)
    const scopes = navigations.map(({ url }) => JSON.parse(new URL(url, 'https://local.test').searchParams.get('filters') ?? '{}'))
    navigations.at(-1)?.fail?.()
    tap(page, current, 'onClearContext')
    await flush()
    assert.equal(page.data.locationKey, '')
    page.onUnload()
    assert.deepEqual({ retainedKey, scopes }, { retainedKey: keys[index], scopes: [{ locationKey: keys[index] }] })
  })
}

test('第116轮 甲站切乙站再回甲站，两个迟到回执不覆盖结果或解除详情导航锁', async () => {
  const { page, open, root, reads, navigations, keys } = await openFootprintRefreshFixture()
  const oldRefresh = page.onPullDownRefresh()
  await flush()
  await open(1)
  await open(0)
  assert.deepEqual(reads.map(read => read.key), [keys[0], keys[0], keys[1], keys[0]])
  reads[3].reply.resolve(reads[3].snapshot)
  await flush()
  const current = root()
  tap(page, current, 'onTapScene', 'id', 'a')
  assert.equal(navigations.length, 1)
  reads[2].reply.resolve(reads[2].snapshot)
  reads[1].reply.resolve({ ok: false, error: '旧甲站刷新失败' })
  await oldRefresh
  await flush()
  assert.equal(page.data.locationKey, keys[0])
  assert.deepEqual(page.data.rows.map(row => row.key), ['a'])
  assert.equal(page.data.loadError, '')
  assert.equal(page.data.loading, false)
  tap(page, current, 'onTapScene', 'id', 'a')
  assert.equal(navigations.length, 1)
  navigations[0].fail?.()
  tap(page, current, 'onTapScene', 'id', 'a')
  assert.equal(navigations.length, 2)
  page.onUnload()
})

async function openPlaceMonthFixture() {
  const { page, root, reads, navigations, keys } = await openFootprintRefreshFixture()
  const picker = () => {
    if (!page.data.timelineFiltersOpen) tap(page, root(), 'onToggleTimelineFilters')
    const node = findTap(root(), 'onPickPlaceMonth', undefined, undefined, 'bindchange')
    assert.ok(node, 'compiled place month picker')
    return node
  }
  async function pick(value, node = picker()) {
    const before = reads.length
    dispatchCompiled(page, node, 'bindchange', { value })
    assert.equal(reads.length, before, '选择月份时尚未提交')
    if (page.data.timelineFiltersOpen) tap(page, root(), 'onApplyTimelineFilters')
    await flush()
  }
  async function settle(read = reads.at(-1)) {
    read.reply.resolve(read.snapshot)
    await flush()
  }
  return { page, root, reads, navigations, keys, picker, pick, settle }
}

for (const fromEmpty of [false, true]) {
  test(`第117轮 ${fromEmpty ? '空态' : '顶部'}旧清除月份点击保留新的月份和地点`, async () => {
    const { page, root, reads, keys, pick, settle } = await openPlaceMonthFixture()
    await pick(fromEmpty ? '2024-11' : '2024-10')
    await settle()
    const previous = root()
    const findEmptyStage = node => node.attr?.class === 'empty-stage'
      ? node : node.children?.map(findEmptyStage).find(Boolean)
    const previousBranch = fromEmpty ? findEmptyStage(previous) : previous
    assert.ok(previousBranch, 'compiled clear month container')
    const clear = findTap(previousBranch, 'onClearPlaceMonth')
    assert.ok(clear, 'compiled clear month button')
    const month = fromEmpty ? 10 : 11
    await pick(`2024-${month}`)
    const latest = reads.at(-1)
    const before = reads.length
    dispatchCompiled(page, clear, 'bindtap')
    await flush()
    await settle(latest)
    if (reads.length > before) await settle()
    const afterOldTap = { month: page.data.dateMonth, location: page.data.locationKey, extraReads: reads.length - before }
    if (findTap(root(), 'onClearPlaceMonth')) {
      tap(page, root(), 'onClearPlaceMonth')
      await flush()
      await settle()
    }
    assert.equal(page.data.dateMonth, 0)
    assert.equal(page.data.locationKey, keys[0])
    page.onUnload()
    assert.deepEqual(afterOldTap, { month, location: keys[0], extraReads: 0 })
  })
}

test('第117轮 已接受月份后丢弃上一批选择器回执，当前控件仍可换月', async () => {
  const { page, reads, picker, pick, settle } = await openPlaceMonthFixture()
  const previous = picker()
  await pick('2024-10', previous)
  await settle()
  const before = reads.length
  await pick('2024-11-01', previous)
  if (reads.length > before) await settle()
  const afterOldChange = { month: page.data.dateMonth, extraReads: reads.length - before }
  await pick('2024-12')
  await settle()
  assert.equal(page.data.dateMonth, 12)
  assert.equal(reads.at(-1).month, 12)
  page.onUnload()
  assert.deepEqual(afterOldChange, { month: 10, extraReads: 0 })
})

test('第117轮 十月切十一月再回十月，旧列表成功和失败保留最新内容与导航锁', async () => {
  const { page, root, reads, navigations, keys, pick, settle } = await openPlaceMonthFixture()
  await pick('2024-10')
  await pick('2024-11')
  await pick('2024-10')
  assert.deepEqual(reads.map(read => read.month), [undefined, 10, 11, 10])
  await settle(reads[3])
  const current = root()
  tap(page, current, 'onTapScene', 'id', 'a')
  assert.equal(navigations.length, 1)
  assert.deepEqual(JSON.parse(new URL(navigations[0].url, 'https://local.test').searchParams.get('filters')), {
    locationKey: keys[0], year: 2024, month: 10,
  })
  await settle(reads[2])
  reads[1].reply.resolve({ ok: false, error: '旧十月列表读取失败' })
  await flush()
  assert.deepEqual(page.data.rows.map(row => row.key), ['a'])
  assert.equal(page.data.loadError, '')
  assert.equal(page.data.loading, false)
  assert.equal(page.data.dateMonth, 10)
  tap(page, current, 'onTapScene', 'id', 'a')
  assert.equal(navigations.length, 1)
  navigations[0].fail?.()
  tap(page, current, 'onTapScene', 'id', 'a')
  assert.equal(navigations.length, 2)
  page.onUnload()
})

async function openRecapControlsFixture({ readOldestYear, readTimeline, withPair = false } = {}) {
  const render = renderCompiledPage('moments')
  let now = Date.parse('2026-11-20T12:00:00Z')
  class Clock extends Date {
    constructor(...args) { super(...(args.length ? args : [Clock.now()])) }
    static now() { return now }
  }
  const posts = [6, 10, 11, 12].map(month => placePost(`memory-${month}`, 30, '甲站', {
    momentDate: `2026-${String(month).padStart(2, '0')}-12`, authorRole: 'A',
  }))
  if (withPair) posts.push(placePost('partner-11', 30, '甲站', { momentDate: '2026-11-12', authorRole: 'B' }))
  const cloud = loadCloud(posts)
  const navigation = []
  const f = mount({
    clock: Clock, mergeCloudReads: true, navigateTo: options => navigation.push(options),
    invokeCloud(action, payload) {
      if (readOldestYear && action === 'getMomentsStats' && payload.recapOldestYear) return readOldestYear()
      const read = cloud.invoke(action, payload)
      if (readTimeline && action === 'listMoments' && payload.limit === 20) return readTimeline(payload, read)
      return read
    },
    timelineStore: { getOnThisDayMoments: async () => [] },
    timelineTimer: (callback, delay) => delay <= 120 ? setImmediate(callback) : 1,
  })
  const page = f.mountTimeline()
  f.launch().resolve({ ...ready, couple: { id: 'space', startDate: '2024-01-01' } })
  await page.onShow()
  const root = () => render(page.data)
  const control = (handler, key, value, binding) => {
    const node = findTap(root(), handler, key, value, binding)
    assert.ok(node, `compiled ${handler} control`)
    return node
  }
  const activate = async (node, binding = 'bindtap', detail) => {
    dispatchCompiled(page, node, binding, detail)
    await flush()
  }
  await activate(control('onSwitchView', 'mode', 'recap'))
  await activate(control('onToggleRecapDetails'))
  const month = value => control('onRecapMonthTap', 'month', value)
  const step = value => control('onStepRecapAlbum', 'step', value)
  const yearPicker = () => ({
    node: control('onPickRecapYear', undefined, undefined, 'bindchange'),
    years: Array.from(page.data.recapYears),
  })
  const pickYear = (year, picker = yearPicker()) => {
    const index = picker.years.indexOf(year)
    assert.ok(index >= 0, `rendered year option ${year}`)
    return activate(picker.node, 'bindchange', { value: String(index) })
  }
  const album = () => control('onRecapAlbumChange', undefined, undefined, 'bindchange')
  const swipe = (key, swiper = album()) => {
    const current = swiper.children.findIndex(node => node.attr?.itemId === key)
    assert.ok(current >= 0, `compiled slide for ${key}`)
    return activate(swiper, 'bindchange', { current, currentItemId: key, source: 'touch' })
  }
  const readCount = () => f.cloudCalls.filter(({ action, payload }) => payload.month &&
    (action === 'listMoments' || action === 'getMomentsStats')).length
  const visible = value => {
    const swiper = album()
    const key = swiper.children[swiper.attr.current].attr.itemId
    const card = ['onTapScene', 'onTapRecapSameDay'].some(handler =>
      findTap(root(), handler, 'id', `memory-${value}`))
    return { key, card }
  }
  assert.deepEqual(visible(11), { key: '2026-11', card: true })
  return {
    page, activate, control, month, step, yearPicker, pickYear, album, swipe, visible, readCount, navigation, root,
    urls: f.edits, toasts: f.toasts,
    setDate: date => { now = Date.parse(date) },
    oldestReads: () => f.cloudCalls.filter(({ action, payload }) => action === 'getMomentsStats' && payload.recapOldestYear).length,
  }
}

test('第118轮 回顾切换年份再切回，旧月份格不跳转或发起额外读取', async t => {
  const f = await openRecapControlsFixture()
  const oldJune = f.month(6)
  await f.pickYear(2025)
  await f.pickYear(2026)
  const before = f.readCount()
  await f.activate(oldJune)
  const observed = { ...f.visible(11), extraReads: f.readCount() - before }
  t.diagnostic(JSON.stringify(observed))
  assert.deepEqual(observed, { key: '2026-11', card: true, extraReads: 0 })
  await f.activate(f.month(6))
  assert.deepEqual(f.visible(6), { key: '2026-06', card: true })
  f.page.onUnload()
})

for (const direction of [-1, 1]) {
  const button = direction < 0 ? '上月' : '下月'
  const selectedMonth = 11 + direction
  const otherMonth = 11 - direction
  test(`第118轮 滑动与${button}交错，迟到滑动不覆盖按钮选中的月份`, async t => {
    const f = await openRecapControlsFixture()
    const previousAlbum = f.album()
    await f.activate(f.step(direction))
    const before = f.readCount()
    await f.swipe(`2026-${otherMonth}`, previousAlbum)
    const observed = { ...f.visible(selectedMonth), extraReads: f.readCount() - before }
    t.diagnostic(JSON.stringify(observed))
    assert.deepEqual(observed, { key: `2026-${selectedMonth}`, card: true, extraReads: 0 })
    await f.swipe('2026-11')
    assert.deepEqual(f.visible(11), { key: '2026-11', card: true })
    f.page.onUnload()
  })
}

test('第118轮 相册滑出再滑回，旧下月按钮不能在相同月份再次生效', async t => {
  const f = await openRecapControlsFixture()
  const oldStep = f.step(1)
  await f.swipe('2026-10')
  await f.swipe('2026-11')
  const before = f.readCount()
  await f.activate(oldStep)
  const observed = { ...f.visible(11), extraReads: f.readCount() - before }
  t.diagnostic(JSON.stringify(observed))
  assert.deepEqual(observed, { key: '2026-11', card: true, extraReads: 0 })
  await f.activate(f.step(1))
  assert.deepEqual(f.visible(12), { key: '2026-12', card: true })
  f.page.onUnload()
})

for (const crossesNewYear of [false, true]) {
  test(`第119轮 历史年份扩展时已打开选择器${crossesNewYear ? '跨年后不选错' : '仍能选择原选项'}`, async t => {
    const oldest = deferred()
    const f = await openRecapControlsFixture({ readOldestYear: () => oldest.promise })
    const openedPicker = f.yearPicker()
    assert.deepEqual(openedPicker.years, [2026, 2025, 2024])
    assert.equal(f.oldestReads(), 1)
    if (crossesNewYear) f.setDate('2027-01-01T12:00:00Z')
    oldest.resolve({ ok: true, data: { oldestYear: 2023 } })
    await flush()
    assert.deepEqual(f.yearPicker().years, crossesNewYear ? [2027, 2026, 2025, 2024, 2023] : [2026, 2025, 2024, 2023])
    const before = f.readCount()
    await f.pickYear(2024, openedPicker)
    const observed = { ...f.visible(11), extraReads: f.readCount() - before }
    t.diagnostic(JSON.stringify(observed))
    if (crossesNewYear) {
      assert.deepEqual(observed, { key: '2026-11', card: true, extraReads: 0 })
      await f.pickYear(2024)
    }
    assert.equal(f.visible(11).key, '2024-11')
    await f.pickYear(2023)
    assert.equal(f.visible(11).key, '2023-11')
    f.page.onUnload()
  })
}

for (const [name, handler, key] of [
  ['相册封面', 'onTapRecapCover', 'key'],
  ['查看当月全部回忆', 'onOpenRecap', 'month-key'],
]) {
  test(`第119轮 滑出再滑回同月，排队的${name}点击不打开时间线`, async t => {
    const f = await openRecapControlsFixture()
    const action = () => f.control(handler, key, '2026-11')
    const oldAction = action()
    assert.ok(!oldAction.attr.disabled)
    await f.swipe('2026-10')
    await f.swipe('2026-11')
    assert.ok(!action().attr.disabled)
    const before = f.readCount()
    await f.activate(oldAction)
    const observed = { mode: f.page.data.viewMode, extraReads: f.readCount() - before }
    t.diagnostic(JSON.stringify(observed))
    assert.deepEqual(observed, { mode: 'recap', extraReads: 0 })
    assert.deepEqual(f.visible(11), { key: '2026-11', card: true })
    const currentAction = action()
    await f.activate(currentAction)
    assert.deepEqual([f.page.data.viewMode, f.page.data.dateYear, f.page.data.dateMonth], ['timeline', 2026, 11])
    await f.activate(f.control('onReturnToRecapAlbum'))
    assert.deepEqual(f.visible(11), { key: '2026-11', card: true })
    const afterReturn = f.readCount()
    await f.activate(currentAction)
    assert.equal(f.page.data.viewMode, 'recap')
    assert.equal(f.readCount(), afterReturn)
    f.page.onUnload()
  })
}

test('第120轮 空态补记切回同月后忽略旧点击，当前入口仍能打开补记', async t => {
  const f = await openRecapControlsFixture()
  t.after(() => f.page.onUnload())
  await f.swipe('2026-09')
  const compose = () => f.control('onTapRecapCompose', 'month-key', '2026-09')
  const old = compose()
  assert.match(old.attr.class, /recap-empty__action/)
  await f.swipe('2026-10')
  await f.swipe('2026-09')
  assert.deepEqual(f.visible(9), { key: '2026-09', card: false })
  const current = compose()
  await f.activate(old)
  t.diagnostic(JSON.stringify({ staleNavigation: f.urls }))
  assert.deepEqual(f.urls, [])
  await f.activate(current)
  assert.deepEqual(f.urls, ['/pages/compose/compose?recapMonth=2026-09'])
})

for (const [label, handler, key, value, className, url] of [
  ['有数据的补记', 'onTapRecapCompose', 'month-key', '2026-11', /recap-compose-action/,
    '/pages/compose/compose?recapMonth=2026-11'],
  ['回忆卡', 'onTapScene', 'id', 'memory-11', /recap-photo-card/,
    `/pages/moment-detail/moment-detail?id=memory-11&filters=${encodeURIComponent(JSON.stringify({ year: 2026, month: 11 }))}`],
  ['同日原文卡', 'onTapRecapSameDay', 'id', 'partner-11', /recap-same-day__card/,
    `/pages/moment-detail/moment-detail?id=partner-11&fromRecapDay=1&filters=${encodeURIComponent(JSON.stringify({ year: 2026, month: 11 }))}`],
]) {
  test(`第120轮 ${label}原位返回后忽略旧点击，当前入口仍能打开和失败重试`, async t => {
    const f = await openRecapControlsFixture({ withPair: handler === 'onTapRecapSameDay' })
    t.after(() => f.page.onUnload())
    const action = () => f.control(handler, key, value)
    const old = action()
    assert.match(old.attr.class, className)
    await f.activate(old)
    await f.activate(old)
    assert.deepEqual(f.urls, [url])
    f.navigation[0].success?.({ eventChannel: new EventEmitter() })
    f.page.onHide()
    await f.page.onShow()
    await flush()
    assert.deepEqual(f.visible(11), { key: '2026-11', card: true })
    const current = action()
    await f.activate(old)
    t.diagnostic(JSON.stringify({ staleNavigation: f.urls.slice(1) }))
    assert.deepEqual(f.urls, [url])
    await f.activate(current)
    f.navigation[0].fail?.()
    await f.activate(current)
    assert.deepEqual(f.urls, [url, url])
    assert.deepEqual(f.toasts, [])
    f.navigation[1].fail?.()
    assert.equal(f.toasts.length, 1)
    await f.activate(current)
    assert.deepEqual(f.urls, [url, url, url])
  })
}

test('第121轮 同月重新进入时间线后，旧返回相册按钮不能消费本次返回入口', async t => {
  const f = await openRecapControlsFixture()
  t.after(() => f.page.onUnload())
  const returnButton = () => f.control('onReturnToRecapAlbum', 'month-key', '2026-11')
  await f.activate(f.control('onOpenRecap', 'month-key', '2026-11'))
  const previous = returnButton()
  await f.activate(previous)
  assert.deepEqual(f.visible(11), { key: '2026-11', card: true })
  await f.activate(f.control('onTapRecapCover', 'key', '2026-11'))
  const current = returnButton()
  const before = f.readCount()
  await f.activate(previous)
  const observed = { mode: f.page.data.viewMode, month: f.page.data.dateMonth, extraReads: f.readCount() - before }
  t.diagnostic(JSON.stringify(observed))
  assert.deepEqual(observed, { mode: 'timeline', month: 11, extraReads: 0 })
  assert.ok(f.control('onTapScene', 'id', 'memory-11'))
  await f.activate(current)
  assert.deepEqual(f.visible(11), { key: '2026-11', card: true })
})

test('第121轮 清除月份后，已移除的返回相册按钮不能打断全量时间线', async t => {
  const f = await openRecapControlsFixture()
  t.after(() => f.page.onUnload())
  await f.activate(f.control('onOpenRecap', 'month-key', '2026-11'))
  const previous = f.control('onReturnToRecapAlbum', 'month-key', '2026-11')
  const clear = f.control('onClearContext')
  assert.equal(clear.attr.ariaLabel, '清除月份')
  await f.activate(clear)
  assert.ok(f.control('onTapScene', 'id', 'memory-10'))
  const before = f.readCount()
  await f.activate(previous)
  const observed = { mode: f.page.data.viewMode, month: f.page.data.dateMonth, extraReads: f.readCount() - before }
  t.diagnostic(JSON.stringify(observed))
  assert.deepEqual(observed, { mode: 'timeline', month: 0, extraReads: 0 })
  assert.ok(f.control('onTapScene', 'id', 'memory-10'))
  await f.activate(f.control('onSwitchView', 'mode', 'recap'))
  assert.deepEqual(f.visible(11), { key: '2026-11', card: true })
})

test('第121轮 当月详情触发退栈前后，时间线只响应当前返回相册按钮', async t => {
  const f = await openRecapControlsFixture()
  t.after(() => f.page.onUnload())
  await f.activate(f.control('onOpenRecap', 'month-key', '2026-11'))
  const returnButton = () => f.control('onReturnToRecapAlbum', 'month-key', '2026-11')
  const previous = returnButton()
  await f.activate(f.control('onTapScene', 'id', 'memory-11'))
  assert.equal(f.urls.length, 1)
  f.navigation[0].success?.({ eventChannel: new EventEmitter() })
  f.page.onHide()
  await f.activate(previous)
  const whileHidden = f.page.data.viewMode
  await f.page.onShow()
  await flush()
  await f.activate(previous)
  const observed = { whileHidden, afterReturn: f.page.data.viewMode, month: f.page.data.dateMonth }
  t.diagnostic(JSON.stringify(observed))
  assert.deepEqual(observed, { whileHidden: 'timeline', afterReturn: 'timeline', month: 11 })
  await f.activate(returnButton())
  assert.deepEqual(f.visible(11), { key: '2026-11', card: true })
})

for (const reenter of [false, true]) {
  test(`第122轮 清除月份${reenter ? '并快速重进同月' : '后回到全量列表'}，迟到读取与旧卡片不能接管当前入口`, async t => {
    const monthReads = []
    let hold = false
    const f = await openRecapControlsFixture({
      async readTimeline({ month }, read) {
        const snapshot = await read
        if (month !== 11 || !hold) return snapshot
        const reply = deferred()
        monthReads.push({ snapshot, reply })
        return reply.promise
      },
    })
    t.after(() => f.page.onUnload())
    await f.activate(f.control('onOpenRecap', 'month-key', '2026-11'))
    const previous = f.control('onTapScene', 'id', 'memory-11')
    hold = true
    const refreshing = f.page.onPullDownRefresh()
    await flush()
    assert.equal(monthReads.length, 1)
    await f.activate(f.control('onClearContext'))
    assert.ok(f.control('onTapScene', 'id', 'memory-10'))
    if (reenter) {
      await f.activate(f.control('onSwitchView', 'mode', 'recap'))
      await f.activate(f.control('onTapRecapCover', 'key', '2026-11'))
      assert.equal(monthReads.length, 2, 'the new visit has its own cloud read')
      monthReads[0].reply.resolve({ ok: false, error: '已清除的十一月读取失败' })
      await refreshing
      assert.equal(f.page.data.loading, true)
      assert.equal(f.page.data.loadError, '')
      monthReads[1].reply.resolve(monthReads[1].snapshot)
      await flush()
    } else {
      monthReads[0].reply.resolve(monthReads[0].snapshot)
      await refreshing
      assert.ok(f.control('onTapScene', 'id', 'memory-10'))
    }
    assert.equal(f.page.data.dateMonth, reenter ? 11 : 0)
    assert.equal(f.page.data.loading, false)
    assert.equal(f.page.data.loadError, '')
    await f.activate(previous)
    const observed = { extraNavigations: f.urls.length, toasts: f.toasts.length, monthReads: monthReads.length }
    t.diagnostic(JSON.stringify(observed))
    assert.deepEqual(observed, { extraNavigations: 0, toasts: 0, monthReads: reenter ? 2 : 1 })
    await f.activate(f.control('onTapScene', 'id', 'memory-11'))
    assert.equal(f.urls.length, 1)
    const url = new URL(f.urls[0], 'https://local.test')
    assert.equal(url.searchParams.get('id'), 'memory-11')
    assert.deepEqual(JSON.parse(url.searchParams.get('filters') ?? '{}'), reenter ? { year: 2026, month: 11 } : {})
  })
}

const findYearRetry = f => {
  const frame = f.root()
  return findTap(frame, 'onRetryRecapYears') ?? findTap(frame, 'refreshRecapYears')
}
const yearReadFailure = { ok: false, error: '历史年份暂不可用' }

test('第122轮 回顾隐藏期间排队的历史年份重试不发请求，回前台自动恢复', async t => {
  let attempts = 0
  const f = await openRecapControlsFixture({ readOldestYear: () => ++attempts === 1
    ? yearReadFailure : { ok: true, data: { oldestYear: 2023 } } })
  t.after(() => f.page.onUnload())
  const previous = findYearRetry(f)
  assert.ok(previous)
  f.page.onHide()
  await f.activate(previous)
  const observed = { extraHiddenReads: f.oldestReads() - 1, oldestDisplayed: f.yearPicker().years.at(-1) }
  t.diagnostic(JSON.stringify(observed))
  assert.deepEqual(observed, { extraHiddenReads: 0, oldestDisplayed: 2024 })
  await f.page.onShow()
  await flush()
  assert.equal(f.oldestReads(), 2)
  assert.equal(f.yearPicker().years.at(-1), 2023)
  assert.equal(findYearRetry(f), undefined)
  assert.deepEqual(f.visible(11), { key: '2026-11', card: true })
})

test('第122轮 历史年份重试跨前后台有加载反馈，迟到失败后只接受新按钮', async t => {
  let attempts = 0
  const retry = deferred()
  const f = await openRecapControlsFixture({ readOldestYear: () => {
    attempts++
    if (attempts === 1) return yearReadFailure
    if (attempts === 2) return retry.promise
    return { ok: true, data: { oldestYear: 2023 } }
  } })
  t.after(() => f.page.onUnload())
  const previous = findYearRetry(f)
  assert.ok(previous)
  await f.activate(previous)
  f.page.onHide()
  await f.page.onShow()
  await flush()
  const loading = findYearRetry(f)
  assert.ok(loading)
  assert.equal(f.oldestReads(), 2, 'foreground recovery joins the pending retry')
  retry.resolve(yearReadFailure)
  await flush()
  assert.ok(findYearRetry(f))
  await f.activate(previous)
  const observed = {
    disabledWhilePending: loading.attr.disabled === true,
    loadingText: loading.children.includes('正在加载历史年份…'),
    extraStaleReads: f.oldestReads() - 2,
  }
  t.diagnostic(JSON.stringify(observed))
  assert.deepEqual(observed, { disabledWhilePending: true, loadingText: true, extraStaleReads: 0 })
  await f.activate(findYearRetry(f))
  assert.equal(f.oldestReads(), 3)
  assert.equal(f.yearPicker().years.at(-1), 2023)
  assert.equal(findYearRetry(f), undefined)
})

const placeStackFull = { errMsg: 'navigateTo:fail webview count limit' }
const placeFailureToast = '未能打开这条回忆，请重试'
const placeRouteUrl = id => `/pages/moment-detail/moment-detail?id=${id}&fromPlace=1`

test('同地点条目导航栈满及时反馈，加载更多后的条目也可立即重试', async () => {
  const f = await openCompiledPlace()
  f.row('y')
  f.row('x')
  assert.deepEqual(f.edits, [placeRouteUrl('y')])
  await f.more()
  assert.deepEqual(placeIds(f.page), ['y', 'x', 'w', 'v'])
  assert.equal(f.cloudCalls.filter(({ action }) => action === 'listMoments').length, 2)
  f.requests[0].fail?.(placeStackFull)
  f.row('w')
  f.requests[0].complete?.(placeStackFull)
  f.row('v')
  assert.deepEqual({ urls: f.edits, toasts: f.toasts }, {
    urls: [placeRouteUrl('y'), placeRouteUrl('w')], toasts: [placeFailureToast],
  })
})

test('同地点条目导航成功后，转场期间条目和编辑连点共用一把锁', async () => {
  const f = await openCompiledPlace()
  f.row('y')
  const result = { errMsg: 'navigateTo:ok' }
  f.requests[0].success?.(result)
  f.requests[0].complete?.(result)
  f.row('x')
  f.edit()
  const duringTransition = f.edits.slice()
  f.page.onHide()
  await f.page.onShow()
  const afterReturn = f.edits.length
  f.edit()
  f.row('x')
  assert.deepEqual({ duringTransition, afterReturn: f.edits.slice(afterReturn), toasts: f.toasts }, {
    duringTransition: [placeRouteUrl('y')], afterReturn: ['/pages/compose/compose?id=z'], toasts: [],
  })
})

test('同地点条目隐藏后返回可重开，旧失败和旧完成都不能解锁新请求', async () => {
  const f = await openCompiledPlace()
  f.row('y')
  f.page.onHide()
  await f.page.onShow()
  openDetailMore(f.page, renderCompiledPage('moment-detail'))
  f.row('x')
  const beforeLate = f.edits.slice()
  f.requests[0].fail?.(placeStackFull)
  f.row('y')
  f.requests[0].complete?.(placeStackFull)
  f.row('y')
  assert.deepEqual({ beforeLate, urls: f.edits, toasts: f.toasts }, {
    beforeLate: [placeRouteUrl('y'), placeRouteUrl('x')],
    urls: [placeRouteUrl('y'), placeRouteUrl('x')], toasts: [],
  })
})

for (const exit of ['onHide', 'onUnload', 'account']) {
  test(`同地点条目导航在 ${exit} 后到达的失败不提示`, async () => {
    const f = await openCompiledPlace()
    const queuedPanel = renderCompiledPage('moment-detail')(f.page.data)
    f.row('y')
    if (exit === 'account') {
      const switching = f.session.syncSession(true)
      f.takeBootstrap().resolve({ ...ready, openid: 'new-account', couple: { id: 'space' } })
      await switching
    } else {
      f.page[exit]()
    }
    f.requests[0].fail?.(placeStackFull)
    f.requests[0].complete?.(placeStackFull)
    f.row('x', queuedPanel)
    assert.deepEqual({ requests: f.edits.length, toasts: f.toasts }, { requests: 1, toasts: [] })
    if (exit === 'account') {
      await f.page.onShow()
      assert.equal(f.page.data.placeMemories.expanded, false)
      await tap(f.page, renderCompiledPage('moment-detail')(f.page.data), 'onTogglePlaceMemories')
      f.row('x')
      f.requests[0].fail?.(placeStackFull)
      f.requests[0].complete?.(placeStackFull)
      f.row('y')
      assert.deepEqual(f.edits, [placeRouteUrl('y'), placeRouteUrl('x')])
      assert.deepEqual(f.toasts, [])
    }
  })
}

test('同地点条目导航同步抛错后提示并可重试', async () => {
  const f = await openCompiledPlace((_options, count) => {
    if (count === 1) throw new Error('native navigation unavailable')
  })
  assert.doesNotThrow(() => f.row('y'))
  f.row('x')
  assert.deepEqual(f.edits, [placeRouteUrl('y'), placeRouteUrl('x')])
  assert.deepEqual(f.toasts, [placeFailureToast])
})

for (const { action, legacy, nested = false } of [
  { action: '同站改名', legacy: true },
  { action: '同站改名', legacy: true, nested: true },
  { action: '同站改名', legacy: false },
  { action: '删除确认晚到', legacy: true },
]) {
  test(`足迹合辑返回：${legacy ? '旧名称' : '地点编号'}${nested ? '子详情' : '详情'}${action}`, async () => {
    const renderTimeline = renderCompiledPage('moments')
    const renderDetail = renderCompiledPage('moment-detail')
    const key = '30.0000,121.0000'
    const oldName = '原站名'
    const newName = '新站名'
    const selected = nested ? 'z' : 'y'
    const records = ['z', 'y', 'x'].map(id => placePost(id, 30, oldName, { locationKey: key }))
    const cloud = loadCloud(records)
    const requests = []
    const childRequests = []
    const deletion = deferred()
    const refreshed = deferred()
    let refreshReads = 0
    let changed = false
    const rootChannel = new EventEmitter()
    const connect = (request, channel) => {
      for (const [event, listener] of Object.entries(request.events ?? {})) channel.on(event, listener)
      request.success?.({ eventChannel: channel })
      request.complete?.()
      return Object.fromEntries(new URL(request.url, 'https://local.test').searchParams)
    }
    const f = mount({
      invokeCloud: cloud.invoke, openerChannel: rootChannel,
      navigateTo: request => (request.url.includes('fromPlace=1') ? childRequests : requests).push(request),
      deleteMoment: () => deletion.promise,
      timelineStore: {
        getOnThisDayMoments: async () => [],
        getMomentsBriefStats: async () => ({ total: records.length }),
        listMomentCollections: async () => ({ tags: [], places: [
          { name: oldName, count: 3, ...(!legacy && { key }) },
          { name: newName, count: 1 },
        ] }),
        async listMomentsPage(filters) {
          if (changed && (filters.locationKey || filters.locationName === oldName)) {
            refreshReads++
            await refreshed.promise
          }
          const items = records.filter(record => !filters.locationName || record.location.name === filters.locationName)
            .map(record => ({ ...record, id: record._id }))
          return { items, total: items.length, hasMore: false, nextCursor: null }
        },
      },
    })
    const timeline = f.mountTimeline()
    f.launch().resolve({ ...ready, couple: { id: 'space', startDate: '2024-01-01' } })
    await timeline.onShow()
    async function openCollection(name) {
      tap(timeline, renderTimeline(timeline.data), 'onSwitchView', 'mode', 'collections')
      await flush()
      tap(timeline, renderTimeline(timeline.data), 'onPickCollectionSection', 'collection-section', 'places')
      tap(timeline, renderTimeline(timeline.data), 'onTapCollectionPlace', 'name', name)
      await flush()
    }
    await openCollection(oldName)
    const binding = id => findTap(renderTimeline(timeline.data), 'onTapScene', 'id', id)
    const stale = binding('y')
    assert.ok(stale)
    tap(timeline, renderTimeline(timeline.data), 'onTapScene', 'id', selected)
    const route = connect(requests[0], rootChannel)
    assert.deepEqual(JSON.parse(route.filters), legacy ? { locationName: oldName } : { locationKey: key })
    timeline.onHide()
    const rename = () => {
      records[1].location.name = newName
      changed = true
    }
    if (action === '同站改名' && !nested) rename()
    await f.page.onLoad(route)
    let showing
    let panelRetainsMember = true
    if (action === '删除确认晚到') {
      tap(f.page, renderDetail(f.page.data), 'onTapDelete', 'moment-id', 'y')
      const writing = f.modals.shift().success({ confirm: true })
      f.page.onHide()
      await f.navigateBack()
      f.page.onUnload()
      await timeline.onShow()
      assert.ok(binding('y'), '删除仍在处理时保留原行')
      records.splice(1, 1)
      changed = true
      deletion.resolve()
      await writing
    } else {
      if (nested) {
        await tap(f.page, renderDetail(f.page.data), 'onTogglePlaceMemories')
        tap(f.page, renderDetail(f.page.data), 'onTapPlaceMemory', 'id', 'y')
        f.page.onHide()
        rename()
        const channel = new EventEmitter()
        const child = await openPlaceFixture(cloud.invoke, 'y', { route: connect(childRequests[0], channel), openerChannel: channel })
        assert.equal(child.page.data.item.location, newName)
        assert.equal(child.page.data.item.locationKey, key)
        child.page.onUnload()
        await f.page.onShow()
        panelRetainsMember = Boolean(findTap(openDetailMore(f.page, renderDetail), 'onTapPlaceMemory', 'id', 'y'))
      } else {
        assert.equal(f.page.data.item.location, newName)
        assert.equal(f.page.data.item.locationKey, key)
      }
      f.page.onUnload()
      showing = timeline.onShow()
    }
    await flush()
    const blocked = !binding('y')
    const deletionStatus = JSON.stringify(renderTimeline(timeline.data)).includes('这条回忆已删除，正在刷新列表')
    assert.ok(binding('x'), '未变更的同站回忆仍可用')
    tap(timeline, stale, 'onTapScene', 'id', 'y')
    assert.equal(requests.length, 1, '离开合辑前的点击已过期')
    if (!blocked) tap(timeline, renderTimeline(timeline.data), 'onTapScene', 'id', 'y')
    const extraNavigations = requests.length - 1
    const readsWhilePending = refreshReads
    refreshed.resolve()
    await showing
    await flush()
    assert.deepEqual({ blocked, extraNavigations, readsWhilePending, panelRetainsMember, remaining: Boolean(binding('y')) }, {
      blocked: legacy, extraNavigations: legacy ? 0 : 1, readsWhilePending: legacy ? 1 : 0,
      panelRetainsMember: true, remaining: !legacy,
    })
    assert.equal(deletionStatus, action === '删除确认晚到')
    if (legacy && action === '同站改名') {
      await openCollection(newName)
      assert.ok(binding('y'))
      assert.equal(binding('x'), undefined)
    }
    timeline.onUnload()
  })
}

test('#268 筛选分页返回只移除已确认删除的回忆', async t => {
  const renderTimeline = renderCompiledPage('moments')
  const renderDetail = renderCompiledPage('moment-detail')
  for (const outcome of ['committed', 'rejected', 'undelivered', 'read-unavailable', 'cancelled']) {
    await t.test(outcome, async () => {
      const records = Array.from({ length: 24 }, (_, index) => ({ ...moment(`travel-${index}`), tag: 'travel' }))
      const target = records[21].id
      const initialIds = records.map(record => record.id)
      const queries = []
      let outcomeNow = outcome
      let writes = 0
      let returning
      const f = mount({
        timelineTags: [{ key: 'travel', label: '旅行' }],
        cloudTimer: callback => setTimeout(callback, 1),
        invokeCloud(action, { momentId }) {
          assert.equal(momentId, target)
          if (action === 'getMoment') {
            if (outcomeNow === 'read-unavailable' && writes) return new Promise(() => {})
            return { ok: true, data: records.find(record => record.id === target) ?? null }
          }
          assert.equal(action, 'deleteMoment')
          writes++
          if (outcomeNow === 'rejected') return { ok: false, error: '暂时无法删除' }
          if (outcomeNow === 'committed' || outcomeNow === 'success') {
            const index = records.findIndex(record => record.id === target)
            if (index !== -1) records.splice(index, 1)
          }
          if (outcomeNow === 'success') return { ok: true, data: { ok: true } }
          return new Promise(() => {})
        },
        timelineStore: {
          getOnThisDayMoments: async () => [],
          getMomentsBriefStats: async () => ({ total: records.length }),
          async listMomentsPage({ tag, skip, limit, cursor }) {
            queries.push({ tag, skip, cursor })
            const items = records.filter(record => !tag || record.tag === tag)
            const end = skip + limit
            return { items: items.slice(skip, end), total: items.length,
              hasMore: end < items.length, nextCursor: end < items.length ? { id: items[end - 1].id } : null }
          },
        },
      })
      const timeline = f.mountTimeline()
      f.launch().resolve({ ...ready, couple: { ...ready.couple, startDate: '2024-01-01' } })
      await timeline.onShow()
      applyTravelFilter(timeline, renderTimeline)
      await flush()
      await timeline.onReachBottom()
      assert.equal(queries.at(-1).tag, 'travel')
      assert.equal(queries.at(-1).skip, 20)
      assert.equal(queries.at(-1).cursor.id, records[19].id)
      const rowIds = () => Array.from(timeline.data.rows, row => row.key)
      assert.deepEqual(rowIds(), initialIds)
      tap(timeline, renderTimeline(timeline.data), 'onTapScene', 'id', target)
      timeline.onHide()
      f.onBack(() => {
        f.page.onUnload()
        returning = timeline.onShow()
      })
      await f.page.onLoad(Object.fromEntries(new URL(f.edits[0], 'https://local.test').searchParams))
      assert.equal(f.page.data.canEdit, true)
      const confirm = async (confirmed = true) => {
        tap(f.page, renderDetail(f.page.data), 'onTapDelete', 'moment-id', target)
        const modal = f.modals.shift()
        assert.equal(modal.confirmText, '删除')
        assert.equal(modal.cancelText, '保留')
        const pending = modal.success({ confirm: confirmed })
        assert.deepEqual(rowIds(), initialIds, 'no optimistic removal while awaiting a result')
        await pending
      }
      await confirm(outcome !== 'cancelled')
      assert.equal(writes, outcome === 'cancelled' ? 0 : outcome === 'rejected' ? 1 : 2)
      if (outcome !== 'committed') {
        assert.equal(f.peekListStale(), false)
        assert.deepEqual(f.exits, [])
        assert.equal(f.page.data.item.id, target)
        assert.equal(f.toasts.at(-1), {
          rejected: '暂时无法删除', undelivered: '回忆仍在，可重试',
          'read-unavailable': '未能确认删除结果', cancelled: undefined,
        }[outcome])
        if (outcome === 'cancelled' || outcome === 'rejected' || outcome === 'read-unavailable') {
          await f.navigateBack()
          await returning
          assert.deepEqual(rowIds(), initialIds)
          return
        }
        outcomeNow = 'success'
        await confirm()
        assert.equal(writes, 3)
      } else {
        assert.equal(f.toasts.at(-1), '已删除')
      }
      assert.deepEqual(f.exits, ['back'])
      await returning
      assert.equal(timeline.data.filterTag, 'travel')
      assert.deepEqual(rowIds(), initialIds.filter(id => id !== target))
      assert.equal(f.staleMarks(), 1)
    })
  }
})

test('#60 删除恢复：两次写超时和回读失败后，重进读到缺失才同步列表', async () => {
  const render = renderCompiledPage('moment-detail')
  const renderTimeline = renderCompiledPage('moments')
  const channel = new EventEmitter()
  const deleted = []
  channel.on('momentDeleted', id => deleted.push(id))
  let phase = 'open'
  const records = [moment(route.id), moment('another-moment')]
  const f = mount({
    openerChannel: channel, cloudTimer: callback => setTimeout(callback, 1),
    invokeCloud(action, { momentId }) {
      assert.equal(momentId, route.id)
      if (action === 'deleteMoment' || phase === 'timeout') return new Promise(() => {})
      assert.equal(action, 'getMoment')
      return { ok: true, data: phase === 'missing' ? null : moment(momentId) }
    },
    timelineStore: {
      getOnThisDayMoments: async () => [],
      getMomentsBriefStats: async () => ({ total: records.length }),
      listMomentsPage: async () => ({ items: records.slice(), total: records.length, hasMore: false, nextCursor: null }),
    },
  })
  const timeline = f.mountTimeline()
  f.launch().resolve({ ...ready, couple: { ...ready.couple, startDate: '2024-01-01' } })
  await timeline.onShow()
  function openDetail(page) {
    tap(timeline, renderTimeline(timeline.data), 'onTapScene', 'id', route.id)
    timeline.onHide()
    return page.onLoad(Object.fromEntries(new URL(f.edits.at(-1), 'https://local.test').searchParams))
  }
  async function returnToTimeline(page) {
    page.onHide()
    page.onUnload()
    await f.navigateBack()
    await timeline.onShow()
  }
  const rowIds = () => Array.from(timeline.data.rows, row => row.key)
  await openDetail(f.page)
  tap(f.page, render(f.page.data), 'onTapDelete', 'moment-id', route.id)
  phase = 'timeout'
  await f.modals.shift().success({ confirm: true })
  assert.equal(f.cloudCalls.filter(call => call.action === 'deleteMoment').length, 2)
  assert.equal(f.cloudCalls.filter(call => call.action === 'getMoment').length, 3)
  assert.equal(f.toasts.at(-1), '未能确认删除结果')
  assert.equal(f.page.data.found, true)
  assert.equal(f.staleMarks(), 0)
  assert.deepEqual(deleted, [])
  await returnToTimeline(f.page)
  assert.deepEqual(rowIds(), [route.id, 'another-moment'])
  phase = 'missing'
  records.shift()
  const reopened = f.mountDetail(new EventEmitter())
  await openDetail(reopened)
  await reopened.onShow()
  assert.match(JSON.stringify(render(reopened.data)), /找不到这条了/)
  assert.deepEqual(f.exits, ['back'])
  assert.deepEqual({ marks: f.staleMarks(), deleted }, { marks: 1, deleted: [route.id] })
  await returnToTimeline(reopened)
  assert.deepEqual(rowIds(), ['another-moment'])
  assert.deepEqual(f.exits, ['back', 'back'])
})

test('#60 删除恢复：重进仍有回忆，可从编译入口只回读确认', async () => {
  const render = renderCompiledPage('moment-detail')
  let phase = 'present'
  const f = mount({
    deleteMoment: async () => { throw new Error('写入超时') },
    getMoment: async id => {
      if (phase === 'offline') throw new Error('回读超时')
      if (phase === 'no-data') return undefined
      return phase === 'missing' ? null : moment(id)
    },
  })
  f.launch().resolve(ready)
  await f.page.onLoad(route)
  tap(f.page, render(f.page.data), 'onTapDelete', 'moment-id', route.id)
  await f.modals.shift().success({ confirm: true })
  assert.equal(f.toasts.at(-1), '回忆仍在，可重试')
  f.page.onHide()
  f.page.onUnload()
  await f.navigateBack()
  const reopened = f.mountDetail()
  await reopened.onLoad(route)
  const rendered = () => render(reopened.data)
  const check = () => tap(reopened, rendered(), 'onCheckMomentDeletion')
  assert.equal(reopened.data.item.id, route.id)
  phase = 'offline'
  await check()
  assert.match(JSON.stringify(rendered()), /未能确认删除结果/)
  assert.match(JSON.stringify(rendered()), /正文 test-moment/)
  phase = 'no-data'
  await check()
  assert.equal(reopened.data.found, true)
  assert.equal(f.staleMarks(), 0)
  phase = 'present'
  await check()
  assert.equal(reopened.data.item.id, route.id)
  assert.equal(f.staleMarks(), 0)
  phase = 'missing'
  await check()
  assert.match(JSON.stringify(rendered()), /找不到这条了/)
  assert.deepEqual(f.deletes, [route.id])
  assert.equal(f.staleMarks(), 1)
  assert.deepEqual(f.exits, ['back'])
})

test('#60 删除恢复：迟到成功更新重进的同条详情，过期快照不复活它', async () => {
  const render = renderCompiledPage('moment-detail')
  const write = deferred()
  const staleRead = deferred()
  const channel = new EventEmitter()
  const deleted = []
  channel.on('momentDeleted', id => deleted.push(id))
  let hold = false
  const f = mount({ openerChannel: channel, deleteMoment: () => write.promise,
    getMoment: id => hold ? staleRead.promise : Promise.resolve(moment(id)),
  })
  f.launch().resolve(ready)
  await f.page.onLoad(route)
  tap(f.page, render(f.page.data), 'onTapDelete', 'moment-id', route.id)
  const writing = f.modals.shift().success({ confirm: true })
  f.page.onHide()
  f.page.onUnload()
  await f.navigateBack()
  const reopened = f.mountDetail(new EventEmitter())
  await reopened.onLoad(route)
  const pendingView = render(reopened.data)
  const pendingLabel = JSON.stringify(pendingView).includes('正在确认删除结果')
  const pendingDelete = !!findTap(pendingView, 'onTapDelete', 'moment-id', route.id)
  reopened.onHide()
  hold = true
  const showing = reopened.onShow()
  write.resolve()
  await writing
  staleRead.resolve(moment(route.id))
  await showing
  assert.deepEqual({ pendingLabel, pendingDelete, found: reopened.data.found, exits: f.exits, deleted, marks: f.staleMarks() },
    { pendingLabel: true, pendingDelete: false, found: false, exits: ['back'], deleted: [route.id], marks: 1 })
  assert.match(JSON.stringify(render(reopened.data)), /找不到这条了/)
})

test('#60 删除恢复：等待邻条时旧回执不抢占导航', async () => {
  const render = renderCompiledPage('moment-detail')
  const write = deferred()
  const next = deferred()
  const f = mount({ deleteMoment: () => write.promise,
    getMoment: id => id === neighbors.nextId ? next.promise : Promise.resolve(moment(id)),
  })
  f.launch().resolve(ready)
  await f.page.onLoad({ id: route.id })
  tap(f.page, render(f.page.data), 'onTapDelete', 'moment-id', route.id)
  const writing = f.modals.shift().success({ confirm: true })
  const paging = tap(f.page, render(f.page.data), 'onTapNext')
  write.resolve()
  await writing
  next.resolve(moment(neighbors.nextId))
  await paging
  assert.deepEqual({ exits: f.exits, id: f.page.data.item?.id, marks: f.staleMarks() },
    { exits: [], id: neighbors.nextId, marks: 1 })
})

test('#60 最终收口：两次真实客户端写超时后观察到底层迟到成功', async t => {
  const render = renderCompiledPage('moment-detail')
  for (const outcome of ['late-success', 'retry-success', 'read-confirmed', 'expired-session']) {
    await t.test(outcome, async () => {
      const attempts = [deferred(), deferred()]
      const timers = []
      const origin = new EventEmitter()
      const retryOrigin = new EventEmitter()
      const events = []
      origin.on('momentDeleted', id => events.push(['origin', id]))
      retryOrigin.on('momentDeleted', id => events.push(['retry', id]))
      let deleted = false
      let writes = 0
      const f = mount({
        openerChannel: origin,
        cloudTimer(callback, ms) { timers.push(ms); return setTimeout(callback, 1) },
        invokeCloud(action, { momentId }) {
          if (action === 'getMoment') return { ok: true, data: deleted ? null : moment(momentId) }
          assert.equal(action, 'deleteMoment')
          const attempt = attempts[writes++]
          if (attempt) return attempt.promise
          if (writes === 3) return { ok: false, error: '暂时无法删除' }
          deleted = true
          return { ok: true, data: { ok: true } }
        },
      })
      f.launch().resolve(ready)
      await f.page.onLoad(route)
      const remove = page => {
        tap(page, render(page.data), 'onTapDelete', 'moment-id', route.id)
        return f.modals.shift().success({ confirm: true })
      }
      await remove(f.page)
      assert.deepEqual(timers.filter(ms => ms === 20000), [20000, 20000])
      assert.deepEqual(f.cloudCalls.map(({ action }) => action), ['getMoment', 'deleteMoment', 'deleteMoment', 'getMoment'])
      assert.equal(f.page.data.momentDeletionStatus, 'unconfirmed')
      assert.deepEqual(events, [])
      f.page.onHide()
      f.page.onUnload()
      await f.navigateBack()
      async function switchSession(session) {
        const refreshing = f.session.syncSession(true)
        f.takeBootstrap().resolve(session)
        await refreshing
      }
      if (outcome === 'expired-session') {
        await switchSession({ ...ready, openid: 'another-account' })
        await switchSession(ready)
      }
      const reopened = f.mountDetail(retryOrigin)
      await reopened.onLoad(route)
      let expected = [['origin', route.id]]
      if (outcome === 'retry-success') {
        await remove(reopened)
        assert.equal(reopened.data.momentDeletionStatus, 'unconfirmed', 'earlier writes remain genuinely uncertain')
        await remove(reopened)
        expected.push(['retry', route.id])
        assert.deepEqual(events, expected)
      } else if (outcome === 'read-confirmed') {
        deleted = true
        await tap(reopened, render(reopened.data), 'onCheckMomentDeletion')
        assert.deepEqual(events, expected)
      } else if (outcome === 'expired-session') {
        assert.equal(reopened.data.momentDeletionStatus, '')
        expected = []
      }
      deleted = true
      attempts[0].resolve({ ok: true, data: { ok: true } })
      await flush()
      assert.deepEqual(events, expected)
      attempts[1].resolve({ ok: true, data: { ok: true } })
      await flush()
      assert.deepEqual(events, expected, 'duplicate response does not re-emit')
      assert.equal(f.staleMarks(), expected.length ? 1 : 0)
      assert.equal(reopened.data.found, !expected.length)
      assert.deepEqual(f.exits, outcome === 'retry-success' ? ['back', 'back'] : ['back'])
    })
  }
})

test('#60 最终收口：先请求下一条再删旧条，确认成功后仍继续翻页', async () => {
  const render = renderCompiledPage('moment-detail')
  const next = deferred()
  const f = mount({
    invokeCloud(action, { momentId }) {
      if (action === 'deleteMoment') return { ok: true, data: { ok: true } }
      assert.equal(action, 'getMoment')
      return momentId === neighbors.nextId ? next.promise : { ok: true, data: moment(momentId) }
    },
  })
  f.launch().resolve(ready)
  await f.page.onLoad({ id: route.id })
  const paging = tap(f.page, openDetailMore(f.page, render), 'onTapNext')
  await flush()
  assert.equal(f.page.data.neighborNavigationStatus, 'loading')
  tap(f.page, render(f.page.data), 'onTapDelete', 'moment-id', route.id)
  await f.modals.shift().success({ confirm: true })
  const exitsWhilePaging = f.exits.slice()
  next.resolve({ ok: true, data: moment(neighbors.nextId) })
  await paging
  assert.deepEqual({ exitsWhilePaging, exits: f.exits, id: f.page.data.item?.id, marks: f.staleMarks() },
    { exitsWhilePaging: [], exits: [], id: neighbors.nextId, marks: 1 })
})

test('#60 最终收口：明确拒绝且回读仍存在时清除本次未确认状态', async t => {
  const render = renderCompiledPage('moment-detail')
  for (const outcome of ['直接拒绝', '先超时再拒绝', '拒绝后回读暂不可用']) {
    await t.test(outcome, async () => {
      const firstAttemptTimesOut = outcome === '先超时再拒绝'
      const readUnavailable = outcome === '拒绝后回读暂不可用'
      let writes = 0
      let allowRead = !readUnavailable
      const f = mount({
        cloudTimer: callback => setTimeout(callback, 1),
        invokeCloud(action, { momentId }) {
          if (action === 'getMoment') {
            if (writes && !allowRead) return { ok: false, error: '回读不可用' }
            return { ok: true, data: moment(momentId) }
          }
          assert.equal(action, 'deleteMoment')
          if (++writes === 1 && firstAttemptTimesOut) return new Promise(() => {})
          return { ok: false, error: '暂时无法删除' }
        },
      })
      f.launch().resolve(ready)
      await f.page.onLoad(route)
      tap(f.page, render(f.page.data), 'onTapDelete', 'moment-id', route.id)
      await f.modals.shift().success({ confirm: true })
      const showCheck = firstAttemptTimesOut || readUnavailable
      assert.equal(f.page.data.momentDeletionStatus, showCheck ? 'unconfirmed' : '')
      assert.equal(Boolean(findTap(render(f.page.data), 'onCheckMomentDeletion')), showCheck)
      assert.equal(f.toasts.at(-1), readUnavailable ? '未能确认删除结果' : '暂时无法删除')
      if (readUnavailable) {
        f.page.onHide()
        f.page.onUnload()
        allowRead = true
        const reopened = f.mountDetail()
        await reopened.onLoad(route)
        assert.equal(reopened.data.momentDeletionStatus, '')
        assert.equal(findTap(render(reopened.data), 'onTapDelete'), undefined)
        assert.ok(findTap(openDetailMore(reopened, render), 'onTapDelete', 'moment-id', route.id))
      }
      assert.equal(writes, firstAttemptTimesOut ? 2 : 1)
      assert.equal(f.staleMarks(), 0)
    })
  }
})

test('#60 删除恢复：编译删除入口连点只弹一次，取消后可重新确认', async () => {
  const render = renderCompiledPage('moment-detail')
  const f = mount()
  f.launch().resolve(ready)
  await f.page.onLoad(route)
  const remove = () => tap(f.page, render(f.page.data), 'onTapDelete', 'moment-id', route.id)
  remove()
  remove()
  assert.equal(f.modals.length, 1)
  await f.modals.shift().success({ confirm: false })
  remove()
  assert.equal(f.modals.length, 1)
  assert.deepEqual(f.deletes, [])
})

for (const receipt of ['仅 complete', 'fail 后 complete', '同步抛错']) {
  test(`第165轮 删除确认打开失败后可重试 · ${receipt}`, async t => {
    const render = renderCompiledPage('moment-detail')
    const failure = { errMsg: 'showModal:fail unavailable' }
    let attempts = 0
    const f = mount({ showModal: () => {
      if (++attempts === 1 && receipt === '同步抛错') throw new Error(failure.errMsg)
    } })
    f.launch().resolve(ready)
    await f.page.onLoad({ id: route.id })
    const remove = () => tap(f.page, render(f.page.data), 'onTapDelete', 'moment-id', route.id)
    let thrown = false
    try { remove() } catch { thrown = true }
    const first = f.modals[0]
    if (receipt === 'fail 后 complete') first.fail(failure)
    if (receipt !== '同步抛错') first.complete?.(failure)
    remove()
    const afterRetry = f.modals.length
    first.fail(failure)
    first.complete?.(failure)
    await first.success({ errMsg: 'showModal:ok', confirm: true })
    if (f.deletes.length === 0) remove()
    t.diagnostic(JSON.stringify({ thrown, afterRetry, attempts, toasts: f.toasts, deletes: f.deletes }))
    assert.deepEqual({ thrown, afterRetry, attempts, toasts: f.toasts, deletes: f.deletes }, {
      thrown: false, afterRetry: 2, attempts: 2, toasts: ['未能打开删除确认，请重试'], deletes: [],
    })
  })
}

test('第165轮 删除取消和翻条后的迟到回执只允许当前确认删除一次', async () => {
  const render = renderCompiledPage('moment-detail')
  const write = deferred()
  const f = mount({ deleteMoment: () => write.promise })
  f.launch().resolve(ready)
  await f.page.onLoad({ id: route.id })
  const remove = () => tap(f.page, render(f.page.data), 'onTapDelete', 'moment-id', f.page.data.item.id)
  const cancelled = { errMsg: 'showModal:ok', confirm: false, cancel: true }
  const confirmed = { errMsg: 'showModal:ok', confirm: true, cancel: false }
  const failure = { errMsg: 'showModal:fail late' }
  remove()
  const first = f.modals[0]
  await first.success(cancelled)
  remove()
  first.complete?.(cancelled)
  const staleAfterCancel = first.success(confirmed)
  remove()
  assert.equal(f.modals.length, 2)
  assert.deepEqual(f.deletes, [])
  await staleAfterCancel

  await tap(f.page, render(f.page.data), 'onTapNext')
  assert.equal(f.page.data.item.id, neighbors.nextId)
  remove()
  const second = f.modals[1]
  second.complete?.(failure)
  second.fail(failure)
  const staleAfterTurn = second.success(confirmed)
  remove()
  assert.equal(f.modals.length, 3)
  assert.deepEqual(f.deletes, [])
  await staleAfterTurn
  const current = f.modals[2]
  const deleting = current.success(confirmed)
  current.complete?.(confirmed)
  current.fail(failure)
  const duplicate = current.success(confirmed)
  assert.deepEqual(f.deletes, [neighbors.nextId])
  write.resolve()
  await Promise.all([deleting, duplicate])
  assert.deepEqual({ exits: f.exits, staleMarks: f.staleMarks(), toasts: f.toasts },
    { exits: ['back'], staleMarks: 1, toasts: ['已删除'] })
})

test('第376轮 翻到相邻回忆再返回后拒绝旧的删除控件', async t => {
  const render = renderCompiledPage('moment-detail')
  const f = mount({ getNeighbors: async id => id === route.id ? neighbors :
    { prevId: route.id, nextId: null, index: 2, total: 2 } })
  f.launch().resolve(ready)
  await f.page.onLoad(route)
  const oldRemove = findTap(openDetailMore(f.page, render), 'onTapDelete', 'moment-id', route.id)
  assert.ok(oldRemove)
  await tap(f.page, render(f.page.data), 'onTapNext')
  assert.equal(f.page.data.item.id, neighbors.nextId)
  dispatchCompiled(f.page, oldRemove, 'bindtap')
  assert.equal(f.modals.length, 0)
  await tap(f.page, render(f.page.data), 'onTapPrev')
  assert.equal(f.page.data.item.id, route.id)
  dispatchCompiled(f.page, oldRemove, 'bindtap')
  const staleModals = f.modals.length
  if (staleModals) await f.modals.shift().success({ confirm: false })
  tap(f.page, render(f.page.data), 'onTapDelete', 'moment-id', route.id)
  const currentModals = f.modals.length
  await f.modals.at(-1)?.success({ confirm: false })
  t.diagnostic(JSON.stringify({ staleModals, currentModals, writes: f.deletes.length }))
  assert.deepEqual({ staleModals, currentModals, writes: f.deletes.length }, { staleModals: 0, currentModals: 1, writes: 0 })
})

test('第165轮 删除确认只收到成功 complete 时安全解锁', async () => {
  const render = renderCompiledPage('moment-detail')
  const f = mount()
  f.launch().resolve(ready)
  await f.page.onLoad({ id: route.id })
  const remove = () => tap(f.page, render(f.page.data), 'onTapDelete', 'moment-id', route.id)
  remove()
  const first = f.modals[0]
  first.complete?.({ errMsg: 'showModal:ok' })
  remove()
  await first.success({ errMsg: 'showModal:ok', confirm: true })
  assert.deepEqual({ modals: f.modals.length, deletes: f.deletes, toasts: f.toasts },
    { modals: 2, deletes: [], toasts: [] })
})

test('#60 删除恢复：旧空间的迟到成功与新空间同 ID 详情隔离', async () => {
  const render = renderCompiledPage('moment-detail')
  const write = deferred()
  const channel = new EventEmitter()
  const deleted = []
  channel.on('momentDeleted', id => deleted.push(id))
  const f = mount({ openerChannel: channel, deleteMoment: () => write.promise,
    getMoment: async id => ({ ...moment(id), content: f.session.requireSession().coupleId }),
  })
  f.launch().resolve(ready)
  await f.page.onLoad(route)
  tap(f.page, render(f.page.data), 'onTapDelete', 'moment-id', route.id)
  const writing = f.modals.shift().success({ confirm: true })
  f.page.onHide()
  f.page.onUnload()
  await f.navigateBack()
  const syncing = f.session.syncSession(true)
  f.takeBootstrap().resolve({ ...ready, couple: { id: 'another-space' } })
  await syncing
  const reopened = f.mountDetail(new EventEmitter())
  await reopened.onLoad(route)
  write.resolve()
  await writing
  const view = render(reopened.data)
  assert.match(JSON.stringify(view), /another-space/)
  assert.equal(findTap(view, 'onTapDelete'), undefined)
  assert.ok(findTap(openDetailMore(reopened, render), 'onTapDelete', 'moment-id', route.id))
  assert.deepEqual({ exits: f.exits, deleted, marks: f.staleMarks() }, { exits: ['back'], deleted: [], marks: 0 })
})

test('回忆删除确认跨 onHide 作废，已经发出的删除晚到仍失效列表', async () => {
  const pending = deferred()
  const f = mount({ deleteMoment: () => pending.promise })
  const boot = f.launch()
  const opening = f.page.onLoad(route)
  boot.resolve(ready)
  await opening
  const tap = () => f.page.onTapDelete({ currentTarget: { dataset: { momentId: route.id, momentRevision: f.page.data.neighborMomentRevision } } })
  tap()
  const old = f.modals.shift()
  f.page.onHide()
  await old.success({ confirm: true })
  assert.deepEqual(f.deletes, [])
  await f.page.onShow()
  await old.success({ confirm: true })
  assert.deepEqual(f.deletes, [])
  tap()
  const result = f.modals.shift().success({ confirm: true })
  f.page.onHide()
  pending.resolve()
  await result
  assert.deepEqual(f.deletes, [route.id])
  assert.equal(f.staleMarks(), 1)
  assert.deepEqual(f.exits, [])
})

test('回忆删除回执丢失且已隐藏，回读确认后通知列表并在返回时显示删除结果', async () => {
  const pending = deferred()
  let deleted = false
  const channel = new EventEmitter()
  const events = []
  channel.on('momentDeleted', id => events.push(id))
  const f = mount({ openerChannel: channel, deleteMoment: () => pending.promise,
    getMoment: async id => deleted ? null : { ...moment(id), locationKey: '30,121' },
  })
  const boot = f.launch()
  const opening = f.page.onLoad(route)
  boot.resolve(ready)
  await opening
  f.page.onTapDelete({ currentTarget: { dataset: { momentId: route.id, momentRevision: f.page.data.neighborMomentRevision } } })
  const writing = f.modals.shift().success({ confirm: true })
  f.page.onHide()
  deleted = true
  pending.reject(new Error('回复丢失'))
  await writing
  assert.deepEqual(events, [route.id])
  assert.equal(f.staleMarks(), 1)
  assert.deepEqual(f.exits, [])
  await f.page.onShow()
  assert.equal(f.page.data.found, false)
})

test('#60 离页后的删除成功只标记列表失效，失败不显示提示', async () => {
  for (const success of [true, false]) {
    const pending = deferred()
    const f = mount({ deleteMoment: () => pending.promise })
    const boot = f.launch()
    const opening = f.page.onLoad(route)
    boot.resolve(ready)
    await opening
    f.page.onTapDelete({ currentTarget: { dataset: { momentId: route.id, momentRevision: f.page.data.neighborMomentRevision } } })
    const deleting = f.modals.shift().success({ confirm: true })
    assert.deepEqual(f.deletes, [route.id])
    f.page.onUnload()
    if (success) pending.resolve()
    else pending.reject(new Error('delete failed'))
    await deleting
    assert.equal(f.staleMarks(), success ? 1 : 0)
    assert.deepEqual(f.exits, [])
    assert.deepEqual(f.toasts, [])
  }
})

test('月回顾跨月编辑返回期间撤下旧邻条，失败可重试且保留原文', async t => {
  const readTemplate = name => fs.readFileSync(path.join(__dirname, `../miniprogram/pages/${name}/${name}.wxml`), 'utf8')
  const binding = (markup, pattern) => {
    const match = markup.match(pattern)
    assert.ok(match, `Missing WXML binding ${pattern}`)
    return match[1]
  }
  const composeTemplate = readTemplate('compose')
  const edit = binding(template, /data-moment-id="{{item.id}}" bindtap="(onTapEdit)"/)
  const datePicker = composeTemplate.match(/<picker\b(?=[^>]*\bmode="date")[^>]*>/)
  assert.ok(datePicker, 'Missing compose date picker')
  const pickDate = binding(datePicker[0], /\bbindchange="(\w+)"/)
  const renderCompose = renderCompiledPage('compose')
  const returnToDetail = binding(composeTemplate, /bindtap="(onReturnAfterSave)"/)
  const retry = binding(template, /wx:if="{{interactionError}}"[^>]*bindtap="(\w+)"/)
  const navVisible = binding(template, /class="nav-bar detail-pagination" wx:if="{{(navIndex[^}]+)}}"/)
  const outsideVisible = binding(template, /wx:if="{{([^}]+)}}" class="nav-bar"/)
  const visible = expression => vm.runInNewContext(expression, f.page.data)
  const id = 'move-me'
  const from = '2024-03-20'
  const to = '2024-02-03'
  const renderDetail = renderCompiledPage('moment-detail')
  const records = new Map([
    [id, { ...moment(id), momentDate: from, createdAt: Date.parse('2024-03-20T04:30:00Z') }],
    ['stays', { ...moment('stays'), momentDate: '2024-03-10' }],
  ])
  const inMonth = ({ year, month }) => [...records.values()].filter(record => !year ||
    record.momentDate.startsWith(`${year}-${String(month).padStart(2, '0')}`))
  const slowDetail = deferred()
  const failedNeighbors = deferred()
  let neighborAttempts = 0
  const getMoment = async key => records.get(key)
  const f = mount({
    getMoment: key => records.get(key).momentDate === to ? slowDetail.promise : getMoment(key),
    getNeighbors: async (key, filters) => {
      const index = inMonth(filters).findIndex(record => record.id === key) + 1
      if (!index && ++neighborAttempts === 1) return failedNeighbors.promise
      return index ? { ...neighbors, nextId: 'stays' } : { index: 0, total: 1, prevId: null, nextId: null }
    },
    timelineStore: {
      getOldestRecapYear: async () => 2024,
      getOnThisDayMoments: async () => [],
      getMomentsBriefStats: async () => ({ total: records.size }),
      getMomentsStats: async (year, month) => ({ total: inMonth({ year, month }).length, countA: 0 }),
      listMomentsPage: async filters => {
        const items = inMonth(filters)
        return { items, total: items.length, hasMore: false, nextCursor: null }
      },
    },
  })
  const recap = f.mountTimeline()
  f.launch().resolve({ ...ready, couple: { ...ready.couple, startDate: '2024-01-01' } })
  recap.setData({ viewMode: 'recap', recapYear: 2024, recapMonth: 3 })
  await recap.onShow()
  assert.deepEqual(Array.from(recap.data.recapMemories, card => card.id), [id, 'stays'])
  assert.equal(f.peekListStale(), false)
  const routeOf = url => Object.fromEntries(new URL(url, 'https://local.test').searchParams)
  tap(recap, renderCompiledPage('moments')(recap.data), 'onTapScene', 'id', id)
  recap.onHide()
  await f.page.onLoad(routeOf(f.edits[0]))
  assert.equal(visible(navVisible), true)
  assert.equal(f.page.data.nextId, 'stays')
  assert.deepEqual(detailHeaderDates(renderDetail(f.page.data)), ['2024年3月20日 · 12:30'])

  f.page[edit]({ currentTarget: { dataset: { momentId: id, momentRevision: f.page.data.neighborMomentRevision } } })
  f.page.onHide()
  let returning
  const writes = []
  const compose = f.mountCompose({
    getMoment,
    async updateMoment(key, patch) {
      writes.push([key, structuredClone(patch)])
      records.set(key, { ...records.get(key), ...patch })
    },
    navigateBack() { returning = f.page.onShow() },
  })
  await compose.onLoad(routeOf(f.edits[1]))
  compose[pickDate]({ detail: { value: to } })
  await tap(compose, renderCompose(compose.data), 'onSubmit')
  assert.equal(compose.data.saved, true)
  assert.deepEqual(writes, [[id, { momentDate: to }]])
  assert.equal(f.staleMarks(), 1)
  assert.equal(f.peekListStale(), true)
  await compose[returnToDetail]()
  assert.ok(returning)
  assert.equal(f.page.data.loading, true)
  assert.equal(f.page.data.item.id, id)
  assert.equal(visible(navVisible), false, 'WXML must hide the old month navigation while the detail read is pending')

  slowDetail.resolve(records.get(id))
  await flush()
  assert.equal(f.page.data.item.id, id)
  assert.equal(f.page.data.item.content, `正文 ${id}`)
  const editedHeader = detailHeaderDates(renderDetail(f.page.data))
  t.diagnostic(`编辑旧发生日后的页头 ${editedHeader.join(' / ')}`)
  assert.deepEqual(editedHeader, ['2024年2月3日 · 补记'])
  assert.deepEqual(detailHeaderDates(openDetailMore(f.page, renderDetail)), ['2024年2月3日 · 补记', '发布于 3月20日'])
  assert.equal(visible(navVisible), false)
  failedNeighbors.reject(new Error('网络超时'))
  await returning
  assert.ok(f.page.data.interactionError)
  await f.page[retry]()
  assert.equal(f.page.data.interactionError, '')
  assert.equal(visible(outsideVisible), true)
  assert.equal(f.page.data.navTotal, 0)
  assert.equal(f.page.data.nextId, '')
  assert.deepEqual(structuredClone(f.neighborReads), Array.from({ length: 3 }, () => [id, { year: 2024, month: 3 }]))
  assert.deepEqual(f.detailReads, [id, id])

  compose.onUnload()
  f.page.onUnload()
  await recap.onShow()
  assert.equal(f.peekListStale(), false)
  assert.deepEqual(Array.from(recap.data.recapMemories, card => card.id), ['stays'])
  await recap.loadRecap(false, { year: 2024, month: 2 })
  assert.deepEqual(Array.from(recap.data.recapMemories, card => card.id), [id])
})

test('#65 编辑改标签后隐藏 0/N，入口清空筛选并打开全部回忆', async () => {
  let tag = route.tag
  const f = mount({
    getMoment: async id => ({ ...moment(id), tag }),
    getNeighbors: async (_, filter) => filter === tag
      ? neighbors
      : { prevId: null, nextId: null, index: 0, total: 3 },
  })
  const boot = f.launch()
  const opening = f.page.onLoad(route)
  boot.resolve(ready)
  await opening
  assert.equal(f.page.data.navIndex, 1)
  assert.equal(f.page.data.navTotal, 2)
  assert.equal(f.page.data.outsideTag, false)

  f.page.onTapEdit({ currentTarget: { dataset: { momentId: route.id, momentRevision: f.page.data.neighborMomentRevision } } })
  assert.equal(f.edits.length, 1)
  f.page.onHide()
  tag = 'daily'
  await f.page.onShow()
  assert.deepEqual(f.neighborReads, [[route.id, route.tag], [route.id, route.tag]])
  assert.equal(f.page.data.navTotal, 0)
  assert.equal(f.page.data.nextId, '')
  assert.equal(f.page.data.outsideTag, true)
  assert.match(template, /navIndex > 0 && navTotal > 1/)
  const render = renderCompiledPage('moment-detail')
  tap(f.page, render(f.page.data), 'onTapAllMoments')
  assertAllMomentsContext(await f.takeMomentsContext())
  assert.deepEqual(f.exits, ['/pages/moments/moments'])
})

async function openCompiledOutsideTag(onSwitchTab) {
  const requests = []
  const f = mount({
    getMoment: async id => ({ ...moment(id), tag: 'daily' }),
    getNeighbors: async () => ({ prevId: null, nextId: null, index: 0, total: 3 }),
    switchTab(options) {
      requests.push(options)
      onSwitchTab?.(options, requests.length)
    },
  })
  const boot = f.launch()
  const opening = f.page.onLoad(route)
  boot.resolve(ready)
  await opening
  const render = renderCompiledPage('moment-detail')
  return { ...f, switches: requests, tapAll: () => tap(f.page, render(f.page.data), 'onTapAllMoments') }
}

const allMomentsFailure = '未能打开全部回忆，请重试'
function assertAllMomentsContext(context) {
  const { isCurrent, ...filters } = context
  assert.deepEqual(structuredClone(filters), { locationKey: '', label: '' })
  assert.equal(isCurrent(), true)
}

for (const exit of ['隐藏', '卸载', '换账号']) {
  test(`全部回忆切页在详情${exit}后的迟到失败不提示`, async () => {
    const f = await openCompiledOutsideTag()
    f.tapAll()
    const handoff = f.takeMomentsContext()
    assert.ok(handoff)
    if (exit === '隐藏') f.page.onHide()
    else if (exit === '卸载') f.page.onUnload()
    else {
      const switching = f.session.syncSession(true)
      f.takeBootstrap().resolve({ ...ready, openid: 'new-account' })
      await switching
    }
    f.switches[0].fail()
    assert.deepEqual({ context: await handoff, toasts: f.toasts }, { context: null, toasts: [] })
  })
}

test('详情隐藏后返回可在旧切页回调前重试，旧回调不影响新交接', async () => {
  const f = await openCompiledOutsideTag()
  f.tapAll()
  const previous = f.takeMomentsContext()
  assert.ok(previous)
  f.page.onHide()
  await f.page.onShow()
  f.tapAll()
  assert.equal(f.switches.length, 2, '返回后、旧回调前的原生切页次数')
  const next = f.takeMomentsContext()
  assert.ok(next)
  assert.equal(await previous, null)
  f.switches[0].success()
  f.switches[0].fail()
  assert.equal(f.takeMomentsContext(), null)
  f.switches[1].success()
  assertAllMomentsContext(await next)
  assert.deepEqual(f.toasts, [])
})

test('详情打开全部回忆同步抛错时给反馈并允许重试', async () => {
  const f = await openCompiledOutsideTag((_, count) => {
    if (count === 1) throw new Error('native switchTab unavailable')
  })
  let thrown
  try {
    f.tapAll()
  } catch (error) {
    thrown = error.message
  }
  f.tapAll()
  assert.deepEqual({ thrown, switches: f.switches.length, toasts: f.toasts }, {
    thrown: undefined, switches: 2, toasts: [allMomentsFailure],
  })
  f.switches[1].success()
  assertAllMomentsContext(await f.takeMomentsContext())
})

test('详情可见时连点只触发一次切页，原生失败给反馈并允许重试', async () => {
  const f = await openCompiledOutsideTag()
  f.tapAll()
  f.tapAll()
  assert.deepEqual(f.exits, ['/pages/moments/moments'])
  f.switches[0].fail()
  assert.deepEqual(f.toasts, [allMomentsFailure])
  f.tapAll()
  assert.equal(f.switches.length, 2)
  f.switches[1].success()
  assertAllMomentsContext(await f.takeMomentsContext())
})

for (const lifecycle of ['onHide', 'onUnload']) {
  test(`全部回忆目标先显示且来源先 ${lifecycle} 时仍收到空筛选`, async () => {
    const f = await openCompiledOutsideTag()
    f.tapAll()
    f.page[lifecycle]()
    const handoff = f.takeMomentsContext()
    assert.ok(handoff)
    let settled = false
    void handoff.then(() => { settled = true })
    await flush()
    assert.equal(settled, false)
    f.switches[0].success()
    assertAllMomentsContext(await handoff)
    assert.equal(f.takeMomentsContext(), null)
    assert.deepEqual(f.toasts, [])
  })
}

test('原生切页已成功且目标尚未取交接时，详情重新显示也保留空筛选', async () => {
  const f = await openCompiledOutsideTag()
  f.tapAll()
  f.page.onHide()
  f.switches[0].success()
  await f.page.onShow()
  assertAllMomentsContext(await f.takeMomentsContext())
})

test('第358轮 详情标签一次切页，回忆只查该标签，结果和回访入口打开正确原文', async t => {
  const renderDetail = renderCompiledPage('moment-detail')
  const renderList = renderCompiledPage('moments')
  const origin = placePost('tag-origin', 30, '合成地点', { tag: 'travel', content: '原回忆', momentDate: '2024-01-02' })
  const target = placePost('tag-target', 30, '合成地点', { tag: 'travel', content: '另一月份的同标签原文', momentDate: '2025-02-03' })
  const other = placePost('tag-other', 30, '合成地点', { tag: 'daily', content: '另一标签' })
  const cloud = loadCloud([origin, target, other])
  const switches = []
  const routes = []
  const f = mount({
    invokeCloud: cloud.invoke, getNeighbors: null,
    timelineTags: [{ key: 'travel', label: '旅行' }, { key: 'daily', label: '日常' }],
    timelineStore: { getOnThisDayMoments: async () => [] },
    switchTab: options => switches.push(options),
    navigateTo: options => routes.push(options),
  })
  f.launch().resolve({ ...ready, couple: { id: 'space', startDate: '2024-01-01' } })
  const list = f.mountTimeline()
  t.after(() => list.onUnload())
  await list.onShow()
  const listTree = () => renderList(list.data)
  const oldFilter = findTap(openTimelineFilters(list, renderList), 'onPickFilter', 'key', 'daily')
  dispatchCompiled(list, oldFilter, 'bindtap')
  assert.ok(findTap(listTree(), 'onTapScene', 'id', 'tag-target'), '提交前保留原列表')
  await tap(list, listTree(), 'onApplyTimelineFilters')
  await flush()
  assert.ok(findTap(listTree(), 'onTapScene', 'id', 'tag-other'))
  assert.equal(findTap(listTree(), 'onTapScene', 'id', 'tag-target'), undefined)
  list.setData({ searchKeyword: '旧草稿', draftKeyword: '旧草稿', submittedKeyword: '旧词', searchActive: true,
    searchInputFocused: true, dateYear: 2024, dateMonth: 1, mediaFilter: 'image', authorFilter: 'me', locationKey: '旧地点' })
  list.onHide()
  await f.page.onLoad({ id: 'tag-origin' })
  const tag = findTap(openDetailMore(f.page, renderDetail), 'onBrowseMomentTag')
  assert.equal(tag.tag, 'wx-button')
  assert.equal(tag.attr.ariaLabel, '浏览同标签回忆：旅行')
  dispatchCompiled(f.page, tag, 'bindtap')
  dispatchCompiled(f.page, tag, 'bindtap')
  assert.equal(switches.length, 1)
  switches[0].complete({ errMsg: 'switchTab:fail synthetic' })
  assert.deepEqual(f.toasts, ['未能打开同标签回忆，请重试'])
  dispatchCompiled(f.page, tag, 'bindtap')
  assert.equal(switches.length, 2)
  assert.equal(switches[1].url, '/pages/moments/moments')
  f.page.onHide()
  f.page.onUnload()
  const showing = list.onShow()
  switches[1].success()
  await showing
  assert.deepEqual(JSON.parse(JSON.stringify(list.feedFilters())), { tag: 'travel' })
  assert.deepEqual([list.data.searchKeyword, list.data.draftKeyword, list.data.searchInputFocused], ['', '', false])
  assert.equal(findTap(openTimelineFilters(list, renderList), 'onPickFilter', 'key', 'travel').attr.ariaChecked, true)
  assert.equal(findTap(listTree(), 'onTapScene', 'id', 'tag-other'), undefined)
  dispatchCompiled(list, oldFilter, 'bindtap')
  assert.equal(list.data.filterDraft.filterTag, 'travel')
  await tap(list, listTree(), 'onApplyTimelineFilters')
  assert.equal(list.data.filterTag, 'travel')
  assert.ok(f.scrolls.some(({ scrollTop }) => scrollTop === 0))

  async function openFromList(node, id, content) {
    dispatchCompiled(list, node, 'bindtap')
    const options = Object.fromEntries(new URL(routes.at(-1).url, 'https://local.test').searchParams)
    assert.equal(options.id, id)
    assert.deepEqual(JSON.parse(options.filters), { tag: 'travel' })
    list.onHide()
    const opened = f.mountDetail()
    await opened.onLoad(options)
    assert.equal(opened.data.item.content, content)
    opened.onHide()
    opened.onUnload()
    await list.onShow()
    assert.equal(list.data.filterTag, 'travel')
  }
  await openFromList(findTap(listTree(), 'onTapScene', 'id', 'tag-target'), 'tag-target', '另一月份的同标签原文')
  await openFromList(findTap(listTree(), 'onReopenTagSource'), 'tag-origin', '原回忆')
  assert.equal(routes.length, 2)
})

test('第358轮 详情旧标签节点及切换空间后的迟到成功均不会应用旧交接', async () => {
  const requests = []
  let tag = 'travel'
  const f = mount({ getMoment: async id => ({ ...moment(id), tag }), switchTab: options => requests.push(options) })
  f.launch().resolve(ready)
  await f.page.onLoad({ id: route.id })
  const render = renderCompiledPage('moment-detail')
  const old = findTap(openDetailMore(f.page, render), 'onBrowseMomentTag')
  f.page.onHide()
  tag = 'daily'
  await f.page.onShow()
  dispatchCompiled(f.page, old, 'bindtap')
  assert.equal(requests.length, 0)
  const current = findTap(openDetailMore(f.page, render), 'onBrowseMomentTag')
  dispatchCompiled(f.page, current, 'bindtap')
  assert.equal(requests.length, 1)
  f.page.onHide()
  f.page.onUnload()
  const changing = f.session.syncSession(true)
  f.takeBootstrap().resolve({ ...ready, couple: { id: 'changed-space' } })
  await changing
  requests[0].success()
  const context = await f.takeMomentsContext()
  assert.equal(context.isCurrent(), false)
})

const round371Date = '2025-12-31'
const round371Post = (id, fields = {}) => placePost(id, null, '', {
  momentDate: round371Date, createdAt: Date.parse('2026-01-02T12:00:00+08:00'), ...fields,
})
const compiledText371 = node => typeof node === 'string' ? node : (node?.children ?? []).map(compiledText371).join('')

function mountSameDayDetail(t, rows, { intercept, sign, ...options } = {}) {
  const cloud = loadCloud(rows, [], { memberB: { openid: ready.openid }, sign })
  const f = mount({
    invokeCloud: (action, payload) => {
      const respond = () => cloud.invokeAs(ready.openid, action, payload)
      return intercept ? intercept(action, payload, respond) : respond()
    },
    getNeighbors: null,
    timelineStore: { getOnThisDayMoments: async () => [] },
    ...options,
  })
  f.launch().resolve({ ...ready, couple: { id: 'space', startDate: '2020-01-01' } })
  t.after(() => { if (f.page.bootState !== 'unloaded') f.page.onUnload() })
  return { ...f, cloud, dayReads: () => f.cloudCalls.filter(call => call.payload.dayMemoryDate !== undefined).map(call => call.payload) }
}

async function assertSameDaySheetPosition(render) {
  await new Promise(resolve => setTimeout(resolve, 0))
  const root = render()
  const flatten = node => node && typeof node === 'object' ? [node, ...(node.children ?? []).flatMap(flatten)] : []
  const sheet = flatten(root).find(node => node.tag === 'wx-bottom-sheet')
  assert.equal(sheet?.attr.visible, true)
  const scroller = flatten(sheet).find(node => node.tag === 'wx-scroll-view' && node.attr.class === 'detail-sheet')
  assert.equal(scroller?.attr.scrollIntoView, 'detail-same-day')
  assert.ok(flatten(scroller).some(node => node.attr?.id === 'detail-same-day'))
}

test('第371轮 编译详情按发生日分页、手动重试并同页打开和返回', async t => {
  const render = renderCompiledPage('moment-detail')
  const origin = round371Post('z-origin', { content: '合成补记原文' })
  const target = round371Post('y-target', { authorRole: 'A', content: '同日回忆完整正文\n第二行' })
  const firstPage = deferred()
  let attempt = 0
  const f = mountSameDayDetail(t, [origin, target,
    ...Array.from({ length: 39 }, (_, i) => round371Post(`a-${String(i).padStart(2, '0')}`, { authorRole: 'A' })),
    round371Post('publication-day', { momentDate: '2026-01-02' }),
    round371Post('same-month-day', { momentDate: '2024-12-31' }),
    round371Post('other-space', { coupleId: 'other-synthetic-space' }),
    round371Post('automatic', { kind: 'system' }),
  ], { intercept(action, payload, respond) {
    if (!payload.dayMemoryDate) return respond()
    assert.equal(action, 'listMoments')
    if (++attempt === 1) return firstPage.promise.then(respond)
    if (attempt === 2) return { ok: false, error: '合成翻页失败' }
    return respond()
  } })
  const { page } = f
  await page.onLoad({ id: origin._id })
  const tree = () => render(page.data)
  const control = (handler, id) => findTap(tree(), handler, id === undefined ? undefined : 'id', id)
  const read = node => dispatchCompiled(page, node, 'bindtap')
  assert.match(compiledText371(tree()), /2025年12月31日 · 补记/)
  assert.doesNotMatch(compiledText371(tree()), /发布于/)
  openDetailMore(page, render)
  assert.match(compiledText371(tree()), /发布于 2026年1月2日/)
  assert.equal(f.dayReads().length, 0)
  const open = control('onToggleSameDayMemories')
  const loading = read(open)
  read(open)
  assert.equal(f.dayReads().length, 1)
  assert.equal(control('onToggleSameDayMemories').attr.disabled, true)
  firstPage.resolve()
  await loading
  assert.equal(control('onToggleSameDayMemories').attr.ariaExpanded, true)
  await read(control('onTapHeadDate'))
  await assertSameDaySheetPosition(tree)
  assert.equal(control('onToggleSameDayMemories').attr.ariaExpanded, true, '顶部日期不会折叠已展开列表')
  assert.equal(f.dayReads().length, 1)
  assert.match(compiledText371(control('onOpenSameDayMemory', 'y-target')), /TA 记的.*同日回忆完整正文/)
  assert.match(compiledText371(control('onOpenSameDayMemory', 'a-38')), /TA 记的/)
  assert.equal(page.data.sameDayMemories.items.length, 39)
  for (const id of ['z-origin', 'publication-day', 'same-month-day', 'other-space', 'automatic', 'a-00']) {
    assert.equal(control('onOpenSameDayMemory', id), undefined, id)
  }
  const more = control('onLoadSameDayMemories')
  const failing = read(more)
  read(more)
  await failing
  assert.match(compiledText371(control('onLoadSameDayMemories')), /点此重试/)
  assert.equal(page.data.sameDayMemories.items.length, 39)
  const retry = control('onLoadSameDayMemories')
  const retrying = read(retry)
  read(retry)
  await retrying
  assert.equal(f.dayReads().length, 3)
  assert.ok(f.dayReads().every(p => p.dayMemoryDate === round371Date && p.coupleId === 'space' && !p.keyword))
  assert.deepEqual(f.dayReads()[1], f.dayReads()[2])
  assert.equal(f.dayReads()[2].dayMemoryCursor.id, 'a-01')
  assert.equal(page.data.sameDayMemories.items.length, 40)
  assert.ok(control('onOpenSameDayMemory', 'a-00'))
  assert.equal(control('onLoadSameDayMemories'), undefined)

  const row = control('onOpenSameDayMemory', 'y-target')
  const opening = read(row)
  read(row)
  await opening
  assert.equal(page.data.item.content, target.content)
  assert.match(compiledText371(tree()), /同日回忆完整正文\n第二行/)
  assert.equal(f.detailReads.filter(id => id === 'y-target').length, 1)
  assert.equal(control('onToggleSameDayMemories'), undefined)
  const goBack = control('onReturnToSameDayMemories')
  const returnRead = read(goBack)
  read(goBack)
  await returnRead
  assert.equal(page.data.item.content, origin.content)
  assert.equal(control('onToggleSameDayMemories').attr.ariaExpanded, true)
  await assertSameDaySheetPosition(tree)
  assert.equal(page.data.sameDayMemories.items.length, 40)
  assert.equal(f.dayReads().length, 3)
  assert.deepEqual(f.detailReads, ['z-origin', 'y-target', 'z-origin'])
  assert.deepEqual([f.edits, f.exits], [[], []])
  t.diagnostic('2025-12-31 按发生日查 3 次（首屏、翻页失败、原游标手动补读），39 → 40 条，原文往返不增加页面栈或按日请求')
})

test('第455批 普通原文同日面板保留第二页读点和两条留言草稿', async t => {
  const render = renderCompiledPage('moment-detail')
  const origin = round371Post('z-origin')
  const target = round371Post('a-target', { authorRole: 'A' })
  let failReturn = false
  const f = mountSameDayDetail(t, [origin, target,
    ...Array.from({ length: 40 }, (_, i) => round371Post(`b-${String(i).padStart(2, '0')}`)),
  ], { intercept(action, payload, respond) {
    if (failReturn && action === 'getMoment' && payload.momentId === origin._id) {
      failReturn = false
      return { ok: false, error: '合成返回失败' }
    }
    return respond()
  } })
  const { page } = f
  const tree = () => render(page.data)
  const input = () => {
    const node = findTap(tree(), 'onCommentInput', undefined, undefined, 'bindinput')
    assert.ok(node)
    return node
  }
  const type = (text, node = input()) => dispatchCompiled(page, node, 'bindinput', { value: text })
  const open = () => tap(page, tree(), 'onOpenSameDayMemory', 'id', target._id)
  const back = () => tap(page, tree(), 'onReturnToSameDayMemories')

  await page.onLoad({ id: origin._id })
  type('原文的合成草稿')
  await tap(page, tree(), 'onToggleSameDayMemories')
  assert.equal(findTap(tree(), 'onOpenSameDayMemory', 'id', target._id), undefined)
  await tap(page, tree(), 'onLoadSameDayMemories')
  assert.equal(page.data.sameDayMemories.items.length, 41)
  const readingPositions = [3400, 3320]
  const returnScrolls = []
  for (const [index, scrollTop] of readingPositions.entries()) {
    page.onPageScroll({ scrollTop })
    await open()
    assert.equal(page.data.item.id, target._id)
    assert.equal(page.data.commentDraft, index ? '另一条原文的合成草稿' : '')
    const targetInput = input()
    if (!index) {
      type('另一条原文的合成草稿', targetInput)
      failReturn = true
      await back()
      assert.equal(page.data.item.id, target._id)
      assert.equal(page.data.commentDraft, '另一条原文的合成草稿')
      assert.match(compiledText371(tree()), /返回失败，点此重试/)
    }
    page.onPageScroll({ scrollTop: 450 })
    await back()
    assert.equal(page.data.item.id, origin._id)
    type('迟到的另一条输入', targetInput)
    assert.equal(input().attr.value, '原文的合成草稿')
    assert.ok(findTap(tree(), 'onOpenSameDayMemory', 'id', target._id))
    assert.equal(page.data.sameDayMemories.items.length, 41)
    returnScrolls.push(f.scrolls.at(-1))
  }
  assert.equal(f.dayReads().length, 2)
  assert.deepEqual(f.detailReads, [origin._id, target._id, origin._id, origin._id, target._id, origin._id])
  t.diagnostic(`两次往返目标读点 ${readingPositions.join('/')}，实际滚动 ${JSON.stringify(returnScrolls)}，按日只读两页，草稿各归原文`)
  assert.deepEqual(returnScrolls, readingPositions.map(scrollTop => ({ scrollTop, duration: 0 })))
})

test('第471批 编译伴侣原文直达补记，带发生日地点主题，发布后回原文', async t => {
  const render = renderCompiledPage('moment-detail')
  const renderCompose = renderCompiledPage('compose')
  const location = { name: '合成湿地西门', address: '滨河路 8 号', latitude: 30, longitude: 121 }
  const source = round371Post('round471-source', { authorRole: 'A', content: '伴侣的合成原文', tag: 'travel', location })
  const rows = [source]
  const routes = []
  const writes = []
  const f = mountSameDayDetail(t, rows, { navigateTo: request => routes.push(request) })
  const { page } = f
  const tags = [{ key: 'daily', label: '日常' }, { key: 'travel', label: '旅行' }]
  const options = request => Object.fromEntries(new URL(request.url, 'https://local.test').searchParams)
  const control = handler => findTap(render(page.data), handler)
  const input = (compose, value) => dispatchCompiled(compose,
    findTap(renderCompose(compose.data), 'onContentInput', undefined, undefined, 'bindinput'), 'bindinput', { value, cursor: value.length })
  const draft = f.mountCompose({ useRealDraft: true, tags })
  await draft.onLoad({})
  input(draft, '原有普通草稿')
  await draft.saveDraft()
  const ordinaryDraft = structuredClone(f.composeDraft.readComposeDraft())
  draft.onUnload()
  await page.onLoad({ id: source._id })

  openDetailMore(page, render)
  const record = control('onRecordPartnerMemory')
  const sourceReads = f.detailReads.slice()
  page.onPageScroll({ scrollTop: 120 })
  const sourceScrolls = f.scrolls.slice()
  t.diagnostic(`伴侣原文可直接补记=${Number(!!record)}，打开原文后按日读取=${f.dayReads().length}`)
  assert.match(compiledText371(record), /补记我的视角/)
  assert.equal(f.dayReads().length, 0)
  const press = node => dispatchCompiled(page, node, 'bindtap')
  press(record)
  press(record)
  assert.equal(routes.length, 1)
  routes[0].complete({ errMsg: 'navigateTo:fail synthetic' })
  assert.equal(f.toasts.at(-1), '未能打开写回忆，请重试')
  press(record)
  assert.equal(routes.length, 2)
  routes[1].success({ errMsg: 'navigateTo:ok' })
  page.onHide()

  let showing
  const compose = f.mountCompose({ useRealDraft: true, tags, addMoment: async (payload, _, report) => {
    report('sending', JSON.stringify([[], [], '', [], []]))
    writes.push(structuredClone(payload))
    rows.push(round371Post('round471-new', { content: payload.content, momentDate: payload.momentDate,
      tag: payload.tag, location: payload.location, createdAt: source.createdAt + 1000 }))
    return { id: 'round471-new', momentDate: payload.momentDate }
  }, navigateBack: () => { showing = page.onShow() } })
  await compose.onLoad(options(routes[1]))
  const tree = () => renderCompose(compose.data)
  const date = findTap(tree(), 'onPickMomentDate', undefined, undefined, 'bindchange')
  assert.equal(date.attr.value, round371Date)
  assert.match(compiledText371(findTap(tree(), 'onPickLocation')), /合成湿地西门.*滨河路 8 号/)
  const tag = findTap(tree(), 'onPickTag', 'key', 'travel')
  assert.match(compiledText371(tag), /旅行/)
  assert.equal(tag.attr.ariaLabel, '旅行，已选')
  assert.equal(compose.data.content, '')
  assert.equal(compose.data.images.length, 0)
  assert.notEqual(compose.draftId, ordinaryDraft.requestId)
  assert.equal(f.dayReads().length, 0)
  input(compose, '我记得我们在西门看日落')
  await tap(compose, tree(), 'onSubmit')
  assert.equal(writes.length, 1)
  assert.deepEqual([writes[0].momentDate, writes[0].tag, writes[0].location, writes[0].content],
    [round371Date, 'travel', location, '我记得我们在西门看日落'])
  await tap(compose, tree(), 'onViewSavedPublish')
  routes[2].success({ errMsg: 'navigateTo:ok' })
  compose.onHide()
  const published = f.mountDetail()
  await published.onLoad(options(routes[2]))
  assert.match(compiledText371(render(published.data)), /我记得我们在西门看日落/)
  assert.equal(findTap(render(published.data), 'onRecordPartnerMemory'), undefined)
  published.onUnload()
  const receiptShowing = compose.onShow()
  f.takeBootstrap().resolve({ ...ready, couple: { id: 'space', startDate: '2020-01-01' } })
  await receiptShowing
  await tap(compose, tree(), 'onReturnAfterSave')
  await showing
  compose.onUnload()
  assert.equal(page.data.item.id, source._id)
  assert.equal(f.dayReads().length, 0)
  assert.equal(f.detailReads.filter(id => id === source._id).length, sourceReads.filter(id => id === source._id).length)
  assert.deepEqual(f.scrolls, sourceScrolls)
  assert.deepEqual(structuredClone(f.composeDraft.readComposeDraft()), ordinaryDraft)
  press(record)
  assert.equal(routes.length, 3, '旧原文按钮回程后不可触发')
  await tap(page, render(page.data), 'onToggleSameDayMemories')
  assert.ok(findTap(render(page.data), 'onOpenSameDayMemory', 'id', 'round471-new'))
  assert.equal(f.dayReads().length, 1)
  t.diagnostic('直达成稿 1 次点按，按日读取 0 次，预填发生日、地点、主题 3 项；发布写入 1 次，回原文后可展开同日找到新记录。')
})

test('第471批 编译对照旧日与旧地点入口各只带一项线索', async t => {
  const render = renderCompiledPage('moment-detail')
  const renderCompose = renderCompiledPage('compose')
  const source = round371Post('round471-compare', { authorRole: 'A', tag: 'travel',
    location: { name: '合成湿地西门', address: '滨河路 8 号', latitude: 30, longitude: 121 } })
  const routes = []
  const f = mountSameDayDetail(t, [source], { navigateTo: request => routes.push(request) })
  const { page } = f
  await page.onLoad({ id: source._id })
  const open = async (handler) => {
    tap(page, render(page.data), handler)
    const request = routes.at(-1)
    request.success({ errMsg: 'navigateTo:ok' })
    page.onHide()
    let showing
    const compose = f.mountCompose({ useRealDraft: true, navigateBack: () => { showing = page.onShow() } })
    await compose.onLoad(Object.fromEntries(new URL(request.url, 'https://local.test').searchParams))
    const tree = renderCompose(compose.data)
    const date = findTap(tree, 'onPickMomentDate', undefined, undefined, 'bindchange').attr.value
    const hasLocation = /合成湿地西门/.test(compiledText371(findTap(tree, 'onPickLocation')))
    await chooseComposeExit(compose, findTap(tree, exitBinding))
    await showing
    compose.onUnload()
    assert.equal(f.composeDraft.readComposeDraft('', undefined, compose.draftId), null)
    return [date, hasLocation, compose.data.tagSelected]
  }
  await tap(page, render(page.data), 'onToggleSameDayMemories')
  assert.deepEqual(await open('onRecordSameDayMemory'), [round371Date, false, ''])
  assert.equal(f.dayReads().length, 1)
  const [visitDate, hasLocation, visitTag] = await open('onRecordPlaceVisit')
  assert.notEqual(visitDate, round371Date)
  assert.deepEqual([hasLocation, visitTag], [true, ''])
  assert.equal(routes.length, 2)
  assert.deepEqual(await open('onRecordPartnerMemory'), [round371Date, true, 'travel'])
  assert.equal(f.dayReads().length, 1, '取消直达草稿时保留同日面板，无需重读')
  assert.equal(findTap(render(page.data), 'onToggleSameDayMemories'), undefined)
  assert.equal(findTap(openDetailMore(page, render), 'onToggleSameDayMemories').attr.ariaExpanded, true)
  t.diagnostic('旧同日路径 2 次点按、按日读取 1 次，自动带入 1/3 项；旧地点路径 1 次点按，自动带入 1/3 项。')
})

test('第471批 编译返回搜索在途阻止原文旧同标签点击，失败后仍可查同标签', async t => {
  const render = renderCompiledPage('moment-detail')
  const source = round371Post('round471-search', { content: '合成旅行原文', tag: 'travel' })
  const switches = []
  const f = mountSameDayDetail(t, [source], { openerChannel: new EventEmitter(), switchTab: request => switches.push(request) })
  const back = deferred()
  f.mountCompose({ navigateBack: () => back.promise })
  const { page } = f
  await page.onLoad({ id: source._id, fromFilteredTimeline: '1', filters: JSON.stringify({ keyword: '合成' }) })
  const tree = () => render(page.data)
  const tag = findTap(openDetailMore(page, render), 'onBrowseMomentTag')
  assert.ok(tag)
  const returning = tap(page, tree(), 'onReturnToFilteredTimeline')
  assert.equal(f.exits[0], 'back')
  dispatchCompiled(page, tag, 'bindtap')
  t.diagnostic(`搜索返回在途旧同标签切 Tab ${switches.length} 次`)
  assert.equal(switches.length, 0)
  back.reject(new Error('合成回程失败'))
  await returning
  assert.equal(f.toasts.at(-1), '未能返回搜索结果，请重试')
  await tap(page, tree(), 'onBrowseMomentTag')
  assert.equal(switches.length, 1)
  switches[0].fail({ errMsg: 'switchTab:fail synthetic' })
})

test('第411轮 编译详情从原文同日面板按确切发生日补记', async t => {
  const render = renderCompiledPage('moment-detail')
  const origin = round371Post('round411-origin', { content: '合成旧日原文' })
  const renderCompose = renderCompiledPage('compose')
  const routes = []
  const writes = []
  const rows = [origin]
  const f = mountSameDayDetail(t, rows, { navigateTo: options => routes.push(options) })
  const routeOptions = url => Object.fromEntries(new URL(url, 'https://local.test').searchParams)
  const { page: sharer } = f
  await sharer.onLoad({ id: origin._id })
  const sharedUrl = sharer.onShareAppMessage().path
  assert.equal(routeOptions(sharedUrl).id, origin._id)
  const page = f.mountDetail()
  t.after(() => page.onUnload())
  const ordinary = f.mountCompose({ useRealDraft: true })
  await ordinary.onLoad({})
  const input = (compose, value) => compose.onContentInput({ detail: { value, cursor: value.length } })
  input(ordinary, '合成旧普通草稿')
  await ordinary.saveDraft()
  const ordinaryDraft = structuredClone(f.composeDraft.readComposeDraft())
  assert.equal(ordinaryDraft.content, '合成旧普通草稿')
  ordinary.onUnload()

  await page.onLoad(routeOptions(sharedUrl))
  const control = (handler, id) => findTap(render(page.data), handler, id ? 'id' : undefined, id)
  const tap = node => dispatchCompiled(page, node, 'bindtap')
  const openDetailReads = f.detailReads.slice()
  const openNeighborReads = f.neighborReads.slice()
  assert.equal(control('onRecordSameDayMemory'), undefined)
  await tap(control('onToggleMore'))
  await tap(control('onToggleSameDayMemories'))
  assert.equal(control('onToggleSameDayMemories').attr.ariaExpanded, true)
  const record = control('onRecordSameDayMemory')
  assert.ok(record, '原文同日面板应提供按当天补记的入口')
  assert.match(compiledText371(record), /补记这一天/)
  tap(record)
  tap(record)
  assert.equal(routes.length, 1)
  const failure = { errMsg: 'navigateTo:fail webview count limit' }
  routes[0].complete(failure)
  routes[0].fail(failure)
  assert.equal(f.toasts.filter(text => text === '未能打开写回忆，请重试').length, 1)
  assert.equal(f.dayReads().length, 1)

  let showing
  let failBack = false
  const addMoment = async (draft, _, report) => {
    report('sending', JSON.stringify([[], [], '', [], []]))
    writes.push(structuredClone(draft))
    const id = 'round411-new'
    rows.push(round371Post(id, { content: draft.content, momentDate: draft.momentDate }))
    return { id, momentDate: draft.momentDate }
  }
  const openCompose = async () => {
    tap(control('onRecordSameDayMemory'))
    const request = routes.at(-1)
    request.success({ errMsg: 'navigateTo:ok' })
    page.onHide()
    const compose = f.mountCompose({ useRealDraft: true, addMoment, navigateBack: () => {
      if (failBack) throw new Error('合成返回失败')
      showing = page.onShow()
    } })
    await compose.onLoad(routeOptions(request.url))
    const datePicker = findTap(renderCompose(compose.data), 'onPickMomentDate', undefined, undefined, 'bindchange')
    assert.equal(datePicker.attr.value, '2025-12-31')
    assert.equal(compose.data.content, '')
    assert.ok(compose.draftId && compose.draftId !== ordinaryDraft.requestId)
    return compose
  }
  const cancelled = await openCompose()
  input(cancelled, '合成取消的独立草稿')
  await chooseComposeExit(cancelled, findTap(renderCompose(cancelled.data), exitBinding))
  await showing
  cancelled.onUnload()
  assert.deepEqual(writes, [])
  assert.equal(f.composeDraft.readComposeDraft('', undefined, cancelled.draftId).content, '合成取消的独立草稿')
  assert.deepEqual(structuredClone(f.composeDraft.readComposeDraft()), ordinaryDraft)
  assert.equal(f.dayReads().length, 1)
  await assertSameDaySheetPosition(() => render(page.data))
  tap(record)
  assert.equal(routes.length, 2, '隐藏前的编译节点应失效')

  const composing = await openCompose()
  assert.notEqual(composing.draftId, cancelled.draftId)
  input(composing, '合成发布的同日补记')
  await dispatchCompiled(composing, findTap(renderCompose(composing.data), 'onSubmit'), 'bindtap')
  assert.equal(composing.data.saved, true)
  assert.deepEqual(writes.map(({ momentDate, content }) => [momentDate, content]), [['2025-12-31', '合成发布的同日补记']])
  const goBack = findTap(renderCompose(composing.data), 'onReturnAfterSave')
  assert.match(compiledText371(goBack), /返回原回忆/)
  failBack = true
  await dispatchCompiled(composing, goBack, 'bindtap')
  const retryBack = findTap(renderCompose(composing.data), 'onReturnAfterSave')
  assert.match(compiledText371(retryBack), /重试返回/)
  assert.equal(f.dayReads().length, 1)
  failBack = false
  await dispatchCompiled(composing, retryBack, 'bindtap')
  await showing
  composing.onUnload()
  assert.equal(page.data.item.id, origin._id)
  assert.equal(control('onToggleSameDayMemories').attr.ariaExpanded, true)
  assert.match(compiledText371(control('onOpenSameDayMemory', 'round411-new')), /合成发布的同日补记/)
  await assertSameDaySheetPosition(() => render(page.data))
  assert.deepEqual(f.exits, ['back', 'back', 'back'])
  assert.deepEqual(f.detailReads, openDetailReads)
  assert.deepEqual(f.neighborReads, openNeighborReads)
  assert.equal(f.dayReads().length, 2)
  assert.equal(f.dayReads()[1].dayMemoryDate, round371Date)
  assert.equal(f.dayReads()[1].dayMemoryCursor, undefined)
  assert.deepEqual(structuredClone(f.composeDraft.readComposeDraft()), ordinaryDraft)
  assert.equal(f.composeDraft.readComposeDraft('', undefined, composing.draftId), null)
  t.diagnostic('从分享原文展开同日面板。导航失败和取消均新增 0 次读取，发布返回仅新增 1 次确切日期首屏读取。')
})

test('第411轮 编译详情只允许补记可写日期，切换空间后旧交接失效', async t => {
  const render = renderCompiledPage('moment-detail')
  const old = round371Post('round411-before-start', { momentDate: '2019-12-31' })
  const origin = round371Post('round411-old-space')
  const requests = []
  const f = mountSameDayDetail(t, [old, origin], { navigateTo: request => requests.push(request) })
  const press = (page, handler) => tap(page, render(page.data), handler)
  await f.page.onLoad({ id: old._id })
  await press(f.page, 'onToggleSameDayMemories')
  assert.equal(findTap(render(f.page.data), 'onRecordSameDayMemory'), undefined)
  assert.equal(f.dayReads()[0].dayMemoryDate, '2019-12-31')

  const page = f.mountDetail()
  t.after(() => page.onUnload())
  await page.onLoad({ id: origin._id })
  await press(page, 'onToggleSameDayMemories')
  press(page, 'onRecordSameDayMemory')
  const [request] = requests
  assert.ok(request)
  request.success({ errMsg: 'navigateTo:ok' })
  page.onHide()
  const changing = f.session.syncSession(true)
  f.takeBootstrap().resolve({ ...ready, couple: { id: 'another-synthetic-space', startDate: '2020-01-01' } })
  await changing
  const compose = f.mountCompose({ useRealDraft: true })
  await compose.onLoad(Object.fromEntries(new URL(request.url, 'https://local.test').searchParams))
  assert.match(compose.data.editError, /日期入口已失效，请返回原回忆重新打开/)
  assert.equal(compose.draftId, '')
  assert.equal(f.cloudCalls.some(({ action }) => action === 'addMoment'), false)
  compose.onUnload()
})

for (const failRefresh of [false, true]) {
  test(`第419轮 编译同日补记从新回忆经回执返回原文（${failRefresh ? '同日刷新失败后重试' : '同日刷新成功'}）`, async t => {
    const render = renderCompiledPage('moment-detail')
    const renderCompose = renderCompiledPage('compose')
    const origin = round371Post('round419-origin', { content: '合成原文' })
    const sibling = round371Post('round419-sibling', { content: '合成同日另一条' })
    const moved = round371Post('round419-moved')
    const newId = 'round419-new'
    const rows = [origin, sibling, moved]
    const routes = []
    let dayAttempts = 0
    let writes = 0
    const f = mountSameDayDetail(t, rows, {
      navigateTo: request => routes.push(request),
      intercept(action, payload, respond) {
        if (action === 'listMoments' && payload.dayMemoryDate && ++dayAttempts === 2 && failRefresh) {
          return { ok: false, error: '合成回源列表读取失败' }
        }
        return respond()
      },
    })
    const { page } = f
    const sourceControl = (handler, id) => findTap(render(page.data), handler, id ? 'id' : undefined, id)
    const options = request => Object.fromEntries(new URL(request.url, 'https://local.test').searchParams)
    await page.onLoad({ id: origin._id })
    await tap(page, render(page.data), 'onToggleSameDayMemories')
    assert.equal(f.dayReads().length, 1)
    assert.match(compiledText371(sourceControl('onOpenSameDayMemory', sibling._id)), /合成同日另一条/)
    assert.ok(sourceControl('onOpenSameDayMemory', moved._id))
    tap(page, render(page.data), 'onRecordSameDayMemory')
    routes[0].success({ errMsg: 'navigateTo:ok' })
    page.onHide()

    let showing
    let failBack = false
    const compose = f.mountCompose({ useRealDraft: true, addMoment: async (draft, _, report) => {
      report('sending', JSON.stringify([[], [], '', [], []]))
      assert.equal(draft.momentDate, round371Date)
      writes++
      rows.push(round371Post(newId, { content: draft.content, momentDate: draft.momentDate,
        createdAt: origin.createdAt + 1000 }))
      return { id: newId, momentDate: draft.momentDate }
    }, navigateBack: () => {
      if (failBack) throw new Error('合成回源导航失败')
      compose.onHide()
      showing = page.onShow()
    } })
    await compose.onLoad(options(routes[0]))
    const content = '合成刚写的新回忆'
    compose.onContentInput({ detail: { value: content, cursor: content.length } })
    const receipt = () => renderCompose(compose.data)
    await tap(compose, receipt(), 'onSubmit')
    await tap(compose, receipt(), 'onViewSavedPublish')
    if (failRefresh) {
      const failed = { errMsg: 'navigateTo:fail webview count limit' }
      routes[1].complete(failed)
      routes[1].fail(failed)
      assert.equal(f.toasts.filter(message => message === '无法打开回忆，请重试').length, 1)
      await tap(compose, receipt(), 'onViewSavedPublish')
    }
    const view = routes.at(-1)
    view.success({ errMsg: 'navigateTo:ok' })
    compose.onHide()
    const published = f.mountDetail()
    t.after(() => { if (published.bootState !== 'unloaded') published.onUnload() })
    await published.onLoad(options(view))
    assert.equal(published.data.item.id, newId)
    assert.match(compiledText371(render(published.data)), /合成刚写的新回忆/)
    published.onUnload()
    const showingReceipt = compose.onShow()
    f.takeBootstrap().resolve({ ...ready, couple: { id: 'space', startDate: '2020-01-01' } })
    await showingReceipt
    assert.match(compiledText371(receipt()), /返回原回忆/)
    assert.equal(f.dayReads().length, 1, '预览返回回执不抢跑同日刷新')
    if (failRefresh) {
      failBack = true
      await tap(compose, receipt(), 'onReturnAfterSave')
      assert.match(compiledText371(receipt()), /重试返回/)
      assert.equal(f.dayReads().length, 1)
      failBack = false
    }
    const previousDetails = f.detailReads.slice()
    const previousNeighbors = f.neighborReads.slice()
    moved.momentDate = '2025-12-30'
    await tap(compose, receipt(), 'onReturnAfterSave')
    await showing
    compose.onUnload()
    assert.equal(writes, 1)
    assert.deepEqual(f.detailReads, previousDetails)
    assert.deepEqual(f.neighborReads, previousNeighbors)
    assert.deepEqual(f.dayReads().map(read => [read.dayMemoryDate, read.dayMemoryCursor]),
      [[round371Date, undefined], [round371Date, undefined]])
    assert.equal(page.data.item.id, origin._id)
    await assertSameDaySheetPosition(() => render(page.data))
    assert.equal(sourceControl('onToggleSameDayMemories').attr.ariaExpanded, true)
    const retained = sourceControl('onOpenSameDayMemory', sibling._id)
    const justWritten = sourceControl('onOpenSameDayMemory', newId)
    t.diagnostic(`回源新增按日读取 1 次、详情读取 0 次；刚写的卡=${Number(!!justWritten)}，同期另一条=${Number(!!retained)}`)
    if (failRefresh) {
      assert.match(compiledText371(sourceControl('onLoadSameDayMemories')), /点此重试/)
      assert.ok(retained, '按日刷新失败后已加载的同日回忆应仍可打开')
      assert.equal(retained.attr.disabled, false)
      await dispatchCompiled(page, retained, 'bindtap')
      assert.equal(page.data.item.id, sibling._id)
      await tap(page, render(page.data), 'onReturnToSameDayMemories')
      assert.equal(page.data.item.id, origin._id)
      assert.equal(f.dayReads().length, 2)
      await tap(page, render(page.data), 'onLoadSameDayMemories')
      assert.equal(f.dayReads().length, 3)
      assert.equal(f.dayReads().at(-1).dayMemoryCursor, undefined)
      assert.equal(sourceControl('onLoadSameDayMemories'), undefined)
      t.diagnostic('同期旧卡在失败时可打开并回原文；手动重试只新增 1 次首屏读取')
    }
    const firstCard = sourceControl('onOpenSameDayMemory')
    assert.equal(firstCard.attr['data-id'], newId)
    assert.match(compiledText371(firstCard), /合成刚写的新回忆/)
    assert.equal(sourceControl('onOpenSameDayMemory', moved._id), undefined, '首屏刷新成功后移除已改期的卡')
    await tap(page, render(page.data), 'onOpenSameDayMemory', 'id', sibling._id)
    assert.equal(page.data.item.id, sibling._id)
    await tap(page, render(page.data), 'onReturnToSameDayMemories')
    assert.equal(page.data.item.id, origin._id)
    assert.equal(f.dayReads().length, failRefresh ? 3 : 2)
  })
}

test('第401轮 编译详情按媒体区分同文回忆并重试、返回和继续选择', async t => {
  const render = renderCompiledPage('moment-detail')
  const content = '今天也一起散步'
  const photo = 'cloud://round401/walk.jpg'
  const voice = 'cloud://round401/walk.mp3'
  const photoUrl = 'https://media.test/walk.jpg'
  const clientSigning = []
  const serverSigning = []
  let failPhoto = true
  const f = mountSameDayDetail(t, [
    round371Post('origin'),
    round371Post('photo', { content, images: [photo] }),
    round371Post('voice', { content, voices: [{ fileID: voice, duration: 6 }] }),
    round371Post('legacy', { content, images: undefined }),
    round371Post('media-only', { content: '', voices: [{ fileID: voice, duration: 6 }] }),
    round371Post('empty', { content: '', images: undefined }),
  ], {
    mediaCloud: { getTempFileURL({ fileList }) {
      clientSigning.push(Array.from(fileList))
      return Promise.resolve({ fileList: Array.from(fileList, fileID => ({ fileID, status: 0, tempFileURL: photoUrl })) })
    } },
    sign({ fileList }) {
      serverSigning.push(Array.from(fileList))
      return Promise.resolve({ fileList: [] })
    },
    intercept(action, payload, respond) {
      if (action === 'getMoment' && payload.momentId === 'photo' && failPhoto) {
        failPhoto = false
        return { ok: false, error: '合成打开失败' }
      }
      return respond()
    },
  })
  const { page } = f
  const tree = () => render(page.data)
  const row = id => findTap(tree(), 'onOpenSameDayMemory', 'id', id)
  await page.onLoad({ id: 'origin' })
  await tap(page, tree(), 'onToggleSameDayMemories')
  const inspect = id => {
    const node = row(id)
    assert.equal(node.tag, 'wx-button')
    return { text: compiledText371(node), label: node.attr.ariaLabel }
  }
  const beforeOpen = Object.fromEntries(['photo', 'voice', 'legacy', 'media-only', 'empty'].map(id => [id, inspect(id)]))
  const budget = () => [f.dayReads().length, f.detailReads.length, clientSigning.length, serverSigning.length]
  const expanded = budget()
  assert.deepEqual(expanded, [1, 1, 0, 0])
  assert.equal(f.dayReads()[0].dayMemoryIncludeVoice, true)
  assert.equal(f.dayReads()[0].dayMemoryIncludeCover, undefined)

  await tap(page, tree(), 'onOpenSameDayMemory', 'id', 'photo')
  assert.equal(page.data.item.id, 'origin')
  const failed = inspect('photo')
  assert.match(failed.text, /打开失败，点此重试/)
  assert.deepEqual(budget(), [1, 2, 0, 0])
  await tap(page, tree(), 'onOpenSameDayMemory', 'id', 'photo')
  await flush()
  assert.equal(page.data.item.id, 'photo')
  assert.equal(page.data.item.content, content)
  assert.equal(page.data.item.images[0].src, photoUrl)
  assert.equal(findTap(tree(), 'onTapVoice'), undefined)

  await tap(page, tree(), 'onReturnToSameDayMemories')
  assert.equal(page.data.item.id, 'origin')
  assert.equal(findTap(tree(), 'onToggleSameDayMemories').attr.ariaExpanded, true)
  await assertSameDaySheetPosition(tree)
  assert.deepEqual(inspect('photo'), beforeOpen.photo)
  assert.deepEqual(inspect('voice'), beforeOpen.voice)
  await tap(page, tree(), 'onOpenSameDayMemory', 'id', 'voice')
  assert.equal(page.data.item.id, 'voice')
  assert.equal(page.data.item.content, content)
  assert.equal(page.data.item.voiceFileID, voice)
  assert.match(findTap(tree(), 'onTapVoice').attr.ariaLabel, /播放语音.*6 秒/)
  assert.equal(page.data.item.images.length, 0)
  assert.deepEqual(f.detailReads, ['origin', 'photo', 'photo', 'origin', 'voice'])
  assert.deepEqual(f.cloudCalls.filter(call => call.action === 'getMoment').map(call => call.payload.momentId), f.detailReads)
  assert.deepEqual(clientSigning, [[photo]])
  assert.equal(f.cloudCalls.some(call => call.action === 'resolveMediaUrls'), false)
  assert.deepEqual(serverSigning, [])
  assert.deepEqual(budget(), [1, 5, 1, 0])
  assert.deepEqual([f.edits, f.exits], [[], []])
  t.diagnostic(`选前编译行 ${JSON.stringify(beforeOpen)}；打开失败 ${JSON.stringify(failed)}；展开 ${expanded.join('/')}，全程 ${budget().join('/')}（按日/详情/客户端签链/服务端签链）`)

  assert.deepEqual(beforeOpen, {
    photo: { text: `我 记的${content}照片`, label: `我记的，照片，${content}` },
    voice: { text: `我 记的${content}语音`, label: `我记的，语音，${content}` },
    legacy: { text: `我 记的${content}`, label: `我记的，${content}` },
    'media-only': { text: '我 记的语音', label: '我记的，语音' },
    empty: { text: '我 记的打开回忆', label: '我记的，打开回忆' },
  })
  assert.deepEqual(failed, { text: `我 记的${content}照片打开失败，点此重试`, label: `我记的，照片，${content}，打开失败，点此重试` })
})

test('第460批 同日面板复用已打开原文的新摘要和媒体，回去后可继续读另一方', async t => {
  const render = renderCompiledPage('moment-detail')
  const partner = round371Post('partner', { authorRole: 'A', content: '旧摘要', images: [] })
  const f = mountSameDayDetail(t, [round371Post('origin'), partner,
    round371Post('mine', { content: '另一方原文' })])
  const { page } = f
  const tree = () => render(page.data)
  const row = id => findTap(tree(), 'onOpenSameDayMemory', 'id', id)
  await page.onLoad({ id: 'origin' })
  await tap(page, tree(), 'onToggleSameDayMemories')
  assert.match(compiledText371(row('partner')), /TA 记的旧摘要/)
  partner.content = '最新摘要'
  partner.voices = [{ fileID: 'cloud://fixture/round460.mp3', duration: 6 }]
  await tap(page, tree(), 'onOpenSameDayMemory', 'id', 'partner')
  assert.equal(page.data.item.content, '最新摘要')
  await tap(page, tree(), 'onReturnToSameDayMemories')
  assert.match(compiledText371(row('partner')), /TA 记的最新摘要语音/)
  assert.equal(row('partner').attr.ariaLabel, 'TA记的，语音，最新摘要')
  await tap(page, tree(), 'onOpenSameDayMemory', 'id', 'mine')
  assert.equal(page.data.item.content, '另一方原文')
  assert.equal(f.dayReads().length, 1)
  assert.deepEqual(f.detailReads, ['origin', 'partner', 'origin', 'mine'])
  t.diagnostic('回程复用已确认详情更新伙伴卡，随后可原位打开自己的记录，按日读取共 1 次')
})

test('第371轮 编译详情单条、仅当前回忆、空日和无效日期', async t => {
  const render = renderCompiledPage('moment-detail')
  for (const variant of ['only-other-author-me', 'only-origin', 'empty', 'unconfirmed', 'invalid', 'unknown', 'system']) {
    const origin = round371Post('origin', variant === 'invalid' ? { momentDate: '2025-02-29' }
      : variant === 'unknown' ? { momentDate: '0000-00-00' } : variant === 'system' ? { kind: 'system' } : {})
    const rows = variant === 'only-other-author-me' ? [origin, round371Post('other', { content: '我同一天记的另一条' })] : [origin]
    const f = mountSameDayDetail(t, rows, { intercept(action, payload, respond) {
      if (payload.dayMemoryDate && variant === 'empty') return { ok: true, data: { matchedDate: round371Date, items: [], hasMore: false } }
      if (payload.dayMemoryDate && variant === 'unconfirmed') return { ok: true, data: { items: [], hasMore: false } }
      return respond()
    } })
    await f.page.onLoad({ id: origin._id })
    const tree = () => render(f.page.data)
    if (findTap(tree(), 'onToggleMore')) openDetailMore(f.page, render)
    const open = findTap(tree(), 'onToggleSameDayMemories')
    if (['invalid', 'unknown', 'system'].includes(variant)) {
      assert.equal(open, undefined, variant)
      assert.equal(f.dayReads().length, 0)
      continue
    }
    await dispatchCompiled(f.page, open, 'bindtap')
    if (variant === 'only-other-author-me') {
      const row = findTap(tree(), 'onOpenSameDayMemory', 'id', 'other')
      assert.match(compiledText371(row), /我 记的.*我同一天记的另一条/)
      assert.equal(findTap(tree(), 'onLoadSameDayMemories'), undefined)
    } else if (variant === 'unconfirmed') {
      assert.match(compiledText371(tree()), /同日回忆未能加载，点此重试/)
      assert.doesNotMatch(compiledText371(tree()), /这一天没有其他回忆/)
    } else assert.match(compiledText371(tree()), /这一天没有其他回忆/)
    assert.equal(findTap(tree(), 'onOpenSameDayMemory', 'id', 'origin'), undefined)
    assert.equal(f.dayReads().length, 1)
  }
  t.diagnostic('单条同作者可开，只有原文和空日均显示空态，旧回包可重试，无效日、未知日和系统条不查询')
})

test('第371轮 编译详情挡住晚到读取、旧节点和失效的同日记录', async t => {
  const render = renderCompiledPage('moment-detail')
  const origin = round371Post('origin', { content: '主原文' })
  const target = round371Post('target', { content: '候选原文' })
  const pendingDay = deferred()
  const pendingOpen = deferred()
  let dayCount = 0
  let opens = 0
  const f = mountSameDayDetail(t, [origin, target], { intercept(action, payload, respond) {
    if (payload.dayMemoryDate && ++dayCount === 1) return pendingDay.promise.then(respond)
    if (action === 'getMoment' && payload.momentId === target._id) {
      if (++opens === 1) return pendingOpen.promise.then(respond)
      if (opens === 2) return { ok: false, error: '合成原文读取失败' }
      if (opens === 3) return { ok: true, data: { ...target, id: target._id, momentDate: '2026-01-01' } }
    }
    return respond()
  } })
  const { page } = f
  await page.onLoad({ id: origin._id })
  const tree = () => render(page.data)
  const dispatch = node => dispatchCompiled(page, node, 'bindtap')
  const staleToggle = findTap(openDetailMore(page, render), 'onToggleSameDayMemories')
  const reading = dispatch(staleToggle)
  page.onHide()
  await page.onShow()
  dispatch(staleToggle)
  assert.equal(dayCount, 1)
  assert.equal(findTap(tree(), 'onOpenSameDayMemory'), undefined)
  await tap(page, openDetailMore(page, render), 'onLoadSameDayMemories')
  pendingDay.resolve()
  await reading
  assert.equal(dayCount, 2)
  assert.deepEqual(Array.from(page.data.sameDayMemories.items, item => item.id), ['target'])

  const staleRow = findTap(tree(), 'onOpenSameDayMemory')
  const opening = dispatch(staleRow)
  page.onHide()
  await page.onShow()
  pendingOpen.resolve()
  await opening
  dispatch(staleRow)
  assert.equal(opens, 1)
  assert.equal(page.data.item.content, origin.content)
  await tap(page, openDetailMore(page, render), 'onOpenSameDayMemory')
  assert.match(compiledText371(tree()), /打开失败，点此重试/)
  await tap(page, tree(), 'onOpenSameDayMemory')
  assert.equal(opens, 3)
  assert.equal(page.data.item.content, origin.content)
  assert.equal(findTap(tree(), 'onOpenSameDayMemory'), undefined)
  assert.match(compiledText371(tree()), /这条回忆已不在这一天/)
  t.diagnostic('后台迟到的按日读取与原文读取均丢弃，当前原文失败可重试，改期后撤下旧行')
})

test('第371轮 同日另一条原文改期或删除后，回到原文时撤下旧行', async t => {
  const render = renderCompiledPage('moment-detail')
  for (const operation of ['edit', 'delete']) {
    const origin = round371Post('origin')
    let target = round371Post('target')
    const f = mountSameDayDetail(t, [origin, target], {
      deleteMoment: async id => { assert.equal(id, 'target') },
      intercept(action, payload, respond) {
        if (action === 'getMoment' && payload.momentId === 'target') return { ok: true, data: { ...target, id: 'target' } }
        return respond()
      },
    })
    const { page } = f
    await page.onLoad({ id: origin._id })
    const tree = () => render(page.data)
    await tap(page, tree(), 'onToggleSameDayMemories')
    await tap(page, tree(), 'onOpenSameDayMemory')
    if (operation === 'edit') {
      tap(page, tree(), 'onTapEdit')
      page.onHide()
      target = { ...target, momentDate: '2026-01-01', content: '改期后的原文' }
      await page.onShow()
      assert.equal(page.data.item.content, '改期后的原文')
      await tap(page, tree(), 'onReturnToSameDayMemories')
    } else {
      tap(page, tree(), 'onTapDelete')
      await f.modals.at(-1).success({ confirm: true })
      assert.deepEqual(f.deletes, ['target'])
    }
    assert.equal(page.data.item.id, origin._id)
    assert.equal(findTap(tree(), 'onToggleSameDayMemories').attr.ariaExpanded, true)
    assert.equal(findTap(tree(), 'onOpenSameDayMemory'), undefined)
    assert.match(compiledText371(tree()), /这条回忆已不在这一天/)
    assert.deepEqual(f.exits, [])
    assert.equal(f.dayReads().length, 1)
  }
})

test('第371轮 分页版本变化后从首屏重试，切换空间时丢弃在途旧页', async t => {
  const render = renderCompiledPage('moment-detail')
  const origin = round371Post('z-origin')
  const target = round371Post('a-target')
  const pending = deferred()
  let reads = 0
  const f = mountSameDayDetail(t, [origin, target,
    ...Array.from({ length: 39 }, (_, i) => round371Post(`b-${i}`)),
  ], { intercept(_action, payload, respond) {
    if (payload.dayMemoryDate && ++reads === 4) return pending.promise.then(respond)
    return respond()
  } })
  const { page } = f
  await page.onLoad({ id: origin._id })
  const tree = () => render(page.data)
  await tap(page, tree(), 'onToggleSameDayMemories')
  assert.equal(page.data.sameDayMemories.items.length, 39)
  const originalMore = findTap(tree(), 'onLoadSameDayMemories')
  f.cloud.setTimelineVersion(2)
  await dispatchCompiled(page, originalMore, 'bindtap')
  assert.equal(page.data.sameDayMemories.items.length, 0)
  assert.match(compiledText371(tree()), /同日回忆未能加载，点此重试/)
  dispatchCompiled(page, originalMore, 'bindtap')
  assert.equal(reads, 2)
  await tap(page, tree(), 'onLoadSameDayMemories')
  assert.equal(f.dayReads()[2].dayMemoryCursor, undefined)
  assert.equal(page.data.sameDayMemories.items.length, 39)

  const lastMore = findTap(tree(), 'onLoadSameDayMemories')
  const reading = dispatchCompiled(page, lastMore, 'bindtap')
  const switching = f.session.syncSession(true)
  f.takeBootstrap().resolve({ ...ready, couple: { id: 'other-synthetic-space' } })
  await switching
  const patches = f.patches.length
  pending.resolve()
  await reading
  dispatchCompiled(page, lastMore, 'bindtap')
  assert.equal(f.patches.length, patches)
  assert.equal(reads, 4)
  await page.onShow()
  assert.equal(page.data.sameDayMemories, null)
  assert.equal(findTap(tree(), 'onOpenSameDayMemory'), undefined)
  t.diagnostic('日期快照版本变更后旧页失效，手动由首屏刷新；换空间后旧页与旧按钮均不写入')
})

test('第371轮 编译搜索经同日另一条原文往返，保留搜索词、草稿、结果和滚动', async t => {
  const renderList = renderCompiledPage('moments')
  const renderDetail = renderCompiledPage('moment-detail')
  const content = '合成回忆正文。'.repeat(28) + '合成搜索命中，保留结尾。'
  const source = round371Post('search-origin', { content, tag: 'travel', authorRole: 'A' })
  const target = round371Post('day-target', { content: '同日另一条完整原文', tag: 'daily' })
  const routes = []
  const channel = new EventEmitter()
  let failReturn = false
  const f = mountSameDayDetail(t, [source, target], {
    navigateTo: options => routes.push(options), openerChannel: channel,
    timelineTags: [{ key: 'travel', label: '旅行' }],
    intercept(action, payload, respond) {
      if (failReturn && action === 'getMoment' && payload.momentId === source._id) return { ok: false, error: '合成返回失败' }
      return respond()
    },
  })
  const list = f.mountTimeline()
  t.after(() => list.onUnload())
  await list.onShow()
  const listTree = () => renderList(list.data)
  const input = value => dispatchCompiled(list, findTap(listTree(), 'onSearchInput', undefined, undefined, 'bindinput'), 'bindinput', { value })
  applyTravelFilter(list, renderList)
  await flush()
  input('合成搜索命中')
  confirmTimelineSearch(list, listTree())
  await flush()
  input('尚未提交的草稿')
  list.onPageScroll({ scrollTop: 371 })
  tap(list, listTree(), 'onTapScene', 'id', source._id)
  const [navigation] = routes
  const options = Object.fromEntries(new URL(navigation.url, 'https://local.test').searchParams)
  assert.deepEqual(JSON.parse(options.filters), { tag: 'travel', keyword: '合成搜索命中' })
  navigation.success({ eventChannel: channel })
  for (const [event, listener] of Object.entries(navigation.events)) channel.on(event, listener)
  const originalReturn = list.detailSearchReturn
  assert.ok(originalReturn)
  list.onHide()
  const { page } = f
  await page.onLoad(options)
  const detailTree = () => renderDetail(page.data)
  assert.ok(findTap(detailTree(), 'onJumpToSearchMatch'))
  await tap(page, detailTree(), 'onToggleSameDayMemories')
  assert.equal(f.dayReads().length, 1)
  assert.equal(f.dayReads()[0].keyword, undefined)
  assert.equal(f.dayReads()[0].tag, undefined)
  await tap(page, detailTree(), 'onOpenSameDayMemory', 'id', target._id)
  assert.match(compiledText371(detailTree()), /同日另一条完整原文/)
  assert.equal(findTap(detailTree(), 'onJumpToSearchMatch'), undefined)
  failReturn = true
  await tap(page, detailTree(), 'onReturnToSameDayMemories')
  assert.match(compiledText371(detailTree()), /返回失败，点此重试/)
  assert.equal(page.data.item.id, target._id)
  failReturn = false
  await tap(page, detailTree(), 'onReturnToSameDayMemories')
  assert.equal(page.data.item.content, content)
  tap(page, detailTree(), 'onJumpToSearchMatch')
  assert.equal(f.scrolls.at(-1).selector, '#detail-search-match')
  assert.equal(list.detailSearchReturn, originalReturn)
  assert.equal(routes.length, 1)
  assert.equal(f.dayReads().length, 1)

  page.onHide()
  page.onUnload()
  await list.onShow()
  assert.equal(list.data.submittedKeyword, '合成搜索命中')
  assert.equal(list.data.draftKeyword, '尚未提交的草稿')
  assert.equal(list.data.filterTag, 'travel')
  assert.ok(findTap(listTree(), 'onTapScene', 'id', source._id))
  assert.equal(findTap(listTree(), 'onTapScene', 'id', target._id), undefined)
  assert.equal(f.scrolls.at(-1).scrollTop, 371)
  t.diagnostic('实际搜索路由和原滚动锚点恢复，筛选词、未提交草稿和命中高亮保留，导航 1 次，按日读取 1 次')
})

test('#59 首开评论迟到时仍可翻页、重试和返回刷新，退出后丢弃迟到结果', async () => {
  const firstComments = deferred()
  const nextComments = deferred()
  const returnComments = deferred()
  const failedDetail = deferred()
  const commentReads = []
  let nextReads = 0
  const f = mount({
    getNeighbors: async id => id === route.id ? neighbors : { prevId: route.id, nextId: null, index: 2, total: 2 },
    getMoment: async id => {
      if (id === neighbors.nextId && ++nextReads === 1) return failedDetail.promise
      return moment(id)
    },
    listComments: id => {
      commentReads.push(id)
      if (id === route.id) return firstComments.promise
      return nextReads === 2 ? nextComments.promise : returnComments.promise
    },
  })
  const { page } = f
  const boot = f.launch()
  const opening = page.onLoad(route)
  const firstShow = page.onShow()
  boot.resolve(ready)
  await Promise.all([firstShow, flush()])
  assert.equal(page.bootState, 'ready')
  assert.equal(page.data.nextId, neighbors.nextId)
  assert.equal(page.data.commentsStatus, 'loading')

  page.onTapNext()
  failedDetail.reject(new Error('detail offline'))
  await flush()
  assert.equal(page.data.loading, false)
  assert.equal(page.data.loadError, '')
  assert.equal(page.data.item.id, route.id)
  assert.equal(page.data.nextId, neighbors.nextId)
  assert.equal(page.data.neighborNavigationStatus, 'error')
  const retry = page.onTapNext()
  await flush()
  assert.equal(page.data.item.id, neighbors.nextId)
  assert.equal(page.data.commentsStatus, 'loading')
  assert.deepEqual(commentReads, [route.id, neighbors.nextId])

  firstComments.resolve([{ id: 'old-comment', content: '旧评论', authorRole: 'B' }])
  await opening
  assert.equal(page.data.comments.length, 0)
  assert.equal(page.data.commentsStatus, 'loading')
  assert.equal(page.bootState, 'ready')
  page.onHide()
  const returning = page.onShow()
  await flush()
  assert.deepEqual(f.detailReads, [route.id, neighbors.nextId, neighbors.nextId, neighbors.nextId])
  assert.deepEqual(commentReads, [route.id, neighbors.nextId, neighbors.nextId])
  assert.equal(f.bootWaits(), 1)
  assert.deepEqual(f.redirects, [])

  page.onUnload()
  const patchCount = f.patches.length
  nextComments.resolve([])
  returnComments.resolve([])
  await Promise.all([retry, returning])
  await page.onShow()
  await page.onRetry()
  await page.goNeighbor('prev')
  assert.equal(page.bootState, 'unloaded')
  assert.equal(f.detailReads.length, 4)
  assert.equal(f.patches.length, patchCount)
})

test('邻条列表及候选详情读取失败可重试，候选已删除时保留详情并重算导航', async () => {
  let neighborReads = 0
  let candidateReads = 0
  const deleted = 'deleted-neighbor'
  const replacement = 'replacement-neighbor'
  const f = mount({
    getMoment: async id => {
      if (id !== deleted) return moment(id)
      if (++candidateReads === 1) throw new Error('candidate detail offline')
      return null
    },
    getNeighbors: async id => {
      if (id === replacement) return { prevId: route.id, nextId: null, index: 2, total: 2 }
      if (id === deleted) return { prevId: route.id, nextId: replacement, index: 2, total: 3 }
      if (++neighborReads === 1) throw new Error('neighbors offline')
      if (neighborReads === 2) return { prevId: null, nextId: deleted, index: 1, total: 3 }
      if (neighborReads === 3) throw new Error('recalculating neighbors offline')
      return { prevId: null, nextId: replacement, index: 1, total: 2 }
    },
  })
  const { page } = f
  const boot = f.launch()
  const opening = page.onLoad(route)
  boot.resolve(ready)
  await opening
  assert.equal(page.data.item.id, route.id)
  assert.equal(page.data.found, true)
  assert.equal(page.data.nextId, '')
  assert.match(page.data.interactionError, /重试/)
  await page.onRetryInteractions()
  assert.equal(page.data.nextId, deleted)
  assert.equal(page.data.interactionError, '')

  const currentMoment = page.data.item
  await page.onTapNext()
  assert.deepEqual(page.data.item, currentMoment)
  assert.equal(page.data.found, true)
  assert.equal(page.data.nextId, deleted)
  assert.equal(page.data.navIndex, 1)
  assert.equal(page.data.navTotal, 3)
  assert.equal(page.data.neighborNavigationStatus, 'error')
  assert.equal(neighborReads, 2)

  await page.onTapNext()
  assert.deepEqual(page.data.item, currentMoment)
  assert.equal(page.data.found, true)
  assert.equal(page.data.nextId, '', '已确认删除的邻条不能再打开')
  assert.equal(page.data.navIndex, 1, '重算断网时保留已知位置')
  assert.equal(page.data.navTotal, 3)
  assert.match(page.data.interactionError, /重试/)
  await page.onRetryInteractions()
  assert.equal(page.data.nextId, replacement)
  assert.equal(page.data.navIndex, 1)
  assert.equal(page.data.navTotal, 2)
  assert.equal(page.data.neighborNavigationStatus, 'idle')
  assert.equal(page.data.interactionError, '')
  assert.deepEqual(f.detailReads, [route.id, deleted, deleted])
  await page.onTapNext()
  assert.equal(page.data.item.id, replacement)
  assert.equal(page.data.prevId, route.id)
  assert.equal(page.data.navIndex, 2)
})

test('会话明确被撤销后跳转激活页，后续 onShow 和重试均不重新检查', async () => {
  const { clock, expireFailure } = bootFailureClock()
  const f = mount({ clock })
  f.launch().reject(new Error('app boot offline'))
  await flush()
  expireFailure()
  const opening = f.page.onLoad(route)
  await flush()
  f.takeBootstrap().resolve({ status: 'revoked', openid: ready.openid })
  await opening
  assert.deepEqual(f.redirects, ['/pages/setup/setup'])
  assert.equal(f.page.data.loadError, '')
  await f.page.onShow()
  await f.page.onRetry()
  assert.equal(f.bootWaits(), 1)
  assert.deepEqual(f.detailReads, [])
  assert.deepEqual(f.requests, [])
  assert.deepEqual(f.redirects, ['/pages/setup/setup'])
})

test('断网时有效的 ready 缓存仍允许打开详情', async () => {
  const f = mount({ cached: { ...ready, coupleId: ready.couple.id } })
  f.launch().reject(new Error('app boot offline'))
  await f.page.onLoad(route)
  assert.equal(f.requests.length, 0)
  assert.equal(f.page.data.item.id, route.id)
  assert.equal(f.page.data.loadError, '')
  assert.equal(f.bootWaits(), 1)
  assert.deepEqual(f.redirects, [])
})

test('检查期间卸载后，迟到的 ready 会话不读取详情或更新页面', async () => {
  const { clock, expireFailure } = bootFailureClock()
  const f = mount({ clock })
  f.launch().reject(new Error('app boot offline'))
  await flush()
  expireFailure()
  const opening = f.page.onLoad(route)
  await flush()
  const pending = f.takeBootstrap()
  f.page.onUnload()
  const patchCount = f.patches.length
  pending.resolve(ready)
  await opening
  await f.page.onShow()
  await f.page.onRetry()
  assert.equal(f.patches.length, patchCount)
  assert.deepEqual(f.detailReads, [])
  assert.deepEqual(f.requests, [])
  assert.equal(f.bootWaits(), 1)
})

test('第174轮 弱网首开时，会话和正文等待均有详情加载反馈', async t => {
  const detail = deferred()
  const f = mount({ getMoment: () => detail.promise })
  const render = renderCompiledPage('moment-detail')
  const visible = () => JSON.stringify(render(f.page.data))
  const boot = f.launch()
  const opening = f.page.onLoad(route)
  const firstShow = f.page.onShow()
  const duringBoot = visible().includes('正在打开回忆…')
  boot.resolve(ready)
  await flush()
  const duringDetail = visible().includes('正在打开回忆…')
  detail.resolve(moment(route.id))
  await Promise.all([opening, firstShow])
  const result = { duringBoot, duringDetail, statusAfter: visible().includes('正在打开回忆…'),
    bodyVisible: visible().includes(`正文 ${route.id}`), bootWaits: f.bootWaits(), detailReads: f.detailReads }
  f.page.onUnload()
  t.diagnostic(JSON.stringify(result))
  assert.deepEqual(result, { duringBoot: true, duringDetail: true, statusAfter: false, bodyVisible: true,
    bootWaits: 1, detailReads: [route.id] })
})

for (const retainBody of [false, true]) {
  test(`第174轮 ${retainBody ? '返页保留正文' : '首次打开'}时，重试原位反馈并忽略旧点击`, async t => {
    const retryRead = deferred()
    let reads = 0
    const f = mount({ async getMoment(id) {
      reads++
      if (reads === (retainBody ? 1 : 3) || reads === 4) return moment(id)
      if (reads === (retainBody ? 3 : 2)) return retryRead.promise
      throw new Error('合成连接中断')
    } })
    const { page } = f
    const render = renderCompiledPage('moment-detail')
    const root = () => render(page.data)
    const boot = f.launch()
    const opening = page.onLoad(route)
    boot.resolve(ready)
    await opening
    if (retainBody) {
      page.onHide()
      await page.onShow()
    }
    const old = root()
    const retrying = tap(page, old, 'onRetry')
    await flush()
    const waiting = root()
    const status = findTap(waiting, 'onRetry')
    await tap(page, old, 'onRetry')
    if (status) await dispatchCompiled(page, status, 'bindtap')
    const whileWaiting = { feedback: JSON.stringify(waiting).includes('正在重试…'), disabled: status?.attr.disabled === true,
      retainedBody: JSON.stringify(waiting).includes(`正文 ${route.id}`), reads }
    retryRead.reject(new Error('合成连接仍中断'))
    await retrying
    const failed = root()
    await tap(page, old, 'onRetry')
    const afterOldTap = reads
    await tap(page, failed, 'onRetry')
    const recovered = root()
    const result = { whileWaiting, afterOldTap, newFailure: JSON.stringify(failed).includes('合成连接仍中断'),
      finalBody: JSON.stringify(recovered).includes(`正文 ${route.id}`), finalRetry: !!findTap(recovered, 'onRetry'), reads }
    page.onUnload()
    t.diagnostic(JSON.stringify(result))
    const waitingReads = retainBody ? 3 : 2
    assert.deepEqual(result, { whileWaiting: { feedback: true, disabled: true, retainedBody: retainBody, reads: waitingReads },
      afterOldTap: waitingReads, newFailure: true, finalBody: true, finalRetry: false, reads: waitingReads + 1 })
  })
}

test('第174轮 筛选详情先读正文，邻条首次读取与重试都在页首显示等待', async t => {
  const first = deferred()
  const second = deferred()
  const f = mount({ getNeighbors: () => f.neighborReads.length === 1 ? first.promise : second.promise })
  const { page } = f
  const render = renderCompiledPage('moment-detail')
  const root = () => render(page.data)
  const snapshot = () => ({ body: JSON.stringify(root()).includes(`正文 ${route.id}`),
    context: JSON.stringify(root()).includes('正在确认相邻回忆…'), next: findTap(root(), 'onTapNext')?.attr.disabled === false })
  const boot = f.launch()
  const opening = page.onLoad(route)
  boot.resolve(ready)
  await flush()
  const firstWait = snapshot()
  first.reject(new Error('合成邻条连接中断'))
  await opening
  const failed = root()
  const failure = snapshot()
  const retrying = tap(page, failed, 'onRetryInteractions')
  await flush()
  await tap(page, failed, 'onRetryInteractions')
  const retryWait = snapshot()
  second.resolve(neighbors)
  await retrying
  const result = { firstWait, failure, retryWait, verified: snapshot(), detailReads: f.detailReads, neighborReads: f.neighborReads }
  page.onUnload()
  t.diagnostic(JSON.stringify(result))
  assert.deepEqual(result, { firstWait: { body: true, context: true, next: false },
    failure: { body: true, context: false, next: false }, retryWait: { body: true, context: true, next: false },
    verified: { body: true, context: false, next: true }, detailReads: [route.id],
    neighborReads: [[route.id, route.tag], [route.id, route.tag]] })
})

test('第338轮 直接打开伴侣原文，页首能恢复相邻回忆', async t => {
  const first = deferred()
  const retry = deferred()
  const f = mount({
    getMoment: async id => ({ ...moment(id), authorRole: 'B' }),
    getNeighbors: () => f.neighborReads.length === 1 ? first.promise : retry.promise,
  })
  const { page } = f
  t.after(() => page.onUnload())
  const render = renderCompiledPage('moment-detail')
  const tree = () => render(page.data)
  const boot = f.launch()
  const opening = page.onLoad({ id: route.id })
  boot.resolve(ready)
  await flush()
  assert.doesNotMatch(JSON.stringify(tree()), /正在确认相邻回忆/)
  const waitingAtTop = JSON.stringify(openDetailMore(page, render)).includes('正在确认相邻回忆…')
  assert.equal(page.data.item?.role, 'B')
  first.reject(new Error('合成邻条读取失败'))
  await opening
  const button = findTap(tree(), 'onRetryInteractions')
  const retryAtTop = button?.attr['data-neighbor-context-revision'] !== undefined
  t.diagnostic(JSON.stringify({ waitingAtTop, retryAtTop, detailReads: f.detailReads, neighborReads: f.neighborReads }))
  assert.deepEqual({ waitingAtTop, retryAtTop }, { waitingAtTop: true, retryAtTop: true })
  const retrying = dispatchCompiled(page, button, 'bindtap')
  await flush()
  await dispatchCompiled(page, button, 'bindtap')
  assert.equal(f.neighborReads.length, 2)
  assert.equal(page.data.item?.id, route.id)
  retry.resolve(neighbors)
  await retrying
  assert.equal(findTap(openDetailMore(page, render), 'onTapNext')?.attr.disabled, false)
  await dispatchCompiled(page, button, 'bindtap')
  assert.equal(f.neighborReads.length, 2)
  assert.deepEqual(f.detailReads, [route.id])
})

test('第174轮 筛选邻条再次失败后，排队的旧按钮不能抢先发起重试', async t => {
  const f = mount({ async getNeighbors() {
    if (f.neighborReads.length < 3) throw new Error('合成邻条连接中断')
    return neighbors
  } })
  const { page } = f
  const render = renderCompiledPage('moment-detail')
  const root = () => render(page.data)
  const boot = f.launch()
  const opening = page.onLoad(route)
  boot.resolve(ready)
  await opening
  const old = root()
  await tap(page, old, 'onRetryInteractions')
  const readsBeforeOldTap = f.neighborReads.length
  await tap(page, old, 'onRetryInteractions')
  const current = root()
  const oldTapReads = f.neighborReads.length - readsBeforeOldTap
  const retryStillVisible = !!findTap(current, 'onRetryInteractions')
  const beforeCurrentTap = f.neighborReads.length
  if (retryStillVisible) await tap(page, current, 'onRetryInteractions')
  const result = { oldTapReads, retryStillVisible, currentTapReads: f.neighborReads.length - beforeCurrentTap,
    nextActive: findTap(root(), 'onTapNext')?.attr.disabled === false, detailReads: f.detailReads }
  page.onUnload()
  t.diagnostic(JSON.stringify(result))
  assert.deepEqual(result, { oldTapReads: 0, retryStillVisible: true, currentTapReads: 1,
    nextActive: true, detailReads: [route.id] })
})

for (const oldFirst of [true, false]) {
  test(`第175轮 另一端换图并改说明后再次返页 · ${oldFirst ? '旧回执先到' : '新回执先到'}`, async t => {
    const stale = deferred()
    const fresh = deferred()
    const original = { ...moment(route.id, 'A', ['https://media.test/before.jpg']), content: '旧合成说明' }
    const updated = { ...original, images: ['https://media.test/after.jpg'], content: '另一端的新合成说明' }
    let reads = 0
    const f = mount({ mergeCloudReads: true,
      resolveCloudUrls: async ids => Object.fromEntries(ids.map(id => [id, id])), async invokeCloud(action) {
      assert.equal(action, 'getMoment')
      const attempt = ++reads
      if (attempt === 2) await stale.promise
      if (attempt === 3) await fresh.promise
      return { ok: true, data: attempt < 3 ? original : updated }
    } })
    const { page } = f
    const render = renderCompiledPage('moment-detail')
    const snapshot = () => {
      const frame = JSON.stringify(render(page.data))
      return {
        beforeImage: frame.includes(original.images[0]), afterImage: frame.includes(updated.images[0]),
        oldCaption: frame.includes(original.content), newCaption: frame.includes(updated.content),
      }
    }
    const boot = f.launch()
    const opening = page.onLoad(route)
    boot.resolve(ready)
    await opening
    page.onHide()
    const firstReturn = page.onShow()
    await flush()
    page.onHide()
    const latestReturn = page.onShow()
    await flush()
    const readsBeforeReplies = reads
    const whileWaiting = snapshot()
    if (oldFirst) stale.resolve()
    else fresh.resolve()
    await flush()
    const intermediate = snapshot()
    stale.resolve()
    fresh.resolve()
    await Promise.all([firstReturn, latestReturn])
    const result = { readsBeforeReplies, whileWaiting, intermediate, final: snapshot(), reads, scrolls: f.scrolls }
    page.onUnload()
    t.diagnostic(JSON.stringify(result))
    const before = { beforeImage: true, afterImage: false, oldCaption: true, newCaption: false }
    const after = { beforeImage: false, afterImage: true, oldCaption: false, newCaption: true }
    assert.deepEqual(result, { readsBeforeReplies: 3, whileWaiting: before, intermediate: oldFirst ? before : after,
      final: after, reads: 3, scrolls: [] })
  })
}

test('第175轮 看完照片与说明后原位连翻，旧点击不能跳过中间回忆', async t => {
  const ids = [route.id, 'second', 'third']
  const f = mount({ getMoment: async id => moment(id, 'B', [`https://media.test/${id}.jpg`]),
    resolveCloudUrls: async ids => Object.fromEntries(ids.map(id => [id, id])), async getNeighbors(id) {
      const index = ids.indexOf(id)
      return { index: index + 1, total: ids.length, prevId: ids[index - 1], nextId: ids[index + 1] }
    } })
  const { page } = f
  const render = renderCompiledPage('moment-detail')
  const root = () => render(page.data)
  const boot = f.launch()
  const opening = page.onLoad({ id: route.id })
  boot.resolve(ready)
  await opening
  assert.equal(findTap(root(), 'onTapNext').attr.disabled, false)
  const next = () => findTap(root(), 'onTapNext')
  const first = next()
  await dispatchCompiled(page, first, 'bindtap')
  const middle = page.data.item?.id
  await dispatchCompiled(page, first, 'bindtap')
  const afterOldTap = page.data.item?.id
  await dispatchCompiled(page, next(), 'bindtap')
  const final = page.data.item?.id
  const lastNextDisabled = next()?.attr.disabled
  const result = { middle, afterOldTap, final, lastNextDisabled, reads: f.detailReads, scrolls: f.scrolls }
  page.onUnload()
  t.diagnostic(JSON.stringify(result))
  assert.deepEqual(result, { middle: 'second', afterOldTap: 'second', final: 'third', lastNextDisabled: true,
    reads: ids, scrolls: [{ scrollTop: 0, duration: 0 }, { scrollTop: 0, duration: 0 }] })
})

for (const history of [false, true]) {
  const label = history ? '往年今天' : '纪念日原日'
  const entry = history ? 'fromOnThisDay' : 'fromAnniversary'
  const eventName = history ? 'onThisDayContext' : 'anniversaryMemoryContext'
  const date = '2026-06-12'
  const dayMoment = id => ({ ...moment(id), momentDate: history ? '2024-06-12' : date })

  async function openDayDetail(f, channel, ids = ['first', 'second', 'third']) {
    f.launch().resolve(ready)
    const opening = f.page.onLoad({ id: ids[0], [entry]: '1' })
    channel.emit(eventName, { date, ids, owner: JSON.stringify(history
      ? [ready.openid, ready.role, ready.couple.id] : [ready.openid, ready.couple.id]) })
    await opening
    assert.equal(f.page.data.found, true, f.page.data.loadError)
    assert.equal(f.page.data.item?.id, ids[0])
    assert.equal(f.page.data.nextId, ids[1])
    return renderCompiledPage('moment-detail')
  }

  test(`第332轮 ${label}邻条缺少正文回执时保留位置并可重试最后一条`, async t => {
    const channel = new EventEmitter()
    let missingReply = true
    const f = mount({ openerChannel: channel, async invokeCloud(action, { momentId }) {
      assert.equal(action, 'getMoment')
      if (momentId === 'second' && missingReply) return { ok: true }
      return { ok: true, data: dayMoment(momentId) }
    } })
    const { page } = f
    const render = await openDayDetail(f, channel, ['first', 'second'])
    const tree = () => render(page.data)
    await tap(page, tree(), 'onTapNext', 'neighbor-id', 'second')
    const retry = findTap(tree(), 'onTapNext', 'neighbor-id', 'second')
    const afterFailure = { id: page.data.item?.id, total: page.data.navTotal,
      status: page.data.neighborNavigationStatus, retry: retry?.attr.disabled === false }
    missingReply = false
    if (retry) await dispatchCompiled(page, retry, 'bindtap')
    const result = { afterFailure, final: page.data.item?.id, reads: f.detailReads, neighbors: f.neighborReads }
    page.onUnload()
    t.diagnostic(JSON.stringify(result))
    assert.deepEqual(result, { afterFailure: { id: 'first', total: 2, status: 'error', retry: true },
      final: 'second', reads: ['first', 'second', 'second'], neighbors: [] })
  })

  test(`第332轮 ${label}邻条删除确认后忽略迟到的正文并越过该条`, async t => {
    const channel = new EventEmitter()
    const stale = deferred()
    let deleted = false
    let waitForSecond = false
    const f = mount({ openerChannel: channel, deleteMoment: async () => { deleted = true }, async getMoment(id) {
      if (id !== 'second' || !waitForSecond) return dayMoment(id)
      if (!deleted) return stale.promise
      return null
    } })
    const { page } = f
    const render = await openDayDetail(f, channel)
    const deleting = f.mountDetail(new EventEmitter())
    await deleting.onLoad({ id: 'second' })
    waitForSecond = true
    const paging = tap(page, render(page.data), 'onTapNext', 'neighbor-id', 'second')
    tap(deleting, render(deleting.data), 'onTapDelete', 'moment-id', 'second')
    await f.modals.shift().success({ confirm: true })
    deleting.onUnload()
    stale.resolve(dayMoment('second'))
    await paging
    const result = { final: page.data.item?.id, total: page.data.navTotal, previous: page.data.prevId,
      reads: f.detailReads, deletes: f.deletes, originalPageStillOpen: f.exits.length === 1 }
    page.onUnload()
    t.diagnostic(JSON.stringify(result))
    assert.deepEqual(result, { final: 'third', total: 2, previous: 'first',
      reads: ['first', 'second', 'second', 'second', 'third'], deletes: ['second'], originalPageStillOpen: true })
  })

  test(`第332轮 ${label}已载入范围末尾可原路回程且失败后可重试`, async t => {
    const channel = new EventEmitter()
    const f = mount({ openerChannel: channel, getMoment: async id => dayMoment(id) })
    const { page } = f
    const render = await openDayDetail(f, channel, ['first', 'second'])
    const tree = () => render(page.data)
    await tap(page, tree(), 'onTapNext', 'neighbor-id', 'second')
    const next = findTap(tree(), 'onTapNext')
    const previous = findTap(tree(), 'onTapPrev', 'neighbor-id', 'first')
    const returnButton = findTap(tree(), 'onReturnToDayMemoryList')
    const flatten = node => typeof node === 'object' ? [node, ...(node.children ?? []).flatMap(flatten)] : []
    const pos = flatten(tree()).find(node => node.attr?.class === 'nav-bar__pos')
    const returning = deferred()
    f.onBack(() => returning.promise)
    if (returnButton) {
      const pending = dispatchCompiled(page, returnButton, 'bindtap')
      await dispatchCompiled(page, returnButton, 'bindtap')
      returning.reject(new Error('native back failed'))
      await pending
      assert.equal(page.data.item?.id, 'second')
      f.onBack(() => { page.onHide(); page.onUnload() })
      await tap(page, tree(), 'onReturnToDayMemoryList')
    }
    const result = { end: next?.attr.disabled, previous: previous?.attr.disabled === false,
      position: pos?.children.join(''), exits: f.exits, toasts: f.toasts, reads: f.detailReads, neighbors: f.neighborReads }
    t.diagnostic(JSON.stringify(result))
    assert.deepEqual(result, { end: true, previous: true, position: '第 2 条 · 已载入 2 条',
      exits: ['back', 'back'], toasts: ['未能返回回忆列表，请重试'], reads: ['first', 'second'], neighbors: [] })
  })
}

test('第414轮 编译原文同日面板可直达发生日完整时间线', async t => {
  const render = renderCompiledPage('moment-detail')
  const origin = round371Post('round414-origin', { content: '合成补记原文' })
  const other = round371Post('round414-other', { content: '合成同日另一条原文' })
  const routes = []
  const finalRow = round371Post('a-round414-final')
  const rows = [origin, other, finalRow,
    ...Array.from({ length: 39 }, (_, i) => round371Post(`b-round414-${i}`)),
    round371Post('publish-day', { momentDate: '2026-01-02' }),
    round371Post('previous-year', { momentDate: '2024-12-31' }),
    round371Post('auto', { kind: 'system' }),
  ]
  let reads = 0
  const f = mountSameDayDetail(t, rows, {
    navigateTo: request => routes.push(request),
    intercept(action, payload, respond) {
      if (payload.dayMemoryDate && ++reads === 2) return { ok: false, error: '合成当天时间线读取失败' }
      return respond()
    },
  })
  const { page } = f
  const options = route => Object.fromEntries(new URL(route.url, 'https://local.test').searchParams)
  const tree = instance => render(instance.data)
  const find = (instance, handler, id) => findTap(tree(instance), handler, id === undefined ? undefined : 'id', id)
  const press = (instance, node) => dispatchCompiled(instance, node, 'bindtap')
  await page.onLoad({ id: origin._id })
  assert.equal(find(page, 'onOpenSameDayTimeline'), undefined)
  await tap(page, tree(page), 'onToggleSameDayMemories')
  assert.equal(f.dayReads().length, 1)
  assert.ok(find(page, 'onOpenSameDayMemory', other._id))
  const shortcut = find(page, 'onOpenSameDayTimeline')
  t.diagnostic(`原文同日面板时间线入口 ${Number(Boolean(shortcut))}，按日面板读取 ${f.dayReads().length} 次`)
  assert.match(compiledText371(shortcut ?? {}), /查看当天时间线/)

  await tap(page, tree(page), 'onToggleSameDayMemories')
  await tap(page, tree(page), 'onToggleSameDayMemories')
  press(page, shortcut)
  assert.equal(routes.length, 0)
  const activeShortcut = find(page, 'onOpenSameDayTimeline')
  press(page, activeShortcut)
  press(page, activeShortcut)
  assert.equal(routes.length, 1)
  routes[0].fail({ errMsg: 'navigateTo:fail synthetic' })
  assert.equal(f.toasts.at(-1), '未能打开当天时间线，请重试')
  press(page, activeShortcut)
  assert.equal(routes.length, 2)
  routes[0].complete({ errMsg: 'navigateTo:fail late' })
  press(page, activeShortcut)
  assert.equal(routes.length, 2)
  const listRoute = routes[1]
  assert.equal(new URL(listRoute.url, 'https://local.test').pathname, '/pages/moment-detail/moment-detail')
  assert.deepEqual(options(listRoute), { sameDayTimeline: round371Date })
  listRoute.success({})
  page.onHide()

  const timeline = f.mountDetail()
  t.after(() => { if (timeline.bootState !== 'unloaded') timeline.onUnload() })
  await timeline.onLoad(options(listRoute))
  await timeline.onShow()
  assert.match(compiledText371(tree(timeline)), /当天时间线 · 2025-12-31/)
  const retry = find(timeline, 'onLoadSameDayMemories')
  assert.match(compiledText371(retry), /点此重试/)
  await Promise.all([press(timeline, retry), press(timeline, retry)])
  assert.ok(find(timeline, 'onOpenSameDayMemory', origin._id))
  assert.equal(find(timeline, 'onOpenSameDayMemory', finalRow._id), undefined)
  for (const id of ['publish-day', 'previous-year', 'auto']) assert.equal(find(timeline, 'onOpenSameDayMemory', id), undefined)
  await tap(timeline, tree(timeline), 'onLoadSameDayMemories')
  assert.ok(find(timeline, 'onOpenSameDayMemory', finalRow._id))
  assert.equal(timeline.data.sameDayMemories.items.length, 42)
  assert.equal(find(timeline, 'onLoadSameDayMemories'), undefined)

  const row = find(timeline, 'onOpenSameDayMemory', other._id)
  press(timeline, row)
  press(timeline, row)
  await tap(timeline, tree(timeline), 'onBackFromSameDayTimeline')
  assert.deepEqual(f.exits, [], 'return must wait for the pending forward transition')
  assert.equal(routes.length, 3)
  const detailRoute = routes[2]
  const channel = new EventEmitter()
  const otherPage = f.mountDetail(channel)
  t.after(() => { if (otherPage.bootState !== 'unloaded') otherPage.onUnload() })
  timeline.onHide()
  const opening = otherPage.onLoad(options(detailRoute))
  detailRoute.success({ eventChannel: channel })
  await opening
  assert.equal(otherPage.dayMemoryContext.date, round371Date)
  assert.match(compiledText371(tree(otherPage)), /合成同日另一条原文/)

  const back = find(otherPage, 'onBackFromSameDayTimeline')
  assert.match(compiledText371(back), /返回当天时间线/)
  f.onBack(() => { throw new Error('合成返回失败') })
  await press(otherPage, back)
  assert.equal(f.toasts.at(-1), '未能返回当天时间线，请重试')
  f.onBack(async () => { otherPage.onHide(); otherPage.onUnload(); await timeline.onShow() })
  await press(otherPage, back)
  assert.equal(timeline.data.sameDayMemories.items.length, 42)
  press(timeline, row)
  assert.equal(routes.length, 3)
  f.onBack(async () => { timeline.onHide(); timeline.onUnload(); await page.onShow() })
  await tap(timeline, tree(timeline), 'onBackFromSameDayTimeline')
  assert.equal(page.data.item.id, origin._id)
  openDetailMore(page, render)
  assert.equal(find(page, 'onToggleSameDayMemories').attr.ariaExpanded, true)
  assert.ok(find(page, 'onOpenSameDayMemory', other._id))
  press(page, activeShortcut)
  assert.equal(routes.length, 3)
  assert.deepEqual(f.exits, ['back', 'back', 'back'])
  assert.deepEqual(f.dayReads().map(read => read.dayMemoryDate), Array(4).fill(round371Date))
  t.diagnostic('当天完整列表 42 条，面板与两次首屏尝试及一次翻页共 4 次确切日期读取，往返新增 0 次。')
})

test('第450轮 普通回忆连续翻页时空回执和错条回执各可原位重试', async t => {
  const second = neighbors.nextId
  const third = 'third-moment'
  const ids = [route.id, second, third]
  let secondReads = 0
  const f = mount({
    async invokeCloud(action, { momentId }) {
      assert.equal(action, 'getMoment')
      if (momentId === second) {
        if (++secondReads === 1) return { ok: true }
        if (secondReads === 2) return { ok: true, data: moment('other-moment') }
      }
      return { ok: true, data: moment(momentId, 'A', [`https://media.test/${momentId}.jpg`]) }
    },
    async getNeighbors(id) {
      const index = ids.indexOf(id)
      return { index: index + 1, total: ids.length, prevId: ids[index - 1], nextId: ids[index + 1] }
    },
    listComments: async id => id === route.id ? [{ id: 'partner-comment', content: '合成留言', authorRole: 'A' }] : [],
    resolveCloudUrls: async ids => Object.fromEntries(ids.map(id => [id, id])),
  })
  const { page } = f
  const render = renderCompiledPage('moment-detail')
  const tree = () => render(page.data)
  f.launch().resolve(ready)
  await page.onLoad({ id: route.id })
  t.after(() => page.onUnload())
  const next = findTap(openDetailMore(page, render), 'onTapNext', 'neighbor-id', second)
  const stateAfterFailure = () => ({ id: page.data.item.id, next: page.data.nextId,
    status: page.data.neighborNavigationStatus, neighborReads: f.neighborReads.length,
    comment: page.data.comments[0]?.id, likeCount: page.data.likeCount,
    retryText: compiledText371(tree()).includes('未能打开相邻回忆，可再次点翻页重试') })
  await dispatchCompiled(page, next, 'bindtap')
  const empty = stateAfterFailure()
  await tap(page, tree(), 'onTapNext', 'neighbor-id', second)
  const wrong = stateAfterFailure()
  const expected = { id: route.id, next: second, status: 'error', neighborReads: 1,
    comment: 'partner-comment', likeCount: 1, retryText: true }
  t.diagnostic(JSON.stringify({ empty, wrong }))
  assert.deepEqual(empty, expected)
  assert.deepEqual(wrong, expected)
  await tap(page, tree(), 'onTapNext', 'neighbor-id', second)
  await dispatchCompiled(page, next, 'bindtap')
  assert.equal(page.data.item.id, second)
  await tap(page, tree(), 'onTapNext', 'neighbor-id', third)
  assert.equal(page.data.item.id, third)
  assert.deepEqual(f.detailReads, [route.id, second, second, second, third])
  assert.deepEqual(f.neighborReads.map(([id]) => id), ids)
  t.diagnostic(`恢复后读取顺序 ${f.detailReads.join(' → ')}，旧按钮无额外读取`)
})

test('第450轮 从同日时间线打开伴侣回忆，读完留言后可就地返回原列表', async t => {
  const source = round371Post('round450-partner', { authorRole: 'A', content: '合成伴侣原文' })
  const other = round371Post('round450-neighbor', { content: '合成同日邻条' })
  const routes = []
  const f = mountSameDayDetail(t, [source, other], {
    navigateTo: request => routes.push(request),
    listComments: async () => Array.from({ length: 15 }, (_, index) => ({
      id: `nested-comment-${index}`, content: `合成留言 ${index}`, authorRole: 'A',
    })),
  })
  const render = renderCompiledPage('moment-detail')
  const tree = page => render(page.data)
  const timeline = f.page
  await flush()
  await timeline.onLoad({ sameDayTimeline: round371Date })
  await tap(timeline, tree(timeline), 'onOpenSameDayMemory', 'id', source._id)
  assert.equal(routes.length, 1)
  const route = Object.fromEntries(new URL(routes[0].url, 'https://local.test').searchParams)
  const channel = new EventEmitter()
  const detail = f.mountDetail(channel)
  t.after(() => { if (detail.bootState !== 'unloaded') detail.onUnload() })
  timeline.onHide()
  const opened = detail.onLoad(route)
  routes[0].success({ eventChannel: channel })
  await opened
  const flatten = node => typeof node === 'object' ? [node, ...(node.children ?? []).flatMap(flatten)] : []
  const nodes = flatten(tree(detail))
  const lastComment = nodes.findIndex(node => node.children?.includes('合成留言 14'))
  assert.ok(lastComment >= 0)
  const back = nodes.slice(lastComment + 1).find(node => node.attr?.bindtap === 'onBackFromSameDayTimeline')
  t.diagnostic(`读到第 15 条留言后，返回原列表入口 ${Number(Boolean(back))} 个`)
  assert.match(compiledText371(back ?? {}), /返回当天时间线/)
  const press = () => dispatchCompiled(detail, back, 'bindtap')
  const pending = deferred()
  f.onBack(() => pending.promise)
  const failing = press()
  await press()
  assert.deepEqual(f.exits, ['back'])
  pending.reject(new Error('synthetic return failure'))
  await failing
  assert.equal(f.toasts.at(-1), '未能返回当天时间线，请重试')
  assert.equal(detail.data.item.id, source._id)
  assert.match(compiledText371(tree(detail)), /合成留言 14/)
  f.onBack(async () => { detail.onHide(); detail.onUnload(); await timeline.onShow() })
  await press()
  assert.ok(findTap(tree(timeline), 'onOpenSameDayMemory', 'id', source._id))
  assert.ok(findTap(tree(timeline), 'onOpenSameDayMemory', 'id', other._id))
  assert.deepEqual(f.exits, ['back', 'back'])
  assert.equal(f.dayReads().length, 1)
  assert.equal(f.detailReads.length, 1)
  t.diagnostic('一次返回导航失败后可原位重试，原列表读取仍为 1 次，旧详情不额外读取')
})

test('缺少路由 id 时结束加载，显示和重试都不发起请求', async () => {
  const f = mount()
  await f.page.onLoad({ tag: route.tag })
  await f.page.onShow()
  await f.page.onRetry()
  assert.equal(f.page.data.loading, false)
  assert.equal(f.page.data.found, false)
  assert.deepEqual(f.detailReads, [])
  assert.deepEqual(f.requests, [])
  assert.equal(f.bootWaits(), 0)
})
