const assert = require('assert')
const { execFileSync } = require('node:child_process')
const fs = require('fs')
const path = require('node:path')
const vm = require('vm')
const ts = require('../node_modules/typescript')
const { loadCuratedSheet } = require('./curated-sheet-fixture.cjs')

const pending = []
const calls = []
const deferred = () => {
  let resolve, reject
  const promise = new Promise((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}
const nextPage = options => {
  calls.push({ ...options })
  const task = { options: { ...options }, ...deferred() }
  pending.push(task)
  return task.promise
}
const result = (prefix, count, hasMore = false) => ({ items: Array.from({ length: count }, (_, i) => ({ id: `${prefix}${i}`, momentDate: '2026-01-01' })), total: 40, hasMore })
const tick = () => new Promise(resolve => setImmediate(resolve))
const mode = value => ({ currentTarget: { dataset: { mode: value } } })
const filter = key => ({ currentTarget: { dataset: { key } } })
const transpile = path => ts.transpileModule(fs.readFileSync(path, 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText

function compilePage(page, directory = 'pages') {
  const devTools = '/Applications/wechatwebdevtools.app/Contents/Resources/app.asar.unpacked/node_modules/wcc-exec/wcc'
  const platform = { darwin: 'mac', linux: 'linux', win32: 'windows' }[process.platform]
  const bundled = `miniprogram-compiler/bin/${platform}/wcc${process.platform === 'win32' ? '.exe' : ''}`
  const compiler = process.env.WXML_COMPILER ||
    (process.platform === 'darwin' && fs.existsSync(devTools) ? devTools : require.resolve(bundled))
  if (process.platform !== 'win32') {
    const mode = fs.statSync(compiler).mode & 0o777
    if (!(mode & 0o100)) fs.chmodSync(compiler, mode | 0o100)
  }
  const file = `${page}.wxml`
  const view = { window: {}, console }
  const compiled = execFileSync(compiler, [file], {
    cwd: path.join(__dirname, '../miniprogram', directory, page), encoding: 'utf8',
  })
  vm.runInNewContext(compiled, view)
  return view.$gwx(file)
}

function findNode(node, predicate) {
  if (predicate(node)) return node
  for (const child of node.children || []) {
    const match = findNode(child, predicate)
    if (match) return match
  }
}

const renderEmptyState = compilePage('empty-state', 'components')
function textOf(node) {
  if (typeof node === 'string') return node
  if (node.tag === 'wx-empty-state') return textOf(renderEmptyState(node.attr))
  return node.children.map(textOf).join('')
}

async function main() {
  let map, collections
  const statsPending = []
  let session = null
  let sync
  let syncCalls = 0
  let prefetch = null
  const redirects = []
  const navigations = []
  const toasts = []
  let stale = false
  let externalContext = null
  let savedScrollTop = 0
  let viewport
  let deferMeasurement = false
  const measurements = []
  let restoreTimers
  const scrolls = []
  let stoppedPulls = 0
  let keyboardDismissals = 0
  let now = Date.parse('2026-11-20T12:00:00+08:00')
  class Clock extends Date {
    constructor(...args) { super(...(args.length ? args : [now])) }
    static now() { return now }
  }
  let networkType = 'wifi'
  const wx = {
    getNetworkType: ({ success }) => success?.({ networkType }),
    showToast: ({ title }) => toasts.push(title),
    reLaunch: ({ url }) => redirects.push(url),
    navigateTo: ({ url }) => navigations.push(url),
    stopPullDownRefresh: () => { stoppedPulls++ },
    hideKeyboard: () => { keyboardDismissals++ },
    pageScrollTo: ({ scrollTop, selector }) => {
      scrolls.push(selector ?? scrollTop)
      if (viewport) viewport.scrollTop = scrollTop
    },
    createSelectorQuery: () => ({
      selectAll(selector) {
        this.selector = selector
        assert.ok(['.reel-stream .scene', '#feed-photo-album .photo-album__tile'].includes(selector))
        return { boundingClientRect() {} }
      },
      selectViewport: () => ({ scrollOffset() {} }),
      exec(callback) {
        const cards = viewport?.cards() || []
        if (cards.length) assert.equal(this.selector, cards[0].dataset.photoKey ? '#feed-photo-album .photo-album__tile' : '.reel-stream .scene')
        const layout = viewport ? [cards, { scrollTop: viewport.scrollTop }] : []
        if (deferMeasurement) measurements.push((result = layout) => callback(result))
        else callback(layout)
      },
    }),
  }
  const bootModules = {
    '../app': { getAppInstance: () => ({ waitBoot: async () => {}, redirectToSetup: () => wx.reLaunch({ url: '/pages/setup/setup' }) }) },
    './session': {
      getSession: () => session,
      syncSession: async () => {
        syncCalls++
        session = await sync.promise
        return session
      },
    },
  }
  const boot = {}
  vm.runInNewContext(transpile('miniprogram/services/page-boot.ts'), { require: id => bootModules[id], exports: boot, wx })
  const ready = { status: 'ready', coupleId: 'space', role: 'B', couple: { startDate: '2020-01-01' } }
  const tags = {}
  vm.runInNewContext(transpile('miniprogram/utils/tags.ts'), { exports: tags })
  const date = {}
  vm.runInNewContext(transpile('miniprogram/services/date.ts'), { exports: date, Date: Clock })
  const placeLabels = {}
  vm.runInNewContext(transpile('miniprogram/utils/place-labels.ts'), { exports: placeLabels })
  const embeddedMapSource = transpile('miniprogram/subpages/map/components/embedded-map/embedded-map.ts')
  const renderEmbeddedMap = compilePage('embedded-map', 'subpages/map/components')
  const modules = {
    '../../utils/place-labels': placeLabels,
    '../../services/page-boot': boot,
    '../../services/session': {
      getSession: () => session,
      captureCoupleWriteSession: () => {
        const captured = session
        return { getCurrent: () => session === captured ? session : null }
      },
    },
    '../../services/date': date,
    '../../services/store': {
      hideAutomaticCheckins: page => page,
      listMomentsPage: nextPage,
      getIdentity: () => {
        assert.equal(session?.status, 'ready', 'identity requires an active session')
        return { role: session.role }
      },
      getCouple: () => session?.couple,
      getMomentsBriefStats: async () => ({ total: 40 }), getOnThisDayMoments: async () => [],
      getOldestRecapYear: async () => null,
      listMapPlaces: () => (map = deferred()).promise,
      listMomentCollections: () => (collections = deferred()).promise,
      getMomentsStats: (year, month, recapSameDay) => {
        const task = deferred()
        statsPending.push({ year, month, recapSameDay, ...task })
        return task.promise.then(stats => ({ year, month, ...stats }))
      },
    },
    '../../utils/tags': tags,
    '../../utils/moment-time': { momentDateOf: item => item.momentDate },
    '../../utils/moments-timeline': {
      buildTimelineRows: items => items.map(item => ({
        key: item.id, type: 'moment', scene: {
          id: item.id, layout: item.images?.length ? 'cinema' : 'signal',
          coverUrl: item.images?.[0], content: item.content, tagLabel: tags.tagLabel(item.tag),
          likedByMe: item.likedByMe ?? false, likeCount: item.likeCount ?? 0,
          commentCount: item.commentCount === null ? null : item.commentCount ?? 0,
        },
      })),
      scenesFromMoments: items => items.map(item => ({ ...item, content: item.content || '', previewImages: [] })),
    },
    '../../services/moments-feed-cache': {
      feedCacheKey: x => JSON.stringify(x),
      invalidateMomentsFeedPrefetch() {},
      takePrefetchedFeed: async () => {
        const feed = prefetch
        prefetch = null
        return feed
      },
    },
    '../../services/moments-list-state': {
      consumeMomentsListStale: () => { const value = stale; stale = false; return value },
      peekMomentsListStale: () => stale,
      takeMomentsContext: () => {
        const context = externalContext
        externalContext = null
        return context
      },
      saveMomentsScrollTop: value => { savedScrollTop = value },
      consumeMomentsScrollTop: () => { const value = savedScrollTop; savedScrollTop = 0; return value },
    },
    '../../services/theme': { getThemeStyle: () => '', getThemeId: () => '', syncTheme() {} },
    '../../utils/haptics': { lightHaptic() {} },
  }
  const source = transpile('miniprogram/pages/moments/moments.ts')
  const recapTimers = new Map()
  const schedule = (callback, delay) => {
    if (delay === 1500) {
      const timer = Symbol()
      recapTimers.set(timer, callback)
      return timer
    }
    if (restoreTimers && delay === 0) restoreTimers.push(callback)
    else return setTimeout(callback, delay).unref()
  }
  const cancelTimer = timer => {
    if (typeof timer === 'symbol') recapTimers.delete(timer)
    else clearTimeout(timer)
  }
  const runRecapWarmup = async page => {
    const timer = page.recapWarmTimer
    const callback = recapTimers.get(timer)
    assert.equal(typeof callback, 'function', '应安排 1.5 秒后的相邻月预热')
    recapTimers.delete(timer)
    callback()
    await tick()
  }
  const newPage = (overrides = {}, pageWx = wx) => {
    let definition
    const pageModules = { ...modules, ...overrides }
    const storeModule = pageModules['../../services/store']
    const mapStoreStub = {
      listMapPlaces: (...args) => storeModule.listMapPlaces(...args),
      getMapPlaceStory: async place => place,
      getSelectedMapPlaceStory: async place => place,
      mapPlaceCoverUrl: () => '',
      rememberMapPlaceCoverFailure: (place, url, prev) => ({ place, failedUrls: [...new Set([url, ...(prev?.failedUrls ?? [])].filter(Boolean))], retry: false }),
      resolveMapPlaceCover: async () => '',
      sameMapPlaceCover: () => false,
    }
    vm.runInNewContext(source, { require: id => id === '../../utils/curated-sheet' ? loadCuratedSheet(pageWx) : overrides[id] ?? modules[id], exports: {}, Page: page => { definition = page }, wx: pageWx, console, Promise, Date: Clock, Math, Number, Error, Set, setTimeout: schedule, clearTimeout: cancelTimer })
    let compDef
    vm.runInNewContext(embeddedMapSource, {
      require: id => {
        if (id === '../../../../services/session') return pageModules['../../services/session']
        if (id === '../../../../utils/haptics') return pageModules['../../utils/haptics']
        if (id === '../../../../utils/place-labels') return placeLabels
        if (id === '../../map-store') return mapStoreStub
        return {}
      },
      exports: {}, Component: comp => { compDef = comp }, wx: pageWx, console, Promise, Date: Clock, Math, Number, Error, Set, Map, setTimeout: schedule, clearTimeout: cancelTimer,
    })
    const embeddedMap = {
      properties: Object.fromEntries(Object.entries(compDef.properties).map(([k, v]) => [k, structuredClone(v.value)])),
      data: structuredClone(compDef.data),
      setData(values, rendered) {
        for (const [key, value] of Object.entries(values)) {
          const fields = key.replace(/\[(\d+)\]/g, '.$1').split('.')
          const field = fields.pop()
          fields.reduce((target, part) => target[part], this.data)[field] = value
        }
        if (rendered) setImmediate(rendered)
      },
      triggerEvent(name, detail) {
        const events = {
          ready: 'onEmbeddedMapReady', placeselect: 'onEmbeddedMapPlaceSelect',
          openfootprint: 'onEmbeddedMapOpenFootprint', openplace: 'onEmbeddedMapOpenPlace',
          openstory: 'onEmbeddedMapOpenStory', recordvisit: 'onEmbeddedMapRecordVisit', compose: 'onTapCompose',
        }
        if (events[name] && typeof definition[events[name]] === 'function') {
          definition[events[name]]({ detail })
        }
      },
      ...compDef.methods,
      _attached: false,
      syncFromHost() {
        const prev = { ...this.properties }
        this.properties.active = definition.data.bootState === 'ready' && definition.data.viewMode === 'map'
        this.properties.themeId = definition.data.themeId
        this.properties.deletedMoments = definition.data.deletedMoments
        this.properties.refreshToken = definition.data.embeddedMapRefreshToken
        this.properties.invalidateToken = definition.data.embeddedMapInvalidateToken
        this.properties.checkToken = definition.data.embeddedMapCheckToken
        this.properties.resetToken = definition.data.embeddedMapResetToken
        this.properties.hideToken = definition.data.embeddedMapHideToken
        this.properties.restorePlaceId = definition.data.embeddedMapRestorePlaceId
        this.properties.restoreToken = definition.data.embeddedMapRestoreToken
        this.properties.mountAttempt = definition.data.embeddedMapAttempt
        if (!this._attached && definition.data.embeddedMapActivated) {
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
    definition.embeddedMap = embeddedMap
    definition.selectComponent = selector => selector === '#embedded-map' ? embeddedMap : null
    definition.setData = function (values, rendered) {
      for (const [key, value] of Object.entries(values)) {
        const fields = key.replace(/\[(\d+)\]/g, '.$1').split('.')
        const field = fields.pop()
        fields.reduce((target, part) => target[part], this.data)[field] = value
      }
      embeddedMap.syncFromHost()
      if (rendered) setImmediate(rendered)
    }
    // Query and pagination scenarios exercise controls with the filter panel expanded.
    definition.data.timelineFiltersOpen = true
    return definition
  }
  const verifyTimelineAuthorFilters = async () => {
    const renderMoments = compilePage('moments')
    const requests = []
    let snapshot
    let generation = 0
    const changeSpace = (role, id) => {
      const memberA = { openid: 'a', nickname: '甲' }
      const memberB = { openid: 'b', nickname: '乙' }
      snapshot = { status: 'ready', role, openid: role === 'A' ? 'a' : 'b', coupleId: id,
        couple: { id, memberA, memberB, startDate: '2025-01-01' } }
      generation++
    }
    const sessionService = {
      getSession: () => snapshot,
      requireSession: () => snapshot,
      coupleId: () => snapshot.coupleId,
      syncSession: async () => (snapshot = { ...snapshot }),
      captureCoupleWriteSession() {
        const version = generation
        return { getCurrent: () => version === generation ? snapshot : null }
      },
    }
    const app = { getAppInstance: () => ({ waitBoot: async () => {} }) }
    const miniWx = { hideKeyboard() {} }
    const load = (file, dependencies, extra = {}) => {
      const exports = {}
      vm.runInNewContext(transpile(`miniprogram/${file}.ts`), {
        exports, require: id => dependencies[id] ?? {}, wx: miniWx, console,
        setTimeout: schedule, clearTimeout: cancelTimer, ...extra,
      })
      return exports
    }
    const cloud = load('services/cloud-api', {}, { wx: { cloud: { callFunction({ name, data }) {
      assert.equal(name, 'ours')
      const { action, payload } = data
      requests.push({ action, payload: { ...payload } })
      assert.equal(action, 'listMoments', '作者筛选只应读取回忆列表')
      const rows = ['A', 'B'].filter(role => !payload.authorFilter ||
        (role === snapshot.role) === (payload.authorFilter === 'me'))
        .map(role => ({ id: `${payload.coupleId}-${role}`, momentDate: '2026-01-01', authorRole: role }))
      return Promise.resolve({ result: { ok: true, data: { items: rows, total: rows.length, hasMore: false } } })
    } } } })
    const store = load('services/store', { './session': sessionService, './cloud-api': cloud, './date': date })
    const feedCache = { feedCacheKey: JSON.stringify, invalidateMomentsFeedPrefetch() {}, takePrefetchedFeed: async () => null }
    const transitions = load('services/moments-list-state', { './moments-feed-cache': feedCache })
    const pageBoot = load('services/page-boot', { '../app': app, './session': sessionService })
    const timeline = newPage({
      '../../services/moments-list-state': transitions, '../../services/session': sessionService,
      '../../services/page-boot': pageBoot, '../../services/moments-feed-cache': feedCache,
      '../../services/store': { ...modules['../../services/store'], getIdentity: store.getIdentity,
        getCouple: store.getCouple, listMomentsPage: store.listMomentsPage,
        listMomentCollections: async () => ({ places: [] }) },
    }, miniWx)
    const dispatch = node => {
      assert.ok(node?.attr?.bindtap, '缺少编译后的点击入口')
      const dataset = Object.fromEntries(Object.entries(node.attr).filter(([key]) => key.startsWith('data-'))
        .map(([key, value]) => [key.slice(5).replace(/-([a-z])/g, (_, letter) => letter.toUpperCase()), value]))
      return timeline[node.attr.bindtap]({ currentTarget: { dataset } })
    }
    const button = author => findNode(renderMoments(timeline.data), node =>
      node.attr?.bindtap === 'onPickTimelineAuthor' && node.attr['data-author'] === author)
    const expectList = (id, author, ids) => {
      assert.deepEqual(requests.splice(0), [{ action: 'listMoments',
        payload: { coupleId: id, limit: 20, skip: 0, cursor: null,
          ...(author ? { authorFilter: author } : { timelineListProjection: true }) } }])
      assert.deepEqual(Array.from(timeline.data.rows, row => row.key), ids)
    }
    try {
      for (const role of ['A', 'B']) {
        const id = `space-${role}`
        changeSpace(role, id)
        await timeline.onShow()
        expectList(id, '', [`${id}-A`, `${id}-B`])
        const filters = () => findNode(renderMoments(timeline.data), node => node.attr?.bindtap === 'onToggleTimelineFilters')
        if (!timeline.data.timelineFiltersOpen) await dispatch(filters())
        assert.equal(filters()?.attr.ariaExpanded, true)
        for (const author of ['me', 'partner']) {
          const entry = button(author)
          assert.ok(entry)
          const expectedRole = author === 'me' ? role : role === 'A' ? 'B' : 'A'
          assert.equal(textOf(entry), expectedRole === 'A' ? '甲' : '乙')
          await dispatch(entry)
          expectList(id, author, [`${id}-${expectedRole}`])
          assert.equal(timeline.data.authorFilter, author)
          const selected = button(author)
          assert.equal(selected?.attr.ariaPressed, true)
          assert.ok(selected.attr.class.split(/\s+/).includes('is-on'))
          await dispatch(selected)
          expectList(id, '', [`${id}-A`, `${id}-B`])
        }
        timeline.onHide()
      }

      await timeline.onShow()
      assert.deepEqual(requests, [], '同一会话回到回忆页应复用列表')
      await dispatch(button('partner'))
      expectList('space-B', 'partner', ['space-B-A'])
      timeline.onHide()
      changeSpace('A', 'space-B')
      await timeline.onShow()
      expectList('space-B', 'partner', ['space-B-B'])
      timeline.onHide()
      changeSpace('A', 'space-C')
      await timeline.onShow()
      expectList('space-C', 'partner', ['space-C-B'])
    } finally {
      timeline.onUnload()
    }
    console.log('回忆页作者筛选专项通过（双角色、清除筛选、同会话返回和跨账号空间，13 次列表读取，0 写入）')
  }
  if (process.argv.includes('--round-369')) return verifyTimelineAuthorFilters()
  if (process.argv.length === 2) await verifyTimelineAuthorFilters()
  if (process.argv.includes('--round-362')) {
    const baseline = process.argv.includes('--baseline')
    const render = compilePage('moments')
    now = Date.parse('2027-01-01T00:00:00+08:00')
    session = ready
    const page = newPage()
    page.pageVisible = true
    const filters = {
      keyword: '桥边', tag: 'travel', authorFilter: 'me', mediaFilter: 'image',
      locationKey: '30,121', locationName: '桥边',
    }
    page.setData({
      bootState: 'ready', timelineDayEnd: '2027-01-01',
      submittedKeyword: filters.keyword, draftKeyword: '未提交草稿',
      filterTag: filters.tag, authorFilter: filters.authorFilter, mediaFilter: filters.mediaFilter,
      locationKey: filters.locationKey, locationName: filters.locationName,
    })
    const find = predicate => findNode(render(page.data), node => predicate(node.attr ?? {}))
    const picker = () => find(attr => attr.bindchange === 'onPickTimelineDay')
    const step = offset => find(attr => attr.bindtap === 'onStepTimelineDay' && attr['data-day-offset'] === offset)
    const dispatch = (node, binding, detail = {}) => {
      assert.ok(node?.attr[binding], `missing compiled ${binding}`)
      const dataset = Object.fromEntries(Object.entries(node.attr).filter(([key]) => key.startsWith('data-'))
        .map(([key, value]) => [key.slice(5).replace(/-([a-z])/g, (_, letter) => letter.toUpperCase()), value]))
      return page[node.attr[binding]]({ currentTarget: { dataset }, detail })
    }
    const pick = (value, control = picker()) => dispatch(control, 'bindchange', { value })
    const settle = async (momentDate, id) => {
      await tick()
      assert.equal(pending.length, 1)
      const { options, resolve } = pending.shift()
      assert.deepEqual(Object.fromEntries([...Object.keys(filters), 'momentDate', 'year', 'month']
        .map(key => [key, options[key]])), { ...filters, momentDate, year: undefined, month: undefined })
      const items = id ? [{ id, momentDate, images: ['synthetic.jpg'] }] : []
      resolve({ items, total: items.length, hasMore: false })
      await tick()
      assert.equal(picker().attr.value, momentDate)
      assert.equal(page.data.draftKeyword, '未提交草稿')
      assert.equal(page.data.empty, !id)
      if (id) assert.ok(find(attr => attr['data-id'] === id))
    }
    try {
      assert.equal(step(-1), undefined)
      assert.equal(step(1), undefined)
      const december = '2026-12-31'
      const january = '2027-01-01'
      pick(december)
      await settle(december, 'december')
      const before = calls.length
      const oldPicker = picker()
      const oldNext = step(1)
      if (baseline) {
        assert.equal(oldNext, undefined)
        pick(january)
      } else dispatch(oldNext, 'bindtap')
      await settle(january)
      const crossing = { steps: baseline ? 2 : 1, requests: calls.length - before, date: picker().attr.value, empty: page.data.empty }
      assert.equal(crossing.requests, 1)
      if (baseline) {
        console.log(`第362轮修前 ${JSON.stringify(crossing)}`)
        return
      }
      const boundaryStart = calls.length
      assert.equal(picker().attr.start, '1970-01-01')
      assert.equal(picker().attr.end, january)
      assert.equal(step(1), undefined, 'today cannot advance to tomorrow')
      dispatch(oldNext, 'bindtap')
      pick('2026-12-30', oldPicker)
      pick('2027-01-02')
      await tick()
      assert.equal(calls.length, boundaryStart)
      assert.equal(picker().attr.value, january)
      dispatch(step(-1), 'bindtap')
      await settle(december, 'december')
      assert.equal(calls.length - boundaryStart, 1)
      const oldPrevious = step(-1)
      pick('1970-01-01')
      await settle('1970-01-01')
      const earliest = calls.length
      assert.equal(step(-1), undefined)
      dispatch(oldPrevious, 'bindtap')
      pick('1969-12-31')
      await tick()
      assert.equal(calls.length, earliest)
      assert.equal(picker().attr.value, '1970-01-01')
      assert.ok(step(1))
      const monthPicker = find(attr => attr.bindchange === 'onPickPlaceMonth')
      dispatch(monthPicker, 'bindchange', { value: '1970-01' })
      await tick()
      assert.equal(pending.length, 1)
      pending.shift().resolve({ items: [], total: 0, hasMore: false })
      await tick()
      assert.equal(step(-1), undefined)
      assert.equal(step(1), undefined)
      assert.ok(find(attr => attr.bindtap === 'onStepTimelineMonth'))
      console.log(`第362轮修后 ${JSON.stringify({ ...crossing, returnRequests: 1, rejectedRequests: 0, monthMode: true })}`)
    } finally {
      page.onUnload()
    }
    return
  }
  const verifySearchCardTag = async () => {
    const baseline = process.argv.includes('--baseline')
    const render = compilePage('moments')
    session = ready
    const page = newPage()
    const find = predicate => findNode(render(page.data), node => predicate(node.attr ?? {}))
    const control = (binding, handler) => find(attr => attr[binding] === handler)
    const dispatch = (node, binding = 'bindtap', detail = {}) => {
      assert.ok(node?.attr[binding], `missing compiled ${binding}`)
      const dataset = Object.fromEntries(Object.entries(node.attr).filter(([key]) => key.startsWith('data-'))
        .map(([key, value]) => [key.slice(5).replace(/-([a-z])/g, (_, letter) => letter.toUpperCase()), value]))
      return page[node.attr[binding]]({ currentTarget: { dataset }, detail })
    }
    const enter = value => dispatch(control('bindinput', 'onSearchInput'), 'bindinput', { value })
    const respond = async (filters, items) => {
      await tick()
      assert.equal(pending.length, 1)
      const { options, resolve, reject } = pending.shift()
      const { skip, limit, cursor, knownTotal, expectedTimelineVersion, fresh, timelineListProjection, ...actual } = options
      assert.equal(timelineListProjection, Object.keys(filters).length ? undefined : true)
      assert.equal(skip, 0)
      assert.deepEqual(JSON.parse(JSON.stringify(actual)), filters)
      if (items) resolve({ items, total: items.length, hasMore: false })
      else reject(new Error('synthetic offline error'))
      await tick()
    }
    const original = { id: 'bridge', tag: 'travel', momentDate: '2026-11-20', content: '桥边散步', images: ['synthetic.jpg'] }
    const partner = { ...original, id: 'mountain', content: '山顶日出' }
    const tag = () => control('catchtap', 'onOpenSearchCardTag')
    const startNavigations = navigations.length
    try {
      sync = deferred()
      const shown = page.onShow()
      sync.resolve(ready)
      await respond({}, [original, partner])
      await shown
      assert.equal(tag(), undefined, 'ordinary timeline keeps static tags')
      enter('桥边')
      dispatch(control('bindconfirm', 'onSearchConfirm'), 'bindconfirm')
      await respond({ keyword: '桥边' }, [original])
      enter('未提交的新词')
      page.onPageScroll({ scrollTop: 480 })
      const open = tag()
      console.log(`第377轮搜索卡片主题直达 ${Number(Boolean(open))}/1`)
      if (baseline) {
        assert.equal(open, undefined)
        assert.ok(find(attr => attr.class?.split(/\s+/).includes('scene__tag')))
        return
      }
      assert.equal(open.tag, 'wx-button')
      assert.equal(open.attr.ariaLabel, '查看「旅行」主题回忆')
      const before = calls.length
      dispatch(open, 'catchtap')
      dispatch(open, 'catchtap')
      await respond({ tag: 'travel' })
      assert.equal(calls.length - before, 1)
      assert.ok(control('bindtap', 'onReturnToCollectionSearch'))
      dispatch(control('bindtap', 'onRetry'))
      await respond({ tag: 'travel' }, [original, partner])
      assert.equal(calls.length - before, 2)
      assert.equal(navigations.length, startNavigations, 'theme shortcut does not open the card detail')
      dispatch(find(attr => attr['data-id'] === partner.id && attr.bindtap === 'onTapScene'))
      const detail = new URL(navigations.at(-1), 'https://test.invalid')
      assert.equal(navigations.length, startNavigations + 1)
      assert.equal(detail.searchParams.get('id'), partner.id)
      assert.deepEqual(JSON.parse(detail.searchParams.get('filters')), { tag: 'travel' })
      page.onHide()
      sync = deferred()
      const reshown = page.onShow()
      sync.resolve(ready)
      await reshown
      assert.equal(page.data.filterTag, 'travel')
      assert.equal(calls.length - before, 2, 'detail return reuses the theme list')
      page.onPageScroll({ scrollTop: 0 })
      const back = control('bindtap', 'onReturnToCollectionSearch')
      dispatch(back)
      await respond({ keyword: '桥边' }, [original])
      await tick()
      assert.equal(page.data.submittedKeyword, '桥边')
      assert.equal(page.data.draftKeyword, '未提交的新词')
      assert.equal(page.data.filterTag, '')
      assert.equal(page.data.searchResultCount, 1)
      assert.equal(scrolls.at(-1), 480)
      assert.equal(control('bindtap', 'onReturnToCollectionSearch'), undefined)
      dispatch(open, 'catchtap')
      dispatch(back)
      await tick()
      assert.equal(calls.length - before, 3)
      assert.ok(tag())
      console.log('第377轮主题回看 2 条，打开另一条原文后返回原查询、未提交输入和 480 px；首读、重试和回查找各读 1 次，原文返页及旧事件读 0 次')
    } finally {
      page.onUnload()
    }
  }
  if (process.argv.includes('--round-377')) return verifySearchCardTag()
  const round192SearchReturn = async (render, scenario) => {
    session = ready
    const page = newPage()
    const find = predicate => findNode(render(page.data), node => predicate(node.attr ?? {}))
    const button = (handler, matches = () => true) => find(attr => attr.bindtap === handler && matches(attr))
    const dispatch = (node, binding = 'bindtap', detail = {}) => {
      assert.ok(node?.attr[binding], `missing compiled ${binding}`)
      const dataset = Object.fromEntries(Object.entries(node.attr).filter(([key]) => key.startsWith('data-'))
        .map(([key, value]) => [key.slice(5).replace(/-([a-z])/g, (_, letter) => letter.toUpperCase()), value]))
      return page[node.attr[binding]]({ currentTarget: { dataset }, detail })
    }
    const enter = value => dispatch(find(attr => attr.bindinput), 'bindinput', { value })
    let currentSession = ready
    const show = () => {
      sync = deferred()
      const shown = page.onShow()
      sync.resolve(currentSession)
      return shown
    }
    const take = async (scope, offset = 0) => {
      await tick()
      assert.equal(pending.length, 1)
      const request = pending.shift()
      const { skip, limit, cursor, knownTotal, expectedTimelineVersion, fresh, timelineListProjection, ...filters } = request.options
      assert.equal(timelineListProjection, Object.keys(scope).length ? undefined : true)
      assert.equal(skip, offset)
      assert.deepEqual(JSON.parse(JSON.stringify(filters)), scope)
      return request
    }
    const respond = (request, items) => {
      const { skip, limit } = request.options
      const end = skip + limit
      const hasMore = items.length > end
      request.resolve({ items: items.slice(skip, end), total: items.length, hasMore,
        nextCursor: hasMore ? { id: items[end - 1].id, date: items[end - 1].momentDate } : undefined })
    }
    const match = i => ({ id: `weekend-${i}`, momentDate: '2026-11-20', content: `周末 ${i}`,
      tag: 'travel', images: ['https://test.invalid/weekend.jpg'] })
    const items = Array.from({ length: 40 }, (_, i) => match(i))
    const scope = { keyword: '周末', tag: 'travel', mediaFilter: 'image' }
    const shown = show()
    respond(await take({}), items)
    await shown
    dispatch(button('onPickFilter', attr => attr['data-key'] === 'travel'))
    respond(await take({ tag: 'travel' }), items)
    await tick()
    dispatch(button('onTogglePhotos'))
    respond(await take({ tag: 'travel', mediaFilter: 'image' }), items)
    await tick()
    enter(scope.keyword)
    dispatch(find(attr => attr.bindconfirm === 'onSearchConfirm'), 'bindconfirm')
    respond(await take(scope), items)
    await tick()
    const more = dispatch(button('onRetryMore'))
    respond(await take(scope, 20), items)
    await more
    const nodes = () => find(attr => attr.class?.split(/\s+/).includes('reel-stream'))?.children.filter(node => node.attr?.class?.startsWith('scene scene--')) ?? []
    viewport = {
      scrollTop: 2550,
      cards() {
        return nodes().map((node, index) => {
          const top = index * 100 - this.scrollTop
          return { dataset: { id: node.attr['data-id'] }, top, bottom: top + 100 }
        })
      },
    }
    const anchorTop = () => viewport.cards().find(card => card.dataset.id === 'weekend-25')?.top ?? null
    const originalTop = anchorTop()
    assert.equal(originalTop, -50)
    const draft = ' 还没提交的夜景 '
    enter(draft)
    page.onPageScroll({ scrollTop: viewport.scrollTop })
    dispatch(button('onSwitchView', attr => attr['data-mode'] === 'collections'))
    collections.resolve({ tags: [{ key: 'daily', label: '日常', count: 1 }], places: [] })
    await tick()
    page.onPageScroll({ scrollTop: viewport.scrollTop = 0 })
    dispatch(button('onTapCollectionTag', attr => !attr['data-media-filter']))
    respond(await take({ tag: 'daily' }), [{ ...match('album'), tag: 'daily' }])
    await tick()
    assert.equal(nodes().length, 1)

    const firstRead = calls.length
    dispatch(button('onReturnToCollectionSearch'))
    const switchTab = mode => dispatch(button('onSwitchView', attr => attr['data-mode'] === mode))
    const failedLimits = []
    let retry
    const attempts = scenario === '重复失败' ? 2 : 1
    for (let i = 0; i < attempts; i++) {
      const failed = await take(scope)
      failedLimits.push(failed.options.limit)
      failed.reject(new Error('合成断线'))
      await tick()
      retry = button('onRetry')
      assert.match(textOf(retry), /重试「周末」/)
      assert.equal(nodes().length, 0, 'the album’s other results must not be presented as search matches')
      assert.equal(find(attr => attr.bindinput).attr.value, draft)
      if (i + 1 < attempts) dispatch(retry)
    }
    let retryDone
    if (scenario === '换空间') {
      page.onHide()
      const beforeSwitch = viewport.scrollTop
      currentSession = { ...ready, coupleId: 'other-synthetic-space' }
      const reopened = show()
      const request = await take(scope)
      const countBefore = scrolls.length
      respond(request, [{ ...match('different-space') }])
      await reopened
      await tick()
      const observed = { limit: request.options.limit, ids: nodes().map(node => node.attr['data-id']),
        scrolls: scrolls.length - countBefore, beforeSwitch, scrollTop: viewport.scrollTop }
      console.log(`第192轮合成换空间 ${JSON.stringify(observed)}`)
      page.onUnload()
      viewport = undefined
      assert.deepEqual(observed, { limit: 20, ids: ['weekend-different-space'], scrolls: 0, beforeSwitch: 0, scrollTop: 0 })
      return
    }
    if (scenario === '合辑标签往返') {
      switchTab('collections')
      page.onPageScroll({ scrollTop: viewport.scrollTop = 70 })
      switchTab('timeline')
      await tick()
      assert.equal(pending.length, 0, 'the failed search still waits for explicit retry')
      retry = button('onRetry')
      assert.match(textOf(retry), /重试「周末」/)
    }
    if (scenario === '再次浏览合辑') {
      switchTab('collections')
      dispatch(button('onTapCollectionTag', attr => !attr['data-media-filter']))
      respond(await take({ tag: 'daily' }), [{ ...match('other-album'), tag: 'daily' }])
      await tick()
      assert.equal(nodes().length, 1)
      retryDone = dispatch(button('onReturnToCollectionSearch'))
    } else if (scenario === '滚动后前台自动重试') {
      page.onPageScroll({ scrollTop: viewport.scrollTop = 200 })
      page.onHide()
      retryDone = show()
    } else {
      retryDone = dispatch(retry)
    }
    const recovered = await take(scope)
    dispatch(retry)
    await tick()
    const pendingDuplicates = pending.length
    const scrollCount = scrolls.length
    // A new result moved the original card down, and the last result was removed.
    const updated = [match('new'), ...items.slice(0, -1)]
    if (scenario === '主动滚动') page.onPageScroll({ scrollTop: viewport.scrollTop = 200 })
    if (scenario === '后台收到成功回执') page.onHide()
    if (scenario === '换标签') {
      dispatch(button('onPickFilter', attr => attr['data-key'] === 'daily'))
      const replacement = await take({ ...scope, tag: 'daily' })
      respond(replacement, [{ ...match('daily'), tag: 'daily' }])
      await tick()
    }
    respond(recovered, updated)
    await retryDone
    if (scenario === '后台收到成功回执') {
      assert.equal(scrolls.length, scrollCount, 'never scroll a hidden page')
      await show()
    }
    await new Promise(resolve => setTimeout(resolve, 0))
    const status = find(attr => attr.class?.split(/\s+/).includes('search-status'))
    const draftNotice = button('onRestoreSearchInput')
    const measured = {
      restoreAndRetryReads: calls.length - firstRead, retryLimit: recovered.options.limit,
      cards: nodes().length, originalTop, recoveredTop: anchorTop(), draft: find(attr => attr.bindinput).attr.value,
      tagSelected: button('onPickFilter', attr => attr['data-key'] === (scenario === '换标签' ? 'daily' : 'travel')).attr.ariaChecked,
      photosSelected: button('onTogglePhotos').attr.ariaPressed, resultStatus: textOf(status), draftNotice: textOf(draftNotice),
      pendingDuplicates, scrolls: scrolls.length - scrollCount, failedLimits,
    }
    console.log(`第192轮合辑回查找断线重试 / ${scenario}（编译 WXML / 合成视口）${JSON.stringify(measured)}`)
    if (scenario === '换标签') assert.deepEqual(nodes().map(node => node.attr['data-id']), ['weekend-daily'])
    page.onUnload()
    viewport = undefined
    const moved = ['主动滚动', '滚动后前台自动重试'].includes(scenario)
    assert.deepEqual(measured, {
      restoreAndRetryReads: ['重复失败', '换标签', '再次浏览合辑'].includes(scenario) ? 3 : 2,
      retryLimit: 40, cards: scenario === '换标签' ? 1 : 40, originalTop: -50,
      recoveredTop: scenario === '换标签' ? null : moved ? 2400 : -50,
      draft, tagSelected: true, photosSelected: true, resultStatus: '当前显示「周末」的结果', draftNotice: '恢复原词',
      pendingDuplicates: 0, scrolls: scenario === '换标签' || moved ? 0 : 1,
      failedLimits: scenario === '重复失败' ? [40, 40] : [40],
    })
  }
  const round192 = async render => {
    for (const scenario of ['重试成功', '重复失败', '主动滚动', '换标签', '合辑标签往返', '再次浏览合辑',
      '换空间', '滚动后前台自动重试', '后台收到成功回执']) {
      await round192SearchReturn(render, scenario)
    }
  }
  if (process.argv.includes('--round-192')) return round192(compilePage('moments'))

  const round204 = async render => {
    const failures = []
    const scenarios = ['有结果', '加载和断线', '零结果', '仅输入未提交']
    for (const scenario of scenarios) {
      try {
        session = ready
        const page = newPage()
        const find = predicate => findNode(render(page.data), node => predicate(node.attr ?? {}))
        const button = handler => find(attr => attr.bindtap === handler)
        const dispatch = (node, binding = 'bindtap', detail = {}) => {
          assert.ok(node?.attr[binding], `missing compiled ${binding}`)
          const dataset = Object.fromEntries(Object.entries(node.attr).filter(([key]) => key.startsWith('data-'))
            .map(([key, value]) => [key.slice(5).replace(/-([a-z])/g, (_, letter) => letter.toUpperCase()), value]))
          return page[node.attr[binding]]({ currentTarget: { dataset }, detail })
        }
        const input = () => find(attr => attr.bindinput === 'onSearchInput')
        const searchField = () => find(attr => attr.class?.split(/\s+/).includes('search-bar__field'))
        const enter = value => {
          if (searchField().attr.hidden) dispatch(button('onToggleSearchBar'))
          assert.equal(searchField().attr.hidden, false)
          dispatch(input(), 'bindinput', { value })
        }
        const content = attrClass => {
          const node = find(attr => attr.class?.split(/\s+/).includes(attrClass))
          return node ? textOf(node) : null
        }
        const take = async (keyword, tag) => {
          await tick()
          assert.equal(pending.length, 1)
          const request = pending.shift()
          assert.deepEqual([request.options.keyword, request.options.tag], [keyword, tag])
          return request
        }
        const results = (...ids) => ({ items: ids.map(id => ({ id, momentDate: '2026-11-20', content: id })), total: ids.length, hasMore: false })
        const sceneIds = node => {
          const attrs = node.attr
          if (attrs?.bindtap === 'onTapScene' && attrs['data-feed-scene-revision'] !== undefined) return [attrs['data-id']]
          return (node.children ?? []).flatMap(sceneIds)
        }
        const cards = () => Array.from(sceneIds(render(page.data)))
        const restore = async value => {
          const start = calls.length
          enter(value)
          const control = button('onRestoreSearchInput')
          if (control) dispatch(control)
          await tick()
          return { tag: control?.tag ?? null, label: control ? textOf(control) : null, ariaLabel: control?.attr.ariaLabel ?? null,
            input: input().attr.value, submitted: page.data.submittedKeyword, reads: calls.length - start, cards: cards(),
            searchButton: Boolean(button('onSearchConfirm')), draftNotice: Boolean(content('search-draft__notice')) }
        }
        const expected = (keyword, ids) => ({ tag: 'wx-button', label: keyword ? '恢复原词' : '',
          ariaLabel: keyword ? '恢复已提交的关键词' : '清空未提交的搜索输入', input: keyword,
          submitted: keyword, reads: 0, cards: ids, searchButton: false, draftNotice: false })
        sync = deferred()
        const shown = page.onShow()
        sync.resolve(ready)
        ;(await take(undefined)).resolve(results('全部回忆'))
        await shown
        dispatch(find(attr => attr.bindtap === 'onPickFilter' && attr['data-key'] === 'travel'))
        ;(await take(undefined, 'travel')).resolve(results('旅行回忆'))
        await tick()

        let actual, wanted
        if (scenario === '仅输入未提交') {
          actual = await restore(' 旅行计划 ')
          wanted = expected('', ['旅行回忆'])
        } else {
          enter(' 周末 ')
          dispatch(find(attr => attr.bindconfirm === 'onSearchConfirm'), 'bindconfirm')
          const query = await take('周末', 'travel')
          if (scenario === '加载和断线') {
            enter('下一个搜索')
            const duringRead = content('search-status')
            const waiting = await restore('下一个搜索')
            query.reject(new Error('合成超时'))
            await tick()
            const failed = await restore('')
            const retry = button('onRetry')
            const retryText = textOf(retry)
            const start = calls.length
            const retrying = dispatch(retry)
            ;(await take('周末', 'travel')).resolve(results('周末回忆'))
            await retrying
            actual = { duringRead, waiting, failed, retryText, retryReads: calls.length - start, result: cards() }
            wanted = { duringRead: '正在搜索「周末」', waiting: expected('周末', []), failed: expected('周末', []),
              retryText: '合成超时重试「周末」', retryReads: 1, result: ['周末回忆'] }
          } else {
            const ids = scenario === '有结果' ? ['周末回忆'] : []
            query.resolve(results(...ids))
            await tick()
            const restored = await restore(ids.length ? ' 旅行计划 ' : '')
            enter('第一份输入')
            const staleRestore = button('onRestoreSearchInput')
            enter(' 更新的草稿 ')
            const notice = textOf(button('onRestoreSearchInput'))
            if (staleRestore) dispatch(staleRestore)
            const afterStaleTap = input().attr.value
            const root = ids.length ? find(attr => attr.class === 'moments-context') : find(attr => attr.class?.split(/\s+/).includes('empty-stage'))
            const clear = findNode(root, node => node.attr?.bindtap === 'onClearSearch')
            const resultStatus = ids.length ? content('search-status') : textOf(root).match(/没有符合条件的回忆.*?关键词 · 周末/)?.[0]
            const start = calls.length
            dispatch(clear)
            dispatch(clear)
            ;(await take(undefined, 'travel')).resolve(results(...(ids.length ? ['旅行回忆'] : [])))
            await tick()
            actual = { restored, notice, afterStaleTap, clearTag: clear.tag, clearReads: calls.length - start,
              input: input().attr.value, submitted: page.data.submittedKeyword, resultStatus,
              result: cards(), noMatch: Boolean(content('empty-stage')) }
            wanted = { restored: expected('周末', ids), notice: '恢复原词', afterStaleTap: ' 更新的草稿 ',
              clearTag: 'wx-button', clearReads: 1, input: ' 更新的草稿 ', submitted: '',
              resultStatus: ids.length ? '当前显示「周末」的结果' : '没有符合条件的回忆标签 · 旅行清除标签 ×关键词 · 周末',
              result: ids.length ? ['旅行回忆'] : [], noMatch: !ids.length }
          }
        }
        page.onUnload()
        console.log(`第204轮编译 WXML / ${scenario} ${JSON.stringify(actual)}`)
        assert.deepStrictEqual(actual, wanted)
      } catch (error) {
        failures.push(new Error(scenario, { cause: error }))
      }
    }
    console.log(`第204轮搜索定向 ${scenarios.length - failures.length}/${scenarios.length} 通过，${failures.length} 失败`)
    if (failures.length) throw new AggregateError(failures, '第204轮搜索定向失败')
  }
  if (process.argv.includes('--round-204')) return round204(compilePage('moments'))

  const cloudSearchCases = async (render, { hintOnly = false, emptyFiltersOnly = false, failedFiltersOnly = false } = {}) => {
    const requests = []
    const cloudApi = {}
    vm.runInNewContext(transpile('miniprogram/services/cloud-api.ts'), {
      exports: cloudApi, setTimeout, clearTimeout, console,
      wx: { cloud: { callFunction({ name, data }) {
        assert.equal(name, 'ours')
        const response = deferred()
        requests.push({ ...data, ...response })
        return response.promise
      } } },
    })
    const store = {}
    const storeModules = { './cloud-api': cloudApi, './date': date, './session': { coupleId: () => ready.coupleId } }
    vm.runInNewContext(transpile('miniprogram/services/store.ts'), {
      exports: store, require: id => storeModules[id] ?? {},
    })
    const pageStore = modules['../../services/store']
    const previousList = pageStore.listMomentsPage
    pageStore.listMomentsPage = store.listMomentsPage
    session = ready
    const readyPage = (data = {}) => {
      const page = newPage()
      page.pageVisible = true
      page.setData({ bootState: 'ready', ...data })
      page.syncTimelineDay(date.todayKey())
      return page
    }
    let page = readyPage()
    const find = predicate => findNode(render(page.data), node => predicate(node.attr ?? {}))
    const picker = () => find(attr => attr.bindchange === 'onPickPlaceMonth')
    const button = (handler, matches = () => true) => find(attr => attr.bindtap === handler && matches(attr))
    const step = offset => button('onStepTimelineMonth', attr => attr['data-month-offset'] === offset)
    const clearMonth = () => find(attr => attr.class?.includes('month-filter__clear'))
    const dispatch = (node, binding = 'bindtap', detail = {}) => {
      assert.ok(node?.attr[binding], `missing compiled ${binding}`)
      const dataset = Object.fromEntries(Object.entries(node.attr).filter(([key]) => key.startsWith('data-'))
        .map(([key, value]) => [key.slice(5).replace(/-([a-z])/g, (_, letter) => letter.toUpperCase()), value]))
      return page[node.attr[binding]]({ currentTarget: { dataset }, detail })
    }
    const enter = value => dispatch(find(attr => attr.bindinput), 'bindinput', { value })
    const pick = (value, node = picker()) => dispatch(node, 'bindchange', { value })
    const fixtures = [
      { id: 'june-text', momentDate: '2026-06-12', content: '桥边散步' },
      { id: 'june-photo', momentDate: '2026-06-10', content: '桥边落日', images: ['june.jpg'] },
      { id: 'july-photo', momentDate: '2026-07-09', content: '桥边野餐', images: ['july.jpg'] },
      { id: 'july-text', momentDate: '2026-07-04', content: '桥边看雨' },
      { id: 'july-other', momentDate: '2026-07-01', content: '在家看书' },
    ]
    const take = async (keyword, month, filters = {}) => {
      await tick()
      assert.equal(requests.length, 1)
      const request = requests.shift()
      assert.equal(request.action, keyword ? 'searchMoments' : 'listMoments')
      assert.deepStrictEqual({ ...request.payload }, {
        ...(keyword ? { keyword, searchListProjection: true } :
          !month && !Object.keys(filters).length ? { timelineListProjection: true } : {}),
        ...(month ? { year: 2026, month } : {}),
        ...filters, coupleId: ready.coupleId, limit: 20, skip: 0, cursor: null,
      })
      return request
    }
    const resolve = async ({ payload, resolve }, ids) => {
      const { keyword, year, month, momentDate, locationKey, mediaFilter, tag, authorFilter } = payload
      const items = fixtures.filter(item => (!keyword || item.content.includes(keyword)) &&
        (!momentDate || item.momentDate === momentDate) &&
        (!month || item.momentDate.startsWith(`${year}-${String(month).padStart(2, '0')}`)) &&
        (!locationKey || item.locationKey === locationKey) && (!mediaFilter || item.images?.length) &&
        (!authorFilter || item.authorRole === (authorFilter === 'me' ? ready.role : ready.role === 'A' ? 'B' : 'A')) &&
        (!tag || item.tags?.includes(tag)))
      resolve({ result: { ok: true, data: { items, total: items.length, hasMore: false } } })
      await tick()
      assert.deepStrictEqual(Array.from(page.data.rows, row => row.key), ids)
    }
    const finish = async (keyword, month, ids) => resolve(await take(keyword, month), ids)
    const crossMonthIds = ['june-text', 'june-photo', 'july-photo', 'july-text']
    const testEmptyFilters = async () => {
      const controls = () => {
        const empty = find(attr => attr.class?.split(/\s+/).includes('empty-stage'))
        const actions = []
        if (empty) findNode(empty, node => {
          if (node.attr?.bindtap === 'onRelaxEmptySearch') actions.push(node)
          return false
        })
        return actions
      }
      const base = { locationKey: '30,121', locationName: '桥边', tag: 'travel', momentDate: '2026-07-09' }
      const complete = async (request, items = []) => {
        request.resolve({ result: { ok: true, data: { items, total: items.length, hasMore: false } } })
        await tick()
      }
      const submit = async (data, filters) => {
        page.onUnload()
        page = readyPage(data)
        enter(' 桥边 ')
        dispatch(find(attr => attr.bindconfirm === 'onSearchConfirm'), 'bindconfirm')
        await complete(await take('桥边', undefined, filters))
        enter('未提交草稿')
      }
      const mediaCases = [
        ['voice', '语音'], ['video', '视频'], ['image', '只看照片'], ['live', '实况'],
      ]
      let actionRequests = 0
      for (const [mediaFilter, label] of mediaCases) {
        const authorFilter = mediaFilter === 'video' ? 'partner' : 'me'
        const photoAlbum = mediaFilter === 'image' ? { photoAlbum: true } : {}
        const selected = { ...base, mediaFilter, authorFilter, ...photoAlbum }
        const { tag, momentDate, ...location } = base
        const data = { ...location, filterTag: tag, dateDay: momentDate, mediaFilter, authorFilter, photoAlbumMode: Boolean(photoAlbum.photoAlbum) }
        const wanted = [
          ['author', '不限作者', `作者 · ${authorFilter === 'me' ? '我' : 'TA'}`, { ...base, mediaFilter, ...photoAlbum }],
          ['media', mediaFilter === 'image' ? '取消只看照片' : '不限媒体', `媒体 · ${label}`, { ...base, authorFilter }],
        ]
        for (const [kind, , , expected] of wanted) {
          await submit(data, selected)
          const actions = controls()
          const individual = actions.filter(node => node.attr['data-empty-filter'] !== 'author-media')
          if (actionRequests === 0) console.log(`第314轮组合空结果可单独放宽的入口 ${individual.map(textOf).join('、') || '无'}（共 ${individual.length} 个）`)
          assert.equal(individual.length, 2, '日期、地点、标签、关键词同时存在时，空结果应提供两个独立入口')
          const tree = render(page.data)
          for (const [target, caption, activeLabel] of wanted) {
            const row = findNode(tree, node => node.attr?.class?.split(/\s+/).includes('context-filter') && textOf(node).includes(activeLabel))
            assert.ok(row, `空结果缺少 ${activeLabel}`)
            const action = findNode(row, node => node.attr?.['data-empty-filter'] === target)
            assert.ok(action, `${activeLabel} 缺少就地操作`)
            assert.equal(action.attr.bindtap, 'onRelaxEmptySearch')
            assert.equal(textOf(action), caption)
          }
          const action = actions.find(node => node.attr['data-empty-filter'] === kind)
          dispatch(action)
          actionRequests++
          assert.equal(controls().length, 0, '加载中隐藏空结果入口')
          actions.forEach(node => dispatch(node))
          const request = await take('桥边', undefined, expected)
          assert.equal(page.data.draftKeyword, '未提交草稿')
          if (mediaFilter === 'voice' && kind === 'author') {
            request.resolve({ result: { ok: false, error: '合成加载失败' } })
            await tick()
            assert.ok(page.data.loadError)
            assert.equal(controls().length, 0, '失败时隐藏空结果入口')
            actions.forEach(node => dispatch(node))
            await tick()
            assert.equal(requests.length, 0, '失败后的旧按钮不得提交')
            dispatch(button('onRetry'))
            await complete(await take('桥边', undefined, expected))
            assert.equal(controls().length, 1, '重试空结果仅显示仍有效的媒体条件')
            actions.forEach(node => dispatch(node))
          } else {
            await complete(request, [{ id: `${mediaFilter}-${kind}`, momentDate, content: '桥边回忆' }])
            assert.deepStrictEqual(Array.from(page.data.rows, row => row.key), [`${mediaFilter}-${kind}`])
            assert.equal(controls().length, 0)
            actions.forEach(node => dispatch(node))
          }
          await tick()
          assert.equal(requests.length, 0, '迟到按钮不得产生额外请求')
        }
        await submit(data, selected)
        const combined = controls().find(node => node.attr['data-empty-filter'] === 'author-media')
        assert.equal(textOf(combined), '不限作者和媒体')
        dispatch(combined)
        await complete(await take('桥边', undefined, base))
        assert.equal(page.data.draftKeyword, '未提交草稿')
        dispatch(combined)
        await tick()
        assert.equal(requests.length, 0, '联合放宽的旧入口不得再次查询')
      }
      for (const [data, filters, captions] of [
        [{ authorFilter: 'me', mediaFilter: 'video' }, { authorFilter: 'me', mediaFilter: 'video' }, ['不限作者和媒体', '不限作者', '不限媒体']],
        [{ authorFilter: 'partner' }, { authorFilter: 'partner' }, ['不限作者']],
        [{ mediaFilter: 'voice' }, { mediaFilter: 'voice' }, ['不限媒体']],
        [{ mediaFilter: 'image' }, { mediaFilter: 'image' }, ['取消只看照片']],
        [{ dateDay: base.momentDate, filterTag: base.tag, locationKey: base.locationKey }, { momentDate: base.momentDate, tag: base.tag, locationKey: base.locationKey }, []],
      ]) {
        await submit(data, filters)
        assert.deepStrictEqual(controls().map(textOf), captions)
      }
      const empty = find(attr => attr.class?.split(/\s+/).includes('empty-stage'))
      for (const [handler, label] of [
        ['onClearPlaceMonth', '清除日期 ×'], ['onClearContext', '清除地点 ×'],
        ['onPickFilter', '清除标签 ×'], ['onClearSearch', '清除关键词 ×'],
      ]) {
        const entry = findNode(empty, node => node.attr?.bindtap === handler)
        assert.ok(entry, `空结果缺少 ${label}`)
        assert.equal(textOf(entry), label)
      }
      console.log(`第314轮通过：${actionRequests} 次独立清除各发 1 次搜索请求，失败重试 1 次，加载期间及迟到按钮额外请求 0 次；组合与单项入口无重复`)
    }
    const testFailedFilters = async () => {
      const scope = () => find(attr => attr.class?.split(/\s+/).includes('failed-filter-scope'))
      const scopeLabels = () => Array.from(scope()?.children ?? [], textOf)
      const retry = () => button('onRetry')
      const failureLabel = '加载失败'
      const fail = async request => {
        request.resolve({ result: { ok: false, error: '合成查询失败' } })
        await tick()
      }
      const search = value => {
        enter(value)
        dispatch(find(attr => attr.bindconfirm === 'onSearchConfirm'), 'bindconfirm')
      }
      const selected = {
        locationKey: '30,121', locationName: '桥边', tag: 'travel', momentDate: '2026-07-09',
        authorFilter: 'me', mediaFilter: 'voice',
      }
      const { tag, momentDate, ...filters } = selected
      page.setData({ ...filters, filterTag: tag, dateDay: momentDate })
      search('旧关键词')
      const olderFailure = await take('旧关键词', undefined, selected)
      search('更早结果')
      const olderResult = await take('更早结果', undefined, selected)
      search(' 桥边 ')
      const current = await take('桥边', undefined, selected)
      enter('未提交草稿')
      await fail(olderFailure)
      assert.ok(page.data.loading)
      assert.equal(scope(), undefined)
      assert.equal(retry(), undefined)
      await fail(current)
      olderResult.resolve({ result: { ok: true, data: {
        items: [{ id: 'late', momentDate, content: '更早结果' }], total: 1, hasMore: false,
      } } })
      await tick()
      assert.equal(page.data.rows.length, 0)
      const retryButton = retry()
      const location = find(attr => attr.class?.split(' ').includes('timeline-location-filter'))
      const day = find(attr => attr.bindchange === 'onPickTimelineDay')
      const inputNotice = button('onRestoreSearchInput')
      const displayed = {
        summary: scopeLabels(), location: textOf(location), date: textOf(day),
        retry: textOf(retryButton), draft: textOf(inputNotice),
      }
      console.log(`第315轮组合查询失败时的可见文本 ${JSON.stringify(displayed)}`)
      assert.deepStrictEqual(displayed, {
        summary: ['标签 · 旅行', '作者 · 我', '媒体 · 语音'], location: '桥边清除地点 ×', date: '2026-07-09',
        retry: `${failureLabel}重试「桥边」`, draft: '恢复原词',
      })
      dispatch(retryButton)
      dispatch(retryButton)
      assert.equal(scope(), undefined)
      assert.equal(retry(), undefined)
      await resolve(await take('桥边', undefined, selected), [])
      assert.equal(scope(), undefined)
      assert.equal(retry(), undefined)
      assert.equal(page.data.draftKeyword, '未提交草稿')
      assert.equal(page.data.submittedKeyword, '桥边')
      assert.ok(find(attr => attr['data-empty-filter'] === 'author'))
      assert.ok(find(attr => attr['data-empty-filter'] === 'media'))
      dispatch(retryButton)
      await tick()
      assert.equal(requests.length, 0)

      for (const [mediaFilter, caption] of [['video', '媒体 · 视频'], ['live', '媒体 · 实况'], ['image', '只看照片']]) {
        page.onUnload()
        page = readyPage({ authorFilter: 'partner', mediaFilter, dateYear: 2026, dateMonth: 7 })
        const selection = { authorFilter: 'partner', mediaFilter }
        search('桥边')
        const initial = await take('桥边', 7, selection)
        initial.resolve({ result: { ok: true, data: { items: [fixtures[2]], total: 1, hasMore: false } } })
        await tick()
        assert.ok(page.data.rows.length)
        void page.onPullDownRefresh()
        const refresh = await take('桥边', 7, selection)
        assert.equal(scope(), undefined)
        await fail(refresh)
        assert.deepStrictEqual(scopeLabels(), ['作者 · TA', caption])
        assert.equal(textOf(picker()), '2026 年 7 月')
        assert.ok(textOf(retry()).includes('当前显示上次加载的内容重试「桥边」'))
      }

      page.onUnload()
      page = readyPage()
      enter('仅有草稿')
      void page.refresh()
      const unfiltered = await take(undefined, undefined)
      assert.equal(scope(), undefined)
      await fail(unfiltered)
      assert.equal(scope(), undefined)
      assert.equal(textOf(retry()), `${failureLabel}重试`)
      console.log('第315轮通过：组合失败重试 1 次且完整保留查询，重复或迟到点击额外请求 0 次，迟到成功和失败未改写当前状态；月筛选、视频、实况、照片、无筛选及加载态通过')
    }
    try {
      if (failedFiltersOnly) return await testFailedFilters()
      if (emptyFiltersOnly) return await testEmptyFilters()
      const testSearchHint = async () => {
        const locationKey = '30,121'
        Object.assign(fixtures[2], { locationKey, authorRole: 'B', tags: ['travel'] })
        page.setData({ locationKey, filterTag: 'travel', mediaFilter: 'image', authorFilter: 'me', dateDay: '2026-07-09' })
        const scope = { locationKey, tag: 'travel', mediaFilter: 'image', authorFilter: 'me', momentDate: '2026-07-09' }
        sync = deferred()
        const shown = page.onShow()
        sync.resolve(ready)
        await resolve(await take(page.data.submittedKeyword || undefined, undefined, scope), ['july-photo'])
        await shown
        const hint = () => find(attr => attr.class?.split(/\s+/).includes('empty-stage__search-hint'))
        const search = value => {
          enter(value)
          return dispatch(find(attr => attr.bindconfirm === 'onSearchConfirm'), 'bindconfirm')
        }
        search('桥边　野餐')
        assert.equal(hint(), undefined)
        await resolve(await take('桥边　野餐', undefined, scope), [])
        assert.match(textOf(hint()), /只搜其中一个词/)
        enter(' 桥边 ')
        const beforeEdit = scrolls.length
        dispatch(button('onEditEmptySearch'))
        assert.deepStrictEqual(scrolls.slice(beforeEdit), ['#timeline-filter-start'])
        const input = () => find(attr => attr.bindconfirm === 'onSearchConfirm')
        const editTaps = input().attr.focus === true ? 1 : 2
        assert.equal(input().attr.value, ' 桥边 ')
        assert.equal(requests.length, 0)
        dispatch(input(), 'bindconfirm', { value: ' 桥边 ' })
        await resolve(await take('桥边', undefined, scope), ['july-photo'])
        assert.equal(hint(), undefined)
        const staleInput = input()
        const navigationCount = navigations.length
        dispatch(find(attr => attr.bindtap === 'onTapScene' && attr['data-id'] === 'july-photo'))
        assert.equal(navigations.length, navigationCount + 1)
        assert.match(navigations.at(-1), /[?&]id=july-photo(?:&|$)/)
        page.onHide()
        dispatch(staleInput, 'bindinput', { value: '旧键盘输入' })
        dispatch(staleInput, 'bindconfirm', { value: '旧键盘提交' })
        await tick()
        const hiddenReads = requests.splice(0)
        const hiddenKeyword = page.data.submittedKeyword
        for (const request of hiddenReads) request.resolve({ result: { ok: true, data: { items: [], total: 0, hasMore: false } } })
        await tick()
        console.log(`第480批编译 WXML ${JSON.stringify({ editTaps, hiddenReads: hiddenReads.length, hiddenKeyword })}`)
        assert.deepEqual({ editTaps, hiddenReads: hiddenReads.length, hiddenKeyword },
          { editTaps: 1, hiddenReads: 0, hiddenKeyword: '桥边' })
        sync = deferred()
        const returned = page.onShow()
        sync.resolve(ready)
        await returned
        assert.equal(requests.length, 0, 'returning from detail must keep the recovered results without reading again')
        dispatch(staleInput, 'bindinput', { value: '返页后的旧键盘输入' })
        dispatch(staleInput, 'bindconfirm', { value: '返页后的旧键盘提交' })
        await tick()
        assert.equal(requests.length, 0, 'the previous control cannot submit after return')
        assert.equal(input().attr.value, ' 桥边 ')
        assert.equal(page.data.rows[0].key, 'july-photo')
        search('远山')
        await resolve(await take('远山', undefined, scope), [])
        assert.equal(hint(), undefined)
        Object.assign(fixtures[2], { content: '桥边 野餐' })
        search('桥边 野餐')
        await resolve(await take('桥边 野餐', undefined, scope), ['july-photo'])
        assert.equal(hint(), undefined)
        console.log('浏览收尾搜索专项：多词空结果提示、组合条件原样重搜、单词无提示和带空格字面命中均通过')
      }
      if (hintOnly) return await testSearchHint()
      assert.ok(pick('2026-06'))
      await finish(undefined, 6, ['june-text', 'june-photo'])
      const day = () => find(attr => attr.bindchange === 'onPickTimelineDay')
      dispatch(day(), 'bindchange', { value: '2026-07-09' })
      await resolve(await take(undefined, undefined, { momentDate: '2026-07-09' }), ['july-photo'])
      enter('野餐')
      dispatch(find(attr => attr.bindconfirm === 'onSearchConfirm'), 'bindconfirm')
      await resolve(await take('野餐', undefined, { momentDate: '2026-07-09' }), ['july-photo'])
      dispatch(clearMonth())
      await finish('野餐', undefined, ['july-photo'])
      enter(' 桥边 ')
      assert.equal(requests.length, 0)
      dispatch(find(attr => attr.bindconfirm === 'onSearchConfirm'), 'bindconfirm')
      await finish('桥边', undefined, crossMonthIds)
      const initialPicker = picker()
      console.log(`第263轮关键词搜索 命中 ${crossMonthIds.join(', ')}，月份选择器 ${Number(Boolean(initialPicker))}`)
      assert.ok(initialPicker, '仅提交关键词时应出现月份选择器')
      pick('2026-06', initialPicker)
      await finish('桥边', 6, ['june-text', 'june-photo'])
      assert.equal(clearMonth()?.attr.bindtap, 'onClearPlaceMonth')
      assert.ok(step(-1))
      enter('只改草稿')
      const juneNext = step(1)
      dispatch(juneNext)
      const july = await take('桥边', 7)
      dispatch(juneNext)
      pick('2026-08', initialPicker)
      await tick()
      assert.equal(requests.length, 0, '旧月份事件不得发起查询')
      await resolve(july, ['july-photo', 'july-text'])
      pick('2026-08')
      await finish('桥边', 8, [])
      assert.equal(clearMonth()?.attr.bindtap, 'onClearPlaceMonth')
      dispatch(clearMonth())
      await finish('桥边', undefined, crossMonthIds)
      assert.equal(page.data.draftKeyword, '只改草稿')
      assert.ok(picker())
      console.log('第263轮月份切换与空态清除 6 月、7 月分别命中文字和照片，8 月空态清除后恢复跨月结果')

      const oldPicker = picker()
      pick('2026-06')
      const oldJune = await take('桥边', 6)
      const junePicker = picker()
      pick('2026-07')
      const oldJuly = await take('桥边', 7)
      const julyPicker = picker()
      dispatch(button('onClearSearch'))
      assert.ok(picker())
      await finish(undefined, 7, ['july-photo', 'july-text', 'july-other'])
      await resolve(oldJuly, ['july-photo', 'july-text', 'july-other'])
      oldJune.resolve({ result: { ok: false, error: '过期六月错误' } })
      await tick()
      assert.equal(page.data.loadError, '')
      assert.equal(page.data.loading, false)
      assert.equal(page.data.draftKeyword, '只改草稿')
      assert.equal(clearMonth()?.attr.bindtap, 'onClearPlaceMonth')
      dispatch(clearMonth())
      await finish(undefined, undefined, fixtures.map(item => item.id))
      assert.equal(clearMonth(), undefined)
      assert.ok(picker())
      assert.equal(page.data.draftKeyword, '只改草稿')
      console.log('第263轮清除关键词与旧回执 月份保留且可单独移除，过期成功与失败均未覆盖列表')

      const input = find(attr => attr.bindconfirm === 'onSearchConfirm')
      dispatch(input, 'bindconfirm', { value: '桥边' })
      await finish('桥边', undefined, crossMonthIds)
      for (const stalePicker of [oldPicker, junePicker, julyPicker]) pick('2026-08', stalePicker)
      await tick()
      assert.equal(requests.length, 0, '重新提交同词后，旧选择器仍然失效')
      assert.equal(page.data.dateMonth, 0)
      const beforeKeywordCycle = picker()
      dispatch(button('onClearSearch'))
      await finish(undefined, undefined, fixtures.map(item => item.id))
      enter('桥边')
      dispatch(find(attr => attr.bindconfirm === 'onSearchConfirm'), 'bindconfirm')
      await finish('桥边', undefined, crossMonthIds)
      pick('2026-08', beforeKeywordCycle)
      await tick()
      assert.equal(requests.length, 0, '单独切换关键词也会废弃旧选择器')

      dispatch(button('onClearSearch'))
      await finish(undefined, undefined, fixtures.map(item => item.id))
      dispatch(button('onTogglePhotos'))
      const photos = { mediaFilter: 'image' }
      await resolve(await take(undefined, undefined, photos), ['june-photo', 'july-photo'])
      pick('2026-07')
      await resolve(await take(undefined, 7, photos), ['july-photo'])
      dispatch(button('onTogglePhotos'))
      await finish(undefined, 7, ['july-photo', 'july-text', 'july-other'])
      assert.ok(picker())
      assert.ok(step(1))
      assert.equal(clearMonth()?.attr.bindtap, 'onClearPlaceMonth')
      dispatch(clearMonth())
      await finish(undefined, undefined, fixtures.map(item => item.id))

      const locationKey = '30,121'
      fixtures[0].locationKey = fixtures[2].locationKey = locationKey
      fixtures[0].tags = fixtures[2].tags = ['travel']
      page.setData({ locationKey })
      pick('2026-06')
      await resolve(await take(undefined, 6, { locationKey }), ['june-text'])
      dispatch(clearMonth())
      await resolve(await take(undefined, undefined, { locationKey }), ['june-text', 'july-photo'])
      page.setData({ locationKey: '', canReturnToCollections: true, filterTag: 'travel' })
      pick('2026-07')
      await resolve(await take(undefined, 7, { tag: 'travel' }), ['july-photo'])
      dispatch(clearMonth())
      await resolve(await take(undefined, undefined, { tag: 'travel' }), ['june-text', 'july-photo'])

      page.setData({ canReturnToCollections: false, viewMode: 'recap', recapYear: 2026, recapMonth: 8 })
      page.onOpenRecap()
      await finish(undefined, 8, [])
      assert.equal(picker(), undefined)
      assert.equal(find(attr => attr.bindchange === 'onPickPlaceYear')?.attr.end, date.todayKey())
      assert.equal(step(-1), undefined)
      assert.equal(clearMonth()?.attr.bindtap, 'onClearContext')
      assert.ok(button('onReturnToRecapAlbum'))
      dispatch(clearMonth())
      await finish(undefined, undefined, fixtures.map(item => item.id))
      console.log('第263轮兼容边界 照片、地点、主题合辑沿用月份筛选，旧相册日期仍可单独清除')
      console.log('第263轮搜索月份定向通过')

      await testSearchHint()
    } finally {
      page.onUnload()
      pageStore.listMomentsPage = previousList
    }
  }
  if (process.argv.includes('--browse-search-hint')) return cloudSearchCases(compilePage('moments'), { hintOnly: true })
  if (process.argv.includes('--round-263')) return cloudSearchCases(compilePage('moments'))
  if (process.argv.includes('--round-314')) return cloudSearchCases(compilePage('moments'), { emptyFiltersOnly: true })
  if (process.argv.includes('--round-315')) return cloudSearchCases(compilePage('moments'), { failedFiltersOnly: true })

  const markup = fs.readFileSync('miniprogram/pages/moments/moments.wxml', 'utf8')
  const renderMoments = compilePage('moments')
  assert.equal(findNode(renderMoments({ bootState: 'ready', viewMode: 'timeline' }),
    node => node.attr?.bindinput === 'onSearchInput').attr.placeholder, '搜索回忆正文或地点…')
  const hasClass = (node, name) => node.attr?.class?.split(/\s+/).includes(name)
  const findTimelineRetry = tree => findNode(tree, node => hasClass(node, 'err-banner') && node.attr.bindtap === 'onRetry')
  const timelineState = data => {
    const tree = renderMoments(data)
    const branches = [
      ['rows', findNode(tree, node => hasClass(node, 'reel-stream'))],
      ['loading', findNode(tree, node => hasClass(node, 'reel-skeleton'))],
      ['retry', findTimelineRetry(tree)],
      ['empty', findNode(tree, node => hasClass(node, 'empty-stage'))],
    ]
    const mounted = branches.filter(([, node]) => node)
    // A failed refresh keeps the rows visible alongside the retry banner.
    if (mounted[0]?.[0] === 'rows' && mounted[1]?.[0] === 'retry') mounted.pop()
    assert.equal(mounted.length, 1, `rendered timeline branches: ${mounted.map(([state]) => state).join(', ')}`)
    return mounted[0][0]
  }

  const page = newPage()
  assert.equal(timelineState(page.data), 'loading')
  sync = deferred()
  const firstShow = page.onShow()
  await tick()
  assert.equal(syncCalls, 1)
  assert.equal(timelineState(page.data), 'loading')
  sync.reject(new Error('首次连接失败'))
  await firstShow
  assert.equal(timelineState(page.data), 'retry')
  assert.match(page.data.loadError, /连不上/)
  assert.equal(calls.length, 0)
  assert.deepEqual(redirects, [])
  assert.deepEqual(toasts, [])

  sync = deferred()
  const retryBoot = page.onRetry()
  const duplicateRetry = page.onRetry()
  await tick()
  assert.equal(syncCalls, 2)
  assert.equal(timelineState(page.data), 'loading')
  sync.resolve(ready)
  await tick()
  assert.equal(calls.length, 1)
  assert.equal(timelineState(page.data), 'loading')
  pending.shift().resolve({ items: [], total: 0, hasMore: false })
  await Promise.all([retryBoot, duplicateRetry])
  assert.equal(page.data.myRole, 'B')
  assert.equal(page.data.loadError, '')
  assert.equal(timelineState(page.data), 'empty')

  const inactive = newPage()
  session = null
  sync = deferred()
  const inactiveShow = inactive.onShow()
  sync.resolve({ status: 'needsInviteCode', coupleId: null })
  await inactiveShow
  assert.deepEqual(redirects, ['/pages/setup/setup'])
  assert.equal(inactive.data.bootState, 'redirecting')
  assert.equal(inactive.data.loadError, '')
  assert.equal(timelineState(inactive.data), 'loading')
  assert.equal(calls.length, 1)

  const cached = newPage()
  session = ready
  prefetch = result('cached', 2)
  sync = deferred()
  const cachedShow = cached.onShow()
  sync.reject(new Error('会话更新失败'))
  await cachedShow
  assert.equal(cached.data.rows[0].key, 'cached0')
  assert.equal(timelineState(cached.data), 'rows')
  assert.equal(calls.length, 1)
  cached.lastRefreshedAt = 0
  sync = deferred()
  const cachedRefresh = cached.onShow()
  sync.reject(new Error('会话仍离线'))
  await tick()
  pending.shift().reject(new Error('列表连接失败'))
  await cachedRefresh
  assert.equal(cached.data.rows[0].key, 'cached0')
  assert.equal(cached.data.loadError, '列表连接失败')
  assert.equal(timelineState(cached.data), 'rows')
  const retryFeed = cached.onRetry()
  await tick()
  pending.shift().resolve(result('updated', 1))
  await retryFeed
  assert.equal(cached.data.rows[0].key, 'updated0')
  assert.equal(cached.data.loadError, '')
  assert.equal(redirects.length, 1)
  assert.equal(await boot.ensureCloudReady(), true)
  session = null
  assert.equal(await boot.ensureCloudReady(), false)
  assert.match(toasts.at(-1), /连不上/)
  assert.equal(redirects.length, 1)
  session = ready

  page.onSearchInput({ detail: { value: 'A' } }); page.onSearchConfirm(); await tick()
  assert.equal(calls.at(-1).keyword, 'A'); assert.equal(calls.at(-1).skip, 0)
  pending.shift().resolve(result('A', 20, true)); await tick()
  page.onSearchInput({ detail: { value: 'B' } })
  const more = page.loadMore(); assert.equal(calls.at(-1).keyword, 'A'); assert.equal(calls.at(-1).skip, 20)
  pending.shift().resolve(result('A-next', 2)); await more
  page.onSearchConfirm(); await tick()
  assert.equal(calls.at(-1).keyword, 'B'); assert.equal(calls.at(-1).skip, 0)
  assert.equal(page.data.skip, 0); assert.equal(page.data.rows.length, 0)
  pending.shift().resolve(result('B', 1)); await tick()
  assert.equal(page.data.rows[0].key, 'B0')

  page.onPickFilter(filter('travel')); await tick()
  assert.equal(page.data.rows.length, 0); assert.equal(calls.at(-1).tag, 'travel')
  pending.shift().reject(new Error('筛选失败')); await tick()
  assert.equal(page.data.loadError, '筛选失败'); assert.equal(page.data.rows.length, 0)
  page.onRetry(); await tick(); assert.equal(calls.at(-1).tag, 'travel')
  pending.shift().resolve(result('travel', 1)); await tick()
  const refresh = page.refresh(); await tick(); pending.shift().reject(new Error('刷新失败')); await refresh
  assert.equal(page.data.rows[0].key, 'travel0'); assert.equal(page.data.loadError, '刷新失败')
  assert.equal(timelineState(page.data), 'rows')
  assert.match(textOf(findTimelineRetry(renderMoments(page.data))), /刷新失败：刷新失败，当前显示上次加载的内容/)

  page.onSearchInput({ detail: { value: 'old' } }); page.onSearchConfirm(); await tick()
  const old = pending.shift()
  page.onSearchInput({ detail: { value: 'new' } }); page.onSearchConfirm(); await tick()
  pending.shift().resolve(result('new', 1)); await tick()
  old.resolve(result('old', 1)); await tick()
  assert.equal(page.data.rows[0].key, 'new0'); assert.equal(page.data.submittedKeyword, 'new')

  page.onSwitchView(mode('map'))
  page.onSwitchView(mode('collections'))
  map.reject(new Error('过期地图错误')); await tick()
  assert.equal(page.data.secondaryError, ''); assert.equal(page.data.secondaryLoading, true)
  assert.equal(page.embeddedMap.data.loadError, '')
  collections.resolve({ tags: [], places: [] }); await tick()
  assert.equal(page.data.secondaryLoading, false); assert.equal(page.data.secondaryError, '')
  page.onSwitchView(mode('recap')); await tick()
  const recapPage = pending.shift()
  const recapStats = statsPending.shift()
  page.onSwitchView(mode('map'))
  recapPage.reject(new Error('过期回顾错误'))
  recapStats.resolve({ total: 0, countA: 0, countB: 0, placeCount: 0 })
  await tick()
  assert.equal(page.data.secondaryError, ''); assert.equal(page.embeddedMap.data.loading, true)
  map.resolve({ places: [], cities: [] }); await tick()
  assert.equal(page.embeddedMap.data.loading, false)
  const takeMonth = (year, month) => {
    const stats = statsPending.shift()
    assert.ok(stats, `missing stats request for ${year}-${month}`)
    assert.equal(stats.year, year)
    assert.equal(stats.month, month)
    const list = pending.shift()
    assert.ok(list, `missing preview request for ${year}-${month}`)
    assert.deepEqual(list.options, { limit: 6, year, month, cursor: null, recapPreview: true })
    return { stats, list }
  }
  const statsFor = (total, countA = total) => ({
    total, countA, countB: total - countA, placeCount: total ? 1 : 0, topTag: total ? 'travel' : '',
  })
  const previewFor = (id, total) => ({ ...result(id, Math.min(6, total)), total, hasMore: total > 6 })
  const resolveMonth = ({ stats, list }, id, total, countA) => {
    stats.resolve(statsFor(total, countA))
    list.resolve(previewFor(id, total))
  }
  const assertRecap = (page, total, first) => {
    assert.equal(page.data.recapStats?.total ?? null, total)
    assert.equal(page.data.recapMemories[0]?.id, first)
    if (!first) assert.equal(page.data.recapMemories.length, 0)
  }
  const pickMonth = (page, month) => page.onRecapMonthTap({ currentTarget: { dataset: {
    month, year: page.data.recapYear, revision: page.data.recapControlRevision,
  } } })
  const isRecapEmpty = data => Boolean(findNode(renderMoments(data), node =>
    (node.tag === 'wx-empty-state' && node.attr.title === '这个月还很安静') ||
    (hasClass(node, 'recap-empty__title') && node.children.includes('上次查看时，该月还没有回忆'))))
  const cachedProgress = markup.match(/wx:elif="{{([^}]+)}}"[^>]*>正在翻看这一月…/)
  assert.ok(cachedProgress, 'missing recap cache progress branch')
  const showsCachedProgress = data => Boolean(vm.runInNewContext(cachedProgress[1], { ...data }))
  assert.match(markup, /wx:if="{{recapLoading \|\| secondaryError}}">上次查看时，该月还没有回忆/)
  const recap = newPage()
  recap.pageVisible = true
  recap.likeOwner = recap.currentLikeOwner()
  recap.setData({ bootState: 'ready', recapYear: 2026, recapMonth: 6 })
  recap.updateRecapYears()
  recap.onSwitchView(mode('recap'))
  const june = takeMonth(2026, 6)
  resolveMonth(june, '', 0)
  await tick()
  assertRecap(recap, 0)
  assert.ok(isRecapEmpty(recap.data))

  pickMonth(recap, 6)
  assertRecap(recap, 0)
  assert.equal(recap.data.recapLoading, false)
  assert.ok(isRecapEmpty(recap.data))
  assert.equal(statsPending.length, 0, '延迟期内没有邻月读取')
  await runRecapWarmup(recap)
  const mayWarm = takeMonth(2026, 5)
  assert.equal(statsPending.length, 0, '单向预热只请求 1 个邻月（向旧月）')
  assert.equal(pending.length, 0)
  const stoppedBeforeRecapRefresh = stoppedPulls
  const addedRefresh = recap.onPullDownRefresh()
  assertRecap(recap, 0)
  assert.equal(recap.data.recapLoading, true)
  assert.ok(isRecapEmpty(recap.data), 'refresh keeps the cached empty month visible')
  assert.ok(showsCachedProgress(recap.data))
  const added = takeMonth(2026, 6)
  resolveMonth(mayWarm, 'may', 2)
  added.list.resolve(previewFor('added', 8))
  await tick()
  assertRecap(recap, 0)
  assert.equal(recap.data.recapLoading, true)
  assert.ok(isRecapEmpty(recap.data))
  assert.equal(stoppedPulls, stoppedBeforeRecapRefresh)
  const cover = pending.shift()
  assert.deepEqual(cover?.options, { limit: 1, year: 2026, month: 6, mediaFilter: 'image', recapPreview: true })
  added.stats.resolve(statsFor(8, 2))
  await tick()
  assertRecap(recap, 0)
  assert.equal(recap.data.recapLoading, true)
  assert.equal(stoppedPulls, stoppedBeforeRecapRefresh)
  const coverPhoto = { ...result('cover', 1).items[0], images: ['cover.jpg'], coverUrl: 'cover.jpg' }
  cover.resolve({ items: [coverPhoto], total: 1, hasMore: false })
  await addedRefresh
  assertRecap(recap, 8, 'added0')
  assert.equal(recap.data.recapLoading, false)
  assert.equal(stoppedPulls, stoppedBeforeRecapRefresh + 1)
  assert.ok(!showsCachedProgress(recap.data))
  assert.ok(!isRecapEmpty(recap.data))
  assert.equal(recap.data.recapMemories.length, 7)
  assert.equal(recap.data.recapMemories.at(-1).id, coverPhoto.id)
  assert.equal(recap.data.recapAlbumCovers['2026-06'].memory.coverUrl, coverPhoto.coverUrl)
  assert.equal(recap.data.recapStats.countB, 6)
  assert.equal(recap.data.recapStats.percentA, 25)
  assert.equal(recap.data.recapStats.topTag, '旅行')

  void recap.onPullDownRefresh()
  const deleted = takeMonth(2026, 6)
  deleted.stats.resolve(statsFor(0))
  await tick()
  assertRecap(recap, 8, 'added0')
  deleted.list.resolve(previewFor('', 0))
  await tick()
  assertRecap(recap, 0)
  assert.ok(isRecapEmpty(recap.data))

  const failedEmptyRefresh = recap.onPullDownRefresh()
  const emptyRefresh = takeMonth(2026, 6)
  emptyRefresh.stats.resolve(statsFor(1))
  emptyRefresh.list.reject(new Error('空月份刷新失败'))
  await failedEmptyRefresh
  assertRecap(recap, 1)
  assert.equal(recap.data.recapLoading, false)
  assert.ok(!isRecapEmpty(recap.data), 'the updated stats should replace the cached empty state')
  assert.equal(recap.data.recapStatsFailed, false)
  assert.equal(recap.data.recapPreviewFailed, true)
  assert.equal(recap.data.recapTotalsChanged, true)
  assert.match(recap.data.secondaryError, /预览待更新.*空月份刷新失败/)

  now += 15000
  pickMonth(recap, 5)
  assertRecap(recap, 2, 'may0')
  assert.equal(recap.data.recapLoading, true)
  const mayRefresh = takeMonth(2026, 5)
  mayRefresh.stats.reject(new Error('统计连接失败'))
  mayRefresh.list.resolve(previewFor('partial', 3))
  await tick()
  assertRecap(recap, 2, 'partial0')
  assert.equal(recap.data.recapStatsFailed, true)
  assert.equal(recap.data.recapPreviewFailed, false)
  assert.equal(recap.data.recapTotalsChanged, false)
  assert.match(recap.data.secondaryError, /统计待更新.*统计连接失败/)
  assert.doesNotMatch(recap.data.secondaryError, /本月回忆有更新/)
  assert.equal(recap.data.recapLoading, false)

  pickMonth(recap, 6)
  const oldJune = takeMonth(2026, 6)
  pickMonth(recap, 7)
  assertRecap(recap, null)
  const july = takeMonth(2026, 7)
  assert.equal(statsPending.length, 0)
  oldJune.list.reject(new Error('旧月份连接失败'))
  oldJune.stats.resolve(statsFor(0))
  await tick()
  assert.equal(recap.data.secondaryError, '')
  assert.equal(recap.data.recapLoading, true)
  assert.equal(july.stats.recapSameDay, true)
  resolveMonth(july, 'july', 1)
  await tick()
  await runRecapWarmup(recap)
  const augustWarm = takeMonth(2026, 8)
  assert.equal(statsPending.length, 0, '向新月翻页后只单向预热下个月（2026-08）')
  augustWarm.list.reject(new Error('预热连接失败'))
  augustWarm.stats.resolve(statsFor(2))
  await tick()
  assertRecap(recap, 1, 'july0')
  assert.equal(recap.data.secondaryError, '')
  void recap.onPullDownRefresh()
  assertRecap(recap, 1, 'july0')
  const julyRefresh = takeMonth(2026, 7)
  julyRefresh.stats.resolve(statsFor(0))
  julyRefresh.list.resolve(previewFor('mismatch', 1))
  await tick()
  assertRecap(recap, 0, 'mismatch0')
  assert.equal(recap.data.recapStatsFailed, false)
  assert.equal(recap.data.recapPreviewFailed, false)
  assert.equal(recap.data.recapTotalsChanged, true)
  assert.ok(!isRecapEmpty(recap.data))
  assert.match(recap.data.secondaryError, /本月回忆有更新，请重试/)

  pickMonth(recap, 8)
  assertRecap(recap, 2)
  assert.equal(recap.data.recapPreviewFailed, true)
  const august = takeMonth(2026, 8)
  august.stats.resolve(statsFor(2))
  august.list.reject(new Error('列表连接失败'))
  await tick()
  assertRecap(recap, 2)
  assert.equal(recap.data.recapStatsFailed, false)
  assert.equal(recap.data.recapPreviewFailed, true)
  assert.match(recap.data.secondaryError, /预览待更新.*列表连接失败/)
  assert.doesNotMatch(recap.data.secondaryError, /当前显示该月缓存/)
  assert.equal(recap.data.recapLoading, false)
  assert.ok(!isRecapEmpty(recap.data))
  recap.onRetrySecondary()
  const retried = takeMonth(2026, 8)
  resolveMonth(retried, 'retried', 1)
  await tick()
  assertRecap(recap, 1, 'retried0')
  assert.equal(recap.data.secondaryError, '')
  const cachedAugustRefresh = recap.onPullDownRefresh()
  const cachedAugust = takeMonth(2026, 8)
  cachedAugust.stats.resolve(statsFor(1))
  cachedAugust.list.reject(new Error('缓存后的列表连接失败'))
  await cachedAugustRefresh
  assertRecap(recap, 1, 'retried0')
  assert.equal(recap.data.recapMemories.length, 1)
  assert.match(recap.data.secondaryError, /预览待更新.*当前显示该月缓存/)
  assert.equal(recap.data.secondaryError.match(/当前显示该月缓存/g)?.length, 1)
  console.log('August 预览失败：无旧卡 0 张、统计 2、缓存提示 0 次；成功加载后再失败，旧卡 1 张、缓存提示 1 次')
  assert.equal(pending.length, 0)
  assert.equal(statsPending.length, 0)

  const cancelledRecap = newPage()
  cancelledRecap.pageVisible = true
  cancelledRecap.likeOwner = cancelledRecap.currentLikeOwner()
  cancelledRecap.setData({ bootState: 'ready', recapYear: 2026, recapMonth: 3 })
  cancelledRecap.onSwitchView(mode('recap'))
  resolveMonth(takeMonth(2026, 3), '', 0)
  await tick()
  const cancelledTimer = cancelledRecap.recapWarmTimer
  const staleWarmup = recapTimers.get(cancelledTimer)
  assert.equal(typeof staleWarmup, 'function')
  cancelledRecap.onHide()
  assert.equal(recapTimers.has(cancelledTimer), false, '离开页面取消相邻月预热')
  staleWarmup()
  assert.equal(pending.length + statsPending.length, 0, '迟到的预热回调不读取相邻月')
  cancelledRecap.onUnload()

  const january = newPage()
  january.pageVisible = true
  january.likeOwner = january.currentLikeOwner()
  january.setData({ bootState: 'ready', recapYear: 2026, recapMonth: 1, recapYears: [2026, 2025] })
  january.onSwitchView(mode('recap'))
  resolveMonth(takeMonth(2026, 1), 'january', 1)
  await tick()
  await runRecapWarmup(january)
  const decemberWarm = takeMonth(2025, 12)
  assert.equal(statsPending.length, 0, '一月向旧月方向只预热 2025-12')
  january.invalidateSecondaryViews()
  january.invalidateRecap(true)
  assertRecap(january, 1, 'january0')
  resolveMonth(decemberWarm, 'invalidated', 1)
  await tick()
  pickMonth(january, 2)
  assertRecap(january, null)
  const february = takeMonth(2026, 2)
  february.stats.resolve(statsFor(0))
  february.list.reject(new Error('重新加载失败'))
  await tick()
  assertRecap(january, 0)
  assert.equal(january.data.recapPreviewFailed, true)
  assert.match(january.data.secondaryError, /预览待更新.*重新加载失败/)
  assert.doesNotMatch(january.data.secondaryError, /缓存/)
  assert.equal(pending.length, 0)
  assert.equal(statsPending.length, 0)

  // Weak/offline network skips neighbor prewarm while wifi warms 1 neighbor in direction and falls back at boundary.
  for (const weakType of ['2g', '3g', 'none']) {
    networkType = weakType
    const weakPage = newPage()
    weakPage.pageVisible = true
    weakPage.likeOwner = weakPage.currentLikeOwner()
    weakPage.setData({ bootState: 'ready', recapYear: 2026, recapMonth: 4, recapYears: [2026] })
    weakPage.onSwitchView(mode('recap'))
    resolveMonth(takeMonth(2026, 4), 'weak', 1)
    await tick()
    await runRecapWarmup(weakPage)
    assert.equal(pending.length + statsPending.length, 0, `${weakType} 弱网跳过邻月预热`)
    weakPage.onUnload()
  }
  networkType = 'wifi'
  const boundaryPage = newPage()
  boundaryPage.pageVisible = true
  boundaryPage.likeOwner = boundaryPage.currentLikeOwner()
  boundaryPage.setData({ bootState: 'ready', recapYear: 2026, recapMonth: 9, recapYears: [2026], recapCurrentMonthKey: '2026-11' })
  boundaryPage.onSwitchView(mode('recap'))
  resolveMonth(takeMonth(2026, 9), 'sep', 1)
  await tick()
  pickMonth(boundaryPage, 11)
  resolveMonth(takeMonth(2026, 11), 'nov', 1)
  await tick()
  await runRecapWarmup(boundaryPage)
  const fallbackOctWarm = takeMonth(2026, 10)
  assert.equal(statsPending.length, 0, '到达最新月边界时回退预热上个月（1 个邻月）')
  resolveMonth(fallbackOctWarm, 'oct', 1)
  await tick()
  boundaryPage.onUnload()

  const filteredSearch = newPage()
  filteredSearch.setData({ bootState: 'ready' })
  filteredSearch.onSearchInput({ detail: { value: ' 周末 ' } })
  filteredSearch.onSearchConfirm()
  await tick()
  pending.shift().resolve(result('weekend', 20, true))
  await tick()
  filteredSearch.onSearchInput({ detail: { value: '未提交的草稿' } })
  const oldPagination = filteredSearch.onReachBottom()
  const oldPage = pending.shift()
  assert.equal(oldPage.options.skip, 20)
  filteredSearch.onPickFilter(filter('travel'))
  await tick()
  const filteredFirst = pending.shift()
  assert.equal(filteredFirst.options.keyword, '周末', 'changing tags must keep the submitted search')
  assert.equal(filteredFirst.options.tag, 'travel')
  assert.equal(filteredFirst.options.skip, 0)
  assert.equal(filteredSearch.data.searchKeyword, '未提交的草稿')
  assert.equal(filteredSearch.data.searchActive, true)
  filteredFirst.resolve(result('filtered', 20, true))
  await tick()
  oldPage.resolve(result('old-pagination', 2))
  await oldPagination
  assert.equal(filteredSearch.data.skip, 20)
  assert.equal(filteredSearch.data.rows.at(-1).key, 'filtered19')
  const filteredPagination = filteredSearch.onReachBottom()
  const filteredNext = pending.shift()
  assert.equal(filteredNext.options.keyword, '周末')
  assert.equal(filteredNext.options.tag, 'travel')
  assert.equal(filteredNext.options.skip, 20)
  filteredNext.resolve(result('filtered-next', 2))
  await filteredPagination
  assert.equal(filteredSearch.data.skip, 22)
  assert.equal(filteredSearch.data.rows.at(-1).key, 'filtered-next1')
  filteredSearch.onClearSearch()
  await tick()
  const tagOnly = pending.shift()
  assert.equal(tagOnly.options.keyword, undefined)
  assert.equal(tagOnly.options.tag, 'travel')
  assert.equal(tagOnly.options.skip, 0)
  tagOnly.resolve(result('tag-only', 1))
  await tick()

  const keyboardSearch = newPage()
  keyboardSearch.setData({ bootState: 'ready' })
  keyboardSearch.onSearchInput({ detail: { value: '周' } })
  keyboardSearch.onSearchConfirm({ detail: { value: ' 周末 ' } })
  await tick()
  const confirmedFirst = pending.shift()
  assert.equal(confirmedFirst.options.keyword, '周末')
  assert.equal(keyboardSearch.data.searchKeyword, ' 周末 ')
  const searchCursor = { id: 'confirmed19', momentDate: '2026-01-01' }
  confirmedFirst.resolve({ ...result('confirmed', 20, true), nextCursor: searchCursor })
  await tick()

  const oldSearchLoad = keyboardSearch.onReachBottom()
  const oldSearchNext = pending.shift()
  assert.equal(oldSearchNext.options.cursor, searchCursor)
  keyboardSearch.onClearSearch()
  keyboardSearch.onPickFilter(filter('travel'))
  await tick()
  assert.equal(pending.length, 1)
  const clearedFirst = pending.shift()
  assert.equal(clearedFirst.options.keyword, undefined)
  assert.equal(clearedFirst.options.tag, 'travel')
  assert.equal(clearedFirst.options.cursor, null)
  assert.equal(keyboardSearch.data.searchKeyword, '')
  assert.equal(keyboardSearch.data.searchActive, false)
  const tagCursor = { id: 'cleared19', momentDate: '2026-01-01' }
  clearedFirst.resolve({ ...result('cleared', 20, true), nextCursor: tagCursor })
  await tick()

  const tagLoad = keyboardSearch.onReachBottom()
  const tagNext = pending.shift()
  assert.equal(tagNext.options.cursor, tagCursor)
  assert.equal(tagNext.options.tag, 'travel')
  assert.equal(tagNext.options.keyword, undefined)
  const beforeStaleFailure = toasts.length
  oldSearchNext.reject(new Error('旧搜索续页失败'))
  await oldSearchLoad
  assert.equal(toasts.length, beforeStaleFailure)
  assert.equal(keyboardSearch.data.loadMoreError, '')
  assert.equal(keyboardSearch.data.loadingMore, true)
  tagNext.resolve(result('cleared-next', 2))
  await tagLoad
  assert.equal(keyboardSearch.data.loadingMore, false)
  assert.equal(keyboardSearch.data.hasMore, false)
  assert.equal(keyboardSearch.data.skip, 22)
  assert.equal(keyboardSearch.data.rows.at(-1).key, 'cleared-next1')

  const switching = newPage()
  switching.setData({ bootState: 'ready' })
  switching.onSearchInput({ detail: { value: '没有匹配' } })
  switching.onSearchConfirm()
  await tick()
  const searchRequest = pending.shift()
  switching.onSwitchView(mode('collections'))
  collections.resolve({ tags: [], places: [] })
  switching.onSwitchView(mode('timeline'))
  await tick()
  assert.equal(pending.length, 0, 'returning to the timeline must keep the in-flight search')
  searchRequest.resolve({ items: [], total: 0, hasMore: false })
  await tick()
  assert.equal(timelineState(switching.data), 'empty')
  switching.onSwitchView(mode('collections'))
  collections.resolve({ tags: [], places: [] })
  await tick()
  switching.onSwitchView(mode('timeline'))
  await tick()
  assert.equal(pending.length, 0, 'returning to the timeline must keep a loaded empty result')
  assert.equal(timelineState(switching.data), 'empty')
  assert.equal(switching.data.submittedKeyword, '没有匹配')

  for (const keyword of ['', '没有匹配']) {
    const emptyReturn = newPage()
    sync = deferred()
    const firstShow = emptyReturn.onShow()
    sync.resolve(ready)
    await tick()
    pending.shift().resolve({ items: [], total: 0, hasMore: false })
    await firstShow
    if (keyword) {
      emptyReturn.onSearchInput({ detail: { value: keyword } })
      emptyReturn.onSearchConfirm()
      await tick()
      pending.shift().resolve({ items: [], total: 0, hasMore: false })
      await tick()
    }
    assert.equal(timelineState(emptyReturn.data), 'empty')

    const beforeReturn = calls.length
    sync = deferred()
    const returned = emptyReturn.onShow()
    sync.resolve(ready)
    await tick()
    assert.equal(calls.length, beforeReturn, 'onShow should reuse a fresh empty result')
    assert.equal(timelineState(emptyReturn.data), 'empty')
    await returned

    now += 15001
    sync = deferred()
    const expired = emptyReturn.onShow()
    sync.resolve(ready)
    await tick()
    assert.equal(calls.length, beforeReturn + 1)
    const updated = pending.shift()
    assert.equal(updated.options.keyword, keyword || undefined)
    assert.equal(timelineState(emptyReturn.data), 'loading')
    updated.resolve(result('returned', 1))
    await expired
    assert.equal(timelineState(emptyReturn.data), 'rows')
  }

  for (const [field, value, submit] of [
    ['tag', 'travel', page => page.onPickFilter(filter('travel'))],
    ['keyword', '周末', (page, repeated) => {
      page.onSearchInput({ detail: { value: repeated ? ' 周末 ' : '周末' } })
      page.onSearchConfirm()
    }],
  ]) {
    const repeated = newPage()
    repeated.setData({ bootState: 'ready' })
    const before = calls.length
    submit(repeated)
    await tick()
    const first = pending.shift()
    assert.equal(first.options[field], value)
    submit(repeated, true)
    await tick()
    assert.equal(calls.length, before + 1, 'repeating the active selection should keep the in-flight request')
    first.resolve(result('first', 20, true))
    await tick()

    const paging = repeated.onReachBottom()
    const more = pending.shift()
    submit(repeated, true)
    await tick()
    assert.equal(calls.length, before + 2, 'repeating the active selection should keep pagination')
    more.resolve(result('more', 2))
    await paging
    submit(repeated, true)
    await tick()
    assert.equal(calls.length, before + 2)
    assert.equal(repeated.data.rows.length, 22)

    const failing = newPage()
    failing.setData({ bootState: 'ready' })
    submit(failing)
    await tick()
    pending.shift().reject(new Error('筛选失败'))
    await tick()
    assert.equal(timelineState(failing.data), 'retry')
    submit(failing, true)
    await tick()
    const retry = pending.shift()
    assert.equal(retry.options[field], value)
    retry.resolve({ items: [], total: 0, hasMore: false })
    await tick()
    assert.equal(timelineState(failing.data), 'empty')
  }

  {
    const search = newPage()
    search.pageVisible = true
    search.setData({ bootState: 'ready' })
    const find = (predicate, root = renderMoments(search.data)) => findNode(root, predicate)
    const tap = (node, binding = 'bindtap') => search[node.attr[binding]]({ currentTarget: { dataset: {
      id: node.attr['data-id'], actionRevision: node.attr['data-action-revision'],
      inputRevision: node.attr['data-input-revision'], feedSceneRevision: node.attr['data-feed-scene-revision'],
    } } })
    const card = id => find(node => node.attr?.['data-id'] === id && node.attr?.bindtap === 'onTapScene')
    const label = node => node ? textOf(node) : null
    const window = ids => [
      label(find(node => node.attr?.class?.split(/\s+/).includes('search-result-count'))),
      ...ids.map(id => label(find(node => node.attr?.class?.split(/\s+/).includes('scene__search-position'), card(id)))),
    ]
    const memory = id => ({ id, momentDate: '2026-11-20', content: `${'一起散步。'.repeat(50)}周末` })
    search.onSearchInput({ detail: { value: '周末' } })
    tap(find(node => node.attr?.bindconfirm === 'onSearchConfirm'), 'bindconfirm')
    await tick()
    const first = pending.shift()
    assert.equal(first.options.keyword, '周末')
    const items = Array.from({ length: first.options.limit }, (_, i) => memory(`walk-${i + 1}`))
    const last = items.at(-1).id
    const intended = memory('walk-target')
    first.resolve({ items, total: items.length + 1, hasMore: true, nextCursor: last })
    await tick()
    const beforeMore = window(['walk-1', last])
    const more = tap(find(node => node.attr?.bindtap === 'onRetryMore'))
    await tick()
    const second = pending.shift()
    assert.equal(second.options.cursor, last)
    second.resolve({ items: [items.at(-1), intended], total: items.length + 1, hasMore: false })
    await more
    const afterMore = window(['walk-1', last, intended.id])
    tap(card(intended.id))
    assert.match(navigations.at(-1), /[?&]id=walk-target(?:&|$)/)
    navigations.pop()
    console.log('第243轮搜索位置：', JSON.stringify([beforeMore, afterMore]))
    assert.deepEqual([beforeMore, afterMore], [
      [`已加载 ${items.length} 条结果`, null, null],
      [`共 ${items.length + 1} 条结果`, null, null, null],
    ])
    search.onUnload()
  }
  if (process.argv.includes('--round-243')) return

  const placeMonth = newPage()
  placeMonth.pageVisible = true
  placeMonth.likeOwner = placeMonth.currentLikeOwner()
  placeMonth.setData({
    bootState: 'ready', mediaFilter: 'image',
  })
  placeMonth.onSwitchView(mode('map'))
  map.resolve({ places: [{ id: '30,121', name: '周末公园', latitude: 30, longitude: 121, momentCount: 2 }], cities: [] })
  await tick()
  const placeView = predicate => findNode(renderMoments(placeMonth.data), predicate)
  const embeddedView = predicate => findNode(renderEmbeddedMap({ ...placeMonth.embeddedMap.properties, ...placeMonth.embeddedMap.data }), predicate)
  const placeTap = (handler, root = renderMoments(placeMonth.data), matches = () => true, target = placeMonth) => {
    const binding = handler === 'onSearchConfirm' ? 'bindconfirm' : 'bindtap'
    const node = findNode(root, node => node.attr?.[binding] === handler && matches(node.attr))
    assert.ok(node, `missing compiled ${handler}`)
    const dataset = Object.fromEntries(Object.entries(node.attr)
      .filter(([key]) => key.startsWith('data-'))
      .map(([key, value]) => [key.slice(5).replace(/-([a-z])/g, (_, letter) => letter.toUpperCase()), value]))
    return target[node.attr[binding]]({ currentTarget: { dataset }, detail: { x: 1, y: 1 } })
  }
  const tapEmbeddedPlace = () => placeTap(
    'onOpenMapPlace',
    renderEmbeddedMap({ ...placeMonth.embeddedMap.properties, ...placeMonth.embeddedMap.data }),
    () => true,
    placeMonth.embeddedMap,
  )
  const fixtureMoments = [
    { id: 'park-june', locationKey: '30,121', momentDate: '2026-06-12' },
    { id: 'park-july', locationKey: '30,121', momentDate: '2026-07-02' },
    { id: 'pier-june', locationKey: '31,121', momentDate: '2026-06-09', content: '桥边', images: ['fixture.jpg'] },
    { id: 'pier-july', locationKey: '31,121', momentDate: '2026-07-04', content: '桥边' },
    { id: 'no-place-july', momentDate: '2026-07-10', content: '家里' },
  ]
  const finishPlaceQuery = async (locationKey, month, ids, { mediaFilter, keyword } = {}) => {
    await tick()
    assert.equal(pending.length, 1)
    const { options, resolve } = pending.shift()
    assert.equal(options.locationKey, locationKey)
    assert.equal(options.year, month ? 2026 : undefined)
    assert.equal(options.month, month)
    assert.equal(options.mediaFilter, mediaFilter)
    assert.equal(options.keyword, keyword)
    const items = fixtureMoments.filter(item => (!options.locationKey || item.locationKey === options.locationKey)
      && (!options.month || item.momentDate.startsWith(`${options.year}-${String(options.month).padStart(2, '0')}`))
      && (!options.mediaFilter || item.images?.length)
      && (!options.keyword || item.content?.includes(options.keyword)))
    resolve({ items, total: items.length, hasMore: false })
    await tick()
    assert.deepEqual(Array.from(placeMonth.data.rows, row => row.key), ids)
  }
  assert.match(textOf(embeddedView(node => node.attr?.bindtap === 'onOpenMapPlace')), /本站所有月份/)
  tapEmbeddedPlace()
  await finishPlaceQuery('30,121', undefined, ['park-june', 'park-july'])
  const picker = () => {
    if (placeMonth.data.viewMode === 'timeline' && !placeMonth.data.timelineFiltersOpen) placeTap('onToggleTimelineFilters')
    return placeView(node => node.tag === 'wx-picker' && node.attr?.fields === 'month')
  }
  const changePlaceMonth = (value, node = picker()) => {
    assert.ok(node, '本站全部回忆应提供月份筛选入口')
    assert.equal(node.attr.mode, 'date')
    const draftRevision = node.attr['data-draft-revision']
    const change = placeMonth[node.attr.bindchange]({
      currentTarget: { dataset: { pickerRevision: node.attr['data-picker-revision'], draftRevision } },
      detail: { value },
    })
    if (draftRevision && placeMonth.data.timelineFiltersOpen && draftRevision === placeMonth.data.filterDraftRevision) {
      return placeTap('onApplyTimelineFilters')
    }
    return change
  }
  const expectIgnoredPicker = async (node, value, month) => {
    const queryCount = calls.length
    changePlaceMonth(value, node)
    await tick()
    assert.equal(placeMonth.data.dateMonth, month, '旧月份回调必须保留当前月份')
    assert.equal(calls.length, queryCount, '旧月份回调不能发出查询')
  }
  changePlaceMonth('2026-06')
  await finishPlaceQuery('30,121', 6, ['park-june'])
  assert.equal(picker().attr.value, '2026-06')
  assert.match(textOf(placeView(node => node.attr?.bindtap === 'onClearContext')), /清除地点/)
  changePlaceMonth('2026-08')
  await finishPlaceQuery('30,121', 8, [])
  const emptyPlaceMonth = placeView(node => node.attr?.class?.split(/\s+/).includes('empty-stage'))
  assert.match(textOf(emptyPlaceMonth), /没有符合条件的回忆.*周末公园.*2026 年 8 月/)
  placeTap('onClearPlaceMonth', emptyPlaceMonth)
  await finishPlaceQuery('30,121', undefined, ['park-june', 'park-july'])
  changePlaceMonth('2026-06')
  await finishPlaceQuery('30,121', 6, ['park-june'])
  placeTap('onClearContext')
  await finishPlaceQuery(undefined, 6, ['park-june', 'pier-june'])
  assert.equal(picker().attr.value, '2026-06')
  placeMonth.setData({
    viewMode: 'recap', recapStats: { total: 3 }, recapYear: 2026, recapMonth: 7,
    recapAlbumMonths: [{ key: '2026-07', year: 2026, month: 7 }], recapAlbumIndex: 0,
    locationKey: '30,121', contextLabel: '周末公园',
  })
  assert.match(textOf(placeView(node => node.attr?.bindtap === 'onOpenRecap')), /查看当月全部回忆/)
  placeTap('onOpenRecap')
  await finishPlaceQuery(undefined, 7, ['park-july', 'pier-july', 'no-place-july'])

  const switchPlaceView = mode => placeTap('onSwitchView', undefined, attr => attr['data-mode'] === mode)
  switchPlaceView('map')
  map.resolve({ places: [{ id: '30,121', name: '周末公园', latitude: 30, longitude: 121, momentCount: 2 }], cities: [] })
  await tick()
  tapEmbeddedPlace()
  await finishPlaceQuery('30,121', undefined, ['park-june', 'park-july'])
  const parkPicker = picker()
  switchPlaceView('map')
  map.resolve({ places: [{ id: '31,121', name: '桥边码头', latitude: 31, longitude: 121, momentCount: 2 }], cities: [] })
  await tick()
  placeMonth.embeddedMap.setData({ selectedMapPlace: { id: '31,121', name: '桥边码头' } })
  tapEmbeddedPlace()
  await finishPlaceQuery('31,121', undefined, ['pier-june', 'pier-july'])
  assert.notEqual(picker().attr['data-picker-revision'], parkPicker.attr['data-picker-revision'])
  await expectIgnoredPicker(parkPicker, '2026-07', 0)
  changePlaceMonth('2026-06')
  await finishPlaceQuery('31,121', 6, ['pier-june'])

  const beforeViewSwitch = picker()
  switchPlaceView('map')
  assert.equal(picker(), undefined)
  switchPlaceView('timeline')
  await expectIgnoredPicker(beforeViewSwitch, '2026-07', 6)
  assert.equal(picker().attr.value, '2026-06')

  placeTap('onTogglePhotos')
  await finishPlaceQuery('31,121', 6, ['pier-june'], { mediaFilter: 'image' })
  const keywordInput = placeView(node => node.tag === 'wx-input')
  placeMonth[keywordInput.attr.bindinput]({ detail: { value: '桥边' } })
  placeTap('onSearchConfirm')
  const photoSearch = { mediaFilter: 'image', keyword: '桥边' }
  await finishPlaceQuery('31,121', 6, ['pier-june'], photoSearch)

  const beforeDetail = picker()
  placeTap('onTapScene', undefined, attr => attr['data-id'] === 'pier-june')
  const detail = new URL(navigations.at(-1), 'https://local.test')
  assert.deepEqual(JSON.parse(detail.searchParams.get('filters')), {
    locationKey: '31,121', year: 2026, month: 6, ...photoSearch,
  })
  placeMonth.onHide()
  sync = deferred()
  const detailReturn = placeMonth.onShow()
  sync.resolve(ready)
  await expectIgnoredPicker(beforeDetail, '2026-07', 6)
  assert.equal(pending.length, 0)
  await detailReturn
  assert.equal(picker().attr.value, '2026-06')

  const searchField = () => placeView(node => node.attr?.class?.split(/\s+/).includes('search-bar__field'))
  const openSearchField = () => {
    if (searchField().attr.hidden) placeTap('onToggleSearchBar')
    const field = searchField()
    assert.equal(field.attr.hidden, false)
    return field
  }
  const enterPlaceKeyword = value => {
    const input = findNode(openSearchField(), node => node.tag === 'wx-input')
    placeMonth[input.attr.bindinput]({ detail: { value } })
  }
  enterPlaceKeyword('桥')
  placeTap('onSearchConfirm')
  const olderKeyword = pending.shift()
  assert.equal(olderKeyword.options.keyword, '桥')
  enterPlaceKeyword('夜景')
  placeTap('onSearchConfirm')
  await finishPlaceQuery('31,121', 6, [], { mediaFilter: 'image', keyword: '夜景' })
  olderKeyword.resolve({ items: [fixtureMoments[2]], total: 1, hasMore: false })
  await tick()

  const beforeRecovery = calls.length
  enterPlaceKeyword(' 桥边 ')
  const emptyKeyword = placeView(node => node.attr?.class?.split(/\s+/).includes('empty-stage'))
  assert.match(textOf(emptyKeyword), /没有符合条件的回忆.*关键词 · 夜景/)
  const changeKeyword = findNode(emptyKeyword, node => node.attr?.bindtap === 'onEditEmptySearch')
  console.log(`第 291 轮：带地点、月份与照片筛选的空结果改词入口 ${Number(Boolean(changeKeyword))}`)
  assert.ok(changeKeyword)
  const scrollCount = scrolls.length
  placeTap('onEditEmptySearch', emptyKeyword)
  assert.equal(scrolls.pop(), '#timeline-filter-start')
  assert.equal(scrolls.length, scrollCount)
  assert.deepEqual([placeMonth.data.submittedKeyword, placeMonth.data.locationKey, placeMonth.data.dateMonth, placeMonth.data.mediaFilter],
    ['夜景', '31,121', 6, 'image'])
  assert.equal(placeView(node => node.tag === 'wx-input').attr.value, ' 桥边 ')
  assert.equal(calls.length, beforeRecovery, 'editing the next keyword must not query')
  placeTap('onClearSearch', emptyKeyword)
  await finishPlaceQuery('31,121', 6, ['pier-june'], { mediaFilter: 'image' })
  assert.equal(placeView(node => node.tag === 'wx-input').attr.value, ' 桥边 ',
    'clearing the empty result keyword must preserve the next unsubmitted draft')
  assert.equal(placeMonth.data.submittedKeyword, '')
  assert.equal(calls.length, beforeRecovery + 1, 'clearing the empty result keyword must query once')
  placeTap('onSearchConfirm')
  await finishPlaceQuery('31,121', 6, ['pier-june'], photoSearch)
  assert.equal(calls.length, beforeRecovery + 2, 'submitting the recovered draft must query once')
  placeTap('onEditEmptySearch', emptyKeyword)
  assert.equal(scrolls.length, scrollCount, '已离开空搜索，旧入口不能定位')
  console.log('编译 WXML：空结果清除已提交关键词，保留草稿、照片、地点和月份，恢复与提交各请求一次')

  const beforeToolbarClear = calls.length
  enterPlaceKeyword(' 夜 ')
  const toolbar = openSearchField()
  assert.ok(toolbar)
  assert.equal(textOf(findNode(toolbar, node => node.attr?.bindtap === 'onSearchConfirm')), '搜索')
  assert.equal(findNode(toolbar, node => node.attr?.bindtap === 'onClearSearch'), undefined)
  placeTap('onClearSearch', undefined, attr => attr.class?.includes('condition-pill'))
  await finishPlaceQuery('31,121', 6, ['pier-june'], { mediaFilter: 'image' })
  const recoveredInput = placeView(node => node.tag === 'wx-input')
  assert.equal(recoveredInput.attr.value, ' 夜 ', 'toolbar clear must preserve the unsubmitted draft')
  assert.ok(placeView(node => node.attr?.bindconfirm === 'onSearchConfirm'), 'the recovered draft must stay submittable from the input')
  assert.equal(calls.length, beforeToolbarClear + 1)
  placeMonth[recoveredInput.attr.bindconfirm]({ detail: { value: ' 桥边 ' } })
  await finishPlaceQuery('31,121', 6, ['pier-june'], photoSearch)
  assert.equal(calls.length, beforeToolbarClear + 2)
  assert.equal(placeView(node => node.tag === 'wx-input').attr.value, ' 桥边 ')
  console.log('编译 WXML：有结果时从已选条件清除旧词，保留草稿和组合条件，键盘确认采用最终值')

  const placeEmptyStage = () => placeView(node => node.attr?.class?.split(/\s+/).includes('empty-stage'))
  changePlaceMonth('2026-08')
  await tick()
  assert.equal(placeEmptyStage(), undefined, 'a loading search must not show the empty stage')
  pending.shift().reject(new Error('合成超时'))
  await tick()
  assert.equal(placeEmptyStage(), undefined, 'a failed search must not appear as a successful zero')
  placeTap('onRetry')
  await finishPlaceQuery('31,121', 8, [], photoSearch)
  enterPlaceKeyword(' 新草稿 ')
  assert.match(textOf(placeEmptyStage()), /月份 · 2026 年 8 月.*清除月份/)
  const photoRelaxation = placeView(node => node.attr?.bindtap === 'onRelaxEmptySearch')
  assert.equal(photoRelaxation?.attr['data-empty-filter'], 'media')
  assert.equal(textOf(photoRelaxation), '取消只看照片')
  const beforeEmptyMonthClear = calls.length
  placeTap('onClearPlaceMonth', placeEmptyStage())
  assert.equal(placeEmptyStage(), undefined, 'the empty stage must disappear while rerunning the query')
  await finishPlaceQuery('31,121', undefined, ['pier-june'], photoSearch)
  assert.equal(calls.length, beforeEmptyMonthClear + 1)
  assert.equal(placeMonth.data.submittedKeyword, '桥边')
  assert.equal(placeView(node => node.tag === 'wx-input').attr.value, ' 新草稿 ')
  assert.equal(placeView(node => node.attr?.bindtap === 'onClearPlaceMonth'), undefined)
  changePlaceMonth('2026-06')
  await finishPlaceQuery('31,121', 6, ['pier-june'], photoSearch)
  console.log('编译 WXML：空态清除月份只移除年月，保留已提交关键词、地点、照片和未提交草稿')

  const returnWhileSyncing = async (context = null) => {
    now += 16_000
    enterPlaceKeyword(' 夜景草稿 ')
    placeTap('onTapScene', undefined, attr => attr['data-id'] === 'pier-june')
    assert.match(navigations.at(-1), /moment-detail\?id=pier-june/)
    placeMonth.onHide()
    const beforeSync = syncCalls
    sync = deferred()
    void boot.ensureCloudReadyState()
    await tick()
    assert.equal(syncCalls, beforeSync + 1, 'the detail starts the pending session check')
    externalContext = context
    const returned = placeMonth.onShow()
    await tick()
    assert.equal(syncCalls, beforeSync + 2, 'the timeline checks the same pending session on native return')
    return { returned }
  }
  const clearPlaceSearch = () => {
    const toolbar = openSearchField()
    assert.equal(textOf(findNode(toolbar, node => node.attr?.bindtap === 'onRestoreSearchInput')), '恢复原词')
    placeTap('onClearSearch', undefined, attr => attr.class?.includes('condition-pill'))
  }
  const takePlaceSearch = (keyword, fresh = false) => {
    const request = pending.shift()
    assert.deepEqual(request?.options, {
      tag: undefined, mediaFilter: 'image', keyword, locationName: undefined, locationKey: '31,121',
      year: 2026, month: 6, limit: 20, skip: 0, cursor: null,
      ...(fresh ? { fresh: true } : {}),
    })
    return request
  }
  const resolvePier = request => request.resolve({ items: [fixtureMoments[2]], total: 1, hasMore: false })
  const beforeSessionClear = calls.length
  savedScrollTop = 140
  const { returned: clearReturn } = await returnWhileSyncing()
  clearPlaceSearch()
  const firstClear = takePlaceSearch(undefined)
  sync.reject(new Error('会话同步失败，保留原会话'))
  await tick()
  const clearCount = calls.length - beforeSessionClear
  resolvePier(firstClear)
  await tick()
  pending.shift()?.reject(new Error('重复查询失败'))
  await clearReturn
  const visiblePier = Boolean(placeView(node => node.attr?.['data-id'] === 'pier-june'))
  const visibleRetry = Boolean(placeView(node => node.attr?.bindtap === 'onRetry'))
  console.log(`编译 WXML：同步失败交叠时清除查询 ${clearCount} 次，桥边卡片 ${visiblePier}，重试入口 ${visibleRetry}`)
  assert.deepEqual({ clearCount, visiblePier, visibleRetry }, { clearCount: 1, visiblePier: true, visibleRetry: false })
  assert.equal(placeView(node => node.tag === 'wx-input').attr.value, ' 夜景草稿 ')
  assert.equal(placeView(node => node.attr?.bindtap === 'onClearSearch'), undefined)
  assert.match(textOf(placeView(node => node.attr?.bindtap === 'onClearContext')), /清除地点/)
  assert.equal(picker().attr.value, '2026-06')
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.equal(scrolls.pop(), 140, '详情返回定位应在清除结果就绪后恢复')

  const realRefresh = placeMonth.onPullDownRefresh()
  takePlaceSearch(undefined, true).reject(new Error('后续独立刷新失败'))
  await realRefresh
  assert.match(textOf(placeView(node => node.attr?.bindtap === 'onRetry')), /重试/)
  const realRetry = placeTap('onRetry')
  await tick()
  resolvePier(takePlaceSearch(undefined))
  await realRetry
  assert.equal(placeView(node => node.attr?.bindtap === 'onRetry'), undefined)
  assert.ok(placeView(node => node.attr?.['data-id'] === 'pier-june'))

  enterPlaceKeyword('桥边')
  placeTap('onSearchConfirm')
  await finishPlaceQuery('31,121', 6, ['pier-june'], photoSearch)
  const { returned: failedClearReturn } = await returnWhileSyncing()
  clearPlaceSearch()
  takePlaceSearch(undefined).reject(new Error('清除请求先于同步失败'))
  await tick()
  assert.ok(placeView(node => node.attr?.bindtap === 'onRetry'))
  sync.reject(new Error('会话同步失败，保留原会话'))
  await tick()
  resolvePier(takePlaceSearch(undefined))
  await failedClearReturn
  assert.equal(placeView(node => node.attr?.bindtap === 'onRetry'), undefined)

  const beforeSubmit = calls.length
  const { returned: submitReturn } = await returnWhileSyncing()
  enterPlaceKeyword(' 桥边 ')
  placeTap('onSearchConfirm')
  resolvePier(takePlaceSearch('桥边'))
  await tick()
  enterPlaceKeyword(' 桥边下一词 ')
  sync.reject(new Error('会话同步失败，保留原会话'))
  await tick()
  assert.equal(calls.length, beforeSubmit + 1)
  await submitReturn
  assert.equal(placeView(node => node.tag === 'wx-input').attr.value, ' 桥边下一词 ')
  assert.ok(placeView(node => node.attr?.['data-id'] === 'pier-june'))
  console.log('编译 WXML：同步前已失败的清除重新加载，已完成的提交保留结果和下一词草稿')

  for (const reason of ['dirty', 'space', 'context']) {
    const context = reason === 'context' ? Promise.resolve({ locationKey: '30,121', label: '周末公园' }) : null
    const before = calls.length
    const { returned } = await returnWhileSyncing(context)
    clearPlaceSearch()
    const outdated = takePlaceSearch(undefined)
    if (reason === 'dirty') stale = true
    sync.resolve(reason === 'space' ? { ...ready, coupleId: 'other-space' } : ready)
    await tick()
    if (reason === 'context') {
      const external = pending.shift()
      assert.equal(external?.options.locationKey, '30,121')
      assert.equal(external.options.month, undefined)
      assert.equal(external.options.keyword, undefined)
      assert.equal(external.options.mediaFilter, undefined)
      external.resolve(result('external-place', 1))
    } else {
      takePlaceSearch(undefined, reason === 'dirty').resolve(result(reason, 1))
    }
    await returned
    resolvePier(outdated)
    await tick()
    assert.equal(calls.length, before + 2, `${reason} must refresh independently`)
    assert.ok(placeView(node => node.attr?.['data-id'] === `${reason === 'context' ? 'external-place' : reason}0`))
    assert.equal(placeView(node => node.attr?.['data-id'] === 'pier-june'), undefined)
    session = ready
    placeMonth.setData({ locationKey: '31,121', locationName: '', contextLabel: '桥边码头', dateYear: 2026, dateMonth: 6 })
    if (reason === 'context') {
      if (!placeMonth.data.timelineFiltersOpen) placeTap('onToggleTimelineFilters')
      placeTap('onTogglePhotos')
      assert.equal(pending.length, 0)
      assert.equal(placeMonth.data.filterDraft.mediaFilter, 'image')
      placeTap('onApplyTimelineFilters')
      await finishPlaceQuery('31,121', 6, ['pier-june'], { mediaFilter: 'image' })
    }
    enterPlaceKeyword('桥边')
    placeTap('onSearchConfirm')
    await finishPlaceQuery('31,121', 6, ['pier-june'], photoSearch)
  }
  console.log('编译 WXML：列表失效、空间切换和外部地点仍独立查询，旧清除结果失效')

  const beforeClearMonth = picker()
  placeTap('onClearPlaceMonth')
  await finishPlaceQuery('31,121', undefined, ['pier-june'], photoSearch)
  await expectIgnoredPicker(beforeClearMonth, '2026-07', 0)
  changePlaceMonth('2026-06')
  await finishPlaceQuery('31,121', 6, ['pier-june'], photoSearch)
  const beforeClearLocation = picker()
  placeTap('onClearContext')
  await finishPlaceQuery(undefined, 6, ['pier-june'], photoSearch)
  assert.equal(picker().attr.value, '2026-06', '清除地点后可继续按月找照片')
  await expectIgnoredPicker(beforeClearLocation, '2026-07', 6)
  console.log('编译 WXML：足迹跨月、月回顾跨地点，旧月份事件在换地点、切视图、详情返回及清除筛选后失效')

  const draftSearch = newPage()
  draftSearch.setData({ bootState: 'ready', filterTag: 'travel', locationKey: '30,121' })
  const render = () => renderMoments(draftSearch.data)
  const searchInput = () => findNode(render(), node => node.tag === 'wx-input')
  const editSearch = value => draftSearch[searchInput().attr.bindinput]({ detail: { value } })
  const confirmSearch = value => draftSearch[searchInput().attr.bindconfirm]({ detail: { value } })
  const action = handler => findNode(render(), node => node.attr?.bindtap === handler)
  const retryLabel = () => textOf(findNode(action('onRetry'), node => node.attr?.class?.split(/\s+/).includes('err-banner__retry')))
  editSearch('周末')
  const tapSearch = () => confirmSearch(searchInput().attr.value)
  assert.equal(searchInput().attr.confirmType, 'search')
  tapSearch()
  await tick()
  pending.shift().reject(new Error('查询失败'))
  await tick()
  editSearch(' 周末 ')
  assert.equal(action('onSearchConfirm'), undefined)
  assert.equal(retryLabel(), '重试「周末」')

  editSearch('旅行')
  assert.equal(pending.length, 0)
  assert.equal(findNode(render(), node => node.tag === 'wx-input').attr.value, '旅行')
  assert.equal(retryLabel(), '重试「周末」')
  assert.equal(searchInput().attr.confirmType, 'search')
  const retry = draftSearch[action('onRetry').attr.bindtap]()
  await tick()
  const oldQuery = pending.shift()
  assert.equal(oldQuery.options.keyword, '周末')
  assert.equal(oldQuery.options.tag, 'travel')
  assert.equal(oldQuery.options.locationKey, '30,121')
  oldQuery.resolve(result('weekend', 20, true))
  await retry
  assert.equal(draftSearch.data.searchKeyword, '旅行')
  assert.equal(draftSearch.data.rows[0].key, 'weekend0')
  assert.equal(searchInput().attr.confirmType, 'search')
  const status = () => findNode(render(), node => node.attr?.class?.split(/\s+/).includes('search-status'))
  assert.equal(textOf(status()), '当前显示「周末」的结果')
  assert.ok(action('onRestoreSearchInput'))

  const draftPaging = draftSearch.onReachBottom()
  pending.shift().reject(new Error('续页失败'))
  await draftPaging
  assert.equal(textOf(action('onRetryMore')), '继续加载「周末」')
  const refreshWithRows = draftSearch.onPullDownRefresh()
  await tick()
  pending.shift().reject(new Error('刷新失败'))
  await refreshWithRows
  assert.equal(timelineState(draftSearch.data), 'rows')
  assert.equal(retryLabel(), '重试「周末」')
  tapSearch()
  await tick()
  const updatedQuery = pending.shift()
  assert.equal(updatedQuery.options.keyword, '旅行')
  assert.equal(updatedQuery.options.tag, 'travel')
  assert.equal(updatedQuery.options.locationKey, '30,121')
  updatedQuery.resolve(result('travel', 1))
  await tick()
  assert.equal(draftSearch.data.rows[0].key, 'travel0')
  assert.equal(status(), undefined)
  assert.equal(action('onRetry'), undefined)
  assert.equal(action('onSearchConfirm'), undefined)
  console.log('编译 WXML：搜索请求「旅行」，重试请求「周末」，两者保留地点和标签')

  editSearch('   ')
  assert.equal(action('onSearchConfirm'), undefined)
  const blankClear = action('onClearSearch')
  assert.equal(textOf(blankClear), '清除')
  draftSearch[blankClear.attr.bindtap]({ currentTarget: { dataset: {
    actionRevision: blankClear.attr['data-action-revision'], preserveDraft: blankClear.attr['data-preserve-draft'],
  } } })
  await tick()
  const noKeyword = pending.shift()
  assert.equal(noKeyword.options.keyword, undefined)
  assert.equal(noKeyword.options.tag, 'travel')
  assert.equal(noKeyword.options.locationKey, '30,121')
  noKeyword.reject(new Error('筛选失败'))
  await tick()
  assert.equal(action('onSearchConfirm'), undefined)
  assert.equal(retryLabel(), '点此重试')
  editSearch('旅行')
  assert.equal(retryLabel(), '重试')
  assert.equal(searchInput().attr.confirmType, 'search')
  const retryNoKeyword = draftSearch[action('onRetry').attr.bindtap]()
  await tick()
  const oldFilters = pending.shift()
  assert.equal(oldFilters.options.keyword, undefined)
  assert.equal(oldFilters.options.tag, 'travel')
  assert.equal(oldFilters.options.locationKey, '30,121')
  oldFilters.resolve(result('filtered', 1))
  await retryNoKeyword
  assert.equal(draftSearch.data.searchKeyword, '旅行')

  editSearch('   ')
  const beforeBlankConfirm = calls.length
  assert.equal(action('onClearSearch'), undefined)
  assert.equal(action('onSearchConfirm'), undefined)
  confirmSearch('   ')
  await tick()
  assert.equal(calls.length, beforeBlankConfirm, 'confirming a blank draft without an active keyword must reuse a healthy feed')

  editSearch('旅行')
  tapSearch()
  await tick()
  pending.shift().reject(new Error('关键词搜索失败'))
  await tick()
  assert.equal(retryLabel(), '重试「旅行」')
  editSearch('   ')
  const beforeBlankRecovery = calls.length
  confirmSearch('   ')
  await tick()
  assert.equal(calls.length, beforeBlankRecovery + 1)
  const keyboardRecovery = pending.shift()
  assert.equal(keyboardRecovery.options.keyword, undefined)
  assert.equal(keyboardRecovery.options.tag, 'travel')
  assert.equal(keyboardRecovery.options.locationKey, '30,121')
  keyboardRecovery.resolve(result('keyboard-recovery', 1))
  await tick()
  assert.equal(draftSearch.data.rows[0].key, 'keyboard-recovery0')
  assert.equal(action('onRetry'), undefined)
  console.log('编译 WXML：空格确认复用无关键词结果，也能从失败的关键词搜索恢复到原有筛选')

  const adjacent = newPage()
  sync = deferred()
  const adjacentShow = adjacent.onShow()
  sync.resolve(ready)
  await tick()
  pending.shift().resolve(result('initial-adjacent', 1))
  await adjacentShow
  const adjacentView = predicate => findNode(renderMoments(adjacent.data), node => predicate(node.attr || {}))
  const adjacentTap = (handler, { mode } = {}) => {
    const binding = handler === 'onSearchConfirm' ? 'bindconfirm' : 'bindtap'
    const action = adjacentView(attr => attr[binding] === handler && (!mode || attr['data-mode'] === mode))
    assert.ok(action, `missing ${handler}`)
    const dataset = Object.fromEntries(Object.entries(action.attr)
      .filter(([key]) => key.startsWith('data-'))
      .map(([key, value]) => [key.slice(5).replace(/-([a-z])/g, (_, letter) => letter.toUpperCase()), value]))
    return adjacent[action.attr[binding]]({ currentTarget: { dataset }, detail: { x: 1, y: 1 } })
  }
  const adjacentInput = value => adjacent[adjacentView(attr => attr.bindinput).attr.bindinput]({ detail: { value } })
  adjacent.setData({ filterTag: 'travel', mediaFilter: 'image', locationKey: '30,121', dateYear: 2026, dateMonth: 6 })
  const beforeAdopt = keyboardDismissals
  adjacentInput('周末')
  adjacentTap('onSearchConfirm')
  await tick()
  pending.shift().reject(new Error('查询失败'))
  await tick()

  adjacentInput(' 旅行 ')
  const beforeRetry = keyboardDismissals
  const retryAdjacent = adjacentTap('onRetry')
  await tick()
  const previousSearch = pending.shift()
  assert.equal(previousSearch.options.keyword, '周末')
  const beforeSwitch = keyboardDismissals
  adjacentTap('onSwitchView', { mode: 'collections' })
  assert.equal(adjacentView(attr => attr.bindinput), undefined)
  collections.resolve({ tags: [], places: [] })
  previousSearch.resolve(result('no-match', 0))
  await retryAdjacent
  adjacentTap('onSwitchView', { mode: 'timeline' })
  assert.equal(adjacentView(attr => attr.bindinput).attr.value, ' 旅行 ')
  assert.equal(adjacent.data.submittedKeyword, '周末')
  assert.equal(pending.length, 0, 'return should reuse the finished retry')

  const beforeClearAll = keyboardDismissals
  const clearAdjacent = adjacentTap('onClearAllFilters')
  await tick()
  const unfiltered = pending.shift()
  for (const key of ['keyword', 'tag', 'mediaFilter', 'locationKey', 'locationName', 'year', 'month']) {
    assert.equal(unfiltered.options[key], undefined, `showing all memories must clear ${key}`)
  }
  unfiltered.resolve(result('unfiltered', 1))
  await clearAdjacent
  assert.equal(adjacentView(attr => attr.bindinput).attr.value, ' 旅行 ', 'showing all memories must preserve a different unsubmitted draft')
  assert.equal(adjacent.data.submittedKeyword, '')
  assert.ok(adjacentView(attr => attr.bindconfirm === 'onSearchConfirm'))
  assert.equal(beforeRetry, beforeAdopt + 1, 'tap Search should request keyboard dismissal')
  assert.equal(beforeSwitch, beforeRetry + 1, 'tap Retry should request keyboard dismissal')
  assert.equal(beforeClearAll, beforeSwitch + 1, 'leaving the timeline should dismiss the keyboard once')
  assert.equal(keyboardDismissals, beforeClearAll + 1, 'showing all memories should request keyboard dismissal')

  adjacent.onTapScene({ currentTarget: { dataset: { id: 'unfiltered0' } } })
  assert.equal(navigations.at(-1), '/pages/moment-detail/moment-detail?id=unfiltered0')
  sync = deferred()
  const returnedFromDetail = adjacent.onShow()
  sync.resolve(ready)
  await tick()
  assert.equal(pending.length, 0, 'return from detail should reuse the current results')
  await returnedFromDetail
  assert.equal(adjacentView(attr => attr.bindinput).attr.value, ' 旅行 ')

  adjacentTap('onSearchConfirm')
  await tick()
  const newSearch = pending.shift()
  assert.equal(newSearch.options.keyword, '旅行')
  for (const key of ['tag', 'mediaFilter', 'locationKey', 'locationName', 'year', 'month']) {
    assert.equal(newSearch.options[key], undefined, `submitting the recovered draft must not restore ${key}`)
  }
  const beforeClear = keyboardDismissals
  adjacentTap('onClearSearch')
  await tick()
  const afterClear = pending.shift()
  assert.equal(afterClear.options.keyword, undefined)
  afterClear.resolve(result('cleared-adjacent', 1))
  newSearch.resolve(result('late-adjacent', 1))
  await tick()
  assert.equal(adjacentView(attr => attr.bindinput).attr.value, '')
  assert.equal(adjacent.data.rows[0].key, 'cleared-adjacent0')
  assert.equal(keyboardDismissals, beforeClear + 1, 'clearing the keyword should request keyboard dismissal')
  console.log('编译 WXML：重试后切换合辑并返回保留草稿，查看全部保留新词，清除后忽略迟到搜索')

  // A replacement query must win over both the previous collection read and its return scroll.
  adjacentInput(' 上次已提交 ')
  adjacentTap('onSearchConfirm')
  await tick()
  const originalSearch = pending.shift()
  originalSearch.resolve(result('original-search', 2))
  await tick()
  adjacentInput(' 另一份草稿 ')
  adjacent.onPageScroll({ scrollTop: 620 })
  adjacentTap('onSwitchView', { mode: 'collections' })
  const albumPull = adjacent.onPullDownRefresh()
  collections.resolve({ tags: [{ key: 'daily', label: '合成主题', count: 2 }], places: [] })
  await albumPull
  adjacent.onPageScroll({ scrollTop: 80 })
  adjacentTap('onTapCollectionTag')
  await tick()
  const albumRead = pending.shift()
  assert.equal(albumRead.options.keyword, undefined)
  adjacentTap('onReturnToCollectionSearch')
  await tick()
  const restoreRead = pending.shift()
  assert.equal(restoreRead.options.keyword, '上次已提交')
  assert.equal(adjacentView(attr => attr.bindinput).attr.value, ' 另一份草稿 ')
  adjacentInput('更新的查询')
  adjacentTap('onSearchConfirm')
  await tick()
  const newQuery = pending.shift()
  assert.equal(newQuery.options.keyword, '更新的查询')
  const returnScrollCount = scrolls.length
  newQuery.resolve(result('new-query', 1))
  await tick()
  restoreRead.reject(new Error('旧查询失败'))
  albumRead.resolve(result('old-album', 2))
  await tick()
  assert.equal(adjacent.data.resultSearchKeyword, '更新的查询')
  assert.equal(adjacent.data.rows[0].key, 'new-query0')
  assert.equal(adjacentView(attr => attr.bindtap === 'onReturnToCollectionSearch'), undefined)
  assert.equal(adjacent.data.loadError, '')
  assert.equal(scrolls.length, returnScrollCount)
  adjacent.onUnload()
  console.log('第169轮编译 WXML：回查找后立即提交新词，旧合辑与搜索回执均未改写结果或滚动')

  let paged = newPage()
  const roundTripShow = async () => {
    sync = deferred()
    const shown = paged.onShow()
    sync.resolve(ready)
    await tick()
    return { shown, request: pending.shift() }
  }
  const pagedView = () => renderMoments(paged.data)
  const tapPaged = (handler, matches = () => true) => {
    const binding = handler === 'onSearchConfirm' ? 'bindconfirm' : 'bindtap'
    const node = findNode(pagedView(), node => node.attr?.[binding] === handler && matches(node.attr))
    assert.ok(node, `missing compiled ${handler}`)
    const dataset = Object.fromEntries(Object.entries(node.attr)
      .filter(([key]) => key.startsWith('data-'))
      .map(([key, value]) => [key.slice(5).replace(/-([a-z])/g, (_, letter) => letter.toUpperCase()), value]))
    return paged[node.attr[binding]]({ currentTarget: { dataset }, detail: { x: 1, y: 1 } })
  }
  const firstPaged = await roundTripShow()
  firstPaged.request.resolve(result('initial', 1))
  await firstPaged.shown
  tapPaged('onSwitchView', attr => attr['data-mode'] === 'collections')
  collections.resolve({ tags: [], places: [{ key: '30,121', name: '周末公园', count: 40 }] })
  await tick()
  tapPaged('onPickCollectionSection', attr => attr['data-collection-section'] === 'places')
  tapPaged('onTapCollectionPlace')
  await tick()
  assert.equal(pending[0].options.locationKey, '30,121')
  pending.shift().resolve(result('place', 1))
  await tick()
  const photos = tapPaged('onTogglePhotos')
  assert.equal(pending[0].options.mediaFilter, 'image')
  pending.shift().resolve(result('photos', 1))
  await photos
  const enterKeyword = value => {
    const input = findNode(pagedView(), node => node.tag === 'wx-input')
    paged[input.attr.bindinput]({ detail: { value } })
  }
  enterKeyword('周末')
  tapPaged('onSearchConfirm')
  const photo = 'https://test.invalid/weekend.jpg'
  const fixture = result('match', 40).items.map(item => ({ ...item, content: '周末公园', images: [photo] }))
  const assertSearchScope = options => {
    assert.equal(options.locationKey, '30,121')
    assert.equal(options.mediaFilter, 'image')
    assert.equal(options.keyword, '周末')
  }
  const pageOne = pending.shift()
  assertSearchScope(pageOne.options)
  const nextCursor = { id: 'match19', date: '2026-01-01' }
  pageOne.resolve({ items: fixture.slice(0, 20), total: 40, hasMore: true, nextCursor })
  await tick()
  const pageTwo = paged.onReachBottom()
  const pagination = pending.shift()
  assertSearchScope(pagination.options)
  assert.equal(pagination.options.skip, 20)
  assert.equal(pagination.options.cursor, nextCursor)
  pagination.resolve({ items: fixture.slice(20), total: 40, hasMore: false })
  await pageTwo
  enterKeyword('未提交的新词')
  viewport = {
    scrollTop: 2220,
    cards() {
      const view = pagedView()
      const grid = findNode(view, node => node.attr?.class?.split(/\s+/).includes('photo-album__grid'))
      const container = grid || findNode(view, node => node.attr?.class?.split(/\s+/).includes('reel-stream'))
      const handler = grid ? 'onTapAlbumPhoto' : 'onTapScene'
      const cards = []
      findNode(container, node => {
        if (node.attr?.bindtap === handler) cards.push(node)
        return false
      })
      return cards.map((node, index) => {
        const top = index * 100 - this.scrollTop
        return { dataset: { id: node.attr['data-id'], photoKey: node.attr['data-photo-key'] }, top, bottom: top + 100 }
      })
    },
  }
  const anchorTop = () => viewport.cards().find(card => card.dataset.id === 'match22').top
  const originalTop = anchorTop()
  assert.equal(originalTop, -20)
  paged.onPageScroll({ scrollTop: viewport.scrollTop })
  const openGridOriginal = id => {
    tapPaged('onTapAlbumPhoto', attr => attr['data-id'] === id)
    assert.equal(paged.data.albumViewer.photo.id, id)
    tapPaged('onOpenAlbumOriginal')
  }
  openGridOriginal('match22')
  const detailRoute = new URL(navigations.at(-1), 'https://test.invalid')
  assert.equal(detailRoute.pathname, '/pages/moment-detail/moment-detail')
  assert.equal(detailRoute.searchParams.get('id'), 'match22')
  assertSearchScope(JSON.parse(detailRoute.searchParams.get('filters')))
  paged.onHide()
  stale = true
  const invalidated = await roundTripShow()
  assertSearchScope(invalidated.request.options)
  assert.equal(invalidated.request.options.limit, 40)
  assert.equal(viewport.cards().length, 40, 'keep rendered results during refresh')
  invalidated.request.resolve({ items: fixture.slice(1), total: 39, hasMore: false })
  await invalidated.shown
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.equal(paged.data.albumViewer.photo.id, 'match22')
  tapPaged('onCloseAlbumViewer')
  const invalidatedTop = anchorTop()
  console.log(`详情失效刷新：${viewport.cards().length} 条，原卡片顶部 ${originalTop}px → ${invalidatedTop}px（scrollTop ${scrolls.at(-1)}）`)
  assert.equal(viewport.cards().length, 39)
  assert.equal(findNode(pagedView(), node => node.tag === 'wx-input').attr.value, '未提交的新词')
  assert.match(findNode(pagedView(), node => node.attr?.bindtap === 'onTogglePhotos').attr.class, /\bis-on\b/)
  assert.ok(findNode(pagedView(), node => node.attr?.bindtap === 'onClearContext'))

  // Start the background case with the same card in view in both versions.
  viewport.scrollTop += invalidatedTop - originalTop
  paged.onPageScroll({ scrollTop: viewport.scrollTop })
  paged.onHide()
  now += 15001
  const foregrounded = await roundTripShow()
  assertSearchScope(foregrounded.request.options)
  assert.equal(foregrounded.request.options.limit, 40)
  foregrounded.request.resolve({ items: fixture, total: 40, hasMore: false })
  await foregrounded.shown
  await new Promise(resolve => setTimeout(resolve, 0))
  const foregroundedTop = anchorTop()
  console.log(`后台超时刷新：${viewport.cards().length} 条，原卡片顶部 ${foregroundedTop}px（scrollTop ${scrolls.at(-1)}）`)
  assert.deepEqual([invalidatedTop, foregroundedTop], [originalTop, originalTop], 'refresh must keep the same card at the same viewport position')
  assert.deepEqual(scrolls, [2120, 2220])

  const loadedFeed = {
    collectionOverviewReturn: paged.collectionOverviewReturn,
    data: { ...paged.data },
    pageVisible: paged.pageVisible,
    rawMoments: paged.rawMoments,
    feedAlbumPhotos: paged.feedAlbumPhotos.slice(),
    albumIndex: new Map(paged.albumIndex),
    loadedQueryKey: paged.loadedQueryKey,
    likeOwner: paged.likeOwner,
    lastRefreshedAt: paged.lastRefreshedAt,
  }
  const restoreLoadedFeed = () => Object.assign(newPage(), loadedFeed, {
    data: structuredClone(loadedFeed.data),
    feedAlbumPhotos: loadedFeed.feedAlbumPhotos.slice(),
    albumIndex: new Map(loadedFeed.albumIndex),
  })
  paged.onPageScroll({ scrollTop: viewport.scrollTop })
  paged.onHide()
  stale = true
  const deletedAnchor = await roundTripShow()
  const neighborTop = viewport.cards().find(card => card.dataset.id === 'match23').top
  deletedAnchor.request.resolve({ items: fixture.filter(item => item.id !== 'match22'), total: 39, hasMore: false })
  await deletedAnchor.shown
  assert.equal(viewport.cards().some(card => card.dataset.id === 'match22'), false)
  assert.equal(viewport.cards().find(card => card.dataset.id === 'match23').top, neighborTop)
  assert.deepEqual(scrolls, [2120, 2220, 2120])

  const savedOffset = viewport.scrollTop
  paged.onPageScroll({ scrollTop: savedOffset })
  paged.onHide()
  stale = true
  const allAnchorsDeleted = await roundTripShow()
  const remaining = fixture.filter((_, index) => index < 19 || index > 25)
  viewport.scrollTop = 2000
  allAnchorsDeleted.request.resolve({ items: remaining, total: remaining.length, hasMore: false })
  await allAnchorsDeleted.shown
  assert.equal(viewport.scrollTop, savedOffset, 'fall back to the saved offset when no anchor candidate remains')
  assert.deepEqual(scrolls, [2120, 2220, 2120, savedOffset])

  const round170RestoreCases = [
    { name: '捕获回调前主动滚动', phase: 'capture', action: 'scroll' },
    { name: '刷新请求期间主动滚动', phase: 'request', action: 'scroll' },
    { name: '恢复回调前主动滚动', phase: 'restore', action: 'scroll' },
    { name: '捕获回调前换标签', phase: 'capture', action: 'tag' },
    { name: '刷新请求期间换标签', phase: 'request', action: 'tag', missingLayout: true },
    { name: '恢复回调前换标签', phase: 'restore', action: 'tag' },
    { name: '刷新请求期间离页', phase: 'request', action: 'hide', missingLayout: true },
    { name: '恢复回调前离页', phase: 'restore', action: 'hide' },
    { name: '恢复回调前切到合辑再返回', phase: 'restore', action: 'switch' },
    { name: '未取得布局，偏移兜底执行前主动滚动', phase: 'fallback', action: 'scroll', missingLayout: true },
    { name: '未取得布局，偏移兜底执行前换标签', phase: 'fallback', action: 'tag', missingLayout: true },
  ]
  const restoreFailures = []
  for (const { name, phase, action, missingLayout } of round170RestoreCases) {
    paged = restoreLoadedFeed()
    viewport.scrollTop = 2220
    paged.onPageScroll({ scrollTop: viewport.scrollTop })
    paged.onHide()
    stale = true
    deferMeasurement = true
    const beforeScrolls = scrolls.length
    const { shown, request } = await roundTripShow()
    assert.equal(request, undefined, name)
    assert.equal(measurements.length, 1, name)
    const capture = measurements.shift()
    const refreshResult = { items: fixture.slice(1), total: 39, hasMore: false }
    let refresh
    if (phase !== 'capture') {
      if (missingLayout) capture([])
      else capture()
      await tick()
      refresh = pending.shift()
      assertSearchScope(refresh.options)
      assert.equal(refresh.options.limit, 40, name)
    }
    if (phase === 'restore') {
      refresh.resolve(refreshResult)
      await tick()
      await tick()
      assert.equal(measurements.length, 1, name)
    }
    if (phase === 'fallback') {
      restoreTimers = []
      refresh.resolve(refreshResult)
      await tick()
      assert.equal(measurements.length, 0, name)
      assert.equal(restoreTimers.length, 1, name)
    }

    if (action === 'scroll') {
      viewport.scrollTop = 2640
      paged.onPageScroll({ scrollTop: viewport.scrollTop })
    } else if (action === 'tag') {
      tapPaged('onPickFilter', attr => attr['data-key'] === 'travel')
      await tick()
      const tagged = pending.shift()
      assertSearchScope(tagged.options)
      assert.equal(tagged.options.tag, 'travel', name)
      tagged.resolve(result('tagged', 1))
      await tick()
      const selected = findNode(pagedView(), node => node.attr?.bindtap === 'onPickFilter' && node.attr['data-key'] === 'travel')
      assert.match(selected.attr.class, /\bis-on\b/, name)
      assert.equal(paged.data.rows[0].key, 'tagged0', name)
    } else if (action === 'hide') {
      paged.onHide()
    } else {
      const timelineTab = findNode(pagedView(), node => node.attr?.['data-mode'] === 'timeline')
      assert.equal(timelineTab.attr.ariaSelected, true, 'the photo wall remains within the timeline')
      const photoWall = findNode(pagedView(), node => node.attr?.bindtap === 'onTogglePhotoWall')
      assert.equal(photoWall.attr.ariaPressed, true)
      tapPaged('onSwitchView', attr => attr['data-mode'] === 'collections')
      assert.equal(measurements.length, 2, 'switching to collections captures its own anchor')
      measurements.pop()()
      collections.resolve({ tags: [], places: [] })
      await tick()
      restoreTimers = []
      tapPaged('onSwitchView', attr => attr['data-mode'] === timelineTab.attr['data-mode'])
      assert.equal(restoreTimers.length, 1, 'returning from collections schedules its own restore')
      restoreTimers.shift()()
      restoreTimers = undefined
      await tick()
      assert.equal(measurements.length, 2, 'both detail and collection return measurements are pending')
      measurements.pop()()
    }

    if (phase === 'capture') {
      capture()
      await tick()
      refresh = pending.shift()
      assert.equal(Boolean(refresh), action !== 'tag', name)
    }
    if (phase === 'capture' || phase === 'request') refresh?.resolve(refreshResult)
    if (phase === 'fallback') {
      restoreTimers.shift()()
      restoreTimers = undefined
    }
    await tick()
    await tick()
    if (measurements.length) measurements.shift()()
    let showCompleted = false
    void shown.then(() => { showCompleted = true })
    await new Promise(resolve => setTimeout(resolve, 0))
    assert.ok(showCompleted, `show did not complete: ${name}`)
    assert.equal(measurements.length, 0, name)
    assert.equal(pending.length, 0, name)
    if (action === 'tag') assert.equal(paged.data.rows[0].key, 'tagged0', name)
    const expectedTop = action === 'scroll' ? 2640 : 2220
    const requestedScrolls = scrolls.slice(beforeScrolls)
    console.log(`${name}：scrollTop ${viewport.scrollTop}px，旧恢复命令 [${requestedScrolls}]`)
    if (viewport.scrollTop !== expectedTop || requestedScrolls.length) restoreFailures.push(name)
  }
  assert.deepEqual(restoreFailures, [], 'obsolete restores must not issue pageScrollTo')
  deferMeasurement = false

  paged = restoreLoadedFeed()
  enterKeyword('周末公园')
  const measureCards = viewport.cards
  const retryControl = () => findNode(pagedView(), node => node.attr?.bindtap === 'onRetry')
  // The retry banner and the first card fit in the same viewport near the top of the list.
  viewport = {
    scrollTop: 320,
    cards() {
      const listTop = 440 + (retryControl() ? 60 : 0)
      return measureCards.call(this).map(card => ({ ...card, top: card.top + listTop, bottom: card.bottom + listTop }))
    },
  }
  const firstPhotoTop = () => viewport.cards().find(card => card.dataset.id === 'match0').top
  paged.onPageScroll({ scrollTop: viewport.scrollTop })
  const photoCard = findNode(pagedView(), node => node.attr?.['data-id'] === 'match0' && node.attr.bindtap === 'onTapAlbumPhoto')
  assert.ok(findNode(photoCard, node => node.attr?.src === photo))
  openGridOriginal('match0')
  const photoRoute = new URL(navigations.at(-1), 'https://test.invalid')
  const opened = fixture.find(item => item.id === photoRoute.searchParams.get('id'))
  assert.equal(photoRoute.pathname, '/pages/moment-detail/moment-detail')
  assert.equal(opened.id, 'match0')
  assertSearchScope(JSON.parse(photoRoute.searchParams.get('filters')))
  const photoDetail = compilePage('moment-detail')({ found: true, item: {
    content: opened.content, imgCount: opened.images.length,
    images: opened.images.map(src => ({ key: src, src })),
  } })
  assert.ok(findNode(photoDetail, node => node.tag === 'wx-image' && node.attr.src === photo))

  const assertReturnedSearch = (count, top) => {
    assert.equal(viewport.cards().length, count)
    assert.equal(firstPhotoTop(), top)
    assert.equal(findNode(pagedView(), node => node.tag === 'wx-input').attr.value, '周末公园')
    assert.match(findNode(pagedView(), node => node.attr?.bindtap === 'onTogglePhotos').attr.class, /\bis-on\b/)
    assert.equal(textOf(findNode(pagedView(), node => node.attr?.bindtap === 'onClearContext')), '清除地点 ×')
  }
  const beforeOfflineReturn = scrolls.length
  const beforeOfflineTop = firstPhotoTop()
  paged.onHide()
  const quickReturn = await roundTripShow()
  assert.equal(quickReturn.request, undefined, 'a quick return should keep the current results without querying')
  await quickReturn.shown
  assertReturnedSearch(40, 120)
  assert.equal(paged.data.albumViewer.photo.id, 'match0')
  tapPaged('onCloseAlbumViewer')
  openGridOriginal('match0')
  paged.onHide()
  stale = true
  const returningOffline = await roundTripShow()
  assertSearchScope(returningOffline.request.options)
  assertReturnedSearch(40, 120)
  returningOffline.request.reject(new Error('模拟断网'))
  await returningOffline.shown
  await new Promise(resolve => setTimeout(resolve, 0))
  const beforeRetryTop = 180
  assertReturnedSearch(40, beforeRetryTop)
  assert.match(textOf(retryControl()), /当前显示上次加载的内容重试「周末」/)
  const retryChanged = tapPaged('onRetry')
  await tick()
  const changed = pending.shift()
  assertSearchScope(changed.options)
  assert.equal(changed.options.limit, 40)
  const updatedResults = [{ ...fixture[0], id: 'new-photo' }, ...fixture.slice(0, 38)]
  changed.resolve({ items: updatedResults, total: 39, hasMore: false })
  await retryChanged
  const changedTop = firstPhotoTop()
  console.log(`编译 WXML：照片原文返回，待查及断网时保留 40 条，重试返回 39 条；原卡片顶部 ${beforeRetryTop}px → ${changedTop}px`)
  assertReturnedSearch(39, beforeOfflineTop)
  assert.ok(scrolls.slice(beforeOfflineReturn).includes(420))

  paged.onHide()
  stale = true
  const failedAgain = await roundTripShow()
  failedAgain.request.reject(new Error('模拟再次断网'))
  await failedAgain.shown
  await new Promise(resolve => setTimeout(resolve, 0))
  const retryBeforeClear = tapPaged('onRetry')
  await tick()
  const lateRetry = pending.shift()
  assertSearchScope(lateRetry.options)
  const beforeCancel = scrolls.length
  tapPaged('onClearSearch')
  const cleared = pending.shift()
  assert.equal(cleared.options.keyword, undefined)
  assert.equal(cleared.options.locationKey, '30,121')
  assert.equal(cleared.options.mediaFilter, 'image')
  cleared.resolve(result('place-photos', 1))
  await tick()
  lateRetry.resolve({ items: fixture, total: 40, hasMore: false })
  await retryBeforeClear
  assert.equal(viewport.cards()[0].dataset.id, 'place-photos0')
  assert.equal(scrolls.length, beforeCancel, 'an obsolete retry must not scroll the cleared results')
  enterKeyword('周末公园')
  tapPaged('onSearchConfirm')
  const similarSearch = pending.shift()
  assert.equal(similarSearch.options.keyword, '周末公园')
  assert.equal(similarSearch.options.locationKey, '30,121')
  assert.equal(similarSearch.options.mediaFilter, 'image')
  similarSearch.resolve(result('park', 1))
  await tick()
  assert.equal(viewport.cards()[0].dataset.id, 'park0')
  console.log('编译 WXML：取消搜索后仍在原地点的照片筛选，迟到的重试结果和滚动恢复失效，随后可提交相似词')

  const collectionPhotoOffsets = []
  for (const [entry, filter, failsFirst] of [
    ['onTapCollectionPlace', { locationKey: '30,121' }, false],
    ['onTapCollectionTag', { tag: 'daily' }, true],
  ]) {
    paged.onUnload()
    viewport = undefined
    paged = newPage()
    const initial = await roundTripShow()
    initial.request.resolve(result('initial', 1))
    await initial.shown
    tapPaged('onSwitchView', attr => attr['data-mode'] === 'collections')
    collections.resolve({
      tags: [{ key: 'daily', label: '合成主题', count: 3 }],
      places: [{ key: '30,121', name: '周末公园', count: 3 }],
    })
    await tick()
    if (entry === 'onTapCollectionPlace') tapPaged('onPickCollectionSection', attr => attr['data-collection-section'] === 'places')
    tapPaged(entry)
    await tick()
    const assertCollectionScope = (options, photosOnly) => {
      assert.equal(options.locationKey, filter.locationKey)
      assert.equal(options.tag, filter.tag)
      assert.equal(options.mediaFilter, photosOnly ? 'image' : undefined)
      assert.equal(options.keyword, undefined)
    }
    const album = pending.shift()
    assertCollectionScope(album.options, false)
    album.resolve({ items: [...fixture.slice(0, 2), { id: 'text-only', content: '纯文字回忆' }], total: 3, hasMore: false })
    await tick()
    const filterPhotos = tapPaged('onTogglePhotos')
    const photoRead = pending.shift()
    assertCollectionScope(photoRead.options, true)
    photoRead.resolve({ items: fixture.slice(0, 2), total: 2, hasMore: false })
    await filterPhotos
    assert.equal(findNode(pagedView(), node => node.attr?.['data-id'] === 'text-only'), undefined)
    viewport = {
      scrollTop: 320,
      cards() {
        const listTop = 440 + (retryControl() ? 60 : 0)
        return measureCards.call(this).map(card => ({ ...card, top: card.top + listTop, bottom: card.bottom + listTop }))
      },
    }
    assert.ok(findNode(pagedView(), node => node.attr?.src === photo))
    paged.onPageScroll({ scrollTop: viewport.scrollTop })
    openGridOriginal('match0')
    const route = new URL(navigations.at(-1), 'https://test.invalid')
    assert.equal(route.pathname, '/pages/moment-detail/moment-detail')
    assert.equal(route.searchParams.get('id'), 'match0')
    assertCollectionScope(JSON.parse(route.searchParams.get('filters')), true)
    paged.onHide()
    stale = true
    const returning = await roundTripShow()
    assertCollectionScope(returning.request.options, true)
    assert.equal(firstPhotoTop(), 120)
    const changed = { items: [fixture[2], ...fixture.slice(0, 2)], total: 3, hasMore: false }
    const before = firstPhotoTop()
    if (failsFirst) {
      returning.request.reject(new Error('模拟照片列表刷新失败'))
      await returning.shown
      await new Promise(resolve => setTimeout(resolve, 0))
      assert.deepEqual(viewport.cards().map(card => card.dataset.id), ['match0', 'match1'])
      assert.equal(firstPhotoTop(), before + 60, 'failure banner shifts the visible tile until retry restores the original anchor')
      const retry = tapPaged('onRetry')
      await tick()
      const request = pending.shift()
      assertCollectionScope(request.options, true)
      request.resolve(changed)
      await retry
    } else {
      returning.request.resolve(changed)
      await returning.shown
    }
    assert.deepEqual(viewport.cards().map(card => card.dataset.id), ['match2', 'match0', 'match1'])
    assert.match(findNode(pagedView(), node => node.attr?.bindtap === 'onTogglePhotos').attr.class, /\bis-on\b/)
    assert.equal(pending.length, 0)
    const after = firstPhotoTop()
    console.log(`第171轮 ${failsFirst ? '主题合辑断网后重试' : '地点合辑详情返回'}：原照片卡片顶部 ${before}px → ${after}px`)
    collectionPhotoOffsets.push(after - before)
  }
  assert.deepEqual(collectionPhotoOffsets, [0, 0], 'collection photo returns must preserve the original card position without a keyword')
  paged.onUnload()
  viewport = undefined

  const pulling = newPage()
  pulling.setData({ bootState: 'ready' })
  pulling.onSearchInput({ detail: { value: '周末' } })
  pulling.onSearchConfirm()
  await tick()
  pending.shift().resolve(result('before-pull', 1))
  await tick()
  const previousStoppedPulls = stoppedPulls
  const pull = pulling.onPullDownRefresh()
  await tick()
  const refreshingSearch = pending.shift()
  assert.equal(refreshingSearch.options.keyword, '周末')
  assert.equal(stoppedPulls, previousStoppedPulls)
  pulling.onSwitchView(mode('collections'))
  assert.equal(stoppedPulls, previousStoppedPulls + 1, '切出时间线时立即结束下拉等待')
  const switchedCollections = collections
  refreshingSearch.resolve(result('after-pull', 1))
  await tick()
  assert.equal(collections, switchedCollections, 'refresh must not restart the collections request started by the tab switch')
  await pull
  assert.equal(stoppedPulls, previousStoppedPulls + 1)
  switchedCollections.resolve({ tags: [{ key: 'travel', label: '旅行', count: 2 }], places: [] })
  await tick()
  assert.equal(pulling.data.secondaryLoading, false)
  assert.equal(pulling.data.collectionTagTotal, 2)
  pulling.onSwitchView(mode('timeline'))
  assert.equal(pulling.data.rows[0].key, 'after-pull0')

  pulling.onSwitchView(mode('collections'))
  const collectionPull = pulling.onPullDownRefresh()
  await tick()
  assert.equal(pending.length, 0, '合辑下拉不请求隐藏的时间线')
  assert.notEqual(collections, switchedCollections, '合辑下拉应请求当前标签')
  assert.equal(pulling.data.secondaryLoading, true)
  assert.equal(stoppedPulls, previousStoppedPulls + 1)
  collections.resolve({ tags: [], places: [] })
  await tick()
  assert.equal(stoppedPulls, previousStoppedPulls + 2, '合辑更新后结束下拉等待')
  await collectionPull
  assert.equal(pulling.data.collectionTagTotal, 0)
  assert.equal(pulling.data.loading, false)
  pulling.onSwitchView(mode('timeline'))
  assert.equal(pulling.data.rows[0].key, 'after-pull0')
  assert.equal(pending.length, 0, '返回未标脏的时间线复用已加载结果')

  pulling.onSwitchView(mode('map'))
  const initialMap = map
  initialMap.resolve({ places: [], cities: [] })
  await tick()
  const mapPull = pulling.onPullDownRefresh()
  await tick()
  assert.equal(pending.length, 0, '足迹下拉不请求隐藏的时间线')
  assert.notEqual(map, initialMap, '足迹下拉应立即发出足迹请求')
  assert.equal(pulling.embeddedMap.data.loading, true)
  const oldMapPull = map
  pulling.onSwitchView(mode('collections'))
  const newerPull = pulling.onPullDownRefresh()
  const toastCount = toasts.length
  oldMapPull.reject(new Error('过期足迹刷新失败'))
  await mapPull
  assert.equal(stoppedPulls, previousStoppedPulls + 2, '旧下拉不关闭当前标签的刷新指示器')
  assert.equal(pulling.data.secondaryLoading, true)
  assert.equal(pulling.embeddedMap.data.loadError, '')
  assert.equal(toasts.length, toastCount)
  collections.resolve({ tags: [{ key: 'travel', label: '旅行', count: 3 }], places: [] })
  await newerPull
  assert.equal(stoppedPulls, previousStoppedPulls + 3)
  assert.equal(pulling.data.collectionTagTotal, 3)
  assert.equal(pulling.data.secondaryError, '')
  assert.equal(pending.length, 0)

  stale = true
  pulling.onSwitchView(mode('timeline'))
  await tick()
  assert.equal(stale, false, '只在返回时间线时消费脏状态')
  assert.equal(pending.length, 1)
  const dirtyFeed = pending.shift()
  assert.equal(dirtyFeed.options.keyword, '周末')
  dirtyFeed.resolve(result('dirty-return', 1))
  await tick()
  assert.equal(pulling.data.rows[0].key, 'dirty-return0')
  assert.equal(pending.length, 0)
  console.log('#61 合辑、足迹下拉的隐藏时间线请求均为 0；跨标签旧下拉不终止新下拉，切回脏时间线只查 1 次')

  // A same-version search return refreshes visible interactions without resending equal values.
  paged = newPage()
  const timelineVersion = 7
  const cards = result('interaction', 6).items.map(item => ({
    ...item, content: '周末', images: [photo], likedByMe: false, likeCount: 0, commentCount: 1,
  }))
  const fullPage = { items: cards, total: cards.length, hasMore: false, nextCursor: null, timelineVersion }
  const initialInteractionsPage = await roundTripShow()
  initialInteractionsPage.request.resolve(fullPage)
  await initialInteractionsPage.shown
  enterKeyword('周末')
  tapPaged('onSearchConfirm')
  await tick()
  assert.equal(pending[0].options.keyword, '周末')
  pending.shift().resolve(fullPage)
  await tick()
  const likeDisplay = id => {
    const button = findNode(pagedView(), node => node.attr?.catchtap === 'onToggleSceneLike' && node.attr['data-id'] === id)
    const icon = findNode(button, node => node.tag === 'wx-ui-icon')
    return [icon?.attr.name, textOf(button).trim(), button.attr.ariaPressed]
  }
  const visibleIds = cards.slice(0, 5).map(item => item.id)
  const [firstId, secondId] = visibleIds
  viewport = {
    scrollTop: 0,
    cards() {
      const stream = findNode(pagedView(), node => node.attr?.class?.split(/\s+/).includes('reel-stream'))
      return stream.children.filter(node => node.attr?.bindtap === 'onTapScene').map((node, i) => ({
        dataset: { id: node.attr['data-id'] }, top: i * 160, bottom: (i + 1) * 160,
      }))
    },
  }
  const interactionRequests = []
  const interactions = cards.map(({ id, likedByMe, likeCount, commentCount }) => ({ id, likedByMe, likeCount, commentCount }))
  const store = modules['../../services/store']
  store.getMomentInteractions = async ids => {
    interactionRequests.push(Array.from(ids))
    return interactions.filter(({ id }) => ids.includes(id))
  }
  wx.getWindowInfo = () => ({ windowHeight: 800 })
  const navigate = wx.navigateTo
  let detailEvents
  wx.navigateTo = options => {
    navigate(options)
    detailEvents = options.events
  }
  const submissions = []
  const setData = paged.setData
  paged.setData = function (patch, rendered) {
    if (Object.keys(patch).some(key => /^rows\[\d+\]\./.test(key))) submissions.push(structuredClone(patch))
    setData.call(this, patch, rendered)
  }
  const measureReturn = async (prepare = () => {}) => {
    const beforeNavigation = navigations.length
    tapPaged('onTapScene', attr => attr['data-id'] === firstId)
    assert.equal(navigations.length, beforeNavigation + 1)
    const route = new URL(navigations.at(-1), 'https://test.invalid')
    assert.equal(route.searchParams.get('id'), firstId)
    assert.equal(JSON.parse(route.searchParams.get('filters')).keyword, '周末')
    prepare()
    paged.onHide()
    now += 30000
    submissions.length = 0
    const beforeFeed = calls.length
    const beforeInteractions = interactionRequests.length
    const { shown, request } = await roundTripShow()
    assert.equal(request.options.expectedTimelineVersion, timelineVersion)
    assert.equal(request.options.cursor, null)
    assert.equal(request.options.keyword, '周末')
    request.resolve({ items: [], hasMore: false, timelineUnchanged: true, timelineVersion })
    await shown
    await tick()
    assert.equal(calls.length - beforeFeed, 1, 'one version check per return')
    assert.deepEqual(interactionRequests.slice(beforeInteractions), [visibleIds])
    assert.equal(pending.length, 0)
    assert.deepEqual(viewport.cards().map(card => card.dataset.id), cards.map(card => card.id))
    return {
      fields: submissions.flatMap(Object.keys).map(key => key.replace(/^rows\[\d+\]\./, '')).sort(),
      calls: submissions.length,
      bytes: submissions.reduce((total, patch) => total + Buffer.byteLength(JSON.stringify(patch)), 0),
    }
  }
  try {
    const unchanged = await measureReturn()
    assert.deepEqual(likeDisplay(firstId), ['heart', '', false])
    interactions[0] = { id: firstId, likedByMe: true, likeCount: 1, commentCount: 2 }
    const changed = await measureReturn()
    assert.deepEqual(likeDisplay(firstId), ['heart-fill', '1', true])
    const changedCard = findNode(pagedView(), node => node.attr?.bindtap === 'onTapScene' && node.attr['data-id'] === firstId)
    assert.match(textOf(changedCard), /2 条留言/)
    const recovered = await measureReturn(() => {
      detailEvents.momentLikeUnconfirmed(secondId)
      assert.deepEqual(likeDisplay(secondId), [undefined, '…', undefined])
    })
    assert.deepEqual(likeDisplay(secondId), ['heart', '', false])
    assert.equal(paged.unconfirmedLikes.has(secondId), false)
    for (const [label, metric] of [['数值相同', unchanged], ['点赞和评论变化', changed], ['点赞待确认恢复', recovered]]) {
      console.log(`第162轮搜索返页 ${label}：互动字段 ${metric.fields.length}，setData ${metric.calls} 次，${metric.bytes} B；版本检查、互动请求各 1 次`)
    }
    assert.deepEqual([unchanged.fields, unchanged.calls], [[], 0])
    assert.deepEqual([changed.fields, changed.calls], [['scene.commentCount', 'scene.likeCount', 'scene.likedByMe'], 2])
    assert.deepEqual([recovered.fields, recovered.calls], [['likeUnconfirmed', 'likesUnknown'], 1])
  } finally {
    delete store.getMomentInteractions
    delete wx.getWindowInfo
    wx.navigateTo = navigate
    viewport = undefined
    paged.onUnload()
  }

  const failure = { errMsg: 'navigateTo:fail webview count limit' }
  const success = { errMsg: 'navigateTo:ok', eventChannel: { emit() {} } }
  const attempts = []
  const navigationResults = []
  wx.navigateTo = options => attempts.push(options)
  try {
    for (const [receipt, retryId] of [
      ['complete', 'search-detail0'], ['complete', 'search-detail1'], ['fail+complete', 'search-detail0'],
    ]) {
      paged = newPage()
      const start = await roundTripShow()
      start.request.resolve(result('before-detail-search', 1))
      await start.shown
      enterKeyword('合成周末 & 100%')
      tapPaged('onSearchConfirm')
      await tick()
      const search = pending.shift()
      assert.equal(search.options.keyword, '合成周末 & 100%')
      search.resolve(result('search-detail', 2))
      await tick()
      enterKeyword('未提交的合成词')
      const tapCard = id => tapPaged('onTapScene', attr => attr['data-id'] === id)
      const beforeReads = calls.length
      const beforeToast = toasts.length
      attempts.length = 0
      tapCard('search-detail0')
      tapCard(retryId)
      assert.equal(attempts.length, 1, '同一次导航未完成时锁住详情入口')
      const first = attempts[0]
      if (receipt === 'fail+complete') first.fail(failure)
      first.complete?.(failure)
      tapCard(retryId)
      const afterRetry = [attempts.length, toasts.length - beforeToast]
      const routes = attempts.map(({ url }) => {
        const route = new URL(url, 'https://test.invalid')
        assert.equal(route.pathname, '/pages/moment-detail/moment-detail')
        return [route.searchParams.get('id'), JSON.parse(route.searchParams.get('filters')).keyword]
      })
      const retry = attempts[1]
      if (retry) {
        first.fail(failure)
        first.complete?.(failure)
        tapCard('search-detail1')
        assert.equal(attempts.length, 2, '旧失败回执不能解开当前导航锁')
        retry.success(success)
        retry.complete?.(success)
        tapCard('search-detail0')
        tapCard('search-detail1')
        assert.equal(attempts.length, 2, '成功 complete 到详情关闭前保持转场锁')
        retry.events.momentDetailClosed()
        tapCard('search-detail1')
        assert.equal(attempts.length, 3, '关闭详情后可再次导航')
      }
      assert.equal(paged.data.submittedKeyword, '合成周末 & 100%')
      assert.equal(findNode(pagedView(), node => node.tag === 'wx-input').attr.value, '未提交的合成词')
      assert.equal(calls.length, beforeReads, '导航回执不会刷新搜索')
      assert.equal(pending.length, 0)
      const notices = toasts.slice(beforeToast)
      const label = `${receipt} / ${retryId === 'search-detail0' ? '原卡' : '新卡'}`
      console.log(`第167轮搜索详情 ${label}：重按后导航 ${afterRetry[0]} 次，提示 ${afterRetry[1]} 次`)
      navigationResults.push({ label, afterRetry, routes, notices })
      paged.onUnload()
    }
  } finally {
    wx.navigateTo = navigate
  }
  assert.deepEqual(navigationResults, [
    ['complete / 原卡', 'search-detail0'], ['complete / 新卡', 'search-detail1'], ['fail+complete / 原卡', 'search-detail0'],
  ].map(([label, retryId]) => ({
    label,
    afterRetry: [2, 1],
    routes: [['search-detail0', '合成周末 & 100%'], [retryId, '合成周末 & 100%']],
    notices: ['未能打开这条回忆，请重试'],
  })))

  viewport = undefined
  const feedback = newPage()
  feedback.pageVisible = true
  feedback.setData({ bootState: 'ready', locationKey: '30,121' })
  const frame = () => renderMoments(feedback.data)
  const find = (predicate, root = frame()) => findNode(root, predicate)
  const send = (node, binding, detail = {}) => {
    assert.ok(node?.attr[binding], `missing compiled ${binding}`)
    const dataset = Object.fromEntries(Object.entries(node.attr).filter(([key]) => key.startsWith('data-'))
      .map(([key, value]) => [key.slice(5).replace(/-([a-z])/g, (_, letter) => letter.toUpperCase()), value]))
    return feedback[node.attr[binding]]({ currentTarget: { dataset }, detail })
  }
  const type = value => send(find(node => node.tag === 'wx-input'), 'bindinput', { value })
  const confirm = value => send(find(node => node.tag === 'wx-input'), 'bindconfirm', { value })
  const button = (event, root) => find(node => node.attr?.bindtap === event, root)
  const tap = (event, root) => event === 'onSearchConfirm'
    ? confirm(find(node => node.tag === 'wx-input').attr.value)
    : send(button(event, root), 'bindtap', { x: 1, y: 1 })
  const take = async keyword => {
    await tick()
    assert.equal(pending.length, 1)
    const request = pending.shift()
    assert.equal(request.options.keyword, keyword)
    assert.equal(request.options.locationKey, '30,121')
    return request
  }
  const one = id => ({ items: [{ id, momentDate: '2026-11-20', content: id }], total: 1, hasMore: false })
  const states = []
  const sample = (label, id = null) => {
    const tree = frame()
    const status = find(node => node.attr?.class?.split(/\s+/).includes('search-status'), tree)
    const draftAction = button('onRestoreSearchInput', tree)
    const scene = find(node => node.attr?.bindtap === 'onTapScene' && node.attr['data-feed-scene-revision'] !== undefined, tree)
    assert.equal(scene?.attr['data-id'] ?? null, id, label)
    states.push([label, status ? textOf(status) : null, draftAction ? textOf(draftAction) || findNode(draftAction, node => node.attr?.name === 'close')?.attr.name : null])
  }

  const initial = feedback.refresh()
  ;(await take(undefined)).resolve(one('默认列表'))
  await initial
  type(' 周末 ')
  sample('只输入', '默认列表')
  tap('onSearchConfirm')
  const first = await take('周末')
  sample('首次搜索')
  type('还没提交')
  sample('查周末时继续输入')
  first.resolve(one('周末卡片'))
  await tick()
  sample('周末已返回', '周末卡片')

  const pullWithResults = feedback.onPullDownRefresh()
  const refreshWithResults = await take('周末')
  sample('保留周末卡片刷新', '周末卡片')
  refreshWithResults.reject(new Error('刷新超时'))
  await pullWithResults
  assert.match(textOf(button('onRetry')), /重试「周末」/)
  const retryWithRows = tap('onRetry')
  const retainedRetry = await take('周末')
  sample('保留周末卡片重试', '周末卡片')

  confirm(' 远山 ')
  const replacement = await take('远山')
  sample('换词后旧卡片已撤下')
  retainedRetry.resolve(one('迟到的周末卡片'))
  await retryWithRows
  sample('周末迟到时仍查远山')
  replacement.reject(new Error('远山超时'))
  await tick()
  assert.match(textOf(button('onRetry')), /重试「远山」/)
  type('只编辑不提交')
  const retryWithoutResults = tap('onRetry')
  ;(await take('远山')).reject(new Error('重试失败'))
  await retryWithoutResults
  sample('远山重试失败')
  assert.match(textOf(button('onRetry')), /重试失败.*重试「远山」/)

  const retryAgain = tap('onRetry')
  const empty = await take('远山')
  sample('远山再次重试')
  empty.resolve({ items: [], total: 0, hasMore: false })
  await retryAgain
  const emptyStage = find(node => node.attr?.class?.split(/\s+/).includes('empty-stage'))
  assert.match(textOf(emptyStage), /没有符合条件的回忆.*关键词 · 远山.*清除关键词/)
  sample('远山无结果')
  tap('onClearSearch', emptyStage)
  const clear = await take(undefined)
  sample('空态清除后')
  assert.equal(find(node => node.tag === 'wx-input').attr.value, '只编辑不提交')
  clear.resolve(one('恢复默认列表'))
  await tick()

  tap('onSearchConfirm')
  const cancelled = await take('只编辑不提交')
  tap('onClearSearch')
  const afterCancel = await take(undefined)
  cancelled.reject(new Error('清除后的迟到失败'))
  await tick()
  sample('清除后迟到失败')
  assert.equal(button('onRetry'), undefined)
  afterCancel.resolve(one('清除后的默认列表'))
  await tick()
  sample('清除后无关键词列表', '清除后的默认列表')
  assert.equal(pending.length, 0)
  feedback.onUnload()
  console.log(`第168轮搜索加载提示（${states.length} 个编译 WXML 状态）：${JSON.stringify(states)}`)
  const draft = '恢复原词'
  const weekend = '当前显示「周末」的结果'
  const refreshing = '正在搜索「周末」当前显示「周末」的结果'
  assert.deepEqual(states, [
    ['只输入', null, 'close'], ['首次搜索', '正在搜索「周末」', null], ['查周末时继续输入', '正在搜索「周末」', draft],
    ['周末已返回', weekend, draft], ['保留周末卡片刷新', refreshing, draft], ['保留周末卡片重试', refreshing, draft],
    ['换词后旧卡片已撤下', '正在搜索「远山」', null], ['周末迟到时仍查远山', '正在搜索「远山」', null],
    ['远山重试失败', null, draft], ['远山再次重试', '正在搜索「远山」', draft], ['远山无结果', null, draft],
    ['空态清除后', null, 'close'], ['清除后迟到失败', null, null], ['清除后无关键词列表', null, null],
  ])

  // Drive the compiled controls so the regression covers their datasets as well as the handlers.
  const filterFixture = () => {
    const page = newPage()
    page.pageVisible = true
    page.setData({ bootState: 'ready' })
    const find = predicate => findNode(renderMoments(page.data), node => predicate(node.attr ?? {}))
    const button = handler => find(attr => attr.bindtap === handler)
    const tag = key => find(attr => attr.bindtap === 'onPickFilter' && attr.class?.split(/\s+/).includes('filter-chip') && attr['data-key'] === key)
    const dispatch = (node, binding = 'bindtap', detail = {}) => {
      assert.ok(node?.attr[binding], `missing compiled ${binding}`)
      const dataset = Object.fromEntries(Object.entries(node.attr).filter(([key]) => key.startsWith('data-'))
        .map(([key, value]) => [key.slice(5).replace(/-([a-z])/g, (_, letter) => letter.toUpperCase()), value]))
      return page[node.attr[binding]]({ currentTarget: { dataset }, detail })
    }
    const enter = value => dispatch(find(attr => attr.bindinput), 'bindinput', { value })
    const resolveRead = async (scope, id) => {
      await tick()
      assert.equal(pending.length, 1)
      const request = pending.shift()
      assert.deepEqual([request.options.keyword, request.options.tag, request.options.mediaFilter], scope)
      request.resolve(id ? one(id) : { items: [], total: 0, hasMore: false })
      await tick()
    }
    return { page, find, button, tag, dispatch, enter, resolveRead }
  }
  const noFilters = [undefined, undefined, undefined]
  const emptyTags = filterFixture()
  void emptyTags.page.refresh()
  await emptyTags.resolveRead(noFilters, '默认回忆')
  emptyTags.dispatch(emptyTags.tag('travel'))
  await emptyTags.resolveRead([undefined, 'travel', undefined])
  const findEmptyTagClear = () => emptyTags.find(attr => attr.bindtap === 'onPickFilter' && attr['data-key'] === '' && !attr.class?.split(/\s+/).includes('filter-chip'))
  const obsoleteClear = findEmptyTagClear()
  assert.equal(textOf(obsoleteClear), '清除标签 ×')
  emptyTags.dispatch(emptyTags.tag('daily'))
  await emptyTags.resolveRead([undefined, 'daily', undefined])
  const beforeObsoleteClear = calls.length
  emptyTags.dispatch(obsoleteClear)
  await tick()
  const staleTagClear = { reads: calls.length - beforeObsoleteClear, tag: emptyTags.page.data.filterTag }
  if (staleTagClear.reads) await emptyTags.resolveRead(noFilters, '错误清除后的回忆')
  else {
    assert.equal(pending.length, 0)
    emptyTags.dispatch(findEmptyTagClear())
    await emptyTags.resolveRead(noFilters, '清除当前标签后的回忆')
    assert.equal(emptyTags.page.data.filterTag, '')
  }
  emptyTags.page.onUnload()

  async function measureReset(useShortcut) {
    const fixture = filterFixture()
    const resultReset = () => fixture.find(attr => attr.bindtap === 'onClearAllFilters' &&
      attr.class?.split(/\s+/).includes('search-bar__submit'))
    assert.equal(fixture.button('onClearAllFilters'), undefined, 'unfiltered feed has no reset')
    void fixture.page.refresh()
    await fixture.resolveRead(noFilters, '全部回忆')
    fixture.dispatch(fixture.tag('travel'))
    await fixture.resolveRead([undefined, 'travel', undefined], '旅行回忆')
    fixture.dispatch(fixture.button('onTogglePhotos'))
    await fixture.resolveRead([undefined, 'travel', 'image'], '旅行照片')
    fixture.enter('周末')
    fixture.dispatch(fixture.find(attr => attr.bindconfirm === 'onSearchConfirm'), 'bindconfirm')
    assert.equal(resultReset(), undefined, 'loading feed has no results shortcut')
    await fixture.resolveRead(['周末', 'travel', 'image'], '周末旅行照片')
    fixture.enter(' 下次旅行 ')
    assert.ok(fixture.find(attr => attr['data-id'] === '周末旅行照片'))
    const reset = resultReset()
    const beforeReads = calls.length
    let taps = 0
    const act = node => { taps++; fixture.dispatch(node) }
    if (useShortcut && reset) {
      assert.equal(reset.tag, 'wx-button')
      assert.equal(textOf(reset), '清除筛选并查看全部')
      act(reset)
      await fixture.resolveRead(noFilters, '全部回忆已恢复')
      fixture.dispatch(reset)
      await tick()
      assert.equal(pending.length, 0, 'replaying the reset event must not read again')
    } else {
      act(fixture.button('onClearSearch'))
      await fixture.resolveRead([undefined, 'travel', 'image'], '旅行照片已恢复')
      act(fixture.button('onTogglePhotos'))
      await fixture.resolveRead([undefined, 'travel', undefined], '旅行回忆已恢复')
      act(fixture.tag(''))
      await fixture.resolveRead(noFilters, '全部回忆已恢复')
    }
    assert.equal(fixture.find(attr => attr.bindinput).attr.value, ' 下次旅行 ')
    assert.ok(fixture.find(attr => attr['data-id'] === '全部回忆已恢复'))
    assert.equal(fixture.button('onClearAllFilters'), undefined)
    fixture.page.onUnload()
    return { visible: Boolean(reset), taps, reads: calls.length - beforeReads }
  }
  const individualReset = await measureReset(false)
  const successfulReset = await measureReset(true)
  console.log(`第179轮编译 WXML ${JSON.stringify({ staleTagClear, individualReset, successfulReset })}`)
  assert.deepEqual({ staleTagClear, individualReset, successfulReset }, {
    staleTagClear: { reads: 0, tag: 'daily' },
    individualReset: { visible: true, taps: 3, reads: 3 },
    successfulReset: { visible: true, taps: 1, reads: 1 },
  })

  // December and January both need to be available for the cross-year controls below.
  now = Date.parse('2027-01-15T12:00:00+08:00')
  const round184Place = { locationKey: '32,121', label: '合成码头' }
  const round184Month = { year: 2026, month: 12 }
  const round184Scope = { tag: 'travel', locationKey: round184Place.locationKey, ...round184Month }
  const draft184 = '  下一次找夜景  '
  const december = Array.from({ length: 6 }, (_, i) => ({
    id: `pier-dec-${i}`, momentDate: `2026-12-${12 - i}`, tag: 'travel', locationKey: '32,121',
    content: '码头合照', images: ['https://test.invalid/pier.jpg'],
  }))
  const photo184 = { ...december[0], id: 'pier-jan-photo', momentDate: '2027-01-02' }
  const photoCases184 = [photo184, ...december,
    { ...photo184, id: 'jan-text', images: [] },
    { ...photo184, id: 'jan-wrong-tag', tag: 'daily' },
    { ...photo184, id: 'jan-wrong-place', locationKey: '32,122' },
    { ...photo184, id: 'jan-wrong-word', content: '其他照片' },
  ]
  const visibleIds184 = ({ page }) => Array.from(page.data.rows, row => row.key)
  const monthStep = (fixture, offset) => fixture.find(attr => attr.bindtap === 'onStepTimelineMonth' && attr['data-month-offset'] === offset)
  const openFilters = fixture => {
    if (!fixture.page.data.timelineFiltersOpen) fixture.dispatch(fixture.button('onToggleTimelineFilters'))
    assert.ok(fixture.page.data.filterDraft)
  }
  const applyFilters = fixture => {
    assert.equal(pending.length, 0, '抽屉内调整条件不应提前请求')
    fixture.dispatch(fixture.button('onApplyTimelineFilters'))
    assert.equal(fixture.page.data.timelineFiltersOpen, false)
  }
  const pickMonth184 = (fixture, value) => {
    openFilters(fixture)
    fixture.dispatch(fixture.find(attr => attr.bindchange === 'onPickPlaceMonth'), 'bindchange', { value })
    applyFilters(fixture)
  }
  const take184 = async expected => {
    await tick()
    assert.equal(pending.length, 1)
    const request = pending.shift()
    const { limit, skip, cursor, timelineListProjection, ...filters } = request.options
    assert.equal(timelineListProjection, Object.keys(expected).length ? undefined : true)
    assert.deepEqual({ limit, skip, cursor }, { limit: 20, skip: 0, cursor: null })
    assert.deepEqual(JSON.parse(JSON.stringify(filters)), expected)
    return request
  }
  const resolve184 = async (scope, records = photoCases184) => {
    const { options, resolve } = await take184(scope)
    const items = records.filter(item => (!options.tag || item.tag === options.tag) &&
      (!options.locationKey || item.locationKey === options.locationKey) &&
      (!options.year || Number(item.momentDate.slice(0, 4)) === options.year) &&
      (!options.month || Number(item.momentDate.slice(5, 7)) === options.month) &&
      (!options.keyword || item.content.includes(options.keyword)) && (!options.mediaFilter || item.images.length))
    resolve({ items, total: items.length, hasMore: false })
    await tick()
  }
  const show184 = fixture => {
    sync = deferred()
    const shown = fixture.page.onShow()
    sync.resolve(ready)
    return shown
  }
  const open184 = async (photoSearch = false) => {
    const fixture = filterFixture()
    externalContext = Promise.resolve(round184Place)
    const shown = show184(fixture)
    await resolve184({ locationKey: '32,121' })
    await shown
    openFilters(fixture)
    fixture.dispatch(fixture.tag('travel'))
    assert.equal(fixture.page.data.filterDraft.filterTag, 'travel')
    assert.equal(fixture.page.data.filterDraft.locationKey, '32,121')
    pickMonth184(fixture, '2026-12')
    await resolve184(round184Scope)
    assert.equal(monthStep(fixture, 1)?.attr.ariaLabel, '查看下个月的回忆')
    if (photoSearch) {
      openFilters(fixture)
      fixture.dispatch(fixture.button('onTogglePhotos'))
      applyFilters(fixture)
      await resolve184({ ...round184Scope, mediaFilter: 'image' })
      fixture.enter('  码头  ')
      fixture.dispatch(fixture.find(attr => attr.bindconfirm === 'onSearchConfirm'), 'bindconfirm')
      await resolve184({ ...round184Scope, mediaFilter: 'image', keyword: '码头' })
    }
    fixture.enter(draft184)
    assert.deepEqual(visibleIds184(fixture), december.map(item => item.id))
    return fixture
  }
  const returnMetrics184 = []
  for (const [path, photoSearch] of [['详情内失效', false], ['详情停留超时', false],
    ['详情返页失败后重试', false], ['含照片和已提交词的详情内失效', true], ['快速返回且无列表变更', false]]) {
    const fixture = await open184(photoSearch)
    const scope = photoSearch ? { ...round184Scope, mediaFilter: 'image', keyword: '码头' } : round184Scope
    const cardId = december[3].id
    const findCard = attr => attr.bindtap === 'onTapScene' && attr['data-id'] === cardId
    viewport = {
      scrollTop: 360,
      cards() {
        return visibleIds184(fixture).map((id, index) => {
          const top = index * 100 - this.scrollTop
          return { dataset: { id }, top, bottom: top + 100 }
        })
      },
    }
    const cardTop = () => viewport.cards().find(card => card.dataset.id === cardId).top
    fixture.page.onPageScroll({ scrollTop: viewport.scrollTop })
    const before = cardTop()
    const startReads = calls.length
    const startNav = navigations.length
    fixture.dispatch(fixture.find(findCard))
    assert.equal(navigations.length - startNav, 1)
    const route = new URL(navigations.at(-1), 'https://test.invalid')
    assert.equal(route.pathname, '/pages/moment-detail/moment-detail')
    assert.equal(route.searchParams.get('id'), cardId)
    assert.deepEqual(JSON.parse(route.searchParams.get('filters')), scope)
    fixture.page.onHide()
    if (path === '快速返回且无列表变更') {
      viewport.scrollTop = 0 // Simulate a viewport offset reset without a user scroll event.
      await show184(fixture)
    } else {
      if (path === '详情停留超时') now += 16_000
      else stale = true
      const returned = show184(fixture)
      let request = await take184(scope)
      let finished = returned
      assert.equal(cardTop(), before, 'keep the existing results while refreshing')
      if (path === '详情返页失败后重试') {
        request.reject(new Error('合成断线'))
        await returned
        await new Promise(resolve => setTimeout(resolve, 0))
        assert.equal(cardTop(), before, 'a failed return keeps the prior snapshot')
        finished = fixture.dispatch(fixture.button('onRetry'))
        request = await take184(scope)
      }
      request.resolve({ items: [{ ...december[0], id: 'new-dec-photo', momentDate: '2026-12-13' }, ...december], total: 7, hasMore: false })
      await finished
    }
    await new Promise(resolve => setTimeout(resolve, 0))
    assert.equal(fixture.find(attr => attr.bindinput).attr.value, draft184)
    assert.equal(fixture.page.data.submittedKeyword, scope.keyword ?? '')
    assert.ok(fixture.find(findCard))
    returnMetrics184.push({ path, before, after: cardTop(), reads: calls.length - startReads })
    fixture.page.onUnload()
    viewport = undefined
  }
  console.log(`第184轮详情交接（合成视口 px）${JSON.stringify(returnMetrics184)}`)

  // Adobe React Aria Calendar: adjacent-month previous/next controls with a one-month viewport.
  // https://react-aria.adobe.com/Calendar#vanilla-css-example
  const measureAdjacentPhotoMonth184 = async preferShortcut => {
    const fixture = await open184(true)
    const scope = { ...round184Scope, mediaFilter: 'image', keyword: '码头' }
    const step = offset => monthStep(fixture, offset)
    const next = step(1)
    const reads = calls.length
    let actions
    if (preferShortcut && next) {
      assert.equal(next.tag, 'wx-button')
      assert.equal(next.attr.ariaLabel, '查看下个月的照片')
      fixture.dispatch(next)
      actions = 1
    } else {
      // 打开抽屉、打开原生选择器、选月确认、提交整组条件。
      openFilters(fixture)
      const picker = fixture.find(attr => attr.bindchange === 'onPickPlaceMonth')
      assert.equal(picker.attr.value, '2026-12')
      pickMonth184(fixture, '2027-01')
      actions = 4
    }
    await resolve184({ ...scope, year: 2027, month: 1 })
    assert.deepEqual(visibleIds184(fixture), ['pier-jan-photo'])
    assert.ok(fixture.find(attr => attr.bindtap === 'onTapScene' && attr['data-id'] === 'pier-jan-photo'))
    assert.equal(fixture.find(attr => attr.bindinput).attr.value, draft184)
    const measured = { actions, reads: calls.length - reads, ids: visibleIds184(fixture) }
    if (preferShortcut && next) {
      fixture.dispatch(next)
      await tick()
      assert.equal(pending.length, 0, 'a queued tap from the previous month must not advance twice')
      const previous = step(-1)
      assert.equal(previous.attr.ariaLabel, '查看上个月的照片')
      fixture.dispatch(previous)
      await resolve184(scope)
      assert.deepEqual(visibleIds184(fixture), december.map(item => item.id))
      pickMonth184(fixture, '1970-01')
      await resolve184({ ...scope, year: 1970, month: 1 })
      assert.equal(step(-1), undefined, 'the shortcut must respect the picker minimum even on zero results')
      assert.ok(step(1), 'the next month is still available from a zero-result month')
      const beforeHide = step(1)
      fixture.page.onHide()
      await show184(fixture)
      fixture.dispatch(beforeHide)
      await tick()
      assert.equal(pending.length, 0, 'a queued tap from before hiding cannot change the restored month')
      openFilters(fixture)
      assert.equal(fixture.find(attr => attr.bindchange === 'onPickPlaceMonth').attr.value, '1970-01')
    }
    fixture.page.onUnload()
    return measured
  }
  const picker184 = await measureAdjacentPhotoMonth184(false)
  const shortcut184 = await measureAdjacentPhotoMonth184(true)
  console.log(`第184轮相邻月份（模拟原生月份选择）${JSON.stringify({ picker184, shortcut184 })}`)
  assert.deepEqual(returnMetrics184.map(({ before, after, reads }) => ({ offset: after - before, reads })), [
    { offset: 0, reads: 1 }, { offset: 0, reads: 1 }, { offset: 0, reads: 2 }, { offset: 0, reads: 1 }, { offset: 0, reads: 0 },
  ])
  assert.deepEqual(picker184, { actions: 4, reads: 1, ids: ['pier-jan-photo'] })
  assert.deepEqual(shortcut184, { actions: 1, reads: 1, ids: ['pier-jan-photo'] })
  const measureAdjacentCollectionMonth = async preferShortcut => {
    const fixture = await open184()
    const next = monthStep(fixture, 1)
    const before = calls.length
    let actions = 4
    if (preferShortcut && next) {
      assert.equal(next.attr.ariaLabel, '查看下个月的回忆')
      fixture.dispatch(next)
      actions = 1
    } else {
      pickMonth184(fixture, '2027-01')
    }
    await resolve184({ ...round184Scope, year: 2027, month: 1 })
    const result = { actions, reads: calls.length - before, ids: visibleIds184(fixture) }
    assert.equal(fixture.find(attr => attr.bindinput).attr.value, draft184)
    if (next && preferShortcut) {
      fixture.dispatch(next)
      await tick()
      assert.equal(pending.length, 0, 'a queued collection step must not advance twice')
      fixture.dispatch(fixture.find(attr => attr.bindtap === 'onTapScene' && attr['data-id'] === 'jan-text'))
      const route = new URL(navigations.at(-1), 'https://test.invalid')
      assert.equal(route.searchParams.get('id'), 'jan-text')
      assert.deepEqual(JSON.parse(route.searchParams.get('filters')), { ...round184Scope, year: 2027, month: 1 })
    }
    fixture.page.onUnload()
    return result
  }
  const picker256 = await measureAdjacentCollectionMonth(false)
  const shortcut256 = await measureAdjacentCollectionMonth(true)
  console.log(`第256轮全类型地点合辑跨年月份 ${JSON.stringify({ picker256, shortcut256 })}`)
  assert.deepEqual(picker256, { actions: 4, reads: 1, ids: ['pier-jan-photo', 'jan-text', 'jan-wrong-word'] })
  assert.deepEqual(shortcut256, { ...picker256, actions: 1 })
  await round192(renderMoments)
  await round204(renderMoments)

  // Use the same records and the rendered controls for both the manual and one-tap paths.
  const round197Scope = { tag: 'travel', mediaFilter: 'image', year: 2026, month: 12 }
  const undo197 = fixture => fixture.button('onUndoTimelineFilters')
  const summary197 = fixture => {
    const notice = fixture.find(attr => attr.class?.split(/\s+/).includes('filter-undo__summary'))
    return notice ? textOf(notice) : null
  }
  const select197 = fixture => {
    openFilters(fixture)
    fixture.dispatch(fixture.tag('travel'))
    assert.equal(fixture.page.data.filterDraft.filterTag, 'travel')
    fixture.dispatch(fixture.button('onTogglePhotos'))
    assert.equal(fixture.page.data.filterDraft.mediaFilter, 'image')
    pickMonth184(fixture, '2026-12')
  }
  const open197 = async () => {
    const fixture = filterFixture()
    fixture.page.setData({ timelineFiltersOpen: false })
    const shown = show184(fixture)
    await resolve184({})
    await shown
    select197(fixture)
    await resolve184(round197Scope)
    fixture.enter(draft184)
    return fixture
  }
  const restoreAfterReset197 = async () => {
    const fixture = await open197()
    fixture.dispatch(fixture.button('onClearAllFilters'))
    const reset = await take184({})
    reset.reject(new Error('合成断线'))
    await tick()
    const afterFailure = {
      undo: summary197(fixture), retry: textOf(fixture.button('onRetry')),
    }
    const start = calls.length
    let actions = 0
    const undo = undo197(fixture)
    if (undo) {
      actions++
      fixture.dispatch(undo)
      fixture.dispatch(undo)
    } else {
      select197(fixture)
      actions += 6 // 打开抽屉、标签、照片、选月和确认、提交。
    }
    const restore = await take184(round197Scope)
    if (!fixture.page.data.timelineFiltersOpen) fixture.dispatch(fixture.button('onToggleTimelineFilters'))
    const restoring = {
      month: fixture.find(attr => attr.bindchange === 'onPickPlaceMonth').attr.value,
      photos: fixture.button('onTogglePhotos').attr.ariaPressed,
      retryVisible: Boolean(fixture.button('onRetry')),
    }
    restore.reject(new Error('恢复范围时断线'))
    await tick()
    const retryText = textOf(fixture.button('onRetry'))
    const reads = calls.length - start
    const retry = fixture.button('onRetry')
    fixture.dispatch(retry)
    fixture.dispatch(retry)
    await resolve184(round197Scope)
    const measured = { actions, reads, afterFailure, restoring, retryText, retryReads: calls.length - start - reads,
      cards: visibleIds184(fixture), draft: fixture.find(attr => attr.bindinput).attr.value }
    fixture.page.onUnload()
    return measured
  }
  const stalePhotoControls197 = async () => {
    const fixture = await open197()
    openFilters(fixture)
    const oldPhoto = fixture.button('onTogglePhotos')
    const oldPicker = fixture.find(attr => attr.bindchange === 'onPickPlaceMonth')
    fixture.dispatch(oldPhoto)
    applyFilters(fixture)
    const withoutPhotos = { tag: 'travel', year: 2026, month: 12 }
    await resolve184(withoutPhotos)
    const undoBeforeScene = undo197(fixture)
    const start = calls.length
    fixture.dispatch(oldPicker, 'bindchange', { value: '2027-01' })
    fixture.dispatch(oldPhoto)
    await tick()
    const afterChange = calls.length - start
    if (afterChange) await resolve184(round197Scope)
    // Use the compiled scene tabs. The secondary request is completed locally.
    const tab = mode => fixture.find(attr => attr.bindtap === 'onSwitchView' && attr['data-mode'] === mode)
    openFilters(fixture)
    const photoBeforeScene = fixture.button('onTogglePhotos')
    fixture.dispatch(fixture.button('onToggleTimelineFilters'))
    fixture.dispatch(tab('map'))
    map.resolve({ places: [], cities: [] })
    await tick()
    const hidden = !undo197(fixture)
    fixture.dispatch(tab('timeline'))
    const entered = calls.length
    const sceneSummary = summary197(fixture)
    if (undoBeforeScene) fixture.dispatch(undoBeforeScene)
    fixture.dispatch(photoBeforeScene)
    await tick()
    const afterScene = calls.length - entered
    if (afterScene) await resolve184(withoutPhotos)
    const undo = undo197(fixture)
    const beforeUndo = calls.length
    if (undo) {
      fixture.dispatch(undo)
      await resolve184(round197Scope)
    }
    const measured = { afterChange, hidden, sceneSummary, afterScene, currentUndoReads: calls.length - beforeUndo }
    fixture.page.onUnload()
    return measured
  }
  const undoMonth197 = async () => {
    const fixture = await open184(true)
    const original = { ...round184Scope, mediaFilter: 'image', keyword: '码头' }
    fixture.dispatch(fixture.button('onClearPlaceMonth'))
    const widened = await take184({ tag: 'travel', locationKey: '32,121', mediaFilter: 'image', keyword: '码头' })
    const duringRead = summary197(fixture)
    const start = calls.length
    const toastStart = toasts.length
    const undo = undo197(fixture)
    if (undo) fixture.dispatch(undo)
    else pickMonth184(fixture, '2026-12')
    const restored = await take184(original)
    // An earlier date read delivers a failure after the previous conditions have already been restored.
    widened.reject(new Error('旧月份范围断线'))
    await tick()
    assert.equal(fixture.button('onRetry'), undefined)
    restored.resolve({ items: december, total: december.length, hasMore: false })
    await tick()
    openFilters(fixture)
    const measured = { actions: undo ? 1 : 4, reads: calls.length - start, duringRead,
      staleToasts: toasts.length - toastStart, month: fixture.find(attr => attr.bindchange === 'onPickPlaceMonth').attr.value,
      cards: visibleIds184(fixture), draft: fixture.find(attr => attr.bindinput).attr.value,
      submitted: fixture.page.data.submittedKeyword }
    fixture.page.onUnload()
    return measured
  }
  const newScope197 = []
  for (const scope of ['空间', '地点']) {
    const fixture = await open197()
    fixture.dispatch(fixture.button('onClearAllFilters'))
    await resolve184({})
    const undo = undo197(fixture)
    fixture.page.onHide()
    if (scope === '地点') externalContext = Promise.resolve(round184Place)
    sync = deferred()
    const shown = fixture.page.onShow()
    sync.resolve(scope === '空间' ? { ...ready, coupleId: 'another-space' } : ready)
    await resolve184(scope === '地点' ? { locationKey: round184Place.locationKey } : {})
    await shown
    const beforeOld = calls.length
    if (undo) fixture.dispatch(undo)
    await tick()
    newScope197.push({ scope, undo: summary197(fixture), reads: calls.length - beforeOld })
    fixture.page.onUnload()
  }
  console.log(`第197轮新空间与新地点 ${JSON.stringify(newScope197)}`)
  session = ready
  const reset197 = await restoreAfterReset197()
  const old197 = await stalePhotoControls197()
  const month197 = await undoMonth197()
  assert.deepStrictEqual(newScope197, ['空间', '地点'].map(scope => ({ scope, undo: null, reads: 0 })))
  console.log(`第197轮清除筛选后弱网恢复 ${JSON.stringify(reset197)}`)
  console.log(`第197轮旧按钮与切场景返页 ${JSON.stringify(old197)}`)
  console.log(`第197轮清除月份后恢复 ${JSON.stringify(month197)}`)
  const expectedCards = december.map(item => item.id)
  const photoScope197 = '2026 年 12 月 · 只看照片 · 旅行'
  const input197 = []
  for (const edited of [false, true]) {
    const fixture = await open197()
    fixture.enter(' 码头 ')
    fixture.dispatch(fixture.find(attr => attr.bindconfirm === 'onSearchConfirm'), 'bindconfirm')
    await resolve184({ ...round197Scope, keyword: '码头' })
    fixture.dispatch(fixture.button('onClearAllFilters'))
    await resolve184({})
    const undo = undo197(fixture)
    assert.ok(undo)
    if (edited) {
      fixture.enter('新词')
      fixture.enter('')
    }
    fixture.dispatch(undo)
    await resolve184({ ...round197Scope, keyword: '码头' })
    input197.push(fixture.find(attr => attr.bindinput).attr.value)
    fixture.page.onUnload()
  }
  console.log(`第197轮恢复原关键词与主动清空的输入 ${JSON.stringify(input197)}`)
  assert.deepStrictEqual(input197, [' 码头 ', ''])
  assert.deepStrictEqual({ reset197, old197, month197 }, {
    reset197: { actions: 1, reads: 1, afterFailure: { undo: photoScope197, retry: '合成断线重试' },
      restoring: { month: '2026-12', photos: true, retryVisible: false }, retryText: '恢复范围时断线重试',
      retryReads: 1, cards: expectedCards, draft: draft184 },
    old197: { afterChange: 0, hidden: true, sceneSummary: photoScope197, afterScene: 0, currentUndoReads: 1 },
    month197: { actions: 1, reads: 1, duringRead: '2026 年 12 月 · 只看照片 · 旅行 · 合成码头 · 「码头」',
      staleToasts: 0, month: '2026-12', cards: expectedCards, draft: draft184, submitted: '码头' },
  })
  await cloudSearchCases(renderMoments)
  await cloudSearchCases(renderMoments, { emptyFiltersOnly: true })
  await cloudSearchCases(renderMoments, { failedFiltersOnly: true })
  await verifySearchCardTag()
}

// A pending Promise alone does not keep Node alive.
const failIncomplete = code => {
  if (code !== 0) return
  process.exitCode = 1
  fs.writeSync(2, 'search regression checks did not complete\n')
}
process.once('exit', failIncomplete)
main().then(() => {
  console.log('search regression checks passed')
  process.removeListener('exit', failIncomplete)
}).catch(error => {
  console.error(error)
  process.exitCode = 1
})
