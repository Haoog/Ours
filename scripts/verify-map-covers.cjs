const assert = require('node:assert/strict')
const { execFileSync } = require('node:child_process')
const fs = require('node:fs')
const path = require('node:path')
const test = require('node:test')
const vm = require('node:vm')
const ts = require('typescript')
const { loadCuratedSheet } = require('./curated-sheet-fixture.cjs')
const { loadCloud, matches, project } = require('./verify-map-boundaries.cjs')

const root = path.join(__dirname, '..')
const cloudSource = fs.readFileSync(path.join(root, 'cloudfunctions/ours/index.js'), 'utf8')
const placeA = { id: '-31.2813,121.1234', name: '第一站', latitude: -31.28125, longitude: 121.1234, momentCount: 1 }
const placeB = { id: '30.0000,120.0000', name: '第二站', latitude: 30, longitude: 120, momentCount: 1 }
const url = name => `https://media.test/${name}.jpg`
const file = name => `cloud://test.bucket/moments/space/images/${name}.jpg`
const places = (...items) => ({ places: items, cities: [] })
const story = (place, name) => ({ ...place, latestMomentId: name, latestMomentCoverFileID: file(name) })
const tap = id => ({ currentTarget: { dataset: { id } } })
const flush = () => new Promise(resolve => setImmediate(resolve))
const tempURLs = fileList => ({ fileList: fileList.map(fileID => ({ fileID, status: 0, tempFileURL: url(path.basename(fileID, '.jpg')) })) })

function assertStoryRoute(route, momentId) {
  const destination = new URL(route, 'https://app.test')
  assert.equal(destination.pathname, '/pages/moment-detail/moment-detail')
  assert.equal(destination.searchParams.get('id'), momentId)
}

function deferred() {
  let resolve
  const promise = new Promise(done => { resolve = done })
  return { promise, resolve }
}

function applyMarkerPatch(data, patch) {
  for (const [key, value] of Object.entries(structuredClone(patch))) {
    const calloutPath = /^markers\[(\d+)\]\.callout\.(\w+)$/.exec(key)
    if (calloutPath) data.markers[Number(calloutPath[1])].callout[calloutPath[2]] = value
    else data[key] = value
  }
}

function renderMarkers(definition, component, places, selectedId) {
  component.properties = { places, selectedId }
  definition.observers['places, themeId'].call(component, places)
}

function post(place, id, momentDate, media = {}) {
  const { name, latitude, longitude } = place
  return { _id: id, coupleId: 'space', kind: 'post', momentDate, createdAt: 1728720000000,
    location: { name, latitude, longitude, address: '上海市' }, ...media }
}

function mockCloud(moments) {
  const records = { couples: [{ _id: 'space', memberA: { openid: 'owner' } }], moments }
  const signing = []
  const db = {
    command: {
      set: value => value,
      exists: expected => ({ test: value => (value !== undefined) === expected }),
      in: values => ({ test: value => values.includes(value) }),
    },
    runTransaction: run => run(db),
    collection(name) {
      assert.ok(records[name], `Unexpected collection ${name}`)
      return {
        doc(id) {
          const row = records[name].find(row => row._id === id)
          return {
            get: async () => ({ data: structuredClone(row) }),
            update: async ({ data }) => Object.assign(row, structuredClone(data)),
          }
        },
        where(filters) {
          const field = fields => ({ limit: limit => ({ get: async () => ({
            data: records[name].filter(row => matches(row, filters))
              .sort((a, b) => a._id.localeCompare(b._id)).slice(0, limit).map(row => project(row, fields)),
          }) }) })
          return { field, orderBy: () => ({ field }) }
        },
      }
    },
  }
  const sdk = {
    init() {},
    getWXContext: () => ({ OPENID: 'owner' }),
    database: () => db,
    async getTempFileURL({ fileList }) {
      signing.push(Array.from(fileList))
      return sign(fileList)
    },
  }
  let sign = tempURLs
  const warnings = []
  const exports = {}
  vm.runInNewContext(cloudSource, { exports, setTimeout, clearTimeout, console: { ...console, warn: (...args) => warnings.push(args) },
    require: id => id === 'wx-server-sdk' ? sdk : require(id) })
  return {
    signing, warnings,
    setSigner(fn) { sign = fn },
    async call(action, payload = { coupleId: 'space' }) {
      const result = await exports.main({ action, payload })
      assert.equal(result.ok, true, result.error)
      return structuredClone(result.data)
    },
  }
}

const source = new Map()
function loadTS(fileName, modules, globals = {}) {
  if (!source.has(fileName)) {
    const input = fs.readFileSync(path.join(root, `miniprogram/${fileName}.ts`), 'utf8')
    source.set(fileName, ts.transpileModule(input, { compilerOptions: {
      module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020,
    } }).outputText)
  }
  const exports = {}
  vm.runInNewContext(source.get(fileName), {
    ...globals, exports, require(id) {
      if (id === '../../utils/curated-sheet') return loadCuratedSheet(globals.wx, globals.sheetTimers)
      assert.ok(Object.hasOwn(modules, id), `Unexpected dependency ${id} from ${fileName}`)
      return modules[id]
    },
  }, { filename: fileName })
  return exports
}

function mount(respond, sign = tempURLs, {
  useReadDedup = false, sheetTimers, navigateTo, switchTab, openLocation, setClipboardData, now = () => Date.parse('2026-11-20T04:00:00Z'),
} = {}) {
  let spaceId = 'space'
  let readiness = 'ready'
  let openid = 'owner'
  let generation = 0
  let mapDefinition
  let stoppedPullDowns = 0
  const navigationRequests = []
  const tabRequests = []
  const session = {
    coupleId: () => spaceId,
    getSession: () => ({ coupleId: spaceId, status: 'ready', openid, role: 'A' }),
    requireSession: () => ({ ...session.getSession(), couple: { id: spaceId, memberA: { openid, nickname: '同名' }, memberB: { nickname: '同名' } } }),
    captureCoupleWriteSession() {
      const captured = generation
      return { getCurrent: () => captured === generation ? session.getSession() : null }
    },
  }
  const calls = [], signing = [], toasts = [], navigation = [], contexts = [], scrolls = []
  const call = (action, payload) => {
    const input = structuredClone(payload)
    calls.push([action, input])
    return respond(action, input)
  }
  const wx = {
    getStorageSync: () => null,
    setStorageSync() {},
    cloud: { async getTempFileURL({ fileList }) {
      const ids = Array.from(fileList)
      signing.push(ids)
      return sign(ids)
    } },
    navigateTo: options => {
      navigation.push(options.url)
      navigationRequests.push(options)
      navigateTo?.(options)
    },
    switchTab: options => {
      navigation.push(options.url)
      tabRequests.push(options)
      switchTab?.(options)
    },
    openLocation,
    setClipboardData,
    showToast: ({ title }) => toasts.push(title),
    nextTick: callback => callback(),
    pageScrollTo: options => scrolls.push(options),
    stopPullDownRefresh: () => { stoppedPullDowns++ },
  }
  wx.cloud.callFunction = async ({ data: { action, payload } }) => {
    try {
      return { result: { ok: true, data: await call(action, payload) } }
    } catch (error) {
      if (!error.business) throw error
      return { result: { ok: false, error: error.message } }
    }
  }
  const date = loadTS('services/date', {}, { Date: class extends Date {
    constructor(value = now()) { super(value) }
  } })
  let cloud = { callOurs: call, getHomeWriteRevision: () => 0 }
  if (useReadDedup) {
    const activePage = {}
    cloud = loadTS('services/cloud-api', {}, { wx, getCurrentPages: () => [activePage], setTimeout, clearTimeout })
    cloud.registerCloudReadScope(() => ({ key: 'owner-space', coupleId: spaceId, isCurrent: () => true }))
  }
  const cloudURLCache = loadTS('utils/cloud-url-cache', { '../services/cloud-api': cloud, '../services/session': session }, {
    wx, setTimeout: () => 1, clearTimeout() {}, queueMicrotask,
  })
  const truncate = loadTS('utils/truncate-text', {})
  const store = loadTS('services/store', {
    './cloud-api': cloud, './session': session, './date': date, './upload-cleanup': {}, './media-upload': {},
    '../utils/cloud-url-cache': cloudURLCache, '../utils/truncate-text': truncate,
  }, { wx })
  const listState = loadTS('services/moments-list-state', {
    './moments-feed-cache': { invalidateMomentsFeedPrefetch() {} },
  }, { wx })
  const openContext = listState.openMomentsContext
  listState.openMomentsContext = (context, hooks) => openContext(context, {
    ...hooks,
    start() {
      contexts.push({ locationKey: context.locationKey, label: context.label })
      hooks?.start?.()
    },
  })
  const tags = loadTS('utils/tags', {})
  const momentTime = loadTS('utils/moment-time', { '../services/date': date })
  const timeline = loadTS('utils/moments-timeline', {
    '../services/date': date, '../services/format': loadTS('services/format', {}),
    './tags': tags, './moment-time': momentTime,
  })
  const shared = {
    '../../services/store': store, '../../services/session': session, '../../services/cloud-api': cloud,
    '../../utils/cloud-url-cache': cloudURLCache, '../../utils/moment-time': momentTime,
    '../../utils/truncate-text': truncate,
    '../../utils/place-labels': loadTS('utils/place-labels', {}),
    '../../utils/haptics': { lightHaptic() {} },
    '../../utils/moods': loadTS('utils/moods', {}),
    '../../services/theme': { getThemeStyle: () => '', getThemeId: () => '', syncTheme() {} },
    '../../services/moments-list-state': listState,
    '../../services/page-boot': { ensureCloudReady: async () => readiness === 'ready', ensureCloudReadyState: async () => readiness },
  }
  shared['./map-store'] = loadTS('subpages/map/map-store', { ...shared, '../../services/date': date }, { wx })
  function page(fileName, deps) {
    const isMap = fileName === 'subpages/map/map'
    let definition = isMap ? mapDefinition : undefined
    if (!definition) loadTS(fileName, { ...shared, ...deps }, {
      wx, sheetTimers, Page: options => { definition = options }, setTimeout: () => 1, clearTimeout() {},
    })
    if (isMap) mapDefinition = definition
    const page = { ...definition, data: structuredClone(definition.data) }
    page.setData = (patch, done) => {
      Object.assign(page.data, structuredClone(patch))
      done?.()
    }
    return page
  }
  return {
    calls, signing, toasts, navigation, navigationRequests, tabRequests, contexts, scrolls,
    resolveCoverFile: cloudURLCache.resolveCloudUrl,
    get stoppedPullDowns() { return stoppedPullDowns },
    changeSpace(id) {
      if (spaceId !== id) generation++
      spaceId = id
    },
    changeAccount(id) {
      if (openid !== id) generation++
      openid = id
    },
    takeContext: listState.takeMomentsContext,
    takeFootprintVisit: listState.takeFootprintVisit,
    markMomentsListStale: listState.markMomentsListStale,
    finishTab(failed = false, tabRequest = tabRequests.at(-1)) {
      const result = { errMsg: failed ? 'switchTab:fail' : 'switchTab:ok' }
      if (failed) tabRequest.fail?.(result)
      else tabRequest.success?.(result)
      tabRequest.complete?.(result)
    },
    finishDetail(failed = false) {
      const request = navigationRequests.at(-1)
      const result = failed ? mapStackFull : mapNavigationSuccess
      if (failed) request.fail?.(result)
      else request.success?.(result)
      request.complete?.(result)
    },
    setReadiness: state => { readiness = state },
    map: () => page('subpages/map/map', { '../../services/date': date }),
    moments: () => {
      const momentsPage = page('pages/moments/moments', {
        '../../utils/tags': tags, '../../utils/moments-timeline': timeline,
        '../../services/moments-feed-cache': {
          invalidateMomentsFeedPrefetch() {}, feedCacheKey: () => '', takePrefetchedFeed: async () => null,
        },
        '../../services/date': { todayKey: () => '2026-11-20' }, '../../utils/moment-time': momentTime,
      })
      let compDef
      loadTS('subpages/map/components/embedded-map/embedded-map', {
        '../../../../services/session': session,
        '../../../../utils/haptics': shared['../../utils/haptics'],
        '../../../../utils/place-labels': shared['../../utils/place-labels'],
        '../../map-store': shared['./map-store'],
      }, { wx, Component: options => { compDef = options }, setTimeout: () => 1, clearTimeout() {} })
      const embeddedMap = {
        properties: Object.fromEntries(Object.entries(compDef.properties).map(([k, v]) => [k, structuredClone(v.value)])),
        data: structuredClone(compDef.data),
        setData(patch, callback) {
          for (const [key, value] of Object.entries(structuredClone(patch))) {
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
      momentsPage.setData = (patch, done) => {
        Object.assign(momentsPage.data, structuredClone(patch))
        embeddedMap.syncFromHost()
        done?.()
      }
      return momentsPage
    },
  }
}

test('浏览收尾：指定月足迹跨年切换，失败和迟到隔离，原文及回顾范围正确', async () => {
  const original = '2024-12'
  const previous = '2024-11'
  const next = '2025-01'
  const oldRead = deferred()
  const janRead = deferred()
  const source = (month, id, momentCount) => ({ ...places({ ...placeA, latestMomentId: id,
    latestMomentDate: `${month}-12`, latestMomentContent: `当月原文 ${id}`, latestMomentCoverFileID: '', momentCount }),
    month, timelineVersion: 1, mapProtocol: 2 })
  let decReads = 0
  let novReads = 0
  const app = mount(async (action, payload) => {
    if (action !== 'listMapPlaces') return action === 'listMoments' ? { items: [], total: 0, hasMore: false } : {}
    switch (payload.month) {
      case original:
        return ++decReads === 2 ? oldRead.promise : source(original, 'dec', 2)
      case previous:
        if (++novReads === 1) throw new Error('合成十一月足迹失败')
        return source(previous, 'nov', 1)
      case next:
        return janRead.promise
      default:
        assert.fail(`unexpected month ${payload.month}`)
    }
  })
  const templates = compileMapTemplates()
  const recap = app.moments()
  recap.likeOwner = recap.currentLikeOwner()
  recap.pageVisible = true
  recap.setData({ bootState: 'ready', viewMode: 'recap', recapYear: 2024, recapMonth: 12,
    recapYears: [2024, 2025], recapAlbumMonths: [{ key: original }], recapAlbumIndex: 0, recapStats: { total: 2, placeCount: 1, mappedPlaceCount: 1 } })
  const nodes = page => templates.nodes(templates.renderPage(page.data))
  expandRecapDetails(recap, templates)
  const entry = templates.nodes(templates.renderMoments(recap.data)).find(node => node.attr?.bindtap === 'onOpenRecapMap')
  tapMapNode(recap, entry)
  const destination = new URL(app.navigation.at(-1), 'https://app.test')
  recap.onHide()
  const map = app.map()
  const ui = mapActions(map, templates)
  map.onLoad(Object.fromEntries(destination.searchParams))
  await map.onShow()
  const step = value => nodes(map).find(node => node.attr?.bindtap === 'onStepMapMonth' && node.attr['data-step'] === value)
  const counts = () => [map.data.placeCount, map.data.memoryCount, map.data.cityCount]
  assert.equal(ui.find('place-chips'), undefined)
  assert.equal(templates.text(ui.find('footprint-head__summary')), '1 站 · 2 段回忆')
  ui.searchInput()
  const oldStory = ui.button('onTapStory')
  const oldChip = ui.button('onTapPlace')
  const oldMarker = nodes(map).find(node => node.attr?.bindselect === 'onSelectMapPlace')
  assert.ok(oldStory && oldChip && oldMarker)
  assert.deepEqual(counts(), [1, 2, 0])
  const savedPrev = step(-1)
  const updating = map.refresh()
  await flush()
  await tapMapNode(map, savedPrev)
  assert.equal(templates.text(ui.find('footprint-head__title')), `${previous} 足迹`)
  assert.deepEqual(counts(), [0, 0, 0])
  assert.equal(ui.find('map-card'), undefined)
  assert.match(templates.text(ui.button('refresh')), /加载失败\s*·\s*重试/)
  tapMapNode(map, oldStory)
  tapMapNode(map, savedPrev)
  assert.equal(app.navigation.length, 1)
  assert.equal(novReads, 1)
  await ui.click(ui.button('refresh'))
  assert.deepEqual(counts(), [1, 1, 0])
  oldRead.resolve(source(original, 'dec-late', 99))
  await updating
  assert.equal(map.data.selectedPlace.latestMomentId, 'nov')
  await tapMapNode(map, step(1))
  const january = tapMapNode(map, step(1))
  await flush()
  assert.equal(templates.text(ui.find('footprint-head__title')), `${next} 足迹`)
  assert.equal(ui.find('map-card'), undefined)
  assert.equal(ui.find('footprint-loading')?.attr.ariaLabel, '正在加载足迹')
  assert.ok(ui.find('footprint-loading__map-surface'))
  janRead.resolve(source(next, 'jan', 3))
  await january
  assert.deepEqual(counts(), [1, 3, 0])
  tapMapNode(map, oldChip)
  map[oldMarker.attr.bindselect]({ detail: { id: placeA.id, fromCallout: true },
    currentTarget: { dataset: { monthRevision: oldMarker.attr['data-month-revision'] } } })
  assert.equal(map.data.mapOverview, true)
  assert.equal(app.navigation.length, 1)
  ui.pick(placeA)
  ui.click(ui.button('onOpenMapStory'))
  assertStoryRoute(app.navigation.at(-1), 'jan')
  const detail = new URL(app.navigation.at(-1), 'https://app.test')
  assert.deepEqual(JSON.parse(detail.searchParams.get('filters')), { locationKey: placeA.id, year: 2025, month: 1 })
  map.onHide()
  await map.onShow()
  ui.click(ui.button('onOpenPlacePhotos'))
  const handoff = app.takeContext()
  app.finishTab()
  const context = await handoff
  assert.deepEqual(structuredClone(context.dateFilter), { year: 2025, month: 1 })
  assert.deepEqual(structuredClone(context.recapMonth), { year: 2024, month: 12 })
  recap.pageVisible = true
  recap.applyMomentsContext(context)
  const back = templates.nodes(templates.renderMoments(recap.data)).find(node => node.attr?.bindtap === 'onReturnToRecapAlbum')
  tapMapNode(recap, back)
  assert.deepEqual([recap.data.viewMode, recap.data.recapYear, recap.data.recapMonth], ['recap', 2024, 12])
  map.onUnload()
  recap.onUnload()
})

test('第316轮足迹：离原月两步，从空足迹用可见按钮返回', async t => {
  const original = '2024-12'
  const app = mount(async (action, { month }) => {
    assert.equal(action, 'listMapPlaces')
    return { ...(month === original ? places({ ...placeA, latestMomentId: 'dec', latestMomentCoverFileID: '' }) : places()),
      month, mapProtocol: 2, timelineVersion: 1 }
  })
  const templates = compileMapTemplates()
  const all = app.map()
  all.onLoad()
  await all.onShow()
  const allActions = mapActions(all, templates)
  assert.equal(allActions.find('footprint-month-nav'), undefined)
  assert.equal(allActions.button('onReturnMapMonth'), undefined)
  all.onUnload()

  const map = app.map()
  map.onLoad({ month: original })
  await map.onShow()
  const { find, button, click } = mapActions(map, templates)
  const step = value => templates.nodes(templates.renderPage(map.data)).find(node =>
    node.attr?.bindtap === 'onStepMapMonth' && node.attr['data-step'] === value)
  const returnButton = () => button('onReturnMapMonth')
  const title = () => templates.text(find('footprint-head__title'))
  assert.equal(returnButton(), undefined)
  await click(step(-1))
  assert.equal(title(), '2024-11 足迹')
  assert.equal(returnButton(), undefined, '同年相邻月隐藏回原月按钮')
  await click(step(-1))
  assert.equal(title(), '2024-10 足迹')
  assert.equal(find('footprint-empty-month')?.attr.title, '该月没有足迹')

  const before = app.calls.length
  let taps = 0
  // 在修前模板中沿用可见的逐月按钮，记录同一路径的实际点击数。
  while (title() !== `${original} 足迹` && taps < 2) {
    const shortcut = returnButton()
    const target = shortcut || step(1)
    assert.equal(target?.tag, 'wx-button')
    assert.ok(!target.attr.disabled)
    assert.equal(templates.text(target), shortcut ? '回到 2024 年 12 月' : '下个月 ›')
    await click(target)
    taps++
  }
  const requested = app.calls.slice(before).map(([, { month }]) => month)
  t.diagnostic(`2024-10 → ${original}：${taps} 次可见按钮点击，请求 ${requested.join(' → ')}`)
  assert.equal(title(), `${original} 足迹`)
  assert.equal(map.data.selectedPlace?.latestMomentId, 'dec')
  assert.equal(returnButton(), undefined)
  assert.equal(taps, 1, '从 2024-10 回到 2024-12 需要一次可见按钮点击')
  assert.deepEqual(requested, [original])
})

test('第316轮足迹：相邻跨年可回原月，后台与迟到事件不覆盖新快照', async () => {
  const original = '2025-01'
  const december = '2024-12'
  const lateDecember = deferred()
  const returningJanuary = deferred()
  const snapshot = (month, place, id, momentCount) => ({
    ...places({ ...place, latestMomentId: id, latestMomentCoverFileID: '', momentCount }),
    month, mapProtocol: 2, timelineVersion: 1,
  })
  let decemberReads = 0
  let januaryReads = 0
  const app = mount(async (action, { month }) => {
    assert.equal(action, 'listMapPlaces')
    if (month === december) return ++decemberReads === 1 ? snapshot(december, placeB, 'dec', 2) : lateDecember.promise
    assert.equal(month, original)
    return ++januaryReads === 1 ? snapshot(original, placeA, 'jan-first', 1) : returningJanuary.promise
  })
  const templates = compileMapTemplates()
  const map = app.map()
  map.onLoad({ month: original })
  await map.onShow()
  const { find, button, click, pick } = mapActions(map, templates)
  const returnButton = () => button('onReturnMapMonth')
  const title = () => templates.text(find('footprint-head__title'))
  await click(button('onStepMapMonth'))
  assert.equal(title(), `${december} 足迹`)
  pick(placeB)
  assert.equal(map.data.mapOverview, false)
  const beforeHide = returnButton()
  assert.equal(beforeHide?.tag, 'wx-button')
  assert.equal(templates.text(beforeHide), '回到 2025 年 1 月')

  map.onHide()
  click(beforeHide)
  assert.equal(title(), `${december} 足迹`)
  assert.equal(app.calls.length, 2)
  const resuming = map.onShow()
  await flush()
  assert.equal(decemberReads, 2, '恢复显示后发起的十二月请求必须已经在途')
  click(beforeHide)
  assert.equal(title(), `${december} 足迹`)
  assert.equal(app.calls.length, 3)

  const shortcut = returnButton()
  assert.ok(shortcut && !shortcut.attr.disabled)
  const staleStep = button('onStepMapMonth')
  const staleStory = find('story-card')
  assert.ok(staleStep && staleStory)
  const returning = click(shortcut)
  await flush()
  assert.equal(title(), `${original} 足迹`)
  assert.equal(returnButton(), undefined)
  assert.equal(find('map-card'), undefined)
  assert.equal(find('footprint-loading')?.attr.ariaLabel, '正在加载足迹')
  assert.ok(find('footprint-loading__map-surface'))
  assert.equal(map.data.selectedPlace, null)
  assert.equal(map.data.memoryCount, 0)
  assert.equal(map.data.mapOverview, true)
  assert.equal(januaryReads, 2)
  click(shortcut)
  click(staleStep)
  click(staleStory)
  assert.deepEqual(app.navigation, [])
  assert.deepEqual(app.calls.map(([, { month }]) => month), [original, december, december, original])
  returningJanuary.resolve(snapshot(original, placeA, 'jan-fresh', 3))
  await returning
  lateDecember.resolve(snapshot(december, placeB, 'dec-late', 99))
  await resuming
  assert.equal(title(), `${original} 足迹`)
  assert.equal(map.data.selectedPlace?.latestMomentId, 'jan-fresh')
  assert.equal(map.data.memoryCount, 3)
  assert.equal(map.data.loading, false)
  assert.equal(returnButton(), undefined)
  map.onUnload()
})

test('第317轮足迹：北京跨年返页解锁下个月，迟到与非法按钮无额外读取', async t => {
  const december = '2026-12'
  const january = '2027-01'
  let clock = Date.parse('2026-12-31T15:59:59.999Z')
  const app = mount(async (action, { month }) => {
    assert.equal(action, 'listMapPlaces')
    return { ...places(), month, mapProtocol: 2, timelineVersion: 1 }
  }, tempURLs, { now: () => clock })
  const templates = compileMapTemplates()
  const map = app.map()
  map.onLoad({ month: december })
  await map.onShow()
  const { find, click } = mapActions(map, templates)
  const step = value => templates.nodes(templates.renderPage(map.data)).find(node =>
    node.attr?.bindtap === 'onStepMapMonth' && node.attr['data-step'] === value)
  const next = () => step(1)
  const title = () => templates.text(find('footprint-head__title'))
  const reads = () => app.calls.map(([, { month }]) => month)

  const oldNext = next()
  assert.equal(oldNext?.tag, 'wx-button')
  assert.equal(templates.text(oldNext), '下个月 ›')
  await click({ ...oldNext, attr: { ...oldNext.attr, 'data-step': 2 } })
  await click({ ...oldNext, attr: { ...oldNext.attr, 'data-step': '1' } })
  assert.deepEqual(reads(), [december])
  const beforeTap = app.calls.length
  // 模拟已排队的 tap 进入 handler，即使原生按钮已禁用。
  await click(oldNext)
  const blockedReads = app.calls.length - beforeTap
  t.diagnostic(`北京跨年前：下个月 disabled=${Boolean(oldNext.attr.disabled)}，强制转发 tap 新增 ${blockedReads} 次请求；月份 ${reads().join(' → ')}`)
  assert.equal(blockedReads, 0)
  assert.equal(oldNext.attr.disabled, true)
  assert.equal(title(), `${december} 足迹`)
  assert.deepEqual(reads(), [december])

  map.onHide()
  clock++ // UTC 仍是 12 月 31 日，北京时间已进入 1 月。
  await click(oldNext)
  assert.deepEqual(reads(), [december])
  await map.onShow()
  assert.equal(title(), `${december} 足迹`)
  assert.ok(!next().attr.disabled)
  assert.deepEqual(reads(), [december, december])
  await click(oldNext)
  assert.deepEqual(reads(), [december, december])
  const unlockedNext = next()
  await click(unlockedNext)
  assert.equal(title(), `${january} 足迹`)
  assert.equal(next().attr.disabled, true)
  await click(unlockedNext)
  await click(next())
  t.diagnostic(`北京跨年返页后：停留原月，点击解锁按钮才进入 1 月；月份 ${reads().join(' → ')}`)
  assert.deepEqual(reads(), [december, december, january])
  map.onUnload()

  const firstMonth = app.map()
  firstMonth.onLoad({ month: '1970-01' })
  await firstMonth.onShow()
  const previous = mapActions(firstMonth, templates).button('onStepMapMonth')
  assert.equal(previous.attr['data-step'], -1)
  assert.equal(previous.attr.disabled, true)
  await tapMapNode(firstMonth, previous)
  assert.deepEqual(reads(), [december, december, january, '1970-01'])
  firstMonth.onUnload()
})

test('第318轮足迹：未来回顾说明实际月份，切月与返页保留原边界', async t => {
  const current = '2026-11'
  const future = '2026-12'
  let clock = Date.parse('2026-11-30T15:59:59.999Z')
  const app = mount(async (action, { month }) => {
    assert.equal(action, 'listMapPlaces')
    const snapshot = month === current ? places({ ...placeA, latestMomentId: 'nov', latestMomentCoverFileID: '' }) : places()
    return { ...snapshot, month, mapProtocol: 2, timelineVersion: 1 }
  }, tempURLs, { now: () => clock })
  const templates = compileMapTemplates()
  const recap = app.moments()
  recap.likeOwner = recap.currentLikeOwner()
  recap.pageVisible = true
  recap.setData({ bootState: 'ready', viewMode: 'recap', recapYear: 2026, recapMonth: 12,
    recapAlbumMonths: [{ key: future }], recapAlbumIndex: 0, recapStats: { total: 1, placeCount: 1, mappedPlaceCount: 1 } })
  // 有地点统计时真实回顾模板会发出带月份的路由。
  expandRecapDetails(recap, templates)
  const entry = templates.nodes(templates.renderMoments(recap.data)).find(node => node.attr?.bindtap === 'onOpenRecapMap')
  tapMapNode(recap, entry)
  const destination = new URL(app.navigation.at(-1), 'https://app.test')
  assert.equal(destination.pathname, '/subpages/map/map')
  assert.equal(destination.searchParams.get('month'), future)
  recap.onHide()
  const map = app.map()
  map.onLoad(Object.fromEntries(destination.searchParams))
  await map.onShow()
  const { find, button, click } = mapActions(map, templates)
  const title = templates.text(find('footprint-head__title'))
  const reads = () => app.calls.map(([, { month }]) => month)
  const nodes = page => templates.nodes(templates.renderPage(page.data))
  const notices = page => nodes(page).filter(node => node.attr?.class?.split(/\s+/).includes('footprint-head__month-notice'))
  const step = (page, value) => nodes(page).find(node =>
    node.attr?.bindtap === 'onStepMapMonth' && node.attr['data-step'] === value)
  const noticeText = notices(map).map(templates.text)
  t.diagnostic(`回顾传入 ${future}：标题「${title}」，提示 ${noticeText.length} 条${noticeText.map(text => `「${text}」`).join('')}，请求 ${reads().join(' → ')}`)
  assert.deepEqual(reads(), [current])
  assert.equal(title, `${current} 足迹`)
  assert.deepEqual(noticeText, [`打开时回顾月份未到，当前显示 ${current} 的足迹。`])
  assert.equal(notices(map)[0].tag, 'wx-text')
  assert.equal(notices(map)[0].attr.bindtap, undefined)
  assert.ok(find('footprint-month-nav'))
  assert.ok(find('map-card'))
  assert.equal(button('onReturnMapMonth'), undefined)
  assert.equal(step(map, 1).attr.disabled, true)
  await click(step(map, 1))
  assert.deepEqual(reads(), [current])
  click(button('onOpenPlace'))
  const handoff = app.takeContext()
  app.finishTab()
  const context = await handoff
  assert.deepEqual(structuredClone(context.dateFilter), { year: 2026, month: 11 })
  assert.deepEqual(structuredClone(context.recapMonth), { year: 2026, month: 12 })
  assert.equal(recap.data.recapMonth, 12)
  t.diagnostic(`本站回忆筛选 2026-11，回顾来源仍是 2026-12；禁用的下个月新增 0 次请求`)

  await click(step(map, -1))
  assert.equal(notices(map).length, 0)
  assert.equal(templates.text(find('footprint-head__title')), '2026-10 足迹')
  assert.equal(button('onReturnMapMonth'), undefined)
  await click(step(map, -1))
  const returnButton = button('onReturnMapMonth')
  assert.equal(templates.text(returnButton), '回到 2026 年 11 月')
  await click(returnButton)
  assert.equal(templates.text(find('footprint-head__title')), `${current} 足迹`)
  assert.equal(button('onReturnMapMonth'), undefined)
  assert.equal(notices(map).length, 0)
  assert.deepEqual(reads(), [current, '2026-10', '2026-09', current])
  t.diagnostic(`切到历史月再点「${templates.text(returnButton)}」：提示 1 → 0 → 0 条，请求 ${reads().join(' → ')}`)
  map.onUnload()
  recap.onUnload()

  const crossing = app.map()
  const crossingUI = mapActions(crossing, templates)
  crossing.onLoad({ month: future })
  await crossing.onShow()
  assert.equal(notices(crossing).length, 1)
  crossing.onHide()
  clock++ // UTC 仍在 11 月，北京时间已进入来源月份。
  const beforeResume = app.calls.length
  await crossing.onShow()
  assert.equal(notices(crossing).length, 0)
  assert.equal(templates.text(crossingUI.find('footprint-head__title')), `${current} 足迹`)
  assert.ok(!step(crossing, 1).attr.disabled)
  assert.deepEqual(reads().slice(beforeResume), [current])
  await crossingUI.click(step(crossing, 1))
  assert.equal(templates.text(crossingUI.find('footprint-head__title')), `${future} 足迹`)
  assert.equal(notices(crossing).length, 0)
  assert.deepEqual(reads().slice(beforeResume), [current, future])
  t.diagnostic(`北京时间进入来源月后返页：提示 1 → 0 条，返页仍请求 ${current}，点击下个月才请求 ${future}`)
  crossing.onUnload()

  const ordinary = app.map()
  ordinary.onLoad({ month: future })
  await ordinary.onShow()
  assert.equal(notices(ordinary).length, 0)
  assert.equal(reads().at(-1), future)
  ordinary.onUnload()

  const all = app.map()
  all.onLoad()
  await all.onShow()
  const allUI = mapActions(all, templates)
  assert.equal(templates.text(allUI.find('footprint-head__title')), '我们的足迹')
  assert.equal(allUI.find('footprint-month-nav'), undefined)
  assert.equal(allUI.button('onReturnMapMonth'), undefined)
  assert.equal(notices(all).length, 0)
  assert.equal(Object.hasOwn(app.calls.at(-1)[1], 'month'), false)
  t.diagnostic('普通回顾月和全部足迹各 0 条提示；全部足迹请求省略 month')
  all.onUnload()
})

for (const previous of [false, true]) {
  test(`T5:B1 当月足迹、最近原文和回顾返页 · ${previous ? '旧云' : '当前云'}`, {
    skip: previous && !process.env.OURS_PREVIOUS_CLOUD_REF && '需要 OURS_PREVIOUS_CLOUD_REF',
  }, async () => {
    const month = '2024-10'
    const rows = [
      post(placeA, 'later', '2024-11-01', { content: '十一月同址' }),
      post(placeB, 'other-place', '2024-11-02', { content: '外月地点' }),
      post(placeA, 'latest', '2024-10-31', { content: '本月最近原文' }),
      post(placeA, 'first', '2024-10-01', { content: '本月首次到访' }),
      post(placeA, 'earlier', '2024-09-30', { content: '九月同址' }),
      ...Array.from({ length: 50 }, (_, index) => post(placeB, `no-place-${index}`, '2024-10-20', { location: null })),
    ]
    const sourceText = previous ? execFileSync('git', ['show',
      `${process.env.OURS_PREVIOUS_CLOUD_REF}:cloudfunctions/ours/index.js`], { cwd: root, encoding: 'utf8' }) : undefined
    const cloud = loadCloud(rows.map(row => ({ ...row,
      locationKey: row.location ? `${row.location.latitude.toFixed(4)},${row.location.longitude.toFixed(4)}` : '',
    })), [], { sourceText, momentQueryVersion: 1 })
    const app = mount((action, payload) => cloud.call(action, payload))
    const templates = compileMapTemplates()
    const recap = app.moments()
    recap.likeOwner = recap.currentLikeOwner()
    recap.pageVisible = true
    recap.setData({ bootState: 'ready', viewMode: 'recap', recapYear: 2024, recapMonth: 10,
      recapAlbumMonths: [{ key: month }], recapAlbumIndex: 0, recapStats: { total: 52, placeCount: 1, mappedPlaceCount: 1 } })
    expandRecapDetails(recap, templates)
    const entry = () => templates.nodes(templates.renderMoments(recap.data)).find(node => node.attr?.bindtap === 'onOpenRecapMap')
    assert.equal(entry()?.tag, 'wx-button')
    tapMapNode(recap, entry())
    const destination = new URL(app.navigation.at(-1), 'https://app.test')
    assert.equal(destination.pathname, '/subpages/map/map')
    assert.equal(destination.searchParams.get('month'), month)
    recap.onHide()

    const map = app.map()
    map.onLoad(Object.fromEntries(destination.searchParams))
    await map.onShow()
    const ui = mapActions(map, templates)
    assert.equal(templates.text(ui.find('footprint-head__title')), '2024-10 足迹')
    assert.deepEqual([map.data.placeCount, map.data.memoryCount, map.data.cityCount], [1, 2, 1])
    assert.deepEqual(map.data.places.map(place => [place.id, place.momentCount, place.latestMomentId]), [[placeA.id, 2, 'latest']])
    ui.click(ui.button('onToggleRevisit'))
    await flush()
    assert.deepEqual([map.data.revisit.first.id, map.data.revisit.latest.id], ['first', 'latest'])
    const original = templates.nodes(templates.renderPage(map.data)).find(node =>
      node.attr?.bindtap === 'onOpenVisit' && node.attr['data-id'] === 'latest')
    assert.match(templates.text(original), /本月最近原文.*打开原文/)
    ui.click(original)
    const detail = new URL(app.navigation.at(-1), 'https://app.test')
    assertStoryRoute(app.navigation.at(-1), 'latest')
    assert.deepEqual(JSON.parse(detail.searchParams.get('filters')), { locationKey: placeA.id, year: 2024, month: 10 })
    if (previous) {
      assert.deepEqual(app.calls.filter(([action, payload]) => action === 'listMoments' && !payload.locationKey)
        .map(([, payload]) => [payload.year, payload.month, payload.skip]), [[2024, 10, 0], [2024, 10, 50]])
    } else {
      assert.equal(app.calls.find(([action]) => action === 'listMapPlaceVisits')[1].month, month)
      assert.equal(cloud.queries.flatMap(query => query.ids || []).includes('later'), false)
    }
    map.onHide()
    map.onUnload()
    await recap.onShow()
    assert.deepEqual([recap.data.viewMode, recap.data.recapYear, recap.data.recapMonth], ['recap', 2024, 10])

    const reopened = app.map()
    reopened.onLoad({ month })
    await reopened.onShow()
    const reopenedUI = mapActions(reopened, templates)
    reopenedUI.click(reopenedUI.button('onOpenPlace'))
    const handoff = app.takeContext()
    app.finishTab()
    recap.applyMomentsContext(await handoff)
    assert.deepEqual([recap.data.locationKey, recap.data.dateYear, recap.data.dateMonth, recap.data.canReturnToRecapAlbum],
      [placeA.id, 2024, 10, true])
  })
}

test('cloud exposes the original latest photo, Live Photo or video cover and only skips signing on opt-in', async () => {
  const none = { ...placeB, latitude: 31 }
  const direct = { ...placeB, latitude: 32 }
  const video = { ...placeB, latitude: 33 }
  const cloud = mockCloud([
    post(placeA, 'older', '2024-10-10', { images: [file('older')] }),
    post(placeA, 'photo', '2024-10-12', { images: [file('photo'), file('second-photo')], livePhotos: [{ cover: file('unused-live') }] }),
    post(placeB, 'live', '2024-10-11', { livePhotos: [{ cover: file('live') }], videoCover: file('unused-video') }),
    post(none, 'none', '2024-10-09'),
    post(direct, 'direct', '2024-10-08', { images: [url('direct')] }),
    post(video, 'video', '2024-10-07', { videoCover: file('video'), videos: [file('not-the-cover')] }),
  ])
  const row = p => [p.latestMomentId, p.latestMomentCoverFileID, p.latestMomentCover]
  const optedIn = await cloud.call('listMapPlaces', { coupleId: 'space', deferCoverUrls: true })
  assert.deepEqual(cloud.signing, [])
  assert.deepEqual(optedIn.places.map(row), [
    ['photo', file('photo'), ''], ['live', file('live'), ''], ['none', '', ''],
    ['direct', url('direct'), url('direct')], ['video', file('video'), ''],
  ])
  assert.equal(optedIn.places[0].id, placeA.id)
  assert.equal(optedIn.places[0].latitude, placeA.latitude)
  assert.equal(optedIn.places[0].momentCount, 2)
  assert.equal(optedIn.places.at(-1).latestMomentHasVideo, true)

  const legacy = await cloud.call('listMapPlaces')
  const latestFileIDs = [file('photo'), file('live'), file('video')]
  assert.deepEqual(cloud.signing, [latestFileIDs])
  assert.deepEqual(legacy.places.map(p => p.latestMomentCover), [url('photo'), url('live'), '', url('direct'), url('video')])
  cloud.setSigner(() => ({ fileList: [{ fileID: file('photo'), status: -1, tempFileURL: url('invalid') }] }))
  assert.deepEqual((await cloud.call('listMapPlaces')).places.map(row), optedIn.places.map(row))
  cloud.setSigner(() => { throw new Error('mock signing failure') })
  assert.deepEqual((await cloud.call('listMapPlaces')).places.map(row), optedIn.places.map(row))
  assert.deepEqual(cloud.signing, [latestFileIDs, latestFileIDs, latestFileIDs])
  assert.deepEqual(cloud.warnings, [['resolveFileUrls', 'mock signing failure']])
})

test('footprint connects the real cloud result, store, single-file resolver and selected story', async () => {
  const cloud = mockCloud([
    post(placeA, 'first', '2024-10-12', { images: [file('first'), file('unused')] }),
    post(placeB, 'second', '2024-10-11', { images: [file('second')] }),
  ])
  cloud.setSigner(() => { throw new Error('mock signing failure') })
  const app = mount(cloud.call)
  const map = app.map()
  map.onLoad()
  await map.onShow()
  await flush()
  assert.deepEqual(app.calls, [['listMapPlaces', { coupleId: 'space', deferCoverUrls: true, versioned: true, mapProtocol: 2 }]])
  assert.deepEqual(app.signing, [[file('first')]])
  assert.deepEqual(cloud.signing, [])
  assert.equal(map.data.selectedPlace.latestCover, url('first'))
  map.onSelectMapPlace({ detail: { id: placeB.id } })
  await flush()
  assert.deepEqual(app.signing, [[file('first')], [file('second')]])
  assert.equal(map.data.selectedPlace.latestCover, url('second'))
  map.onTapStory()
  app.finishDetail()
  map.onHide()
  await map.onShow()
  map.onTapPlace(tap(placeA.id))
  await flush()
  assert.equal(map.data.selectedPlace.latestCover, url('first'))
  assert.equal(app.signing.length, 2, 'reselection reuses the existing media cache')
  map.onOpenPlace()
  assert.deepEqual(app.contexts, [{ locationKey: placeA.id, label: placeA.name }])
  assertStoryRoute(app.navigation[0], 'second')
  assert.deepEqual(app.navigation.slice(1), ['/pages/moments/moments'])
})

test('late cover results respect both the selected place and its latest moment across refresh and unload', async () => {
  let data = places(story(placeA, 'a'), story(placeB, 'b-old'))
  const pending = new Map()
  const app = mount(async action => {
    assert.equal(action, 'listMapPlaces')
    return data
  }, ([id]) => {
    const request = deferred()
    pending.set(id, request)
    return request.promise
  })
  const map = app.map()
  const finish = async (name) => {
    await flush()
    pending.get(file(name)).resolve(tempURLs([file(name)]))
    await flush()
  }
  await map.onShow()
  await flush()
  map.onTapPlace(tap(placeB.id))
  await finish('a')
  assert.equal(map.data.selectedPlaceId, placeB.id)
  assert.equal(map.data.selectedPlace.latestCover, '')
  data = places(story(placeA, 'a'), story(placeB, 'b-new'))
  await map.refresh()
  await finish('b-new')
  await finish('b-old')
  assert.equal(map.data.selectedPlace.latestMomentId, 'b-new')
  assert.equal(map.data.selectedPlace.latestCover, url('b-new'))

  data = places({ ...story(placeB, 'b-new'), latestMomentCoverFileID: file('edited') })
  await map.refresh()
  data = places({ ...story(placeB, 'b-new'), latestMomentCoverFileID: file('edited-again') })
  await map.refresh()
  await finish('edited-again')
  await finish('edited')
  assert.equal(map.data.selectedPlace.latestCover, url('edited-again'))

  data = places(story(placeB, 'before-space-change'))
  await map.refresh()
  await flush()
  app.changeSpace('other')
  await finish('before-space-change')
  assert.equal(map.data.selectedPlace.latestCover, '')

  data = places(story(placeB, 'before-unload'))
  await map.refresh()
  await flush()
  map.onUnload()
  await finish('before-unload')
  assert.equal(map.data.selectedPlace.latestCover, '')
  assert.deepEqual(app.toasts, [])
})

test('old cloud URLs and raw cover fields work, and an old empty cover recovers via the selected detail', async () => {
  const alias = { ...placeA, latestMomentId: 'alias', latestMomentCover: '', latestMomentCoverUrl: url('alias') }
  const raw = { ...placeB, latestMomentId: 'raw', latestMomentCover: file('raw') }
  let data = places(alias, raw)
  const app = mount(async (action, payload) => {
    if (action === 'listMapPlaces') return data
    assert.equal(action, 'getMoment')
    assert.equal(payload.momentId, 'blank')
    return { id: 'blank', location: placeB, videos: [file('video')], videoCover: file('video-cover') }
  })
  const map = app.map()
  await map.onShow()
  assert.equal(map.data.selectedPlace.latestCover, url('alias'))
  assert.deepEqual(app.signing, [])
  map.onTapPlace(tap(placeB.id))
  await flush()
  assert.equal(map.data.selectedPlace.latestCover, url('raw'))

  data = places({ ...placeB, latestMomentId: 'blank', latestMomentCover: '' })
  await map.refresh()
  await flush()
  assert.equal(map.data.selectedPlace.latestCover, url('video-cover'))
  assert.equal(map.data.selectedPlace.latestHasVideo, true)
  assert.deepEqual(app.calls.filter(([action]) => action !== 'listMapPlaces'), [['getMoment', { coupleId: 'space', momentId: 'blank' }]])
  assert.deepEqual(app.signing, [[file('raw')], [file('video-cover')]])

  data = places({ ...placeB, latestMomentId: 'empty', latestMomentCover: '', latestMomentCoverFileID: '' })
  await map.refresh()
  await flush()
  assert.equal(map.data.selectedPlace.latestCover, '')
  assert.equal(app.calls.filter(([action]) => action === 'getMoment').length, 1)
  assert.equal(app.signing.length, 2)
})

test('missing legacy stories use the exact selected location and ignore late detail or list results', async () => {
  const detail = deferred()
  const lookup = deferred()
  const latestB = { id: 'real-b', location: { latitude: '30', longitude: '120' }, images: [file('real-b')] }
  const wrong = { id: 'nearby', location: { ...placeB, latitude: 30.00005 }, images: [file('nearby')] }
  let data = places({ ...placeA, latestMomentId: 'detail-a' }, placeB)
  const app = mount(async (action, payload) => {
    if (action === 'listMapPlaces') return data
    if (action === 'getMoment') return detail.promise
    assert.equal(action, 'listMoments')
    if (payload.locationKey === placeB.id) return [wrong]
    if (payload.locationKey === placeA.id) return lookup.promise
    if (!payload.skip) return { items: [wrong], hasMore: true }
    return { items: [latestB], hasMore: false }
  })
  const map = app.map()
  await map.onShow()
  map.onTapPlace(tap(placeB.id))
  await flush()
  assert.equal(map.data.selectedPlace.latestMomentId, 'real-b')
  assert.equal(map.data.selectedPlace.latestCover, url('real-b'))
  detail.resolve({ id: 'detail-a', location: placeA, images: [file('late-detail')] })
  await flush()
  assert.equal(map.data.selectedPlace.latestMomentId, 'real-b')
  data = places(placeA, story(placeB, 'fresh-b'))
  await map.refresh()
  map.onTapPlace(tap(placeA.id))
  map.onTapPlace(tap(placeB.id))
  lookup.resolve([{ id: 'late-list', location: placeA, images: [file('late-list')] }])
  await flush()
  assert.equal(map.data.selectedPlace.latestMomentId, 'fresh-b')
  assert.deepEqual(app.signing, [[file('real-b')], [file('fresh-b')]])
  assert.deepEqual(app.calls.filter(([action]) => action === 'listMoments').map(([, payload]) => payload), [
    { coupleId: 'space', limit: 1, skip: 0, locationKey: placeB.id },
    { coupleId: 'space', limit: 50, skip: 0 }, { coupleId: 'space', limit: 50, skip: 1 },
    { coupleId: 'space', limit: 1, skip: 0, locationKey: placeA.id },
  ])
})

test('failed media signing leaves the story usable and reselection retries only its cover', async () => {
  let healthy = false
  const app = mount(async action => {
    if (action === 'listMapPlaces') return places(story(placeA, 'retry'), story(placeB, 'untouched'))
    assert.equal(action, 'resolveMediaUrls')
    throw new Error('mock fallback signing failure')
  }, ids => healthy ? tempURLs(ids) : { fileList: [] })
  const map = app.map()
  await map.onShow()
  await flush()
  assert.equal(map.data.selectedPlace.latestCover, '')
  map.onTapStory()
  assert.equal(app.navigation.length, 1)
  assertStoryRoute(app.navigation[0], 'retry')
  assert.deepEqual(app.calls.at(-1), ['resolveMediaUrls', { coupleId: 'space', fileIDs: [file('retry')] }])
  assert.deepEqual(app.signing, [[file('retry')], [file('retry')]])
  assert.deepEqual(app.toasts, [])

  healthy = true
  map.onTapPlace(tap(placeA.id))
  await flush()
  assert.equal(map.data.selectedPlace.latestCover, url('retry'))
  assert.deepEqual(app.signing.at(-1), [file('retry')])
})

test('a failed legacy story lookup preserves the cover already in the response', async () => {
  const app = mount(async action => {
    if (action === 'listMapPlaces') return places({ ...placeA, latestMomentCoverUrl: file('known') })
    assert.equal(action, 'listMoments')
    throw new Error('mock list failure')
  })
  const map = app.map()
  await map.refresh()
  await flush()
  assert.equal(map.data.selectedPlace.latestCover, url('known'))
  assert.deepEqual(app.signing, [[file('known')]])
})

test('a detail moved away from the selected location cannot supply its cover', async () => {
  const app = mount(async action => action === 'listMapPlaces'
    ? places({ ...placeA, latestMomentId: 'moved', latestMomentCover: '' })
    : { id: 'moved', location: placeB, images: [file('moved')] })
  const map = app.map()
  await map.refresh()
  await flush()
  assert.equal(map.data.selectedPlaceId, placeA.id)
  assert.equal(map.data.selectedPlace.latestCover, '')
  assert.deepEqual(app.signing, [])
})

test('#51 回忆足迹使用延迟取链协议，按选中站兼容历史直链和故事列表', async () => {
  const cloud = mockCloud([
    post(placeA, 'latest-a', '2024-10-12', { images: [file('latest-a')] }),
    post(placeB, 'latest-b', '2024-10-11', { images: [file('latest-b')] }),
  ])
  const legacy = { ...placeA, latestMomentId: 'legacy-a', latestMomentCoverUrl: url('legacy-a') }
  let data
  const app = mount(async (action, payload) => {
    if (action === 'listMapPlaces') return data || cloud.call(action, payload)
    assert.equal(action, 'listMoments')
    return [{ id: 'legacy-b', location: placeB, images: [file('legacy-b')], content: '历史回忆' }]
  })
  const moments = app.moments()
  const embedded = moments.embeddedMap
  moments.pageVisible = true
  moments.likeOwner = moments.currentLikeOwner()
  moments.setData({ bootState: 'ready', viewMode: 'map', embeddedMapActivated: true })
  await flush()
  assert.deepEqual(app.calls, [['listMapPlaces', { coupleId: 'space', deferCoverUrls: true, versioned: true, mapProtocol: 2 }]])
  assert.deepEqual(cloud.signing, [])
  assert.deepEqual(app.signing, [[file('latest-a')]])
  assert.equal(embedded.data.mapCoverUrl, url('latest-a'))
  embedded.onTapMapPlace(tap(placeB.id))
  await flush()
  assert.equal(embedded.data.mapCoverUrl, url('latest-b'))
  assert.deepEqual(app.signing, [[file('latest-a')], [file('latest-b')]])

  data = places(legacy, placeB)
  await embedded.loadMap()
  await flush()
  assert.equal(embedded.data.mapCoverUrl, url('legacy-b'))
  embedded.onTapMapPlace(tap(placeA.id))
  assert.equal(embedded.data.mapCoverUrl, url('legacy-a'))
  embedded.onSelectMapPlace({ detail: { id: placeB.id } })
  await flush()
  assert.equal(embedded.data.mapCoverUrl, url('legacy-b'))
  assert.equal(embedded.data.selectedMapPlace.latestMomentContent, '历史回忆')
  embedded.onTapMapStory()
  assert.equal(app.navigation.length, 1)
  assertStoryRoute(app.navigation[0], 'legacy-b')
})


test('cold-open offline offers retry, reconnect loads the map and inactive sessions do not query', async () => {
  const app = mount(async () => places(story(placeA, 'first')))
  const map = app.map()
  map.onLoad()
  app.setReadiness('offline')
  await map.onShow()
  assert.equal(map.data.loading, false)
  assert.match(map.data.loadError, /连不上/)
  assert.equal(app.calls.length, 0)
  app.setReadiness('ready')
  await map.refresh()
  assert.equal(map.data.loadError, '')
  assert.equal(map.data.selectedPlaceId, placeA.id)
  assert.equal(app.calls.length, 1)
  app.setReadiness('redirecting')
  await map.refresh()
  assert.equal(map.data.loading, false)
  assert.equal(map.data.loadError, '')
  assert.equal(app.calls.length, 1)
})

test('独立地图的站点故事缺少回忆 ID 时，卡片打开所选站点的回忆列表', async () => {
  const app = mount(async action => {
    if (action === 'listMapPlaces') return places(story(placeA, 'first'), placeB)
    assert.equal(action, 'listMoments')
    return { items: [], hasMore: false }
  })
  const map = app.map()
  await map.onShow()
  map.onSelectMapPlace({ detail: { id: placeB.id } })
  await flush()
  assert.equal(map.data.selectedPlace.latestMomentId, undefined)
  assert.equal(map.data.placeCount, 2)
  assert.equal(map.data.mapOverview, false)

  const { renderPage, byClass } = compileMapTemplates()
  tapMapNode(map, byClass(renderPage(map.data), 'story-card'))
  assert.deepEqual(app.navigation, ['/pages/moments/moments'])
  const context = app.takeContext()
  app.finishTab()
  const { locationKey, label } = await context
  assert.deepEqual({ locationKey, label }, { locationKey: placeB.id, label: placeB.name })

  map.onTapPlace(tap(placeA.id))
  map.onTapStory()
  assertStoryRoute(app.navigation.at(-1), 'first')

  const markup = fs.readFileSync(path.join(root, 'miniprogram/subpages/map/map.wxml'), 'utf8')
  assert.match(markup, /wx:if="{{!selectedPlace\.latestMomentId}}">最近回忆暂不可用<\/text>/)
  assert.match(markup, /catchtap="onOpenPlace"[^>]*>[^<]*查看全部回忆/)
})

test('旧版空故事在同一批足迹中只补查一次，刷新后可以找到新回忆', async () => {
  const pending = deferred()
  let latest = null
  const app = mount(async (action, payload) => {
    if (action === 'listMapPlaces') return places(placeA, story(placeB, 'second'))
    assert.equal(action, 'listMoments')
    if (payload.locationKey && latest) return { items: [latest], hasMore: false }
    if (payload.locationKey) return pending.promise
    return { items: [], hasMore: false }
  })
  const lookups = () => app.calls.filter(([action]) => action === 'listMoments').map(([, payload]) => payload.locationKey)
  const map = app.map()
  await map.onShow()
  map.onTapPlace(tap(placeB.id))
  map.onTapPlace(tap(placeA.id))
  await flush()
  assert.deepEqual(lookups(), [placeA.id], '切回仍在查询的站点时复用请求')

  pending.resolve({ items: [], hasMore: false })
  await flush()
  map.onTapPlace(tap(placeB.id))
  map.onTapPlace(tap(placeA.id))
  await flush()
  assert.deepEqual(lookups(), [placeA.id, undefined], '空结果也避免再次扫描')
  assert.equal(map.data.selectedPlace.latestMomentId, undefined)

  latest = { id: 'new-first', location: placeA, content: '新回忆' }
  await map.refresh()
  await flush()
  assert.deepEqual(lookups(), [placeA.id, undefined, placeA.id])
  assert.equal(map.data.selectedPlace.latestContent, '新回忆')
  map.onTapStory()
  assertStoryRoute(app.navigation.at(-1), 'new-first')
})

test('旧版故事兼容查询失败后，切回站点仍可补查', async () => {
  let available = false
  const app = mount(async (action, payload) => {
    if (action === 'listMapPlaces') return places(placeA, story(placeB, 'second'))
    assert.equal(action, 'listMoments')
    if (!available) throw new Error('mock temporary lookup failure')
    assert.equal(payload.locationKey, placeA.id)
    return { items: [{ id: 'recovered', location: placeA }], hasMore: false }
  })
  const map = app.map()
  await map.onShow()
  await flush()
  assert.equal(map.data.selectedPlace.latestMomentId, undefined)
  available = true
  map.onTapPlace(tap(placeB.id))
  map.onTapPlace(tap(placeA.id))
  await flush()
  assert.equal(map.data.selectedPlace.latestMomentId, 'recovered')
  assert.equal(app.calls.filter(([action]) => action === 'listMoments').length, 3)
})

test('站点筛选失败后清除待交接状态，弱网返回后恢复原站点和视图', async () => {
  let data = places(story(placeA, 'first'), story(placeB, 'second'))
  const app = mount(async () => data)
  const map = app.map()
  map.onLoad()
  await map.onShow()
  map.onTapPlace(tap(placeB.id))
  map.onOpenPlace()
  map.onOpenPlace()
  assert.equal(app.navigation.length, 1)
  app.finishTab(true)
  assert.equal(app.takeContext(), null)
  assert.match(app.toasts[0], /未能打开本站回忆/)

  map.onOpenPlace()
  assert.deepEqual(app.contexts.at(-1), { locationKey: placeB.id, label: placeB.name })
  const context = app.takeContext()
  app.finishTab()
  assert.equal((await context).locationKey, placeB.id)
  map.onUnload()
  const reopened = app.map()
  reopened.onLoad()
  app.setReadiness('offline')
  await reopened.onShow()
  assert.match(reopened.data.loadError, /连不上/)
  app.setReadiness('ready')
  await reopened.refresh()
  assert.equal(reopened.data.selectedPlaceId, placeB.id)
  assert.equal(reopened.data.mapOverview, false)

  app.setReadiness('offline')
  await reopened.refresh()
  assert.equal(reopened.data.selectedPlaceId, placeB.id)
  assert.equal(reopened.data.placeCount, 2)
  assert.match(reopened.data.loadError, /连不上/)

  app.setReadiness('ready')
  data = places(story(placeA, 'first'))
  await reopened.refresh()
  assert.equal(reopened.data.selectedPlaceId, placeA.id)
  assert.equal(reopened.data.mapOverview, true)
})

test('独立足迹手动滑走后再点同一标记，地点列表重新滚回，切站时忽略旧滚动', async () => {
  const app = mount(async () => places(story(placeA, 'first'), story(placeB, 'second')))
  const map = app.map()
  await map.onShow()
  const setData = map.setData
  const scrollTargets = [], rendered = []
  map.setData = (patch, callback) => {
    const previous = map.data.selectedChipId
    setData(patch)
    if (previous !== map.data.selectedChipId && map.data.selectedChipId) scrollTargets.push(map.data.selectedChipId)
    if (callback) rendered.push(callback)
  }
  const tapMarker = id => map.onSelectMapPlace({ detail: { id } })
  tapMarker(placeB.id)
  await flush()
  // Manual scrolling leaves the scroll-into-view binding unchanged.
  tapMarker(placeB.id)
  rendered.shift()?.()
  assert.deepEqual(scrollTargets, ['place-chip-1', 'place-chip-1'])

  tapMarker(placeB.id)
  tapMarker(placeA.id)
  rendered.shift()?.()
  assert.deepEqual(scrollTargets, ['place-chip-1', 'place-chip-1', 'place-chip-0'])
  assert.equal(map.data.selectedPlaceId, placeA.id)
  assert.equal(map.data.selectedPlace.id, placeA.id)
  await flush()
  assert.deepEqual(app.signing, [[file('first')], [file('second')]])
})

function mountPlaceRoundTrip({ failMap = false, dropPlace = false, holdVisit = false } = {}) {
  const templates = compileMapTemplates()
  const a = { ...placeA, name: '合成同名地点', address: '甲区', latestMomentId: 'trip-a', latestMomentCoverFileID: '' }
  const b = { ...placeB, name: a.name, address: '乙区', latestMomentId: 'trip-b-new', latestMomentCoverFileID: '', momentCount: 3 }
  const visits = [
    { id: b.latestMomentId, momentDate: '2024-10-03', content: '乙区最近' },
    { id: 'trip-b-middle', momentDate: '2024-10-02', content: '乙区旧列表' },
    { id: 'trip-b-first', momentDate: '2024-10-01', content: '乙区首次' },
  ]
  const held = deferred()
  const started = deferred()
  const visitHeld = deferred()
  const visitStarted = deferred()
  let visitReads = 0
  let returning = false
  const app = mount(async (action, payload) => {
    if (action === 'listMapPlaces') {
      if (returning) {
        started.resolve()
        await held.promise
        if (failMap) throw new Error('合成返页失败')
        if (dropPlace) return { ...places(a), mapProtocol: 2, timelineVersion: 2 }
      }
      return payload.expectedTimelineVersion === 1 ? { mapProtocol: 2, timelineVersion: 1, unchanged: true }
        : { ...places(a, b), mapProtocol: 2, timelineVersion: 1 }
    }
    if (action === 'listMapPlaceVisits') {
      assert.equal(payload.placeId, b.id)
      const old = holdVisit && ++visitReads === 1
      if (old) {
        visitStarted.resolve()
        await visitHeld.promise
      }
      return { first: visits.at(-1), recent: old ? visits.map(visit => ({ ...visit, content: '离页前的旧回执' })) : visits,
        total: 3, timelineVersion: 1 }
    }
    if (action === 'getMomentsBriefStats') return { total: 4 }
    if (action === 'getOnThisDayMoments') return { items: [], total: 0 }
    assert.equal(action, 'listMoments')
    const items = (!payload.locationKey || payload.locationKey === b.id
      ? visits.map(visit => ({ ...visit, location: b })) : []).concat(!payload.locationKey
      ? [{ id: a.latestMomentId, momentDate: '2024-10-01', location: a }] : [])
    return { items, total: items.length, hasMore: false }
  })
  return { templates, app, a, b, held, started, visitHeld, visitStarted, holdReturn: () => { returning = true } }
}

test('第294轮足迹：地图选站后直接打开最近回忆原文', async t => {
  async function setup() {
    const { templates, app, a, b } = mountPlaceRoundTrip()
    const page = app.map()
    const actions = mapActions(page, templates)
    await page.onShow()
    page.onSelectMapPlace({ detail: { id: b.id } })
    await flush()
    return { templates, app, page, actions, a, b }
  }

  const before = await setup()
  await before.actions.click(before.actions.menu('revisit-toggle'))
  const latestVisit = before.templates.nodes(before.actions.find('revisit'))
    .find(node => node.attr?.bindtap === 'onOpenVisit' && node.attr['data-id'] === before.b.latestMomentId)
  before.actions.click(latestVisit)
  assertStoryRoute(before.app.navigation[0], before.b.latestMomentId)
  assert.deepEqual(before.app.calls.map(([action]) => action), ['listMapPlaces', 'listMapPlaceVisits'])
  t.diagnostic('原到访路径：选站后 2 次点击、1 次到访读取，打开本站最近原文')

  const { app, page, actions, a, b } = await setup()
  const oldEntry = actions.find('story-card')
  assert.ok(oldEntry, '地图选站后应直接提供最近原文入口')
  assert.match(oldEntry.attr.ariaLabel, /乙区/)
  page.onSelectMapPlace({ detail: { id: a.id } })
  actions.click(oldEntry)
  assert.deepEqual(app.navigation, [])
  const otherEntry = actions.find('story-card')
  actions.click(actions.find('footprint-all'))
  actions.click(otherEntry)
  assert.equal(actions.find('story-card').attr.bindtap, 'onTapStory')
  assert.deepEqual(app.navigation, [])
  page.onSelectMapPlace({ detail: { id: b.id } })
  actions.click(actions.find('story-card'))
  assert.equal(app.navigation.length, 1)
  assertStoryRoute(app.navigation[0], b.latestMomentId)
  assert.equal(actions.find('revisit'), undefined)
  assert.deepEqual(app.scrolls, [])
  assert.deepEqual(app.calls.map(([action]) => action), ['listMapPlaces'])
  t.diagnostic('地图直达路径：选站后 1 次点击、0 次到访读取，打开相同原文')
})

for (const scenario of ['同版', '统计失败', '原站消失', '账号往返', '先换站']) {
  test(`第170轮独立足迹地点往返：${scenario}`, async t => {
    const { templates, app, a, b, held, started, holdReturn } = mountPlaceRoundTrip({
      failMap: scenario === '统计失败', dropPlace: scenario === '原站消失',
    })
    const source = app.map()
    const actions = mapActions(source, templates)
    source.onLoad()
    await source.onShow()
    actions.pick(b)
    await actions.click(actions.find('revisit-toggle'))
    source.onPageScroll?.({ scrollTop: 620 })
    actions.click(actions.find('revisit__all'))
    assert.equal(app.tabRequests.length, 1)
    app.finishTab()
    source.onUnload()
    const timeline = app.moments()
    await timeline.onShow()
    assert.equal(timeline.data.locationKey, b.id)
    const filtered = templates.nodes(templates.renderMoments(timeline.data)).filter(node => node.attr?.bindtap === 'onTapScene')
    assert.equal(filtered.length, 3)
    timeline.onHide()

    if (scenario === '账号往返') {
      app.changeAccount('partner')
      app.changeAccount('owner')
    }
    holdReturn()
    const returned = app.map()
    const back = mapActions(returned, templates)
    returned.onLoad()
    const show = returned.onShow()
    try {
      await started.promise
      await flush()
      const pending = {
        stations: returned.data.placeCount, selected: returned.data.selectedPlaceId,
        chip: back.find('place-chips')?.attr.scrollIntoView ?? '', overview: returned.data.mapOverview,
        records: returned.data.revisit?.records.length ?? 0,
        showedOldRecord: /乙区旧列表/.test(back.panelText()),
        showsRefresh: /正在更新足迹/.test(templates.text(templates.renderPage(returned.data))),
        scrolls: structuredClone(app.scrolls),
      }
      t.diagnostic(`地图回包前 ${JSON.stringify(pending)}`)
      if (scenario === '账号往返') {
        assert.equal(pending.stations, 0)
        assert.deepEqual(pending.scrolls, [])
      } else {
        assert.deepEqual(pending, { stations: 2, selected: b.id, chip: 'place-chip-1', overview: false,
          records: 1, showedOldRecord: true, showsRefresh: true, scrolls: [{ scrollTop: 620, duration: 0 }] })
        if (scenario === '先换站') back.pick(a)
      }
    } finally {
      held.resolve()
      await show
      await flush()
    }
    const fallsBack = ['原站消失', '账号往返', '先换站'].includes(scenario)
    assert.equal(app.calls.filter(([action]) => action === 'listMapPlaceVisits').length, 1, '同版保留已确认的到访，不另查')
    assert.equal(returned.data.selectedPlaceId, (fallsBack ? a : b).id)
    assert.equal(Boolean(back.find('revisit')), !fallsBack)
    assert.equal(/显示上次足迹.*重试/.test(templates.text(back.button('refresh'))), scenario === '统计失败')
  })
}

test('第170轮独立足迹地点往返：旧到访晚回不覆盖返页读到的列表，换站取消旧滚动', async t => {
  const { templates, app, a, b, visitStarted, visitHeld } = mountPlaceRoundTrip({ holdVisit: true })
  const source = app.map()
  const actions = mapActions(source, templates)
  source.onLoad()
  await source.onShow()
  actions.pick(b)
  const old = actions.click(actions.find('revisit-toggle'))
  await visitStarted.promise
  source.onPageScroll({ scrollTop: 620 })
  try {
    actions.click(actions.find('revisit__all'))
    app.finishTab()
    source.onUnload()
    const timeline = app.moments()
    await timeline.onShow()
    timeline.onHide()

    const returned = app.map()
    const back = mapActions(returned, templates)
    const afterRender = []
    const setData = returned.setData
    returned.setData = (patch, done) => { setData(patch); if (done) afterRender.push(done) }
    returned.onLoad()
    await returned.onShow()
    await flush()
    assert.match(back.panelText(), /乙区旧列表/)
    assert.equal(app.calls.filter(([action]) => action === 'listMapPlaceVisits').length, 2)
    visitHeld.resolve()
    await old
    assert.doesNotMatch(back.panelText(), /离页前的旧回执/)
    assert.ok(afterRender.length)
    back.pick(a)
    back.pick(b)
    afterRender.forEach(done => done())
    assert.deepEqual(app.scrolls, [])
    assert.equal(returned.data.selectedPlaceId, b.id)
    assert.equal(back.find('revisit'), undefined)
    t.diagnostic('旧到访补写=0，换站往返后的旧滚动调用=0')
  } finally {
    visitHeld.resolve()
    await old
  }
})

test('第170轮内嵌足迹地点往返：统计在途时显示上次地点，恢复横滑与纵向位置', async t => {
  const { templates, app, b, held, started, holdReturn } = mountPlaceRoundTrip()
  const page = app.moments()
  const embedded = page.embeddedMap
  const renderHost = () => templates.renderMoments(page.data)
  const renderEmbedded = () => templates.renderEmbeddedMap({ ...embedded.properties, ...embedded.data })
  const find = handler => templates.nodes(renderEmbedded()).find(node => node.attr?.bindtap === handler)
  const mode = target => templates.nodes(renderHost()).find(node => node.attr?.['data-mode'] === target)
  const clickHost = node => tapMapNode(page, node)
  const click = node => tapMapNode(embedded, node)
  await page.onShow()
  clickHost(mode('map'))
  await flush()
  click(templates.nodes(renderEmbedded()).find(node => node.attr?.bindtap === 'onTapMapPlace' && node.attr['data-id'] === b.id))
  page.onPageScroll({ scrollTop: 540 })
  click(find('onOpenMapPlace'))
  await flush()
  const label = templates.text(templates.byClass(renderHost(), 'context-filter'))
  assert.equal(page.data.locationKey, b.id)
  page.onPageScroll({ scrollTop: 130 })
  holdReturn()
  clickHost(mode('map'))
  try {
    await started.promise
    await flush()
    const selected = templates.nodes(renderEmbedded()).find(node => node.attr?.bindtap === 'onTapMapPlace' && node.attr.class.includes('is-on'))
    const pending = { selected: selected?.attr['data-id'], stations: embedded.data.mapPlaceCount, overview: embedded.data.mapOverview,
      chip: templates.byClass(renderEmbedded(), 'map-place-chips')?.attr.scrollIntoView ?? '',
      showsRefresh: /正在翻看足迹/.test(templates.text(renderEmbedded())), scrolls: structuredClone(app.scrolls) }
    t.diagnostic(`地点标签=${label}；地图回包前 ${JSON.stringify(pending)}`)
    assert.deepEqual(pending, { selected: b.id, stations: 2, overview: false, chip: 'embedded-place-1',
      showsRefresh: true, scrolls: [{ scrollTop: 540, duration: 0 }] })
    assert.match(label, /合成同名地点.*乙区/)
  } finally {
    held.resolve()
    await flush()
  }
  assert.equal(embedded.data.selectedMapPlaceId, b.id)
  assert.doesNotMatch(templates.text(renderEmbedded()), /正在翻看足迹/)
})

test('第170轮内嵌足迹地点往返：快速切离后，旧滚动和重排的地图回包都不回写', async t => {
  const { templates, app, b, held, started, holdReturn } = mountPlaceRoundTrip({ dropPlace: true })
  const page = app.moments()
  const embedded = page.embeddedMap
  const findHost = predicate => templates.nodes(templates.renderMoments(page.data)).find(node => node.attr && predicate(node.attr))
  const find = predicate => templates.nodes(templates.renderEmbeddedMap({ ...embedded.properties, ...embedded.data })).find(node => node.attr && predicate(node.attr))
  const tapTab = mode => tapMapNode(page, findHost(attr => attr['data-mode'] === mode))
  await page.onShow()
  tapTab('map')
  await flush()
  tapMapNode(embedded, find(attr => attr.bindtap === 'onTapMapPlace' && attr['data-id'] === b.id))
  page.onPageScroll({ scrollTop: 540 })
  tapMapNode(embedded, find(attr => attr.bindtap === 'onOpenMapPlace'))
  await flush()
  page.onPageScroll({ scrollTop: 130 })
  const afterRender = []
  const setData = page.setData
  page.setData = (patch, done) => { setData(patch); if (done) afterRender.push(done) }
  holdReturn()
  tapTab('map')
  try {
    await started.promise
    assert.deepEqual(app.scrolls, [])
    tapTab('timeline')
    afterRender.forEach(done => done())
    assert.ok(afterRender.length)
    assert.deepEqual(app.scrolls.map(({ scrollTop, duration }) => [scrollTop, duration]), [[130, 0]], '只恢复显式切回的时间线位置')
  } finally {
    held.resolve()
    await flush()
  }
  assert.deepEqual(app.scrolls.map(({ scrollTop, duration }) => [scrollTop, duration]), [[130, 0]], '迟到的地图结果不得追加滚动')
  assert.equal(page.data.viewMode, 'timeline')
  assert.equal(page.data.locationKey, b.id)
  assert.equal(embedded.data.selectedMapPlaceId, b.id)
  assert.equal(embedded.data.mapPlaceCount, 2)
  t.diagnostic('时间线恢复 130px，离开后的地图额外回写和滚动均为 0')
})

test('横滑选站后在地点列表下方打开本站回忆，返回仍能找到该站和它的故事', async () => {
  const stations = Array.from({ length: 12 }, (_, index) => story({
    ...placeB, id: `${30 + index}.0000,120.0000`, latitude: 30 + index, name: `第 ${index + 1} 站`,
  }, `station-${index + 1}`))
  const selected = stations.at(-1)
  const app = mount(async action => {
    assert.equal(action, 'listMapPlaces')
    return places(...stations)
  })
  const map = app.map()
  const templates = compileMapTemplates()
  const actions = mapActions(map, templates)
  map.onLoad()
  await map.onShow()
  actions.pick(selected)
  assert.equal(map.data.selectedChipId, '', 'a chip that the user scrolled to should stay in place')
  const tree = templates.renderPage(map.data)
  const nodes = templates.nodes(tree)
  const entry = templates.byClass(tree, 'place-memories')
  const position = name => nodes.indexOf(templates.byClass(tree, name))
  assert.equal(entry.tag, 'wx-button')
  assert.ok(position('place-chips') < nodes.indexOf(entry), 'the entry follows the station list')
  assert.ok(nodes.indexOf(entry) > position('story-card__media'), 'the primary entry follows the story cover')
  actions.click(entry)
  const context = app.takeContext()
  app.finishTab()
  const { locationKey, label } = await context
  assert.deepEqual({ locationKey, label }, { locationKey: selected.id, label: selected.name })
  map.onUnload()

  const reopened = app.map()
  reopened.onLoad()
  await reopened.onShow()
  assert.equal(reopened.data.selectedChipId, 'place-chip-11')
  assert.equal(reopened.data.selectedPlaceId, selected.id)
  reopened.onTapStory()
  assertStoryRoute(app.navigation.at(-1), 'station-12')
  app.finishDetail()
  await reopened.onShow()
  await flush()
  assert.equal(reopened.data.selectedChipId, 'place-chip-11')
  assert.deepEqual(app.calls, Array.from({ length: 3 }, () => [
    'listMapPlaces', { coupleId: 'space', deferCoverUrls: true, versioned: true, mapProtocol: 2 },
  ]))
  assert.deepEqual(app.signing, [[file('station-1')], [file('station-12')]])
})

test('独立足迹给同名地点补充可见地址，选中后仍按地点 ID 打开回忆', async () => {
  const shanghai = { ...placeA, name: '万达广场', address: '上海市' }
  const suzhou = { ...placeB, name: '万达广场', address: '苏州市吴中区' }
  const unknown = { ...placeA, id: '31.0000,120.0000', latitude: 31, longitude: 120, name: '万达广场' }
  const unique = { ...placeB, id: '32.0000,120.0000', latitude: 32, address: '北京市' }
  let data = places(story(shanghai, 'shanghai'), story(suzhou, 'suzhou'), unknown, unique)
  const app = mount(async () => data)
  const map = app.map()
  await map.onShow()
  assert.deepEqual(map.data.places.map(place => place.chipAddress), ['上海市', '苏州市吴中区', '坐标 31.0000，120.0000', ''])

  map.onTapPlace(tap(suzhou.id))
  assert.equal(map.data.selectedPlaceId, suzhou.id)
  map.onOpenPlace()
  assert.deepEqual(app.navigation, ['/pages/moments/moments'])
  assert.deepEqual(app.contexts.at(-1), { locationKey: suzhou.id, label: '万达广场 · 苏州市吴中区' })
  const context = app.takeContext()
  app.finishTab(true)
  assert.equal(await context, null)

  data = places(story(suzhou, 'suzhou'), unique)
  await map.refresh()
  assert.equal(map.data.selectedPlaceId, suzhou.id)
  assert.deepEqual(map.data.places.map(place => place.chipAddress), ['', ''])
})

test('独立足迹等待详情跳转时忽略连点，失败提示后可打开当前站的回忆', async () => {
  const app = mount(async () => places(story(placeA, 'first'), story(placeB, 'second')))
  const map = app.map()
  await map.onShow()
  map.onTapStory()
  map.onTapStory()
  map.onOpenPlace()
  assert.equal(app.navigation.length, 1)
  assertStoryRoute(app.navigation[0], 'first')
  assert.equal(app.takeContext(), null)

  map.onSelectMapPlace({ detail: { id: placeB.id } })
  app.finishDetail(true)
  assert.match(app.toasts[0], /未能打开回忆/)
  assert.equal(map.data.selectedPlaceId, placeB.id)
  map.onTapStory()
  assert.equal(app.navigation.length, 2)
  assertStoryRoute(app.navigation[1], 'second')
  const route = new URL(app.navigation[1], 'https://app.test')
  assert.deepEqual(JSON.parse(route.searchParams.get('filters')), { locationKey: placeB.id })
  app.finishDetail()

  // Returning from detail keeps the selected site and allows another navigation.
  map.onHide()
  await map.onShow()
  map.onOpenPlace()
  map.onTapStory()
  assert.equal(app.navigation.length, 3)
  assert.equal(app.contexts.at(-1).locationKey, placeB.id)
  const context = app.takeContext()
  app.finishTab(true)
  assert.equal(await context, null)
  map.onTapStory()
  assert.equal(app.navigation.length, 4)
  assertStoryRoute(app.navigation[3], 'second')
})

test('从详情返回时，重排后的地点列表仍定位到列表选中的同名站点', async () => {
  const name = '城市滨水文化休闲公园游客服务中心东侧观景平台'
  const first = story({ ...placeA, name, address: '上海市浦东新区滨江大道' }, 'first')
  const selected = story({ ...placeB, name, address: '杭州市滨江区闻涛路' }, 'selected')
  const otherPlaces = Array.from({ length: 8 }, (_, index) => ({ ...placeA, id: `other-${index}` }))
  let result = places(first, selected, ...otherPlaces)
  const app = mount(async () => result)
  const map = app.map()
  await map.onShow()

  map.onTapPlace(tap(selected.id))
  assert.equal(map.data.selectedChipId, '')
  map.onTapStory()
  assertStoryRoute(app.navigation[0], 'selected')
  app.finishDetail()
  map.onHide()

  await map.onShow()
  assert.equal(map.data.selectedChipId, '', 'unchanged list order should not force a scroll')
  result = places(first, ...otherPlaces, selected)
  await map.onShow()
  assert.equal(map.data.selectedPlaceId, selected.id)
  assert.equal(map.data.selectedPlace.address, selected.address)
  assert.equal(map.data.selectedChipId, 'place-chip-9')
  assert.equal(map.data.mapOverview, false)

  map.onOpenPlace()
  const context = app.takeContext()
  app.finishTab()
  assert.equal((await context).locationKey, selected.id)
  map.onUnload()
  const reopened = app.map()
  reopened.onLoad()
  await reopened.onShow()
  assert.equal(reopened.data.selectedPlaceId, selected.id)
  assert.equal(reopened.data.selectedChipId, 'place-chip-9')
})

test('同空间切换账号后，旧足迹不可交接给回忆筛选或在断网时继续显示', async () => {
  const app = mount(async () => places(story(placeA, 'first')))
  const map = app.map()
  await map.onShow()
  app.changeAccount('another-member')
  map.onOpenPlace()
  map.onTapStory()
  assert.deepEqual(app.navigation, [])
  app.setReadiness('offline')
  await map.refresh()
  assert.equal(map.data.empty, true)
  assert.equal(map.data.selectedPlace, null)
  assert.equal(map.data.placeCount, 0)
})

function coverHandlers(map, inTab = false) {
  const relativePath = inTab ? 'subpages/map/components/embedded-map/embedded-map.wxml' : 'subpages/map/map.wxml'
  const markup = fs.readFileSync(path.join(root, 'miniprogram', relativePath), 'utf8')
  const image = markup.match(/<image\s[^>]+class="(?:map-story|story-card)__image(?: [^"]*)?"[^>]*>/)?.[0]
  assert.match(image, /wx:key="\*this"/)
  assert.match(image, /data-cover-attempt="{{item}}"/)
  const error = image.match(/\bbinderror="(\w+)"/)?.[1]
  const actionField = image.match(/data-place-action-revision="{{(\w+)}}"/)?.[1]
  if (!inTab) assert.equal(actionField, 'placeActionRevision')
  const retryTag = markup.match(/<text[^>]*class="(?:map-story|story-card)__retry"[^>]*>/)?.[0]
  assert.match(retryTag, inTab ? /wx:if="{{mapCoverFailed}}"/ : /wx:if="{{coverFailed}}"/)
  const retry = retryTag.match(/\bcatchtap="(\w+)"/)?.[1]
  const attemptField = retryTag.match(/data-cover-attempt="{{(\w+)}}"/)?.[1]
  assert.equal(attemptField, inTab ? 'mapCoverAttempt' : 'coverAttempt')
  assert.ok(error && retry, '封面错误和重试需要各自的模板入口')
  return {
    error(attempt = map.data[attemptField]) {
      map[error]({ currentTarget: { dataset: { coverAttempt: attempt,
        placeActionRevision: actionField ? map.data[actionField] : undefined } } })
    },
    retry() {
      map[retry]({ currentTarget: { dataset: { coverAttempt: map.data[attemptField],
        placeActionRevision: map.data.placeActionRevision } } })
    },
  }
}

test('#50 已知文件反复返回空链接时保留重试，有链接后恢复封面', async () => {
  let available = false
  const app = mount(async action => {
    if (action === 'listMapPlaces') return places(story(placeA, 'first'), story(placeB, 'unused'))
    assert.equal(action, 'resolveMediaUrls')
    return {}
  }, ids => available ? tempURLs(ids) : { fileList: [] })
  const map = app.map()
  await map.refresh()
  await flush()
  const cover = coverHandlers(map)
  assert.equal(map.data.coverFailed, true)
  assert.equal(map.data.selectedPlace.latestCover, '')
  cover.retry()
  await flush()
  assert.equal(map.data.coverFailed, true)
  available = true
  cover.retry()
  await flush()
  assert.equal(map.data.coverFailed, false)
  assert.equal(map.data.selectedPlace.latestCover, url('first'))
  assert.deepEqual(app.signing, Array.from({ length: 5 }, () => [file('first')]))
  assert.deepEqual(app.navigation, [])
})

test('#51 坏图重试保留旧协议原文件，忽略空结果和切站后的迟到图片事件', async () => {
  let available = false
  const app = mount(async action => {
    if (action === 'listMapPlaces') return places(
      { ...placeA, latestMomentId: 'a', latestMomentCover: file('a'), latestMomentCoverUrl: url('expired') },
      story(placeB, 'b'),
    )
    assert.equal(action, 'resolveMediaUrls')
    return {}
  }, ids => available ? tempURLs(ids) : { fileList: [] })
  const moments = app.moments()
  const embedded = moments.embeddedMap
  moments.pageVisible = true
  moments.likeOwner = moments.currentLikeOwner()
  moments.setData({ bootState: 'ready', viewMode: 'map', embeddedMapActivated: true })
  await flush()
  assert.equal(embedded.data.mapCoverUrl, url('expired'))
  assert.deepEqual(app.signing, [])
  const cover = coverHandlers(embedded, true)
  const expiredAttempt = embedded.data.mapCoverAttempt
  cover.error()
  assert.equal(embedded.data.mapCoverFailed, true)
  cover.retry()
  await flush()
  assert.equal(embedded.data.mapCoverUrl, '')
  assert.equal(embedded.data.mapCoverFailed, true)
  assert.deepEqual(app.signing, [[file('a')], [file('a')]])
  available = true
  cover.retry()
  await flush()
  cover.error(expiredAttempt)
  assert.equal(embedded.data.mapCoverUrl, url('a'))
  assert.equal(embedded.data.mapCoverFailed, false)
  const recoveredAttempt = embedded.data.mapCoverAttempt
  embedded.onTapMapPlace(tap(placeB.id))
  await flush()
  cover.error(recoveredAttempt)
  assert.equal(embedded.data.mapCoverUrl, url('b'))
  assert.equal(embedded.data.mapCoverFailed, false)
  assert.deepEqual(app.signing, [[file('a')], [file('a')], [file('a')], [file('b')]])
  assert.deepEqual(app.navigation, [])
})

test('#52 地点重排和故事更新保留选中编号，地点删除后回到默认站', async () => {
  const pending = deferred()
  let result = places(story(placeA, 'a'), story(placeB, 'b'))
  const app = mount(async action => {
    assert.equal(action, 'listMapPlaces')
    return result
  }, ids => ids[0] === file('b') ? pending.promise : tempURLs(ids))
  const moments = app.moments()
  const embedded = moments.embeddedMap
  moments.pageVisible = true
  moments.likeOwner = moments.currentLikeOwner()
  moments.setData({ bootState: 'ready', viewMode: 'map', embeddedMapActivated: true })
  await flush()
  embedded.onTapMapPlace(tap(placeB.id))
  await flush()
  result = places(story(placeB, 'b-first'), story(placeA, 'a'))
  await embedded.loadMap()
  result = places(story(placeA, 'a'), story(placeB, 'b-new'))
  await embedded.loadMap()
  await flush()
  pending.resolve(tempURLs([file('b')]))
  await flush()
  assert.equal(embedded.data.selectedMapPlaceId, placeB.id)
  assert.equal(embedded.data.selectedMapPlace.latestMomentId, 'b-new')
  assert.equal(embedded.data.mapCoverUrl, url('b-new'))
  assert.equal(embedded.data.mapOverview, false)
  result = places(story(placeA, 'a'))
  await embedded.loadMap()
  await flush()
  assert.equal(embedded.data.selectedMapPlaceId, placeA.id)
  assert.equal(embedded.data.mapCoverUrl, url('a'))
  assert.equal(embedded.data.mapOverview, true)
  result = places()
  await embedded.loadMap()
  assert.equal(embedded.data.selectedMapPlaceId, '')
  assert.equal(embedded.data.selectedMapPlace, null)
  assert.equal(embedded.data.mapCoverUrl, '')
})

test('原生图片报错后可单独重签，旧事件不能隐藏重试或另一站的封面', async () => {
  const signed = [url('expired'), url('renewed'), url('second')]
  const app = mount(async action => {
    assert.equal(action, 'listMapPlaces')
    return places(story(placeA, 'first'), story(placeB, 'second'))
  }, ([fileID]) => ({ fileList: [{ fileID, status: 0, tempFileURL: signed.shift() }] }))
  const map = app.map()
  map.onLoad()
  await map.onShow()
  await flush()
  const cover = coverHandlers(map)
  assert.equal(map.data.selectedPlace.latestCover, url('expired'))
  const previousAttempt = map.data.coverAttempt
  cover.error()
  assert.equal(map.data.coverFailed, true)
  cover.retry()
  assert.deepEqual(app.navigation, [])
  assert.equal(map.data.selectedPlace.latestCover, '')
  await flush()
  cover.error(previousAttempt)
  assert.equal(map.data.coverFailed, false)
  assert.equal(map.data.selectedPlace.latestCover, url('renewed'))
  assert.deepEqual(app.signing, [[file('first')], [file('first')]])
  const renewedAttempt = map.data.coverAttempt
  map.onTapStory()
  assert.equal(app.navigation.length, 1)
  assertStoryRoute(app.navigation[0], 'first')
  map.onTapPlace(tap(placeB.id))
  await flush()
  cover.error(renewedAttempt)
  assert.equal(map.data.selectedPlace.latestCover, url('second'))
  assert.equal(map.data.coverFailed, false)
  assert.deepEqual(app.signing, [[file('first')], [file('first')], [file('second')]])
})

test('旧直链若没有原始文件，原位重试会为相同 URL 重新渲染图片', async () => {
  const app = mount(async action => {
    assert.equal(action, 'listMapPlaces')
    return places({ ...placeA, latestMomentId: 'first', latestMomentCover: url('direct'), latestMomentCoverFileID: '' })
  })
  const map = app.map()
  await map.onShow()
  const cover = coverHandlers(map)
  const original = map.data.coverAttempt
  cover.error()
  assert.equal(map.data.coverFailed, true)
  cover.retry()
  assert.notEqual(map.data.coverAttempt, original)
  await flush()
  assert.equal(map.data.coverFailed, false)
  assert.equal(map.data.selectedPlace.latestCover, url('direct'))
  cover.error(original)
  assert.equal(map.data.coverFailed, false)
  assert.deepEqual(app.signing, [])
})

test('#54 首屏和查看全部适配跨城点，选中站使用聚焦视口，标记编号保持稳定', async () => {
  const placeA = { id: '31.2300,121.4700', name: '上海', latitude: 31.23, longitude: 121.47, momentCount: 1 }
  const placeB = { id: '39.9000,116.4000', name: '北京', latitude: 39.9, longitude: 116.4, momentCount: 1 }
  const app = mount(async () => places(placeA, placeB))
  const page = app.map()
  await page.onShow()
  let definition
  const markup = fs.readFileSync(path.join(root, 'miniprogram/subpages/map/components/footprint-map/footprint-map.wxml'), 'utf8')
  const fitted = []
  loadTS('subpages/map/components/footprint-map/footprint-map', { '../../../../services/theme': { getMapTheme: () => ({ accent: '#897' }) } }, {
    Component(options) { definition = options },
    wx: { createMapContext: () => ({ includePoints: ({ points }) => fitted.push(structuredClone(points)) }) },
  })
  const selections = []
  let activeSurface = page
  const map = {
    ...definition.methods,
    data: structuredClone(definition.data),
    properties: {},
    setData: patch => Object.assign(map.data, structuredClone(patch)),
    triggerEvent(name, detail) {
      assert.equal(name, 'select')
      selections.push(detail.id)
      activeSurface.onSelectMapPlace({ detail })
    },
  }
  const render = (input, selectedId) => renderMarkers(definition, map, input, selectedId)
  const nativeTap = (name, markerId) => {
    const handler = markup.match(new RegExp(`\\bbind:?${name}="(\\w+)"`))?.[1]
    assert.ok(handler, `${name} 缺少模板绑定`)
    map[handler]({ detail: { markerId } })
  }
  assert.equal([...markup.matchAll(/<map\s[^>]+>/g)].length, 1)
  assert.match(markup, /latitude="{{latitude}}" longitude="{{longitude}}" scale="{{overview \? overviewScale : 14}}"/)
  const moments = app.moments()
  moments.pageVisible = true
  moments.likeOwner = moments.currentLikeOwner()
  moments.setData({ bootState: 'ready', viewMode: 'map', embeddedMapActivated: true })
  await flush()
  const templates = compileMapTemplates()
  for (const [surface, template, selectedKey] of [
    [page, 'subpages/map/map.wxml', 'selectedPlaceId'],
    [moments.embeddedMap, 'subpages/map/components/embedded-map/embedded-map.wxml', 'selectedMapPlaceId'],
  ]) {
    activeSurface = surface
    const pageMarkup = fs.readFileSync(path.join(root, 'miniprogram', template), 'utf8')
    assert.match(pageMarkup, /<footprint-map[^>]*overview="{{mapOverview}}"/)
    const showAll = pageMarkup.match(surface === page
      ? /<button\b[^>]*aria-label="看全部站"[^>]*bindtap="(\w+)"/
      : /<button\b[^>]*bindtap="(\w+)">查看全部地点<\/button>/)?.[1]
    assert.ok(showAll, `${template} 的查看全部地点需要原生按钮`)
    assert.equal(surface.data.mapOverview, true)
    render(surface.data.places, surface.data[selectedKey])
    map.properties.overview = true
    definition.lifetimes.ready.call(map)
    const expectedPoints = [placeA, placeB].map(({ latitude, longitude }) => ({ latitude, longitude }))
    assert.deepEqual(map.data.points, expectedPoints)
    assert.deepEqual(fitted.at(-1), expectedPoints)
    surface.onSelectMapPlace({ detail: { id: placeB.id } })
    assert.equal(surface.data.mapOverview, false)
    render(surface.data.places, surface.data[selectedKey])
    assert.equal(map.data.latitude, placeB.latitude)
    assert.equal(map.data.longitude, placeB.longitude)
    const fitCount = fitted.length
    map.properties.overview = false
    map.fitOverview()
    assert.equal(fitted.length, fitCount)
    const renderSurface = data => surface === page
      ? templates.renderPage(data)
      : templates.renderEmbeddedMap({ ...surface.properties, ...data })
    const overview = () => templates.nodes(renderSurface(surface.data)).find(node => node.attr?.bindtap === showAll)
    const old = overview()
    assert.ok(old, `${template} 应渲染当前站点的总览入口`)
    surface.onSelectMapPlace({ detail: { id: placeB.id } })
    tapMapNode(surface, old)
    assert.equal(surface.data.mapOverview, false, `${template} 不接受重新聚焦前的旧总览按钮`)
    tapMapNode(surface, overview())
    assert.equal(surface.data.mapOverview, true)
    assert.equal(surface.data[selectedKey], placeB.id)
    assert.equal(map.data.points.length, 2)
  }
  activeSurface = page
  render([placeA, placeB], 'missing')
  const [first, second] = map.data.markers
  assert.equal(first.callout.display, 'ALWAYS')
  render([placeB, placeA], placeB.id)
  nativeTap('markertap', first.id)
  assert.equal(page.data.selectedPlaceId, placeA.id)
  nativeTap('callouttap', String(second.id))
  assert.equal(page.data.selectedPlaceId, placeB.id)
  render([placeB], placeB.id)
  nativeTap('markertap', first.id)
  render([], '')
  nativeTap('callouttap', second.id)
  assert.deepEqual(map.data.markers, [])
  assert.deepEqual(map.data.points, [])
  assert.deepEqual(selections, [placeA.id, placeB.id])

  const name = '城市滨水文化休闲公园游客服务中心东侧观景平台'
  const shanghai = { ...placeA, name, address: '上海市浦东新区滨江大道' }
  const beijing = { ...placeB, name, address: '北京市东城区景山前街' }
  render([shanghai, beijing], shanghai.id)
  assert.deepEqual(Array.from(map.data.markers, marker => marker.callout.content), [
    `${name} · 1 条回忆\n${shanghai.address}`,
    `${name} · 1 条回忆\n${beijing.address}`,
  ])
  const [, beijingMarker] = map.data.markers
  nativeTap('callouttap', beijingMarker.id)
  assert.equal(page.data.selectedPlaceId, beijing.id)

  render([shanghai, { ...beijing, address: ' ' }], shanghai.id)
  assert.equal(map.data.markers[1].callout.content, `${name} · 1 条回忆`)
  render([shanghai], shanghai.id)
  assert.equal(map.data.markers[0].callout.content, `${name} · 1 条回忆`)
})

test('旧版封面坏链只补取所选故事，切站后等待中的重签不能覆盖当前封面', async () => {
  const pending = deferred()
  const app = mount(async (action, payload) => {
    if (action === 'listMapPlaces') return places(
      { ...placeA, latestMomentId: 'old-first', latestMomentCoverUrl: url('expired-legacy') },
      story(placeB, 'second'),
    )
    assert.equal(action, 'getMoment')
    assert.equal(payload.momentId, 'old-first')
    return { id: 'old-first', location: placeA, images: [file('old-first')] }
  }, ids => ids[0] === file('old-first') ? pending.promise : tempURLs(ids))
  const map = app.map()
  await map.onShow()
  const cover = coverHandlers(map)
  assert.equal(map.data.selectedPlace.latestCover, url('expired-legacy'))
  assert.deepEqual(app.signing, [])
  cover.error()
  cover.retry()
  await flush()
  assert.deepEqual(app.signing, [[file('old-first')]])
  assert.equal(map.data.selectedPlace.latestCover, '')
  map.onTapPlace(tap(placeB.id))
  await flush()
  pending.resolve(tempURLs([file('old-first')]))
  await flush()
  assert.equal(map.data.selectedPlace.latestCover, url('second'))
  assert.equal(map.data.coverFailed, false)
})

function compileMapTemplates() {
  const devTools = '/Applications/wechatwebdevtools.app/Contents/Resources/app.asar.unpacked/node_modules/wcc-exec/wcc'
  const bundled = { darwin: 'mac/wcc', linux: 'linux/wcc', win32: 'windows/wcc.exe' }[process.platform]
  const compiler = process.env.WXML_COMPILER || (fs.existsSync(devTools)
    ? devTools
    : require.resolve(`miniprogram-compiler/bin/${bundled}`))
  if (process.platform !== 'win32') {
    const mode = fs.statSync(compiler).mode & 0o777
    if (!(mode & 0o100)) fs.chmodSync(compiler, mode | 0o100)
  }
  const pageTemplate = 'subpages/map/map.wxml'
  const componentTemplate = 'subpages/map/components/footprint-map/footprint-map.wxml'
  const embeddedTemplate = 'subpages/map/components/embedded-map/embedded-map.wxml'
  const momentsTemplate = 'pages/moments/moments.wxml'
  const context = { window: {}, console }
  vm.runInNewContext(execFileSync(compiler, ['-d', '-cc', '0', pageTemplate, componentTemplate, embeddedTemplate, momentsTemplate], {
    cwd: path.join(root, 'miniprogram'), encoding: 'utf8',
  }), context)
  const nodes = node => node && typeof node === 'object' ? [node, ...node.children.flatMap(nodes)] : []
  const byClass = (tree, name) => nodes(tree).find(node => node.attr?.class?.split(/\s+/).includes(name))
  const text = node => typeof node === 'string' ? node : (node?.children || []).map(text).join('')
  return {
    renderPage: context.$gwx(pageTemplate),
    renderStationMenu: data => context.$gwx(pageTemplate)({ ...data, stationMenuOpen: true }),
    renderComponent: context.$gwx(componentTemplate),
    renderEmbeddedMap: context.$gwx(embeddedTemplate),
    renderMoments: context.$gwx(momentsTemplate),
    nodes, byClass, text,
  }
}

test('护照月刊传递本月口径，省略首访推断，放映与护照入口至少 44px', async () => {
  const app = mount(async () => ({ places: [placeA], cities: [{ name: '杭州', count: 1, firstDate: '2021-01-01' }] }))
  const page = app.map()
  await page.onShow()
  page.setData({ monthKey: '2026-12' })
  page.onOpenPassport()
  assert.equal(page.data.passportPeriod, 'DEC 2026 · TRAVEL PASSPORT')
  assert.equal(page.data.passportCities[0].firstDate, '')
  const { renderPage, byClass, text } = compileMapTemplates()
  assert.match(text(byClass(renderPage(page.data), 'passport-paper')), /本月到访/)
  const css = fs.readFileSync(path.join(root, 'miniprogram/subpages/map/map.wxss'), 'utf8')
  for (const name of ['passport-trigger', 'station-reel', 'station-menu__item']) {
    assert.match(css.split('button.' + name + ' {')[1].split('}')[0], /min-height:\s*44px/)
  }
  const xml = fs.readFileSync(path.join(root, 'miniprogram/subpages/map/map.wxml'), 'utf8')
  assert.match(xml, /passport-period="{{passportPeriod}}"/)
  assert.match(xml, /image-url="{{postcardFrame.printSource[^>]+expect-photo="{{true}}"/)
  assert.match(xml, /bind:loadmore="onLoadMoreReel" bind:retrymore="onRetryMoreReel"/)
  assert.match(xml, /<memory-reel[^>]+loading-more="{{reelLoading}}" restart-required="{{reelRestart}}"/)
  page.onUnload()
})

function cursorVolumeFixture({ respond, sign = tempURLs } = {}) {
  const station = { ...placeA, momentCount: 100, latestMomentId: 'm0', latestMomentCoverFileID: '' }
  const reads = []
  const app = mount(async (action, payload) => {
    if (action === 'listMapPlaces') return places(station)
    if (action !== 'listMoments') throw new Error(action)
    reads.push(payload)
    const start = payload.cursor ? Number(payload.cursor.id.slice(1)) + 1 : 0
    const momentDate = '2026-11-01'
    const items = Array.from({ length: 20 }, (_, i) => ({ id: 'm' + (start + i), momentDate,
      location: station, images: [file('m' + (start + i))] }))
    const hasMore = start < 80
    const page = { items, hasMore, timelineVersion: 0, ...(start ? {} : { total: 100 }),
      nextCursor: hasMore ? { momentDate, createdAt: 100 - start, id: items.at(-1).id } : null }
    return respond ? respond(start, page, reads.length) : page
  }, sign)
  const page = app.map()
  const open = () => page.onOpenStationReel({ currentTarget: { dataset: { placeActionRevision: page.data.placeActionRevision } } })
  return { app, page, reads, open }
}

test('地点旧封面、签名缺位不能错配原图，明确映射和完整顺序仍保留原图', async () => {
  const a = file('a'), b = file('b'), preview = url('preview-b')
  const { page, open } = cursorVolumeFixture({ respond(start, result) {
    const rows = [
      { images: [b] },
      { images: [a, b], coverUrl: preview, previewImages: [preview] },
      { images: [a, b], previewImages: [preview], previewOriginals: { [preview]: b } },
      { images: [a, b], previewImages: [url('a'), url('b')] },
      { images: [a], coverUrl: preview, previewImages: [url('a')], previewOriginals: { [url('a')]: a } },
    ]
    return { ...result, hasMore: false, items: rows.map((row, i) => ({ ...result.items[i], ...row })) }
  } })
  await page.onShow()
  Object.assign(page.data.selectedPlace, { latestCover: url('old'), latestMomentCoverFileID: file('old') })
  await open()
  assert.deepEqual(page.data.reelSlides.map(s => [s.src, s.printSource, s.fileID]), [
    [url('b'), b, b], [preview, preview, ''], [preview, b, b], [url('a'), a, a], [preview, preview, ''],
  ])
  page.onReelPostcard({ detail: { slide: page.data.reelSlides[1] } })
  assert.equal(page.data.postcardFrame.printSource, preview)
  page.onUnload()
})

test('换卷渲染完成才释放加载，过期回调不解锁新请求', async () => {
  const { page, open } = cursorVolumeFixture()
  await page.onShow()
  await open()
  const set = page.setData
  const rendered = []
  page.setData = (patch, done) => {
    if (patch.reelSlides?.length && patch.reelStart === null && page.data.reelSlides.length) {
      rendered.push(done)
      set(patch)
    } else set(patch, done)
  }
  await page.onLoadMoreReel()
  assert.equal(page.data.reelLoading, true)
  rendered[0]()
  assert.equal(page.data.reelLoading, false)
  await page.onLoadMoreReel()
  rendered[0]()
  assert.equal(page.data.reelLoading, true)
  rendered[1]()
  assert.equal(page.data.reelLoading, false)
  page.onUnload()
})

test('续播断网保留书签，重试确认目标已删除才清空', async () => {
  const { page, open } = cursorVolumeFixture({ respond(start, result, call) {
    if (call === 3) throw new Error('offline')
    if (call > 3) result.items = result.items.filter(row => row.id !== 'm5')
    return result
  } })
  await page.onShow()
  await open()
  page.rememberFrame({ detail: { slide: page.data.reelSlides[5] } })
  page.onCloseStationReel()
  const event = { currentTarget: { dataset: { placeActionRevision: page.data.placeActionRevision } } }
  await page.resumeReel(event)
  assert.equal(page.data.bookmark.id, 'm5')
  assert.equal(page.data.reelLoading, false)
  await page.resumeReel(event)
  assert.equal(page.data.bookmark, null)
  assert.equal(page.data.reelLoading, false)
  assert.equal(page.data.reelSlides.length, 0)
  page.onUnload()
})

test('游标从 null 开始，版本 0、日期、总数跨卷复用，一张签名失败不丢帧不阻断', async () => {
  const { page, reads, open } = cursorVolumeFixture({ sign: ids => tempURLs(ids.filter(id => id !== file('m1'))) })
  await page.onShow()
  await open()
  assert.equal(reads[0].cursor, null)
  assert.equal(reads[0].expectedTimelineVersion, undefined)
  assert.equal(page.data.reelSlides.length, 40)
  assert.equal(page.data.reelSlides[1].fileID, file('m1'))
  assert.equal(page.data.reelSlides[1].src, '')
  assert.equal(page.data.reelSlides[2].src, url('m2'))
  assert.equal(page.data.reelLoadMoreFailed, false)
  assert.equal(page.nextReelCursor.knownTotal, 100)
  const ids = page.data.reelSlides.map(x => x.id)
  for (let i = 0; i < 2; i++) {
    await page.onLoadMoreReel()
    ids.push(...page.data.reelSlides.map(x => x.id))
  }
  assert.deepEqual(ids, Array.from({ length: 100 }, (_, i) => 'm' + i))
  assert.equal(page.data.reelHasMore, false)
  assert.equal(reads.length, 5)
  for (const [i, read] of reads.entries()) {
    assert.equal(read.reelProjection, true)
    assert.equal(read.skip, 0)
    if (i === 0) continue
    assert.deepEqual(read.cursor, { momentDate: '2026-11-01', createdAt: 120 - i * 20, id: 'm' + (i * 20 - 1) })
    assert.equal(read.expectedTimelineVersion, 0)
    assert.equal(read.expectedDate, '2026-11-20')
    assert.equal(read.includeTotal, false)
  }
  page.onUnload()
})

test('卷中版本变化或收到无行变更通知，保留当前卷，重放从新时间线首屏开始', async () => {
  for (const change of [{ timelineChanged: true }, { timelineVersion: 1 }]) {
    // Only explicit change notifications may omit rows. A silent version drift returns a normal page.
    const { app, page, reads, open } = cursorVolumeFixture({ respond: (start, result) =>
      start !== 60 ? result : change.timelineChanged ? change : { ...result, ...change } })
    await page.onShow()
    await open()
    const previous = page.data.reelSlides
    await page.onLoadMoreReel()
    assert.equal(page.data.reelSlides, previous)
    assert.equal(page.data.reelVolumeLabel, '第 1 卷')
    assert.equal(page.data.reelRestart, true)
    assert.equal(page.data.reelLoading, false)
    assert.equal(app.toasts.at(-1), '这里有了新回忆，重新放映')
    await page.onLoadMoreReel()
    assert.equal(reads[4].cursor, null)
    assert.equal(reads[4].expectedTimelineVersion, undefined)
    assert.equal(page.data.reelRestart, false)
    page.onUnload()
  }
})

test('续卷第二页掉线不替换当前画面，重试从未放映的卷首开始，续播复用同一版本', async () => {
  const { page, reads, open } = cursorVolumeFixture({ respond: (start, result, call) => {
    if (call === 4) throw new Error('offline')
    return result
  } })
  await page.onShow()
  await open()
  const previous = page.data.reelSlides
  await page.onLoadMoreReel()
  assert.equal(page.data.reelSlides, previous)
  assert.equal(page.data.reelLoadMoreFailed, true)
  await page.onRetryMoreReel()
  assert.deepEqual(reads[4], reads[2])
  assert.deepEqual(reads[5], reads[3])
  assert.equal(page.data.reelSlides[0].id, 'm40')
  assert.equal(page.data.reelSlides.at(-1).id, 'm79')
  assert.equal(page.data.reelLoadMoreFailed, false)
  page.rememberFrame({ detail: { slide: page.data.reelSlides[5], paused: true } })
  page.onCloseStationReel()
  await page.resumeReel({ currentTarget: { dataset: { placeActionRevision: page.data.placeActionRevision } } })
  assert.deepEqual(reads[6], reads[2])
  assert.equal(page.data.reelSlides[page.data.reelStart.index].id, 'm45')
  page.onUnload()
})

test('全卷签名失败仍推进游标，列表掉线只重试原页，连点与关闭后的慢回执无效', async () => {
  const slow = deferred()
  const { page, reads, open } = cursorVolumeFixture({ sign: () => ({ fileList: [] }),
    respond: async (start, result, call) => {
      if (call === 3) throw new Error('offline')
      if (call === 4) await slow.promise
      return result
    } })
  await page.onShow()
  await open()
  assert.equal(page.data.reelSlides.length, 40)
  assert.ok(page.data.reelSlides.every(frame => !frame.src && frame.fileID === file(frame.id)))
  assert.equal(page.data.reelLoadMoreFailed, false)
  assert.equal(page.data.reelHasMore, true)
  const previous = page.data.reelSlides
  await page.onLoadMoreReel()
  assert.equal(page.data.reelLoadMoreFailed, true)
  assert.equal(page.data.reelSlides, previous)
  const pending = page.onRetryMoreReel()
  await page.onRetryMoreReel()
  assert.equal(page.data.reelLoading, true)
  assert.equal(reads.length, 4)
  assert.deepEqual(reads[3], reads[2])
  assert.equal(reads[3].cursor.id, 'm39')
  page.onCloseStationReel()
  slow.resolve()
  await pending
  assert.equal(page.data.reelSlides.length, 0)
  assert.equal(page.data.reelLoading, false)
  assert.equal(reads.length, 4)
  page.onUnload()
})

function volumeFixture({ emptyFirst = false, failAt = -1 } = {}) {
  const station = { ...placeA, momentCount: 230, latestMomentId: 'm0', latestMomentCoverFileID: '' }
  const reads = []
  const timers = new Map()
  const sheetTimers = { setTimeout(fn, delay) { timers.set(delay, fn); return delay }, clearTimeout(id) { timers.delete(id) } }
  const app = mount(async (action, payload) => {
    if (action === 'listMapPlaces') return places(station)
    if (action !== 'listMoments') throw new Error(action)
    const { skip, limit } = payload
    reads.push([skip, limit])
    if (skip === failAt) { failAt = -1; throw new Error('offline') }
    const items = Array.from({ length: Math.min(20, 230 - skip) }, (_, i) => {
      const id = 'm' + (skip + i)
      if (id === 'm1' && !emptyFirst) return { id, location: station, momentDate: '2026-01-02',
        images: [file('full')], imagePreviews: [{ image: file('full'), fileID: file('thumb') }] }
      const src = url(id)
      return { id, location: station, momentDate: '2026-01-02', images: emptyFirst && skip < 40 ? [] : [src],
        previewOriginals: { [src]: file('original-' + id) } }
    })
    return { items, hasMore: skip + items.length < 230, total: 230 }
  }, tempURLs, { sheetTimers })
  const page = app.map()
  const event = () => ({ currentTarget: { dataset: { placeActionRevision: page.data.placeActionRevision } } })
  const ready = attempt => page.onReelReady({ detail: { attempt } })
  return { page, reads, timers, event, ready }
}

test('230 条只读两页即开映，第二卷替换，续播超时与旧 ready 不消费书签', async () => {
  const { page, reads, timers, event, ready } = volumeFixture()
  await page.onShow()
  await page.onOpenStationReel(event())
  assert.deepEqual(reads, [[0, 20], [20, 20]])
  assert.equal(page.data.reelSlides.length, 40)
  assert.equal(page.data.reelSlides[0].src, url('m0'))
  assert.equal(page.data.reelSlides[0].printSource, file('original-m0'))
  assert.equal(page.data.reelSlides[1].src, url('thumb'))
  assert.equal(page.data.reelSlides[1].printSource, file('full'))
  assert.equal(page.data.reelSlides[1].fileID, file('full'))
  assert.equal(page.data.reelHasMore, true)
  ready(page.data.sheetAttempt)
  await page.onLoadMoreReel()
  assert.deepEqual(reads.slice(2), [[40, 20], [60, 20]])
  assert.equal(page.data.reelVolumeLabel, '第 2 卷')
  assert.equal(page.data.reelSlides[0].id, 'm40')
  page.rememberFrame({ detail: { slide: page.data.reelSlides[3], paused: true, pace: 'brisk', ambient: 'rain' } })
  const mark = structuredClone(page.data.bookmark)
  page.onCloseStationReel()
  await page.resumeReel(event())
  const old = page.data.sheetAttempt
  assert.deepEqual(page.data.bookmark, mark)
  timers.get(8000)()
  assert.deepEqual(page.data.bookmark, mark)
  assert.equal(page.data.reelSlides.length, 0)
  await page.resumeReel(event())
  ready(old)
  assert.deepEqual(page.data.bookmark, mark)
  assert.equal(page.data.reelSlides[page.data.reelStart.index].id, 'm43')
  ready(page.data.sheetAttempt)
  assert.equal(page.data.bookmark, null)
  assert.equal(timers.size, 0)
  page.onUnload()
})

test('第二页离线明确显示失败，只重试缺页，不跳过或重复第一页', async () => {
  const { page, reads, event, ready } = volumeFixture({ failAt: 20 })
  await page.onShow()
  await page.onOpenStationReel(event())
  ready(page.data.sheetAttempt)
  assert.equal(page.data.reelLoadMoreFailed, true)
  assert.equal(page.data.reelSlides.length, 20)
  await page.onRetryMoreReel()
  assert.deepEqual(reads, [[0, 20], [20, 20], [20, 20]])
  assert.equal(page.data.reelSlides[0].id, 'm20')
  assert.equal(page.data.reelLoadMoreFailed, false)
  await page.onLoadMoreReel()
  assert.equal(page.data.reelSlides[0].id, 'm40')
  page.onUnload()
})

test('前两页无图仍能从站点继续翻到下一卷', async () => {
  const { page, reads, event } = volumeFixture({ emptyFirst: true })
  await page.onShow()
  await page.onOpenStationReel(event())
  assert.equal(reads.length, 2)
  assert.equal(page.data.reelSlides.length, 0)
  assert.match(page.data.reelNotice, /继续往前翻/)
  const { renderPage, byClass, text } = compileMapTemplates()
  assert.match(text(byClass(renderPage(page.data), 'station-volume')), /继续往前翻/)
  await page.onLoadMoreReel()
  assert.equal(page.data.reelSlides[0].id, 'm40')
  assert.equal(page.data.reelNotice, '')
  page.onUnload()
})

test('旅行护照取用本地足迹，保存、印章筛选及离页清理不增加请求', async () => {
  const first = { ...placeA, address: '浙江省杭州市西湖区', latestMomentDate: '2025-04-09',
    latestMomentId: 'first', latestMomentCover: url('first') }
  const second = { ...placeB, address: '上海市徐汇区', momentCount: 2, latestMomentDate: '2026-08-07',
    latestMomentId: 'second', latestMomentCover: url('second') }
  const oldest = { ...placeB, id: '31.0000,121.0000', address: '浙江省杭州市上城区', momentCount: 2,
    firstMomentDate: '2024-02-29', latestMomentDate: '2026-05-01' }
  const undated = { ...placeA, id: '32.0000,120.0000', address: '浙江省杭州市拱墅区', latestMomentDate: '0000-00-00' }
  const single = { ...placeA, id: '33.0000,120.0000', address: '江苏省苏州市姑苏区', latestMomentDate: '2025-11-03' }
  const cities = [{ name: '杭州市', count: 4, firstDate: '2025-02-29' },
    { name: '上海市', count: 2, firstDate: '2023-10-07' }, { name: '苏州市', count: 1 }]
  const app = mount(async action => {
    if (action === 'listMapPlaces') return { places: [first, second, oldest, undated, single], cities }
    throw new Error(`Unexpected local API action: ${action}`)
  }, tempURLs)
  const page = app.map()
  await page.onShow()
  const before = app.calls.length
  page.onOpenPassport()
  assert.equal(page.data.passportOpen, true)
  assert.equal(page.data.passportPeriod, 'OUR JOURNEYS')
  assert.deepEqual(page.data.passportCities.map(({ name, count, firstDate }) => [name, count, firstDate]),
    [['杭州市', 4, ''], ['上海市', 2, '2023.10'], ['苏州市', 1, '2025.11']])
  const { renderPage, byClass, text } = compileMapTemplates()
  assert.match(text(byClass(renderPage(page.data), 'passport-trigger')), /旅行护照 · 3 城/)
  assert.match(text(byClass(renderPage(page.data), 'passport-summary')), /走过 3 座城 · 5 处足迹 · 7 篇故事/)
  page.onSavePassport()
  assert.equal(page.data.passportOpen, false)
  assert.equal(page.data.passportPostcardOpen, true)
  assert.deepEqual([page.data.passportYouName, page.data.passportThemName], ['同名', '同名'])
  const wxml = fs.readFileSync(path.join(root, 'miniprogram/subpages/map/map.wxml'), 'utf8')
  assert.match(wxml, /mode="passport"[^>]+you-name="{{passportYouName}}" them-name="{{passportThemName}}"[^>]+bind:previewstart="onPostcardPreviewStart" bind:previewcancel="onPostcardPreviewCancel"/)
  page.onCloseTravelPostcard()
  page.onOpenPassport()
  page.onPassportCity({ currentTarget: { dataset: { city: '上海市' } } })
  assert.equal(page.data.passportOpen, false)
  assert.deepEqual(page.data.placeSearchResults.map(({ id }) => id), [second.id])
  assert.equal(app.calls.length, before)
  page.onOpenPassport()
  page.onUnload()
  assert.equal(page.data.passportOpen, false)
})

test('护照预览与导出每页最多九枚章，汇总线前标页码，余下城市可翻页查看', async () => {
  let component, exported, previewed
  const drawn = []
  const context = new Proxy({
    measureText: value => ({ width: value.length * 10 }),
    fillText: (value, x, y) => drawn.push({ value, x, y }),
  }, { get: (target, key) => target[key] ?? (() => {}) })
  const canvas = { getContext: () => context }
  const wx = {
    nextTick: callback => callback(),
    canvasToTempFilePath: ({ canvas, success }) => { exported = canvas; success({ tempFilePath: 'mock-passport.png' }) },
    previewImage: ({ current, success }) => { previewed = current; success() },
  }
  loadTS('subpages/curated/components/postcard-sheet/postcard-sheet', {
    '../../../../services/theme': { getThemeId: () => '', getThemeColor: () => '#000' },
    '../../../../services/date': {}, '../../../../utils/cloud-url-cache': {}, '../../../../utils/haptics': { lightHaptic() {} },
    '../../../../utils/truncate-text': loadTS('utils/truncate-text', {}),
    './canvas-text': loadTS('subpages/curated/components/postcard-sheet/canvas-text', { '../../../../utils/truncate-text': loadTS('utils/truncate-text', {}) }),
  }, { Component: definition => { component = definition }, wx })
  const cities = Array.from({ length: 12 }, (_, index) => ({ name: `城${index + 1}`, count: 1 }))
  const view = { ...component.methods, properties: { mode: 'passport', visible: true, passportCities: cities },
    data: structuredClone(component.data), setData(patch) { Object.assign(this.data, patch) },
    queryCanvas: async () => canvas, triggerEvent() {} }
  view.updateArt()
  view.refreshPreview()
  await flush()
  const assertPage = (page, expected) => {
    const label = `第 ${page} / 2 页`
    assert.ok(drawn.some(({ value, y }) => value === label && y > 395 && y < 416))
    assert.deepEqual(drawn.map(({ value }) => value).filter(value => /^城\d+$/.test(value)), expected.map(city => city.name))
    assert.ok(view.data.art.description.includes(label))
    assert.match(view.data.art.description, /走过 12 座城 · 12 篇足迹/)
  }
  assertPage(1, cities.slice(0, 9))
  await view.onPreview()
  assert.equal(exported, canvas)
  assert.equal(previewed, 'mock-passport.png')
  drawn.length = 0
  view.onPassportPage({ currentTarget: { dataset: { step: 1 } } })
  assertPage(2, cities.slice(9))
  view.properties.passportCities = cities.slice(0, 9)
  drawn.length = 0
  view.updateArt()
  view.paintPreview()
  assert.equal(drawn.filter(({ value }) => /^城\d+$/.test(value)).length, 9)
  assert.ok(!drawn.some(({ value }) => /其余|第 .* 页/.test(value)))
  assert.doesNotMatch(view.data.art.description, /其余|第 .* 页/)
})

test('站点放映可读取没有首页封面的图文故事，过滤未拆封并可转为明信片', async () => {
  const station = { ...placeA, momentCount: 2, latestMomentId: 'locked', latestMomentCoverFileID: '' }
  const app = mount(async (action, payload) => {
    if (action === 'listMapPlaces') return places(station)
    if (action === 'listMoments') {
      assert.equal(payload.locationKey, station.id)
      return { items: [
        { id: 'locked', location: station, capsuleLocked: true, images: [url('locked')], voices: [{ fileID: file('locked'), duration: 8 }] },
        { id: 'open', location: station, images: [file('open')], momentDate: '2025-04-09', content: '一起走过',
          mood: 'sunny', voices: [{ fileID: file('voice'), duration: 12 }] },
      ], hasMore: false, total: 2 }
    }
    throw new Error(`Unexpected local API action: ${action}`)
  }, tempURLs)
  const page = app.map()
  await page.onShow()
  const event = { currentTarget: { dataset: { placeActionRevision: page.data.placeActionRevision } } }
  const before = app.calls.length
  page.onOpenStationMenu(event)
  assert.equal(app.calls.length, before)
  await page.onOpenStationReel(event)
  assert.equal(page.data.stationMenuOpen, false)
  assert.deepEqual(page.data.reelSlides.map(({ momentId, src, excerpt, moodLabel, voiceUrl, voiceDuration }) =>
    [momentId, src, excerpt, moodLabel, voiceUrl, voiceDuration]),
  [['open', url('open'), '一起走过', '晴', url('voice'), 12]])
  page.onReelPostcard({ detail: { slide: page.data.reelSlides[0] } })
  assert.equal(page.data.postcardFrame.momentId, 'open')
  const wxml = fs.readFileSync(path.join(root, 'miniprogram/subpages/map/map.wxml'), 'utf8')
  assert.match(wxml, /wx:if="{{postcardFrame}}"[^>]+mood-label="{{postcardFrame.moodLabel}}"[^>]+bind:previewstart="onPostcardPreviewStart" bind:previewcancel="onPostcardPreviewCancel"/)
  page.onPostcardPreviewStart()
  page.onHide()
  page.onPostcardPreviewCancel()
  assert.equal(page.data.postcardFrame.momentId, 'open')
  await page.onShow()
  assert.equal(page.postcardPreviewing, '')
  assert.equal(page.data.postcardFrame.momentId, 'open')
  page.onPostcardPreviewStart()
  page.onPostcardPreviewCancel()
  page.onHide()
  assert.equal(page.data.postcardFrame, null)
  assert.equal(page.data.reelSlides.length, 0)
})

function mountPlaceSwitch({ switchTab } = {}) {
  const templates = compileMapTemplates()
  const { renderMoments, nodes, text } = templates
  const first = { ...story(placeA, 'first'), name: '同名地点', address: '甲区' }
  const second = { ...story(placeB, 'second'), name: '同名地点', address: '乙区' }
  const app = mount(async (action, { locationKey }) => {
    if (action === 'listMapPlaces') return places(first, second)
    if (action === 'listMoments') {
      const rows = [first, second].filter(place => !locationKey || place.id === locationKey)
        .map(place => ({ id: place.latestMomentId, location: place, momentDate: '2024-10-15', content: place.address }))
      return { items: rows, total: rows.length, hasMore: false }
    }
    if (action === 'getMomentsBriefStats') return { total: 2 }
    if (action === 'getOnThisDayMoments') return { items: [], total: 0 }
    throw new Error(`Unexpected local API action: ${action}`)
  }, tempURLs, { switchTab })
  const map = app.map()
  map.onLoad()
  const { find, click, pick } = mapActions(map, templates)
  const open = ({ revisit = false } = {}) => {
    const button = find(revisit ? 'revisit__all' : 'place-memories')
    assert.equal(text(button), '查看全部回忆')
    click(button)
  }
  const openRevisit = () => click(find('revisit-toggle'))
  const timeline = app.moments()
  const assertSecondPlace = () => {
    assert.equal(timeline.data.locationKey, second.id)
    assert.equal(timeline.data.contextLabel, `${second.name} · ${second.address}`)
    const rows = nodes(renderMoments(timeline.data)).filter(node => node.attr?.bindtap === 'onTapScene')
    assert.deepEqual(Array.from(rows, row => row.attr['data-id']), ['second'])
    const feed = app.calls.findLast(([action]) => action === 'listMoments')
    assert.equal(feed[1].locationKey, second.id)
    assert.equal(feed[1].locationName, undefined)
  }
  return { app, map, timeline, first, second, pick, open, openRevisit, assertSecondPlace }
}

for (const transition of ['隐藏', '卸载', '换账号', '换空间', '换回原账号']) {
  test(`第7轮足迹：${transition}后的旧切页失败不提示`, async () => {
    const { app, map, open } = mountPlaceSwitch()
    await map.onShow()
    open()
    assert.equal(app.tabRequests.length, 1)
    if (transition === '隐藏') map.onHide()
    if (transition === '卸载') map.onUnload()
    if (transition === '换空间') app.changeSpace('new-space')
    if (transition === '换账号' || transition === '换回原账号') app.changeAccount('partner')
    if (transition === '换回原账号') app.changeAccount('owner')
    app.finishTab(true)
    assert.deepEqual(app.toasts, [])
  })
}

for (const oldFailed of [false, true]) {
  test(`第7轮足迹：返回后可选另一站重试，旧${oldFailed ? '失败' : '成功'}不影响新交接`, async () => {
    const { app, map, timeline, second, pick, open, assertSecondPlace } = mountPlaceSwitch()
    await map.onShow()
    open()
    const [old] = app.tabRequests
    map.onHide()
    await map.onShow()
    pick(second)
    open()
    open()
    assert.equal(app.tabRequests.length, 2, '返回后首击应切页，连点仍只发起一次新请求')
    app.finishTab(oldFailed, old)
    open()
    assert.equal(app.tabRequests.length, 2, '旧回调不能解除当前请求的去重')
    assert.deepEqual(app.toasts, [])
    assert.deepEqual(app.navigation, ['/pages/moments/moments', '/pages/moments/moments'])
    map.onHide()
    map.onUnload()
    const showing = timeline.onShow()
    await flush()
    assert.equal(timeline.data.locationKey, '')
    assert.equal(app.calls.filter(([action]) => action === 'listMoments').length, 0)
    app.finishTab()
    await showing
    assertSecondPlace()
    const reopened = app.map()
    reopened.onLoad()
    await reopened.onShow()
    assert.equal(reopened.data.selectedPlaceId, second.id)
  })
}

test('第7轮足迹：切页先成功，目标随后显示时仍收到选站', async () => {
  const { app, map, timeline, second, pick, open, assertSecondPlace } = mountPlaceSwitch()
  await map.onShow()
  pick(second)
  open()
  open()
  assert.equal(app.tabRequests.length, 1)
  app.finishTab()
  map.onHide()
  map.onUnload()
  await timeline.onShow()
  assertSecondPlace()
})

test('第7轮足迹：换会话后到达的旧成功不应用旧选站', async () => {
  const { app, map, timeline, second, pick, open } = mountPlaceSwitch()
  await map.onShow()
  pick(second)
  open()
  map.onUnload()
  app.changeAccount('partner')
  const showing = timeline.onShow()
  await flush()
  app.finishTab()
  await showing
  assert.equal(timeline.data.locationKey, '')
  assert.equal(app.calls.findLast(([action]) => action === 'listMoments')[1].locationKey, undefined)
  assert.deepEqual(app.toasts, [])
})

const placeTabFailure = { errMsg: 'switchTab:fail synthetic native failure' }

for (const revisit of [false, true]) {
  test(`第168轮足迹切 Tab：${revisit ? '全部到访记录' : '本站全部回忆'}仅收到失败 complete，换站后可重按`, async t => {
    const { app, map, timeline, first, second, pick, open, openRevisit, assertSecondPlace } = mountPlaceSwitch()
    const openCollection = () => open({ revisit })
    const toast = '未能打开本站回忆，请重试'
    await map.onShow()
    if (revisit) await openRevisit()
    openCollection()
    openCollection()
    const [old] = app.tabRequests
    assert.equal(app.tabRequests.length, 1)

    old.complete?.(placeTabFailure)
    pick(second)
    if (revisit) await openRevisit()
    openCollection()
    openCollection()
    const retry = { requests: app.tabRequests.length, toasts: app.toasts.slice() }
    t.diagnostic(JSON.stringify(retry))
    assert.deepEqual(retry, { requests: 2, toasts: [toast] })
    assert.deepEqual(app.contexts, [first, second].map(place => ({ locationKey: place.id, label: `${place.name} · ${place.address}` })))

    old.success?.({ errMsg: 'switchTab:ok' })
    old.fail?.(placeTabFailure)
    old.complete?.(placeTabFailure)
    openCollection()
    assert.equal(app.tabRequests.length, 2, '旧回执不能释放新请求')
    app.finishTab()
    app.tabRequests[1].complete?.(placeTabFailure)
    openCollection()
    assert.equal(app.tabRequests.length, 2, '成功的交接保留到目标页消费')
    map.onUnload()
    await timeline.onShow()
    assertSecondPlace()
    assert.equal(app.takeContext(), null)
    assert.deepEqual(app.navigation, ['/pages/moments/moments', '/pages/moments/moments'])
    assert.deepEqual(app.toasts, [toast])

    const reopened = app.map()
    reopened.onLoad()
    await reopened.onShow()
    assert.equal(reopened.data.selectedPlaceId, second.id)
  })
}

for (const throws of [false, true]) {
  test(`第168轮足迹切 Tab：${throws ? '同步抛错后重试' : '常规 fail 和 complete 只提示一次'}`, async () => {
    let attempts = 0
    const { app, map, timeline, second, pick, open, assertSecondPlace } = mountPlaceSwitch({
      switchTab() { if (++attempts === 1 && throws) throw new Error('合成原生切页抛错') },
    })
    await map.onShow()
    pick(second)
    assert.doesNotThrow(() => open())
    const [old] = app.tabRequests
    if (!throws) old.fail?.(placeTabFailure)
    assert.deepEqual(app.toasts, ['未能打开本站回忆，请重试'])
    assert.equal(app.takeContext(), null)
    open()
    old.complete?.(placeTabFailure)
    open()
    assert.equal(app.tabRequests.length, 2)
    assert.deepEqual(app.toasts, ['未能打开本站回忆，请重试'])
    app.finishTab()
    map.onUnload()
    await timeline.onShow()
    assertSecondPlace()
  })
}

test('第168轮足迹切 Tab：目标先直接显示，失败 complete 结束等待并保留原筛选', async t => {
  const { app, map, timeline, first, second, pick, open, assertSecondPlace } = mountPlaceSwitch()
  await map.onShow()
  pick(second)
  open()
  const [old] = app.tabRequests
  map.onHide()
  timeline.setData({ locationKey: first.id, contextLabel: first.name })
  let settled = false
  const showing = timeline.onShow().then(() => { settled = true })
  const feedLocations = () => app.calls.filter(([action]) => action === 'listMoments')
    .map(([, { locationKey }]) => locationKey)
  try {
    await flush()
    assert.equal(settled, false, '直接点 Tab 时等待原生切页结果')
    assert.deepEqual(feedLocations(), [])
    old.complete?.(placeTabFailure)
    await flush()
    t.diagnostic(JSON.stringify({ settled, feedLocations: feedLocations(), toasts: app.toasts }))
    assert.equal(settled, true, '失败回执应让目标页结束等待')
    assert.equal(timeline.data.locationKey, first.id)
    assert.equal(timeline.data.contextLabel, first.name)
    assert.deepEqual(feedLocations(), [first.id])
    assert.equal(app.takeContext(), null)
    assert.deepEqual(app.toasts, [])
  } finally {
    if (!settled) old.fail?.(placeTabFailure)
    await showing
  }

  timeline.onHide()
  await map.onShow()
  open()
  map.onHide()
  const showingAgain = timeline.onShow()
  await flush()
  assert.deepEqual(feedLocations(), [first.id])
  app.finishTab()
  await showingAgain
  assertSecondPlace()
  assert.deepEqual(feedLocations(), [first.id, second.id])
  assert.deepEqual(app.toasts, [])
})

const mapStackFull = { errMsg: 'navigateTo:fail webview count limit exceed' }
const mapNavigationSuccess = { errMsg: 'navigateTo:ok' }

async function mountMapNavigation(surface, { empty = false, navigateTo } = {}) {
  const { renderPage, renderMoments, renderEmbeddedMap, byClass, nodes, text } = compileMapTemplates()
  const rows = empty ? [] : [
    post(placeA, 'first', '2024-10-01', { locationKey: placeA.id, content: '首访原文' }),
    post(placeA, 'latest', '2024-10-02', { locationKey: placeA.id, content: '近期原文' }),
  ]
  const cloud = loadCloud(rows, [], { momentQueryVersion: 1 })
  const app = mount(cloud.call, tempURLs, { navigateTo })
  const embedded = surface === '内嵌'
  const page = embedded ? app.moments() : app.map()
  const target = embedded ? page.embeddedMap : page
  const renderHost = () => renderMoments(page.data)
  const render = () => embedded
    ? renderEmbeddedMap({ ...target.properties, ...target.data })
    : renderPage(page.data)
  const click = node => {
    const handler = node?.attr?.bindtap || node?.attr?.catchtap || node?.attr?.['bind:action']
    const receiver = embedded && typeof target[handler] === 'function' ? target : page
    return dispatchMapNode(receiver, node, handler)
  }
  await page.onLoad?.()
  await page.onShow()
  if (embedded) {
    const mapTab = nodes(renderHost()).find(node => node.attr?.['data-mode'] === 'map')
    click(mapTab)
    await flush()
  }
  const route = id => {
    const url = app.navigation.at(-1)
    assertStoryRoute(url, id)
    assert.deepEqual(JSON.parse(new URL(url, 'https://app.test').searchParams.get('filters')), { locationKey: placeA.id })
  }
  const visit = id => {
    const node = nodes(byClass(render(), 'revisit')).find(node => node.attr?.['data-id'] === id)
    assert.match(text(node), id === 'first' ? /第一次来.*打开原文/ : /最近一次来.*打开原文/)
    click(node)
  }
  const storyNode = () => byClass(render(), embedded ? 'map-story' : 'story-card')
  return {
    app, page, target, route, visit, click, text, render,
    confirmLatestDeletion() {
      rows.pop()
      cloud.setTimelineVersion(2)
      app.markMomentsListStale()
    },
    revisit: () => click(byClass(renderPage({ ...page.data, stationMenuOpen: true }), 'revisit-toggle')),
    storyNode,
    story: () => click(storyNode()),
    focusPlace: () => click(embedded ? byClass(render(), 'map-place-chip') : visibleStationChip(page, render, nodes, placeA.id)),
    publish: () => click(byClass(render(), embedded ? 'map-empty__illustration' : 'footprint-empty-first')),
  }
}

for (const surface of ['独立', '内嵌']) {
  for (const late of [true, false]) {
    test(`#60 删除确认${late ? '晚于' : '早于'}返回：${surface}地图补读一次并保留地点`, async t => {
      const { app, page, target, route, story, storyNode, text, click, focusPlace, confirmLatestDeletion } = await mountMapNavigation(surface)
      const reads = () => app.calls.filter(([action]) => action === 'listMapPlaces').length
      focusPlace()
      assert.equal(target.data.mapOverview, false)
      const oldCard = storyNode()
      story()
      route('latest')
      const request = app.navigationRequests[0]
      request.success?.({ ...mapNavigationSuccess, eventChannel: {} })
      page.onHide()
      if (late) {
        request.events?.momentDetailClosed?.()
        await page.onShow()
        await flush()
        assert.equal(storyNode().attr.bindtap, oldCard.attr.bindtap)
        assert.match(text(storyNode()), /近期原文/)
      }
      const before = reads()
      confirmLatestDeletion()
      request.events?.momentDeleted?.('latest')
      request.events?.momentDetailClosed?.()
      let blocked
      if (late) {
        click(oldCard)
        blocked = app.navigationRequests.length === 1 && !storyNode()?.attr.bindtap
      } else {
        assert.equal(reads(), before, '隐藏时由返回刷新负责补读')
        await page.onShow()
      }
      await flush()
      const result = { reads: reads() - before, first: text(storyNode()).includes('首访原文'), ...(late ? { blocked } : {}) }
      t.diagnostic(JSON.stringify(result))
      assert.deepEqual(result, { reads: 1, first: true, ...(late ? { blocked: true } : {}) })
      request.events?.momentDeleted?.('latest')
      click(oldCard)
      await flush()
      assert.deepEqual([reads() - before, app.navigationRequests.length], [1, 1], '已替换的旧卡和重复回执都应失效')
      assert.equal(target.data.mapOverview, false)
      story()
      route('first')
    })
  }
}

for (const [entry, oldFailed] of [['故事卡', true], ['首访原文', false], ['近期原文', true]]) {
  test(`第8轮足迹：${entry}返回后首击有效，旧${oldFailed ? '失败' : '成功'}不能解锁新请求`, async () => {
    const { app, page, story, visit, revisit, route } = await mountMapNavigation('独立')
    const firstId = entry === '首访原文' ? 'first' : 'latest'
    const open = entry === '故事卡' ? story : () => visit(firstId)
    if (entry !== '故事卡') await revisit()
    open()
    route(firstId)
    const [old] = app.navigationRequests

    page.onHide()
    await page.onShow()
    open()
    open()
    assert.equal(app.navigationRequests.length, 2, '旧回调前首击应导航，连点合并为一个新请求')
    route(firstId)
    if (oldFailed) old.fail?.(mapStackFull)
    else old.success?.(mapNavigationSuccess)
    old.complete?.(oldFailed ? mapStackFull : mapNavigationSuccess)
    open()
    assert.deepEqual([app.navigationRequests.length, app.toasts], [2, []], '旧回调不能提示或释放当前请求')
  })
}

for (const surface of ['独立', '内嵌']) {
  const toast = surface === '独立' ? '未能打开回忆，请重试' : '未能打开这条回忆，请重试'

  test(`第8轮足迹：${surface}故事卡成功后转场期间保持去重`, async () => {
    const { app, page, story, route } = await mountMapNavigation(surface)
    story()
    const [request] = app.navigationRequests
    request.success?.(mapNavigationSuccess)
    request.complete?.(mapNavigationSuccess)
    story()
    assert.equal(app.navigationRequests.length, 1, '成功回调到隐藏之间仍只允许一次导航')
    page.onHide()
    await page.onShow()
    story()
    assert.equal(app.navigationRequests.length, 2)
    route('latest')
    assert.deepEqual(app.toasts, [])
  })

  test(`第8轮足迹：${surface}故事卡栈满后立即重试，旧完成不能解锁`, async () => {
    const { app, story, route } = await mountMapNavigation(surface)
    story()
    story()
    assert.equal(app.navigationRequests.length, 1)
    const [failed] = app.navigationRequests
    failed.fail?.(mapStackFull)
    story()
    const beforeComplete = app.navigationRequests.length
    failed.complete?.(mapStackFull)
    story()
    assert.deepEqual({ beforeComplete, calls: app.navigationRequests.length, toasts: app.toasts }, {
      beforeComplete: 2, calls: 2, toasts: [toast],
    })
    route('latest')
  })

  test(`第8轮足迹：${surface}故事卡原生同步抛错后可以重试`, async () => {
    let attempts = 0
    const { app, story, route } = await mountMapNavigation(surface, {
      navigateTo() { if (++attempts === 1) throw new Error('native navigation unavailable') },
    })
    assert.doesNotThrow(story)
    story()
    assert.deepEqual([app.navigationRequests.length, app.toasts], [2, [toast]])
    route('latest')
  })

  for (const transition of ['隐藏', '卸载', '换账号', '换空间', '切回原账号']) {
    test(`第8轮足迹：${surface}故事卡${transition}后旧失败静默`, async () => {
      const { app, page, story } = await mountMapNavigation(surface)
      story()
      const [old] = app.navigationRequests
      assert.ok(old)
      if (transition === '隐藏') page.onHide()
      if (transition === '卸载') page.onUnload()
      if (transition === '换账号' || transition === '切回原账号') app.changeAccount('partner')
      if (transition === '换空间') app.changeSpace('new-space')
      if (transition === '切回原账号') app.changeAccount('owner')
      old.fail?.(mapStackFull)
      old.complete?.(mapStackFull)
      assert.deepEqual(app.toasts, [])
    })
  }
}

test('第8轮足迹：内嵌故事卡晚到的成功仍交接事件通道，返回后旧失败与关闭不影响新请求', async () => {
  const { app, page, story, route } = await mountMapNavigation('内嵌')
  story()
  const [old] = app.navigationRequests
  page.onHide()
  const channel = { emit() {} }
  old.success?.({ ...mapNavigationSuccess, eventChannel: channel })
  assert.equal(page.detailChannel, channel, '详情先显示时仍应收到原生事件通道')
  await page.onShow()
  story()
  route('latest')
  assert.equal(app.navigationRequests.length, 2)
  old.events?.momentDetailClosed()
  old.fail?.(mapStackFull)
  old.complete?.(mapStackFull)
  story()
  assert.deepEqual([app.navigationRequests.length, app.toasts], [2, []])
})

test('第8轮足迹：内嵌发布栈满后可重试，换会话后旧回调静默', async () => {
  const { app, page, publish } = await mountMapNavigation('内嵌', { empty: true })
  const composeRoute = '/pages/compose/compose'
  const toast = '未能打开发回忆页面，请重试'
  publish()
  publish()
  assert.deepEqual(app.navigation, [composeRoute])
  const [failed] = app.navigationRequests
  failed.fail?.(mapStackFull)
  publish()
  const current = app.navigationRequests.at(-1)
  failed.complete?.(mapStackFull)
  publish()
  assert.deepEqual(app.navigation, [composeRoute, composeRoute])
  assert.deepEqual(app.toasts, [toast])

  app.changeAccount('partner')
  app.changeAccount('owner')
  current.fail?.(mapStackFull)
  current.complete?.(mapStackFull)
  assert.deepEqual(app.toasts, [toast])
  page.onHide()
  await page.onShow()
  await flush()
  publish()
  assert.deepEqual(app.navigation, [composeRoute, composeRoute, composeRoute])
})

test('第334轮：回忆足迹从编译后的本站操作打开到访草稿', async () => {
  const { renderEmbeddedMap, byClass, nodes } = compileMapTemplates()
  const { app, page, click } = await mountMapNavigation('内嵌')
  const embedded = page.embeddedMap
  const renderEmbedded = () => renderEmbeddedMap({ ...embedded.properties, ...embedded.data })
  const station = nodes(renderEmbedded()).find(node => node.attr?.bindtap === 'onTapMapPlace')
  click(station)
  assert.equal(embedded.data.selectedMapPlaceId, placeA.id)
  const action = byClass(renderEmbedded(), 'map-visit-action')
  assert.ok(action, '回忆足迹的已选站点应能打开到访草稿')
  click(action)
  click(action)
  assert.equal(app.navigation.length, 1)
  assert.match(app.navigation[0], /^\/pages\/compose\/compose\?footprintVisit=/)
})

test('第430轮独立足迹：到访草稿导航无回执可重试，保留本站交接', async t => {
  const { app, page, focusPlace } = await mountMapNavigation('独立')
  const ui = mapActions(page, compileMapTemplates())
  focusPlace()
  const publish = () => ui.click(ui.find('footprint-visit-action'))
  publish()
  const first = app.navigationRequests.at(-1)
  first.complete()
  const handoff = url => new URL(url, 'https://fixture.invalid').searchParams.get('footprintVisit')
  const canceled = app.takeFootprintVisit(handoff(first.url))
  const toastsAfterMissingReceipt = [...app.toasts]
  publish()
  t.diagnostic(`缺回执提示 ${toastsAfterMissingReceipt.length} 次，重试后导航 ${app.navigation.length} 次`)
  assert.deepEqual(toastsAfterMissingReceipt, ['未能打开写回忆，请重试'])
  assert.equal(app.navigationRequests.length, 2)
  const second = app.navigationRequests.at(-1)
  assert.equal(canceled, undefined)
  assert.ok(handoff(first.url))
  assert.ok(handoff(second.url))
  assert.notEqual(handoff(first.url), handoff(second.url))
  first.fail(mapStackFull)
  second.success({ eventChannel: undefined, errMsg: 'navigateTo:ok' })
  second.complete()
  publish()
  assert.deepEqual(app.toasts, toastsAfterMissingReceipt)
  assert.equal(app.navigationRequests.length, 2)
  assert.equal(page.data.selectedPlaceId, placeA.id)
  const draft = app.takeFootprintVisit(handoff(second.url))
  assert.equal(draft?.isCurrent(), true)
  assert.equal(draft.location.latitude, placeA.latitude)
  assert.equal(draft.location.longitude, placeA.longitude)
})

test('第333轮：从编译后的同名站点操作进入独立到访草稿', async () => {
  const { renderPage, byClass } = compileMapTemplates()
  const first = { ...story(placeA, 'first'), name: '同名地点', address: '甲区' }
  const second = { ...story(placeB, 'second'), name: '同名地点', address: '乙区' }
  const app = mount(async () => places(first, second))
  const page = app.map()
  page.onLoad()
  await page.onShow()
  assert.equal(byClass(renderPage({ ...page.data, stationMenuOpen: true }), 'footprint-visit-action'), undefined)
  page.selectPlace(second.id)
  const action = byClass(renderPage({ ...page.data, stationMenuOpen: true }), 'footprint-visit-action')
  assert.ok(action, '选中一站后应出现到访入口')
  const event = { currentTarget: { dataset: { placeActionRevision: action.attr['data-place-action-revision'] } } }
  page[action.attr.bindtap](event)
  page[action.attr.bindtap](event)
  assert.equal(app.navigation.length, 1)
  assert.match(app.navigation[0], /^\/pages\/compose\/compose\?footprintVisit=/)
})

test('编译后的独立足迹空态入口合并连点，栈满提示后仍可打开普通草稿', async () => {
  const { renderPage, byClass, text } = compileMapTemplates()
  const app = mount(async () => places())
  const page = app.map()
  page.onLoad()
  await page.onShow()
  const tree = renderPage(page.data)
  assert.equal(byClass(tree, 'place-actions'), undefined)
  assert.equal(byClass(tree, 'story-card__media'), undefined)
  assert.equal(byClass(tree, 'revisit'), undefined)
  const action = byClass(tree, 'footprint-empty-first')
  assert.equal(action?.attr.actionText, '记下第一站')
  const tapAction = () => tapMapNode(page, action)
  tapAction()
  tapAction()
  const failures = app.navigationRequests.filter(request => typeof request.fail === 'function')
  const stackFull = { errMsg: 'navigateTo:fail webview count limit exceed' }
  for (const request of app.navigationRequests) {
    request.fail?.(stackFull)
    request.complete?.(stackFull)
  }
  const counts = [app.navigationRequests.length, failures.length, app.toasts.length]
  console.log(`独立足迹连点与栈满：${counts[0]} 次导航请求 / ${counts[1]} 个 fail 处理器 / ${counts[2]} 次提示`)
  assert.deepEqual(counts, [1, 1, 1])
  assert.deepEqual(app.toasts, ['未能打开写回忆，请重试'])

  tapAction()
  const [failed, reopened] = app.navigationRequests
  const success = { errMsg: 'navigateTo:ok' }
  reopened.success?.(success)
  reopened.complete?.(success)
  failed.fail(stackFull)
  failed.complete?.(stackFull)
  tapAction()
  const route = '/pages/compose/compose'
  assert.deepEqual(app.navigation, [route, route], '跳转成功后等足迹页返回再放行')
  assert.equal(app.toasts.length, 1)

  page.onHide()
  await page.onShow()
  tapAction()
  tapAction()
  assert.deepEqual(app.navigation, [route, route, route])
})

test('编译后的独立足迹空态入口忽略隐藏、卸载和换账户后的旧导航回调', async t => {
  const { renderPage, byClass } = compileMapTemplates()
  const actionFor = page => {
    const action = byClass(renderPage(page.data), 'footprint-empty-first')
    return () => tapMapNode(page, action)
  }
  const stackFull = { errMsg: 'navigateTo:fail webview count limit exceed' }
  const fail = request => {
    request.fail(stackFull)
    request.complete?.(stackFull)
  }
  for (const transition of ['隐藏', '卸载', '切换同空间账户', '切回原账户']) {
    await t.test(transition, async () => {
      const app = mount(async () => places())
      const page = app.map()
      page.onLoad()
      await page.onShow()
      const oldTap = actionFor(page)
      oldTap()
      const [oldRequest] = app.navigationRequests

      if (transition === '隐藏') page.onHide()
      else if (transition === '卸载') page.onUnload()
      else app.changeAccount('partner')
      oldTap()
      assert.equal(app.navigationRequests.length, 1)
      if (transition === '切回原账户') app.changeAccount('owner')
      fail(oldRequest)
      assert.deepEqual(app.toasts, [])

      const currentPage = transition === '卸载' ? app.map() : page
      if (currentPage !== page) currentPage.onLoad()
      if (transition === '隐藏' || transition === '卸载') await currentPage.onShow()
      else await currentPage.refresh()
      const tapAction = actionFor(currentPage)
      tapAction()
      const [, currentRequest] = app.navigationRequests
      fail(oldRequest)
      tapAction()
      assert.equal(app.navigationRequests.length, 2, '旧回调不能释放当前导航的锁')
      assert.deepEqual(app.toasts, [])
      fail(currentRequest)
      fail(currentRequest)
      assert.deepEqual(app.toasts, ['未能打开写回忆，请重试'])
    })
  }
})

async function mountRound168Navigation({ empty = false, navigateTo } = {}) {
  const rows = empty ? [] : [
    post(placeA, 'first', '2024-10-01', { locationKey: placeA.id }),
    post(placeA, 'middle', '2024-10-02', { locationKey: placeA.id }),
    post(placeA, 'latest', '2024-10-03', { locationKey: placeA.id }),
    post(placeB, 'second', '2024-10-04', { locationKey: placeB.id }),
  ]
  const app = mount(loadCloud(rows, [], { momentQueryVersion: 1 }).call, tempURLs, { navigateTo })
  const page = app.map()
  const templates = compileMapTemplates()
  const actions = mapActions(page, templates)
  page.onLoad()
  await page.onShow()
  if (!empty) actions.pick(placeA)
  return {
    app, page, ...actions,
    visit(id) {
      const node = templates.nodes(actions.find('revisit')).find(node =>
        node.attr?.bindtap === 'onOpenVisit' && node.attr['data-id'] === id)
      assert.ok(node && !node.attr.disabled, '应可点击编译后的重访原文行')
      return node
    },
  }
}

for (const [entry, id] of [['故事卡', 'latest'], ['首次到访', 'first'], ['最近到访', 'latest'], ['其他到访', 'middle'], ['空态写回忆']]) {
  test(`第168轮独立足迹：${entry}只收到失败 complete 后可重按，成功转场仍去重`, async t => {
    const empty = !id
    const { app, page, find, click, visit } = await mountRound168Navigation({ empty })
    const revisit = !empty && entry !== '故事卡'
    const toast = empty ? '未能打开写回忆，请重试' : '未能打开回忆，请重试'
    if (revisit) await click(find('revisit-toggle'))
    const open = () => click(revisit ? visit(id) : find(empty ? 'footprint-empty-first' : 'story-card'))
    const assertRoute = request => {
      if (empty) assert.equal(request.url, '/pages/compose/compose')
      else assertMapDetailRoute(request.url, id, placeA)
    }

    open()
    open()
    assert.equal(app.navigationRequests.length, 1)
    const [failed] = app.navigationRequests
    assertRoute(failed)
    failed.complete?.(mapStackFull)
    open()
    const afterRetry = { requests: app.navigationRequests.length, toasts: app.toasts.slice() }
    t.diagnostic(JSON.stringify(afterRetry))
    assert.deepEqual(afterRetry, { requests: 2, toasts: [toast] })

    const [, current] = app.navigationRequests
    assertRoute(current)
    failed.fail?.(mapStackFull)
    failed.complete?.(mapStackFull)
    open()
    assert.equal(app.navigationRequests.length, 2, '上次失败的迟到回执不能放开新请求')
    current.success?.(mapNavigationSuccess)
    current.complete?.(mapNavigationSuccess)
    open()
    assert.equal(app.navigationRequests.length, 2, '成功后等待页面隐藏')

    page.onHide()
    await page.onShow()
    await flush()
    open()
    open()
    assert.equal(app.navigationRequests.length, 3)
    assertRoute(app.navigationRequests[2])
    assert.deepEqual(app.toasts, [toast])
  })
}

for (const empty of [false, true]) {
  test(`第168轮独立足迹：${empty ? '空态写回忆' : '故事卡'}同步抛错可重按，常规 fail 与 complete 只提示一次`, async () => {
    const { app, find, click } = await mountRound168Navigation({
      empty,
      navigateTo() { if (app.navigationRequests.length === 1) throw new Error('合成原生导航抛错') },
    })
    const toast = empty ? '未能打开写回忆，请重试' : '未能打开回忆，请重试'
    const open = () => click(find(empty ? 'footprint-empty-first' : 'story-card'))
    assert.doesNotThrow(open)
    assert.deepEqual(app.toasts, [toast])
    open()
    const [thrown, failed] = app.navigationRequests
    assert.ok(failed)
    thrown.complete?.(mapStackFull)
    open()
    assert.equal(app.navigationRequests.length, 2)
    assert.deepEqual(app.toasts, [toast])

    failed.fail?.(mapStackFull)
    open()
    failed.complete?.(mapStackFull)
    open()
    assert.equal(app.navigationRequests.length, 3)
    assert.deepEqual(app.toasts, [toast, toast])
  })
}

for (const revisit of [false, true]) {
  test(`第168轮独立足迹：换站时旧原文失败后可打开${revisit ? '全部到访记录' : '本站全部回忆'}`, async t => {
    const { app, page, find, click, pick } = await mountRound168Navigation()
    const oldStory = find('story-card')
    click(oldStory)
    const [oldDetail] = app.navigationRequests
    assertMapDetailRoute(oldDetail.url, 'latest', placeA)
    pick(placeB)
    click(oldStory)
    assert.equal(app.navigationRequests.length, 1, '换站前的编译节点已失效')
    if (revisit) await click(find('revisit-toggle'))
    const openCollection = () => click(find(revisit ? 'revisit__all' : 'place-memories'))
    openCollection()
    assert.equal(app.tabRequests.length, 0, '详情转场期间合并地点集合的点击')

    oldDetail.complete?.(mapStackFull)
    openCollection()
    openCollection()
    const afterRetry = { tabRequests: app.tabRequests.length, toasts: app.toasts.slice() }
    t.diagnostic(JSON.stringify(afterRetry))
    assert.deepEqual(afterRetry, { tabRequests: 1, toasts: ['未能打开回忆，请重试'] })
    assert.deepEqual(app.contexts, [{ locationKey: placeB.id, label: placeB.name }])
    assert.equal(app.tabRequests[0].url, '/pages/moments/moments')

    oldDetail.fail?.(mapStackFull)
    oldDetail.complete?.(mapStackFull)
    assert.deepEqual(app.toasts, afterRetry.toasts)
    const context = app.takeContext()
    assert.ok(context)
    page.onHide()
    page.onUnload()
    app.finishTab()
    assert.equal((await context)?.locationKey, placeB.id)
    const reopened = app.map()
    reopened.onLoad()
    await reopened.onShow()
    assert.equal(reopened.data.selectedPlaceId, placeB.id)
  })
}

test('第168轮独立足迹：换站后重开详情，旧失败回执不能解除新站点的锁', async t => {
  const { app, find, click, pick } = await mountRound168Navigation()
  click(find('story-card'))
  const [old] = app.navigationRequests
  pick(placeB)
  click(find('story-card'))
  assert.equal(app.navigationRequests.length, 1)
  old.complete?.(mapStackFull)
  click(find('story-card'))
  t.diagnostic(`换站后的导航请求数 ${app.navigationRequests.length}`)
  assert.equal(app.navigationRequests.length, 2)
  assertMapDetailRoute(app.navigationRequests[1].url, 'second', placeB)
  old.fail?.(mapStackFull)
  old.complete?.(mapStackFull)
  click(find('story-card'))
  assert.equal(app.navigationRequests.length, 2)
  assert.deepEqual(app.toasts, ['未能打开回忆，请重试'])
})

test('第259轮：编译后的独立地图可在所选地点重试故事并从原文返回', async () => {
  const { renderPage, nodes, byClass, text } = compileMapTemplates()
  let online = false
  let storyRequest = null
  const selectedMoment = { id: 'selected', location: placeB, content: '这一站的原文' }
  const app = mount(async (action, payload) => {
    if (action === 'listMapPlaces') return places({ ...placeA, latestMomentId: 'first', latestMomentCoverFileID: '' }, placeB)
    assert.equal(action, 'listMoments')
    if (!online) throw new Error('synthetic connection failure')
    assert.equal(payload.locationKey, placeB.id)
    return storyRequest ? storyRequest.promise : { items: [selectedMoment], hasMore: false }
  })
  const page = app.map()
  page.onLoad()
  await page.onShow()
  const render = () => renderPage(page.data)
  const chip = id => nodes(render()).find(node => node.attr?.['data-id'] === id)
  const withinStory = name => byClass(byClass(render(), 'story-card'), name)
  const assertSelected = () => {
    assert.equal(chip(placeB.id).attr.ariaChecked, true)
    assert.equal(chip(placeA.id).attr.ariaChecked, false)
    assert.equal(text(withinStory('story-card__title')), placeB.name)
    assert.equal(page.data.mapOverview, false)
  }
  page[chip(placeB.id).attr.bindtap](tap(placeB.id))
  await flush()
  assertSelected()
  assert.deepEqual(app.calls.map(([action, payload]) => [action, payload.locationKey]), [
    ['listMapPlaces', undefined], ['listMoments', placeB.id], ['listMoments', undefined],
  ])

  const retry = withinStory('story-card__story-retry')
  assert.equal(text(retry), '最近回忆加载失败 · 重试')
  assert.ok(retry.attr.catchtap, '重试入口应拦住故事卡的打开动作')
  page[retry.attr.catchtap]()
  await flush()
  assertSelected()
  assert.equal(text(withinStory('story-card__story-retry')), '最近回忆加载失败 · 重试')

  online = true
  storyRequest = deferred()
  page[retry.attr.catchtap]()
  assertSelected()
  assert.equal(withinStory('story-card__story-retry'), undefined)
  assert.match(text(withinStory('story-card__foot')), /正在加载最近回忆/)
  assert.deepEqual(app.navigation, [])
  storyRequest.resolve({ items: [selectedMoment], hasMore: false })
  await flush()
  assertSelected()
  assert.equal(text(withinStory('story-card__content')), selectedMoment.content)
  assert.equal(withinStory('story-card__story-retry'), undefined)
  assert.deepEqual(app.calls.map(([action, payload]) => [action, payload.locationKey]), [
    ['listMapPlaces', undefined], ['listMoments', placeB.id], ['listMoments', undefined],
    ['listMoments', placeB.id], ['listMoments', undefined], ['listMoments', placeB.id],
  ])

  const openStory = () => tapMapNode(page, byClass(render(), 'story-card'))
  openStory()
  assertStoryRoute(app.navigation.at(-1), selectedMoment.id)
  assert.deepEqual(JSON.parse(new URL(app.navigation.at(-1), 'https://app.test').searchParams.get('filters')), { locationKey: placeB.id })
  app.finishDetail()
  page.onHide()
  await page.onShow()
  await flush()
  assertSelected()
  assert.equal(text(withinStory('story-card__content')), selectedMoment.content)
  openStory()
  assert.equal(app.navigation.length, 2)
  assertStoryRoute(app.navigation.at(-1), selectedMoment.id)
})

for (const embedded of [true, false]) {
  for (const switchPlace of [true, false]) {
    const surface = embedded ? '回忆页足迹' : '独立足迹'
    const transition = switchPlace ? '切站后' : '本站重试再次失败后'
    test(`round 84 ${surface}：${transition}只接受当前的最近回忆重试`, async () => {
      const { renderPage, renderMoments, renderEmbeddedMap, byClass, nodes, text } = compileMapTemplates()
      const current = switchPlace ? placeB : placeA
      const recovered = { id: 'recovered-story', location: current, content: '补查恢复的本站原文' }
      let online = false
      const scopedReads = []
      const app = mount(async (action, { locationKey, limit }) => {
        if (action === 'listMapPlaces') return places(placeA, placeB)
        if (action === 'getMomentsBriefStats') return { total: 2 }
        if (action === 'getOnThisDayMoments') return { items: [], total: 0 }
        assert.equal(action, 'listMoments')
        if (locationKey) scopedReads.push(locationKey)
        if (!online && (locationKey || limit === 50)) throw new Error('synthetic story lookup failure')
        return { items: online && locationKey === current.id ? [recovered] : [], hasMore: false }
      })
      const page = embedded ? app.moments() : app.map()
      const target = embedded ? page.embeddedMap : page
      const renderHost = () => renderMoments(page.data)
      const render = () => embedded ? renderEmbeddedMap({ ...target.properties, ...target.data }) : renderPage(page.data)
      const click = node => {
        const handler = node?.attr?.bindtap || node?.attr?.catchtap || node?.attr?.['bind:action']
        return dispatchMapNode(embedded && typeof target[handler] === 'function' ? target : page, node, handler)
      }
      const retry = () => nodes(render()).find(node =>
        node.attr?.catchtap && /最近回忆.*重试/.test(text(node)))
      const storyCard = () => byClass(render(), embedded ? 'map-story' : 'story-card')

      await page.onLoad?.()
      await page.onShow()
      if (embedded) click(nodes(renderHost()).find(node => node.attr?.['data-mode'] === 'map'))
      await flush()
      const oldRetry = retry()
      assert.ok(oldRetry, '初次查找失败后应渲染重试按钮')
      assert.deepEqual(scopedReads, [placeA.id])

      if (switchPlace) {
        click(nodes(render()).find(node => node.attr?.['data-id'] === current.id))
      } else {
        click(oldRetry)
      }
      await flush()
      assert.match(text(storyCard()), new RegExp(current.name))
      const currentRetry = retry()
      assert.ok(currentRetry, '当前查找失败后应渲染重试按钮')
      const beforeRetry = [placeA.id, current.id]
      assert.deepEqual(scopedReads, beforeRetry)

      online = true
      click(oldRetry)
      await flush()
      assert.deepEqual(scopedReads, beforeRetry, '迟到的旧按钮不能发起本站补查')
      assert.ok(retry(), '旧按钮不能消耗当前失败的重试入口')
      assert.deepEqual(app.navigation, [])

      click(currentRetry)
      await flush()
      assert.deepEqual(scopedReads, [...beforeRetry, current.id])
      assert.equal(retry(), undefined)
      assert.match(text(storyCard()), /补查恢复的本站原文/)
      click(storyCard())
      const [destination] = app.navigation
      assert.equal(app.navigation.length, 1)
      assertStoryRoute(destination, recovered.id)
      assert.deepEqual(JSON.parse(new URL(destination, 'https://app.test').searchParams.get('filters')), { locationKey: current.id })
    })
  }
}

for (const [embedded, transition] of [
  [true, '后台返回'], [false, '后台返回'],
  [true, '地点合辑详情返回'], [false, '到访原文返回'],
  [true, '切换时间线再切回'],
]) {
  const surface = embedded ? '回忆页足迹' : '独立足迹'
  test(`round 85 ${surface}：${transition}只接受当前的最近回忆重试`, async t => {
    const { renderPage, renderMoments, renderEmbeddedMap, byClass, nodes, text } = compileMapTemplates()
    const recovered = { id: 'round-85-story', location: placeA, momentDate: '2024-10-01', content: '本站恢复的原文' }
    let storyOnline = false
    const app = mount(async (action, { locationKey, expectedTimelineVersion, limit }) => {
      // The legacy snapshot has a timeline version but supplies no latest-moment fields.
      if (action === 'listMapPlaces') return expectedTimelineVersion === 7
        ? { timelineVersion: 7, unchanged: true }
        : { ...places(placeA, placeB), timelineVersion: 7 }
      if (action === 'getMomentsBriefStats') return { total: 1 }
      if (action === 'getOnThisDayMoments') return { items: [], total: 0 }
      assert.equal(action, 'listMoments')
      if (!storyOnline && (limit === 1 || limit === 50)) throw new Error('合成最近回忆查找失败')
      const items = locationKey === placeA.id ? [recovered] : []
      return { items, total: items.length, hasMore: false }
    })
    const page = embedded ? app.moments() : app.map()
    const target = embedded ? page.embeddedMap : page
    const renderHost = () => renderMoments(page.data)
    const render = () => embedded ? renderEmbeddedMap({ ...target.properties, ...target.data }) : renderPage(page.data)
    const find = predicate => nodes(render()).find(node => predicate(node.attr || {}))
    const findHost = predicate => nodes((embedded ? renderHost : renderPage)(page.data)).find(node => predicate(node.attr || {}))
    const click = node => {
      const handler = node?.attr?.bindtap || node?.attr?.catchtap || node?.attr?.['bind:action']
      return dispatchMapNode(embedded && typeof target[handler] === 'function' ? target : page, node, handler)
    }
    const mode = value => findHost(attr => attr.bindtap === 'onSwitchView' && attr['data-mode'] === value)
    const storyCard = () => byClass(render(), embedded ? 'map-story' : 'story-card')
    const retry = () => find(attr => attr.catchtap === (embedded ? 'onRetryMapStory' : 'onRetryStory'))
    const reads = () => [
      app.calls.filter(([action, { locationKey, limit }]) => action === 'listMoments' && locationKey === placeA.id && limit === 1).length,
      app.calls.filter(([action, { limit }]) => action === 'listMoments' && limit === 50).length,
      app.calls.filter(([action]) => action === 'listMapPlaces').length,
    ]
    const assertPlaceRoute = route => {
      assertStoryRoute(route, recovered.id)
      assert.deepEqual(JSON.parse(new URL(route, 'https://app.test').searchParams.get('filters')), { locationKey: placeA.id })
    }

    await page.onLoad?.()
    await page.onShow()
    if (embedded) click(mode('map'))
    await flush()
    const stale = retry()
    assert.ok(stale, '初次失败应渲染最近回忆重试')
    assert.deepEqual(reads(), [1, 1, 1])

    if (transition === '地点合辑详情返回') {
      click(storyCard())
      await flush()
      assert.equal(page.data.locationKey, placeA.id)
      click(findHost(attr => attr.bindtap === 'onTapScene' && attr['data-id'] === recovered.id))
    } else if (transition === '到访原文返回') {
      await click(byClass(renderPage({ ...page.data, stationMenuOpen: true }), 'revisit-toggle'))
      click(find(attr => attr.bindtap === 'onOpenVisit'))
    } else if (transition === '切换时间线再切回') {
      click(mode('timeline'))
      assert.equal(retry(), undefined)
    }
    if (transition.includes('原文') || transition.includes('详情')) {
      assertPlaceRoute(app.navigation.at(-1))
      app.finishDetail()
    }
    if (transition !== '切换时间线再切回') {
      page.onHide()
      await page.onShow()
    }
    if (embedded && transition !== '后台返回') click(mode('map'))
    if (transition === '到访原文返回') {
      assert.match(text(byClass(render(), 'revisit')), /本站恢复的原文/)
      await click(byClass(renderPage({ ...page.data, stationMenuOpen: true }), 'revisit-toggle'))
    }
    await flush()
    assert.match(text(storyCard()), /第一站/)
    assert.ok(retry(), '返回后应保留可操作的重试按钮')
    assert.equal(app.calls.filter(([action, payload]) => action === 'listMapPlaces' &&
      !payload.validateVersionOnly && payload.expectedTimelineVersion === 7).length, 1)

    const before = reads()
    const navigationBefore = app.navigation.length
    click(stale)
    await flush()
    const afterStale = reads()
    assert.equal(app.navigation.length, navigationBefore)
    const current = retry()
    assert.ok(current, '应保留当前失败的重试入口')
    storyOnline = true
    click(current)
    await flush()
    const afterCurrent = reads()
    t.diagnostic(`最近回忆按地点／全量兜底／足迹统计请求，旧点击前 ${before.join('/')}，旧点击后 ${afterStale.join('/')}，当前点击后 ${afterCurrent.join('/')}`)
    assert.deepEqual(before, [1, 1, transition === '到访原文返回' ? 3 : 2])
    assert.deepEqual(afterCurrent, [afterStale[0] + 1, afterStale[1], afterStale[2]])
    assert.equal(retry(), undefined)
    assert.match(text(storyCard()), /本站恢复的原文/)
    click(storyCard())
    assert.equal(app.navigation.length, navigationBefore + 1)
    assertPlaceRoute(app.navigation.at(-1))
    assert.deepEqual(afterStale, before, '离开前的重试不得在返回后发起最近回忆读取')
  })
}

for (const embedded of [false, true]) {
  for (const transition of ['后台返回', '原文详情返回', '同站再次失败', '换站往返']) {
    const surface = embedded ? '回忆页足迹' : '独立足迹'
    test(`round 86 ${surface}：${transition}只接受当前的封面重试`, async t => {
      const { renderPage, renderMoments, renderEmbeddedMap, byClass, nodes } = compileMapTemplates()
      const first = story(placeA, 'round-86-first')
      const second = story(placeB, 'round-86-second')
      let coverOnline = true
      let signedFirst = 0
      const app = mount(async (action, { expectedTimelineVersion }) => {
        if (action === 'listMapPlaces') return expectedTimelineVersion === 7
          ? { timelineVersion: 7, unchanged: true }
          : { ...places(first, second), timelineVersion: 7 }
        if (action === 'getMomentsBriefStats') return { total: 2 }
        if (action === 'getOnThisDayMoments') return { items: [], total: 0 }
        if (action === 'listMoments') return { items: [], total: 0, hasMore: false }
        assert.equal(action, 'resolveMediaUrls')
        return {}
      }, ([fileID]) => {
        if (!coverOnline) return { fileList: [] }
        const name = fileID === first.latestMomentCoverFileID ? `round-86-first-${++signedFirst}` : 'round-86-second'
        return { fileList: [{ fileID, status: 0, tempFileURL: url(name) }] }
      }, { useReadDedup: true })
      const page = embedded ? app.moments() : app.map()
      const target = embedded ? page.embeddedMap : page
      const render = () => embedded ? renderEmbeddedMap({ ...target.properties, ...target.data }) : renderPage(page.data)
      const find = predicate => nodes(render()).find(node => predicate(node.attr || {}))
      const findHost = predicate => nodes((embedded ? renderMoments : renderPage)(page.data)).find(node => predicate(node.attr || {}))
      const click = node => {
        const handler = node?.attr?.bindtap || node?.attr?.catchtap || node?.attr?.['bind:action']
        return dispatchMapNode(embedded && typeof target[handler] === 'function' ? target : page, node, handler)
      }
      const byHandler = (attribute, handler) => find(attr => attr[attribute] === handler)
      const retry = () => byHandler('catchtap', embedded ? 'onRetryMapCover' : 'onRetryCover')
      const image = () => byHandler('binderror', embedded ? 'onMapCoverError' : 'onCoverError')
      const breakImage = () => {
        const node = image()
        assert.ok(node, '应有可投递加载错误的编译图片节点')
        dispatchMapNode(target, node, node.attr.binderror)
        assert.ok(retry(), '图片报错后应渲染封面重试')
      }
      const pick = place => click(find(attr => attr.bindtap === (embedded ? 'onTapMapPlace' : 'onTapPlace') &&
        attr['data-id'] === place.id))
      const requests = () => ({
        signing: app.signing.length,
        fallback: app.calls.filter(([action]) => action === 'resolveMediaUrls').length,
        places: app.calls.filter(([action]) => action === 'listMapPlaces').length,
      })

      await page.onLoad?.()
      await page.onShow()
      if (embedded) click(findHost(attr => attr.bindtap === 'onSwitchView' && attr['data-mode'] === 'map'))
      await flush()
      assert.equal(image()?.attr.src, url('round-86-first-1'))
      breakImage()
      const stale = retry()
      if (transition === '同站再次失败') {
        coverOnline = false
        click(stale)
        await flush()
        assert.ok(retry(), '签名失败后仍应显示重试')
      } else if (transition === '换站往返') {
        pick(second)
        await flush()
        assert.equal(image()?.attr.src, url('round-86-second'))
        pick(first)
        await flush()
        assert.equal(image(), undefined)
        assert.ok(retry(), '换站往返后应保留封面重试')
      } else {
        if (transition === '原文详情返回') {
          click(byClass(render(), embedded ? 'map-story' : 'story-card'))
          const route = app.navigation.at(-1)
          assertStoryRoute(route, first.latestMomentId)
          assert.deepEqual(JSON.parse(new URL(route, 'https://app.test').searchParams.get('filters')), { locationKey: first.id })
          app.finishDetail()
        }
        page.onHide()
        await page.onShow()
        await flush()
        assert.ok(retry(), '版本未变，返回后应保留封面重试')
        assert.equal(requests().places, 2)
      }

      const current = retry()
      const before = requests()
      const navigationBefore = app.navigation.length
      coverOnline = false
      click(stale)
      await flush()
      const afterStale = requests()
      const retryRetained = retry()?.attr['data-cover-attempt'] === current.attr['data-cover-attempt']
      coverOnline = true
      click(retry())
      await flush()
      const afterCurrent = requests()
      t.diagnostic(`请求（签名／云函数兜底／足迹统计）${JSON.stringify({ before, afterStale, afterCurrent })}，旧点击保留原按钮=${retryRetained}，恢复图片=${image()?.attr.src}`)
      assert.deepEqual(afterCurrent, { ...afterStale, signing: afterStale.signing + 1 })
      assert.deepEqual(app.signing.at(-1), [first.latestMomentCoverFileID])
      assert.equal(image()?.attr.src, url('round-86-first-2'))
      assert.equal(retry(), undefined)
      assert.equal(app.navigation.length, navigationBefore)
      assert.deepEqual(app.toasts, [])
      assert.deepEqual(afterStale, before, '旧封面按钮不得发起额外请求')
      assert.ok(retryRetained, '旧点击不得替换当前封面失败按钮')
    })
  }
}

for (const embedded of [false, true]) {
  for (const transition of ['后台签名成功', '后台图片报错后足迹更新']) {
    const surface = embedded ? '回忆页足迹' : '独立足迹'
    test(`round 87 ${surface}：${transition}`, async t => {
      const { renderPage, renderMoments, renderEmbeddedMap, nodes, byClass, text } = compileMapTemplates()
      const first = { ...story(placeA, 'round-87-first'), latestMomentContent: '原来的本站回忆' }
      const updated = { ...first, momentCount: 2, latestMomentContent: '编辑后的本站回忆' }
      const replacement = story(placeA, 'round-87-replacement')
      let version = 7
      let selected = first
      const pending = deferred()
      let signed = 0
      const app = mount(async (action, { expectedTimelineVersion }) => {
        if (action === 'listMapPlaces') return expectedTimelineVersion === version
          ? { timelineVersion: version, unchanged: true }
          : { ...places(selected), timelineVersion: version }
        if (action === 'getMomentsBriefStats') return { total: 2 }
        if (action === 'getOnThisDayMoments') return { items: [], total: 0 }
        if (action === 'listMoments') return { items: [], total: 0, hasMore: false }
        assert.fail(`Unexpected local API action: ${action}`)
      }, async ([fileID]) => {
        if (++signed === 1) await pending.promise
        if (fileID === replacement.latestMomentCoverFileID) return tempURLs([fileID])
        return { fileList: [{ fileID, status: 0, tempFileURL: url(`round-87-first-${signed}`) }] }
      }, { useReadDedup: true })
      const page = embedded ? app.moments() : app.map()
      const target = embedded ? page.embeddedMap : page
      const render = () => embedded ? renderEmbeddedMap({ ...target.properties, ...target.data }) : renderPage(page.data)
      const find = (attribute, handler) => nodes(render()).find(node => node.attr?.[attribute] === handler)
      const image = () => find('binderror', embedded ? 'onMapCoverError' : 'onCoverError')
      const retry = () => find('catchtap', embedded ? 'onRetryMapCover' : 'onRetryCover')
      const show = async () => {
        await page.onShow()
        await flush()
      }
      await page.onLoad?.()
      await show()
      if (embedded) {
        const tab = nodes(renderMoments(page.data)).find(node => node.attr?.bindtap === 'onSwitchView' && node.attr['data-mode'] === 'map')
        tapMapNode(page, tab)
        await flush()
      }
      assert.deepEqual(app.signing, [[first.latestMomentCoverFileID]])
      assert.equal(image(), undefined)

      if (transition === '后台签名成功') {
        page.onHide()
        pending.resolve()
        await flush()
        const loaded = image()
        assert.equal(loaded?.attr.src, url('round-87-first-1'))
        await show()
        assert.equal(image()?.attr.src, loaded.attr.src)
        assert.equal(image()?.attr['data-cover-attempt'], loaded.attr['data-cover-attempt'])
        assert.equal(retry(), undefined)
        assert.equal(app.signing.length, 1)
        assert.equal(app.calls.filter(([action]) => action === 'listMapPlaces').length, 2)
        t.diagnostic('后台签名成功后返回，封面链接和图片版本保留，签名共 1 次，足迹统计共 2 次')
        return
      }

      pending.resolve()
      await flush()
      const loaded = image()
      assert.equal(loaded?.attr.src, url('round-87-first-1'))
      page.onHide()
      dispatchMapNode(target, loaded, loaded.attr.binderror)
      const previousRetry = retry()
      assert.ok(previousRetry, '原图片报错后应保留封面重试入口')
      selected = updated
      version++
      await show()
      const currentRetry = retry()
      const returnedSrc = image()?.attr.src
      const card = byClass(render(), embedded ? 'map-story' : 'story-card')
      t.diagnostic(`足迹更新后，封面=${returnedSrc || '无'}，重试=${Boolean(currentRetry)}，签名共 ${app.signing.length} 次`)
      assert.match(text(card), /编辑后的本站回忆/)
      assert.equal(app.signing.length, 1)
      assert.equal(returnedSrc, undefined, '刷新本站元数据不得重新挂载刚报错的链接')
      assert.ok(currentRetry, '同一封面的失败应在刷新后保留重试入口')
      tapMapNode(target, previousRetry)
      await flush()
      assert.equal(app.signing.length, 1, '旧失败按钮不应发起签名')
      tapMapNode(target, currentRetry)
      await flush()
      assert.equal(image()?.attr.src, url('round-87-first-2'))
      assert.equal(retry(), undefined)
      assert.deepEqual(app.signing, [[first.latestMomentCoverFileID], [first.latestMomentCoverFileID]])

      page.onHide()
      selected = replacement
      version++
      await show()
      assert.equal(image()?.attr.src, url('round-87-replacement'))
      assert.equal(retry(), undefined)
      assert.deepEqual(app.signing.at(-1), [replacement.latestMomentCoverFileID])
      assert.equal(app.calls.filter(([action]) => action === 'listMapPlaces').length, 3)
      assert.deepEqual(app.toasts, [])
    })
  }
}

for (const embedded of [false, true]) {
  for (const scenario of ['换图后旧签名成功', '换图后旧签名失败', '同图更新时重签尚未返回', '点当前地点重试坏图']) {
    const surface = embedded ? '回忆页足迹' : '独立足迹'
    test(`round 88 ${surface}：${scenario}`, async t => {
      const { renderPage, renderMoments, renderEmbeddedMap, nodes, byClass, text } = compileMapTemplates()
      const original = {
        ...story(placeA, 'round-88-story'), latestMomentCover: url('round-88-expired'), latestMomentContent: '原文',
      }
      const updated = { ...original, latestMomentContent: '编辑后的原文', momentCount: 2 }
      const replacement = { ...updated, latestMomentCover: '', latestMomentCoverFileID: file('round-88-new') }
      const delayed = deferred()
      const oldFails = scenario === '换图后旧签名失败'
      const changesCover = scenario.startsWith('换图')
      let snapshot = original
      let version = 7
      let originalSignatures = 0
      const app = mount(async (action, { expectedTimelineVersion }) => {
        if (action === 'listMapPlaces') return expectedTimelineVersion === version
          ? { timelineVersion: version, unchanged: true }
          : { ...places(snapshot), timelineVersion: version }
        if (action === 'resolveMediaUrls') return {}
        if (action === 'getMomentsBriefStats') return { total: 2 }
        if (action === 'getOnThisDayMoments') return { items: [], total: 0 }
        if (action === 'listMoments') return { items: [], total: 0, hasMore: false }
        assert.fail(`Unexpected local API action: ${action}`)
      }, async ([fileID]) => {
        if (fileID === replacement.latestMomentCoverFileID) return tempURLs([fileID])
        assert.equal(fileID, original.latestMomentCoverFileID)
        if (++originalSignatures === 1) await delayed.promise
        return { fileList: oldFails ? [] : [{ fileID, status: 0, tempFileURL: url('round-88-renewed') }] }
      }, { useReadDedup: true })
      const page = embedded ? app.moments() : app.map()
      const target = embedded ? page.embeddedMap : page
      const render = () => embedded ? renderEmbeddedMap({ ...target.properties, ...target.data }) : renderPage(page.data)
      const find = predicate => nodes(render()).find(node => node.attr && predicate(node.attr))
      const tab = () => nodes(renderMoments(page.data)).find(node => node.attr?.bindtap === 'onSwitchView' && node.attr['data-mode'] === 'map')
      const chip = () => embedded ? find(attr => attr.bindtap === 'onTapMapPlace' && attr['data-id'] === original.id)
        : visibleStationChip(page, render, nodes, original.id)
      const image = () => find(attr => attr.binderror === (embedded ? 'onMapCoverError' : 'onCoverError'))
      const retry = () => find(attr => attr.catchtap === (embedded ? 'onRetryMapCover' : 'onRetryCover'))
      const card = () => byClass(render(), embedded ? 'map-story' : 'story-card')
      const breakImage = node => dispatchMapNode(target, node, node.attr.binderror)
      await page.onLoad?.()
      await page.onShow()
      if (embedded) tapMapNode(page, tab())
      await flush()
      tapMapNode(target, chip())
      await flush()
      const expired = image()
      assert.equal(expired?.attr.src, original.latestMomentCover)
      breakImage(expired)
      assert.ok(retry())

      if (scenario === '点当前地点重试坏图') {
        tapMapNode(target, chip())
        await flush()
        const whilePending = image()?.attr.src
        delayed.resolve()
        await flush()
        const recovered = image()?.attr.src
        t.diagnostic(JSON.stringify({ whilePending: whilePending ?? null, recovered: recovered ?? null, signing: originalSignatures }))
        assert.deepEqual({ whilePending, recovered, signing: originalSignatures }, {
          whilePending: undefined, recovered: url('round-88-renewed'), signing: 1,
        })
        assert.equal(retry(), undefined)
        return
      }

      tapMapNode(target, retry())
      await flush()
      assert.equal(image(), undefined)
      assert.deepEqual(app.signing, [[original.latestMomentCoverFileID]])
      page.onHide()
      snapshot = changesCover ? replacement : updated
      version++
      await page.onShow()
      await flush()
      const beforeReceipt = image()?.attr.src
      assert.match(text(card()), /编辑后的原文/)
      assert.match(text(card()), /2 条回忆/)
      delayed.resolve()
      await flush()
      const afterReceipt = image()?.attr.src
      const attempt = image()?.attr['data-cover-attempt']
      breakImage(expired)
      const retryAfterOldError = Boolean(retry())
      const fallback = app.calls.filter(([action]) => action === 'resolveMediaUrls').length
      t.diagnostic(JSON.stringify({ beforeReceipt: beforeReceipt ?? null, afterReceipt: afterReceipt ?? null,
        retryAfterOldError, originalSignatures, fallback }))
      assert.deepEqual({ beforeReceipt, afterReceipt, retryAfterOldError }, {
        beforeReceipt: changesCover ? url('round-88-new') : undefined,
        afterReceipt: changesCover ? url('round-88-new') : url('round-88-renewed'),
        retryAfterOldError: false,
      })
      assert.equal(image()?.attr['data-cover-attempt'], attempt)
      assert.match(text(card()), /编辑后的原文/)
      assert.match(text(card()), /2 条回忆/)
      assert.equal(originalSignatures, oldFails ? 2 : 1)
      assert.equal(fallback, oldFails ? 1 : 0)
      assert.equal(app.calls.filter(([action]) => action === 'listMapPlaces').length, 2)
      tapMapNode(target, card())
      const route = app.navigation.at(-1)
      assertStoryRoute(route, original.latestMomentId)
      assert.deepEqual(JSON.parse(new URL(route, 'https://app.test').searchParams.get('filters')), { locationKey: original.id })
    })
  }
}

for (const embedded of [false, true]) {
  for (const switchStation of [false, true]) {
    const surface = embedded ? '回忆页足迹' : '独立足迹'
    const transition = switchStation ? '快速换站再返回' : '重复选择本站'
    test(`round 89 ${surface}：${transition}保留已确认的最近回忆`, async t => {
      const { renderPage, renderMoments, renderEmbeddedMap, nodes, byClass, text } = compileMapTemplates()
      const first = { id: 'round-89-a', location: placeA, content: '第一站的已确认原文' }
      const second = { id: 'round-89-b', location: placeB, content: '第二站的迟到原文' }
      const delayedSecond = deferred()
      const redundantLookup = deferred()
      const stationReads = []
      const app = mount(async (action, { locationKey, expectedTimelineVersion }) => {
        if (action === 'listMapPlaces') return expectedTimelineVersion === 7
          ? { timelineVersion: 7, unchanged: true }
          : { ...places(placeA, placeB), timelineVersion: 7 }
        if (action === 'getMomentsBriefStats') return { total: 2 }
        if (action === 'getOnThisDayMoments') return { items: [], total: 0 }
        assert.equal(action, 'listMoments')
        if (!locationKey) return { items: [], total: 0, hasMore: false }
        stationReads.push(locationKey)
        if (locationKey === placeB.id) {
          await delayedSecond.promise
          return { items: [second], total: 1, hasMore: false }
        }
        assert.equal(locationKey, placeA.id)
        if (stationReads.filter(id => id === placeA.id).length > 1) await redundantLookup.promise
        return { items: [first], total: 1, hasMore: false }
      }, undefined, { useReadDedup: true })
      const page = embedded ? app.moments() : app.map()
      const target = embedded ? page.embeddedMap : page
      const render = () => embedded ? renderEmbeddedMap({ ...target.properties, ...target.data }) : renderPage(page.data)
      const find = predicate => nodes(render()).find(node => node.attr && predicate(node.attr))
      const card = () => byClass(render(), embedded ? 'map-story' : 'story-card')
      const pick = place => tapMapNode(target, find(attr =>
        attr.bindtap === (embedded ? 'onTapMapPlace' : 'onTapPlace') && attr['data-id'] === place.id))
      const click = node => {
        const handler = node?.attr?.bindtap || node?.attr?.catchtap || node?.attr?.['bind:action']
        return dispatchMapNode(embedded && typeof target[handler] === 'function' ? target : page, node, handler)
      }

      await page.onLoad?.()
      await page.onShow()
      if (embedded) click(nodes(renderMoments(page.data)).find(node => node.attr?.bindtap === 'onSwitchView' && node.attr['data-mode'] === 'map'))
      await flush()
      assert.match(text(card()), /第一站的已确认原文/)
      if (switchStation) {
        pick(placeB)
        await flush()
        assert.match(text(card()), /第二站/)
        assert.doesNotMatch(text(card()), /第一站的已确认原文/)
      }
      pick(placeA)
      await flush()
      const beforeOldReceipt = text(card())
      delayedSecond.resolve()
      await flush()
      const afterOldReceipt = text(card())
      const reads = stationReads.slice()
      const operation = /打开回忆/.test(afterOldReceipt)
      if (operation) click(card())
      redundantLookup.resolve()
      await flush()
      t.diagnostic(JSON.stringify({ beforeOldReceipt, afterOldReceipt, reads, navigation: app.navigation.length }))
      assert.deepEqual(reads, switchStation ? [placeA.id, placeB.id] : [placeA.id])
      assert.match(beforeOldReceipt, /第一站的已确认原文/)
      assert.equal(afterOldReceipt, beforeOldReceipt)
      assert.equal(app.navigation.length, 1)
      const [route] = app.navigation
      assertStoryRoute(route, first.id)
      assert.deepEqual(JSON.parse(new URL(route, 'https://app.test').searchParams.get('filters')), { locationKey: placeA.id })

      page.onHide()
      await page.onShow()
      await flush()
      assert.equal(text(card()), beforeOldReceipt)
      assert.deepEqual(stationReads, reads)
    })
  }
}

for (const embedded of [false, true]) {
  for (const scenario of ['地点查询在途', '全量兜底在途并快速切站', '过期地点查询返回空结果']) {
    const surface = embedded ? '回忆页足迹' : '独立足迹'
    test(`round 90 ${surface}：${scenario}时按新足迹版本查找原文`, async t => {
      const { renderPage, renderMoments, renderEmbeddedMap, nodes, byClass, text } = compileMapTemplates()
      const old = { id: 'round-90-old', location: placeA, content: '旧版本站原文' }
      const current = { id: 'round-90-current', location: placeA, content: '新版本站原文' }
      const second = { id: 'round-90-second', location: placeB, content: '第二站原文' }
      const delayed = deferred()
      const switchStation = scenario === '全量兜底在途并快速切站'
      const oldMisses = scenario === '过期地点查询返回空结果'
      const stationReads = []
      const empty = { items: [], total: 0, hasMore: false }
      const result = item => ({ items: [item], total: 1, hasMore: false })
      let version = 7
      const app = mount(async (action, payload) => {
        if (action === 'listMapPlaces') return payload.expectedTimelineVersion === version
          ? { timelineVersion: version, unchanged: true }
          : { ...places({ ...placeA, momentCount: version - 6 }, placeB), timelineVersion: version }
        if (action === 'getMomentsBriefStats') return { total: 2 }
        if (action === 'getOnThisDayMoments') return empty
        assert.equal(action, 'listMoments')
        const { locationKey, limit } = payload
        if (!locationKey && limit !== 50) return empty
        const requestedVersion = version
        stationReads.push([requestedVersion, locationKey || '全量'])
        if (locationKey === placeB.id) return result(second)
        if (switchStation && locationKey) return empty
        if (requestedVersion === 7) {
          await delayed.promise
          return oldMisses ? empty : result(old)
        }
        return result(current)
      }, undefined, { useReadDedup: true })
      const page = embedded ? app.moments() : app.map()
      const target = embedded ? page.embeddedMap : page
      const render = () => embedded ? renderEmbeddedMap({ ...target.properties, ...target.data }) : renderPage(page.data)
      const find = predicate => nodes(render()).find(node => node.attr && predicate(node.attr))
      const card = () => byClass(render(), embedded ? 'map-story' : 'story-card')
      const pick = place => tapMapNode(target, find(attr =>
        attr.bindtap === (embedded ? 'onTapMapPlace' : 'onTapPlace') && attr['data-id'] === place.id))

      await page.onLoad?.()
      await page.onShow()
      if (embedded) tapMapNode(page, nodes(renderMoments(page.data)).find(node => node.attr?.bindtap === 'onSwitchView' && node.attr['data-mode'] === 'map'))
      await flush()
      const oldReads = switchStation ? [[7, placeA.id], [7, '全量']] : [[7, placeA.id]]
      assert.deepEqual(stationReads, oldReads)
      assert.match(text(card()), /正在(?:查找本站回忆|加载最近回忆)/)
      page.onHide()
      await page.onShow()
      await flush()
      assert.deepEqual(stationReads, oldReads, '版本未变时保留在途补查')

      page.onHide()
      version++
      await page.onShow()
      await flush()
      const beforeSwitch = text(card())
      if (switchStation) {
        pick(placeB)
        await flush()
        assert.match(text(card()), /第二站原文/)
        pick(placeA)
        await flush()
      }
      const beforeOldReceipt = text(card())
      delayed.resolve()
      await flush()
      const afterOldReceipt = text(card())
      if (/打开回忆/.test(afterOldReceipt)) tapMapNode(target, card())
      const route = app.navigation.at(-1)
      t.diagnostic(JSON.stringify({ stationReads, beforeSwitch, beforeOldReceipt, afterOldReceipt, route }))
      assert.deepEqual(stationReads, [...oldReads, [8, placeA.id], ...(switchStation ? [[8, '全量'], [8, placeB.id]] : [])])
      assert.match(beforeSwitch, /2 条回忆.*新版本站原文/)
      assert.equal(beforeOldReceipt, beforeSwitch)
      assert.equal(afterOldReceipt, beforeOldReceipt)
      assert.equal(app.navigation.length, 1)
      assertStoryRoute(route, current.id)
      assert.deepEqual(JSON.parse(new URL(route, 'https://app.test').searchParams.get('filters')), { locationKey: placeA.id })
    })
  }
}

for (const embedded of [false, true]) {
  for (const scenario of ['保留封面失败', '沿用在途重签', '已换封面']) {
    const surface = embedded ? '回忆页足迹' : '独立足迹'
    test(`round 91 ${surface}：旧协议返页${scenario}`, async t => {
      const { renderPage, renderMoments, renderEmbeddedMap, nodes, byClass, text } = compileMapTemplates()
      const expired = url('round-91-expired')
      const renewed = url('round-91-renewed')
      const replacement = url('round-91-replacement')
      const originalFile = file('round-91-original')
      const changesCover = scenario === '已换封面'
      const retryInFlight = scenario !== '保留封面失败'
      const lookup = deferred()
      const signing = deferred()
      let version = 7
      const empty = { items: [], total: 0, hasMore: false }
      const reads = []
      const app = mount(async (action, payload) => {
        if (action === 'listMapPlaces') return payload.expectedTimelineVersion === version
          ? { timelineVersion: version, unchanged: true }
          : { ...places({ ...placeA, momentCount: version - 6 }), timelineVersion: version }
        if (action === 'getMomentsBriefStats') return { total: 2 }
        if (action === 'getOnThisDayMoments') return empty
        assert.equal(action, 'listMoments')
        if (payload.locationKey !== placeA.id) return empty
        const refreshed = version === 8
        reads.push(version)
        if (refreshed) await lookup.promise
        const changed = refreshed && changesCover
        return { items: [{
          id: 'round-91-story', location: placeA, content: refreshed ? '编辑后的旧协议原文' : '旧协议原文',
          coverUrl: changed ? replacement : expired, images: [changed ? file('round-91-replacement') : originalFile],
        }], total: 1, hasMore: false }
      }, async ([fileID]) => {
        assert.equal(fileID, originalFile)
        await signing.promise
        return { fileList: [{ fileID, status: 0, tempFileURL: renewed }] }
      }, { useReadDedup: true })
      const page = embedded ? app.moments() : app.map()
      const target = embedded ? page.embeddedMap : page
      const render = () => embedded ? renderEmbeddedMap({ ...target.properties, ...target.data }) : renderPage(page.data)
      const find = predicate => nodes(render()).find(node => node.attr && predicate(node.attr))
      const image = () => find(attr => attr.binderror === (embedded ? 'onMapCoverError' : 'onCoverError'))
      const retry = () => find(attr => attr.catchtap === (embedded ? 'onRetryMapCover' : 'onRetryCover'))
      const card = () => byClass(render(), embedded ? 'map-story' : 'story-card')
      const breakImage = node => dispatchMapNode(target, node, node.attr.binderror)

      await page.onLoad?.()
      await page.onShow()
      if (embedded) tapMapNode(page, nodes(renderMoments(page.data)).find(node => node.attr?.bindtap === 'onSwitchView' && node.attr['data-mode'] === 'map'))
      await flush()
      const oldImage = image()
      assert.equal(oldImage?.attr.src, expired)
      breakImage(oldImage)
      const oldRetry = retry()
      assert.ok(oldRetry)
      if (retryInFlight) tapMapNode(target, oldRetry)
      await flush()
      assert.equal(image(), undefined)
      assert.equal(app.signing.length, Number(retryInFlight))

      page.onHide()
      version++
      await page.onShow()
      await flush()
      assert.deepEqual(reads, [7, 8], '返页仍需重查新快照的原文')
      assert.equal(image(), undefined)
      lookup.resolve()
      await flush()
      const refreshedSrc = image()?.attr.src
      const refreshedRetry = retry()
      t.diagnostic(JSON.stringify({ refreshedSrc: refreshedSrc ?? null, retry: Boolean(refreshedRetry), reads, signing: app.signing }))
      assert.equal(refreshedSrc, changesCover ? replacement : undefined)
      assert.equal(Boolean(refreshedRetry), !retryInFlight)
      assert.match(text(card()), /2 条回忆.*编辑后的旧协议原文/)
      tapMapNode(target, oldRetry)
      await flush()
      assert.equal(app.signing.length, Number(retryInFlight), '旧按钮不得再次签名')
      if (refreshedRetry) tapMapNode(target, refreshedRetry)
      signing.resolve()
      await flush()
      assert.equal(image()?.attr.src, changesCover ? replacement : renewed)
      breakImage(oldImage)
      assert.equal(retry(), undefined)
      assert.deepEqual(app.signing, [[originalFile]])
      tapMapNode(target, card())
      const route = app.navigation.at(-1)
      assertStoryRoute(route, 'round-91-story')
      assert.deepEqual(JSON.parse(new URL(route, 'https://app.test').searchParams.get('filters')), { locationKey: placeA.id })
    })
  }
}

for (const embedded of [false, true]) {
  for (const scenario of ['封面已报错', '重签已发出', '补查恢复后确认已换图']) {
    const surface = embedded ? '回忆页足迹' : '独立足迹'
    test(`round 92 ${surface}：最近回忆补查失败后重试，${scenario}`, async t => {
      const { renderPage, renderMoments, renderEmbeddedMap, nodes, byClass, text } = compileMapTemplates()
      const expired = url('round-92-expired')
      const renewed = url('round-92-renewed')
      const replacement = url('round-92-replacement')
      const originalFile = file('round-92-original')
      const changesCover = scenario === '补查恢复后确认已换图'
      const retryInFlight = scenario !== '封面已报错'
      const signing = deferred()
      const reads = []
      let version = 7
      let lookupOnline = true
      const empty = { items: [], total: 0, hasMore: false }
      const app = mount(async (action, payload) => {
        if (action === 'listMapPlaces') return payload.expectedTimelineVersion === version
          ? { timelineVersion: version, unchanged: true }
          : { ...places({ ...placeA, momentCount: version - 6 }), timelineVersion: version }
        if (action === 'getMomentsBriefStats') return { total: 2 }
        if (action === 'getOnThisDayMoments') return empty
        assert.equal(action, 'listMoments')
        if (payload.locationKey === placeA.id || payload.limit === 50) {
          reads.push([version, payload.locationKey ?? '全量'])
          if (!lookupOnline) throw Object.assign(new Error('合成补查失败'), { business: true })
        }
        if (payload.locationKey !== placeA.id) return empty
        const changed = version === 8 && changesCover
        return { items: [{
          id: 'round-92-story', location: placeA, content: version === 8 ? '恢复后的新版原文' : '旧版原文',
          coverUrl: changed ? replacement : expired,
          images: [changed ? file('round-92-replacement') : originalFile],
        }], total: 1, hasMore: false }
      }, async ([fileID]) => {
        assert.equal(fileID, originalFile)
        await signing.promise
        return { fileList: [{ fileID, status: 0, tempFileURL: renewed }] }
      }, { useReadDedup: true })
      const page = embedded ? app.moments() : app.map()
      const target = embedded ? page.embeddedMap : page
      const render = () => embedded ? renderEmbeddedMap({ ...target.properties, ...target.data }) : renderPage(page.data)
      const find = predicate => nodes(render()).find(node => node.attr && predicate(node.attr))
      const image = () => find(attr => attr.binderror === (embedded ? 'onMapCoverError' : 'onCoverError'))
      const coverRetry = () => find(attr => attr.catchtap === (embedded ? 'onRetryMapCover' : 'onRetryCover'))
      const storyRetry = () => find(attr => attr.catchtap === (embedded ? 'onRetryMapStory' : 'onRetryStory'))
      const card = () => byClass(render(), embedded ? 'map-story' : 'story-card')
      const breakImage = node => dispatchMapNode(target, node, node.attr.binderror)

      await page.onLoad?.()
      await page.onShow()
      if (embedded) tapMapNode(page, nodes(renderMoments(page.data)).find(node => node.attr?.bindtap === 'onSwitchView' && node.attr['data-mode'] === 'map'))
      await flush()
      const oldImage = image()
      assert.equal(oldImage?.attr.src, expired)
      breakImage(oldImage)
      const oldCoverRetry = coverRetry()
      assert.ok(oldCoverRetry)
      if (retryInFlight) tapMapNode(target, oldCoverRetry)
      await flush()
      assert.equal(app.signing.length, Number(retryInFlight))

      page.onHide()
      version++
      lookupOnline = false
      await page.onShow()
      await flush()
      const oldStoryRetry = storyRetry()
      assert.ok(oldStoryRetry, '返页后本站和全量补查均失败，应显示最近回忆重试')
      assert.equal(image(), undefined)
      assert.equal(coverRetry(), undefined)
      if (retryInFlight) signing.resolve()
      tapMapNode(target, oldStoryRetry)
      await flush()
      const currentStoryRetry = storyRetry()
      assert.ok(currentStoryRetry, '补查再次失败后应保留重试入口')
      assert.equal(image(), undefined, '原重签完成时仍需等待新版原文确认')
      assert.equal(coverRetry(), undefined)

      lookupOnline = true
      tapMapNode(target, oldStoryRetry)
      await flush()
      assert.equal(reads.length, 5, '旧的最近回忆重试不得重新补查')
      tapMapNode(target, currentStoryRetry)
      await flush()
      const recoveredSrc = image()?.attr.src
      const recoveredCoverRetry = coverRetry()
      t.diagnostic(JSON.stringify({ recoveredSrc: recoveredSrc ?? null, coverRetry: Boolean(recoveredCoverRetry), reads, signing: app.signing }))
      assert.deepEqual(reads, [[7, placeA.id], [8, placeA.id], [8, '全量'], [8, placeA.id], [8, '全量'], [8, placeA.id]])
      assert.equal(storyRetry(), undefined)
      assert.match(text(card()), /2 条回忆.*恢复后的新版原文/)
      assert.equal(recoveredSrc, changesCover ? replacement : retryInFlight ? renewed : undefined)
      assert.equal(Boolean(recoveredCoverRetry), !retryInFlight)
      tapMapNode(target, oldCoverRetry)
      await flush()
      assert.equal(app.signing.length, Number(retryInFlight), '旧的封面按钮不得触发签名')
      if (recoveredCoverRetry) tapMapNode(target, recoveredCoverRetry)
      signing.resolve()
      await flush()
      assert.equal(image()?.attr.src, changesCover ? replacement : renewed)
      breakImage(oldImage)
      assert.equal(coverRetry(), undefined)
      assert.deepEqual(app.signing, [[originalFile]])
      tapMapNode(target, card())
      const [route] = app.navigation
      assert.equal(app.navigation.length, 1)
      assertStoryRoute(route, 'round-92-story')
      assert.deepEqual(JSON.parse(new URL(route, 'https://app.test').searchParams.get('filters')), { locationKey: placeA.id })
    })
  }
}

for (const embedded of [false, true]) {
  for (const scenario of [
    '封面已报错', '重签在第二站完成', '切回后重签才完成', '补查确认已换图',
    '重签在第二站失败', '切回后重签才失败', '重签失败后再次切站', '显式重签期间再次切站',
  ]) {
    const surface = embedded ? '回忆页足迹' : '独立足迹'
    const signingFails = /失败|显式重签/.test(scenario)
    test(`round ${signingFails ? 94 : 93} ${surface}：最近回忆补查失败后换站往返，${scenario}`, async t => {
      const { renderPage, renderMoments, renderEmbeddedMap, nodes, byClass, text } = compileMapTemplates()
      const expired = url('round-93-expired')
      const renewed = url('round-93-renewed')
      const replacement = url('round-93-replacement')
      const secondCover = url('round-93-second')
      const originalFile = file('round-93-original')
      const changesCover = scenario === '补查确认已换图'
      const retryInFlight = scenario !== '封面已报错'
      const signWhileAway = /在第二站/.test(scenario)
      const signing = deferred()
      const explicitSigning = deferred()
      let fallback = 0
      let firstSigningFailed = false
      const reads = []
      let version = 7
      let lookupOnline = true
      const empty = { items: [], total: 0, hasMore: false }
      const app = mount(async (action, payload) => {
        if (action === 'resolveMediaUrls') {
          assert.ok(signingFails)
          assert.deepEqual(payload.fileIDs, [originalFile])
          fallback++
          return {}
        }
        if (action === 'listMapPlaces') return payload.expectedTimelineVersion === version
          ? { timelineVersion: version, unchanged: true }
          : { ...places({ ...placeA, momentCount: version - 6 }, placeB), timelineVersion: version }
        if (action === 'getMomentsBriefStats') return { total: 3 }
        if (action === 'getOnThisDayMoments') return empty
        assert.equal(action, 'listMoments')
        const station = payload.locationKey
        if (station || payload.limit === 50) reads.push([version, station ?? '全量'])
        if (station === placeB.id) return { ...empty, items: [{
          id: 'round-93-second', location: placeB, content: '第二站原文', coverUrl: secondCover,
        }], total: 1 }
        if (!lookupOnline && (station === placeA.id || payload.limit === 50)) {
          throw Object.assign(new Error('合成补查失败'), { business: true })
        }
        if (station !== placeA.id) return empty
        const changed = version === 8 && changesCover
        return { ...empty, items: [{
          id: 'round-93-story', location: placeA, content: version === 8 ? '恢复后的新版原文' : '旧版原文',
          coverUrl: changed ? replacement : expired,
          images: [changed ? file('round-93-replacement') : originalFile],
        }], total: 1 }
      }, async ([fileID]) => {
        assert.equal(fileID, originalFile)
        if (signingFails && firstSigningFailed) await explicitSigning.promise
        else {
          await signing.promise
          if (signingFails) return { fileList: [] }
        }
        return { fileList: [{ fileID, status: 0, tempFileURL: renewed }] }
      }, { useReadDedup: true })
      const page = embedded ? app.moments() : app.map()
      const target = embedded ? page.embeddedMap : page
      const render = () => embedded ? renderEmbeddedMap({ ...target.properties, ...target.data }) : renderPage(page.data)
      const find = predicate => nodes(render()).find(node => node.attr && predicate(node.attr))
      const image = () => find(attr => attr.binderror === (embedded ? 'onMapCoverError' : 'onCoverError'))
      const coverRetry = () => find(attr => attr.catchtap === (embedded ? 'onRetryMapCover' : 'onRetryCover'))
      const storyRetry = () => find(attr => attr.catchtap === (embedded ? 'onRetryMapStory' : 'onRetryStory'))
      const card = () => byClass(render(), embedded ? 'map-story' : 'story-card')
      const pick = place => tapMapNode(target, find(attr =>
        attr.bindtap === (embedded ? 'onTapMapPlace' : 'onTapPlace') && attr['data-id'] === place.id))
      const breakImage = node => dispatchMapNode(target, node, node.attr.binderror)

      await page.onLoad?.()
      await page.onShow()
      if (embedded) tapMapNode(page, nodes(renderMoments(page.data)).find(node => node.attr?.bindtap === 'onSwitchView' && node.attr['data-mode'] === 'map'))
      await flush()
      const oldImage = image()
      assert.equal(oldImage?.attr.src, expired)
      breakImage(oldImage)
      const oldCoverRetry = coverRetry()
      assert.ok(oldCoverRetry)
      if (retryInFlight) tapMapNode(target, oldCoverRetry)
      await flush()
      assert.equal(app.signing.length, Number(retryInFlight))

      page.onHide()
      version++
      lookupOnline = false
      await page.onShow()
      await flush()
      const oldStoryRetry = storyRetry()
      assert.ok(oldStoryRetry, '本站和全量补查均失败，应显示最近回忆重试')
      assert.equal(image(), undefined)
      pick(placeB)
      await flush()
      assert.match(text(card()), /第二站原文/)
      assert.equal(image()?.attr.src, secondCover)
      tapMapNode(target, oldStoryRetry)
      if (signWhileAway) signing.resolve()
      await flush()
      assert.equal(image()?.attr.src, secondCover, '本站旧回执和按钮均不得改写第二站')
      assert.equal(coverRetry(), undefined)

      lookupOnline = true
      pick(placeA)
      await flush()
      const srcOnReturn = image()?.attr.src
      const currentCoverRetry = coverRetry()
      t.diagnostic(JSON.stringify({ srcOnReturn: srcOnReturn ?? null, coverRetry: Boolean(currentCoverRetry), reads, signing: app.signing }))
      assert.deepEqual(reads, [[7, placeA.id], [8, placeA.id], [8, '全量'], [8, placeB.id], [8, placeA.id]])
      assert.equal(storyRetry(), undefined)
      assert.match(text(card()), /2 条回忆.*恢复后的新版原文/)
      assert.equal(srcOnReturn, changesCover ? replacement : signWhileAway && !signingFails ? renewed : undefined)
      assert.equal(Boolean(currentCoverRetry), !retryInFlight || (signingFails && signWhileAway))
      tapMapNode(target, oldCoverRetry)
      breakImage(oldImage)
      await flush()
      assert.equal(app.signing.length, signWhileAway && signingFails ? 2 : Number(retryInFlight), '旧封面事件不得触发签名')
      assert.equal(Boolean(coverRetry()), Boolean(currentCoverRetry))
      if (!signingFails && currentCoverRetry) tapMapNode(target, currentCoverRetry)
      signing.resolve()
      await flush()
      if (signingFails) {
        firstSigningFailed = true
        assert.equal(fallback, 1)
        assert.deepEqual(app.signing, [[originalFile], [originalFile]])
        assert.equal(image(), undefined)
        assert.ok(coverRetry(), '本站首次重签失败后应提供显式重试')
        if (scenario === '重签失败后再次切站') {
          const previousRetry = coverRetry()
          pick(placeB)
          await flush()
          assert.equal(image()?.attr.src, secondCover)
          assert.equal(coverRetry(), undefined)
          pick(placeA)
          await flush()
          tapMapNode(target, previousRetry)
          await flush()
          t.diagnostic(JSON.stringify({ afterFailureRoundTrip: image()?.attr.src ?? null,
            retry: Boolean(coverRetry()), signing: app.signing.length, fallback, reads }))
          assert.equal(image(), undefined, '再次切回时不得挂载已失败的链接')
          assert.equal(app.signing.length, 2, '被动切站和旧按钮不得发出签名')
          assert.ok(coverRetry(), '再次切回时当前显式重试仍应可用')
        }
        const retry = coverRetry()
        tapMapNode(target, retry)
        tapMapNode(target, retry)
        await flush()
        assert.equal(image(), undefined)
        assert.equal(coverRetry(), undefined)
        assert.equal(app.signing.length, 3, '当前按钮只应发出一次新签名')
        if (scenario === '显式重签期间再次切站') {
          pick(placeB)
          await flush()
          assert.equal(image()?.attr.src, secondCover)
          assert.equal(coverRetry(), undefined)
          pick(placeA)
          await flush()
          t.diagnostic(JSON.stringify({ duringRetryRoundTrip: image()?.attr.src ?? null,
            retry: Boolean(coverRetry()), signing: app.signing.length, fallback, reads }))
          assert.equal(image(), undefined, '再次切回时应继续等待在途显式重签')
          assert.equal(coverRetry(), undefined)
          assert.equal(app.signing.length, 3)
        }
        explicitSigning.resolve()
        await flush()
        assert.equal(fallback, 1)
        assert.equal(reads.length, 5)
      }
      assert.equal(image()?.attr.src, changesCover ? replacement : renewed)
      assert.equal(coverRetry(), undefined)
      assert.deepEqual(app.signing, Array.from({ length: signingFails ? 3 : 1 }, () => [originalFile]))
      tapMapNode(target, card())
      assert.equal(app.navigation.length, 1)
      const [route] = app.navigation
      assertStoryRoute(route, 'round-93-story')
      assert.deepEqual(JSON.parse(new URL(route, 'https://app.test').searchParams.get('filters')), { locationKey: placeA.id })
    })
  }
}

for (const embedded of [false, true]) {
  for (const legacy of [false, true]) {
    const scenarios = ['报错未重试', '切回时重签在途', '第二站重签成功', '第二站重签失败', '第二站期间换图']
    for (const { round, scenario, force = false, refreshRecovered = false, replaceOnRefresh = false } of [
      ...scenarios.map(scenario => ({ round: 95, scenario })),
      ...[...scenarios, '同原文同文件更换封面地址', '同地点更换最新原文'].map(scenario => ({ round: 97, scenario })),
      ...scenarios.map(scenario => ({ round: 98, scenario })),
      ...(legacy ? [
        { round: 98, scenario: '报错未重试', force: true },
        ...scenarios.map(scenario => ({ round: 99, scenario })),
        ...['报错未重试', '切回时重签在途', '第二站重签成功', '第二站期间换图']
          .map(scenario => ({ round: 99, scenario, refreshRecovered: true })),
        { round: 99, scenario: '第二站重签成功', refreshRecovered: true, replaceOnRefresh: true },
      ] : []),
    ]) {
      const surface = embedded ? '回忆页足迹' : '独立足迹'
      const removesSecond = round >= 98
      const failsLookup = round === 99
      const trip = removesSecond ? `${force ? '下拉强刷' : '返页刷新'}移除第二站` : round === 97 ? '在第二站刷新统计' : '普通往返'
      const followUp = failsLookup ? `，最近回忆补查失败后重试${refreshRecovered ? '并再次返页' : ''}${replaceOnRefresh ? '且换图' : ''}` : ''
      test(`round ${round} ${surface}：${legacy ? '旧统计已补原文' : '新统计有原文ID'}${trip}，${scenario}${followUp}`, async t => {
        const { renderPage, renderMoments, renderEmbeddedMap, renderComponent, nodes, byClass, text } = compileMapTemplates()
        const original = story(placeA, 'round-95-original')
        const expired = url('round-95-expired')
        const renewed = url('round-95-renewed')
        const replacement = url('round-95-replacement')
        const second = { ...story(placeB, 'round-95-second'), latestMomentCover: url('round-95-second') }
        const completion = deferred()
        const secondCompletion = deferred()
        const lateSecondUrl = url('round-98-late-second')
        const startsRetry = scenario !== '报错未重试'
        const failsAway = scenario === '第二站重签失败'
        const succeedsAway = scenario === '第二站重签成功'
        const changesFile = scenario === '第二站期间换图'
        const changesUrl = scenario === '同原文同文件更换封面地址'
        const changesStory = scenario === '同地点更换最新原文'
        const changed = changesFile || changesUrl || changesStory
        const empty = { items: [], total: 0, hasMore: false }
        const protocol = round >= 97 && !legacy ? { mapProtocol: 2 } : {}
        let version = 7
        let lookupBlocked = false
        let finishFailure = false
        let signCount = 0
        let fallback = 0
        const firstPlace = () => {
          const refreshedCover = version === 9 && replaceOnRefresh
          return { ...original,
            latestMomentId: version === 8 && changesStory ? 'round-97-replacement-story' : original.latestMomentId,
            latestMomentCover: (version >= 8 && changed) || refreshedCover ? replacement : expired,
            latestMomentCoverFileID: (version >= 8 && changesFile) || refreshedCover
              ? file('round-95-replacement') : original.latestMomentCoverFileID,
          }
        }
        const app = mount(async (action, payload) => {
          if (action === 'listMapPlaces') {
            if (payload.expectedTimelineVersion === version) return { ...protocol, timelineVersion: version, unchanged: true }
            const first = legacy && failsLookup ? { ...placeA, momentCount: version === 7 ? 1 : 2 }
              : legacy ? placeA : firstPlace()
            const visible = removesSecond && version >= 8
              ? [first] : [first, { ...second, momentCount: version - 6 }]
            return { ...places(...visible), ...protocol, timelineVersion: version }
          }
          if (action === 'getMomentsBriefStats') return { total: 2 }
          if (action === 'getOnThisDayMoments') return empty
          if (action === 'resolveMediaUrls') {
            fallback++
            assert.deepEqual(payload.fileIDs, [original.latestMomentCoverFileID])
            return {}
          }
          assert.equal(action, 'listMoments')
          if (lookupBlocked && (payload.locationKey === placeA.id || payload.limit === 50)) {
            throw Object.assign(new Error('合成补查失败'), { business: true })
          }
          if (payload.locationKey !== placeA.id) return empty
          const first = firstPlace()
          const content = failsLookup && version >= 8 ? '第一站更新后的合成原文' : '第一站合成原文'
          return { ...empty, items: [{ id: first.latestMomentId, location: placeA, content,
            coverUrl: first.latestMomentCover, images: [first.latestMomentCoverFileID],
          }], total: 1 }
        }, async ([fileID]) => {
          if (removesSecond && fileID === second.latestMomentCoverFileID) {
            await secondCompletion.promise
            return { fileList: [{ fileID, status: 0, tempFileURL: lateSecondUrl }] }
          }
          assert.equal(fileID, original.latestMomentCoverFileID)
          signCount++
          if (signCount === 1) await completion.promise
          if (failsAway && !finishFailure) return { fileList: [] }
          return { fileList: [{ fileID, status: 0, tempFileURL: renewed }] }
        }, { useReadDedup: true })
        const page = embedded ? app.moments() : app.map()
        const target = embedded ? page.embeddedMap : page
        const render = () => embedded ? renderEmbeddedMap({ ...target.properties, ...target.data }) : renderPage(page.data)
        const find = predicate => nodes(render()).find(node => node.attr && predicate(node.attr))
        const image = () => find(attr => attr.binderror === (embedded ? 'onMapCoverError' : 'onCoverError'))
        const retry = () => find(attr => attr.catchtap === (embedded ? 'onRetryMapCover' : 'onRetryCover'))
        const pickList = place => tapMapNode(target, find(attr =>
          attr.bindtap === (embedded ? 'onTapMapPlace' : 'onTapPlace') && attr['data-id'] === place.id))
        let definition
        loadTS('subpages/map/components/footprint-map/footprint-map', {
          '../../../../services/theme': { getMapTheme: () => ({ accent: '#897' }) },
        }, { Component: options => { definition = options } })
        const component = {
          ...definition.methods,
          data: structuredClone(definition.data),
          setData: patch => applyMarkerPatch(component.data, patch),
          triggerEvent: (name, detail) => {
            assert.equal(name, 'select')
            const map = find(attr => attr.bindselect === 'onSelectMapPlace')
            target[map.attr.bindselect]({ detail })
          },
        }
        const pickMarker = place => {
          const selectedId = embedded ? target.data.selectedMapPlaceId : page.data.selectedPlaceId
          renderMarkers(definition, component, target.data.places, selectedId)
          const map = nodes(renderComponent({ ...component.data, overview: false })).find(node => node.tag === 'wx-map')
          const marker = component.data.markers.find(marker => marker.latitude === place.latitude)
          component[map.attr.bindmarkertap]({ detail: { markerId: marker.id } })
        }
        const breakImage = node => dispatchMapNode(target, node, node.attr.binderror)

        await page.onLoad?.()
        await page.onShow()
        if (embedded) tapMapNode(page, nodes(renderMoments(page.data)).find(node => node.attr?.bindtap === 'onSwitchView' && node.attr['data-mode'] === 'map'))
        await flush()
        const expiredImage = image()
        assert.equal(expiredImage?.attr.src, expired)
        breakImage(expiredImage)
        const oldRetry = retry()
        assert.ok(oldRetry)
        if (startsRetry) tapMapNode(target, oldRetry)
        await flush()
        assert.equal(signCount, Number(startsRetry))

        pickMarker(placeB)
        await flush()
        assert.equal(image()?.attr.src, second.latestMomentCover)
        if (removesSecond) {
          const card = () => byClass(render(), embedded ? 'map-story' : 'story-card')
          const secondCard = card()
          const secondImage = image()
          breakImage(secondImage)
          const secondRetry = retry()
          tapMapNode(target, secondRetry)
          if (failsAway || succeedsAway) completion.resolve()
          await flush()
          assert.equal(app.signing.filter(ids => ids.includes(second.latestMomentCoverFileID)).length, 1)
          const signingBeforeReturn = signCount
          const legacyReadCount = () => app.calls.filter(([action, payload]) =>
            action === 'listMoments' && payload.locationKey === placeA.id).length
          const legacyReadsBeforeReturn = legacyReadCount()
          const fallbackReads = () => app.calls.filter(([action, payload]) => action === 'listMoments' && payload.limit === 50).length
          const fallbackReadsBeforeReturn = fallbackReads()
          const storyRetry = () => find(attr => attr.catchtap === (embedded ? 'onRetryMapStory' : 'onRetryStory'))
          if (failsAway) finishFailure = true
          const imageWrites = []
          const setData = target.setData.bind(target)
          target.setData = (patch, done) => {
            setData(patch, done)
            imageWrites.push(image()?.attr.src)
          }
          version++
          lookupBlocked = failsLookup
          if (force) await page.onPullDownRefresh()
          else {
            page.onHide()
            await page.onShow()
          }
          await flush()
          if (!embedded) assert.equal(page.mapSnapshot.timelineVersion, 8)
          assert.deepEqual(target.data.places.map(place => place.id), [placeA.id])
          assert.ok(target.data.mapOverview)
          assert.equal(legacyReadCount() - legacyReadsBeforeReturn, Number(legacy))
          assert.equal(app.calls.filter(([action]) => action === 'listMapPlaces').at(-1)[1].expectedTimelineVersion,
            force ? undefined : 7)
          if (failsLookup) {
            const failedLookup = storyRetry()
            assert.ok(failedLookup, '自动切站后补查失败，应显示最近回忆重试')
            assert.equal(image(), undefined)
            assert.equal(retry(), undefined)
            assert.equal(fallbackReads() - fallbackReadsBeforeReturn, 1)
            page.onHide()
            await page.onShow()
            await flush()
            tapMapNode(target, failedLookup)
            await flush()
            assert.equal(legacyReadCount() - legacyReadsBeforeReturn, 1, '未变更快照和过期按钮不得新增补查')
            lookupBlocked = false
            const currentLookup = storyRetry()
            assert.ok(currentLookup)
            tapMapNode(target, currentLookup)
            tapMapNode(target, currentLookup)
            await flush()
            assert.equal(storyRetry(), undefined)
            assert.equal(legacyReadCount() - legacyReadsBeforeReturn, 2)
            assert.equal(fallbackReads() - fallbackReadsBeforeReturn, 1)
            assert.match(text(card()), /2 条回忆.*第一站更新后的合成原文/)
          }
          const srcOnReturn = image()?.attr.src
          const retryOnReturn = Boolean(retry())
          const mountedExpired = imageWrites.filter(src => src === expired).length
          const signingAfterReturn = signCount
          tapMapNode(target, secondCard)
          tapMapNode(target, secondRetry)
          tapMapNode(target, oldRetry)
          breakImage(secondImage)
          breakImage(expiredImage)
          secondCompletion.resolve()
          await flush()
          const lateSecondMounted = imageWrites.includes(lateSecondUrl)
          const expectedSrc = force ? expired : changed ? replacement : succeedsAway ? renewed : undefined
          const expectedRetry = !force && (!startsRetry || failsAway)
          t.diagnostic(JSON.stringify({ srcOnReturn: srcOnReturn ?? null, mountedExpired, retryOnReturn,
            signingBeforeReturn, signingAfterReturn, fallback, lateSecondMounted }))
          assert.equal(mountedExpired > 0, force, '仅下拉强刷沿用直接加载旧协议地址的行为')
          assert.equal(srcOnReturn, expectedSrc)
          assert.equal(retryOnReturn, expectedRetry)
          assert.equal(signingAfterReturn, signingBeforeReturn, '自动切站不得重新签名')
          assert.equal(fallback, Number(failsAway))
          assert.equal(app.navigation.length, 0, '移除地点的旧卡片不得打开原文')
          assert.equal(lateSecondMounted, false, '已移除地点的迟到签名不得替换当前封面')
          assert.equal(image()?.attr.src, expectedSrc)
          assert.equal(Boolean(retry()), expectedRetry)
          assert.equal(signCount, signingBeforeReturn, '旧图片和重试按钮不得重新签名')
          assert.equal(app.signing.filter(ids => ids.includes(second.latestMomentCoverFileID)).length, 1)
          if (force) breakImage(image())
          if (retry()) tapMapNode(target, retry())
          completion.resolve()
          await flush()
          assert.equal(image()?.attr.src, changed ? replacement : renewed)
          assert.equal(retry(), undefined)
          assert.equal(signCount, signingBeforeReturn + Number(expectedRetry || force))
          if (refreshRecovered) {
            const signed = signCount
            const writesBeforeRefresh = imageWrites.length
            version++
            page.onHide()
            await page.onShow()
            await flush()
            const writesAfterRefresh = imageWrites.slice(writesBeforeRefresh)
            const remountedExpired = writesAfterRefresh.filter(src => src === expired).length
            t.diagnostic(JSON.stringify({ remountedExpired, refreshedSrc: image()?.attr.src ?? null,
              additionalReads: legacyReadCount() - legacyReadsBeforeReturn, additionalSignatures: signCount - signed }))
            if (!embedded) assert.equal(page.mapSnapshot.timelineVersion, 9)
            else assert.equal(app.calls.filter(([action]) => action === 'listMapPlaces').at(-1)[1].expectedTimelineVersion, 8)
            assert.equal(legacyReadCount() - legacyReadsBeforeReturn, 3)
            assert.equal(remountedExpired, 0, '再次返页不得重新挂载已失败的图片')
            assert.equal(image()?.attr.src, changed || replaceOnRefresh ? replacement : renewed)
            assert.equal(signCount, signed, '再次返页应复用已完成的签名或展示换图')
            assert.equal(retry(), undefined)
            assert.match(text(card()), /2 条回忆.*第一站更新后的合成原文/)
          }
          assert.match(text(card()), /第一站/)
          tapMapNode(target, card())
          assert.equal(app.navigation.length, 1)
          const [route] = app.navigation
          assertStoryRoute(route, firstPlace().latestMomentId)
          assert.deepEqual(JSON.parse(new URL(route, 'https://app.test').searchParams.get('filters')), { locationKey: placeA.id })
          return
        }
        if (round === 97 || changed) {
          page.onHide()
          version++
          await page.onShow()
          await flush()
          if (!embedded) assert.equal(page.mapSnapshot.timelineVersion, 8)
          assert.equal((embedded ? target.data.selectedMapPlace : page.data.selectedPlace).id, placeB.id)
          assert.equal((embedded ? target.data.selectedMapPlace : page.data.selectedPlace).momentCount, 2)
        }
        if (failsAway || succeedsAway) completion.resolve()
        await flush()
        assert.equal(image()?.attr.src, second.latestMomentCover)
        assert.equal(retry(), undefined)
        const signingBeforeReturn = signCount
        if (failsAway) finishFailure = true
        const imageWrites = []
        const setData = target.setData.bind(target)
        target.setData = (patch, done) => {
          setData(patch, done)
          imageWrites.push(image()?.attr.src)
        }
        pickList(placeA)
        await flush()
        const srcOnReturn = image()?.attr.src
        const retryOnReturn = retry()
        t.diagnostic(JSON.stringify({ srcOnReturn: srcOnReturn ?? null, mountedExpired: imageWrites.includes(expired),
          retry: Boolean(retryOnReturn), signingBeforeReturn, signingAfterReturn: signCount, fallback }))
        assert.equal(imageWrites.includes(expired), false, '切回过程中不得重新挂载已失败的图片')
        assert.equal(srcOnReturn, changed ? replacement : succeedsAway ? renewed : undefined)
        assert.equal(Boolean(retryOnReturn), !startsRetry || failsAway)
        assert.equal(signCount, signingBeforeReturn, '被动切站不得重新签名')
        assert.equal(fallback, Number(failsAway))
        breakImage(expiredImage)
        tapMapNode(target, oldRetry)
        await flush()
        assert.equal(signCount, signingBeforeReturn)
        assert.equal(Boolean(retry()), Boolean(retryOnReturn))
        if (retryOnReturn) tapMapNode(target, retryOnReturn)
        completion.resolve()
        await flush()
        assert.equal(image()?.attr.src, changed ? replacement : renewed)
        assert.equal(retry(), undefined)
        assert.equal(signCount, signingBeforeReturn + Number(Boolean(retryOnReturn)))
        const card = byClass(render(), embedded ? 'map-story' : 'story-card')
        assert.match(text(card), /第一站/)
        tapMapNode(target, card)
        const route = app.navigation.at(-1)
        assertStoryRoute(route, firstPlace().latestMomentId)
        if (round === 97) assert.deepEqual(JSON.parse(new URL(route, 'https://app.test').searchParams.get('filters')), { locationKey: placeA.id })
      })
    }
  }
}

for (const embedded of [false, true]) {
  for (const legacy of [false, true]) {
    for (const scenario of ['新链接迟到', '旧链接进入缓存', '迟到回执返回已报错链接']) {
      const surface = embedded ? '回忆页足迹' : '独立足迹'
      test(`round 96 ${surface}：${legacy ? '旧统计' : '新统计'}，${scenario}`, async t => {
        const { renderPage, renderMoments, renderEmbeddedMap, nodes } = compileMapTemplates()
        const original = url('round-96-original')
        const renewed = url('round-96-renewed')
        const recovered = url('round-96-recovered')
        const first = { ...story(placeA, 'round-96-first'), latestMomentCover: original }
        const second = { ...story(placeB, 'round-96-second'), latestMomentCover: url('round-96-second') }
        const empty = { items: [], total: 0, hasMore: false }
        const completion = deferred()
        const oldCache = scenario === '旧链接进入缓存'
        const oldReceipt = scenario === '迟到回执返回已报错链接'
        let signing = 0
        const app = mount(async (action, payload) => {
          if (action === 'listMapPlaces') return { ...places(legacy ? placeA : first, second), timelineVersion: 7 }
          if (action === 'getMomentsBriefStats') return { total: 2 }
          if (action === 'getOnThisDayMoments') return empty
          assert.equal(action, 'listMoments')
          assert.equal(payload.locationKey, first.id)
          return { ...empty, items: [{ id: first.latestMomentId, location: placeA, content: '第一站合成原文',
            coverUrl: original, images: [first.latestMomentCoverFileID],
          }], total: 1 }
        }, async ([fileID]) => {
          assert.equal(fileID, first.latestMomentCoverFileID)
          const attempt = ++signing
          if (attempt === 2 && !oldCache) await completion.promise
          const signed = attempt === 1 ? renewed
            : attempt === 2 && (oldCache || oldReceipt) ? original : recovered
          return { fileList: [{ fileID, status: 0, tempFileURL: signed,
            ...(attempt === 1 && oldCache ? { maxAge: 30 } : {}),
          }] }
        }, { useReadDedup: true })
        const page = embedded ? app.moments() : app.map()
        const target = embedded ? page.embeddedMap : page
        const render = () => embedded ? renderEmbeddedMap({ ...target.properties, ...target.data }) : renderPage(page.data)
        const find = predicate => nodes(render()).find(node => node.attr && predicate(node.attr))
        const image = () => find(attr => attr.binderror === (embedded ? 'onMapCoverError' : 'onCoverError'))
        const retry = () => find(attr => attr.catchtap === (embedded ? 'onRetryMapCover' : 'onRetryCover'))
        const pick = place => tapMapNode(target, find(attr =>
          attr.bindtap === (embedded ? 'onTapMapPlace' : 'onTapPlace') && attr['data-id'] === place.id))
        const breakImage = node => dispatchMapNode(target, node, node.attr.binderror)

        await page.onLoad?.()
        await page.onShow()
        if (embedded) tapMapNode(page, nodes(renderMoments(page.data)).find(node => node.attr?.bindtap === 'onSwitchView' && node.attr['data-mode'] === 'map'))
        await flush()
        const originalImage = image()
        assert.equal(originalImage?.attr.src, original)
        breakImage(originalImage)
        const firstRetry = retry()
        tapMapNode(target, firstRetry)
        await flush()
        const renewedImage = image()
        assert.equal(renewedImage?.attr.src, renewed)
        assert.equal(signing, 1)
        breakImage(renewedImage)

        if (oldCache) {
          // A short-lived URL is rendered but not cached. Another media reader may cache an older URL.
          assert.equal(await app.resolveCoverFile(first.latestMomentCoverFileID), original)
        }
        const mounted = []
        const setData = target.setData.bind(target)
        target.setData = (patch, done) => {
          setData(patch, done)
          mounted.push(image()?.attr.src)
        }
        const beforeReturn = signing
        pick(placeB)
        await flush()
        assert.equal(image()?.attr.src, second.latestMomentCover)
        pick(placeA)
        await flush()
        assert.equal(image(), undefined)
        assert.ok(retry())
        tapMapNode(target, firstRetry)
        breakImage(originalImage)
        breakImage(renewedImage)
        await flush()
        assert.equal(signing, beforeReturn)
        tapMapNode(target, retry())
        await flush()
        if (!oldCache) {
          assert.equal(signing, 2)
          assert.equal(image(), undefined)
          pick(placeB)
          await flush()
          completion.resolve()
          await flush()
          assert.equal(image()?.attr.src, second.latestMomentCover)
          assert.equal(retry(), undefined)
          pick(placeA)
          await flush()
        }

        t.diagnostic(JSON.stringify({ shown: image()?.attr.src ?? null, retry: Boolean(retry()), signing,
          remountedFailed: mounted.filter(src => src === original || src === renewed) }))
        assert.deepEqual(mounted.filter(src => src === original || src === renewed), [], '不得重新挂载本站已报错的链接')
        if (oldReceipt) {
          assert.equal(image(), undefined)
          assert.equal(signing, 2)
          tapMapNode(target, retry())
          await flush()
        }
        assert.equal(image()?.attr.src, recovered)
        assert.equal(retry(), undefined)
        assert.equal(signing, oldCache || oldReceipt ? 3 : 2)
      })
    }
  }
}

test('编译后的足迹、回忆地图和地点合辑使用同一历史地点名称及原键', async () => {
  const { renderPage, renderComponent, renderMoments, nodes, byClass, text } = compileMapTemplates()
  const address = '苏州市吴中区湖滨路'
  const unnamed = { id: '31.0000,120.0000', latitude: 31, longitude: 120, address }
  const anonymous = { id: '32.0000,120.0000', latitude: 32, longitude: 120, name: ' \t ', address: ' ' }
  const rows = [
    post(placeA, 'named-a', '2024-10-15', { location: { ...placeA, name: '中心广场', address: '上海市' } }),
    post(placeB, 'named-b', '2024-10-14', { location: { ...placeB, name: '中心广场', address: '苏州市' } }),
    post(unnamed, 'legacy-photo', undefined, {
      location: unnamed, images: [file('legacy-photo')], createdAt: Date.parse('2024-10-12T17:00:00Z'),
    }),
    post(unnamed, 'older-at-same-stop', '2024-10-11', { location: unnamed }),
    post(anonymous, 'no-name-or-address', '2024-10-10', { location: anonymous }),
    post(anonymous, 'legacy-name-only', '2024-10-09', { location: { name: ' 中心广场 ' } }),
  ]
  const cloud = loadCloud(rows, [], { momentOrderVersion: 1, sign: async ({ fileList }) => tempURLs(fileList) })
  const app = mount((action, payload) => cloud.call(action, payload))
  const page = app.map()
  await page.onShow()
  let tree = renderPage(page.data)
  const chip = id => nodes(tree).find(node => node.attr?.['data-id'] === id)
  assert.equal(text(byClass(chip(placeA.id), 'place-chip__address')), '上海市')
  assert.equal(text(byClass(chip(placeB.id), 'place-chip__address')), '苏州市')
  page[chip(placeB.id).attr.bindtap](tap(placeB.id))
  assert.equal(page.data.selectedPlaceId, placeB.id)

  let definition
  loadTS('subpages/map/components/footprint-map/footprint-map', {
    '../../../../services/theme': { getMapTheme: () => ({ accent: '#897' }) },
  }, { Component: options => { definition = options } })
  const mapBinding = nodes(tree).find(node => node.tag === 'wx-footprint-map').attr.bindselect
  const component = {
    ...definition.methods,
    data: structuredClone(definition.data),
    setData: patch => Object.assign(component.data, structuredClone(patch)),
    triggerEvent: (name, detail) => {
      assert.equal(name, 'select')
      page[mapBinding]({ detail })
    },
  }
  renderMarkers(definition, component, page.data.places, page.data.selectedPlaceId)
  const nativeMap = nodes(renderComponent({ ...component.data, overview: page.data.mapOverview })).find(node => node.tag === 'wx-map')
  const marker = component.data.markers.find(marker => marker.latitude === unnamed.latitude)
  component[nativeMap.attr.bindmarkertap]({ detail: { markerId: marker.id } })
  await flush()
  assert.equal(page.data.selectedPlaceId, unnamed.id)
  assert.deepEqual(app.signing, [[file('legacy-photo')]])
  tree = renderPage(page.data)
  const image = byClass(tree, 'story-card__image')
  assert.equal(image.attr.src, url('legacy-photo'))
  assert.doesNotMatch(image.attr.class, /\bis-loaded\b/)
  dispatchMapNode(page, image, image.attr.bindload)
  assert.match(byClass(renderPage(page.data), 'story-card__image').attr.class, /\bis-loaded\b/)
  assert.match(text(byClass(tree, 'story-card__foot')), /最近记录 · 2024\.10\.13/)
  dispatchMapNode(page, image, image.attr.binderror)
  tree = renderPage(page.data)
  assert.equal(byClass(tree, 'story-card__image'), undefined)
  assert.equal(text(byClass(tree, 'story-card__retry')), '封面加载失败 · 重试')
  assert.equal(byClass(tree, 'story-card__retry').attr.catchtap, 'onRetryCover')
  const card = byClass(tree, 'story-card')
  tapMapNode(page, card)
  assertStoryRoute(app.navigation.at(-1), 'legacy-photo')
  assert.deepEqual(JSON.parse(new URL(app.navigation.at(-1), 'https://app.test').searchParams.get('filters')), { locationKey: unnamed.id })
  app.finishDetail()
  page.onHide()
  await page.onShow()
  const all = byClass(renderPage(page.data), 'place-memories')
  tapMapNode(page, all)
  const pendingContext = app.takeContext()
  app.finishTab()
  assert.equal(app.navigation.at(-1), '/pages/moments/moments')
  const { locationKey, label } = await pendingContext
  assert.equal(locationKey, unnamed.id)
  const list = await cloud.call('listMoments', { locationKey, cursor: null })
  assert.deepEqual(list.items.map(item => item.id), ['legacy-photo', 'older-at-same-stop'])

  assert.deepEqual({
    marker: marker.title ?? '', callout: marker.callout.content,
    chip: text(byClass(chip(unnamed.id), 'place-chip__name')),
    chipAria: chip(unnamed.id).attr.ariaLabel,
    anonymousChip: text(byClass(chip(anonymous.id), 'place-chip__name')),
    title: text(byClass(card, 'story-card__title')),
    duplicateAddress: text(byClass(card, 'story-card__address')),
    allAria: all.attr.ariaLabel, label: label ?? '',
  }, {
    marker: address, callout: `${address} · 2 条回忆`, chip: address, chipAria: `${address}，2 条回忆，最近记录 2024.10.13`,
    anonymousChip: '未命名地点（32.0000,120.0000）', title: address, duplicateAddress: '',
    allAria: `查看${address}的全部回忆`, label: address,
  })

  const { renderEmbeddedMap } = compileMapTemplates()
  const moments = app.moments()
  const embedded = moments.embeddedMap
  const renderMomentsPage = () => renderMoments(moments.data)
  const renderEmbedded = () => renderEmbeddedMap({ ...embedded.properties, ...embedded.data })
  const shown = {}
  const openTimeline = async (node, dataset, key, expectedIds) => {
    const start = app.calls.length
    const owner = typeof embedded[node.attr.bindtap] === 'function' ? embedded : moments
    owner[node.attr.bindtap]({ currentTarget: { dataset } })
    await flush()
    const requests = app.calls.slice(start).filter(([action]) => action === 'listMoments')
    assert.equal(requests.length, 1)
    assert.equal(requests[0][1].locationKey, key)
    assert.equal(requests[0][1].locationName, undefined)
    assert.equal(moments.data.loadError, '')
    const timeline = renderMomentsPage()
    const renderedIds = nodes(timeline).filter(node => node.attr?.bindtap === 'onTapScene')
      .map(node => node.attr['data-id'])
    assert.deepEqual(Array.from(renderedIds), expectedIds)
    return text(byClass(timeline, 'context-filter').children[0])
  }
  const embeddedChip = id => nodes(renderEmbedded()).find(node => node.attr?.['data-id'] === id)
  const embeddedStory = id => {
    const stop = embeddedChip(id)
    embedded[stop.attr.bindtap](tap(id))
    return byClass(renderEmbedded(), 'map-story')
  }
  const showMap = () => {
    moments.pageVisible = true
    moments.likeOwner = moments.currentLikeOwner()
    moments.setData({ bootState: 'ready', viewMode: 'map' })
    moments.beginEmbeddedMapLoad(false)
  }
  const start = app.calls.length
  showMap()
  await flush()
  assert.deepEqual(app.calls.slice(start).map(([action]) => action), ['listMapPlaces'])
  shown.sameNameAddresses = [placeA, placeB].map(place => text(byClass(embeddedChip(place.id), 'map-place-chip__address')))
  const embeddedFootprintMap = nodes(renderEmbedded()).find(node => node.tag === 'wx-footprint-map')
  component.triggerEvent = (name, detail) => {
    assert.equal(name, 'select')
    embedded[embeddedFootprintMap.attr.bindselect]({ detail })
  }
  renderMarkers(definition, component, embedded.data.places, embedded.data.selectedMapPlaceId)
  const embeddedMarker = component.data.markers.find(marker => marker.latitude === unnamed.latitude)
  shown.marker = embeddedMarker.title
  shown.callout = embeddedMarker.callout.content
  component[nativeMap.attr.bindmarkertap]({ detail: { markerId: embeddedMarker.id } })
  await flush()
  shown.addressChip = text(byClass(embeddedChip(unnamed.id), 'map-place-chip__name'))
  const story = byClass(renderEmbedded(), 'map-story')
  shown.addressStory = text(byClass(story, 'map-story__title'))
  shown.duplicateAddress = text(byClass(story, 'map-story__address'))
  embedded[story.attr.bindtap]()
  assertStoryRoute(app.navigation.at(-1), 'legacy-photo')
  assert.deepEqual(JSON.parse(new URL(app.navigation.at(-1), 'https://app.test').searchParams.get('filters')), { locationKey: unnamed.id })
  app.finishDetail()
  const mapLink = () => nodes(renderEmbedded()).find(node => node.attr?.bindtap === 'onOpenMapPlace')
  moments.setData({ mediaFilter: 'image' })
  shown.addressTimeline = await openTimeline(mapLink(), {}, unnamed.id, ['legacy-photo', 'older-at-same-stop'])
  assert.equal(moments.data.mediaFilter, '')
  await moments.onTogglePhotos()
  assert.deepEqual(Array.from(moments.rawMoments, item => item.id), ['legacy-photo'])

  // Keep the timeline instance and reopen the same station from the standalone map tab route.
  moments.onHide()
  tapMapNode(page, byClass(renderPage(page.data), 'place-memories'))
  const returning = moments.onShow()
  app.finishTab()
  await returning
  assert.equal(moments.data.mediaFilter, '')
  assert.deepEqual(Array.from(moments.rawMoments, item => item.id), ['legacy-photo', 'older-at-same-stop'])
  await moments.onTogglePhotos()
  assert.deepEqual(Array.from(moments.rawMoments, item => item.id), ['legacy-photo'])
  moments.onHide()
  showMap()
  await flush()
  shown.coordinateChip = text(byClass(embeddedChip(anonymous.id), 'map-place-chip__name'))
  shown.coordinateStory = text(byClass(embeddedStory(anonymous.id), 'map-story__title'))
  shown.coordinateTimeline = await openTimeline(mapLink(), {}, anonymous.id, ['no-name-or-address'])

  const coordinate = `未命名地点（${anonymous.id}）`
  const collectionNames = []
  await moments.onShow()
  for (const [key, expectedIds] of [
    [unnamed.id, ['legacy-photo', 'older-at-same-stop']],
    [anonymous.id, ['no-name-or-address']],
    [placeA.id, ['named-a']],
    [placeB.id, ['named-b']],
    ['name:中心广场', ['legacy-name-only']],
  ]) {
    moments.setData({ viewMode: 'collections' })
    if (!moments.collectionsLoaded) await moments.loadCollections()
    const placesTab = nodes(renderMomentsPage()).find(node => node.attr?.['data-collection-section'] === 'places')
    assert.ok(placesTab)
    tapMapNode(moments, placesTab)
    assert.equal(moments.data.collectionSection, 'places')
    const row = nodes(renderMomentsPage()).find(node => node.attr?.bindtap === 'onTapCollectionPlace' &&
      node.attr['data-location-key'] === key && !node.attr['data-media-filter'])
    assert.ok(row, `地点 ${key} 必须有可点开的入口`)
    const name = text(byClass(row, 'place-row__name'))
    if (key === placeA.id || key === placeB.id) {
      const address = text(byClass(row, 'place-row__address'))
      assert.equal(address, key === placeA.id ? '上海市' : '苏州市')
    }
    const timeline = await openTimeline(row, {
      name: row.attr['data-name'], label: row.attr['data-label'], locationKey: row.attr['data-location-key'],
    }, key, expectedIds)
    collectionNames.push([name, timeline])
  }
  assert.deepEqual({ ...shown, collectionNames }, {
    sameNameAddresses: ['上海市', '苏州市'], marker: address, callout: `${address} · 2 条回忆`,
    addressChip: address, addressStory: address, duplicateAddress: '', addressTimeline: address,
    coordinateChip: coordinate, coordinateStory: coordinate, coordinateTimeline: coordinate,
    collectionNames: [[address, address], [coordinate, coordinate],
      ['中心广场', '中心广场 · 上海市'], ['中心广场', '中心广场 · 苏州市'], ['中心广场', '中心广场']],
  })
})

test('#67 编译入口轻读九条带图到访，第一次、最近一次及其他均可打开原文', async () => {
  const { renderPage, byClass, nodes, text } = compileMapTemplates()
  const rows = Array.from({ length: 9 }, (_, index) => {
    const day = String(index + 1).padStart(2, '0')
    return post(placeA, `visit-${day}`, `2024-10-${day}`, {
      locationKey: placeA.id,
      location: { ...placeA, name: index < 5 ? '旧站名' : '新站名', address: index < 5 ? '旧地址' : '新地址' },
      content: `原文 ${day}`,
      images: [file(`photo-${day}`)],
    })
  })
  rows.push(post(placeB, 'other-place', '2024-10-08', { locationKey: placeB.id, location: { ...placeB, name: '新站名' } }))
  const signedOnServer = []
  const cloud = loadCloud(rows, [], { momentQueryVersion: 1, sign: async ({ fileList }) => {
    signedOnServer.push(...fileList)
    return tempURLs(fileList)
  } })
  const app = mount(cloud.call)
  const page = app.map()
  await page.onShow()
  await flush()
  const before = { calls: app.calls.length, queries: cloud.queries.length, signing: app.signing.length }
  const toggle = byClass(renderPage({ ...page.data, stationMenuOpen: true }), 'revisit-toggle')
  assert.equal(text(toggle), '重访本站')
  assert.equal(app.calls.filter(([action]) => action === 'listMoments').length, 0)
  await page[toggle.attr.bindtap]()

  const tree = renderPage(page.data)
  const section = byClass(tree, 'revisit')
  const content = text(section)
  assert.match(content, /第一次来2024\.10\.1原文 01 · 打开原文›最近一次来2024\.10\.9原文 09 · 打开原文›其他到访 · 7 条/)
  const visitButtons = nodes(section).filter(node => node.attr?.bindtap === 'onOpenVisit')
  assert.deepEqual(visitButtons.map(node => node.attr['data-id']), [
    'visit-01', 'visit-09', 'visit-08', 'visit-07', 'visit-06', 'visit-05', 'visit-04', 'visit-03', 'visit-02',
  ])
  assert.deepEqual(app.calls.slice(before.calls), [
    ['listMapPlaceVisits', { coupleId: 'space', placeId: placeA.id, expectedTimelineVersion: 0 }],
  ])
  assert.deepEqual(cloud.queries.slice(before.queries).map(({ name, type, limit, fields }) => [name, type, limit, structuredClone(fields)]), [
    ['moments', 'count', undefined, undefined],
    ['moments', 'get', 8, { _id: true, momentDate: true, createdAt: true, content: true }],
    ['moments', 'get', 1, { _id: true, momentDate: true, createdAt: true, content: true }],
  ])
  assert.deepEqual(signedOnServer, [])
  assert.deepEqual(app.signing.slice(before.signing), [])
  for (const button of visitButtons) {
    const id = button.attr['data-id']
    tapMapNode(page, button)
    assertStoryRoute(app.navigation.at(-1), id)
    assert.deepEqual(JSON.parse(new URL(app.navigation.at(-1), 'https://mini.test').searchParams.get('filters')), { locationKey: placeA.id })
    app.finishDetail()
    page.onHide()
    await page.onShow()
  }
  tapMapNode(page, byClass(renderPage(page.data), 'revisit__all'))
  assert.deepEqual(app.contexts, [{ locationKey: placeA.id, label: '新站名 · 新地址' }])
  assert.equal(page.data.selectedPlace.address, '新地址')
  app.finishTab()
})

test('#67 编译 V2 入口首次回填旧空间，第二次重访只读取本站', async t => {
  const { renderPage, byClass, nodes } = compileMapTemplates()
  for (const legacySort of [false, true]) {
    const content = '旅'.repeat(800)
    const rows = Array.from({ length: 9 }, (_, index) => {
      const day = String(index + 1).padStart(2, '0')
      return post(placeA, `visit-${day}`, `2024-10-${day}`, { content, images: [file(`visit-${day}`)] })
    })
    if (legacySort) {
      // This record sorts last by ID but is the earliest visit by its historical date.
      Object.assign(rows[0], { _id: 'z-legacy-first', momentDate: undefined, createdAt: undefined,
        time: Date.parse('2024-09-29T16:00:00Z') })
    }
    for (let index = 0; index < 259; index++) {
      rows.push(post(placeB, `other-${index}`, '2024-10-01', { content }))
    }
    const storedBytes = new Map(rows.map(row => [row._id, Buffer.byteLength(JSON.stringify(row))]))
    const docReads = []
    const serverSigning = []
    const cloud = loadCloud(rows, [], {
      ...(legacySort ? { momentOrderVersion: 1, momentTimeVersion: 0 } : {}),
      onMomentDocRead: id => docReads.push(id),
      sign: async ({ fileList }) => { serverSigning.push(...fileList); return tempURLs(fileList) },
    })
    const app = mount(cloud.call)
    const page = app.map()
    await page.onShow()
    await flush()
    assert.equal(page.mapSnapshot.mapProtocol, 2)
    assert.equal(page.data.selectedPlace.momentCount, 9)
    const toggle = () => page[byClass(renderPage({ ...page.data, stationMenuOpen: true }), 'revisit-toggle').attr.bindtap]()
    const start = { calls: app.calls.length, signing: app.signing.length }
    for (let opening = 1; opening <= 2; opening++) {
      const before = { queries: cloud.queries.length, docs: docReads.length }
      await toggle()
      assert.equal(page.data.revisitState, 'idle', `opening ${opening} must keep the V2 snapshot valid`)
      const links = nodes(byClass(renderPage(page.data), 'revisit')).filter(node => node.attr?.bindtap === 'onOpenVisit')
      assert.deepEqual(links.map(node => node.attr['data-id']), [
        legacySort ? 'z-legacy-first' : 'visit-01',
        'visit-09', 'visit-08', 'visit-07', 'visit-06', 'visit-05', 'visit-04', 'visit-03', 'visit-02',
      ])
      const reads = cloud.queries.slice(before.queries).filter(query => query.name === 'moments' && query.type === 'get')
      const docs = docReads.slice(before.docs)
      const batches = reads.map(query => query.ids.length)
      const projectedBytes = reads.reduce((sum, query) => sum + query.bytes, 0)
      const documentBytes = docs.reduce((sum, id) => sum + storedBytes.get(id), 0)
      t.diagnostic(`${legacySort ? 'legacy sort keys' : 'canonical sort keys'}, open ${opening}: ` +
        `DB projected batches [${batches.join(', ')}], ${projectedBytes} UTF-8 JSON bytes, ` +
        `${docs.length} transactional document reads (${documentBytes} JSON bytes)`)
      if (opening === 1) {
        assert.equal(docs.length, 268)
        assert.ok(rows.every(row => row.locationKey))
        await toggle()
        assert.equal(page.data.revisitOpen, false)
      } else {
        assert.deepEqual(batches, legacySort ? [9] : [8, 1])
        assert.ok(reads.every(query => query.ids.every(id => !id.startsWith('other-'))))
        assert.equal(docs.length, 0)
        assert.ok(projectedBytes < 25_000)
      }
    }
    assert.deepEqual(app.calls.slice(start.calls), Array.from({ length: 2 }, () => [
      'listMapPlaceVisits', { coupleId: 'space', placeId: placeA.id, expectedTimelineVersion: 0 },
    ]))
    assert.deepEqual(app.signing.slice(start.signing), [])
    assert.deepEqual(serverSigning, [])
  }
})

test('#67 首次回填中断后，可从 V2 重访按钮重试并完成', async () => {
  const { renderPage, byClass, nodes } = compileMapTemplates()
  const rows = [post(placeA, 'z-first', '2024-10-01'), post(placeA, 'z-last', '2024-10-02')]
  for (let index = 0; index < 101; index++) rows.push(post(placeB, `other-${index}`, '2024-09-01'))
  let migrationReads = 0
  let interrupt = false
  const cloud = loadCloud(rows, [], { failRead(name) {
    if (interrupt && name === 'moments' && ++migrationReads === 2) throw new Error('暂时连不上')
  } })
  const app = mount(async (action, payload) => {
    const result = await cloud.invoke(action, payload)
    if (!result.ok) throw new Error(result.error)
    return structuredClone(result.data)
  })
  const page = app.map()
  await page.onShow()
  interrupt = true
  const render = () => renderPage(page.data)
  await page[byClass(renderPage({ ...page.data, stationMenuOpen: true }), 'revisit-toggle').attr.bindtap]()
  assert.equal(page.data.revisitState, 'failed')
  assert.equal(rows.filter(row => row.locationKey).length, 100)
  interrupt = false
  const retry = nodes(byClass(render(), 'revisit')).find(node => node.attr?.bindtap === 'onRetryRevisit')
  await page[retry.attr.bindtap]()
  assert.equal(page.data.revisitState, 'idle')
  assert.equal(page.data.revisit.first.id, 'z-first')
  assert.equal(page.data.revisit.latest.id, 'z-last')
  assert.equal(page.mapSnapshot.timelineVersion, 0)
  assert.ok(rows.every(row => row.locationKey))
  assert.deepEqual(app.calls.map(([action]) => action), [
    'listMapPlaces', 'listMapPlaceVisits', 'listMapPlaces', 'listMapPlaceVisits',
  ])
})

test('足迹重访兼容筛选失效的旧云及无坐标历史站名，一次到访只有一个原文入口', async () => {
  const { renderPage, byClass, nodes, text } = compileMapTemplates()
  const historical = { ...placeA, id: 'name:旧站名', name: '旧站名', latestMomentId: 'single', latestMomentCoverFileID: '' }
  const unrelated = Array.from({ length: 50 }, (_, index) => ({
    id: `other-${index}`, momentDate: '2024-12-10', location: { ...placeB, name: '旧站名' },
  }))
  const rows = [...unrelated, {
    id: 'single', createdAt: Date.parse('2024-10-01T17:00:00Z'), content: '留在旧站名下', location: { name: ' 旧站名 ' },
  }]
  const app = mount(async (action, payload) => {
    if (action === 'listMapPlaces') return places(historical)
    assert.equal(action, 'listMoments')
    const items = rows.slice(payload.skip, payload.skip + payload.limit)
    return { items, total: rows.length, hasMore: payload.skip + items.length < rows.length }
  })
  const page = app.map()
  await page.onShow()
  await page.onToggleRevisit()
  const tree = renderPage(page.data)
  const section = byClass(tree, 'revisit')
  assert.match(text(section), /第一次来 · 最近一次来2024\.10\.2留在旧站名下 · 打开原文/)
  assert.equal(byClass(section, 'revisit__heading'), undefined)
  assert.equal(byClass(tree, 'story-card__media'), undefined)
  const links = nodes(tree).filter(node => node.attr?.bindtap === 'onOpenVisit')
  assert.deepEqual(links.map(node => node.attr['data-id']), ['single'])
  assert.deepEqual(app.calls.slice(1).map(([, { locationKey, skip }]) => [locationKey, skip]), [
    [historical.id, 0], [undefined, 0], [undefined, 50],
  ])
  tapMapNode(page, links[0])
  assertStoryRoute(app.navigation.at(-1), 'single')
})

test('已知旧云可以重新聚合，第一次、最近一次及其他均可打开原文', { skip: !process.env.OURS_PREVIOUS_CLOUD_REF }, async () => {
  const { renderPage, byClass, nodes } = compileMapTemplates()
  const sourceText = execFileSync('git', ['show', `${process.env.OURS_PREVIOUS_CLOUD_REF}:cloudfunctions/ours/index.js`], {
    cwd: root, encoding: 'utf8',
  })
  const rows = [
    post(placeA, 'first', '2024-10-01'), post(placeA, 'last', '2024-10-03'), post(placeA, 'middle', '2024-10-02'),
    post(placeB, 'unrelated', '2024-10-02', { location: { ...placeB, name: placeA.name } }),
  ]
  const { call } = loadCloud(rows, [], { sourceText })
  const app = mount(call)
  const page = app.map()
  await page.onShow()
  await page.onToggleRevisit()
  assert.equal(page.data.revisit.first.id, 'first')
  assert.equal(page.data.revisit.latest.id, 'last')
  const links = nodes(byClass(renderPage(page.data), 'revisit')).filter(node => node.attr?.bindtap === 'onOpenVisit')
  assert.deepEqual(links.map(link => link.attr['data-id']), ['first', 'last', 'middle'])
  for (const link of links) {
    const id = link.attr['data-id']
    tapMapNode(page, link)
    assertStoryRoute(app.navigation.at(-1), id)
    app.finishDetail()
    page.onHide()
    await page.onShow()
    await flush()
  }
  rows.push(post(placeA, 'new-last', '2024-10-04'))
  await page.onPullDownRefresh()
  assert.equal(page.data.selectedPlace.momentCount, 4)
  assert.equal(page.data.revisit.latest.id, 'new-last')
  assert.equal(page.data.revisit.first.id, 'first')
  assert.ok(app.calls.every(([, payload]) => payload.expectedTimelineVersion === undefined && !payload.validateVersionOnly))
  assert.equal(app.stoppedPullDowns, 1)
})

test('重访显示北京时间历史日期，缺失时间的原文仍可打开', async () => {
  const { renderPage, byClass, nodes, text } = compileMapTemplates()
  const rows = [
    post(placeA, 'dated', '2024-10-01'),
    post(placeA, 'legacy-time', undefined, { createdAt: undefined, time: Date.parse('2024-10-01T17:00:00Z'), content: '旧时间原文' }),
    post(placeA, 'no-time', undefined, { createdAt: undefined, content: '无日期原文' }),
  ]
  const { call } = loadCloud(rows, [], { momentOrderVersion: 1 })
  const app = mount(call)
  const page = app.map()
  await page.onShow()
  assert.equal(page.data.selectedPlace.latestMomentId, 'legacy-time')
  assert.equal(page.data.selectedPlace.latestDateLabel, '2024.10.2')
  await page.onToggleRevisit()
  const section = byClass(renderPage(page.data), 'revisit')
  assert.match(text(section), /第一次来日期未知无日期原文.*最近一次来2024\.10\.2旧时间原文/)
  const entry = nodes(section).find(node => node.attr?.['data-id'] === 'no-time')
  tapMapNode(page, entry)
  assertStoryRoute(app.navigation.at(-1), 'no-time')
})

test('重访在有界旧云补查仍缺最早证据时不显示首访，重试后去重并恢复原文', async () => {
  const { renderPage, byClass, nodes, text } = compileMapTemplates()
  const place = { ...placeA, momentCount: 2, latestMomentId: 'new', latestMomentCoverFileID: '' }
  const latest = { id: 'new', momentDate: '2024-10-02', location: place }
  const oldest = { id: 'old', momentDate: '2024-10-01', location: place }
  let recovered = false
  const app = mount(async (action, payload) => {
    if (action === 'listMapPlaces') return places(place)
    assert.equal(action, 'listMoments')
    if (payload.locationKey) throw new Error('旧云不支持地点参数')
    // 重复记录不能增加已确认到访数，且无限回包不能导致无限查询。
    return recovered ? [latest, latest, oldest] : { items: [latest], total: 999, hasMore: true }
  })
  const page = app.map()
  await page.onShow()
  await page.onToggleRevisit()
  const section = () => byClass(renderPage(page.data), 'revisit')
  assert.doesNotMatch(text(section()), /第一次来/)
  assert.match(text(section()), /最近一次来打开原文/)
  const latestLink = nodes(section()).find(node => node.attr?.bindtap === 'onOpenVisit')
  tapMapNode(page, latestLink)
  assertStoryRoute(app.navigation.at(-1), 'new')
  app.finishDetail()
  assert.equal(app.calls.filter(([action, payload]) => action === 'listMoments' && !payload.locationKey).length, 10)
  const retry = () => {
    const button = nodes(section()).find(node => node.tag === 'wx-button' && text(node).endsWith('重试'))
    assert.ok(button)
    return page[button.attr.bindtap]()
  }
  const beforeFailedRetry = app.calls.length
  await retry()
  const failedCalls = app.calls.slice(beforeFailedRetry)
  assert.deepEqual(failedCalls.map(([action, payload]) => [action, payload.locationKey]), [
    ['listMapPlaces', undefined], ['listMoments', place.id],
    ...Array.from({ length: 10 }, () => ['listMoments', undefined]),
  ])
  assert.doesNotMatch(text(section()), /第一次来/)
  const beforeRetry = app.calls.length
  recovered = true
  await retry()
  assert.deepEqual(app.calls.slice(beforeRetry).map(([action, payload]) => [action, payload.locationKey]), [
    ['listMapPlaces', undefined], ['listMoments', place.id], ['listMoments', undefined],
  ])
  assert.match(text(section()), /第一次来2024\.10\.1/)
  assert.deepEqual(nodes(section()).filter(node => node.attr?.bindtap === 'onOpenVisit').map(node => node.attr['data-id']), ['old', 'new'])
})

function mountStaleRevisit(compile, respond) {
  const { renderPage, byClass, nodes, text } = compile
  const rows = Array.from({ length: 9 }, (_, index) => {
    const day = `0${index + 1}`
    return post(placeA, `visit-${day}`, `2024-10-${day}`, { content: `原文 ${day}` })
  })
  rows.push(post(placeB, 'other-place', '2024-10-09', { createdAt: 1728720000001 }))
  const cloud = loadCloud(rows)
  const app = mount(respond ? (action, payload) => respond(action, payload, cloud.call) : cloud.call)
  const page = app.map()
  const render = () => renderPage(page.data)
  const section = () => byClass(render(), 'revisit')
  const toggle = () => tapMapNode(page, byClass(renderPage({ ...page.data, stationMenuOpen: true }), 'revisit-toggle'))
  const retryButton = () => {
    const button = nodes(section()).find(node => node.tag === 'wx-button' && text(node).endsWith('重试'))
    assert.ok(button, '编译后的 WXML 应显示重试按钮')
    return () => tapMapNode(page, button)
  }
  const open = async () => {
    await page.onShow()
    const chip = nodes(render()).find(node => node.attr?.['data-id'] === placeA.id)
    page[chip.attr.bindtap](tap(chip.attr['data-id']))
    assert.equal(page.data.selectedPlace.momentCount, 9)
    rows.push(post(placeA, 'visit-10', '2024-10-10', { content: '原文 10' }))
    // 模拟真实写入推进版本，让重新读取的站点统计绕开旧摘要。
    cloud.setTimelineVersion(1)
    await toggle()
    assert.equal(page.data.revisitState, 'failed')
    assert.doesNotMatch(text(section()), /第一次来/)
    assert.equal(page.data.selectedPlace.momentCount, 9)
  }
  return { app, page, rows, cloud, section, toggle, retryButton, open }
}

test('地图保持打开时新增第 10 条，编译后的重试按钮一次刷新原站并恢复准确的最近与首次', async () => {
  const compile = compileMapTemplates()
  const { app, page, section, retryButton, open } = mountStaleRevisit(compile)
  await open()
  const beforeRetry = app.calls.length
  const retry = retryButton()
  await retry()
  assert.deepEqual(app.calls.slice(beforeRetry).map(([action, { locationKey, limit, skip, validateVersionOnly }]) =>
    [action, locationKey, limit, skip, validateVersionOnly]), [
    ['listMapPlaces', undefined, undefined, undefined, undefined],
    ['listMapPlaceVisits', undefined, undefined, undefined, undefined],
  ])
  assert.equal(page.data.selectedPlaceId, placeA.id)
  assert.equal(page.data.selectedPlace.momentCount, 10)
  assert.equal(page.data.selectedPlace.latestMomentId, 'visit-10')
  assert.equal(page.data.mapOverview, false)
  assert.equal(page.data.revisitOpen, true)
  assert.equal(page.data.revisitState, 'idle')
  assert.match(compile.text(section()), /第一次来2024\.10\.1原文 01 · 打开原文›最近一次来2024\.10\.10原文 10 · 打开原文›/)
  assert.doesNotMatch(compile.text(section()), /重试/)
  assert.equal(compile.text(compile.byClass(section(), 'revisit__heading')), '其他到访 · 展示 7 / 8 条')
  const links = compile.nodes(section()).filter(node => node.attr?.bindtap === 'onOpenVisit')
  assert.deepEqual(links.map(node => node.attr['data-id']), [
    'visit-01', 'visit-10', 'visit-09', 'visit-08', 'visit-07', 'visit-06', 'visit-05', 'visit-04', 'visit-03',
  ])
  for (const link of links.slice(0, 2)) {
    const { 'data-id': id, 'data-place-id': placeId } = link.attr
    assert.equal(placeId, placeA.id)
    tapMapNode(page, link)
    assertStoryRoute(app.navigation.at(-1), id)
    app.finishDetail()
    page.onHide()
    await page.onShow()
  }
})

test('第305轮 重访预览不完整时从面板顶部查看全部到访', async t => {
  const { renderPage, byClass, nodes } = compileMapTemplates()
  for (const count of [9, 10]) {
    const rows = Array.from({ length: count }, (_, index) => {
      const day = String(index + 1).padStart(2, '0')
      return post(placeA, `visit-${day}`, `2024-10-${day}`, { locationKey: placeA.id })
    })
    const cloud = loadCloud(rows, [], { momentQueryVersion: 1 })
    const app = mount(cloud.call)
    const page = app.map()
    await page.onShow()
    await flush()
    await tapMapNode(page, byClass(renderPage({ ...page.data, stationMenuOpen: true }), 'revisit-toggle'))
    assert.equal(page.data.revisitState, 'idle')
    const tree = renderPage(page.data)
    const panel = byClass(tree, 'revisit')
    const actions = nodes(tree).filter(node => node.attr?.bindtap === 'onOpenVisit' || node.attr?.catchtap === 'onOpenPlace')
    const entries = actions.filter(node => node.attr.catchtap === 'onOpenPlace')
    assert.equal(entries.length, 1, '面板中只有一个完整到访入口')
    assert.equal(actions.length, 10)
    const preceding = actions.indexOf(entries[0])
    t.diagnostic(`${count} 次到访，完整入口前有 ${preceding} 个预览动作`)
    assert.equal(preceding, 0)
    assert.equal(nodes(panel).some(node => node.attr?.bindtap === 'onOpenPlacePhotos'), false)
    assert.equal(mapActions(page, compileMapTemplates()).menu('place-photos').attr.bindtap, 'onOpenPlacePhotos')
    const calls = app.calls.length
    tapMapNode(page, entries[0])
    assert.equal(app.contexts.length, 1)
    assert.equal(app.contexts[0].locationKey, placeA.id)
    assert.equal(app.calls.length, calls)
    app.finishTab()
  }
})

test('#45 重访总数和最新 ID 不变时，尾页后版本变化保留旧卡，重试后显示新首访', async () => {
  const { renderPage, byClass, nodes, text } = compileMapTemplates()
  const rows = Array.from({ length: 10 }, (_, index) => {
    const day = String(index + 1).padStart(2, '0')
    return post(placeA, `visit-${day}`, `2024-10-${day}`, { content: `原文 ${day}` })
  })
  const { call, queries, setTimelineVersion } = loadCloud(rows)
  let editAfterTailRead = false
  const checks = []
  const app = mount(async (action, payload) => {
    const before = queries.length
    const result = await call(action, { ...payload, mapProtocol: undefined })
    if (payload.validateVersionOnly) checks.push({ payload, result, queries: queries.slice(before) })
    if (action === 'listMoments' && payload.skip === 9 && editAfterTailRead) {
      editAfterTailRead = false
      assert.equal(result.total, 10)
      rows[0].content = '伴侣已修改首访'
      setTimelineVersion(2)
    }
    return result
  })
  const page = app.map()
  const section = () => byClass(renderPage(page.data), 'revisit')
  await page.onShow()
  await page.onToggleRevisit()
  const previous = structuredClone(page.data.revisit)
  assert.match(text(section()), /第一次来2024\.10\.1原文 01/)
  const beforeReturn = app.calls.length
  await page.onShow()
  assert.deepEqual(app.calls.slice(beforeReturn).map(([action, payload]) => [action, payload.expectedTimelineVersion]), [
    ['listMapPlaces', 0],
  ])
  assert.deepEqual(page.data.revisit, previous)

  setTimelineVersion(1)
  editAfterTailRead = true
  await page.onPullDownRefresh()
  assert.equal(page.data.selectedPlace.momentCount, 10)
  assert.equal(page.data.selectedPlace.latestMomentId, 'visit-10')
  assert.equal(page.data.revisitState, 'failed')
  assert.deepEqual(page.data.revisit, previous)
  assert.match(text(section()), /显示上次到访记录，更新失败/)
  assert.ok(nodes(section()).filter(node => node.attr?.bindtap === 'onOpenVisit').every(node => node.attr.disabled))
  const retry = nodes(section()).find(node => node.attr?.bindtap === 'onRetryRevisit')
  await page[retry.attr.bindtap]()
  assert.equal(page.data.selectedPlace.momentCount, 10)
  assert.equal(page.data.selectedPlace.latestMomentId, 'visit-10')
  assert.equal(page.data.revisitState, 'idle')
  assert.match(text(section()), /第一次来2024\.10\.1伴侣已修改首访/)
  assert.deepEqual(checks.map(({ payload, result, queries }) => [
    payload.expectedTimelineVersion, result, queries,
  ]), [
    [0, { timelineVersion: 0, unchanged: true }, []],
    [1, { timelineVersion: 2, unchanged: false }, []],
    [2, { timelineVersion: 2, unchanged: true }, []],
  ])
})

test('#45 新重访不合并同版本的旧核对请求', async () => {
  const rows = [post(placeA, 'day-one', '2024-10-01')]
  const { call, setTimelineVersion } = loadCloud(rows)
  const firstCheck = deferred()
  const releaseCheck = deferred()
  let checks = 0
  const app = mount(async (action, payload) => {
    const result = await call(action, { ...payload, mapProtocol: undefined })
    if (payload.validateVersionOnly && ++checks === 1) {
      firstCheck.resolve()
      await releaseCheck.promise
    }
    return result
  }, tempURLs, { useReadDedup: true })
  const page = app.map()
  await page.onShow()
  const previous = page.onToggleRevisit()
  await firstCheck.promise
  page.onToggleRevisit()
  rows[0].content = '编辑后原文'
  setTimelineVersion(1)
  const current = page.onToggleRevisit()
  try {
    await flush()
    assert.equal(checks, 2)
    assert.equal(page.data.revisitState, 'failed')
  } finally {
    releaseCheck.resolve()
    await Promise.all([previous, current])
  }
  assert.equal(page.data.revisit, null)
  await page.onRetryRevisit()
  assert.equal(page.data.revisit.first.content, '编辑后原文')
})

test('重试统计晚回时切站、收起、卸载或下拉均不会沿用旧请求', async t => {
  const compile = compileMapTemplates()
  for (const transition of ['切站并切回', '收起', '卸载', '下拉刷新']) {
    await t.test(transition, async () => {
      const pending = deferred()
      let holdStats = false
      const fixture = mountStaleRevisit(compile, (action, payload, call) => {
        if (action === 'listMapPlaces' && holdStats) {
          holdStats = false
          return pending.promise
        }
        return call(action, payload)
      })
      const { app, page, toggle, retryButton, open } = fixture
      await open()
      const beforeRetry = app.calls.length
      holdStats = true
      const retry = retryButton()
      const running = retry()
      const duplicate = retry()
      await flush()
      assert.equal(page.data.revisitState, 'loading')
      assert.deepEqual(app.calls.slice(beforeRetry).map(([action]) => action), ['listMapPlaces'])
      if (transition === '切站并切回') {
        page.onTapPlace(tap(placeB.id))
        page.onTapPlace(tap(placeA.id))
      } else if (transition === '收起') {
        toggle()
      } else if (transition === '卸载') {
        page.onUnload()
      } else {
        await page.onPullDownRefresh()
        await flush()
        assert.equal(app.stoppedPullDowns, 1)
        assert.equal(page.data.revisit.latest.id, 'visit-10')
      }
      const current = structuredClone(page.data)
      const callCount = app.calls.length
      pending.resolve(places({ ...placeB, latestMomentId: 'other-place' }))
      await Promise.all([running, duplicate])
      assert.deepEqual(page.data, current)
      assert.equal(app.calls.length, callCount)
    })
  }
})

test('重试统计失败仍可手动重试，刷新发现原站消失则退出重访', async () => {
  const compile = compileMapTemplates()
  let rejectStats = false
  const { app, page, rows, cloud, section, retryButton, open } = mountStaleRevisit(compile, (action, payload, call) => {
    if (action === 'listMapPlaces' && rejectStats) throw new Error('暂时连不上')
    return call(action, payload)
  })
  await open()
  rejectStats = true
  const beforeRetry = app.calls.length
  const retry = retryButton()
  await retry()
  assert.deepEqual(app.calls.slice(beforeRetry).map(([action]) => action), ['listMapPlaces'])
  assert.equal(page.data.selectedPlaceId, placeA.id)
  assert.equal(page.data.revisitOpen, true)
  assert.equal(page.data.revisitState, 'failed')
  rejectStats = false
  rows.splice(0, rows.length, rows.find(row => row._id === 'other-place'))
  cloud.setTimelineVersion(2)
  const currentRetry = retryButton()
  await currentRetry()
  assert.deepEqual(app.calls.slice(beforeRetry).map(([action]) => action), ['listMapPlaces', 'listMapPlaces'])
  assert.equal(page.data.selectedPlaceId, placeB.id)
  assert.equal(page.data.revisitOpen, false)
  assert.equal(page.data.revisitState, 'idle')
  assert.equal(section(), undefined)
})

test('切站或卸载后忽略旧重访结果，旧站按钮事件不能打开原文', async () => {
  const pendingA = deferred()
  const pendingRefresh = deferred()
  const a = { ...placeA, momentCount: 12, latestMomentId: 'a-new', latestMomentCoverFileID: '' }
  const b = { ...placeB, latestMomentId: 'b-only', latestMomentCoverFileID: '' }
  const bResult = { items: [{ id: 'b-only', momentDate: '2024-10-01', location: b }], total: 1, hasMore: false }
  let delayed = false
  const app = mount(async (action, payload) => {
    if (action === 'listMapPlaces') return places(a, b)
    assert.equal(action, 'listMoments')
    if (payload.locationKey === a.id) return pendingA.promise
    return delayed ? pendingRefresh.promise : bResult
  })
  const page = app.map()
  await page.onShow()
  const oldRequest = page.onToggleRevisit()
  assert.equal(page.data.revisitState, 'loading')
  page.onTapPlace(tap(b.id))
  assert.equal(page.data.revisitOpen, false)
  await page.onToggleRevisit()
  pendingA.resolve({ items: [], total: 12, hasMore: true })
  await oldRequest
  assert.equal(app.calls.filter(([action]) => action === 'listMoments').length, 2)
  assert.equal(page.data.revisit.first.id, 'b-only')
  page.onOpenVisit({ currentTarget: { dataset: { id: 'b-only', placeId: a.id,
    placeActionRevision: page.data.placeActionRevision } } })
  assert.deepEqual(app.navigation, [])

  delayed = true
  const previousRevisit = page.data.revisit
  await page.onShow()
  assert.equal(page.data.revisitState, 'loading')
  assert.deepEqual(page.data.revisit, previousRevisit, '刷新中保留当前站已确认的重访结果')
  page.onUnload()
  pendingRefresh.resolve(bResult)
  await flush()
  assert.deepEqual(page.data.revisit, previousRevisit, '卸载后迟到的结果不能替换旧结果')
})

test('回忆足迹标签回访轻量核对；版本改变后保留选中站并刷新地点和城市', async () => {
  const { renderMoments, renderEmbeddedMap, nodes, byClass, text } = compileMapTemplates()
  const rows = [
    post(placeA, 'a', '2024-10-02', { location: { ...placeA, city: '杭州市' } }),
    post(placeB, 'b', '2024-10-01', { location: { ...placeB, address: '河岸路' } }),
  ]
  const { call, queries, setTimelineVersion } = loadCloud(rows)
  const app = mount(call)
  const page = app.moments()
  const embedded = page.embeddedMap
  page.pageVisible = true
  page.likeOwner = page.currentLikeOwner()
  page.setData({ bootState: 'ready', feedLoaded: true })
  const renderHost = () => renderMoments(page.data)
  const render = () => renderEmbeddedMap({ ...embedded.properties, ...embedded.data })
  const switchTab = async mode => {
    const tab = nodes(renderHost()).find(node => node.attr?.['data-mode'] === mode)
    page[tab.attr.bindtap]({ currentTarget: { dataset: { mode } } })
    await flush()
  }
  await switchTab('map')
  assert.match(text(render()), /杭州市/)
  assert.match(text(byClass(render(), 'map-city-unknown')), /1 段回忆的城市未识别/)
  const chip = nodes(render()).find(node => node.attr?.bindtap === 'onTapMapPlace' && node.attr['data-id'] === placeB.id)
  embedded[chip.attr.bindtap](tap(placeB.id))
  await flush()
  await switchTab('timeline')
  const beforeReturn = queries.length
  await switchTab('map')
  assert.equal(app.calls.at(-1)[1].expectedTimelineVersion, 0)
  assert.equal(queries.length, beforeReturn)
  assert.equal(embedded.data.selectedMapPlaceId, placeB.id)

  await switchTab('timeline')
  rows[1].location = { ...rows[1].location, name: '苏州新站名', city: '苏州市' }
  setTimelineVersion(1)
  await switchTab('map')
  assert.equal(embedded.data.selectedMapPlaceId, placeB.id)
  assert.equal(embedded.data.mapOverview, false)
  assert.equal(embedded.data.mapMemoryCount, 2)
  assert.equal(text(byClass(render(), 'map-story__title')), '苏州新站名')
  assert.match(text(render()), /苏州市/)
  assert.equal(byClass(render(), 'map-city-unknown'), undefined)
})

test('FB-2 足迹标签切回独立核对版本，迟到的 V1 不能覆盖页面或共享快照', async () => {
  const { renderMoments, nodes } = compileMapTemplates()
  const rows = [post(placeA, 'visit', '2024-10-02')]
  const { call, queries, setTimelineVersion } = loadCloud(rows)
  const releaseFirst = deferred()
  let firstSnapshot
  const app = mount(async (action, payload) => {
    const result = await call(action, payload)
    if (action === 'listMapPlaces' && !firstSnapshot) {
      firstSnapshot = result
      await releaseFirst.promise
    }
    return result
  }, tempURLs, { useReadDedup: true })
  const page = app.moments()
  const embedded = page.embeddedMap
  page.pageVisible = true
  page.likeOwner = page.currentLikeOwner()
  page.setData({ bootState: 'ready', feedLoaded: true })
  const switchTab = async mode => {
    const tab = nodes(renderMoments(page.data)).find(node => node.attr?.['data-mode'] === mode)
    page[tab.attr.bindtap]({ currentTarget: { dataset: { mode } } })
    await flush()
  }
  const momentQueries = () => queries.filter(query => query.name === 'moments').length
  const latestName = '另一端更新的站名'

  try {
    setTimelineVersion(1)
    await switchTab('map')
    assert.equal(firstSnapshot.timelineVersion, 1)
    assert.equal(embedded.data.loading, true)
    await switchTab('timeline')
    rows[0].location.name = latestName
    setTimelineVersion(2)
    await switchTab('map')
    assert.equal(embedded.data.selectedMapPlace?.name, latestName)
    assert.equal(embedded.data.loading, false)

    await switchTab('timeline')
    const beforeReturn = app.calls.length
    const beforeQueries = momentQueries()
    await switchTab('map')
    assert.deepEqual(app.calls.slice(beforeReturn).map(([action, payload]) => [action, payload.expectedTimelineVersion]), [
      ['listMapPlaces', 2],
    ])
    assert.equal(momentQueries(), beforeQueries)
  } finally {
    releaseFirst.resolve()
    await flush()
  }
  assert.equal(embedded.data.selectedMapPlace.name, latestName)

  const standalone = app.map()
  const beforeStandalone = momentQueries()
  await standalone.onShow()
  const [action, payload] = app.calls.at(-1)
  assert.equal(action, 'listMapPlaces')
  assert.equal(payload.expectedTimelineVersion, 2)
  assert.equal(momentQueries(), beforeStandalone)
  assert.equal(standalone.data.selectedPlace.name, latestName)
})

test('FB-2 两个足迹页共享同账户快照，同空间换账户时隔离已完成和在途读取', async () => {
  const snapshot = (name, timelineVersion) => ({
    ...places({ ...placeA, name, latestMomentId: name, latestMomentCoverFileID: '' }), timelineVersion,
  })
  const ownerSnapshot = snapshot('原账户站点', 1)
  const nextSnapshot = snapshot('新账户站点', 1)
  const lateOwner = deferred()
  let holdOwnerRead = false
  let switchedAccount = false
  const app = mount(async (action, payload) => {
    assert.equal(action, 'listMapPlaces')
    if (!switchedAccount && holdOwnerRead) return lateOwner.promise
    const current = switchedAccount ? nextSnapshot : ownerSnapshot
    return payload.expectedTimelineVersion === current.timelineVersion
      ? { unchanged: true, timelineVersion: current.timelineVersion }
      : current
  })
  const standalone = app.map()
  await standalone.onShow()
  assert.equal(standalone.data.selectedPlace.name, '原账户站点')

  holdOwnerRead = true
  const oldRead = standalone.onShow()
  try {
    await flush()
    assert.equal(app.calls.at(-1)[1].expectedTimelineVersion, 1)
    app.changeAccount('another-member')
    switchedAccount = true
    const current = standalone.onShow()
    await flush()
    assert.equal(app.calls.length, 3)
    assert.equal(app.calls.at(-1)[1].expectedTimelineVersion, undefined)
    await current
    assert.equal(standalone.data.selectedPlace.name, '新账户站点')
  } finally {
    lateOwner.resolve(snapshot('原账户迟到站点', 2))
    await oldRead
  }
  assert.equal(standalone.data.selectedPlace.name, '新账户站点')

  const moments = app.moments()
  moments.pageVisible = true
  moments.likeOwner = moments.currentLikeOwner()
  moments.setData({ bootState: 'ready', feedLoaded: true })
  moments.onSwitchView({ currentTarget: { dataset: { mode: 'map' } } })
  await flush()
  assert.deepEqual(app.calls.map(([action, payload]) => [action, payload.expectedTimelineVersion]), [
    ['listMapPlaces', undefined], ['listMapPlaces', 1], ['listMapPlaces', undefined], ['listMapPlaces', 1],
  ])
  assert.equal(moments.embeddedMap.data.selectedMapPlace.name, '新账户站点')
})

test('#67 相同时间轴版本可从 V1 升到 V2，V2 同版零重读，轻读超时不降级', async () => {
  const { renderPage, byClass } = compileMapTemplates()
  const cloud = loadCloud([post(placeA, 'visit', '2024-10-01')])
  let legacy = true
  let timeout = false
  const app = mount(async (action, payload) => {
    if (action === 'listMapPlaceVisits' && timeout) throw new Error('网络较慢，请稍后重试')
    return cloud.call(action, legacy ? { ...payload, mapProtocol: undefined } : payload)
  })
  const page = app.map()
  const toggle = () => page[byClass(renderPage({ ...page.data, stationMenuOpen: true }), 'revisit-toggle').attr.bindtap]()
  await page.onShow()
  await toggle()
  assert.deepEqual(app.calls.map(([action]) => action), ['listMapPlaces', 'listMoments', 'listMapPlaces'])
  assert.equal(page.mapSnapshot.timelineVersion, 0)
  assert.equal(page.mapSnapshot.mapProtocol, undefined)
  legacy = false
  await page.onShow()
  await flush()
  assert.equal(page.mapSnapshot.timelineVersion, 0)
  assert.equal(page.mapSnapshot.mapProtocol, 2)
  assert.deepEqual(app.calls.slice(3).map(([action]) => action), ['listMapPlaces', 'listMapPlaceVisits'])
  const current = page.data.revisit
  const reads = cloud.queries.length
  await page.onShow()
  assert.equal(page.data.revisit, current)
  assert.equal(cloud.queries.length, reads)
  assert.equal(app.calls.at(-1)[1].expectedMapProtocol, 2)
  await toggle()
  timeout = true
  const before = app.calls.length
  await toggle()
  assert.equal(page.data.revisitState, 'failed')
  assert.deepEqual(app.calls.slice(before).map(([action]) => action), ['listMapPlaceVisits'])
})

test('#67 已识别 V1 的地点读取超时也不会展开旧全量兼容', async () => {
  const { renderPage, byClass } = compileMapTemplates()
  const place = { ...placeA, latestMomentId: 'visit', latestMomentCoverFileID: '' }
  const app = mount(async action => {
    if (action === 'listMapPlaces') return places(place)
    throw new Error('网络超时')
  })
  const page = app.map()
  await page.onShow()
  await page[byClass(renderPage({ ...page.data, stationMenuOpen: true }), 'revisit-toggle').attr.bindtap]()
  assert.equal(page.data.revisitState, 'failed')
  assert.deepEqual(app.calls.map(([action, payload]) => [action, payload.locationKey]), [
    ['listMapPlaces', undefined], ['listMoments', place.id],
  ])
})

test('#67 V2 在投影读取中途变版会保留旧卡并可重试', async () => {
  const rows = [post(placeA, 'visit', '2024-10-01', { content: '首访' })]
  let changeDuringRead = false
  const cloud = loadCloud(rows, [], { failRead() {
    if (changeDuringRead) {
      changeDuringRead = false
      rows[0].content = '已编辑首访'
      cloud.setTimelineVersion(2)
    }
  } })
  const app = mount((action, payload) => {
    if (action === 'listMapPlaceVisits' && payload.expectedTimelineVersion === 1) changeDuringRead = true
    return cloud.call(action, payload)
  })
  const page = app.map()
  await page.onShow()
  await page.onToggleRevisit()
  const previous = page.data.revisit
  cloud.setTimelineVersion(1)
  await page.onPullDownRefresh()
  assert.equal(page.data.revisitState, 'failed')
  assert.deepEqual(page.data.revisit, previous)
  assert.equal(app.calls.some(([action]) => action === 'listMoments'), false)
  await page.onRetryRevisit()
  assert.equal(page.data.revisit.first.content, '已编辑首访')
})

test('#68 100 站各 800 个中文字，对照旧协议 JSON，原文仍由 ID 打开', async t => {
  const full = '旅'.repeat(800)
  const rows = Array.from({ length: 100 }, (_, index) =>
    post({ ...placeA, latitude: index / 100 }, `station-${index}`, '2024-10-01', { content: full }))
  const cloud = loadCloud(rows)
  const legacy = await cloud.call('listMapPlaces', { deferCoverUrls: true, versioned: true })
  const compact = await cloud.call('listMapPlaces', { deferCoverUrls: true, versioned: true, mapProtocol: 2 })
  const bytes = value => Buffer.byteLength(JSON.stringify(value))
  t.diagnostic(`UTF-8 JSON bytes: ${bytes(legacy)} → ${bytes(compact)}`)
  assert.equal(compact.places.length, 100)
  assert.ok(compact.places.every(place => place.latestMomentContent === `${'旅'.repeat(56)}…`))
  assert.ok(legacy.places.every(place => place.latestMomentContent === full))
  assert.ok(bytes(compact) < bytes(legacy) * 0.2)
  assert.equal((await cloud.call('getMoment', { momentId: compact.places[0].latestMomentId })).content, full)
})

test('#68 切换百站标记时只发中心与前后标记变更', t => {
  let definition
  loadTS('subpages/map/components/footprint-map/footprint-map', { '../../../../services/theme': { getMapTheme: () => ({ accent: '#897', text: '#123' }) } }, {
    Component(options) { definition = options },
  })
  const patches = []
  const component = {
    data: structuredClone(definition.data),
    setData(patch) {
      patches.push(structuredClone(patch))
      applyMarkerPatch(this.data, patch)
    },
  }
  const stations = Array.from({ length: 100 }, (_, index) => ({
    ...placeA, id: `station-${index}`, latitude: index / 100, name: `站点 ${index}`,
  }))
  renderMarkers(definition, component, stations, stations[0].id)
  const { markers, points } = component.data
  definition.observers.selectedId.call(component, stations[99].id)
  assert.equal(patches.length, 2)
  assert.deepEqual(Object.keys(patches[1]).sort(), [
    'latitude', 'longitude', ...[0, 99].flatMap(index =>
      ['bgColor', 'color', 'display'].map(key => `markers[${index}].callout.${key}`)),
  ].sort())
  assert.equal(component.data.markers, markers)
  assert.equal(component.data.points, points)
  assert.equal(component.data.latitude, stations[99].latitude)
  assert.equal(markers[0].callout.display, 'BYCLICK')
  assert.equal(markers[99].callout.display, 'ALWAYS')
  t.diagnostic(`setData UTF-8 JSON bytes: ${Buffer.byteLength(JSON.stringify(patches[0]))} → ${Buffer.byteLength(JSON.stringify(patches[1]))}`)
})

test('#69 新旧协议的站点与重访摘要都保留 Emoji 字素边界', async () => {
  const family = '👩🏽‍👩🏻‍👧🏾‍👦🏼'
  const oldContent = `${'字'.repeat(47)}${family}再访`
  const newContent = `${'字'.repeat(55)}${family}新访`
  const cloud = loadCloud([post(placeA, 'first', '2024-10-01', { content: oldContent }),
    post(placeA, 'latest', '2024-10-02', { content: newContent })])
  for (const protocol of [undefined, 2]) {
    const app = mount((action, payload) => cloud.call(action, { ...payload, mapProtocol: protocol }))
    const page = app.map()
    await page.onShow()
    assert.equal(page.data.selectedPlace.latestContent, `${'字'.repeat(55)}${family}…`)
    await page.onToggleRevisit()
    assert.equal(page.data.revisit.first.content, `${'字'.repeat(47)}${family}…`)
  }
  for (const character of [family, '간', '\r\n', 'e\u0301']) {
    const first = `${'字'.repeat(47)}${character}`
    const latest = `${'字'.repeat(55)}${character}`
    const legacyRuntime = loadCloud([post(placeA, 'first', '2024-10-01', { content: `${first}再访` }),
      post(placeA, 'latest', '2024-10-02', { content: `${latest}新访` })], [], { sourceText: `const Intl = {};\n${cloudSource}` })
    const app = mount((action, payload) => legacyRuntime.call(action, { ...payload, mapProtocol: 2 }))
    const page = app.map()
    await page.onShow()
    assert.equal(page.data.selectedPlace.latestContent, `${latest}…`)
    await page.onToggleRevisit()
    assert.equal(page.data.revisit.first.content, `${first}…`)
  }
})

for (const entry of ['原文返回', '页首重试', '直接重试到访记录']) {
  test(`第57轮独立足迹：${entry}后恢复同版本下读取失败的重访`, async () => {
    const { renderPage, byClass, nodes, text } = compileMapTemplates()
    const place = { ...placeA, latestMomentId: 'only-visit', latestMomentCoverFileID: '' }
    const snapshot = { ...places(place), mapProtocol: 2, timelineVersion: 7 }
    let failMap = false
    let failVisits = true
    const app = mount(async (action, payload) => {
      if (action === 'listMapPlaces') {
        if (failMap) throw new Error('合成地图网络失败')
        return payload.expectedTimelineVersion === 7
          ? { mapProtocol: snapshot.mapProtocol, timelineVersion: 7, unchanged: true }
          : snapshot
      }
      assert.equal(action, 'listMapPlaceVisits')
      if (failVisits) throw new Error('合成到访网络失败')
      const visit = { id: 'only-visit', momentDate: '2024-10-01', content: '合成原文' }
      return { timelineVersion: 7, total: 1, first: visit, recent: [visit] }
    })
    const page = app.map()
    const render = () => renderPage(page.data)
    const click = node => tapMapNode(page, node)
    await page.onShow()
    await click(byClass(renderPage({ ...page.data, stationMenuOpen: true }), 'revisit-toggle'))
    assert.match(text(byClass(render(), 'revisit')), /未能确认完整到访记录.*重试/)

    if (entry === '原文返回') {
      const visit = nodes(byClass(render(), 'revisit')).find(node => node.attr?.bindtap === 'onOpenVisit')
      assert.ok(!visit.attr.disabled)
      click(visit)
      assertStoryRoute(app.navigation.at(-1), 'only-visit')
      app.finishDetail()
      page.onHide()
    } else if (entry === '页首重试') {
      failMap = true
      await page.onShow()
      assert.match(text(byClass(render(), 'btn-action--ghost')), /更新失败.*重试/)
      failMap = false
    }
    const beforeRecovery = app.calls.length
    failVisits = false
    if (entry === '原文返回') await page.onShow()
    else if (entry === '页首重试') await click(byClass(render(), 'btn-action--ghost'))
    else await click(nodes(byClass(render(), 'revisit')).find(node => node.attr?.bindtap === 'onRetryRevisit'))
    await flush()

    assert.deepEqual(app.calls.slice(beforeRecovery).map(([action, payload]) => [action, payload.expectedTimelineVersion]), [
      ['listMapPlaces', entry === '直接重试到访记录' ? undefined : 7],
      ['listMapPlaceVisits', 7],
    ])
    const panel = byClass(render(), 'revisit')
    assert.equal(page.data.selectedPlaceId, place.id)
    assert.match(text(panel), /第一次来 · 最近一次来.*合成原文/)
    assert.doesNotMatch(text(panel), /重试/)
    assert.equal(byClass(render(), 'btn-action--ghost'), undefined)
  })
}

function expandRecapDetails(page, templates) {
  const toggle = templates.nodes(templates.renderMoments(page.data)).find(node => node.attr?.bindtap === 'onToggleRecapDetails')
  tapMapNode(page, toggle)
  assert.equal(page.data.recapDetailsExpanded, true)
}

function tapMapNode(page, node) {
  return dispatchMapNode(page, node, node?.attr?.bindtap || node?.attr?.catchtap || node?.attr?.['bind:action'])
}

function dispatchMapNode(page, node, handler, detail) {
  assert.ok(handler, '编译后的足迹模板应提供事件入口')
  const dataset = Object.fromEntries(Object.entries(node.attr)
    .filter(([name]) => name.startsWith('data-'))
    .map(([name, value]) => [name.slice(5).replace(/-([a-z])/g, (_, letter) => letter.toUpperCase()), value]))
  return page[handler]({ currentTarget: { dataset }, detail })
}

test('整改 T2 同名同址两站的标签、全文查找和原站回程', async () => {
  const month = '2024-10'
  const first = { ...placeA, name: '同名站', address: '同址', latestMomentId: 'first',
    latestMomentContent: `${'前'.repeat(56)}…`, latestMomentCoverFileID: '' }
  const second = { ...placeB, name: first.name, address: first.address, latestMomentId: 'second', latestMomentCoverFileID: '' }
  const star = '第57字才出现的关键字'
  const app = mount(async (action, payload) => {
    if (action === 'listMapPlaces') return { ...places(first, second), mapProtocol: 2, timelineVersion: 7, ...(payload.month ? { month: payload.month } : {}) }
    if (action === 'searchMoments') {
      assert.equal(payload.keyword, star)
      return { items: [{ id: 'first', content: `${'前'.repeat(56)}${star}`, momentDate: `${month}-12` }], total: 1, hasMore: false }
    }
    return { items: [], total: 0, hasMore: false }
  })
  const templates = compileMapTemplates()
  const recap = app.moments()
  recap.likeOwner = recap.currentLikeOwner()
  recap.pageVisible = true
  recap.setData({ bootState: 'ready', viewMode: 'map' })
  recap.beginEmbeddedMapLoad(false)
  await flush()
  const embeddedComp = recap.embeddedMap
  const embedded = () => templates.nodes(templates.renderEmbeddedMap({ ...embeddedComp.properties, ...embeddedComp.data }))
  const map = app.map()
  const ui = mapActions(map, templates)
  try {
    const chip = embedded().find(node => node.attr?.bindtap === 'onTapMapPlace' && node.attr['data-id'] === second.id)
    tapMapNode(embeddedComp, chip)
    const open = embedded().find(node => node.attr?.bindtap === 'onOpenFullFootprint' && node.attr['data-place-id'] === second.id)
    assert.ok(open)
    tapMapNode(embeddedComp, open)
    const destination = new URL(app.navigation.at(-1), 'https://fixture.invalid')
    assert.equal(destination.pathname, '/subpages/map/map')
    assert.equal(destination.searchParams.get('place'), second.id)
    map.onLoad(Object.fromEntries(destination.searchParams))
    await map.onShow()
    assert.equal(map.data.selectedPlaceId, second.id)
    assert.equal(map.data.mapOverview, false)
    const labels = source => Array.from(source.data.places, item => [item.id, item.chipAddress])
    assert.deepEqual(labels(embeddedComp), labels(map))
    assert.notEqual(labels(map)[0][1], labels(map)[1][1])
    const native = {}
    loadTS('subpages/map/components/footprint-map/footprint-map', { '../../../../services/theme': { getMapTheme: () => ({ accent: '#897', text: '#123' }) } }, {
      Component: component => Object.assign(native, component),
    })
    const pins = { data: structuredClone(native.data), properties: { selectedId: second.id },
      setData(data) { Object.assign(this.data, data) } }
    native.observers['places, themeId'].call(pins, map.data.places)
    assert.deepEqual(Array.from(pins.data.markers, marker => marker.callout.content.split('\n')[1]), labels(map).map(([, label]) => label))
    const search = ui.searchInput()
    dispatchMapNode(map, search, search.attr.bindinput, { value: star })
    assert.equal(map.data.placeSearchResults.length, 0)
    assert.equal(ui.find('place-search__summary-hint'), undefined)
    assert.match(templates.text(ui.find('place-search__status')), /^没找到地点/)
    tapMapNode(map, ui.button('onSearchFootprintText'))
    recap.onHide()
    const foreground = recap.onShow()
    app.finishTab()
    await foreground
    await flush()
    assert.equal(recap.data.resultSearchKeyword, star)
    assert.deepEqual(Array.from(recap.rawMoments, item => item.id), ['first'])
    const back = templates.nodes(templates.renderMoments(recap.data)).find(node => node.attr?.bindtap === 'onReturnToFullFootprint')
    tapMapNode(recap, back)
    const returnUrl = new URL(app.navigation.at(-1), 'https://fixture.invalid')
    assert.equal(returnUrl.searchParams.get('place'), second.id)
    const returned = app.map()
    returned.onLoad(Object.fromEntries(returnUrl.searchParams))
    await returned.onShow()
    assert.deepEqual([returned.data.selectedPlaceId, returned.data.placeSearchQuery], [second.id, star])
    returned.onUnload()
  } finally {
    map.onUnload()
    recap.onUnload()
  }
})

test('整改 T2 月内首尾、全部月份入口及补记保留站点和月份', async () => {
  const month = '2024-10', originMonth = '2024-12'
  const selected = { ...placeA, latestMomentId: 'late', latestMomentDate: `${month}-28`, latestMomentCoverFileID: '', momentCount: 2 }
  const app = mount(async (action, payload) => {
    assert.equal(payload.month, month)
    if (action === 'listMapPlaces') return { ...places(selected), month, mapProtocol: 2, timelineVersion: 3 }
    assert.equal(action, 'listMapPlaceVisits')
    const first = { id: 'early', momentDate: `${month}-02`, content: '首条' }
    const last = { id: 'late', momentDate: `${month}-28`, content: '末条' }
    return { month, first, recent: [last, first], total: 2, timelineVersion: 3 }
  })
  const templates = compileMapTemplates()
  const map = app.map()
  map.onLoad({ month, originMonth, place: selected.id })
  await map.onShow()
  const ui = mapActions(map, templates)
  try {
    tapMapNode(map, ui.button('onTapCompose'))
    const draftUrl = new URL(app.navigation.at(-1), 'https://fixture.invalid')
    const draft = app.takeFootprintVisit(draftUrl.searchParams.get('footprintVisit'))
    assert.deepEqual([draft.month, draft.location.latitude, draft.location.longitude], [month, selected.latitude, selected.longitude])
    map.onHide()
    await map.onShow()
    await tapMapNode(map, ui.button('onToggleRevisit'))
    await flush()
    assert.match(templates.text(ui.find('revisit')), /本月首次到访.*本月最近一次到访/)
    const monthly = templates.nodes(templates.renderPage(map.data)).find(node => node.attr?.catchtap === 'onOpenPlace' &&
      templates.text(node).includes('查看本月全部回忆'))
    assert.ok(monthly)
    tapMapNode(map, ui.button('onOpenAllPlaceVisits'))
    const handoff = app.takeContext()
    app.finishTab()
    const context = await handoff
    assert.equal(context.locationKey, selected.id)
    assert.equal(context.dateFilter, undefined)
    assert.deepEqual(structuredClone(context.footprintReturn), { month, originMonth, placeId: selected.id })
  } finally {
    map.onUnload()
  }
})

function visibleStationChip(page, render, nodes, id) {
  const chip = () => nodes(render()).find(node => node.attr?.bindtap === 'onTapPlace' && node.attr['data-id'] === id)
  const visible = chip()
  if (visible || page.data.places.length !== 1) return visible
  const search = nodes(render()).find(node => node.attr?.bindtap === 'onTogglePlaceSearch')
  tapMapNode(page, search)
  return chip()
}

function mapActions(page, { renderPage, renderStationMenu, byClass, nodes, text }) {
  const render = () => renderPage(page.data)
  const renderMenu = () => renderStationMenu(page.data)
  const menu = name => byClass(byClass(renderMenu(), 'station-menu'), name)
  const find = name => byClass(render(), name) || menu(name)
  const button = handler => nodes(renderMenu()).find(node => (node.attr?.bindtap || node.attr?.catchtap) === handler)
  const searchInput = () => {
    if (!find('place-search__input')) click(find('places-section__search'))
    return find('place-search__input')
  }
  const click = node => tapMapNode(page, node)
  const pick = place => click(visibleStationChip(page, render, nodes, place.id))
  const openMenu = () => click(byClass(render(), 'story-card__more'))
  const choose = name => {
    if (!page.data.stationMenuOpen) openMenu()
    const action = click(byClass(byClass(render(), 'station-menu'), name))
    click(byClass(render(), 'station-menu'))
    return action
  }
  return { find, menu, button, searchInput, click, pick, openMenu, choose, panelText: () => text(find('revisit')) }
}

test('第386轮足迹：直接选月，失败重试后读原文并回到同月同站', async t => {
  const original = '2024-12'
  const target = '2024-09'
  const east = { ...placeA, name: '合成公园' }
  const west = { ...placeB, name: east.name }
  const { call, setTimelineVersion } = loadCloud([
    post(east, 'dec-east', `${original}-15`),
    post(west, 'nov-west', '2024-11-14'),
    post(east, 'oct-east', '2024-10-13'),
    post(east, 'sep-east', `${target}-12`),
    post(west, 'sep-west', `${target}-10`),
  ])
  setTimelineVersion(1)
  let failTarget = true
  const app = mount((action, payload) => {
    if (action === 'listMapPlaces' && payload.month === target && failTarget) {
      failTarget = false
      throw Object.assign(new Error('合成目标月读取失败'), { business: true })
    }
    return call(action, payload)
  }, tempURLs, { useReadDedup: true, now: () => Date.parse('2024-12-26T10:00:00Z') })
  const page = app.map()
  const templates = compileMapTemplates()
  const actions = mapActions(page, templates)
  const nodes = () => templates.nodes(templates.renderPage(page.data))
  const monthPicker = () => nodes().find(node => node.tag === 'wx-picker' && node.attr?.fields === 'month')
  const select = (node, value) => dispatchMapNode(page, node, node.attr.bindchange, { value })
  const reads = index => app.calls.slice(index).filter(([action]) => action === 'listMapPlaces').map(([, { month }]) => month)

  page.onLoad({ month: original })
  await page.onShow()
  const before = app.calls.length
  const picker = monthPicker()
  let choices = 0
  if (picker) {
    assert.equal(picker.attr.value, original)
    assert.equal(picker.attr.start, '1970-01-01')
    assert.equal(picker.attr.end, `${original}-01`)
    await select(picker, original)
    await select(picker, '2025-01')
    await select(picker, '2024-13')
    assert.deepEqual(reads(before), [])
    await select(picker, `${target}-01`)
    choices++
    await select(picker, '2024-11')
  } else {
    while (page.data.monthKey !== target && choices < 3) {
      await actions.click(nodes().find(node => node.attr?.bindtap === 'onStepMapMonth' && node.attr['data-step'] === -1))
      choices++
    }
  }
  const outboundReads = reads(before)
  assert.equal(page.data.monthKey, target)
  assert.ok(actions.button('refresh'), '目标月失败后原位提示重试')
  const beforeRetry = app.calls.length
  await actions.click(actions.button('refresh'))
  assert.deepEqual(reads(beforeRetry), [target])
  actions.pick(west)
  await actions.click(actions.find('revisit-toggle'))
  actions.click(actions.button('onOpenVisit'))
  const route = app.navigation.at(-1)
  assertStoryRoute(route, 'sep-west')
  const filters = new URL(route, 'https://app.test').searchParams.get('filters')
  assert.deepEqual(JSON.parse(filters), { locationKey: west.id, year: 2024, month: 9 })
  app.finishDetail()
  page.onHide()
  const beforeReturn = app.calls.length
  await page.onShow()
  assert.deepEqual(reads(beforeReturn), [target])
  assert.equal(page.data.monthKey, target)
  assert.equal(page.data.selectedPlaceId, west.id)
  assert.equal(page.data.revisitOpen, true)
  assert.match(actions.panelText(), /2024\.9\.10/)
  if (picker) assert.equal(monthPicker().attr.value, target)
  t.diagnostic(`跨 3 个月换月动作=${choices}，月足迹读取=${outboundReads.join('、')}；失败重试=1，原文返回仍是西站及目标月`)
  assert.equal(choices, 1)
  assert.deepEqual(outboundReads, [target])
})

test('第386轮独立足迹：旧全页重试事件不触发新一轮失败的读取', async t => {
  let failures = 2
  const app = mount(async action => {
    assert.equal(action, 'listMapPlaces')
    if (failures > 0) {
      failures--
      throw new Error('合成全页读取失败')
    }
    return { ...places(), mapProtocol: 2, timelineVersion: 1 }
  })
  const page = app.map()
  const actions = mapActions(page, compileMapTemplates())
  page.onLoad()
  await page.onShow()
  const oldRetry = actions.button('refresh')
  await actions.click(oldRetry)
  const currentRetry = actions.button('refresh')
  const before = app.calls.length
  await actions.click(oldRetry)
  const lateReads = app.calls.length - before
  const stillFailed = Boolean(actions.button('refresh'))
  if (stillFailed) await actions.click(currentRetry)
  t.diagnostic(`旧失败按钮额外读取=${lateReads}；新失败提示仍在=${stillFailed}；恢复轮总读取=${app.calls.length - before}`)
  assert.equal(lateReads, 0)
  assert.equal(stillFailed, true)
  assert.equal(app.calls.length - before, 1)
  assert.equal(actions.button('refresh'), undefined)
})

for (const transition of ['换站后从原文返回', '同站从原文返回']) {
  test(`Lane A 到访重试：${transition}时独立刷新，迟到的统计不覆盖页面`, async () => {
    const rows = [post(placeA, 'a-old', '2024-10-01'), post(placeB, 'b-old', '2024-10-02')]
    const { call, setTimelineVersion } = loadCloud(rows)
    const held = deferred()
    let failVisits = true
    let holdStats = false
    const app = mount(async (action, payload) => {
      if (action === 'listMapPlaceVisits' && failVisits) throw new Error('合成到访失败')
      const result = await call(action, payload)
      if (action === 'listMapPlaces' && holdStats) {
        holdStats = false
        await held.promise
      }
      return result
    }, tempURLs, { useReadDedup: true })
    const page = app.map()
    const { find, button, click, pick, panelText } = mapActions(page, compileMapTemplates())
    const switchSite = transition.startsWith('换站')
    await page.onShow()
    pick(placeA)
    await click(find('revisit-toggle'))
    holdStats = true
    const retry = click(button('onRetryRevisit'))
    await flush()
    assert.equal(page.data.revisitState, 'loading')
    assert.equal(holdStats, false, '旧统计响应必须已经生成并被延迟')
    if (switchSite) pick(placeB)
    click(switchSite ? find('story-card') : button('onOpenVisit'))
    assertStoryRoute(app.navigation.at(-1), switchSite ? 'b-old' : 'a-old')
    app.finishDetail()
    page.onHide()
    if (switchSite) {
      rows.push(post(placeB, 'b-new', '2024-10-03', { content: '新站到访' }))
      setTimelineVersion(1)
    }
    failVisits = false
    const before = app.calls.length
    const returning = page.onShow()
    const expectedPlace = switchSite ? placeB : placeA
    const expectedVisit = switchSite ? 'b-new' : 'a-old'
    let readsBeforeRelease
    try {
      await flush()
      assert.deepEqual(app.calls.slice(before).map(([action]) => action), switchSite
        ? ['listMapPlaces'] : ['listMapPlaces', 'listMapPlaceVisits'])
      assert.equal(page.data.loading, false)
      if (switchSite) await click(find('revisit-toggle'))
      assert.deepEqual(app.calls.slice(before).map(([action, { placeId, expectedTimelineVersion }]) =>
        [action, placeId, expectedTimelineVersion]), [
        ['listMapPlaces', undefined, 0],
        ['listMapPlaceVisits', expectedPlace.id, switchSite ? 1 : 0],
      ])
      assert.equal(page.data.selectedPlaceId, expectedPlace.id)
      assert.equal(page.data.revisit.latest.id, expectedVisit)
      assert.match(panelText(), /第一次来/)
      assert.doesNotMatch(panelText(), /重试|正在查找/)
      readsBeforeRelease = app.calls.length
    } finally {
      held.resolve()
      await Promise.all([retry, returning])
    }
    assert.equal(app.calls.length, readsBeforeRelease)
    assert.equal(page.data.revisit.latest.id, expectedVisit)
    assert.doesNotMatch(panelText(), /重试|正在查找/)
  })
}

for (const [label, source, phase] of [
  ['故事卡', 'story-card', 'closed'],
  ['本站全部回忆', 'place-memories', 'closed'],
  ['重访开关', 'revisit-toggle', 'closed'],
  ['到访全部记录', 'revisit__all', 'failed'],
  ['到访重试', 'onRetryRevisit', 'failed'],
  ['最近回忆重试', 'story-card__story-retry', 'legacy'],
  ['封面重试', 'story-card__retry', 'cover'],
]) {
  test(`Lane A 旧模板：换站后忽略旧${label}，当前入口仍可用`, async () => {
    const station = (place, id) => phase === 'legacy' ? place : {
      ...place, latestMomentId: id, latestMomentCoverFileID: phase === 'cover' ? file(id) : '',
    }
    const app = mount(async action => {
      if (action === 'listMapPlaces') return {
        ...places(station(placeA, 'a'), station(placeB, 'b')),
        ...(phase === 'legacy' ? {} : { mapProtocol: 2, timelineVersion: 0 }),
      }
      throw new Error(`合成读取失败 ${action}`)
    }, () => { throw new Error('合成封面签名失败') })
    const page = app.map()
    const { find, button, click, pick, panelText } = mapActions(page, compileMapTemplates())
    const entry = () => source === 'onRetryRevisit' ? button(source) : find(source)
    const prepare = async place => {
      pick(place)
      if (phase === 'failed') await click(find('revisit-toggle'))
      await flush()
    }
    await page.onShow()
    await prepare(placeA)
    const stale = entry()
    assert.ok(stale)
    await prepare(placeB)
    const current = entry()
    assert.ok(current)
    const effects = () => [app.navigationRequests.length, app.tabRequests.length, app.calls.length, app.signing.length, panelText()]
    const before = effects()
    await click(stale)
    await flush()
    assert.deepEqual(effects(), before, '旧界面入口不得在当前站导航、查询或改变面板')
    await click(current)
    await flush()
    assert.notDeepEqual(effects(), before, '当前站入口仍可操作')
    if (source === 'story-card') assertStoryRoute(app.navigation.at(-1), 'b')
    if (source === 'place-memories' || source === 'revisit__all') assert.equal(app.contexts.at(-1).locationKey, placeB.id)
    if (source === 'revisit-toggle') assert.match(panelText(), new RegExp(placeB.name))
  })
}

for (const transition of ['更新最近回忆', '打开重访面板', '切走再切回']) {
  test(`Lane A 旧模板：同站${transition}后忽略旧故事卡`, async () => {
    const rows = [post(placeA, 'a-old', '2024-10-01'), post(placeB, 'b-old', '2024-10-02')]
    const { call, setTimelineVersion } = loadCloud(rows)
    const app = mount(call)
    const page = app.map()
    const { find, click, pick } = mapActions(page, compileMapTemplates())
    await page.onShow()
    pick(placeA)
    const stale = find('story-card')
    if (transition === '更新最近回忆') {
      rows.push(post(placeA, 'a-new', '2024-10-03'))
      setTimelineVersion(1)
      await page.onPullDownRefresh()
    } else if (transition === '打开重访面板') {
      await click(find('revisit-toggle'))
    } else {
      pick(placeB)
      pick(placeA)
    }
    click(stale)
    assert.equal(app.navigationRequests.length, 0)
    if (transition === '打开重访面板') await click(find('revisit-toggle'))
    click(find('story-card'))
    assertStoryRoute(app.navigation.at(-1), transition === '更新最近回忆' ? 'a-new' : 'a-old')
  })
}

function assertMapDetailRoute(route, id, place, year, month) {
  assertStoryRoute(route, id)
  const filters = new URL(route, 'https://app.test').searchParams.get('filters')
  assert.deepEqual(JSON.parse(filters), { locationKey: place.id, ...(month ? { year, month } : {}) })
}

function movedMapMemory({ useReadDedup = false } = {}) {
  const rows = [post(placeA, 'first', '2024-10-01'), post(placeA, 'middle', '2024-10-02'),
    post(placeA, 'latest', '2024-10-03'), post(placeB, 'b-old', '2024-10-01')]
  const { call, setTimelineVersion } = loadCloud(rows)
  let version = 0
  const waiting = []
  const app = mount(async (action, payload) => {
    const held = action === 'listMapPlaces' ? waiting.shift() : undefined
    const result = await call(action, payload)
    if (held) {
      held.started.resolve(payload)
      await held.release.promise
    }
    return result
  }, tempURLs, { useReadDedup })
  const page = app.map()
  const templates = compileMapTemplates()
  const { find, click, pick } = mapActions(page, templates)
  return {
    app, page, find, click, pick,
    visit: id => templates.nodes(find('revisit')).find(node => node.attr?.bindtap === 'onOpenVisit' && node.attr['data-id'] === id),
    holdMap() {
      const held = { started: deferred(), release: deferred() }
      waiting.push(held)
      return held
    },
    move(id, place = placeB) {
      rows.find(row => row._id === id).location = post(place, id, '2024-10-03').location
      setTimelineVersion(++version)
    },
  }
}

test('第157轮独立足迹：返页刷新等待期间只拦截原站的旧故事卡', async () => {
  const { app, page, find, click, pick, holdMap, move } = movedMapMemory()
  await page.onShow()
  pick(placeA)
  const stale = find('story-card')
  click(stale)
  assertMapDetailRoute(app.navigation.at(-1), 'latest', placeA)
  const events = app.navigationRequests.at(-1).events
  app.finishDetail()
  page.onHide()
  move('latest')
  events.placeMembershipObserved?.('latest', placeB.id, placeB.name)

  const held = holdMap()
  const returning = page.onShow()
  try {
    await held.started.promise
    assert.equal(page.data.selectedPlace.latestMomentId, 'latest')
    click(stale)
    assert.deepEqual(app.navigation.slice(1), [], '原站旧卡片新增详情导航')
    assert.ok(!find('story-card').attr.bindtap, '等待时编译模板应移除旧卡片的点击绑定')
    click(find('place-memories'))
    assert.deepEqual(app.contexts, [{ locationKey: placeA.id, label: placeA.name }])
    app.finishTab(true)
  } finally {
    held.release.resolve()
    await returning
  }

  click(stale)
  assert.equal(app.navigationRequests.length, 1)
  click(find('story-card'))
  assertMapDetailRoute(app.navigation.at(-1), 'middle', placeA)
  app.finishDetail()
  page.onHide()
  await page.onShow()
  pick(placeB)
  click(find('story-card'))
  assertMapDetailRoute(app.navigation.at(-1), 'latest', placeB)
  assert.equal(app.navigationRequests.length, 3)
})

for (const id of ['first', 'middle', 'latest', 'latest-fallback']) {
  test(`第157轮独立足迹：到访入口 ${id} 在旧统计待回时拦截已移走回忆`, async () => {
    const { app, page, find, click, pick, visit, holdMap, move } = movedMapMemory()
    const fallback = id === 'latest-fallback'
    const momentId = fallback ? 'latest' : id
    const unaffected = id === 'middle' ? 'first' : 'middle'
    await page.onShow()
    pick(placeA)
    const visits = click(find('revisit-toggle'))
    if (!fallback) await visits
    const stale = visit(momentId)
    click(stale)
    assertMapDetailRoute(app.navigation.at(-1), momentId, placeA)
    const events = app.navigationRequests.at(-1).events
    app.finishDetail()
    page.onHide()
    await visits
    move(momentId)
    if (fallback) events.placeMembershipObserved?.(momentId, '', '')
    else events.placeMembershipObserved?.(momentId, placeB.id, placeB.name)

    const held = holdMap()
    const returning = page.onShow()
    try {
      await held.started.promise
      click(stale)
      assert.deepEqual(app.navigation.slice(1), [], '原站旧到访新增详情导航')
      assert.equal(visit(momentId).attr.disabled, true)
      const current = visit(unaffected)
      assert.ok(!current.attr.disabled)
      click(current)
      assertMapDetailRoute(app.navigation.at(-1), unaffected, placeA)
      assert.equal(app.navigationRequests.length, 2)
    } finally {
      held.release.resolve()
      await returning
    }
  })
}

test('独立足迹移站后收到同版本统计仍拦截旧入口', async () => {
  const { app, page, find, click, pick, holdMap, move } = movedMapMemory()
  await page.onShow()
  pick(placeA)
  const stale = find('story-card')
  click(stale)
  const events = app.navigationRequests.at(-1).events
  app.finishDetail()
  page.onHide()
  events.placeMembershipObserved('latest', placeB.id, placeB.name)

  const held = holdMap()
  const returning = page.onShow()
  try {
    assert.equal((await held.started.promise).expectedTimelineVersion, undefined)
    move('latest')
  } finally {
    held.release.resolve()
    await returning
  }
  assert.equal(page.data.selectedPlace.latestMomentId, 'latest')
  assert.ok(!find('story-card').attr.bindtap)
  click(stale)
  assert.equal(app.navigationRequests.length, 1)

  await page.onPullDownRefresh()
  click(find('story-card'))
  assertMapDetailRoute(app.navigation.at(-1), 'middle', placeA)
})

test('第157轮独立足迹：在详情编辑地点后也拦截旧故事卡', async () => {
  const { app, page, find, click, pick, holdMap, move } = movedMapMemory()
  await page.onShow()
  pick(placeA)
  const stale = find('story-card')
  click(stale)
  const events = app.navigationRequests.at(-1).events
  app.finishDetail()
  page.onHide()
  move('latest')
  events.placeMembershipChanged?.(placeA.id, placeB.id, 'latest')
  const held = holdMap()
  const returning = page.onShow()
  try {
    await held.started.promise
    click(stale)
    assert.deepEqual(app.navigation.slice(1), [], '编辑地点后原站旧卡片新增详情导航')
  } finally {
    held.release.resolve()
    await returning
  }
})

test('第157轮独立足迹：观察前已发出的旧统计无法覆盖新统计', async () => {
  const { app, page, find, click, pick, holdMap, move } = movedMapMemory({ useReadDedup: true })
  await page.onShow()
  pick(placeA)
  const stale = find('story-card')
  click(stale)
  const events = app.navigationRequests.at(-1).events
  app.finishDetail()
  page.onHide()
  const held = holdMap()
  const returning = page.onShow()
  try {
    const oldPayload = await held.started.promise
    assert.equal(oldPayload.expectedTimelineVersion, 0)
    move('latest')
    const before = app.calls.length
    events.placeMembershipObserved?.('latest', placeB.id, placeB.name)
    await flush()
    assert.deepEqual(app.calls.slice(before).map(([action, payload]) => [action, payload.expectedTimelineVersion]), [
      ['listMapPlaces', undefined],
    ], '观察到移站后应独立读取完整的新统计')
    assert.equal(page.data.selectedPlace.latestMomentId, 'middle')
  } finally {
    held.release.resolve()
    await returning
  }
  click(stale)
  assert.equal(app.navigationRequests.length, 1)
  click(find('story-card'))
  assertMapDetailRoute(app.navigation.at(-1), 'middle', placeA)
})

for (const entry of ['故事卡', '到访记录']) {
  test(`第157轮独立足迹：回忆再次回到原站后可从${entry}打开`, async () => {
    const { app, page, find, click, pick, visit, move } = movedMapMemory()
    const fromVisit = entry === '到访记录'
    const id = fromVisit ? 'middle' : 'latest'
    const target = () => fromVisit ? visit(id) : find('story-card')
    await page.onShow()
    pick(placeA)
    if (fromVisit) await click(find('revisit-toggle'))
    click(target())
    const events = app.navigationRequests.at(-1).events
    app.finishDetail()
    page.onHide()
    move(id)
    events.placeMembershipObserved?.(id, placeB.id, placeB.name)
    await page.onShow()
    move(id, placeA)
    await page.onPullDownRefresh()
    click(target())
    assert.equal(app.navigationRequests.length, 2)
    assertMapDetailRoute(app.navigation.at(-1), id, placeA)
  })
}

for (const identity of ['地点同编号改名', '账号切换往返', '空间切换往返']) {
  test(`第157轮独立足迹：${identity}后本站回忆仍可打开`, async () => {
    const { app, page, find, click, pick, holdMap } = movedMapMemory()
    await page.onShow()
    pick(placeA)
    click(find('story-card'))
    const events = app.navigationRequests.at(-1).events
    app.finishDetail()
    page.onHide()
    if (identity === '账号切换往返') {
      app.changeAccount('another-owner')
      app.changeAccount('owner')
    } else if (identity === '空间切换往返') {
      app.changeSpace('another-space')
      app.changeSpace('space')
    }
    events.placeMembershipObserved?.('latest', identity === '地点同编号改名' ? placeA.id : placeB.id, '另一个地点名称')
    const held = holdMap()
    const returning = page.onShow()
    try {
      const payload = await held.started.promise
      assert.equal(payload.expectedTimelineVersion, 0)
      click(find('story-card'))
      assert.equal(app.navigationRequests.length, 2)
      assertMapDetailRoute(app.navigation.at(-1), 'latest', placeA)
    } finally {
      held.release.resolve()
      await returning
    }
  })
}

test('C5 E3 独立地图显示未知城市并在同版本和请求失败时保留重访卡片', async () => {
  const compile = compileMapTemplates()
  const place = { ...placeA, latestMomentId: 'old-visit', latestMomentCoverFileID: '' }
  let fail = false
  const app = mount(async (action, payload) => {
    if (action === 'listMapPlaces') {
      if (fail) throw new Error('合成网络中断')
      if (payload.expectedTimelineVersion === 7) return { unchanged: true, timelineVersion: 7 }
      return { ...places(place), unknownCityMomentCount: 1, timelineVersion: 7 }
    }
    assert.equal(action, 'listMoments')
    return { items: [{ id: 'old-visit', momentDate: '2024-10-01', location: place }], total: 1, hasMore: false }
  })
  const page = app.map()
  await page.onShow()
  const render = () => compile.renderPage(page.data)
  assert.match(compile.text(render()), /1 段回忆的城市未识别/)
  await page.onToggleRevisit()
  const previous = page.data.revisit
  assert.equal(previous.first.id, 'old-visit')
  const visitReads = app.calls.filter(([action]) => action === 'listMoments').length
  await page.onShow()
  assert.equal(app.calls.at(-1)[1].expectedTimelineVersion, 7)
  assert.equal(page.data.revisit, previous)
  assert.equal(app.calls.filter(([action]) => action === 'listMoments').length, visitReads)
  fail = true
  await page.onShow()
  assert.equal(page.data.loadError, '加载失败')
  assert.equal(page.data.revisit, previous)
  assert.match(compile.text(render()), /第一次来/)
})

for (const recovery of ['退出失败页后重开', '失败页原地重试', '明确换空间后切回', '原站回忆已删除', '原站回忆已移走']) {
  test(`第160轮独立足迹：${recovery}的选站恢复`, async () => {
    const templates = compileMapTemplates()
    const stations = Array.from({ length: 12 }, (_, index) => ({
      ...placeB, id: `${30 + index}.0000,120.0000`, latitude: 30 + index, name: `第 ${index + 1} 站`,
    }))
    const rows = stations.map((station, index) => post(station, `m-${index + 1}`,
      `2024-10-${String(12 - index).padStart(2, '0')}`, { locationKey: station.id }))
    const cloud = loadCloud(rows, [], { momentQueryVersion: 1 })
    let connected = true
    const app = mount(async (action, payload) => {
      assert.equal(action, 'listMapPlaces')
      if (!connected) throw new Error('合成传输失败')
      return cloud.call(action, payload)
    }, tempURLs, { useReadDedup: true })
    const open = async () => {
      const page = app.map()
      page.onLoad()
      await page.onShow()
      return page
    }
    const assertSelection = (page, index, count = 12) => {
      const selected = templates.nodes(templates.renderPage(page.data)).find(node =>
        node.attr?.bindtap === 'onTapPlace' && node.attr.class.split(/\s+/).includes('is-on'))
      assert.equal(page.data.placeCount, count)
      assert.equal(page.data.loadError, '')
      assert.equal(selected?.attr['data-id'], stations[index].id)
      assert.equal(page.data.selectedPlace.latestMomentId, `m-${index + 1}`)
      assert.equal(page.data.selectedChipId, index ? `place-chip-${index}` : '')
      assert.equal(page.data.mapOverview, index === 0)
    }

    const first = await open()
    const lastStation = stations.at(-1)
    const { click, find, pick } = mapActions(first, templates)
    pick(lastStation)
    click(find('place-memories'))
    const handoff = app.takeContext()
    assert.equal(app.tabRequests.length, 1)
    app.finishTab()
    first.onUnload()
    assert.equal((await handoff).locationKey, lastStation.id)

    connected = false
    const beforeFailure = app.calls.length
    const failed = await open()
    assert.deepEqual(app.calls.slice(beforeFailure).map(([action]) => action), ['listMapPlaces', 'listMapPlaces'])
    const retry = mapActions(failed, templates).button('refresh')
    assert.match(templates.text(retry), /更新失败，显示上次足迹.*重试/)
    assert.equal(failed.data.placeCount, 12)
    assert.equal(failed.data.selectedPlaceId, lastStation.id)
    connected = true

    const original = structuredClone(rows.at(-1))
    const originalPlaceGone = recovery === '原站回忆已删除' || recovery === '原站回忆已移走'
    if (recovery === '原站回忆已删除') rows.pop()
    if (recovery === '原站回忆已移走') {
      const moved = rows.at(-1)
      moved.location = structuredClone(rows[0].location)
      moved.locationKey = stations[0].id
    }
    if (originalPlaceGone) cloud.setTimelineVersion(1)

    let recovered = failed
    if (recovery === '失败页原地重试') {
      await tapMapNode(failed, retry)
    } else {
      failed.onUnload()
      if (recovery === '明确换空间后切回') {
        app.changeSpace('other-space')
        app.setReadiness('offline')
        const other = await open()
        assert.equal(other.data.placeCount, 0)
        assert.match(other.data.loadError, /连不上/)
        other.onUnload()
        app.changeSpace('space')
        app.setReadiness('ready')
      }
      recovered = await open()
    }
    assertSelection(recovered, originalPlaceGone || recovery === '明确换空间后切回' ? 0 : 11, originalPlaceGone ? 11 : 12)
    recovered.onUnload()
    if (originalPlaceGone) {
      if (recovery === '原站回忆已移走') rows.pop()
      rows.push(original)
      cloud.setTimelineVersion(2)
    }
    assertSelection(await open(), 0)
  })
}

async function mountRound160PullDown() {
  const visit = (place, id, date) => post(place, id, date, { locationKey: place.id })
  const rows = [visit(placeA, 'a1', '2024-10-04'), visit(placeB, 'b1', '2024-10-03')]
  const cloud = loadCloud(rows, [], { momentQueryVersion: 1 })
  const oldVisits = { started: deferred(), release: deferred() }
  const nextStats = { started: deferred(), release: deferred() }
  const rejections = []
  let holdStats = false
  const app = mount(async (action, payload) => {
    const result = await cloud.invoke(action, payload)
    if (!result.ok) {
      rejections.push([action, payload.placeId, payload.expectedTimelineVersion, result.error])
      throw Object.assign(new Error(result.error), { business: result.transient !== true })
    }
    const data = structuredClone(result.data)
    if (action === 'listMapPlaceVisits' && payload.placeId === placeA.id && payload.expectedTimelineVersion === 1) {
      oldVisits.started.resolve(data)
      await oldVisits.release.promise
    } else if (action === 'listMapPlaces' && holdStats) {
      holdStats = false
      nextStats.started.resolve(data)
      await nextStats.release.promise
    }
    return data
  }, tempURLs, { useReadDedup: true })
  const page = app.map()
  const actions = mapActions(page, compileMapTemplates())
  page.onLoad()
  await page.onShow()
  actions.pick(placeA)
  await actions.click(actions.find('revisit-toggle'))
  assert.equal(page.data.revisit.latest.id, 'a1')
  rows.push(visit(placeA, 'a2', '2024-10-05'))
  cloud.setTimelineVersion(1)
  const oldPull = page.onPullDownRefresh()
  return {
    ...actions, app, page, oldVisits, oldPull, nextStats, rejections,
    addBVisit() {
      rows.push(visit(placeB, 'b2', '2024-10-06'))
      cloud.setTimelineVersion(2)
    },
    pullWithHeldStats() {
      holdStats = true
      return page.onPullDownRefresh()
    },
  }
}

test('第160轮独立足迹：A 站下拉仍待回时，B 站当前重试首击恢复版本冲突', async () => {
  const fixture = await mountRound160PullDown()
  const { app, page, find, button, click, pick, panelText, oldVisits, oldPull, rejections, addBVisit } = fixture
  let newPull
  try {
    assert.equal((await oldVisits.started.promise).recent[0].id, 'a2')
    pick(placeB)
    addBVisit()
    await click(find('revisit-toggle'))
    assert.deepEqual(rejections, [['listMapPlaceVisits', placeB.id, 1, '足迹已有更新，请重试']])
    const retry = button('onRetryRevisit')
    assert.ok(retry && !retry.attr.disabled)
    assert.match(panelText(), /未能确认完整到访记录.*重试/)
    const before = app.calls.length
    await click(retry)
    assert.deepEqual(app.calls.slice(before).map(([action, { placeId, expectedTimelineVersion }]) =>
      [action, placeId, expectedTimelineVersion]), [
      ['listMapPlaces', undefined, undefined], ['listMapPlaceVisits', placeB.id, 2],
    ])
    assert.equal(page.data.revisit.latest.id, 'b2')
    assert.equal(page.data.revisitState, 'idle')
    assert.equal(button('onRetryRevisit'), undefined)

    newPull = fixture.pullWithHeldStats()
    await fixture.nextStats.started.promise
    const stops = app.stoppedPullDowns
    oldVisits.release.resolve()
    await oldPull
    assert.equal(app.stoppedPullDowns, stops)
    assert.equal(page.data.loading, true)
    assert.equal(page.data.selectedPlaceId, placeB.id)
    assert.equal(page.data.revisit.latest.id, 'b2')
    fixture.nextStats.release.resolve()
    await newPull
    assert.equal(app.stoppedPullDowns, stops + 1)
    assert.equal(page.data.revisit.latest.id, 'b2')
    assert.equal(page.data.loading, false)
  } finally {
    oldVisits.release.resolve()
    fixture.nextStats.release.resolve()
    await Promise.all([oldPull, newPull])
  }
})

test('第160轮独立足迹：旧站迟到回包不会结束新站在途下拉', async () => {
  const { app, page, pick, oldVisits, oldPull, nextStats, addBVisit, pullWithHeldStats } = await mountRound160PullDown()
  let newPull
  try {
    assert.equal((await oldVisits.started.promise).recent[0].id, 'a2')
    pick(placeB)
    addBVisit()
    newPull = pullWithHeldStats()
    assert.equal((await nextStats.started.promise).timelineVersion, 2)
    const stops = app.stoppedPullDowns
    oldVisits.release.resolve()
    await oldPull
    assert.equal(app.stoppedPullDowns, stops, '旧请求不能停止新下拉')
    assert.equal(page.data.loading, true)
    assert.equal(page.data.selectedPlaceId, placeB.id)
    assert.equal(page.data.selectedPlace.latestMomentId, 'b1')
    nextStats.release.resolve()
    await newPull
    assert.equal(app.stoppedPullDowns, stops + 1)
    assert.equal(page.data.selectedPlace.latestMomentId, 'b2')
    assert.equal(page.data.loading, false)
  } finally {
    oldVisits.release.resolve()
    nextStats.release.resolve()
    await Promise.all([oldPull, newPull])
  }
})

test('第164轮独立足迹：离页即结束下拉，旧统计晚回不能停止返页后的新下拉', async t => {
  const snapshot = version => ({ ...places({
    ...placeA, latestMomentId: `visit-${version}`, latestMomentCoverFileID: '',
  }), mapProtocol: 2, timelineVersion: version })
  let heldStats
  const app = mount(async action => {
    assert.equal(action, 'listMapPlaces')
    if (!heldStats) return snapshot(0)
    const reply = heldStats
    heldStats = undefined
    return reply.promise
  }, tempURLs, { useReadDedup: true })
  const page = app.map()
  await page.onShow()
  const oldReply = heldStats = deferred()
  const oldPull = page.onPullDownRefresh()
  let returning, newPull, newReply
  try {
    await flush()
    assert.equal(heldStats, undefined, '旧下拉已发出统计查询')
    const stops = [app.stoppedPullDowns]
    page.onHide()
    stops.push(app.stoppedPullDowns)
    returning = page.onShow()
    await flush()
    stops.push(app.stoppedPullDowns)
    newReply = heldStats = deferred()
    newPull = page.onPullDownRefresh()
    await flush()
    assert.equal(heldStats, undefined, '新下拉已发出独立统计查询')
    oldReply.resolve(snapshot(1))
    await oldPull
    stops.push(app.stoppedPullDowns)
    assert.equal(page.data.loading, true)
    assert.equal(page.data.selectedPlace.latestMomentId, 'visit-0')
    newReply.resolve(snapshot(2))
    await Promise.all([returning, newPull])
    stops.push(app.stoppedPullDowns)
    assert.equal(page.data.loading, false)
    assert.equal(page.data.selectedPlace.latestMomentId, 'visit-2')
    t.diagnostic(`停止次数（离页前、离页、返页、旧回包、新回包）=${stops.join('/')}`)
    assert.deepEqual(stops, [0, 1, 1, 1, 2])
  } finally {
    oldReply.resolve(snapshot(1))
    newReply?.resolve(snapshot(2))
    await Promise.all([oldPull, newPull, returning])
  }
})

for (const statsSucceed of [false, true]) {
  test(`第164轮独立足迹：统计悬置时重访等待，统计${statsSucceed ? '成功后自动查找' : '失败后恢复重试'}`, async t => {
    const place = { ...placeA, latestMomentId: 'only-visit', latestMomentCoverFileID: '' }
    const snapshot = { ...places(place), mapProtocol: 2, timelineVersion: 7 }
    const visit = { id: 'only-visit', momentDate: '2024-10-01', content: '合成原文' }
    const stats = deferred()
    const failedRead = () => Object.assign(new Error('合成读取失败'), { business: true })
    let holdStats = false
    let failVisits = true
    const app = mount(async action => {
      if (action === 'listMapPlaces') {
        if (holdStats) {
          holdStats = false
          if (!await stats.promise) throw failedRead()
        }
        return snapshot
      }
      assert.equal(action, 'listMapPlaceVisits')
      if (failVisits) throw failedRead()
      return { timelineVersion: 7, total: 1, first: visit, recent: [visit] }
    }, tempURLs, { useReadDedup: true })
    const page = app.map()
    const { find, button, click, panelText } = mapActions(page, compileMapTemplates())
    await page.onShow()
    await click(find('revisit-toggle'))
    const oldRetry = button('onRetryRevisit')
    assert.ok(oldRetry && !oldRetry.attr.disabled)
    holdStats = true
    const pulling = page.onPullDownRefresh()
    try {
      await flush()
      assert.equal(holdStats, false, '全局下拉已发出统计查询')
      const waiting = { disabled: !!button('onRetryRevisit')?.attr.disabled, text: panelText() }
      const before = app.calls.length
      await click(oldRetry)
      assert.equal(app.calls.length, before, '等待期间的旧点击不能再发请求')
      assert.equal(app.stoppedPullDowns, 0)

      failVisits = false
      stats.resolve(statsSucceed)
      await pulling
      if (statsSucceed) {
        assert.equal(button('onRetryRevisit'), undefined)
        assert.deepEqual(app.calls.slice(before).map(([action]) => action), ['listMapPlaceVisits'])
      } else {
        const retry = button('onRetryRevisit')
        assert.ok(retry && !retry.attr.disabled)
        assert.match(panelText(), /未能确认完整到访记录.*重试/)
        await click(retry)
        assert.deepEqual(app.calls.slice(before).map(([action]) => action), ['listMapPlaces', 'listMapPlaceVisits'])
      }
      assert.equal(app.stoppedPullDowns, 1)
      assert.equal(page.data.revisit.latest.id, visit.id)
      assert.equal(page.data.revisitState, 'idle')
      t.diagnostic(`统计悬置时重试禁用=${waiting.disabled}，面板=${waiting.text}`)
      assert.equal(waiting.disabled, true)
      assert.match(waiting.text, /正在更新足迹/)
    } finally {
      stats.resolve(statsSucceed)
      await pulling
    }
  })
}

for (const secondFailure of ['重试后到访失败', '重试时统计失败', '详情返页后到访失败']) {
  test(`第165轮独立足迹：同站${secondFailure}，旧重试点击不读，当前连点只读一轮`, async t => {
    const visit = { id: 'round-165-visit', momentDate: '2024-10-03', content: '重新读取的合成原文' }
    const place = { ...placeA, latestMomentId: visit.id, latestMomentCoverFileID: '' }
    const snapshot = { ...places(place), mapProtocol: 2, timelineVersion: 7 }
    const recovered = deferred()
    const oldStats = deferred()
    const readFailure = () => Object.assign(new Error('合成读取失败'), { business: true })
    let holdStats = false
    let failStats = false
    let failVisits = true
    const app = mount(async (action, payload) => {
      if (action === 'listMapPlaces') {
        if (holdStats) {
          holdStats = false
          await oldStats.promise
          throw readFailure()
        }
        if (failStats) throw readFailure()
        if (payload.expectedTimelineVersion === 7) return { unchanged: true, mapProtocol: 2, timelineVersion: 7 }
        return snapshot
      }
      assert.equal(action, 'listMapPlaceVisits')
      assert.equal(payload.placeId, place.id)
      if (failVisits) throw readFailure()
      await recovered.promise
      return { timelineVersion: 7, total: 1, first: visit, recent: [visit] }
    }, tempURLs, { useReadDedup: true })
    const page = app.map()
    const { find, button, click, panelText } = mapActions(page, compileMapTemplates())
    const retry = () => button('onRetryRevisit')
    const queriesSince = count => app.calls.slice(count).map(([action]) => action)
    const recoveryQueries = ['listMapPlaces', 'listMapPlaceVisits']
    page.onLoad()
    await page.onShow()
    await click(find('revisit-toggle'))
    const stale = retry()
    assert.ok(stale && !stale.attr.disabled)

    let pendingOldRetry, pendingRecovery
    try {
      let beforeSecond = app.calls.length
      if (secondFailure === '详情返页后到访失败') {
        holdStats = true
        pendingOldRetry = click(stale)
        await flush()
        assert.equal(holdStats, false, '离页前的统计已经发出并悬置')
        click(button('onOpenVisit'))
        assertMapDetailRoute(app.navigation.at(-1), visit.id, place)
        app.finishDetail()
        page.onHide()
        beforeSecond = app.calls.length
        await page.onShow()
        await flush()
      } else {
        failStats = secondFailure === '重试时统计失败'
        await click(stale)
      }
      assert.deepEqual(queriesSince(beforeSecond), failStats ? ['listMapPlaces'] : recoveryQueries)
      const current = retry()
      assert.ok(current && !current.attr.disabled)

      failStats = false
      const beforeStale = app.calls.length
      await click(stale)
      const staleQueries = queriesSince(beforeStale)
      t.diagnostic(`旧重试点击发出 ${staleQueries.length} 次查询`)

      failVisits = false
      const beforeRecovery = app.calls.length
      pendingRecovery = click(current)
      await flush()
      assert.deepEqual(queriesSince(beforeRecovery), recoveryQueries)
      assert.match(panelText(), /正在查找本站/)
      await click(current)
      await click(stale)
      oldStats.resolve()
      await pendingOldRetry
      assert.deepEqual(queriesSince(beforeRecovery), recoveryQueries, '连点与旧统计回执不能发出额外查询')
      assert.match(panelText(), /正在查找本站/)

      recovered.resolve()
      await pendingRecovery
      assert.equal(retry(), undefined)
      assert.match(panelText(), /重新读取的合成原文/)
      await click(current)
      assert.deepEqual(queriesSince(beforeRecovery), recoveryQueries)
      assert.deepEqual(staleQueries, [], '前一次失败的按钮不能发起新一轮查询')
    } finally {
      oldStats.resolve()
      recovered.resolve()
      await Promise.all([pendingOldRetry, pendingRecovery])
    }
  })
}

function dispatchMapCoverError(page, image) {
  assert.equal(image?.attr.binderror, 'onCoverError')
  dispatchMapNode(page, image, image.attr.binderror)
}

for (const [entry, returnsBadUrl] of [['下拉强刷', true], ['原文返页', true], ['下拉强刷', false]]) {
  test(`第161轮独立足迹：${entry}期间封面重签回到${returnsBadUrl ? '原坏链' : '新链接'}`, async t => {
    const cover = file('round-161-a')
    const expired = url('round-161-expired')
    const recovered = url('round-161-recovered')
    const rows = [post(placeA, 'a-latest', '2024-10-03', { images: [cover] })]
    const cloud = loadCloud(rows, [], { momentQueryVersion: 1 })
    const pending = deferred()
    let signatures = 0
    const app = mount(async (action, payload) => {
      assert.equal(action, 'listMapPlaces')
      return cloud.call(action, payload)
    }, async ids => {
      assert.deepEqual(ids, [cover])
      const attempt = ++signatures
      if (attempt === 2) await pending.promise
      const tempFileURL = attempt === 1 || (attempt === 2 && returnsBadUrl) ? expired : recovered
      return { fileList: [{ fileID: cover, status: 0, tempFileURL }] }
    }, { useReadDedup: true })
    const templates = compileMapTemplates()
    const page = app.map()
    const { find, click } = mapActions(page, templates)
    const image = () => find('story-card__image')
    const retry = () => find('story-card__retry')
    page.onLoad()
    await page.onShow()
    await flush()
    assert.equal(image()?.attr.src, expired)
    dispatchMapCoverError(page, image())
    try {
      assert.ok(retry())
      click(retry())
      await flush()
      assert.equal(signatures, 2, '刷新前应已有一次重签在途')
      assert.equal(image(), undefined)
      rows[0].content = '同一张封面，更新了原文'
      cloud.setTimelineVersion(1)
      if (entry === '下拉强刷') {
        await page.onPullDownRefresh()
        assert.equal(app.stoppedPullDowns, 1)
      } else {
        click(find('story-card'))
        assertMapDetailRoute(app.navigation.at(-1), 'a-latest', placeA)
        app.finishDetail()
        page.onHide()
        await page.onShow()
      }
      await flush()
      assert.match(templates.text(find('story-card')), /同一张封面，更新了原文/)
      assert.equal(image(), undefined, '等待重签时继续隐藏坏链')
      assert.equal(signatures, 2, '重签在途时刷新不应重复签名')
      assert.deepEqual(app.calls.map(([action, payload]) => [action, payload.expectedTimelineVersion]), [
        ['listMapPlaces', undefined], ['listMapPlaces', entry === '原文返页' ? 0 : undefined],
      ])
      const shown = []
      const setData = page.setData.bind(page)
      page.setData = patch => {
        setData(patch)
        const src = image()?.attr.src
        if (src) shown.push(src)
      }
      pending.resolve()
      await flush()
      t.diagnostic(JSON.stringify({ shown, retry: Boolean(retry()), signatures }))
      assert.equal(image()?.attr.src, returnsBadUrl ? undefined : recovered, '旧坏链不能重新显示')
      assert.equal(shown.includes(expired), false)
      assert.equal(Boolean(retry()), returnsBadUrl, '没有可用新链接时应保留封面重试')
      if (returnsBadUrl) {
        click(retry())
        await flush()
        assert.equal(signatures, 3)
        assert.equal(image()?.attr.src, recovered)
        assert.equal(retry(), undefined)
      }
      assert.equal(app.calls.length, 2, '封面重试独立于足迹统计读取')
    } finally {
      pending.resolve()
      await flush()
    }
  })
}

for (const staleStation of [placeA, placeB]) {
  test(`第161轮独立足迹：A → B → A 后忽略${staleStation === placeA ? '先前 A 站' : '已离开的 B 站'}旧到访点击`, async t => {
    const rows = [
      post(placeA, 'a-first', '2024-10-01', { locationKey: placeA.id }),
      post(placeA, 'a-latest', '2024-10-03', { locationKey: placeA.id }),
      post(placeB, 'b-first', '2024-10-02', { locationKey: placeB.id }),
    ]
    const cloud = loadCloud(rows, [], { momentQueryVersion: 1 })
    const app = mount(cloud.call, tempURLs, { useReadDedup: true })
    const page = app.map()
    const { find, button, click, pick } = mapActions(page, compileMapTemplates())
    const visit = () => button('onOpenVisit')
    page.onLoad()
    await page.onShow()
    assert.equal(page.data.selectedPlaceId, placeA.id)
    await click(find('revisit-toggle'))
    const firstA = visit()
    assert.equal(firstA?.attr['data-id'], 'a-first')
    pick(placeB)
    assert.equal(find('revisit'), undefined)
    await click(find('revisit-toggle'))
    const firstB = visit()
    assert.equal(firstB?.attr['data-id'], 'b-first')
    pick(placeA)
    assert.equal(find('revisit'), undefined)
    await click(find('revisit-toggle'))
    const current = visit()
    assert.equal(current?.attr['data-id'], 'a-first')
    assert.deepEqual(app.calls.filter(([action]) => action === 'listMapPlaceVisits')
      .map(([, payload]) => payload.placeId), [placeA.id, placeB.id, placeA.id])

    click(staleStation === placeA ? firstA : firstB)
    t.diagnostic(`旧入口触发的详情导航数 ${app.navigation.length}`)
    assert.equal(app.navigation.length, 0, '已经关闭的面板不能打开回忆')
    click(current)
    assert.equal(app.navigation.length, 1, '当前到访入口仍可用')
    assertMapDetailRoute(app.navigation[0], 'a-first', placeA)
  })
}

for (const staleError of [true, false]) {
  test(`第161轮独立足迹：收起重访后${staleError ? '旧图片报错不遮盖重挂封面' : '当前图片报错仍可重试'}`, async t => {
    const cover = file('round-161-panel')
    const recovered = url('round-161-panel-recovered')
    const cloud = loadCloud([post(placeA, 'a-latest', '2024-10-03', { images: [cover] })], [], { momentQueryVersion: 1 })
    let signatures = 0
    const app = mount(cloud.call, ids => {
      assert.deepEqual(ids, [cover])
      return { fileList: [{ fileID: cover, status: 0, tempFileURL: ++signatures === 1 ? url('round-161-panel') : recovered }] }
    }, { useReadDedup: true })
    const page = app.map()
    const { find, click } = mapActions(page, compileMapTemplates())
    const image = () => find('story-card__image')
    const retry = () => find('story-card__retry')
    page.onLoad()
    await page.onShow()
    await flush()
    const oldImage = image()
    assert.equal(oldImage?.attr.src, url('round-161-panel'))
    await click(find('revisit-toggle'))
    assert.ok(find('revisit'))
    assert.equal(image(), undefined, '打开重访会卸下故事卡图片')
    click(find('revisit-toggle'))
    const current = image()
    assert.equal(current?.attr.src, oldImage.attr.src)
    assert.equal(signatures, 1)
    dispatchMapCoverError(page, staleError ? oldImage : current)
    t.diagnostic(JSON.stringify({ oldAttempt: oldImage.attr['data-cover-attempt'],
      currentAttempt: current.attr['data-cover-attempt'], shown: image()?.attr.src ?? null, retry: Boolean(retry()), signatures }))
    assert.equal(image()?.attr.src, staleError ? current.attr.src : undefined)
    assert.equal(Boolean(retry()), !staleError)
    if (!staleError) {
      click(retry())
      await flush()
      assert.equal(image()?.attr.src, recovered)
      assert.equal(retry(), undefined)
      assert.equal(signatures, 2)
    }
  })
}

test('第175轮独立足迹：同名地点连续切换后，一步只看本站照片并返回原站', async t => {
  const a = { ...placeA, name: '合成公园' }
  const b = { ...placeB, name: a.name }
  const cloud = loadCloud([
    post(a, 'a-photo', '2024-10-03', { images: [file('a-photo')] }),
    post(b, 'b-text', '2024-10-04'),
    post(b, 'b-photo', '2024-10-02', { images: [file('b-photo')] }),
  ].map(row => row.location.latitude === b.latitude
    ? { ...row, location: { ...row.location, address: '苏州市' } } : row), [], {
    sign: ({ fileList }) => tempURLs(fileList),
  })
  const app = mount(cloud.call, tempURLs, { useReadDedup: true })
  const templates = compileMapTemplates()
  const page = app.map()
  const actions = mapActions(page, templates)
  const timelineReads = () => app.calls.filter(([action]) => action === 'listMoments').map(([, payload]) =>
    [payload.locationKey, payload.mediaFilter ?? ''])
  page.onLoad()
  await page.onShow()
  actions.pick(b)
  const previousPhotoAction = actions.find('place-photos')
  actions.pick(a)
  actions.pick(b)
  const photos = actions.find('place-photos')
  if (previousPhotoAction) actions.click(previousPhotoAction)
  assert.equal(app.tabRequests.length, 0, '先前 B 站的照片按钮不应触发当前导航')
  await actions.click(actions.find('revisit-toggle'))
  page.onPageScroll({ scrollTop: 420 })
  const fromRevisit = actions.find('place-photos')
  t.diagnostic(`选站后照片入口=${Number(Boolean(photos))}，重访面板中的照片入口=${Number(Boolean(fromRevisit))}`)
  const timeline = app.moments()
  assert.ok(fromRevisit)
  assert.equal(actions.menu('place-photos').attr.bindtap, 'onOpenPlacePhotos')
  const readsBeforeNavigation = app.calls.length
  actions.click(fromRevisit)
  app.finishTab(true)
  assert.equal(app.toasts.at(-1), '未能打开本站照片，请重试')
  assert.equal(page.data.selectedPlaceId, b.id)
  assert.equal(page.data.revisitOpen, true)
  actions.click(actions.find('place-photos'))
  assert.equal(app.tabRequests.length, 2)
  assert.equal(app.calls.length, readsBeforeNavigation)
  app.finishTab()
  page.onUnload()
  await timeline.onShow()
  const filtered = templates.nodes(templates.renderMoments(timeline.data)).filter(node => node.attr?.bindtap === 'onTapAlbumPhoto')
  t.diagnostic(`从本站打开照片的点击数=${fromRevisit ? 1 : 2}，时间线读取=${JSON.stringify(timelineReads())}，结果=${JSON.stringify(filtered.map(node => node.attr['data-id']))}`)
  assert.deepEqual(filtered.map(node => node.attr['data-id']), ['b-photo'])
  assert.deepEqual(timelineReads(), [[b.id, 'image']])
  assert.match(photos?.attr.ariaLabel, /合成公园.*苏州市.*照片/)
  assert.equal(fromRevisit?.attr.ariaLabel, photos.attr.ariaLabel)
  timeline.onHide()
  const returned = app.map()
  returned.onLoad()
  await returned.onShow()
  assert.equal(returned.data.selectedPlaceId, b.id)
  assert.equal(returned.data.revisitOpen, true)
  assert.deepEqual(structuredClone(app.scrolls), [{ scrollTop: 420, duration: 0 }])
  assert.equal(app.calls.filter(([action]) => action === 'listMapPlaceVisits').length, 1)
})

test('第175轮独立足迹：返回原文途中晚到的地图标记点击不关闭当前站重访', async t => {
  const { templates, app, a, b } = mountPlaceRoundTrip()
  const page = app.map()
  const actions = mapActions(page, templates)
  page.onLoad()
  await page.onShow()
  actions.pick(b)
  await actions.click(actions.find('revisit-toggle'))
  actions.click(actions.button('onOpenVisit'))
  app.finishDetail()
  page.onHide()
  let definition
  loadTS('subpages/map/components/footprint-map/footprint-map', {
    '../../../../services/theme': { getMapTheme: () => ({ accent: '#897' }) },
  }, { Component: options => { definition = options } })
  const mapNode = templates.nodes(templates.renderPage(page.data)).find(node => node.tag === 'wx-footprint-map')
  const component = {
    ...definition.methods,
    data: structuredClone(definition.data),
    setData: patch => applyMarkerPatch(component.data, patch),
    triggerEvent: (name, detail) => page[mapNode.attr[`bind${name}`]]({ detail }),
  }
  renderMarkers(definition, component, page.data.places, b.id)
  const nativeMap = templates.renderComponent({ ...component.data, overview: false })
  const binding = templates.nodes(nativeMap).find(node => node.tag === 'wx-map').attr.bindmarkertap
  const tapMarker = place => component[binding]({ detail: {
    markerId: component.data.markers.find(marker => marker.latitude === place.latitude).id,
  } })
  tapMarker(a)
  await page.onShow()
  t.diagnostic(`返页地点=${page.data.selectedPlaceId}，可见重访面板=${Number(Boolean(actions.find('revisit')))}`)
  assert.equal(page.data.selectedPlaceId, b.id)
  assert.match(actions.panelText(), /乙区旧列表/)
  tapMarker(a)
  assert.equal(page.data.selectedPlaceId, a.id, '地图可见后正常选站仍立即生效')
  tapMarker(b)
  assert.equal(page.data.selectedPlaceId, b.id)
})

test('第175轮独立足迹：后台中断后，旧渲染回调不会再次横滑地点列表', async t => {
  const { app, b } = mountPlaceRoundTrip()
  const page = app.map()
  page.onLoad()
  await page.onShow()
  page.onSelectMapPlace({ detail: { id: b.id } })
  const delayed = []
  const setData = page.setData
  page.setData = (patch, done) => { setData(patch); if (done) delayed.push(done) }
  page.onSelectMapPlace({ detail: { id: b.id } })
  assert.equal(delayed.length, 1, '模拟同一标记重复点击后的延迟渲染确认')
  assert.equal(page.data.selectedChipId, '')
  page.onHide()
  await page.onShow()
  const before = page.data.selectedChipId
  delayed.shift()()
  t.diagnostic(`旧回调横滑目标=${JSON.stringify(page.data.selectedChipId)}，恢复时目标=${JSON.stringify(before)}`)
  assert.equal(page.data.selectedChipId, before)
  page.onSelectMapPlace({ detail: { id: b.id } })
  assert.equal(page.data.selectedChipId, 'place-chip-1')
})

for (const remount of [false, true]) {
  test(`第177轮组C：旧会话已成功但未消费的照片交接，${remount ? '重进足迹' : '足迹返前台'}可再打开`, async t => {
    const { app, map, second } = mountPlaceSwitch()
    const templates = compileMapTemplates()
    await map.onShow()
    const initial = mapActions(map, templates)
    initial.click(initial.find('place-photos'))
    const [old] = app.tabRequests
    assert.ok(old)
    app.finishTab()
    map.onHide()
    if (remount) map.onUnload()
    app.changeAccount('partner')
    app.changeAccount('owner')

    const page = remount ? app.map() : map
    if (remount) page.onLoad()
    await page.onShow()
    const actions = mapActions(page, templates)
    actions.pick(second)
    actions.click(actions.find('place-photos'))
    old.complete?.(placeTabFailure)
    actions.click(actions.find('place-photos'))
    t.diagnostic(`切页累计=${app.tabRequests.length}，当前所选=${page.data.selectedPlaceId}`)
    assert.equal(app.tabRequests.length, 2, '新会话首击应发起新切页，连点只发一次')
    const context = app.takeContext()
    app.finishTab()
    assert.equal((await context)?.locationKey, second.id)
    assert.equal((await context)?.mediaFilter, 'image')
    assert.deepEqual(app.toasts, [])
  })
}

test('第177轮组C：地图卡内直接打开选中站的照片，同名站按 ID 筛选', async t => {
  const a = { ...placeA, name: '合成公园', address: '上海市' }
  const b = { ...placeB, name: a.name, address: '苏州市' }
  const cloud = loadCloud([
    post(a, 'map-a-photo', '2024-10-01', { images: [file('map-a-photo')] }),
    post(b, 'map-b-photo', '2024-10-02', { images: [file('map-b-photo')] }),
    post(b, 'map-b-text', '2024-10-03'),
  ].map(row => row.location.latitude === b.latitude
    ? { ...row, location: { ...row.location, address: b.address } } : row), [], {
    sign: ({ fileList }) => tempURLs(fileList),
  })
  const app = mount(cloud.call, tempURLs)
  const templates = compileMapTemplates()
  const page = app.map()
  await page.onShow()
  let definition
  loadTS('subpages/map/components/footprint-map/footprint-map', {
    '../../../../services/theme': { getMapTheme: () => ({ accent: '#897' }) },
  }, { Component: options => { definition = options } })
  const mapNode = templates.nodes(templates.renderPage(page.data)).find(node => node.tag === 'wx-footprint-map')
  const component = {
    ...definition.methods,
    data: structuredClone(definition.data),
    setData: patch => applyMarkerPatch(component.data, patch),
    triggerEvent: (name, detail) => page[mapNode.attr[`bind${name}`]]({ detail }),
  }
  renderMarkers(definition, component, page.data.places, page.data.selectedPlaceId)
  const nativeMap = templates.nodes(templates.renderComponent({ ...component.data, overview: true })).find(node => node.tag === 'wx-map')
  const tapMarker = place => component[nativeMap.attr.bindmarkertap]({ detail: {
    markerId: component.data.markers.find(marker => marker.latitude === place.latitude).id,
  } })
  const findFooter = () => {
    const tree = templates.renderStationMenu(page.data)
    return templates.byClass(templates.byClass(tree, 'station-menu'), 'place-photos')
  }
  const actions = mapActions(page, templates)
  assert.equal(actions.find('map-card__station'), undefined, '地图总览不应暗示已主动选站')
  tapMarker(a)
  const oldFooter = findFooter()
  tapMarker(b)
  const footer = findFooter()
  t.diagnostic(`地图卡内照片入口=${Number(Boolean(footer))}，需离开地图卡查找入口=${Number(!footer)}`)
  if (oldFooter) actions.click(oldFooter)
  assert.equal(app.tabRequests.length, 0, '切换同名站后旧按钮不能发起切页')
  actions.click(footer ?? actions.find('place-photos'))
  app.finishTab()
  const timeline = app.moments()
  await timeline.onShow()
  const reads = app.calls.filter(([action]) => action === 'listMoments').map(([, payload]) => [payload.locationKey, payload.mediaFilter])
  const photos = templates.nodes(templates.renderMoments(timeline.data)).filter(node => node.attr?.bindtap === 'onTapAlbumPhoto')
  t.diagnostic(`照片读取=${JSON.stringify(reads)}，可见记录=${JSON.stringify(photos.map(node => node.attr['data-id']))}`)
  assert.deepEqual(reads, [[b.id, 'image']])
  assert.deepEqual(photos.map(node => node.attr['data-id']), ['map-b-photo'])
  assert.match(footer?.attr.ariaLabel, /合成公园.*苏州市.*照片/)
  assert.equal(templates.text(footer), '只看照片')
  assert.match(templates.text(actions.find('story-card__address')), /苏州市/)
})

test('第180轮：重访同名站时能在微信地图打开选中站的原坐标', async t => {
  const a = { ...placeA, name: '合成公园' }
  const b = { ...placeB, name: a.name, address: '合成东门' }
  const cloud = loadCloud([post(a, 'location-a', '2024-10-01'), post(b, 'location-b', '2024-10-02')]
    .map(row => row._id === 'location-a' ? row : { ...row, location: { ...row.location, address: b.address } }))
  const requests = []
  const app = mount(cloud.call, tempURLs, { openLocation: options => requests.push(options) })
  const page = app.map()
  const actions = mapActions(page, compileMapTemplates())
  await page.onShow()
  actions.pick(a)
  actions.click(actions.button('onToggleRevisit'))
  const oldButton = actions.button('onOpenPlaceLocation')
  actions.pick(b)
  actions.click(actions.button('onToggleRevisit'))
  const button = actions.button('onOpenPlaceLocation')
  t.diagnostic(`重访卡自带的微信地图入口=${Number(Boolean(button))}`)
  assert.ok(button, '重访时可直接查看已保存地点')
  assert.equal(button.tag, 'wx-button')
  assert.match(button.attr.ariaLabel, /合成公园.*合成东门/)
  assert.equal(button.attr['data-source'], 'revisit')
  assert.equal(button.attr['data-map-revision'], page.data.mapOverviewRevision)
  button.attr['data-map-revision'] = ''
  if (oldButton) actions.click(oldButton)
  assert.equal(requests.length, 0, '同名旧站的按钮不能打开当前站')
  const cloudReads = app.calls.length
  actions.click(button)
  actions.click(button)
  assert.equal(requests.length, 1, '连点只打开一次微信地图')
  const { latitude, longitude, name, address, fail } = requests[0]
  assert.deepEqual({ latitude, longitude, name, address }, {
    latitude: b.latitude, longitude: b.longitude, name: b.name, address: b.address,
  })
  fail({ errMsg: 'openLocation:fail' })
  assert.deepEqual(app.toasts, ['未能打开微信地图，请重试'])
  actions.click(button)
  assert.equal(requests.length, 2, '打开失败可在同一站重试')
  page.onHide()
  await page.onShow()
  assert.equal(page.data.revisitOpen, true)
  assert.equal(page.data.selectedPlaceId, b.id)
  actions.click(actions.button('onOpenPlaceLocation'))
  assert.equal(requests.length, 3, '返回后可再次打开这一站')
  app.changeSpace('another-space')
  requests[2].fail({ errMsg: 'openLocation:fail' })
  actions.click(actions.button('onOpenPlaceLocation'))
  assert.equal(requests.length, 3, '切换空间后忽略旧入口和回执')
  assert.equal(app.toasts.length, 1)
  assert.equal(app.calls.slice(cloudReads).filter(([action]) => action === 'listMapPlaces').length, 1, '仅返回时沿用现有刷新')
  assert.equal(app.navigation.length, 0, '不离开足迹切到回忆列表')
})

test('特刊地点参数聚焦唯一精确站点；同名站保留筛选结果', async () => {
  const a = { ...placeA, name: '河岸 & 公园' }
  const b = { ...placeB, name: '同名站' }
  const c = { ...placeA, name: b.name }
  for (const [input, query, focus] of [[[b, a], a.name, a.id], [[b, c], b.name, '']]) {
    const page = mount(async () => places(...input)).map()
    page.onLoad({ search: encodeURIComponent(query) })
    await page.onShow()
    assert.equal(page.data.placeSearchQuery, query)
    assert.equal(page.data.placeSearchResults.length, focus ? 1 : 2)
    assert.equal(page.data.mapOverview, !focus)
    if (focus) assert.equal(page.data.selectedPlaceId, focus)
    page.onUnload()
  }
})

test('原生地图丢弃非法坐标，同站重选调用定位而不换标记', () => {
  let definition
  const centers = []
  loadTS('subpages/map/components/footprint-map/footprint-map', { '../../../../services/theme': { getMapTheme: () => ({}) } }, {
    Component: options => { definition = options },
    wx: { createMapContext: () => ({ moveToLocation: point => centers.push(structuredClone(point)) }) },
  })
  const map = { ...definition.methods, data: structuredClone(definition.data), properties: { overview: false, selectedId: placeA.id },
    setData(patch, done) { Object.assign(this.data, structuredClone(patch)); done?.() } }
  definition.observers['places, themeId'].call(map, [placeA, { ...placeB, latitude: NaN },
    { ...placeB, latitude: 91 }, { ...placeB, longitude: 181 }, { ...placeB, longitude: Infinity }], 'darkroom')
  definition.lifetimes.ready.call(map)
  const markers = map.data.markers
  assert.equal(markers.length, 1)
  definition.observers.centerRevision.call(map)
  definition.observers.centerRevision.call(map)
  assert.equal(map.data.markers, markers)
  assert.deepEqual(centers, Array(2).fill({ latitude: placeA.latitude, longitude: placeA.longitude }))
  definition.lifetimes.detached.call(map)
  definition.observers.centerRevision.call(map)
  assert.equal(centers.length, 2)
})

for (const hidden of [true, false]) {
  test(`第186轮足迹弱网：${hidden ? '微信地图遮盖中' : '从微信地图返页统计失败后'}，旧到访重试不发查询`, async t => {
    const visit = { id: 'round-186-visit', momentDate: '2024-10-03', content: '合成重访' }
    const place = { ...placeB, latestMomentId: visit.id, latestMomentCoverFileID: '' }
    const failure = () => Object.assign(new Error('合成弱网读取失败'), { business: true })
    let failStats = false
    let failVisits = true
    const locations = []
    const app = mount(async (action, payload) => {
      if (action === 'listMapPlaces') {
        if (failStats) throw failure()
        return { ...places(place), mapProtocol: 2, timelineVersion: 7 }
      }
      assert.equal(action, 'listMapPlaceVisits')
      assert.equal(payload.placeId, place.id)
      if (failVisits) throw failure()
      return { timelineVersion: 7, total: 1, first: visit, recent: [visit] }
    }, tempURLs, { openLocation: options => locations.push(options), useReadDedup: true })
    const page = app.map()
    const actions = mapActions(page, compileMapTemplates())
    const readsSince = index => app.calls.slice(index).map(([action]) => action)
    await page.onShow()
    actions.pick(place)
    await actions.click(actions.find('revisit-toggle'))
    const stale = actions.button('onRetryRevisit')
    assert.ok(stale && !stale.attr.disabled)
    actions.click(actions.button('onOpenPlaceLocation'))
    assert.equal(locations.length, 1)
    locations[0].success()
    page.onHide()
    failStats = true
    if (!hidden) await page.onShow()
    const beforeStale = app.calls.length
    await actions.click(stale)
    const staleReads = readsSince(beforeStale)
    if (hidden) await page.onShow()
    assert.match(actions.panelText(), /未能确认完整到访记录.*重试/)
    assert.ok(actions.button('refresh'), '全局统计失败提示仍在')
    assert.equal(page.data.selectedPlaceId, place.id)

    failStats = failVisits = false
    const beforeRetry = app.calls.length
    const current = actions.button('onRetryRevisit')
    assert.ok(current && !current.attr.disabled)
    await Promise.all([actions.click(current), actions.click(current)])
    const currentReads = readsSince(beforeRetry)
    t.diagnostic(`旧点击读取=${JSON.stringify(staleReads)}，当前按钮连点读取=${JSON.stringify(currentReads)}`)
    assert.deepEqual(currentReads, ['listMapPlaces', 'listMapPlaceVisits'])
    assert.match(actions.panelText(), /第一次来 · 最近一次来.*合成重访/)
    assert.equal(actions.button('onRetryRevisit'), undefined)
    assert.deepEqual(staleReads, [])
  })
}

test('第186轮足迹切换：同名地点从地图直达本站到访记录并回地图', async t => {
  const { templates, app, a, b } = mountPlaceRoundTrip()
  const page = app.map()
  const actions = mapActions(page, templates)
  const mapEntry = () => actions.find('map-card__station')
  const selectors = () => app.scrolls.map(({ selector }) => selector)
  await page.onShow()
  assert.equal(mapEntry(), undefined, '总览不显示未主动选站的入口')
  page.onSelectMapPlace({ detail: { id: a.id } })
  const oldEntry = mapEntry()
  page.onSelectMapPlace({ detail: { id: b.id } })
  const forward = mapEntry()
  if (oldEntry) actions.click(oldEntry)
  assert.equal(actions.find('revisit'), undefined, '同名旧站的按钮不得打开本站记录')
  const before = app.calls.length
  await actions.click(forward)
  assert.equal(selectors().at(-1), '#footprint-place-story')
  await actions.choose('revisit-toggle')
  assert.match(actions.panelText(), /乙区首次.*乙区最近.*乙区旧列表/)
  const back = actions.menu('station-menu__back-map')
  if (back) actions.click(back)
  const travel = selectors()
  const reads = app.calls.slice(before).map(([action, { placeId }]) => [action, placeId])
  t.diagnostic(`需手动找目标=${Number(!forward) + Number(!back)} 段，定位调用=${JSON.stringify(travel)}，读取=${JSON.stringify(reads)}`)
  assert.deepEqual(reads, [['listMapPlaceVisits', b.id]])
  assert.deepEqual(travel, ['#footprint-place-story', '#footprint-revisit', '#footprint-map-card'])
  assert.match(forward.attr.ariaLabel, /合成同名地点.*乙区.*地点故事/)
  assert.match(templates.text(back), /回到足迹地图/)
  const tree = templates.nodes(templates.renderPage(page.data))
  for (const selector of travel) assert.equal(tree.filter(node => node.attr?.id === selector.slice(1)).length, 1)
  await actions.click(mapEntry())
  assert.deepEqual(selectors(), [...travel, '#footprint-revisit'])
  assert.equal(app.calls.length, before + 1, '回地图后再看同一个打开的面板不重复读取')
  assert.equal(page.data.selectedPlaceId, b.id)
  assert.equal(page.data.mapOverview, false)
  assert.equal(app.navigation.length, 0, '两端留在同一足迹页，不切 Tab、不新增栈')
})

test('第186轮足迹切换：先定位加载中的卡片，换站或手动滚动后不执行旧定位', async () => {
  const { templates, app, a, b, visitHeld, visitStarted } = mountPlaceRoundTrip({ holdVisit: true })
  const page = app.map()
  const actions = mapActions(page, templates)
  const forward = () => page.data.revisitOpen
    ? actions.click(actions.find('map-card__station'))
    : actions.choose('revisit-toggle')
  await page.onShow()
  actions.pick(b)
  assert.ok(actions.find('map-card__station'), '地图卡可进入本站故事')
  const delayed = []
  const setData = page.setData
  page.setData = (patch, done) => { setData(patch); if (done) delayed.push(done) }
  const opening = forward()
  try {
    await visitStarted.promise
    assert.match(actions.panelText(), /正在查找本站/)
    assert.equal(delayed.length, 1)
    delayed.shift()()
    assert.deepEqual(structuredClone(app.scrolls), [{ selector: '#footprint-revisit', duration: 0 }])
  } finally {
    visitHeld.resolve()
    await opening
  }

  actions.click(actions.find('revisit-toggle'))
  const scrolled = forward()
  page.onPageScroll({ scrollTop: 500 })
  assert.equal(delayed.length, 1)
  delayed.shift()()
  await scrolled
  const staleBack = actions.menu('station-menu__back-map')
  const overview = forward()
  const showAll = actions.find('footprint-all')
  assert.equal(showAll.tag, 'wx-button')
  actions.click(showAll)
  actions.pick(b)
  assert.equal(delayed.length, 1)
  delayed.shift()()
  await overview
  assert.equal(app.scrolls.length, 1, '切到总览并重选同一站也不执行旧定位')

  actions.click(actions.find('revisit-toggle'))
  const changing = forward()
  actions.pick(a)
  assert.equal(delayed.length, 1)
  delayed.shift()()
  await changing
  actions.click(staleBack)
  assert.equal(app.scrolls.length, 1, '手动滚动、换站和旧站返回按钮都不劫持当前位置')
  assert.equal(page.data.selectedPlaceId, a.id)
  assert.equal(actions.find('revisit'), undefined)
})

test('第193轮地点故事：同名站最近回忆待查或失败时，点卡不误进地点筛选', async t => {
  const a = { ...placeA, name: '合成公园', address: '甲区', latestMomentId: 'story-a', latestMomentCoverFileID: '' }
  const b = { ...placeB, name: a.name, address: '乙区' }
  const pending = deferred()
  let phase = 'pending'
  const app = mount(async (action, { locationKey }) => {
    if (action === 'listMapPlaces') return places(a, b)
    assert.equal(action, 'listMoments')
    if (phase === 'pending' && locationKey === b.id) return pending.promise
    if (phase !== 'empty') throw new Error('合成故事补查失败')
    return { items: [], total: 0, hasMore: false }
  })
  const page = app.map()
  const templates = compileMapTemplates()
  const actions = mapActions(page, templates)
  const tapIfBound = node => { if (node.attr.bindtap) actions.click(node) }
  await page.onShow()
  actions.pick(b)
  const loading = actions.find('story-card')
  tapIfBound(loading)
  const whileLoading = app.tabRequests.length
  if (whileLoading) app.finishTab(true)
  phase = 'failed'
  pending.resolve({ items: [], hasMore: false })
  await flush()
  const failed = actions.find('story-card')
  const retry = actions.find('story-card__story-retry')
  assert.ok(retry)
  tapIfBound(failed)
  const whileFailed = app.tabRequests.length - whileLoading
  if (whileFailed) app.finishTab(true)
  assert.equal(page.data.selectedPlaceId, b.id)
  assert.ok(actions.find('place-memories'), '等待或失败仍有明确的本站全集入口')

  phase = 'empty'
  await actions.click(retry)
  await flush()
  const empty = actions.find('story-card')
  actions.click(empty)
  const handoff = app.takeContext()
  app.finishTab()
  assert.equal((await handoff).locationKey, b.id, '确认无可用最近回忆后才由卡片交接本站')
  t.diagnostic(`待查/失败误开筛选=${whileLoading}/${whileFailed}；确认空后交接=${JSON.stringify(app.contexts.at(-1))}`)
  assert.match(templates.text(loading), /正在加载最近回忆/)
  assert.match(templates.text(failed), /最近回忆加载失败 · 重试/)
  assert.doesNotMatch(templates.text(loading) + templates.text(failed), /查看本站回忆 →/)
  assert.deepEqual([whileLoading, whileFailed], [0, 0])
})

test('第193轮筛选返页：未确认的上次故事不打开旧原文，并能在卡内恢复本站', async t => {
  const a = { ...placeA, name: '合成公园', address: '甲区' }
  const b = { ...placeB, name: a.name, address: '乙区' }
  const row = (place, id, day) => post(place, id, `2024-10-0${day}`, {
    content: `${place.address}第 ${day} 条`, locationKey: place.id, location: place,
  })
  const rows = [row(a, 'a-photo', 1), row(b, 'b-older', 2), row(b, 'b-latest', 3)]
  const cloud = loadCloud(rows, [], { momentQueryVersion: 1 })
  const pending = deferred()
  const started = deferred()
  let failReturn = false
  const app = mount(async (action, payload) => {
    if (failReturn && action === 'listMapPlaces') {
      started.resolve()
      await pending.promise
      throw new Error('合成返页统计失败')
    }
    return cloud.call(action, payload)
  })
  const templates = compileMapTemplates()
  const page = app.map()
  const source = mapActions(page, templates)
  page.onLoad()
  await page.onShow()
  source.pick(b)
  source.click(source.find('story-card'))
  assertMapDetailRoute(app.navigation.at(-1), 'b-latest', b)
  app.finishDetail()
  page.onHide()
  await page.onShow()
  page.onPageScroll({ scrollTop: 484 })
  source.click(source.find('place-memories'))
  app.finishTab()
  page.onUnload()
  const timeline = app.moments()
  await timeline.onShow()
  assert.equal(timeline.data.locationKey, b.id)
  const filterReads = app.calls.filter(([action]) => action === 'listMoments').map(([, payload]) => payload.locationKey)
  assert.deepEqual(filterReads, [b.id])
  timeline.onHide()
  rows.pop()
  cloud.setTimelineVersion(1)

  failReturn = true
  const returned = app.map()
  const actions = mapActions(returned, templates)
  const story = () => actions.find('story-card')
  const attempt = () => {
    const before = app.navigationRequests.length
    if (story().attr.bindtap) actions.click(story())
    const opened = app.navigationRequests.length - before
    if (opened) app.finishDetail(true)
    return opened
  }
  returned.onLoad()
  const beforeReturn = app.calls.length
  const show = returned.onShow()
  let whilePending, pendingText
  try {
    await started.promise
    assert.equal(returned.data.selectedPlaceId, b.id)
    assert.equal(returned.data.selectedPlace.latestMomentId, 'b-latest')
    pendingText = templates.text(story())
    whilePending = attempt()
  } finally {
    pending.resolve()
    await show
  }
  const afterFailure = attempt()
  const inline = templates.byClass(story(), 'story-card__restore-retry')
  failReturn = false
  if (inline) await Promise.all([actions.click(inline), actions.click(inline)])
  else await actions.click(actions.button('refresh'))
  if (inline) await actions.click(inline)
  actions.click(story())
  assertMapDetailRoute(app.navigation.at(-1), 'b-older', b)
  const reads = app.calls.slice(beforeReturn).map(([action, payload]) => [action, payload.expectedTimelineVersion])
  t.diagnostic(`待确认/失败时旧详情导航=${whilePending}/${afterFailure}；卡内恢复入口=${Number(Boolean(inline))}；筛选=${JSON.stringify(filterReads)}；返页/重试=${JSON.stringify(reads)}；滚动=${JSON.stringify(app.scrolls)}`)
  assert.deepEqual([whilePending, afterFailure], [0, 0])
  assert.match(pendingText, /正在确认本站回忆/)
  assert.match(templates.text(inline), /未能确认本站回忆.*重试/)
  assert.equal(returned.data.selectedPlaceId, b.id)
  assert.deepEqual(reads, [['listMapPlaces', 0], ['listMapPlaces', 0]])
  assert.deepEqual(structuredClone(app.scrolls), [{ scrollTop: 484, duration: 0 }])
})

test('第193轮同名站：同地址或无地址时，地点按钮和地图标记显示可区分的坐标', async t => {
  const a = { ...placeA, name: '合成公园', address: '合成市' }
  const b = { ...placeB, name: a.name, address: a.address }
  const c = { ...placeB, id: '30.0000,120.0100', longitude: 120.01, name: a.name }
  const rows = [a, b, c].map((place, index) => ({ ...place, latestMomentId: `coordinate-${index}`, latestMomentCoverFileID: '' }))
  const app = mount(async action => {
    assert.equal(action, 'listMapPlaces')
    return places(...rows)
  })
  const page = app.map()
  const templates = compileMapTemplates()
  const actions = mapActions(page, templates)
  await page.onShow()
  const chips = templates.nodes(templates.renderPage(page.data)).filter(node => node.attr?.bindtap === 'onTapPlace')
  const labels = chips.map(chip => templates.text(templates.byClass(chip, 'place-chip__address')))
  let definition
  loadTS('subpages/map/components/footprint-map/footprint-map', {
    '../../../../services/theme': { getMapTheme: () => ({ accent: '#897' }) },
  }, { Component: options => { definition = options } })
  const markers = { data: structuredClone(definition.data), setData: patch => applyMarkerPatch(markers.data, patch) }
  renderMarkers(definition, markers, page.data.places, b.id)
  const callouts = markers.data.markers.map(marker => marker.callout.content)

  page.onSelectMapPlace({ detail: { id: b.id } })
  actions.click(actions.find('story-card'))
  assertMapDetailRoute(app.navigation.at(-1), 'coordinate-1', b)
  app.finishDetail()
  page.onHide()
  await page.onShow()
  assert.equal(page.data.selectedPlaceId, b.id)
  const photoButton = actions.menu('place-photos')
  actions.click(photoButton)
  const handoff = app.takeContext()
  app.finishTab()
  const context = await handoff
  const coordinates = rows.map(row => `坐标 ${row.id.replace(',', '，')}`)
  t.diagnostic(`地点标签=${JSON.stringify(labels)}；标记气泡=${JSON.stringify(callouts)}；照片交接=${JSON.stringify([context.locationKey, context.label, context.mediaFilter])}；返页统计=${app.calls.length - 1} 次`)
  assert.deepEqual(labels, coordinates)
  assert.deepEqual(callouts, coordinates.map(label => `${a.name} · 1 条回忆\n${label}`))
  assert.ok(chips.every((chip, index) => chip.attr.ariaLabel.includes(coordinates[index])))
  assert.ok(photoButton.attr.ariaLabel.includes(coordinates[1]))
  assert.equal(context.locationKey, b.id)
  assert.equal(context.label, `${b.name} · ${coordinates[1]}`)
  assert.equal(context.mediaFilter, 'image')
  assert.equal(app.calls.length, 2, '同名区分不增加统计或故事读取')
})

test('第193轮同名站：旧协议补齐最近回忆后，仍可从故事确认本站坐标', async t => {
  const a = { ...placeA, name: '合成公园', latestMomentId: 'legacy-a', latestMomentCoverFileID: '' }
  const b = { ...placeB, name: a.name }
  const app = mount(async (action, payload) => {
    if (action === 'listMapPlaces') return places(a, b)
    assert.equal(action, 'listMoments')
    assert.equal(payload.locationKey, b.id)
    return { items: [{ id: 'legacy-b', location: b, content: '乙站最近回忆' }], total: 1, hasMore: false }
  })
  const templates = compileMapTemplates()
  const page = app.map()
  const actions = mapActions(page, templates)
  await page.onShow()
  actions.pick(b)
  const during = templates.text(templates.byClass(actions.find('story-card'), 'story-card__address'))
  await flush()
  const card = actions.find('story-card')
  const after = templates.text(templates.byClass(card, 'story-card__address'))
  t.diagnostic(`补查前/后故事地点标签=${JSON.stringify([during, after])}`)
  actions.click(card)
  assertMapDetailRoute(app.navigation.at(-1), 'legacy-b', b)
  assert.equal(during, '坐标 30.0000，120.0000')
  assert.equal(after, during)
})

test('第193轮筛选返页：同版数据恢复被离页中断的故事，不显示假失败', async t => {
  const a = { ...placeA, name: '合成公园', address: '甲区', latestMomentId: 'legacy-a', latestMomentCoverFileID: '' }
  const b = { ...placeB, name: a.name, address: '乙区' }
  const pending = deferred()
  const scoped = []
  const app = mount(async (action, payload) => {
    if (action === 'listMapPlaces') return payload.expectedTimelineVersion === 7
      ? { unchanged: true, timelineVersion: 7 } : { ...places(a, b), timelineVersion: 7 }
    assert.equal(action, 'listMoments')
    assert.equal(payload.locationKey, b.id)
    scoped.push(payload.locationKey)
    if (scoped.length === 1) return pending.promise
    return { items: [{ id: 'fresh-b', location: b, content: '返页后补齐的乙站故事' }], total: 1, hasMore: false }
  })
  const templates = compileMapTemplates()
  const page = app.map()
  const source = mapActions(page, templates)
  const returned = app.map()
  const target = mapActions(returned, templates)
  page.onLoad()
  await page.onShow()
  source.pick(b)
  assert.match(templates.text(source.find('story-card')), /正在加载最近回忆/)
  source.click(source.find('place-memories'))
  const handoff = app.takeContext()
  app.finishTab()
  page.onUnload()
  assert.equal((await handoff).locationKey, b.id)

  returned.onLoad()
  let beforeOld, retryShown
  try {
    await returned.onShow()
    await flush()
    beforeOld = returned.data.selectedPlace.latestMomentId
    retryShown = Boolean(target.find('story-card__story-retry'))
  } finally {
    pending.resolve({ items: [{ id: 'old-b', location: b, content: '离页前的旧回执' }], total: 1, hasMore: false })
    await flush()
  }
  t.diagnostic(`同版返页故事=${beforeOld ?? '无'}；误报重试入口=${Number(retryShown)}；本站查询=${JSON.stringify(scoped)}；迟到后=${returned.data.selectedPlace.latestMomentId ?? '无'}`)
  assert.equal(beforeOld, 'fresh-b')
  assert.equal(retryShown, false)
  assert.equal(returned.data.selectedPlaceId, b.id)
  assert.deepEqual(scoped, [b.id, b.id])
  assert.match(templates.text(target.find('story-card')), /返页后补齐的乙站故事/)
  target.click(target.find('story-card'))
  assertMapDetailRoute(app.navigation.at(-1), 'fresh-b', b)
})

function mountPhotoFootprint() {
  const rows = [
    post(placeA, 'round-199-other-photo', '2024-10-04', { images: [url('round-199-other-photo')] }),
    post(placeB, 'round-199-newer-photo', '2024-10-03', { images: [url('round-199-newer-photo')] }),
    post(placeB, 'round-199-text', '2024-10-02'),
    post(placeB, 'round-199-older-photo', '2024-10-01', { images: [url('round-199-older-photo')] }),
  ].map(row => ({ ...row, hasImage: Boolean(row.images?.length),
    locationKey: row.location.latitude === placeB.latitude ? placeB.id : placeA.id }))
  const cloud = loadCloud(rows, [], { momentQueryVersion: 1 })
  let failFeed = false, failMap = false
  const app = mount((action, payload) => {
    if ((action === 'listMoments' && failFeed) || (action === 'listMapPlaces' && failMap)) {
      throw Object.assign(new Error('合成弱网失败'), { business: true })
    }
    return cloud.call(action, payload)
  }, tempURLs, { useReadDedup: true })
  const templates = compileMapTemplates()
  return {
    app, templates,
    photoReads: () => app.calls.filter(([action]) => action === 'listMoments')
      .map(([, payload]) => [payload.locationKey, payload.mediaFilter]),
    failFeed: failed => { failFeed = failed },
    failMap: failed => { failMap = failed },
  }
}

function mapNativeTaps(page, templates) {
  let definition
  loadTS('subpages/map/components/footprint-map/footprint-map', {
    '../../../../services/theme': { getMapTheme: () => ({ accent: '#897' }) },
  }, { Component: options => { definition = options } })
  const component = {
    ...definition.methods,
    data: structuredClone(definition.data),
    setData: patch => applyMarkerPatch(component.data, patch),
    triggerEvent(name, detail) {
      const node = templates.nodes(templates.renderPage(page.data)).find(node => node.tag === 'wx-footprint-map')
      const handler = node.attr[`bind${name}`]
      if (handler) return page[handler]({ detail })
    },
  }
  renderMarkers(definition, component, page.data.places, page.data.selectedPlaceId)
  return (event, place) => {
    component.properties.selectedId = page.data.selectedPlaceId
    definition.observers.selectedId.call(component, component.properties.selectedId)
    const nativeMap = templates.nodes(templates.renderComponent({ ...component.data, overview: page.data.mapOverview }))
      .find(node => node.tag === 'wx-map')
    const marker = component.data.markers.find(marker => marker.latitude === place.latitude && marker.longitude === place.longitude)
    assert.ok(marker)
    return component[nativeMap.attr[`bind${event}`]]({ detail: { markerId: marker.id } })
  }
}

test('第199轮足迹照片：聚焦气泡直达本站，弱网重试只读本站照片，返回保留地图选择', async t => {
  const sample = mountPhotoFootprint()
  const { app, templates, photoReads } = sample
  const page = app.map()
  const actions = mapActions(page, templates)
  page.onLoad()
  await page.onShow()
  const nativeTap = mapNativeTaps(page, templates)
  const hint = templates.text(actions.find('map-card__hint'))
  // The default selected callout in the overview is not a confirmed photo action.
  nativeTap('callouttap', placeA)
  assert.equal(page.data.selectedPlaceId, placeA.id)
  assert.equal(app.tabRequests.length, 0)
  nativeTap('markertap', placeB)
  assert.equal(page.data.selectedPlaceId, placeB.id)
  assert.equal(app.tabRequests.length, 0, '标记只选站，不直接离开地图')
  page.onPageScroll({ scrollTop: 276 })
  nativeTap('callouttap', placeB)
  const direct = app.tabRequests.length
  if (!direct) actions.click(actions.menu('place-photos')) // Same photo scope using the pre-fix footer path.
  nativeTap('callouttap', placeB)
  assert.equal(app.tabRequests.length, 1, '连续点气泡只发起一次切页')

  const timeline = app.moments()
  sample.failFeed(true)
  const showing = timeline.onShow()
  page.onUnload()
  app.finishTab()
  await showing
  const timelineNodes = () => templates.nodes(templates.renderMoments(timeline.data))
  const retry = timelineNodes().find(node => node.attr?.bindtap === 'onRetry')
  assert.ok(retry, '目的页弱网提供当前照片范围的重试')
  assert.equal(timeline.data.locationKey, placeB.id)
  assert.equal(timeline.data.mediaFilter, 'image')
  assert.equal(timelineNodes().filter(node => node.attr?.bindtap === 'onTapAlbumPhoto').length, 0)
  sample.failFeed(false)
  await Promise.all([dispatchMapNode(timeline, retry, 'onRetry'), dispatchMapNode(timeline, retry, 'onRetry')])
  const result = timelineNodes().filter(node => node.attr?.bindtap === 'onTapAlbumPhoto').map(node => node.attr['data-id'])
  assert.deepEqual(result, ['round-199-newer-photo', 'round-199-older-photo'])
  assert.deepEqual(photoReads(), [[placeB.id, 'image'], [placeB.id, 'image']])
  timeline.onHide()
  const before = app.calls.length
  const returned = app.map()
  returned.onLoad()
  await returned.onShow()
  const reads = app.calls.slice(before).map(([action]) => action)
  t.diagnostic(`点气泡后切页=${direct}；从标记到切页=${direct ? 2 : 3} 次点击；照片读取=${JSON.stringify(photoReads())}；返页读取=${JSON.stringify(reads)}；滚动=${JSON.stringify(app.scrolls)}`)
  assert.equal(returned.data.selectedPlaceId, placeB.id)
  assert.equal(returned.data.mapOverview, false)
  assert.deepEqual(structuredClone(app.scrolls), [{ scrollTop: 276, duration: 0 }])
  assert.deepEqual(reads, ['listMapPlaces'])
  assert.equal(direct, 1, '聚焦站气泡可直达照片，无需再找地图下方按钮')
  assert.match(hint, /点标记选站，再点气泡看照片/)
})

test('第199轮足迹照片：地图统计连续失败时，从原站再次看照片仍能回到上次选择', async t => {
  const sample = mountPhotoFootprint()
  const { app, templates, photoReads } = sample
  const page = app.map()
  const timeline = app.moments()
  page.onLoad()
  await page.onShow()
  mapNativeTaps(page, templates)('markertap', placeB)
  const openPhotos = async (source, scrollTop) => {
    source.onPageScroll({ scrollTop })
    const actions = mapActions(source, templates)
    actions.click(actions.menu('place-photos'))
    source.onUnload()
    app.finishTab()
    await timeline.onShow()
    assert.equal(timeline.data.locationKey, placeB.id)
    assert.equal(timeline.data.mediaFilter, 'image')
    timeline.onHide()
  }
  await openPhotos(page, 276)
  sample.failMap(true)
  const before = app.calls.length
  const returnToMap = async () => {
    const returned = app.map()
    returned.onLoad()
    await returned.onShow()
    assert.ok(mapActions(returned, templates).button('refresh'), '弱网返页仍提供刷新')
    return returned
  }
  const first = await returnToMap()
  assert.equal(first.data.selectedPlaceId, placeB.id)
  assert.equal(first.data.mapOverview, false)
  assert.equal(first.data.restoringPlace, true)
  await openPhotos(first, 304)
  const second = await returnToMap()
  const calls = app.calls.slice(before).map(([action]) => action)
  const selected = [first.data.selectedPlaceId, second.data.selectedPlaceId]
  t.diagnostic(`两次弱网返页选站=${JSON.stringify(selected)}；滚动=${JSON.stringify(app.scrolls)}；返页和续看读取=${JSON.stringify(calls)}；照片读取=${JSON.stringify(photoReads())}`)
  assert.deepEqual(calls, ['listMapPlaces', 'listMoments', 'listMapPlaces'])
  assert.deepEqual(photoReads(), [[placeB.id, 'image'], [placeB.id, 'image']])
  assert.deepEqual(selected, [placeB.id, placeB.id])
  assert.deepEqual(structuredClone(app.scrolls), [{ scrollTop: 276, duration: 0 }, { scrollTop: 304, duration: 0 }])
  assert.equal(second.data.mapOverview, false)
  assert.equal(second.data.restoringPlace, true, '只保留现场，不把缓存标为已确认')
  assert.ok(mapActions(second, templates).menu('place-photos'))

  sample.failMap(false)
  const recovery = mapActions(second, templates)
  await recovery.click(recovery.button('refresh'))
  assert.deepEqual(app.calls.slice(before).map(([action]) => action), [...calls, 'listMapPlaces'])
  assert.equal(second.data.restoringPlace, false)
  assert.equal(second.data.selectedPlaceId, placeB.id)
  assert.equal(second.data.mapOverview, false)
  assert.equal(second.data.loadError, '')
})

test('第229轮足迹：本站操作成组，收起重访后可直接打开最近回忆', async () => {
  const { app, templates, a, b } = mountPlaceRoundTrip()
  const page = app.map()
  await page.onShow()
  const actions = mapActions(page, templates)
  mapNativeTaps(page, templates)('markertap', a)
  actions.pick(b)

  const render = () => templates.renderPage(page.data)
  const drawer = () => templates.byClass(render(), 'station-menu')
  const assertGroup = open => {
    assert.equal(drawer(), undefined)
    actions.openMenu()
    const tree = render()
    const sheet = templates.nodes(tree).find(node => node.attr?.bindclose === 'onCloseStationMenu')
    assert.equal(sheet.attr.title, b.name)
    assert.deepEqual(Array.from(templates.nodes(drawer()).filter(node => node.tag === 'wx-button'), node => node.attr.bindtap || node.attr.catchtap),
      ['onOpenStationReel', 'onTapCompose', 'onOpenPlacePhotos', 'onSearchStationText', 'onToggleRevisit', 'onBackToFootprintMap', 'onCopyPlaceAddress', 'onOpenPlaceLocation'])
    assert.equal(String(templates.byClass(drawer(), 'revisit-toggle').attr.ariaExpanded), String(open))
    assert.equal(Boolean(templates.byClass(tree, 'story-card__media')), !open)
    assert.equal(Boolean(actions.find('revisit')), open)
    dispatchMapNode(page, sheet, sheet.attr.bindclose)
    assert.equal(drawer(), undefined)
  }
  assertGroup(false)
  assert.equal(actions.find('place-search__input'), undefined)
  const input = actions.searchInput()
  dispatchMapNode(page, input, input.attr.bindinput, { value: b.chipAddress || b.address })
  actions.click(actions.find('places-section__search'))
  assert.equal(actions.find('place-search__input'), undefined)
  assert.equal(actions.searchInput().attr.value, b.chipAddress || b.address)
  actions.click(actions.find('place-search__clear'))
  assert.equal(templates.text(actions.menu('place-story-search')), '查找本站全文')
  await actions.choose('revisit-toggle')
  assertGroup(true)
  assert.equal(actions.find('revisit__all').attr.catchtap, 'onOpenPlace')
  assert.deepEqual(app.calls.filter(([action]) => action === 'listMapPlaceVisits').map(([, payload]) => payload.placeId), [b.id])
  actions.choose('revisit-toggle')
  assertGroup(false)
  actions.click(actions.find('story-card'))
  assertStoryRoute(app.navigation.at(-1), b.latestMomentId)
})

test('第232轮足迹：按地址找回同名站，选中后查看本站到访', async t => {
  const east = { ...placeA, name: '合成湿地', address: '滨江区东门', latestMomentId: 'east-memory', latestMomentCoverFileID: '' }
  const west = { ...placeB, name: east.name, address: '滨江区西门', latestMomentId: 'west-memory', latestMomentCoverFileID: '' }
  const other = Array.from({ length: 10 }, (_, index) => ({
    ...placeA, id: `32.${index}000,120.0000`, latitude: 32 + index / 10,
    name: `合成公园 ${index + 1}`, latestMomentId: `park-${index}`,
  }))
  const visit = { id: west.latestMomentId, momentDate: '2024-12-01', content: '从西门看芦苇' }
  const app = mount(async (action, payload) => {
    if (action === 'listMapPlaces') return { ...places(east, ...other, west), mapProtocol: 2, timelineVersion: 1 }
    if (action === 'listMapPlaceVisits') {
      assert.equal(payload.placeId, west.id)
      return { first: visit, recent: [visit], total: 1, timelineVersion: 1 }
    }
    throw new Error(`Unexpected local API action: ${action}`)
  })
  const page = app.map()
  const templates = compileMapTemplates()
  const actions = mapActions(page, templates)
  const nodes = () => templates.nodes(templates.renderPage(page.data))
  const results = () => nodes().filter(node => node.attr?.bindtap === 'onPickPlaceSearchResult')
  await page.onShow()
  const chips = nodes().filter(node => node.attr?.bindtap === 'onTapPlace')
  const input = actions.searchInput()
  t.diagnostic(`地图下方找站入口=${Number(Boolean(input))}；原横滑目标序位=${chips.findIndex(node => node.attr['data-id'] === west.id) + 1}/${chips.length}`)
  assert.ok(input?.attr.bindinput, '地图下方有可直接输入的找站入口')
  const search = value => page[input.attr.bindinput]({ detail: { value } })

  search('合成湿地')
  assert.deepEqual(results().map(node => node.attr['data-id']), [east.id, west.id])
  assert.match(templates.text(results()[0]), /滨江区东门/)
  assert.match(templates.text(results()[1]), /滨江区西门/)
  search('不存在的站')
  assert.match(templates.text(actions.find('place-search__status')), /没找到/)
  search('  西门  ')
  const [result] = results()
  t.diagnostic(`地址命中=${results().length}/${chips.length}；搜索期间读取=${app.calls.length - 1}`)
  assert.deepEqual(results().map(node => node.attr['data-id']), [west.id])
  assert.deepEqual(app.calls.map(([action]) => action), ['listMapPlaces'])
  assert.equal(page.data.selectedPlaceId, east.id, '输入时保留已选站')
  actions.click(result)
  assert.equal(page.data.selectedPlaceId, west.id)
  assert.equal(page.data.mapOverview, false)
  assert.deepEqual(results().map(node => node.attr['data-id']), [west.id])
  assert.ok(actions.button('onBackToPlaceSearch'), '单站命中后仍可返回找站区继续查找')
  assert.deepEqual(structuredClone(app.scrolls), [{ selector: '#footprint-place-story', duration: 0 }])
  assert.match(templates.text(actions.find('story-card')), /滨江区西门/)
  await actions.click(actions.find('revisit-toggle'))
  assert.match(actions.panelText(), /从西门看芦苇/)
})

function round398SearchFixture(options = {}) {
  const east = { ...placeA, name: '合成湿地', address: '滨江区东门' }
  const west = { ...placeB, name: east.name, address: '滨江区西门' }
  const cloud = loadCloud([
    post(east, 'round398-east', '2024-12-03'),
    post(west, 'round398-west-old', '2024-12-01'),
    post(west, 'round398-west', '2024-12-02'),
    post(west, 'round398-other-month', '2024-11-30'),
  ].map(row => ({ ...row, location: { ...row.location, address: row._id === 'round398-east' ? east.address : west.address } })))
  const app = mount(cloud.call, tempURLs, { useReadDedup: true, ...options })
  const page = app.map()
  const templates = compileMapTemplates()
  const ui = mapActions(page, templates)
  const result = (handler, place = west) => templates.nodes(templates.renderPage(page.data)).find(node =>
    node.attr?.bindtap === handler && node.attr['data-id'] === place.id)
  const search = value => page[ui.searchInput().attr.bindinput]({ detail: { value } })
  return { east, west, app, page, ui, result, search }
}

test('第458轮足迹：输入最近到访日期找到同名站，打开原文后继续按地址查找', async t => {
  const { east, west, app, page, ui, result, search } = round398SearchFixture()
  page.onLoad({ month: '2024-12' })
  await page.onShow()
  const ids = () => Array.from(page.data.placeSearchResults, row => row.id)
  search(east.name)
  const nameMatches = ids().length
  const dateQuery = `${east.name} 2024.12.2`
  search(dateQuery)
  t.diagnostic(`仅搜同名 ${nameMatches} 站；加最近到访日期命中 ${ids().length} 站`)
  assert.equal(nameMatches, 2)
  assert.deepEqual(ids(), [west.id])
  for (const query of ['2024-12-02', '2024/12/2 滨江区', '2024年12月2日 合成湿地']) {
    search(query)
    assert.deepEqual(ids(), [west.id], query)
  }
  for (const query of ['2024.12.1', '2024-11-30', '2024-12-32', '东门 2024.12.2']) {
    search(query)
    assert.deepEqual(ids(), [], query)
  }
  search(dateQuery)
  ui.click(result('onOpenPlaceSearchStory', west))
  assert.equal(app.navigation.length, 1)
  assertMapDetailRoute(app.navigation[0], 'round398-west', west, 2024, 12)
  app.finishDetail()
  page.onHide()
  await page.onShow()
  assert.equal(page.data.placeSearchQuery, dateQuery)
  assert.deepEqual(ids(), [west.id])
  const readsBeforeContinuing = app.calls.length
  search(east.address)
  assert.deepEqual(ids(), [east.id])
  ui.click(result('onOpenPlaceSearchStory', east))
  assert.equal(app.navigation.length, 2)
  assertMapDetailRoute(app.navigation[1], 'round398-east', east, 2024, 12)
  assert.equal(app.calls.length, readsBeforeContinuing)
  t.diagnostic('西门与东门原文各 1 次点按，继续按地址查找和打开新增读取 0 次')
  page.onUnload()
})

test('第458轮足迹：按地址找到唯一同名站，选中后可一键回查找区换另一站', async t => {
  const { east, west, app, page, ui, result, search } = round398SearchFixture()
  page.onLoad({ month: '2024-12' })
  await page.onShow()
  search(west.address)
  ui.click(result('onPickPlaceSearchResult', west))
  await flush()
  assert.equal(page.data.selectedPlaceId, west.id)
  assert.equal(app.scrolls.at(-1).selector, '#footprint-place-story')
  const back = ui.button('onBackToPlaceSearch')
  t.diagnostic(`地址只命中西门时，返回查找区入口 ${Number(Boolean(back))} 个`)
  assert.ok(back)
  const scrollsBeforeReturning = app.scrolls.length
  ui.click(back)
  assert.deepEqual(structuredClone(app.scrolls.slice(scrollsBeforeReturning)), [{ selector: '#footprint-place-search', duration: 0 }])
  assert.equal(page.data.placeSearchQuery, west.address)
  const readsBeforeContinuing = app.calls.length
  search(east.address)
  assert.equal(result('onPickPlaceSearchResult', west), undefined)
  ui.click(result('onPickPlaceSearchResult', east))
  assert.equal(page.data.selectedPlaceId, east.id)
  assert.equal(app.calls.length, readsBeforeContinuing)
  page.onUnload()
})

test('收起的地点搜索在下拉刷新和详情返页后保留，展开时恢复结果', async t => {
  const { west, app, page, ui, result, search } = round398SearchFixture()
  t.after(() => page.onUnload())
  page.onLoad({ month: '2024-12' })
  await page.onShow()
  search(west.address)
  ui.click(result('onPickPlaceSearchResult', west))
  ui.click(ui.button('onTogglePlaceSearch'))
  const assertCollapsed = () => {
    assert.equal(ui.find('place-search__input'), undefined)
    assert.equal(page.data.placeSearchQuery, west.address)
    assert.equal(page.data.placeSearchCollapsedRevision, page.data.placeSearchRevision)
    assert.equal(page.data.placeSearchResults.length, 0)
  }
  assertCollapsed()
  await page.onPullDownRefresh()
  assertCollapsed()
  ui.click(ui.find('story-card'))
  assertMapDetailRoute(app.navigation.at(-1), 'round398-west', west, 2024, 12)
  app.finishDetail()
  page.onHide()
  await page.onShow()
  assertCollapsed()
  ui.click(ui.button('onBackToPlaceSearch'))
  assert.ok(result('onPickPlaceSearchResult', west))
  ui.click(ui.button('onTogglePlaceSearch'))
  assertCollapsed()
  ui.click(ui.button('onTogglePlaceSearch'))
  assert.ok(result('onPickPlaceSearchResult', west))

  ui.click(ui.button('onTogglePlaceSearch'))
  ui.click(ui.find('place-photos'))
  app.finishTab()
  page.onUnload()
  const timeline = app.moments()
  await timeline.onShow()
  timeline.onHide()
  const returned = app.map()
  t.after(() => returned.onUnload())
  returned.onLoad({ month: '2024-12' })
  await returned.onShow()
  const returnedUI = mapActions(returned, compileMapTemplates())
  assert.equal(returned.data.selectedPlaceId, west.id)
  assert.equal(returnedUI.find('place-search__input'), undefined)
  assert.equal(returned.data.placeSearchQuery, west.address)
  assert.equal(returned.data.placeSearchCollapsedRevision, returned.data.placeSearchRevision)
  assert.equal(returned.data.placeSearchResults.length, 0)
})

test('第398轮足迹：同名搜索结果直达当月本站最近原文，失败重试并返回原站', async t => {
  const { west, app, page, ui, result, search } = round398SearchFixture()
  page.onLoad({ month: '2024-12' })
  await page.onShow()
  search('合成湿地')
  const quick = result('onOpenPlaceSearchStory')
  let taps = 1
  if (quick) {
    assert.match(quick.attr.ariaLabel, /合成湿地.*滨江区西门.*最近原文/)
    ui.click(quick)
    ui.click(quick)
  } else {
    ui.click(result('onPickPlaceSearchResult'))
    ui.click(ui.button('onOpenMapStory'))
    taps++
  }
  assert.equal(app.navigation.length, 1)
  const old = app.navigationRequests.at(-1)
  assertMapDetailRoute(app.navigation.at(-1), 'round398-west', west, 2024, 12)
  old.complete(mapStackFull)
  assert.equal(app.toasts.length, 1)
  const retry = () => ui.click(result('onOpenPlaceSearchStory') || ui.button('onOpenMapStory'))
  retry()
  old.fail(mapStackFull)
  retry()
  assert.equal(app.navigation.length, 2, '旧失败和连点不能解除新导航锁')
  assertMapDetailRoute(app.navigation.at(-1), 'round398-west', west, 2024, 12)
  app.finishDetail()
  page.onHide()
  await page.onShow()
  assert.equal(page.data.monthKey, '2024-12')
  assert.equal(page.data.placeSearchQuery, '合成湿地')
  assert.equal(page.data.selectedPlaceId, west.id)
  assert.ok(result('onPickPlaceSearchResult').attr.ariaChecked)
  t.diagnostic(`同名站到当月最近原文 ${taps} 次点按，失败重试成功，返回同月同词同站`)
  assert.equal(taps, 1)
})

test('第398轮独立足迹：搜索 A→B→A 拒绝第一轮旧搜索卡，当前卡可选站', async t => {
  const { east, west, app, page, ui, result, search } = round398SearchFixture()
  page.onLoad()
  await page.onShow()
  ui.pick(east)
  search('合成湿地')
  const old = result('onPickPlaceSearchResult')
  const oldPhotos = result('onOpenPlaceSearchPhotos')
  search('东门')
  search('合成湿地')
  ui.click(old)
  await flush()
  t.diagnostic(`过期找站卡定位 ${app.scrolls.length} 次，选中站 ${page.data.selectedPlaceId}`)
  assert.equal(app.scrolls.length, 0)
  assert.equal(page.data.selectedPlaceId, east.id)
  ui.click(oldPhotos)
  assert.equal(app.tabRequests.length, 0)
  ui.click(result('onPickPlaceSearchResult'))
  await flush()
  assert.equal(page.data.selectedPlaceId, west.id)
  assert.equal(app.scrolls.length, 1)
})

test('第399轮足迹：从地图选中同名站后直接打开微信地图并原站返回', async t => {
  const locations = []
  const { east, west, app, page, ui } = round398SearchFixture({ openLocation: request => locations.push(request) })
  page.onLoad({ month: '2024-12' })
  await page.onShow()
  ui.pick(east)
  const oldEast = ui.menu('station-menu__location')
  ui.pick(west)
  const direct = ui.menu('station-menu__location')
  const before = app.calls.length
  let taps = 1
  if (direct) {
    assert.match(direct.attr.ariaLabel, /合成湿地.*滨江区西门/)
    ui.click(oldEast)
    assert.equal(locations.length, 0)
  } else {
    await ui.click(ui.menu('revisit-toggle'))
    taps++
  }
  const locationButton = () => ui.menu('station-menu__location') || ui.button('onOpenPlaceLocation')
  ui.click(locationButton())
  ui.click(locationButton())
  assert.equal(locations.length, 1)
  const { latitude, longitude, name, address } = locations[0]
  assert.deepEqual({ latitude, longitude, name, address }, {
    latitude: west.latitude, longitude: west.longitude, name: west.name, address: west.address,
  })
  locations[0].fail({ errMsg: 'openLocation:fail' })
  assert.deepEqual(app.toasts, ['未能打开微信地图，请重试'])
  ui.click(locationButton())
  locations[0].fail({ errMsg: 'openLocation:fail' })
  ui.click(locationButton())
  assert.equal(locations.length, 2)
  locations[1].success({ errMsg: 'openLocation:ok' })
  page.onHide()
  await page.onShow()
  assert.equal(page.data.monthKey, '2024-12')
  assert.equal(page.data.selectedPlaceId, west.id)
  assert.equal(page.data.mapOverview, false)
  const visitReads = app.calls.slice(before).filter(([action]) => action === 'listMapPlaceVisits').length
  t.diagnostic(`选择同名西门后 ${taps} 次点按打开原坐标，到访读取 ${visitReads} 次，失败后可重试并返回同月同站`)
  assert.equal(taps, 1)
  assert.equal(visitReads, 0)
  assert.equal(page.data.revisitOpen, false)
})

for (const revisit of [false, true]) {
  for (const outcome of ['失败', '成功', '空']) {
    const entry = revisit ? '重访卡' : '地图卡直开'
    const round = outcome === '空' ? 441 : 407
    test(`第${round}轮独立足迹：${entry}只收到${outcome}完成回调时可在原站再开`, async t => {
      const locations = []
      const { east, west, app, page, ui } = round398SearchFixture({ openLocation: request => locations.push(request) })
      const failure = { errMsg: 'openLocation:fail cancel' }
      const success = { errMsg: 'openLocation:ok' }
      page.onLoad({ month: '2024-12' })
      await page.onShow()
      ui.pick(east)
      ui.pick(west)
      if (revisit) await ui.click(ui.menu('revisit-toggle'))
      const button = revisit ? ui.button('onOpenPlaceLocation') : ui.menu('station-menu__location')
      assert.equal(button?.attr.bindtap, 'onOpenPlaceLocation')
      assert.match(button.attr.ariaLabel, /合成湿地.*滨江区西门/)
      assert.equal(page.data.revisitOpen, revisit)
      const before = app.calls.length
      const open = () => ui.click(button)
      const savedLocation = ({ latitude, longitude, name, address, scale }) => ({ latitude, longitude, name, address, scale })
      const expected = savedLocation({ ...west, scale: 16 })
      const toasts = outcome === '成功' ? [] : ['未能打开微信地图，请重试']

      open()
      open()
      assert.equal(locations.length, 1, '首轮连点只发起一次')
      const first = locations[0]
      assert.deepEqual(savedLocation(first), expected)
      first.complete?.(outcome === '成功' ? success : outcome === '失败' ? failure : undefined)
      const afterComplete = [...app.toasts]
      open()
      const afterRetry = locations.length
      t.diagnostic(`仅完成回调后提示 ${afterComplete.length} 次，点击重试后微信地图请求累计 ${afterRetry} 次，新增云读取 ${app.calls.length - before} 次`)
      assert.deepEqual({ toasts: afterComplete, requests: afterRetry }, { toasts, requests: 2 })
      assert.deepEqual(savedLocation(locations[1]), expected)

      first.fail(failure)
      first.complete(failure)
      open()
      assert.equal(locations.length, 2, '迟到的旧失败回调不能解除新锁')
      assert.deepEqual(app.toasts, toasts)
      locations[1].success(success)
      locations[1].complete(success)
      open()
      assert.equal(locations.length, 3, '正常成功及完成回调后仍可再次打开')
      assert.deepEqual(savedLocation(locations[2]), expected)
      locations[2].success(success)
      assert.deepEqual(app.toasts, toasts)
      assert.equal(page.data.monthKey, '2024-12')
      assert.equal(page.data.selectedPlaceId, west.id)
      assert.equal(page.data.revisitOpen, revisit)
      assert.deepEqual(app.calls.slice(before), [], '打开微信地图及重试不新增云读取')
    })
  }
}

test('第399轮独立足迹：复制地址只收到失败完成仍提示且可再次复制', async t => {
  const requests = []
  const { west, app, page, ui } = round398SearchFixture({ setClipboardData: request => requests.push(request) })
  await page.onShow()
  ui.pick(west)
  const copy = () => ui.click(ui.find('place-copy-address'))
  const error = { errMsg: 'setClipboardData:fail' }
  copy()
  assert.equal(requests[0].data, west.address)
  requests[0].complete?.(error)
  const firstToasts = app.toasts.length
  requests[0].fail(error)
  copy()
  assert.equal(requests[1].data, west.address)
  requests[0].complete?.(error)
  requests[1].success({ errMsg: 'setClipboardData:ok' })
  requests[1].complete?.({ errMsg: 'setClipboardData:ok' })
  t.diagnostic(`只有失败完成回调时提示 ${firstToasts} 次，失败双回执后总提示 ${app.toasts.length} 次`)
  assert.equal(firstToasts, 1)
  assert.deepEqual(app.toasts, ['未能复制地址，请重试'])
})

test('第412轮独立足迹：删除关键词后只剩空格，回到空搜索而不报无结果', async t => {
  const { west, app, page, ui } = round398SearchFixture()
  await page.onShow()
  ui.pick(west)
  const readCount = app.calls.length
  const search = value => page[ui.searchInput().attr.bindinput]({ detail: { value } })
  search('找不到的合成地点')
  assert.ok(ui.find('place-search__status'), '真实关键词无匹配时应有反馈')
  const errors = []
  for (const blank of ['  ', '\u3000']) {
    search(blank)
    errors.push(Boolean(ui.find('place-search__status')))
  }
  search(`  ${west.name}  `)
  assert.ok(page.data.placeSearchResults.some(result => result.id === west.id))
  ui.click(ui.button('onClearPlaceSearch'))
  assert.equal(ui.find('place-search__status'), undefined)
  assert.equal(page.data.selectedPlaceId, west.id)
  assert.equal(app.calls.length, readCount)
  t.diagnostic(`两种空白输入误报 ${errors.filter(Boolean).length}/2`)
  assert.deepEqual(errors, [false, false])
})

test('第352轮足迹：换词后忽略旧找站结果，当前结果仍可定位本站', async t => {
  const east = { ...placeA, name: '合成湿地', address: '滨江区东门' }
  const west = { ...placeB, name: east.name, address: '滨江区西门' }
  const cloud = loadCloud([
    post(east, 'round352-east', '2024-12-02'), post(west, 'round352-west', '2024-12-01'),
  ].map(row => ({ ...row, location: { ...row.location, address: row._id.endsWith('west') ? west.address : east.address } })))
  const app = mount(cloud.call, tempURLs, { useReadDedup: true })
  const page = app.map()
  const templates = compileMapTemplates()
  const actions = mapActions(page, templates)
  const westResult = () => templates.nodes(templates.renderPage(page.data)).find(node =>
    node.attr?.bindtap === 'onPickPlaceSearchResult' && node.attr['data-id'] === west.id)
  const search = value => page[actions.searchInput().attr.bindinput]({ detail: { value } })
  await page.onShow()
  actions.pick(east)
  search('合成湿地')
  const oldResult = westResult()
  assert.ok(oldResult)
  search('西门')
  const before = app.calls.length
  actions.click(oldResult)
  await flush()
  t.diagnostic(`旧结果触发定位 ${app.scrolls.length} 次，当前站 ${page.data.selectedPlaceId}`)
  assert.equal(app.scrolls.length, 0, '旧查询的点击不应把当前搜索滚走')
  assert.equal(page.data.selectedPlaceId, east.id)
  actions.click(westResult())
  await flush()
  assert.equal(page.data.selectedPlaceId, west.id)
  assert.deepEqual(structuredClone(app.scrolls), [{ selector: '#footprint-place-story', duration: 0 }])
  assert.equal(app.calls.length, before)
})

test('第289轮足迹：在找站结果中直接打开对应地点照片', async t => {
  const east = { ...placeA, name: '合成湿地', address: '滨江区东门' }
  const west = { ...placeB, name: east.name, address: '滨江区西门' }
  const cloud = loadCloud([
    post(east, 'east-picture', '2024-12-02', { images: [file('east-picture')] }),
    post(west, 'west-picture', '2024-12-01', { images: [file('west-picture')] }),
    post(west, 'west-text', '2024-12-02'),
  ].map(row => ({ ...row, location: {
    ...row.location, address: row._id.startsWith('west-') ? west.address : east.address,
  } })), [], { sign: ({ fileList }) => tempURLs(fileList) })
  const app = mount(cloud.call, tempURLs, { useReadDedup: true })
  const page = app.map()
  const templates = compileMapTemplates()
  const actions = mapActions(page, templates)
  const find = (handler, id) => templates.nodes(templates.renderPage(page.data)).find(node =>
    node.attr?.bindtap === handler && node.attr['data-id'] === id)
  const search = value => page[actions.searchInput().attr.bindinput]({ detail: { value } })
  page.onLoad()
  await page.onShow()
  search('合成湿地')
  const quick = find('onOpenPlaceSearchPhotos', west.id)
  let taps = 1
  if (quick) {
    assert.match(quick.attr.ariaLabel, /合成湿地.*滨江区西门.*照片/)
    search('西门')
    actions.click(quick)
    assert.equal(app.tabRequests.length, 0, '上一次查询的入口不能触发导航')
    actions.click(find('onOpenPlaceSearchPhotos', west.id))
  } else {
    actions.click(find('onPickPlaceSearchResult', west.id))
    actions.click(actions.find('place-photos'))
    taps++
  }
  const timeline = app.moments()
  app.finishTab()
  page.onHide()
  await timeline.onShow()
  const timelineReads = app.calls.filter(([action]) => action === 'listMoments').map(([, payload]) =>
    [payload.locationKey, payload.mediaFilter])
  const entries = templates.nodes(templates.renderMoments(timeline.data)).filter(node => node.attr?.bindtap === 'onTapAlbumPhoto')
  t.diagnostic(`同名站打开照片 ${taps} 次点击，筛选读取 ${timelineReads.length} 次`)
  assert.deepEqual(timelineReads, [[west.id, 'image']])
  assert.deepEqual(entries.map(node => node.attr['data-id']), ['west-picture'])
  assert.equal(taps, 1)
  timeline.onHide()
  await page.onShow()
  assert.equal(page.data.selectedPlaceId, west.id)
  assert.equal(page.data.placeSearchQuery, '西门')
  page.onUnload()
})

test('第292轮独立足迹：合输站名与地址直接找到同名目标站', async t => {
  const east = { ...placeA, name: '合成湿地', address: '滨江区东门', latestMomentId: 'east-memory',
    latestMomentDate: '2024-12-01', latestMomentContent: '下次去西门', latestMomentCoverFileID: '' }
  const west = { ...placeB, name: east.name, address: '滨江区西门', latestMomentId: 'west-memory',
    latestMomentDate: '2024-12-02', latestMomentContent: '从西门看芦苇', latestMomentCoverFileID: '' }
  const app = mount(async action => {
    assert.equal(action, 'listMapPlaces')
    return { ...places(east, west), mapProtocol: 2, timelineVersion: 1 }
  })
  const page = app.map()
  const templates = compileMapTemplates()
  const actions = mapActions(page, templates)
  const search = value => {
    page[actions.searchInput().attr.bindinput]({ detail: { value } })
    return templates.nodes(templates.renderPage(page.data))
      .filter(node => node.attr?.bindtap === 'onPickPlaceSearchResult')
  }
  const ids = rows => rows.map(row => row.attr['data-id'])
  await page.onShow()
  assert.deepEqual(ids(search('合成湿地')), [east.id, west.id])
  const combined = search('合成湿地 西门')
  t.diagnostic(`同名搜索 2 站；组合搜索 ${combined.length} 站；搜索新增读取 ${app.calls.length - 1} 次`)
  assert.deepEqual(ids(combined), [west.id])
  assert.deepEqual(ids(search(' 西门　合成湿地 ')), [west.id])
  assert.deepEqual(ids(search('合成湿地 西门 北门')), [])
  actions.click(search('合成湿地 西门')[0])
  assert.equal(page.data.selectedPlaceId, west.id)
  assert.match(templates.text(actions.find('story-card')), /从西门看芦苇/)
  assert.deepEqual(app.calls.map(([action]) => action), ['listMapPlaces'])
  page.onUnload()
})

test('第252轮足迹：按完整站名找回忆，地点名称先于地址命中', async t => {
  const station = (index, name, address) => ({
    ...placeA, id: `31.${index}000,121.5000`, latitude: 31 + index / 10, longitude: 121.5,
    name, address, latestMomentId: `visit-${index}`, latestMomentDate: `2024-12-0${7 - index}`,
    latestMomentCoverFileID: '',
  })
  const rows = [
    station(1, '木栈道', '白鹭湾北路'),
    station(2, '观鸟长廊', '白鹭湾北路'),
    station(3, '白鹭湾步道', '滨江东路'),
    station(4, '芦苇码头', '白鹭湾南路'),
    station(5, '白鹭湾', '滨江西路'),
    station(6, '白鹭湾', '湖滨南路'),
  ]
  const [boardwalk, gallery, trail, pier, target, namesake] = rows
  const app = mount(async action => {
    assert.equal(action, 'listMapPlaces')
    return { ...places(...rows), mapProtocol: 2, timelineVersion: 1 }
  })
  const page = app.map()
  const templates = compileMapTemplates()
  const actions = mapActions(page, templates)
  const results = () => templates.nodes(templates.renderPage(page.data))
    .filter(node => node.attr?.bindtap === 'onPickPlaceSearchResult')
  const resultIds = () => results().map(node => node.attr['data-id'])
  const search = value => page[actions.searchInput().attr.bindinput]({ detail: { value } })

  await page.onShow()
  search('  白鹭湾  ')
  const rankedIds = resultIds()
  const targetIndex = rankedIds.indexOf(target.id)
  t.diagnostic(`完整站名「白鹭湾」：目标第 ${targetIndex + 1}/${rankedIds.length} 项，目标前需辨认 ${targetIndex} 项；搜索额外读取 ${app.calls.length - 1} 次`)
  assert.deepEqual(rankedIds, [target, namesake, trail, boardwalk, gallery, pier].map(place => place.id))
  actions.click(results()[0])
  assert.equal(page.data.selectedPlaceId, target.id)
  actions.click(actions.find('story-card'))
  assertStoryRoute(app.navigation.at(-1), target.latestMomentId)

  search('北路')
  assert.deepEqual(resultIds(), [boardwalk.id, gallery.id], '只记得地址时仍可找站，同级保留原顺序')
  assert.deepEqual(app.calls.map(([action]) => action), ['listMapPlaces'])
})

test('第254轮足迹：同名同日站点可按最近故事内容辨认', async t => {
  const station = (place, address, id, content) => ({
    ...place, name: '合成湿地', address, latestMomentId: id, latestMomentDate: '2024-12-01',
    latestMomentContent: content, latestMomentCoverFileID: '',
  })
  const east = station(placeA, '合成东门', 'sunrise-memory', '前往湿地\n从东门看日出。'.repeat(12))
  const west = station(placeB, '合成西门', 'bird-memory', '前往湿地\n从西门看白鹭')
  const app = mount(async action => {
    assert.equal(action, 'listMapPlaces')
    return { ...places(east, west), mapProtocol: 2, timelineVersion: 1 }
  })
  const page = app.map()
  const templates = compileMapTemplates()
  const actions = mapActions(page, templates)
  await page.onShow()
  const input = actions.searchInput()
  page[input.attr.bindinput]({ detail: { value: east.name } })
  const results = templates.nodes(templates.renderPage(page.data)).filter(node => node.attr?.bindtap === 'onPickPlaceSearchResult')
  assert.equal(results.length, 2)
  assert.ok(results.every(node => templates.text(node).includes('2024.12.1')))
  const target = results.find(node => templates.text(node).includes('看白鹭'))
  t.diagnostic(`同名同日 2 条结果，可以凭回忆内容直接认出目标=${Number(Boolean(target))}`)
  assert.ok(target)
  const excerpts = results.map(node => templates.text(templates.nodes(node).find(child => child.attr?.class === 'place-search__excerpt')))
  assert.ok(excerpts[0].endsWith('…'))
  assert.ok(excerpts[0].length <= 49)
  assert.equal(excerpts[1], '前往湿地 从西门看白鹭')
  actions.click(target)
  actions.click(actions.find('story-card'))
  assertStoryRoute(app.navigation.at(-1), west.latestMomentId)
  assert.deepEqual(app.calls.map(([action]) => action), ['listMapPlaces'])
})

test('第258轮足迹：只记得最近故事也能找站并核对命中正文', async t => {
  const remembered = '白鹭 A+B'
  const front = '沿着堤岸往前多走了一会。'.repeat(7)
  const target = { ...placeB, name: '合成湿地', latestMomentId: 'bird-memory', latestMomentDate: '2024-12-01',
    latestMomentContent: `${front}\n${remembered} 一起飞过水面`, latestMomentCoverFileID: '' }
  const named = { ...placeA, name: remembered, latestMomentId: 'station-name-memory', latestMomentDate: '2024-12-01',
    latestMomentContent: '出发', latestMomentCoverFileID: '' }
  const app = mount(async action => {
    assert.equal(action, 'listMapPlaces')
    return { ...places(named, target), mapProtocol: 2, timelineVersion: 1 }
  })
  const page = app.map()
  const templates = compileMapTemplates()
  const actions = mapActions(page, templates)
  await page.onShow()
  const input = actions.searchInput()
  const search = value => {
    page[input.attr.bindinput]({ detail: { value } })
    return templates.nodes(templates.renderPage(page.data)).filter(node => node.attr?.bindtap === 'onPickPlaceSearchResult')
  }
  const matches = search('a+b 一起')
  t.diagnostic(`只知道长故事后段文字，能找到准确站点 ${Number(matches.some(node => node.attr['data-id'] === target.id))}/1`)
  assert.deepEqual(matches.map(node => node.attr['data-id']), [target.id])
  assert.match(templates.text(matches[0]), /A\+B 一起/)
  assert.doesNotMatch(templates.text(matches[0]), /沿着堤岸往前多走了一会/)
  const ranked = search(remembered)
  assert.deepEqual(ranked.map(node => node.attr['data-id']), [named.id, target.id])
  actions.click(ranked[1])
  actions.click(actions.find('story-card'))
  assertStoryRoute(app.navigation.at(-1), target.latestMomentId)
  assert.deepEqual(app.calls.map(([action]) => action), ['listMapPlaces'])
})

test('第278轮足迹：找站结果只在纯故事命中的正文行显示前缀', async t => {
  const query = '白鹭 A+B'
  const named = { ...placeA, name: query, address: '东门', latestMomentId: 'station-name-memory',
    latestMomentDate: '2024-12-01', latestMomentContent: `出发去看${query}`, latestMomentCoverFileID: '' }
  const target = { ...placeB, name: '合成湿地', address: '西门', latestMomentId: 'bird-memory',
    latestMomentDate: '2024-12-01', latestMomentContent: `${'沿着堤岸往前多走了一会。'.repeat(7)}\n${query} 一起飞过水面`,
    latestMomentCoverFileID: '' }
  const addressed = { ...placeA, id: '31.0000,121.0000', latitude: 31, longitude: 121, name: '合成栈道',
    address: 'A+B 路', latestMomentId: 'address-memory', latestMomentDate: '2024-12-01',
    latestMomentContent: '在 A+B 路散步', latestMomentCoverFileID: '' }
  const app = mount(async action => {
    assert.equal(action, 'listMapPlaces')
    return { ...places(target, addressed, named), mapProtocol: 2, timelineVersion: 1 }
  })
  const page = app.map()
  const templates = compileMapTemplates()
  const actions = mapActions(page, templates)
  const rows = () => templates.nodes(templates.renderPage(page.data))
    .filter(node => node.attr?.bindtap === 'onPickPlaceSearchResult')
  const ids = results => results.map(row => row.attr['data-id'])
  const search = value => page[actions.searchInput().attr.bindinput]({ detail: { value } })
  const excerpt = row => templates.text(templates.byClass(row, 'place-search__excerpt'))
  const prefix = '故事匹配 · '

  await page.onShow()
  const initialReads = app.calls.length
  search(query)
  const results = rows()
  assert.deepEqual(ids(results), [named.id, target.id])
  assert.deepEqual(results.map(row => templates.text(templates.byClass(row, 'place-search__name'))), [query, target.name])
  assert.deepEqual(results.map(row => templates.text(templates.byClass(row, 'place-search__address'))), [named.address, target.address])
  const excerpts = results.map(excerpt)
  const prefixCount = results.flatMap(row => templates.text(row).match(/故事匹配 ·/g) ?? []).length
  t.diagnostic(`编译结果正文 ${JSON.stringify(excerpts)}，可见前缀 ${prefixCount} 个`)

  actions.click(results[1])
  assert.deepEqual(structuredClone(app.scrolls.at(-1)), { selector: '#footprint-place-story', duration: 0 })
  actions.click(actions.find('story-card'))
  assertStoryRoute(app.navigation.at(-1), target.latestMomentId)
  assert.equal(new URL(app.navigation.at(-1), 'https://app.test').searchParams.get('filters'),
    JSON.stringify({ locationKey: target.id }))
  const readsBeforeReturn = app.calls.length
  assert.equal(readsBeforeReturn, initialReads, '搜索、点选与打开原文不读取')
  page.onHide()
  await page.onShow()
  const readsAfterShow = app.calls.length
  assert.deepEqual(app.calls.slice(readsBeforeReturn).map(([action]) => action), ['listMapPlaces'])
  actions.click(actions.button('onBackToPlaceSearch'))
  assert.deepEqual(structuredClone(app.scrolls.at(-1)), { selector: '#footprint-place-search', duration: 0 })
  assert.equal(actions.find('place-search__input').attr.value, query)
  const returned = rows()
  assert.deepEqual(ids(returned), [named.id, target.id])
  assert.deepEqual(returned.map(excerpt), excerpts)
  assert.deepEqual(ids(returned.filter(row => templates.byClass(row, 'place-search__current'))), [target.id])
  assert.deepEqual(ids(returned.filter(row => row.attr.ariaChecked === true)), [target.id])

  search('A+B')
  const mixed = rows()
  assert.deepEqual(ids(mixed), [named.id, addressed.id, target.id])
  assert.deepEqual(mixed.slice(0, 2).map(excerpt), [`出发去看${query}`, addressed.latestMomentContent])
  t.diagnostic(`原文路由 ${app.navigation.at(-1)}，返回后当前站 ${target.name}；搜索、点选和打开原文读 ${readsBeforeReturn - initialReads} 次，页面 onShow 读 ${readsAfterShow - readsBeforeReturn} 次，返回找站及再次搜索读 ${app.calls.length - readsAfterShow} 次，签名 ${app.signing.length} 次`)
  assert.equal(app.calls.length, readsAfterShow, '返回找站结果与再次搜索不读取')
  assert.deepEqual(app.signing, [])
  assert.equal(prefixCount, 1)
  assert.deepEqual(excerpts, [`出发去看${query}`, `${prefix}…${query} 一起飞过水面`])
  assert.equal(excerpt(mixed[2]), `${prefix}…A+B 一起飞过水面`)
})

test('第344轮独立足迹：从较早原文返回，统计失败留在旧到访面板原位重试，再切同名站', async t => {
  const east = { ...placeA, name: '合成公园', address: '东门', latestMomentId: 'east', latestMomentCoverFileID: '' }
  const west = { ...placeB, name: east.name, address: '西门', latestMomentCoverFileID: '' }
  const visit = (id, day) => ({ id, momentDate: `2024-12-${day}`, content: `合成到访 ${id}` })
  const first = visit('first', '01')
  const older = visit('older', '02')
  const removed = visit('removed', '03')
  const latest = visit('latest', '04')
  const eastVisit = visit('east', '05')
  let recent = [latest, removed, older, first]
  let version = 1
  let failStats = false
  const app = mount(async (action, payload) => {
    if (action === 'listMapPlaces') {
      if (failStats) throw new Error('合成返页统计失败')
      if (payload.expectedTimelineVersion === version) return { unchanged: true, mapProtocol: 2, timelineVersion: version }
      const westSummary = { ...west, latestMomentId: latest.id, momentCount: recent.length }
      return { ...places(...(version === 1 ? [east, westSummary] : [westSummary, east])), mapProtocol: 2, timelineVersion: version }
    }
    assert.equal(action, 'listMapPlaceVisits')
    assert.equal(payload.expectedTimelineVersion, version)
    if (payload.placeId === east.id) return { first: eastVisit, recent: [eastVisit], total: 1, timelineVersion: version }
    assert.equal(payload.placeId, west.id)
    return { first, recent, total: recent.length, timelineVersion: version }
  })
  const page = app.map()
  const templates = compileMapTemplates()
  const actions = mapActions(page, templates)
  const visitRows = () => templates.nodes(actions.find('revisit')).filter(node => node.attr?.bindtap === 'onOpenVisit')
  const visitIds = () => visitRows().map(node => node.attr['data-id'])
  const readActions = index => app.calls.slice(index).map(([action]) => action)

  page.onLoad()
  await page.onShow()
  actions.pick(west)
  await actions.click(actions.find('revisit-toggle'))
  page.onPageScroll({ scrollTop: 620 })
  actions.click(visitRows().find(node => node.attr['data-id'] === older.id))
  assertMapDetailRoute(app.navigation.at(-1), older.id, west)
  app.finishDetail()
  page.onHide()
  app.navigationRequests.at(-1).events.momentDeleted(removed.id)
  recent = [latest, older, first]
  version++
  failStats = true
  const beforeReturn = app.calls.length
  const beforeScroll = app.scrolls.length
  await page.onShow()
  assert.deepEqual(readActions(beforeReturn), ['listMapPlaces'])
  assert.equal(page.data.selectedPlaceId, west.id)
  assert.deepEqual(visitIds(), [first.id, latest.id, removed.id, older.id])
  assert.ok(visitRows().find(node => node.attr['data-id'] === removed.id).attr.disabled)
  const retry = templates.nodes(actions.find('revisit')).find(node => node.attr?.bindtap === 'onRetryRevisit')
  t.diagnostic(`返页旧行=${visitIds().join(',')}，面板内可用重试=${Number(Boolean(retry && !retry.attr.disabled))}，页顶重试=${Number(Boolean(actions.button('refresh')))}`)
  assert.ok(retry && !retry.attr.disabled, '查看旧到访的当前位置应有可用重试')
  assert.match(templates.text(retry), /显示上次到访记录，更新失败.*重试/)

  failStats = false
  const beforeRetry = app.calls.length
  await Promise.all([actions.click(retry), actions.click(retry)])
  assert.deepEqual(readActions(beforeRetry), ['listMapPlaces', 'listMapPlaceVisits'])
  assert.equal(actions.button('refresh'), undefined)
  assert.equal(actions.button('onRetryRevisit'), undefined)
  assert.deepEqual(visitIds(), [first.id, latest.id, older.id])
  assert.equal(page.data.selectedPlaceId, west.id)
  assert.equal(actions.find('place-chips').attr.scrollIntoView, 'place-chip-0')
  assert.equal(app.scrolls.length, beforeScroll, '重试不发出页面纵向滚动指令')
  t.diagnostic(`重试读取=${readActions(beforeRetry).join(',')}，删除后可见行=${visitIds().join(',')}，选站锚点=${actions.find('place-chips').attr.scrollIntoView}，纵向滚动指令=${app.scrolls.length - beforeScroll}`)
  actions.click(visitRows().find(node => node.attr['data-id'] === older.id))
  assertMapDetailRoute(app.navigation.at(-1), older.id, west)
  app.finishDetail()
  page.onHide()
  await page.onShow()
  actions.pick(east)
  await actions.click(actions.find('revisit-toggle'))
  assert.deepEqual(visitIds(), [eastVisit.id])
  actions.click(visitRows()[0])
  assertMapDetailRoute(app.navigation.at(-1), eastVisit.id, east)
})

test('第370轮独立足迹：本站两种卡片复制完整地址并原站返回', async t => {
  const name = '合成湿地'
  const east = { ...placeA, name, address: `上海市浦东新区${'合成滨水步道'.repeat(10)}  东门 101 号` }
  const west = { ...placeB, name, address: '苏州市吴中区西门 2 号' }
  const north = { ...east, id: '32.0000,121.0000', latitude: 32, longitude: 121, address: '' }
  const repeated = { ...west, id: '33.0000,121.0000', latitude: 33, longitude: 121 }
  const rows = [east, west, north, repeated].map((place, index) => post(place, `copy-${index}`, `2024-12-0${4 - index}`, {
    location: { name, address: place.address, latitude: place.latitude, longitude: place.longitude },
  }))
  const { call, setTimelineVersion } = loadCloud(rows)
  setTimelineVersion(1)
  const requests = []
  const app = mount(call, tempURLs, { useReadDedup: true, setClipboardData: options => requests.push(options) })
  const page = app.map()
  const templates = compileMapTemplates()
  const actions = mapActions(page, templates)
  const { nodes, text, renderPage } = templates
  const copyButton = () => actions.find('place-copy-address')
  const card = () => actions.find('story-card')
  const addresses = () => nodes(card()).filter(node => node.attr?.class === 'story-card__address').map(text)
  const pickMarker = place => {
    const map = nodes(renderPage(page.data)).find(node => node.tag === 'wx-footprint-map')
    page[map.attr.bindselect]({ detail: { id: place.id }, currentTarget: { dataset: { monthRevision: map.attr['data-month-revision'] } } })
  }
  const assertCopy = (address, label) => {
    assert.ok(addresses().includes(address), '完整原地址必须出现在本站卡上')
    const button = actions.menu('place-copy-address')
    assert.equal(button?.tag, 'wx-button', '本站抽屉应提供复制入口')
    assert.equal(button.attr.bindtap, 'onCopyPlaceAddress')
    assert.match(button.attr.ariaLabel, label)
    const before = [app.calls.length, app.navigation.length, app.scrolls.length, requests.length]
    actions.click(button)
    assert.deepEqual([app.calls.length, app.navigation.length, app.scrolls.length, requests.length],
      [before[0], before[1], before[2], before[3] + 1])
    assert.equal(requests.at(-1).data, address)
    return button
  }

  page.onLoad()
  await page.onShow()
  pickMarker(east)
  assert.equal(page.data.selectedPlaceId, east.id)
  const storyHasCopy = Number(Boolean(copyButton()))
  assert.deepEqual(addresses(), [east.address])
  await actions.click(actions.menu('revisit-toggle'))
  assert.deepEqual(addresses(), [east.address])
  const revisitHasCopy = Number(Boolean(copyButton()))
  t.diagnostic(`普通卡复制入口=${storyHasCopy}，重访卡=${revisitHasCopy}，完整地址=${east.address.length} 字符`)
  assert.deepEqual([storyHasCopy, revisitHasCopy], [1, 1], '两个真实模板都能在本站直接复制')
  actions.click(actions.find('revisit-toggle'))
  const eastStory = assertCopy(east.address, /复制合成湿地.*东门.*地址/)
  const staleFailure = requests[0].fail
  await actions.choose('revisit-toggle')
  actions.click(eastStory)
  assert.equal(requests.length, 1, '切换到重访卡后旧普通卡按钮失效')
  const eastRevisit = assertCopy(east.address, /复制合成湿地.*东门.*地址/)
  staleFailure()
  assert.deepEqual(app.toasts, [])
  requests[1].fail()
  assert.deepEqual(app.toasts, ['未能复制地址，请重试'])
  assertCopy(east.address, /东门/)
  requests[2].success()

  actions.click(actions.button('onOpenVisit'))
  assertMapDetailRoute(app.navigation.at(-1), 'copy-0', east)
  app.finishDetail()
  page.onHide()
  const beforeReturn = app.calls.length
  await page.onShow()
  assert.deepEqual(app.calls.slice(beforeReturn).map(([action]) => action), ['listMapPlaces'])
  assert.equal(page.data.selectedPlaceId, east.id)
  assert.equal(page.data.revisitOpen, true)
  assert.equal(actions.find('place-chips').attr.scrollIntoView,
    nodes(renderPage(page.data)).find(node => node.attr?.bindtap === 'onTapPlace' && node.attr.ariaChecked).attr.id)
  assert.equal(app.scrolls.at(-1)?.selector, '#footprint-revisit')
  actions.click(eastRevisit)
  assert.equal(requests.length, 3, '返页后的旧重访卡按钮失效')
  assertCopy(east.address, /东门/)
  const beforeSwitch = app.calls.length
  actions.pick(west)
  assert.match(addresses().join(' '), /坐标 30\.0000，120\.0000/)
  const westStory = assertCopy(west.address, /复制合成湿地.*坐标 30\.0000.*地址/)
  requests[3].fail()
  assert.equal(app.toasts.length, 1, '旧站失败不覆盖当前站')
  actions.click(eastRevisit)
  assert.equal(requests.length, 5, '同名异址站拒绝旧站按钮')
  actions.pick(north)
  assert.deepEqual(addresses(), ['坐标 32.0000，121.0000'])
  assert.equal(copyButton(), undefined)
  await actions.click(actions.find('revisit-toggle'))
  assert.deepEqual(addresses(), ['坐标 32.0000，121.0000'])
  assert.equal(copyButton(), undefined)
  assert.equal(requests.length, 5)
  assert.deepEqual(app.calls.slice(beforeSwitch).map(([action]) => action), ['listMapPlaceVisits'])
  assert.equal(app.navigation.length, 1, '只有打开原文发生导航')
  actions.pick(west)
  const beforeAddressChange = copyButton()
  const changedAddress = '苏州市吴中区西门 9 号'
  rows[1].location.address = changedAddress
  setTimelineVersion(2)
  await page.refresh()
  actions.click(beforeAddressChange)
  actions.click(westStory)
  assert.equal(requests.length, 5, '同一站更新地址后拒绝旧按钮')
  const currentButton = assertCopy(changedAddress, /西门 9 号/)
  actions.click(currentButton)
  requests[5].fail()
  assert.equal(app.toasts.length, 1, '同一站再次复制后忽略上次失败')
  app.changeSpace('another-space')
  requests[6].fail()
  actions.click(currentButton)
  assert.equal(app.toasts.length, 1, '旧空间失败静默')
  assert.equal(requests.length, 7, '旧空间按钮失效')
  t.diagnostic(`剪贴板调用=${requests.length}，复制新增云读写=0，原文返页统计读取=1，到访增读=0，原站=${east.id}`)
})

test('第368轮独立足迹：地点条本地排序保留同名站、查找顺序和返页定位', async t => {
  const east = { ...placeA, name: '合成湿地', address: '东门' }
  const west = { ...placeB, name: east.name, address: '西门' }
  const unknown = { ...placeA, id: '32.0000,121.0000', latitude: 32, longitude: 121, name: east.name, address: '北门' }
  const memory = (place, id, date) => post(place, id, date, {
    location: { name: place.name, address: place.address, latitude: place.latitude, longitude: place.longitude },
  })
  const rows = [
    memory(east, 'east-latest', '2024-12-03'),
    memory(west, 'west-latest', '2024-12-02'), memory(west, 'west-first', '2024-12-01'),
    memory(unknown, 'north-a', '0000-00-00'), memory(unknown, 'north-b', '0000-00-00'),
  ]
  const { call, setTimelineVersion } = loadCloud(rows)
  setTimelineVersion(1)
  const app = mount(call, tempURLs, { useReadDedup: true })
  const templates = compileMapTemplates()
  const page = app.map()
  const render = (map = page) => templates.nodes(templates.renderPage(map.data))
  const byHandler = (handler, map) => render(map).filter(node => node.attr?.bindtap === handler)
  const chips = map => byHandler('onTapPlace', map)
  const ids = nodes => nodes.map(node => node.attr['data-id'])
  const sort = (mode, map) => byHandler('onSortPlaceChips', map).find(node => node.attr['data-sort'] === mode)
  const search = () => byHandler('onPickPlaceSearchResult')
  const actions = mapActions(page, templates)
  const mapNode = () => render().find(node => node.tag === 'wx-footprint-map')
  const statsReads = () => app.calls.filter(([action]) => action === 'listMapPlaces').length
  const recentOrder = [east.id, west.id, unknown.id]
  const countOrder = [west.id, unknown.id, east.id]

  page.onLoad()
  await page.onShow()
  assert.deepEqual(ids(chips()), recentOrder)
  assert.equal(sort('recent')?.attr.ariaChecked, true)
  assert.doesNotMatch(chips()[2].attr.ariaLabel, /最近记录/)
  page[actions.searchInput().attr.bindinput]({ detail: { value: east.name } })
  assert.deepEqual(ids(search()), recentOrder)
  actions.click(search()[0])
  const markerInput = structuredClone(mapNode().attr.places)
  const statsBeforeSort = statsReads()
  const callsBeforeSort = app.calls.length
  actions.click(sort('count'))
  assert.deepEqual(ids(chips()), countOrder)
  assert.deepEqual(ids(search()), recentOrder)
  assert.deepEqual(mapNode().attr.places, markerInput)
  assert.equal(mapNode().attr.selectedId, east.id)
  assert.equal(chips()[2].attr.ariaChecked, true)
  assert.equal(actions.find('place-chips').attr.scrollIntoView, chips()[2].attr.id)
  assert.equal(sort('count').attr.ariaChecked, true)
  assert.equal(app.calls.length - callsBeforeSort, 0)
  t.diagnostic(`最近顺序=${ids(search()).join(' → ')}，回忆最多=${ids(chips()).join(' → ')}，新增统计=${statsReads() - statsBeforeSort}`)

  actions.click(chips()[0])
  assert.match(chips()[0].attr.ariaLabel, /西门/)
  actions.click(actions.find('story-card'))
  assertMapDetailRoute(app.navigation.at(-1), 'west-latest', west)
  app.finishDetail()
  page.onHide()
  rows.push(memory(east, 'east-new-1', '2024-12-04'), memory(east, 'east-new-2', '2024-12-05'),
    memory(unknown, 'north-new', '0000-00-00'))
  setTimelineVersion(2)
  await page.onShow()
  assert.equal(statsReads() - statsBeforeSort, 1)
  const refreshedCountOrder = [east.id, unknown.id, west.id]
  assert.deepEqual(ids(chips()), refreshedCountOrder)
  assert.equal(sort('count').attr.ariaChecked, true)
  assert.equal(chips()[2].attr.ariaChecked, true)
  assert.equal(actions.find('place-chips').attr.scrollIntoView, chips()[2].attr.id)

  const timeline = app.moments()
  actions.click(actions.find('place-photos'))
  app.finishTab()
  page.onUnload()
  await timeline.onShow()
  timeline.onHide()
  const returned = app.map()
  returned.onLoad()
  await returned.onShow()
  assert.equal(sort('count', returned).attr.ariaChecked, true)
  assert.deepEqual(ids(chips(returned)), refreshedCountOrder)
  assert.equal(chips(returned)[2].attr.ariaChecked, true)
  const returnedActions = mapActions(returned, templates)
  assert.equal(returnedActions.find('place-chips').attr.scrollIntoView, chips(returned)[2].attr.id)
  const callsBeforeReset = app.calls.length
  returnedActions.click(sort('recent', returned))
  assert.equal(sort('recent', returned).attr.ariaChecked, true)
  assert.deepEqual(ids(chips(returned)), recentOrder)
  assert.equal(app.calls.length - callsBeforeReset, 0)
})

test('第378轮独立足迹：原文返页后旧排序不改变地点条', async () => {
  const { call, setTimelineVersion } = loadCloud([
    post(placeA, 'east', '2024-12-03'), post(placeB, 'west', '2024-12-02'), post(placeB, 'west-first', '2024-12-01'),
  ])
  setTimelineVersion(1)
  const app = mount(call, tempURLs, { useReadDedup: true })
  const page = app.map()
  const templates = compileMapTemplates()
  const actions = mapActions(page, templates)
  const sort = () => templates.nodes(templates.renderPage(page.data)).find(node =>
    node.attr?.bindtap === 'onSortPlaceChips' && node.attr['data-sort'] === 'count')

  page.onLoad()
  await page.onShow()
  actions.pick(placeA)
  const oldSort = sort()
  actions.click(actions.find('story-card'))
  assert.equal(app.navigation.length, 1)
  app.finishDetail()
  page.onHide()
  actions.click(oldSort)
  assert.equal(page.data.placeChipSort, 'recent')
  await page.onShow()
  const calls = app.calls.length
  actions.click(oldSort)
  assert.equal(page.data.placeChipSort, 'recent', '返页后旧排序按钮不得改变当前顺序')
  actions.click(sort())
  assert.equal(page.data.placeChipSort, 'count')
  assert.equal(page.data.selectedPlaceId, placeA.id)
  assert.equal(app.calls.length, calls)
})

test('第367轮独立足迹：连续从最近回忆和早期原文返回时独立确认本站更新', async t => {
  const east = { ...placeA, name: '合成湿地', address: '东门' }
  const west = { ...placeB, name: east.name, address: '西门' }
  const memory = (place, id, day) => post(place, id, `2024-12-${day}`, {
    locationKey: place.id,
    location: { name: place.name, address: place.address, latitude: place.latitude, longitude: place.longitude },
    content: `${place.address} ${id}`,
  })
  const rows = [memory(east, 'east-latest', '03'), memory(west, 'west-latest', '02'), memory(west, 'west-first', '01')]
  const { call, setTimelineVersion } = loadCloud(rows)
  setTimelineVersion(1)
  const statsStarted = deferred()
  const releaseStats = deferred()
  let holdStats = false
  const app = mount(async (action, payload) => {
    const held = holdStats && action === 'listMapPlaces'
    if (held) holdStats = false
    const result = await call(action, payload)
    if (held) {
      statsStarted.resolve(result)
      await releaseStats.promise
    }
    return result
  }, tempURLs, { useReadDedup: true })
  const page = app.map()
  const templates = compileMapTemplates()
  const actions = mapActions(page, templates)
  const findResult = place => templates.nodes(templates.renderPage(page.data)).find(node =>
    node.attr?.bindtap === 'onPickPlaceSearchResult' && node.attr['data-id'] === place.id)
  const visit = id => templates.nodes(actions.find('revisit')).find(node =>
    node.attr?.bindtap === 'onOpenVisit' && node.attr['data-id'] === id)
  const readsSince = index => app.calls.slice(index).map(([action, payload]) =>
    [action, payload.placeId ?? '', payload.expectedTimelineVersion])

  page.onLoad()
  await page.onShow()
  const input = actions.searchInput()
  page[input.attr.bindinput]({ detail: { value: west.name } })
  assert.match(templates.text(findResult(east)), /东门/)
  assert.match(templates.text(findResult(west)), /西门/)
  actions.click(findResult(west))
  const latest = actions.find('story-card')
  assert.match(latest.attr.ariaLabel, /西门/)
  actions.click(latest)
  assertMapDetailRoute(app.navigation.at(-1), 'west-latest', west)
  assert.deepEqual(readsSince(0), [['listMapPlaces', '', undefined]])
  app.finishDetail()
  page.onHide()

  holdStats = true
  const firstReturn = page.onShow()
  let secondReturn
  let whileOldStatsWaits
  try {
    const oldSnapshot = await statsStarted.promise
    assert.equal(oldSnapshot.unchanged, true)
    assert.equal(oldSnapshot.timelineVersion, 1)
    await actions.click(actions.find('revisit-toggle'))
    actions.click(visit('west-first'))
    assertMapDetailRoute(app.navigation.at(-1), 'west-first', west)
    app.finishDetail()
    page.onHide()

    rows.push(memory(west, 'west-new', '04'))
    setTimelineVersion(2)
    const before = app.calls.length
    secondReturn = page.onShow()
    await flush()
    whileOldStatsWaits = { reads: readsSince(before), newVisitVisible: Boolean(visit('west-new')) }
    t.diagnostic(`第一次返页统计仍在途：${JSON.stringify(whileOldStatsWaits)}`)
  } finally {
    releaseStats.resolve()
    await Promise.all([firstReturn, secondReturn])
    await flush()
  }

  t.diagnostic(`旧统计完成后：西门最新=${page.data.revisit?.latest.id}，横滑目标=${actions.find('place-chips').attr.scrollIntoView}`)
  assert.deepEqual(whileOldStatsWaits, {
    reads: [['listMapPlaces', '', 1], ['listMapPlaceVisits', west.id, 2]], newVisitVisible: true,
  }, '第二次返页应独立确认新版本并刷新当前站的到访')
  assert.equal(page.data.selectedPlaceId, west.id)
  assert.equal(actions.find('place-chips').attr.scrollIntoView, 'place-chip-0')
  assert.match(actions.panelText(), /西门 west-new/)
  assert.match(actions.panelText(), /西门 west-first/)
  actions.click(visit('west-new'))
  assertMapDetailRoute(app.navigation.at(-1), 'west-new', west)
  app.finishDetail()
  page.onHide()
  await page.onShow()
  actions.click(actions.button('onBackToPlaceSearch'))
  assert.equal(actions.find('place-search__input').attr.value, west.name)
  assert.equal(findResult(west).attr.ariaChecked, true)
  actions.click(findResult(east))
  actions.click(actions.find('story-card'))
  assertMapDetailRoute(app.navigation.at(-1), 'east-latest', east)
})

test('第236轮足迹：看完一站原文后直接回到同名搜索结果', async t => {
  const east = { ...placeA, name: '合成湿地', address: '滨江区东门', latestMomentId: 'east-memory', latestMomentCoverFileID: '' }
  const west = { ...placeB, name: east.name, address: '滨江区西门', latestMomentId: 'west-memory', latestMomentCoverFileID: '' }
  const visits = new Map([
    [east.id, { id: east.latestMomentId, momentDate: '2024-12-02', content: '东门看日出' }],
    [west.id, { id: west.latestMomentId, momentDate: '2024-12-01', content: '西门看芦苇' }],
  ])
  let stations = [east, west]
  let version = 1
  const app = mount(async (action, payload) => {
    if (action === 'listMapPlaces') return { ...places(...stations), mapProtocol: 2, timelineVersion: version }
    assert.equal(action, 'listMapPlaceVisits')
    const visit = visits.get(payload.placeId)
    assert.ok(visit)
    return { first: visit, recent: [visit], total: 1, timelineVersion: 1 }
  })
  const page = app.map()
  const templates = compileMapTemplates()
  const actions = mapActions(page, templates)
  const matchesForName = () => templates.nodes(templates.renderPage(page.data))
    .filter(node => node.attr?.bindtap === 'onPickPlaceSearchResult')
  const search = () => page[actions.searchInput().attr.bindinput]({ detail: { value: west.name } })
  const pick = place => actions.click(matchesForName().find(node => node.attr['data-id'] === place.id))
  const selectionChecks = []
  const checkSelection = (stage, expectedRows, expectedSelection) => {
    const rows = matchesForName()
    assert.deepEqual(rows.map(row => row.attr['data-id']), expectedRows.map(place => place.id))
    rows.forEach((row, index) => assert.ok(templates.text(row).includes(expectedRows[index].address)))
    const ids = matching => rows.filter(matching).map(row => row.attr['data-id'])
    const visible = ids(row => templates.text(row).includes('当前站'))
    const accessible = ids(row => row.attr.ariaRole === 'radio' && row.attr.ariaChecked === true)
    t.diagnostic(`${stage}：结果 ${rows.length}，可见当前站 ${visible.length}，无障碍已选 ${accessible.length}，累计读取 ${app.calls.length}`)
    selectionChecks.push({ stage, visible, accessible, expected: expectedSelection ? [expectedSelection.id] : [] })
  }
  const openVisits = () => actions.click(actions.find('revisit-toggle'))
  const openFirstVisit = () => actions.click(actions.find('revisit__highlight'))
  await page.onShow()
  search()
  checkSelection('初始总览', [east, west])
  pick(west)
  await openVisits()
  assert.match(actions.panelText(), /西门看芦苇/)
  openFirstVisit()
  assertStoryRoute(app.navigation.at(-1), west.latestMomentId)
  page.onHide()
  await page.onShow()

  const callsBeforeComparison = app.calls.length
  const back = actions.button('onBackToPlaceSearch')
  const steps = []
  if (back) {
    actions.click(back)
    steps.push('点返回找站结果')
    assert.deepEqual(structuredClone(app.scrolls.at(-1)), { selector: '#footprint-place-search', duration: 0 })
  } else {
    steps.push('向上找输入框')
    page.onPageScroll({ scrollTop: 80 })
    if (!matchesForName().length) {
      search()
      steps.push('重输同名站名')
    }
  }
  checkSelection('西门原文返回到结果', [east, west], west)
  pick(east)
  checkSelection('从结果切到东门', [east, west], east)
  assert.equal(app.calls.length, callsBeforeComparison, '返回结果和切站均不读取')
  steps.push('点东门结果')
  assert.deepEqual(structuredClone(app.scrolls.at(-1)), { selector: '#footprint-place-story', duration: 0 })
  await openVisits()
  steps.push('展开东门到访')
  assert.match(actions.panelText(), /东门看日出/)
  assert.doesNotMatch(actions.panelText(), /西门看芦苇/)
  openFirstVisit()
  assertStoryRoute(app.navigation.at(-1), east.latestMomentId)
  const visitReads = app.calls.slice(callsBeforeComparison).map(([action, payload]) => [action, payload.placeId])
  t.diagnostic(`西门原文返回到东门到访：${steps.length} 个动作（${steps.join(' → ')}）；定向读取=${JSON.stringify(visitReads)}`)
  assert.deepEqual(visitReads, [['listMapPlaceVisits', east.id]])
  assert.deepEqual(steps, ['点返回找站结果', '点东门结果', '展开东门到访'])
  page.onHide()
  await page.onShow()
  actions.click(actions.button('onShowAllMapPlaces'))
  assert.equal(page.data.mapOverview, true)
  checkSelection('切回总览', [east, west])
  const staleEast = matchesForName()[0]
  pick(east)
  checkSelection('重新选东门', [east, west], east)

  stations = [west]
  version++
  await page.onPullDownRefresh()
  actions.click(staleEast)
  assert.equal(page.data.selectedPlaceId, west.id, '已移除的搜索结果无法覆盖回退站')
  assert.equal(page.data.mapOverview, true)
  checkSelection('东门过期后', [west])
  actions.click(actions.button('onClearPlaceSearch'))
  assert.equal(matchesForName().length, 0)
  assert.equal(actions.button('onBackToPlaceSearch'), undefined)
  assert.deepEqual(app.calls.map(([action, payload]) => [action, payload.placeId]), [
    ['listMapPlaces', undefined], ['listMapPlaceVisits', west.id],
    ['listMapPlaces', undefined], ['listMapPlaceVisits', west.id],
    ['listMapPlaceVisits', east.id],
    ['listMapPlaces', undefined], ['listMapPlaceVisits', east.id],
    ['listMapPlaces', undefined],
  ])
  for (const { stage, visible, accessible, expected } of selectionChecks) {
    assert.deepEqual({ visible, accessible }, { visible: expected, accessible: expected }, stage)
  }
})

test('Sprint 18 足迹：清空找站后切月会收起搜索框', async () => {
  const month = '2024-10'
  const previous = '2024-09'
  const app = mount(async (action, payload) => {
    assert.equal(action, 'listMapPlaces')
    assert.ok([month, previous].includes(payload.month))
    return { ...places(payload.month === month ? placeA : placeB), month: payload.month, mapProtocol: 2, timelineVersion: 1 }
  })
  const page = app.map()
  const templates = compileMapTemplates()
  const ui = mapActions(page, templates)
  page.onLoad({ month })
  await page.onShow()

  const input = ui.searchInput()
  dispatchMapNode(page, input, input.attr.bindinput, { value: placeA.name })
  ui.click(ui.button('onClearPlaceSearch'))
  assert.equal(ui.find('place-search__input')?.attr.value, '')
  assert.equal(page.data.placeSearchOpen, true)

  const previousButton = templates.nodes(templates.renderPage(page.data)).find(node =>
    node.attr?.bindtap === 'onStepMapMonth' && node.attr['data-step'] === -1)
  await ui.click(previousButton)
  assert.equal(page.data.monthKey, previous)
  assert.equal(page.data.selectedPlaceId, placeB.id)
  assert.equal(page.data.placeSearchOpen, false)
  assert.equal(page.data.placeSearchCollapsedRevision, -1)
  assert.equal(ui.find('place-search__input'), undefined)
  page.onUnload()
})

test('第372轮足迹：看原文返回后旧清空按钮不清掉新一轮找站', async t => {
  const east = { ...placeA, name: '合成湿地', address: '滨江区东门', latestMomentId: 'east-memory' }
  const west = { ...placeB, name: east.name, address: '滨江区西门', latestMomentId: 'west-memory' }
  const app = mount(async action => {
    assert.equal(action, 'listMapPlaces')
    return { ...places(east, west), mapProtocol: 2, timelineVersion: 1 }
  }, tempURLs, { useReadDedup: true })
  const page = app.map()
  const templates = compileMapTemplates()
  const actions = mapActions(page, templates)
  const results = () => templates.nodes(templates.renderPage(page.data))
    .filter(node => node.attr?.bindtap === 'onPickPlaceSearchResult')
  const search = value => page[actions.searchInput().attr.bindinput]({ detail: { value } })
  const clear = () => actions.button('onClearPlaceSearch')

  await page.onShow()
  search(west.name)
  assert.deepEqual(results().map(row => row.attr['data-id']), [east.id, west.id])
  const oldClear = clear()
  actions.click(results()[1])
  actions.click(actions.find('story-card'))
  assertStoryRoute(app.navigation.at(-1), west.latestMomentId)
  page.onHide()
  await page.onShow()
  assert.equal(page.data.selectedPlaceId, west.id)
  actions.click(actions.button('onBackToPlaceSearch'))
  const reads = app.calls.length
  const scrolls = app.scrolls.length
  const resultChecks = []
  for (const [query, expected] of [['东门', [east.id]], [west.name, [east.id, west.id]]]) {
    search(query)
    actions.click(oldClear)
    const actual = results().map(row => row.attr['data-id'])
    t.diagnostic(`搜索「${query}」后收到旧清空：剩余 ${actual.length}/${expected.length} 条结果`)
    resultChecks.push({ actual, expected })
  }
  search(west.name)
  assert.equal(results().length, 2)
  actions.click(clear())
  assert.equal(results().length, 0)
  assert.equal(clear(), undefined)
  assert.equal(actions.button('onBackToPlaceSearch'), undefined)
  assert.equal(page.data.selectedPlaceId, west.id)
  assert.equal(app.calls.length, reads)
  assert.equal(app.scrolls.length, scrolls)
  for (const { actual, expected } of resultChecks) assert.deepEqual(actual, expected)
})

test('第240轮及第249轮足迹：按日期选对站并在封面前辨认最近故事', async t => {
  const station = (id, latitude, longitude, address, latestMomentId, latestMomentContent, date) => ({
    id, latitude, longitude, name: '合成湿地', address, momentCount: 1,
    latestMomentId, latestMomentContent, latestMomentCoverFileID: '',
    ...(date !== undefined ? { latestMomentDate: date } : {}),
  })
  const east = station('31.2000,121.5000', 31.2, 121.5, '滨江区东门', 'east-memory', '东门看日出', '2024-12-02')
  const west = station('31.2100,121.5100', 31.21, 121.51, '滨江区西门', 'west-memory', '西门看芦苇', '2024-12-01')
  const north = station('31.2200,121.5200', 31.22, 121.52, '滨江区北门', 'north-memory', '北门看白鹭')
  const south = station('31.2300,121.5300', 31.23, 121.53, '滨江区南门', 'south-memory', '南门看潮水', '0000-00-00')
  const app = mount(async action => {
    assert.equal(action, 'listMapPlaces')
    return { ...places(east, west, north, south), mapProtocol: 2, timelineVersion: 1 }
  })
  const page = app.map()
  const templates = compileMapTemplates()
  const { find, click } = mapActions(page, templates)
  const texts = node => Array.from(templates.nodes(node).filter(child => child.tag === 'wx-text'), templates.text)
  const results = () => templates.nodes(templates.renderPage(page.data))
    .filter(node => node.attr?.bindtap === 'onPickPlaceSearchResult')
  const reads = () => app.calls.map(([action]) => action)

  await page.onShow()
  await flush()
  const initialReads = reads()
  const chips = templates.nodes(templates.renderPage(page.data)).filter(node => node.attr?.bindtap === 'onTapPlace')
  const dateLabels = chips.map(chip => templates.text(templates.byClass(chip, 'place-chip__date')))
  assert.deepEqual(dateLabels, ['2024.12.2', '2024.12.1', '', ''], '第312轮 选站前显示各自日期并省略未知日期')
  assert.match(chips[1].attr.ariaLabel, /最近记录 2024\.12\.1/)
  assert.equal(chips[1].attr['data-id'], west.id)
  assert.deepEqual(reads(), initialReads)
  const input = mapActions(page, templates).searchInput()
  page[input.attr.bindinput]({ detail: { value: '合成湿地' } })
  await flush()
  const searchReads = reads().slice(initialReads.length)
  const rows = results()
  const status = templates.text(find('place-search__status'))
  const rowTexts = Array.from(rows, texts)
  t.diagnostic(JSON.stringify({ status, rows: rowTexts }))
  assert.equal(status, '找到 4 站')
  assert.deepEqual(Array.from(rows, node => node.attr['data-id']), [east.id, west.id, north.id, south.id])
  assert.deepEqual(rowTexts, [
    ['合成湿地', '滨江区东门', '最近记录 · 2024.12.2', east.latestMomentContent, '1 条回忆'],
    ['合成湿地', '滨江区西门', '最近记录 · 2024.12.1', west.latestMomentContent, '1 条回忆'],
    ['合成湿地', '滨江区北门', north.latestMomentContent, '1 条回忆'],
    ['合成湿地', '滨江区南门', south.latestMomentContent, '1 条回忆'],
  ])

  const rememberedLabel = '最近记录 · 2024.12.1'
  const matchesByDate = Array.from(rows).filter(node => texts(node).includes(rememberedLabel))
  assert.equal(matchesByDate.length, 1)
  const beforeSelection = reads().length
  click(matchesByDate[0])
  await flush()
  const selection = { id: page.data.selectedPlaceId, story: texts(find('story-card')), reads: reads().slice(beforeSelection) }
  t.diagnostic(JSON.stringify({ initialReads, searchReads, selections: [selection], scrolls: app.scrolls, navigation: app.navigation, signing: app.signing }))
  assert.equal(selection.id, west.id)
  assert.equal(page.data.selectedPlace.latestMomentId, west.latestMomentId)
  assert.equal(templates.text(find('story-card__address')), west.address)
  assert.equal(templates.text(find('story-card__content')), west.latestMomentContent)
  assert.ok(selection.story.includes(rememberedLabel))
  const storyNodes = templates.nodes(find('story-card'))
  const classIndex = name => storyNodes.findIndex(node => node.attr?.class?.split(/\s+/).includes(name))
  const coverIndex = classIndex('story-card__media')
  const context = ['story-card__title', 'story-card__address', 'story-card__content', 'story-card__foot']
  const visibleBeforeCover = context.filter(name => {
    const index = classIndex(name)
    return index >= 0 && index < coverIndex
  })
  t.diagnostic(`封面上方故事信息 ${visibleBeforeCover.length}/${context.length}`)
  assert.ok(coverIndex >= 0)
  assert.deepEqual(visibleBeforeCover, [])
  assert.ok(context.every(name => classIndex(name) > coverIndex))
  assert.deepEqual(initialReads, ['listMapPlaces'])
  assert.deepEqual(searchReads, [])
  assert.deepEqual(selection.reads, [])
  assert.deepEqual(structuredClone(app.scrolls), [{ selector: '#footprint-place-story', duration: 0 }])
  assert.deepEqual(app.navigation, [])
  assert.deepEqual(app.signing, [])
})

test('第210轮足迹：窄屏地图卡保留同名站的长地址尾部', async () => {
  const name = '合成滨江湿地自然教育步道观景平台'
  const addressPrefix = '合成市滨江新区湿地保护区沿江观景步道自然教育中心旁连接通道'
  const a = { ...placeA, name, address: `${addressPrefix}东入口`, latestMomentId: 'east' }
  const b = { ...placeB, name, address: `${addressPrefix}西入口`, latestMomentId: 'west' }
  const app = mount(async action => {
    assert.equal(action, 'listMapPlaces')
    return places(a, b)
  })
  const page = app.map()
  const templates = compileMapTemplates()
  const actions = mapActions(page, templates)
  const footer = () => actions.find('map-card__station')
  const assertStation = place => {
    const button = footer()
    assert.equal(button?.tag, 'wx-button')
    assert.equal(templates.text(templates.byClass(button, 'map-card__place-name')), name)
    assert.match(button.attr.ariaLabel, new RegExp(place.address))
    assert.equal(templates.text(actions.find('story-card__address')), place.address)
  }

  await page.onShow()
  const tapMarker = mapNativeTaps(page, templates)
  assert.ok(actions.find('map-card__hint'))
  assert.equal(footer(), undefined)
  tapMarker('markertap', a)
  assertStation(a)
  actions.click(actions.find('footprint-all'))
  assert.ok(actions.find('map-card__hint'))
  assert.equal(footer(), undefined)
  actions.pick(b)
  assertStation(b)
  actions.click(footer())
  assert.equal(app.scrolls.at(-1).selector, '#footprint-place-story')
  actions.click(actions.menu('place-photos'))
  const handoff = app.takeContext()
  app.finishTab()
  const { locationKey, label, mediaFilter } = await handoff
  assert.deepEqual({ locationKey, label, mediaFilter }, {
    locationKey: b.id, label: `${name} · ${b.address}`, mediaFilter: 'image',
  })

  // 修前模板也有完整地址，但地图卡的两个文本都用 nowrap + hidden + ellipsis，窄屏会截掉长地址尾部。
  const style = fs.readFileSync(path.join(root, 'miniprogram/subpages/map/map.wxss'), 'utf8')
  const placeText = /\.story-card__address\s*\{([^}]+)\}/.exec(style)?.[1] ?? ''
  assert.match(placeText, /white-space:\s*normal\s*;/)
  assert.match(placeText, /overflow-wrap:\s*anywhere\s*;/)
  assert.doesNotMatch(placeText, /text-overflow\s*:|overflow:\s*hidden/)
})

test('第261轮独立足迹：旧总览点击保留当前地图选站，新按钮仍可返回总览', async t => {
  const a = { ...placeA, latestMomentId: 'first', latestMomentCover: url('first') }
  const b = { ...placeB, latestMomentId: 'second', latestMomentCover: url('second') }
  const app = mount(async action => {
    assert.equal(action, 'listMapPlaces')
    return places(a, b)
  })
  const page = app.map()
  const templates = compileMapTemplates()
  const actions = mapActions(page, templates)
  await page.onShow()
  const tapMarker = mapNativeTaps(page, templates)
  const overviewButton = () => actions.find('footprint-all')
  const visibleStation = () => templates.text(templates.byClass(actions.find('map-card__station'), 'map-card__place-name'))

  tapMarker('markertap', a)
  const fromFirstStation = overviewButton()
  assert.ok(fromFirstStation)
  tapMarker('markertap', b)
  const fromSecondStation = overviewButton()
  assert.equal(visibleStation(), b.name)

  actions.click(fromFirstStation)
  const afterSwitch = visibleStation()
  if (!overviewButton()) tapMarker('markertap', b)
  actions.click(overviewButton())
  const returnedToOverview = Boolean(actions.find('map-card__hint'))
  assert.equal(page.data.selectedPlaceId, b.id)
  tapMarker('markertap', b)
  actions.click(fromSecondStation)
  const afterRefocus = visibleStation()
  if (!overviewButton()) tapMarker('markertap', b)

  const beforeHide = overviewButton()
  page.onHide()
  actions.click(beforeHide)
  const afterHide = visibleStation()
  await page.onShow()
  if (!overviewButton()) tapMarker('markertap', b)
  actions.click(beforeHide)
  const afterShow = visibleStation()
  const retainedStations = [afterSwitch, afterRefocus, afterHide, afterShow]
  t.diagnostic(`旧点击后可见站点=${JSON.stringify(retainedStations)}；当前按钮返回总览=${Number(returnedToOverview)}；地图读取=${app.calls.length}`)
  assert.deepEqual(retainedStations, [b.name, b.name, b.name, b.name])
  assert.equal(returnedToOverview, true)
  assert.deepEqual(app.calls.map(([action]) => action), ['listMapPlaces', 'listMapPlaces'])
  assert.deepEqual(app.navigation, [])
})

test('第264轮／第301轮独立足迹：城市小记点前辨认地址站数，点后打开该站到访', async t => {
  const shortAddress = { ...placeA, name: '合成老码头', address: '环湖路 1 号', latestMomentId: 'old-pier' }
  const fullAddress = { ...placeB, name: '合成老码头', address: '杭州市西湖区环湖路 2 号', latestMomentId: 'new-pier', momentCount: 2 }
  const unnamed = { ...placeB, id: '32.0000,120.0000', name: '', address: '杭州市西湖区北街 3 号', latestMomentId: 'north' }
  const storyOnly = { ...placeB, id: '33.0000,120.0000', name: '合成车站', latestMomentId: 'station', latestMomentContent: '聊起杭州市的旅行' }
  let version = 1
  let stations = [shortAddress, fullAddress, unnamed, storyOnly]
  let cities = [{ name: '杭州市', count: 4 }, { name: '苏州市', count: 1 }]
  const app = mount(async (action, payload) => {
    if (action === 'listMapPlaces') return {
      places: stations.map(place => ({ ...place, latestMomentCoverFileID: '' })),
      ...(cities ? { cities } : {}),
      mapProtocol: 2, timelineVersion: version,
    }
    assert.equal(action, 'listMapPlaceVisits')
    assert.equal(payload.placeId, fullAddress.id)
    const first = { id: 'first-pier', momentDate: '2024-11-01', content: '初到码头' }
    const visit = { id: fullAddress.latestMomentId, momentDate: '2024-12-01', content: '从环湖路 2 号走到码头' }
    return { first, recent: [visit, first], total: 2, timelineVersion: version }
  })
  const page = app.map()
  const templates = compileMapTemplates()
  const actions = mapActions(page, templates)
  const nodes = () => templates.nodes(templates.renderPage(page.data))
  const city = name => nodes().find(node => node.attr?.class?.split(/\s+/).includes('city-pill') && templates.text(node).includes(name))
  const results = () => nodes().filter(node => node.attr?.bindtap === 'onPickPlaceSearchResult')
  const resultIds = () => results().map(node => node.attr['data-id'])
  const search = value => page[actions.searchInput().attr.bindinput]({ detail: { value } })

  await page.onShow()
  const readyCity = city('杭州市')
  const statsOnlyCity = city('苏州市')
  search('杭州市')
  assert.deepEqual(resultIds(), [unnamed.id, fullAddress.id, storyOnly.id])
  actions.click(actions.button('onClearPlaceSearch'))
  assert.equal(readyCity?.tag, 'wx-button', '地址明示城市时，城市小记可直接打开找站结果')
  const cityLabel = templates.text(readyCity)
  assert.match(cityLabel, /4 次/)
  assert.doesNotMatch(templates.text(statsOnlyCity), /\d+ 站/)
  assert.ok(statsOnlyCity && !statsOnlyCity.attr.bindtap, '地址缺少城市的统计项保留为静态')
  assert.match(templates.text(statsOnlyCity), /1 次/)
  actions.click(readyCity)
  const addressIds = resultIds()
  assert.deepEqual(addressIds, [fullAddress.id, unnamed.id])
  t.diagnostic(`点前城市卡「${cityLabel}」；点后 ${addressIds.length} 个地址结果；手输同词 3 个结果（含 1 个仅故事命中）`)
  assert.match(templates.text(actions.find('place-search__status')), /2 站地址含「杭州市」/)
  assert.match(templates.text(actions.find('place-search__status')), /部分站的地址可能未写城市/)
  assert.equal(page.data.selectedPlaceId, shortAddress.id, '找站期间保留当前选站')
  assert.deepEqual(app.calls.map(([action]) => action), ['listMapPlaces'])
  assert.deepEqual(structuredClone(app.scrolls), [{ selector: '#footprint-place-search', duration: 0 }])

  actions.click(results()[0])
  assert.equal(page.data.selectedPlaceId, fullAddress.id)
  assert.equal(app.scrolls.at(-1).selector, '#footprint-place-story')
  await actions.click(actions.find('revisit-toggle'))
  assert.match(actions.panelText(), /从环湖路 2 号走到码头/)
  assert.deepEqual(app.calls.map(([action]) => action), ['listMapPlaces', 'listMapPlaceVisits'])
  actions.click(actions.button('onBackToPlaceSearch'))
  assert.deepEqual(resultIds(), [fullAddress.id, unnamed.id])
  assert.equal(page.data.selectedPlaceId, fullAddress.id)
  assert.deepEqual(app.calls.map(([action]) => action), ['listMapPlaces', 'listMapPlaceVisits'])

  // When the only explicit addresses change, the city stats can still be valid.
  version++
  stations = [shortAddress, { ...fullAddress, address: '环湖路 2 号' }, storyOnly]
  await page.onPullDownRefresh()
  assert.ok(!city('杭州市').attr.bindtap)
  assert.deepEqual(resultIds(), [])
  const status = templates.text(actions.find('place-search__status'))
  assert.match(status, /暂未在站点地址中看到「杭州市」/)
  assert.doesNotMatch(status, /没找到地点/)
  search('合成老码头')
  assert.deepEqual(resultIds(), [shortAddress.id, fullAddress.id])
  assert.match(templates.text(actions.find('place-search__status')), /找到 2 站/)
  assert.doesNotMatch(templates.text(city('杭州市')), /\d+ 站/)
  const visibleStationCount = Number(cityLabel.match(/(\d+) 站/)?.[1] ?? 0)
  assert.equal(visibleStationCount, addressIds.length, '点前可见的可查站数等于点后的地址结果数')

  version++
  cities = undefined
  await page.onPullDownRefresh()
  assert.equal(actions.find('city-note'), undefined, '旧回包缺城市统计时仍可浏览和搜索站点')
  assert.equal(page.data.selectedPlaceId, fullAddress.id)
  assert.deepEqual(resultIds(), [shortAddress.id, fullAddress.id])
  assert.deepEqual(app.calls.map(([action]) => action), [
    'listMapPlaces', 'listMapPlaceVisits',
    'listMapPlaces', 'listMapPlaceVisits', // 刷新仍打开的到访记录
    'listMapPlaces', 'listMapPlaceVisits',
  ])
})

for (const source of ['站点列表', '搜索结果']) {
  test(`第282轮独立足迹：从${source}选站后，不展开重访直达本站地图`, async t => {
    const { templates, app, a, b } = mountPlaceRoundTrip()
    const page = app.map()
    const actions = mapActions(page, templates)
    const nodes = () => templates.nodes(templates.renderPage(page.data))
    const results = () => nodes().filter(node => node.attr?.bindtap === 'onPickPlaceSearchResult')
    const searchState = () => ({
      query: actions.find('place-search__input').attr.value,
      ids: results().map(node => node.attr['data-id']),
    })

    await page.onShow()
    const input = actions.searchInput()
    page[input.attr.bindinput]({ detail: { value: a.name } })
    assert.equal(searchState().query, a.name)
    assert.deepEqual(searchState().ids.sort(), [a.id, b.id].sort())
    if (source === '站点列表') actions.pick(b)
    else actions.click(results().find(node => node.attr['data-id'] === b.id))
    await flush()

    const mapFocus = () => {
      const map = templates.nodes(actions.find('map-card')).find(node => node.tag === 'wx-footprint-map')
      return [map.attr.selectedId, map.attr.overview]
    }
    assert.deepEqual(mapFocus(), [b.id, false])
    assert.equal(templates.text(actions.find('story-card__address')), b.address)
    assert.equal(actions.find('revisit'), undefined)
    assert.deepEqual(app.scrolls.map(({ selector }) => selector), source === '搜索结果' ? ['#footprint-place-story'] : [])
    const before = searchState()
    const start = app.scrolls.length
    const entry = actions.menu('station-menu__back-map')
    t.diagnostic(`普通故事区直达入口=${Number(Boolean(entry))}；选中=${page.data.selectedPlaceId}；读取=${app.calls.map(([action]) => action).join(',')}`)
    assert.equal(entry?.tag, 'wx-button', '普通故事区提供直达地图的按钮')
    assert.equal(templates.text(entry), '回到足迹地图')
    actions.click(entry)
    await flush()

    assert.deepEqual(structuredClone(app.scrolls.slice(start)), [{ selector: '#footprint-map-card', duration: 0 }])
    assert.equal(nodes().filter(node => node.attr?.id === 'footprint-map-card').length, 1)
    assert.equal(page.data.selectedPlaceId, b.id)
    assert.deepEqual(mapFocus(), [b.id, false])
    assert.deepEqual(searchState(), before)
    assert.equal(actions.find('revisit'), undefined)
    assert.deepEqual(app.calls.map(([action]) => action), ['listMapPlaces'])
    assert.deepEqual(app.signing, [])
    assert.deepEqual(app.navigation, [])
  })
}

test('第307轮内嵌足迹：横滑标签在选站前显示各站最近日期，无新增读取', async t => {
  const templates = compileMapTemplates()
  const name = '合成同名地点'
  const a = { ...placeA, name, address: '甲区', momentCount: 2, latestMomentId: '甲区最近', latestMomentDate: '2024-10-15', latestMomentCoverFileID: '' }
  const b = { ...placeB, name, address: '乙区', momentCount: 3, latestMomentId: '乙区最近', latestMomentDate: '2025-01-08', latestMomentCoverFileID: '' }
  const unknown = { ...placeA, id: '31.0000,120.0000', latitude: 31, name: '旧站甲', latestMomentId: '旧站甲最近', latestMomentDate: '0000-00-00' }
  const missing = { ...placeB, id: '32.0000,120.0000', latitude: 32, name: '旧站乙', latestMomentId: '旧站乙最近' }
  const app = mount(async action => {
    if (action === 'listMapPlaces') return places(a, b, unknown, missing)
    if (action === 'getMomentsBriefStats') return { total: 7 }
    if (action === 'getOnThisDayMoments' || action === 'listMoments') return { items: [], total: 0, hasMore: false }
    assert.fail(`意外读取 ${action}`)
  })
  const page = app.moments()
  const embedded = page.embeddedMap
  const renderHost = () => templates.renderMoments(page.data)
  const render = () => templates.renderEmbeddedMap({ ...embedded.properties, ...embedded.data })
  const scroller = () => templates.byClass(render(), 'map-place-chips')
  const chips = () => templates.nodes(scroller()).filter(node => node.attr?.bindtap === 'onTapMapPlace')
  const chip = place => chips().find(node => node.attr['data-id'] === place.id)
  const label = (place, field) => templates.text(templates.byClass(chip(place), `map-place-chip__${field}`))
  const storyText = () => templates.text(templates.byClass(render(), 'map-story__foot'))
  const readCount = () => app.calls.length

  await page.onShow()
  const beforeMap = readCount()
  tapMapNode(page, templates.nodes(renderHost()).find(node => node.attr?.['data-mode'] === 'map'))
  await flush()
  assert.deepEqual(app.calls.slice(beforeMap).map(([action]) => action), ['listMapPlaces'])
  assert.equal(embedded.data.mapOverview, true)
  assert.equal(scroller().tag, 'wx-scroll-view')
  assert.equal(scroller().attr.scrollX, true)
  assert.equal(scroller().attr.scrollIntoView, '')
  for (const place of [a, b]) {
    assert.equal(label(place, 'name'), name)
    assert.equal(label(place, 'address'), place.address)
    assert.equal(label(place, 'count'), String(place.momentCount))
  }
  assert.equal(chip(b).attr.id, 'embedded-place-1')
  const knownLabels = [a, b].map(place => templates.text(chip(place)))
  const oldLabels = [unknown, missing].map(place => templates.text(chip(place)))
  const target = chips().find(node => templates.text(node).includes(b.latestMomentDate))
  const beforePick = readCount()
  const beforeStory = storyText()
  tapMapNode(embedded, target || chip(b))
  await flush()
  const afterStory = storyText()
  t.diagnostic(JSON.stringify({ knownLabels, oldLabels, beforeStory, afterStory,
    recognitionClicks: target ? 0 : 1, selectionReads: readCount() - beforePick, scrollIntoView: scroller().attr.scrollIntoView }))

  assert.equal(embedded.data.selectedMapPlaceId, b.id)
  assert.equal(embedded.data.mapOverview, false)
  assert.match(afterStory, /最近记录 · 2025-01-08/)
  assert.equal(scroller().attr.scrollIntoView, '', '横滑后点标签不会强制重新定位')
  assert.equal(readCount() - beforePick, 0)
  assert.deepEqual(app.scrolls, [])
  assert.deepEqual(oldLabels, ['旧站甲1', '旧站乙1'])
  assert.equal(Number(!target), 0, '认出目标站的日期应在选站前出现')
  assert.equal(target.attr['data-id'], b.id)
  for (const [index, place] of [a, b].entries()) {
    assert.ok(knownLabels[index].includes(place.latestMomentDate), `初始标签应显示${place.address}自己的日期`)
  }
})

for (const outcome of ['新增到访', '隐藏后成功回执', '用户已滚动', '原到访被移除', '原文打开失败', '原行位置未变']) {
  test(`第427轮独立足迹：重访原文返页锚点（${outcome}）`, async t => {
    const east = { ...placeA, name: '合成湿地', address: '东门' }
    const west = { ...placeB, name: east.name, address: '西门' }
    const memory = (place, id, day) => post(place, id, `2024-12-${day}`, {
      locationKey: place.id,
      location: { name: place.name, address: place.address, latitude: place.latitude, longitude: place.longitude },
      content: `${place.address} ${id}`,
    })
    const target = memory(west, 'west-opened', '02')
    const rows = [memory(east, 'east-other', '06'), memory(west, 'west-first', '01'),
      target, memory(west, 'west-latest', '03')]
    const { call, setTimelineVersion } = loadCloud(rows)
    setTimelineVersion(1)
    const readsStarted = deferred()
    const deliverVisits = deferred()
    let returning = false
    const app = mount(async (action, payload) => {
      const response = await call(action, payload)
      if (returning && action === 'listMapPlaceVisits') {
        readsStarted.resolve()
        await deliverVisits.promise
      }
      return response
    }, tempURLs, { useReadDedup: true })
    const page = app.map()
    const templates = compileMapTemplates()
    const ui = mapActions(page, templates)
    const visits = () => templates.nodes(ui.find('revisit')).filter(node => node.attr?.bindtap === 'onOpenVisit')
    const visit = id => visits().find(node => node.attr['data-id'] === id)
    const position = id => visits().findIndex(node => node.attr['data-id'] === id)

    page.onLoad({ month: '2024-12' })
    await page.onShow()
    ui.pick(west)
    await ui.click(ui.find('revisit-toggle'))
    assert.equal(position('west-opened'), 2)
    page.onPageScroll({ scrollTop: 640 })
    ui.click(visit('west-opened'))
    assertMapDetailRoute(app.navigation.at(-1), 'west-opened', west, 2024, 12)
    if (outcome === '原文打开失败') {
      app.finishDetail(true)
      assert.deepEqual(app.toasts, ['未能打开回忆，请重试'])
      ui.click(visit('west-opened'))
      assert.equal(app.navigation.length, 2)
    } else if (outcome !== '隐藏后成功回执') app.finishDetail()
    page.onHide()
    if (outcome === '隐藏后成功回执') app.navigationRequests.at(-1).complete({ errMsg: 'navigateTo:ok' })
    if (outcome === '原到访被移除') rows.splice(rows.indexOf(target), 1)
    if (outcome === '原行位置未变') rows.push(memory(east, 'east-new', '07'))
    else rows.push(memory(west, 'west-middle', '04'), memory(west, 'west-new', '05'))
    setTimelineVersion(2)
    const before = app.calls.length
    returning = true
    try {
      await page.onShow()
      await readsStarted.promise
      assert.deepEqual(app.scrolls, [], '等待刷新时不滚动到旧模板')
      if (outcome === '用户已滚动') page.onPageScroll({ scrollTop: 380 })
    } finally {
      deliverVisits.resolve()
      await flush()
    }
    assert.equal(page.data.selectedPlaceId, west.id)
    assert.equal(page.data.monthKey, '2024-12')
    assert.deepEqual(app.calls.slice(before).map(([action]) => action), ['listMapPlaces', 'listMapPlaceVisits'])
    const reopened = visit('west-opened')
    if (outcome === '原到访被移除') assert.equal(reopened, undefined)
    else assert.equal(position('west-opened'), outcome === '原行位置未变' ? 2 : 4)
    const anchors = app.scrolls.map(({ selector }) => selector)
    t.diagnostic(`返西门 2024-12，原到访行索引 2→${position('west-opened')}，纵向定位=${JSON.stringify(anchors)}`)
    if (outcome === '新增到访' || outcome === '隐藏后成功回执') {
      assert.equal(anchors.length, 1, '按回忆 ID 定位到重排后的原行')
      assert.equal(anchors[0], `#${reopened.attr.id}`)
    } else assert.deepEqual(anchors, [])
    const nextId = outcome === '原行位置未变' ? 'west-latest' : 'west-middle'
    ui.click(visit(nextId))
    assertMapDetailRoute(app.navigation.at(-1), nextId, west, 2024, 12)
  })
}

test('第436轮足迹：从同名找站结果打开本站全部回忆并返回同月', async t => {
  const east = { ...placeA, name: '合成湿地', address: '滨江区东门' }
  const west = { ...placeB, name: east.name, address: '滨江区西门' }
  const memory = (place, id, date, extra = {}) => post(place, id, date, {
    locationKey: place.id,
    location: { ...place },
    ...extra,
  })
  const cloud = loadCloud([
    memory(east, 'east-text', '2024-10-04'),
    memory(west, 'west-photo', '2024-10-03', { images: [file('west-photo')] }),
    memory(west, 'west-text', '2024-10-02'),
    memory(west, 'west-other-month', '2024-09-01'),
  ], [], { sign: ({ fileList }) => tempURLs(fileList) })
  cloud.setTimelineVersion(1)
  const app = mount(cloud.call, tempURLs, { useReadDedup: true })
  const page = app.map()
  const templates = compileMapTemplates()
  const ui = mapActions(page, templates)
  const result = (handler, id) => templates.nodes(templates.renderPage(page.data)).find(node =>
    node.attr?.bindtap === handler && node.attr['data-id'] === id)
  const direct = () => result('onOpenPlaceSearchMemories', west.id)
  page.onLoad({ month: '2024-10' })
  await page.onShow()
  const search = value => page[ui.searchInput().attr.bindinput]({ detail: { value } })
  search(east.name)
  const stale = direct()
  if (stale) assert.match(stale.attr.ariaLabel, /西门.*全部回忆/)
  assert.equal(result('onOpenPlaceSearchMemories', east.id), undefined, '单条回忆已有最近原文入口')
  search('东门')
  search(east.name)
  if (stale) ui.click(stale)
  assert.equal(app.tabRequests.length, 0)
  assert.equal(page.data.selectedPlaceId, east.id)
  const before = app.calls.length
  let taps = 1
  if (direct()) ui.click(direct())
  else {
    ui.click(result('onPickPlaceSearchResult', west.id))
    await flush()
    ui.click(ui.button('onOpenPlace'))
    taps++
  }
  assert.equal(app.tabRequests.length, 1)
  if (direct()) ui.click(direct())
  assert.equal(app.tabRequests.length, 1, '在途重复点击不再切页')
  app.finishTab(true)
  assert.equal(app.toasts.at(-1), '未能打开本站回忆，请重试')
  assert.equal(page.data.placeSearchQuery, east.name)
  ui.click(direct() || ui.button('onOpenPlace'))
  assert.equal(app.tabRequests.length, 2)
  assert.equal(app.calls.length, before)
  const timeline = app.moments()
  app.finishTab()
  page.onUnload()
  await timeline.onShow()
  const reads = app.calls.slice(before).filter(([name]) => name === 'listMoments')
  assert.deepEqual(reads.map(([, data]) => [data.locationKey, data.year, data.month, data.mediaFilter]),
    [[west.id, 2024, 10, undefined]])
  const entries = templates.nodes(templates.renderMoments(timeline.data))
    .filter(node => node.attr?.bindtap === 'onTapScene')
  assert.deepEqual(entries.map(node => node.attr['data-id']), ['west-photo', 'west-text'])
  timeline.onHide()
  const returned = app.map()
  const returnedUI = mapActions(returned, templates)
  returned.onLoad({ month: '2024-10' })
  await returned.onShow()
  assert.equal(returned.data.monthKey, '2024-10')
  assert.equal(returned.data.selectedPlaceId, west.id)
  assert.equal(returnedUI.find('place-search__input').attr.value, east.name)
  returnedUI.click(returnedUI.button('onOpenPlaceSearchStory'))
  assertMapDetailRoute(app.navigation.at(-1), 'east-text', east, 2024, 10)
  app.finishDetail()
  returned.onUnload()
  t.diagnostic(`到达本站全部回忆 ${taps} 次点击，按站按月读取 ${reads.length} 次`)
  assert.equal(taps, 1)
})

test('第449轮足迹：同名找站看照片后重建地图，可直接续看另一站全部回忆', async t => {
  const east = { ...placeA, name: '合成湿地', address: '滨江区东门' }
  const west = { ...placeB, name: east.name, address: '滨江区西门' }
  const memory = (place, id, day, image = false) => post(place, id, `2024-10-${day}`, {
    locationKey: place.id, location: { ...place }, hasImage: image, ...(image ? { images: [file(id)] } : {}),
  })
  const cloud = loadCloud([
    memory(east, 'east-photo', '06', true), memory(east, 'east-text', '05'),
    memory(west, 'west-text', '04'), memory(west, 'west-photo', '03', true),
  ], [], { momentQueryVersion: 1, sign: ({ fileList }) => tempURLs(fileList) })
  cloud.setTimelineVersion(1)
  const app = mount(cloud.call, tempURLs, { useReadDedup: true })
  const templates = compileMapTemplates()
  const showMap = async () => {
    const page = app.map()
    page.onLoad({ month: '2024-10' })
    await page.onShow()
    return page
  }
  const result = (page, handler, id) => templates.nodes(templates.renderPage(page.data)).find(node =>
    node.attr?.bindtap === handler && node.attr['data-id'] === id)
  const search = (page, value) => {
    const input = mapActions(page, templates).searchInput()
    page[input.attr.bindinput]({ detail: { value } })
  }
  const readAlbum = async (page, node, handler) => {
    mapActions(page, templates).click(node)
    const timeline = app.moments()
    app.finishTab()
    page.onUnload()
    await timeline.onShow()
    const entries = templates.nodes(templates.renderMoments(timeline.data))
      .filter(item => item.attr?.bindtap === handler).map(item => item.attr['data-id'])
    timeline.onHide()
    return entries
  }
  const source = await showMap()
  search(source, east.name)
  source.onPageScroll({ scrollTop: 320 })
  const photos = result(source, 'onOpenPlaceSearchPhotos', west.id)
  mapActions(source, templates).click(photos)
  app.finishTab(true)
  assert.equal(app.toasts.at(-1), '未能打开本站照片，请重试')
  assert.equal(source.data.placeSearchQuery, east.name)
  const before = app.calls.length
  assert.deepEqual(await readAlbum(source, result(source, 'onOpenPlaceSearchPhotos', west.id), 'onTapAlbumPhoto'), ['west-photo'])
  const returned = await showMap()
  assert.equal(returned.data.selectedPlaceId, west.id)
  assert.equal(returned.data.monthKey, '2024-10')
  assert.deepEqual(structuredClone(app.scrolls), [{ scrollTop: 320, duration: 0 }])
  const query = mapActions(returned, templates).find('place-search__input').attr.value
  const next = result(returned, 'onOpenPlaceSearchMemories', east.id)
  t.diagnostic(`照片返西门，月份=${returned.data.monthKey}，纵向位置=320，原查询=${JSON.stringify(query)}，东门全部回忆可直接点击=${Number(Boolean(next))}`)
  assert.equal(query, east.name)
  assert.ok(next)
  assert.deepEqual(await readAlbum(returned, next, 'onTapScene'), ['east-photo', 'east-text'])
  const finalMap = await showMap()
  assert.equal(finalMap.data.selectedPlaceId, east.id)
  assert.equal(finalMap.data.placeSearchQuery, east.name)
  assert.deepEqual(app.calls.slice(before).filter(([name]) => name === 'listMoments')
    .map(([, data]) => [data.locationKey, data.year, data.month, data.mediaFilter]),
  [[west.id, 2024, 10, 'image'], [east.id, 2024, 10, undefined]])
  finalMap.onUnload()
})

test('第449轮独立足迹：最近原文空完成回执恢复重试，迟到回执不改新导航', async t => {
  const { templates, app, a, b } = mountPlaceRoundTrip()
  const page = app.map()
  const ui = mapActions(page, templates)
  await page.onShow()
  const query = page.data.places.find(place => place.id === b.id).name
  page[ui.searchInput().attr.bindinput]({ detail: { value: query } })
  const story = () => templates.nodes(templates.renderPage(page.data)).find(node =>
    node.attr?.bindtap === 'onOpenPlaceSearchStory' && node.attr['data-id'] === b.id)
  ui.click(story())
  const first = app.navigationRequests.at(-1)
  first.complete(undefined)
  ui.click(story())
  t.diagnostic(`空完成后提示=${app.toasts.length}，重试导航=${app.navigationRequests.length - 1}`)
  assert.deepEqual(app.toasts, ['未能打开回忆，请重试'])
  assert.equal(app.navigationRequests.length, 2)
  assert.equal(app.navigation[0], app.navigation[1])
  first.complete({ errMsg: 'navigateTo:fail late' })
  ui.click(story())
  assert.equal(app.navigationRequests.length, 2)
  app.finishDetail()
  app.navigationRequests.at(-1).complete(undefined)
  assert.equal(app.toasts.length, 1)
  page.onHide()
  await page.onShow()
  assert.equal(page.data.placeSearchQuery, query)
  assert.equal(page.data.selectedPlaceId, b.id)
  assert.notEqual(page.data.selectedPlaceId, a.id)
  page.onUnload()
})

test('第433轮独立足迹：同名找站结果直接打开本站到访，返页继续浏览', async t => {
  const a = { ...placeA, name: '合成湿地', address: '甲区' }
  const b = { ...placeB, name: a.name, address: '乙区' }
  const memory = (place, id, day, content) => post(place, id, `2024-10-${day}`, {
    locationKey: place.id,
    location: { name: place.name, address: place.address, latitude: place.latitude, longitude: place.longitude },
    content,
  })
  const { call, setTimelineVersion } = loadCloud([
    memory(a, 'trip-a', '04', '甲区最近'), memory(b, 'trip-b-new', '03', '乙区最近'),
    memory(b, 'trip-b-middle', '02', '乙区旧列表'), memory(b, 'trip-b-first', '01', '乙区首次'),
  ])
  setTimelineVersion(1)
  const app = mount(call, tempURLs, { useReadDedup: true })
  const templates = compileMapTemplates()
  const page = app.map()
  const ui = mapActions(page, templates)
  page.onLoad({ month: '2024-10' })
  await page.onShow()
  const input = ui.searchInput()
  const search = value => page[input.attr.bindinput]({ detail: { value } })
  const nodes = () => templates.nodes(templates.renderPage(page.data))
  const result = (handler, id) => nodes().find(node => node.attr?.bindtap === handler && node.attr['data-id'] === id)
  const visit = id => result('onOpenVisit', id)
  search(a.name)
  assert.equal(result('onOpenPlaceSearchRevisit', a.id), undefined, '单次到访保留原文入口即可')
  const stale = result('onOpenPlaceSearchRevisit', b.id)
  search('甲区')
  search(a.name)
  if (stale) ui.click(stale)
  assert.equal(app.calls.filter(([action]) => action === 'listMapPlaceVisits').length, 0)
  assert.equal(page.data.selectedPlaceId, a.id)
  const quick = result('onOpenPlaceSearchRevisit', b.id)
  let taps = 1
  if (quick) {
    assert.match(quick.attr.ariaLabel, /乙区/)
    await ui.click(quick)
    assert.equal(app.scrolls.at(-1).selector, '#footprint-revisit')
  } else {
    ui.click(result('onPickPlaceSearchResult', b.id))
    await ui.click(ui.find('revisit-toggle'))
    taps++
  }
  assert.match(ui.panelText(), /乙区旧列表/)
  assert.deepEqual(app.calls.filter(([action]) => action === 'listMapPlaceVisits').map(([, data]) => data.placeId), [b.id])
  ui.click(visit('trip-b-middle'))
  assertMapDetailRoute(app.navigation.at(-1), 'trip-b-middle', b, 2024, 10)
  app.finishDetail(true)
  assert.deepEqual(app.toasts, ['未能打开回忆，请重试'])
  ui.click(visit('trip-b-middle'))
  assert.equal(app.navigation.length, 2)
  app.finishDetail()
  page.onHide()
  await page.onShow()
  await flush()
  assert.equal(page.data.monthKey, '2024-10')
  assert.equal(page.data.selectedPlaceId, b.id)
  assert.equal(ui.find('place-search__input').attr.value, a.name)
  ui.click(visit('trip-b-first'))
  assertMapDetailRoute(app.navigation.at(-1), 'trip-b-first', b, 2024, 10)
  t.diagnostic(`同名找站结果到较早到访列表 ${taps} 次点按，入场到访读 1 次，原文失败可重试，返页可再读同站另一条`)
  assert.equal(taps, process.env.OURS_ROUND433_BASELINE === '1' ? 2 : 1)
})

test('第451轮足迹：到访原文删除后看本站照片，重建地图续看同站到访', async t => {
  const east = { ...placeA, name: '合成湿地', address: '上海市东门' }
  const west = { ...placeB, name: east.name, address: '上海市西门' }
  const memory = (place, id, date, image = false) => post(place, id, date, {
    locationKey: place.id, location: { ...place }, hasImage: image,
    ...(image ? { images: [file(id)] } : {}),
  })
  const records = [
    memory(west, 'west-deleted', '2024-10-06'), memory(east, 'east-photo', '2024-10-05', true),
    memory(west, 'west-photo', '2024-10-04', true), memory(west, 'west-first', '2024-10-01'),
    memory(west, 'west-other-month', '2024-09-30', true),
  ]
  const cloud = loadCloud(records, [], { momentQueryVersion: 1, sign: ({ fileList }) => tempURLs(fileList) })
  cloud.setTimelineVersion(1)
  const app = mount(cloud.call, tempURLs, { useReadDedup: true })
  const templates = compileMapTemplates()
  const showMap = async () => {
    const page = app.map()
    page.onLoad({ month: '2024-10' })
    await page.onShow()
    await flush()
    return page
  }
  const findMapButton = (page, handler, id) => templates.nodes(templates.renderPage(page.data)).find(node =>
    node.attr?.bindtap === handler && node.attr['data-id'] === id)
  const original = await showMap()
  const ui = mapActions(original, templates)
  ui.click(ui.button('onFindCityPlaces'))
  assert.equal(original.data.placeSearchOpen, false)
  ui.click(ui.button('onClearPlaceSearch'))
  assert.equal(ui.find('place-search__input')?.attr.value, '')
  ui.click(ui.button('onTogglePlaceSearch'))
  assert.equal(ui.find('place-search__input'), undefined)
  ui.click(ui.button('onFindCityPlaces'))
  await ui.click(findMapButton(original, 'onOpenPlaceSearchRevisit', west.id))
  ui.click(findMapButton(original, 'onOpenVisit', 'west-deleted'))
  assertMapDetailRoute(app.navigation.at(-1), 'west-deleted', west, 2024, 10)
  app.finishDetail()
  original.onHide()
  records.shift()
  cloud.setTimelineVersion(2)
  app.navigationRequests.at(-1).events.momentDeleted('west-deleted')
  await original.onShow()
  await flush()
  assert.equal(original.data.deletedMoments['west-deleted'], true)
  assert.equal(findMapButton(original, 'onOpenVisit', 'west-deleted'), undefined)
  ui.click(ui.button('onOpenPlacePhotos'))
  app.finishTab()
  original.onUnload()
  const timeline = app.moments()
  await timeline.onShow()
  const photos = templates.nodes(templates.renderMoments(timeline.data))
    .filter(node => node.attr?.bindtap === 'onTapAlbumPhoto').map(node => node.attr['data-id'])
  assert.deepEqual(photos, ['west-photo'])
  timeline.onHide()
  const beforeReturn = app.calls.length
  const beforeScroll = app.scrolls.length
  const returned = await showMap()
  const remaining = findMapButton(returned, 'onOpenVisit', 'west-first')
  const returnScrolls = app.scrolls.slice(beforeScroll)
  t.diagnostic(`西门原照片 ${photos.length} 张，返页同站到访原文入口 ${Number(Boolean(remaining))} 个，返页滚动 ${returnScrolls.length} 次`)
  assert.equal(returned.data.monthKey, '2024-10')
  assert.equal(returned.data.selectedPlaceId, west.id)
  assert.equal(returned.data.placeSearchQuery, '上海市')
  assert.equal(returned.data.placeSearchAddressOnly, true)
  assert.equal(findMapButton(returned, 'onOpenVisit', 'west-deleted'), undefined)
  assert.ok(remaining)
  assert.deepEqual(structuredClone(returnScrolls), [{ selector: '#footprint-revisit', duration: 0 }])
  const visitReads = app.calls.slice(beforeReturn).filter(([action]) => action === 'listMapPlaceVisits')
  assert.deepEqual(visitReads.map(([, payload]) => [payload.placeId, payload.month]), [[west.id, '2024-10']])
  const returnedUI = mapActions(returned, templates)
  assert.equal(returned.data.placeSearchOpen, false)
  const searchInput = returnedUI.find('place-search__input')
  dispatchMapNode(returned, searchInput, searchInput.attr.bindinput, { value: '' })
  assert.equal(returnedUI.find('place-search__input')?.attr.value, '')
  returnedUI.click(returnedUI.button('onTogglePlaceSearch'))
  assert.equal(returnedUI.find('place-search__input'), undefined)
  returnedUI.click(remaining)
  assertMapDetailRoute(app.navigation.at(-1), 'west-first', west, 2024, 10)
  returned.onUnload()
})

test('第455轮足迹：切换找站查询后旧回程按钮不滚动新结果', async t => {
  const { east, west, app, page, ui, result, search } = round398SearchFixture()
  page.onLoad({ month: '2024-12' })
  await page.onShow()
  search(east.name)
  ui.click(result('onPickPlaceSearchResult', west))
  const oldBack = ui.button('onBackToPlaceSearch')
  assert.ok(oldBack)
  search('滨江区')
  assert.deepEqual(Array.from(page.data.placeSearchResults, row => row.id).sort(), [east.id, west.id].sort())
  const before = app.scrolls.length
  const reads = app.calls.length
  ui.click(oldBack)
  t.diagnostic(`旧关键词回程额外滚动 ${app.scrolls.length - before} 次`)
  assert.equal(app.scrolls.length, before)
  ui.click(ui.button('onBackToPlaceSearch'))
  assert.deepEqual(structuredClone(app.scrolls.slice(before)), [{ selector: '#footprint-place-search', duration: 0 }])
  assert.equal(page.data.placeSearchQuery, '滨江区')
  assert.equal(page.data.monthKey, '2024-12')
  assert.equal(app.calls.length, reads)
  ui.click(result('onOpenPlaceSearchStory', east))
  assertMapDetailRoute(app.navigation.at(-1), 'round398-east', east, 2024, 12)
  page.onUnload()
})

test('第451轮独立足迹：切换同名站后迟到的最近原文不打开旧站', async t => {
  const { east, west, app, page, ui, result, search } = round398SearchFixture()
  page.onLoad({ month: '2024-12' })
  await page.onShow()
  search(east.name)
  ui.pick(west)
  const stale = result('onOpenPlaceSearchStory', west)
  ui.pick(east)
  ui.click(stale)
  t.diagnostic(`旧西门按钮导航 ${app.navigationRequests.length} 次，当前站=${page.data.selectedPlaceId}`)
  assert.equal(app.navigationRequests.length, 0)
  assert.equal(page.data.selectedPlaceId, east.id)
  assert.equal(page.data.placeSearchQuery, east.name)
  ui.click(result('onOpenPlaceSearchStory', west))
  assert.equal(app.navigationRequests.length, 1)
  assertMapDetailRoute(app.navigation.at(-1), 'round398-west', west, 2024, 12)
  page.onUnload()
})

test('第282轮独立足迹：旧站、总览往返与离页旧入口不误跳，重访回地图仍可用', async () => {
  const { templates, app, a, b } = mountPlaceRoundTrip()
  const page = app.map()
  const actions = mapActions(page, templates)
  const entry = () => actions.menu('station-menu__back-map')
  const assertInert = node => {
    const before = [app.scrolls.length, app.calls.length, app.navigation.length]
    actions.click(node)
    assert.deepEqual([app.scrolls.length, app.calls.length, app.navigation.length], before)
  }

  await page.onShow()
  assert.equal(entry(), undefined, '总览没有聚焦站点')
  actions.pick(a)
  const oldStation = entry()
  assert.ok(oldStation, '选中站点后渲染故事区直达入口')
  actions.pick(b)
  assertInert(oldStation)
  const beforeOverview = entry()
  actions.click(actions.find('footprint-all'))
  assert.equal(entry(), undefined)
  assertInert(beforeOverview)
  actions.pick(b)
  assertInert(beforeOverview)

  const beforeHide = entry()
  page.onHide()
  assertInert(beforeHide)
  await page.onShow()
  assertInert(beforeHide)
  assert.equal(page.data.selectedPlaceId, b.id)
  actions.click(entry())

  const beforeRevisit = entry()
  await actions.click(actions.find('revisit-toggle'))
  assert.ok(entry(), '时间线打开后从同一个抽屉返回地图')
  assertInert(beforeRevisit)
  actions.click(actions.menu('station-menu__back-map'))
  assert.deepEqual(app.scrolls.map(({ selector }) => selector), ['#footprint-map-card', '#footprint-map-card'])
  assert.match(actions.panelText(), /乙区首次.*乙区最近/)
  assert.deepEqual(app.calls.map(([action]) => action), ['listMapPlaces', 'listMapPlaces', 'listMapPlaceVisits'])
  assert.deepEqual(app.navigation, [])
})

test('S2：1200 处不同地点时独立地图视图层保持 slim markers 与窗口化 chips，单次 setData 远低于 1 MiB', async () => {
  const largePlaces = Array.from({ length: 1200 }, (_, idx) => ({
    id: `${(30 + idx * 0.001).toFixed(4)},${(120 + idx * 0.001).toFixed(4)}`,
    name: `地点-${idx}-${'A'.repeat(24)}`,
    address: `江苏省苏州市测试路 ${idx} 号详情街道扩展地址`.repeat(4),
    latitude: 30 + idx * 0.001,
    longitude: 120 + idx * 0.001,
    momentCount: (idx % 9) + 1,
    latestMomentId: `m-${idx}`,
    latestMomentDate: '2024-12-01',
    latestMomentContent: '这是一段非常长的前端瘦身测试回忆正文，确保不会被整包发往视图层。'.repeat(12),
  }))
  const app = mount(async action => {
    if (action === 'listMapPlaces') return { places: largePlaces, cities: [{ name: '苏州市', count: 1200 }] }
    if (action === 'getMoment') return { moment: { _id: 'm-900', momentDate: '2024-12-01', content: '详情原文' } }
    return {}
  }, tempURLs)
  const page = app.map()
  const payloadSizes = []
  page.setData = function (patch, cb) {
    payloadSizes.push(Buffer.byteLength(JSON.stringify(patch), 'utf8'))
    for (const [key, value] of Object.entries(patch)) {
      const m = /^(\w+)\[(\d+)\]$/.exec(key)
      if (m && Array.isArray(this.data[m[1]])) this.data[m[1]][Number(m[2])] = value
      else this.data[key] = value
    }
    cb?.()
  }
  page.onLoad()
  await page.onShow()
  const maxBytes = Math.max(...payloadSizes)
  assert.ok(maxBytes < 512 * 1024, `expected setData payload < 512 KiB for 1200 places, got ${maxBytes}`)
  assert.equal(page.data.places.length, 1200)
  assert.equal(page.data.places[0].latestMomentContent, undefined)
  assert.equal(page.data.places[0].address, undefined)
  assert.equal(page.data.placeChips.length, 60)
  assert.equal(page.data.placeChipsHasMore, true)
  assert.equal(page.data.selectedPlace.id, largePlaces[0].id)
  assert.ok(page.data.selectedPlace.latestMomentContent)
  const beforeMore = page.data.placeChips.length
  page.onLoadMorePlaceChips()
  assert.equal(page.data.placeChips.length, beforeMore + 60)
  page.onPickPlaceSearchResult ? null : null
  page.selectPlace(largePlaces[900].id)
  await flush()
  assert.equal(page.data.selectedPlace.id, largePlaces[900].id)
  assert.ok(page.data.selectedPlace.latestMomentContent.includes('非常长'))
  assert.ok(page.data.placeChips.length > 900)
  page.onUnload()
})
