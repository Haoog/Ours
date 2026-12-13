const assert = require('node:assert/strict')
const { execFileSync } = require('node:child_process')
const { createHash } = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const test = require('node:test')
const ts = require('typescript')
const { loadCloud, post } = require('./verify-map-boundaries.cjs')

const root = path.join(__dirname, '../miniprogram')
const sources = new Map()
const tick = () => new Promise(resolve => setImmediate(resolve))
const ids = page => Array.from(page.data.rows.filter(row => row.type === 'moment'), row => row.scene.id)
const pageIds = page => page.items.map(row => row.id)
const timestamp = Date.UTC(2024, 9, 12, 8)
const makePost = (id, fields) => post(id, 30, 121, {
  content: '周末 [A]', tag: 'travel', authorRole: 'B', createdAt: timestamp, ...fields,
})
const fixture = (length = 21) => Array.from({ length }, (_, i) => makePost(String(i + 1).padStart(2, '0')))
const emptyDayPage = ({ date }) => ({ ok: true, data: { date, timelineVersion: 0, items: [], nextCursor: null } })

function setup(rows, {
  legacy = false, legacyPreview = false, beforeSearch, beforeList, transport, sign, memberB,
  failRead, comments = [], likes = [], mergeReads = false, now, cloudOptions,
} = {}) {
  const cloud = loadCloud(rows, comments, { sign, memberB, failRead, likes, ...cloudOptions })
  const calls = []
  const listCalls = []
  const toasts = []
  const navigation = []
  const navOptions = []
  const cloudActions = []
  const scrolls = []
  const session = { status: 'ready', openid: 'owner', coupleId: 'space', role: 'A', couple: { memberA: {}, startDate: '2020-01-01' } }
  let page
  let pulls = 0
  const mocks = {
    'services/session': {
      coupleId: () => session.coupleId, getSession: () => session, requireSession: () => session,
      captureCoupleWriteSession: () => ({ getCurrent: () => session }),
    },
    'services/upload-cleanup': {},
    'services/page-boot': { ensureCloudReadyState: async () => 'ready' },
    'services/theme': { getThemeStyle: () => '', getThemeId: () => '', syncTheme() {} },
  }
  const wx = {
    getStorageSync() { return '' },
    navigateTo: options => { navigation.push(options.url); navOptions.push(options) },
    vibrateShort() {},
    switchTab: ({ success }) => success?.({ errMsg: 'switchTab:ok' }),
    pageScrollTo: options => scrolls.push(options),
    showToast: ({ title }) => toasts.push(title),
    stopPullDownRefresh: () => { pulls++ },
    cloud: {
      async callFunction({ name, data: { action, payload } }) {
        assert.equal(name, 'ours')
        cloudActions.push(action)
        if (action === 'searchMoments' || action === 'listMoments') {
          const requests = action === 'searchMoments' ? calls : listCalls
          const beforeRequest = action === 'searchMoments' ? beforeSearch : beforeList
          const request = structuredClone(payload)
          requests.push(request)
          const failure = await beforeRequest?.(request, requests.length)
          if (failure) return { result: { ok: false, error: failure } }
        }
        const override = await transport?.(action, payload)
        if (override) return { result: override }
        const options = structuredClone(payload)
        if (legacy) delete options.cursor
        if (legacyPreview) delete options.recentPreview
        return { result: structuredClone(await cloud.invoke(action, options)) }
      },
    },
  }
  let compDef
  const compContext = vm.createContext({
    wx, App() {}, Page: definition => { page = definition }, Component: definition => { compDef = definition }, console, clearTimeout,
    ...(now ? { Date: class extends Date {
      constructor(...args) { super(...(args.length ? args : [now()])) }
      static now() { return now() }
    } } : {}),
    ...(mergeReads ? { getCurrentPages: () => [page] } : {}),
    setTimeout: (callback, delay) => {
      const timer = setTimeout(callback, delay)
      return delay > 0 ? timer.unref() : timer
    },
  })
  const modules = new Map()
  function load(name) {
    if (Object.hasOwn(mocks, name)) return mocks[name]
    if (modules.has(name)) return modules.get(name)
    if (!sources.has(name)) {
      const text = fs.readFileSync(path.join(root, `${name}.ts`), 'utf8')
      const { outputText } = ts.transpileModule(text, {
        compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
      })
      sources.set(name, new vm.Script(`(function(require, exports) {${outputText}\n})`, { filename: name }))
    }
    const exports = {}
    modules.set(name, exports)
    sources.get(name).runInContext(compContext)(id => load(path.posix.join(path.posix.dirname(name), id)), exports)
    return exports
  }
  load('pages/moments/moments')
  const momentsPage = page
  load('subpages/map/components/embedded-map/embedded-map')
  const embeddedMap = {
    properties: Object.fromEntries(Object.entries(compDef.properties).map(([k, v]) => [k, structuredClone(v.value)])),
    data: structuredClone(compDef.data),
    setData(patch, callback) {
      for (const [key, value] of Object.entries(patch)) {
        const row = /^mapPlaceChips\[(\d+)\]$/.exec(key)
        if (row) this.data.mapPlaceChips[Number(row[1])] = value
        else this.data[key] = value
      }
      callback?.()
    },
    triggerEvent(name, detail) {
      const events = {
        ready: 'onEmbeddedMapReady', read: 'onEmbeddedMapRead', placeselect: 'onEmbeddedMapPlaceSelect',
        openfootprint: 'onEmbeddedMapOpenFootprint', openplace: 'onEmbeddedMapOpenPlace',
        openstory: 'onEmbeddedMapOpenStory', recordvisit: 'onEmbeddedMapRecordVisit', compose: 'onTapCompose',
      }
      if (events[name] && typeof momentsPage[events[name]] === 'function') momentsPage[events[name]]({ detail })
    },
    ...compDef.methods,
    _attached: false,
    syncFromHost() {
      const prev = { ...this.properties }
      this.properties.active = momentsPage.data.bootState === 'ready' && momentsPage.data.viewMode === 'map'
      this.properties.themeId = momentsPage.data.themeId
      this.properties.deletedMoments = momentsPage.data.deletedMoments
      this.properties.refreshToken = momentsPage.data.embeddedMapRefreshToken
      this.properties.invalidateToken = momentsPage.data.embeddedMapInvalidateToken
      this.properties.checkToken = momentsPage.data.embeddedMapCheckToken
      this.properties.resetToken = momentsPage.data.embeddedMapResetToken
      this.properties.hideToken = momentsPage.data.embeddedMapHideToken
      this.properties.restorePlaceId = momentsPage.data.embeddedMapRestorePlaceId
      this.properties.restoreToken = momentsPage.data.embeddedMapRestoreToken
      this.properties.mountAttempt = momentsPage.data.embeddedMapAttempt
      if (!this._attached && momentsPage.data.embeddedMapActivated) {
        this._attached = true
        compDef.lifetimes.attached.call(this)
      } else if (this._attached) {
        if (this.properties.mountAttempt !== prev.mountAttempt) compDef.observers.mountAttempt.call(this, this.properties.mountAttempt)
        if (this.properties.active !== prev.active) compDef.observers.active.call(this, this.properties.active)
        if (this.properties.resetToken !== prev.resetToken) compDef.observers.resetToken.call(this, this.properties.resetToken)
        if (this.properties.invalidateToken !== prev.invalidateToken) compDef.observers.invalidateToken.call(this, this.properties.invalidateToken)
        if (this.properties.checkToken !== prev.checkToken) compDef.observers.checkToken.call(this, this.properties.checkToken)
        if (this.properties.refreshToken !== prev.refreshToken) compDef.observers.refreshToken.call(this, this.properties.refreshToken)
        if (this.properties.hideToken !== prev.hideToken) compDef.observers.hideToken.call(this, this.properties.hideToken)
        if (this.properties.restoreToken !== prev.restoreToken) compDef.observers.restoreToken.call(this, this.properties.restoreToken)
      }
    },
  }
  momentsPage.embeddedMap = embeddedMap
  momentsPage.selectComponent = selector => selector === '#embedded-map' ? embeddedMap : null
  // Query fixtures start with the filter choices available.
  momentsPage.data.timelineFiltersOpen = true
  if (mergeReads) load('services/cloud-api').registerCloudReadScope(() => ({
    key: 'space:owner', coupleId: 'space', isCurrent: () => true,
  }))
  momentsPage.setData = function (patch, callback) {
    for (const [key, value] of Object.entries(patch)) {
      const row = /^rows\[(\d+)\](?:\.(?:(scene)\.)?(\w+))?$/.exec(key)
      if (row && row[3]) (row[2] ? this.data.rows[row[1]].scene : this.data.rows[row[1]])[row[3]] = value
      else if (row) this.data.rows[Number(row[1])] = value
      else if (key === 'albumWindow.top' || key === 'albumWindow.bottom') this.data.albumWindow[key.split('.')[1]] = value
      else if (key.startsWith('albumViewer.')) this.data.albumViewer[key.split('.')[1]] = value
      else if (key.startsWith('expandedTexts.')) this.data.expandedTexts[key.slice('expandedTexts.'.length)] = value
      else this.data[key] = value
    }
    embeddedMap.syncFromHost()
    callback?.()
  }
  momentsPage.setData({ bootState: 'ready' })
  const listState = load('services/moments-list-state')
  const { feedCacheKey, prefetchMomentsFeed } = load('services/moments-feed-cache')
  const { listMomentsPage, listMomentsRecent } = load('services/store')
  const { listMapPlaces } = load('subpages/map/map-store')
  return {
    cloud, page: momentsPage, calls, listCalls, toasts, pulls: () => pulls, listState, listMomentsPage, listMomentsRecent, navigation,
    cloudActions, scrolls, listMapPlaces, wx, session, navOptions,
    timeline: load('utils/moments-timeline'),
    store: load('services/store'), detailStore: load('pages/moment-detail/detail-store'),
    setStartDate(startDate) { session.couple.startDate = startDate },
    openHome() {
      load('pages/home/home')
      page.setData = function (patch, callback) { Object.assign(this.data, patch); callback?.() }
      return page
    },
    async openDetail(eventChannel) {
      const params = new URL(navigation.at(-1), 'https://app.test').searchParams
      modules.delete('pages/moment-detail/moment-detail')
      load('pages/moment-detail/moment-detail')
      const detail = page
      detail.setData = function (patch, callback) { Object.assign(this.data, patch); callback?.() }
      if (eventChannel) detail.getOpenerEventChannel = () => eventChannel
      await detail.onLoad(Object.fromEntries(params))
      return detail
    },
    prefetch(options) {
      listState.markMomentsListStale()
      prefetchMomentsFeed(feedCacheKey(), () => listMomentsPage({ limit: 20, skip: 0, ...options }))
    },
    seedCachedFeed(response) {
      prefetchMomentsFeed(feedCacheKey(), async () => response)
    },
  }
}

test('同版回忆、合辑和足迹跨北京时间午夜重新读取并显示拆封胶囊', async () => {
  const yesterday = '2026-11-20'
  const today = '2026-11-21'
  let time = Date.parse('2026-11-20T15:59:59.500Z')
  const now = () => time
  const id = 'midnight-capsule'
  const requests = []
  const run = setup([makePost(id, { unlockDate: today, content: '午夜拆封的原文' })], {
    now, cloudOptions: { hasCapsules: true, now },
    transport: (action, payload) => { requests.push({ action, ...structuredClone(payload) }) },
  })
  const { page, listMapPlaces } = run
  const readMap = () => listMapPlaces({ deferCoverUrls: true })
  await page.onShow()
  const collections = await page.readCollections(page.currentLikeOwner(), false)
  const map = await readMap()
  assert.equal(page.timelineCachedDate, yesterday)
  assert.equal(page.rawMoments.find(row => row.id === id).capsuleLocked, true)
  assert.equal(collections.places.length, 0)
  assert.equal(map.places.length, 0)
  assert.equal(map.cachedDate, yesterday)
  assert.strictEqual(await page.readCollections(page.currentLikeOwner(), false), collections)
  assert.strictEqual(await readMap(), map)

  time += 1_000
  await page.refresh(true, false, 0, true)
  const openCollections = await page.readCollections(page.currentLikeOwner(), false)
  const openMap = await readMap()
  assert.equal(page.timelineCachedDate, today)
  assert.equal(page.rawMoments.find(row => row.id === id).content, '午夜拆封的原文')
  assert.ok(openCollections.places.some(place => place.coverId === id))
  assert.ok(openMap.places.some(place => place.latestMomentId === id))
  assert.equal(openMap.cachedDate, today)
  for (const action of ['listMoments', 'listMomentCollections', 'listMapPlaces']) {
    const input = requests.findLast(call => call.action === action)
    assert.equal(input.expectedTimelineVersion, 0, action)
    assert.equal(input.expectedDate, yesterday, action)
  }
  page.onUnload()
})

const checkinMarker = { kind: 'system', systemKind: 'checkin' }
const asMoment = ({ _id, ...row }) => ({ id: _id, ...row })

test('第201轮 B组：云端仍可读签到原文，新客户端拦截旧详情链接', async () => {
  const rows = [makePost('auto', checkinMarker), makePost('manual', { systemKind: 'checkin', images: ['manual.jpg'] })]
  const old = process.env.OURS_PREVIOUS_CLOUD_REF ? previousCloud(rows) : null
  const { cloud, store, navigation, openDetail } = setup(rows, { transport: old?.invoke })
  const raw = await (old ?? cloud).invoke('getMoment', { momentId: 'auto' })
  assert.equal(raw.data.systemKind, 'checkin')
  navigation.push('/pages/moment-detail/moment-detail?id=auto&fromShare=1')
  const detail = await openDetail()
  assert.equal(detail.data.found, false)
  assert.equal(detail.data.canEdit, false)
  assert.equal(detail.onShareAppMessage().path, '/pages/moments/moments')
  assert.equal(await store.getMoment('auto'), null)
  assert.deepEqual(Array.from((await store.getMoment('manual')).images), ['manual.jpg'])
  await detail.onLoad({ id: 'manual' })
  assert.equal(detail.data.found, true)
  assert.equal(detail.onShareAppMessage().path, '/pages/moment-detail/moment-detail?id=manual')
})

test('第201轮 B组：冻结旧云的列表、统计、那年今日、合辑、足迹及邻条已排除签到', {
  skip: !process.env.OURS_PREVIOUS_CLOUD_REF && 'Set OURS_PREVIOUS_CLOUD_REF to run the frozen cloud fixture',
}, async () => {
  const today = new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 10)
  const date = `${Number(today.slice(0, 4)) - 4}${today.slice(4)}`
  const rows = [makePost('a', { momentDate: date }), makePost('z', { momentDate: date, images: ['manual.jpg'] }),
    makePost('m', { ...checkinMarker, momentDate: date })]
  const old = previousCloud(rows)
  const { store, detailStore, listMapPlaces } = setup(rows, { transport: old.invoke })
  const first = await store.listMomentsPage({ limit: 1, cursor: null })
  assert.deepEqual({ ids: Array.from(first.items, item => item.id), total: first.total, more: first.hasMore, cursor: { ...first.nextCursor } },
    { ids: ['z'], total: 2, more: true, cursor: { id: 'z', momentDate: date, createdAt: timestamp } })
  for (const options of [{ skip: 1 }, { cursor: first.nextCursor }]) {
    const last = await store.listMomentsPage({ ...options, limit: 1 })
    assert.deepEqual(Array.from(last.items, item => item.id), ['a'])
    assert.equal(last.total, 2)
    assert.equal(last.hasMore, false)
  }
  assert.deepEqual(Array.from((await store.listMomentsPage({ keyword: '周末' })).items, item => item.id), ['z', 'a'])
  const anniversary = await store.listMomentsPage({ dayMemoryDate: date, year: Number(date.slice(0, 4)), month: Number(date.slice(5, 7)) })
  assert.deepEqual(Array.from(anniversary.items, item => item.id), ['z', 'a'])
  assert.deepEqual(Array.from(await store.listMomentsRecent(), item => [item.id, item.coverSource]), [['z', 'manual.jpg'], ['a', '']])
  assert.deepEqual(Array.from(await store.getOnThisDayMoments(today), item => item.id).sort(), ['a', 'z'])
  assert.equal((await store.getMomentsBriefStats(true)).total, 2)
  const collections = await store.listMomentCollections()
  assert.equal(collections.tags[0].count, 2)
  assert.equal(collections.places[0].count, 2)
  const map = await listMapPlaces({ deferCoverUrls: true })
  assert.equal(map.places[0].momentCount, 2)
  assert.equal(map.places[0].latestMomentId, 'z')
  const neighbor = await detailStore.getMomentNeighbors('z')
  assert.deepEqual({ next: neighbor.nextId, index: neighbor.index, total: neighbor.total }, { next: 'a', index: 1, total: 2 })
})

for (const cursorMode of [false, true]) {
  test(`第201轮 B组：已缓存的签到首屏不会阻断${cursorMode ? '游标' : '偏移'}续页`, async () => {
    const hidden = asMoment(makePost('z', checkinMarker))
    const manual = asMoment(makePost('a', { images: ['manual.jpg'] }))
    const boundary = { id: hidden.id, momentDate: hidden.momentDate, createdAt: hidden.createdAt }
    const metadata = cursorMode ? { timelineVersion: 4 } : {}
    const { page, listCalls, seedCachedFeed } = setup([], {
      transport(action) {
        if (action === 'listMoments') return { ok: true, data: { ...metadata, items: [manual], total: 2, hasMore: false } }
      },
    })
    seedCachedFeed({ ...metadata, items: [hidden], total: 2, hasMore: true, ...(cursorMode ? { nextCursor: boundary } : {}) })
    await page.onShow()
    assert.deepEqual(ids(page), ['a'])
    assert.equal(listCalls.length, 1)
    assert.equal(listCalls[0].skip, 1)
    assert.deepEqual(listCalls[0].cursor, cursorMode ? boundary : undefined)
    assert.equal(page.data.total, 2)
    assert.equal(page.data.hasMore, false)
  })
}

test('第201轮 B组：兼容回包按双标记过滤，保留照片、旧字段形态及协议字段', async () => {
  const rows = [makePost('auto', checkinMarker), makePost('manual', { systemKind: 'checkin', images: ['manual.jpg'] }),
    makePost('old', { kind: undefined }), makePost('other', { kind: 'system' })].map(asMoment)
  const nextCursor = { id: 'auto', momentDate: rows[0].momentDate, createdAt: timestamp }
  const date = '2024-10-12'
  const { store } = setup([], {
    transport(action, payload) {
      if (action === 'getOnThisDay') return { ok: true, data: { date, timelineVersion: 5, nextCursor, items: rows } }
      if (payload.recentPreview) return { ok: true, data: rows }
      if (action === 'listMoments' || action === 'searchMoments') return { ok: true, data: {
        ...(payload.dayMemoryDate ? { matchedDate: date } : {}), items: rows, total: 80, timelineVersion: 5, hasMore: true, nextCursor,
      } }
    },
  })
  for (const page of [await store.listMomentsPage({ keyword: '周末', cursor: null }),
    await store.listMomentsPage({ dayMemoryDate: date }),
    await store.listMomentsPage({ locationKey: '30,121', locationPreview: true, cursor: null })]) {
    assert.deepEqual(Array.from(page.items, item => item.id), ['manual', 'old', 'other'])
    assert.deepEqual({ total: page.total, scanned: page.scannedCount, version: page.timelineVersion, more: page.hasMore, next: page.nextCursor },
      { total: 80, scanned: 4, version: 5, more: true, next: nextCursor })
  }
  const history = await store.getOnThisDayMoments(date)
  assert.deepEqual(Array.from(history.items, item => item.id), ['manual', 'old', 'other'])
  assert.deepEqual(history.nextCursor, nextCursor)
  const recent = await store.listMomentsRecent()
  assert.deepEqual(Array.from(recent, item => item.id), ['manual', 'old', 'other'])
  assert.equal(recent[0].coverSource, 'manual.jpg')
})

async function submit(page, keyword = ' 周末 [a] ') {
  page.onSearchInput({ detail: { value: keyword } })
  page.onSearchConfirm()
  await tick()
}

function setupRecentSearchComparison(options) {
  const [render] = renderPhotoFilterTemplates()
  const rows = [
    makePost('a-own', { content: '看海', authorRole: 'A', images: [] }),
    makePost('a-other', { content: '看海', authorRole: 'B', images: [] }),
    makePost('b-own', { content: '登山', authorRole: 'A', images: [] }),
    makePost('b-other', { content: '登山', authorRole: 'B', images: [] }),
  ]
  const run = setup(rows, { memberB: { openid: 'partner' }, ...options })
  const { page } = run
  const control = (handler, matches = () => true) => findRenderedNode(render(page.data), attr =>
    attr.bindtap === handler && matches(attr))
  page.setData({ timelineFiltersOpen: true })
  const focus = () => tapRendered(page, findRenderedNode(render(page.data), attr => attr.bindfocus === 'onSearchInputFocus'), 'bindfocus')
  const choice = label => control('onChooseRecentTimelineSearch', attr => !label || attr.ariaLabel === label)
  const enter = async (keyword, author) => {
    await submit(page, keyword)
    openTimelineFilters(render, page)
    await tapRendered(page, control('onPickTimelineAuthor', attr => attr['data-author'] === author))
  }
  return { ...run, control, choice, enter, render, focus }
}

const recentSearchA = '切回「看海」 · 我'
const recentSearchB = '切回「登山」 · TA'

async function checkRecentSearchActions(run, buttons, clear = false) {
  const { page, calls, listCalls, cloudActions, cloud } = run
  const snapshot = () => {
    const { recentSearchChoices, recentSearchRevision, hasRecentSearches, ...feed } = page.data
    return structuredClone({ feed, recentSearchChoices, recentSearchRevision, hasRecentSearches, history: page.recentTimelineSearches })
  }
  const before = snapshot()
  const counts = () => ({ searches: calls.length, lists: listCalls.length, queries: cloud.queries.length, cloud: cloudActions.length })
  const beforeCalls = counts()
  for (const button of buttons) await tapRendered(page, button)
  await tick()
  assert.deepEqual(snapshot(), clear ? {
    ...before, recentSearchChoices: [], recentSearchRevision: before.recentSearchRevision + 1,
    hasRecentSearches: false, history: [],
  } : before)
  assert.deepEqual(counts(), beforeCalls, '新增查找、列表、数据库查询和全部云调用（含写入）均为 0')
}

test('第367轮 单条最近查找可就地清除，保留关键词、筛选和结果', async t => {
  const run = setupRecentSearchComparison()
  const { page, control, choice, focus } = run
  const clearButton = () => control('onClearRecentTimelineSearches', attr => attr.ariaLabel === '清除最近查找')
  t.after(() => page.onUnload())
  await page.onShow()
  assert.equal(clearButton(), undefined)
  await submit(page, '看海')
  assert.equal(clearButton(), undefined, '未记入历史的查找没有清除入口')
  await tapRendered(page, control('onPickTimelineAuthor', attr => attr['data-author'] === 'me'))
  assert.deepEqual(ids(page), ['a-own'])
  assert.equal(page.data.submittedKeyword, '看海')
  assert.equal(page.data.authorFilter, 'me')
  assert.equal(page.recentTimelineSearches.length, 1)
  assert.equal(choice(), undefined, '当前组合无需切回')
  assert.equal(clearButton(), undefined, '未聚焦时不显示历史控件')
  focus()
  const stale = clearButton()
  assert.ok(stale)
  page.onSearchInput({ detail: { value: '稍后再查' } })
  assert.equal(clearButton(), undefined)
  await checkRecentSearchActions(run, [stale])
  await tapRendered(page, control('onRestoreSearchInput'))
  focus()
  await checkRecentSearchActions(run, [clearButton()], true)
  assert.equal(clearButton(), undefined)
})

test('第367轮 迟到的清除和切回事件无法改变重建或换空间后的历史', async t => {
  const run = setupRecentSearchComparison({
    transport(action, payload) {
      if (action !== 'searchMoments' || payload.coupleId !== 'next-space') return
      const item = asMoment(makePost('next-result', {
        coupleId: payload.coupleId, content: payload.keyword, authorRole: payload.authorFilter === 'partner' ? 'B' : 'A',
      }))
      return { ok: true, data: { items: [item], total: 1, hasMore: false, timelineVersion: 0 } }
    },
  })
  const { page, calls, session, control, choice, enter, focus } = run
  const clearButton = () => control('onClearRecentTimelineSearches')
  const rebuild = async () => {
    await enter('看海', 'me')
    await enter('登山', 'partner')
    focus()
    assert.ok(choice(recentSearchA))
    assert.ok(clearButton())
  }
  t.after(() => page.onUnload())
  await page.onShow()
  await rebuild()
  assert.deepEqual(ids(page), ['b-other'])
  const oldButtons = [clearButton(), choice(recentSearchA)]
  await checkRecentSearchActions(run, [oldButtons[0]], true)
  assert.equal(choice(), undefined)
  assert.equal(clearButton(), undefined)
  await checkRecentSearchActions(run, oldButtons)

  await rebuild()
  const rebuiltButtons = [clearButton(), choice(recentSearchA)]
  assert.equal(rebuiltButtons[1].attr['data-search-key'], oldButtons[1].attr['data-search-key'])
  assert.notEqual(rebuiltButtons[0].attr['data-search-revision'], oldButtons[0].attr['data-search-revision'])
  await checkRecentSearchActions(run, oldButtons)

  page.onToggleSearchBar()
  assert.equal(page.data.searchBarOpen, false)
  session.coupleId = 'next-space'
  await checkRecentSearchActions(run, rebuiltButtons)
  page.onHide()
  await page.onShow()
  assert.equal(page.data.searchBarOpen, null)
  assert.deepEqual(ids(page), ['next-result'])
  assert.equal(page.recentTimelineSearches.length, 0)
  assert.equal(choice(), undefined)
  assert.equal(clearButton(), undefined)
  await checkRecentSearchActions(run, rebuiltButtons)

  await rebuild()
  assert.equal(choice(recentSearchA).attr['data-search-key'], rebuiltButtons[1].attr['data-search-key'])
  await checkRecentSearchActions(run, [...oldButtons, ...rebuiltButtons])
  const beforeSwitch = calls.length
  await tapRendered(page, choice(recentSearchA))
  assert.deepEqual(calls.slice(beforeSwitch).map(call => [call.coupleId, call.keyword, call.authorFilter]), [['next-space', '看海', 'me']])
  assert.deepEqual(ids(page), ['next-result'])
  focus()
  await checkRecentSearchActions(run, [clearButton()], true)
  assert.equal(clearButton(), undefined)
})

test('第352轮 同页交替比较两组关键词和作者', async t => {
  const { page, calls, listCalls, cloudActions, choice, enter, focus } = setupRecentSearchComparison()
  t.after(() => page.onUnload())
  await page.onShow()
  const trace = []
  const steps = [
    { perform: () => enter('看海', 'me'), actions: 3 },
    { perform: () => enter('登山', 'partner'), actions: 3 },
    { perform: () => { focus(); return tapRendered(page, choice(recentSearchA)) }, actions: 2 },
    { perform: () => { focus(); return tapRendered(page, choice(recentSearchB)) }, actions: 2 },
  ]
  for (const { perform, actions } of steps) {
    const beforeSearch = calls.length
    const beforeList = listCalls.length
    const beforeCloud = cloudActions.length
    await perform()
    trace.push({ actions, searches: calls.slice(beforeSearch).map(call => [call.keyword, call.authorFilter ?? '']),
      lists: listCalls.length - beforeList, cloud: cloudActions.slice(beforeCloud), ids: ids(page) })
  }
  t.diagnostic(JSON.stringify(trace))
  const expected = [
    [3, [['看海', ''], ['看海', 'me']], ['a-own']],
    [3, [['登山', 'me'], ['登山', 'partner']], ['b-other']],
    [2, [['看海', 'me']], ['a-own']],
    [2, [['登山', 'partner']], ['b-other']],
  ]
  assert.deepEqual(trace, expected.map(([actions, searches, ids]) => ({ actions, searches, lists: 0,
    cloud: Array(searches.length).fill('searchMoments'), ids })))
  assert.equal(choice(recentSearchB), undefined, '不展示当前条件')
  assert.equal(page.data.recentSearchChoices.length, 2)
})

test('第352轮 未提交草稿和详情回程优先于最近查找', async t => {
  const run = setupRecentSearchComparison()
  const { page, calls, listCalls, choice, enter, control, render, scrolls, wx, navigation, focus } = run
  t.after(() => page.onUnload())
  await page.onShow()
  await enter('看海', 'me')
  await enter('登山', 'partner')
  focus()
  const stale = choice(recentSearchA)
  const reads = () => calls.length + listCalls.length
  const before = reads()
  page.onSearchInput({ detail: { value: ' 下次再找 ' } })
  assert.equal(choice(), undefined)
  await tapRendered(page, stale)
  assert.equal(page.data.searchKeyword, ' 下次再找 ')
  assert.equal(page.data.submittedKeyword, '登山')
  let offset = 70
  page.onPageScroll({ scrollTop: offset })
  page.measureTimeline = async () => ({ scrollTop: offset, cards: [{ dataset: { id: 'b-other' }, top: 20 - offset, bottom: 120 - offset }] })
  wx.pageScrollTo = options => { scrolls.push(options); offset = options.scrollTop }
  tapRendered(page, renderedTimelineCard(render(page.data), 'b-other'))
  assert.equal(navigation.length, 1)
  page.onHide()
  const detail = await run.openDetail()
  assert.equal(detail.data.item.id, 'b-other')
  detail.onUnload()
  offset = 0
  await page.onShow()
  assert.deepEqual({ input: page.data.searchKeyword, ids: ids(page), offset, reads: reads() - before },
    { input: ' 下次再找 ', ids: ['b-other'], offset: 70, reads: 0 })
  assert.deepEqual(scrolls.map(scroll => scroll.scrollTop), [70])
  assert.equal(choice(), undefined)
  await tapRendered(page, control('onRestoreSearchInput'))
  focus()
  const ready = choice(recentSearchA)
  assert.ok(ready)
  page.onSearchInput({ detail: { value: '登山 ' } })
  await tapRendered(page, ready)
  assert.equal(reads(), before, '旧输入版本的按钮不提交搜索')
  await tapRendered(page, choice(recentSearchA))
  assert.deepEqual(ids(page), ['a-own'])
  assert.equal(reads(), before + 1)
  t.diagnostic(JSON.stringify({ ignoredReads: 0, returnOffset: 70, switchReads: 1 }))
})

test('第352轮 浏览合辑期间列表更新，回原列表仍可切回另一组', async t => {
  const { page, calls, listCalls, listState, choice, enter, render, scrolls, focus } = setupRecentSearchComparison()
  t.after(() => page.onUnload())
  await page.onShow()
  await enter('看海', 'me')
  await enter('登山', 'partner')
  focus()
  assert.ok(choice(recentSearchA))
  page.onPageScroll({ scrollTop: 70 })
  switchTimelineTab(render, page, 'collections')
  await tick()
  page.onHide()
  listState.markMomentsListStale()
  await page.onShow()
  assert.equal(choice(), undefined)
  page.onPageScroll({ scrollTop: 20 })
  const beforeReturn = calls.length + listCalls.length
  switchTimelineTab(render, page, 'timeline')
  await tick()
  assert.deepEqual(ids(page), ['b-other'])
  assert.deepEqual(scrolls.map(scroll => scroll.scrollTop), [70])
  assert.equal(calls.length + listCalls.length, beforeReturn + 1)
  assert.equal(choice(), undefined)
  focus()
  assert.ok(choice(recentSearchA))
  t.diagnostic(JSON.stringify({ returnOffset: 70, returnReads: 1, choiceVisible: true }))
})

test('第352轮 换空间及切回后不重现原空间最近查找', async t => {
  const run = setupRecentSearchComparison({
    transport(action, payload) {
      if (action === 'searchMoments' && payload.coupleId === 'next-space') {
        return { ok: true, data: { items: [], total: 0, hasMore: false, timelineVersion: 0 } }
      }
    },
  })
  const { page, calls, session, choice, enter, focus } = run
  t.after(() => page.onUnload())
  await page.onShow()
  await enter('看海', 'me')
  await enter('登山', 'partner')
  focus()
  const stale = choice(recentSearchA)
  const before = calls.length
  session.coupleId = 'next-space'
  await tapRendered(page, stale)
  assert.equal(calls.length, before, '页面完成空间核对前就拒绝旧选择')
  for (const coupleId of ['next-space', 'space']) {
    page.onHide()
    session.coupleId = coupleId
    const beforeShow = calls.length
    await page.onShow()
    assert.deepEqual(calls.slice(beforeShow).map(call => call.coupleId), [coupleId])
    assert.deepEqual(ids(page), coupleId === 'space' ? ['b-other'] : [])
    assert.equal(choice(), undefined)
    const beforeReplay = calls.length
    await tapRendered(page, stale)
    assert.equal(calls.length, beforeReplay)
  }
  t.diagnostic(JSON.stringify({ oldChoiceReads: 0, choicesAfterSpaceChange: 0, choicesAfterReturningToSpace: 0 }))
})

for (const prefetched of [false, true]) {
  for (const remove of [false, true]) {
    test(`默认时间线${prefetched ? '复用发布预取' : '冷启动'}后${remove ? '删除' : '插入'}顶部，续页保留原第 21 条`, async () => {
      const rows = fixture(prefetched ? 20 : 21)
      const { page, cloud, listCalls, prefetch } = setup(rows)
      if (prefetched) {
        await page.onShow()
        rows.push(makePost('21'))
        prefetch({ cursor: null })
        await tick()
      }
      await page.onShow()
      const first = ids(page)
      const firstPageRequests = prefetched ? 2 : 1
      assert.equal(listCalls.length, firstPageRequests, '返回应直接使用预取的首屏')
      assert.ok(listCalls.every(({ cursor, skip }) => cursor === null && skip === 0))
      assert.deepEqual(first, rows.slice(1).reverse().map(row => row._id))
      if (remove) rows.pop()
      else rows.push(makePost('22'))

      await page.onReachBottom()
      assert.deepEqual(ids(page), [...first, '01'])
      assert.equal(listCalls.length, firstPageRequests + 1)
      assert.deepEqual(listCalls.at(-1).cursor, { id: '02', momentDate: '2024-10-12', createdAt: timestamp })
      assert.equal(page.data.hasMore, false)
      const reads = cloud.queries.filter(({ name, type }) => name === 'moments' && type === 'get')
      assert.ok(reads.some(({ limit, ids }) => limit === 21 && ids.join(',') === '01'))
      await page.onReachBottom()
      assert.equal(listCalls.length, firstPageRequests + 1)
    })
  }
}

for (const scenario of ['续页前返回', '续页在途时返回', '续页在途时只更新会话']) {
  test(`#93 起始日变更：${scenario}，100 天标识随已加载回忆重算`, async () => {
    const rows = fixture()
    rows.forEach((row, index) => { row.momentDate = index === 0 ? '2026-04-09' : '2026-04-10' })
    const filtered = scenario === '续页在途时返回'
    const tag = filtered ? 'travel' : ''
    let release
    const waiting = new Promise(resolve => { release = resolve })
    const { page, listCalls, cloudActions, scrolls, setStartDate } = setup(rows, {
      beforeList(request, index) { if (index === 2) return waiting },
      transport(action, payload) {
        if (action === 'getOnThisDay') return emptyDayPage(payload)
      },
    })
    const milestones = () => Array.from(page.data.rows.filter(row => row.title === '在一起 100 天'), row => row.key)
    const expectPosition = () => {
      assert.deepEqual(ids(page), first)
      assert.deepEqual([page.data.skip, page.data.hasMore, page.data.filterTag], [20, true, tag])
      assert.deepEqual(cloudActions, requests)
    }
    setStartDate('2026-01-01')
    page.setData({ filterTag: tag })
    await page.onShow()
    await tick()
    const first = ids(page)
    const requests = [...cloudActions]
    assert.equal(requests.filter(action => action === 'getOnThisDay').length, filtered ? 0 : 1)
    assert.equal(first.length, 20)
    assert.deepEqual(milestones(), ['rel-2026-04-10'])

    let pending
    if (scenario !== '续页前返回') {
      pending = page.onReachBottom()
      assert.equal(page.data.loadingMore, true)
      requests.push('listMoments')
    }
    setStartDate('2025-12-31')
    if (scenario !== '续页在途时只更新会话') {
      page.onPageScroll({ scrollTop: 240 })
      await page.onShow()
      await new Promise(resolve => setTimeout(resolve, 0))
      assert.deepEqual(scrolls.map(({ scrollTop, duration }) => [scrollTop, duration]), [[240, 0]])
      expectPosition()
      assert.deepEqual(milestones(), [])
    }
    if (!pending) {
      pending = page.onReachBottom()
      requests.push('listMoments')
    }
    expectPosition()
    assert.deepEqual(listCalls.map(({ cursor, skip }) => [cursor?.id ?? cursor, skip]), [[null, 0], ['02', 20]])
    assert.ok(listCalls.every(call => (call.tag || '') === tag))
    release()
    await pending
    assert.deepEqual(ids(page), [...first, '01'])
    assert.deepEqual(milestones(), ['rel-2026-04-09'])
    assert.deepEqual([page.data.skip, page.data.hasMore, page.data.loadingMore], [21, false, false])
    assert.deepEqual(cloudActions, requests)

    setStartDate('2026-01-01')
    await page.onShow()
    assert.deepEqual(ids(page), [...first, '01'])
    assert.deepEqual(milestones(), ['rel-2026-04-10'])
    assert.deepEqual([page.data.skip, page.data.hasMore, page.data.filterTag], [21, false, tag])
    assert.deepEqual(cloudActions, requests)
  })
}

test('#62 当天回忆先于并发下拉完成时，同版列表不重读横条', async () => {
  let finishDay, finishList
  const day = new Promise(resolve => { finishDay = resolve })
  const list = new Promise(resolve => { finishList = resolve })
  let dayReads = 0
  const { page } = setup(fixture(1), {
    beforeList(_request, index) { if (index === 2) return list },
    async transport(action, payload) {
      if (action !== 'getOnThisDay') return
      if (++dayReads === 1) await day
      return emptyDayPage(payload)
    },
  })
  await page.onShow()
  assert.equal(dayReads, 1)
  const refreshing = page.onPullDownRefresh()
  finishDay()
  await tick()
  assert.equal(page.onThisDaySource?.version, 0)
  finishList()
  await refreshing
  assert.equal(dayReads, 1)
  await page.onPullDownRefresh()
  assert.equal(dayReads, 2, '下一次显式下拉仍能刷新横条')
})

test('#103 默认时间线翻三页只请求一次全局计数，旧请求仍可计数', async () => {
  const rows = fixture(45)
  const { page, cloud, listCalls } = setup(rows)
  const countReads = () => cloud.queries.filter(query => query.name === 'moments' && query.type === 'count').length
  await page.onShow()
  await tick()
  const firstPageCountReads = countReads()
  assert.equal(firstPageCountReads, 1)
  await page.onReachBottom()
  await page.onReachBottom()
  assert.deepEqual(listCalls.map(call => call.includeTotal), [undefined, false, false])
  assert.equal(countReads(), firstPageCountReads, '续页不增加 count，首页仅使用列表总量')
  assert.deepEqual(ids(page), rows.map(row => row._id).reverse())
  assert.equal(page.data.total, 45)
  assert.equal(page.data.hasMore, false)
  const first = await cloud.call('listMoments', { cursor: null, includeTotal: false })
  assert.equal(first.total, 45)
  assert.equal((await cloud.call('listMoments', { cursor: first.nextCursor })).total, 45)
  assert.equal((await cloud.call('listMoments', { skip: 20, includeTotal: false })).total, 45)
})

test('#104 旧云仍返回全量回忆时，首页 store 保留相同封面与媒体标签输入', async () => {
  const rows = [makePost('01', {
    content: '长'.repeat(65), images: ['https://image.test/1', 'https://image.test/2'],
    livePhotos: [{ cover: 'https://image.test/live', video: 'live-video', duration: 1 }],
    voices: [{ fileID: 'voice', duration: 2 }], videos: ['video'],
  })]
  const current = setup(rows)
  const legacy = setup(rows, { legacyPreview: true })
  const getRecent = async fixture => JSON.parse(JSON.stringify(await fixture.listMomentsRecent(5)))
  const items = await getRecent(current)
  assert.deepEqual(items, await getRecent(legacy))
  assert.equal(items[0].coverSource, 'https://image.test/1')
  assert.deepEqual([items[0].imageCount, items[0].livePhotoCount, items[0].hasVoice, items[0].hasVideo], [2, 1, true, true])
  assert.equal(items[0].content.length, 40)

  const fileID = 'cloud://recent-cover'
  const signedUrl = 'https://image.test/signed'
  const cloudRows = [makePost('02', { images: [fileID] })]
  const sign = async () => ({ fileList: [{ fileID, status: 0, tempFileURL: signedUrl }] })
  const signed = await getRecent(setup(cloudRows, { sign }))
  assert.deepEqual(signed, await getRecent(setup(cloudRows, { legacyPreview: true, sign })))
  assert.equal(signed[0].coverSource, signedUrl)
  assert.equal(signed[0].coverFileID, fileID)
})

test('默认时间线下拉和发布返回保留已读深度，并更新续页游标', async () => {
  const rows = fixture(41)
  const { page, listCalls, prefetch } = setup(rows)
  await page.onShow()
  await page.onReachBottom()
  await page.onPullDownRefresh()
  assert.deepEqual(listCalls.map(({ cursor, limit }) => [cursor?.id ?? cursor, limit]), [[null, 20], ['22', 20], [null, 40]])
  assert.equal(ids(page).length, 40)

  rows.push(makePost('42'))
  prefetch({ cursor: null })
  await page.onShow()
  assert.deepEqual(listCalls.slice(3).map(({ cursor, limit }) => [cursor?.id ?? cursor, limit]), [[null, 20], ['23', 20]])
  assert.equal(ids(page).length, 40)
  assert.equal(ids(page)[0], '42')
  assert.equal(ids(page).at(-1), '03')
  await page.onReachBottom()
  assert.equal(listCalls.at(-1).cursor.id, '03')
  assert.deepEqual(ids(page).slice(-3), ['03', '02', '01'])
})

for (const [label, legacy, prefetched] of [
  ['旧预取', false, true],
  ['旧云函数冷启动', true, false],
  ['旧云函数返回的预取', true, true],
]) {
  test(`默认时间线兼容${label}，去重后仍按服务器消费条数推进`, async () => {
    const rows = fixture(40)
    const { page, listCalls, prefetch } = setup(rows, { legacy })
    if (prefetched) prefetch(legacy ? { cursor: null } : undefined)
    await page.onShow()
    assert.equal(listCalls.length, 1)
    assert.equal(Object.hasOwn(listCalls[0], 'cursor'), legacy)
    if (legacy) assert.equal(listCalls[0].cursor, null)
    rows.push(makePost('41'))
    await page.onReachBottom()
    assert.equal(ids(page).length, 39)
    await page.onReachBottom()
    assert.deepEqual(listCalls.slice(1).map(call => call.skip), [20, 40])
    assert.ok(listCalls.slice(1).every(call => !Object.hasOwn(call, 'cursor')))
    assert.equal(ids(page).length, 40)
    assert.equal(ids(page).at(-1), '01')
    assert.equal(page.data.hasMore, false)
  })
}

test('切换精确坐标后，旧预取不能写回，删除首屏及游标记录后仍取到原第 21 条', async () => {
  const rows = [...fixture(41), makePost('42', { location: { latitude: 30.0001, longitude: 121 } })]
  rows[20].location.latitude = '30.00002'
  rows[19].location.longitude = '121.0000'
  let release
  const waiting = new Promise(resolve => { release = resolve })
  const { page, cloud, listCalls, listState, prefetch } = setup(rows, {
    beforeList(request, index) { if (index === 1) return waiting },
  })
  prefetch({ cursor: null })
  const pending = page.onShow()
  await tick()
  listState.openMomentsContext({ locationKey: '30,121', label: 'Park' })
  await page.onShow()
  const first = ids(page)
  assert.equal(first[0], '41')
  release()
  await pending
  rows.splice(rows.findIndex(row => row._id === '41'), 1)
  rows.splice(rows.findIndex(row => row._id === '22'), 1)
  cloud.queries.length = 0
  await page.onReachBottom()
  assert.deepEqual(ids(page), [...first, ...Array.from({ length: 20 }, (_, index) => String(21 - index).padStart(2, '0'))])
  assert.deepEqual(listCalls.slice(1).map(call => call.cursor?.id ?? call.cursor), [null, '22'])
  assert.ok(listCalls.slice(1).every(call => call.locationKey === '30,121'))
  const reads = cloud.queries.filter(({ name, type }) => name === 'moments' && type === 'get')
  assert.deepEqual(reads.map(({ limit, skip, ids }) => [limit, skip, ids.length]), [[21, 0, 21]])
  await page.onReachBottom()
  assert.equal(ids(page).at(-1), '01')
  assert.equal(page.data.hasMore, false)
  page.onClearContext()
  await tick()
  assert.equal(listCalls.at(-1).cursor, null)
  assert.equal(ids(page)[0], '42')
})

test('图片筛选含实况，首屏并发插入后游标续页无重复，旧偏移调用仍兼容', async () => {
  const rows = fixture(82)
  const image = 'https://example.test/photo.jpg'
  rows.filter((_, index) => index % 2 === 0).forEach((row, index) => {
    if (index % 2) row.images = [image]
    else row.livePhotos = [{ cover: image, video: '', duration: 0 }]
  })
  rows[1].voices = [{ fileID: 'https://example.test/voice.aac', duration: 2 }]
  const { cloud, listMomentsPage, listCalls } = setup(rows)
  const filters = { mediaFilter: 'image', limit: 20 }
  const first = await listMomentsPage(filters)
  assert.equal(first.total, 41)
  assert.equal(first.nextCursor.id, '43')
  rows.push(makePost('83', { images: [image], locationKey: '30.0000,121.0000', hasImage: true }))
  cloud.queries.length = 0
  const second = await listMomentsPage({ ...filters, cursor: first.nextCursor })
  const third = await listMomentsPage({ ...filters, cursor: second.nextCursor })
  assert.deepEqual([...pageIds(first), ...pageIds(second), ...pageIds(third)],
    Array.from({ length: 41 }, (_, index) => String(81 - index * 2).padStart(2, '0')))
  assert.deepEqual(listCalls.map(call => call.cursor?.id ?? call.cursor), [null, '43', '03'])
  assert.equal(third.nextCursor, null)
  const reads = cloud.queries.filter(({ name, type }) => name === 'moments' && type === 'get')
  assert.deepEqual(reads.map(({ limit, skip, ids }) => [limit, skip, ids.length]), [[21, 0, 21], [21, 0, 1]])
  const legacy = await listMomentsPage({ ...filters, skip: 40 })
  assert.deepEqual(pageIds(legacy), ['03', '01'])
  assert.equal(Object.hasOwn(legacy, 'nextCursor'), false)
  assert.deepEqual(pageIds(await listMomentsPage({ mediaFilter: 'voice' })), ['02'])
  assert.equal((await listMomentsPage({ mediaFilter: 'live' })).total, 21)
})

function renderPhotoFilterTemplates() {
  const devTools = '/Applications/wechatwebdevtools.app/Contents/Resources/app.asar.unpacked/node_modules/wcc-exec'
  const platform = { darwin: 'mac', linux: 'linux', win32: 'windows' }[process.platform]
  const executable = `wcc${process.platform === 'win32' ? '.exe' : ''}`
  const compiler = process.env.WXML_COMPILER || path.join(process.env.OURS_WECHAT_COMPILER_DIR ||
    (process.platform === 'darwin' && fs.existsSync(devTools)
      ? devTools : path.dirname(require.resolve(`miniprogram-compiler/bin/${platform}/${executable}`))), executable)
  const templates = [
    ...['moments', 'moment-detail', 'home'].map(name => `pages/${name}/${name}.wxml`),
    'subpages/map/components/embedded-map/embedded-map.wxml',
  ]
  const context = { window: {}, console }
  const output = execFileSync(compiler, ['-d', '-cc', '0', ...templates], { cwd: root, encoding: 'utf8' })
  vm.runInNewContext(output, context)
  return templates.map(template => context.$gwx(template))
}

function findRenderedNode(node, matches) {
  if (!node || typeof node !== 'object') return
  if (node.attr && matches(node.attr)) return node
  for (const child of node.children ?? []) {
    const found = findRenderedNode(child, matches)
    if (found) return found
  }
}

const hasClass = (attr, name) => attr.class?.split(/\s+/).includes(name)
function tapRendered(page, node, binding = 'bindtap') {
  assert.ok(node?.attr[binding])
  assert.ok(!node.attr.disabled)
  const dataset = Object.fromEntries(Object.entries(node.attr)
    .filter(([key]) => key.startsWith('data-'))
    .map(([key, value]) => [key.slice(5).replace(/-([a-z])/g, (_, letter) => letter.toUpperCase()), value]))
  return page[node.attr[binding]]({ currentTarget: { dataset } })
}

async function showOctoberRecap(page, render, id) {
  page.setData({ recapYear: 2024, recapMonth: 10 })
  tapRendered(page, findRenderedNode(render(page.data), attr => attr['data-mode'] === 'recap'))
  await tick()
  const card = findRenderedNode(render(page.data), attr => attr['data-detail-scope'] === 'recap' && attr['data-id'] === id)
  assert.ok(card, `October recap must render ${id}`)
  openRecapDetails(render, page)
  return card
}

function timelineControl(render, page, handler, mode) {
  return findRenderedNode(render(page.data), attr => attr.bindtap === handler &&
    (mode === undefined || attr['data-mode'] === mode))
}

function openTimelineFilters(render, page) {
  if (!page.data.timelineFiltersOpen) tapRendered(page, timelineControl(render, page, 'onToggleTimelineFilters'))
  assert.equal(page.data.timelineFiltersOpen, true)
}

function openRecapDetails(render, page) {
  if (page.data.recapDetailsExpanded) return
  tapRendered(page, timelineControl(render, page, 'onToggleRecapDetails'))
  assert.equal(page.data.recapDetailsExpanded, true)
}

function choosePlaceCollections(render, page) {
  const tab = findRenderedNode(render(page.data), attr => attr['data-collection-section'] === 'places')
  assert.ok(tab)
  tapRendered(page, tab)
  assert.equal(page.data.collectionSection, 'places')
}

function switchTimelineTab(render, page, mode) {
  tapRendered(page, timelineControl(render, page, 'onSwitchView', mode))
  assert.equal(page.data.viewMode, mode)
}

for (const [label, handler, filters] of [
  ['只看照片', 'onTogglePhotos', { mediaFilter: 'image' }],
  ['旅行标签', 'onPickFilter', { tag: 'travel' }],
]) {
  test(`第164轮 ${label}切换和回切均拒绝旧卡片，当前卡片打开一次`, async t => {
    const [render] = renderPhotoFilterTemplates()
    const { page, navOptions } = setup([
      makePost('daily-text', { tag: 'daily', content: '纯文字日常', images: [] }),
      makePost('travel-photo', { content: '带图旅行', images: ['https://example.test/travel.jpg'] }),
    ])
    const card = id => renderedTimelineCard(render(page.data), id)
    const selectFilter = async enabled => {
      const control = findRenderedNode(render(page.data), attr => attr.bindtap === handler &&
        (handler !== 'onPickFilter' || attr['data-key'] === (enabled ? filters.tag : '')))
      await tapRendered(page, control)
      await tick()
    }
    const openedDetails = node => {
      const before = navOptions.length
      tapRendered(page, node)
      return navOptions.slice(before).map(({ url, events }) => {
        events.momentDetailClosed()
        const params = new URL(url, 'https://app.test').searchParams
        return { id: params.get('id'), filters: JSON.parse(params.get('filters') ?? '{}') }
      })
    }
    await page.onShow()
    assert.deepEqual(ids(page), ['travel-photo', 'daily-text'])
    const oldText = card('daily-text')
    const oldTravel = card('travel-photo')
    await selectFilter(true)
    assert.deepEqual(ids(page), ['travel-photo'])
    assert.equal(card('daily-text'), undefined)
    const filteredTravel = card('travel-photo')
    const filtered = {
      oldText: openedDetails(oldText),
      oldTravel: openedDetails(oldTravel),
      current: openedDetails(filteredTravel),
    }
    await selectFilter(false)
    assert.deepEqual(ids(page), ['travel-photo', 'daily-text'])
    const cleared = {
      oldText: openedDetails(oldText),
      oldFilteredTravel: openedDetails(filteredTravel),
      current: openedDetails(card('daily-text')),
    }
    await selectFilter(true)
    assert.deepEqual(ids(page), ['travel-photo'])
    const reapplied = {
      oldFilteredTravel: openedDetails(filteredTravel),
      current: openedDetails(card('travel-photo')),
    }

    t.diagnostic(JSON.stringify({ filtered, cleared, reapplied }))
    const travelDetail = { id: 'travel-photo', filters }
    assert.deepEqual(filtered, { oldText: [], oldTravel: [], current: [travelDetail] })
    assert.deepEqual(cleared, { oldText: [], oldFilteredTravel: [], current: [{ id: 'daily-text', filters: {} }] })
    assert.deepEqual(reapplied, { oldFilteredTravel: [], current: [travelDetail] })
  })
}

test('round 82 在收藏期间首屏失败，切回时间线保留当前重试入口', async t => {
  const [render] = renderPhotoFilterTemplates()
  const error = '合成首屏失败'
  let failFirstPage
  let reads = 0
  const { page, toasts } = setup(fixture(2), {
    mergeReads: true,
    beforeList(request) {
      if (request.cursor !== null || request.limit !== 20 || request.recentPreview) return
      if (++reads === 1) return new Promise(resolve => { failFirstPage = () => resolve(error) })
    },
  })
  const banner = () => timelineControl(render, page, 'onRetry')
  const show = page.onShow()
  await tick()
  assert.equal(typeof failFirstPage, 'function')
  switchTimelineTab(render, page, 'collections')
  failFirstPage()
  await show
  assert.equal(banner(), undefined)
  assert.equal(page.data.loadError, error)
  assert.deepEqual(toasts, [])

  switchTimelineTab(render, page, 'timeline')
  await tick()
  const oldBanner = banner()
  t.diagnostic(JSON.stringify({ reads, error: page.data.loadError, hasRetry: Boolean(oldBanner), ids: ids(page) }))
  assert.equal(reads, 1, '切回时保留首屏失败，等待用户主动重试')
  assert.equal(page.data.loadError, error)
  assert.ok(oldBanner)
  switchTimelineTab(render, page, 'recap')
  switchTimelineTab(render, page, 'timeline')
  await tapRendered(page, oldBanner)
  assert.equal(reads, 1)
  await tapRendered(page, banner())
  assert.equal(reads, 2)
  assert.deepEqual(ids(page), ['02', '01'])
  assert.equal(banner(), undefined)
  assert.deepEqual(toasts, [])
})

test('round 82 从回顾重开同月，旧首屏失败不归给新首屏', async t => {
  const [render] = renderPhotoFilterTemplates()
  const error = '合成旧月份首屏失败'
  const requests = []
  const releases = []
  const rows = [makePost('01', { momentDate: '2024-10-12' }), makePost('02', { momentDate: '2024-11-12' })]
  const { page, toasts } = setup(rows, {
    mergeReads: true,
    beforeList(request) {
      if (request.year !== 2024 || request.month !== 10 || request.cursor !== null || request.limit !== 20) return
      const index = requests.push(request) - 1
      return new Promise(resolve => { releases[index] = () => resolve(index === 0 ? error : undefined) })
    },
  })
  const control = handler => timelineControl(render, page, handler)
  const tap = handler => tapRendered(page, control(handler))
  await page.onShow()
  await showOctoberRecap(page, render, '01')
  await tap('onOpenRecap')
  await tick()
  assert.equal(typeof releases[0], 'function')
  await tap('onReturnToRecapAlbum')
  await tick()
  const november = findRenderedNode(render(page.data), attr => attr.bindtap === 'onRecapMonthTap' && attr['data-month'] === 11)
  await tapRendered(page, november)
  await tick()
  await tap('onOpenRecap')
  await tick()
  assert.deepEqual(ids(page), ['02'])
  await tap('onReturnToRecapAlbum')
  await tick()
  const october = findRenderedNode(render(page.data), attr => attr.bindtap === 'onRecapMonthTap' && attr['data-month'] === 10)
  await tapRendered(page, october)
  await tick()
  await tap('onOpenRecap')
  await tick()
  assert.equal(page.data.loading, true)
  releases[0]()
  await tick()
  const afterOld = { loading: page.data.loading, error: page.data.loadError, hasRetry: Boolean(control('onRetry')), ids: ids(page), toasts }
  releases[1]?.()
  await tick()
  t.diagnostic(JSON.stringify({ requests: requests.length, afterOld, finalIds: ids(page) }))
  assert.deepEqual(afterOld, { loading: true, error: '', hasRetry: false, ids: [], toasts: [] })
  assert.equal(requests.length, 2)
  assert.deepEqual(requests[0], requests[1])
  assert.equal(page.data.loading, false)
  assert.equal(control('onRetry'), undefined)
  assert.deepEqual(ids(page), ['01'])
})

test('round 77 普通时间线切回后拒绝旧加载按钮并接收在途成功续页', async () => {
  const [render] = renderPhotoFilterTemplates()
  let finishPage
  const { page, listCalls } = setup(fixture(41), {
    beforeList: request => request.cursor ? new Promise(resolve => { finishPage = resolve }) : undefined,
  })
  const button = () => timelineControl(render, page, 'onRetryMore')
  const reads = () => listCalls.filter(request => request.cursor).length
  await page.onShow()
  const original = ids(page)
  const oldButton = button()
  switchTimelineTab(render, page, 'collections')
  switchTimelineTab(render, page, 'timeline')

  const oldTap = tapRendered(page, oldButton)
  await tick()
  const oldReads = reads()
  if (oldReads) finishPage('合成旧按钮误触发')
  await oldTap
  assert.deepEqual(ids(page), original)

  const currentTap = tapRendered(page, button())
  await tick()
  switchTimelineTab(render, page, 'collections')
  switchTimelineTab(render, page, 'timeline')
  assert.equal(button(), undefined, '同一请求仍在途时保持加载状态')
  await page.onReachBottom()
  const pendingReads = reads()
  finishPage()
  await currentTap
  assert.deepEqual(ids(page).slice(0, 20), original)
  assert.equal(new Set(ids(page)).size, 40)
  assert.ok(button())
  assert.equal(listCalls.filter(request => request.cursor === null).length, 1)
  assert.deepEqual([oldReads, pendingReads], [0, 1], '依次为旧加载按钮、切回在途续页并触底后的累计读取')
})

test('round 77 月份时间线续页隐藏期间失败，切回只允许当前错误按钮重试', async () => {
  const [render] = renderPhotoFilterTemplates()
  let finishPage
  let fail = true
  const error = '合成月份续页失败'
  const rows = fixture(41).map(row => ({ ...row, momentDate: '2024-10-12' }))
  const { page, listCalls, toasts } = setup(rows, {
    beforeList: request => fail && request.cursor && request.month === 10
      ? new Promise(resolve => { finishPage = resolve }) : undefined,
  })
  const button = () => timelineControl(render, page, 'onRetryMore')
  const reads = () => listCalls.filter(request => request.cursor && request.month === 10)
  await page.onShow()
  await showOctoberRecap(page, render, '41')
  await tapRendered(page, timelineControl(render, page, 'onOpenRecap'))
  await tick()
  const original = ids(page)
  assert.equal(original.length, 20)
  const loading = tapRendered(page, button())
  await tick()
  switchTimelineTab(render, page, 'collections')
  finishPage(error)
  await loading
  const hiddenToasts = toasts.filter(title => title === error).length
  switchTimelineTab(render, page, 'timeline')
  assert.equal(page.data.loadMoreError, error)
  const oldRetry = button()
  switchTimelineTab(render, page, 'collections')
  switchTimelineTab(render, page, 'timeline')
  const staleTap = tapRendered(page, oldRetry)
  await tick()
  const oldReads = reads().length
  finishPage(error)
  await staleTap
  assert.deepEqual(ids(page), original)
  assert.equal(page.data.loadMoreError, error)

  fail = false
  await tapRendered(page, button())
  assert.equal(page.data.loadMoreError, '')
  assert.equal(new Set(ids(page)).size, 40)
  assert.deepEqual(ids(page).slice(0, 20), original)
  assert.deepEqual(reads().map(request => [request.year, request.month, request.cursor.id]),
    Array(reads().length).fill([2024, 10, '22']))
  assert.deepEqual([hiddenToasts, oldReads, reads().length], [0, 1, 2], '依次为隐藏标签提示、旧按钮后的累计读取、当前按钮后的累计读取')
})

test('round 77 搜索时间线切回后拒绝旧首屏错误按钮并保留缓存', async () => {
  const [render] = renderPhotoFilterTemplates()
  let fail = false
  const error = '合成搜索首屏失败'
  const { page, calls } = setup(fixture(2), { beforeSearch: () => fail ? error : undefined })
  const banner = () => timelineControl(render, page, 'onRetry')
  await page.onShow()
  await submit(page)
  const original = ids(page)
  assert.equal(original.length, 2)
  fail = true
  await page.onPullDownRefresh()
  const oldBanner = banner()
  switchTimelineTab(render, page, 'collections')
  switchTimelineTab(render, page, 'timeline')
  const beforeTap = calls.length
  await tapRendered(page, oldBanner)
  const oldReads = calls.length - beforeTap
  assert.equal(page.data.loadError, error)
  assert.deepEqual(ids(page), original)

  fail = false
  await tapRendered(page, banner())
  assert.equal(page.data.loadError, '')
  assert.equal(banner(), undefined)
  assert.deepEqual(ids(page), original)
  assert.equal(calls.at(-1).keyword, '周末 [a]')
  assert.deepEqual([oldReads, calls.length - beforeTap], [0, 1])
})

test('round 77 搜索重试等待锚点时切出再切回，迟到测量不发起读取', async () => {
  const [render] = renderPhotoFilterTemplates()
  let fail = false
  const measurements = []
  const error = '合成搜索首屏失败'
  const { page, calls, wx, scrolls } = setup(fixture(2), { beforeSearch: () => fail ? error : undefined })
  const banner = () => timelineControl(render, page, 'onRetry')
  await page.onShow()
  await submit(page)
  const original = ids(page)
  fail = true
  await page.onPullDownRefresh()
  wx.createSelectorQuery = () => ({
    selectAll: () => ({ boundingClientRect() {} }),
    selectViewport: () => ({ scrollOffset() {} }),
    exec: callback => { measurements.push(callback) },
  })
  const retry = tapRendered(page, banner())
  assert.equal(measurements.length, 1)
  switchTimelineTab(render, page, 'collections')
  assert.equal(measurements.length, 2)
  measurements.pop()([])
  switchTimelineTab(render, page, 'timeline')
  const beforeReceipt = calls.length
  delete wx.createSelectorQuery
  measurements.shift()([[{ dataset: { id: original[0] }, top: 10, bottom: 100 }], { scrollTop: 90 }])
  await retry
  const oldReads = calls.length - beforeReceipt
  assert.deepEqual(scrolls, [])
  assert.equal(page.data.loadError, error)
  assert.deepEqual(ids(page), original)

  fail = false
  await tapRendered(page, banner())
  assert.equal(page.data.loadError, '')
  assert.deepEqual(ids(page), original)
  assert.deepEqual([oldReads, calls.length - beforeReceipt], [0, 1])
})

test('round 78 从详情返回后只接受这一轮显示的续页按钮', async () => {
  const [render] = renderPhotoFilterTemplates()
  const { page, listCalls, navigation, openDetail } = setup(fixture(41).map(row => ({ ...row, images: [] })))
  const button = () => timelineControl(render, page, 'onRetryMore')
  await page.onShow()
  const original = ids(page)
  const oldButton = button()
  tapRendered(page, findRenderedNode(render(page.data), attr => hasClass(attr, 'scene') && attr['data-id'] === original[0]))
  assert.match(navigation.at(-1), /moment-detail\?id=41$/)
  page.onHide()
  const detail = await openDetail()
  assert.equal(detail.data.item?.id, '41', detail.data.loadError)
  detail.onHide()
  await page.onShow()
  const currentButton = button()
  await tapRendered(page, oldButton)
  const oldReads = listCalls.filter(request => request.cursor).length
  await tapRendered(page, currentButton)
  const continuation = listCalls.filter(request => request.cursor)
  assert.deepEqual(ids(page).slice(0, 20), original)
  assert.equal(new Set(ids(page)).size, 40)
  assert.deepEqual(continuation.map(request => request.cursor.id), ['22'])
  assert.equal(oldReads, 0, '从详情返回后迟到的按钮不得发起续页')
})

test('round 78 小程序后台收到续页失败，回前台保留内联重试', async () => {
  const [render] = renderPhotoFilterTemplates()
  const error = '合成后台续页失败'
  let finishPage
  const { page, listCalls, toasts } = setup(fixture(41), {
    beforeList: (request, index) => request.cursor && index === 2
      ? new Promise(resolve => { finishPage = resolve }) : undefined,
  })
  const button = () => timelineControl(render, page, 'onRetryMore')
  await page.onShow()
  const original = ids(page)
  const loading = tapRendered(page, button())
  await tick()
  page.onHide()
  finishPage(error)
  await loading
  const hiddenToasts = toasts.filter(title => title === error).length
  await page.onShow()
  assert.match(button().children.join(''), /重试加载更多/)
  await page.onReachBottom()
  assert.equal(listCalls.length, 2)
  await tapRendered(page, button())
  assert.equal(page.data.loadMoreError, '')
  assert.deepEqual(ids(page).slice(0, 20), original)
  assert.equal(new Set(ids(page)).size, 40)
  assert.deepEqual(listCalls.slice(1).map(request => request.cursor.id), ['22', '22'])
  assert.equal(hiddenToasts, 0, '续页失败提示不得打断后台或详情')
})

for (const fail of [false, true]) {
  test(`round 78 回访首屏${fail ? '失败' : '成功'}回执在详情期间不滚动时间线`, async () => {
    const [render] = renderPhotoFilterTemplates()
    const error = '合成详情期间首屏失败'
    let finishPage
    const rows = fixture(21).map(row => ({ ...row, images: [] }))
    const { page, listCalls, toasts, scrolls, openDetail } = setup(rows, {
      beforeList: (request, index) => index === 2 ? new Promise(resolve => { finishPage = resolve }) : undefined,
      transport: (action, payload) => action === 'getOnThisDay' ? emptyDayPage(payload) : undefined,
    })
    await page.onShow()
    const original = ids(page)
    page.onHide()
    page.lastRefreshedAt = 0
    const returning = page.onShow()
    await tick()
    assert.equal(listCalls.length, 2)
    page.onPageScroll({ scrollTop: 420 })
    tapRendered(page, findRenderedNode(render(page.data), attr => hasClass(attr, 'scene') && attr['data-id'] === original[0]))
    page.onHide()
    const detail = await openDetail()
    assert.equal(detail.data.item?.id, '21', detail.data.loadError)
    finishPage(fail ? error : undefined)
    await returning
    await new Promise(resolve => setTimeout(resolve, 0))
    const whileHidden = [scrolls.length, toasts.filter(title => title === error).length]
    assert.equal(page.data.loadError, fail ? error : '')
    assert.deepEqual(ids(page), original)
    detail.onHide()
    await page.onShow()
    await new Promise(resolve => setTimeout(resolve, 0))
    assert.equal(page.data.loadError, '')
    assert.deepEqual(ids(page), original)
    assert.equal(listCalls.length, fail ? 3 : 2)
    assert.deepEqual(whileHidden, [0, 0], '详情显示期间的时间线滚动和错误提示次数')
    assert.deepEqual(scrolls.map(({ scrollTop }) => scrollTop), [420])
  })
}

for (const { scope, delay, fail } of [
  { scope: '普通', delay: '续页回执' },
  { scope: '搜索', delay: '锚点测量' },
  { scope: '月份', delay: '续页回执', fail: true },
  { scope: '普通', delay: '补读回执' },
]) {
  test(`round 79 ${scope}时间线跨版本时详情期间收到${delay}${fail ? '且补读失败' : ''}`, async t => {
    const [render] = renderPhotoFilterTemplates()
    const error = '合成跨版本补读失败'
    const rows = fixture(41).map(row => ({ ...row, momentDate: '2024-10-12', images: [] }))
    let releaseContinuation, releaseAnchor, releaseRefresh
    let versionRecovery = false
    const beforePage = request => {
      if (request.cursor && delay === '续页回执' && !releaseContinuation) {
        return new Promise(resolve => { releaseContinuation = resolve })
      }
      if (request.cursor || !versionRecovery) return
      versionRecovery = false
      if (delay === '补读回执') return new Promise(resolve => { releaseRefresh = resolve })
      if (fail) return error
    }
    const { page, cloud, calls, listCalls, scrolls, toasts, openDetail } = setup(rows, {
      memberB: { openid: 'partner' }, beforeSearch: beforePage, beforeList: beforePage,
    })
    await page.onShow()
    if (scope === '搜索') await submit(page)
    if (scope === '月份') {
      await showOctoberRecap(page, render, '41')
      await tapRendered(page, timelineControl(render, page, 'onOpenRecap'))
      await tick()
      assert.deepEqual([page.data.dateYear, page.data.dateMonth], [2024, 10])
    }
    const reads = scope === '搜索' ? calls : listCalls
    const original = ids(page)
    assert.equal(original.length, 20)
    const firstHead = reads.length
    const edit = await cloud.invokeAs('partner', 'updateMomentFields', { momentId: '01', momentDate: '2024-10-13' })
    assert.equal(edit.ok, true, edit.error)
    const measurements = []
    const rect = { dataset: { id: '40' }, top: 50, bottom: 170 }
    page.measureTimeline = async () => {
      measurements.push(page.pageVisible)
      if (delay === '锚点测量' && measurements.length === 1) {
        await new Promise(resolve => { releaseAnchor = resolve })
      }
      return { scrollTop: 420, cards: [{ ...rect, top: ids(page).includes('01') ? 110 : 50 }] }
    }
    page.onPageScroll({ scrollTop: 420 })
    versionRecovery = true
    const loading = tapRendered(page, timelineControl(render, page, 'onRetryMore'))
    await tick()
    if (delay === '续页回执') assert.equal(typeof releaseContinuation, 'function')
    if (delay === '锚点测量') assert.equal(typeof releaseAnchor, 'function')
    if (delay === '补读回执') assert.equal(typeof releaseRefresh, 'function')
    tapRendered(page, findRenderedNode(render(page.data), attr => hasClass(attr, 'scene') && attr['data-id'] === original[0]))
    page.onHide()
    const detail = await openDetail()
    assert.equal(detail.data.item?.id, '41', detail.data.loadError)
    releaseContinuation?.()
    releaseAnchor?.()
    if (delay !== '补读回执') await loading
    await new Promise(resolve => setTimeout(resolve, 0))
    const hiddenMeasures = measurements.filter(visible => !visible).length
    const hiddenScrolls = scrolls.length
    const hiddenToasts = toasts.filter(title => title === error).length
    const beforeReturn = ids(page)
    detail.onHide()
    const returning = page.onShow()
    if (releaseRefresh) {
      // Let onShow schedule and run any returning scroll while the replacement list is still blocked.
      await tick()
      await new Promise(resolve => setTimeout(resolve, 0))
    }
    const beforeRelease = scrolls.length
    releaseRefresh?.()
    await Promise.all([loading, returning])
    await new Promise(resolve => setTimeout(resolve, 0))
    const recovered = ['01', ...rows.slice(2).reverse().map(row => row._id)]
    const requestCursors = () => reads.slice(firstHead).map(({ cursor }) => cursor?.id ?? cursor)
    t.diagnostic(JSON.stringify({ hiddenMeasures, hiddenScrolls, hiddenToasts, beforeRelease,
      scrolls: scrolls.map(({ scrollTop }) => scrollTop), beforeReturn: beforeReturn.length,
      afterReturn: ids(page).length, cursors: requestCursors(), error: page.data.loadMoreError }))
    assert.deepEqual([hiddenMeasures, hiddenScrolls, hiddenToasts], [0, 0, 0], '详情期间测量、滚动和提示次数')
    assert.equal(page.data.loadingMore, false)
    // Filtered returns preserve card 40's viewport position and avoid a redundant scroll when it has not moved.
    const returnScrolls = scope === '搜索' ? [480] : scope === '月份' ? [] : [420]
    assert.deepEqual(scrolls.map(({ scrollTop }) => scrollTop), returnScrolls)
    if (scope === '月份') {
      assert.equal((await page.measureTimeline()).cards[0].top, rect.top, 'the failed refresh leaves the original card in place')
    }
    assert.deepEqual(requestCursors(), ['22', null])
    if (delay === '补读回执') assert.equal(beforeRelease, 0, '补读完成前不消费返回位置')
    assert.deepEqual(beforeReturn, fail || delay === '补读回执' ? original : recovered)
    assert.equal(page.data.loadMoreError, fail ? error : '')
    assert.deepEqual(ids(page), fail ? original : recovered)
    if (fail) {
      await page.onReachBottom()
      assert.deepEqual(requestCursors(), ['22', null])
      // The restored viewport is still at the old card position when the user retries.
      await tapRendered(page, timelineControl(render, page, 'onRetryMore'))
      assert.equal(page.data.loadMoreError, '')
      assert.deepEqual(requestCursors(), ['22', null, null])
      assert.deepEqual(ids(page), recovered)
      assert.deepEqual(scrolls.map(({ scrollTop }) => scrollTop), [...returnScrolls, 480])
    }
  })
}

for (const [scope, fail] of [['搜索', false], ['月份', true]]) {
  test(`round 80 ${scope}往返后旧跨版本补读${fail ? '失败' : '成功'}回执不归给新续页`, async t => {
    const [render] = renderPhotoFilterTemplates()
    const error = '合成旧补读失败'
    const rows = fixture(41).map(row => ({ ...row, momentDate: '2024-10-12', images: [] }))
    rows.push(makePost('42', { momentDate: '2024-11-12', images: [] }))
    let releaseOld, releaseCurrent
    let hold = false
    const recoveries = []
    const { page, cloud, toasts, scrolls } = setup(rows, {
      mergeReads: true, memberB: { openid: 'partner' },
      async transport(action, request) {
        if (!hold || request.cursor !== null || request.limit !== 40 ||
            (scope === '搜索' ? action !== 'searchMoments' || request.keyword !== '周末 [a]'
              : action !== 'listMoments' || request.year !== 2024 || request.month !== 10)) return
        recoveries.push(request)
        const receipt = await cloud.invoke(action, request)
        assert.equal(receipt.ok, true, receipt.error)
        if (!releaseOld) {
          await new Promise(resolve => { releaseOld = resolve })
          if (fail) return { ok: false, error }
        } else {
          await new Promise(resolve => { releaseCurrent = resolve })
        }
        return receipt
      },
    })
    const tap = handler => tapRendered(page, timelineControl(render, page, handler))
    const search = async keyword => {
      const input = findRenderedNode(render(page.data), attr => attr.bindconfirm === 'onSearchConfirm')
      assert.ok(input)
      page[input.attr.bindinput]({ detail: { value: keyword } })
      await tapRendered(page, input, 'bindconfirm')
      await tick()
    }
    const pickMonth = async month => {
      openRecapDetails(render, page)
      const control = findRenderedNode(render(page.data), attr => attr.bindtap === 'onRecapMonthTap' && attr['data-month'] === month)
      await tapRendered(page, control)
      await tick()
    }
    const edit = async id => {
      const result = await cloud.invokeAs('partner', 'updateMomentFields', { momentId: id, momentDate: '2024-10-13' })
      assert.equal(result.ok, true, result.error)
    }
    await page.onShow()
    if (scope === '搜索') await search('周末 [a]')
    else {
      await showOctoberRecap(page, render, '41')
      await tap('onOpenRecap')
      await tick()
    }
    assert.equal(ids(page).length, 20)
    await edit('01')
    hold = true
    const old = tap('onRetryMore')
    await tick()
    assert.equal(typeof releaseOld, 'function')
    if (scope === '搜索') {
      await search('没有结果')
      assert.deepEqual(ids(page), [])
      await search('周末 [a]')
    } else {
      await tap('onReturnToRecapAlbum')
      await tick()
      await pickMonth(11)
      await tap('onOpenRecap')
      await tick()
      assert.deepEqual(ids(page), ['42'])
      await tap('onReturnToRecapAlbum')
      await tick()
      await pickMonth(10)
      await tap('onOpenRecap')
      await tick()
    }
    const currentHead = ids(page)
    assert.equal(currentHead.length, 20)
    assert.ok(currentHead.includes('01'))
    assert.ok(!currentHead.includes('02'))
    await edit('02')
    const current = tap('onRetryMore')
    await tick()
    assert.equal(page.data.loading, true)
    await new Promise(resolve => setTimeout(resolve, 0))
    const beforeOldScrolls = scrolls.length
    releaseOld()
    await old
    await tick()
    const afterOld = { loading: page.data.loading, count: ids(page).length, error: page.data.loadMoreError,
      toasts: toasts.filter(title => title === error).length, scrolls: scrolls.length - beforeOldScrolls }
    releaseCurrent?.()
    await current
    t.diagnostic(JSON.stringify({ recoveries: recoveries.length, afterOld, final: ids(page).slice(0, 4) }))
    assert.equal(recoveries.length, 2, '切回后的跨版本补读独立读取')
    assert.deepEqual(afterOld, { loading: true, count: 20, error: '', toasts: 0, scrolls: 0 })
    assert.equal(page.data.loading, false)
    assert.equal(page.data.loadMoreError, '')
    const latest = rows.slice(2, 41).reverse().map(row => row._id)
    const expected = scope === '搜索' ? ['42', '02', '01', ...latest] : ['02', '01', ...latest]
    assert.deepEqual(ids(page), expected.slice(0, 40))
  })
}

for (const scope of ['搜索', '月份']) {
  const searchScope = scope === '搜索'
  test(`round 81 ${scope}往返后普通续页独立读取${searchScope ? '并忽略旧失败' : '并允许当前失败后重试'}`, async t => {
    const [render] = renderPhotoFilterTemplates()
    const error = searchScope ? '合成旧续页失败' : '合成当前续页失败'
    const keyword = '周末 [a]'
    const rows = fixture(41).map(row => ({ ...row, momentDate: '2024-10-12', images: [] }))
    rows.push(makePost('42', { momentDate: '2024-11-12', images: [] }))
    const requests = []
    const releases = []
    const { page, cloud, toasts } = setup(rows, {
      mergeReads: true,
      async transport(action, request) {
        if (!request.cursor || (searchScope ? action !== 'searchMoments' || request.keyword !== keyword
          : action !== 'listMoments' || request.year !== 2024 || request.month !== 10)) return
        const attempt = requests.push(structuredClone(request))
        const receipt = await cloud.invoke(action, request)
        assert.equal(receipt.ok, true, receipt.error)
        assert.equal(receipt.data.timelineVersion, request.expectedTimelineVersion)
        assert.ok(!receipt.data.timelineChanged)
        if (attempt <= 2) await new Promise(resolve => { releases[attempt - 1] = resolve })
        return attempt === (searchScope ? 1 : 2) ? { ok: false, error } : receipt
      },
    })
    const control = handler => timelineControl(render, page, handler)
    const tap = handler => tapRendered(page, control(handler))
    const search = async value => {
      const input = findRenderedNode(render(page.data), attr => attr.bindconfirm === 'onSearchConfirm')
      assert.ok(input)
      page[input.attr.bindinput]({ detail: { value } })
      await tapRendered(page, input, 'bindconfirm')
      await tick()
    }
    const openMonth = async month => {
      openRecapDetails(render, page)
      const button = findRenderedNode(render(page.data), attr => attr.bindtap === 'onRecapMonthTap' && attr['data-month'] === month)
      await tapRendered(page, button)
      await tick()
      await tap('onOpenRecap')
      await tick()
    }
    const state = () => ({
      loading: page.data.loadingMore, count: ids(page).length, error: page.data.loadMoreError,
      toasts: toasts.filter(title => title === error).length,
    })
    await page.onShow()
    if (searchScope) await search(keyword)
    else {
      await showOctoberRecap(page, render, '41')
      await tap('onOpenRecap')
      await tick()
    }
    const head = ids(page)
    const revision = page.feedRevision
    assert.equal(head.length, 20)
    const old = tap('onRetryMore')
    await tick()
    assert.equal(typeof releases[0], 'function')
    if (searchScope) {
      await search('没有结果')
      assert.deepEqual(ids(page), [])
      await search(keyword)
    } else {
      await tap('onReturnToRecapAlbum')
      await tick()
      await openMonth(11)
      assert.deepEqual(ids(page), ['42'])
      await tap('onReturnToRecapAlbum')
      await tick()
      await openMonth(10)
    }
    assert.deepEqual(ids(page), head)
    assert.notEqual(page.feedRevision, revision)
    assert.deepEqual(page.nextCursor, requests[0].cursor)
    assert.equal(page.timelineVersion, requests[0].expectedTimelineVersion)
    const current = tap('onRetryMore')
    await tick()
    assert.equal(page.data.loadingMore, true)
    assert.equal(control('onRetryMore'), undefined)
    releases[0]()
    await old
    await tick()
    const afterOld = state()
    releases[1]?.()
    await current
    const afterCurrent = state()
    const retry = control('onRetryMore')
    const retryVisible = Boolean(findRenderedNode(render(page.data), attr => hasClass(attr, 'load-more__error')) && retry)
    if (!searchScope && retryVisible) await tapRendered(page, retry)
    const afterRetry = state()
    t.diagnostic(JSON.stringify({ requests: requests.length, afterOld, afterCurrent, retryVisible, afterRetry }))
    assert.deepEqual(afterOld, { loading: true, count: 20, error: '', toasts: 0 }, '旧回执到达后保留当前续页等待状态')
    assert.deepEqual(afterCurrent, searchScope
      ? { loading: false, count: 40, error: '', toasts: 0 }
      : { loading: false, count: 20, error, toasts: 1 })
    assert.equal(retryVisible, !searchScope)
    assert.equal(requests.length, searchScope ? 2 : 3)
    assert.ok(requests[0].cursor)
    for (const request of requests.slice(1)) assert.deepEqual(request, requests[0])
    assert.deepEqual(afterRetry, { loading: false, count: 40, error: '', toasts: searchScope ? 0 : 1 })
    const expected = rows.slice(0, searchScope ? 42 : 41).reverse().map(row => row._id)
    assert.deepEqual(ids(page), expected.slice(0, 40))
  })
}

for (const handler of ['onRelaxEmptySearch', 'onClearAllFilters']) {
  test(`round 80 旧空结果按钮 ${handler} 不改变刚完成的新搜索`, async t => {
    const [render] = renderPhotoFilterTemplates()
    const { page, calls, listCalls } = setup(fixture(2))
    const button = () => timelineControl(render, page, handler)
    await page.onShow()
    await submit(page, '第一组无结果')
    const stale = button()
    assert.ok(stale)
    await submit(page, '第二组无结果')
    page.onSearchInput({ detail: { value: '下一词草稿' } })
    const reads = () => calls.length + listCalls.length
    const before = reads()
    await tapRendered(page, stale)
    await tick()
    t.diagnostic(JSON.stringify({ extraReads: reads() - before, keyword: page.data.submittedKeyword }))
    assert.equal(reads(), before)
    assert.equal(page.data.submittedKeyword, '第二组无结果')
    await tapRendered(page, button())
    await tick()
    assert.equal(reads(), before + 1)
    assert.deepEqual(ids(page), ['02', '01'])
    assert.equal(page.data.draftKeyword, '下一词草稿')
  })
}

test('第452轮 空结果从原位放宽地点或标签并保留其余搜索条件', async () => {
  const [render] = renderPhotoFilterTemplates()
  const image = 'https://example.test/photo.jpg'
  for (const filter of ['location', 'tag']) {
    const { page, calls, listCalls } = setup([
      makePost('match', { content: '旧照片里的海边', images: [image], tag: 'travel' }),
    ])
    const nodes = attr => findRenderedNode(render(page.data), attr)
    const action = () => nodes(attr => attr.ariaLabel === (filter === 'location' ? '清除地点' : '清除标签'))
    await page.onShow()
    page.setData({ dateYear: 2024, dateMonth: 10, mediaFilter: 'image',
      locationKey: filter === 'location' ? '31,121' : '30,121', filterTag: filter === 'tag' ? 'daily' : 'travel' })
    await submit(page, '海边')
    page.onSearchInput({ detail: { value: '尚未提交的搜索' } })
    assert.deepEqual(ids(page), [])
    const empty = nodes(attr => hasClass(attr, 'empty-stage'))
    const clear = findRenderedNode(empty, attr => attr.ariaLabel === (filter === 'location' ? '清除地点' : '清除标签'))
    assert.ok(action())
    assert.equal(clear?.tag, 'wx-button', '空结果中的恢复操作应保留原生按钮焦点')
    const before = calls.length + listCalls.length
    await tapRendered(page, clear)
    await tick()
    assert.deepEqual(ids(page), ['match'])
    assert.deepEqual([page.data.dateYear, page.data.dateMonth, page.data.mediaFilter, page.data.submittedKeyword, page.data.draftKeyword],
      [2024, 10, 'image', '海边', '尚未提交的搜索'])
    assert.equal(page.data.locationKey, filter === 'location' ? '' : '30,121')
    assert.equal(page.data.filterTag, filter === 'tag' ? '' : 'travel')
    await tapRendered(page, clear)
    assert.equal(calls.length + listCalls.length, before + 1)
  }
})

test('第453轮 地点当天可一步扩大到本月，保留视频与搜索词', async t => {
  const [render, , , renderEmbedded] = renderPhotoFilterTemplates()
  const video = ['https://example.test/shore.mp4']
  const { page, calls, listCalls } = setup([
    makePost('today', { momentDate: '2024-10-12', content: '海边当天', videos: video }),
    makePost('same-month', { momentDate: '2024-10-09', content: '海边同月', videos: video }),
    makePost('other-month', { momentDate: '2024-09-28', content: '海边上月', videos: video }),
    makePost('other-place', { momentDate: '2024-10-09', content: '海边另一站', videos: video,
      location: { name: '另一站', latitude: 31, longitude: 121 } }),
    makePost('text-only', { momentDate: '2024-10-09', content: '海边文字', images: [] }),
    makePost('photo', { momentDate: '2024-10-09', content: '海边照片', images: ['https://example.test/shore.jpg'] }),
    makePost('other-word', { momentDate: '2024-10-09', content: '桥上', videos: video }),
  ])
  t.after(() => page.onHide())
  const control = handler => timelineControl(render, page, handler)
  await page.onShow()
  switchTimelineTab(render, page, 'map')
  await tick()
  await tapRendered(page.embeddedMap, findRenderedNode(renderEmbedded({ ...page.embeddedMap.properties, ...page.embeddedMap.data }), attr => attr.bindtap === 'onOpenMapPlace'))
  await tick()
  assert.equal(page.data.locationKey, '30.0000,121.0000')
  const dayPicker = findRenderedNode(render(page.data), attr => attr.bindchange === 'onPickTimelineDay')
  await page.onPickTimelineDay({ currentTarget: { dataset: { pickerRevision: dayPicker.attr['data-picker-revision'] } },
    detail: { value: '2024-10-12' } })
  await tapRendered(page, findRenderedNode(render(page.data), attr => attr.bindtap === 'onPickTimelineMedia' && attr['data-media'] === 'video'))
  await submit(page, '海边')
  page.onSearchInput({ detail: { value: '尚未提交的下一个词' } })
  assert.deepEqual(ids(page), ['today'])
  const before = calls.length
  const listsBefore = listCalls.length
  const month = control('onShowTimelineDayMonth')
  t.diagnostic(`当天结果 ${ids(page).length} 条，查看本月入口 ${Number(Boolean(month))} 个`)
  assert.equal(month?.tag, 'wx-button')
  await tapRendered(page, month)
  await tapRendered(page, month)
  const requests = calls.slice(before).map(({ year, month, momentDate, locationKey, mediaFilter, keyword }) =>
    ({ year, month, momentDate, locationKey, mediaFilter, keyword }))
  t.diagnostic(JSON.stringify(requests))
  assert.deepEqual(requests, [{ year: 2024, month: 10, momentDate: undefined,
    locationKey: '30.0000,121.0000', mediaFilter: 'video', keyword: '海边' }])
  assert.equal(listCalls.length, listsBefore)
  assert.deepEqual(ids(page), ['today', 'same-month'])
  assert.equal(page.data.draftKeyword, '尚未提交的下一个词')
  assert.equal(control('onShowTimelineDayMonth'), undefined)
  await tapRendered(page, control('onUndoTimelineFilters'))
  assert.deepEqual(ids(page), ['today'])
  assert.equal(page.data.dateDay, '2024-10-12')
  await tapRendered(page, month)
  assert.equal(calls.length, before + 2, '撤销后，旧日期按钮仍失效')
  await tapRendered(page, control('onShowTimelineDayMonth'))
  await tapRendered(page, control('onTogglePhotos'))
  assert.deepEqual(ids(page), ['photo'])
  const photoRead = calls.at(-1)
  assert.deepEqual([photoRead.year, photoRead.month, photoRead.momentDate, photoRead.locationKey, photoRead.mediaFilter, photoRead.keyword],
    [2024, 10, undefined, '30.0000,121.0000', 'image', '海边'])
  assert.equal(calls.length, before + 4)
})

test('第456轮 组合空结果可逐项放宽、撤销并从原文返回', async t => {
  const [render, renderDetail] = renderPhotoFilterTemplates()
  const video = ['https://example.test/shore.mp4']
  const rows = [
    makePost('my-text', { authorRole: 'A', content: '海边散步', images: [] }),
    makePost('partner-video', { content: '海边潮声', images: [], videos: video }),
    makePost('other-keyword', { authorRole: 'A', content: '山上日落', images: [], videos: video }),
  ]
  const keyword = '海边'
  const draft = ' 下次再找 '
  for (const [filter, id, wanted] of [
    ['author', 'partner-video', ['', 'video']],
    ['media', 'my-text', ['me', '']],
  ]) {
    const { page, calls, listCalls, navOptions, openDetail, wx, scrolls } = setup(rows, { memberB: { openid: 'partner' } })
    t.after(() => page.onUnload())
    const controls = searchReturnControls(render, page)
    const selected = () => [page.data.authorFilter, page.data.mediaFilter]
    const readScope = () => calls.slice(start).map(call => [call.keyword, call.authorFilter ?? '', call.mediaFilter ?? ''])
    const empty = () => controls.find(attr => hasClass(attr, 'empty-stage'))
    const relax = kind => findRenderedNode(empty(), attr => attr.bindtap === 'onRelaxEmptySearch' && attr['data-empty-filter'] === kind)
    const undo = () => controls.find(attr => attr.bindtap === 'onUndoTimelineFilters')
    const assertEmpty = () => {
      assert.deepEqual(ids(page), [])
      assert.equal(page.data.total, 0)
      assert.deepEqual(selected(), ['me', 'video'])
      assert.ok(JSON.stringify(empty()).includes('没有符合条件的回忆'))
      assert.equal(relax('author')?.tag, 'wx-button')
      assert.equal(relax('media')?.tag, 'wx-button')
    }

    await page.onShow()
    const start = calls.length
    controls.type(keyword)
    controls.tap('onSearchConfirm')
    await tick()
    await tapRendered(page, controls.find(attr => attr.bindtap === 'onPickTimelineAuthor' && attr['data-author'] === 'me'))
    assert.deepEqual(ids(page), ['my-text'])
    await tapRendered(page, controls.find(attr => attr.bindtap === 'onPickTimelineMedia' && attr['data-media'] === 'video'))
    controls.type(draft)
    assertEmpty()

    const oldRelax = relax(filter)
    await tapRendered(page, oldRelax)
    assert.deepEqual(ids(page), [id])
    assert.deepEqual(selected(), wanted)
    const oldCard = controls.card(id)
    const oldUndo = undo()
    assert.ok(oldUndo?.attr.ariaLabel.includes(keyword))
    await tapRendered(page, oldUndo)
    assertEmpty()
    assert.equal(undo(), undefined)
    const beforeStale = calls.length + listCalls.length
    await tapRendered(page, oldRelax)
    await tapRendered(page, oldCard)
    await tapRendered(page, oldUndo)
    assert.equal(calls.length + listCalls.length, beforeStale)
    assert.equal(navOptions.length, 0)

    await tapRendered(page, relax(filter))
    assert.deepEqual(ids(page), [id])
    let offset = 70
    page.onPageScroll({ scrollTop: offset })
    page.measureTimeline = async () => ({ scrollTop: offset, cards: [{ dataset: { id }, top: 20 - offset, bottom: 120 - offset }] })
    wx.pageScrollTo = options => { scrolls.push(options); offset = options.scrollTop }
    await tapRendered(page, controls.card(id))
    assert.equal(navOptions.length, 1)
    const request = navOptions[0]
    const params = new URL(request.url, 'https://app.test').searchParams
    assert.deepEqual(JSON.parse(params.get('filters')), { keyword, ...(wanted[0] && { authorFilter: wanted[0] }),
      ...(wanted[1] && { mediaFilter: wanted[1] }) })
    const channel = { on() {}, off() {}, emit: (name, ...args) => request.events[name]?.(...args) }
    request.success({ eventChannel: channel })
    page.onHide()
    const detail = await openDetail(channel)
    assert.equal(detail.data.item?.id, id, `${request.url} · ${detail.data.loadError}`)
    const beforeReturn = calls.length + listCalls.length
    const back = findRenderedNode(renderDetail(detail.data), attr => attr.bindtap === 'onReturnToFilteredTimeline')
    const backDeltas = []
    wx.navigateBack = async ({ delta }) => { backDeltas.push(delta) }
    await tapRendered(detail, back)
    assert.deepEqual(backDeltas, [1])
    detail.onUnload()
    offset = 0
    await page.onShow()
    const returned = { id: ids(page), filters: selected(), input: controls.state().input, offset,
      reads: calls.length + listCalls.length - beforeReturn }
    assert.deepEqual(returned, { id: [id], filters: wanted, input: draft, offset: 70, reads: 0 })
    assert.ok(controls.card(id))
    await tapRendered(page, undo())
    assertEmpty()
    assert.equal(controls.state().input, draft)
    const requests = readScope()
    const combined = [keyword, 'me', 'video']
    const relaxed = [keyword, ...wanted]
    assert.deepEqual(requests, [[keyword, '', ''], [keyword, 'me', ''], combined, relaxed, combined, relaxed, combined])
    t.diagnostic(JSON.stringify({ filter, requests, returned }))
  }
})

test('第460批 作者关键词查找可一步扩大到当年并从原文回到原查找', async t => {
  const [render, renderDetail] = renderPhotoFilterTemplates()
  const { page, calls, listCalls, navOptions, openDetail, wx } = setup([
    makePost('wanted', { authorRole: 'A', momentDate: '2024-11-09', content: '海边散步', images: [] }),
    makePost('outside-year', { authorRole: 'A', momentDate: '2023-11-09', content: '海边散步' }),
    makePost('other-author', { momentDate: '2024-11-09', content: '海边散步' }),
    makePost('other-word', { authorRole: 'A', momentDate: '2024-10-09', content: '山上' }),
  ], { memberB: { openid: 'partner' } })
  t.after(() => page.onUnload())
  const controls = searchReturnControls(render, page)
  const yearButton = () => controls.find(attr => attr.bindtap === 'onShowTimelineMonthYear')
  await page.onShow()
  const datePicker = controls.find(attr => attr.bindchange === 'onPickPlaceMonth')
  await page.onPickPlaceMonth({ currentTarget: { dataset: { pickerRevision: datePicker.attr['data-picker-revision'] } },
    detail: { value: '2024-10' } })
  await submit(page, '海边')
  await tapRendered(page, controls.find(attr => attr.bindtap === 'onPickTimelineAuthor' && attr['data-author'] === 'me'))
  controls.type(' 另一个词 ')
  assert.deepEqual(ids(page), [])
  assert.equal(page.data.dateMonth, 10)
  const before = calls.length
  const old = yearButton()
  assert.equal(old?.tag, 'wx-button')
  await tapRendered(page, old)
  await tapRendered(page, old)
  assert.deepEqual(ids(page), ['wanted'])
  assert.deepEqual(calls.slice(before).map(({ year, month, keyword, authorFilter }) => [year, month, keyword, authorFilter]),
    [[2024, undefined, '海边', 'me']])
  assert.equal(yearButton(), undefined)
  await tapRendered(page, controls.card('wanted'))
  const request = navOptions[0]
  const filters = new URL(request.url, 'https://app.test').searchParams.get('filters')
  assert.deepEqual(JSON.parse(filters), { keyword: '海边', year: 2024, authorFilter: 'me' })
  const channel = { on() {}, off() {}, emit: (name, ...args) => request.events[name]?.(...args) }
  request.success({ eventChannel: channel })
  page.onHide()
  const detail = await openDetail(channel)
  assert.equal(detail.data.item?.id, 'wanted')
  const beforeBack = calls.length + listCalls.length
  wx.navigateBack = async () => {}
  await tapRendered(detail, findRenderedNode(renderDetail(detail.data), attr => attr.bindtap === 'onReturnToFilteredTimeline'))
  detail.onUnload()
  await page.onShow()
  assert.equal(calls.length + listCalls.length, beforeBack)
  assert.deepEqual(ids(page), ['wanted'])
  assert.equal(controls.state().input, ' 另一个词 ')
  await tapRendered(page, controls.find(attr => attr.bindtap === 'onUndoTimelineFilters'))
  assert.equal(page.data.dateMonth, 10)
  assert.deepEqual(ids(page), [])
  t.diagnostic('当月 0 条，单次按年查找 1 条且作者与关键词保留，详情回程新增列表读取 0 次')
})

test('第461批 按年查找可一步换年，读完原文回到该年的结果', async t => {
  const [render, renderDetail] = renderPhotoFilterTemplates()
  const { page, calls, listCalls, navOptions, openDetail, wx } = setup([
    makePost('2024-shore', { authorRole: 'A', momentDate: '2024-11-09', content: '海边散步' }),
    makePost('2023-shore', { authorRole: 'A', momentDate: '2023-11-09', content: '海边散步', images: [] }),
    makePost('2023-partner', { momentDate: '2023-11-09', content: '海边散步' }),
  ], { memberB: { openid: 'partner' } })
  t.after(() => page.onUnload())
  const controls = searchReturnControls(render, page)
  const yearStep = offset => controls.find(attr => attr.bindtap === 'onStepTimelineYear' && attr['data-year-offset'] === offset)
  const pickMonth = async value => {
    openTimelineFilters(render, page)
    const picker = controls.find(attr => attr.bindchange === 'onPickPlaceMonth')
    await page.onPickPlaceMonth({ currentTarget: { dataset: { pickerRevision: picker.attr['data-picker-revision'] } },
      detail: { value } })
  }
  await page.onShow()
  await pickMonth('2024-11')
  await submit(page, '海边')
  await tapRendered(page, controls.find(attr => attr.bindtap === 'onPickTimelineAuthor' && attr['data-author'] === 'me'))
  await tapRendered(page, controls.find(attr => attr.bindtap === 'onShowTimelineMonthYear'))
  assert.equal(controls.find(attr => attr.bindchange === 'onPickPlaceYear')?.tag, 'wx-picker')
  assert.deepEqual(ids(page), ['2024-shore'])
  controls.type('未提交的词')
  const before = calls.length
  const previous = yearStep(-1)
  assert.equal(previous?.tag, 'wx-button')
  await tapRendered(page, previous)
  await tapRendered(page, previous)
  assert.deepEqual(ids(page), ['2023-shore'])
  assert.deepEqual(calls.slice(before).map(({ year, month, keyword, authorFilter }) => [year, month, keyword, authorFilter]),
    [[2023, undefined, '海边', 'me']])
  await tapRendered(page, controls.card('2023-shore'))
  const request = navOptions[0]
  const channel = { on() {}, off() {}, emit: (name, ...args) => request.events[name]?.(...args) }
  request.success({ eventChannel: channel })
  page.onHide()
  const detail = await openDetail(channel)
  assert.equal(detail.data.item?.id, '2023-shore', detail.data.loadError || request.url)
  const beforeBack = calls.length + listCalls.length
  wx.navigateBack = async () => {}
  await tapRendered(detail, findRenderedNode(renderDetail(detail.data), attr => attr.bindtap === 'onReturnToFilteredTimeline'))
  detail.onUnload()
  await page.onShow()
  assert.equal(calls.length + listCalls.length, beforeBack)
  assert.deepEqual(ids(page), ['2023-shore'])
  assert.equal(controls.state().input, '未提交的词')
  await tapRendered(page, yearStep(1))
  assert.deepEqual(ids(page), ['2024-shore'])
  await pickMonth('1970-01')
  await tapRendered(page, controls.find(attr => attr.bindtap === 'onShowTimelineMonthYear'))
  assert.equal(yearStep(-1), undefined)
  const bounds = page.data.timelineDayEnd
  const beforeFuture = calls.length
  await pickMonth('9999-12')
  assert.equal(calls.length, beforeFuture)
  await pickMonth(bounds.slice(0, 7))
  assert.equal(controls.find(attr => attr.bindtap === 'onStepTimelineMonth' && attr['data-month-offset'] === 1), undefined)
  await tapRendered(page, controls.find(attr => attr.bindtap === 'onShowTimelineMonthYear'))
  assert.equal(yearStep(1), undefined)
  t.diagnostic('相邻换年各 1 次点按，换年 1 次读取，原文回程新增列表读取 0 次')
})

test('第462批 普通关键词查找可直接按年筛选，打开原文后回到同一组结果', async t => {
  const [render, renderDetail] = renderPhotoFilterTemplates()
  const photo = ['https://example.test/shore.jpg']
  const { page, calls, listCalls, navOptions, openDetail, wx } = setup([
    makePost('same-year', { authorRole: 'A', momentDate: '2024-03-09', content: '海边散步', images: photo }),
    makePost('other-year', { authorRole: 'A', momentDate: '2023-11-09', content: '海边散步', images: photo }),
    makePost('other-author', { momentDate: '2024-11-09', content: '海边散步', images: photo }),
    makePost('text-only', { authorRole: 'A', momentDate: '2024-11-09', content: '海边散步', images: [] }),
  ], { memberB: { openid: 'partner' } })
  t.after(() => page.onUnload())
  const controls = searchReturnControls(render, page)
  const find = controls.find
  await page.onShow()
  await submit(page, '海边')
  await tapRendered(page, find(attr => attr.bindtap === 'onPickTimelineAuthor' && attr['data-author'] === 'me'))
  await tapRendered(page, find(attr => attr.bindtap === 'onTogglePhotos'))
  controls.type('未提交的新词')
  const picker = find(attr => attr.bindchange === 'onPickPlaceYear')
  t.diagnostic(`普通组合查找的直接按年入口 ${Number(Boolean(picker))} 个`)
  assert.equal(picker?.tag, 'wx-picker')
  const pickYear = value => page.onPickPlaceYear({ currentTarget: { dataset: { pickerRevision: picker.attr['data-picker-revision'] } },
    detail: { value } })
  const before = calls.length
  await pickYear('2024-01-01')
  await pickYear('2023-01-01')
  assert.deepEqual(ids(page), ['same-year'])
  assert.deepEqual(calls.slice(before).map(({ year, month, keyword, authorFilter, mediaFilter }) =>
    [year, month, keyword, authorFilter, mediaFilter]), [[2024, undefined, '海边', 'me', 'image']])
  await tapRendered(page, controls.card('same-year'))
  const request = navOptions[0]
  const channel = { on() {}, off() {}, emit: (name, ...args) => request.events[name]?.(...args) }
  request.success({ eventChannel: channel })
  page.onHide()
  const detail = await openDetail(channel)
  assert.equal(detail.data.item?.id, 'same-year')
  const beforeBack = calls.length + listCalls.length
  wx.navigateBack = async () => {}
  await tapRendered(detail, findRenderedNode(renderDetail(detail.data), attr => attr.bindtap === 'onReturnToFilteredTimeline'))
  detail.onUnload()
  await page.onShow()
  assert.equal(calls.length + listCalls.length, beforeBack)
  assert.deepEqual(ids(page), ['same-year'])
  assert.equal(controls.state().input, '未提交的新词')
  const undo = find(attr => attr.bindtap === 'onUndoTimelineFilters')
  if (undo) await tapRendered(page, undo)
  else await tapRendered(page, find(attr => attr.bindtap === 'onClearPlaceMonth'))
  assert.deepEqual(ids(page).sort(), ['other-year', 'same-year'])
})

test('第463批 按日组合查找可一步扩大到当年，读完原文还能撤销回原日', async t => {
  const [render, renderDetail] = renderPhotoFilterTemplates()
  const photo = ['https://example.test/shore.jpg']
  const { page, calls, listCalls, navOptions, openDetail, wx } = setup([
    makePost('wanted', { authorRole: 'A', momentDate: '2024-11-09', content: '海边散步', images: photo }),
    makePost('outside-year', { authorRole: 'A', momentDate: '2023-11-09', content: '海边散步', images: photo }),
    makePost('other-author', { momentDate: '2024-11-09', content: '海边散步', images: photo }),
    makePost('text-only', { authorRole: 'A', momentDate: '2024-11-09', content: '海边散步' }),
  ], { memberB: { openid: 'partner' } })
  t.after(() => page.onUnload())
  const controls = searchReturnControls(render, page)
  const find = controls.find
  await page.onShow()
  const picker = find(attr => attr.bindchange === 'onPickTimelineDay')
  await page.onPickTimelineDay({ currentTarget: { dataset: { pickerRevision: picker.attr['data-picker-revision'] } },
    detail: { value: '2024-10-12' } })
  await submit(page, '海边')
  await tapRendered(page, find(attr => attr.bindtap === 'onPickTimelineAuthor' && attr['data-author'] === 'me'))
  await tapRendered(page, find(attr => attr.bindtap === 'onTogglePhotos'))
  controls.type('尚未提交的其他词')
  assert.deepEqual(ids(page), [])
  const before = calls.length
  const yearControl = () => find(attr => attr.bindtap === 'onShowTimelineMonthYear')
  const direct = yearControl()
  if (!direct) await tapRendered(page, find(attr => attr.bindtap === 'onShowTimelineDayMonth'))
  await tapRendered(page, yearControl())
  t.diagnostic(`从原日扩大到当年需要 ${direct ? 1 : 2} 次点按，列表读取 ${calls.length - before} 次`)
  assert.equal(direct?.tag, 'wx-button')
  await tapRendered(page, direct)
  assert.deepEqual(calls.slice(before).map(({ year, month, momentDate, keyword, authorFilter, mediaFilter }) =>
    [year, month, momentDate, keyword, authorFilter, mediaFilter]), [[2024, undefined, undefined, '海边', 'me', 'image']])
  assert.deepEqual(ids(page), ['wanted'])

  await tapRendered(page, controls.card('wanted'))
  const request = navOptions[0]
  const channel = { on() {}, off() {}, emit: (name, ...args) => request.events[name]?.(...args) }
  request.success({ eventChannel: channel })
  page.onHide()
  const detail = await openDetail(channel)
  assert.equal(detail.data.item?.id, 'wanted')
  const beforeBack = calls.length + listCalls.length
  let backs = 0
  wx.navigateBack = async () => { backs++ }
  await tapRendered(detail, findRenderedNode(renderDetail(detail.data), attr => attr.bindtap === 'onReturnToFilteredTimeline'))
  detail.onUnload()
  await page.onShow()
  assert.equal(backs, 1)
  assert.equal(calls.length + listCalls.length, beforeBack)
  assert.deepEqual(ids(page), ['wanted'])
  assert.equal(controls.state().input, '尚未提交的其他词')
  await tapRendered(page, find(attr => attr.bindtap === 'onUndoTimelineFilters'))
  assert.equal(page.data.dateDay, '2024-10-12')
  assert.deepEqual(ids(page), [])
  const restored = calls.length
  await tapRendered(page, direct)
  assert.equal(calls.length, restored)
  await tapRendered(page, yearControl())
  assert.deepEqual(ids(page), ['wanted'])
})

test('第464批 搜索无结果时一起放宽作者与媒体，保留原词和日期', async t => {
  const [render, renderDetail] = renderPhotoFilterTemplates()
  const image = ['https://example.test/shore.jpg']
  const { page, calls, listCalls, navOptions, openDetail, wx } = setup([
    makePost('wanted', { momentDate: '2024-10-12', content: '海边散步', images: [] }),
    makePost('wrong-day', { momentDate: '2024-10-11', content: '海边散步' }),
    makePost('wrong-word', { momentDate: '2024-10-12', content: '山上散步', images: image }),
  ], { memberB: { openid: 'partner' } })
  t.after(() => page.onUnload())
  const controls = searchReturnControls(render, page)
  const find = controls.find
  const byFilter = filter => find(attr => attr.bindtap === 'onRelaxEmptySearch' && attr['data-empty-filter'] === filter)
  await page.onShow()
  const picker = find(attr => attr.bindchange === 'onPickTimelineDay')
  await page.onPickTimelineDay({ currentTarget: { dataset: { pickerRevision: picker.attr['data-picker-revision'] } },
    detail: { value: '2024-10-12' } })
  await submit(page, '海边')
  await tapRendered(page, find(attr => attr.bindtap === 'onPickTimelineAuthor' && attr['data-author'] === 'me'))
  await tapRendered(page, find(attr => attr.bindtap === 'onTogglePhotos'))
  controls.type('尚未提交的关键词')
  assert.deepEqual(ids(page), [])
  const before = calls.length
  const direct = byFilter('author-media')
  if (direct) await tapRendered(page, direct)
  else {
    await tapRendered(page, byFilter('author'))
    assert.deepEqual(ids(page), [])
    await tapRendered(page, byFilter('media'))
  }
  t.diagnostic(`找到伴侣的纯文字回忆：点按 ${direct ? 1 : 2} 次，列表读取 ${calls.length - before} 次`)
  assert.deepEqual(ids(page), ['wanted'])
  assert.equal(direct?.tag, 'wx-button')
  assert.deepEqual(calls.slice(before).map(({ momentDate, keyword, authorFilter, mediaFilter }) =>
    [momentDate, keyword, authorFilter, mediaFilter]), [['2024-10-12', '海边', undefined, undefined]])
  await tapRendered(page, direct)
  assert.equal(calls.length, before + 1)

  await tapRendered(page, controls.card('wanted'))
  const request = navOptions[0]
  const channel = { on() {}, off() {}, emit: (name, ...args) => request.events[name]?.(...args) }
  request.success({ eventChannel: channel })
  page.onHide()
  const detail = await openDetail(channel)
  assert.equal(detail.data.item?.id, 'wanted', `${request.url} · ${detail.data.loadError}`)
  const beforeBack = calls.length + listCalls.length
  let backs = 0
  wx.navigateBack = async () => { backs++ }
  await tapRendered(detail, findRenderedNode(renderDetail(detail.data), attr => attr.bindtap === 'onReturnToFilteredTimeline'))
  detail.onUnload()
  await page.onShow()
  assert.equal(backs, 1)
  assert.equal(calls.length + listCalls.length, beforeBack)
  assert.deepEqual(ids(page), ['wanted'])
  assert.equal(controls.state().input, '尚未提交的关键词')
  await tapRendered(page, find(attr => attr.bindtap === 'onUndoTimelineFilters'))
  assert.deepEqual([page.data.dateDay, page.data.authorFilter, page.data.mediaFilter], ['2024-10-12', 'me', 'image'])
  assert.deepEqual(ids(page), [])
})

test('第157轮 换词和切回原词后，旧搜索卡片失效，当前卡片仍可打开', async () => {
  const [render] = renderPhotoFilterTemplates()
  const lake = makePost('lake', { content: '湖边散步' })
  const park = makePost('park', { content: '公园散步' })
  let release
  let holdRefresh = false
  const { page, navigation, cloud } = setup([lake, park], {
    beforeSearch() {
      if (holdRefresh) return new Promise(resolve => { release = resolve })
    },
  })
  const card = id => findRenderedNode(render(page.data), attr => attr.bindtap === 'onTapScene' && attr['data-id'] === id)
  await page.onShow()
  await submit(page, '湖边')
  const oldLake = card('lake')
  await submit(page, '公园')
  assert.deepEqual(ids(page), ['park'])
  tapRendered(page, oldLake)
  assert.deepEqual(navigation, [], '旧湖边卡片不能带着公园筛选打开详情')

  await submit(page, '湖边')
  assert.ok(card('lake'))
  tapRendered(page, oldLake)
  assert.deepEqual(navigation, [], '相同关键词再次生效时，原先的卡片事件仍然过期')

  holdRefresh = true
  const refreshing = page.onPullDownRefresh()
  await tick()
  const removedWhileRefreshing = card('lake')
  park.content = '公园里的湖边'
  lake.content = '改过的正文'
  cloud.setTimelineVersion(1)
  holdRefresh = false
  release()
  await refreshing
  assert.deepEqual(ids(page), ['park'])
  tapRendered(page, removedWhileRefreshing)
  assert.deepEqual(navigation, [], '同次刷新移出的卡片即使版本匹配也不能打开')

  page.onSearchInput({ detail: { value: '未提交草稿' } })
  tapRendered(page, card('park'))
  assert.equal(navigation.length, 1)
  const detail = new URL(navigation[0], 'https://app.test')
  assert.equal(detail.searchParams.get('id'), 'park')
  assert.deepEqual(JSON.parse(detail.searchParams.get('filters')), { keyword: '湖边' })
})

test('第157轮 旧搜索栏清除键在换词后及切回原词后均失效，当前键清除一次并保留草稿', async () => {
  const [render] = renderPhotoFilterTemplates()
  const { page, calls, listCalls } = setup([
    makePost('lake', { content: '湖边散步' }),
    makePost('park', { content: '公园散步' }),
  ])
  const clear = () => findRenderedNode(render(page.data), attr => attr.bindtap === 'onClearSearch')
  const reads = () => calls.length + listCalls.length
  await page.onShow()
  await submit(page, '湖边')
  const oldClear = clear()
  await submit(page, '公园')
  page.onSearchInput({ detail: { value: ' 下一词草稿 ' } })
  const before = reads()
  tapRendered(page, oldClear)
  await tick()
  assert.deepEqual([reads() - before, page.data.submittedKeyword, page.data.searchKeyword, ids(page)],
    [0, '公园', ' 下一词草稿 ', ['park']])

  await submit(page, '湖边')
  const current = clear()
  page.onSearchInput({ detail: { value: ' 下一词草稿 ' } })
  const beforeClear = reads()
  tapRendered(page, oldClear)
  await tick()
  assert.deepEqual([reads() - beforeClear, page.data.submittedKeyword, page.data.searchKeyword],
    [0, '湖边', ' 下一词草稿 '])
  tapRendered(page, current)
  await tick()
  assert.deepEqual([reads() - beforeClear, page.data.submittedKeyword, page.data.searchKeyword, clear()],
    [1, '', ' 下一词草稿 ', undefined])
  assert.equal(listCalls.at(-1).keyword, undefined)
  assert.deepEqual(ids(page).sort(), ['lake', 'park'])
})

for (const scope of ['普通', '搜索', '月份']) {
  test(`round 76 ${scope}时间线续页只接受当前按钮，触底不会自动重试`, async () => {
    const [render] = renderPhotoFilterTemplates()
    let fail = true
    const beforePage = request => fail && request.cursor ? '合成续页失败' : undefined
    const rows = fixture(41).map(row => ({ ...row, momentDate: '2024-10-12' }))
    const { page, calls, listCalls } = setup(rows, { beforeList: beforePage, beforeSearch: beforePage })
    const button = () => findRenderedNode(render(page.data), attr => attr.bindtap === 'onRetryMore')
    await page.onShow()
    if (scope === '搜索') await submit(page)
    if (scope === '月份') {
      await showOctoberRecap(page, render, '41')
      await tapRendered(page, findRenderedNode(render(page.data), attr => attr.bindtap === 'onOpenRecap'))
      await tick()
      assert.deepEqual([page.data.dateYear, page.data.dateMonth], [2024, 10])
    }
    const reads = () => (scope === '搜索' ? calls : listCalls).filter(request => request.cursor)
    const initial = ids(page)
    assert.equal(initial.length, 20)
    const idle = button()
    assert.equal(idle.children.join(''), '加载更多')
    if (scope === '搜索') await tapRendered(page, idle)
    else await page.onReachBottom()
    assert.equal(reads().length, 1)
    assert.equal(page.data.loadMoreError, '合成续页失败')
    const counts = []
    await page.onReachBottom()
    counts.push(reads().length)
    await tapRendered(page, idle)
    counts.push(reads().length)
    const firstRetry = button()
    await tapRendered(page, firstRetry)
    counts.push(reads().length)
    await tapRendered(page, firstRetry)
    counts.push(reads().length)
    assert.deepEqual(ids(page), initial)
    assert.equal(page.data.loadMoreError, '合成续页失败')

    fail = false
    await tapRendered(page, button())
    counts.push(reads().length)
    assert.deepEqual(ids(page).slice(0, 20), initial)
    assert.equal(ids(page).length, 40)
    assert.equal(page.data.loadMoreError, '')
    assert.equal(button().children.join(''), '加载更多')
    await page.onReachBottom()
    counts.push(reads().length)
    assert.equal(new Set(ids(page)).size, 41)
    assert.equal(button(), undefined)
    const [first] = reads()
    assert.deepEqual(reads().slice(0, -1), Array(reads().length - 1).fill(first))
    assert.deepEqual([first.keyword, first.year, first.month], scope === '搜索'
      ? ['周末 [a]', undefined, undefined] : scope === '月份' ? [undefined, 2024, 10] : [undefined, undefined, undefined])
    assert.deepEqual(counts, [1, 1, 2, 2, 3, 4], '依次为触底、旧加载更多、当前重试、旧重试、当前重试成功、正常触底')
  })
}

test('round 76 首屏空列表、带缓存和跨筛选时拒绝旧错误按钮', async () => {
  const [render] = renderPhotoFilterTemplates()
  let fail = true
  const beforePage = request => fail && request.cursor === null ? '合成首屏失败' : undefined
  const { page, calls, listCalls } = setup(fixture(2), { beforeList: beforePage, beforeSearch: beforePage })
  const banner = () => findRenderedNode(render(page.data), attr => attr.bindtap === 'onRetry')
  const reads = () => [...listCalls, ...calls].filter(request => request.cursor === null).length
  const counts = []
  await page.onShow()
  assert.deepEqual(ids(page), [])
  const cold = banner()
  await tapRendered(page, cold)
  assert.equal(reads(), 2)
  await tapRendered(page, cold)
  counts.push(reads())
  fail = false
  await tapRendered(page, banner())
  assert.equal(ids(page).length, 2)
  assert.equal(banner(), undefined)
  counts.push(reads())

  fail = true
  await page.onPullDownRefresh()
  const cached = banner()
  assert.equal(ids(page).length, 2)
  await tapRendered(page, cached)
  assert.equal(ids(page).length, 2)
  await tapRendered(page, cached)
  counts.push(reads())
  const oldScope = banner()
  await submit(page)
  assert.deepEqual(ids(page), [])
  assert.equal(page.data.loadError, '合成首屏失败')
  await tapRendered(page, oldScope)
  counts.push(reads())
  fail = false
  const current = banner()
  await tapRendered(page, current)
  assert.equal(page.data.loadError, '')
  assert.equal(ids(page).length, 2)
  await tapRendered(page, current)
  counts.push(reads())
  assert.equal(calls.at(-1).keyword, '周末 [a]')
  assert.deepEqual(counts, [2, 3, 5, 6, 7], '依次为冷启动旧事件、冷启动恢复、缓存旧事件、跨筛选旧事件、恢复后旧事件')
})

for (const search of [false, true]) {
  for (const late of [true, false]) {
    test(`#60 删除确认${late ? '晚于' : '早于'}返回：${search ? '搜索' : '时间线'}补读一次并保留查询`, async t => {
      const rows = fixture(2)
      const { page, cloud, calls, listCalls, navOptions, listState } = setup(rows)
      const [renderTimeline] = renderPhotoFilterTemplates()
      const find = match => findRenderedNode(renderTimeline(page.data), match)
      const scene = () => find(attr => hasClass(attr, 'scene') && attr['data-id'] === '02')
      const reads = () => search ? calls.length : listCalls.filter(call => Object.hasOwn(call, 'cursor')).length
      await page.onShow()
      if (search) {
        const input = find(attr => attr.bindconfirm === 'onSearchConfirm')
        page[input.attr.bindinput]({ detail: { value: '周末 [a]' } })
        tapRendered(page, input, 'bindconfirm')
        await tick()
        page[input.attr.bindinput]({ detail: { value: '下一词草稿' } })
      }
      const oldRow = scene()
      tapRendered(page, oldRow)
      const [request] = navOptions
      request.success({ eventChannel: {} })
      page.onHide()
      if (late) {
        request.events.momentDetailClosed()
        await page.onShow()
        assert.equal(scene().attr.bindtap, 'onTapScene')
      }
      const before = reads()
      rows.pop()
      cloud.setTimelineVersion(1)
      listState.markMomentsListStale()
      request.events.momentDeleted('02')
      request.events.momentDetailClosed()
      let blocked
      if (late) {
        tapRendered(page, oldRow)
        blocked = navOptions.length === 1 && !scene()?.attr.bindtap
      } else {
        assert.equal(reads(), before, '隐藏时由返回刷新负责补读')
        await page.onShow()
      }
      await tick()
      const result = { reads: reads() - before, ids: ids(page), ...(late ? { blocked } : {}) }
      t.diagnostic(JSON.stringify(result))
      assert.deepEqual(result, { reads: 1, ids: ['01'], ...(late ? { blocked: true } : {}) })
      request.events.momentDeleted('02')
      tapRendered(page, oldRow)
      await tick()
      assert.deepEqual([reads() - before, navOptions.length], [1, 1], '已移除的旧行和重复回执都应失效')
      assert.deepEqual([page.data.submittedKeyword, page.data.draftKeyword], search ? ['周末 [a]', '下一词草稿'] : ['', ''])
      if (search) assert.equal(calls.at(-1).keyword, '周末 [a]')
    })
  }
}

test('#60 删除确认期间更换搜索词，迟到的旧结果不能恢复已删除行', async () => {
  const rows = fixture(2)
  const started = Promise.withResolvers()
  const release = Promise.withResolvers()
  let held = false
  const { page, cloud, calls, navOptions, listState } = setup(rows, {
    async transport(action, payload) {
      if (action !== 'searchMoments' || payload.keyword !== '周末' || held) return
      held = true
      const old = await cloud.invoke(action, payload)
      started.resolve()
      await release.promise
      return old
    },
  })
  const [renderTimeline] = renderPhotoFilterTemplates()
  const find = match => findRenderedNode(renderTimeline(page.data), match)
  await page.onShow()
  tapRendered(page, find(attr => hasClass(attr, 'scene') && attr['data-id'] === '02'))
  const [request] = navOptions
  request.success({ eventChannel: {} })
  page.onHide()
  request.events.momentDetailClosed()
  await page.onShow()

  const input = find(attr => attr.bindconfirm === 'onSearchConfirm')
  page[input.attr.bindinput]({ detail: { value: '周末' } })
  tapRendered(page, input, 'bindconfirm')
  await started.promise
  page[input.attr.bindinput]({ detail: { value: '未提交草稿' } })
  rows.pop()
  cloud.setTimelineVersion(1)
  listState.markMomentsListStale()
  request.events.momentDeleted('02')
  await tick()
  release.resolve()
  await tick()
  assert.deepEqual(calls.map(call => call.keyword), ['周末', '周末'])
  assert.deepEqual(ids(page), ['01'])
  assert.deepEqual([page.data.submittedKeyword, page.data.draftKeyword], ['周末', '未提交草稿'])
})

test('#244 月回顾的历史年月、原文锚点及续页各自保持范围', async () => {
  const [renderTimeline, renderDetail] = renderPhotoFilterTemplates()
  const a = { year: 2024, month: 10 }
  const b = { year: 2025, month: 10 }
  const monthRows = (prefix, year) => fixture().map((row, index) => ({
    ...row, _id: `${prefix}-${row._id}`, momentDate: `${year}-10-12`, content: `原文 ${prefix} ${index + 1}`, images: [],
  }))
  const aRows = monthRows('a', a.year)
  const bRows = monthRows('b', b.year)
  const ordered = rows => rows.map(row => row._id).reverse()
  const aPage = Promise.withResolvers()
  const bPage = Promise.withResolvers()
  let aReads = 0
  const { page, listCalls, openDetail, navigation, scrolls, toasts } = setup([...aRows, ...bRows], {
    memberB: { openid: 'partner' },
    beforeList(request) {
      if (!request.cursor) return
      if (request.year === a.year && ++aReads === 1) return aPage.promise
      if (request.year === a.year && aReads === 2) return '该月续页暂不可用'
      if (request.year === b.year) return bPage.promise
    },
  })
  const rendered = match => findRenderedNode(renderTimeline(page.data), match)
  const tap = match => tapRendered(page, rendered(match))
  const recap = async ({ year, month }) => {
    tap(attr => attr['data-mode'] === 'recap')
    openRecapDetails(renderTimeline, page)
    const picker = rendered(attr => attr.bindchange === 'onPickRecapYear')
    assert.ok(picker)
    const index = page.data.recapYears.indexOf(year)
    assert.ok(index >= 0, `年份选项应包含 ${year}`)
    page[picker.attr.bindchange]({
      currentTarget: { dataset: { revision: picker.attr['data-revision'] } },
      detail: { value: String(index) },
    })
    tap(attr => attr['data-month'] === month)
    await tick()
    assert.deepEqual([page.data.recapYear, page.data.recapMonth], [year, month])
  }
  const openMonth = () => tap(attr => attr.bindtap === 'onOpenRecap')
  const timelineReads = () => listCalls.filter(call => Object.hasOwn(call, 'cursor') && call.year && call.month)
  const monthShown = scope => assert.deepEqual([page.data.dateYear, page.data.dateMonth], [scope.year, scope.month])

  await page.onShow()
  await recap(a)
  assert.equal(rendered(attr => attr.bindtap === 'onOpenRecap').children.join(''), '查看当月全部回忆 →')
  openMonth()
  await tick()
  monthShown(a)
  assert.deepEqual(ids(page), ordered(aRows).slice(0, 20))
  const late = page.onReachBottom()
  assert.equal(page.data.loadingMore, true)

  await recap(b)
  openMonth()
  await tick()
  monthShown(b)
  const bFirst = ordered(bRows).slice(0, 20)
  assert.deepEqual(ids(page), bFirst)
  const current = page.onReachBottom()
  assert.equal(page.data.loadingMore, true)
  page.onPageScroll({ scrollTop: 620 })
  tap(attr => hasClass(attr, 'scene') && attr['data-id'] === 'b-02')
  const params = new URL(navigation.at(-1), 'https://app.test').searchParams
  assert.equal(params.get('id'), 'b-02')
  assert.deepEqual(JSON.parse(params.get('filters')), b)
  page.onHide()
  const detail = await openDetail()
  assert.equal(detail.data.item?.id, 'b-02', detail.data.loadError)
  assert.ok(findRenderedNode(renderDetail(detail.data), attr => hasClass(attr, 'nav-bar__pos')))
  assert.deepEqual([detail.data.navIndex, detail.data.navTotal], [20, 21])
  await page.onShow()
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.deepEqual(scrolls.map(({ scrollTop }) => scrollTop), [620])

  aPage.resolve()
  await late
  monthShown(b)
  assert.deepEqual(ids(page), bFirst)
  assert.equal(page.data.loadingMore, true, 'A 的晚页不能结束 B 的有效请求')
  bPage.resolve()
  await current
  assert.deepEqual(ids(page), ordered(bRows))
  assert.equal(page.data.hasMore, false)

  const previousVisitCard = renderedTimelineCard(renderTimeline(page.data), 'b-02')
  await recap(b)
  openMonth()
  assert.deepEqual(ids(page), ordered(bRows), '重新打开同一历史月时保留已确认的 21 条')
  await tick()
  assert.deepEqual(ids(page), ordered(bRows), '同月刷新成功后也保留已读深度')
  const beforeReopen = navigation.length
  tapRendered(page, previousVisitCard)
  assert.equal(navigation.length, beforeReopen)
  tapRendered(page, renderedTimelineCard(renderTimeline(page.data), 'b-02'))
  assert.equal(navigation.length, beforeReopen + 1)
  const reopened = new URL(navigation.at(-1), 'https://app.test').searchParams
  assert.equal(reopened.get('id'), 'b-02')
  assert.deepEqual(JSON.parse(reopened.get('filters')), b)

  await recap(a)
  openMonth()
  await tick()
  monthShown(a)
  assert.deepEqual(ids(page), ordered(aRows).slice(0, 20))
  await page.onReachBottom()
  assert.deepEqual(toasts, ['该月续页暂不可用'])
  assert.deepEqual(ids(page), ordered(aRows).slice(0, 20))
  const failed = timelineReads().at(-1)
  await page.onReachBottom()
  assert.equal(timelineReads().at(-1), failed, '失败后再次触底由显式重试接管')
  const retry = rendered(attr => hasClass(attr, 'load-more__action'))
  assert.equal(retry.children.join(''), '重试加载更多')
  await tapRendered(page, retry)
  assert.deepEqual(timelineReads().at(-1), failed)
  assert.deepEqual(ids(page), ordered(aRows))
  assert.equal(page.data.hasMore, false)
  assert.equal(rendered(attr => hasClass(attr, 'load-more__action')), undefined)
})

test('#152 实际 WXML 照片入口叠加年月、同名地点、标签和关键词，分页及详情保持范围', async () => {
  const [renderTimeline, renderDetail, renderHome] = renderPhotoFilterTemplates()
  const image = 'https://example.test/photo.jpg'
  const photos = fixture().map((row, index) => ({
    ...row, authorRole: index % 2 ? 'B' : 'A',
    images: index % 2 ? [image] : [],
    livePhotos: index % 2 ? [] : [{ cover: image, video: 'https://example.test/live.mp4', duration: 2 }],
  }))
  const rows = [
    ...photos,
    makePost('video', { videos: ['https://example.test/video.mp4'], videoCover: image }),
    makePost('text'),
    makePost('voice', { voices: [{ fileID: 'https://example.test/voice.aac', duration: 2 }] }),
    makePost('other-place', { images: [image], location: { ...photos[0].location, latitude: 31 } }),
    makePost('other-month', { images: [image], momentDate: '2024-11-12' }),
    makePost('other-year', { images: [image], momentDate: '2023-10-12' }),
    makePost('other-tag', { images: [image], tag: 'daily' }),
    makePost('other-keyword', { images: [image], content: '其他内容' }),
  ]
  const { page, wx, calls, listCalls, cloudActions, openDetail, openHome, navigation, prefetch, listState } =
    setup(rows, { memberB: { openid: 'partner' } })
  const rendered = (data, match) => findRenderedNode(renderTimeline(data), match)
  page.setData({ timelineFiltersOpen: false })
  const toggle = () => {
    openTimelineFilters(renderTimeline, page)
    return rendered(page.data, attr => hasClass(attr, 'photo-filter'))
  }
  const requestCount = () => calls.length + listCalls.length
  const applyPhotoToggle = async () => {
    const before = requestCount()
    await tapRendered(page, toggle())
    assert.equal(requestCount(), before, '只看照片尚未提交')
    assert.equal(page.data.filterDraftChanged, true)
    await tapRendered(page, timelineControl(renderTimeline, page, 'onApplyTimelineFilters'))
    assert.equal(page.data.timelineFiltersOpen, false)
  }
  const once = async action => {
    const before = requestCount()
    await action()
    assert.equal(requestCount() - before, 1, '每次操作只请求一次列表或搜索')
  }

  await page.onShow()
  assert.equal(toggle().attr.ariaPressed, false)
  assert.equal(toggle().children.join(''), '只看照片')
  assert.equal(rendered({ ...page.data, viewMode: 'map' }, attr => hasClass(attr, 'photo-filter')), undefined)
  assert.equal(rendered({ ...page.data, bootState: 'offline' }, attr => hasClass(attr, 'photo-filter')), undefined)

  await tapRendered(page, timelineControl(renderTimeline, page, 'onToggleTimelineFilters'))
  const scope = { locationKey: '30,121', year: 2024, month: 10, tag: 'travel', keyword: '周末 [a]' }
  page.setData({ locationKey: scope.locationKey, dateYear: scope.year, dateMonth: scope.month, filterTag: scope.tag })
  await submit(page, scope.keyword)
  page.onSearchInput({ detail: { value: '未提交的草稿' } })
  await once(applyPhotoToggle)
  const photoScope = { ...scope, mediaFilter: 'image' }
  const searchListProjection = true
  assert.deepEqual(calls.at(-1), { ...photoScope, coupleId: 'space', cursor: null, skip: 0, limit: 20, searchListProjection })
  assert.equal(toggle().attr.ariaPressed, true)
  assert.ok(hasClass(toggle().attr, 'is-on'))
  await tapRendered(page, timelineControl(renderTimeline, page, 'onToggleTimelineFilters'))
  assert.equal(page.data.hasActiveFilters, true)
  assert.equal(page.data.draftKeyword, '未提交的草稿')
  assert.equal(page.data.total, 21)
  assert.equal(page.data.hasMore, true)
  assert.deepEqual(ids(page), photos.slice(1).reverse().map(row => row._id))
  const renderedRole = id => rendered(page.data, attr => hasClass(attr, 'scene') && attr['data-id'] === id).attr
  assert.ok(hasClass(renderedRole('21'), 'scene--you'))
  assert.ok(hasClass(renderedRole('20'), 'scene--them'))

  await once(() => page.onReachBottom())
  assert.deepEqual(calls.at(-1), {
    ...photoScope, coupleId: 'space', cursor: { id: '02', momentDate: '2024-10-12', createdAt: timestamp }, skip: 20, limit: 20,
    expectedTimelineVersion: 0, expectedDate: page.timelineCachedDate, includeTotal: false, searchListProjection,
  })
  assert.deepEqual(ids(page), [...photos].reverse().map(row => row._id))
  assert.equal(page.data.hasMore, false)

  tapRendered(page, rendered(page.data, attr => hasClass(attr, 'scene') && attr['data-id'] === '02'))
  assert.deepEqual(JSON.parse(new URL(navigation.at(-1), 'https://app.test').searchParams.get('filters')), photoScope)
  const detail = await openDetail()
  const neighborCalls = () => cloudActions.filter(action => action === 'getMomentDetail').length
  assert.equal(neighborCalls(), 1)
  assert.deepEqual([detail.data.prevId, detail.data.nextId, detail.data.navIndex, detail.data.navTotal], ['03', '01', 20, 21])
  for (const [label, id] of [['下一条回忆', '01'], ['上一条回忆', '02']]) {
    const before = neighborCalls()
    tapRendered(detail, findRenderedNode(renderDetail(detail.data), attr => attr.ariaLabel === label))
    await tick()
    assert.equal(detail.data.item.id, id)
    assert.equal(detail.data.navTotal, 21)
    assert.equal(neighborCalls() - before, 1)
  }
  const beforeReturn = requestCount()
  detail.onHide()
  detail.onUnload()
  await page.onShow()
  assert.equal(requestCount(), beforeReturn)
  assert.equal(toggle().attr.ariaPressed, true)

  await once(applyPhotoToggle)
  assert.deepEqual(calls.at(-1), { ...scope, coupleId: 'space', cursor: null, skip: 0, limit: 20, searchListProjection })
  assert.equal(toggle().attr.ariaPressed, false)
  assert.equal(page.data.draftKeyword, '未提交的草稿')
  assert.equal(page.data.total, 24)
  assert.ok(ids(page).includes('video'))

  await once(applyPhotoToggle)
  await submit(page, '没有这条回忆')
  assert.equal(page.data.empty, true)
  await once(() => tapRendered(page, rendered(page.data, attr => hasClass(attr, 'empty-stage__clear-filters'))))
  assert.equal(page.data.timelineFiltersOpen, false)
  openTimelineFilters(renderTimeline, page)
  assert.equal(toggle().attr.ariaPressed, false)
  assert.equal(page.data.hasActiveFilters, false)
  assert.deepEqual(listCalls.at(-1), { coupleId: 'space', cursor: null, skip: 0, limit: 20, timelineListProjection: true })

  // The home/compose prefetch key has no media field. A warm unfiltered page must not satisfy photo-only.
  prefetch({ cursor: null })
  await tick()
  await once(applyPhotoToggle)
  assert.deepEqual(listCalls.at(-1), { mediaFilter: 'image', coupleId: 'space', cursor: null, skip: 0, limit: 20 })
  assert.equal(page.data.total, 26)
  assert.equal(ids(page)[0], 'other-month')
  await once(() => page.onReachBottom())
  assert.ok(ids(page).includes('other-year'))
  assert.ok(ids(page).includes('other-place'))
  assert.ok(!ids(page).some(id => ['text', 'voice', 'video'].includes(id)))
  await page.onShow() // Consume the publication stale flag while retaining the filter.
  assert.equal(toggle().attr.ariaPressed, true)

  const home = openHome()
  await once(async () => {
    tapRendered(home, findRenderedNode(renderHome({ ...home.data, ready: true }), attr => hasClass(attr, 'recent__more')))
    await page.onShow()
  })
  assert.equal(page.data.timelineFiltersOpen, false)
  openTimelineFilters(renderTimeline, page)
  assert.equal(toggle().attr.ariaPressed, false)
  assert.equal(page.data.hasActiveFilters, false)
  assert.deepEqual(listCalls.at(-1), { coupleId: 'space', cursor: null, skip: 0, limit: 20, timelineListProjection: true })

  await once(applyPhotoToggle)
  const beforeViewChange = requestCount()
  openTimelineFilters(renderTimeline, page)
  const control = handler => rendered(page.data, attr => attr.bindtap === handler)
  const apply = control('onApplyTimelineFilters')
  assert.equal(apply.children.join(''), '查看回忆')
  tapRendered(page, apply)
  assert.equal(page.data.timelineFiltersOpen, false)
  assert.equal(page.data.photoAlbumMode, false)
  tapRendered(page, control('onTogglePhotoWall'))
  assert.ok(rendered(page.data, attr => attr.id === 'feed-photo-album'))
  assert.equal(control('onTogglePhotoWall').attr.ariaPressed, true)
  tapRendered(page, control('onToggleSearchBar'))
  assert.equal(rendered(page.data, attr => attr.bindconfirm === 'onSearchConfirm').attr.focus, true)
  tapRendered(page, control('onToggleSearchBar'))
  assert.equal(page.data.searchInputFocused, false)
  assert.equal(requestCount(), beforeViewChange)

  const nextFrame = []
  wx.nextTick = callback => nextFrame.push(callback)
  const searchField = () => rendered(page.data, attr => hasClass(attr, 'search-bar__field'))
  listState.openMomentsContext({ locationKey: '', label: '', mode: 'search' })
  await page.onShow()
  assert.equal(page.data.awaitingSearch, true)
  assert.equal(page.data.feedLoaded, false)
  assert.equal(searchField().attr.hidden, false)
  assert.equal(page.data.searchInputFocused, false)
  const closing = tapRendered(page, control('onToggleSearchBar'))
  assert.equal(page.data.awaitingSearch, false)
  nextFrame.shift()()
  assert.equal(page.data.searchInputFocused, false)
  assert.equal(searchField().attr.hidden, true)
  await closing
  assert.equal(page.data.feedLoaded, true)
  tapRendered(page, control('onToggleSearchBar'))
  assert.equal(searchField().attr.hidden, false)
  assert.equal(page.data.searchInputFocused, false)
  nextFrame.shift()()
  assert.equal(page.data.searchInputFocused, true)

  await submit(page, '周末')
  tapRendered(page, control('onToggleSearchBar'))
  assert.equal(page.data.searchBarOpen, false)
  listState.openMomentsContext({ locationKey: '', label: '', mode: 'search' })
  await page.onShow()
  await submit(page, '旧照片')
  assert.equal(page.data.searchInputFocused, false)
  assert.equal(page.data.searchBarOpen, null)
  assert.equal(searchField().attr.hidden, false)
})

test('地点字段回填中断后从缺字段记录继续，不重新扫描已完成批次', async () => {
  const rows = fixture(120)
  const completed = []
  let migrationReads = 0
  let fails = true
  const cloud = loadCloud(rows, [], { failRead(name, data) {
    if (name !== 'moments' || !data.length || data.some(row => row.locationKey !== undefined)) return
    migrationReads++
    if (migrationReads === 1) completed.push(...data.map(row => row._id))
    if (migrationReads === 2 && fails) throw new Error('backfill temporarily unavailable')
    if (!fails) assert.ok(data.every(row => !completed.includes(row._id)))
  } })
  const options = { locationKey: '30,121', cursor: null, limit: 20 }
  const interrupted = await cloud.invoke('listMoments', options)
  assert.equal(interrupted.ok, false)
  assert.match(interrupted.error, /backfill temporarily unavailable/)
  assert.equal(rows.filter(row => row.locationKey).length, 100)
  fails = false
  const retry = await cloud.call('listMoments', options)
  assert.equal(retry.total, 120)
  assert.equal(retry.items.length, 20)
  assert.equal(rows.filter(row => row.locationKey).length, 120)
  assert.equal(migrationReads, 3)
})

for (const [label, filters, open] of [
  ['搜索、地点、月份和标签交集', { keyword: '周末 [a] & 100%', locationKey: '30,121', year: 2024, month: 10, tag: 'travel' },
    async (page, filters) => {
      await page.onShow()
      page.setData({ locationKey: filters.locationKey, dateYear: filters.year, dateMonth: filters.month, filterTag: filters.tag })
      await submit(page, filters.keyword)
      page.onSearchInput({ detail: { value: '还未提交的新搜索词' } })
      const [renderMoments] = renderPhotoFilterTemplates()
      const scene = findRenderedNode(renderMoments(page.data), attr => attr.bindtap === 'onTapScene' && attr['data-id'] === '09')
      tapRendered(page, scene)
    }],
  ['足迹直达', { locationKey: '30,121' }, async page => {
    await page.onShow()
    page.onSwitchView({ currentTarget: { dataset: { mode: 'map' } } })
    await tick()
    page.embeddedMap.setData({ selectedMapPlace: { id: '30,121', latestMomentId: '09' } })
    page.embeddedMap.onTapMapStory()
  }],
  ['月回顾卡片', { year: 2024, month: 10 }, async page => {
    await page.onShow()
    const [renderMoments] = renderPhotoFilterTemplates()
    const card = await showOctoberRecap(page, renderMoments, '09')
    page.setData({ submittedKeyword: '旧搜索', filterTag: 'daily' })
    tapRendered(page, card)
  }],
  ['标签合辑', { tag: 'travel' }, async page => {
    await page.onShow()
    page.onTapCollectionTag({ currentTarget: { dataset: { key: 'travel' } } })
    await tick()
    const [render] = renderPhotoFilterTemplates()
    tapRendered(page, renderedTimelineCard(render(page.data), '09'))
  }],
]) {
  test(`#40 ${label}打开详情，翻页和位置保持进入时的筛选`, async () => {
    const location = { latitude: '30.00002', longitude: '121', name: 'Park' }
    const content = '周末 [A] & 100%'
    const rows = [
      makePost('09', { location, content, images: [] }),
      makePost('08', { location: { ...location, latitude: 31 }, content: '其他地点和关键词', tag: 'daily', momentDate: '2024-11-12', images: [] }),
      makePost('07', { location: { ...location, latitude: 31 }, content: '当前月旅行', images: [] }),
      makePost('06', { location, content: '当前地点日常', tag: 'daily', momentDate: '2024-09-12', images: [] }),
      makePost('05', { location, content, images: [] }),
    ]
    const { page, openDetail, listMomentsPage, cloud, navigation } = setup(rows)
    const expected = pageIds(await listMomentsPage({ ...filters, cursor: null }))
    await open(page, filters)
    const params = new URL(navigation.at(-1), 'https://app.test').searchParams
    assert.deepEqual(JSON.parse(params.get('filters')), filters)
    const detail = await openDetail()
    const index = expected.indexOf('09')
    assert.ok(index >= 0)
    assert.equal(detail.data.navIndex, index + 1)
    assert.equal(detail.data.navTotal, expected.length)
    assert.equal(detail.data.prevId, expected[index - 1] || '')
    assert.equal(detail.data.nextId, expected[index + 1])
    detail.onTapNext()
    await tick()
    assert.equal(detail.data.item.id, expected[index + 1])
    assert.equal(detail.data.navIndex, index + 2)
    assert.equal(detail.data.navTotal, expected.length)
    const outside = await cloud.call('getMomentNeighbors', { ...filters, momentId: '08' })
    assert.deepEqual(outside, { prevId: null, nextId: null, index: 0, total: expected.length })
  })
}

function tapMoment(id, detailScope) {
  return { currentTarget: { dataset: { id, detailScope } } }
}

for (const mutation of ['删除顶部', '插入顶部']) {
  test(`${mutation}后旧偏移重现遗漏或重复，页面游标准确拿到第 21 条`, async () => {
    const rows = fixture()
    const { cloud, page, calls } = setup(rows)
    const legacy = await cloud.call('searchMoments', { keyword: '周末 [a]', limit: 20 })
    assert.equal(Object.hasOwn(legacy, 'nextCursor'), false)
    await submit(page)
    const first = ids(page)
    assert.deepEqual(first, pageIds(legacy))
    assert.equal(calls[0].cursor, null)
    if (mutation === '删除顶部') rows.pop()
    else rows.push(makePost('22'))

    const offset = await cloud.call('searchMoments', { keyword: '周末 [a]', limit: 20, skip: 20 })
    assert.deepEqual(pageIds(offset), mutation === '删除顶部' ? [] : ['02', '01'])
    await page.onReachBottom()
    assert.deepEqual(ids(page), [...first, '01'])
    assert.deepEqual(calls[1].cursor, { id: '02', momentDate: '2024-10-12', createdAt: timestamp })
    assert.equal(page.data.hasMore, false)
    await page.onReachBottom()
    assert.equal(calls.length, 2)
  })
}

test('同毫秒按 ID、同日按发布时间、跨日按回忆日期续页，边界记录可被删除', async () => {
  const rows = [
    ...fixture(21),
    makePost('same-day-earlier', { createdAt: timestamp - 1 }),
    makePost('older-day', { momentDate: '2024-10-11', createdAt: timestamp + 1000 }),
    makePost('outside-month', { momentDate: '2024-09-01' }),
  ]
  const { cloud, page } = setup(rows)
  page.setData({ dateYear: 2024, dateMonth: 10, locationName: 'Park' })
  await submit(page)
  rows.splice(rows.findIndex(row => row._id === '02'), 1)
  await page.onReachBottom()
  assert.deepEqual(ids(page).slice(-5), ['03', '02', '01', 'same-day-earlier', 'older-day'])
  assert.equal(ids(page).length, 23)
  assert.equal(page.data.hasMore, false)
  assert.ok(cloud.queries.filter(query => query.name === 'moments' && query.type === 'get').every(query => query.skip === 0))
})

test('续页失败后原游标可重试，下拉批次之间删除顶部时保留已读深度', async () => {
  const rows = fixture(41)
  const { page, calls, toasts, pulls, cloud } = setup(rows, {
    beforeSearch(request, index) {
      if (index === 2) return '尾页暂不可用'
      if (index === 6) {
        rows.pop()
        cloud.setTimelineVersion(2)
      }
    },
  })
  await page.onShow()
  await submit(page)
  const first = ids(page)
  await page.onReachBottom()
  assert.deepEqual(toasts, ['尾页暂不可用'])
  assert.deepEqual(ids(page), first)
  assert.equal(page.data.loadingMore, false)
  assert.equal(page.data.hasMore, true)
  await page.onReachBottom()
  assert.equal(calls.length, 2)
  page.onSearchInput({ detail: { value: '旅行' } })
  await page.onRetryMore()
  assert.deepEqual(calls[2].cursor, calls[1].cursor)
  assert.equal(calls[2].keyword, '周末 [a]')
  assert.equal(page.data.searchKeyword, '旅行')
  assert.equal(ids(page).length, 40)
  await page.onReachBottom()
  const all = ids(page)
  assert.equal(all.length, 41)
  assert.equal(all.at(-1), '01')

  cloud.setTimelineVersion(1)
  await page.onPullDownRefresh()
  assert.equal(pulls(), 1)
  assert.deepEqual(calls.slice(4).map(({ cursor, limit }) => [cursor?.id ?? cursor, limit]), [[null, 40], ['02', 20], [null, 40]])
  assert.deepEqual(ids(page), all.slice(1))
  assert.equal(page.data.hasMore, false)
})

test('搜索叠加日期和标签后零结果，一次操作直接请求完整时间线', async () => {
  const { page, calls, listCalls } = setup(fixture(2))
  page.setData({ recapYear: 2024, recapMonth: 10 })
  page.onOpenRecap()
  await tick()
  page.onPickFilter({ currentTarget: { dataset: { key: 'travel' } } })
  await tick()
  await submit(page, '没有匹配的关键词')
  assert.equal(page.data.empty, true)
  assert.equal(page.data.hasActiveFilters, true)
  assert.deepEqual([calls[0].year, calls[0].month, calls[0].tag], [2024, 10, 'travel'])
  const requests = calls.length + listCalls.length
  page.setData({ searchBarOpen: false })

  await page.onClearAllFilters()
  assert.equal(page.data.searchBarOpen, null)
  assert.equal(calls.length + listCalls.length - requests, 1)
  assert.deepEqual(
    [page.data.searchKeyword, page.data.submittedKeyword, page.data.searchActive, page.data.filterTag, page.data.contextLabel, page.data.dateYear, page.data.dateMonth],
    ['', '', false, '', '', 0, 0],
  )
  assert.equal(page.data.hasActiveFilters, false)
  assert.deepEqual(ids(page), ['02', '01'])
})

test('主时间线超过 120 条时，下拉失败后的重试受 120 条深度上限约束并支持按需续页', async t => {
  const [render] = renderPhotoFilterTemplates()
  const rows = Array.from({ length: 200 }, (_, index) => makePost(String(index + 1).padStart(3, '0')))
  const error = '主时间线暂不可用'
  let fail = false
  const { page, cloud } = setup(rows, { beforeList: () => fail ? error : undefined })
  t.after(() => page.onUnload())
  await page.onShow()
  for (let loaded = 20; loaded < 180; loaded += 20) await page.onReachBottom()
  const before = ids(page)
  assert.equal(before.length, 180)
  assert.equal(page.data.hasActiveFilters, false)
  const anchor = { scrollTop: 8000, candidates: [{ id: before[155], top: 12 }] }
  let restored
  page.captureTimelineAnchor = async () => anchor
  page.restoreTimelineAnchor = async value => { restored = value; return true }

  fail = true
  cloud.setTimelineVersion(1)
  await page.onPullDownRefresh()
  assert.equal(page.data.loadError, error)
  assert.deepEqual(ids(page), before)

  fail = false
  await tapRendered(page, timelineControl(render, page, 'onRetry'))
  assert.equal(page.data.loadError, '')
  assert.equal(restored, anchor)
  assert.equal(ids(page).length, 120)
  assert.equal(page.data.hasMore, true)
  while (ids(page).length < 180 && page.data.hasMore) await page.onReachBottom()
  assert.equal(ids(page)[155], anchor.candidates[0].id)
})

test('标签时间线下拉刷新保留已读深度和续页位置', async () => {
  const { page, listCalls } = setup(fixture(45))
  page.onPickFilter({ currentTarget: { dataset: { key: 'travel' } } })
  await tick()
  await page.onReachBottom()
  const firstTwoPages = ids(page)
  assert.equal(firstTwoPages.length, 40)

  await page.onPullDownRefresh()
  assert.deepEqual(ids(page), firstTwoPages)
  assert.deepEqual(listCalls.map(({ skip, limit }) => [skip, limit]), [[0, 20], [20, 20], [0, 40]])
  await page.onReachBottom()
  assert.equal(ids(page).length, 45)
  assert.equal(listCalls.at(-1).skip, 40)
  assert.ok(listCalls.every(({ tag }) => tag === 'travel'))
})

for (const legacy of [false, true]) {
  test(`已读六页后下拉，${legacy ? '旧云偏移三批' : '同版游标查询一次'}并可继续翻页`, async () => {
    const { page, calls } = setup(fixture(129), { legacy })
    await submit(page)
    for (let i = 0; i < 5; i++) await page.onReachBottom()
    const before = ids(page)
    assert.equal(before.length, 120)
    assert.equal(calls.length, 6)

    await page.onPullDownRefresh()
    assert.deepEqual(calls.slice(6).map(({ skip, limit }) => [skip, limit]), legacy ? [[0, 40], [40, 40], [80, 40]] : [[0, 40]])
    assert.deepEqual(ids(page), before)
    assert.equal(page.data.hasMore, true)

    await page.onReachBottom()
    assert.equal(calls.at(-1).limit, 20)
    assert.equal(calls.at(-1).skip, 120)
    assert.equal(calls.at(-1).cursor?.id, legacy ? undefined : '10')
    assert.deepEqual(ids(page), [...before, '09', '08', '07', '06', '05', '04', '03', '02', '01'])
    assert.equal(page.data.hasMore, false)
  })
}

for (const exit of ['切到足迹', '隐藏页面', '卸载页面']) {
  test(`第157轮 时间线下拉时${exit}，立即停止且旧回包不结束新下拉`, async t => {
    const [render] = renderPhotoFilterTemplates()
    const held = []
    let hold = false
    const { page, listCalls, pulls } = setup(fixture(2), {
      beforeList() {
        if (hold) return new Promise(resolve => held.push(resolve))
      },
    })
    await page.onShow()
    hold = true
    const oldPull = page.onPullDownRefresh()
    await tick()
    assert.equal(held.length, 1)
    assert.equal(pulls(), 0, '当前时间线请求未返回时保留下拉指示器')

    if (exit === '切到足迹') switchTimelineTab(render, page, 'map')
    else if (exit === '隐藏页面') page.onHide()
    else page.onUnload()
    const afterExit = pulls()
    if (exit === '卸载页面') {
      held.shift()()
      await oldPull
      assert.deepEqual([afterExit, pulls()], [1, 1], '卸载时立即停止，旧回包不能再次停止')
      return
    }

    if (exit === '切到足迹') switchTimelineTab(render, page, 'timeline')
    else await page.onShow()
    const newPull = page.onPullDownRefresh()
    await tick()
    assert.equal(held.length, 2, '切回后新下拉独立请求时间线')
    assert.equal(listCalls.length, 3)
    held.shift()()
    await oldPull
    const afterOldReply = pulls()
    assert.equal(page.data.loading, true)
    held.shift()()
    await newPull
    t.diagnostic(`离开时停止 ${afterExit} 次，旧回包后累计 ${afterOldReply} 次，新回包后累计 ${pulls()} 次`)
    assert.deepEqual([afterExit, afterOldReply, pulls()], [1, 1, 2])
    assert.equal(page.data.loading, false)
  })
}

test('多页下拉期间切换标签，旧批次不会继续请求或覆盖新结果', async () => {
  let release
  const waiting = new Promise(resolve => { release = resolve })
  const { page, listCalls, pulls } = setup([...fixture(65), makePost('66', { tag: 'daily' })], {
    beforeList(request, index) {
      if (index === 4) return waiting
    },
  })
  await page.onShow()
  await page.onReachBottom()
  await page.onReachBottom()
  assert.equal(ids(page).length, 60)

  const pull = page.onPullDownRefresh()
  await tick()
  assert.equal(listCalls[3].limit, 40)
  page.onPickFilter({ currentTarget: { dataset: { key: 'daily' } } })
  await tick()
  assert.deepEqual(ids(page), ['66'])
  release()
  await pull

  assert.equal(listCalls.length, 5)
  assert.equal(pulls(), 1)
  assert.equal(page.data.loading, false)
  assert.deepEqual(ids(page), ['66'])
})

test('换标签、换词和首屏重试都重置游标，过滤后的续页不会接受旧请求', async () => {
  const rows = [...fixture(22), makePost('另一组', { content: '午后', tag: 'daily' })]
  rows.find(row => row._id === '22').tag = 'daily'
  let release
  const waiting = new Promise(resolve => { release = resolve })
  const { page, calls } = setup(rows, {
    beforeSearch(request, index) {
      if (index === 2) return waiting
      if (index === 5) return '首屏暂不可用'
    },
  })
  await submit(page)
  page.onSearchInput({ detail: { value: '午后' } })
  const old = page.onReachBottom()
  page.onPickFilter({ currentTarget: { dataset: { key: 'travel' } } })
  await tick()
  release()
  await old
  assert.equal(calls[1].keyword, '周末 [a]')
  assert.equal(calls[2].cursor, null)
  assert.equal(calls[2].tag, 'travel')
  assert.equal(ids(page)[0], '21')
  await page.onReachBottom()
  assert.equal(calls[3].tag, 'travel')
  assert.equal(calls[3].cursor.id, '02')
  assert.equal(ids(page).at(-1), '01')
  assert.equal(ids(page).length, 21)

  page.onSearchConfirm()
  await tick()
  assert.equal(page.data.loadError, '首屏暂不可用')
  assert.deepEqual(ids(page), [])
  page.onSearchInput({ detail: { value: ' 周末 [a] ' } })
  await page.onRetry()
  assert.equal(page.data.loadError, '')
  assert.equal(page.data.searchKeyword, ' 周末 [a] ')
  assert.equal(page.data.submittedKeyword, '午后')
  assert.deepEqual(ids(page), [])
  page.onSearchConfirm({ detail: { x: 1, y: 1 } })
  await tick()
  assert.equal(page.data.submittedKeyword, '周末 [a]')
  assert.equal(ids(page)[0], '21')
  await page.onReachBottom()
  assert.equal(ids(page).at(-1), '01')
  assert.deepEqual(calls.slice(4).map(({ keyword, tag, skip, cursor }) => [keyword, tag, skip, cursor?.id ?? cursor]), [
    ['午后', 'travel', 0, null],
    ['午后', 'travel', 0, null],
    ['周末 [a]', 'travel', 0, null],
    ['周末 [a]', 'travel', 20, '02'],
  ])
})

test('新页面与旧云函数走兼容偏移，去重后仍按服务器消费条数推进', async () => {
  const rows = fixture(40)
  const { page, calls } = setup(rows, { legacy: true })
  await submit(page)
  rows.push(makePost('41'))
  await page.onReachBottom()
  assert.equal(Object.hasOwn(calls[1], 'cursor'), false)
  assert.equal(calls[1].skip, 20)
  assert.equal(ids(page).length, 39)
  await page.onReachBottom()
  assert.equal(calls[2].skip, 40)
  assert.equal(ids(page).length, 40)
  assert.equal(new Set(ids(page)).size, 40)
  assert.equal(ids(page).at(-1), '01')
})


test('旧数据变更没有递增空间版本时，游标去重仍可通过下拉重排', async () => {
  const rows = fixture(22)
  const { page } = setup(rows)
  await submit(page)
  const first = ids(page)
  rows.find(row => row._id === '22').momentDate = '2024-10-11'
  rows.find(row => row._id === '02').momentDate = '2024-10-13'
  await page.onReachBottom()
  assert.deepEqual(ids(page), [...first, '01'])
  assert.equal(page.data.hasMore, false)

  await page.onPullDownRefresh()
  assert.deepEqual(ids(page), ['02', ...first.slice(1), '01', '22'])
  assert.equal(page.data.hasMore, false)
})


for (const editDuringPageRead of [false, true]) {
  test(`伴侣${editDuringPageRead ? '在读取末页时' : '在两页之间'}修改日期，自动补齐前移回忆并恢复阅读位置`, async () => {
    const rows = fixture()
    let moveDuringRead = false
    let server
    const moveMoment = async () => {
      const result = await server.cloud.invokeAs('partner', 'updateMomentFields', {
        momentId: '01', momentDate: '2024-10-13',
      })
      assert.equal(result.ok, true, result.error)
    }
    server = setup(rows, {
      memberB: { openid: 'partner' },
      async failRead(name, records) {
        if (!moveDuringRead || name !== 'moments' || records.length !== 1 || records[0]._id !== '01') return
        moveDuringRead = false
        await moveMoment()
      },
    })
    const { page, calls, scrolls } = server
    await page.onShow()
    await submit(page)
    const first = ids(page)
    assert.equal(first.includes('01'), false)
    assert.equal(page.data.hasMore, true)
    page.measureTimeline = async () => {
      const top = ids(page).includes('01') ? 80 : 20
      return { scrollTop: 500, cards: [{ dataset: { id: '05' }, top, bottom: top + 100 }] }
    }
    if (editDuringPageRead) moveDuringRead = true
    else await moveMoment()

    await page.onReachBottom()
    assert.deepEqual(ids(page), ['01', ...first])
    assert.deepEqual(calls.map(({ cursor }) => cursor?.id ?? cursor), [null, '02', null])
    assert.deepEqual(scrolls.map(({ scrollTop }) => scrollTop), [560])
    assert.equal(page.data.hasMore, false)
    assert.equal(page.data.loadingMore, false)
    assert.equal(page.data.loadError, '')
  })
}

for (const size of [20, 200, 500]) {
  for (const search of [false, true]) {
    test(`E1 ${search ? '搜索' : '时间线'} ${size} 条：计数一次，回访零回忆读取`, async t => {
      const rows = Array.from({ length: size }, (_, index) => makePost(String(index + 1).padStart(4, '0')))
      const { page, cloud, calls, listCalls } = setup(rows)
      const requests = search ? calls : listCalls
      const tally = type => cloud.queries.filter(query => query.name === 'moments' && query.type === type).length
      // Measure the list and header without the independently refreshed day-memory strip.
      page.refreshOnThisDay = () => {}
      await page.onShow()
      await tick()
      assert.equal(tally('count'), 1)
      if (search) {
        const beforeSearch = tally('count')
        await submit(page)
        await tick()
        assert.equal(tally('count') - beforeSearch, 1, '同版本搜索首屏只计数筛选结果')
      }
      const firstCount = tally('count')
      assert.equal(firstCount, search ? 2 : 1)
      const firstGets = tally('get')
      for (let read = 20; read < size; read += 20) await page.onReachBottom()
      assert.equal(ids(page).length, size)
      assert.equal(new Set(ids(page)).size, size)
      assert.equal(page.data.total, size)
      assert.equal(page.data.hasMore, false)
      assert.equal(tally('count'), firstCount)
      assert.equal(tally('get') - firstGets, size / 20 - 1)
      assert.equal(requests.length, size / 20)
      assert.ok(requests.slice(1).every(request => request.includeTotal === false))
      const totalGets = tally('get')
      let measurements = 0
      page.measureTimeline = async () => { measurements++ }
      page.onHide()
      page.lastRefreshedAt = 0
      await page.onShow()
      assert.equal(measurements, 0, '同版本回访无需测量已读卡片')
      assert.equal(requests.length, size / 20 + 1)
      assert.equal(tally('get'), totalGets)
      assert.equal(tally('count'), firstCount)
      assert.equal(ids(page).length, size)
      if (size > 120) {
        const anchorId = ids(page)[155]
        const anchor = { scrollTop: 8000, candidates: [{ id: anchorId, top: 12 }] }
        let restored
        page.captureTimelineAnchor = async () => anchor
        page.restoreTimelineAnchor = async value => { restored = value; return true }
        const beforeVersionChange = requests.length
        page.onHide()
        page.lastRefreshedAt = 0
        cloud.setTimelineVersion(1)
        await page.onShow()
        assert.equal(restored, anchor)
        assert.equal(ids(page).length, 120, 'S1 深度版本变更重读严格不超过 120 条')
        assert.ok(requests.length - beforeVersionChange <= 3, 'S1 重读请求次数不超过 3 页上限')
        assert.equal(page.data.hasMore, true)
        while (ids(page).length < 180 && page.data.hasMore) await page.onReachBottom()
        assert.equal(ids(page)[155], anchorId)
        page.captureTimelineAnchor = async () => ({ scrollTop: 20, candidates: [{ id: ids(page)[0], top: 12 }] })
        page.onHide()
        page.lastRefreshedAt = 0
        cloud.setTimelineVersion(2)
        await page.onShow()
        assert.equal(ids(page).length, 120, '顶部锚点仍按 120 条裁剪')
      }
      page.onHide()
      t.diagnostic(`首轮分页 ${size / 20} 次；续页 count 0 次；同版本回访请求 1 次、回忆 get/count 0 次`)
    })
  }
}

const momentReads = (cloud, from = 0) => cloud.queries.slice(from).filter(query => query.name === 'moments')

function previousCloud(rows) {
  return loadCloud(rows, [], { sourceText: execFileSync('git',
    ['show', `${process.env.OURS_PREVIOUS_CLOUD_REF}:cloudfunctions/ours/index.js`],
    { cwd: path.join(__dirname, '..'), encoding: 'utf8' }) })
}

test('#60 完整刷新、同版筛选和变版筛选的页头计数', async t => {
  const rows = [makePost('01'), makePost('02', { tag: 'daily', content: '普通一天' })]
  const { page, cloud, cloudActions } = setup(rows)
  page.refreshOnThisDay = () => {}
  const counts = () => momentReads(cloud).filter(query => query.type === 'count').length
  await page.onShow()
  await page.onPullDownRefresh()
  assert.equal(counts(), 1)
  assert.equal(cloudActions.filter(action => action === 'getMomentsBriefStats').length, 0)
  assert.equal(page.data.briefStats.total, 2)
  await submit(page)
  assert.equal(counts(), 2)
  assert.equal(page.data.total, 1)
  assert.equal(page.data.briefStats.total, 2)
  rows.push(makePost('03', { tag: 'daily', content: '新回忆' }))
  cloud.setTimelineVersion(1)
  await page.onPullDownRefresh()
  await tick()
  assert.equal(counts(), 4)
  assert.equal(page.data.total, 1)
  assert.equal(page.data.briefStats.total, 3)
  assert.equal(cloudActions.filter(action => action === 'getMomentsBriefStats').length, 1)
  await page.onPullDownRefresh()
  assert.equal(counts(), 4)
  t.diagnostic('同版下拉无需重新计数；变版筛选 1 次列表计数和 1 次页头计数')
})

test('#60 伴侣新增后筛选下拉只在当前版总量可信时显示页头数字', async () => {
  const rows = [makePost('01'), makePost('02', { tag: 'daily', content: '普通一天' })]
  let statsOffline = true
  const { page, cloud, cloudActions } = setup(rows, {
    memberB: { openid: 'partner' },
    transport(action) {
      if (statsOffline && action === 'getMomentsBriefStats') return { ok: false, error: 'offline' }
    },
  })
  page.refreshOnThisDay = () => {}
  const [renderTimeline] = renderPhotoFilterTemplates()
  const header = (data = page.data) => findRenderedNode(renderTimeline(data), attr => hasClass(attr, 'moments-tools__edition'))?.children.join('')
  const unfilteredHeader = () => header({
    ...page.data, hasActiveFilters: false, searchActive: false, submittedKeyword: '', resultSearchKeyword: '',
  })
  await page.onShow()
  assert.equal(page.data.total, 2)
  assert.match(header(), /^共 2 篇/)
  await submit(page)
  assert.equal(page.data.total, 1)
  assert.equal(header(), '筛选中的回忆')
  assert.match(unfilteredHeader(), /^共 2 篇/)
  assert.ok(!cloudActions.includes('getMomentsBriefStats'))

  const published = await cloud.invokeAs('partner', 'addMoment', {
    requestId: 'partner-nonmatching-03', content: '新回忆', tag: 'daily',
  })
  assert.equal(published.ok, true, published.error)
  assert.equal(rows.length, 3)
  await page.onPullDownRefresh()
  await tick()
  assert.equal(page.data.total, 1)
  assert.equal(cloudActions.filter(action => action === 'getMomentsBriefStats').length, 1)
  assert.equal(header(), '筛选中的回忆')
  assert.equal(unfilteredHeader(), '回忆目录', '全局数量未知时隐藏计数')
  assert.equal(page.data.briefStats.total, null)

  statsOffline = false
  await page.onPullDownRefresh()
  await tick()
  assert.equal(page.data.total, 1)
  assert.equal(header(), '筛选中的回忆')
  assert.match(unfilteredHeader(), /^共 3 篇/)
  assert.equal(page.data.briefStats.total, 3)

  statsOffline = true
  const statsCalls = cloudActions.filter(action => action === 'getMomentsBriefStats').length
  await page.onPullDownRefresh()
  assert.equal(header(), '筛选中的回忆')
  assert.match(unfilteredHeader(), /^共 3 篇/)
  assert.equal(cloudActions.filter(action => action === 'getMomentsBriefStats').length, statsCalls)
})

test('#60 旧云无版本时沿用本次可信结果，筛选补查失败不复用前次总量', async () => {
  let statsOffline = true
  const { page } = setup([makePost('01'), makePost('02', { tag: 'daily', content: '普通一天' })], {
    legacy: true,
    transport(action) {
      if (action !== 'getMomentsBriefStats') return
      return statsOffline ? { ok: false, error: 'offline' } : { ok: true, data: { total: 2, countA: 0, countB: 2 } }
    },
  })
  page.refreshOnThisDay = () => {}
  await page.onShow()
  assert.equal(page.data.briefStats.total, 2)
  await submit(page)
  await tick()
  assert.equal(page.data.total, 1)
  assert.equal(page.data.briefStats.total, null)
  statsOffline = false
  await page.onPullDownRefresh()
  await tick()
  assert.equal(page.data.briefStats.total, 2)
})

test('#60 筛选首次载入时总量不可用保持未知，回访重试显示真实值', async () => {
  let statsOffline = true
  const { page, cloud } = setup([makePost('01'), makePost('02', { tag: 'daily' })], {
    transport(action) {
      if (statsOffline && action === 'getMomentsBriefStats') return { ok: false, error: 'offline' }
    },
  })
  page.setData({ filterTag: 'travel' })
  await page.onShow()
  await tick()
  assert.equal(page.data.total, 1)
  assert.equal(page.data.briefStats.total, null)
  assert.doesNotMatch(JSON.stringify(renderPhotoFilterTemplates()[0](page.data)), /0 条回忆/)
  statsOffline = false
  const begin = cloud.queries.length
  page.lastRefreshedAt = 0
  await page.onShow()
  await tick()
  assert.equal(page.data.briefStats.total, 2)
  assert.equal(momentReads(cloud, begin).filter(query => query.type === 'count').length, 1)
})

test('#60 完整页缺少 total 时不把占位 0 当成空间总量', async () => {
  let statsOffline = true
  const { page } = setup([makePost('01')], {
    transport(action) {
      if (action === 'listMoments') return { ok: true, data: { items: [], hasMore: false, timelineVersion: 0 } }
      if (statsOffline && action === 'getMomentsBriefStats') return { ok: false, error: 'offline' }
    },
  })
  page.refreshOnThisDay = () => {}
  await page.onShow()
  await tick()
  assert.equal(page.data.briefStats.total, null)
  assert.equal(page.confirmedSpaceTotal, null)
  statsOffline = false
  await page.onPullDownRefresh()
  await tick()
  assert.equal(page.data.briefStats.total, 1)
})

test('#61 合辑同版零聚合、并发合并、变版和强制重读', async t => {
  const rows = fixture(101)
  let release, started
  const entered = new Promise(resolve => { started = resolve })
  const delay = new Promise(resolve => { release = resolve })
  let hold = true
  const requestedVersions = []
  const { page, cloud, cloudActions } = setup(rows, {
    transport(action, payload) {
      if (action === 'listMomentCollections') requestedVersions.push(payload.expectedTimelineVersion)
    },
    async failRead(name) {
      if (name !== 'moments' || !hold) return
      hold = false
      started()
      await delay
    },
  })
  const requests = () => cloudActions.filter(action => action === 'listMomentCollections').length
  const gets = () => momentReads(cloud).filter(query => query.type === 'get').length
  page.setData({ viewMode: 'collections' })
  const first = page.loadCollections()
  await entered
  const joined = page.onPullDownRefresh()
  await tick()
  assert.equal(requests(), 1)
  release()
  await Promise.all([first, joined])
  const initial = gets()
  assert.ok(initial > 0)
  assert.equal(page.data.collectionTagTotal, 101)
  const cached = page.data.collections
  await page.onPullDownRefresh()
  assert.equal(requests(), 2)
  assert.equal(gets(), initial)
  assert.equal(page.data.collections, cached)
  rows.push(makePost('102'))
  cloud.setTimelineVersion(1)
  await page.onPullDownRefresh()
  assert.equal(page.data.collectionTagTotal, 102)
  assert.equal(gets(), 2 * initial)
  await page.loadCollections(true)
  assert.equal(page.data.collectionTagTotal, 102)
  assert.equal(gets(), 2 * initial, '强刷重发请求，服务端复用同版本合辑摘要')
  assert.deepEqual(requestedVersions, [undefined, 0, 0, undefined])
  assert.deepEqual(cloudActions, Array(4).fill('listMomentCollections'))
  t.diagnostic(`首次并发 1 次调用、${initial} 次聚合 get；同版下拉和强刷各 1 次调用、0 次聚合 get；变版 ${initial} 次聚合 get`)
})

test('#60 #61 旧云忽略新选项，页头和合辑取真实返回值', { skip: !process.env.OURS_PREVIOUS_CLOUD_REF }, async t => {
  const rows = [makePost('01'), makePost('02', { tag: 'daily' })]
  const legacy = previousCloud(rows)
  const { page, cloudActions } = setup(rows, {
    transport: (action, payload) => legacy.invoke(action, structuredClone(payload)),
  })
  page.refreshOnThisDay = () => {}
  page.setData({ filterTag: 'travel' })
  await page.onShow()
  await tick()
  assert.equal(page.data.total, 1)
  assert.equal(page.data.briefStats.total, 2)
  const countReads = momentReads(legacy).filter(query => query.type === 'count').length
  assert.equal(countReads, 4, '旧云忽略 totalOnly，保留兼容的全量统计')
  page.setData({ viewMode: 'collections' })
  await page.loadCollections()
  await page.onPullDownRefresh()
  assert.equal(page.data.collectionTagTotal, 2)
  assert.equal(cloudActions.filter(action => action === 'listMomentCollections').length, 2)
  t.diagnostic(`旧云筛选首次总计 ${countReads} 次 count；合辑首次和下拉均正常返回合集`)
})

test('#30 列表不明回执自动回查，失败后连续点按只确认，确定拒绝保留原状态', async () => {
  let writes = 0
  let reads = 0
  let allowRead
  const held = new Promise(resolve => { allowRead = resolve })
  const { page, toasts } = setup(fixture(1), { async transport(action) {
    if (action === 'setMomentLike') {
      writes++
      return writes === 1 ? { ok: false, error: '回执未知', resultUncertain: true } : { ok: false, error: '拒绝' }
    }
    if (action === 'getMomentLikes') {
      reads++
      if (reads === 1) return { ok: false, error: '回查失败' }
      await held
      return { ok: true, data: { likedByA: true, likedByB: true, count: 2 } }
    }
  } })
  await page.onShow()
  const row = () => page.data.rows.find(row => row.key === '01')
  const tapLike = () => page.onToggleSceneLike(tapMoment('01'))
  await tapLike()
  assert.equal(row().likesUnknown, true)
  assert.match(toasts.at(-1), /未确认/)
  const confirming = tapLike()
  await tapLike()
  assert.equal(writes, 1)
  assert.equal(reads, 2)
  allowRead()
  await confirming
  assert.equal(row().likesUnknown, false)
  assert.equal(row().scene.likeCount, 2)
  await tapLike()
  assert.equal(reads, 2)
  assert.equal(row().scene.likedByMe, true)
  assert.equal(toasts.at(-1), '拒绝')
})

for (const legacyInteractions of [false, true]) {
  test(`#31 同版本回访仅读视口互动，${legacyInteractions ? '旧云回退' : '批量查询及晚回执保护'}`, async () => {
    let allowRead
    let readStarted = false
    const hold = new Promise(resolve => { allowRead = resolve })
    const interactionIds = []
    const comments = [{ _id: 'c1', coupleId: 'space', momentId: '25', createdAt: 1 }]
    const likes = [{ _id: 'l1', coupleId: 'space', momentId: '25', openid: 'owner' }]
    const records = fixture(60)
    const previousRef = process.env.OURS_PREVIOUS_CLOUD_REF
    const previous = legacyInteractions && previousRef ? loadCloud(records, comments, { likes, sourceText: execFileSync('git',
      ['show', `${previousRef}:cloudfunctions/ours/index.js`], { cwd: path.join(__dirname, '..'), encoding: 'utf8' }) }) : null
    const { cloud, page, wx, listCalls, cloudActions, session } = setup(records, { comments, likes,
      async transport(action, payload) {
        if (action === 'getOnThisDay') return emptyDayPage(payload)
        if (action === 'getMomentInteractions') interactionIds.push(Array.from(payload.ids))
        if (previous && ['getMomentInteractions', 'getMomentLikes', 'listComments'].includes(action)) {
          return previous.invoke(action, structuredClone(payload))
        }
        if (legacyInteractions && action === 'getMomentInteractions') return { ok: false, error: '未知 action: getMomentInteractions' }
        if (action === 'getMomentInteractions' && readStarted) await hold
      },
    })
    await page.onShow()
    await page.onReachBottom()
    await page.onReachBottom()
    const row = () => page.data.rows.find(row => row.key === '25').scene
    assert.equal(row().commentCount, 1)
    comments.push({ _id: 'c2', coupleId: 'space', momentId: '25', createdAt: 2 })
    likes.push({ _id: 'l2', coupleId: 'space', momentId: '25', openid: 'owner', liked: false })
    wx.getWindowInfo = () => ({ windowHeight: 800 })
    page.measureTimeline = async () => ({ scrollTop: 4000, cards: [
      { bottom: 0, top: -400, dataset: { id: '26' } },
      { bottom: 400, top: -50, dataset: { id: '25' } },
      { bottom: 1400, top: 900, dataset: { id: '24' } },
    ] })
    page.onHide()
    page.lastRefreshedAt = 0
    const reads = cloud.queries.filter(q => q.name === 'moments' && (q.type === 'get' || q.type === 'count')).length
    assert.equal(listCalls.length, 3)
    const beforeReturn = cloudActions.length
    await page.onShow()
    await tick()
    assert.deepEqual(interactionIds, [['25']])
    assert.deepEqual(listCalls.slice(3).map(({ cursor, expectedTimelineVersion }) => [cursor, expectedTimelineVersion]), [[null, 0]])
    assert.equal(cloudActions.slice(beforeReturn).includes('getOnThisDay'), false)
    assert.equal(ids(page).length, 60)
    assert.equal(cloud.queries.filter(q => q.name === 'moments' && (q.type === 'get' || q.type === 'count')).length, reads)
    assert.equal(row().commentCount, 2)
    assert.equal(row().likedByMe, false)
    if (legacyInteractions) {
      assert.ok(cloudActions.includes('listComments'))
      assert.ok(cloudActions.includes('getMomentLikes'))
    } else {
      page.onHide()
      readStarted = true
      await page.onShow()
      await tick()
      assert.equal(interactionIds.length, 2)
      session.openid = 'other-account'
      comments.push({ _id: 'c3', coupleId: 'space', momentId: '25', createdAt: 3 })
      allowRead()
      await tick()
      assert.equal(row().commentCount, 2)
      assert.equal(row().likedByMe, false)
    }
    page.onHide()
  })
}

test('#32 聚合与回退都失败：已知卡片保留数值，新卡片显示待确认，详情独立读取', async () => {
  let offline = false
  const comments = [{ _id: 'c', coupleId: 'space', momentId: '01', createdAt: 1, content: '保留评论' }]
  const opts = { comments, failRead(name) { if (offline && name === 'moment_comments') throw new Error('评论不可用') } }
  const records = fixture(2).map(row => ({ ...row, images: [] }))
  const warm = setup(records, opts)
  const [renderTimeline] = renderPhotoFilterTemplates()
  const scene = (page, id) => page.data.rows.find(row => row.key === id).scene
  await warm.page.onShow()
  assert.equal(scene(warm.page, '01').commentCount, 1)
  assert.equal(scene(warm.page, '02').commentCount, 0)
  offline = true
  await warm.page.onPullDownRefresh()
  assert.equal(scene(warm.page, '01').commentCount, 1)
  const cold = setup(records, opts)
  await cold.page.onShow()
  assert.equal(scene(cold.page, '01').commentCount, null)
  const text = JSON.stringify(renderTimeline(cold.page.data))
  assert.match(text, /查看详情，留言数暂未知/)
  cold.page.onTapScene(tapMoment('01'))
  const detail = await cold.openDetail()
  assert.equal(detail.data.found, true)
  assert.equal(detail.data.commentsStatus, 'error')
  offline = false
  await detail.onRetryComments()
  assert.equal(detail.data.comments[0].content, '保留评论')
})

test('#63 连续邻条复用位置，换版时重算，逐次记录计数和近邻读取', async t => {
  const rows = fixture(5).map(row => ({ ...row, images: [] }))
  const { page, openDetail, cloud, cloudActions } = setup(rows)
  await page.onShow()
  await submit(page)
  const [render] = renderPhotoFilterTemplates()
  tapRendered(page, findRenderedNode(render(page.data), attr => attr.bindtap === 'onTapScene' && attr['data-id'] === '05'))
  async function check(label, id, index, total, counts, move) {
    const begin = cloud.queries.length
    const startAction = cloudActions.length
    const detail = await move()
    assert.deepEqual([detail.data.item.id, detail.data.navIndex, detail.data.navTotal], [id, index, total])
    const queries = momentReads(cloud, begin)
    const gets = queries.filter(query => query.type === 'get')
    assert.deepEqual(gets.map(query => query.limit), [1, 1], '复用正文校验候选，只查询前后邻条')
    assert.equal(queries.filter(query => query.type === 'count').length, counts)
    assert.deepEqual(cloudActions.slice(startAction), ['getMomentDetail'])
    t.diagnostic(`${label}：count ${counts}、近邻 get ${gets.length}、聚合云函数 1`)
    return detail
  }
  const detail = await check('首次进入', '05', 1, 5, 2, openDetail)
  const next = async () => { await detail.onTapNext(); return detail }
  const prev = async () => { await detail.onTapPrev(); return detail }
  await check('同版下一条', '04', 2, 5, 0, next)
  await check('同版再下一条', '03', 3, 5, 0, next)
  await check('同版上一条', '04', 2, 5, 0, prev)
  rows.push(makePost('06', { images: [] }))
  cloud.setTimelineVersion(1)
  await check('变版后下一条', '03', 4, 6, 2, next)
  await check('新版本下一条', '02', 5, 6, 0, next)
})

test('#63 同版本换筛选时拒绝重用其它范围的位置', async () => {
  const rows = [makePost('01'), makePost('02', { tag: 'daily' }), makePost('03'), makePost('04')]
  const { cloud } = setup(rows)
  const first = await cloud.call('getMomentNeighbors', { momentId: '04', versioned: true })
  assert.equal(first.total, 4)
  const before = cloud.queries.length
  const next = await cloud.call('getMomentNeighbors', {
    momentId: '03', tag: 'travel', versioned: true,
    positionHint: { ...first, direction: 'next', fromId: '04' },
  })
  assert.deepEqual([next.index, next.total, next.prevId, next.nextId], [2, 3, '04', '01'])
  assert.equal(momentReads(cloud, before).filter(query => query.type === 'count').length, 2)
})

test('#63 上一版云仍可按标签翻邻条，旧回执走完整查询', { skip: !process.env.OURS_PREVIOUS_CLOUD_REF }, async t => {
  const rows = [makePost('01'), makePost('02', { tag: 'daily' }), makePost('03')]
    .map(row => ({ ...row, images: [] }))
  const legacy = previousCloud(rows)
  const hints = []
  const { page, openDetail } = setup(rows, {
    transport(action, payload) {
      if (action === 'getMomentDetail' || action === 'getMomentNeighbors') {
        if (action === 'getMomentNeighbors') hints.push(payload.positionHint)
        return legacy.invoke(action, structuredClone(payload))
      }
    },
  })
  page.setData({ filterTag: 'travel' })
  await page.onShow()
  const [render] = renderPhotoFilterTemplates()
  tapRendered(page, renderedTimelineCard(render(page.data), '03'))
  const detail = await openDetail()
  assert.deepEqual([detail.data.navIndex, detail.data.navTotal, detail.data.nextId], [1, 2, '01'])
  const before = legacy.queries.length
  await detail.onTapNext()
  assert.deepEqual([detail.data.item.id, detail.data.navIndex, detail.data.navTotal], ['01', 2, 2])
  assert.deepEqual(hints, [undefined, undefined])
  const reads = momentReads(legacy, before)
  assert.deepEqual(reads.map(query => query.type).sort(), ['count', 'count', 'get', 'get'])
  t.diagnostic('指定旧云翻一条：count 2、近邻 get 2')
})

test('#35 邻条编辑移出搜索，旧导航不跳转，只读候选一次并重算当前邻条', async () => {
  const rows = fixture(4).map(row => ({ ...row, images: [] }))
  const { page, openDetail, cloudActions } = setup(rows)
  await page.onShow()
  await submit(page)
  const [render] = renderPhotoFilterTemplates()
  tapRendered(page, findRenderedNode(render(page.data), attr => attr.bindtap === 'onTapScene' && attr['data-id'] === '04'))
  const detail = await openDetail()
  assert.equal(detail.data.nextId, '03')
  rows[2].content = '改过的正文'
  const begin = cloudActions.length
  const moving = detail.onTapNext()
  await detail.onTapNext()
  await moving
  assert.equal(detail.data.item.id, '04')
  assert.equal(detail.data.nextId, '02')
  const reads = cloudActions.slice(begin)
  assert.deepEqual(reads, ['getMomentDetail', 'getMomentNeighbors'])
  await detail.onTapNext()
  assert.equal(detail.data.item.id, '02')
})

test('#36 时间线、回顾卡和那年今日共用导航锁，失败后可重试', async () => {
  const { page, navOptions, toasts } = setup(fixture(2))
  await page.onShow()
  const [renderMoments] = renderPhotoFilterTemplates()
  const sceneTap = findRenderedNode(renderMoments(page.data), attr => hasClass(attr, 'scene') && attr['data-id'] === '01')
  tapRendered(page, sceneTap)
  const lockedRecap = await showOctoberRecap(page, renderMoments, '02')
  tapRendered(page, lockedRecap)
  tapRendered(page, findRenderedNode(renderMoments(page.data), attr => attr['data-mode'] === 'timeline'))
  await tick()
  const dayTap = tapMoment('01', 'onThisDay')
  page.onThisDaySource = { owner: page.likeOwner, date: page.onThisDayDate }
  page.setData({ onThisDay: [{ id: '01', isSystem: false }] })
  page.onTapScene(dayTap)
  assert.equal(navOptions.length, 1)
  navOptions[0].fail()
  assert.match(toasts.at(-1), /未能打开/)
  page.onTapScene(dayTap)
  page.onTapScene(dayTap)
  assert.equal(navOptions.length, 2)
  assert.match(navOptions[1].url, /fromOnThisDay=1/)
  navOptions[1].events.momentDetailClosed()
  const recap = await showOctoberRecap(page, renderMoments, '02')
  tapRendered(page, recap)
  tapRendered(page, recap)
  assert.equal(navOptions.length, 3)
})

test('第438轮 时间线原文导航无结果后提示并允许重试', async t => {
  const { page, navOptions, toasts } = setup(fixture(2))
  t.after(() => page.onUnload())
  await page.onShow()
  const [render] = renderPhotoFilterTemplates()
  const card = id => findRenderedNode(render(page.data), attr => hasClass(attr, 'scene') && attr['data-id'] === id)
  tapRendered(page, card('01'))
  const first = navOptions[0]
  first.complete({})
  tapRendered(page, card('01'))
  t.diagnostic(JSON.stringify({ toasts, attempts: navOptions.length }))
  assert.deepEqual(toasts, ['未能打开这条回忆，请重试'])
  assert.equal(navOptions.length, 2)
  first.fail({ errMsg: 'navigateTo:fail late' })
  tapRendered(page, card('02'))
  assert.equal(navOptions.length, 2, '旧失败无法释放重试中的跳转')
  const retry = navOptions[1]
  retry.success({ eventChannel: { emit() {} } })
  retry.complete({})
  tapRendered(page, card('02'))
  assert.equal(navOptions.length, 2, '成功回执后仍等待详情关闭')
  retry.events.momentDetailClosed()
  tapRendered(page, card('02'))
  assert.equal(navOptions.length, 3)
  navOptions[2].complete({ errMsg: 'navigateTo:ok' })
  tapRendered(page, card('01'))
  assert.equal(navOptions.length, 3, '仅有成功 complete 也应等待详情关闭')
  assert.equal(toasts.length, 1)
})

test('C4 跨版本补读失败保留页面，手动重试使用下一张卡并恢复像素偏移', async () => {
  let failHead = false
  const { page, cloud, calls, scrolls } = setup(fixture(45), {
    memberB: { openid: 'partner' },
    beforeSearch: request => failHead && request.cursor === null ? '合成补读失败' : undefined,
  })
  await page.onShow()
  await submit(page)
  const before = ids(page)
  const edit = await cloud.invokeAs('partner', 'updateMomentFields', { momentId: '40', content: '已改为其他内容' })
  assert.equal(edit.ok, true, edit.error)
  const rect = (id, top) => ({ dataset: { id }, top, bottom: top + 120 })
  page.measureTimeline = async () => ({
    scrollTop: 400,
    cards: ids(page).includes('40') ? [rect('40', -30), rect('39', 90)] : [rect('39', 145)],
  })
  failHead = true
  await page.onReachBottom()
  assert.deepEqual(ids(page), before)
  assert.equal(page.data.loadError, '')
  assert.equal(page.data.loadMoreError, '合成补读失败')
  assert.deepEqual(scrolls, [])
  const failedCalls = calls.length
  await page.onReachBottom()
  assert.equal(calls.length, failedCalls, '触底不自动重试')
  failHead = false
  await page.onRetryMore()
  assert.equal(page.data.loadMoreError, '')
  assert.equal(ids(page).includes('40'), false)
  assert.ok(ids(page).length >= 40)
  assert.equal(scrolls.at(-1).scrollTop, 455)
  const anchor = await page.captureTimelineAnchor()
  page.measureTimeline = async () => ({ scrollTop: 80, cards: [] })
  await page.restoreTimelineAnchor(anchor, () => true)
  assert.equal(scrolls.at(-1).scrollTop, 400)
})

test('E3 两个足迹入口的并发读取和同版本回访只聚合一次，版本变更再聚合', async t => {
  const rows = [makePost('known'), makePost('unknown', { location: { latitude: 31, longitude: 121, name: '合成地点' } })]
  const { cloud, cloudActions, listMapPlaces } = setup(rows, { memberB: { openid: 'partner' } })
  const scans = () => cloud.queries.filter(query => query.name === 'moments' && query.type === 'get').length
  const reads = () => cloudActions.filter(action => action === 'listMapPlaces').length
  const [first, concurrent] = await Promise.all([listMapPlaces({ deferCoverUrls: true }), listMapPlaces({ deferCoverUrls: true })])
  assert.equal(first, concurrent)
  const scansAfterFirst = scans()
  assert.ok(scansAfterFirst > 0)
  assert.equal(reads(), 1)
  assert.equal(first.unknownCityMomentCount, 1)
  for (let index = 0; index < 3; index++) assert.equal(await listMapPlaces({ deferCoverUrls: true }), first)
  assert.equal(reads(), 4)
  assert.equal(scans(), scansAfterFirst)
  const update = await cloud.invokeAs('partner', 'updateMomentFields', { momentId: 'known', momentDate: '2024-10-14' })
  assert.equal(update.ok, true, update.error)
  const scansBeforeUpdate = scans()
  const changed = await listMapPlaces({ deferCoverUrls: true })
  assert.notEqual(changed, first)
  assert.equal(changed.timelineVersion, first.timelineVersion + 1)
  assert.equal(scans() - scansBeforeUpdate, scansAfterFirst)
  t.diagnostic(`并发入口 2 个合为 1 请求、${scansAfterFirst} 次回忆读取；同版本回访 3 次新增 0 次回忆读取`)
})

test('C5 从已筛选时间线打开主题和地点，合辑含纯文字且可翻到第 21 条', async () => {
  const rows = fixture().map((row, index) => ({ ...row, images: index % 2 ? ['https://example.test/photo.jpg'] : [] }))
  const { page, listCalls } = setup(rows)
  const [renderTimeline] = renderPhotoFilterTemplates()
  const control = match => findRenderedNode(renderTimeline(page.data), match)
  await page.onShow()
  for (const [handler, expectedScope] of [
    ['onTapCollectionTag', { tag: 'travel' }],
    ['onTapCollectionPlace', { locationKey: '30.0000,121.0000' }],
  ]) {
    page.setData({ mediaFilter: 'image', submittedKeyword: '旧关键词', dateYear: 2025, dateMonth: 1, filterTag: 'daily' })
    tapRendered(page, control(attr => attr['data-mode'] === 'collections'))
    await tick()
    if (handler === 'onTapCollectionPlace') choosePlaceCollections(renderTimeline, page)
    else tapRendered(page, control(attr => attr['data-collection-section'] === 'tags'))
    const item = control(attr => attr.bindtap === handler)
    assert.ok(item)
    tapRendered(page, item)
    await tick()
    assert.deepEqual(listCalls.at(-1), { ...expectedScope, coupleId: 'space', limit: 20, skip: 0, cursor: null })
    assert.equal(page.data.mediaFilter, '')
    await page.onReachBottom()
    assert.equal(page.data.total, 21)
    assert.deepEqual(ids(page), rows.map(row => row._id).reverse())
  }
})

for (const [mode, handler] of [['map', 'onOpenMapPlace'], ['collections', 'onTapCollectionPlace']]) {
  test(`第161轮 详情返回后从${mode === 'map' ? '内嵌足迹' : '合辑标签'}重进同站，等待当前回执时不能打开移出的回忆`, async t => {
    const [render, , , renderEmbedded] = renderPhotoFilterTemplates()
    const key = '30.0000,121.0000'
    const oldRead = Promise.withResolvers()
    const newRead = Promise.withResolvers()
    let holdNextRead
    const run = setup([makePost('01', { images: [] })], {
      memberB: { openid: 'partner' },
      now: () => timestamp,
      async transport(action, payload) {
        if (action !== 'listMoments' || payload.locationKey !== key || !holdNextRead) return
        const hold = holdNextRead
        holdNextRead = undefined
        const snapshot = await run.cloud.invoke(action, payload)
        await hold.promise
        return snapshot
      },
    })
    const { page, cloud, listCalls, navOptions } = run
    const control = name => mode === 'map' && name === handler
      ? findRenderedNode(renderEmbedded({ ...page.embeddedMap.properties, ...page.embeddedMap.data }), attr => attr.bindtap === name)
      : timelineControl(render, page, name)
    const entryTarget = () => mode === 'map' ? page.embeddedMap : page
    const card = () => renderedTimelineCard(render(page.data), '01')
    const placeReads = () => listCalls.filter(call => call.locationKey === key && call.cursor === null).length
    const openStation = async () => {
      switchTimelineTab(render, page, mode)
      await tick()
      if (mode === 'collections') choosePlaceCollections(render, page)
      tapRendered(entryTarget(), control(handler))
      await tick()
    }

    await page.onShow()
    await openStation()
    tapRendered(page, card())
    const opener = navOptions.at(-1)
    const channel = { on() {}, off() {}, emit: (name, ...args) => opener.events[name]?.(...args) }
    opener.success({ eventChannel: channel })
    page.onHide()
    const detail = await run.openDetail(channel)
    assert.equal(detail.data.item?.id, '01', detail.data.loadError)
    detail.onUnload()
    await page.onShow()
    assert.equal(card().attr.bindtap, 'onTapScene')

    holdNextRead = oldRead
    const pull = page.onPullDownRefresh()
    try {
      await tick()
      assert.equal(placeReads(), 2)
      switchTimelineTab(render, page, mode)
      await tick()
      if (mode === 'collections') choosePlaceCollections(render, page)
      const entry = control(handler)
      assert.ok(entry)
      const edit = await cloud.invokeAs('partner', 'updateMomentFields', { momentId: '01', location: null })
      assert.equal(edit.ok, true, edit.error)

      holdNextRead = newRead
      const beforeTap = navOptions.length
      tapRendered(entryTarget(), entry)
      await tick()
      assert.equal(page.data.locationKey, key)
      assert.equal(page.data.loading, true)
      assert.equal(placeReads(), 3, '重进同站应读取新的首屏')
      const pendingCard = card()
      if (pendingCard?.attr.bindtap) tapRendered(page, pendingCard)
      const waiting = { oldCards: Number(Boolean(pendingCard)), extraOpens: navOptions.length - beforeTap }

      newRead.resolve()
      await tick()
      assert.equal(page.data.loading, false)
      assert.ok(findRenderedNode(render(page.data), attr => hasClass(attr, 'empty-stage')))
      assert.deepEqual(ids(page), [])
      oldRead.resolve()
      await pull
      assert.deepEqual(ids(page), [], '旧下拉的成功回执不能恢复移出的回忆')

      navOptions.at(-1).events.momentDetailClosed()
      tapRendered(page, control('onClearContext'))
      await tick()
      assert.deepEqual(ids(page), ['01'])
      tapRendered(page, card())
      assert.equal(navOptions.length, beforeTap + waiting.extraOpens + 1)
      const restored = new URL(navOptions.at(-1).url, 'https://app.test').searchParams
      assert.equal(restored.get('id'), '01')
      assert.equal(restored.has('filters'), false)
      t.diagnostic(JSON.stringify({ ...waiting, placeReads: placeReads(), restored: restored.get('id') }))
      assert.deepEqual(waiting, { oldCards: 0, extraOpens: 0 })
    } finally {
      oldRead.resolve()
      newRead.resolve()
      await pull
      page.onHide()
    }
  })
}

test('第161轮 内嵌足迹切换同名地点后，旧「查看本站」点击不能打开新站的合辑', async t => {
  const [render, , , renderEmbedded] = renderPhotoFilterTemplates()
  const first = '30.0000,121.0000'
  const second = '30.0001,121.0000'
  const rows = [makePost('01'), makePost('02', {
    location: { latitude: 30.0001, longitude: 121, name: 'Park', address: '合成另一站' },
  })]
  const { page, listCalls, navOptions } = setup(rows)
  const embedded = () => renderEmbedded({ ...page.embeddedMap.properties, ...page.embeddedMap.data })
  const control = name => findRenderedNode(embedded(), attr => attr.bindtap === name)
  const chip = key => findRenderedNode(embedded(), attr => attr.bindtap === 'onTapMapPlace' && attr['data-id'] === key)
  t.after(() => page.onHide())

  await page.onShow()
  switchTimelineTab(render, page, 'map')
  await tick()
  tapRendered(page.embeddedMap, chip(first))
  const previous = control('onOpenMapPlace')
  assert.equal(control('onTapMapStory').attr['data-place-id'], first)
  tapRendered(page.embeddedMap, chip(second))
  assert.equal(control('onTapMapStory').attr['data-place-id'], second)
  assert.equal(page.embeddedMap.data.selectedMapPlace.name, 'Park')

  const replay = async () => {
    const before = listCalls.length
    tapRendered(page.embeddedMap, previous)
    await tick()
    const outcome = { view: page.data.viewMode, reads: listCalls.length - before, key: listCalls[before]?.locationKey ?? '' }
    if (page.data.viewMode !== 'map') {
      switchTimelineTab(render, page, 'map')
      await tick()
    }
    return outcome
  }
  const atSecond = await replay()
  tapRendered(page.embeddedMap, chip(first))
  assert.equal(control('onTapMapStory').attr['data-place-id'], first)
  const backAtFirst = await replay()
  tapRendered(page.embeddedMap, chip(second))
  const beforeCurrent = listCalls.length
  tapRendered(page.embeddedMap, control('onOpenMapPlace'))
  await tick()
  assert.deepEqual(listCalls.slice(beforeCurrent).filter(call => call.cursor === null).map(call => call.locationKey), [second])
  assert.deepEqual(ids(page), ['02'])
  tapRendered(page, renderedTimelineCard(render(page.data), '02'))
  assert.equal(navOptions.length, 1)
  const destination = new URL(navOptions[0].url, 'https://app.test').searchParams
  assert.deepEqual([destination.get('id'), JSON.parse(destination.get('filters'))], ['02', { locationKey: second }])
  t.diagnostic(JSON.stringify({ atSecond, backAtFirst }))
  const ignored = { view: 'map', reads: 0, key: '' }
  assert.deepEqual({ atSecond, backAtFirst }, { atSecond: ignored, backAtFirst: ignored })
})

test('第161轮 换空间返页时，上个空间的足迹入口不能开启地点查询', async t => {
  const [render, , , renderEmbedded] = renderPhotoFilterTemplates()
  const firstKey = '30.0000,121.0000'
  const nextKey = '31.0000,121.0000'
  const pendingMap = Promise.withResolvers()
  const run = setup([makePost('01')], {
    async transport(action) {
      if (run.session.coupleId !== 'next-space') return
      if (action === 'listMapPlaces') return pendingMap.promise
      if (action === 'listMoments') {
        return { ok: true, data: { items: [], total: 0, hasMore: false, nextCursor: null } }
      }
    },
  })
  const { page, session, listCalls } = run
  const entry = () => findRenderedNode(renderEmbedded({ ...page.embeddedMap.properties, ...page.embeddedMap.data }), attr => attr.bindtap === 'onOpenMapPlace')
  const nextSnapshot = { ok: true, data: { places: [{
    id: nextKey, name: '新空间站点', latitude: 31, longitude: 121, momentCount: 1, latestMomentId: 'next',
  }], cities: [] } }
  const placeReads = () => listCalls.filter(call => call.locationKey && call.cursor === null)

  await page.onShow()
  switchTimelineTab(render, page, 'map')
  await tick()
  assert.equal(page.embeddedMap.data.selectedMapPlace.id, firstKey)
  const previous = entry()
  assert.ok(previous)
  page.onHide()
  session.coupleId = 'next-space'
  const returning = page.onShow()
  try {
    await tick()
    assert.equal(page.embeddedMap.data.loading, true)
    const before = placeReads().length
    const renderedOldEntry = entry()
    tapRendered(page.embeddedMap, previous)
    if (renderedOldEntry) tapRendered(page.embeddedMap, renderedOldEntry)
    await tick()
    const whileReturning = {
      view: page.data.viewMode, oldEntries: Number(Boolean(renderedOldEntry)),
      keys: placeReads().slice(before).map(call => call.locationKey),
    }
    pendingMap.resolve(nextSnapshot)
    await returning
    if (page.data.viewMode !== 'map') switchTimelineTab(render, page, 'map')
    await tick()
    assert.equal(page.embeddedMap.data.selectedMapPlace.id, nextKey)
    const beforeCurrent = placeReads().length
    tapRendered(page.embeddedMap, entry())
    await tick()
    assert.deepEqual(placeReads().slice(beforeCurrent).map(call => call.locationKey), [nextKey])
    t.diagnostic(JSON.stringify(whileReturning))
    assert.deepEqual(whileReturning, { view: 'map', oldEntries: 0, keys: [] })
  } finally {
    pendingMap.resolve(nextSnapshot)
    await returning
    page.onHide()
  }
})

test('第161轮 地点合辑清空后恢复同一地点，旧地点行不会打开筛选', async t => {
  const [render] = renderPhotoFilterTemplates()
  const key = '30.0000,121.0000'
  const rows = [makePost('01'), makePost('02', { location: null })]
  const { page, cloud, listCalls, navOptions } = setup(rows, { memberB: { openid: 'partner' } })
  const place = () => timelineControl(render, page, 'onTapCollectionPlace')
  const placeReads = () => listCalls.filter(call => call.locationKey === key && call.cursor === null).length
  t.after(() => page.onHide())
  const updateLocation = async (id, location) => {
    const edit = await cloud.invokeAs('partner', 'updateMomentFields', { momentId: id, location })
    assert.equal(edit.ok, true, edit.error)
  }
  const enterCollections = async () => {
    switchTimelineTab(render, page, 'collections')
    await tick()
    choosePlaceCollections(render, page)
  }
  const tapPrevious = async node => {
    const before = placeReads()
    tapRendered(page, node)
    await tick()
    const outcome = { view: page.data.viewMode, reads: placeReads() - before }
    if (page.data.viewMode !== 'collections') await enterCollections()
    return outcome
  }

  await page.onShow()
  await enterCollections()
  const previous = place()
  assert.equal(previous.attr['data-location-key'], key)
  await updateLocation('01', null)
  await page.onPullDownRefresh()
  assert.equal(place(), undefined)
  const empty = findRenderedNode(render(page.data), attr => hasClass(attr, 'collection-empty--small'))
  assert.match(JSON.stringify(empty), /还没有地点合辑/)
  const whileEmpty = await tapPrevious(previous)

  await updateLocation('02', { latitude: 30, longitude: 121, name: 'Park', address: '上海市' })
  await page.onPullDownRefresh()
  assert.equal(place().attr['data-location-key'], key)
  const afterRestore = await tapPrevious(previous)
  const beforeCurrent = placeReads()
  tapRendered(page, place())
  await tick()
  assert.equal(placeReads(), beforeCurrent + 1)
  assert.deepEqual(ids(page), ['02'])
  tapRendered(page, renderedTimelineCard(render(page.data), '02'))
  assert.equal(navOptions.length, 1)
  const destination = new URL(navOptions[0].url, 'https://app.test').searchParams
  assert.deepEqual([destination.get('id'), JSON.parse(destination.get('filters'))], ['02', { locationKey: key }])
  t.diagnostic(JSON.stringify({ whileEmpty, afterRestore }))
  assert.deepEqual([whileEmpty, afterRestore], Array.from({ length: 2 }, () => ({ view: 'collections', reads: 0 })))
})

test('C5 内嵌地图标记同步选中及横向滚动，全部城市未知时仍显示数量', async () => {
  const rows = Array.from({ length: 13 }, (_, index) => makePost(`stop-${index}`, {
    location: { latitude: 30 + index, longitude: 121, name: `合成站点 ${index}` },
  }))
  const { page } = setup(rows)
  await page.onShow()
  const [renderTimeline, , , renderEmbedded] = renderPhotoFilterTemplates()
  const findHost = match => findRenderedNode(renderTimeline(page.data), match)
  const find = match => findRenderedNode(renderEmbedded({ ...page.embeddedMap.properties, ...page.embeddedMap.data }), match)
  tapRendered(page, findHost(attr => attr['data-mode'] === 'map'))
  await tick()
  assert.equal(page.embeddedMap.data.cities.length, 0)
  const stats = find(attr => hasClass(attr, 'map-panel__stats'))
  assert.equal(stats.children.filter(node => hasClass(node.attr ?? {}, 'map-panel__stat')).length, 2)
  assert.equal(stats.children.filter(node => hasClass(node.attr ?? {}, 'map-panel__stat-divider')).length, 1)
  assert.ok(find(attr => hasClass(attr, 'map-city-unknown')).children.includes('13 段回忆的城市未识别'))
  const marker = find(attr => attr.bindselect === 'onSelectMapPlace')
  const id = page.embeddedMap.data.places[12].id
  page.embeddedMap[marker.attr.bindselect]({ detail: { id } })
  await tick()
  const chip = find(attr => attr['data-id'] === id && hasClass(attr, 'map-place-chip'))
  const scroller = find(attr => hasClass(attr, 'map-place-chips'))
  assert.equal(chip.attr.id, 'embedded-place-12')
  assert.equal(scroller.attr.scrollIntoView, chip.attr.id)
  assert.equal(page.embeddedMap.data.selectedMapPlaceId, id)
  assert.equal(page.embeddedMap.data.mapOverview, false)
})

test('E5 时间线长文按钮有展开状态，底栏发布按钮有可读名称', async () => {
  const { page } = setup([makePost('long-text', { content: '长文'.repeat(100) })])
  await page.onShow()
  const [renderTimeline] = renderPhotoFilterTemplates()
  const find = match => findRenderedNode(renderTimeline(page.data), match)
  const expand = () => find(attr => attr.catchtap === 'onExpandText')
  assert.equal(expand().tag, 'wx-button')
  assert.equal(expand().attr.ariaExpanded, false)
  assert.equal(expand().attr.ariaLabel, '展开全文')
  page[expand().attr.catchtap]({ currentTarget: { dataset: { id: 'long-text' } } })
  assert.equal(expand().attr.ariaExpanded, true)
  assert.equal(expand().attr.ariaLabel, '收起全文')
  assert.equal(find(attr => hasClass(attr, 'timeline-compose')), undefined)
  const tabBar = fs.readFileSync(path.join(root, 'custom-tab-bar/index.wxml'), 'utf8')
  assert.match(tabBar, /<button\b[^>]*class="tab-bar__compose"[^>]*aria-label="写一条回忆"[^>]*bind:tap="onComposeTap"/)
  const stylesheet = fs.readFileSync(path.join(root, 'pages/moments/moments.wxss'), 'utf8')
  assert.match(stylesheet, /\.scene__md\s*\{[^}]*font-size:\s*36rpx;[^}]*color:\s*var\(--c-text\)/)
  assert.match(stylesheet, /\.scene__dow\s*\{[^}]*font-size:\s*26rpx;[^}]*color:\s*var\(--c-text\)/)
  page.onHide()
})

function renderedTimelineCard(rendered, id) {
  return findRenderedNode(rendered, attr => hasClass(attr, 'scene') && attr['data-id'] === id)
}

function renderedTimelineRows(rendered) {
  const rows = []
  function visit(node) {
    if (!node || typeof node !== 'object') return
    if (['scene', 'reel-month', 'reel-milestone'].some(name => hasClass(node.attr ?? {}, name))) {
      rows.push(JSON.stringify(node.children))
      return
    }
    for (const child of node.children ?? []) visit(child)
  }
  visit(rendered)
  return rows
}

async function measureTimelineUpdate(t, { page, cloudActions }, update) {
  const setData = page.setData
  const requestStart = cloudActions.length
  let calls = 0
  let bytes = 0
  let fullRowWrites = 0
  page.setData = function (patch, callback) {
    calls++
    bytes += Buffer.byteLength(JSON.stringify(patch), 'utf8')
    if (Object.hasOwn(patch, 'rows')) fullRowWrites++
    setData.call(this, patch, callback)
  }
  try {
    await update()
    await tick()
  } finally {
    page.setData = setData
  }
  const actions = cloudActions.slice(requestStart)
  t.diagnostic(`setData ${calls} 次 / ${bytes} B，整表提交 ${fullRowWrites} 次，云调用 ${actions.length} 次 (${actions.join(', ')})`)
  return { bytes, fullRowWrites, actions }
}

test('Q2 默认额度内 480 条长正文的真实下拉', async t => {
  const rows = fixture(480).map(row => ({ ...row, content: '回'.repeat(600) }))
  const run = setup(rows)
  const { page, cloud, listCalls } = run
  await page.refresh()
  while (page.data.hasMore) await page.onReachBottom()
  assert.equal(ids(page).length, 480)
  const pull = async label => {
    const start = listCalls.length
    const originalSetData = page.setData
    const sizes = []
    const rowWrites = []
    page.setData = function (patch, callback) {
      sizes.push(Buffer.byteLength(JSON.stringify(patch), 'utf8'))
      rowWrites.push(...Object.keys(patch).filter(key => key === 'rows' || key.startsWith('rows[')))
      originalSetData.call(this, patch, callback)
    }
    try {
      await page.onPullDownRefresh()
      await tick()
    } finally {
      page.setData = originalSetData
    }
    const requests = listCalls.slice(start)
    t.diagnostic(`${label} list ${requests.length}，setData ${sizes.length} 次 / 合计 ${sizes.reduce((a, b) => a + b, 0)} B / 单次峰值 ${Math.max(...sizes)} B，行写入 ${rowWrites.length}`)
    return { requests, rowWrites, peak: Math.max(...sizes) }
  }
  const unchanged = await pull('同版本')
  assert.deepEqual(unchanged.requests.map(request => request.expectedTimelineVersion), [0])
  assert.deepEqual(unchanged.rowWrites, [])
  rows[239].content = '改' + rows[239].content.slice(1)
  cloud.setTimelineVersion(1)
  const edited = await pull('改单条正文')
  assert.equal(edited.requests.length, 3)
  assert.equal(edited.requests[0].expectedTimelineVersion, 0)
  assert.equal(ids(page).length, 120)
  assert.equal(page.data.hasMore, true)
  assert.ok(edited.peak < 1024_000)
  while (page.data.hasMore) await page.onReachBottom()
  assert.equal(ids(page).length, 480)
  assert.equal(page.data.rows.find(row => row.key === rows[239]._id).scene.content, rows[239].content)

  const before = ids(page)
  rows[0].momentDate = '2024-10-13'
  cloud.setTimelineVersion(2)
  const moved = await pull('长列重排')
  assert.equal(moved.requests.length, 3)
  assert.ok(moved.peak < 1024_000)
  assert.equal(ids(page).length, 120)
  assert.equal(page.data.hasMore, true)
  while (page.data.hasMore) await page.onReachBottom()
  const reordered = [before.at(-1), ...before.slice(0, -1)]
  assert.deepEqual(ids(page), reordered)

  const refreshStart = listCalls.length
  await page.refresh(true)
  assert.equal(listCalls.length - refreshStart, 3)
  assert.deepEqual(ids(page), reordered.slice(0, 120))
  assert.equal(page.data.hasMore, true)
  await page.onReachBottom()
  assert.deepEqual(ids(page), reordered.slice(0, 140))
})

for (const [label, elapsed, versionChecks] of [
  ['5 秒返页', 5_000, []],
  ['30 秒返页', 30_000, [0]],
  ['121 秒返页', 121_000, [undefined, 0, 0]],
  ['手动下拉', null, [0]],
]) {
  test(`第159轮 时间线 120 条相同内容的${label}`, async t => {
    const [render] = renderPhotoFilterTemplates()
    const posts = Array.from({ length: 121 }, (_, index) => makePost(String(index + 1).padStart(3, '0'), {
      momentDate: `2024-${index < 35 ? '09' : index < 74 ? '10' : '11'}-12`,
      content: `合成回忆 ${index + 1}。` + '记录一段周末时光。'.repeat(23),
      images: index % 10 === 0 ? ['https://example.test/weekend.jpg'] : [],
    }))
    let time = Date.UTC(2026, 10, 30, 4)
    let release, started
    const listWaiting = new Promise(resolve => { release = resolve })
    const listStarted = new Promise(resolve => { started = resolve })
    const fullRead = versionChecks.length > 1
    const run = setup(posts, {
      now: () => time,
      beforeList(_request, index) {
        if ((fullRead || elapsed === null) && index === 7) {
          started()
          return listWaiting
        }
      },
      transport(action, payload) {
        if (action === 'getOnThisDay') return emptyDayPage(payload)
      },
    })
    const { page, wx, listCalls, navigation, pulls } = run
    await page.onShow()
    for (let index = 0; index < 5; index++) await tapRendered(page, timelineControl(render, page, 'onRetryMore'))
    const original = ids(page)
    assert.deepEqual(original, posts.slice(1).reverse().map(post => post._id))
    assert.equal(page.data.rows.filter(row => row.type === 'month').length, 3)
    const rendered = render(page.data)
    const visibleRows = renderedTimelineRows(rendered)
    assert.equal(visibleRows.length, page.data.rows.length)
    const cards = ['083', '082', '081'].map((id, index) => ({
      dataset: { id: renderedTimelineCard(rendered, id).attr['data-id'] },
      top: index * 220, bottom: (index + 1) * 220,
    }))
    wx.getWindowInfo = () => ({ windowHeight: 660 })
    wx.createSelectorQuery = () => ({
      selectAll: () => ({ boundingClientRect() {} }),
      selectViewport: () => ({ scrollOffset() {} }),
      exec: callback => callback([cards, { scrollTop: 420 }]),
    })
    const openDetail = async () => {
      page.onPageScroll({ scrollTop: 420 })
      await tapRendered(page, renderedTimelineCard(render(page.data), '083'))
      assert.equal(navigation.at(-1), '/pages/moment-detail/moment-detail?id=083')
      page.onHide()
    }
    if (fullRead) {
      // A previous return can confirm unchanged likes before the full refresh.
      await openDetail()
      time += 5000
      await page.onShow()
      await tick()
      assert.deepEqual(renderedTimelineRows(render(page.data)), visibleRows)
    }
    if (elapsed !== null) {
      await openDetail()
      time += elapsed
    }
    const metrics = await measureTimelineUpdate(t, run, async () => {
      const updating = elapsed === null ? page.onPullDownRefresh() : page.onShow()
      if (fullRead || elapsed === null) {
        try {
          await listStarted
          const pending = render(page.data)
          assert.deepEqual(renderedTimelineRows(pending), visibleRows)
          assert.ok(findRenderedNode(pending, attr => hasClass(attr, 'load-more')).children
            .some(child => child.children?.includes('正在刷新，当前显示上次加载的回忆')))
        } finally {
          release()
        }
      }
      await updating
    })
    assert.deepEqual(listCalls.slice(6).map(request => request.expectedTimelineVersion), versionChecks)
    assert.deepEqual(metrics.actions, [
      ...versionChecks.map(() => 'listMoments'),
      ...(fullRead || elapsed === null ? ['getOnThisDay'] : []),
      ...(!fullRead ? ['getMomentInteractions'] : []),
    ])
    assert.deepEqual(renderedTimelineRows(render(page.data)), visibleRows)
    assert.deepEqual([page.data.skip, page.data.total, page.data.hasMore, page.data.loading], [120, 121, true, false])
    assert.equal(pulls(), Number(elapsed === null))
    if (fullRead) assert.equal(page.lastFullRefreshAt, time)
    assert.equal(page.nextCursor.id, '002')
    await tapRendered(page, timelineControl(render, page, 'onRetryMore'))
    assert.equal(listCalls.at(-1).cursor.id, '002')
    assert.deepEqual(ids(page), [...original, '001'])
    assert.equal(page.data.hasMore, false)
    page.onHide()
    assert.equal(metrics.fullRowWrites, 0, '相同内容应保留已渲染的行')
    assert.ok(metrics.bytes < 1024, `相同内容的刷新载荷为 ${metrics.bytes} B`)
  })
}

test('第159轮 同版本换签、点赞及评论更新，随后同长度换序、改正文和清空', async () => {
  const [render] = renderPhotoFilterTemplates()
  const posts = fixture(2)
  const bucket = 'cloud://fixture.bucket/'
  const coverFile = bucket + 'moments/space/cover'
  posts[1].images = [coverFile]
  let signed = 'https://example.test/cover?sign=1'
  const likes = []
  const comments = []
  const { page, cloud, listCalls, wx, cloudActions } = setup(posts, {
    likes, comments,
    cloudOptions: { cloudEnv: { TCB_ENV: 'fixture', OURS_UPLOAD_FILE_ID_PREFIX: bucket } },
    sign: ({ fileList }) => ({
      fileList: Array.from(fileList, fileID => ({ fileID, status: 0, tempFileURL: signed })),
    }),
    transport(action, payload) {
      if (action === 'getOnThisDay') return emptyDayPage(payload)
    },
  })
  const card = () => renderedTimelineCard(render(page.data), '02')
  const cover = () => findRenderedNode(card(), attr => hasClass(attr, 'scene__cinema-img')).attr.src
  // SDK 无结果时必须经服务端校验空间和存储桶，不能直接给外桶签名。
  wx.cloud.getTempFileURL = async () => ({ fileList: [] })
  const foreign = coverFile.replace('fixture.bucket', 'fixture.other')
  assert.deepEqual(await cloud.call('resolveMediaUrls', { fileIDs: [coverFile, foreign] }), { [coverFile]: signed })
  wx.getWindowInfo = () => ({ windowHeight: 800 })
  page.measureTimeline = async () => ({ scrollTop: 0, cards: [{ dataset: { id: '02' }, top: 0, bottom: 400 }] })
  await page.onShow()
  assert.equal(cover(), signed)
  signed = 'https://example.test/cover?sign=2'
  const before = cloudActions.length
  await page.onPullDownRefresh()
  assert.equal(cloudActions.slice(before).filter(action => action === 'resolveMediaUrls').length, 1)
  assert.equal(page.timelineVersion, 0)
  assert.equal(cover(), signed)

  likes.push({ _id: 'like', coupleId: 'space', momentId: '02', openid: 'owner' })
  comments.push({ _id: 'comment', coupleId: 'space', momentId: '02', createdAt: 1 })
  await page.onPullDownRefresh()
  assert.equal(findRenderedNode(card(), attr => attr.catchtap === 'onToggleSceneLike').attr.ariaPressed, true)
  const comment = findRenderedNode(card(), attr => hasClass(attr, 'scene__pulse-comments'))
  assert.match(JSON.stringify(comment.children), /1 条留言/)

  posts[0].momentDate = '2024-10-13'
  posts[1].content = '刷新读到的合成正文'
  cloud.setTimelineVersion(1)
  await page.onPullDownRefresh()
  const updated = render(page.data)
  assert.deepEqual(ids(page), ['01', '02'])
  assert.match(JSON.stringify(renderedTimelineCard(updated, '02')), /刷新读到的合成正文/)
  await tapRendered(page, renderedTimelineCard(updated, '01'))
  assert.equal(listCalls.length, 4)

  posts.length = 0
  cloud.setTimelineVersion(2)
  await page.onPullDownRefresh()
  assert.deepEqual(ids(page), [])
  assert.ok(findRenderedNode(render(page.data), attr => hasClass(attr, 'empty-stage')))
  page.onHide()
})

test('第159轮 切换会话后同一回忆按新身份渲染，迟到的旧刷新回执无效', async () => {
  const [render] = renderPhotoFilterTemplates()
  let holdOwnerRead = false
  let releaseOwner, startedOwner
  const ownerWaiting = new Promise(resolve => { releaseOwner = resolve })
  const ownerStarted = new Promise(resolve => { startedOwner = resolve })
  const run = setup(fixture(1), {
    memberB: { openid: 'partner' },
    async transport(action, payload) {
      if (action === 'getOnThisDay') return emptyDayPage(payload)
      if (action !== 'listMoments') return
      const { openid } = run.session
      const result = await run.cloud.invokeAs(openid, action, payload)
      if (openid === 'owner' && holdOwnerRead) {
        startedOwner()
        await ownerWaiting
      }
      return result
    },
  })
  const { page, session, listCalls, pulls } = run
  const card = () => renderedTimelineCard(render(page.data), '01')
  const author = () => {
    assert.ok(card(), '回忆卡仍可打开')
    const name = findRenderedNode(card(), attr => hasClass(attr, 'scene__author'))
    assert.ok(name, '回忆卡显示作者')
    assert.equal(name.children.join(''), page.data.rows.find(row => row.scene?.id === '01').scene.author)
    return [name.children.join('')]
  }
  await page.onShow()
  assert.deepEqual(author(), ['TA'])
  await tapRendered(page, card())
  holdOwnerRead = true
  const oldRefresh = page.onPullDownRefresh()
  try {
    await ownerStarted
    page.onHide()
    session.openid = 'partner'
    session.role = 'B'
    session.couple.memberB = {}
    await page.onShow()
    assert.deepEqual(author(), ['我'])
  } finally {
    releaseOwner()
    await oldRefresh
  }
  assert.deepEqual(author(), ['我'])
  assert.deepEqual(listCalls.map(request => request.cursor), [null, null, null])
  assert.equal(pulls(), 1)
  page.onHide()
})

for (const [lifecycle, label] of [['onHide', '隐藏'], ['onUnload', '卸载']]) {
  test(`第166轮 时间线${label}后拒绝迟到的触底`, async t => {
    const [render] = renderPhotoFilterTemplates()
    const { page, listCalls } = setup(fixture(41))
    await page.onShow()
    const original = ids(page)
    assert.equal(original.length, 20)
    const before = listCalls.length
    page.onPageScroll({ scrollTop: 1600 })
    page[lifecycle]()
    await page.onReachBottom()
    const observed = { reads: listCalls.length - before, cards: ids(page).length,
      appended: Boolean(renderedTimelineCard(render(page.data), '21')) }
    t.diagnostic(JSON.stringify(observed))
    assert.deepEqual(observed, { reads: 0, cards: 20, appended: false })
    assert.deepEqual(ids(page), original)
    assert.equal(page.data.loadingMore, false)
  })
}

test('第166轮 可见时发起的续页在隐藏后仍可完成，返页后继续读取', async () => {
  const [render] = renderPhotoFilterTemplates()
  const receipt = Promise.withResolvers()
  const { page, listCalls } = setup(fixture(41), {
    beforeList: request => request.cursor?.id === '22' ? receipt.promise : undefined,
  })
  await page.onShow()
  const first = page.onReachBottom()
  await tick()
  assert.equal(page.data.loadingMore, true)
  assert.equal(listCalls.at(-1).cursor.id, '22')
  page.onHide()
  receipt.resolve()
  await first
  assert.equal(ids(page).length, 40)
  assert.equal(listCalls.length, 2)
  await page.onShow()
  assert.ok(renderedTimelineCard(render(page.data), '02'))
  await tapRendered(page, timelineControl(render, page, 'onRetryMore'))
  assert.deepEqual(listCalls.slice(1).map(request => request.cursor.id), ['22', '02'])
  assert.deepEqual(ids(page), fixture(41).reverse().map(row => row._id))
  assert.equal(page.data.hasMore, false)
  page.onUnload()
})

test('第166轮 切换标签后续页去重，失败重试和跨版本补读保持当前列表', async () => {
  const [render] = renderPhotoFilterTemplates()
  const posts = Array.from({ length: 141 }, (_, index) => makePost(String(index + 1).padStart(3, '0'), {
    tag: index % 2 === 0 ? 'daily' : 'travel',
  }))
  const daily = posts.filter(row => row.tag === 'daily').reverse().map(row => row._id)
  let fail = true
  let duplicate
  const run = setup(posts, {
    beforeList: request => fail && request.tag === 'daily' && request.cursor ? '合成续页失败' : undefined,
    async transport(action, payload) {
      if (action !== 'listMoments' || payload.tag !== 'daily' || payload.expectedTimelineVersion === 1) return
      const receipt = await run.cloud.invoke(action, payload)
      if (!payload.cursor) duplicate ??= receipt.data.items.at(-1)
      else if (duplicate && !receipt.data.timelineChanged) {
        receipt.data.items.splice(1, 2, duplicate, receipt.data.items[0])
        duplicate = undefined
      }
      return receipt
    },
  })
  const { page, listCalls, cloud } = run
  const more = () => tapRendered(page, timelineControl(render, page, 'onRetryMore'))
  await page.onShow()
  await page.onReachBottom()
  await page.onReachBottom()
  assert.ok(ids(page).includes(daily[20]), '切筛选前已加载筛选后的第 21 条')
  tapRendered(page, findRenderedNode(render(page.data), attr => attr.bindtap === 'onPickFilter' && attr['data-key'] === 'daily'))
  await tick()
  assert.deepEqual(ids(page), daily.slice(0, 20))
  await page.onReachBottom()
  assert.equal(page.data.loadMoreError, '合成续页失败')
  assert.equal(page.data.skip, 20)
  assert.deepEqual(ids(page), daily.slice(0, 20))
  fail = false
  await more()
  assert.deepEqual(listCalls.slice(-2).map(request => request.cursor.id), [daily[19], daily[19]])
  assert.equal(page.data.loadMoreError, '')
  assert.deepEqual(ids(page), daily.slice(0, 21).concat(daily.slice(23, 40)))
  assert.equal(page.data.skip, 40)

  posts.at(-1).momentDate = '2024-10-11'
  cloud.setTimelineVersion(1)
  const recoveryStart = listCalls.length
  await page.onReachBottom()
  const updated = [...daily.slice(1), daily[0]]
  assert.deepEqual(listCalls.slice(recoveryStart).map(({ cursor, expectedTimelineVersion }) =>
    [cursor?.id ?? cursor, expectedTimelineVersion]), [[daily[39], 0], [null, undefined], [updated[39], 1]])
  assert.deepEqual(ids(page), updated.slice(0, 60))
  assert.equal(renderedTimelineCard(render(page.data), daily[0]), undefined)
  await more()
  assert.deepEqual(ids(page), updated)
  assert.ok(renderedTimelineCard(render(page.data), daily[0]))
  assert.deepEqual([page.data.skip, page.data.total, page.data.hasMore], [71, 71, false])
  page.onUnload()
})

for (const keyword of ['', '周末 [a]']) {
  test(`第174轮 ${keyword ? '查找' : '普通'}续页已确认游标过期，弱网重进后直接重读`, async t => {
    const [render] = renderPhotoFilterTemplates()
    let failHead = false
    const beforePage = request => failHead && request.cursor === null ? '合成补读断线' : undefined
    const { page, calls, listCalls, cloud } = setup(fixture(41), { beforeList: beforePage, beforeSearch: beforePage })
    await page.onShow()
    if (keyword) await submit(page, keyword)
    const original = ids(page)
    const requests = keyword ? calls : listCalls
    const more = () => timelineControl(render, page, 'onRetryMore')
    assert.equal(original.length, 20)

    cloud.setTimelineVersion(1)
    failHead = true
    await tapRendered(page, more())
    assert.equal(page.data.loadMoreError, '合成补读断线')
    assert.deepEqual(ids(page), original)
    assert.deepEqual(requests.slice(-2).map(request => request.cursor?.id ?? request.cursor), ['22', null])
    const oldButton = more()
    page.onHide()
    await page.onShow()
    await tapRendered(page, oldButton)
    await page.onReachBottom()
    assert.equal(requests.length, 3)

    failHead = false
    const before = requests.length
    await tapRendered(page, more())
    const observed = { clicks: 1, requests: requests.slice(before).map(request => request.cursor?.id ?? request.cursor),
      cards: ids(page).length, distinct: new Set(ids(page)).size }
    t.diagnostic(JSON.stringify(observed))
    assert.deepEqual(ids(page).slice(0, 20), original)
    assert.ok(requests.slice(before).every(request => request.keyword === (keyword || undefined)))
    assert.equal(page.data.loadMoreError, '')
    assert.deepEqual(observed, { clicks: 1, requests: [null], cards: 40, distinct: 40 })
    await page.onReachBottom()
    assert.equal(requests.at(-1).cursor.id, '02')
    assert.equal(new Set(ids(page)).size, 41)
    page.onUnload()
  })
}

test('第174轮 筛选查找断线重进后可从错误区一键清除，保留未提交的输入', async t => {
  const [render] = renderPhotoFilterTemplates()
  const pickTag = (page, key) => findRenderedNode(render(page.data), attr => attr.bindtap === 'onPickFilter' && attr['data-key'] === key)
  async function openFailedSearch() {
    const run = setup(fixture(2), { beforeSearch: () => '合成查找断线' })
    const { page, calls } = run
    await page.onShow()
    tapRendered(page, pickTag(page, 'travel'))
    await tick()
    await tapRendered(page, timelineControl(render, page, 'onTogglePhotos'))
    await submit(page, '周末 [a]')
    page.onSearchInput({ detail: { value: ' 下次旅行 ' } })
    page.onHide()
    await page.onShow()
    assert.deepEqual(calls.map(({ keyword, tag, mediaFilter }) => [keyword, tag, mediaFilter]),
      [['周末 [a]', 'travel', 'image'], ['周末 [a]', 'travel', 'image']])
    assert.equal(page.data.loadError, '合成查找断线')
    return run
  }

  const baseline = await openFailedSearch()
  openTimelineFilters(render, baseline.page)
  const baselineStart = baseline.listCalls.length
  const individualControls = [timelineControl(render, baseline.page, 'onClearSearch'),
    timelineControl(render, baseline.page, 'onTogglePhotos'), pickTag(baseline.page, '')]
  for (const control of individualControls) {
    tapRendered(baseline.page, control)
    await tick()
  }
  assert.deepEqual(baseline.listCalls.slice(baselineStart).map(({ keyword, tag, mediaFilter }) => [keyword, tag, mediaFilter]),
    [[undefined, 'travel', 'image'], [undefined, 'travel', undefined], [undefined, undefined, undefined]])
  assert.deepEqual([baseline.page.data.searchKeyword, ids(baseline.page).length], [' 下次旅行 ', 2])
  baseline.page.onUnload()

  const { page, listCalls } = await openFailedSearch()
  const controls = handler => timelineControl(render, page, handler)
  const rendered = render(page.data)
  const scope = findRenderedNode(rendered, attr => hasClass(attr, 'failed-filter-scope'))
  const clear = controls('onClearAllFilters')
  const observed = { scope: scope && Array.from(scope.children, child => child.children.join('')), clear: Boolean(clear) }
  t.diagnostic(JSON.stringify(observed))
  assert.deepEqual(observed, { scope: ['标签 · 旅行', '只看照片'], clear: true })
  assert.ok(controls('onRetry'))
  const before = listCalls.length
  await tapRendered(page, clear)
  await tapRendered(page, clear)
  assert.equal(listCalls.length - before, 1)
  const { keyword, tag, mediaFilter } = listCalls.at(-1)
  assert.deepEqual([keyword, tag, mediaFilter], [undefined, undefined, undefined])
  assert.deepEqual([page.data.searchKeyword, page.data.submittedKeyword, ids(page).length, page.data.loadError],
    [' 下次旅行 ', '', 2, ''])
  assert.equal(controls('onClearAllFilters'), undefined)
  page.onUnload()
})

const searchReturnPhoto = 'https://example.test/weekend.jpg'
function searchReturnControls(render, page) {
  const find = match => findRenderedNode(render(page.data), match)
  const tap = handler => {
    if (handler === 'onTogglePhotos') openTimelineFilters(render, page)
    const binding = handler === 'onSearchConfirm' ? 'bindconfirm' : 'bindtap'
    return tapRendered(page, find(attr => attr[binding] === handler), binding)
  }
  return {
    find, tap,
    choosePlaces() { choosePlaceCollections(render, page) },
    type(value) { return page[find(attr => attr.bindconfirm === 'onSearchConfirm').attr.bindinput]({ detail: { value } }) },
    tab(mode) { switchTimelineTab(render, page, mode) },
    card(id) { return renderedTimelineCard(render(page.data), id) },
    state() {
      const drawer = render({ ...page.data, timelineFiltersOpen: true })
      return {
        input: find(attr => attr.bindconfirm === 'onSearchConfirm')?.attr.value,
        photo: Boolean(hasClass(findRenderedNode(drawer, attr => attr.bindtap === 'onTogglePhotos')?.attr ?? {}, 'is-on')),
        tag: Boolean(hasClass(findRenderedNode(drawer, attr => attr.bindtap === 'onPickFilter' && attr['data-key'] === 'travel')?.attr ?? {}, 'is-on')),
        cards: page.data.photoAlbumMode && page.data.albumWindow
          ? Array.from(page.data.albumWindow.photos, photo => photo.id) : ids(page),
      }
    },
  }
}

test('筛选后搜索零命中可按实际地点打开并返回原词，正文命中及迟到地点回执不覆盖新查询', async t => {
  const [render] = renderPhotoFilterTemplates()
  for (const delayed of [false, true]) {
    const gate = Promise.withResolvers()
    let catalogReads = 0
    const { page, calls, listCalls } = setup([
      makePost('station', { content: '窗边的雨', images: ['https://example.test/station.jpg'],
        location: { latitude: 30, longitude: 121, name: 'Station', address: '上海市' } }),
      // 同坐标的 Park 记录分别被标签和照片筛选排除，地点合辑仍可按 Park 推荐。
      makePost('other-tag', { content: '同一地点', tag: 'daily', images: ['https://example.test/park.jpg'] }),
      makePost('text-only', { content: '没有照片' }),
    ], { async transport(action) {
      if (action === 'listMomentCollections') {
        catalogReads++
        if (delayed) await gate.promise
      }
    } })
    t.after(() => page.onUnload())
    const controls = searchReturnControls(render, page)
    const choice = () => controls.find(attr => attr.bindtap === 'onOpenEmptyPlace')
    const submit = async word => { controls.type(word); await controls.tap('onSearchConfirm'); await tick() }
    await page.onShow()
    await tapRendered(page, controls.find(attr => attr.bindtap === 'onPickFilter' && attr['data-key'] === 'travel'))
    await tick()
    await controls.tap('onTogglePhotos')
    await submit('Park')
    assert.equal(catalogReads, 1)
    assert.deepEqual(ids(page), [])
    if (delayed) {
      await submit('窗边')
      assert.ok(controls.card('station'))
      gate.resolve()
      await tick()
      assert.equal(choice(), undefined)
      assert.ok(controls.card('station'))
      assert.equal(controls.state().input, '窗边')
      continue
    }
    const target = choice()
    assert.equal(target.tag, 'wx-button')
    assert.equal(target.attr['data-row-key'], '30.0000,121.0000')
    await tapRendered(page, target)
    await tick()
    assert.deepEqual(ids(page), ['station'])
    const scoped = listCalls.at(-1)
    assert.deepEqual([scoped.locationKey, scoped.tag, scoped.mediaFilter], ['30.0000,121.0000', 'travel', 'image'])
    assert.ok(controls.card('station'))
    const back = controls.find(attr => attr.bindtap === 'onUndoTimelineFilters')
    assert.match(back.attr.ariaLabel, /返回正文搜索Park/)
    await tapRendered(page, back)
    await tick()
    assert.deepEqual(controls.state(), { input: 'Park', tag: true, photo: true, cards: [] })
    assert.equal(calls.at(-1).keyword, 'Park')
    assert.ok(choice())
    await submit('窗边')
    assert.equal(choice(), undefined)
    assert.ok(controls.card('station'))
  }
})

async function openGroupPhotos(controls, entry) {
  if (entry === 'onTapCollectionPlace') controls.choosePlaces()
  await controls.tap(entry)
  await tick()
  await controls.tap('onTogglePhotos')
  await tick()
}

async function startReturnSearch(page, controls) {
  await page.onShow()
  tapRendered(page, controls.find(attr => attr.bindtap === 'onPickFilter' && attr['data-key'] === 'travel'))
  await tick()
  await controls.tap('onTogglePhotos')
  controls.type(' 周末 [a] ')
  controls.tap('onSearchConfirm')
  await tick()
  controls.type(' 还没提交的新词 ')
}

for (const entry of ['onTapCollectionTag', 'onTapCollectionPlace']) {
  test(`第172轮 ${entry} 从唯一入口切到组内照片`, async t => {
    const [render] = renderPhotoFilterTemplates()
    const posts = fixture(3).map((row, index) => ({ ...row, images: index === 1 ? [searchReturnPhoto] : [] }))
    const { page, listCalls } = setup(posts)
    const controls = searchReturnControls(render, page)
    await page.onShow()
    controls.tab('collections')
    await tick()
    assert.equal(controls.find(attr => attr.bindtap === entry && attr['data-media-filter'] === 'image'), undefined)
    const start = listCalls.length
    await openGroupPhotos(controls, entry)
    assert.equal(controls.find(attr => attr.bindtap === 'onClearTimelineMedia'), undefined)
    assert.ok(controls.find(attr => attr.bindtap === 'onTogglePhotos'))
    const measured = {
      listReads: listCalls.slice(start).map(call => [call.tag ?? call.locationKey, call.mediaFilter ?? '']),
      cards: Array.from(page.data.albumWindow.photos, photo => photo.id),
    }
    t.diagnostic(JSON.stringify(measured))
    assert.deepEqual(measured, {
      listReads: ['', 'image'].map(media => [entry === 'onTapCollectionTag' ? 'travel' : '30.0000,121.0000', media]), cards: ['02'],
    })
    page.onUnload()
  })
}

for (const entry of ['onTapCollectionTag', 'onTapCollectionPlace']) {
  test(`第381轮 ${entry} 全屏照片一步切回本组合辑全部回忆`, async t => {
    const [render] = renderPhotoFilterTemplates()
    const posts = fixture(3).map((row, i) => ({ ...row, images: i === 1 ? [searchReturnPhoto] : [] }))
    const { page, listCalls } = setup(posts)
    t.after(() => page.onUnload())
    const controls = searchReturnControls(render, page)
    await page.onShow()
    controls.tab('collections')
    await tick()
    await openGroupPhotos(controls, entry)
    await tick()
    controls.type('仍在编辑的草稿')
    await controls.tap('onTapAlbumPhoto')
    assert.equal(page.data.albumViewer?.photo.id, '02')
    const before = listCalls.length
    const direct = controls.find(attr => attr.bindtap === 'onShowAllAlbumMemories')
    if (direct) await tapRendered(page, direct)
    else {
      await controls.tap('onCloseAlbumViewer')
      await controls.tap('onTogglePhotos')
    }
    if (direct) await tapRendered(page, direct)
    const scopeKey = entry === 'onTapCollectionTag' ? 'tag' : 'locationKey'
    const expectedScope = entry === 'onTapCollectionTag' ? 'travel' : '30.0000,121.0000'
    const measured = { taps: direct ? 1 : 2, reads: listCalls.slice(before).map(call => [call[scopeKey], call.mediaFilter ?? '']), cards: ids(page) }
    t.diagnostic(JSON.stringify(measured))
    assert.equal(page.data.albumViewer, null)
    assert.equal(controls.state().input, '仍在编辑的草稿')
    assert.ok(controls.find(attr => attr.bindtap === 'onReturnToCollections'))
    assert.deepEqual(measured, { taps: 1, reads: [[expectedScope, '']], cards: ['03', '02', '01'] })
    await controls.tap('onUndoTimelineFilters')
    assert.deepEqual(Array.from(page.data.albumWindow.photos, photo => photo.id), ['02'])
    assert.ok(controls.find(attr => attr.bindtap === 'onTapAlbumPhoto'))
  })
}

test('第381轮 中断的全屏照片手势不翻页，下一次完整手势仍有效', async t => {
  const [render] = renderPhotoFilterTemplates()
  const posts = fixture(2).map(row => ({ ...row, images: [`https://example.test/${row._id}.jpg`] }))
  const { page } = setup(posts)
  t.after(() => page.onUnload())
  const controls = searchReturnControls(render, page)
  await page.onShow()
  controls.tab('collections')
  await tick()
  await openGroupPhotos(controls, 'onTapCollectionTag')
  await tick()
  await controls.tap('onTapAlbumPhoto')
  const viewer = page.data.albumViewer
  assert.ok(viewer)
  const touch = (binding, points) => {
    const control = controls.find(attr => attr[binding])
    if (control) return page[control.attr[binding]]({ ...points, currentTarget: { dataset: { attempt: control.attr['data-attempt'] } } })
  }
  const start = () => touch('catchtouchstart', { touches: [{ clientX: 160, clientY: 50 }] })
  const end = () => touch('catchtouchend', { changedTouches: [{ clientX: 40, clientY: 50 }] })
  start()
  touch('catchtouchcancel', { touches: [] })
  await end()
  t.diagnostic(`取消后的翻页次数 ${Number(page.data.albumViewer?.photo.key !== viewer.photo.key)}`)
  assert.equal(page.data.albumViewer?.photo.key, viewer.photo.key)
  start()
  await end()
  assert.equal(page.data.albumViewer?.index, viewer.index + 1)
})

test('第392轮 月相册的照片浏览一步展开同范围的图文回忆并可续看原文', async t => {
  const [render] = renderPhotoFilterTemplates()
  const posts = [makePost('01', { images: [searchReturnPhoto] }), makePost('02', { images: [] }),
    makePost('03', { momentDate: '2024-09-10', images: [searchReturnPhoto] })]
  let fail = false
  const run = setup(posts, { memberB: { openid: 'partner' },
    beforeSearch: request => fail && !request.mediaFilter ? '合成图文查找失败' : undefined })
  const { page, calls, navOptions } = run
  t.after(() => page.onUnload())
  const controls = searchReturnControls(render, page)
  await page.onShow()
  await showOctoberRecap(page, render, '01')
  await controls.tap('onOpenRecapPhotos')
  controls.type(' 周末 [a] ')
  controls.tap('onSearchConfirm')
  await tick()
  controls.type(' 还没提交的新词 ')
  assert.deepEqual(Array.from(page.data.albumWindow.photos, photo => photo.id), ['01'])
  await controls.tap('onTapAlbumPhoto')
  assert.equal(page.data.albumViewer?.photo.id, '01')

  const before = calls.length
  fail = true
  const direct = controls.find(attr => attr.bindtap === 'onShowAllAlbumMemories')
  if (direct) await tapRendered(page, direct)
  else {
    await controls.tap('onCloseAlbumViewer')
    await controls.tap('onTogglePhotos')
  }
  await tick()
  assert.equal(page.data.albumViewer, null)
  assert.equal(page.data.loadError, '合成图文查找失败')
  fail = false
  await controls.tap('onRetry')
  await tick()
  assert.deepEqual(ids(page), ['02', '01'])

  await tapRendered(page, controls.card('02'))
  assert.equal(navOptions.length, 1)
  const request = navOptions[0]
  const channel = { on() {}, off() {}, emit: (name, ...args) => request.events[name]?.(...args) }
  request.success({ eventChannel: channel })
  page.onHide()
  const detail = await run.openDetail(channel)
  assert.equal(detail.data.item?.id, '02', `${request.url} · ${detail.data.loadError}`)
  detail.onUnload()
  const beforeReturn = calls.length
  await page.onShow()
  assert.equal(calls.length - beforeReturn, 0)
  assert.deepEqual(controls.state(), { input: ' 还没提交的新词 ', photo: false, tag: false, cards: ['02', '01'] })
  const reads = calls.slice(before).map(call => [call.keyword, call.year, call.month, call.mediaFilter ?? ''])
  const returnReads = calls.length - beforeReturn
  await controls.tap('onUndoTimelineFilters')
  assert.deepEqual(controls.state(), { input: ' 还没提交的新词 ', photo: true, tag: false, cards: ['01'] })
  await controls.tap('onTapAlbumPhoto')
  assert.equal(page.data.albumViewer?.photo.id, '01')
  await controls.tap('onCloseAlbumViewer')
  await controls.tap('onReturnToRecapAlbum')
  assert.deepEqual([page.data.viewMode, page.data.recapYear, page.data.recapMonth], ['recap', 2024, 10])
  const measured = { taps: direct ? 1 : 2, reads, returnReads }
  t.diagnostic(JSON.stringify(measured))
  assert.deepEqual(measured, { taps: 1, reads: [['周末 [a]', 2024, 10, ''], ['周末 [a]', 2024, 10, '']], returnReads: 0 })
})

test('第392轮 上一张照片的迟到触摸不吞掉当前照片的完整滑动', async t => {
  const [render] = renderPhotoFilterTemplates()
  const posts = fixture(3).map(row => ({ ...row, images: [`https://example.test/${row._id}.jpg`] }))
  const { page } = setup(posts)
  t.after(() => page.onUnload())
  const controls = searchReturnControls(render, page)
  await page.onShow()
  await showOctoberRecap(page, render, '03')
  await controls.tap('onOpenRecapPhotos')
  await controls.tap('onTapAlbumPhoto')
  const surface = () => controls.find(attr => attr.catchtouchstart)
  const touch = (node, binding, x, idle = false) => {
    const points = [{ clientX: x, clientY: 50 }]
    return page[node.attr[binding]]({ touches: idle ? [] : points, changedTouches: points,
      currentTarget: { dataset: { attempt: node.attr['data-attempt'] } } })
  }
  const old = surface()
  touch(old, 'catchtouchstart', 160)
  await tapRendered(page, controls.find(attr => attr.bindtap === 'onStepAlbumPhoto' && attr['data-step'] === 1))
  const current = surface()
  touch(current, 'catchtouchstart', 160)
  touch(old, 'catchtouchend', 40)
  touch(old, 'catchtouchmove', 100, true)
  touch(old, 'catchtouchstart', 70)
  touch(old, 'catchtouchcancel', 40, true)
  await touch(current, 'catchtouchend', 40)
  const advanced = page.data.albumViewer?.index === 2 ? 1 : 0
  t.diagnostic(`新照片的完整滑动实际翻页 ${advanced} 次`)
  assert.equal(advanced, 1)
})

for (const moved of [false, true]) {
  test(`第172轮 合辑回查找重排时${moved ? '保留用户的新位置' : '回到原卡片'}`, async t => {
    const [render] = renderPhotoFilterTemplates()
    const posts = fixture(41).map(row => ({ ...row, images: [searchReturnPhoto] }))
    const receipt = Promise.withResolvers()
    const { page, calls, cloud, wx, scrolls } = setup(posts, {
      beforeSearch: (_, index) => index === 3 ? receipt.promise : undefined,
    })
    const controls = searchReturnControls(render, page)
    await startReturnSearch(page, controls)
    await page.onReachBottom()
    let offset = 1250
    const anchorId = ids(page)[12]
    const anchorTop = () => ids(page).indexOf(anchorId) * 100 - offset
    page.onPageScroll({ scrollTop: offset })
    page.measureTimeline = async () => ({ scrollTop: offset, cards: ids(page).map((id, index) => ({
      dataset: { id }, top: index * 100 - offset, bottom: (index + 1) * 100 - offset,
    })) })
    wx.pageScrollTo = options => { scrolls.push(options); offset = options.scrollTop }
    assert.equal(anchorTop(), -50)
    controls.tab('collections')
    await tick()
    await openGroupPhotos(controls, 'onTapCollectionTag')
    assert.equal(page.data.mediaFilter, 'image')
    posts.pop()
    cloud.setTimelineVersion(1)
    controls.tap('onReturnToCollectionSearch')
    await tick()
    if (moved) page.onPageScroll({ scrollTop: offset = 210 })
    receipt.resolve()
    await tick()
    await new Promise(resolve => setTimeout(resolve, 0))
    const { input, tag, photo, cards } = controls.state()
    const measured = { anchorTop: anchorTop(), offset, scrolls: scrolls.map(entry => entry.scrollTop),
      reads: calls.length - 2, cards: cards.length, input, tag, photo }
    t.diagnostic(JSON.stringify(measured))
    assert.deepEqual(measured, { anchorTop: moved ? 890 : -50, offset: moved ? 210 : 1150,
      scrolls: moved ? [] : [1150], reads: 1, cards: 40, input: ' 还没提交的新词 ', tag: true, photo: true })
    page.onUnload()
  })
}

for (const timing of ['早于', '晚于', '合辑期间列表失效']) {
  test(`第169轮 合辑简单返回：${timing}，使用原滚动而非合辑滚动`, async t => {
    const [render] = renderPhotoFilterTemplates()
    const receipt = Promise.withResolvers()
    const { page, calls, scrolls, listState } = setup(fixture(3).map(row => ({ ...row, images: [searchReturnPhoto] })), {
      beforeSearch: (_, index) => index === 2 ? receipt.promise : undefined,
    })
    const controls = searchReturnControls(render, page)
    await startReturnSearch(page, controls)
    const previous = controls.state()
    page.onPageScroll({ scrollTop: 720 })
    const invalidated = timing === '合辑期间列表失效'
    const refreshing = invalidated ? undefined : page.onPullDownRefresh()
    await tick()
    controls.tab('collections')
    await tick()
    page.onPageScroll({ scrollTop: 60 })
    if (invalidated) listState.markMomentsListStale()
    if (timing === '早于') {
      receipt.resolve()
      await refreshing
    }
    controls.tab('timeline')
    if (timing !== '早于') receipt.resolve()
    await refreshing
    await tick()
    await new Promise(resolve => setTimeout(resolve, 0))
    const measured = { scope: controls.state(), scrolls: scrolls.map(({ scrollTop }) => scrollTop), reads: calls.length }
    t.diagnostic(JSON.stringify(measured))
    assert.deepEqual(measured, { scope: previous, scrolls: [720], reads: 2 })
    page.onUnload()
  })
}

for (const [entry, late] of [['onTapCollectionTag', true], ['onTapCollectionPlace', false]]) {
  test(`第169轮 ${entry === 'onTapCollectionTag' ? '标签' : '地点'}合辑一键回查找，合辑回执${late ? '晚于' : '早于'}搜索回执`, async t => {
    const [render] = renderPhotoFilterTemplates()
    const posts = fixture(41).map(row => ({ ...row, images: [searchReturnPhoto] }))
    const receipt = Promise.withResolvers()
    let hold = false
    const run = setup(posts, { beforeList: () => hold ? receipt.promise : undefined })
    const { page, calls, listCalls, scrolls, navOptions } = run
    const controls = searchReturnControls(render, page)
    await startReturnSearch(page, controls)
    await page.onReachBottom()
    const previous = controls.state()
    const oldCard = controls.card('10')
    const reads = calls.length
    assert.equal(previous.cards.length, 40)
    page.onPageScroll({ scrollTop: 1320 })
    controls.tab('collections')
    await tick()
    page.onPageScroll({ scrollTop: 85 })
    hold = late
    if (entry === 'onTapCollectionPlace') controls.choosePlaces()
    controls.tap(entry)
    await tick()
    hold = false
    const album = listCalls.at(-1)
    assert.equal(album.keyword, undefined)
    assert.equal(album.mediaFilter, undefined)
    assert.ok(entry === 'onTapCollectionTag' ? album.tag === 'travel' : album.locationKey)
    const returnButton = controls.find(attr => attr.bindtap === 'onReturnToCollectionSearch')
    if (returnButton) tapRendered(page, returnButton)
    await tick()
    receipt.resolve()
    await new Promise(resolve => setTimeout(resolve, 0))
    if (returnButton) tapRendered(page, returnButton) // duplicate event from the unmounted control
    tapRendered(page, oldCard)
    const measured = {
      clicks: Number(Boolean(returnButton)), addedReads: calls.length - reads,
      addedUnscopedReads: listCalls.length - listCalls.indexOf(album) - 1,
      input: controls.state().input, cards: ids(page).length, scrolls: scrolls.map(({ scrollTop }) => scrollTop),
      oldCardOpened: navOptions.length,
    }
    t.diagnostic(JSON.stringify(measured))
    assert.deepEqual(measured, {
      clicks: 1, addedReads: 1, addedUnscopedReads: 0, input: previous.input, cards: 40,
      scrolls: [1320], oldCardOpened: 0,
    })
    assert.deepEqual(controls.state(), previous)
    assert.deepEqual([calls.at(-1).keyword, calls.at(-1).tag, calls.at(-1).mediaFilter, calls.at(-1).limit],
      ['周末 [a]', 'travel', 'image', 40])
    await page.onReachBottom()
    assert.equal(ids(page).at(-1), '01')
    page.onUnload()
  })
}

for (const timing of ['无变更', '补读早于回页', '补读晚于回页', '续页回执晚于回页']) {
  test(`第169轮 详情返搜索：${timing}时保留关键词、筛选及原可见卡片`, async t => {
    const [render] = renderPhotoFilterTemplates()
    const posts = fixture(41).map(row => ({ ...row, images: [searchReturnPhoto] }))
    const pagination = Promise.withResolvers()
    const replacement = Promise.withResolvers()
    const run = setup(posts, {
      beforeSearch: (_, index) => index === 2 ? pagination.promise : index === 3 ? replacement.promise : undefined,
    })
    const { page, calls, cloud, wx, scrolls, navOptions } = run
    const controls = searchReturnControls(render, page)
    await startReturnSearch(page, controls)
    let offset = 1250
    const initial = ids(page)
    const anchorId = initial[12]
    const anchorTop = () => ids(page).indexOf(anchorId) * 100 - offset
    page.onPageScroll({ scrollTop: offset })
    page.measureTimeline = async () => ({ scrollTop: offset, cards: ids(page).map((id, index) => ({
      dataset: { id }, top: index * 100 - offset, bottom: (index + 1) * 100 - offset,
    })) })
    wx.pageScrollTo = options => { scrolls.push(options); offset = options.scrollTop }
    const more = timing !== '无变更' ? page.onReachBottom() : undefined
    await tick()
    assert.equal(anchorTop(), -50)
    tapRendered(page, controls.card(anchorId))
    const [request] = navOptions
    const channel = { on() {}, off() {}, emit: (name, ...args) => request.events[name]?.(...args) }
    request.success({ eventChannel: channel })
    page.onHide()
    const detail = await run.openDetail(channel)
    const scope = { tag: 'travel', mediaFilter: 'image', keyword: '周末 [a]' }
    assert.equal(detail.data.item?.id, anchorId)
    assert.deepEqual(JSON.parse(new URL(request.url, 'https://example.test').searchParams.get('filters')), scope)
    if (more) {
      posts.pop()
      cloud.setTimelineVersion(1)
    }
    if (more && timing !== '续页回执晚于回页') {
      pagination.resolve()
      await tick()
      assert.equal(calls.length, 3)
      if (timing === '补读早于回页') {
        replacement.resolve()
        await more
      }
    }
    detail.onUnload()
    const shown = page.onShow()
    if (timing === '续页回执晚于回页') {
      await shown
      pagination.resolve()
      await tick()
      assert.equal(calls.length, 3)
    }
    replacement.resolve()
    await shown
    await more
    await new Promise(resolve => setTimeout(resolve, 0))
    const { input, tag, photo, cards } = controls.state()
    const measured = { input, tag, photo, cards: cards.length, anchorTop: anchorTop(), reads: calls.length,
      scrolls: scrolls.map(({ scrollTop }) => scrollTop) }
    t.diagnostic(JSON.stringify(measured))
    assert.deepEqual(measured, { input: ' 还没提交的新词 ', tag: true, photo: true,
      cards: more ? 40 : 20, anchorTop: -50, reads: more ? 3 : 1, scrolls: more ? [1150] : [] })
    assert.equal(page.data.resultSearchKeyword, scope.keyword)
    assert.ok(controls.card(anchorId))
    page.onUnload()
  })
}

for (const failReturn of [false, true]) {
  test(`第338轮 搜索旧回忆返回时定位原卡 · ${failReturn ? '失败后重试' : '直接刷新'}`, async t => {
    const [render] = renderPhotoFilterTemplates()
    const posts = fixture(45).map(row => ({ ...row, images: [searchReturnPhoto] }))
    let fail = false
    const run = setup(posts, { beforeSearch: request => fail && request.cursor ? '合成返页续读失败' : undefined })
    const { page, calls, cloud, listState, wx, scrolls, navOptions } = run
    t.after(() => page.onUnload())
    const controls = searchReturnControls(render, page)
    await startReturnSearch(page, controls)
    await page.onReachBottom()
    const anchorId = ids(page)[38]
    let offset = 3850
    const anchorTop = () => ids(page).includes(anchorId) ? ids(page).indexOf(anchorId) * 100 - offset : null
    page.onPageScroll({ scrollTop: offset })
    page.measureTimeline = async () => ({ scrollTop: offset, cards: ids(page).map((id, index) => ({
      dataset: { id }, top: index * 100 - offset, bottom: (index + 1) * 100 - offset,
    })) })
    wx.pageScrollTo = options => { scrolls.push(options); offset = options.scrollTop }
    tapRendered(page, controls.card(anchorId))
    assert.equal(navOptions.length, 1)
    navOptions[0].fail()
    tapRendered(page, controls.card(anchorId))
    const request = navOptions[1]
    const channel = { on() {}, off() {}, emit: (name, ...args) => request.events[name]?.(...args) }
    request.success({ eventChannel: channel })
    page.onHide()
    const detail = await run.openDetail(channel)
    assert.equal(detail.data.item?.id, anchorId)
    assert.equal(detail.data.item?.role, 'B')
    posts.push(...Array.from({ length: 20 }, (_, index) => makePost(`new-${index}`, {
      images: [searchReturnPhoto], hasImage: true, momentDate: '2024-10-13', createdAt: timestamp + 86400000 + index,
    })))
    cloud.setTimelineVersion(1)
    listState.markMomentsListStale()
    const readsBeforeReturn = calls.length
    detail.onUnload()
    fail = failReturn
    await page.onShow()
    if (failReturn) {
      await new Promise(resolve => setTimeout(resolve, 0))
      assert.equal(anchorTop(), -50, '续读失败先保留原搜索结果')
      assert.equal(page.data.loadError, '合成返页续读失败')
      const retry = controls.find(attr => attr.bindtap === 'onRetry')
      fail = false
      scrolls.length = 0
      await tapRendered(page, retry)
      await tapRendered(page, retry)
    }
    const { input, tag, photo } = controls.state()
    const measured = { input, tag, photo, anchorTop: anchorTop(), reads: calls.length - readsBeforeReturn,
      scrolls: scrolls.map(({ scrollTop }) => scrollTop) }
    t.diagnostic(JSON.stringify(measured))
    assert.deepEqual(measured, { input: ' 还没提交的新词 ', tag: true, photo: true,
      anchorTop: -50, reads: failReturn ? 4 : 2, scrolls: [5850] })
    assert.ok(controls.card(anchorId))
    assert.equal(page.data.resultSearchKeyword, '周末 [a]')
    assert.equal(page.data.loadError, '')
  })
}

for (const failReturn of [false, true]) {
  test(`第428轮及第438轮 从伴侣原文末尾返回并比较关键词结果 · ${failReturn ? '失败后重试' : '直接返回'}`, async t => {
    const [render, renderDetail] = renderPhotoFilterTemplates()
    const posts = fixture(8).map(row => ({ ...row, images: [searchReturnPhoto],
      content: `${row.content}\n${'合成双人散步日记正文。\n'.repeat(30)}`,
    }))
    let fail = false
    const run = setup(posts, { beforeSearch: () => fail ? '合成搜索刷新失败' : undefined })
    const { page, cloud, listState, calls, wx, scrolls, navOptions } = run
    t.after(() => page.onUnload())
    const controls = searchReturnControls(render, page)
    await startReturnSearch(page, controls)
    const original = ids(page)
    const opened = original[3]
    const compared = original[1]
    let offset = 150
    const top = id => ids(page).indexOf(id) * 100 - offset
    page.onPageScroll({ scrollTop: offset })
    page.measureTimeline = async () => ({ scrollTop: offset, cards: ids(page).map((id, index) => ({
      dataset: { id }, top: index * 100 - offset, bottom: (index + 1) * 100 - offset,
    })) })
    wx.pageScrollTo = options => { scrolls.push(options); offset = options.scrollTop }

    tapRendered(page, controls.card(opened))
    const request = navOptions[0]
    const channel = { on() {}, off() {}, emit: (name, ...args) => request.events[name]?.(...args) }
    request.success({ eventChannel: channel })
    page.onHide()
    const detail = await run.openDetail(channel)
    assert.equal(detail.data.item?.id, opened)
    assert.equal(detail.data.item?.role, 'B')
    const beforeTop = top(opened)
    assert.equal(beforeTop, 150)
    posts.find(row => row._id === opened).momentDate = '2024-10-11'
    cloud.setTimelineVersion(1)
    listState.markMomentsListStale()
    const readsBeforeReturn = calls.length
    const returnControl = () => findRenderedNode(renderDetail(detail.data), attr =>
      attr.bindtap === 'onReturnToFilteredTimeline' && hasClass(attr, 'comments__return-search'))
    const entry = returnControl()
    let backAttempts = 0
    wx.navigateBack = async ({ delta }) => {
      assert.equal(delta, 1)
      if (++backAttempts === 1 && failReturn) throw new Error('合成详情返回失败')
    }
    if (entry) {
      await tapRendered(detail, entry)
      if (failReturn) {
        assert.match(run.toasts.at(-1), /未能返回搜索结果/)
        assert.equal(detail.data.item.id, opened)
        await tapRendered(detail, returnControl())
      }
    }
    t.diagnostic(JSON.stringify({ footerEntry: Number(Boolean(entry)), backAttempts, extraSearchReads: calls.length - readsBeforeReturn }))
    assert.equal(calls.length, readsBeforeReturn)
    assert.equal(backAttempts, failReturn ? 2 : 1, '原文末尾应可直接返回原关键词结果')
    detail.onUnload()
    fail = failReturn
    await page.onShow()
    if (failReturn) {
      assert.equal(page.data.loadError, '合成搜索刷新失败')
      assert.equal(top(opened), beforeTop)
      fail = false
      await tapRendered(page, controls.find(attr => attr.bindtap === 'onRetry'))
    }
    const { input, tag, photo } = controls.state()
    const measured = { input, tag, photo, beforeTop, afterTop: top(opened), reads: calls.length - readsBeforeReturn,
      scrolls: scrolls.map(({ scrollTop }) => scrollTop) }
    t.diagnostic(JSON.stringify(measured))
    assert.deepEqual(measured, { input: ' 还没提交的新词 ', tag: true, photo: true, beforeTop: 150, afterTop: 150,
      reads: failReturn ? 2 : 1, scrolls: [550] })
    assert.equal(page.data.resultSearchKeyword, '周末 [a]')
    assert.equal(page.data.searchInputFocused, false, '返回到结果时不弹起关键词键盘')
    assert.equal(page.data.loadError, '')
    tapRendered(page, controls.card(compared))
    const comparedRequest = navOptions[1]
    const comparedChannel = { on() {}, off() {}, emit: (name, ...args) => comparedRequest.events[name]?.(...args) }
    comparedRequest.success({ eventChannel: comparedChannel })
    page.onHide()
    const comparedDetail = await run.openDetail(comparedChannel)
    assert.equal(comparedDetail.data.item?.id, compared)
    comparedDetail.onUnload()
  })
}

async function verifyEditedSearchReturn(t, rereadDetail) {
  const [render, renderDetail] = renderPhotoFilterTemplates()
  const posts = fixture(75).map(row => ({ ...row, images: [searchReturnPhoto] }))
  posts.push(makePost('own', { authorRole: 'A', images: [searchReturnPhoto] }))
  let cursorError = ''
  const { page, openDetail, cloud, calls, wx, scrolls, navOptions, toasts } = setup(posts, {
    memberB: { openid: 'partner' }, beforeSearch: request => request.cursor ? cursorError : undefined,
  })
  t.after(() => page.onUnload())
  const controls = searchReturnControls(render, page)
  await startReturnSearch(page, controls)
  await tapRendered(page, controls.find(attr => attr.bindtap === 'onPickTimelineAuthor' && attr['data-author'] === 'partner'))
  await tick()
  await page.onReachBottom()
  const original = ids(page)
  assert.equal(original.length, 40)
  assert.ok(!original.includes('own'))
  const [anchorId, nearbyId] = original.slice(38)
  let scrollTop = 3850
  page.onPageScroll({ scrollTop })
  page.measureTimeline = async () => ({ scrollTop, cards: ids(page).map((id, index) => ({
    dataset: { id }, top: index * 100 - scrollTop, bottom: (index + 1) * 100 - scrollTop,
  })) })
  wx.pageScrollTo = options => { scrolls.push(options); scrollTop = options.scrollTop }
  async function open(id) {
    tapRendered(page, controls.card(id))
    const request = navOptions.at(-1)
    const channel = { on() {}, off() {}, emit: (name, ...args) => request.events[name]?.(...args) }
    request.success({ eventChannel: channel })
    page.onHide()
    return openDetail(channel)
  }
  const detail = await open(anchorId)
  assert.equal(detail.data.item?.id, anchorId)
  assert.equal(detail.data.item?.role, 'B')
  assert.equal(detail.data.nextId, nearbyId)
  posts.find(row => row._id === anchorId).content = '伴侣编辑后的正文'
  cloud.setTimelineVersion(1)
  let backAttempts = 0
  if (rereadDetail) {
    detail.onHide()
    await detail.onShow()
    await tick()
    assert.equal(detail.data.item?.id, anchorId)
    assert.equal(detail.data.item?.content, '伴侣编辑后的正文')
    assert.equal(detail.data.outsideTag, true)
    assert.equal(detail.data.nextId, '')
    const detailControl = handler => findRenderedNode(renderDetail(detail.data), attr => attr.bindtap === handler)
    assert.ok(detailControl('onTapAllMoments'))
    const back = detailControl('onReturnToFilteredTimeline')
    assert.ok(back, '详情应提供返回原搜索结果的按钮')
    wx.navigateBack = async ({ delta }) => {
      assert.equal(delta, 1)
      if (++backAttempts === 1) throw new Error('合成返回失败')
    }
    await tapRendered(detail, back)
    assert.match(toasts.at(-1), /未能返回搜索结果/)
    assert.equal(detail.data.item.id, anchorId)
    await tapRendered(detail, detailControl('onReturnToFilteredTimeline'))
    assert.equal(backAttempts, 2)
  }
  // Without a detail refresh, this is the ordinary system back lifecycle.
  detail.onUnload()
  const begin = calls.length
  cursorError = '合成组合查找续读失败'
  await page.onShow()
  assert.deepEqual(ids(page), original)
  assert.equal(page.data.loadError, cursorError)
  cursorError = ''
  await controls.tap('onRetry')
  const restored = controls.state()
  assert.equal(restored.input, ' 还没提交的新词 ')
  assert.equal(restored.tag, true)
  assert.equal(restored.photo, true)
  assert.equal(page.data.resultSearchKeyword, '周末 [a]')
  assert.equal(page.data.authorFilter, 'partner')
  assert.ok(restored.cards.length >= original.length)
  assert.ok(!restored.cards.includes(anchorId))
  assert.ok(!restored.cards.includes('own'))
  assert.equal(restored.cards.indexOf(nearbyId) * 100 - scrollTop, 50)
  const returned = await open(nearbyId)
  assert.equal(returned.data.item?.id, nearbyId)
  assert.equal(returned.data.outsideTag, false)
  assert.ok(returned.data.nextId)
  returned.onUnload()
  const readsBeforeSecondReturn = calls.length
  await page.onShow()
  assert.equal(ids(page).indexOf(nearbyId) * 100 - scrollTop, 50)
  t.diagnostic(JSON.stringify({ explicitReturn: Number(rereadDetail), backAttempts, initialDepth: original.length,
    restoredDepth: restored.cards.length, nearbyId, nearbyTop: 50, refreshReads: readsBeforeSecondReturn - begin,
    secondReturnReads: calls.length - readsBeforeSecondReturn, scrolls: scrolls.map(entry => entry.scrollTop) }))
  assert.equal(calls.length - readsBeforeSecondReturn, 1)
  assert.equal(calls.at(-1).expectedTimelineVersion, 1)
  assert.equal(calls.at(-1).cursor, null)
}

for (const rereadDetail of [true, false]) {
  test(`第388轮 伴侣原文编辑移出组合查找后继续读 · ${rereadDetail ? '详情确认后返回' : '直接系统返回'}`,
    t => verifyEditedSearchReturn(t, rereadDetail))
}

for (const scenario of [
  { name: '被新卡挤出已读页', added: 20, offset: 3850, scrollTop: 5850, cards: 60 },
  { name: '附近卡仍在已读页', added: 2, offset: 3650, scrollTop: 3880, cards: 47, resize: true },
  { name: '分页及返页补读均经历弱网重试', added: 2, offset: 3650, scrollTop: 3880, cards: 47, resize: true, retry: true },
  { name: '已被对方删除', added: 20, offset: 3850, scrollTop: 5750, cards: 60, deleted: true },
]) {
  test(`第340轮 TA 原卡${scenario.name}后恢复阅读位置`, async t => {
    const [render] = renderPhotoFilterTemplates()
    const posts = [...fixture(45).map(row => ({ ...row, images: [searchReturnPhoto] })),
      makePost('own', { authorRole: 'A', images: [] })]
    let cursorError = ''
    const { page, openDetail, cloud, listState, listCalls, wx, scrolls, navOptions } = setup(posts, {
      memberB: { openid: 'partner' },
      beforeList: request => request.cursor ? cursorError : undefined,
    })
    t.after(() => page.onUnload())
    const authorControl = () => findRenderedNode(render(page.data), attr =>
      attr.bindtap === 'onPickTimelineAuthor' && attr['data-author'] === 'partner')
    await page.onShow()
    await tapRendered(page, authorControl())
    const firstPage = ids(page)
    const readsBeforeAppend = listCalls.length
    if (scenario.retry) cursorError = '合成分页失败'
    await page.onReachBottom()
    if (scenario.retry) {
      assert.deepEqual(ids(page), firstPage)
      assert.equal(page.data.loadMoreError, cursorError)
      await page.onReachBottom()
      assert.equal(listCalls.length - readsBeforeAppend, 1)
      cursorError = ''
      const retry = timelineControl(render, page, 'onRetryMore')
      assert.ok(retry)
      await tapRendered(page, retry)
      const appendRequests = listCalls.slice(readsBeforeAppend)
      assert.equal(appendRequests.length, 2)
      assert.ok(appendRequests[0].cursor)
      assert.deepEqual(appendRequests[1].cursor, appendRequests[0].cursor)
      assert.deepEqual(appendRequests.map(request => request.authorFilter), ['partner', 'partner'])
      assert.equal(page.data.loadMoreError, '')
      assert.deepEqual(ids(page).slice(0, firstPage.length), firstPage)
      assert.deepEqual(scrolls, [])
    }
    const original = ids(page)
    assert.equal(original.length, 40)
    assert.equal(new Set(original).size, 40)
    const anchorId = original[38]
    const fallbackId = original[39]
    const resizedId = original[37]
    let offset = scenario.offset
    const cards = () => {
      let top = -offset
      const visibleIds = ids(page)
      const resized = scenario.resize && visibleIds.includes('new-0')
      return visibleIds.map(id => {
        const bottom = top + (resized && id === resizedId ? 130 : 100)
        const card = { dataset: { id }, top, bottom }
        top = bottom
        return card
      })
    }
    const topOf = id => cards().find(card => card.dataset.id === id)?.top ?? null
    const openedTop = topOf(anchorId)
    const fallbackTop = topOf(fallbackId)
    page.onPageScroll({ scrollTop: offset })
    page.measureTimeline = async () => ({ scrollTop: offset, cards: cards() })
    wx.pageScrollTo = options => { scrolls.push(options); offset = options.scrollTop }
    tapRendered(page, renderedTimelineCard(render(page.data), anchorId))
    const [request] = navOptions
    assert.deepEqual(JSON.parse(new URL(request.url, 'https://app.test').searchParams.get('filters')),
      { authorFilter: 'partner' })
    const channel = { on() {}, off() {}, emit: (name, ...args) => request.events[name]?.(...args) }
    request.success({ eventChannel: channel })
    page.onHide()
    const detail = await openDetail(channel)
    assert.equal(detail.data.item?.id, anchorId)
    if (scenario.deleted) posts.splice(posts.findIndex(post => post._id === anchorId), 1)
    posts.push(...Array.from({ length: scenario.added }, (_, index) => makePost(`new-${index}`, {
      momentDate: '2024-10-13', createdAt: timestamp + 86400000 + index,
    })))
    cloud.setTimelineVersion(1)
    listState.markMomentsListStale()
    const readsBeforeReturn = listCalls.length
    if (scenario.retry) cursorError = '合成返页补读失败'
    detail.onUnload()
    await page.onShow()
    await tick()
    if (scenario.retry) {
      assert.equal(page.data.loadError, cursorError)
      assert.deepEqual(ids(page), original)
      assert.equal(topOf(anchorId), openedTop)
      assert.equal(listCalls.length - readsBeforeReturn, 2)
      assert.deepEqual(scrolls, [])
      cursorError = ''
      const retry = timelineControl(render, page, 'onRetry')
      assert.ok(retry)
      await tapRendered(page, retry)
      await tapRendered(page, retry)
    }

    const returned = ids(page)
    const visibleId = scenario.deleted ? fallbackId : anchorId
    const measured = { anchorId, visibleId, top: topOf(visibleId), cards: returned.length,
      reads: listCalls.length - readsBeforeReturn, scrolls: scrolls.map(({ scrollTop }) => scrollTop) }
    t.diagnostic(JSON.stringify({ ...measured, ...(scenario.retry ? { appendReads: readsBeforeReturn - readsBeforeAppend } : {}) }))
    openTimelineFilters(render, page)
    assert.ok(hasClass(authorControl().attr, 'is-on'))
    assert.ok(!returned.includes('own'))
    assert.equal(page.data.loadError, '')
    assert.equal(returned.includes(anchorId), !scenario.deleted)
    assert.ok(renderedTimelineCard(render(page.data), visibleId))
    assert.deepEqual(measured, { anchorId, visibleId, top: scenario.deleted ? fallbackTop : openedTop,
      cards: scenario.cards, reads: scenario.retry ? 4 : 2, scrolls: [scenario.scrollTop] })
  })
}

for (const scenario of ['displaced', 'deleted photo', 'return retry', 'unchanged']) {
  test(`Round 341 photo grid original return · ${scenario}`, async t => {
    const [render] = renderPhotoFilterTemplates()
    const photoUrl = (id, variant = 'cover') => `https://example.test/${id}-${variant}.jpg`
    const posts = fixture(45).map(row => ({ ...row, hasImage: true,
      images: row._id === '45' ? [photoUrl(row._id)] : [photoUrl(row._id), photoUrl(row._id, 'second')],
    }))
    let cursorError = ''
    const { page, openDetail, cloud, listState, listCalls, wx, scrolls, navOptions } = setup(posts, {
      beforeList: request => request.cursor ? cursorError : undefined,
    })
    t.after(() => page.onUnload())
    const control = (handler, predicate = () => true, binding = 'bindtap') => findRenderedNode(render(page.data),
      attr => attr[binding] === handler && predicate(attr))
    const tile = key => control('onTapAlbumPhoto', attr => attr['data-photo-key'] === key)
    const step = direction => control('onStepAlbumPhoto', attr => attr['data-step'] === direction)
    const photos = () => Array.from(page.feedAlbumPhotos)
    await page.onShow()
    await showOctoberRecap(page, render, '45')
    await tapRendered(page, control('onOpenRecapPhotos'))
    assert.equal(page.data.viewMode, 'timeline')
    assert.equal(page.data.photoAlbumMode, true)
    scrolls.length = 0
    assert.equal(page.data.skip, 20)
    {
      // Render a window large enough to exercise both neighboring photo controls.
      wx.createSelectorQuery = () => assert.fail('album measurement must use the fixture layout')
      wx.getWindowInfo = () => ({ windowHeight: 3000 })
      page.updateAlbumViewportHeight()
      page.measureAlbumGrid = async () => {
        page.albumGridLayout = { top: 0, pitch: 100 }
        page.updateAlbumWindow()
        return page.albumGridLayout
      }
      await page.measureAlbumGrid()
    }
    const boundary = photos().at(-1)
    await tapRendered(page, tile(boundary.key))
    const swipe = () => {
      const start = control('onAlbumTouchStart', undefined, 'catchtouchstart').attr
      const end = control('onAlbumTouchEnd', undefined, 'catchtouchend').attr
      page[start.catchtouchstart]({ currentTarget: { dataset: { attempt: start['data-attempt'] } },
        touches: [{ clientX: 160, clientY: 50 }] })
      return page[end.catchtouchend]({ currentTarget: { dataset: { attempt: end['data-attempt'] } },
        changedTouches: [{ clientX: 40, clientY: 50 }] })
    }
    const beforeBoundary = listCalls.length
    cursorError = 'synthetic photo page failure'
    await swipe()
    assert.equal(page.data.albumViewer?.photo.key, boundary.key)
    assert.equal(page.data.loadMoreError, cursorError)
    cursorError = ''
    await tapRendered(page, step(1))
    assert.equal(page.data.albumViewer?.index, 39)
    assert.equal(page.data.skip, 40)
    assert.deepEqual(listCalls.slice(beforeBoundary).map(({ skip, cursor }) => ({ skip, cursor })),
      Array(2).fill({ skip: 20, cursor: listCalls[beforeBoundary].cursor }))
    await tapRendered(page, control('onCloseAlbumViewer'))

    const target = photos().at(-1)
    const nearby = photos().at(-2)
    assert.equal(nearby.id, target.id)
    await tapRendered(page, tile(nearby.key))
    await swipe()
    assert.equal(page.data.albumViewer?.photo.key, target.key)
    const image = control('onAlbumPhotoError', undefined, 'binderror').attr
    page[image.binderror]({ currentTarget: { dataset: { attempt: image['data-attempt'] } } })
    assert.equal(page.data.albumViewer?.state, 'failed')
    await tapRendered(page, control('onRetryAlbumPhoto'))
    assert.equal(page.data.albumViewer?.url, target.original)

    let offset = 2550
    const layout = () => photos().map(({ id, key }, index) => ({ dataset: { id, photoKey: key },
      top: Math.floor(index / 3) * 100 - offset, bottom: (Math.floor(index / 3) + 1) * 100 - offset }))
    const topOf = key => layout().find(card => card.dataset.photoKey === key)?.top ?? null
    const nearbyTop = topOf(nearby.key)
    const targetTop = topOf(target.key)
    assert.notEqual(nearbyTop, targetTop)
    page.onPageScroll({ scrollTop: offset })
    page.measureTimeline = async () => ({ scrollTop: offset, cards: layout() })
    wx.pageScrollTo = options => {
      scrolls.push(options)
      offset = options.scrollTop
      page.pageScrollTop = offset
    }
    await tapRendered(page, control('onOpenAlbumOriginal'))
    const [request] = navOptions
    const url = new URL(request.url, 'https://app.test')
    assert.equal(url.searchParams.get('id'), target.id)
    assert.deepEqual(JSON.parse(url.searchParams.get('filters')), { mediaFilter: 'image', year: 2024, month: 10 })
    const channel = { on() {}, off() {}, emit: (name, ...args) => request.events[name]?.(...args) }
    request.success({ eventChannel: channel })
    page.onHide()
    const detail = await openDetail(channel)
    assert.equal(detail.data.item?.id, target.id)
    if (scenario === 'deleted photo') posts.find(row => row._id === target.id).images = [nearby.original]
    if (scenario !== 'unchanged') {
      posts.push(...Array.from({ length: 18 }, (_, index) => makePost(`new-${index}`, {
        images: [photoUrl(`new-${index}`)], hasImage: true, momentDate: '2024-10-13', createdAt: timestamp + 86400000 + index,
      })))
      cloud.setTimelineVersion(1)
    }
    if (scenario === 'return retry') listState.markMomentsListStale()
    const beforeReturn = listCalls.length
    if (scenario === 'return retry') cursorError = 'synthetic photo return failure'
    detail.onUnload()
    await page.onShow()
    if (scenario === 'return retry') {
      assert.ok(photos().length > 60)
      assert.equal(page.data.rows.length, 0)
      assert.ok(control('onRetry'))
      assert.equal(page.data.loadError, cursorError)
      assert.equal(page.data.albumViewer?.photo.key, target.key)
      assert.equal(topOf(nearby.key), nearbyTop)
      assert.equal(listCalls.length - beforeReturn, 2)
      cursorError = ''
      const retry = control('onRetry', attr => attr.class?.includes('album-viewer__button'))
      await tapRendered(page, retry)
      await tapRendered(page, retry)
    }
    const returnCalls = listCalls.slice(beforeReturn)
    const unchanged = scenario === 'unchanged'
    const deleted = scenario === 'deleted photo'
    const measured = { reads: returnCalls.map(({ skip }) => skip ?? 0), viewer: page.data.albumViewer?.photo.key ?? null,
      nearbyTop: topOf(nearby.key), targetTop: topOf(target.key), scrolls: scrolls.map(({ scrollTop }) => scrollTop) }
    t.diagnostic(JSON.stringify(measured))
    assert.deepEqual(measured, { reads: unchanged ? [0] : scenario === 'return retry' ? [0, 40, 0, 40] : [0, 40],
      viewer: deleted ? null : target.key, nearbyTop, targetTop: deleted ? null : targetTop, scrolls: unchanged ? [] : [3150] })
    assert.ok(returnCalls.every(request => request.mediaFilter === 'image' && request.photoAlbum === true &&
      request.year === 2024 && request.month === 10))
    assert.equal(page.data.skip, unchanged ? 40 : 60)
    assert.equal(page.data.hasMore, true)
    assert.equal(page.data.loadError, '')
    assert.ok(tile(nearby.key), JSON.stringify({ start: page.data.albumWindow?.start, count: page.data.albumWindow?.photos.length,
      index: photos().findIndex(photo => photo.key === nearby.key), scroll: page.pageScrollTop }))
    assert.equal(Boolean(tile(target.key)), !deleted)
    if (deleted) {
      await tapRendered(page, tile(nearby.key))
      assert.equal(page.data.albumViewer?.photo.key, nearby.key)
    } else {
      assert.equal(page.data.albumViewer?.index, photos().findIndex(photo => photo.key === target.key))
      assert.equal(page.data.albumViewer?.url, target.original)
    }
    await tapRendered(page, step(1))
    assert.notEqual(page.data.albumViewer?.photo.id, target.id)
    await tapRendered(page, control('onCloseAlbumViewer'))
    if (!unchanged) await page.onReachBottom()
    assert.deepEqual(listCalls.slice(listCalls.length - 1).map(({ skip, mediaFilter, photoAlbum }) =>
      ({ skip, mediaFilter, photoAlbum })), [{ skip: unchanged ? 40 : 60, mediaFilter: 'image', photoAlbum: true }])
    assert.equal(page.data.skip, unchanged ? 45 : 63)
    assert.equal(new Set(photos().map(photo => photo.key)).size, photos().length)
  })
}

test('第340轮 从作者筛选读往日原文、重试相邻回忆并返回时间线', async t => {
  const [renderTimeline, renderDetail] = renderPhotoFilterTemplates()
  const rows = ['01', '02', '03', '04'].map(id => makePost(id, { images: [],
    authorRole: id === '02' ? 'A' : 'B' }))
  let failNeighbors = true
  const { page, openDetail, cloudActions, listCalls, navigation } = setup(rows, {
    memberB: { openid: 'partner' },
    failRead(name) {
      if (name === 'moments' && failNeighbors && cloudActions.at(-1) === 'getMomentDetail') {
        throw new Error('合成相邻读取失败')
      }
    },
  })
  t.after(() => page.onUnload())
  const authorFilter = (author = 'partner') => findRenderedNode(renderTimeline(page.data), attr =>
    attr.bindtap === 'onPickTimelineAuthor' && attr['data-author'] === author)
  await page.onShow()
  await tapRendered(page, authorFilter())
  assert.deepEqual(ids(page), ['04', '03', '01'])
  tapRendered(page, renderedTimelineCard(renderTimeline(page.data), '03'))
  assert.deepEqual(JSON.parse(new URL(navigation[0], 'https://app.test').searchParams.get('filters')),
    { authorFilter: 'partner' })
  page.onHide()
  const detail = await openDetail()
  const detailControl = action => findRenderedNode(renderDetail(detail.data), attr => attr.bindtap === action)
  assert.equal(detail.data.item.id, '03')
  const retry = detailControl('onRetryInteractions')
  assert.ok(retry)
  const beforeRetry = cloudActions.length
  const initialScope = JSON.stringify(renderDetail(detail.data)).includes('TA 写的回忆')
  failNeighbors = false
  await tapRendered(detail, retry)
  assert.deepEqual(cloudActions.slice(beforeRetry), ['getMomentNeighbors'], '相邻重试只读邻条')
  await tapRendered(detail, detailControl('onTapNext'))
  assert.equal(detail.data.item.id, '01', '连读跳过自己的记录')
  const nextScope = JSON.stringify(renderDetail(detail.data)).includes('TA 写的回忆')
  const beforeReturn = listCalls.length
  detail.onUnload()
  await page.onShow()
  openTimelineFilters(renderTimeline, page)
  assert.ok(hasClass(authorFilter().attr, 'is-on'))
  assert.deepEqual(ids(page), ['04', '03', '01'])
  const returnListReads = listCalls.length - beforeReturn
  assert.equal(returnListReads, 0)

  await tapRendered(page, authorFilter('me'))
  assert.deepEqual(ids(page), ['02'])
  tapRendered(page, renderedTimelineCard(renderTimeline(page.data), '02'))
  page.onHide()
  const ownDetail = await openDetail()
  const ownScope = JSON.stringify(renderDetail(ownDetail.data)).includes('我写的回忆')
  ownDetail.onUnload()
  await page.onShow()
  openTimelineFilters(renderTimeline, page)

  await tapRendered(page, authorFilter('me'))
  assert.deepEqual(ids(page), ['04', '03', '02', '01'])
  tapRendered(page, renderedTimelineCard(renderTimeline(page.data), '03'))
  const allDetail = await openDetail()
  const allScope = JSON.stringify(renderDetail(allDetail.data)).includes('作者范围')
  allDetail.onUnload()
  t.diagnostic(JSON.stringify({ initialScope, nextScope, ownScope, allScope, returnListReads }))
  assert.deepEqual([initialScope, nextScope, ownScope, allScope], [true, true, true, false])
})

test('P-2 B 首屏并发启动时间轴与那年今日，往日可以先显示', async t => {
  const timeline = Promise.withResolvers()
  const { page, cloudActions } = setup(fixture(), {
    beforeList: () => timeline.promise,
    transport: (action, payload) => action === 'getOnThisDay' ? emptyDayPage(payload) : undefined,
  })
  t.after(() => page.onUnload())
  const shown = page.onShow()
  await tick()
  assert.equal(page.data.feedLoaded, false)
  assert.equal(cloudActions.filter(action => action === 'listMoments').length, 1)
  assert.equal(cloudActions.filter(action => action === 'getOnThisDay').length, 1)
  assert.ok(page.onThisDaySource)
  timeline.resolve()
  await shown
  assert.equal(page.data.feedLoaded, true)
  assert.equal(cloudActions.filter(action => action === 'getOnThisDay').length, 1)
})

test('那年今日失败时等待时间轴首屏，再显示独立重试', async t => {
  const [render] = renderPhotoFilterTemplates()
  const timeline = Promise.withResolvers()
  let historyReads = 0
  const { page } = setup(fixture(), {
    beforeList: () => timeline.promise,
    transport(action, payload) {
      if (action !== 'getOnThisDay') return
      return ++historyReads === 1 ? { ok: false, error: '合成往日失败' } : emptyDayPage(payload)
    },
  })
  t.after(() => page.onUnload())
  const shown = page.onShow()
  await tick()
  assert.equal(page.data.feedLoaded, false)
  assert.equal(page.data.loadError, '')
  assert.equal(page.data.onThisDayError, true)
  assert.equal(timelineControl(render, page, 'onRetryOnThisDay'), undefined)
  assert.equal(historyReads, 1)
  timeline.resolve()
  await shown
  tapRendered(page, timelineControl(render, page, 'onRetryOnThisDay'))
  await tick()
  assert.equal(historyReads, 2)
  assert.equal(page.data.onThisDayError, false)
})

test('已有那年今日请求结算后，下拉补读独立的新快照', async t => {
  const oldHistory = Promise.withResolvers()
  let historyReads = 0
  const { page } = setup(fixture(), {
    transport(action, payload) {
      if (action !== 'getOnThisDay') return
      return ++historyReads === 1 ? oldHistory.promise : emptyDayPage(payload)
    },
  })
  t.after(() => page.onUnload())
  await page.onShow()
  await page.onPullDownRefresh()
  assert.equal(historyReads, 1)
  assert.equal(page.onThisDaySource, null)
  oldHistory.resolve({ ok: false, error: '旧请求失败' })
  await tick()
  assert.equal(historyReads, 2)
  assert.equal(page.data.onThisDayError, false)
  assert.ok(page.onThisDaySource)
})

test('切回过期时间轴或从足迹下拉返回只读取一次列表版本', async t => {
  let now = Date.UTC(2026, 10, 30)
  const { page, listCalls } = setup(fixture(41), { now: () => now })
  t.after(() => page.onUnload())
  await page.onShow()
  await page.onReachBottom()
  const before = ids(page)
  page.switchView('map')
  await tick()
  now += 3 * 60 * 1000
  for (const pull of [false, true]) {
    if (pull) {
      page.switchView('map')
      await page.onPullDownRefresh()
      assert.equal(page.timelineDirty, 'revalidate')
    }
    const start = listCalls.length
    page.switchView('timeline')
    await tick()
    assert.deepEqual(listCalls.slice(start).map(request => request.expectedTimelineVersion), [0])
    assert.deepEqual(ids(page), before)
    assert.equal(page.timelineDirty, 'none')
  }
})

test('P-2 B 足迹、合辑和回顾首开不预读时间轴', async t => {
  for (const viewMode of ['map', 'collections', 'recap']) {
    const { page, listCalls } = setup(fixture())
    t.after(() => page.onUnload())
    page.setData({ viewMode })
    await page.onShow()
    assert.equal(listCalls.filter(request => !request.recapPreview).length, 0, viewMode)
    assert.equal(page.timelineDirty, 'full')
    page.switchView('timeline')
    await tick()
    assert.equal(listCalls.filter(request => !request.recapPreview).length, 1, viewMode)
    assert.equal(page.timelineDirty, 'none')
  }
})

test('第250轮、第306轮 长时间线可在分页中途和读完后一键回到筛选', async t => {
  const [render] = renderPhotoFilterTemplates()
  const { page, listCalls, scrolls } = setup(fixture(41), { now: () => Date.UTC(2026, 10, 30) })
  t.after(() => page.onUnload())
  const backToFilters = () => findRenderedNode(render(page.data), attr => attr.bindtap === 'onReturnToTimelineFilters')
  await page.onShow()
  await tick()
  assert.equal(ids(page).length, 20)
  assert.equal(backToFilters(), undefined)
  await page.onReachBottom()
  const partiallyLoaded = ids(page)
  assert.equal(partiallyLoaded.length, 40)
  assert.equal(page.data.hasMore, true)
  const partialReads = listCalls.length
  const partialScrolls = scrolls.length
  const partialControl = backToFilters()
  assert.ok(partialControl, '还可继续加载时也应能回到筛选')
  tapRendered(page, partialControl)
  assert.deepEqual(structuredClone(scrolls.slice(partialScrolls)), [{ selector: '#timeline-filter-start', duration: 0, offsetTop: -64 }])
  assert.deepEqual(ids(page), partiallyLoaded)
  assert.equal(listCalls.length, partialReads)
  await page.onReachBottom()
  assert.equal(page.data.hasMore, false)
  const loaded = ids(page)
  assert.equal(loaded.length, 41)
  page.onPageScroll({ scrollTop: 4200 })
  const before = listCalls.length
  const control = backToFilters()
  t.diagnostic(`第 2 页保留 ${partiallyLoaded.length} 条，第 3 页共 ${loaded.length} 条；两处均可一键回筛选`)
  assert.ok(control)
  assert.equal(control.tag, 'wx-button')
  const scrollBefore = scrolls.length
  tapRendered(page, control)
  const search = findRenderedNode(render(page.data), attr => hasClass(attr, 'search-bar'))
  assert.ok(search.attr.id)
  assert.deepEqual(structuredClone(scrolls.slice(scrollBefore)), [{ selector: `#${search.attr.id}`, duration: 0, offsetTop: -64 }])
  assert.deepEqual(ids(page), loaded)
  assert.equal(listCalls.length, before)
  page.onHide()
  tapRendered(page, control)
  assert.equal(scrolls.length, scrollBefore + 1)
})

test('第260轮 长时间线末尾可直接回到已加载的月份', async t => {
  const [render] = renderPhotoFilterTemplates()
  const posts = fixture(41).map((post, index) => ({ ...post, momentDate: `2026-${String(10 - Math.floor(index / 14)).padStart(2, '0')}-15` }))
  const { page, listCalls, scrolls } = setup(posts, { now: () => Date.UTC(2026, 10, 30) })
  t.after(() => page.onUnload())
  const controls = () => [8, 9, 10].map(month => findRenderedNode(render(page.data), attr =>
    attr.bindtap === 'onJumpToTimelineMonth' && attr.ariaLabel === `跳到 2026 · ${month} 月`))
  await page.onShow()
  await tick()
  assert.ok(controls().every(node => node === undefined))
  await page.onReachBottom()
  const partiallyLoaded = ids(page)
  assert.equal(partiallyLoaded.length, 40)
  assert.equal(page.data.hasMore, true)
  const partialReads = listCalls.length
  const partialScrolls = scrolls.length
  const partialShortcuts = controls()
  assert.ok(partialShortcuts.every(Boolean))
  tapRendered(page, partialShortcuts[1])
  assert.deepEqual(structuredClone(scrolls.slice(partialScrolls)), [
    { selector: `#timeline-month-${partialShortcuts[1].attr['data-month-row']}`, duration: 0, offsetTop: -64 },
  ])
  assert.deepEqual(ids(page), partiallyLoaded)
  assert.equal(listCalls.length, partialReads)
  await page.onReachBottom()
  assert.equal(listCalls.length, partialReads + 1)
  const loaded = ids(page)
  assert.equal(loaded.length, 41)
  page.onPageScroll({ scrollTop: 4500 })
  const reads = listCalls.length
  const before = scrolls.length
  const shortcuts = controls()
  t.diagnostic(`跨三个月 41 条，末尾可直接跳到月份 ${shortcuts.filter(Boolean).length}/3`)
  assert.ok(shortcuts.every(Boolean))
  const september = shortcuts[1]
  tapRendered(page, september)
  const label = findRenderedNode(render(page.data), attr => attr.id === `timeline-month-${september.attr['data-month-row']}`)
  assert.ok(label)
  assert.match(JSON.stringify(label), /2026 · 9 月/)
  assert.deepEqual(structuredClone(scrolls.slice(before)), [{ selector: `#${label.attr.id}`, duration: 0, offsetTop: -64 }])
  assert.deepEqual(ids(page), loaded)
  assert.equal(listCalls.length, reads)
  page.onHide()
  tapRendered(page, september)
  assert.equal(scrolls.length, before + 1)
})

test('照片册返页跳过布局和互动，普通时间线只更新变化', async t => {
  const rows = fixture(500).map(row => ({ ...row, momentQueryVersion: 1, hasImage: true,
    images: Array.from({ length: 3 }, (_, index) => `https://example.invalid/${row._id}-${index}.jpg`),
  }))
  const comments = []
  const { page, wx, cloudActions, listCalls } = setup(rows, { comments })
  t.after(() => page.onUnload())
  const patches = []
  let layouts = 0
  const setData = page.setData
  page.setData = function (patch, callback) {
    if (Object.keys(patch).some(key => /^rows\[\d+\]\./.test(key))) patches.push(patch)
    setData.call(this, patch, callback)
  }
  wx.getWindowInfo = () => ({ windowHeight: 800 })
  page.measureTimeline = async () => {
    layouts++
    const count = page.data.photoAlbumMode ? 7 : 5
    return { scrollTop: 0, cards: page.rawMoments.slice(0, count).map(({ id }, i) => ({
      dataset: { id }, top: i * 100, bottom: (i + 1) * 100,
    })) }
  }
  page.setData({ mediaFilter: 'image', photoAlbumMode: true })
  await page.onShow()
  while (page.data.hasMore) await page.onReachBottom()
  assert.equal(page.data.feedAlbumCount, 1500)
  const revisit = async () => {
    page.onHide()
    page.lastRefreshedAt = 0
    patches.length = 0
    layouts = 0
    const actions = cloudActions.length
    await page.onShow()
    await tick()
    return [layouts, cloudActions.slice(actions).filter(action => action === 'getMomentInteractions').length,
      patches.length, patches.reduce((bytes, patch) => bytes + Buffer.byteLength(JSON.stringify(patch)), 0)]
  }
  const album = await revisit()
  assert.deepEqual(album, [0, 0, 0, 0])
  assert.ok(listCalls.every(call => call.photoAlbum && !call.timelineListProjection))
  page.setData({ mediaFilter: '', photoAlbumMode: false })
  await page.refresh()
  assert.equal(listCalls.at(-1).timelineListProjection, true)
  const unchanged = await revisit()
  assert.deepEqual(unchanged, [1, 1, 0, 0])
  const changedId = page.rawMoments[0].id
  comments.push({ _id: 'newly-written', coupleId: 'space', momentId: changedId, createdAt: 1 })
  const changed = await revisit()
  assert.deepEqual(changed.slice(0, 3), [1, 1, 1])
  assert.equal(page.data.rows.find(row => row.key === changedId).scene.commentCount, 1)
  t.diagnostic(`布局/互动请求/patch/字节，相册 1500 格 ${album.join('/')}; 普通 5 卡同值 ${unchanged.join('/')}; 一条评论改变 ${changed.join('/')}`)
})

test('普通时间线云列表三页精简且保留媒体回退、内容和游标', async t => {
  const records = fixture(45).map((row, index) => {
    const images = Array.from({ length: 6 }, (_, i) => `cloud://fixture/medium/original-${row._id}-${i}.jpg`)
    return { ...row, authorOpenid: 'owner', content: `原文保留 ${row._id}\n${'周末回忆 '.repeat(22)}`,
      systemKind: index === 0 ? 'checkin' : null, meta: { date: row.momentDate },
      locationKey: '-31.2813,121.1234', momentQueryVersion: 1, hasImage: true, hasLive: false,
      updatedAt: row.createdAt + 1, mediaItems: 6, mediaBytes: 630000,
      images, imagePreviews: images.map((image, i) => ({ image, fileID: `cloud://fixture/medium/preview-${row._id}-${i}.jpg` })),
    }
  })
  const comments = [{ _id: 'one-comment', coupleId: 'space', momentId: '45', createdAt: 1 }]
  const likes = [{ _id: 'one-like', coupleId: 'space', momentId: '45', liked: true, openid: 'owner' }]
  const run = async projected => {
    const signed = []
    const cloud = loadCloud(structuredClone(records), comments, { likes, momentQueryVersion: 1,
      sign: async ({ fileList }) => {
        signed.push(fileList.length)
        return { fileList: fileList.map(fileID => ({ fileID, status: 0,
          tempFileURL: fileID.endsWith('preview-45-5.jpg') ? '' : `https://fixture.invalid/${fileID.slice(16)}?sig=synthetic`,
        })) }
      },
    })
    const pages = []
    let cursor = null
    do {
      const payload = { cursor, limit: 20, ...(projected ? { timelineListProjection: true } : {}),
        ...(cursor ? { includeTotal: false } : {}) }
      const response = await cloud.invoke('listMoments', payload)
      assert.equal(response.ok, true, response.error)
      pages.push(structuredClone(response))
      cursor = response.data.nextCursor
    } while (cursor)
    const query = cloud.queries.filter(({ name, type }) => name === 'moments' && type === 'get')
    const dbBytes = query.reduce((bytes, { bytes: size }) => bytes + size, 0)
    const responseBytes = pages.reduce((bytes, page) => bytes + Buffer.byteLength(JSON.stringify(page)), 0)
    const metric = { responseBytes, dbBytes, reads: query.length, signingBatches: signed.length, signed: signed.reduce((a, b) => a + b, 0) }
    if (projected) {
      assert.ok(query.every(({ fields }) => fields.kind && fields.systemKind && fields.imagePreviews))
      const album = await cloud.call('listMoments', { cursor: null, mediaFilter: 'image', photoAlbum: true, timelineListProjection: true })
      assert.equal(album.items[0].imagePreviews.length, 6)
      const detail = await cloud.call('getMoment', { momentId: '45' })
      assert.equal(detail.imagePreviews.length, 6)
      assert.equal(detail.content, records.at(-1).content)
      assert.equal(detail.authorOpenid, 'owner')
    }
    return { pages, metric }
  }
  const before = await run(false)
  const after = await run(true)
  const visibleFields = page => ({ ...page.data, items: page.data.items.map(item => Object.fromEntries(
    ['id', 'kind', 'systemKind', 'meta', 'momentDate', 'createdAt', 'content', 'images', 'previewImages', 'previewOriginals',
      'coverUrl', 'likedByMe', 'likeCount', 'commentCount', 'tag', 'location', 'authorRole'].map(key => [key, item[key]]))) })
  assert.deepEqual(after.pages.map(visibleFields), before.pages.map(visibleFields))
  assert.deepEqual(after.pages.map(page => page.data.items.length), [20, 20, 5])
  assert.equal(after.pages.at(-1).data.items.at(-1).systemKind, 'checkin')
  assert.equal(after.pages[0].data.items[0].previewImages.at(-1), records.at(-1).images.at(-1))
  assert.equal(after.pages[0].data.items[0].likedByMe, true)
  assert.equal(after.pages[0].data.items[0].commentCount, 1)
  for (const metric of [before.metric, after.metric]) {
    assert.equal(metric.reads, 3)
    assert.equal(metric.signed, 270)
    assert.equal(metric.signingBatches, 7)
  }
  assert.ok(after.metric.responseBytes < before.metric.responseBytes)
  assert.ok(after.metric.dbBytes < before.metric.dbBytes)
  t.diagnostic(`20/20/5 条同源对照 ${JSON.stringify(before.metric)} → ${JSON.stringify(after.metric)}`)
})

test('黑胶首个播放回执跨上拉分页仍有效，旧点击及被替换的语音失效', async t => {
  const posts = fixture(21)
  posts.at(-1).voices = [{ fileID: 'https://example.test/voice.aac', duration: 5 }]
  const { page, wx } = setup(posts)
  t.after(() => page.onUnload())
  const players = []
  wx.createInnerAudioContext = () => {
    const audio = { play() {}, stop() {}, destroy() { this.destroyed = true },
      onPlay(fn) { this.playing = fn }, onStop() {}, onPause() {}, onEnded() {}, onError() {} }
    players.push(audio)
    return audio
  }
  await page.onShow()
  const play = revision => page.onPlayVinyl({ currentTarget: { dataset: { id: '21', revision } } })
  const revision = page.data.feedActionRevision
  await play(revision)
  assert.equal(page.data.vinylLoadingId, '21')
  await page.onReachBottom()
  assert.equal(page.data.skip, 21)
  assert.ok(page.data.feedActionRevision > revision)
  await play(revision)
  players[0].playing()
  assert.equal(page.data.vinylPlayingId, '21')
  const current = page.rawMoments.find(item => item.id === '21')
  current.voices = [{ fileID: 'https://example.test/replacement.aac', duration: 3 }]
  players[0].playing()
  assert.equal(players[0].destroyed, true)
  assert.equal(page.data.vinylPlayingId, '')
  await play(page.data.feedActionRevision)
  current.capsuleLocked = true
  players[1].playing()
  assert.equal(players[1].destroyed, true)
  current.capsuleLocked = false
  await play(page.data.feedActionRevision)
  players[2].playing()
  await page.onTogglePhotos()
  assert.equal(players[2].destroyed, true)
})

test('相册 500 条分页仅向视图发送窗口和计数', async () => {
  const rows = Array.from({ length: 500 }, (_, i) => makePost(String(i).padStart(3, '0'), {
    momentQueryVersion: 1, hasImage: true,
    images: Array.from({ length: 3 }, (_, j) => `cloud://fixture/album-${i}-${j}.jpg`),
  }))
  const { page, listCalls, wx } = setup(rows)
  // Enable the real windowing path with a stable synthetic layout.
  wx.createSelectorQuery = () => assert.fail('album measurement must use the fixture layout')
  page.measureAlbumGrid = async () => {
    if (page.data.feedAlbumCount <= 60) return null
    page.albumGridLayout = { top: 0, pitch: 100 }
    page.updateAlbumWindow()
    return page.albumGridLayout
  }
  page.setData({ mediaFilter: 'image', photoAlbumMode: true })
  await page.onShow()
  assert.equal(page.data.feedAlbumCount, 60)
  assert.equal(page.data.albumWindow.photos.length, 60)
  assert.ok(!Object.hasOwn(page.data, 'feedAlbumPhotos'))
  const firstKey = page.data.albumWindow.photos[0].key
  const setData = page.setData
  let bytes = 0
  let allBytes = 0
  let rowEntries = 0
  let sent = 0
  page.setData = function (patch, callback) {
    allBytes += Buffer.byteLength(JSON.stringify(patch))
    rowEntries += Object.keys(patch).filter(key => key.startsWith('rows[')).length
    assert.ok(!patch.rows?.length, 'windowed appends never send a complete timeline')
    assert.ok(!Object.keys(patch).some(key => key.startsWith('feedAlbumPhotos')))
    if (patch.albumWindow) {
      bytes += Buffer.byteLength(JSON.stringify(patch.albumWindow.photos))
      sent += patch.albumWindow.photos.length
      assert.ok(patch.albumWindow.photos.length <= 90)
    }
    setData.call(this, patch, callback)
  }
  const start = listCalls.length
  for (let i = 0; i < 24; i++) {
    await page.onReachBottom()
    const { start, photos, bottom } = page.data.albumWindow
    assert.equal(photos[0].key, firstKey)
    assert.equal(page.data.feedAlbumCount, 60 * (i + 2))
    assert.equal(bottom, (page.data.feedAlbumCount - start - photos.length) / 3 * 100)
  }
  assert.equal(listCalls.length - start, 24)
  assert.ok(sent <= 90)
  assert.equal(page.albumIndex.size, 1500)
  wx.cloud.getTempFileURL = async ({ fileList }) => ({ fileList: fileList.map(fileID => ({
    fileID, status: 0, tempFileURL: fileID.replace('cloud://', 'https://'),
  })) })
  page.setData = setData
  await page.showAlbumPhoto(4)
  const viewer = page.data.albumViewer
  assert.equal(viewer.photo.original, page.feedAlbumPhotos[4].original)
  assert.equal(viewer.canSkipPrevious, true)
  assert.equal(viewer.canSkipNext, true)
  await page.stepAlbumPhoto(1, true)
  assert.equal(page.data.albumViewer.index, 6)
  assert.equal(page.data.albumViewer.canSkipPrevious, false)
  page.onAlbumPhotoLoad({ currentTarget: { dataset: { attempt: viewer.attempt } } })
  assert.equal(page.data.albumViewer.state, 'loading')
  await page.stepAlbumPhoto(-1, true)
  assert.equal(page.data.albumViewer.index, 5)
  assert.equal(page.data.albumViewer.showLoading, false)
  await new Promise(resolve => setTimeout(resolve, 270))
  assert.equal(page.data.albumViewer.showLoading, true)
  const loaded = () => page.onAlbumPhotoLoad({ currentTarget: { dataset: { attempt: page.data.albumViewer.attempt } } })
  loaded()
  assert.equal(page.data.albumViewer.state, 'ready')
  assert.equal(page.data.albumViewer.showLoading, false)
  await page.showAlbumPhoto(6)
  loaded()
  assert.equal(page.albumLoadingTimer, undefined)
  assert.equal(page.data.albumViewer.showLoading, false)
  page.closeAlbumViewer()
  assert.equal(page.albumLoadingTimer, undefined)
  page.feedAlbumPhotos.forEach((photo, index) => assert.equal(page.albumIndex.get(photo.key), index))
  assert.equal(page.data.feedAlbumCount, 1500)
  assert.deepEqual(Array.from(page.feedAlbumPhotos, photo => photo.id),
    rows.slice().reverse().flatMap(row => Array(3).fill(row._id)))
  assert.ok(bytes < 493_204, `${bytes} bytes`)
  assert.ok(page.data.albumWindow)
  assert.equal(page.data.rows.length, 0)
  assert.equal(rowEntries, 0)
  assert.equal(page.data.timelineMonths.length, 0)
  console.log(`  窗口照片 ${bytes} 字节，完整 patch ${allBytes} 字节，24 页新增 1440 张，下发 ${sent} 张，0 条时间轴行`)
  await page.onTogglePhotos()
  assert.equal(page.data.albumWindow, null)
  assert.equal(page.albumIndex.size, 0)
  assert.equal(page.feedAlbumPhotos.length, 0)
  assert.equal(ids(page).length, 20)
  assert.equal(page.data.timelineMonths.length, 1)
  page.onUnload()
})

test('本轮五项 统一筛选地点按需读取并复用版本缓存', async () => {
  const rows = fixture(500)
  const { page, cloud, cloudActions } = setup(rows)
  cloud.setTimelineVersion(7)
  await page.onShow()
  page.setData({ timelineFiltersOpen: false })
  const event = () => ({ currentTarget: { dataset: { actionRevision: page.data.feedActionRevision } } })
  const filter = () => page.onToggleTimelineFilters(event())
  const places = () => page.onToggleTimelinePlaces(event())
  const reads = () => cloudActions.filter(action => action === 'listMomentCollections').length
  const scans = () => cloud.queries.filter(query => query.name === 'moments' && query.fields?.['location.name'])
  filter()
  assert.equal(reads(), 0)
  await places()
  assert.equal(reads(), 1)
  assert.equal(scans().length, 6)
  assert.equal(scans().flatMap(query => query.ids).length, 500)
  assert.equal(page.data.timelinePlaceChoices[0].count, 500)
  filter()
  filter()
  await places()
  assert.equal(reads(), 1)
  assert.equal(scans().length, 6)
  rows.pop()
  cloud.setTimelineVersion(8)
  await page.refresh(true)
  filter()
  filter()
  await places()
  assert.equal(reads(), 2)
  assert.equal(page.data.timelinePlaceChoices[0].count, 499)
  assert.equal(scans().slice(6).flatMap(query => query.ids).length, 499)
  await page.onPullDownRefresh()
  assert.equal(reads(), 3, '显式刷新仍读取已展开地点')
  console.log('  普通展开 0 请求；初次地点 1 请求/6 批/500 条；同版本重开 0 请求/0 条；更新后 499 条')
  page.onUnload()
})

test('第166轮 500 条时间线中 24 次触底复用已加载 ID', async t => {
  const [render] = renderPhotoFilterTemplates()
  const posts = Array.from({ length: 500 }, (_, index) => makePost(String(index + 1).padStart(3, '0'), {
    momentDate: new Date(Date.UTC(2024, 0, 1 + Math.floor(index / 4))).toISOString().slice(0, 10),
    content: '一段回忆，散步回家。'.repeat(index % 5 + 3),
    tag: index % 2 ? 'travel' : 'daily',
    images: index % 3 ? ['https://example.test/photo.jpg'] : [],
  }))
  const run = setup(posts, { now: () => Date.UTC(2026, 10, 30) })
  const { page, timeline, listCalls } = run
  page.setData({ timelineFiltersOpen: false })
  await page.onShow()
  await tick()
  assert.equal(ids(page).length, 20)
  const readStart = listCalls.length
  const patchHash = createHash('sha256')
  const metrics = { dedupeIds: 0, trimIds: 0, calls: 0, bytes: 0, queries: 0, converted: 0 }
  let watched = 0, trimming = false
  const watchLoadedIds = () => {
    for (; watched < page.rawMoments.length; watched++) {
      const item = page.rawMoments[watched]
      const id = item.id
      Object.defineProperty(item, 'id', { get() {
        metrics[trimming ? 'trimIds' : 'dedupeIds']++
        return id
      } })
    }
  }
  watchLoadedIds()
  const trim = page.trimTimelineLikes
  page.trimTimelineLikes = function () {
    // The newly appended items have already been converted by the time pruning runs.
    watchLoadedIds()
    trimming = true
    try { trim.call(this) } finally { trimming = false }
  }
  const buildTimelineRows = timeline.buildTimelineRows
  timeline.buildTimelineRows = (...args) => {
    const rows = buildTimelineRows(...args)
    metrics.converted += rows.filter(row => row.type === 'moment').length
    return rows
  }
  const serializeWithoutEditorial = value => JSON.stringify(value,
    (key, entry) => ['editorialFeatured', 'recapIssueLabel', 'timelineMonths'].includes(key) ? undefined : entry)
  let editorialBytes = 0
  const setData = page.setData
  page.setData = function (patch, callback) {
    const serialized = serializeWithoutEditorial(patch)
    const bytes = Buffer.byteLength(serialized, 'utf8')
    const { timelineMonths, ...withoutMonths } = patch
    editorialBytes += Buffer.byteLength(JSON.stringify(withoutMonths), 'utf8') - bytes
    metrics.calls++
    metrics.bytes += bytes
    patchHash.update(serialized).update('\n')
    setData.call(this, patch, callback)
  }
  const initialRecentSearchRevision = page.data.recentSearchRevision
  const initialSearchControlRevision = page.data.searchControlRevision
  const initialEmbeddedMapResetToken = page.data.embeddedMapResetToken
  for (let touch = 1; touch <= 24; touch++) {
    page.onPageScroll({ scrollTop: touch * 1500 })
    await page.onReachBottom()
  }
  metrics.queries = listCalls.length - readStart
  const rendered = render(page.data)
  const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')
  const { pendingSearchKeyword, resultSearchKeyword, searchResultCount, recapCurrentMonthKey, collectionSearchReturnRevision,
    emptyPlaceChoices, placeSearchOriginal, collectionFeature, collectionCoverVersion, hasCollectionsSnapshot, collectionSection, collectionPlaceQuery, collectionPlaceMatches,
    collectionTagQuery, collectionTagMatches, collectionTagQueryRevision, collectionComposeTag,
    recapSameDayRetryWithPreview, recapSameDayNeedsStats, recapMonthOccupancy, recapKnownMonth, recapPreviewPhotoCount, recapHasVoice,
    recapHasVideo, recapHasLive, searchInputFocused, searchControlRevision,
    recapAlbumPhotos, photoAlbumMode, feedAlbumCount, albumWindow, albumViewer, albumDayPanel, recapDayPanel,
    recapDiaryDays, recapTurn, recapDetailsExpanded, recapPostcardOpen, recapPostcard, recapMediaLookupExpanded, recapDayToggleRevision, albumDayFilters, dateDay, authorFilter, authorFilterLabels, mediaFilterLabels, tagBrowseSource,
    recapEarliestConfirmedYear, recapSavedMomentId, timelineDayEnd, timelineCurrentYear, timelineCurrentMonth, hasRecentSearches, recentSearchRevision, recentSearchChoices,
    timelineFiltersOpen, timelinePlacesOpen, timelinePlaceQuery, timelinePlaceState, timelinePlaceChoices,
    timelinePlaceHasMore, timelinePlaceRevision, footprintReturn, awaitingSearch, startDate,
    authorNames, authorAvatars, failedAuthorAvatars, partnerRole, viewTabsHeight,
    collectionReelFeature, recapHasReel, memoryReel, reelLoading, reelPostcard, vinylPlayingId,
    yearImprintState, yearImprintAttempt, yearImprintRefreshToken, yearImprintInvalidateToken, yearImprintCheckToken,
    embeddedMapState, embeddedMapActivated, embeddedMapAttempt, embeddedMapRefreshToken, embeddedMapInvalidateToken,
    embeddedMapCheckToken, embeddedMapResetToken, embeddedMapHideToken, embeddedMapRestorePlaceId, embeddedMapRestoreToken,
    recapTimelineVersion, albumReturnedKey, reelHasMore, reelLoadMoreFailed, reelRestart, reelVolumeLabel,
    collectionPlaceHasMore,
    capsuleOnly, mood, timelineMoodOptions, ...timelineData } = page.data
  assert.equal(capsuleOnly, false)
  assert.equal(mood, '')
  assert.equal(timelineMoodOptions.length, 8)
  assert.equal(embeddedMapResetToken, initialEmbeddedMapResetToken, '普通时间线分页不额外重置内嵌足迹')
  assert.deepEqual([collectionReelFeature, recapHasReel, memoryReel, reelLoading, reelPostcard, vinylPlayingId,
    yearImprintState, yearImprintAttempt, yearImprintRefreshToken, yearImprintInvalidateToken, yearImprintCheckToken,
    embeddedMapState, embeddedMapActivated, embeddedMapAttempt, embeddedMapRefreshToken, embeddedMapInvalidateToken,
    embeddedMapCheckToken, embeddedMapHideToken, embeddedMapRestorePlaceId, embeddedMapRestoreToken,
    recapTimelineVersion, albumReturnedKey, reelHasMore, reelLoadMoreFailed, reelRestart, reelVolumeLabel,
    collectionPlaceHasMore],
  [null, false, null, false, false, '', 'idle', 0, 0, 0, 0, 'idle', false, 0, 0, 0, 0, 0, '', 0, -1, '', false, false, false, '', false],
  '普通时间线分页不准备放映、播放语音、加载年度印记或加载内嵌足迹')
  assert.equal(viewTabsHeight, 44, '没有胶囊尺寸时沿用默认导航高度')
  assert.deepEqual(structuredClone({ authorNames, authorAvatars, failedAuthorAvatars, partnerRole }), {
    authorNames: { A: '我', B: 'TA' }, authorAvatars: { A: '', B: '' },
    failedAuthorAvatars: { A: '', B: '' }, partnerRole: 'B',
  }, '普通分页保留作者的本地展示资料')
  assert.equal(startDate, run.session.couple.startDate, '落款沿用当前会话的开始日期')
  const signature = findRenderedNode(rendered, attr => hasClass(attr, 'timeline-signature'))
  assert.equal(signature?.children.join(''), `— 故事从 ${startDate} 开始，未完待续 —`)
  assert.deepEqual(structuredClone({ timelineFiltersOpen, timelinePlacesOpen, timelinePlaceQuery, timelinePlaceState,
    timelinePlaceChoices, timelinePlaceHasMore, timelinePlaceRevision, footprintReturn }), {
    timelineFiltersOpen: false, timelinePlacesOpen: false, timelinePlaceQuery: '', timelinePlaceState: 'idle',
    timelinePlaceChoices: [], timelinePlaceHasMore: false, timelinePlaceRevision: 0, footprintReturn: null,
  }, '普通时间线分页不打开筛选与地点选择，也不创建足迹回程')
  assert.equal(awaitingSearch, false, '普通时间线分页不会进入等待查找状态')
  assert.equal(recapSavedMomentId, '', '普通时间线分页不持有跨月发布回执')
  assert.deepEqual([Array.from(recapDiaryDays), recapDetailsExpanded], [[], false], '普通时间线分页不生成月日记或展开本月详情')
  assert.equal(recapPostcardOpen, false, '普通时间线分页不打开月刊卡')
  assert.deepEqual(structuredClone(recapPostcard), {
    monthLabel: '', summaryLine: '', metaLine: '', imageUrl: '', caption: '', dateLabel: '',
  }, '普通时间线分页不生成月刊卡内容')
  assert.equal(recapDayToggleRevision, 0, '普通时间线分页不改变月回顾日期按钮的版本')
  assert.equal(recapTurn, '', '时间线分页不触发翻月动画')
  assert.deepEqual(Array.from(albumDayFilters), ['全部', '照片', '实况照片', '视频', '语音'],
    '普通时间线分页保留全屏当天回忆的固定媒体选项')
  assert.equal(hasRecentSearches, false, '普通时间线分页不会生成会话查找历史')
  assert.equal(recentSearchRevision, initialRecentSearchRevision, '普通时间线分页不改变查找会话版本')
  assert.deepEqual(Array.from(recentSearchChoices ?? []), [], '普通时间线分页不产生查找历史选项')
  assert.equal(timelineDayEnd, '2026-11-30', '普通时间线分页保留本地业务日作为日期上限')
  assert.equal(recapEarliestConfirmedYear, 0, '普通时间线分页不查询月回顾的历史年份')
  assert.equal(tagBrowseSource, null, '普通时间线分页不增加同标签回看的来源')
  assert.equal(recapMediaLookupExpanded, false, '时间线分页不展开月回顾媒体查找')
  assert.deepEqual([dateDay, authorFilter], ['', ''], '普通分页不改变日期和作者筛选')
  assert.deepEqual(structuredClone({ authorFilterLabels, mediaFilterLabels }), {
    authorFilterLabels: { me: '我', partner: 'TA', '': '' },
    mediaFilterLabels: { image: '只看照片', voice: '语音', video: '视频', live: '实况', '': '' },
  }, '空结果的筛选文案是独立的静态映射')
  assert.deepEqual(structuredClone({ recapAlbumPhotos, photoAlbumMode, feedAlbumCount, albumViewer, albumDayPanel, recapDayPanel }), {
    recapAlbumPhotos: [], photoAlbumMode: false, feedAlbumCount: 0, albumViewer: null, albumDayPanel: null, recapDayPanel: null,
  }, '普通分页不应开启照片册或展开同日原文')
  assert.equal(searchInputFocused, false, '普通分页不聚焦搜索输入框')
  assert.equal(searchControlRevision, initialSearchControlRevision, '普通分页不应废弃当前键盘输入')
  assert.equal(page.embeddedMap.data.mapOverviewRevision, 0, '时间线分页不应变更地图聚焦状态')
  assert.equal(recapPreviewPhotoCount, 0, '时间线分页不应加载月回顾预览照片统计')
  assert.equal(recapHasVoice, false, '时间线分页不应启用月回顾语音入口')
  assert.deepEqual([recapHasVideo, recapHasLive], [false, false], '时间线分页不应启用月回顾视频或实况入口')
  assert.deepEqual([collectionSection, collectionPlaceQuery, collectionPlaceMatches], ['tags', '', null],
    '时间线分页不应更改合辑分类或启用地点合辑筛选')
  assert.deepEqual([collectionTagQuery, collectionTagMatches, collectionTagQueryRevision], ['', null, 0],
    '时间线分页不应启用主题合辑筛选')
  assert.equal(collectionComposeTag, '', '普通时间线不提供从主题起稿的入口')
  assert.equal(searchResultCount, 0, '未搜索时分页不应增加搜索结果计数')
  assert.deepEqual([Object.keys(recapMonthOccupancy).length, recapKnownMonth], [0, 0], '分页不应加载月份状态或推荐回看月份')
  assert.deepEqual([pendingSearchKeyword, resultSearchKeyword, recapCurrentMonthKey, collectionSearchReturnRevision], ['', '', '2026-11', 0])
  assert.deepEqual([Array.from(emptyPlaceChoices), placeSearchOriginal, collectionFeature, collectionCoverVersion], [[], '', null, 0])
  assert.equal(hasCollectionsSnapshot, false, '分页不应加载合辑快照')
  assert.deepEqual([recapSameDayRetryWithPreview, recapSameDayNeedsStats], [false, false], '分页不应启动月回顾局部恢复')
  const { openingAnnualZine, sheetAttempt, vinylLoadingId, vinylPausedId, timelineMoodDetails,
    filterDraft, filterDraftRevision, filterDraftCount, filterDraftChanged, reelResumeLabel, reelInitialPaused, ...historicalTimelineData } = timelineData
  assert.equal(reelInitialPaused, false, '普通时间线分页不设置放映初始暂停状态')
  assert.deepEqual([filterDraft, filterDraftRevision, filterDraftCount, filterDraftChanged], [null, 0, 0, false],
    '普通分页不创建筛选草稿、不变更版本或条件计数')
  assert.ok(Array.isArray(timelineMoodDetails) || Object.keys(timelineMoodDetails).length > 0, '分页保留心情筛选详情')
  assert.equal(vinylLoadingId, '', '分页不启动语音加载')
  assert.equal(vinylPausedId, '', '分页不产生暂停唱片')
  assert.equal(openingAnnualZine, false, '分页不锁定年度特刊入口')
  assert.equal(sheetAttempt, 0, '分页不发起跨分包浮层挂载')
  assert.equal(reelResumeLabel, '', '普通时间线分页不展示放映续播提示')
  const snapshots = { patches: patchHash.digest('hex'), data: createHash('sha256')
    .update(serializeWithoutEditorial(historicalTimelineData)).digest('hex'), rendered: digest(rendered) }
  t.diagnostic(JSON.stringify({ ...metrics, snapshots }))
  const expected = posts.map(post => post._id).reverse()
  assert.deepEqual(ids(page), expected)
  assert.ok(renderedTimelineCard(rendered, expected[0]))
  assert.ok(renderedTimelineCard(rendered, expected.at(-1)))
  assert.equal(renderedTimelineRows(rendered).length, page.data.rows.length)
  assert.deepEqual([page.data.skip, page.data.total, page.data.hasMore], [500, 500, false])
  assert.deepEqual(structuredClone(page.data.timelineMonths), Array.from(page.data.rows.filter(row => row.type === 'month'),
    ({ key, label }) => ({ key, label })))
  // The snapshots and byte count isolate the pre-existing rows from the independent month index.
  assert.deepEqual([snapshots.patches, snapshots.data], [
    '479094148d17eeb64c1890d17e7d245c3a3ed77e8b44d2b16bcc244ad1a37e33',
    // Embedded map fields moved out of moments page.data into subpages/map/components/embedded-map.
    '3aca347e7c5db5f0ded27fe82a46daa4a9e59771ac997020527bfeb018824d80',
  ])
  assert.deepEqual(metrics, { dedupeIds: 0, trimIds: 0, calls: 72, bytes: 347504, queries: 24, converted: 480 })
  assert.equal(editorialBytes, 1600, '新增呈现字段只为本次加载的合格照片增加标记')
  page.onUnload()
})

test('S1：measureTimeline 并发去重并节流（120ms），保持原选择器；1500 条时间线版本变更重读不超过 3 页 120 条', async () => {
  const rows = fixture(140)
  const run = setup(rows)
  const { page, wx } = run
  let queryCalls = 0
  const selectors = []
  wx.createSelectorQuery = () => ({
    selectAll(selector) {
      selectors.push(selector)
      return { boundingClientRect() {} }
    },
    selectViewport: () => ({ scrollOffset() {} }),
    exec(cb) {
      queryCalls++
      setTimeout(() => cb([[{ dataset: { id: '140' }, top: 10, bottom: 110 }], { scrollTop: 120 }]), 0)
    },
  })
  await page.onShow()
  const results = await Promise.all([page.measureTimeline(), page.measureTimeline(), page.measureTimeline()])
  assert.equal(queryCalls, 1)
  assert.deepEqual(selectors, ['.reel-stream .scene'])
  assert.equal(results[0].scrollTop, 120)
  await page.measureTimeline()
  assert.equal(queryCalls, 1, '120ms 内无滚动或列表变更直接命中节流缓存')
  page.onPageScroll({ scrollTop: 320 })
  await page.measureTimeline()
  assert.equal(queryCalls, 2, '滚动后布局修订失效缓存并重测')
  page.onUnload()
})

test('O2：照片墙退出就绪屏内缩略图仅下发标量 albumReturnedKey，800ms 清除，快速重开与未加载不误触发', async () => {
  const rows = Array.from({ length: 6 }, (_, i) => makePost(String(i + 1).padStart(2, '0'), {
    images: [`cloud://test/p-${i + 1}.jpg`],
  }))
  const run = setup(rows, { resolveUrls: async ids => Object.fromEntries(ids.map(id => [id, `https://img/${path.basename(id)}`])) })
  const { page, scrolls, listCalls } = run
  const setDataPatches = []
  const origSetData = page.setData
  page.setData = function (patch, cb) {
    setDataPatches.push(patch)
    return origSetData.call(this, patch, cb)
  }
  await page.onShow()
  await page.onTogglePhotoWall({ currentTarget: { dataset: { actionRevision: page.data.feedActionRevision } } })
  assert.ok(page.data.photoAlbumMode)
  const photo = page.data.albumWindow.photos[2]
  await page.showAlbumPhoto(2)
  assert.equal(page.data.albumViewer.photo.key, photo.key)
  // Simulate image load completion -> ready state
  page.setData({ 'albumViewer.state': 'ready' })
  setDataPatches.length = 0
  const callsBeforeClose = listCalls.length
  const scrollsBeforeClose = scrolls.length
  page.onCloseAlbumViewer({ currentTarget: { dataset: { attempt: page.data.albumViewer.attempt } } })
  assert.equal(page.data.albumReturnedKey, photo.key)
  assert.equal(setDataPatches.length, 1, '关闭与下发返回相角合并同一次 setData')
  assert.equal(setDataPatches[0].albumReturnedKey, photo.key)
  assert.equal('albumWindow' in setDataPatches[0], false, '禁止重发 albumWindow.photos 整表')
  assert.equal(scrolls.length, scrollsBeforeClose, '禁止强制滚动')
  assert.equal(listCalls.length, callsBeforeClose, '禁止触发分页请求')
  // Wait 850ms -> auto-cleared
  await new Promise(resolve => setTimeout(resolve, 850))
  assert.equal(page.data.albumReturnedKey, '')
  // Rapid reopen before 800ms clears previous timer and never clears the new returned key
  await page.showAlbumPhoto(0)
  page.setData({ 'albumViewer.state': 'ready' })
  page.onCloseAlbumViewer({ currentTarget: { dataset: { attempt: page.data.albumViewer.attempt } } })
  const key0 = page.data.albumWindow.photos[0].key
  assert.equal(page.data.albumReturnedKey, key0)
  // Reopen index 1 before 800ms elapses -> immediately clears key0
  const show1 = page.showAlbumPhoto(1)
  assert.equal(page.data.albumReturnedKey, '')
  await show1
  assert.ok(['loading', 'failed'].includes(page.data.albumViewer.state))
  page.onCloseAlbumViewer({ currentTarget: { dataset: { attempt: page.data.albumViewer.attempt } } })
  assert.equal(page.data.albumReturnedKey, '', '非 ready（loading/failed）关闭绝不触发相角标记')
  page.onUnload()
})
