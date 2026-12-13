const assert = require('node:assert/strict')
const { execFileSync } = require('node:child_process')
const { EventEmitter } = require('node:events')
const { after, test } = require('node:test')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const ts = require('typescript')
const { loadCuratedSheet } = require('./curated-sheet-fixture.cjs')
const { chooseComposeExit, exitBinding, mockComposeExitSheets } = require('./compose-exit-fixture.cjs')

function compile(path) {
  const { outputText } = ts.transpileModule(fs.readFileSync(path, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  })
  return new vm.Script(outputText, { filename: path })
}

const moments = compile('miniprogram/pages/moments/moments.ts')
const embeddedMapScript = compile('miniprogram/subpages/map/components/embedded-map/embedded-map.ts')
const compose = compile('miniprogram/pages/compose/compose.ts')
const momentsListState = compile('miniprogram/services/moments-list-state.ts')
const momentDetail = compile('miniprogram/pages/moment-detail/moment-detail.ts')
const livePhoto = compile('miniprogram/pages/moment-detail/components/live-photo/live-photo.ts')
const thumbnail = compile('miniprogram/components/thumbnail-image/thumbnail-image.ts')
const profile = compile('miniprogram/pages/profile/profile.ts')
const home = compile('miniprogram/pages/home/home.ts')
const date = compile('miniprogram/services/date.ts')
const momentTime = compile('miniprogram/utils/moment-time.ts')
const timeline = compile('miniprogram/utils/moments-timeline.ts')
const haptics = compile('miniprogram/utils/haptics.ts')
const format = compile('miniprogram/services/format.ts')
const tags = compile('miniprogram/utils/tags.ts')
const placeLabels = {}
compile('miniprogram/utils/place-labels.ts').runInNewContext({ exports: placeLabels })
const momentsWxml = fs.readFileSync('miniprogram/pages/moments/moments.wxml', 'utf8')
const embeddedMapWxml = fs.readFileSync('miniprogram/subpages/map/components/embedded-map/embedded-map.wxml', 'utf8')
const composeWxml = fs.readFileSync('miniprogram/pages/compose/compose.wxml', 'utf8')
const tick = () => new Promise(resolve => setImmediate(resolve))
const [, switchView] = momentsWxml.match(/data-mode="recap" bindtap="(\w+)"/)
const [, yearIndexField, pickYear] = momentsWxml.match(/range="{{recapYears}}" value="{{(\w+)}}" bindchange="(\w+)"/)
const [, pickMonth] = momentsWxml.match(/data-month="{{item}}"\s+bindtap="(\w+)"/)
function openRecapDetails(list) {
  if (list.data.recapDetailsExpanded) return
  const button = nodes(renderMoments(list.data)).find(node => node.attr?.bindtap === 'onToggleRecapDetails')
  if (button) tapMomentsControl(list, button)
}
const switchTo = (list, mode) => {
  const reading = list[switchView]({ currentTarget: { dataset: { mode } } })
  if (mode === 'recap') openRecapDetails(list)
  return reading
}
const selectMonth = (list, month) => {
  openRecapDetails(list)
  return tapMomentsControl(list, nodes(renderMoments(list.data))
    .find(node => node.attr?.bindtap === pickMonth && node.attr['data-month'] === month))
}
const selectYear = (list, index) => {
  openRecapDetails(list)
  const picker = nodes(renderMoments(list.data)).find(node => node.attr?.bindchange === pickYear)
  assert.ok(picker)
  return list[picker.attr.bindchange]({
    currentTarget: { dataset: { revision: picker.attr['data-revision'] } },
    detail: { value: String(index) },
  })
}
const route = '/pages/compose/compose'
const crossMonthDraftStates = [{}, { pendingResult: true }, { publishCorrection: true }, { existingMomentId: 'published-record' }]
const savedMoment = { content: '已发布的回忆', momentDate: '2025-06-10', tag: 'daily', authorRole: 'A' }

const mini = path.join(__dirname, '../miniprogram')
const devToolsCompiler = '/Applications/wechatwebdevtools.app/Contents/Resources/app.asar.unpacked/node_modules/wcc-exec/wcc'
const bundledCompiler = { darwin: 'mac/wcc', linux: 'linux/wcc', win32: 'windows/wcc.exe' }[process.platform]
const compiler = process.env.WXML_COMPILER ||
  (process.platform === 'darwin' && fs.existsSync(devToolsCompiler) ? devToolsCompiler :
    require.resolve(`miniprogram-compiler/bin/${bundledCompiler}`))
if (process.platform !== 'win32' && !(fs.statSync(compiler).mode & 0o100)) {
  fs.chmodSync(compiler, (fs.statSync(compiler).mode & 0o777) | 0o100)
}
const templates = ['moments', 'compose', 'moment-detail', 'profile', 'home'].map(page => `pages/${page}/${page}.wxml`)
templates.push('pages/moment-detail/components/live-photo/live-photo.wxml', 'components/thumbnail-image/thumbnail-image.wxml', 'subpages/map/components/embedded-map/embedded-map.wxml')
const view = vm.createContext({ window: {}, console })
vm.runInContext(execFileSync(compiler, ['-d', '-cc', '0', ...templates], { cwd: mini, encoding: 'utf8' }), view)
const [renderMoments, renderCompose, renderDetail, renderProfile, renderHome, renderLivePhoto, renderThumbnail, renderEmbeddedMap] =
  templates.map(template => view.$gwx(template))
const nodes = node => typeof node === 'object' ? [node, ...node.children.flatMap(nodes)] : []
const withClass = (node, name) => node.attr?.class?.split(/\s+/).includes(name)
const recapCoverOpen = cover => nodes(cover).find(node => withClass(node, 'recap-cover__open'))
function text(node) {
  if (typeof node === 'string') return node
  if (node.tag === 'wx-empty-state') return [node.attr.title, node.attr.subtitle, node.attr.actionText].filter(Boolean).join('')
  return node.children.map(text).join('')
}
const recapEntryTile = (list, entry) => nodes(renderMoments(list.data)).find(node =>
  withClass(node, 'recap-photo-tile') && node.children.some(child =>
    withClass(child, 'recap-diary-entry') && child.attr['data-id'] === entry.attr['data-id']))
const recapEntryDate = (list, entry) => {
  const day = nodes(renderMoments(list.data)).find(node => withClass(node, 'recap-diary-day') &&
    node.children.some(tile => withClass(tile, 'recap-photo-tile') && tile.children.some(child =>
      withClass(child, 'recap-diary-entry') && child.attr['data-id'] === entry.attr['data-id'])))
  return day?.children.find(node => withClass(node, 'recap-diary-day__header'))?.children
    .find(node => withClass(node, 'recap-photo-date'))
}
const recapEntryImage = (list, entry) => {
  const media = recapEntryTile(list, entry)?.children.find(node => withClass(node, 'recap-photo-media'))
  return media && nodes(media).find(node => withClass(node, 'recap-photo-image'))
}
const recapCover = list => nodes(renderMoments(list.data)).find(node => withClass(node, 'recap-photo-image'))
function dispatchCoverError(list, cover) {
  const attr = cover.attr
  const dataset = Object.fromEntries(Object.entries(attr)
    .filter(([key]) => key.startsWith('data-'))
    .map(([key, value]) => [key.slice(5).replace(/-([a-z])/g, (_, letter) => letter.toUpperCase()), value]))
  list[attr.binderror]({ currentTarget: { dataset } })
}
function mountRecapThumbnail(list, cover, originalUrl, deliverError = () => dispatchCoverError(list, cover)) {
  let definition, onIntersection
  thumbnail.runInNewContext({
    Component: value => { definition = value }, exports: {},
    require(name) {
      if (name.endsWith('/cloud-url-cache')) return { peekCachedUrl: () => undefined }
      assert.ok(name.endsWith('/media-url'))
      return {
        toDisplayUrl: async original => {
          assert.equal(original, cover.attr.original)
          return originalUrl
        },
        retainThumbnailDisplay: () => () => {},
        invalidateThumbnail() {},
        requestThumbnail: src => {
          assert.ok(!cover.attr.stored, 'stored preview must display directly')
          return { result: Promise.resolve(src), cancel() {} }
        },
      }
    },
  })
  const { src, stored, original, 'max-edge': maxEdge } = cover.attr
  const component = {
    ...definition.methods, properties: { src, stored, original, maxEdge }, data: { ...definition.data },
    setData(values, callback) { Object.assign(this.data, values); callback?.() },
    triggerEvent(name) { assert.equal(name, 'error'); deliverError() },
    createIntersectionObserver() {
      return { relativeToViewport() { return this }, observe(_, callback) { onIntersection = callback }, disconnect() {} }
    },
  }
  definition.lifetimes.ready.call(component)
  onIntersection({ intersectionRatio: 1 })
  const image = () => nodes(renderThumbnail(component.data)).find(node => node.tag === 'wx-image')
  const dispatch = binding => {
    const { attr } = image()
    component[attr[binding]]({ currentTarget: { dataset: { path: attr['data-path'], attempt: attr['data-attempt'] } } })
  }
  return {
    image, error: () => dispatch('binderror'), load: () => dispatch('bindload'),
    detach: () => definition.lifetimes.detached.call(component),
  }
}
const recapActions = list => nodes(renderMoments(list.data)).filter(node =>
  withClass(node, 'recap-compose-action') || withClass(node, 'recap-empty__action') || node.attr?.bindtap === 'onTapRecapCompose')
function openTimelineFilters(list) {
  if (list.data.timelineFiltersOpen) return
  tapMomentsControl(list, nodes(renderMoments(list.data)).find(node => node.attr?.bindtap === 'onToggleTimelineFilters'))
  assert.equal(list.data.timelineFiltersOpen, true)
}

function tapMomentsControl(list, node) {
  const handler = node?.attr.catchtap ?? node?.attr.bindtap ?? node?.attr.bindconfirm ?? node?.attr['bind:action']
  assert.ok(handler)
  assert.ok(!node.attr.disabled)
  const dataset = Object.fromEntries(Object.entries(node.attr)
    .filter(([key]) => key.startsWith('data-'))
    .map(([key, value]) => [key.slice(5).replace(/-([a-z])/g, (_, letter) => letter.toUpperCase()), value]))
  return list[handler]({ currentTarget: { dataset } })
}
function visibleAlbumPhotos(list) {
  const photos = Array.from(list.feedAlbumPhotos)
  const keys = nodes(renderMoments(list.data)).filter(node => node.attr?.bindtap === 'onTapAlbumPhoto')
    .map(node => node.attr['data-photo-key'])
  assert.equal(list.data.feedAlbumCount, photos.length)
  assert.deepEqual(keys, photos.map(photo => JSON.stringify([photo.id, photo.original])))
  return photos
}
async function openCollectionPhotos(list, handler) {
  const control = name => nodes(renderMoments(list.data)).find(node => node.attr?.bindtap === name)
  if (handler === 'onTapCollectionPlace') tapMomentsControl(list, nodes(renderMoments(list.data))
    .find(node => node.attr?.['data-collection-section'] === 'places'))
  await tapMomentsControl(list, control(handler))
  await tick()
  await tapMomentsControl(list, control('onTogglePhotos'))
  await tick()
}
function openDetailMore(page) {
  if (page.data.moreOpen) return
  const toggle = nodes(renderDetail(page.data)).find(node => node.attr?.bindtap === 'onToggleMore')
  tapMomentsControl(page, toggle)
}
const datePickers = tree => nodes(tree).filter(node => node.tag === 'wx-picker' && node.attr.mode === 'date')

function scenario({
  now = '2026-11-20T12:00:00Z', tz = 'Asia/Shanghai', startDate = '2024-01-15', drafts = {}, feedItems = [],
  oldestRecapYear, onThisDay = async () => [], context = null,
  readFeed = async () => feedItems, readMonthPage, failBack = false, recordsBySpace = {},
  readNeighbors = async () => ({ index: 0, total: 0 }), readDetail = snapshot => snapshot,
  resolveCloudUrls, resolveCloudUrl, recapStatsResponse, onNavigate,
  waitForDraftSave = async () => {}, deleteRecord, readCollections, followBackLifecycle = false, invokeCloud,
  onBusinessTimerScheduled, onRecapWarmupScheduled, onPreviewImage, peekCachedUrl = () => '', invalidateCachedUrl = () => {}, viewport,
  createInnerAudioContext, publishMoment,
} = {}) {
  process.env.TZ = tz
  let time = Date.parse(now)
  let stale = false
  const responses = new Map()
  const localStorage = new Map()
  const dateDraftHandoffs = {}
  momentsListState.runInNewContext({ exports: dateDraftHandoffs, require: () => ({}) })
  const recapCalls = [], feedCalls = [], detailReads = [], neighborReads = [], shareMenus = []
  const records = () => recordsBySpace[session.coupleId] ?? []
  const readMonth = (method, year, month) => {
    recapCalls.push([method, year, month])
    const key = `${year}-${String(month).padStart(2, '0')}`
    return responses.get(`${year}-${month}`)?.(method) ?? records().filter(record => record.momentDate.startsWith(key))
  }
  class Clock extends Date {
    constructor(...args) { super(...(args.length ? args : [time])) }
    static now() { return time }
  }
  const dateExports = {}, momentTimeExports = {}
  date.runInNewContext({ exports: dateExports, Date: Clock })
  momentTime.runInNewContext({ exports: momentTimeExports, Date: Clock, require: () => dateExports })

  const destinations = [], navigations = [], toasts = [], posts = [], edits = [], saves = [], draftReads = [], draftClears = []
  const modals = [], startDateWrites = []
  const pages = [], backCalls = [], restoredScroll = []
  let scrollTop = 0
  let stoppedRefreshes = 0
  let mapReads = 0
  let foreground
  const pickedLocation = { name: '第一站', address: '测试地址', latitude: 31.2, longitude: 121.5 }
  const session = { status: 'ready', role: 'A', coupleId: 'space', openid: 'author',
    get couple() { return { id: this.coupleId, startDate, memberA: { openid: this.openid } } },
  }
  let sessionGeneration = 0
  let homeWriteRevision = 0
  const modules = {
    '../../services/cloud-api': { getHomeWriteRevision: () => homeWriteRevision },
    '../../app': { getAppInstance: () => ({ waitBoot: async () => {}, resolvePendingInvite: async () => null }) },
    '../../services/page-boot': { ensureCloudReady: async () => true, ensureCloudReadyState: async () => 'ready' },
    '../../services/session': {
      getSession: () => session, getVerifiedReadySession: () => session, isReadySessionFresh: () => false, syncSession: async () => session,
      captureCoupleWriteSession() {
        const generation = sessionGeneration
        return { getCurrent: () => generation === sessionGeneration ? session : null }
      },
    },
    '../../services/store': {
      getIdentity: () => session, getCouple: () => ({ id: session.coupleId, startDate }),
      getRelationshipMembers: () => ({ me: { nickname: '测试账号' } }),
      daysBetween: () => 0, listHomeRecentMoments: async () => ({ items: [], order: 'occurred' }), getNextAnniversary: async () => null,
      updateStartDate: async value => { startDateWrites.push(value); startDate = value; homeWriteRevision++ },
      getMoment: async id => {
        detailReads.push(id)
        return readDetail(recordsBySpace[session.coupleId] ? records().find(record => record.id === id) : savedMoment)
      },
      resolveCloudUrl,
      commentDraftKey: id => `${session.coupleId}:${session.role}:${id}`,
      listCommentsPage: async () => ({ items: [], nextCursor: null }),
      getMomentLikes: async () => ({ count: 0, likedByA: false, likedByB: false }),
      getMomentNeighbors: (id, filters) => {
        neighborReads.push([id, structuredClone(filters)])
        return readNeighbors(id)
      },
      listMapPlaces: async () => {
        mapReads++
        const places = posts.filter(post => post.location).map(({ location }) => ({ ...location, id: 'first-stop', momentCount: 1 }))
        return { places, cities: [] }
      },
      mapPlaceCoverUrl: () => '',
      getMapPlaceStory: async place => place,
      getSelectedMapPlaceStory: async place => place,
      rememberMapPlaceCoverFailure() {},
      sameMapPlaceCover: () => false,
      resolveMapPlaceCover: async () => '',
      hideAutomaticCheckins(page) {
        const items = page.items.filter(item => item.kind !== 'system' || item.systemKind !== 'checkin')
        return items.length === page.items.length ? page : { ...page, items, scannedCount: page.scannedCount ?? page.items.length }
      },
      listMomentsPage: async options => {
        const { year, month, locationKey, tag, mood, mediaFilter, limit, skip = 0 } = options
        if (month && readMonthPage) return readMonthPage(options)
        if (!month || locationKey) feedCalls.push({ locationKey, tag, year, month, ...(mood ? { mood } : {}) })
        const records = month ? await readMonth('list', year, month) : await readFeed(options)
        const items = mediaFilter === 'image' ? records.filter(item => item.images?.length) : records
        return { items: items.slice(skip, skip + limit), total: items.length, hasMore: skip + limit < items.length }
      },
      listMomentCollections: readCollections ?? (async () => ({ tags: [], places: [] })),
      getMomentsStats: async (year, month, recapSameDay, pairing) => {
        if (pairing && typeof pairing === 'object') {
          recapCalls.push(['pair', year, month])
          return { year, month, ...await recapStatsResponse?.(year, month, recapSameDay, pairing) }
        }
        const { length: total } = await readMonth('stats', year, month)
        return { year, month, total, countA: total, countB: 0, placeCount: 0, ...await recapStatsResponse?.(year, month, recapSameDay, pairing) }
      },
      getMomentsBriefStats: async () => ({ total: 0, countA: 0, countB: 0 }),
      getOnThisDayMoments: onThisDay,
      getOldestRecapYear: async () => {
        if (oldestRecapYear) return oldestRecapYear(session.coupleId)
        const years = records().map(record => Number(record.momentDate.slice(0, 4)))
        return years.length ? Math.min(...years) : null
      },
      deleteMoment: deleteRecord,
    },
    './compose-store': {
      addMoment: async input => {
        const post = structuredClone(input)
        posts.push(post)
        return publishMoment?.(post)
      },
      updateMoment: async (id, patch) => {
        edits.push([id, structuredClone(patch)])
        const record = records().find(record => record.id === id)
        if (record) Object.assign(record, patch)
      },
    },
    '../../services/compose-draft': {
      newPublishId: () => 'new-request', waitForComposeDraftSave: waitForDraftSave,
      listAdditionalComposeDrafts: () => [],
      readComposeDraft: (id = '', _checkVideo, draftId = '') => {
        const key = draftId || id
        draftReads.push(key)
        return drafts[key]
      },
      saveComposeDraft: async snapshot => {
        const draft = structuredClone(snapshot)
        saves.push(draft)
        return { draft, isCurrent: () => true }
      },
      clearComposeDraft: (...args) => {
        draftClears.push(args)
        const [requestId, id, , draftId] = args
        const key = draftId || id
        if (drafts[key]?.requestId !== requestId) return false
        delete drafts[key]
        return true
      },
    },
    './compose-draft-writer': {
      newPublishId: () => 'new-request', waitForComposeDraftSave: waitForDraftSave,
      saveComposeDraft: async snapshot => {
        const draft = structuredClone(snapshot)
        saves.push(draft)
        return { draft, isCurrent: () => true }
      },
      clearComposeDraft: (...args) => {
        draftClears.push(args)
        const [requestId, id, , draftId] = args
        const key = draftId || id
        if (drafts[key]?.requestId !== requestId) return false
        delete drafts[key]
        return true
      },
    },
    '../../services/date': dateExports,
    '../../utils/moment-time': momentTimeExports,
    '../../utils/cloud-url-cache': { resolveCloudUrls, peekCachedUrl, invalidateCachedUrl },
    '../../services/theme': {
      getThemeStyle: () => '', getThemeId: () => 'default', syncTheme() {}, applyThemeChrome() {},
      THEME_OPTIONS: [{ id: 'default', label: '默认' }],
    },
    '../../services/moments-list-state': {
      peekMomentsListStale: () => stale, consumeMomentsListStale: () => { const value = stale; stale = false; return value },
      takeMomentsContext: () => { const value = context; context = null; return value },
      consumeMomentsScrollTop: () => { const value = scrollTop; scrollTop = 0; return value },
      saveMomentsScrollTop: value => { scrollTop = value }, markMomentsListStale: () => { stale = true },
      followMomentEdits: () => () => {},
      prepareAnniversaryDateDraft: dateDraftHandoffs.prepareAnniversaryDateDraft,
      takeAnniversaryDateDraft: dateDraftHandoffs.takeAnniversaryDateDraft,
    },
    '../../services/moments-feed-cache': {
      feedCacheKey() {}, takePrefetchedFeed: async () => null, prefetchMomentsFeed() {}, invalidateMomentsFeedPrefetch() {},
    },
  }
  const formatExports = {}, tagsExports = {}, timelineExports = {}
  format.runInNewContext({ exports: formatExports, Date: Clock })
  tags.runInNewContext({ exports: tagsExports })
  const timelineDependencies = {
    '../services/date': dateExports, '../services/format': formatExports, './tags': tagsExports, './moment-time': momentTimeExports,
  }
  timeline.runInNewContext({ exports: timelineExports, require: name => timelineDependencies[name], Date: Clock })
  modules['../../services/format'] = formatExports
  modules['../../utils/tags'] = tagsExports
  modules['../../utils/moments-timeline'] = timelineExports
  modules['../../utils/place-labels'] = placeLabels
  const wx = {
    stopPullDownRefresh: () => { stoppedRefreshes++ },
    showShareMenu: ({ menus }) => shareMenus.push(Array.from(menus)),
    navigateTo(options) { destinations.push(options.url); navigations.push(options); onNavigate?.(options) },
    previewImage(options) { onPreviewImage?.(options) },
    showToast: ({ title }) => toasts.push(title), setNavigationBarTitle() {},
    switchTab: async ({ url }) => { destinations.push(url) },
    showModal: options => { modals.push(options) },
    navigateBack: async () => {
      backCalls.push(pages.at(-2)?.route)
      if (failBack) throw new Error('navigateBack failed')
      if (followBackLifecycle) {
        pages.at(-1)?.onHide?.()
        pages.pop()?.onUnload?.()
        // The native navigation promise does not wait for the page's asynchronous reads.
        foreground = pages.at(-1)?.onShow?.()
      } else pages.pop()
    },
    pageScrollTo: ({ scrollTop, selector }) => {
      restoredScroll.push(selector ?? scrollTop)
      if (viewport && scrollTop !== undefined) viewport.scrollTo(scrollTop)
    },
    ...(viewport ? { createSelectorQuery() {
      let selector
      const query = {
        selectAll(value) { selector = value; return query },
        boundingClientRect: () => query,
        selectViewport: () => query,
        scrollOffset: () => query,
        exec(callback) { callback([viewport.cards(selector), { scrollTop: viewport.scrollTop }]) },
      }
      return query
    } } : {}),
    chooseLocation: ({ success }) => success(pickedLocation),
    getStorageSync: key => localStorage.get(key),
    setStorageSync: (key, value) => localStorage.set(key, structuredClone(value)),
    removeStorageSync: key => localStorage.delete(key),
    getSystemInfoSync: () => ({ platform: 'ios', windowWidth: 390, windowHeight: 844 }),
    getRecorderManager: () => ({ onStart() {}, onStop() {}, onError() {} }),
    ...(createInnerAudioContext ? { createInnerAudioContext } : {}),
  }
  const hapticsExports = {}
  haptics.runInNewContext({ exports: hapticsExports, wx })
  modules['../../utils/haptics'] = hapticsExports
  if (invokeCloud) {
    const cloudApi = {}, store = {}
    wx.cloud = { async callFunction({ name, data: { action, payload } }) {
      assert.equal(name, 'ours')
      return { result: await invokeCloud(action, structuredClone(payload)) }
    } }
    compile('miniprogram/services/cloud-api.ts').runInNewContext({
      exports: cloudApi, wx, Error, setTimeout, clearTimeout, getCurrentPages: () => pages,
    })
    cloudApi.registerCloudReadScope(() => {
      const generation = sessionGeneration
      return {
        key: JSON.stringify([session.coupleId, session.openid, generation]),
        coupleId: session.coupleId,
        isCurrent: () => generation === sessionGeneration,
      }
    })
    const storeModules = {
      './cloud-api': cloudApi, './date': dateExports,
      './session': { ...modules['../../services/session'], coupleId: () => session.coupleId },
    }
    compile('miniprogram/services/store.ts').runInNewContext({
      exports: store, wx, Date: Clock, require: name => storeModules[name] ?? {},
    })
    const realReads = {
      listMomentsPage: store.listMomentsPage, getMomentsStats: store.getMomentsStats,
      getOldestRecapYear: store.getOldestRecapYear, getOnThisDayMoments: store.getOnThisDayMoments,
      readLegacyRecapPlaces: store.readLegacyRecapPlaces,
    }
    Object.assign(modules['../../services/store'], realReads)
  }
  modules['./detail-store'] = modules['../../services/store']
  function page(script) {
    let definition
    script.runInNewContext({
      Page: value => { definition = value },
      require: name => name === '../../utils/curated-sheet' ? loadCuratedSheet(wx) : modules[name] || {}, exports: {}, Date: Clock,
      wx, getCurrentPages: () => pages,
      setTimeout(callback, delay) {
        if (delay === 1500 || (onRecapWarmupScheduled && delay > 120 && delay < 10_000)) {
          const timer = { cancelled: false, unrefCalled: false, unref() { this.unrefCalled = true } }
          const run = () => { if (!timer.cancelled) callback() }
          if (onRecapWarmupScheduled) onRecapWarmupScheduled(run, delay, timer)
          else queueMicrotask(run) // Advance virtual time for cases that exercise an already-started prewarm.
          return timer
        }
        if (delay > 120) onBusinessTimerScheduled?.(callback, delay)
        return delay <= 120 ? setImmediate(callback) : 1
      },
      clearTimeout(timer) {
        if (timer?.unref && 'cancelled' in timer) timer.cancelled = true
      },
    })
    return { ...definition, data: structuredClone(definition.data), setData(values, rendered) {
      for (const [key, value] of Object.entries(values)) {
        const fields = key.replace(/\[(\d+)\]/g, '.$1').split('.')
        const field = fields.pop()
        fields.reduce((object, part) => object[part], this.data)[field] = value
      }
      rendered?.()
    } }
  }
  function mountLivePhoto(attributes, owner) {
    const { cover, 'cover-key': coverKey, video, duration } = attributes
    let definition
    livePhoto.runInNewContext({
      Component: value => { definition = value }, require: name => modules[name.slice(6)], exports: {},
      wx, setTimeout, clearTimeout,
    })
    const properties = { cover, coverKey, video, duration }
    const component = {
      ...definition.methods, properties, data: { ...definition.data, ...properties },
      setData(values) { Object.assign(this.data, values) },
      triggerEvent(name, detail) { owner[attributes[`bind:${name}`]]?.({ detail }) },
    }
    definition.lifetimes.created.call(component)
    return {
      component,
      hide: () => definition.pageLifetimes.hide.call(component),
      detach: () => definition.lifetimes.detached.call(component),
    }
  }
  function mountEmbeddedMap(host) {
    let compDef
    const compModules = {
      '../../../../services/session': modules['../../services/session'],
      '../../../../utils/haptics': modules['../../utils/haptics'],
      '../../../../utils/place-labels': modules['../../utils/place-labels'],
      '../../map-store': modules['../../services/store'],
    }
    embeddedMapScript.runInNewContext({
      Component: value => { compDef = value },
      exports: {},
      require: name => {
        assert.ok(Object.hasOwn(compModules, name), `unexpected embedded-map import ${name}`)
        return compModules[name]
      },
      Date: Clock,
      wx,
    })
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
        if (events[name] && typeof host[events[name]] === 'function') host[events[name]]({ detail })
      },
      ...compDef.methods,
      _attached: false,
      syncFromHost() {
        const prev = { ...this.properties }
        this.properties.active = host.data.bootState === 'ready' && host.data.viewMode === 'map'
        this.properties.themeId = host.data.themeId
        this.properties.deletedMoments = host.data.deletedMoments
        this.properties.refreshToken = host.data.embeddedMapRefreshToken
        this.properties.invalidateToken = host.data.embeddedMapInvalidateToken
        this.properties.checkToken = host.data.embeddedMapCheckToken
        this.properties.resetToken = host.data.embeddedMapResetToken
        this.properties.hideToken = host.data.embeddedMapHideToken
        this.properties.restorePlaceId = host.data.embeddedMapRestorePlaceId
        this.properties.restoreToken = host.data.embeddedMapRestoreToken
        this.properties.mountAttempt = host.data.embeddedMapAttempt
        if (!this._attached && host.data.embeddedMapActivated) {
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
      detach() {
        if (this._attached) {
          this._attached = false
          compDef.lifetimes.detached.call(this)
        }
      },
    }
    return embeddedMap
  }
  function openMoments({ filtersOpen = true } = {}) {
    const list = Object.assign(page(moments), { route: 'pages/moments/moments' })
    const embeddedMap = mountEmbeddedMap(list)
    list.embeddedMap = embeddedMap
    list.selectComponent = selector => selector === '#embedded-map' ? embeddedMap : null
    const baseSetData = list.setData
    list.setData = function (values, rendered) {
      baseSetData.call(this, values, () => {
        embeddedMap.syncFromHost()
        rendered?.()
      })
    }
    const baseOnUnload = list.onUnload
    list.onUnload = function () {
      embeddedMap.detach()
      return baseOnUnload.call(this)
    }
    list.setData({ timelineFiltersOpen: filtersOpen })
    pages.at(-1)?.onHide?.()
    pages.splice(0, pages.length, list)
    return list
  }
  async function openPage(destination, script, expectedRoute, openerChannel) {
    const url = new URL(destination, 'https://example.invalid')
    assert.equal(url.pathname, expectedRoute)
    const next = Object.assign(page(script), { route: expectedRoute.slice(1) })
    if (openerChannel) next.getOpenerEventChannel = () => openerChannel
    pages.at(-1)?.onHide()
    pages.push(next)
    await Promise.all([next.onLoad?.(Object.fromEntries(url.searchParams)), next.onShow()])
    return next
  }
  function openCompose(destination) {
    const events = navigations.findLast(entry => entry.url === destination)?.events
    const channel = events ? { emit: (name, value) => events[name]?.(value) } : undefined
    return openPage(destination, compose, route, channel).then(form => {
      mockComposeExitSheets(form, wx)
      return form
    })
  }
  function openDetail(destination, openerChannel) {
    return openPage(destination, momentDetail, '/pages/moment-detail/moment-detail', openerChannel)
  }
  async function tapRecap(year, month) {
    const list = openMoments()
    await list.onShow()
    switchTo(list, 'recap')
    const yearIndex = list.data.recapYears.indexOf(year)
    assert.ok(yearIndex >= 0)
    selectYear(list, yearIndex)
    selectMonth(list, month)
    await tick()
    assert.ok(list.data.recapStats)
    assert.equal(list.data.recapLoading, false)
    assert.equal(list.data.secondaryError, '')
    const actions = recapActions(list)
    assert.ok(actions.length <= 1, 'the recap must have at most one compose action')
    const [action] = actions
    if (!action) return
    if (list.data.recapStats.total > 0) {
      assert.equal(action.tag, 'wx-button')
      assert.equal(text(action).replace(/^＋\s*/, ''), '补记本月')
      assert.notEqual(action.attr.disabled, true)
    } else {
      assert.ok(withClass(action, 'recap-empty__action'))
    }
    const beforeTap = destinations.length
    tapMomentsControl(list, action)
    assert.equal(destinations.length, beforeTap + 1, 'one tap must navigate once')
    return destinations[beforeTap]
  }
  return {
    openCompose, openDetail, tapRecap, openMoments, destinations, toasts, posts, edits, saves, draftReads, draftClears,
    openProfile: () => openPage('/pages/profile/profile', profile, '/pages/profile/profile'),
    openHome: () => openPage('/pages/home/home', home, '/pages/home/home'),
    modals, startDateWrites, wx,
    pages, backCalls, restoredScroll, detailReads, neighborReads, shareMenus, mountLivePhoto, navigations,
    nativeBack: () => wx.navigateBack(), get foreground() { return foreground },
    closeLastDetail: () => navigations.at(-1)?.events?.momentDetailClosed?.(),
    responses, recapCalls, feedCalls, advance: ms => { time += ms }, markStale: () => { stale = true },
    listMomentsPage: modules['../../services/store'].listMomentsPage,
    switchSpace: (id, role = session.role, openid = session.openid) => {
      if (id !== session.coupleId || role !== session.role || openid !== session.openid) sessionGeneration++
      Object.assign(session, { coupleId: id, role, openid })
    },
    get stoppedRefreshes() { return stoppedRefreshes },
    get mapReads() { return mapReads },
  }
}

function checkRecapDate(form, date, disabled = false) {
  const tree = renderCompose(form.data)
  const [picker, ...extraPickers] = datePickers(tree)
  assert.ok(picker)
  assert.equal(extraPickers.length, 0)
  const positions = nodes(tree)
  const textareaIndex = positions.findIndex(node => node.tag === 'wx-textarea')
  assert.ok(textareaIndex >= 0 && positions.indexOf(picker) < textareaIndex)
  assert.equal(picker.attr['data-area'], 'editor')
  assert.equal(picker.attr.ariaRole, 'button')
  const pickerText = text(picker)
  const label = disabled ? '草稿日期' : '回忆日期'
  const value = !disabled && form.data.momentDateLabel === '今天' ? '今天' : date
  assert.ok(pickerText.includes(label + ' · ' + value))
  assert.equal(picker.attr.ariaLabel, label + '，当前 ' + date)
  assert.equal(nodes(picker).find(node => node.tag === 'wx-ui-icon')?.attr.name, 'calendar')
  assert.equal(picker.attr.value, date)
  assert.equal(picker.attr.start, form.data.minMomentDate)
  assert.equal(picker.attr.end, form.data.maxMomentDate)
  assert.equal(picker.attr.disabled, disabled || form.data.minMomentDate >= form.data.maxMomentDate)
  assert.equal(picker.attr.ariaDisabled, picker.attr.disabled)
  return picker
}

function submitFromTemplate(form, label) {
  const submit = nodes(renderCompose(form.data)).find(node => withClass(node, 'btn-action') && text(node).trim() === label)
  assert.ok(submit)
  if (submit.attr.bindtap === 'onSubmit') {
    assert.equal(submit.tag, 'wx-button')
    assert.equal(submit.attr.disabled, false)
  } else {
    assert.ok(!withClass(submit, 'is-disabled'))
  }
  return form[submit.attr.bindtap]({ currentTarget: { dataset: { recovery: submit.attr['data-recovery'] } } })
}

async function openCrossMonthDraft() {
  const draft = { requestId: 'previous-month', content: '九月旧稿', tagSelected: 'travel', momentDate: '2026-09-08',
    location: '', locationFull: null, images: [], livePhotos: [], video: '', videoCover: '', voice: null }
  const drafts = { '': draft }
  let wait = Promise.resolve()
  const test = scenario({ drafts, waitForDraftSave: () => wait })
  const form = await test.openCompose(await test.tapRecap(2026, 11))
  return { test, form, draft, drafts, pauseSave() {
    const pending = Promise.withResolvers()
    wait = pending.promise
    return pending
  } }
}

function switchAccountAndBack(test) {
  test.switchSpace('space', 'B', 'partner')
  test.switchSpace('space', 'A', 'author')
}

function checkCrossMonthChoice(form, date = '2026-09-08') {
  const tree = renderCompose(form.data)
  assert.match(text(tree), new RegExp(`旧稿的回忆日期是 ${date}`))
  assert.match(text(tree), /本次补记的默认日期是 2026-11-20/)
  assert.equal(datePickers(tree).length, 0)
  assert.equal(nodes(tree).some(node => node.tag === 'wx-textarea'), false)
  assert.equal(form.data.content, '')
  assert.equal(form.requestId, 'new-request')
}

const preview = (id, coverUrl) => ({ id, coverUrl, authorRole: 'A', content: id, momentDate: '2026-11-20' })

async function openRecap(test) {
  const list = test.openMoments()
  await list.onShow()
  switchTo(list, 'recap')
  await tick()
  openRecapDetails(list)
  return list
}

function renderedRecapStats(frame) {
  const card = nodes(frame).find(node => withClass(node, 'recap-stats'))
  assert.ok(card, 'the monthly statistics card must be visible')
  const cardNodes = nodes(card)
  const metrics = cardNodes.filter(node => withClass(node, 'recap-metric'))
  const metricValue = label => {
    const metric = metrics.find(node => text(node).endsWith(label))
    const value = nodes(metric ?? '').find(node => withClass(node, 'recap-metric__value'))
    assert.ok(value, `missing metric for ${label}`)
    return text(value)
  }
  const legend = cardNodes.find(node => withClass(node, 'recap-share__legend'))
  assert.ok(legend, 'the author counts must appear in the legend')
  return { total: metricValue('条回忆'), placeCount: metricValue('个地点'), legend: Array.from(legend.children, text) }
}

async function checkRecapDeletion(entry, timing) {
  const removed = { ...preview('removed', 'https://img.example/removed.jpg'), images: ['removed.jpg'], tag: 'daily' }
  const kept = { ...preview('kept'), authorRole: 'B' }
  const october = { ...preview('october'), momentDate: '2026-10-20' }
  const records = [removed, kept, october]
  const day = { date: removed.momentDate, a: removed, b: kept }
  let releaseRead, releaseDelete
  let deferNov = false
  let pairingState
  const staleNov = new Promise(resolve => { releaseRead = resolve })
  const write = new Promise(resolve => { releaseDelete = resolve })
  const test = scenario({
    recordsBySpace: { space: records },
    readFeed: async () => records,
    resolveCloudUrls: async ids => ids,
    deleteRecord: async id => {
      assert.equal(id, removed.id)
      await write
      records.splice(records.indexOf(removed), 1)
    },
    async readMonthPage({ year, month, limit }) {
      const items = records.filter(record => record.momentDate.startsWith(`${year}-${String(month).padStart(2, '0')}`))
      if (month === 11 && deferNov) {
        deferNov = false
        await staleNov
      }
      return { items: items.slice(0, limit), total: items.length, hasMore: items.length > limit }
    },
    recapStatsResponse: async (year, month, requested) => {
      if (month !== 11) return {}
      const exists = records.includes(removed)
      const counts = { countA: Number(exists), countB: 1, placeCount: Number(exists), topTag: 'daily' }
      if (!requested) return counts
      const pairing = pairingState ?? { sameDayStatus: 'complete', sameDay: exists ? [day] : [] }
      pairingState = undefined
      return { ...counts, ...await pairing }
    },
  })
  const list = await openRecap(test)
  const render = () => renderMoments(list.data)
  const frame = () => nodes(render())
  const previewIds = () => frame().filter(node => node.attr?.['data-detail-scope'] === 'recap').map(node => node.attr['data-id'])
  const pairIds = () => frame().filter(node => node.attr?.bindtap === 'onTapRecapSameDay').map(node => node.attr['data-id'])
  const statistics = () => renderedRecapStats(render())
  const beforeDeletion = { total: '2', placeCount: '1', legend: ['我 1', 'TA 1'] }
  const afterDeletion = { total: '1', placeCount: '0', legend: ['我 0', 'TA 1'] }
  const findTap = handler => frame().find(node => node.attr?.bindtap === handler)
  assert.deepEqual(previewIds(), ['removed', 'kept'])
  assert.deepEqual(pairIds(), ['removed', 'kept'])
  assert.deepEqual(statistics(), beforeDeletion)
  if (entry === 'timeline') {
    tapMomentsControl(list, findTap('onOpenRecap'))
    await tick()
  }
  const card = frame().find(node => node.attr?.['data-id'] === removed.id && (
    entry === 'same day' ? node.attr.bindtap === 'onTapRecapSameDay' :
      entry === 'timeline' ? withClass(node, 'scene') : node.attr['data-detail-scope'] === 'recap'))
  tapMomentsControl(list, card)
  const navigation = test.navigations.at(-1)
  const channel = new EventEmitter()
  const receipts = []
  channel.on('momentDeleted', id => receipts.push(id))
  for (const [event, handler] of Object.entries(navigation.events)) channel.on(event, handler)
  navigation.success({ eventChannel: channel })
  const detail = await test.openDetail(navigation.url, channel)
  assert.equal(detail.data.item?.id, removed.id, detail.data.loadError)
  openDetailMore(detail)
  tapMomentsControl(detail, nodes(renderDetail(detail.data)).find(node => node.attr?.bindtap === 'onTapDelete'))
  const completion = test.modals.at(-1).success({ confirm: true })
  await tick()
  assert.deepEqual(receipts, [])

  if (timing === 'after return') {
    test.pages.pop()
    detail.onHide()
    detail.onUnload()
    await list.onShow()
    if (entry === 'preview') {
      deferNov = true
      const oldRead = list.onPullDownRefresh()
      assert.equal(deferNov, false, 'November must have captured its pre-delete snapshot')
      selectMonth(list, 10)
      await tick()
      assert.deepEqual(previewIds(), ['october'])
      const octoberReads = test.recapCalls.filter(([, , month]) => month === 10).length
      releaseDelete()
      await completion
      await tick()
      assert.equal(list.data.recapMonth, 10)
      assert.deepEqual(previewIds(), ['october'])
      assert.equal(statistics().total, '1')
      assert.equal(test.recapCalls.filter(([, , month]) => month === 10).length, octoberReads)
      selectMonth(list, 11)
      assert.deepEqual(previewIds(), ['kept'], 'returning to the source month must not restore its deleted preview')
      assert.deepEqual(statistics(), beforeDeletion)
      await tick()
      assert.deepEqual(statistics(), afterDeletion, 'the new month read must finish ahead of the old read')
      releaseRead()
      await oldRead
      await tick()
    } else if (entry === 'same day') {
      pairingState = { sameDayStatus: 'incomplete' }
      await list.onPullDownRefresh()
      assert.deepEqual(pairIds(), ['removed', 'kept'])
      pairingState = staleNov.then(() => ({ sameDayStatus: 'complete', sameDay: [day] }))
      const oldPair = tapMomentsControl(list, findTap('onRetryRecapSameDay'))
      await tick()
      assert.equal(list.data.recapSameDayLoading, true)
      releaseDelete()
      await completion
      await tick()
      assert.deepEqual(pairIds(), [], 'the late receipt must refresh a month already back on screen')
      releaseRead()
      await oldPair
    } else {
      assert.ok(frame().some(node => withClass(node, 'scene') && node.attr['data-id'] === removed.id))
      releaseDelete()
      await completion
      await tick()
      assert.deepEqual(frame().filter(node => withClass(node, 'scene')).map(node => node.attr['data-id']), ['kept'])
    }
  } else {
    releaseDelete()
    await completion
    if (entry === 'same day') assert.deepEqual(pairIds(), [], 'the pair must disappear before onShow')
    assert.deepEqual(previewIds(), ['kept'], 'the receipt must remove the preview before onShow')
    assert.deepEqual(pairIds(), [], 'the pair must disappear before onShow')
    assert.deepEqual(statistics(), beforeDeletion, 'retain the original aggregate values until refreshed')
    assert.equal(list.data.recapAlbumCovers['2026-11']?.memory, undefined)
    detail.onHide()
    detail.onUnload()
    await list.onShow()
  }

  assert.deepEqual(receipts, ['removed'])
  if (entry === 'timeline') {
    assert.deepEqual(frame().filter(node => withClass(node, 'scene')).map(node => node.attr['data-id']), ['kept'])
    tapMomentsControl(list, findTap('onReturnToRecapAlbum'))
    await tick()
  }
  assert.equal(list.data.recapMonth, 11)
  assert.deepEqual(previewIds(), ['kept'])
  assert.deepEqual(pairIds(), [])
  assert.deepEqual(statistics(), afterDeletion)
}

async function checkLateDeletionAfterNeighbor(surface) {
  const date = '2026-11-20'
  const first = { ...preview('first'), momentDate: '2025-11-20', tag: 'daily', kind: 'post', images: ['first.jpg'] }
  const removed = { ...preview('removed', 'https://img.example/removed.jpg'), momentDate: '2024-11-20',
    tag: 'daily', kind: 'post', images: ['removed.jpg'] }
  const older = { ...preview('older'), momentDate: '2024-11-20', tag: 'daily', kind: 'post' }
  const records = [first, removed, older]
  const cursor = { momentDate: removed.momentDate, id: removed.id, createdAt: 1 }
  const nextCursor = { ...cursor, id: older.id }
  const write = Promise.withResolvers()
  const staleRead = Promise.withResolvers()
  let written = false
  let oldReads = 0
  let historyReads = 0
  let collectionReads = 0
  let monthReads = 0
  const test = scenario({
    recordsBySpace: { space: records },
    readFeed: async () => surface === 'theme' ? records : [first],
    readNeighbors: async id => ({ index: id === first.id ? 1 : 2, total: records.length,
      nextId: id === first.id ? removed.id : older.id, prevId: id === first.id ? '' : first.id }),
    resolveCloudUrls: async ids => ids,
    onThisDay: async (_, position) => {
      historyReads++
      if (position && !written) {
        oldReads++
        await staleRead.promise
        return { date, timelineVersion: 3, items: [older], nextCursor }
      }
      return { date, timelineVersion: written ? 4 : 3, items: written ? [first, older] : [first, removed],
        nextCursor: written ? null : cursor }
    },
    readCollections: async () => {
      collectionReads++
      return { tags: [{ key: 'daily', count: records.length }], places: [] }
    },
    async readMonthPage({ year, month }) {
      const items = records.filter(item => item.momentDate.startsWith(`${year}-${String(month).padStart(2, '0')}`))
      if (year === 2024 && month === 11) {
        monthReads++
        if (!written) {
          oldReads++
          await staleRead.promise
        }
      }
      return { items, total: items.length, hasMore: false, timelineVersion: items.includes(removed) ? 3 : 4 }
    },
    async deleteRecord(id) {
      assert.equal(id, removed.id)
      await write.promise
      written = true
      records.splice(records.indexOf(removed), 1)
    },
  })
  const list = test.openMoments()
  await list.onShow()
  await tick()
  const frame = () => nodes(renderMoments(list.data))
  const control = (handler, predicate = () => true) => frame().find(node => node.attr?.bindtap === handler && predicate(node))
  const scenes = () => frame().filter(node => withClass(node, 'scene'))
  const tickets = () => frame().filter(node => node.attr?.['data-detail-scope'] === 'onThisDay')
  const recapCards = () => frame().filter(node => node.attr?.['data-detail-scope'] === 'recap')
  const ids = cards => cards.map(node => node.attr['data-id'])
  const count = () => text(frame().find(node => withClass(node, 'collection-meta'))).split(' · ')[0]
  const tab = mode => tapMomentsControl(list, control('onSwitchView', node => node.attr['data-mode'] === mode))
  if (surface === 'theme') {
    tab('collections')
    await tick()
    assert.equal(count(), '3 条回忆')
    tapMomentsControl(list, control('onTapCollectionTag'))
    await tick()
    assert.equal(list.data.filterTag, 'daily')
  }
  tapMomentsControl(list, (surface === 'theme' ? scenes() : tickets()).find(node => node.attr['data-id'] === first.id))
  const navigation = test.navigations.at(-1)
  const channel = new EventEmitter()
  const receipts = []
  for (const [event, handler] of Object.entries(navigation.events)) channel.on(event, handler)
  channel.on('momentDeleted', id => receipts.push(id))
  const opening = test.openDetail(navigation.url, channel)
  navigation.success({ eventChannel: channel })
  const detail = await opening
  const detailControl = handler => nodes(renderDetail(detail.data)).find(node => node.attr?.bindtap === handler)
  assert.equal(detail.data.item?.id, first.id)
  await tapMomentsControl(detail, detailControl('onTapNext'))
  assert.equal(detail.data.item?.id, removed.id)
  openDetailMore(detail)
  tapMomentsControl(detail, detailControl('onTapDelete'))
  const completion = test.modals.at(-1).success({ confirm: true })
  await tick()
  detail.onHide()
  detail.onUnload()
  test.pages.pop()
  await list.onShow()
  assert.deepEqual(receipts, [])
  let oldCard
  if (surface === 'history') {
    assert.deepEqual(ids(tickets()), ['first', 'removed'])
    oldCard = tickets()[1]
    tapMomentsControl(list, control('onMoreOnThisDay'))
    assert.equal(oldReads, 1)
  } else if (surface === 'photos') {
    openTimelineFilters(list)
    tapMomentsControl(list, control('onTogglePhotos'))
    await tick()
    assert.deepEqual(ids(scenes()), ['first'])
  } else if (surface === 'recap') {
    tab('recap')
    await tick()
    selectYear(list, list.data.recapYears.indexOf(2024))
    selectMonth(list, 11)
    await tick()
    assert.deepEqual([list.data.recapYear, list.data.recapMonth, oldReads], [2024, 11, 1])
    assert.deepEqual(ids(recapCards()), [])
  } else {
    tab('collections')
    await tick()
    assert.equal(count(), '3 条回忆')
  }
  const before = { feed: test.feedCalls.length, history: historyReads, collections: collectionReads }
  write.resolve()
  await completion
  await tick()
  assert.deepEqual(receipts, ['removed'])
  assert.equal(test.backCalls.length, 0)
  try {
    if (surface === 'history') {
      tapMomentsControl(list, oldCard)
      assert.equal(test.navigations.length, 1)
      assert.deepEqual([ids(tickets()), historyReads - before.history, test.feedCalls.length - before.feed],
        [['first', 'older'], 1, 0], 'refresh history while its old continuation is still pending')
      staleRead.resolve()
      await tick()
      assert.deepEqual(ids(tickets()), ['first', 'older'])
      assert.equal(control('onMoreOnThisDay'), undefined)
    } else if (surface === 'photos') {
      assert.deepEqual([list.data.mediaFilter, ids(scenes()), tickets().length,
        test.feedCalls.length - before.feed, historyReads - before.history], ['image', ['first'], 0, 0, 0])
      tapMomentsControl(list, control('onTogglePhotos'))
      await tick()
      assert.deepEqual(ids(tickets()), ['first', 'older'])
    } else if (surface === 'recap') {
      staleRead.resolve()
      await tick()
      assert.deepEqual([list.data.recapYear, list.data.recapMonth, ids(recapCards()), monthReads],
        [2024, 11, ['older'], 2], 'discard the first snapshot of the selected historical month')
      selectMonth(list, 10)
      await tick()
      assert.deepEqual([list.data.recapMonth, ids(recapCards())], [10, []])
      selectMonth(list, 11)
      await tick()
      assert.deepEqual(ids(recapCards()), ['older'])
    } else {
      assert.deepEqual([count(), collectionReads - before.collections], ['2 条回忆', 1])
      tapMomentsControl(list, control('onTapCollectionTag'))
      await tick()
      assert.deepEqual([list.data.filterTag, ids(scenes())], ['daily', ['first', 'older']])
    }
  } finally {
    staleRead.resolve()
  }
}

function historyControls(list) {
  const frame = () => nodes(renderMoments(list.data))
  const cards = () => frame().filter(node => node.attr?.['data-detail-scope'] === 'onThisDay')
  return {
    cards,
    ids: () => cards().map(node => node.attr['data-id']),
    control: handler => frame().find(node => node.attr?.bindtap === handler),
  }
}

async function checkHistoryDeletionAcrossMidnight(mode) {
  const removed = { ...preview('deleted'), momentDate: '2024-11-20', kind: 'post', images: [] }
  const survivor = { ...preview('survivor'), momentDate: '2025-11-20', kind: 'post', images: [] }
  const tomorrow = { ...preview('tomorrow'), momentDate: '2025-11-21', kind: 'post', images: [] }
  const write = Promise.withResolvers()
  const newDay = Promise.withResolvers()
  const records = [removed, survivor, tomorrow]
  let reads = 0
  const test = scenario({ recordsBySpace: { space: records }, onThisDay: async () => {
    reads++
    if (reads === 1) return [removed, survivor]
    if (reads === 2 && mode !== 'late-receipt') throw new Error('历史补读失败')
    return newDay.promise
  }, async deleteRecord(id) {
    assert.equal(id, removed.id)
    await write.promise
    records.shift()
  } })
  const list = test.openMoments()
  const history = historyControls(list)
  await list.onShow()
  await tick()
  assert.deepEqual(history.ids(), ['deleted', 'survivor'])
  tapMomentsControl(list, history.cards()[0])
  const navigation = test.navigations.at(-1)
  const channel = new EventEmitter()
  const receipts = []
  for (const [event, handler] of Object.entries(navigation.events)) channel.on(event, handler)
  channel.on('momentDeleted', id => receipts.push(id))
  const opening = test.openDetail(navigation.url, channel)
  navigation.success({ eventChannel: channel })
  const detail = await opening
  openDetailMore(detail)
  const remove = nodes(renderDetail(detail.data)).find(node => node.attr?.bindtap === 'onTapDelete')
  tapMomentsControl(detail, remove)
  const completion = test.modals.at(-1).success({ confirm: true })
  await tick()
  detail.onHide()
  detail.onUnload()
  test.pages.pop()
  if (mode !== 'late-receipt') {
    await list.onShow()
    write.resolve()
    await completion
    await tick()
    assert.deepEqual([history.ids(), reads, Boolean(history.control('onRetryOnThisDay')), receipts],
      [['survivor'], 2, true, ['deleted']])
    if (mode === 'same-day-retry') {
      tapMomentsControl(list, history.cards()[0])
      const opened = test.navigations.length
      newDay.resolve([survivor])
      tapMomentsControl(list, history.control('onRetryOnThisDay'))
      await tick()
      assert.deepEqual([opened, history.ids(), reads, Boolean(history.control('onRetryOnThisDay'))],
        [2, ['survivor'], 3, false], 'the surviving card still opens while the first-page repair can be retried')
      return
    }
    list.onHide()
  }
  test.advance(4 * 60 * 60 * 1000)
  await list.onShow()
  await tick()
  if (mode === 'late-receipt') {
    write.resolve()
    await completion
    await tick()
  }
  const pending = [history.ids(), reads, Boolean(history.control('onRetryOnThisDay')), [...receipts]]
  newDay.resolve([tomorrow])
  await tick()
  assert.deepEqual(pending, [[], mode === 'late-receipt' ? 2 : 3, false, ['deleted']],
    'while the new day is loading, no old cards or retry should remain')
  assert.deepEqual(history.ids(), ['tomorrow'])
}

async function checkHistoryContinuationRetry(returnToPage) {
  const date = '2026-11-20'
  const items = ['first', 'second', 'third'].map(id => ({ ...preview(id), momentDate: '2025-11-20' }))
  const [first, second, third] = items
  const cursor = item => ({ momentDate: item.momentDate, id: item.id, createdAt: 1 })
  const requests = []
  const legacy = items.map(item => ({ ...item, kind: 'post' }))
  const test = scenario({ onThisDay: async (...args) => {
    requests.push(args)
    if (!args[1]) return { date, timelineVersion: 3, items: [first], nextCursor: cursor(first) }
    if (args[1].id === first.id) return { date, timelineVersion: 3, items: [second], nextCursor: cursor(second) }
    if (requests.length === 3) throw new Error('历史分页失败')
    return legacy
  } })
  const list = test.openMoments()
  const history = historyControls(list)
  await list.onShow()
  await tick()
  tapMomentsControl(list, history.control('onMoreOnThisDay'))
  await tick()
  tapMomentsControl(list, history.control('onMoreOnThisDay'))
  await tick()
  assert.deepEqual([history.ids(), Boolean(history.control('onRetryOnThisDay')), requests.length],
    [['first', 'second'], true, 3])
  if (returnToPage) {
    list.onHide()
    await list.onShow()
  } else {
    tapMomentsControl(list, history.control('onRetryOnThisDay'))
  }
  await tick()
  assert.deepEqual([history.ids(), requests, Boolean(history.control('onRetryOnThisDay'))],
    [['first', 'second', 'third'], [[], [date, cursor(first), 3], [date, cursor(second), 3], [date, cursor(second), 3]], false],
    'retry the failed cursor and accept a first page from legacy cloud')
}

async function checkInterruptedHistory(action) {
  const date = '2026-11-20'
  const first = { ...preview('old-first'), momentDate: '2025-11-20' }
  const fresh = { ...first, id: 'fresh-first' }
  const cursor = { momentDate: first.momentDate, id: first.id, createdAt: 1 }
  const pending = Promise.withResolvers()
  const requestArgs = []
  const initial = { date, timelineVersion: 3, items: [first], nextCursor: cursor }
  const replacement = { date, timelineVersion: 4, items: [fresh], nextCursor: null }
  const nextPage = { ...initial, items: [{ ...first, id: 'second' }], nextCursor: null }
  const test = scenario({ onThisDay: async (...args) => {
    requestArgs.push(args)
    if (requestArgs.length === 1) return initial
    if (action === 'hide') return pending.promise
    if (requestArgs.length === 2) throw new Error('首屏刷新失败')
    if (args[1]) return { ...replacement, changed: true, items: [] }
    if (requestArgs.length === 3) return pending.promise
    return replacement
  } })
  const list = test.openMoments()
  const history = historyControls(list)
  const find = predicate => nodes(renderMoments(list.data)).find(predicate)
  const tab = mode => find(node => node.attr?.bindtap === 'onSwitchView' && node.attr['data-mode'] === mode)
  const tag = key => find(node => node.attr?.bindtap === 'onPickFilter' && node.attr['data-key'] === key)
  await list.onShow()
  await tick()
  const oldMore = history.control('onMoreOnThisDay')
  assert.ok(oldMore)
  if (action === 'hide') {
    tapMomentsControl(list, oldMore)
    list.onHide()
    pending.resolve(nextPage)
    await tick()
    await list.onShow()
    await tick()
    assert.deepEqual([history.ids(), requestArgs, Boolean(history.control('onMoreOnThisDay'))],
      [['old-first', 'second'], [[], [date, cursor, 3]], false])
    return
  }
  await list.onPullDownRefresh()
  await tick()
  const retry = history.control('onRetryOnThisDay')
  assert.ok(retry)
  assert.equal(history.control('onMoreOnThisDay'), undefined)
  if (action === 'stale-more') tapMomentsControl(list, oldMore)
  tapMomentsControl(list, retry)
  tapMomentsControl(list, retry)
  if (action === 'stale-more') tapMomentsControl(list, oldMore)
  if (action === 'photos' || action === 'tag') {
    tapMomentsControl(list, action === 'photos' ? history.control('onTogglePhotos') : tag('daily'))
    await tick()
    assert.deepEqual([history.ids(), Boolean(history.control('onRetryOnThisDay'))], [[], false])
    pending.resolve({ ...replacement, items: [{ ...first, id: 'interrupted' }] })
    await tick()
    assert.deepEqual([history.ids(), requestArgs], [[], [[], [], []]])
    tapMomentsControl(list, action === 'photos' ? history.control('onTogglePhotos') : tag(''))
  } else if (action === 'recap') {
    tapMomentsControl(list, tab('recap'))
    assert.deepEqual([history.ids(), Boolean(history.control('onRetryOnThisDay'))], [[], false])
    pending.resolve(replacement)
    await tick()
    tapMomentsControl(list, tab('timeline'))
  } else {
    pending.resolve(replacement)
  }
  await tick()
  const expectedReads = action === 'photos' || action === 'tag' ? 4 : 3
  assert.deepEqual([history.ids(), requestArgs, Boolean(history.control('onRetryOnThisDay'))],
    [['fresh-first'], Array.from({ length: expectedReads }, () => []), false])
}

async function checkHistoryRetryProgress(more) {
  const date = '2026-11-20'
  const first = { ...preview('first'), momentDate: '2025-11-20' }
  const cursor = { momentDate: first.momentDate, id: first.id, createdAt: 1 }
  const retry = Promise.withResolvers()
  const requests = []
  const test = scenario({ onThisDay: async (...args) => {
    requests.push(args)
    if (requests.length === 1 && more) return { date, timelineVersion: 3, items: [first], nextCursor: cursor }
    if (requests.length === (more ? 3 : 2)) return retry.promise
    if (requests.length === (more ? 4 : 3)) return { date, timelineVersion: 3, items: [{ ...first, id: 'recovered' }], nextCursor: null }
    throw new Error('历史读取失败')
  } })
  const list = test.openMoments()
  const history = historyControls(list)
  await list.onShow()
  await tick()
  if (more) {
    tapMomentsControl(list, history.control('onMoreOnThisDay'))
    await tick()
  }
  const banner = () => history.control('onRetryOnThisDay')
  const previous = banner()
  assert.match(text(previous), /暂时无法加载/)
  tapMomentsControl(list, previous)
  const busy = banner()
  const pending = () => [text(banner()).trim(), banner().attr.ariaDisabled]
  const pendingBefore = pending()
  tapMomentsControl(list, previous)
  const tab = mode => nodes(renderMoments(list.data)).find(node =>
    node.attr?.bindtap === 'onSwitchView' && node.attr['data-mode'] === mode)
  tapMomentsControl(list, tab('recap'))
  assert.equal(banner(), undefined)
  tapMomentsControl(list, tab('timeline'))
  const pendingAfter = pending()
  retry.reject(new Error('重试仍然失败'))
  await tick()
  assert.match(text(banner()), /暂时无法加载/)
  assert.ok(!banner().attr.ariaDisabled)
  const readsAfterFailure = requests.length
  tapMomentsControl(list, more ? busy : previous)
  assert.equal(requests.length, readsAfterFailure, more ?
    'the previous busy rendering cannot retry the next continuation failure' :
    'the previous retry cannot retry the next first-page failure')
  tapMomentsControl(list, banner())
  await tick()
  assert.equal(banner(), undefined)
  assert.deepEqual(history.ids(), more ? ['first', 'recovered'] : ['recovered'])
  assert.deepEqual(requests, [[], ...Array.from({ length: more ? 3 : 2 }, () => more ? [date, cursor, 3] : [])])
  assert.deepEqual([pendingBefore, pendingAfter], [['正在重试那年今日…', true], ['正在重试那年今日…', true]])
}

function recapRetryControls(list) {
  const frame = () => nodes(renderMoments(list.data))
  return {
    banner: () => frame().find(node => withClass(node, 'err-banner')),
    part: part => frame().find(node => node.attr?.['data-part'] === part),
    pairing: () => frame().find(node => node.attr?.bindtap === 'onRetryRecapSameDay'),
    pairIds: () => frame().filter(node => node.attr?.bindtap === 'onTapRecapSameDay').map(node => node.attr['data-id']),
  }
}

async function checkRecapPairingAndStats(statsFirst, versionChanges = false) {
  const stats = Promise.withResolvers()
  const pairing = Promise.withResolvers()
  const date = '2026-11-20'
  const entries = [preview('nov-a'), { ...preview('nov-b'), authorRole: 'B' }]
  const sameDay = [{ date, a: { id: 'nov-a' }, b: { id: 'nov-b' } }]
  let statsAttempt = 0
  const pairVersions = []
  const test = scenario({ recapStatsResponse: (year, month, requested, candidates) => {
    if (month !== 11) return { sameDayStatus: 'complete', sameDay: [] }
    if (typeof candidates === 'object') {
      pairVersions.push(candidates.version)
      return candidates.version === 1 ? pairing.promise : { sameDayStatus: 'complete', sameDay: [] }
    }
    const version = versionChanges && statsAttempt === 3 ? 2 : 1
    const recapCandidates = { month: '2026-11', version, pairs: version === 1 ? [[date, 'nov-a', 'nov-b']] : [] }
    return { recapCandidates, ...(requested ? { sameDayStatus: 'incomplete' } : {}) }
  } })
  test.responses.set('2026-11', method => {
    if (method === 'list' || ++statsAttempt === 1) return entries
    if (statsAttempt === 2) throw new Error('十一月统计失败')
    return stats.promise
  })
  const list = await openRecap(test)
  const controls = recapRetryControls(list)
  await list.onPullDownRefresh()
  assert.match(text(controls.banner()), /统计待更新/)
  const readFrom = test.recapCalls.length
  const retryPair = tapMomentsControl(list, controls.pairing())
  const retryStats = tapMomentsControl(list, controls.part('stats'))
  assert.equal(controls.pairing().attr.disabled, true)
  selectMonth(list, 10)
  await tick()
  assert.equal(controls.banner(), undefined)
  assert.deepEqual(controls.pairIds(), [])
  selectMonth(list, 11)
  await tick()
  assert.equal(controls.pairing().attr.disabled, true)
  const completePair = () => pairing.resolve({ sameDayStatus: 'complete', sameDay })
  if (statsFirst) {
    stats.resolve(versionChanges ? [] : entries)
    await retryStats
    assert.equal(controls.banner()?.attr['data-month-key'], versionChanges ? '2026-11' : undefined)
    completePair()
    await retryPair
  } else {
    completePair()
    await retryPair
    stats.resolve(entries)
    await retryStats
  }
  const reads = test.recapCalls.slice(readFrom).filter(call => call[2] === 11).map(call => call[0])
  const observed = { month: list.data.recapMonth, reads, pairVersions, pairIds: controls.pairIds(), retry: Boolean(controls.pairing()),
    updating: list.data.recapSameDayLoading, banner: controls.banner()?.attr['data-month-key'] ?? null }
  console.log(`round 66 ${statsFirst ? 'stats first' : 'pair first'}${versionChanges ? ' new version' : ''}: ${JSON.stringify(observed)}`)
  assert.deepEqual(observed, { month: 11, reads: versionChanges ? ['pair', 'stats', 'pair'] : ['pair', 'stats'],
    pairVersions: versionChanges ? [1, 2] : [1], pairIds: versionChanges ? [] : ['nov-a', 'nov-b'],
    retry: false, updating: false, banner: versionChanges ? '2026-11' : null })
}

async function checkInvalidatedPairingDuringPreview(returnTiming) {
  const oldEntries = [preview('old-a'), { ...preview('old-b'), authorRole: 'B' }]
  const newEntries = [preview('new-a'), { ...preview('new-b'), authorRole: 'B' }, preview('new-extra')]
  const october = { ...preview('october'), momentDate: '2026-10-20' }
  const day = '2026-11-20'
  const nextPair = [{ date: day, a: newEntries[0], b: newEntries[1] }]
  const pairing = Promise.withResolvers()
  const previewRetry = Promise.withResolvers()
  const recoveredStats = Promise.withResolvers()
  const statsModes = []
  let statsReads = 0
  let previews = 0
  const test = scenario({
    async readMonthPage({ year, month }) {
      test.recapCalls.push(['list', year, month])
      if (month === 11) {
        if (++previews === 1) throw new Error('十一月预览失败')
        if (previews === 2) return previewRetry.promise
      }
      const items = month === 11 ? newEntries : month === 10 ? [october] : []
      return { items, total: items.length, timelineVersion: month === 11 ? 2 : 1 }
    },
    recapStatsResponse(year, month, requested, candidates) {
      if (month !== 11) return { total: month === 10 ? 1 : 0, sameDayStatus: 'complete', sameDay: [] }
      if (typeof candidates === 'object') {
        assert.equal(candidates.version, 1)
        return pairing.promise
      }
      statsModes.push(candidates === true ? 'stats + candidates' : 'pair without candidates')
      if (++statsReads === 1) return { total: 2, countA: 1, countB: 1, sameDayStatus: 'incomplete',
        recapCandidates: { month: '2026-11', version: 1, pairs: [[day, 'old-a', 'old-b']] } }
      return recoveredStats.promise
    },
  })
  const list = await openRecap(test)
  const controls = recapRetryControls(list)
  const frame = () => renderMoments(list.data)
  const cards = () => nodes(frame()).filter(node => withClass(node, 'recap-photo-card')).map(node => node.attr['data-id'])
  const progress = () => nodes(frame()).filter(node => withClass(node, 'load-more')).map(text)
  const pairProgress = () => text(frame()).includes('正在更新同日回忆')
  assert.match(text(controls.banner()), /预览待更新/)
  const readFrom = test.recapCalls.length
  tapMomentsControl(list, controls.pairing())
  const previewAction = tapMomentsControl(list, controls.part('preview'))
  assert.equal(pairProgress(), true)
  if (returnTiming !== 'stay') {
    selectMonth(list, 10)
    await tick()
    assert.deepEqual(cards(), ['october'])
  }
  pairing.resolve({ recapCandidatesChanged: true, sameDayStatus: 'incomplete' })
  await tick()
  const afterInvalidation = [list.data.recapMonth, progress(), pairProgress(), Boolean(controls.banner())]
  if (returnTiming === 'before preview') {
    selectMonth(list, 11)
    await tick()
  }
  const oldPreview = returnTiming === 'after preview'
  const items = oldPreview ? oldEntries : newEntries
  previewRetry.resolve({ items, total: items.length, timelineVersion: oldPreview ? 1 : 2 })
  await tick()
  if (oldPreview) {
    assert.deepEqual([list.data.recapMonth, cards(), statsReads], [10, ['october'], 1])
    selectMonth(list, 11)
    await tick()
  }
  const duringStats = [progress(), pairProgress(), Boolean(controls.banner())]
  recoveredStats.resolve({ total: 3, countA: 2, countB: 1, placeCount: 1, sameDayStatus: 'complete', sameDay: nextPair,
    recapCandidates: { month: '2026-11', version: 2, pairs: [[day, 'new-a', 'new-b']] } })
  await previewAction
  await tick()
  const observed = { afterInvalidation, duringStats, reads: test.recapCalls.slice(readFrom).filter(call => call[2] === 11).map(call => call[0]),
    statsModes, month: list.data.recapMonth, statistics: renderedRecapStats(frame()), cards: cards(), pairIds: controls.pairIds(),
    banner: controls.banner() ? text(controls.banner()) : null, progress: progress() }
  console.log(`round 67 pairing invalidation (${returnTiming}): ${JSON.stringify(observed)}`)
  const cacheProgress = ['正在翻看这一月…']
  assert.deepEqual(observed, { afterInvalidation: returnTiming === 'stay' ? [11, cacheProgress, false, false] : [10, [], false, false],
    duringStats: [cacheProgress, false, false], reads: oldPreview ? ['pair', 'list', 'stats', 'list'] : ['pair', 'list', 'stats'],
    statsModes: ['stats + candidates', 'stats + candidates'], month: 11,
    statistics: { total: '3', placeCount: '1', legend: ['我 2', 'TA 1'] },
    cards: newEntries.map(item => item.id), pairIds: ['new-a', 'new-b'], banner: null, progress: [] })
}

const cases = {
  async 'round 68 failed preview keeps the confirmed cover count until the cached cards are replaced'() {
    const old = preview('old', 'https://example.invalid/old')
    const fresh = [preview('new-a', 'https://example.invalid/new'), preview('new-b')]
    const test = scenario({ recordsBySpace: { space: [old] } })
    const list = await openRecap(test)
    const frame = () => [
      ...nodes(renderMoments(list.data)),
      ...(list.data.embeddedMapActivated && list.embeddedMap ? nodes(renderEmbeddedMap({ ...list.embeddedMap.data, ...list.embeddedMap.properties })) : []),
    ]
    const shown = () => {
      const cover = frame().find(node => withClass(node, 'recap-cover') && node.attr['data-key'] === '2026-11')
      return {
        count: nodes(cover).find(node => withClass(node, 'recap-cover__number'))?.children.map(text).join(''),
        cover: nodes(cover).find(node => withClass(node, 'recap-cover__image'))?.attr.src,
        cards: frame().filter(node => withClass(node, 'recap-photo-card')).map(node => node.attr['data-id']),
        retry: frame().some(node => node.attr?.['data-part'] === 'preview'),
      }
    }
    assert.deepEqual(shown(), { count: '1', cover: old.coverUrl, cards: ['old'], retry: false })
    test.responses.set('2026-11', method => {
      if (method === 'list') throw new Error('synthetic preview failure')
      return fresh
    })
    await list.onPullDownRefresh()
    const stats = frame().find(node => withClass(node, 'recap-stats'))
    assert.match(text(stats), /2/)
    assert.match(text(renderMoments(list.data)), /预览待更新.*当前显示该月缓存/)
    const failed = shown()
    const retry = frame().find(node => node.attr?.['data-part'] === 'preview')
    const start = test.recapCalls.length
    test.responses.set('2026-11', () => fresh)
    await tapMomentsControl(list, retry)
    const recovered = shown()
    console.log(`round 68 cached cover: ${JSON.stringify({ failed, recovered })}`)
    assert.deepEqual(test.recapCalls.slice(start), [['list', 2026, 11]])
    assert.deepEqual(recovered, { count: '2', cover: fresh[0].coverUrl, cards: ['new-a', 'new-b'], retry: false })
    assert.deepEqual(failed, { count: '1', cover: old.coverUrl, cards: ['old'], retry: true })
  },
  async 'round 68 a cold preview failure with zero stats keeps the month open until retry confirms empty'() {
    const test = scenario()
    test.responses.set('2026-11', method => {
      if (method === 'list') throw new Error('synthetic preview failure')
      return []
    })
    const list = await openRecap(test)
    const frame = () => [
      ...nodes(renderMoments(list.data)),
      ...(list.data.embeddedMapActivated && list.embeddedMap ? nodes(renderEmbeddedMap({ ...list.embeddedMap.data, ...list.embeddedMap.properties })) : []),
    ]
    const state = () => {
      const cover = frame().find(node => withClass(node, 'recap-cover') && node.attr['data-key'] === '2026-11')
      return {
        count: nodes(cover).some(node => withClass(node, 'recap-cover__number')),
        disabled: Boolean(recapCoverOpen(cover).attr.disabled),
        empty: /本月没有回忆|该月还没有回忆|这个月还很安静/.test(text(renderMoments(list.data))),
        all: frame().some(node => node.attr?.bindtap === 'onOpenRecap'),
      }
    }
    const failed = state()
    const cover = frame().find(node => withClass(node, 'recap-cover') && node.attr['data-key'] === '2026-11')
    if (!failed.disabled) {
      tapMomentsControl(list, recapCoverOpen(cover))
      await tick()
      failed.openedMonth = list.data.viewMode === 'timeline' ? list.data.dateMonth : null
      if (failed.openedMonth) {
        tapMomentsControl(list, frame().find(node => node.attr?.bindtap === 'onReturnToRecapAlbum'))
        await tick()
      }
    }
    const retry = frame().find(node => node.attr?.['data-part'] === 'preview')
    const start = test.recapCalls.length
    test.responses.delete('2026-11')
    await tapMomentsControl(list, retry)
    const recovered = state()
    console.log(`round 68 cold empty: ${JSON.stringify({ failed, recovered })}`)
    assert.deepEqual(test.recapCalls.slice(start), [['list', 2026, 11]])
    assert.deepEqual(recovered, { count: true, disabled: true, empty: true, all: false })
    assert.deepEqual(failed, { count: false, disabled: false, empty: false, all: true, openedMonth: 11 })
  },
  async 'round 68 late preview clicks only open cards still in the selected month'() {
    const moved = preview('moved')
    const stays = preview('stays')
    const test = scenario({ recordsBySpace: { space: [moved, stays] } })
    const list = await openRecap(test)
    const card = id => nodes(renderMoments(list.data)).find(node =>
      withClass(node, 'recap-photo-card') && node.attr['data-id'] === id)
    const oldMoved = card(moved.id), oldStays = card(stays.id)
    moved.momentDate = '2026-10-20'
    await list.onPullDownRefresh()
    assert.equal(card(moved.id), undefined)
    const open = node => {
      const before = test.destinations.length
      tapMomentsControl(list, node)
      const routes = test.destinations.slice(before).map(url => {
        const params = new URL(url, 'https://example.invalid').searchParams
        return [params.get('id'), JSON.parse(params.get('filters')).month]
      })
      test.closeLastDetail()
      return routes
    }
    const removed = open(oldMoved)
    const retained = open(oldStays)
    selectMonth(list, 10)
    await list.onPullDownRefresh()
    const otherMonth = open(oldMoved)
    const current = open(card(moved.id))
    console.log(`round 68 preview taps: ${JSON.stringify({ removed, retained, otherMonth, current })}`)
    assert.deepEqual({ removed, retained, otherMonth, current }, {
      removed: [], retained: [['stays', 11]], otherMonth: [], current: [['moved', 10]],
    })
  },
  async 'round 68 confirmed empty cache remains available during a failed preview refresh'() {
    const test = scenario()
    const list = await openRecap(test)
    test.responses.set('2026-11', method => {
      if (method === 'list') throw new Error('synthetic preview failure')
      return []
    })
    await list.onPullDownRefresh()
    const tree = renderMoments(list.data)
    assert.match(text(tree), /预览待更新.*当前显示该月缓存/)
    assert.match(text(tree), /上次查看时，该月还没有回忆/)
    assert.doesNotMatch(text(tree), /这个月还很安静/)
  },
  'round 67 invalidated pairing during a standalone preview retry rereads statistics': () => checkInvalidatedPairingDuringPreview('stay'),
  'round 67 return to the original month before its preview receipt still rereads statistics': () => checkInvalidatedPairingDuringPreview('before preview'),
  'round 67 an old preview receipt offscreen cannot make invalidated statistics fresh': () => checkInvalidatedPairingDuringPreview('after preview'),
  async 'round 67 late same-month retry taps leave recovered progress and cards alone'() {
    const test = scenario()
    const entries = [preview('november')]
    let fail = true
    test.responses.set('2026-11', method => {
      if (method === 'list' && fail) throw new Error('十一月预览失败')
      return entries
    })
    const list = await openRecap(test)
    const controls = recapRetryControls(list)
    const oldBanner = controls.banner()
    const oldPreviewButton = controls.part('preview')
    fail = false
    await tapMomentsControl(list, oldPreviewButton)
    selectMonth(list, 10)
    await tick()
    selectMonth(list, 11)
    await tick()
    assert.equal(controls.banner(), undefined)
    const readFrom = test.recapCalls.length
    const observed = []
    for (const control of [oldPreviewButton, oldBanner]) {
      const start = test.recapCalls.length
      tapMomentsControl(list, control)
      const frame = renderMoments(list.data)
      observed.push({ reads: test.recapCalls.slice(start).map(call => call[0]),
        progress: text(frame).includes('正在翻看这一月…'),
        cards: nodes(frame).filter(node => withClass(node, 'recap-photo-card')).map(node => node.attr['data-id']) })
      await tick()
    }
    console.log(`round 67 late retry controls: ${JSON.stringify(observed)}`)
    assert.deepEqual(observed, Array.from({ length: 2 }, () => ({ reads: [], progress: false, cards: ['november'] })))
    assert.deepEqual(test.recapCalls.slice(readFrom), [])
  },
  'round 66 rapid month switch keeps a pairing result after same-version statistics': () => checkRecapPairingAndStats(true),
  'round 66 rapid month switch keeps a pairing result before same-version statistics': () => checkRecapPairingAndStats(false),
  'round 66 rapid month switch discards a pairing result superseded by newer statistics': () => checkRecapPairingAndStats(true, true),
  async 'round 66 late retry failure stays with its month while a neighbor banner retries'() {
    const pending = { 10: Promise.withResolvers(), 11: Promise.withResolvers() }
    const attempts = { 10: 0, 11: 0 }
    const test = scenario()
    for (const month of [10, 11]) {
      test.responses.set(`2026-${month}`, async method => {
        const entries = [{ ...preview(`month-${month}`), momentDate: `2026-${month}-20` }]
        if (method !== 'stats') return entries
        if (++attempts[month] === 1) throw new Error(`${month} 月统计失败`)
        await pending[month].promise
        return entries
      })
    }
    const list = await openRecap(test)
    const controls = recapRetryControls(list)
    const retryNovember = controls.banner()
    assert.equal(retryNovember.attr['data-month-key'], '2026-11')
    const readFrom = test.recapCalls.length
    tapMomentsControl(list, retryNovember)
    selectMonth(list, 10)
    await tick()
    const retryOctober = controls.banner()
    assert.equal(retryOctober.attr['data-month-key'], '2026-10')
    tapMomentsControl(list, retryOctober)
    pending[11].reject(new Error('十一月迟到失败'))
    await tick()
    const observed = { month: list.data.recapMonth, loading: list.data.recapLoading, banner: Boolean(controls.banner()),
      reads: test.recapCalls.slice(readFrom).filter(call => call[2] === 10 || call[2] === 11) }
    console.log(`round 66 late banner: ${JSON.stringify(observed)}`)
    assert.deepEqual(observed, { month: 10, loading: true, banner: false,
      reads: [['stats', 2026, 11], ['list', 2026, 11], ['stats', 2026, 10], ['list', 2026, 10], ['stats', 2026, 10], ['list', 2026, 10]] })
    pending[10].resolve()
    await tick()
    assert.equal(controls.banner(), undefined)
    assert.equal(list.data.recapLoading, false)
    assert.equal(list.data.recapStats.total, 1)
  },
  'round 65 first-page history retry shows progress through recap': () => checkHistoryRetryProgress(false),
  'round 65 continuation retry shows progress through recap': () => checkHistoryRetryProgress(true),
  async 'round 65 yesterday’s failed receipt cannot interrupt recovery when today’s timeline read fails'() {
    const yesterday = Promise.withResolvers()
    const today = Promise.withResolvers()
    const first = { ...preview('yesterday'), momentDate: '2025-11-20' }
    const date = '2026-11-20'
    const cursor = { momentDate: first.momentDate, id: first.id, createdAt: 1 }
    const requests = []
    const tomorrow = { date: '2026-11-21', timelineVersion: 4,
      items: [{ ...first, id: 'today', momentDate: '2025-11-21' }], nextCursor: null }
    let failFeed = false
    const test = scenario({ readFeed: async () => {
      if (failFeed) throw new Error('时间线暂时不可用')
      return []
    }, onThisDay: async (...args) => {
      requests.push(args)
      if (requests.length === 1) return { date, timelineVersion: 3, items: [first], nextCursor: cursor }
      if (args[1]) return yesterday.promise
      return requests.length === 3 ? today.promise : tomorrow
    } })
    const list = test.openMoments()
    const history = historyControls(list)
    const banner = () => history.control('onRetryOnThisDay')
    await list.onShow()
    await tick()
    tapMomentsControl(list, history.control('onMoreOnThisDay'))
    list.onHide()
    test.advance(4 * 60 * 60 * 1000)
    test.markStale()
    failFeed = true
    await list.onShow()
    await tick()
    assert.match(text(renderMoments(list.data)), /加载失败点此重试/)
    const afterReturn = [history.ids(), [...requests], Boolean(banner())]
    yesterday.reject(new Error('昨天续页迟到失败'))
    await tick()
    assert.equal(banner(), undefined)
    today.resolve(tomorrow)
    await tick()
    assert.deepEqual(afterReturn, [[], [[], [date, cursor, 3], []], false])
    assert.deepEqual(history.ids(), ['today'])
  },
  async 'round 65 expired recap pairing waits until foreground to refresh the month'() {
    const pairing = Promise.withResolvers()
    let reads = 0
    const test = scenario({ recapStatsResponse: async (year, month, requested, candidates) => {
      if (month !== 11 || !requested) return { sameDayStatus: 'complete', sameDay: [] }
      if (typeof candidates === 'object') return pairing.promise
      return ++reads === 1 ? { sameDayStatus: 'incomplete',
        recapCandidates: { month: '2026-11', version: 3, pairs: [] } } :
        { sameDayStatus: 'complete', sameDay: [] }
    } })
    const list = await openRecap(test)
    const frame = () => renderMoments(list.data)
    const retry = nodes(frame()).find(node => node.attr?.bindtap === 'onRetryRecapSameDay')
    const retrying = tapMomentsControl(list, retry)
    assert.match(text(frame()), /正在更新同日回忆/)
    list.onHide()
    test.advance(15000)
    pairing.reject(new Error('后台同日回忆读取失败'))
    await retrying
    const calls = () => test.recapCalls.filter(call => call[2] === 11).map(call => call[0])
    const backgroundCalls = calls()
    await list.onShow()
    await tick()
    assert.deepEqual(backgroundCalls, ['stats', 'list', 'pair'])
    assert.deepEqual(calls(), ['stats', 'list', 'pair', 'stats', 'list'])
    assert.doesNotMatch(text(frame()), /正在更新同日回忆|同日回忆暂时无法更新/)
  },
  'round 64 stale more tap before and during first-page retry': () => checkInterruptedHistory('stale-more'),
  'round 64 first-page retry interrupted by the photos filter': () => checkInterruptedHistory('photos'),
  'round 64 first-page retry interrupted by a tag filter': () => checkInterruptedHistory('tag'),
  'round 64 first-page retry completes in recap before returning to the timeline': () => checkInterruptedHistory('recap'),
  'round 64 continuation completes while the page is hidden': () => checkInterruptedHistory('hide'),
  'round 63 previous-day deletion receipt while the new day loads': () => checkHistoryDeletionAcrossMidnight('late-receipt'),
  'round 63 expired cards after a failed deletion repair': () => checkHistoryDeletionAcrossMidnight('failed-repair'),
  'round 63 surviving card opens during a failed deletion repair': () => checkHistoryDeletionAcrossMidnight('same-day-retry'),
  'round 63 retry a failed history continuation on return': () => checkHistoryContinuationRetry(true),
  'round 63 retry a failed history continuation from the banner': () => checkHistoryContinuationRetry(false),
  async 'round 63 retry a failed first-page refresh with an older cursor still visible'() {
    const date = '2026-11-20'
    const first = { ...preview('old-first'), momentDate: '2025-11-20' }
    const replacement = { ...first, id: 'new-first' }
    const cursor = { momentDate: first.momentDate, id: first.id, createdAt: 1 }
    const requests = []
    const test = scenario({ onThisDay: async (...args) => {
      requests.push(args)
      if (requests.length === 1) return { date, timelineVersion: 3, items: [first], nextCursor: cursor }
      if (requests.length === 2) throw new Error('首屏刷新失败')
      if (args[1]) return { date, timelineVersion: 4, changed: true, items: [], nextCursor: null }
      return { date, timelineVersion: 4, items: [replacement], nextCursor: null }
    } })
    const list = test.openMoments()
    const history = historyControls(list)
    await list.onShow()
    await tick()
    assert.ok(history.control('onMoreOnThisDay'))
    await list.onPullDownRefresh()
    await tick()
    assert.deepEqual([history.ids(), requests, Boolean(history.control('onRetryOnThisDay'))],
      [['old-first'], [[], []], true])
    tapMomentsControl(list, history.control('onRetryOnThisDay'))
    await tick()
    assert.deepEqual([history.ids(), requests, Boolean(history.control('onRetryOnThisDay'))],
      [['new-first'], [[], [], []], false], 'retry the failed first page without using its predecessor’s cursor')
  },
  'round 62 history continuation after a neighbor deletion': () => checkLateDeletionAfterNeighbor('history'),
  'round 62 current photo filter after a history neighbor deletion': () => checkLateDeletionAfterNeighbor('photos'),
  'round 62 historical recap before its first preview returns': () => checkLateDeletionAfterNeighbor('recap'),
  'round 62 theme collections after a neighbor deletion': () => checkLateDeletionAfterNeighbor('theme'),
  'recap preview deletion receipt before return': () => checkRecapDeletion('preview', 'before return'),
  'recap same day deletion receipt before return': () => checkRecapDeletion('same day', 'before return'),
  'recap preview deletion after return and month switch with an old preview read': () => checkRecapDeletion('preview', 'after return'),
  'recap same day deletion after return with an old pairing read': () => checkRecapDeletion('same day', 'after return'),
  'recap month timeline deletion after return': () => checkRecapDeletion('timeline', 'after return'),
  async '第322轮 那年今日纯语音和混合媒体卡片兼容旧云分页与数组'() {
    const date = '2026-11-20'
    const voice = 'cloud://fixture/history-voice.mp3'
    const base = { momentDate: '2024-11-20', content: '', authorRole: 'A', coverUrl: '' }
    for (const legacy of [false, true]) {
      const rows = [
        { ...base, id: 'pure', ...(legacy ? { voices: [null, { fileID: voice }] } : { hasVoice: true }) },
        { ...base, id: 'mixed', content: '第一句摘录\n第二句正文', coverUrl: 'https://fixture.test/video.jpg',
          ...(legacy ? { videos: ['cloud://fixture/video.mp4'], videoCover: 'https://fixture.test/video.jpg', voices: [{ fileID: voice }] }
            : { hasVideo: true, hasVideoCover: true, hasVoice: true }) },
        { ...base, id: 'unknown', ...(legacy ? { voices: [null, {}, { fileID: 1 }, { fileID: '  ' }] } : {}) },
      ]
      const reads = []
      const fixture = scenario({ onThisDay: async (...args) => {
        reads.push(args)
        return legacy ? rows : { date, items: rows, timelineVersion: 3, nextCursor: null }
      } })
      const list = fixture.openMoments()
      try {
        await list.onShow()
        await tick()
        const cards = nodes(renderMoments(list.data)).filter(node => node.attr?.['data-detail-scope'] === 'onThisDay')
        assert.deepEqual(cards.map(card => card.attr['data-id']), ['pure', 'mixed', 'unknown'])
        assert.match(text(cards[0]), /语音记录/)
        assert.match(text(cards[1]), /2024 年ON THIS DAY.*视频.*第一句摘录.*含语音/)
        assert.doesNotMatch(text(cards[1]), /第二句正文/)
        assert.equal(nodes(cards[1]).find(node => withClass(node, 'otd-ticket__img')).attr.src, 'https://fixture.test/video.jpg')
        assert.doesNotMatch(text(cards[2]), /语音/)
        assert.equal(Object.hasOwn(list.data.onThisDay[2], 'hasVoice'), false)
        assert.doesNotMatch(JSON.stringify(list.data.onThisDay), /history-voice[.]mp3/)
        tapMomentsControl(list, cards[0])
        assert.match(fixture.navigations[0].url, /id=pure&fromOnThisDay=1$/)
        assert.deepEqual(reads, [[]])
        assert.deepEqual(fixture.detailReads, [])
      } finally {
        list.onUnload()
      }
    }
  },
  async '第439轮 那年今日按作者区分同年同文，打开原文失败可重试并返回'() {
    const date = '2026-11-20'
    const momentDate = '2024-11-20'
    const entries = [['first', 'A'], ['second', 'B'], ['older', undefined]].map(([id, authorRole]) => ({
      id, authorRole, momentDate, content: '周末一起散步', coverUrl: '',
      hasPhoto: false, hasLive: false, hasVideo: false, hasVideoCover: false,
    }))
    for (const [legacy, role, partnerId] of [[false, 'A', 'second'], [true, 'B', 'first']]) {
      const originals = entries.map(entry => ({ ...entry, kind: 'post', images: [],
        createdAt: Date.parse(`${momentDate}T10:00:00+08:00`) }))
      const requests = []
      const fixture = scenario({ recordsBySpace: { space: originals }, followBackLifecycle: true,
        onThisDay: async (...args) => {
          requests.push(args)
          return legacy ? originals : { date, items: entries, timelineVersion: 3, nextCursor: null }
        } })
      fixture.switchSpace('space', role)
      const list = fixture.openMoments()
      try {
        await list.onShow()
        await tick()
        const cards = () => nodes(renderMoments(list.data)).filter(node => node.attr?.['data-detail-scope'] === 'onThisDay')
        const authorOf = card => text(nodes(card).find(node => withClass(node, 'otd-ticket__author')) ?? '')
        const authors = () => cards().map(authorOf)
        const expected = role === 'A' ? ['我', 'TA', ''] : ['TA', '我', '']
        assert.deepEqual(authors(), expected, 'all same-year cards can be identified before opening')
        assert.deepEqual(fixture.detailReads, [])
        const partnerCard = () => cards().find(card => authorOf(card) === 'TA')
        tapMomentsControl(list, partnerCard())
        fixture.navigations[0].fail({ errMsg: 'navigateTo:fail synthetic stack limit' })
        assert.equal(fixture.toasts.length, 1)
        tapMomentsControl(list, partnerCard())
        assert.equal(fixture.navigations.length, 2)
        assert.equal(fixture.destinations[0], fixture.destinations[1])
        const eventChannel = new EventEmitter()
        const detailOpening = fixture.openDetail(fixture.destinations[1], eventChannel)
        fixture.navigations[1].success({ eventChannel })
        const detail = await detailOpening
        assert.equal(detail.data.item?.id, partnerId, detail.data.loadError)
        assert.deepEqual(fixture.detailReads, [partnerId])
        await fixture.nativeBack()
        await fixture.foreground
        assert.deepEqual(authors(), expected)
        assert.deepEqual(requests, [[]], 'author labels and return use the loaded page')
      } finally {
        list.onUnload()
      }
    }
  },
  async '#62 more history opens a same-year record through one detail navigation'() {
    const date = '2026-11-20'
    const entries = Array.from({ length: 10 }, (_, i) => ({
      id: `history-${i}`, momentDate: '2024-11-20', content: `原文 ${i}`, authorRole: 'A',
      coverUrl: '', hasPhoto: false, hasLive: false, hasVideo: false, hasVideoCover: false,
    }))
    const cursor = { momentDate: entries[7].momentDate, id: entries[7].id, createdAt: 7 }
    const requests = []
    const originals = entries.map(entry => ({
      id: entry.id, momentDate: entry.momentDate, content: `${entry.content}（完整内容）`, authorRole: 'A',
      kind: 'post', createdAt: Date.parse(`${entry.momentDate}T10:00:00+08:00`), images: [],
    }))
    const test = scenario({ recordsBySpace: { space: originals }, onThisDay: async (...args) => {
      requests.push(args)
      return { date, timelineVersion: 3, items: args[1] ? entries.slice(8) : entries.slice(0, 8),
        nextCursor: args[1] ? null : cursor }
    } })
    const list = test.openMoments()
    await list.onShow()
    await tick()
    const frame = () => [
      ...nodes(renderMoments(list.data)),
      ...(list.data.embeddedMapActivated && list.embeddedMap ? nodes(renderEmbeddedMap({ ...list.embeddedMap.data, ...list.embeddedMap.properties })) : []),
    ]
    const cards = () => frame().filter(node => node.attr?.['data-detail-scope'] === 'onThisDay')
    assert.equal(cards().length, 8)
    assert.match(text(cards()[0]), /2024 年/)
    const more = frame().find(node => node.attr?.bindtap === 'onMoreOnThisDay')
    assert.match(text(more), /查看更多历史回忆/)
    list[more.attr.bindtap]()
    list[more.attr.bindtap]()
    await tick()
    assert.equal(cards().length, 10)
    assert.deepEqual(requests, [[], [date, cursor, 3]])
    const ticket = cards().at(-1)
    const event = { currentTarget: { dataset: { id: ticket.attr['data-id'], detailScope: ticket.attr['data-detail-scope'] } } }
    list[ticket.attr.bindtap](event)
    list[ticket.attr.bindtap](event)
    assert.equal(test.navigations.length, 1)
    const eventChannel = new EventEmitter()
    const contexts = []
    eventChannel.on('onThisDayContext', value => contexts.push(value))
    const opening = test.openDetail(test.destinations[0], eventChannel)
    test.navigations[0].success({ eventChannel })
    const detail = await opening
    assert.equal(contexts.length, 1)
    assert.equal(contexts[0].date, date)
    assert.deepEqual(Array.from(contexts[0].ids), entries.map(entry => entry.id))
    assert.equal(detail.data.item?.id, originals.at(-1).id, detail.data.loadError)
    assert.equal(detail.data.item.content, originals.at(-1).content)
    assert.deepEqual([detail.data.navIndex, detail.data.navTotal, detail.data.prevId, detail.data.nextId],
      [10, 10, originals[8].id, ''])
    assert.deepEqual(test.detailReads, [originals.at(-1).id])
    await detail.onTapPrev()
    assert.equal(detail.data.item?.id, originals[8].id, detail.data.loadError)
    assert.deepEqual([detail.data.navIndex, detail.data.navTotal], [9, 10])
    assert.deepEqual(test.detailReads, [originals[9].id, originals[8].id])
    assert.deepEqual(test.neighborReads, [])
    assert.equal(test.navigations.length, 1)
  },
  async '#62 a late history page cannot cross accounts'() {
    const date = '2026-11-20'
    const old = { id: 'old', momentDate: '2025-11-20', content: '旧空间', coverUrl: '' }
    const current = { ...old, id: 'current', content: '当前空间' }
    const cursor = { momentDate: old.momentDate, id: old.id, createdAt: 1 }
    let release
    let switched = false
    const late = new Promise(resolve => { release = resolve })
    const test = scenario({ onThisDay: async (_, position) => {
      if (position) return late
      return { date, timelineVersion: 1, items: [switched ? current : old], nextCursor: switched ? null : cursor }
    } })
    const list = test.openMoments()
    await list.onShow()
    await tick()
    list.onMoreOnThisDay()
    assert.equal(list.data.onThisDayLoadingMore, true)
    test.switchSpace('space', 'A', 'different-account')
    switched = true
    await list.onShow()
    await tick()
    release({ date, timelineVersion: 1, items: [{ ...old, id: 'late' }], nextCursor: null })
    await tick()
    assert.deepEqual(Array.from(list.data.onThisDay, item => item.id), [current.id])
    assert.equal(list.data.onThisDayHasMore, false)
    assert.equal(list.data.onThisDayLoadingMore, false)
  },
  async '#62 legacy cloud cards require a real historical date and more history stays accessible'() {
    let reads = 0
    const history = Array.from({ length: 9 }, (_, i) => ({ ...preview(`legacy-${i}`), momentDate: '2025-11-20' }))
    const test = scenario({ onThisDay: async () => {
      reads++
      return [...history, preview('today'), { id: 'undated', createdAt: Date.parse('2025-11-20') },
        { ...history[0], id: 'other-day', momentDate: '2025-11-21' }, { ...history[0], id: 'system', kind: 'system' }]
    } })
    const list = test.openMoments()
    await list.onShow()
    await tick()
    assert.equal(list.data.onThisDay.length, 8)
    list.onMoreOnThisDay()
    await tick()
    assert.equal(reads, 1)
    assert.deepEqual(Array.from(list.data.onThisDay, item => [item.id, item.year]), history.map(item => [item.id, '2025']))
    assert.equal(list.data.onThisDayHasMore, false)
  },
  async '#64 a warm candidate is reused and version or expiry rejects its late pairs'() {
    const day = { date: '2026-10-20', a: { id: 'old-a', content: '旧 A' }, b: { id: 'old-b', content: '旧 B' } }
    for (const outcome of ['unchanged', 'changed', 'expired', 'expired-before-open']) {
      let finish, beganPair = false
      const pairingResponse = new Promise(resolve => { finish = resolve })
      const test = scenario({ recapStatsResponse: async (year, month, requested, pairing) => {
        if (month !== 10) return requested ? { sameDayStatus: 'complete', sameDay: [] } : {}
        if (typeof pairing === 'object') {
          beganPair = true
          assert.deepEqual(pairing, { month: '2026-10', version: 3, pairs: [[day.date, day.a.id, day.b.id]] })
          return pairingResponse
        }
        assert.equal(pairing, true)
        return requested ? { sameDayStatus: 'complete', sameDay: [] } : {
          recapCandidates: { month: '2026-10', version: 3, pairs: [[day.date, day.a.id, day.b.id]] },
        }
      } })
      const list = await openRecap(test)
      if (outcome === 'expired-before-open') test.advance(15000)
      selectMonth(list, 10)
      await tick()
      if (outcome === 'expired-before-open') {
        assert.equal(beganPair, false)
        assert.equal(list.data.recapStats.sameDay.length, 0)
        continue
      }
      assert.equal(beganPair, true)
      assert.deepEqual(test.recapCalls.filter(call => call[2] === 10).map(call => call[0]), ['stats', 'list', 'pair'])
      assert.equal(list.data.recapSameDayLoading, true)
      if (outcome === 'expired') test.advance(15000)
      finish(outcome === 'changed' ? { recapCandidatesChanged: true, sameDayStatus: 'incomplete' } :
        { sameDayStatus: 'complete', sameDay: [day] })
      await tick()
      assert.equal(list.data.recapSameDayLoading, false)
      assert.equal(list.data.recapStats.sameDay.length, outcome === 'unchanged' ? 1 : 0)
      if (outcome !== 'unchanged') assert.deepEqual(test.recapCalls.filter(call => call[2] === 10).map(call => call[0]),
        ['stats', 'list', 'pair', 'stats', 'list'])
    }
  },
  async 'timeline and month album share one compose navigation and can retry after failure'() {
    const attempts = []
    const test = scenario({ onNavigate: options => attempts.push(options) })
    test.responses.set('2026-11', () => [preview('november-memory')])
    const list = test.openMoments()
    await list.onShow()
    const [, tapCompose] = momentsWxml.match(/<empty-state\b[^>]*action-text="记一条"[^>]*bind:action="(\w+)"/)
    list[tapCompose]()
    list[tapCompose]()
    switchTo(list, 'recap')
    await tick()
    const [action] = recapActions(list)
    assert.equal(text(action), '补记本月')
    tapMomentsControl(list, action)
    assert.deepEqual(test.destinations, [route])

    attempts[0].fail({ errMsg: 'navigateTo:fail' })
    assert.deepEqual(test.toasts, ['未能打开发回忆页面，请重试'])
    tapMomentsControl(list, action)
    tapMomentsControl(list, action)
    list[tapCompose]()
    assert.deepEqual(test.destinations, [route, `${route}?recapMonth=2026-11`])
    attempts[0].fail({ errMsg: 'navigateTo:fail (late)' })
    assert.equal(test.toasts.length, 1)
    const form = await test.openCompose(test.destinations[1])
    assert.equal(form.data.momentDate, '2026-11-20')
    form.onHide()
    await list.onShow()
    list[tapCompose]()
    assert.deepEqual(test.destinations, [route, `${route}?recapMonth=2026-11`, route])
  },
  async 'month stats show both original cards outside the cover sample and ignore late months'() {
    const date = '2026-10-02'
    const a = { ...preview('oct-a', ''), momentDate: date, createdAt: Date.parse(`${date}T08:00:00+08:00`), images: [], content: '我的合成原文' }
    const b = { ...a, id: 'oct-b', authorRole: 'B', content: 'TA 的合成原文' }
    const covers = Array.from({ length: 6 }, (_, index) => ({
      ...preview(`cover-${index}`, ''), momentDate: '2026-10-20',
    }))
    const november = [{ ...a, id: 'nov-a', momentDate: '2026-11-10' }, { ...b, id: 'nov-b', momentDate: '2026-11-10' }]
    let finishOctober
    const october = new Promise(resolve => { finishOctober = resolve })
    const test = scenario({
      recordsBySpace: { space: [...november, ...covers, a, b] },
      recapStatsResponse: async (year, month, requested) => {
        if (!requested) return {}
        if (month === 11) return { year, month } // Older cloud, even when both covers share a date.
        return { year, month, sameDayStatus: 'complete', sameDay: month === 10 ? await october : [] }
      },
    })
    const list = await openRecap(test)
    const frame = () => [
      ...nodes(renderMoments(list.data)),
      ...(list.data.embeddedMapActivated && list.embeddedMap ? nodes(renderEmbeddedMap({ ...list.embeddedMap.data, ...list.embeddedMap.properties })) : []),
    ]
    const heading = () => frame().find(node => withClass(node, 'recap-diary-day__pair'))
    const cards = () => frame().filter(node => node.attr?.bindtap === 'onTapRecapSameDay')
    assert.equal(heading(), undefined)
    selectMonth(list, 10)
    await tick()
    assert.match(text(renderMoments(list.data)), /正在更新同日回忆/)
    assert.deepEqual(cards(), [])
    selectMonth(list, 9)
    finishOctober([{ date, a, b }])
    await tick()
    assert.equal(list.data.recapMonth, 9)
    assert.deepEqual(cards(), [], 'late October statistics must not appear in September')
    selectMonth(list, 10)
    await tick()
    assert.equal(text(heading()), '同一天，我们都写了')
    assert.deepEqual(Array.from(list.data.recapMemories, item => item.id), covers.map(item => item.id))
    assert.deepEqual(cards().map(card => card.attr['data-id']), [a.id, b.id])
    for (const { id, content } of [a, b]) {
      const card = cards().find(node => node.attr['data-id'] === id)
      assert.match(card.attr.ariaLabel, new RegExp(content))
      tapMomentsControl(list, card)
      const destination = test.destinations.at(-1)
      assert.deepEqual(JSON.parse(new URL(destination, 'https://local.test').searchParams.get('filters')), { year: 2026, month: 10 })
      const original = await test.openDetail(destination)
      assert.equal(original.data.item.id, id)
      assert.ok(text(renderDetail(original.data)).includes(content))
      assert.equal(test.pages.pop(), original)
      test.closeLastDetail()
      await list.onShow()
    }
  },
  async '第279轮 月回顾同日回忆在两端都先显示自己的原文'() {
    const date = '2026-11-10'
    const a = { ...preview('november-a'), momentDate: date, authorRole: 'A', content: '甲的合成原文' }
    const b = { ...a, id: 'november-b', authorRole: 'B', content: '乙的合成原文' }
    for (const role of ['A', 'B']) {
      const h = scenario({
        recordsBySpace: { space: [a, b] },
        recapStatsResponse: (_, month, requested) => month === 11 && requested
          ? { sameDayStatus: 'complete', sameDay: [{ date, a, b }] } : {},
      })
      h.switchSpace('space', role)
      const list = await openRecap(h)
      try {
        const cards = nodes(renderMoments(list.data)).filter(node => node.attr?.bindtap === 'onTapRecapSameDay')
        const [mine, theirs] = role === 'A' ? [a, b] : [b, a]
        const ids = cards.map(card => card.attr['data-id'])
        console.log(`第279轮 角色 ${role} 的原文位于第 ${ids.indexOf(mine.id) + 1} 张`)
        assert.deepEqual(ids, [mine.id, theirs.id])
        assert.ok(cards[0].attr.ariaLabel.startsWith('查看我的原文'))
        assert.ok(cards[1].attr.ariaLabel.startsWith('查看TA 的原文'))
        const reads = h.recapCalls.length
        tapMomentsControl(list, cards[0])
        const url = new URL(h.destinations.at(-1), 'https://local.test')
        assert.equal(url.searchParams.get('id'), mine.id)
        assert.deepEqual(JSON.parse(url.searchParams.get('filters')), { year: 2026, month: 11 })
        assert.equal(h.recapCalls.length, reads)
      } finally {
        list.onUnload()
      }
    }
  },
  async '第294轮 多组同日对照直接可见，详情日期定位只作用于所选月'() {
    const pairs = [10, 11, 12].map(day => {
      const date = `2026-11-${day}`
      const a = { ...preview(`a-${day}`), momentDate: date, authorRole: 'A' }
      const b = { ...preview(`b-${day}`), momentDate: date, authorRole: 'B' }
      return { date, a, b }
    })
    const h = scenario({
      recordsBySpace: { space: pairs.flatMap(({ a, b }) => [a, b]) },
      recapStatsResponse: (_, month, requested) => month === 11
        ? { recordedDays: pairs.map(({ date }) => ({ date, count: 2 })),
          ...(requested ? { sameDayStatus: 'complete', sameDay: pairs } : {}) } : {},
    })
    const list = await openRecap(h)
    const frame = () => [
      ...nodes(renderMoments(list.data)),
      ...(list.data.embeddedMapActivated && list.embeddedMap ? nodes(renderEmbeddedMap({ ...list.embeddedMap.data, ...list.embeddedMap.properties })) : []),
    ]
    const shortcut = () => frame().find(node => node.attr?.bindtap === 'onJumpToRecapSection' &&
      node.attr['data-section'] === 'recorded-days')
    try {
      const diary = frame().find(node => node.attr?.id === 'recap-month-preview')
      const groups = nodes(diary).filter(node => withClass(node, 'recap-same-day__group'))
      assert.deepEqual(groups.map(group => text(nodes(group).find(node => withClass(node, 'recap-photo-date')))),
        pairs.map(pair => pair.date).reverse())
      assert.deepEqual(groups.map(group => nodes(group).filter(node => node.attr?.bindtap === 'onTapRecapSameDay')
        .map(node => node.attr['data-id'])), [...pairs].reverse().map(({ a, b }) => [a.id, b.id]))
      assert.equal(frame().some(node => node.attr?.bindtap === 'onJumpToRecapPreview'), false)
      const button = shortcut()
      const reads = h.recapCalls.length
      const scrolls = h.restoredScroll.length
      tapMomentsControl(list, button)
      const index = frame().find(node => withClass(node, 'recap-details'))
      assert.equal(index.attr.scrollIntoView, 'recap-recorded-days')
      assert.ok(nodes(index).some(node => node.attr?.id === 'recap-recorded-days'))
      assert.equal(h.restoredScroll.length, scrolls)
      assert.equal(h.recapCalls.length, reads)
      selectMonth(list, 10)
      await tick()
      assert.equal(shortcut(), undefined)
      const selectedTarget = list.data.recapIndexTarget
      tapMomentsControl(list, button)
      assert.equal(list.data.recapIndexTarget, selectedTarget)
      assert.equal(h.restoredScroll.length, scrolls)
    } finally {
      list.onUnload()
    }
  },
  async 'round 75 a same-day failure survives a month switch and needs the current retry control'() {
    let attempts = 0
    const test = scenario({ recapStatsResponse: async (_, month, requested) => {
      if (month !== 11 || !requested) return { sameDayStatus: 'complete', sameDay: [] }
      if (++attempts < 3) return { sameDayStatus: 'incomplete' }
      return { sameDayStatus: 'complete', sameDay: [] }
    } })
    const list = await openRecap(test)
    const { pairing } = recapRetryControls(list)
    const previous = pairing()
    selectMonth(list, 10)
    await tick()
    assert.equal(pairing(), undefined)
    selectMonth(list, 11)
    await tick()
    assert.equal(attempts, 1)
    await tapMomentsControl(list, previous)
    assert.equal(attempts, 1, 'the control from before the month switch cannot retry the cached failure')
    const current = pairing()
    await tapMomentsControl(list, current)
    assert.equal(attempts, 2, 'the current control can retry the cached failure after switching back')
    assert.ok(pairing())
    await tapMomentsControl(list, current)
    assert.equal(attempts, 2, 'the previous button cannot retry the new failure for the same month')
    await tapMomentsControl(list, pairing())
    assert.equal(attempts, 3)
    assert.equal(list.data.recapStats.sameDayStatus, 'complete')
    assert.equal(pairing(), undefined)
  },
  async 'round 75 a same-day retry cannot act on another failed refresh for the same month'() {
    let attempts = 0
    const test = scenario({ recapStatsResponse: async (_, month, requested) => {
      if (month !== 11 || !requested) return { sameDayStatus: 'complete', sameDay: [] }
      if (++attempts < 3) return { sameDayStatus: 'incomplete' }
      return { sameDayStatus: 'complete', sameDay: [] }
    } })
    const list = await openRecap(test)
    const { pairing } = recapRetryControls(list)
    const previous = pairing()
    await list.onPullDownRefresh()
    assert.equal(attempts, 2)
    assert.ok(pairing())
    await tapMomentsControl(list, previous)
    assert.equal(attempts, 2, 'the previous button cannot retry a failed pull-to-refresh')
    await tapMomentsControl(list, pairing())
    assert.equal(attempts, 3)
    assert.equal(list.data.recapStats.sameDayStatus, 'complete')
    assert.equal(pairing(), undefined)
  },
  async 'same-day failures preserve confirmed cards and retry independently until a complete empty result'() {
    const day = { date: '2026-11-20', a: { id: 'same-a', content: '合成 A' }, b: { id: 'same-b', content: '合成 B' } }
    let state = { sameDayStatus: 'complete', sameDay: [day] }
    let attempts = 0
    const test = scenario({ recapStatsResponse: async (year, month, requested) => {
      if (!requested || month !== 11) return {}
      attempts++
      return state
    } })
    test.responses.set('2026-11', () => [preview('media', 'https://media.test/cover.jpg')])
    const list = await openRecap(test)
    const frame = () => renderMoments(list.data)
    const retry = () => nodes(frame()).find(node => node.attr?.bindtap === 'onRetryRecapSameDay')
    const cards = () => nodes(frame()).filter(node => node.attr?.bindtap === 'onTapRecapSameDay')
    assert.equal(cards().length, 2)
    assert.equal(retry(), undefined)
    state = { sameDayStatus: 'incomplete', sameDay: [] }
    await list.onPullDownRefresh()
    assert.equal(attempts, 2)
    assert.equal(list.data.recapStats.total, 1)
    assert.equal(list.data.recapMemories[0].id, 'media')
    assert.equal(list.data.secondaryError, '')
    assert.equal(cards().length, 2)
    assert.match(text(frame()), /同日回忆暂时无法更新/)
    assert.match(text(frame()), /以下为上次结果/)
    assert.equal(text(retry()).trim(), '重试同日回忆')

    switchTo(list, 'timeline')
    switchTo(list, 'recap')
    await tick()
    test.advance(15000)
    await list.onShow()
    assert.equal(attempts, 2, 'fresh and expired recap cache must not automatically retry pairing')
    assert.equal(cards().length, 2)

    let rejectRetry
    state = new Promise((_, reject) => { rejectRetry = reject })
    const beforeRetry = test.recapCalls.length
    const button = retry()
    const retrying = tapMomentsControl(list, button)
    tapMomentsControl(list, button)
    await tick()
    assert.equal(attempts, 3)
    assert.equal(list.data.recapLoading, false)
    assert.equal(retry().attr.disabled, true)
    assert.match(text(frame()), /正在更新同日回忆/)
    assert.equal(cards().length, 2)
    rejectRetry(new Error('synthetic retry failure'))
    await retrying
    assert.equal(retry().attr.disabled, false)
    assert.equal(cards().length, 2)
    assert.deepEqual(test.recapCalls.slice(beforeRetry), [['stats', 2026, 11]])

    state = { sameDayStatus: 'complete', sameDay: [] }
    await tapMomentsControl(list, retry())
    assert.equal(list.data.recapStats.sameDayStatus, 'complete')
    assert.equal(cards().length, 0)
    assert.equal(retry(), undefined)
    assert.doesNotMatch(text(frame()), /以下为上次结果|同日回忆暂时无法更新/)
    assert.equal(list.data.recapMemories[0].id, 'media')
    state = { sameDayStatus: 'incomplete' }
    await list.onPullDownRefresh()
    assert.match(text(frame()), /上次未找到同日回忆/)
    assert.equal(cards().length, 0)
  },
  async 'cold and older-cloud same-day states remain distinct and leave monthly media usable'() {
    for (const [response, status] of [
      [{ sameDayStatus: 'incomplete' }, 'incomplete'],
      [{ sameDayStatus: 'complete', sameDay: [] }, 'complete'],
      [{}, 'unavailable'],
      [{ sameDay: [] }, 'unavailable'],
    ]) {
      const test = scenario({ recapStatsResponse: async (year, month, requested) => requested ? response : {} })
      test.responses.set('2026-11', () => [preview('media', '')])
      const list = await openRecap(test)
      const frame = renderMoments(list.data)
      assert.equal(list.data.recapStats.sameDayStatus, status)
      assert.equal(list.data.recapStats.total, 1)
      assert.equal(list.data.recapMemories[0].id, 'media')
      assert.equal(nodes(frame).some(node => node.attr?.bindtap === 'onRetryRecapSameDay'), status === 'incomplete')
      assert.doesNotMatch(text(frame), /以下为上次结果/)
    }
  },
  async 'late same-day retry stays in its month and cannot write after an account switch'() {
    const day = { date: '2026-11-20', a: { id: 'old-a', content: '旧账号合成 A' }, b: { id: 'old-b', content: '旧账号合成 B' } }
    let state = { sameDayStatus: 'incomplete' }
    const test = scenario({ recapStatsResponse: async (year, month, requested) => {
      if (!requested) return {}
      return month === 11 ? state : { sameDayStatus: 'complete', sameDay: [] }
    } })
    const list = await openRecap(test)
    let release
    state = new Promise(resolve => { release = resolve })
    const retry = nodes(renderMoments(list.data)).find(node => node.attr?.bindtap === 'onRetryRecapSameDay')
    const retrying = tapMomentsControl(list, retry)
    selectMonth(list, 10)
    await tick()
    assert.equal(list.data.recapMonth, 10)
    assert.equal(list.data.recapSameDayLoading, false)
    selectMonth(list, 11)
    await tick()
    assert.equal(list.data.recapSameDayLoading, true)
    state = { sameDayStatus: 'complete', sameDay: [] }
    test.switchSpace('space', 'A', 'different-account')
    await list.onShow()
    release({ sameDayStatus: 'complete', sameDay: [day] })
    await retrying
    assert.equal(list.data.recapSameDayLoading, false)
    assert.equal(list.data.recapStats.sameDayStatus, 'complete')
    assert.equal(list.data.recapStats.sameDay.length, 0)
    assert.equal(list.recapCache['2026-11'].recapStats.sameDay.length, 0)
  },
  async 'an earlier memory stays accessible after moving the start date forward'() {
    const test = scenario({ startDate: '2026-06-15', oldestRecapYear: async () => 2022 })
    test.responses.set('2022-11', () => [{ ...preview('older', ''), momentDate: '2022-11-20' }])
    const list = await openRecap(test)
    assert.deepEqual(Array.from(list.data.recapYears), [2026, 2025, 2024, 2023, 2022])
    selectYear(list, list.data.recapYears.indexOf(2022))
    await tick()
    assert.equal(list.data.recapStats.total, 1)
    assert.equal(list.data.recapMemories[0].id, 'older')
    assert.equal(recapActions(list).length, 0)
    assert.ok(nodes(renderMoments(list.data)).some(node => node.attr?.bindtap === 'onOpenRecap'))
    list.onTapRecapCompose({ currentTarget: { dataset: {
      monthKey: '2022-11', recapRevision: list.data.recapControlRevision,
    } } })
    assert.deepEqual(test.destinations, [])
    assert.deepEqual(test.toasts, ['该月没有可补记的日期，请选择其他月份'])
    await list.onShow()
    assert.equal(list.data.recapYears[list.data.recapYearIndex], 2022)
  },
  async '#257 profile date confirmation explains why a historical month lost compose and where to resume a draft'() {
    const original = { ...preview('june-original', ''), content: '六月的合成回忆', momentDate: '2024-06-12',
      tag: 'daily', images: [], createdAt: Date.parse('2024-06-12T12:00:00Z') }
    const draft = { requestId: 'june-draft', content: '六月未发的合成草稿', momentDate: '2024-06-01', tagSelected: 'travel',
      location: '', locationFull: null, images: [], livePhotos: [], video: '', videoCover: '', voice: null }
    const test = scenario({ startDate: '2020-01-01', drafts: { '': draft }, recordsBySpace: { space: [original] } })
    const list = await openRecap(test)
    selectYear(list, list.data.recapYears.indexOf(2024))
    selectMonth(list, 6)
    await tick()
    const frame = () => [
      ...nodes(renderMoments(list.data)),
      ...(list.data.embeddedMapActivated && list.embeddedMap ? nodes(renderEmbeddedMap({ ...list.embeddedMap.data, ...list.embeddedMap.properties })) : []),
    ]
    const notice = () => frame().filter(node => withClass(node, 'recap-compose-note'))
    const beforeActions = recapActions(list).map(text)
    const beforeNotes = notice()
    assert.deepEqual(beforeActions, ['补记本月'])
    assert.deepEqual(beforeNotes, [])

    const settings = await test.openProfile()
    const datePicker = datePickers(renderProfile(settings.data)).find(picker => withClass(picker, 'hero__since-picker'))
    assert.ok(datePicker, '资料卡应提供开始日期选择器')
    assert.equal(datePicker.attr.value, '2020-01-01')
    assert.equal(datePicker.attr.disabled, false)
    settings[datePicker.attr.bindchange]({ detail: { value: '2025-08-20' } })
    assert.deepEqual(test.startDateWrites, [])
    assert.equal(test.modals.length, 1)
    assert.equal(test.modals[0].title, '修改开始日期？')
    await test.modals[0].success({ confirm: true })
    assert.deepEqual(test.startDateWrites, ['2025-08-20'])
    assert.equal(datePickers(renderProfile(settings.data))[0].attr.value, '2025-08-20')

    settings.onHide()
    test.pages.pop()
    await list.onShow()
    assert.equal(list.data.recapYear, 2024)
    assert.equal(list.data.recapMonth, 6)
    assert.deepEqual(recapActions(list), [])
    assert.deepEqual(test.draftReads, [])
    assert.deepEqual(test.draftClears, [])
    assert.deepEqual(test.destinations, [])
    const afterNotes = notice()
    const [card] = frame().filter(node => withClass(node, 'recap-photo-card'))
    assert.ok(text(card).includes(original.content))
    tapMomentsControl(list, card)
    const detail = await test.openDetail(test.destinations.at(-1))
    assert.equal(detail.data.item.id, original.id)
    assert.ok(text(renderDetail(detail.data)).includes(original.content))

    const landing = await test.openHome()
    const entry = nodes(renderHome(landing.data)).find(node => withClass(node, 'memory-prompt'))
    // The home suite owns the draft-specific label; here the original entry must still resume this draft.
    tapMomentsControl(landing, entry)
    assert.equal(test.destinations.at(-1), `${route}?draftRequest=${encodeURIComponent(draft.requestId)}`)
    const beforeCompose = test.draftReads.length
    const form = await test.openCompose(test.destinations.at(-1))
    assert.equal(form.data.content, draft.content)
    assert.equal(form.data.momentDate, draft.momentDate)
    assert.equal(form.requestId, draft.requestId)
    assert.deepEqual(test.draftReads.slice(beforeCompose), [''])
    assert.deepEqual(test.saves, [])
    const composeTree = renderCompose(form.data)
    assert.match(text(composeTree), /回忆日期早于「在一起」开始日，请重新选择/)
    assert.equal(datePickers(composeTree)[0].attr.start, '2025-08-20')
    const save = nodes(composeTree).find(node => withClass(node, 'btn-action') && text(node).trim() === '保存')
    assert.equal(save?.tag, 'wx-button')
    assert.equal(save.attr.disabled, true)
    await form[save.attr.bindtap]()
    assert.deepEqual(test.posts, [])
    assert.deepEqual(test.draftClears, [])
    assert.deepEqual(test.saves, [])

    console.log(`#257 June compose ${beforeActions.length}→${recapActions(list).length}, ` +
      `recovery notes ${beforeNotes.length}→${afterNotes.length}, illegal posts ${test.posts.length}`)
    assert.deepEqual(afterNotes.map(text), ['本月早于「在一起」开始日，无法补记。若有未发草稿，可从首页「记录」继续。'])
    assert.equal(afterNotes[0].attr.bindtap, undefined)
  },
  async 'a location without a label can be filtered by month and each filter can be cleared'() {
    const locationKey = '31.2,121.5'
    const test = scenario({ context: { label: '', locationKey } })
    test.responses.set('2026-11', () => [preview('legacy-place', '')])
    const list = test.openMoments()
    await list.onShow()
    const render = () => nodes(renderMoments(list.data))
    const contextFilter = () => render().find(node => withClass(node, 'context-filter') && /当前地点/.test(text(node)))
    const datePicker = () => render().find(node => node.tag === 'wx-picker' && node.attr?.fields === 'month')
    assert.match(text(contextFilter()), /当前地点/)
    assert.deepEqual(test.feedCalls.at(-1), { locationKey, tag: undefined, year: undefined, month: undefined })
    openTimelineFilters(list)
    const picker = datePicker()
    const before = test.feedCalls.length
    const readMonth = () => {
      openTimelineFilters(list)
      const value = datePicker().attr.value
      list.closeTimelineFilters()
      return value
    }
    await list[picker.attr.bindchange]({
      currentTarget: { dataset: { pickerRevision: picker.attr['data-picker-revision'], draftRevision: picker.attr['data-draft-revision'] } },
      detail: { value: '2026-11' },
    })
    assert.equal(test.feedCalls.length, before)
    await tapMomentsControl(list, render().find(node => node.attr?.bindtap === 'onApplyTimelineFilters'))
    assert.deepEqual(test.feedCalls.at(-1), { locationKey, tag: undefined, year: 2026, month: 11 })
    assert.equal(readMonth(), '2026-11')
    assert.ok(list.data.rows.some(row => row.key === 'legacy-place'))
    const clearLocation = nodes(contextFilter()).find(node => node.attr?.bindtap === 'onClearContext')
    list[clearLocation.attr.bindtap]()
    await tick()
    assert.equal(readMonth(), '2026-11')
    assert.equal(list.data.locationKey, '')
    assert.equal(list.data.dateMonth, 11)
    const clearMonth = render().find(node => node.attr?.bindtap === 'onClearPlaceMonth')
    list[clearMonth.attr.bindtap]({ currentTarget: { dataset: { pickerRevision: clearMonth.attr['data-picker-revision'] } } })
    await tick()
    assert.equal(readMonth(), '')
    assert.equal(list.data.hasActiveFilters, false)
    assert.equal(test.feedCalls.at(-1).locationKey, undefined)
  },
  async 'selecting a tag clears on-this-day and discards the outstanding unfiltered response'() {
    const unrelated = { ...preview('other-tag', ''), momentDate: '2025-11-20', tag: 'travel' }
    let reads = 0
    let resolveLate
    const late = new Promise(resolve => { resolveLate = resolve })
    const test = scenario({ onThisDay: async () => ++reads === 2 ? late : [unrelated] })
    const list = test.openMoments()
    await list.onShow()
    assert.equal(list.data.onThisDay[0].id, 'other-tag')
    const [, visible] = momentsWxml.match(/class="otd-strip"[^>]*wx:if="{{([^\n]+)}}"/)
    assert.ok(vm.runInNewContext(visible, list.data))
    await list.onPullDownRefresh()
    assert.equal(reads, 2)
    const [, pickTag] = momentsWxml.match(/data-key="{{item.key}}"[^>]*bindtap="(\w+)"/)
    list[pickTag]({ currentTarget: { dataset: { key: 'daily' } } })
    assert.equal(list.data.onThisDay.length, 0)
    assert.equal(vm.runInNewContext(visible, { ...list.data, onThisDay: [unrelated] }), false)
    resolveLate([unrelated])
    await tick()
    assert.equal(reads, 2)
    assert.equal(list.data.onThisDay.length, 0)
    assert.equal(test.feedCalls.at(-1).tag, 'daily')
    list[pickTag]({ currentTarget: { dataset: { key: '' } } })
    await tick()
    assert.equal(reads, 3)
    assert.equal(list.data.onThisDay[0].id, 'other-tag')
  },
  async '#116 publishing from the empty footprint refreshes the same tab on return'() {
    const test = scenario({ feedItems: [preview('a-memory-without-a-place')] })
    const list = test.openMoments()
    await list.onShow()
    assert.ok(list.data.rows.length > 0)
    switchTo(list, 'map')
    await tick()
    assert.equal(list.embeddedMap.data.mapEmpty, true)
    assert.equal(test.mapReads, 1)

    const [, tapCompose] = embeddedMapWxml.match(/<empty-state class="map-empty__illustration"[^>]*bind:action="(\w+)"/)
    const [, pickLocation] = composeWxml.match(/bindtap="(onPickLocation)"/)
    for (const withLocation of [false, true]) {
      list.embeddedMap[tapCompose]()
      const form = await test.openCompose(test.destinations.at(-1))
      if (withLocation) form[pickLocation]()
      form.onContentInput({ detail: { value: '记一条回忆' } })
      await form.onSubmit()
      assert.equal(form.data.saved, true)
      assert.equal(Boolean(test.posts.at(-1).location), withLocation)
      await form.onReturnAfterSave()
      assert.equal(test.destinations.at(-1), '/pages/moments/moments')
      await list.onShow()
      assert.equal(list.data.viewMode, 'map')
      assert.equal(list.embeddedMap.data.mapEmpty, !withLocation)
    }
    assert.equal(test.mapReads, 3)
    assert.equal(list.embeddedMap.data.places[0].name, '第一站')
  },
  async 'round 69 a partial signing fallback keeps a usable thumbnail alongside fresh previews'() {
    const test = scenario()
    const first = 'cloud://fixture/first.jpg'
    const second = 'cloud://fixture/second.jpg'
    const thumbnail = 'https://example.invalid/first-thumb?sign=cached'
    const oldSecond = 'https://example.invalid/second-thumb?sign=old'
    const freshSecond = 'https://example.invalid/second-thumb?sign=fresh'
    const entry = {
      ...preview('two-photos', thumbnail), images: [first, second],
      imagePreviews: [{ image: first, fileID: 'cloud://fixture/thumb-first.jpg' }, { image: second, fileID: 'cloud://fixture/thumb-second.jpg' }],
    }
    let reply = { ...entry, previewImages: [thumbnail, oldSecond], storedPreviewURLs: [thumbnail, oldSecond],
      previewOriginals: { [thumbnail]: first, [oldSecond]: second } }
    test.responses.set('2026-11', () => [reply])
    const list = await openRecap(test)
    const album = () => nodes(renderMoments(list.data)).find(node => withClass(node, 'recap-cover__image'))
    const photo = () => [recapCover(list).attr.src, album().attr.src, recapCover(list).attr.stored, recapCover(list).attr.original]
    assert.deepEqual(photo(), [thumbnail, thumbnail, true, first])
    reply = { ...entry, coverUrl: first, previewImages: [first, freshSecond], storedPreviewURLs: [freshSecond],
      previewOriginals: { [first]: first, [freshSecond]: second } }
    await list.onPullDownRefresh()
    const afterRefresh = photo()
    dispatchCoverError(list, recapCover(list))
    const afterError = photo()
    console.log(`round 69 partial signing: ${JSON.stringify({ afterRefresh, afterError })}`)
    assert.deepEqual(afterRefresh, [thumbnail, thumbnail, true, first])
    assert.deepEqual(afterError, [freshSecond, freshSecond, true, second])
    await list.onPullDownRefresh()
    assert.equal(recapCover(list).attr.src, first, 'a failed cached thumbnail leaves the original available on refresh')
  },
  async 'round 69 a delayed card error cannot clear an image after its URL returns'() {
    const test = scenario()
    const first = 'https://example.invalid/photo?sign=first'
    const second = 'https://example.invalid/photo?sign=second'
    const image = 'cloud://fixture/photo.jpg'
    let url = first
    test.responses.set('2026-11', () => [{ ...preview('photo', url), images: [image] }])
    const list = await openRecap(test)
    const outdated = recapCover(list)
    assert.equal(outdated.attr.src, first)
    url = second
    await list.onPullDownRefresh()
    assert.equal(recapCover(list).attr.src, second)
    url = first
    await list.onPullDownRefresh()
    const current = recapCover(list)
    assert.equal(current.attr.src, first)
    dispatchCoverError(list, outdated)
    const afterLateError = recapCover(list)?.attr.src ?? ''
    dispatchCoverError(list, current)
    const afterCurrentError = recapCover(list)?.attr.src ?? ''
    console.log(`round 69 returning URL: ${JSON.stringify({ afterLateError, afterCurrentError })}`)
    assert.equal(afterLateError, first)
    assert.equal(afterCurrentError, '')
  },
  async 'round 69 a delayed album error cannot clear a card after the album changes photos'() {
    const test = scenario()
    const first = { ...preview('first', 'https://example.invalid/first'), images: ['cloud://fixture/first.jpg'] }
    const next = { ...preview('next', 'https://example.invalid/next'), images: ['cloud://fixture/next.jpg'] }
    let entries = [first]
    test.responses.set('2026-11', () => entries)
    const list = await openRecap(test)
    const image = (className, id) => nodes(renderMoments(list.data)).find(node => withClass(node, className) &&
      (id ? node.attr['data-id'] === id : true))
    const outdatedAlbum = image('recap-cover__image')
    assert.equal(outdatedAlbum.attr.src, first.coverUrl)
    entries = [next, first]
    await list.onPullDownRefresh()
    assert.equal(image('recap-cover__image').attr.src, next.coverUrl)
    const currentCard = image('recap-photo-image', first.id)
    dispatchCoverError(list, outdatedAlbum)
    const afterLateError = [image('recap-cover__image')?.attr.src ?? '', image('recap-photo-image', first.id)?.attr.src ?? '']
    dispatchCoverError(list, currentCard)
    const afterCurrentError = [image('recap-cover__image')?.attr.src ?? '', image('recap-photo-image', first.id)?.attr.src ?? '']
    console.log(`round 69 album source change: ${JSON.stringify({ afterLateError, afterCurrentError })}`)
    assert.deepEqual(afterLateError, [next.coverUrl, first.coverUrl])
    assert.deepEqual(afterCurrentError, [next.coverUrl, ''])
  },
  async 'round 71 pulling to refresh retries the same stored preview after its original fails'() {
    const test = scenario()
    const original = 'cloud://fixture/recap-photo.jpg'
    const first = 'https://example.invalid/thumb?sign=first'
    const second = 'https://example.invalid/thumb?sign=second'
    const signedOriginal = 'https://example.invalid/original'
    let url = first
    test.responses.set('2026-11', () => [{ ...preview('photo', url), images: [original],
      previewImages: [url], storedPreviewURLs: [url], previewOriginals: { [url]: original } }])
    const list = await openRecap(test)
    const album = () => nodes(renderMoments(list.data)).find(node => withClass(node, 'recap-cover__image'))
    const coverSources = () => [recapCover(list)?.attr.src ?? '', album()?.attr.src ?? '']
    const fail = async cover => {
      const image = mountRecapThumbnail(list, cover, signedOriginal)
      assert.equal(image.image().attr.src, cover.attr.src)
      image.error()
      await tick()
      assert.equal(image.image().attr.src, signedOriginal)
      assert.deepEqual(coverSources(), [cover.attr.src, cover.attr.src])
      image.error()
      image.detach()
      assert.deepEqual(coverSources(), ['', ''])
    }
    await fail(recapCover(list))
    url = second
    await list.onPullDownRefresh()
    assert.deepEqual(coverSources(), [second, second], 'another stored URL for the same original can still render')
    await fail(album())
    const before = test.recapCalls.length
    await list.onPullDownRefresh()
    const refreshed = coverSources()
    console.log(`round 71 retry after original failure: ${JSON.stringify({ refreshed, calls: test.recapCalls.slice(before) })}`)
    assert.deepEqual(test.recapCalls.slice(before), [['stats', 2026, 11], ['list', 2026, 11]])
    assert.deepEqual(refreshed, [second, second])
    const recovered = mountRecapThumbnail(list, recapCover(list), signedOriginal)
    recovered.error()
    await tick()
    assert.equal(recovered.image().attr.src, signedOriginal)
    recovered.load()
    assert.deepEqual(coverSources(), [second, second])
    recovered.detach()
  },
  async 'round 71 an older original error cannot clear a refreshed same-URL month in cache'() {
    const test = scenario()
    const original = 'cloud://fixture/november.jpg'
    const url = 'https://example.invalid/november-thumb'
    const october = 'https://example.invalid/october-thumb'
    test.responses.set('2026-10', () => [{ ...preview('october', october), momentDate: '2026-10-20' }])
    test.responses.set('2026-11', () => [{ ...preview('november', url), images: [original],
      previewImages: [url], storedPreviewURLs: [url], previewOriginals: { [url]: original } }])
    const list = await openRecap(test)
    const album = () => nodes(renderMoments(list.data)).find(node => withClass(node, 'recap-cover__image') && node.attr['data-month'] === 11)
    const delayed = []
    const oldImages = [recapCover(list), album()].map(cover => mountRecapThumbnail(list, cover,
      'https://example.invalid/old-original', () => delayed.push(() => dispatchCoverError(list, cover))))
    for (const image of oldImages) image.error()
    await tick()
    for (const image of oldImages) {
      assert.equal(image.image().attr.src, 'https://example.invalid/old-original')
      image.error()
      image.detach()
    }
    assert.equal(delayed.length, 2)
    await list.onPullDownRefresh()
    assert.equal(recapCover(list).attr.src, url)
    assert.equal(album().attr.src, url)
    selectMonth(list, 10)
    await tick()
    const before = test.recapCalls.length
    for (const deliver of delayed) deliver()
    assert.equal(recapCover(list).attr.src, october)
    assert.equal(test.recapCalls.length, before)
    const neighborCover = album()?.attr.src ?? ''
    selectMonth(list, 11)
    const returnedCover = recapCover(list)?.attr.src ?? ''
    console.log(`round 71 late original errors: ${JSON.stringify({ neighborCover, returnedCover })}`)
    assert.deepEqual([neighborCover, returnedCover], [url, url])
    await tick()
    assert.equal(test.recapCalls.slice(before).filter(([, , month]) => month === 11).length, 0)
    const current = mountRecapThumbnail(list, album(), 'https://example.invalid/current-original')
    current.error()
    await tick()
    current.error()
    current.detach()
    assert.equal(recapCover(list), undefined)
    assert.equal(album(), undefined)
  },
  async 'round 72 pull restores the same legacy URL after a card image fails'() {
    const test = scenario()
    const url = 'https://example.invalid/legacy.jpg?sign=unchanged'
    const entry = { ...preview('legacy', url), images: ['cloud://fixture/legacy.jpg'], previewImages: [url] }
    test.responses.set('2026-11', () => [entry])
    const list = await openRecap(test)
    const album = () => nodes(renderMoments(list.data)).find(node => withClass(node, 'recap-cover__image'))
    const sources = () => [recapCover(list)?.attr.src ?? '', album()?.attr.src ?? '']
    const image = mountRecapThumbnail(list, recapCover(list))
    await tick()
    assert.equal(image.image().attr.src, url)
    image.error()
    image.detach()
    assert.deepEqual(sources(), ['', ''])
    const before = test.recapCalls.length
    await list.onPullDownRefresh()
    const refreshed = sources()
    console.log(`round 72 legacy card recovery: ${JSON.stringify({ refreshed, calls: test.recapCalls.slice(before) })}`)
    assert.deepEqual(test.recapCalls.slice(before), [['stats', 2026, 11], ['list', 2026, 11]])
    assert.deepEqual(refreshed, [url, url])
    const recovered = mountRecapThumbnail(list, album())
    await tick()
    assert.equal(recovered.image().attr.src, url)
    recovered.load()
    assert.deepEqual(sources(), [url, url])
    recovered.detach()
  },
  async 'round 72 refreshed legacy cover rejects delayed album errors and still handles current errors'() {
    const test = scenario()
    const url = 'https://example.invalid/legacy.jpg'
    const october = 'https://example.invalid/october.jpg'
    test.responses.set('2026-11', () => [{ ...preview('legacy', url), images: ['cloud://fixture/legacy.jpg'] }])
    test.responses.set('2026-10', () => [{ ...preview('october', october), momentDate: '2026-10-20' }])
    const list = await openRecap(test)
    const album = () => nodes(renderMoments(list.data)).find(node => withClass(node, 'recap-cover__image') && node.attr['data-month'] === 11)
    let deliverError
    const outdated = album()
    const image = mountRecapThumbnail(list, outdated, undefined, () => { deliverError = () => dispatchCoverError(list, outdated) })
    await tick()
    assert.equal(image.image().attr.src, url)
    image.error()
    image.detach()
    assert.ok(deliverError)
    await list.onPullDownRefresh()
    assert.equal(album().attr.src, url)
    selectMonth(list, 10)
    await tick()
    const before = test.recapCalls.length
    deliverError()
    assert.equal(recapCover(list).attr.src, october)
    const neighbor = album()?.attr.src ?? ''
    selectMonth(list, 11)
    const returned = recapCover(list)?.attr.src ?? ''
    console.log(`round 72 legacy album late error: ${JSON.stringify({ neighbor, returned })}`)
    assert.deepEqual([neighbor, returned], [url, url])
    await tick()
    assert.equal(test.recapCalls.slice(before).filter(([, , month]) => month === 11).length, 0)
    const current = mountRecapThumbnail(list, album())
    await tick()
    current.error()
    current.detach()
    assert.equal(recapCover(list), undefined)
    assert.equal(album(), undefined)
  },
  async 'round 72 pull retries failed images when joining a preview whose list already returned'() {
    const test = scenario()
    const url = 'https://example.invalid/legacy.jpg?sign=unchanged'
    const entry = { ...preview('legacy', url), images: ['cloud://fixture/legacy.jpg'] }
    const entries = [entry]
    test.responses.set('2026-11', () => entries)
    test.responses.set('2026-10', () => [{ ...preview('october'), momentDate: '2026-10-20' }])
    const list = await openRecap(test)
    const image = mountRecapThumbnail(list, recapCover(list))
    await tick()
    image.error()
    image.detach()
    assert.equal(recapCover(list), undefined)
    let releaseStats
    const stats = new Promise(resolve => { releaseStats = resolve })
    const before = test.recapCalls.length
    test.responses.set('2026-11', method => method === 'stats' ? stats : entries)
    selectMonth(list, 10)
    await tick()
    selectMonth(list, 11)
    await tick()
    assert.ok(list.data.recapLoading)
    assert.equal(recapCover(list), undefined)
    assert.deepEqual(test.recapCalls.slice(before).filter(([, , month]) => month === 11),
      [['stats', 2026, 11], ['list', 2026, 11]])
    const refresh = list.onPullDownRefresh()
    releaseStats(entries)
    await refresh
    const refreshed = recapCover(list)?.attr.src ?? ''
    const calls = test.recapCalls.slice(before).filter(([, , month]) => month === 11)
    console.log(`round 72 joined preview retry: ${JSON.stringify({ refreshed, calls })}`)
    assert.deepEqual(calls, [['stats', 2026, 11], ['list', 2026, 11]])
    assert.equal(refreshed, url)
    assert.equal(list.data.recapLoading, false)
  },
  ...Object.fromEntries(['legacy', 'preview failure', 'switch month', 'healthy stats', 'failed stats'].map(outcome => [
    `round 73 pull joins a partial recap read (${outcome})`, async () => {
      const test = scenario()
      const url = 'https://example.invalid/november-legacy.jpg'
      const october = 'https://example.invalid/october.jpg'
      const entries = [{ ...preview('november-legacy', url), images: ['cloud://fixture/legacy.jpg'] }]
      test.responses.set('2026-11', () => entries)
      test.responses.set('2026-10', () => [{ ...preview('october', october), momentDate: '2026-10-20' }])
      const list = await openRecap(test)
      const frame = () => [
      ...nodes(renderMoments(list.data)),
      ...(list.data.embeddedMapActivated && list.embeddedMap ? nodes(renderEmbeddedMap({ ...list.embeddedMap.data, ...list.embeddedMap.properties })) : []),
    ]
      const sources = () => [recapCover(list)?.attr.src ?? '', frame().find(node =>
        withClass(node, 'recap-cover__image') && node.attr['data-month'] === 11)?.attr.src ?? '']
      const retry = part => frame().find(node => node.attr?.['data-part'] === part)
      const previewFirst = outcome === 'healthy stats' || outcome === 'failed stats'
      const first = previewFirst ? 'preview' : 'stats'
      const statsFail = outcome !== 'healthy stats'
      const previewFails = outcome !== 'legacy'
      const image = mountRecapThumbnail(list, recapCover(list))
      await tick()
      image.error()
      image.detach()
      assert.deepEqual(sources(), ['', ''])
      test.responses.set('2026-11', method => {
        if (method === 'stats' ? statsFail : previewFails) throw new Error('首次合成读取失败')
        return entries
      })
      // Use the same bindings as a real pull and the rendered per-part retry button.
      await list.onPullDownRefresh()
      if (!previewFails) {
        const refreshed = mountRecapThumbnail(list, recapCover(list))
        await tick()
        refreshed.error()
        refreshed.detach()
      }
      assert.deepEqual(sources(), ['', ''])
      assert.equal(Boolean(retry('stats')), statsFail)
      assert.equal(Boolean(retry('preview')), previewFails)
      const stats = Promise.withResolvers(), page = Promise.withResolvers()
      test.responses.set('2026-11', async method => {
        await (method === 'stats' ? stats.promise : page.promise)
        if (method === 'list' && outcome === 'preview failure') throw new Error('本次合成预览失败')
        return entries
      })
      const start = test.recapCalls.length
      const stopStart = test.stoppedRefreshes
      const reads = () => test.recapCalls.slice(start).filter(([, year, month]) => year === 2026 && month === 11).map(([method]) => method)
      const retryButton = retry(first)
      assert.ok(retryButton)
      const partial = tapMomentsControl(list, retryButton)
      await tick()
      assert.deepEqual(reads(), [previewFirst ? 'list' : 'stats'])
      const pull = list.onPullDownRefresh()
      const pulls = [pull]
      if (outcome === 'legacy') pulls.push(list.onPullDownRefresh())
      await tick()
      const started = reads()
      if (outcome === 'switch month') {
        selectMonth(list, 10)
        await tick()
        assert.equal(recapCover(list)?.attr.src, october)
      }
      if (previewFirst) page.resolve()
      else stats.resolve()
      await tick()
      const afterFirst = { stops: test.stoppedRefreshes - stopStart, loading: list.data.recapLoading, sources: sources() }
      if (previewFirst) stats.resolve()
      else page.resolve()
      await Promise.all([partial, ...pulls])
      const whileAway = outcome === 'switch month' ? [list.data.recapMonth, ...sources()] : undefined
      if (whileAway) {
        selectMonth(list, 11)
        await tick()
      }
      const final = { reads: reads(), stops: test.stoppedRefreshes - stopStart, sources: sources(),
        failed: ['stats', 'preview'].filter(part => retry(part)), loading: list.data.recapLoading }
      console.log(`round 73 ${outcome}: ${JSON.stringify({ started, afterFirst, whileAway, final })}`)
      const expectedReads = previewFirst ? (statsFail ? ['list', 'stats'] : ['list']) : ['stats', 'list']
      const failed = outcome === 'preview failure'
      assert.deepEqual(started, expectedReads)
      assert.deepEqual(final, { reads: expectedReads, stops: 1, sources: failed ? ['', ''] : [url, url],
        failed: failed ? ['preview'] : [], loading: false })
      if (whileAway) {
        assert.deepEqual(afterFirst, { stops: 1, loading: false, sources: [october, ''] })
        assert.deepEqual(whileAway, [10, october, url])
      } else if (outcome === 'healthy stats') {
        assert.deepEqual(afterFirst, { stops: 1, loading: false, sources: [url, url] })
      } else {
        assert.deepEqual(afterFirst, { stops: 0, loading: true, sources: ['', ''] })
      }
      if (failed) assert.match(text(renderMoments(list.data)), /预览待更新.*当前显示该月缓存/)
    },
  ])),
  ...Object.fromEntries(['stats', 'preview', 'banner'].map(kind => [
    `round 74 queued ${kind} retry cannot use the next failure in the same month`, async () => {
      const test = scenario()
      const cached = [preview('november-cached', 'https://example.invalid/november.jpg')]
      const updated = [preview('november-updated', 'https://example.invalid/updated.jpg')]
      test.responses.set('2026-11', () => cached)
      test.responses.set('2026-10', () => [{ ...preview('october'), momentDate: '2026-10-20' }])
      const list = await openRecap(test)
      const frame = () => [
      ...nodes(renderMoments(list.data)),
      ...(list.data.embeddedMapActivated && list.embeddedMap ? nodes(renderEmbeddedMap({ ...list.embeddedMap.data, ...list.embeddedMap.properties })) : []),
    ]
      const control = (part = kind) => frame().find(node => part === 'banner' ?
        node.attr?.bindtap === 'onRetrySecondary' && withClass(node, 'err-banner') : node.attr?.['data-part'] === part)
      const ids = () => frame().filter(node => node.attr?.['data-detail-scope'] === 'recap').map(node => node.attr['data-id'])
      const failedRead = kind === 'preview' ? 'list' : 'stats'
      test.responses.set('2026-11', () => { throw new Error('合成读取失败') })
      await list.onPullDownRefresh()
      const oldControl = control()
      assert.ok(oldControl)

      const started = test.recapCalls.length
      const novemberReads = (from) => test.recapCalls.slice(from).filter(([, year, month]) => year === 2026 && month === 11)
        .map(([method]) => method)
      const partialGate = Promise.withResolvers()
      const other = kind === 'stats' ? 'preview' : 'stats'
      const firstRead = other === 'preview' ? 'list' : 'stats'
      test.responses.set('2026-11', async method => {
        await partialGate.promise
        if (method === failedRead || kind === 'banner') throw new Error('合成读取失败')
        return cached
      })
      const partial = tapMomentsControl(list, control(other))
      assert.deepEqual(novemberReads(started), [firstRead])
      const pulled = list.onPullDownRefresh()
      await tick()
      assert.deepEqual(novemberReads(started), [firstRead, firstRead === 'stats' ? 'list' : 'stats'])
      if (kind === 'stats') {
        selectMonth(list, 10)
        await tick()
        assert.deepEqual(ids(), ['october'])
        selectMonth(list, 11)
        await tick()
      } else if (kind === 'preview') {
        const card = frame().find(node => node.attr?.['data-detail-scope'] === 'recap')
        tapMomentsControl(list, card)
        assert.equal(new URL(test.destinations.at(-1), 'https://example.invalid').searchParams.get('id'), 'november-cached')
        list.onHide()
      }
      partialGate.resolve()
      await Promise.all([partial, pulled])
      if (kind === 'preview') await list.onShow()
      assert.equal(list.data.recapMonth, 11)
      assert.equal(list.data.recapLoading, false)
      assert.deepEqual(ids(), ['november-cached'])
      const current = control()
      assert.ok(current)
      assert.equal(oldControl.attr['data-month-key'], current.attr['data-month-key'])

      const retryGate = Promise.withResolvers()
      test.responses.set('2026-11', async () => {
        await retryGate.promise
        return kind === 'stats' ? cached : updated
      })
      const before = test.recapCalls.length
      const stale = tapMomentsControl(list, oldControl)
      await tick()
      const afterStale = { reads: novemberReads(before), loading: list.data.recapLoading, retryVisible: Boolean(control()) }
      const fresh = tapMomentsControl(list, current)
      await tick()
      retryGate.resolve()
      await Promise.all([stale, fresh])
      await tick()
      const final = { reads: novemberReads(before), ids: ids(), error: list.data.secondaryError }
      console.log(`round 74 ${kind}: ${JSON.stringify({ afterStale, final })}`)
      assert.deepEqual(afterStale, { reads: [], loading: false, retryVisible: true })
      assert.deepEqual(final, { reads: kind === 'banner' ? ['stats', 'list'] : [failedRead],
        ids: kind === 'stats' ? ['november-cached'] : ['november-updated'], error: '' })
    },
  ])),
  async '#47 failed cover stays out of the cache and of later replies with that URL'() {
    const test = scenario()
    const bad = 'https://example.invalid/old-signature'
    const fresh = 'https://example.invalid/new-signature'
    let photos = [{ ...preview('photo', bad), previewImages: [bad, bad] }]
    const october = 'https://example.invalid/october-signature'
    test.responses.set('2026-10', () => [{ ...preview('october', october), momentDate: '2026-10-20' }])
    test.responses.set('2026-11', () => photos)
    const list = await openRecap(test)
    const oldCover = recapCover(list)
    assert.equal(oldCover.attr.src, bad)
    selectMonth(list, 10)
    await tick()
    const callsBeforeError = test.recapCalls.length
    assert.equal(recapCover(list).attr.src, october)
    dispatchCoverError(list, oldCover)
    assert.equal(list.data.recapMonth, 10)
    assert.equal(recapCover(list).attr.src, october)
    assert.equal(list.data.secondaryError, '')
    assert.equal(test.recapCalls.length, callsBeforeError)
    selectMonth(list, 11)
    assert.equal(list.data.recapMemories[0].coverUrl, '')
    await tick()
    assert.equal(list.data.recapMemories[0].coverUrl, '')
    const card = nodes(renderMoments(list.data)).find(node => node.attr?.['data-detail-scope'] === 'recap')
    assert.equal(card.attr.ariaLabel, '查看原文，2026-11-20，我，photo')
    assert.equal(text(recapEntryDate(list, card)), '2026-11-20')
    assert.ok(nodes(card).some(node => withClass(node, 'recap-photo-placeholder')))
    photos = [preview('photo', fresh)]
    await list.onPullDownRefresh()
    dispatchCoverError(list, oldCover)
    assert.equal(list.data.recapMemories[0].coverUrl, fresh)
  },
  async '#48 opening a pending neighbor shares summary and media, then requests same-day once'() {
    const octoberOptions = []
    const test = scenario({ recapStatsResponse: async (year, month, requested) => {
      if (month === 10) octoberOptions.push(requested)
      return requested ? { sameDayStatus: 'complete', sameDay: [] } : {}
    } })
    const list = test.openMoments()
    await list.onShow()
    let release
    const pending = new Promise(resolve => { release = resolve })
    test.responses.set('2026-10', () => pending)
    switchTo(list, 'recap')
    await tick()
    const october = () => test.recapCalls.filter(([, year, month]) => year === 2026 && month === 10)
    const pair = [['stats', 2026, 10], ['list', 2026, 10]]
    assert.deepEqual(october(), pair)
    selectMonth(list, 10)
    const joinedRefresh = list.onPullDownRefresh()
    assert.deepEqual(october(), pair)
    release([preview('october')])
    await joinedRefresh
    assert.equal(list.data.recapMemories[0].id, 'october')
    assert.equal(list.data.recapLoading, false)
    await tick()
    const opened = [...pair, pair[0]]
    assert.deepEqual(october(), opened)
    assert.deepEqual(octoberOptions, [false, true])
    test.advance(14999)
    selectMonth(list, 10)
    assert.deepEqual(october(), opened)
    test.advance(1)
    selectMonth(list, 10)
    assert.deepEqual(october(), [...opened, ...pair])
    await tick()
    await list.onPullDownRefresh()
    assert.deepEqual(october(), [...opened, ...pair, ...pair])
    assert.deepEqual(octoberOptions, [false, true, true, true])
    assert.equal(test.stoppedRefreshes, 2)
  },
  async 'cold recap opens originals while stats wait and keeps them if stats fail'() {
    for (const statsFirst of [false, true]) {
      const test = scenario()
      const entries = [{ ...preview('early'), content: '先到的原文' }]
      let failStats, deliverList
      const stats = new Promise((_, reject) => { failStats = reject })
      const page = new Promise(resolve => { deliverList = resolve })
      test.responses.set('2026-11', method => method === 'stats' ? stats : page)
      const list = test.openMoments()
      await list.onShow()
      switchTo(list, 'recap')
      const render = () => renderMoments(list.data)
      const frame = () => text(render())
      if (statsFirst) {
        failStats(new Error('offline'))
        await tick()
        assert.match(frame(), /正在翻看这一页/)
      }
      deliverList(entries)
      await tick()
      if (!statsFirst) {
        assert.match(frame(), /正在更新统计，已显示当月回忆/)
        const card = nodes(render()).find(node => node.attr?.['data-detail-scope'] === 'recap')
        assert.match(text(card), /先到的原文/)
        tapMomentsControl(list, card)
        const detail = new URL(test.destinations.at(-1), 'https://example.invalid')
        assert.equal(detail.searchParams.get('id'), 'early')
        assert.deepEqual(JSON.parse(detail.searchParams.get('filters')), { year: 2026, month: 11 })
        failStats(new Error('offline'))
        await tick()
      }
      assert.match(frame(), /统计待更新.*已显示当月回忆/)
      assert.match(frame(), /先到的原文/)
      assert.doesNotMatch(frame(), /这个月还很安静|正在翻看这一页/)
      assert.match(frame(), /查看当月全部回忆/)
      const activeCover = nodes(render()).find(node => node.attr?.bindtap === 'onTapRecapCover' && !node.attr.disabled)
      assert.equal(activeCover.attr['data-key'], '2026-11')
      const wholeMonth = nodes(render()).find(node => node.attr?.bindtap === 'onOpenRecap')
      const entry = statsFirst ? activeCover : wholeMonth
      tapMomentsControl(list, entry)
      await tick()
      assert.deepEqual([list.data.viewMode, list.data.dateYear, list.data.dateMonth], ['timeline', 2026, 11])
      list.onReturnToRecapAlbum()
      await tick()
      assert.equal(list.data.recapStats, null)
      assert.equal(list.data.recapLoading, false)
      assert.ok(test.recapCalls.every(([, year, month]) => year === 2026 && month === 11))
      test.responses.set('2026-11', () => entries)
      const retry = nodes(render()).find(node => node.attr?.bindtap === 'onRetrySecondary')
      tapMomentsControl(list, retry)
      await tick()
      assert.equal(list.data.recapStats.total, 1)
      assert.doesNotMatch(frame(), /统计待更新/)
    }
  },
  async 'returning to a cold recap keeps its cards and scroll through a pending read and retry'() {
    for (const outcome of ['success', 'retry', 'mismatch', 'switch', 'space']) {
      const test = scenario()
      const entries = [preview('first'), preview('second')]
      let deliverStats, failStats, deliverRetry
      const stats = new Promise((resolve, reject) => { deliverStats = resolve; failStats = reject })
      const retryList = new Promise(resolve => { deliverRetry = resolve })
      test.responses.set('2026-11', method => method === 'stats' ? stats : entries)
      test.responses.set('2026-10', () => [preview('october')])
      const list = test.openMoments()
      await list.onShow()
      switchTo(list, 'recap')
      await tick()
      const cards = () => nodes(renderMoments(list.data)).filter(node => node.attr?.['data-detail-scope'] === 'recap')
      const ids = () => cards().map(node => node.attr['data-id'])
      const expected = ['first', 'second']
      assert.deepEqual(ids(), expected)
      list.onPageScroll({ scrollTop: 420 })
      const card = cards()[1]
      tapMomentsControl(list, card)
      const detail = new URL(test.destinations.at(-1), 'https://example.invalid')
      assert.equal(detail.searchParams.get('id'), 'second')
      assert.deepEqual(JSON.parse(detail.searchParams.get('filters')), { year: 2026, month: 11 })
      list.onHide()
      if (outcome === 'space') {
        test.switchSpace('another-space')
        test.responses.set('2026-11', method => method === 'stats' ? retryList : [preview('new-space')])
        const returning = list.onShow()
        await tick()
        assert.deepEqual(ids(), ['new-space'])
        deliverStats(entries)
        await tick()
        assert.deepEqual(ids(), ['new-space'], 'the previous space cannot republish its cards')
        assert.equal(list.data.recapStats, null)
        deliverRetry([preview('new-space')])
        await returning
        await tick()
        assert.deepEqual(ids(), ['new-space'])
        assert.deepEqual(test.restoredScroll, [])
        continue
      }
      const returning = list.onShow()
      await tick()
      await tick()
      assert.deepEqual(ids(), expected, 'return renders the existing cards while stats are pending')
      assert.deepEqual(test.restoredScroll, [420], 'restore position before the pending stats settle')
      const november = () => test.recapCalls.filter(([, , month]) => month === 11).map(([method]) => method)
      const joined = list.onPullDownRefresh()
      assert.deepEqual(ids(), expected, 'pulling during the joined read keeps the visible cards')
      assert.deepEqual(november(), ['stats', 'list'])
      if (outcome === 'success') {
        deliverStats(entries)
        await Promise.all([returning, joined])
        assert.deepEqual(ids(), expected)
        assert.equal(list.data.recapStats.total, 2)
      } else {
        failStats(new Error('offline'))
        await Promise.all([returning, joined])
        assert.deepEqual(ids(), expected)
        assert.match(list.data.secondaryError, /统计待更新/)
        test.responses.set('2026-11', method => method === 'stats' ? (outcome === 'mismatch' ? [] : entries) : retryList)
        const retry = list.onPullDownRefresh()
        assert.deepEqual(ids(), expected, 'a new retry keeps the existing cards before its list arrives')
        assert.deepEqual(november(), ['stats', 'list', 'stats', 'list'])
        if (outcome === 'switch') {
          selectMonth(list, 10)
          assert.deepEqual(ids(), [])
          await tick()
          assert.deepEqual(ids(), ['october'])
        }
        deliverRetry(entries)
        await retry
        if (outcome === 'mismatch') {
          assert.deepEqual(ids(), expected)
          assert.equal(list.data.recapStats.total, 0)
          assert.ok(nodes(renderMoments(list.data)).some(node => node.attr?.bindtap === 'onOpenRecap'))
          assert.match(list.data.secondaryError, /本月回忆有更新，请重试/)
          assert.doesNotMatch(text(renderMoments(list.data)), /这个月还很安静/)
        } else {
          assert.deepEqual(ids(), outcome === 'switch' ? ['october'] : expected)
          assert.equal(list.data.recapStats.total, outcome === 'switch' ? 1 : 2)
        }
      }
      assert.deepEqual(test.restoredScroll, [420])
    }
  },
  async '#28 monthly cards and swiper cover preserve the original mapping through a cached signed URL'() {
    const test = scenario()
    const derived = 'https://media.test/shared-derivative'
    const entries = ['a', 'b'].map(id => {
      const original = `cloud://fixture/original-${id}.jpg`
      return { ...preview(id, derived), images: [original], previewImages: [derived], storedPreviewURLs: [derived],
        imagePreviews: [{ image: original, fileID: 'cloud://fixture/derived.jpg' }], previewOriginals: { [derived]: original } }
    })
    test.responses.set('2026-11', () => entries)
    const list = await openRecap(test)
    const rendered = name => nodes(renderMoments(list.data)).filter(node => withClass(node, name))
    const originals = entries.map(entry => entry.images[0])
    assert.deepEqual(rendered('recap-photo-image').map(node => node.attr.original), originals)
    assert.equal(rendered('recap-cover__image')[0].attr.original, originals[0])

    test.responses.set('2026-11', () => entries.map(entry => ({ ...entry, coverUrl: '', previewImages: [], previewOriginals: undefined })))
    await list.onPullDownRefresh()
    assert.deepEqual(rendered('recap-photo-image').map(node => node.attr.original), originals)
    assert.equal(rendered('recap-cover__image')[0].attr.original, originals[0])
  },
  async '#29 statistics survive preview failures and each rendered retry reads only its own half'() {
    const test = scenario()
    const entry = preview('retained-original')
    let mode = 'preview-offline'
    test.responses.set('2026-11', method => {
      if ((method === 'list' && mode === 'preview-offline') || (method === 'stats' && mode === 'stats-offline')) {
        throw new Error('synthetic offline')
      }
      return [entry]
    })
    const list = await openRecap(test)
    const render = () => nodes(renderMoments(list.data))
    const retryPart = async part => {
      const button = render().find(node => node.attr?.['data-part'] === part)
      assert.equal(button.tag, 'wx-button')
      const from = test.recapCalls.length
      assert.equal(button.attr.catchtap, 'onRetryRecapPart')
      await tapMomentsControl(list, button)
      assert.deepEqual(test.recapCalls.slice(from).map(call => call[0]), [part === 'preview' ? 'list' : 'stats'])
    }
    assert.equal(list.data.recapStats.total, 1)
    assert.equal(list.data.recapMemories.length, 0)
    assert.equal(list.data.recapPreviewFailed, true)
    mode = 'online'
    await retryPart('preview')
    assert.deepEqual(Array.from(list.data.recapMemories, item => item.id), [entry.id])
    assert.equal(list.data.secondaryError, '')

    mode = 'stats-offline'
    await list.onPullDownRefresh()
    assert.equal(list.data.recapStatsFailed, true)
    assert.equal(list.data.recapPreviewFailed, false)
    assert.ok(render().some(node => node.attr?.bindtap === 'onOpenRecap'))
    mode = 'online'
    await retryPart('stats')
    assert.equal(list.data.recapStats.total, 1)
    assert.equal(list.data.secondaryError, '')

    test.responses.set('2026-11', method => {
      if (method === 'list') throw new Error('synthetic preview failure')
      return []
    })
    await list.onPullDownRefresh()
    assert.equal(list.data.recapStats.total, 0)
    assert.deepEqual(Array.from(list.data.recapMemories, item => item.id), [entry.id])
    const fullMonth = render().find(node => node.attr?.bindtap === 'onOpenRecap')
    list[fullMonth.attr.bindtap]()
    assert.deepEqual([list.data.viewMode, list.data.dateYear, list.data.dateMonth], ['timeline', 2026, 11])
  },
  async 'an empty monthly preview replaces the last cached memory when stats fail'() {
    const coverUrl = 'https://example.invalid/november-cover'
    const last = { ...preview('last-november', coverUrl), images: [coverUrl] }
    const october = { ...preview('october'), momentDate: '2026-10-20' }
    const records = [last, october]
    const test = scenario({ recordsBySpace: { space: records } })
    const list = await openRecap(test)
    const frame = () => [
      ...nodes(renderMoments(list.data)),
      ...(list.data.embeddedMapActivated && list.embeddedMap ? nodes(renderEmbeddedMap({ ...list.embeddedMap.data, ...list.embeddedMap.properties })) : []),
    ]
    const cards = () => frame().filter(node => withClass(node, 'recap-photo-card'))
    const cover = month => frame().find(node => node.attr?.['data-key'] === `2026-${month}` && withClass(node, 'recap-cover'))
    const counts = () => [
      cards().length,
      Number(text(nodes(cover(11)).find(node => withClass(node, 'recap-cover__number')))),
      nodes(cover(11)).filter(node => withClass(node, 'recap-cover__image')).length,
      frame().filter(node => withClass(node, 'recap-stats')).length,
    ]
    assert.deepEqual(counts(), [1, 1, 1, 1])
    last.momentDate = '2026-10-21'
    test.responses.set('2026-11', method => {
      if (method === 'stats') throw new Error('synthetic stats failure')
    })
    await list.onPullDownRefresh()
    const refreshedCounts = counts()
    const refreshedText = text(renderMoments(list.data))
    const openMonth = frame().find(node => node.attr?.bindtap === 'onOpenRecap')
    assert.match(text(openMonth), /查看当月全部回忆/)
    list[openMonth.attr.bindtap]()
    await tick()
    assert.equal(frame().filter(node => withClass(node, 'scene')).length, 0)
    assert.match(text(renderMoments(list.data)), /没有符合条件的回忆.*2026 年 11 月/)
    assert.deepEqual(refreshedCounts, [0, 0, 0, 0], 'recap cards, cover count, cover image and stats panel')
    assert.match(refreshedText, /统计待更新/)
    assert.doesNotMatch(refreshedText, /当前显示该月缓存|本月回忆有更新/)
    console.log(`明确空预览且统计失败：卡片、封面计数、封面图、统计面板 ${refreshedCounts.join(' / ')}`)

    const back = frame().find(node => node.attr?.bindtap === 'onReturnToRecapAlbum')
    list[back.attr.bindtap]()
    await tick()
    assert.deepEqual(counts(), [0, 0, 0, 0])
    selectMonth(list, 10)
    await list.onPullDownRefresh()
    assert.deepEqual(cards().map(node => node.attr['data-id']), [last.id, october.id])
    assert.equal(text(nodes(cover(10)).find(node => withClass(node, 'recap-cover__number'))), '2')
    selectMonth(list, 11)
    await tick()
    assert.deepEqual(counts(), [0, 0, 0, 0])
    const retry = frame().find(node => node.attr?.['data-part'] === 'stats')
    test.responses.delete('2026-11')
    await tapMomentsControl(list, retry)
    assert.deepEqual(counts(), [0, 0, 0, 0])
    assert.match(text(renderMoments(list.data)), /这个月还很安静/)
    assert.equal(frame().some(node => node.attr?.bindtap === 'onOpenRecap'), false)
  },
  async 'a disputed empty historical preview keeps six cached cards and the confirmed count in either response order'() {
    const entries = Array.from({ length: 9 }, (_, index) => {
      const url = `https://example.invalid/historical-${index}`
      return { ...preview(`historical-${index}`, url), images: [url], momentDate: '2025-11-20' }
    })
    for (const statsFirst of [true, false]) {
      const test = scenario({ recordsBySpace: { space: entries } })
      const list = await openRecap(test)
      selectYear(list, 1)
      await tick()
      const readFrame = () => {
        const tree = renderMoments(list.data)
        const frame = nodes(tree)
        const cover = frame.find(node => node.attr?.['data-key'] === '2025-11' && withClass(node, 'recap-cover'))
        const count = nodes(cover).find(node => withClass(node, 'recap-cover__number'))
        const cards = frame.filter(node => withClass(node, 'recap-photo-card')).map(node => node.attr['data-id'])
        assert.deepEqual(cards, entries.slice(0, 6).map(entry => entry.id))
        assert.ok(nodes(cover).some(node => withClass(node, 'recap-cover__image')))
        assert.doesNotMatch(text(cover), /本月没有回忆/)
        return { count: text(count), content: text(tree) }
      }
      assert.equal(readFrame().count, '9')
      let finishStats, finishList
      const stats = new Promise(resolve => { finishStats = () => resolve(entries.slice(0, 1)) })
      const previewRead = new Promise(resolve => { finishList = () => resolve([]) })
      test.responses.set('2025-11', method => method === 'stats' ? stats : previewRead)
      const refresh = list.onPullDownRefresh()
      const [first, second] = statsFirst ? [finishStats, finishList] : [finishList, finishStats]
      first()
      await tick()
      assert.equal(readFrame().count, '9')
      assert.equal(list.data.recapLoading, true)
      second()
      await refresh
      const { count, content } = readFrame()
      assert.equal(list.data.recapStats.total, 1)
      assert.equal(count, '9')
      assert.match(content, /本月回忆有更新，请重试.*当前显示该月缓存/)
      assert.doesNotMatch(content, /这个月还很安静/)
      console.log(`历史月${statsFirst ? '统计' : '预览'}先返回：6 张旧卡，统计 1，封面 9`)
    }
  },
  async 'same-count historical reads from different versions offer a compiled retry'() {
    const year = 2025, month = 11
    const entry = id => ({ ...preview(id, `https://example.invalid/${id}`),
      images: [`https://example.invalid/${id}`], momentDate: '2025-11-20' })
    const old = entry('month-before-edit'), updated = entry('month-after-edit')
    for (const statsFirst of [true, false]) {
      const stats = Promise.withResolvers(), firstPreview = Promise.withResolvers()
      let previewCalls = 0
      const test = scenario({ recordsBySpace: { space: [old] }, readMonthPage: async options => {
        if (options.year !== year || options.month !== month) return { items: [], total: 0, hasMore: false }
        if (++previewCalls === 1) await firstPreview.promise
        const current = previewCalls > 1
        return { items: [current ? updated : old], total: 1, hasMore: false,
          ...(options.cursor === null ? { timelineVersion: current ? 8 : 7, nextCursor: null } : {}) }
      }, recapStatsResponse: async (readYear, readMonth) => {
        if (readYear !== year || readMonth !== month) return
        await stats.promise
        return { recapCandidates: { month: '2025-11', version: 8, pairs: [] }, sameDay: [], sameDayStatus: 'complete' }
      } })
      const list = await openRecap(test)
      selectYear(list, list.data.recapYears.indexOf(year))
      await tick()
      const [first, second] = statsFirst ? [stats, firstPreview] : [firstPreview, stats]
      first.resolve()
      await tick()
      second.resolve()
      await tick()
      const frame = () => [
      ...nodes(renderMoments(list.data)),
      ...(list.data.embeddedMapActivated && list.embeddedMap ? nodes(renderEmbeddedMap({ ...list.embeddedMap.data, ...list.embeddedMap.properties })) : []),
    ]
      const cards = () => frame().filter(node => withClass(node, 'recap-photo-card')).map(node => node.attr['data-id'])
      const coverCount = () => nodes(frame().find(node => withClass(node, 'recap-cover') &&
        node.attr?.['data-key'] === '2025-11')).find(node => withClass(node, 'recap-cover__number'))
      const retry = frame().find(node => node.attr?.['data-part'] === 'preview')
      assert.deepEqual(cards(), [old.id])
      console.log(`同数异版（${statsFirst ? '统计' : '预览'}先到）：统计 ${list.data.recapStats.total}，封面 ${coverCount() ? text(coverCount()) : '无确认数字'}，重试预览 ${Number(Boolean(retry))}`)
      assert.ok(retry, '相同条数的跨版本回执必须显示重试入口')
      assert.equal(coverCount(), undefined)
      await tapMomentsControl(list, retry)
      assert.deepEqual(cards(), [updated.id])
      assert.equal(text(coverCount()), '1')
      assert.equal(frame().some(node => node.attr?.['data-part'] === 'preview'), false)
      assert.equal(previewCalls, 2)
    }
  },
  async 'a historical continuation invalidates the album and its outstanding older preview'() {
    const year = 2025, month = 11
    const monthRows = prefix => Array.from({ length: 21 }, (_, index) => ({
      ...preview(`${prefix}-${index}`, 'https://example.invalid/month-cover'), kind: 'post',
      images: ['https://example.invalid/month-cover'], momentDate: '2025-11-20', createdAt: 100 - index,
    }))
    const before = monthRows('before'), after = monthRows('after').slice(0, 20)
    const oldPreview = Promise.withResolvers(), replacementPreview = Promise.withResolvers()
    const oldStats = Promise.withResolvers(), nextPage = Promise.withResolvers()
    let rows = before, version = 7, statsCalls = 0
    const previewCalls = [], timelineCalls = []
    const test = scenario({ recordsBySpace: { space: before }, readMonthPage: async options => {
      if (options.year !== year || options.month !== month) return { items: [], total: 0, hasMore: false }
      const { limit, cursor, skip = 0 } = options
      const isPreview = limit === 6
      const snapshot = rows, snapshotVersion = version
      if (isPreview) {
        previewCalls.push(structuredClone(options))
        if (previewCalls.length === 2) await oldPreview.promise
        if (options.fresh) await replacementPreview.promise
      } else timelineCalls.push(structuredClone(options))
      if (!isPreview && cursor) {
        await nextPage.promise
        if (version !== snapshotVersion) return { timelineChanged: true, timelineVersion: snapshotVersion, items: [], hasMore: false }
      }
      const items = snapshot.slice(skip, skip + limit)
      const hasMore = skip + items.length < snapshot.length
      const last = items.at(-1)
      return { items, total: snapshot.length, hasMore, ...(cursor !== undefined ? {
        timelineVersion: snapshotVersion, nextCursor: hasMore ? { id: last.id, createdAt: last.createdAt, momentDate: last.momentDate } : null,
      } : {}) }
    }, recapStatsResponse: async (readYear, readMonth) => {
      if (readYear !== year || readMonth !== month) return
      const snapshot = { total: rows.length, countA: rows.length,
        recapCandidates: { month: '2025-11', version, pairs: [] }, sameDay: [], sameDayStatus: 'complete' }
      if (++statsCalls === 2) await oldStats.promise
      return snapshot
    } })
    const list = await openRecap(test)
    selectYear(list, list.data.recapYears.indexOf(year))
    await tick()
    const frame = () => [
      ...nodes(renderMoments(list.data)),
      ...(list.data.embeddedMapActivated && list.embeddedMap ? nodes(renderEmbeddedMap({ ...list.embeddedMap.data, ...list.embeddedMap.properties })) : []),
    ]
    const button = handler => frame().find(node => node.attr?.bindtap === handler)
    const tap = handler => {
      const target = button(handler)
      assert.ok(target, `missing rendered ${handler}`)
      return list[target.attr.bindtap]()
    }
    assert.equal(list.data.recapStats.total, 21)
    const historyRead = list.onPullDownRefresh()
    await tick()
    assert.equal(previewCalls.length, 2)
    tap('onOpenRecap')
    await tick()
    assert.deepEqual(frame().filter(node => withClass(node, 'scene')).map(node => node.attr['data-id']), before.slice(0, 20).map(item => item.id))
    const paging = tap('onRetryMore')
    assert.equal(list.data.loadingMore, true)
    assert.deepEqual(timelineCalls.map(({ year, month, cursor, expectedTimelineVersion }) =>
      [year, month, cursor?.id ?? cursor, expectedTimelineVersion]), [[2025, 11, null, undefined], [2025, 11, before[19].id, 7]])
    rows = after
    version = 8
    nextPage.resolve()
    await paging
    assert.deepEqual(frame().filter(node => withClass(node, 'scene')).map(node => node.attr['data-id']), after.map(item => item.id))
    assert.equal(list.data.total, 20)
    assert.equal(button('onRetryMore'), undefined)
    assert.deepEqual(timelineCalls.map(({ year, month, cursor, limit }) => [year, month, cursor?.id ?? cursor, limit]),
      [[2025, 11, null, 20], [2025, 11, before[19].id, 20], [2025, 11, null, 40]])
    tap('onReturnToRecapAlbum')
    await tick()
    oldPreview.resolve()
    oldStats.resolve()
    await historyRead
    await tick()
    const pendingAfterOldReply = list.data.recapLoading
    replacementPreview.resolve()
    await tick()
    const cards = frame().filter(node => withClass(node, 'recap-photo-card')).map(node => node.attr['data-id'])
    const cover = frame().find(node => withClass(node, 'recap-cover') && node.attr?.['data-key'] === '2025-11')
    const count = text(nodes(cover).find(node => withClass(node, 'recap-cover__number')))
    console.log(`历史月续页版本变化：列表 ${after.length} 条，返回封面 ${count} 条，首张 ${cards[0]}，预览请求 ${previewCalls.length} 次`)
    assert.deepEqual([count, list.data.recapStats.total], ['20', 20], '返回相册应显示续页重读后的同月计数')
    assert.deepEqual(cards, after.slice(0, 6).map(item => item.id))
    assert.equal(pendingAfterOldReply, true, '旧回查先到时，替代回查仍在加载')
    assert.equal(list.data.recapLoading, false)
    assert.deepEqual(previewCalls.map(({ fresh }) => fresh), [undefined, undefined, true])
    assert.equal(statsCalls, 3)
  },
  ...Object.fromEntries([[11, false], [10, false], [10, true]].map(([visibleMonth, replacementFirst]) => [
    `a late month timeline version updates its album while viewing month ${visibleMonth} (${replacementFirst ? 'new' : 'old'} preview first)`,
    async () => {
      const timeline = Promise.withResolvers(), oldPreview = Promise.withResolvers(), replacement = Promise.withResolvers()
      const initial = preview('november-old', 'https://example.invalid/november-old.jpg')
      const updated = preview('november-new', 'https://example.invalid/november-new.jpg')
      const october = { ...preview('october'), momentDate: '2026-10-20' }
      let version = 7
      const novemberPreviews = []
      const test = scenario({
        readMonthPage: async ({ month, limit, fresh }) => {
          if (month === 10) return { items: [october], total: 1, hasMore: false }
          if (month !== 11) return { items: [], total: 0, hasMore: false }
          if (limit === 20) return timeline.promise
          const snapshot = { items: [version === 7 ? initial : updated], total: 1, timelineVersion: version, hasMore: false }
          novemberPreviews.push(fresh)
          if (novemberPreviews.length === 2) await oldPreview.promise
          if (novemberPreviews.length === 3) await replacement.promise
          return snapshot
        },
        recapStatsResponse: async (_, month) => ({
          total: month === 10 || month === 11 ? 1 : 0,
          ...(month === 11 ? { recapCandidates: { month: '2026-11', version, pairs: [] } } : {}),
          sameDay: [], sameDayStatus: 'complete',
        }),
      })
      const list = await openRecap(test)
      const frame = () => [
      ...nodes(renderMoments(list.data)),
      ...(list.data.embeddedMapActivated && list.embeddedMap ? nodes(renderEmbeddedMap({ ...list.embeddedMap.data, ...list.embeddedMap.properties })) : []),
    ]
      const button = handler => frame().find(node => node.attr?.bindtap === handler)
      const tap = handler => list[button(handler).attr.bindtap]()
      const ids = () => frame().filter(node => withClass(node, 'recap-photo-card')).map(node => node.attr['data-id'])
      const step = direction => tapMomentsControl(list, frame().find(node => node.attr?.['data-step'] === direction))
      assert.deepEqual(ids(), [initial.id])
      let pullFinished = false
      const pull = list.onPullDownRefresh().then(() => { pullFinished = true })
      await tick()
      tap('onOpenRecap')
      await tick()
      tap('onReturnToRecapAlbum')
      if (visibleMonth === 10) step(-1)
      await tick()
      version = 8
      timeline.resolve({ items: [updated], total: 1, timelineVersion: version, nextCursor: null, hasMore: false })
      await tick()
      assert.equal(list.data.recapMonth, visibleMonth)
      if (visibleMonth === 10) {
        assert.deepEqual(ids(), [october.id])
        assert.equal(novemberPreviews.length, 2, 'an unrelated visible month does not start a replacement November read')
        step(1)
        await tick()
      }
      if (replacementFirst) {
        replacement.resolve()
        await tick()
        assert.deepEqual(ids(), [updated.id], 'the replacement preview can finish while the old preview waits')
      }
      oldPreview.resolve()
      await tick()
      const loadingAfterOldReply = list.data.recapLoading
      if (!replacementFirst) replacement.resolve()
      await tick()
      assert.equal(pullFinished, true, 'the original pull must settle after both reads have returned')
      await pull
      console.log(`迟到时间线（${visibleMonth}月可见，${replacementFirst ? '新' : '旧'}预览先到）：旧预览后加载=${loadingAfterOldReply}，首卡=${ids()[0]}，预览请求=${novemberPreviews.length}`)
      assert.deepEqual(ids(), [updated.id])
      assert.equal(loadingAfterOldReply, !replacementFirst, 'only the replacement read controls the loading state')
      assert.equal(list.data.recapLoading, false)
      assert.deepEqual(novemberPreviews, [undefined, undefined, true])
      assert.equal(button('onOpenRecap')?.attr.bindtap, 'onOpenRecap')
    },
  ])),
  async 'switching away and back cancels the queued scroll restore while keeping the returning month links'() {
    const test = scenario()
    test.responses.set('2026-11', () => [preview('november')])
    test.responses.set('2026-10', () => [{ ...preview('october'), momentDate: '2026-10-20' }])
    const list = await openRecap(test)
    const frame = () => [
      ...nodes(renderMoments(list.data)),
      ...(list.data.embeddedMapActivated && list.embeddedMap ? nodes(renderEmbeddedMap({ ...list.embeddedMap.data, ...list.embeddedMap.properties })) : []),
    ]
    const tap = handler => list[frame().find(node => node.attr?.bindtap === handler).attr.bindtap]()
    const picks = number => {
      const month = frame().find(node => node.attr?.['data-month'] === number && node.attr?.bindtap === pickMonth)
      tapMomentsControl(list, month)
    }
    list.onPageScroll({ scrollTop: 480 })
    tap('onOpenRecap')
    await tick()
    const before = test.restoredScroll.length
    tap('onReturnToRecapAlbum')
    picks(10)
    picks(11)
    await tick()
    const card = frame().find(node => node.attr?.['data-detail-scope'] === 'recap')
    assert.equal(card.attr['data-id'], 'november')
    tapMomentsControl(list, card)
    const detail = new URL(test.destinations.at(-1), 'https://example.invalid')
    assert.deepEqual(JSON.parse(detail.searchParams.get('filters')), { year: 2026, month: 11 })
    assert.deepEqual(test.restoredScroll.slice(before), [], 'a previous visit must not restore its scroll into the newly selected month')
  },
  async 'a queued original-card tap cannot open an old month under the new month filter'() {
    const test = scenario()
    test.responses.set('2026-11', () => [preview('november')])
    test.responses.set('2026-10', () => [{ ...preview('october'), momentDate: '2026-10-20' }])
    const list = await openRecap(test)
    const frame = () => [
      ...nodes(renderMoments(list.data)),
      ...(list.data.embeddedMapActivated && list.embeddedMap ? nodes(renderEmbeddedMap({ ...list.embeddedMap.data, ...list.embeddedMap.properties })) : []),
    ]
    const card = () => frame().find(node => node.attr?.['data-detail-scope'] === 'recap')
    const oldCard = card()
    const october = frame().find(node => node.attr?.['data-month'] === 10 && node.attr?.bindtap === pickMonth)
    tapMomentsControl(list, october)
    await tick()
    assert.equal(card().attr['data-id'], 'october')
    tapMomentsControl(list, oldCard)
    assert.deepEqual(test.destinations, [], 'the previous month card must not navigate under October filters')
    tapMomentsControl(list, card())
    const detail = new URL(test.destinations.at(-1), 'https://example.invalid')
    assert.equal(detail.searchParams.get('id'), 'october')
    assert.deepEqual(JSON.parse(detail.searchParams.get('filters')), { year: 2026, month: 10 })
  },
  ...Object.fromEntries([
    ['onOpenRecap', 'place-all', true],
    ['onTapRecapCompose', 'recap-compose-action', true],
    ['onTapRecapCompose', 'recap-empty__action', false],
  ].map(([handler, className, populated]) => [
    `a queued ${className} tap cannot act on the newly selected month`,
    async () => {
      const test = scenario()
      test.responses.set('2026-11', () => populated ? [preview('november')] : [])
      test.responses.set('2026-10', () => [{ ...preview('october'), momentDate: '2026-10-20' }])
      const list = await openRecap(test)
      const frame = () => [
      ...nodes(renderMoments(list.data)),
      ...(list.data.embeddedMapActivated && list.embeddedMap ? nodes(renderEmbeddedMap({ ...list.embeddedMap.data, ...list.embeddedMap.properties })) : []),
    ]
      const action = name => frame().find(node => withClass(node, name) && node.attr?.bindtap === handler)
      const coverFor = monthKey => frame().find(node => node.attr?.bindtap === 'onTapRecapCover' && node.attr['data-key'] === monthKey)
      const oldAction = action(className)
      const oldCover = coverFor('2026-11')
      assert.ok(oldAction)
      tapMomentsControl(list, frame().find(node => node.attr?.bindtap === pickMonth && node.attr['data-month'] === 10))
      assert.equal(list.data.recapMonth, 10)
      await tick()
      const currentAction = action(populated ? className : 'recap-compose-action')
      assert.ok(currentAction)
      const readsBefore = test.recapCalls.length
      const toastBefore = test.toasts.length
      tapMomentsControl(list, oldAction)
      await tick()
      console.log(`${className} 旧 11 月点击：视图=${list.data.viewMode}，月份读取=${test.recapCalls.length - readsBefore}，跳转=${test.destinations.at(-1) || '0'}`)
      assert.equal(list.data.viewMode, 'recap', 'the stale action must leave the October album visible')
      assert.equal(test.recapCalls.length, readsBefore)
      assert.deepEqual(test.destinations, [])
      assert.equal(test.toasts.length, toastBefore)
      assert.equal(oldAction.attr['data-month-key'], '2026-11')
      assert.equal(currentAction.attr['data-month-key'], '2026-10')

      tapMomentsControl(list, currentAction)
      await tick()
      if (handler === 'onOpenRecap') {
        assert.equal(list.data.viewMode, 'timeline')
        assert.deepEqual(test.recapCalls.slice(readsBefore), [['list', 2026, 10]])
        assert.equal(list.data.dateYear, 2026)
        assert.equal(list.data.dateMonth, 10)
        assert.equal(frame().find(node => withClass(node, 'scene')).attr['data-id'], 'october')
        tapMomentsControl(list, frame().find(node => node.attr?.bindtap === 'onReturnToRecapAlbum'))
        await tick()
        assert.equal(list.data.viewMode, 'recap')
        assert.equal(list.data.recapMonth, 10)
        const readsAfterReturn = test.recapCalls.length
        tapMomentsControl(list, oldCover)
        await tick()
        assert.equal(list.data.viewMode, 'recap')
        assert.equal(test.recapCalls.length, readsAfterReturn)
        tapMomentsControl(list, coverFor('2026-10'))
        await tick()
        assert.equal(list.data.viewMode, 'timeline')
        assert.equal(list.data.dateMonth, 10)
        assert.equal(frame().find(node => withClass(node, 'scene')).attr['data-id'], 'october')
      } else {
        assert.deepEqual(test.destinations, [`${route}?recapMonth=2026-10`])
        const form = await test.openCompose(test.destinations[0])
        checkRecapDate(form, '2026-10-01')
      }
    },
  ])),
  ...Object.fromEntries([
    ['same-day', '重试同日回忆', [['pair', 2026, 10]]],
    ['preview', '重试预览', [['list', 2026, 10]]],
    ['stats', '重试统计', [['stats', 2026, 10]]],
    ['banner', '错误横幅', [['stats', 2026, 10], ['list', 2026, 10]]],
  ].map(([kind, label, expectedReads]) => [
    `queued recap month controls: ${label} ignores the old month and retries the current month`,
    async () => {
      const pending = Promise.withResolvers()
      const failing = new Set()
      let retrying = false
      const fails = part => kind === part || kind === 'banner'
      const test = scenario({ recapStatsResponse: async (year, month, requested, pairing) => {
        const recapCandidates = { month: `${year}-${month}`, version: 1, pairs: [] }
        if (!requested) return { recapCandidates }
        if (kind === 'same-day' && failing.has(month)) return { recapCandidates, sameDayStatus: 'incomplete' }
        if (retrying && kind === 'same-day' && typeof pairing === 'object') {
          await pending.promise
          const day = { date: `${year}-${month}-20`, a: { id: `${month}-a` }, b: { id: `${month}-b` } }
          return { sameDayStatus: 'complete', sameDay: [day] }
        }
        return { recapCandidates, sameDayStatus: 'complete', sameDay: [] }
      } })
      for (const month of [10, 11]) {
        test.responses.set(`2026-${month}`, async method => {
          const part = method === 'list' ? 'preview' : 'stats'
          if (failing.has(month) && fails(part)) throw new Error(`${month} 月 ${part} 失败`)
          if (retrying && fails(part)) await pending.promise
          const id = retrying && method === 'list' ? `${month}-recovered` : `${month}-cached`
          return [{ ...preview(id), momentDate: `2026-${month}-20` }]
        })
      }
      const list = await openRecap(test)
      const frame = () => [
      ...nodes(renderMoments(list.data)),
      ...(list.data.embeddedMapActivated && list.embeddedMap ? nodes(renderEmbeddedMap({ ...list.embeddedMap.data, ...list.embeddedMap.properties })) : []),
    ]
      const control = () => frame().find(node => {
        if (kind === 'banner') return node.attr?.bindtap === 'onRetrySecondary' && withClass(node, 'err-banner')
        if (kind === 'same-day') return node.attr?.bindtap === 'onRetryRecapSameDay' && text(node).trim() === label
        return node.attr?.catchtap === 'onRetryRecapPart' && node.attr['data-part'] === kind && text(node) === label
      })
      const state = () => {
        const { viewMode, recapYear, recapMonth, recapAlbumIndex, recapLoading, recapSameDayLoading,
          secondaryError, recapStatsFailed, recapPreviewFailed, recapTotalsChanged, recapStats } = list.data
        return { viewMode, recapYear, recapMonth, recapAlbumIndex, recapLoading, recapSameDayLoading,
          secondaryError, recapStatsFailed, recapPreviewFailed, recapTotalsChanged, recapStats,
          cards: frame().filter(node => withClass(node, 'recap-photo-card')).map(node => node.attr['data-id']) }
      }

      failing.add(11)
      await list.onPullDownRefresh()
      const oldControl = control()
      assert.ok(oldControl, `November must show ${label}`)
      tapMomentsControl(list, frame().find(node => node.attr?.bindtap === pickMonth && node.attr['data-month'] === 10))
      await tick()
      failing.add(10)
      await list.onPullDownRefresh()
      const currentControl = control()
      assert.ok(currentControl, `October must show ${label}`)
      const before = state(), readFrom = test.recapCalls.length
      assert.equal(before.recapMonth, 10)
      assert.equal(before.recapLoading, false)
      assert.equal(before.recapSameDayLoading, false)
      assert.deepEqual(before.cards, ['10-cached'])
      assert.equal(before.recapStatsFailed, fails('stats'))
      assert.equal(before.recapPreviewFailed, fails('preview'))
      if (kind === 'same-day') assert.equal(before.recapStats.sameDayStatus, 'incomplete')
      if (fails('stats')) assert.match(before.secondaryError, /统计待更新/)
      if (fails('preview')) assert.match(before.secondaryError, /预览待更新/)
      failing.clear()
      retrying = true
      tapMomentsControl(list, oldControl)
      await tick()
      assert.deepEqual({ reads: test.recapCalls.slice(readFrom), state: state(), destinations: test.destinations },
        { reads: [], state: before, destinations: [] }, `November ${label} must not start an October retry or change its state`)
      assert.equal(control().attr.disabled, currentControl.attr.disabled)
      assert.equal(oldControl.attr['data-month-key'], '2026-11')
      assert.equal(currentControl.attr['data-month-key'], '2026-10')

      const done = tapMomentsControl(list, currentControl)
      await tick()
      assert.deepEqual(test.recapCalls.slice(readFrom), expectedReads)
      assert.deepEqual(state(), { ...before, recapLoading: kind !== 'same-day', recapSameDayLoading: kind === 'same-day', secondaryError: '' })
      pending.resolve()
      await done
      await tick()
      const recovered = state()
      assert.deepEqual(test.recapCalls.slice(readFrom), expectedReads)
      assert.deepEqual([recovered.viewMode, recovered.recapYear, recovered.recapMonth, recovered.recapAlbumIndex],
        ['recap', 2026, 10, before.recapAlbumIndex])
      assert.equal(recovered.recapLoading, false)
      assert.equal(recovered.recapSameDayLoading, false)
      assert.equal(recovered.secondaryError, '')
      assert.equal(recovered.recapStatsFailed, false)
      assert.equal(recovered.recapPreviewFailed, false)
      assert.equal(recovered.recapTotalsChanged, false)
      assert.equal(recovered.recapStats.total, 1)
      assert.equal(recovered.recapStats.sameDayStatus, 'complete')
      assert.deepEqual(recovered.cards, [fails('preview') ? '10-recovered' : '10-cached'])
      if (kind === 'same-day') {
        assert.deepEqual(frame().filter(node => node.attr?.bindtap === 'onTapRecapSameDay').map(node => node.attr['data-id']), ['10-a', '10-b'])
      }
      assert.equal(control(), undefined)
      assert.deepEqual(test.destinations, [])
    },
  ])),
  ...Object.fromEntries([-1, 1].map(direction => [
    `queued recap month controls: ${direction < 0 ? '上月' : '下月'} only steps from its rendered month`,
    async () => {
      const test = scenario()
      const list = await openRecap(test)
      const frame = () => [
      ...nodes(renderMoments(list.data)),
      ...(list.data.embeddedMapActivated && list.embeddedMap ? nodes(renderEmbeddedMap({ ...list.embeddedMap.data, ...list.embeddedMap.properties })) : []),
    ]
      const step = () => frame().find(node => node.attr?.bindtap === 'onStepRecapAlbum' && node.attr['data-step'] === direction)
      const oldStep = step()
      selectMonth(list, 10)
      await tick()
      const currentStep = step()
      const readFrom = test.recapCalls.length
      tapMomentsControl(list, oldStep)
      await tick()
      assert.deepEqual([list.data.recapMonth, test.recapCalls.slice(readFrom)], [10, []],
        'the November step must leave the October selection and requests unchanged')
      assert.equal(oldStep.attr['data-month-key'], '2026-11')
      assert.equal(currentStep.attr['data-month-key'], '2026-10')
      tapMomentsControl(list, currentStep)
      await tick()
      assert.equal(list.data.recapMonth, 10 + direction)
      assert.equal(list.data.recapAlbumMonths[list.data.recapAlbumIndex].month, 10 + direction)
    },
  ])),
  async 'queued recap month controls: a calendar month only selects within its rendered year'() {
    const test = scenario()
    const list = await openRecap(test)
    const june = () => nodes(renderMoments(list.data)).find(node => node.attr?.bindtap === pickMonth && node.attr['data-month'] === 6)
    const oldJune = june()
    selectYear(list, 1)
    await tick()
    const currentJune = june()
    const readFrom = test.recapCalls.length
    tapMomentsControl(list, oldJune)
    await tick()
    assert.deepEqual([list.data.recapYear, list.data.recapMonth, test.recapCalls.slice(readFrom)], [2025, 11, []])
    assert.equal(oldJune.attr['data-year'], 2026)
    assert.equal(currentJune.attr['data-year'], 2025)
    tapMomentsControl(list, currentJune)
    await tick()
    assert.deepEqual([list.data.recapYear, list.data.recapMonth], [2025, 6])
    assert.deepEqual(test.recapCalls.slice(readFrom, readFrom + 2), [['stats', 2025, 6], ['list', 2025, 6]])
  },
  async '第220轮 清除月份后点回顾一次，仍回到原月与浏览位置'() {
    const run = scenario({ feedItems: [preview('march', 'https://example.invalid/march.jpg')] })
    run.responses.set('2026-3', () => [{ ...preview('march', 'https://example.invalid/march.jpg'), momentDate: '2026-03-20' }])
    const list = await openRecap(run)
    selectMonth(list, 3)
    await tick()
    list.onPageScroll({ scrollTop: 620 })
    const controls = () => nodes(renderMoments(list.data))
    const button = binding => controls().find(node => node.attr?.bindtap === binding)
    tapMomentsControl(list, button('onOpenRecap'))
    await tick()
    const staleReturn = button('onReturnToRecapAlbum')
    assert.equal(staleReturn.attr['data-month-key'], '2026-03')
    const clear = controls().find(node => node.attr?.ariaLabel === '清除月份')
    tapMomentsControl(list, clear)
    await tick()
    assert.deepEqual([list.data.viewMode, list.data.dateYear, list.data.dateMonth], ['timeline', 0, 0])
    assert.equal(button('onReturnToRecapAlbum'), undefined)
    tapMomentsControl(list, staleReturn)
    assert.equal(list.data.viewMode, 'timeline')
    const recapTab = controls().find(node => node.attr?.bindtap === 'onSwitchView' && node.attr['data-mode'] === 'recap')
    tapMomentsControl(list, recapTab)
    await tick()
    await new Promise(resolve => setTimeout(resolve, 0))
    assert.deepEqual([list.data.viewMode, list.data.recapYear, list.data.recapMonth], ['recap', 2026, 3])
    assert.deepEqual(list.data.recapMemories.map(item => item.id), ['march'])
    assert.equal(run.restoredScroll.at(-1), 620)
  },
  async 'queued recap month controls: 返回相册 only returns to its rendered month'() {
    const test = scenario()
    for (const month of [10, 11]) {
      test.responses.set(`2026-${month}`, () => [{ ...preview(String(month)), momentDate: `2026-${month}-20` }])
    }
    const list = await openRecap(test)
    const control = handler => nodes(renderMoments(list.data)).find(node => node.attr?.bindtap === handler)
    tapMomentsControl(list, control('onOpenRecap'))
    await tick()
    const oldReturn = control('onReturnToRecapAlbum')
    tapMomentsControl(list, oldReturn)
    await tick()
    selectMonth(list, 10)
    await tick()
    tapMomentsControl(list, control('onOpenRecap'))
    await tick()
    const currentReturn = control('onReturnToRecapAlbum')
    const readFrom = test.recapCalls.length
    tapMomentsControl(list, oldReturn)
    await tick()
    assert.deepEqual([list.data.viewMode, list.data.dateMonth, test.recapCalls.slice(readFrom)], ['timeline', 10, []])
    assert.equal(oldReturn.attr['data-month-key'], '2026-11')
    assert.equal(currentReturn.attr['data-month-key'], '2026-10')
    tapMomentsControl(list, currentReturn)
    await tick()
    assert.deepEqual([list.data.viewMode, list.data.recapMonth, list.data.recapMemories[0].id], ['recap', 10, '10'])
  },
  async 'a failed or disputed empty recap keeps the cached card and cover count'() {
    for (const previewFails of [true, false]) {
      const entry = preview('cached-november', 'https://example.invalid/cached-cover')
      const test = scenario({ recordsBySpace: { space: [entry] } })
      const list = await openRecap(test)
      test.responses.set('2026-11', method => {
        if (method === 'stats') return [entry]
        if (previewFails) throw new Error('synthetic preview failure')
        return []
      })
      await list.onPullDownRefresh()
      const tree = renderMoments(list.data)
      const frame = nodes(tree)
      assert.deepEqual(frame.filter(node => withClass(node, 'recap-photo-card')).map(node => node.attr['data-id']), [entry.id])
      const cover = frame.find(node => node.attr?.['data-key'] === '2026-11' && withClass(node, 'recap-cover'))
      assert.equal(text(nodes(cover).find(node => withClass(node, 'recap-cover__number'))), '1')
      assert.ok(nodes(cover).some(node => withClass(node, 'recap-cover__image')))
      assert.match(text(tree), previewFails ? /预览待更新/ : /本月回忆有更新，请重试/)
      assert.doesNotMatch(text(cover), /本月没有回忆/)
      assert.doesNotMatch(text(tree), /这个月还很安静/)
      assert.ok(frame.some(node => node.attr?.bindtap === 'onOpenRecap'))
    }
  },
  async 'cold recap confirms empty state and retains successful previews when totals disagree'() {
    for (const entries of [[], [preview('unconfirmed')]]) {
      const test = scenario()
      let deliverStats
      const stats = new Promise(resolve => { deliverStats = resolve })
      test.responses.set('2026-11', method => method === 'stats' ? stats : entries)
      const list = test.openMoments()
      await list.onShow()
      switchTo(list, 'recap')
      await tick()
      const render = () => renderMoments(list.data)
      const cards = () => nodes(render()).filter(node => node.attr?.['data-detail-scope'] === 'recap')
      const cover = () => nodes(render()).find(node => node.attr?.['data-key'] === '2026-11' && withClass(node, 'recap-cover'))
      const coverCount = () => nodes(cover()).find(node => withClass(node, 'recap-cover__number'))
      assert.equal(cards().length, entries.length)
      assert.equal(coverCount(), undefined)
      assert.doesNotMatch(text(render()), /这个月还很安静/)
      deliverStats([])
      await tick()
      assert.equal(cards().length, entries.length)
      if (entries.length) {
        assert.equal(list.data.recapStats.total, 0)
        assert.equal(coverCount(), undefined)
        assert.match(text(render()), /本月回忆有更新，请重试/)
        assert.doesNotMatch(text(render()), /这个月还很安静|当前显示该月缓存/)
      } else {
        assert.equal(text(coverCount()), '0')
        assert.match(text(render()), /这个月还很安静/)
      }
    }
  },
  async 'a late cold list can be shared with prewarm but never appears in another month'() {
    const test = scenario()
    let deliverList, deliverStats
    const page = new Promise(resolve => { deliverList = resolve })
    const stats = new Promise(resolve => { deliverStats = resolve })
    const entries = [{ ...preview('november'), content: '十一月原文' }]
    test.responses.set('2026-11', method => method === 'stats' ? stats : page)
    const list = test.openMoments()
    await list.onShow()
    switchTo(list, 'recap')
    selectMonth(list, 10)
    await tick()
    deliverList(entries)
    await tick()
    const frame = () => text(renderMoments(list.data))
    assert.doesNotMatch(frame(), /十一月原文/)
    selectMonth(list, 11)
    await tick()
    assert.match(frame(), /正在更新统计.*十一月原文/)
    assert.deepEqual(test.recapCalls.filter(([, , month]) => month === 11), [['stats', 2026, 11], ['list', 2026, 11]])
    deliverStats(entries)
    await tick()
    assert.equal(list.data.recapStats.total, 1)
    assert.doesNotMatch(frame(), /正在更新统计/)
  },
  async '#55 selecting a past year stays bound to its index when the recap reopens'() {
    const test = scenario()
    test.responses.set('2024-11', () => [preview('past-year')])
    const list = await openRecap(test)
    assert.equal(list.data[yearIndexField], 0)
    selectYear(list, 2)
    await tick()
    assert.equal(list.data.recapMemories[0].id, 'past-year')
    switchTo(list, 'timeline')
    await list.onShow()
    switchTo(list, 'recap')
    await tick()
    assert.equal(list.data.recapYears[list.data[yearIndexField]], 2024)
    assert.equal(list.data.recapYear, 2024)
    assert.equal(list.data.recapMemories[0].id, 'past-year')
    selectYear(list, 0)
    await tick()
    assert.equal(list.data[yearIndexField], 0)
    assert.equal(list.data.recapYear, 2026)
    assert.equal(list.data.recapMemories.length, 0)
  },
  async '#57 foreground failure, pull failure and stale notifications retain the same month'() {
    const test = scenario()
    const ids = ['first', 'second', 'third']
    test.responses.set('2026-11', () => ids.map(id => preview(id)))
    const list = await openRecap(test)
    const assertCached = () => {
      assert.equal(list.data.recapStats.total, 3)
      assert.deepEqual(Array.from(list.data.recapMemories, scene => scene.id), ids)
      assert.match(list.data.secondaryError, /当前显示该月缓存/)
      assert.equal(list.data.recapLoading, false)
    }
    test.responses.set('2026-11', () => { throw new Error('offline') })
    test.advance(15000)
    await list.onShow()
    assertCached()
    await list.onPullDownRefresh()
    assertCached()
    test.markStale()
    await list.onShow()
    assertCached()
    test.responses.set('2026-11', method => method === 'stats' ? [] : [preview('unconfirmed-replacement')])
    await list.onPullDownRefresh()
    assert.equal(list.data.recapStats.total, 0)
    assert.deepEqual(Array.from(list.data.recapMemories, scene => scene.id), ['unconfirmed-replacement'])
    assert.match(list.data.secondaryError, /本月回忆有更新，请重试/)
    selectMonth(list, 10)
    await tick()
    assert.equal(list.data.recapMemories.length, 0)
    assert.equal(list.data.recapStats.total, 0)
  },
  async 'recap previews expose the memory date and open the original across years and cover states'() {
    const test = scenario()
    const createdAt = Date.parse('2026-11-09T23:10:00Z')
    const samples = [
      [2026, [{ ...preview('old-format'), momentDate: undefined, createdAt, content: '没有独立回忆日期的旧记录' }]],
      [2025, [
        { ...preview('backdated-text'), momentDate: '2025-11-10', createdAt, content: '补记的纯文字原文' },
        { ...preview('missing-cover'), momentDate: '2025-11-10', content: '', images: ['photo'] },
        { ...preview('covered', 'https://example.invalid/preview'), momentDate: '2025-11-12', content: '' },
      ]],
    ]
    for (const [year, entries] of samples) test.responses.set(`${year}-11`, () => entries)
    const list = await openRecap(test)
    const renderedDates = []
    for (const [year, entries] of samples) {
      selectYear(list, list.data.recapYears.indexOf(year))
      await tick()
      const cards = () => nodes(renderMoments(list.data)).filter(node => node.attr?.['data-detail-scope'] === 'recap')
      assert.equal(cards().length, entries.length)
      const ordered = [...entries].sort((a, b) => (b.momentDate ?? '').localeCompare(a.momentDate ?? ''))
      assert.deepEqual(cards().map(card => card.attr['data-id']), ordered.map(entry => entry.id))
      for (const [index, entry] of ordered.entries()) {
        const card = cards()[index]
        const expected = entry.momentDate || '2026-11-10'
        const date = recapEntryDate(list, card)
        assert.ok(date, `${entry.id} should display a date`)
        assert.equal(text(date), expected)
        renderedDates.push(text(date))
        assert.equal(card.tag, 'wx-button')
        assert.equal(card.attr.ariaLabel, `查看原文，${expected}，我${entry.content ? `，${entry.content}` : ''}${entry.images?.length ? '，照片' : ''}`)
        const excerpt = nodes(card).find(node => withClass(node, 'recap-photo-placeholder'))
        if (!entry.coverUrl) assert.equal(text(excerpt), entry.content || '查看原文')
        const before = test.destinations.length
        tapMomentsControl(list, card)
        assert.equal(test.destinations.length, before + 1)
        const detail = new URL(test.destinations.at(-1), 'https://example.invalid')
        assert.equal(detail.pathname, '/pages/moment-detail/moment-detail')
        assert.equal(detail.searchParams.get('id'), entry.id)
        assert.deepEqual(JSON.parse(detail.searchParams.get('filters')), { year, month: 11 })
        test.closeLastDetail()
      }
    }
    assert.deepEqual(renderedDates, ['2026-11-10', '2025-11-12', '2025-11-10', '2025-11-10'])
  },
  async 'a delayed signed cover keeps recap text visible and same-day cards distinguishable'() {
    const test = scenario()
    const content = '路过长长的老街，买了两份甜点，晚一点在桥上见。👩🏽‍🤝‍👩🏻🌙'.repeat(3)
    const entries = [
      { ...preview('caption'), content, images: ['cloud://fixture/caption.jpg'] },
      { ...preview('media-a'), content: '', images: ['cloud://fixture/a.jpg'] },
      { ...preview('media-b'), authorRole: 'B', content: '', images: ['cloud://fixture/b.jpg'] },
    ]
    test.responses.set('2026-11', () => entries)
    const list = await openRecap(test)
    const getCards = () => nodes(renderMoments(list.data)).filter(node => node.attr?.['data-detail-scope'] === 'recap')
    const [, firstBefore, secondBefore] = getCards()
    const authorOf = card => text(nodes(card).find(node => withClass(node, 'recap-photo-author')) ?? '')
    assert.deepEqual([authorOf(firstBefore), authorOf(secondBefore)], ['我', 'TA'])
    assert.notEqual(firstBefore.attr.ariaLabel, secondBefore.attr.ariaLabel, 'same-date cards without text have identical labels')
    const excerptOf = card => nodes(card).find(node => withClass(node, 'recap-photo-placeholder'))
    let releaseCover
    const signed = new Promise(resolve => { releaseCover = resolve })
    test.responses.set('2026-11', () => signed)
    const refreshing = list.loadRecap(true)
    assert.equal(list.data.recapLoading, true)
    assert.equal(text(excerptOf(getCards()[0])), content)
    const suppliedCover = 'https://example.invalid/late-cover.jpg?signature=synthetic'
    releaseCover([{ ...entries[0], coverUrl: suppliedCover }, ...entries.slice(1)])
    await refreshing
    const [caption, first, second] = getCards()
    const excerpt = excerptOf(caption)
    assert.ok(excerpt, 'the signed cover removed the visible text from the compiled card')
    assert.equal(text(excerpt), content)
    assert.equal(first.attr.ariaLabel, firstBefore.attr.ariaLabel)
    assert.equal(second.attr.ariaLabel, secondBefore.attr.ariaLabel)
    assert.equal(first.attr.ariaLabel, '查看原文，2026-11-20，我，照片')
    assert.equal(second.attr.ariaLabel, '查看原文，2026-11-20，TA，照片')
    assert.ok(caption.attr.ariaLabel.includes('👩🏽‍🤝‍👩🏻🌙'), 'the speech excerpt should preserve the emoji sequence')
    const cover = recapEntryImage(list, caption)
    assert.ok(cover)
    dispatchCoverError(list, cover)
    const [failedCard] = getCards()
    assert.equal(text(excerptOf(failedCard)), content)
    assert.equal(failedCard.attr.ariaLabel, caption.attr.ariaLabel)
    assert.ok(!recapEntryImage(list, failedCard))
    for (const card of [caption, failedCard, first, second]) {
      const date = recapEntryDate(list, card)
      assert.equal(text(date), '2026-11-20')
      const id = card.attr['data-id']
      const before = test.destinations.length
      tapMomentsControl(list, getCards().find(node => node.attr['data-id'] === id))
      assert.equal(test.destinations.length, before + 1)
      assert.equal(new URL(test.destinations.at(-1), 'https://example.invalid').searchParams.get('id'), id)
      test.closeLastDetail()
    }
  },
  async 'opening the month timeline includes text and all places despite previous filters'() {
    const test = scenario({ context: { label: '第一站', locationKey: '31.2,121.5' } })
    const entries = [
      { ...preview('text'), location: { name: '第一站' } },
      { ...preview('photo'), images: ['photo'], location: { name: '另一站' } },
      preview('no-place'),
    ]
    test.responses.set('2026-11', () => entries)
    const list = test.openMoments()
    await list.onShow()
    assert.equal(list.data.locationKey, '31.2,121.5')
    openTimelineFilters(list)
    const photoFilter = nodes(renderMoments(list.data)).find(node => withClass(node, 'photo-filter'))
    list[photoFilter.attr.bindtap]()
    await tick()
    assert.equal(list.data.mediaFilter, 'image')
    switchTo(list, 'recap')
    await tick()
    const openMonth = nodes(renderMoments(list.data)).find(node => node.attr?.bindtap === 'onOpenRecap')
    assert.equal(text(openMonth), '查看当月全部回忆 →')
    list[openMonth.attr.bindtap]()
    await tick()
    assert.equal(list.data.locationKey, '')
    assert.equal(list.data.locationName, '')
    const timeline = renderMoments(list.data)
    assert.equal(text(nodes(timeline).find(node => withClass(node, 'reel-month__text'))), '2026 · 11 月')
    const cards = nodes(timeline).filter(node => withClass(node, 'scene'))
    assert.deepEqual(cards.map(card => card.attr['data-id']), ['text', 'photo', 'no-place'])
    const [textCard] = cards
    assert.equal(text(nodes(textCard).find(node => withClass(node, 'scene__md'))), '11.20')
    tapMomentsControl(list, textCard)
    const detail = new URL(test.destinations.at(-1), 'https://example.invalid')
    assert.equal(detail.pathname, '/pages/moment-detail/moment-detail')
    assert.equal(detail.searchParams.get('id'), 'text')
    assert.deepEqual(JSON.parse(detail.searchParams.get('filters')), { year: 2026, month: 11 })
  },
  async 'C3 E6 历史年份重试扩展相册，快速跨年滑动只读取落定月和相邻月'() {
    let attempts = 0
    const test = scenario({ oldestRecapYear: async () => {
      if (++attempts === 1) throw new Error('历史查询暂不可用')
      return 1970
    } })
    const months = Array.from({ length: 7 }, (_, index) => ({
      ...preview(`late-${index}`), momentDate: `1980-01-${20 - index}`, images: [],
    }))
    const photo = 'https://example.invalid/early-month.jpg'
    months.push({ ...preview('early-month-photo', photo), momentDate: '1980-01-01', images: [photo] })
    test.responses.set('1980-1', () => months)
    const list = await openRecap(test)
    const frame = () => [
      ...nodes(renderMoments(list.data)),
      ...(list.data.embeddedMapActivated && list.embeddedMap ? nodes(renderEmbeddedMap({ ...list.embeddedMap.data, ...list.embeddedMap.properties })) : []),
    ]
    const retry = frame().find(node => node.attr?.bindtap === 'onRetryRecapYears')
    assert.ok(retry)
    const originalSelection = [list.data.recapYear, list.data.recapMonth]
    await tapMomentsControl(list, retry)
    assert.equal(attempts, 2)
    assert.equal(list.data.recapYears.at(-1), 1970)
    assert.deepEqual([list.data.recapYear, list.data.recapMonth], originalSelection)
    assert.equal(frame().some(node => node.attr?.bindtap === 'onRetryRecapYears'), false)
    const album = frame().find(node => node.tag === 'wx-swiper' && withClass(node, 'recap-album'))
    const slides = nodes(album).filter(node => node.tag === 'wx-swiper-item')
    assert.equal(slides[0].attr.itemId, '1970-01')
    assert.equal(slides.at(-1).attr.itemId, '2026-12')
    const before = test.recapCalls.length
    const swipe = (key, index = slides.findIndex(node => node.attr.itemId === key)) => {
      list[album.attr.bindchange]({
        currentTarget: { dataset: { revision: album.attr['data-revision'] } },
        detail: { current: index, currentItemId: key, source: 'touch' },
      })
    }
    for (const key of ['1970-01', '1970-02', '1979-11', '1979-12', '1980-01']) swipe(key)
    swipe('1979-12', list.data.recapAlbumIndex)
    assert.deepEqual([list.data.recapYear, list.data.recapMonth], [1980, 1])
    assert.equal(Object.keys(list.data.recapAlbumCovers).length, 3)
    await tick()
    const reads = test.recapCalls.slice(before).filter(([action]) => action === 'list')
    assert.deepEqual(reads, [['list', 1980, 1], ['list', 1980, 1], ['list', 1980, 2]])
    const cover = frame().find(node => withClass(node, 'recap-cover') && !recapCoverOpen(node).attr.disabled)
    assert.equal(nodes(cover).find(node => withClass(node, 'recap-cover__image')).attr.src, photo)
    const first = list.data.recapAlbumMonths[0]
    swipe(first.key)
    await tick()
    const previous = frame().find(node => node.attr?.['data-step'] === -1)
    assert.equal(previous.attr.disabled, true)
    const beforeBoundary = test.recapCalls.length
    list[previous.attr.bindtap]({ currentTarget: { dataset: {
      step: previous.attr['data-step'], monthKey: previous.attr['data-month-key'], revision: previous.attr['data-revision'],
    } } })
    await tick()
    assert.equal(test.recapCalls.length, beforeBoundary)
    assert.equal(test.recapCalls.some(([, year]) => year < 1970 || year > 2026), false)
    console.log(`C3 E6 ${slides.length} months, five rapid selections, ${reads.length} list reads including one cover lookup`)
  },
  async 'the native month album follows swipes and calendar jumps, and restores its scroll after browsing the month'() {
    const test = scenario()
    const photo = 'https://example.invalid/december.jpg'
    test.responses.set('2025-12', () => [{ ...preview('december', photo), momentDate: '2025-12-20' }])
    test.responses.set('2026-1', () => [{ ...preview('january'), momentDate: '2026-01-20' }])
    const list = await openRecap(test)
    const frame = () => [
      ...nodes(renderMoments(list.data)),
      ...(list.data.embeddedMapActivated && list.embeddedMap ? nodes(renderEmbeddedMap({ ...list.embeddedMap.data, ...list.embeddedMap.properties })) : []),
    ]
    const album = () => frame().find(node => node.tag === 'wx-swiper' && withClass(node, 'recap-album'))
    const slides = () => nodes(album()).filter(node => node.tag === 'wx-swiper-item')
    const swipe = (key, source = 'touch') => {
      const swiper = album()
      const current = slides().findIndex(node => node.attr.itemId === key)
      assert.ok(current >= 0)
      list[swiper.attr.bindchange]({
        currentTarget: { dataset: { revision: swiper.attr['data-revision'] } },
        detail: { current, source, currentItemId: key },
      })
    }
    const selectedCover = () => nodes(slides()[album().attr.current]).find(node => withClass(node, 'recap-cover'))
    const step = value => frame().find(node => node.attr?.['data-step'] === value)
    selectYear(list, 1)
    selectMonth(list, 12)
    await tick()
    assert.equal(album().attr.vertical, false)
    assert.equal(album().attr.skipHiddenItemLayout, true)
    assert.equal(slides()[album().attr.current].attr.itemId, '2025-12')
    assert.equal(nodes(selectedCover()).find(node => withClass(node, 'recap-cover__image')).attr.src, photo)
    const januaryBefore = test.recapCalls.filter(([action, year, month]) => action === 'list' && year === 2026 && month === 1).length
    assert.equal(januaryBefore, 1, 'adjacent January is preloaded')
    swipe('2026-01', '')
    assert.equal(list.data.recapYear, 2025, 'programmatic swiper changes do not load another month')
    swipe('2026-01')
    await tick()
    assert.equal(slides()[album().attr.current].attr.itemId, '2026-01')
    assert.equal(list.data.recapYears[list.data.recapYearIndex], 2026)
    assert.equal(list.data.recapMemories[0].id, 'january')
    assert.equal(test.recapCalls.filter(([action, year, month]) => action === 'list' && year === 2026 && month === 1).length, januaryBefore)
    const prev = step(-1)
    assert.equal(prev.attr.ariaLabel, '上一个月')
    tapMomentsControl(list, prev)
    await tick()
    assert.equal(slides()[album().attr.current].attr.itemId, '2025-12')

    const cover = recapCoverOpen(selectedCover())
    assert.equal(cover.attr.disabled, false)
    list.onPageScroll({ scrollTop: 320 })
    tapMomentsControl(list, cover)
    await tick()
    assert.deepEqual([list.data.viewMode, list.data.dateYear, list.data.dateMonth], ['timeline', 2025, 12])
    const scene = frame().find(node => node.attr?.['data-id'] === 'december')
    list.onPageScroll({ scrollTop: 90 })
    tapMomentsControl(list, scene)
    assert.deepEqual(JSON.parse(new URL(test.destinations.at(-1), 'https://example.invalid').searchParams.get('filters')), { year: 2025, month: 12 })
    list.onHide()
    await list.onShow()
    await tick()
    assert.equal(test.restoredScroll.at(-1), 90)
    const returnButton = frame().find(node => node.attr?.bindtap === 'onReturnToRecapAlbum')
    list[returnButton.attr.bindtap]()
    await tick()
    assert.equal(slides()[album().attr.current].attr.itemId, '2025-12')
    assert.equal(test.restoredScroll.at(-1), 320)
    dispatchCoverError(list, nodes(selectedCover()).find(node => withClass(node, 'recap-cover__image')))
    assert.equal(nodes(selectedCover()).some(node => withClass(node, 'recap-cover__image')), false)
    assert.equal(recapCoverOpen(selectedCover()).attr.disabled, false, 'a failed image leaves the monthly list accessible')

    selectYear(list, 0)
    selectMonth(list, 12)
    await tick()
    assert.equal(step(1).attr.disabled, true)
    assert.equal(recapCoverOpen(selectedCover()).attr.disabled, true)
    assert.match(text(selectedCover()), /本月没有回忆/)
  },
  async 'returning from a recap detail keeps the selected month and scroll without rereading it'() {
    const test = scenario()
    test.responses.set('2025-11', () => [preview('historical')])
    const list = await openRecap(test)
    selectYear(list, 1)
    await tick()
    const callsBefore = test.recapCalls.length
    const feedBefore = test.feedCalls.length
    list.onPageScroll({ scrollTop: 620 })
    const card = nodes(renderMoments(list.data)).find(node => node.attr?.['data-id'] === 'historical')
    tapMomentsControl(list, card)
    const detail = new URL(test.destinations.at(-1), 'https://example.invalid')
    assert.equal(detail.pathname, '/pages/moment-detail/moment-detail')
    assert.equal(detail.searchParams.get('id'), 'historical')
    assert.deepEqual(JSON.parse(detail.searchParams.get('filters')), { year: 2025, month: 11 })
    list.onHide()
    await list.onShow()
    await tick()
    assert.equal(list.data.recapYear, 2025)
    assert.equal(list.data.recapMonth, 11)
    assert.equal(list.data.recapMemories[0].id, 'historical')
    assert.equal(test.recapCalls.length, callsBefore)
    assert.equal(test.feedCalls.length, feedBefore)
    assert.deepEqual(test.restoredScroll, [620])
  },
  async '#262 a failed Live Photo cover leaves its type and the historical recap usable'() {
    const cover = 'cloud://fixture/metro-cover.jpg'
    const video = 'cloud://fixture/metro-motion.mp4'
    const coverUrl = 'https://example.invalid/metro-cover.jpg'
    const playSrc = 'https://example.invalid/metro-motion.mp4'
    const imageUrl = 'https://example.invalid/canal.jpg'
    const words = '走到运河边时天刚放晴，水面映着桥洞，沿着石阶走了很久。'.repeat(12)
    const createdAt = Date.parse('2026-11-01T12:00:00Z')
    const records = [
      { ...preview('canal', imageUrl), momentDate: '2022-06-20', content: words, images: [imageUrl], createdAt },
      { ...preview('letter'), momentDate: '2022-06-19', content: '回家前，给明天留了一张纸条。', images: [], createdAt },
      { ...preview('metro', coverUrl), momentDate: '2022-06-18', content: '', images: [], livePhotos: [{ cover, video, duration: 2 }], createdAt },
    ]
    const stats = Promise.withResolvers()
    const motion = Promise.withResolvers()
    const test = scenario({
      recordsBySpace: { space: records },
      readNeighbors: async id => {
        const index = records.findIndex(record => record.id === id)
        return { prevId: records[index - 1]?.id, nextId: records[index + 1]?.id, index: index + 1, total: records.length }
      },
      resolveCloudUrls: async ids => {
        assert.deepEqual(Array.from(ids), [cover])
        throw new Error('合成封面请求超时')
      },
      resolveCloudUrl: id => {
        assert.equal(id, video)
        return motion.promise
      },
    })
    test.responses.set('2022-6', method => method === 'stats' ? stats.promise : records)
    const list = test.openMoments()
    await list.onShow()
    const recapFrame = () => renderMoments(list.data)
    const recapNodes = () => nodes(recapFrame())
    const tab = recapNodes().find(node => node.attr?.['data-mode'] === 'recap')
    list[tab.attr.bindtap]({ currentTarget: { dataset: { mode: tab.attr['data-mode'] } } })
    await tick()
    openRecapDetails(list)
    const year = recapNodes().find(node => node.tag === 'wx-picker' && node.attr?.bindchange === pickYear)
    const yearIndex = list.data.recapYears.indexOf(2022)
    assert.ok(yearIndex >= 0)
    list[year.attr.bindchange]({
      currentTarget: { dataset: { revision: year.attr['data-revision'] } },
      detail: { value: String(yearIndex) },
    })
    const june = recapNodes().find(node => node.attr?.['data-month'] === 6)
    tapMomentsControl(list, june)
    await tick()

    const cards = () => recapNodes().filter(node => node.attr?.['data-detail-scope'] === 'recap')
    const card = id => cards().find(node => node.attr['data-id'] === id)
    const dateLabel = entry => text(recapEntryDate(list, entry))
    const caption = entry => text(nodes(entry).find(node => withClass(node, 'recap-photo-placeholder')))
    const assertPreviews = () => {
      assert.deepEqual(Array.from(cards(), dateLabel), records.map(record => record.momentDate).sort((a, b) => b.localeCompare(a)))
      assert.equal(caption(card('canal')), words)
      assert.equal(caption(card('letter')), records[1].content)
      assert.equal(recapEntryImage(list, card('canal')).attr.src, imageUrl)
      assert.ok(!nodes(recapEntryTile(list, card('metro'))).some(node => withClass(node, 'recap-photo-image') || /live-photo|video/.test(node.tag)))
    }
    assert.match(text(recapFrame()), /正在更新统计，已显示当月回忆/)
    const liveCard = card('metro')
    const image = recapEntryImage(list, liveCard)
    assert.equal(image.attr.src, coverUrl)
    const healthyLabel = text(liveCard)
    dispatchCoverError(list, image)
    assertPreviews()
    const failedLabel = text(card('metro'))
    stats.reject(new Error('合成统计请求超时'))
    await tick()
    assert.match(text(recapFrame()), /统计待更新，已显示当月回忆/)

    const openFromDate = entry => {
      assert.equal(entry.tag, 'wx-button')
      assert.equal(dateLabel(entry), records.find(record => record.id === entry.attr['data-id']).momentDate)
      tapMomentsControl(list, entry)
      const destination = test.destinations.at(-1)
      assert.deepEqual(JSON.parse(new URL(destination, 'https://example.invalid').searchParams.get('filters')), { year: 2022, month: 6 })
      return test.openDetail(destination)
    }
    list.onPageScroll({ scrollTop: 480 })
    const detail = await openFromDate(card('letter'))
    const detailNodes = () => nodes(renderDetail(detail.data))
    const position = () => text(detailNodes().find(node => withClass(node, 'nav-bar__pos')))
    assert.equal(position(), '2 / 3')
    assert.equal(text(detailNodes().find(node => withClass(node, 'caption'))), records[1].content)
    const next = detailNodes().find(node => node.attr?.bindtap === 'onTapNext')
    assert.equal(next.attr.disabled, false)
    await tapMomentsControl(detail, next)
    assert.equal(position(), '3 / 3')
    assert.deepEqual(test.restoredScroll, [0], '翻到下一条后从详情页首开始')
    assert.match(text(renderDetail(detail.data)), /实况封面未能加载/)
    const live = detailNodes().find(node => /live-photo$/.test(node.tag))
    assert.ok(live)
    assert.equal(live.attr.video, video)
    assert.ok(!live.attr.cover)
    const { component, hide, detach } = test.mountLivePhoto(live.attr, detail)
    const mediaNodes = () => nodes(renderLivePhoto(component.data))
    try {
      const player = mediaNodes().find(node => withClass(node, 'live-photo'))
      assert.match(text(player), /实况/)
      assert.equal(player.attr.ariaLabel, '播放实况照片')
      const playing = component[player.attr.bindtap]()
      const cancel = mediaNodes().find(node => node.attr?.catchtap === 'cancelResolving')
      assert.equal(cancel?.tag, 'wx-button')
      assert.match(text(cancel), /加载中 · 取消/)
      assert.equal(cancel.attr['data-playback-id'], component.data.playbackId)
      motion.resolve(playSrc)
      await playing
      const nativeVideo = mediaNodes().find(node => node.tag === 'wx-video')
      assert.equal(nativeVideo.attr.src, playSrc)
      component[nativeVideo.attr.bindplay]({ currentTarget: { dataset: { playbackId: nativeVideo.attr['data-playback-id'] } } })
      assert.equal(component.data.starting, false)
      hide()
      assert.ok(!mediaNodes().some(node => node.tag === 'wx-video'))
    } finally {
      detach()
    }
    assert.deepEqual(test.detailReads, ['letter', 'metro'])
    assert.deepEqual(test.neighborReads, [['letter', { year: 2022, month: 6 }], ['metro', { year: 2022, month: 6 }]])
    const calls = test.recapCalls.length
    const beforeReturnScroll = test.restoredScroll.length
    detail.onHide()
    detail.onUnload()
    test.pages.pop()
    await list.onShow()
    await tick()
    assertPreviews()
    assert.equal(text(card('metro')), failedLabel)
    assert.match(card('metro').attr.ariaLabel, /2022-06-18，我，实况照片$/)
    assert.deepEqual([list.data.recapYear, list.data.recapMonth], [2022, 6])
    assert.deepEqual(test.restoredScroll.slice(beforeReturnScroll), [480], '返回月回顾时恢复原位置')
    assert.deepEqual(test.recapCalls.slice(calls), [['stats', 2022, 6], ['list', 2022, 6]])
    console.log(`REC262 ${JSON.stringify({ healthyLabel, failedLabel, dates: Array.from(cards(), dateLabel), original: '2 / 3', live: '3 / 3', playbackStarted: true, returnedScroll: test.restoredScroll })}`)
    assert.match(failedLabel, /实况照片/)
  },
  async '#236 canceling native share keeps the original, its month position and the recap scroll'() {
    for (const [from, hideDetail] of [['button', false], ['button', true], ['menu', true]]) {
      const readAgain = Promise.withResolvers()
      let reads = 0
      const records = ['newer', 'original', 'older'].map((id, index) => ({
        ...preview(id), content: `旧月原文 ${id}`, momentDate: `2022-06-${20 - index}`,
        tag: 'daily', images: [], createdAt: Date.parse('2026-11-01T12:00:00Z'),
      }))
      const neighbors = { prevId: 'newer', nextId: 'older', index: 2, total: 3 }
      const test = scenario({
        recordsBySpace: { space: records },
        readNeighbors: async () => ++reads === 2 && hideDetail ? readAgain.promise : neighbors,
      })
      const list = await openRecap(test)
      selectYear(list, list.data.recapYears.indexOf(2022))
      selectMonth(list, 6)
      await tick()
      const openOriginal = () => {
        const card = nodes(renderMoments(list.data)).find(node => node.attr?.['data-id'] === 'original')
        assert.equal(card.attr['data-detail-scope'], 'recap')
        tapMomentsControl(list, card)
        return test.openDetail(test.destinations.at(-1))
      }
      list.onPageScroll({ scrollTop: 620 })
      const detail = await openOriginal()
      const frame = () => nodes(renderDetail(detail.data))
      const position = () => {
        const node = frame().find(node => withClass(node, 'nav-bar__pos'))
        return node && text(node)
      }
      const nextButton = () => frame().find(node => node.attr?.bindtap === 'onTapNext')
      assert.equal(position(), '2 / 3')
      openDetailMore(detail)
      const shareButton = frame().find(node => node.attr?.openType === 'share')
      assert.equal(text(shareButton), '分享给 TA')
      assert.ok(test.shareMenus.at(-1).includes('shareAppMessage'))
      const event = from === 'menu' ? { from } : { from, target: { dataset: { momentId: shareButton.attr['data-moment-id'] } } }
      assert.equal(detail.onShareAppMessage(event).path, '/pages/moment-detail/moment-detail?id=original')
      assert.equal(position(), '2 / 3', 'opening the native share panel must keep the current original position')
      if (hideDetail) {
        detail.onHide()
        const returning = detail.onShow()
        assert.equal(position(), '2 / 3', 'keep the month position while rereading the original')
        await tick()
        assert.equal(position(), '2 / 3', 'keep the month position while rereading neighbors')
        assert.equal(nextButton().attr.disabled, true)
        await detail.onTapNext()
        assert.deepEqual(test.detailReads, ['original', 'original'])
        if (from === 'menu') {
          readAgain.reject(new Error('合成邻条请求失败'))
          await returning
          assert.equal(position(), '2 / 3', 'a transient neighbor failure must keep the last confirmed position')
          assert.equal(nextButton().attr.disabled, true)
          const retry = frame().find(node => node.attr?.bindtap === 'onRetryInteractions')
          assert.ok(retry)
          await detail[retry.attr.bindtap]()
        } else {
          readAgain.resolve(neighbors)
          await returning
        }
      }
      assert.equal(position(), '2 / 3')
      assert.equal(text(frame().find(node => withClass(node, 'caption'))), records[1].content)
      assert.equal(detail.data.nextId, 'older')
      assert.equal(nextButton().attr.disabled, false)
      const readsBeforeBack = from === 'menu' ? 3 : hideDetail ? 2 : 1
      assert.deepEqual(test.neighborReads, Array.from({ length: readsBeforeBack }, () => ['original', { year: 2022, month: 6 }]))

      detail.onUnload()
      test.pages.pop()
      await list.onShow()
      await tick()
      assert.equal(list.data.viewMode, 'recap')
      assert.equal(list.data.recapYear, 2022)
      assert.equal(list.data.recapMonth, 6)
      assert.deepEqual(test.restoredScroll, [620])
      const reopened = await openOriginal()
      assert.equal(reopened.data.item.id, 'original')
      assert.equal(reopened.data.navIndex, 2)
      assert.deepEqual(test.neighborReads.at(-1), ['original', { year: 2022, month: 6 }])
      assert.equal(test.destinations.length, 2)
    }
  },
  async '#210 moving the last early memory leaves its original recap month selected'() {
    for (const keepOlder of [true, false]) {
      const memory = (id, momentDate, authorRole = 'A') => ({
        ...preview(id), momentDate, authorRole, tag: 'daily', images: [], createdAt: Date.parse('2026-11-01T12:00:00Z'),
      })
      const original = memory('original', '2022-06-10')
      const test = scenario({ recordsBySpace: {
        space: [original, memory('unrelated-june', '2026-06-15'), ...(keepOlder ? [memory('partner-early', '2022-05-08', 'B')] : [])],
        'another-space': [memory('other-space-june', '2026-06-22', 'B'), memory('other-space-early', '2023-02-15', 'B')],
      } })
      const list = await openRecap(test)
      selectYear(list, list.data.recapYears.indexOf(2022))
      selectMonth(list, 6)
      await tick()
      const frame = () => [
      ...nodes(renderMoments(list.data)),
      ...(list.data.embeddedMapActivated && list.embeddedMap ? nodes(renderEmbeddedMap({ ...list.embeddedMap.data, ...list.embeddedMap.properties })) : []),
    ]
      const cards = () => frame().filter(node => node.attr?.['data-detail-scope'] === 'recap')
      const [card] = cards()
      assert.equal(card.attr['data-id'], original.id)
      tapMomentsControl(list, card)
      const detail = await test.openDetail(test.destinations.at(-1))
      const detailFrame = () => nodes(renderDetail(detail.data))
      const dateText = () => {
        assert.equal(detail.data.loadError, '')
        const date = detailFrame().find(node => withClass(node, 'head__date'))
        assert.ok(date, 'the detail template must show the memory date')
        return text(date)
      }
      assert.match(dateText(), /^2022年6月10日/)
      openDetailMore(detail)
      const edit = detailFrame().find(node => node.attr?.bindtap === 'onTapEdit')
      detail[edit.attr.bindtap]({ currentTarget: { dataset: {
        momentId: edit.attr['data-moment-id'], momentRevision: edit.attr['data-moment-revision'],
      } } })
      const form = await test.openCompose(test.destinations.at(-1))
      assert.equal(form.data.momentDate, '2022-06-10')
      const [picker] = datePickers(renderCompose(form.data))
      form[picker.attr.bindchange]({ detail: { value: '2026-07-20' } })
      await submitFromTemplate(form, '保存')
      assert.deepEqual(test.edits, [['original', { momentDate: '2026-07-20' }]])
      const back = nodes(renderCompose(form.data)).find(node => node.attr?.bindtap === 'onReturnAfterSave')
      await form[back.attr.bindtap]()
      assert.equal(test.pages.at(-1), detail)
      await detail.onShow()
      assert.match(dateText(), /^2026年7月20日/)
      detail.onUnload()
      test.pages.pop()
      assert.equal(test.pages.at(-1), list)

      const before = test.recapCalls.length
      await list.onShow()
      await tick()
      const returnCalls = test.recapCalls.slice(before)
      const monthCalls = (year, month) => returnCalls.filter(([, y, m]) => y === year && m === month).map(([method]) => method)
      const yearLabel = text(frame().find(node => withClass(node, 'recap-year')))
      console.log(`#210 ${keepOlder ? 'partner control' : 'last early memory'} ${yearLabel} · ${list.data.recapMonth}月` +
        ` · 2022-06=${monthCalls(2022, 6).length} · 2026-06=${monthCalls(2026, 6).length}` +
        ` · 2026-07=${monthCalls(2026, 7).length} · cards=${cards().map(node => node.attr['data-id']).join(',') || '(none)'}`)
      assert.deepEqual(monthCalls(2022, 6), ['stats', 'list'])
      assert.deepEqual(monthCalls(2026, 6), [])
      assert.deepEqual(monthCalls(2026, 7), [])
      assert.match(yearLabel, /2022 年/)
      assert.equal(list.data.recapYears[list.data[yearIndexField]], 2022)
      assert.equal(list.data.recapMonth, 6)
      assert.equal(cards().length, 0)
      assert.equal(frame().find(node => node.tag === 'wx-empty-state' && node.attr.illustration === 'stamp').attr.title, '这个月还很安静')
      const beforePull = test.recapCalls.length
      await list.onPullDownRefresh()
      assert.deepEqual(test.recapCalls.slice(beforePull), [['stats', 2022, 6], ['list', 2022, 6]])
      assert.equal(test.stoppedRefreshes, 1)
      assert.equal(list.data.recapStats.total, 0)

      if (!keepOlder) {
        test.switchSpace('another-space', 'B')
        const beforeSwitch = test.recapCalls.length
        await list.onShow()
        await tick()
        assert.deepEqual(Array.from(list.data.recapYears), [2026, 2025, 2024, 2023])
        assert.equal(list.data.recapYear, 2026)
        assert.equal(list.data.recapMonth, 6)
        assert.deepEqual(cards().map(node => node.attr['data-id']), ['other-space-june'])
        assert.ok(test.recapCalls.slice(beforeSwitch).every(([, year]) => year >= 2023))
        selectYear(list, list.data.recapYears.indexOf(2024))
        await tick()
        test.switchSpace('space', 'A')
        await list.onShow()
        await tick()
        assert.deepEqual(Array.from(list.data.recapYears), [2026, 2025, 2024])
        assert.equal(list.data.recapYear, 2024, 'a year still in the new range remains selected')
        selectYear(list, list.data.recapYears.indexOf(2026))
        selectMonth(list, 7)
        await tick()
        const [moved] = cards()
        assert.equal(moved.attr['data-id'], original.id)
        assert.equal(text(recapEntryDate(list, moved)), '2026-07-20')
      }
    }
  },
  async '#210 switching years releases the early year and a future selection falls back'() {
    let oldestYear = 2022
    const test = scenario({ oldestRecapYear: async () => oldestYear })
    const list = await openRecap(test)
    selectYear(list, list.data.recapYears.indexOf(2022))
    selectMonth(list, 6)
    await tick()
    oldestYear = 2026
    await list.onPullDownRefresh()
    assert.equal(list.data.recapYear, 2022)
    selectYear(list, list.data.recapYears.indexOf(2026))
    selectMonth(list, 7)
    await tick()
    assert.deepEqual(Array.from(list.data.recapYears), [2026, 2025, 2024])
    assert.equal(list.data.recapYears[list.data[yearIndexField]], 2026)

    test.advance(Date.parse('2025-11-20T12:00:00Z') - Date.parse('2026-11-20T12:00:00Z'))
    const before = test.recapCalls.length
    await list.onShow()
    await tick()
    assert.deepEqual(Array.from(list.data.recapYears), [2025, 2024])
    assert.equal(list.data.recapYear, 2025)
    assert.equal(list.data.recapMonth, 7)
    assert.ok(test.recapCalls.slice(before).every(([, year]) => year <= 2025))
  },
  async '#211 a space switch cannot carry an old December into the future or restore old responses'() {
    const recovered = []
    for (const outcome of ['failure', 'late']) {
      let resolveOldYear, resolveOldList, resolveNewYear
      const oldYear = new Promise(resolve => { resolveOldYear = resolve })
      const oldList = new Promise(resolve => { resolveOldList = resolve })
      const newYear = new Promise(resolve => { resolveNewYear = resolve })
      const yearCalls = []
      const test = scenario({ oldestRecapYear: id => {
        yearCalls.push(id)
        if (id === 'space') return yearCalls.length === 1 ? 2022 : oldYear
        if (outcome === 'late') return newYear
        if (yearCalls.length === 3) throw new Error('年份查询暂不可用')
        return 2023
      } })
      const oldMemory = { ...preview('old-december'), momentDate: '2022-12-20' }
      test.responses.set('2022-12', () => [oldMemory])
      const list = await openRecap(test)
      selectYear(list, list.data.recapYears.indexOf(2022))
      selectMonth(list, 12)
      await tick()
      const frame = () => [
      ...nodes(renderMoments(list.data)),
      ...(list.data.embeddedMapActivated && list.embeddedMap ? nodes(renderEmbeddedMap({ ...list.embeddedMap.data, ...list.embeddedMap.properties })) : []),
    ]
      const cards = () => frame().filter(node => node.attr?.['data-detail-scope'] === 'recap').map(node => node.attr['data-id'])
      const selection = () => text(frame().find(node => withClass(node, 'recap-album-nav__current')))
      const dateActions = () => frame().filter(node => ['onOpenRecap', 'onTapRecapCompose'].includes(node.attr?.bindtap))
      assert.deepEqual(cards(), ['old-december'])
      test.responses.set('2022-12', method => method === 'list' ? oldList : [oldMemory])
      test.markStale()
      const oldPage = list.onShow()
      await tick()
      assert.deepEqual(test.recapCalls.slice(-2), [['stats', 2022, 12], ['list', 2022, 12]])
      assert.deepEqual(yearCalls, ['space', 'space'])
      assert.deepEqual(cards(), ['old-december'])

      const monthReads = new Map()
      for (const month of [11, 12]) {
        test.responses.set(`2026-${month}`, method => {
          if (method === 'stats') return month === 11 ? [preview('new-november')] : []
          const reads = (monthReads.get(month) ?? 0) + 1
          monthReads.set(month, reads)
          if (reads === 1) return Promise.reject(new Error('列表暂不可用'))
          return month === 11 ? [preview('new-november')] : []
        })
      }
      test.switchSpace('another-space', 'B')
      const beforeSwitch = test.recapCalls.length
      await list.onShow()
      assert.deepEqual(yearCalls, ['space', 'space', 'another-space'])
      assert.deepEqual(Array.from(list.data.recapYears), [2026, 2025, 2024])
      assert.deepEqual(cards(), [])
      assert.equal(dateActions().length, 2)
      const beforeRetryDate = selection()
      const retry = frame().find(node => node.attr?.['data-part'] === 'preview')
      assert.ok(retry)
      resolveOldYear(2019)
      resolveOldList([{ ...oldMemory, id: 'late-old-december' }])
      await oldPage
      await tick()
      assert.equal(selection(), beforeRetryDate)
      assert.deepEqual(Array.from(list.data.recapYears), [2026, 2025, 2024])
      assert.deepEqual(cards(), [])
      assert.equal(dateActions().length, 2)

      await tapMomentsControl(list, retry)
      assert.equal(selection(), beforeRetryDate)
      assert.equal(frame().some(node => withClass(node, 'err-banner')), false)
      if (outcome === 'late') {
        const beforeYear = test.recapCalls.length
        resolveNewYear(2023)
        await tick()
        assert.deepEqual(Array.from(list.data.recapYears), [2026, 2025, 2024, 2023])
        assert.equal(selection(), beforeRetryDate)
        assert.equal(test.recapCalls.length, beforeYear)
      }
      const calls = test.recapCalls.slice(beforeSwitch)
      const compose = dateActions().find(node => node.attr.bindtap === 'onTapRecapCompose')
      if (compose) tapMomentsControl(list, compose)
      console.log(`#211 ${outcome} ${selection()} · 2026-11=${calls.filter(([, , m]) => m === 11).length}` +
        ` · 2026-12=${calls.filter(([, , m]) => m === 12).length} · years=${yearCalls.length}` +
        ` · cards=${cards().join(',') || '(none)'} · compose=${test.destinations.at(-1) || '(none)'}`)
      recovered.push({ selection: selection(), cards: cards(), actions: dateActions().length, destinations: test.destinations, calls })
      if (outcome === 'failure') {
        const beforePull = test.recapCalls.length
        const beforeFeed = test.feedCalls.length
        const recoveredMonth = list.data.recapMonth
        await list.onPullDownRefresh()
        assert.deepEqual(yearCalls, ['space', 'space', 'another-space', 'another-space'])
        assert.deepEqual(Array.from(list.data.recapYears), [2026, 2025, 2024, 2023])
        assert.equal(selection(), beforeRetryDate)
        assert.deepEqual(cards(), recovered.at(-1).cards)
        assert.deepEqual(test.recapCalls.slice(beforePull), [['stats', 2026, recoveredMonth], ['list', 2026, recoveredMonth]])
        assert.equal(test.feedCalls.length, beforeFeed)
      }
    }
    for (const result of recovered) {
      assert.match(result.selection, /2026 年 11 月/)
      assert.deepEqual(result.cards, ['new-november'])
      assert.equal(result.actions, 2)
      assert.deepEqual(result.destinations, ['/pages/compose/compose?recapMonth=2026-11'])
      assert.deepEqual(result.calls, [['stats', 2026, 11], ['list', 2026, 11], ['list', 2026, 11]])
    }
  },
  async '#156 saving from a populated recap refreshes the same month and only reloads timeline on return'() {
    let readTimeline = false
    let releaseTimeline
    let returnAfterSave
    const waitingTimeline = new Promise(resolve => { releaseTimeline = resolve })
    const test = scenario({
      followBackLifecycle: true,
      readFeed: () => readTimeline ? waitingTimeline : [],
      onBusinessTimerScheduled(callback, delay) {
        if (delay === 500) returnAfterSave = callback
      },
    })
    const olderMemory = { ...preview('older-memory'), momentDate: '2024-02-10' }
    test.responses.set('2024-2', () => [...test.posts.map(post => ({ ...preview('new-memory'), ...post })), olderMemory])
    const list = test.openMoments()
    await list.onShow()
    switchTo(list, 'recap')
    selectYear(list, list.data.recapYears.indexOf(2024))
    selectMonth(list, 2)
    await tick()
    const frame = nodes(renderMoments(list.data))
    const [action, ...duplicates] = frame.filter(node => node.attr?.bindtap === 'onTapRecapCompose')
    const oldMemory = frame.find(node => withClass(node, 'recap-photo-card') && node.attr['data-id'] === 'older-memory')
    const viewAll = frame.find(node => node.attr?.bindtap === 'onOpenRecap')
    assert.ok(oldMemory)
    assert.ok(viewAll)
    assert.equal(text(viewAll), '查看当月全部回忆 →')
    assert.deepEqual(duplicates, [])
    assert.equal(text(action), '补记本月')
    const readingOrder = frame.filter(node => node.attr?.bindtap === 'onTapRecapCompose' || node === oldMemory || node === viewAll)
    assert.deepEqual(readingOrder.map(node => node.attr.bindtap), ['onTapRecapCompose', 'onOpenRecap', 'onTapScene'],
      '补记和查看全部应在回忆预览卡片之前')
    list.onPageScroll({ scrollTop: 340 })
    tapMomentsControl(list, action)
    const destination = test.destinations.at(-1)
    assert.equal(destination, `${route}?recapMonth=2024-02`)
    const form = await test.openCompose(destination)
    checkRecapDate(form, '2024-02-01')
    assert.deepEqual(test.posts, [])
    assert.deepEqual(test.saves, [])
    form.onContentInput({ detail: { value: '补记' } })
    await submitFromTemplate(form, '保存')
    assert.equal(form.data.saved, true)
    readTimeline = true
    const before = test.recapCalls.length
    const feedBefore = test.feedCalls.length
    const back = nodes(renderCompose(form.data)).find(node => node.attr?.bindtap === 'onReturnAfterSave')
    assert.equal(text(back).trim(), '返回月回顾')
    assert.equal(returnAfterSave, undefined, '月回顾回执应等用户选择操作')
    try {
      await tapMomentsControl(form, back)
      await tick()
      assert.equal(test.feedCalls.length - feedBefore, 0)
      assert.deepEqual(test.recapCalls.slice(before).filter(([, year, month]) => year === 2024 && month === 2), [
        ['stats', 2024, 2], ['list', 2024, 2],
      ])
      assert.equal(list.data.recapLoading, false)
      assert.equal(list.data.recapMemories[0]?.id, 'new-memory')
      assert.equal(test.posts[0].momentDate, '2024-02-01')
      await tick()
      assert.deepEqual(test.restoredScroll, [340])
      assert.deepEqual(test.backCalls, ['pages/moments/moments'])
      assert.deepEqual(test.destinations, [destination])
      assert.equal(test.pages.at(-1), list)
      assert.equal(list.data.viewMode, 'recap')
      assert.equal(list.data.recapYear, 2024)
      assert.equal(list.data.recapMonth, 2)
      switchTo(list, 'timeline')
      await tick()
      assert.equal(test.feedCalls.length - feedBefore, 1)
    } finally {
      releaseTimeline([])
      await test.foreground
    }
  },
  async 'saving a recap link falls back to the tab when the source is absent or native back fails'() {
    for (const failBack of [false, true]) {
      const test = scenario({ failBack })
      const destination = failBack ? await test.tapRecap(2024, 2) : `${route}?recapMonth=2024-02`
      const form = await test.openCompose(destination)
      form.onContentInput({ detail: { value: '补记' } })
      await form.onSubmit()
      const back = nodes(renderCompose(form.data)).find(node => node.attr?.bindtap === 'onReturnAfterSave')
      await tapMomentsControl(form, back)
      assert.deepEqual(test.backCalls, failBack ? ['pages/moments/moments'] : [])
      assert.equal(test.destinations.at(-1), '/pages/moments/moments')
      assert.equal(form.data.returnFailed, false)
    }
  },
  async '第422轮：整月补记跨月发布，查看后返回原月原位置'() {
    const original = { ...preview('round422-original'), momentDate: '2024-02-10' }
    const records = [original]
    const h = scenario({ followBackLifecycle: true, recordsBySpace: { space: records }, publishMoment(post) {
      const record = { ...preview('round422/new'), ...post }
      records.push(record)
      return record
    }, onNavigate(options) {
      if (options.url.startsWith('/pages/moment-detail/')) options.success({ errMsg: 'navigateTo:ok' })
    } })
    const destination = await h.tapRecap(2024, 2)
    const list = h.pages.at(-1)
    list.onPageScroll({ scrollTop: 428 })
    const form = await h.openCompose(destination)
    const picker = checkRecapDate(form, '2024-02-01')
    form[picker.attr.bindchange]({ detail: { value: '2024-01-14' } })
    assert.equal(h.toasts.at(-1), '日期不在可选范围内，请重新选择')
    checkRecapDate(form, '2024-02-01')
    form[picker.attr.bindchange]({ detail: { value: '2024-03-02' } })
    checkRecapDate(form, '2024-03-02')
    form.onContentInput({ detail: { value: '跨月补记正文' } })
    const control = handler => nodes(renderCompose(form.data)).find(node => node.attr?.bindtap === handler)
    const monthReadStart = h.recapCalls.length
    const feedReadStart = h.feedCalls.length
    await submitFromTemplate(form, '保存')
    assert.match(text(renderCompose(form.data)), /回忆日期 · 2024-03-02/)
    assert.deepEqual(h.destinations, [destination])
    await tapMomentsControl(form, control('onViewSavedPublish'))
    const detailUrl = '/pages/moment-detail/moment-detail?id=round422%2Fnew'
    assert.equal(h.destinations.at(-1), detailUrl)
    const detail = await h.openDetail(h.destinations.at(-1))
    assert.match(text(renderDetail(detail.data)), /跨月补记正文/)
    await h.nativeBack()
    await h.foreground
    assert.equal(h.pages.at(-1), form)
    assert.equal(text(control('onReturnAfterSave')).trim(), '返回月回顾')
    assert.deepEqual(h.recapCalls.slice(monthReadStart), [])
    assert.deepEqual(h.feedCalls.slice(feedReadStart), [])
    assert.deepEqual(h.detailReads, ['round422/new'])
    await tapMomentsControl(form, control('onReturnAfterSave'))
    await h.foreground
    await tick()
    assert.equal(h.pages.at(-1), list)
    assert.deepEqual([list.data.viewMode, list.data.recapYear, list.data.recapMonth, h.restoredScroll.at(-1)], ['recap', 2024, 2, 428])
    assert.deepEqual(Array.from(list.data.recapMemories, memory => memory.id), [original.id])
    assert.deepEqual(h.recapCalls.slice(monthReadStart), [
      ['stats', 2024, 2], ['list', 2024, 2],
      ['stats', 2024, 1], ['list', 2024, 1],
    ])
    assert.equal(h.feedCalls.length - feedReadStart, 0)
    assert.deepEqual(h.posts.map(post => post.momentDate), ['2024-03-02'])
    await selectMonth(list, 3)
    await tick()
    assert.deepEqual(Array.from(list.data.recapMemories, memory => memory.id), ['round422/new'])
    assert.match(text(renderMoments(list.data)), /跨月补记正文/)
    console.log('原路径：保存后返回发起月（恢复 scrollTop=428），再点归属月，共 2 次操作')
  },
  async '第423轮：跨月回执一步打开实际归属月'() {
    for (const savedYear of [2024, 2025]) {
      const records = []
      const h = scenario({ followBackLifecycle: true, recordsBySpace: { space: records }, publishMoment(post) {
        const record = { ...preview('round423-new'), ...post, momentDate: `${savedYear}-03-02` }
        records.push(record)
        return record
      } })
      const destination = await h.tapRecap(2024, 2)
      const list = h.pages.at(-1)
      list.onPageScroll({ scrollTop: 428 })
      const form = await h.openCompose(destination)
      const picker = checkRecapDate(form, '2024-02-01')
      form[picker.attr.bindchange]({ detail: { value: '2024-03-02' } })
      form.onContentInput({ detail: { value: '归属月份以保存结果为准' } })
      await submitFromTemplate(form, '保存')
      const controls = nodes(renderCompose(form.data))
      const openMonth = controls.find(node => node.attr?.bindtap === 'onOpenSavedRecapMonth')
      assert.equal(text(openMonth).trim(), `查看 ${savedYear}-03 月回顾`)
      assert.equal(text(controls.find(node => node.attr?.bindtap === 'onReturnAfterSave')).trim(), '返回月回顾')
      const monthReadStart = h.recapCalls.length
      await tapMomentsControl(form, openMonth)
      await h.foreground
      await tick()
      assert.equal(h.pages.at(-1), list)
      assert.deepEqual(h.backCalls, ['pages/moments/moments'])
      assert.deepEqual(h.destinations, [destination])
      assert.deepEqual([list.data.viewMode, list.data.recapYear, list.data.recapMonth, h.restoredScroll.at(-1)], ['recap', savedYear, 3, 0])
      assert.match(text(renderMoments(list.data)), /归属月份以保存结果为准/)
      assert.deepEqual(h.recapCalls.slice(monthReadStart, monthReadStart + 2), [['stats', savedYear, 3], ['list', savedYear, 3]])
      assert.equal(h.posts.length, 1)
      assert.deepEqual(h.detailReads, [])
    }
    console.log('新路径：回执点归属月 1 次，直接显示保存结果归属月及新回忆，覆盖同年和跨年')
  },
  async '第424轮：归属月首读失败后直达预览之外的新回忆并原位返回'() {
    const records = Array.from({ length: 24 }, (_, index) => ({ ...preview(`existing-${index}`), momentDate: '2024-03-20' }))
    const savedId = 'round424/new'
    const h = scenario({ followBackLifecycle: true, recordsBySpace: { space: records }, publishMoment(post) {
      const record = { ...preview(savedId), ...post }
      records.push(record)
      return record
    }, onNavigate(options) {
      if (options.url.startsWith('/pages/moment-detail/')) options.success({ errMsg: 'navigateTo:ok' })
    } })
    const form = await h.openCompose(await h.tapRecap(2024, 2))
    const picker = checkRecapDate(form, '2024-02-01')
    form[picker.attr.bindchange]({ detail: { value: '2024-03-02' } })
    form.onContentInput({ detail: { value: '这条早于月回顾的首屏预览' } })
    await submitFromTemplate(form, '保存')
    h.responses.set('2024-3', () => { throw new Error('synthetic first month read failed') })
    await tapMomentsControl(form, nodes(renderCompose(form.data)).find(node => node.attr?.bindtap === 'onOpenSavedRecapMonth'))
    await h.foreground
    const list = h.pages.at(-1)
    const find = handler => nodes(renderMoments(list.data)).find(node => node.attr?.bindtap === handler)
    assert.deepEqual([list.data.recapYear, list.data.recapMonth], [2024, 3])
    const retry = find('onRetrySecondary')
    assert.ok(retry, '实际归属月首读失败时显示原有重试入口')
    assert.equal(find('onOpenRecapSavedMemory'), undefined)
    h.responses.delete('2024-3')
    const readsBeforeRetry = h.recapCalls.length
    await tapMomentsControl(list, retry)
    await tick()
    assert.equal(list.data.secondaryError, '')
    const recoveredReads = h.recapCalls.slice(readsBeforeRetry).filter(([, year, month]) => year === 2024 && month === 3)
    assert.deepEqual(recoveredReads.slice(0, 2).map(([method]) => method), ['stats', 'list'])
    assert.ok(!list.data.recapMemories.some(memory => memory.id === savedId), '较早的补记确实未进入有限预览')
    const open = find('onOpenRecapSavedMemory')
    console.log(`归属月恢复后新回忆直达入口=${Number(Boolean(open))}`)
    assert.ok(open, '归属月恢复后应有直达刚保存回忆的入口')
    assert.equal(text(open).trim(), '查看刚保存的回忆')
    list.onPageScroll({ scrollTop: 386 })
    await tapMomentsControl(list, open)
    const detail = await h.openDetail(h.destinations.at(-1))
    assert.match(text(renderDetail(detail.data)), /这条早于月回顾的首屏预览/)
    await h.nativeBack()
    await h.foreground
    await tick()
    assert.equal(h.pages.at(-1), list)
    assert.deepEqual([list.data.recapYear, list.data.recapMonth, h.restoredScroll.at(-1)], [2024, 3, 386])
    assert.ok(find('onOpenRecapSavedMemory'))
    assert.deepEqual(h.detailReads, [savedId])
    assert.equal(h.posts.length, 1)
    await selectMonth(list, 4)
    await tick()
    await tapMomentsControl(list, open)
    assert.equal(find('onOpenRecapSavedMemory'), undefined)
    await selectMonth(list, 3)
    await tick()
    assert.equal(find('onOpenRecapSavedMemory'), undefined)
    assert.equal(h.destinations.filter(url => url.startsWith('/pages/moment-detail/')).length, 1)
  },
  async 'historical empty recap submits into the selected year and month by default'() {
    const test = scenario()
    const destination = await test.tapRecap(2024, 2)
    assert.equal(destination, `${route}?recapMonth=2024-02`)
    const form = await test.openCompose(destination)
    assert.equal(form.data.momentDate, '2024-02-01')
    assert.equal(form.data.momentDateLabel, '2024年2月1日')
    form.onContentInput({ detail: { value: '补记' } })
    await form.onSubmit()
    assert.equal(test.posts[0].momentDate, '2024-02-01')
    const controls = nodes(renderCompose(form.data))
    assert.ok(controls.some(node => node.attr?.bindtap === 'onReturnAfterSave'))
    assert.ok(!controls.some(node => node.attr?.bindtap === 'onOpenSavedRecapMonth'))
  },
  async 'the start date clips the month and the real date picker can change it'() {
    const test = scenario({ startDate: '2024-02-29' })
    const form = await test.openCompose(await test.tapRecap(2024, 2))
    assert.equal(form.data.momentDate, '2024-02-29')
    assert.equal(form.data.minMomentDate, '2024-02-29')
    const picker = checkRecapDate(form, '2024-02-29')
    form[picker.attr.bindchange]({ detail: { value: '2024-03-02' } })
    checkRecapDate(form, '2024-03-02')
    assert.equal(form.data.momentDateLabel, '2024年3月2日')
    form.onContentInput({ detail: { value: '改过日期的补记' } })
    await form.onSubmit()
    assert.equal(test.posts[0].momentDate, '2024-03-02')
  },
  async '#49 months before the start date or after UTC+8 today hide the compose entry'() {
    const test = scenario({ startDate: '2024-02-29', now: '2026-10-31T15:59:59Z', tz: 'Asia/Tokyo' })
    const renderedNotes = () => nodes(renderMoments(test.pages.at(-1).data))
      .filter(node => withClass(node, 'recap-compose-note')).map(text)
    assert.equal(await test.tapRecap(2024, 1), undefined)
    assert.deepEqual(renderedNotes(), ['本月早于「在一起」开始日，无法补记。若有未发草稿，可从首页「记录」继续。'])
    assert.equal(await test.tapRecap(2026, 11), undefined)
    assert.deepEqual(renderedNotes(), ['本月还没到，暂不能补记。'])
    assert.deepEqual(test.destinations, [])
    assert.deepEqual(test.toasts, [])
    test.responses.set('2026-11', () => [preview('future-month-record')])
    assert.equal(await test.tapRecap(2026, 11), undefined)
    assert.equal(test.pages.at(-1).data.recapStats.total, 1)
    assert.deepEqual(renderedNotes(), ['本月还没到，暂不能补记。'])
    assert.deepEqual(test.destinations, [])
  },
  async 'the selected month opens at UTC+8 midnight even when the device is still in the previous month'() {
    const test = scenario({ now: '2026-10-31T16:00:00Z', tz: 'America/Los_Angeles' })
    test.responses.set('2026-11', () => [{ ...preview('current-month-record'), momentDate: '2026-11-01' }])
    const destination = await test.tapRecap(2026, 11)
    assert.equal(destination, `${route}?recapMonth=2026-11`)
    const current = await test.openCompose(destination)
    checkRecapDate(current, '2026-11-01')
    assert.equal(current.data.maxMomentDate, '2026-11-01')
    assert.equal(current.data.momentDate, '2026-11-01')
    assert.equal(current.data.momentDateLabel, '今天')
  },
  async 'ordinary compose and a recap in the current month keep today as the default'() {
    const test = scenario()
    const [, tap] = momentsWxml.match(/<empty-state\b[^>]*action-text="记一条"[^>]*bind:action="(\w+)"/)
    test.openMoments()[tap]()
    assert.deepEqual(test.destinations, [route])
    assert.equal((await test.openCompose(route)).data.momentDate, '2026-11-20')
    assert.equal((await test.openCompose(await test.tapRecap(2026, 11))).data.momentDate, '2026-11-20')
  },
  async 'direct compose links with invalid or out-of-range months fall back to the ordinary default'() {
    const test = scenario({ startDate: '2024-02-29', now: '2026-10-31T15:59:59Z', tz: 'Asia/Tokyo' })
    for (const month of ['', '0999-02', '2024-2', '2024-00', '2024-13', '2024-02-01', '2024-02\n', '2024-01', '2026-11']) {
      const form = await test.openCompose(`${route}?recapMonth=${encodeURIComponent(month)}`)
      assert.equal(form.data.maxMomentDate, '2026-10-31')
      assert.equal(form.data.momentDate, '2026-10-31', `unexpected date from ${JSON.stringify(month)}`)
    }
  },
  async '#156 a recap preserves the old date and request ID for every cross-month draft state'() {
    for (const state of crossMonthDraftStates) {
      const draft = { requestId: 'saved-request', content: '未完成的发布', tagSelected: 'travel', momentDate: '2025-09-08',
        location: '', locationFull: null, images: [], livePhotos: [], video: '', videoCover: '', voice: null, ...state }
      const drafts = { '': draft }
      const test = scenario({ drafts })
      test.responses.set('2026-11', () => [{ ...preview('another-memory'), momentDate: '2026-11-10' }])
      const form = await test.openCompose(await test.tapRecap(2026, 11))
      const tree = renderCompose(form.data)
      assert.match(text(tree), /旧稿的回忆日期是 2025-09-08/)
      assert.match(text(tree), /本次补记的默认日期是 2026-11-20/)
      assert.deepEqual(datePickers(tree), [])
      const cancelled = submitFromTemplate(form, '新建本月草稿')
      test.modals.at(-1).success({ confirm: false })
      await cancelled
      assert.deepEqual(drafts[''], draft)
      assert.deepEqual(test.draftClears, [])
      await submitFromTemplate(form, '继续旧稿')

      const picker = checkRecapDate(form, draft.momentDate, !!(state.pendingResult || state.existingMomentId))
      assert.equal(form.data.momentDateLabel, '2025年9月8日')
      assert.equal(form.data.content, draft.content)
      assert.equal(form.requestId, draft.requestId)
      for (const [key, value] of Object.entries(state)) assert.equal(form.data[key], value)
      assert.deepEqual(test.draftReads, ['', ''])
      assert.deepEqual(test.saves, [])
      assert.deepEqual(test.posts, [])
      if (state.pendingResult) {
        form[picker.attr.bindchange]({ detail: { value: '2026-11-20' } })
        checkRecapDate(form, draft.momentDate, true)
        assert.match(text(renderCompose(form.data)), /保存结果待确认/)
      }
      if (state.publishCorrection) assert.match(text(renderCompose(form.data)), /再次保存会先确认发布结果/)
      if (state.existingMomentId) {
        await submitFromTemplate(form, '查看已发布回忆')
        assert.equal(test.destinations.at(-1), '/pages/moment-detail/moment-detail?id=published-record')
        assert.deepEqual(test.posts, [])
      } else {
        await submitFromTemplate(form, state.pendingResult ? '查询保存结果' : '保存')
        assert.deepEqual(test.posts.map(({ requestId, momentDate }) => [requestId, momentDate]), [[draft.requestId, draft.momentDate]])
      }
    }
  },
  async 'continuing a cross-month draft ignores an old save wait after a same-space account round trip'() {
    const { test, form, draft, drafts, pauseSave } = await openCrossMonthDraft()
    checkCrossMonthChoice(form)
    const pending = pauseSave()
    const continuing = submitFromTemplate(form, '继续旧稿')
    checkCrossMonthChoice(form)
    switchAccountAndBack(test)
    pending.resolve()
    await continuing

    assert.equal(form.requestId, 'new-request', 'the old tap must not apply the stored request ID')
    checkCrossMonthChoice(form)
    assert.deepEqual(test.draftReads, [''])
    assert.deepEqual(test.toasts, [])
    assert.deepEqual(test.saves, [])
    assert.deepEqual(test.draftClears, [])
    assert.equal(drafts[''], draft)

    await submitFromTemplate(form, '继续旧稿')
    checkRecapDate(form, draft.momentDate)
    assert.equal(form.requestId, draft.requestId)
    assert.equal(form.data.content, draft.content)
  },
  async 'continuing a cross-month draft ignores an old failure after a same-space account round trip'() {
    const { test, form, pauseSave } = await openCrossMonthDraft()
    const pending = pauseSave()
    const continuing = submitFromTemplate(form, '继续旧稿')
    switchAccountAndBack(test)
    pending.reject(new Error('save wait failed'))
    await continuing

    checkCrossMonthChoice(form)
    assert.deepEqual(test.draftReads, [''])
    assert.deepEqual(test.toasts, [])
    assert.equal(form.data.draftReadFailed, false)
  },
  async 'continuing a cross-month draft ignores a save wait across hide and show'() {
    const { test, form, draft, pauseSave } = await openCrossMonthDraft()
    const pending = pauseSave()
    const continuing = submitFromTemplate(form, '继续旧稿')
    form.onHide()
    await form.onShow()
    pending.resolve()
    await continuing

    checkCrossMonthChoice(form)
    assert.deepEqual(test.draftReads, [''])
    assert.deepEqual(test.toasts, [])
    assert.deepEqual(test.saves, [])
    await submitFromTemplate(form, '继续旧稿')
    assert.equal(form.requestId, draft.requestId)
  },
  async 'continuing a changed cross-month draft asks again before loading the replacement'() {
    const { test, form, draft, drafts, pauseSave } = await openCrossMonthDraft()
    const pending = pauseSave()
    const continuing = submitFromTemplate(form, '继续旧稿')
    const replacement = { ...draft, content: '十月草稿', momentDate: '2026-10-08' }
    drafts[''] = replacement
    pending.resolve()
    await continuing

    checkCrossMonthChoice(form, replacement.momentDate)
    assert.deepEqual(test.toasts, [])
    assert.deepEqual(test.saves, [])
    assert.deepEqual(test.draftClears, [])
    await submitFromTemplate(form, '继续旧稿')
    checkRecapDate(form, replacement.momentDate)
    assert.equal(form.data.content, replacement.content)
  },
  async 'a current cross-month draft read failure offers retry without applying the old draft'() {
    const { test, form, draft, drafts } = await openCrossMonthDraft()
    Object.defineProperty(drafts, '', { get() { throw new Error('storage read failed') }, configurable: true })
    await submitFromTemplate(form, '继续旧稿')

    assert.equal(form.data.draftReadFailed, true)
    assert.equal(form.requestId, 'new-request')
    assert.equal(form.data.content, '')
    assert.deepEqual(test.toasts, [])
    assert.deepEqual(test.saves, [])
    assert.deepEqual(test.draftClears, [])
    Object.defineProperty(drafts, '', { value: draft, writable: true, enumerable: true })
    await submitFromTemplate(form, '重新读取')
    checkCrossMonthChoice(form)
  },
  async 'a cross-month start-new confirmation from before an account round trip cannot discard the draft'() {
    const { test, form, draft, drafts } = await openCrossMonthDraft()
    const starting = submitFromTemplate(form, '新建本月草稿')
    switchAccountAndBack(test)
    test.modals.at(-1).success({ confirm: true })
    await starting

    checkCrossMonthChoice(form)
    assert.equal(drafts[''], draft)
    assert.deepEqual(test.draftClears, [])
    assert.deepEqual(test.toasts, [])
  },
  async 'cross-month recap can start a blank draft in the month being viewed after confirmation'() {
    for (const state of crossMonthDraftStates) {
      const draft = { requestId: 'previous-month', content: '九月旧稿', tagSelected: 'travel', momentDate: '2026-09-08',
        location: '', locationFull: null, images: [], video: '', videoCover: '', livePhotos: [], voice: null, ...state }
      const drafts = { '': structuredClone(draft) }
      const test = scenario({ drafts })
      const form = await test.openCompose(await test.tapRecap(2026, 11))
      assert.match(text(renderCompose(form.data)), /旧稿的回忆日期是 2026-09-08/)
      const start = () => submitFromTemplate(form, '新建本月草稿')
      const cancelled = start()
      assert.match(test.modals.at(-1).content, /原草稿会保留/)
      test.modals.at(-1).success({ confirm: false })
      await cancelled
      assert.deepEqual(drafts[''], draft)
      assert.deepEqual(test.draftClears, [])
      assert.deepEqual(test.saves, [])
      assert.deepEqual(test.posts, [])

      const confirmed = start()
      test.modals.at(-1).success({ confirm: true })
      await confirmed
      checkRecapDate(form, '2026-11-20')
      assert.equal(form.data.content, '')
      assert.equal(form.data.tagSelected, '')
      assert.notEqual(form.requestId, draft.requestId)
      assert.deepEqual(drafts[''], draft)
      const field = nodes(renderCompose(form.data)).find(node => node.tag === 'wx-textarea')
      form[field.attr.bindinput]({ detail: { value: '十一月新稿' } })
      await submitFromTemplate(form, '保存')
      assert.deepEqual(test.posts.map(({ requestId, momentDate, content }) => [requestId, momentDate, content]),
        [['new-request', '2026-11-20', '十一月新稿']])
    }
  },
  async 'editing ignores the recap month and restores the edit draft for that record'() {
    const { content, momentDate } = savedMoment
    const base = { content, momentDate, tagSelected: 'daily', locationFull: null }
    const draft = { ...base, editBase: base, requestId: 'edit-request', tagSelected: 'travel' }
    const test = scenario({ drafts: { record: draft } })
    const destination = await test.tapRecap(2024, 2)
    const separator = destination.includes('?') ? '&' : '?'
    const form = await test.openCompose(`${destination}${separator}id=record`)
    assert.equal(form.data.editing, true)
    assert.equal(form.data.momentDate, momentDate)
    assert.equal(form.data.momentDateLabel, '2025年6月10日')
    assert.deepEqual(test.draftReads, ['record'])
    await form.onSubmit()
    assert.deepEqual(test.edits, [['record', { tag: 'travel' }]])
    assert.deepEqual(test.posts, [])
  },
}

for (const [part, expected] of [
  ['stats', ['stats']], ['preview', ['list']], ['banner', ['stats', 'list']], ['same-day', ['pair']],
]) {
  cases[`第123轮：${part} 重试只接受当前可见期的控件，保留在途请求`] = async () => {
    const pending = Promise.withResolvers()
    let failing = true
    const test = scenario({ recapStatsResponse: async (year, month, requested, pairing) => {
      if (typeof pairing === 'object') {
        if (failing) return { sameDayStatus: 'incomplete' }
        await pending.promise
        return { sameDayStatus: 'complete', sameDay: [] }
      }
      return {
        recapCandidates: { month: `${year}-${month}`, version: 1, pairs: [] },
        ...(requested ? { sameDayStatus: part === 'same-day' && failing ? 'incomplete' : 'complete', sameDay: [] } : {}),
      }
    } })
    test.responses.set('2026-11', async method => {
      if (expected.includes(method)) {
        if (failing) throw new Error('synthetic month failure')
        await pending.promise
      }
      return [preview('november')]
    })
    const list = await openRecap(test)
    const control = () => nodes(renderMoments(list.data)).find(node => {
      if (part === 'same-day') return node.attr?.bindtap === 'onRetryRecapSameDay'
      if (part === 'banner') return node.attr?.bindtap === 'onRetrySecondary' && withClass(node, 'err-banner')
      return node.attr?.['data-part'] === part
    })
    const novemberReads = () => test.recapCalls.filter(([, year, month]) => year === 2026 && month === 11)
    const loading = () => part === 'same-day' ? list.data.recapSameDayLoading : list.data.recapLoading
    const oldControl = control()
    assert.ok(oldControl, 'the original failure exposes a retry control')

    if (part === 'same-day') {
      selectMonth(list, 10)
      await tick()
      selectMonth(list, 11)
      await tick()
      assert.ok(control(), 'November still has the same cached pairing failure')
      const beforeReturnTap = novemberReads().length
      tapMomentsControl(list, oldControl)
      await tick()
      assert.equal(novemberReads().length - beforeReturnTap, 0, 'the control from before the month round trip must do nothing')
    }
    const oldForegroundControl = control()
    list.onHide()
    const beforeHiddenTap = novemberReads().length
    tapMomentsControl(list, oldForegroundControl)
    await tick()
    assert.equal(novemberReads().length - beforeHiddenTap, 0, 'an event delivered while hidden must do nothing')
    assert.equal(loading(), false)

    await list.onShow()
    const currentControl = control()
    assert.ok(currentControl)
    const beforeForegroundTap = novemberReads().length
    tapMomentsControl(list, oldForegroundControl)
    await tick()
    assert.equal(novemberReads().length - beforeForegroundTap, 0, 'a queued control from before hiding must do nothing after return')

    failing = false
    const done = tapMomentsControl(list, currentControl)
    await tick()
    assert.deepEqual(novemberReads().slice(beforeForegroundTap).map(([method]) => method), expected)
    assert.equal(loading(), true)
    tapMomentsControl(list, currentControl)
    await tick()
    assert.deepEqual(novemberReads().slice(beforeForegroundTap).map(([method]) => method), expected)
    assert.equal(loading(), true)

    list.onHide()
    const foreground = list.onShow()
    await tick()
    assert.ok(loading(), 'returning to the foreground keeps the request in flight')
    const beforeReceipt = novemberReads().length
    pending.resolve()
    await Promise.all([done, foreground])
    await tick()
    assert.equal(novemberReads().length, beforeReceipt)
    assert.equal(loading(), false)
    assert.equal(control(), undefined)
    assert.equal(list.data.recapMonth, 11)
    assert.equal(list.data.recapStats.total, 1)
    assert.equal(list.data.recapStats.sameDayStatus, 'complete')
    assert.deepEqual(Array.from(list.data.recapMemories, item => item.id), ['november'])
  }
}

for (const [part, method, sibling] of [['stats', 'stats', 'preview'], ['preview', 'list', 'stats']]) {
  cases[`第124轮：重试 ${part} 时保留另一分项的错误`] = async () => {
    const pending = Promise.withResolvers()
    let retried = false
    const test = scenario()
    test.responses.set('2026-11', async read => {
      if (!retried || read !== method) throw new Error(`synthetic ${read} failure`)
      await pending.promise
      return [preview('november')]
    })
    const list = await openRecap(test)
    const render = () => renderMoments(list.data)
    const control = target => nodes(render()).find(node => node.attr?.['data-part'] === target)
    const siblingError = sibling === 'preview' ? /预览待更新/ : /统计待更新/
    const ownError = part === 'preview' ? /预览待更新/ : /统计待更新/
    assert.match(text(render()), siblingError)
    assert.match(text(render()), ownError)
    const before = test.recapCalls.length
    retried = true
    const done = tapMomentsControl(list, control(part))
    await tick()
    const during = text(render())
    const remainingControl = control(sibling)
    pending.resolve()
    await done
    assert.deepEqual(test.recapCalls.slice(before), [[method, 2026, 11]])
    assert.match(text(render()), siblingError)
    assert.doesNotMatch(text(render()), ownError)
    assert.match(during, siblingError, 'the sibling failure stays visible while the selected retry is pending')
    assert.doesNotMatch(during, ownError)
    assert.ok(remainingControl?.attr.disabled, 'the sibling retry stays visible and waits for the active retry')
    assert.ok(!control(sibling)?.attr.disabled, 'the sibling retry is available after handoff')
  }
}

cases['第124轮：预览失败与重试不把已确认的同日回忆标成旧结果'] = async () => {
  const pending = Promise.withResolvers()
  let retried = false
  const a = preview('same-day-a')
  const b = { ...preview('same-day-b'), authorRole: 'B' }
  const test = scenario({ recapStatsResponse: async (_year, _month, requested) => requested ? {
    sameDayStatus: 'complete', sameDay: [{ date: a.momentDate, a, b }],
  } : {} })
  test.responses.set('2026-11', async method => {
    if (method === 'list') {
      if (!retried) throw new Error('synthetic preview failure')
      await pending.promise
    }
    return [a, b]
  })
  const list = await openRecap(test)
  const render = () => renderMoments(list.data)
  const sameDay = () => nodes(render()).filter(node =>
    withClass(node, 'recap-same-day__group') || withClass(node, 'recap-same-day-status')).map(text).join('')
  const failed = sameDay()
  assert.match(failed, /same-day-a/)
  assert.match(text(render()), /预览待更新/)
  const control = nodes(render()).find(node => node.attr?.['data-part'] === 'preview')
  const before = test.recapCalls.length
  retried = true
  const done = tapMomentsControl(list, control)
  await tick()
  const during = sameDay()
  pending.resolve()
  await done
  assert.deepEqual(test.recapCalls.slice(before), [['list', 2026, 11]])
  assert.match(during, /same-day-a/)
  assert.doesNotMatch(failed, /以下为上次结果/, 'a preview failure leaves the confirmed same-day result current')
  assert.doesNotMatch(during, /以下为上次结果/, 'a preview-only retry leaves the confirmed same-day result current')
  assert.doesNotMatch(sameDay(), /以下为上次结果/)
}

for (const outcome of ['same version', 'changed version', 'same version after expiry']) {
  cases[`第125轮：下拉与同日回执交接 ${outcome}`] = async () => {
    const statsReceipt = Promise.withResolvers()
    const oldReceipt = Promise.withResolvers()
    const newReceipt = Promise.withResolvers()
    const oldItems = [preview('old-a'), { ...preview('old-b'), authorRole: 'B' }]
    const newItems = [preview('new-a'), { ...preview('new-b'), authorRole: 'B' }]
    const date = oldItems[0].momentDate
    const sameDay = ([a, b]) => [{ date, a, b }]
    const candidates = (version, items) => ({ month: '2026-11', version, pairs: [[date, ...items.map(item => item.id)]] })
    const changed = outcome === 'changed version'
    const expired = outcome === 'same version after expiry'
    const version = changed ? 2 : 1
    const items = changed ? newItems : oldItems
    let phase = 'open'
    const pairVersions = []
    const test = scenario({
      async readMonthPage({ year, month }) {
        test.recapCalls.push(['list', year, month])
        return month === 11 ? { items: phase === 'pull' ? items : oldItems, total: 2, timelineVersion: phase === 'pull' ? version : 1 } :
          { items: [], total: 0, timelineVersion: 1 }
      },
      async recapStatsResponse(_year, month, requested, pairing) {
        if (month !== 11) return {}
        if (typeof pairing === 'object') {
          pairVersions.push(pairing.version)
          return pairVersions.length === 1 ? oldReceipt.promise : newReceipt.promise
        }
        if (phase === 'pull') {
          await statsReceipt.promise
          assert.equal(requested, false, 'the month refresh delegates same-day originals to the in-flight read')
          return { total: 2, countA: 1, countB: 1, recapCandidates: candidates(version, items) }
        }
        return { total: 2, countA: 1, countB: 1, recapCandidates: candidates(1, oldItems),
          ...(phase === 'open' ? { sameDayStatus: 'complete', sameDay: sameDay(oldItems) } : { sameDayStatus: 'incomplete' }) }
      },
    })
    const list = await openRecap(test)
    const controls = recapRetryControls(list)
    const status = () => text(renderMoments(list.data)).includes('正在更新同日回忆')
    phase = 'fail'
    await list.onPullDownRefresh()
    assert.deepEqual(controls.pairIds(), ['old-a', 'old-b'])
    const retry = controls.pairing()
    assert.ok(retry)
    const beforeReads = test.recapCalls.length
    const beforeStops = test.stoppedRefreshes
    if (expired) test.advance(14999)
    const pairing = tapMomentsControl(list, retry)
    phase = 'pull'
    const pull = list.onPullDownRefresh()
    await tick()
    if (expired) test.advance(1)
    statsReceipt.resolve()
    await tick()
    const sample = () => ({ ids: controls.pairIds(), updating: status(), stops: test.stoppedRefreshes - beforeStops })
    const afterMonth = sample()
    oldReceipt.resolve(changed ? { recapCandidatesChanged: true, sameDayStatus: 'incomplete' } :
      { sameDayStatus: 'complete', sameDay: sameDay(oldItems) })
    await tick()
    const afterOld = sample()
    newReceipt.resolve({ sameDayStatus: 'complete', sameDay: sameDay(items) })
    await Promise.all([pairing, pull])
    await tick()
    const reads = test.recapCalls.slice(beforeReads).filter(([, , month]) => month === 11).map(([method]) => method)
    const observed = { afterMonth, afterOld, final: sample(), pairVersions, reads }
    console.log(`round 125 ${outcome}: ${JSON.stringify(observed)}`)
    assert.deepEqual(observed, {
      afterMonth: { ids: changed ? [] : ['old-a', 'old-b'], updating: true, stops: 0 },
      afterOld: { ids: changed ? [] : ['old-a', 'old-b'], updating: changed, stops: changed ? 0 : 1 },
      final: { ids: items.map(item => item.id), updating: false, stops: 1 },
      pairVersions: changed ? [1, 2] : [1], reads: changed ? ['pair', 'stats', 'list', 'pair'] : ['pair', 'stats', 'list'],
    })
    assert.equal(controls.banner(), undefined)
    assert.equal(controls.pairing(), undefined)
  }
}

for (const exit of ['switch month during statistics', 'switch view during same-day read', 'open month timeline', 'hide during same-day read']) {
  cases[`第126轮：离开回顾下拉时结束原生指示器 ${exit}`] = async () => {
    const novemberStats = Promise.withResolvers()
    const novemberPair = Promise.withResolvers()
    const octoberStats = Promise.withResolvers()
    const nov = [preview('nov-a'), { ...preview('nov-b'), authorRole: 'B' }]
    const oct = { ...preview('oct-a'), momentDate: '2026-10-20' }
    const candidates = { month: '2026-11', version: 1, pairs: [[nov[0].momentDate, ...nov.map(item => item.id)]] }
    const sameDay = [{ date: nov[0].momentDate, a: nov[0], b: nov[1] }]
    let phase = 'open'
    const test = scenario({
      async readMonthPage({ year, month }) {
        test.recapCalls.push(['list', year, month])
        const items = month === 11 ? nov : month === 10 ? [oct] : []
        return { items, total: items.length }
      },
      async recapStatsResponse(_year, month, _requested, pairing) {
        if (month === 10) {
          if (phase === 'next pull') await octoberStats.promise
          return { total: 1, countA: 1, sameDayStatus: 'complete', sameDay: [] }
        }
        if (month !== 11) return {}
        if (typeof pairing === 'object') return novemberPair.promise
        if (phase === 'old pull') await novemberStats.promise
        return { total: 2, countA: 1, countB: 1, recapCandidates: candidates,
          ...(phase === 'fail' ? { sameDayStatus: 'incomplete' } : phase === 'open' ? { sameDayStatus: 'complete', sameDay } : {}) }
      },
    })
    const list = await openRecap(test)
    const controls = recapRetryControls(list)
    phase = 'fail'
    await list.onPullDownRefresh()
    const retry = controls.pairing()
    assert.ok(retry)
    const pairing = tapMomentsControl(list, retry)
    const beforeStops = test.stoppedRefreshes
    const stops = () => test.stoppedRefreshes - beforeStops
    phase = 'old pull'
    const oldPull = list.onPullDownRefresh()
    await tick()
    if (exit !== 'switch month during statistics') {
      novemberStats.resolve()
      await tick()
      assert.match(text(renderMoments(list.data)), /正在更新同日回忆/)
    }
    const beforeExit = stops()
    if (exit === 'switch month during statistics') selectMonth(list, 10)
    else if (exit === 'switch view during same-day read') switchTo(list, 'timeline')
    else if (exit === 'open month timeline') {
      const openMonth = nodes(renderMoments(list.data)).find(node => node.attr?.bindtap === 'onOpenRecap')
      tapMomentsControl(list, openMonth)
      assert.deepEqual([list.data.viewMode, list.data.dateMonth], ['timeline', 11])
    } else list.onHide()
    await tick()
    const afterExit = stops()
    if (list.data.viewMode === 'timeline') switchTo(list, 'recap')
    else if (exit === 'hide during same-day read') await list.onShow()
    if (list.data.recapMonth !== 10) selectMonth(list, 10)
    await tick()
    assert.deepEqual(list.data.recapMemories.map(item => item.id), ['oct-a'])

    phase = 'next pull'
    const nextPull = list.onPullDownRefresh()
    await tick()
    assert.equal(list.data.recapLoading, true)
    novemberStats.resolve()
    novemberPair.resolve({ sameDayStatus: 'complete', sameDay })
    await Promise.all([pairing, oldPull])
    const afterOld = stops()
    assert.equal(list.data.recapLoading, true)
    assert.deepEqual(list.data.recapMemories.map(item => item.id), ['oct-a'])
    octoberStats.resolve()
    await nextPull
    const observed = { beforeExit, afterExit, afterOld, final: stops() }
    console.log(`round 126 ${exit}: ${JSON.stringify(observed)}`)
    assert.deepEqual(observed, { beforeExit: 0, afterExit: 1, afterOld: 1, final: 2 })
    assert.equal(list.data.recapLoading, false)
    assert.deepEqual(list.data.recapMemories.map(item => item.id), ['oct-a'])
  }
}

cases['第127轮：跨月切回时区分缓存预览和新返回的预览'] = async () => {
  const initialStats = Promise.withResolvers()
  const stats = Promise.withResolvers()
  const newPreview = Promise.withResolvers()
  const october = { ...preview('october'), momentDate: '2026-10-20' }
  const test = scenario({ recordsBySpace: { space: [october] } })
  test.responses.set('2026-11', method => method === 'stats' ? initialStats.promise : [preview('november-cached')])
  const list = await openRecap(test)
  const frame = () => renderMoments(list.data)
  const cards = () => nodes(frame()).filter(node => withClass(node, 'recap-photo-card')).map(node => node.attr['data-id'])
  assert.deepEqual(cards(), ['november-cached'])
  assert.match(text(frame()), /正在更新统计，已显示当月回忆/)
  initialStats.reject(new Error('synthetic statistics failure'))
  await tick()
  assert.equal(list.data.recapStats, null)
  assert.match(text(frame()), /统计待更新/)

  test.responses.set('2026-11', method => method === 'stats' ? stats.promise : newPreview.promise)
  const before = test.recapCalls.length
  selectMonth(list, 10)
  assert.equal(list.data.recapMonth, 10)
  selectMonth(list, 11)
  await tick()
  const during = { cards: cards(), cache: text(frame()).includes('正在翻看这一月…'),
    fresh: text(frame()).includes('正在更新统计，已显示当月回忆') }
  const recovered = [preview('november-recovered')]
  newPreview.resolve(recovered)
  stats.resolve(recovered)
  await tick()
  const final = { cards: cards(), total: list.data.recapStats?.total, banner: Boolean(recapRetryControls(list).banner()) }
  const reads = test.recapCalls.slice(before).filter(([, , month]) => month === 11).map(([method]) => method)
  console.log(`round 127 preview source: ${JSON.stringify({ during, final, reads })}`)
  assert.deepEqual(final, { cards: ['november-recovered'], total: 1, banner: false })
  assert.deepEqual(reads, ['stats', 'list'])
  assert.deepEqual(during, { cards: ['november-cached'], cache: true, fresh: false })
}

for (const [part, method, sibling, siblingMethod] of [['stats', 'stats', 'preview', 'list'], ['preview', 'list', 'stats', 'stats']]) {
  cases[`第127轮：切回 ${part} 重试时延续另一项的失败和重试入口`] = async () => {
    const pending = Promise.withResolvers()
    const october = { ...preview('october'), momentDate: '2026-10-20' }
    const items = [preview('november')]
    const test = scenario({ recordsBySpace: { space: [october, ...items] } })
    const list = await openRecap(test)
    const controls = recapRetryControls(list)
    test.responses.set('2026-11', read => { throw new Error(`synthetic ${read} failure`) })
    await list.onPullDownRefresh()
    const staleSibling = controls.part(sibling)
    assert.ok(staleSibling)
    test.responses.set('2026-11', read => read === method ? pending.promise : items)
    const start = test.recapCalls.length
    const retry = tapMomentsControl(list, controls.part(part))
    const failure = sibling === 'preview' ? '预览待更新' : '统计待更新'
    const progress = part === 'stats' ? '正在重试统计…' : '正在重试预览…'
    const visible = () => ({ month: list.data.recapMonth,
      cards: nodes(renderMoments(list.data)).filter(node => withClass(node, 'recap-photo-card')).map(node => node.attr['data-id']),
      failure: Boolean(controls.banner() && text(controls.banner()).includes(failure)),
      progress: Boolean(controls.banner() && text(controls.banner()).includes(progress)),
      siblingDisabled: controls.part(sibling)?.attr.disabled ?? null })
    const beforeLeaving = visible()
    selectMonth(list, 10)
    const otherMonth = visible()
    selectMonth(list, 11)
    await tick()
    const afterReturning = visible()
    pending.resolve(items)
    await retry
    await tick()
    const afterReceipt = visible()
    tapMomentsControl(list, staleSibling)
    await tick()
    const reads = () => test.recapCalls.slice(start).filter(([, , month]) => month === 11).map(([read]) => read)
    const afterStale = reads()
    await tapMomentsControl(list, controls.part(sibling))
    await tick()
    const final = visible()
    console.log(`round 127 pending ${part}: ${JSON.stringify({ beforeLeaving, otherMonth, afterReturning, afterReceipt, afterStale, final, reads: reads() })}`)
    const pendingFrame = { month: 11, cards: ['november'], failure: true, progress: true, siblingDisabled: true }
    assert.deepEqual(beforeLeaving, pendingFrame)
    assert.deepEqual(otherMonth, { month: 10, cards: ['october'], failure: false, progress: false, siblingDisabled: null })
    assert.deepEqual(afterReceipt, { ...pendingFrame, progress: false, siblingDisabled: false })
    assert.deepEqual(afterStale, [method])
    assert.deepEqual(final, { month: 11, cards: ['november'], failure: false, progress: false, siblingDisabled: null })
    assert.deepEqual(reads(), [method, siblingMethod])
    assert.deepEqual(afterReturning, pendingFrame)
  }
}

for (const change of ['新增回忆', '同数量新版', '同日回忆待重试']) {
  cases[`第128轮：下拉接续预览重试，恢复${change}`] = async () => {
    const pageReceipt = Promise.withResolvers()
    const statsReceipt = Promise.withResolvers()
    const original = [preview('old-a'), { ...preview('old-b'), authorRole: 'B' }]
    const added = change === '新增回忆'
    const sameDayFailed = change === '同日回忆待重试'
    const current = sameDayFailed ? original : [preview('new-a'), original[1], ...(added ? [preview('added')] : [])]
    const version = sameDayFailed ? 1 : 2
    const date = original[0].momentDate
    const recapStats = (items, version) => ({ total: items.length, countA: items.length - 1, countB: 1,
      recapCandidates: { month: '2026-11', version, pairs: [[date, items[0].id, items[1].id]] },
      sameDayStatus: 'complete', sameDay: [{ date, a: items[0], b: items[1] }] })
    let phase = 'open'
    const test = scenario({
      recordsBySpace: { space: original },
      async readMonthPage({ year, month }) {
        test.recapCalls.push(['list', year, month])
        if (month !== 11) return { items: [], total: 0, timelineVersion: 1 }
        if (phase === 'fail') throw new Error('synthetic preview failure')
        if (phase === 'recover') { await pageReceipt.promise; return { items: current, total: current.length, timelineVersion: version } }
        return { items: original, total: original.length, timelineVersion: 1 }
      },
      async recapStatsResponse(_year, month, requested) {
        if (month !== 11) return {}
        if (phase === 'recover') {
          await statsReceipt.promise
          assert.equal(requested, true)
          return recapStats(current, version)
        }
        const stats = recapStats(original, 1)
        return phase === 'fail' && sameDayFailed ? { ...stats, sameDayStatus: 'incomplete', sameDay: [] } : stats
      },
    })
    const list = await openRecap(test)
    const controls = recapRetryControls(list)
    phase = 'fail'
    await list.onPullDownRefresh()
    assert.ok(controls.part('preview'))
    assert.equal(controls.part('stats'), undefined)
    assert.equal(Boolean(controls.pairing()), sameDayFailed)

    phase = 'recover'
    const start = test.recapCalls.length
    const beforeStops = test.stoppedRefreshes
    const reads = () => test.recapCalls.slice(start).filter(([, , month]) => month === 11).map(([method]) => method)
    const sample = () => {
      const frame = nodes(renderMoments(list.data))
      return {
        cards: frame.filter(node => withClass(node, 'recap-photo-card')).map(node => node.attr['data-id']),
        total: text(frame.find(node => withClass(node, 'recap-metric__value'))),
        sameDay: controls.pairIds(), pairingRetry: Boolean(controls.pairing()), error: Boolean(controls.banner()),
        stops: test.stoppedRefreshes - beforeStops,
      }
    }
    const retry = tapMomentsControl(list, controls.part('preview'))
    assert.deepEqual(reads(), ['list'])
    const pull = list.onPullDownRefresh()
    pageReceipt.resolve()
    await tick()
    const beforeStats = { reads: reads(), stops: test.stoppedRefreshes - beforeStops }
    statsReceipt.resolve()
    await Promise.all([pull, retry])
    await tick()
    const final = sample()
    console.log(`round 128 ${change}: ${JSON.stringify({ beforeStats, final, reads: reads() })}`)
    assert.deepEqual(final, { cards: current.map(item => item.id), total: String(current.length),
      sameDay: current.slice(0, 2).map(item => item.id), pairingRetry: false, error: false, stops: 1 })
    assert.deepEqual(beforeStats, { reads: ['list', 'stats'], stops: 0 })
    assert.deepEqual(reads(), ['list', 'stats'])
  }
}

for (const newVersion of [false, true]) {
  cases[`第129轮：下拉接续委托同日读取的统计重试（${newVersion ? '新版候选' : '原版本失败'}）`] = async () => {
    const statsReceipt = Promise.withResolvers()
    const firstPair = Promise.withResolvers()
    const nextPair = Promise.withResolvers()
    const original = [preview('old-a'), { ...preview('old-b'), authorRole: 'B' }]
    const current = newVersion ? [preview('new-a'), original[1]] : original
    const date = original[0].momentDate
    const version = newVersion ? 2 : 1
    const candidates = (items, version) => ({ month: '2026-11', version, pairs: [[date, items[0].id, items[1].id]] })
    const completePair = items => ({ sameDayStatus: 'complete', sameDay: [{ date, a: items[0], b: items[1] }] })
    let phase = 'open'
    const pairVersions = []
    const test = scenario({
      recordsBySpace: { space: original },
      async readMonthPage({ year, month }) {
        test.recapCalls.push(['list', year, month])
        if (month !== 11) return { items: [], total: 0 }
        return { items: phase === 'recover' ? current : original, total: 2, timelineVersion: phase === 'recover' ? version : 1 }
      },
      async recapStatsResponse(_year, month, requested, pairing) {
        if (month !== 11) return {}
        if (typeof pairing === 'object') {
          pairVersions.push(pairing.version)
          return pairVersions.length === 1 ? firstPair.promise : nextPair.promise
        }
        if (phase === 'fail stats') throw new Error('synthetic stats failure')
        if (phase === 'recover') {
          assert.equal(requested, false, 'the statistics retry delegates to the original pairing read')
          await statsReceipt.promise
          return { recapCandidates: candidates(current, version) }
        }
        return { recapCandidates: candidates(original, 1),
          ...(phase === 'fail same-day' ? { sameDayStatus: 'incomplete' } : completePair(original)) }
      },
    })
    const list = await openRecap(test)
    const controls = recapRetryControls(list)
    phase = 'fail same-day'
    await list.onPullDownRefresh()
    phase = 'fail stats'
    await list.onPullDownRefresh()
    const start = test.recapCalls.length
    const beforeStops = test.stoppedRefreshes
    const pairing = tapMomentsControl(list, controls.pairing())
    phase = 'recover'
    const retry = tapMomentsControl(list, controls.part('stats'))
    firstPair.resolve(newVersion ? completePair(original) : { sameDayStatus: 'incomplete' })
    await pairing
    const pull = list.onPullDownRefresh()
    statsReceipt.resolve()
    await tick()
    const sample = () => {
      const retry = controls.pairing()
      return { ids: controls.pairIds(), stops: test.stoppedRefreshes - beforeStops,
        updating: text(renderMoments(list.data)).includes('正在更新同日回忆'), retryEnabled: Boolean(retry && !retry.attr.disabled) }
    }
    const beforePair = sample()
    nextPair.resolve(completePair(current))
    await Promise.all([pull, retry])
    await tick()
    const final = sample()
    const reads = test.recapCalls.slice(start).filter(([, , month]) => month === 11).map(([method]) => method)
    console.log(`round 129 stats ${version}: ${JSON.stringify({ beforePair, final, reads, pairVersions })}`)
    assert.equal(controls.banner(), undefined)
    assert.equal(controls.pairing(), undefined)
    assert.deepEqual({ beforePair, final, reads, pairVersions }, {
      beforePair: { ids: newVersion ? [] : original.map(item => item.id), stops: 0, updating: true, retryEnabled: false },
      final: { ids: current.map(item => item.id), stops: 1, updating: false, retryEnabled: false },
      reads: ['pair', 'stats', 'list', 'pair'], pairVersions: [1, version],
    })
  }
}

cases['第129轮：预览补读统计在途时二次下拉复用同一刷新'] = async () => {
  const pageReceipt = Promise.withResolvers()
  const statsReceipt = Promise.withResolvers()
  const original = [preview('old-a'), { ...preview('old-b'), authorRole: 'B' }]
  const current = [preview('new-a'), original[1]]
  const stats = version => ({
    recapCandidates: { month: '2026-11', version, pairs: [] }, sameDayStatus: 'complete', sameDay: [],
  })
  let phase = 'open'
  let previewReads = 0
  const test = scenario({
    recordsBySpace: { space: original },
    async readMonthPage({ year, month }) {
      test.recapCalls.push(['list', year, month])
      if (month !== 11) return { items: [], total: 0 }
      if (phase === 'fail') throw new Error('synthetic preview failure')
      if (phase === 'recover' && ++previewReads === 1) return pageReceipt.promise
      return { items: original, total: 2, timelineVersion: 1 }
    },
    async recapStatsResponse(_year, month) {
      if (month !== 11) return {}
      if (phase === 'recover') {
        await statsReceipt.promise
        return stats(2)
      }
      return stats(1)
    },
  })
  const list = await openRecap(test)
  const controls = recapRetryControls(list)
  phase = 'fail'
  await list.onPullDownRefresh()
  const start = test.recapCalls.length
  const beforeStops = test.stoppedRefreshes
  const reads = () => test.recapCalls.slice(start).filter(([, , month]) => month === 11).map(([method]) => method)
  phase = 'recover'
  const retry = tapMomentsControl(list, controls.part('preview'))
  const first = list.onPullDownRefresh()
  pageReceipt.resolve({ items: current, total: 2, timelineVersion: 2 })
  await tick()
  assert.deepEqual(reads(), ['list', 'stats'])
  const second = list.onPullDownRefresh()
  await tick()
  const inFlight = { reads: reads(), stops: test.stoppedRefreshes - beforeStops }
  statsReceipt.resolve()
  await Promise.all([retry, first, second])
  const cards = nodes(renderMoments(list.data)).filter(node => withClass(node, 'recap-photo-card')).map(node => node.attr['data-id'])
  const final = { cards, conflict: Boolean(controls.banner()), reads: reads(), stops: test.stoppedRefreshes - beforeStops }
  console.log(`round 129 second pull: ${JSON.stringify({ inFlight, final })}`)
  assert.deepEqual({ inFlight, final }, {
    inFlight: { reads: ['list', 'stats'], stops: 0 },
    final: { cards: current.map(item => item.id), conflict: false, reads: ['list', 'stats'], stops: 1 },
  })
}

for (const empty of [false, true]) {
  cases[`第130轮：${empty ? '空月新版与再次下拉' : '同数量新版与单项重试'}在补读统计失败后恢复`] = async () => {
    const previewReceipt = Promise.withResolvers()
    const statsReceipt = Promise.withResolvers()
    const original = [preview('old-a'), { ...preview('old-b'), authorRole: 'B' }]
    const current = empty ? [] : [preview('new-a'), { ...preview('new-b'), authorRole: 'B' }]
    const date = original[0].momentDate
    const stats = (items, version) => ({
      total: items.length, countA: items.length ? 1 : 0, countB: items.length ? 1 : 0,
      recapCandidates: { month: '2026-11', version, pairs: items.length ? [[date, items[0].id, items[1].id]] : [] },
      sameDayStatus: 'complete', sameDay: items.length ? [{ date, a: items[0], b: items[1] }] : [],
    })
    let phase = 'open'
    const test = scenario({
      recordsBySpace: { space: original },
      async readMonthPage({ year, month }) {
        test.recapCalls.push(['list', year, month])
        if (month !== 11) return { items: [], total: 0 }
        if (phase === 'preview-fails') throw new Error('synthetic preview failure')
        if (phase === 'stats-fails') await previewReceipt.promise
        const items = phase === 'open' ? original : current
        return { items, total: items.length, timelineVersion: phase === 'open' ? 1 : 2 }
      },
      async recapStatsResponse(_year, month, requested) {
        if (month !== 11) return {}
        if (phase === 'stats-fails') await statsReceipt.promise
        if (phase === 'recovered') return requested ? stats(current, 2) : { ...stats(current, 2), sameDayStatus: 'unrequested', sameDay: [] }
        return stats(original, 1)
      },
    })
    const list = await openRecap(test)
    const controls = recapRetryControls(list)
    phase = 'preview-fails'
    await list.onPullDownRefresh()
    assert.ok(controls.part('preview'))
    assert.deepEqual(controls.pairIds(), original.map(item => item.id))
    const start = test.recapCalls.length
    const stops = test.stoppedRefreshes
    const reads = () => test.recapCalls.slice(start).filter(([, , month]) => month === 11).map(([method]) => method)
    const sample = () => {
      const tree = renderMoments(list.data)
      const frame = nodes(tree)
      const cover = frame.find(node => node.attr?.['data-key'] === '2026-11' && withClass(node, 'recap-cover'))
      const content = node => node ? text(node) : ''
      return {
        cards: frame.filter(node => withClass(node, 'recap-photo-card')).map(node => node.attr['data-id']),
        total: content(frame.find(node => withClass(node, 'recap-metric__value'))),
        coverTotal: content(nodes(cover).find(node => withClass(node, 'recap-cover__number'))),
        sameDay: controls.pairIds(),
        staleSameDay: /以下为上次结果/.test(text(tree)),
        empty: /这个月还很安静/.test(text(tree)),
        error: content(controls.banner()),
        statsRetry: Boolean(controls.part('stats') && !controls.part('stats').attr.disabled),
        previewRetry: Boolean(controls.part('preview')),
        reads: reads(), stops: test.stoppedRefreshes - stops,
      }
    }
    phase = 'stats-fails'
    const retryPreview = tapMomentsControl(list, controls.part('preview'))
    const pull = list.onPullDownRefresh()
    previewReceipt.resolve()
    await tick()
    assert.deepEqual(reads(), ['list', 'stats'])
    assert.equal(test.stoppedRefreshes - stops, 0)
    statsReceipt.reject(new Error('synthetic statistics failure'))
    await Promise.all([retryPreview, pull])
    const failed = sample()
    phase = 'recovered'
    if (empty) await list.onPullDownRefresh()
    else await tapMomentsControl(list, controls.part('stats'))
    const recovered = sample()
    console.log(`round 130 ${empty ? 'confirmed empty' : 'same total'}: ${JSON.stringify({ failed, recovered })}`)
    const { error, ...failedState } = failed
    assert.match(error, /统计待更新/)
    assert.deepEqual({ ...failedState, duplicateVersionPrompt: /本月回忆有更新，请重试/.test(error) }, {
      cards: current.map(item => item.id), total: empty ? '' : '2', coverTotal: empty ? '0' : '2',
      sameDay: empty ? [] : original.map(item => item.id), staleSameDay: !empty, empty: false,
      duplicateVersionPrompt: false, statsRetry: true, previewRetry: false, reads: ['list', 'stats'], stops: 1,
    })
    assert.deepEqual(recovered, {
      cards: current.map(item => item.id), total: empty ? '' : '2', coverTotal: empty ? '0' : '2',
      sameDay: current.map(item => item.id), staleSameDay: false, empty,
      error: '', statsRetry: false, previewRetry: false,
      reads: empty ? ['list', 'stats', 'stats', 'list'] : ['list', 'stats', 'stats'], stops: empty ? 2 : 1,
    })
  }
}

for (const handoff of [
  '补读失败后切回空月', '离开前已失败并切回空月', '预览迟到后接续补读', '横滑切回时预览先于切换延时返回', '切回在途补读后下拉',
]) {
  cases[`第131轮：${handoff}`] = async () => {
    const previewReceipt = Promise.withResolvers()
    const statsReceipt = Promise.withResolvers()
    const returnReceipt = Promise.withResolvers()
    const failsBeforeLeaving = handoff === '离开前已失败并切回空月'
    const empty = handoff === '补读失败后切回空月' || failsBeforeLeaving
    const swipeBack = handoff === '横滑切回时预览先于切换延时返回'
    const previewPending = swipeBack || handoff === '预览迟到后接续补读'
    const original = [preview('old-a'), { ...preview('old-b'), authorRole: 'B' }]
    const current = empty ? [] : [preview('new-a'), { ...preview('new-b'), authorRole: 'B' }]
    const october = { ...preview('october'), momentDate: '2026-10-20' }
    const date = original[0].momentDate
    const summary = (items, version, requested) => ({
      total: items.length, countA: items.length ? 1 : 0, countB: items.length ? 1 : 0,
      recapCandidates: { month: '2026-11', version, pairs: items.length ? [[date, items[0].id, items[1].id]] : [] },
      sameDayStatus: requested ? 'complete' : 'unrequested',
      sameDay: requested && items.length ? [{ date, a: items[0], b: items[1] }] : [],
    })
    let phase = 'open'
    let previewReads = 0
    let statsReads = 0
    const test = scenario({
      recordsBySpace: { space: [october, ...original] },
      async readMonthPage({ year, month }) {
        test.recapCalls.push(['list', year, month])
        if (month === 10) return { items: [october], total: 1 }
        if (month !== 11) return { items: [], total: 0 }
        if (phase === 'preview-fails') throw new Error('synthetic preview failure')
        if (phase === 'handoff' && ++previewReads === 1) {
          await previewReceipt.promise
          return { items: current, total: current.length, timelineVersion: 2 }
        }
        // A redundant preview can return an older response while the newer statistics are still in flight.
        return { items: original, total: original.length, timelineVersion: 1 }
      },
      async recapStatsResponse(_year, month, requested, candidates) {
        if (month !== 11) return {}
        if (typeof candidates === 'object') return summary(current, 2, true)
        if (phase === 'handoff' && ++statsReads === 1) {
          await statsReceipt.promise
          if (empty) throw new Error('synthetic supplement failure')
        } else if (empty && phase === 'handoff') {
          await returnReceipt.promise
          throw new Error('synthetic return failure')
        }
        return phase === 'open' || phase === 'preview-fails' ? summary(original, 1, requested) : summary(current, 2, requested)
      },
    })
    const list = await openRecap(test)
    const controls = recapRetryControls(list)
    phase = 'preview-fails'
    await list.onPullDownRefresh()
    const priorPreviewButton = controls.part('preview')
    const start = test.recapCalls.length
    const stops = test.stoppedRefreshes
    const reads = () => test.recapCalls.slice(start).filter(([, , month]) => month === 11).map(([method]) => method)
    const sample = () => {
      const tree = renderMoments(list.data)
      const banner = controls.banner()
      return {
        cards: nodes(tree).filter(node => withClass(node, 'recap-photo-card')).map(node => node.attr['data-id']),
        sameDay: controls.pairIds(),
        statsError: Boolean(banner && text(banner).includes('统计待更新')),
        conflict: Boolean(banner && text(banner).includes('本月回忆有更新，请重试')),
        statsDisabled: controls.part('stats')?.attr.disabled ?? null,
        empty: /这个月还很安静/.test(text(tree)),
        stops: test.stoppedRefreshes - stops,
        reads: reads(),
      }
    }
    phase = 'handoff'
    const retryPreview = tapMomentsControl(list, priorPreviewButton)
    const firstPull = list.onPullDownRefresh()
    if (!previewPending) {
      previewReceipt.resolve()
      await tick()
      assert.deepEqual(reads(), ['list', 'stats'])
    }
    let staleStatsButton
    if (failsBeforeLeaving) {
      statsReceipt.resolve()
      await Promise.all([retryPreview, firstPull])
      staleStatsButton = controls.part('stats')
      assert.ok(staleStatsButton)
    }
    selectMonth(list, 10)
    await tick()
    assert.deepEqual(sample().cards, [october.id])
    assert.equal(sample().stops, 1)
    const readsInOctober = reads()
    if (empty && !failsBeforeLeaving) {
      statsReceipt.resolve()
      await Promise.all([retryPreview, firstPull])
      assert.deepEqual(sample().cards, [october.id])
      assert.equal(sample().statsError, false)
    }
    if (swipeBack) {
      const album = nodes(renderMoments(list.data)).find(node => node.tag === 'wx-swiper' && withClass(node, 'recap-album'))
      const currentItemId = '2026-11'
      const slides = nodes(album).filter(node => node.tag === 'wx-swiper-item')
      list[album.attr.bindchange]({
        currentTarget: { dataset: { revision: album.attr['data-revision'] } },
        detail: { current: slides.findIndex(node => node.attr.itemId === currentItemId), currentItemId, source: 'touch' },
      })
    } else {
      selectMonth(list, 11)
    }
    previewReceipt.resolve()
    await tick()
    const returned = sample()
    let secondPull
    if (handoff === '切回在途补读后下拉') {
      secondPull = list.onPullDownRefresh()
      await tick()
    }
    const waiting = sample()
    statsReceipt.resolve()
    returnReceipt.resolve()
    await Promise.all([retryPreview, firstPull, secondPull])
    await tick()
    const settled = sample()
    if (empty) {
      phase = 'recovered'
      await tapMomentsControl(list, staleStatsButton ?? priorPreviewButton)
      const retry = controls.part('stats')
      assert.ok(retry && !retry.attr.disabled)
      await tapMomentsControl(list, retry)
      await tick()
    }
    const final = sample()
    console.log(`round 131 ${handoff}: ${JSON.stringify({ readsInOctober, returned, waiting, settled, final })}`)
    const sharedReads = ['list', 'stats']
    if (empty) {
      assert.deepEqual(readsInOctober, sharedReads)
      assert.deepEqual(returned, { cards: [], sameDay: [], statsError: true, conflict: false,
        statsDisabled: true, empty: false, stops: 1, reads: [...sharedReads, 'stats'] })
      assert.deepEqual(settled, { ...returned, statsDisabled: false })
      assert.deepEqual(final, { cards: [], sameDay: [], statsError: false, conflict: false,
        statsDisabled: null, empty: true, stops: 1, reads: [...sharedReads, 'stats', 'stats'] })
    } else {
      assert.deepEqual(waiting.reads, sharedReads)
      assert.equal(waiting.stops, 1)
      assert.deepEqual(final, { cards: current.map(item => item.id), sameDay: current.map(item => item.id),
        statsError: false, conflict: false, statsDisabled: null, empty: false, stops: secondPull ? 2 : 1, reads: sharedReads })
    }
  }
}

for (const handoff of ['月份按钮', '横滑', '补读成功后切回', '补读失败后切回回顾视图', '切回后旧同日回执迟到']) {
  cases[`第132轮：${handoff}`] = async () => {
    const previewReceipt = Promise.withResolvers()
    const statsReceipt = Promise.withResolvers()
    const returnReceipt = Promise.withResolvers()
    const pairingReceipt = Promise.withResolvers()
    const viewReturn = handoff === '补读失败后切回回顾视图'
    const statsFirst = handoff === '补读成功后切回'
    const stalePairing = handoff === '切回后旧同日回执迟到'
    const returnAfterStats = viewReturn || statsFirst
    const original = [preview('old-a'), { ...preview('old-b'), authorRole: 'B' }]
    const current = viewReturn ? [] : [preview('new-a'), { ...preview('new-b'), authorRole: 'B' }, preview('new-extra')]
    const october = { ...preview('october'), momentDate: '2026-10-20' }
    const date = original[0].momentDate
    const summary = (items, version, status) => ({
      total: items.length, countA: Math.max(0, items.length - 1), countB: items.length ? 1 : 0,
      recapCandidates: { month: '2026-11', version, pairs: items.length ? [[date, items[0].id, items[1].id]] : [] },
      sameDayStatus: status,
      sameDay: status === 'complete' && items.length ? [{ date, a: items[0], b: items[1] }] : [],
    })
    let phase = 'open'
    let previewReads = 0
    let statsReads = 0
    const pairVersions = []
    const test = scenario({
      recordsBySpace: { space: [october, ...original] },
      async readMonthPage({ year, month }) {
        test.recapCalls.push(['list', year, month])
        if (month === 10) return { items: [october], total: 1 }
        if (month !== 11) return { items: [], total: 0 }
        if (phase === 'preview-fails') throw new Error('synthetic preview failure')
        if (phase === 'handoff' && ++previewReads === 1) {
          await previewReceipt.promise
          return { items: current, total: current.length, timelineVersion: 2 }
        }
        return { items: original, total: original.length, timelineVersion: 1 }
      },
      async recapStatsResponse(_year, month, requested, candidates) {
        if (month !== 11) return {}
        if (typeof candidates === 'object') {
          pairVersions.push(candidates.version)
          if (candidates.version === 1) await pairingReceipt.promise
          const items = candidates.version === 1 ? original : current
          return { sameDayStatus: 'complete', sameDay: [{ date, a: items[0], b: items[1] }] }
        }
        if (phase !== 'handoff') {
          const status = stalePairing && phase === 'preview-fails' ? 'incomplete' : 'complete'
          return summary(original, 1, requested ? status : 'unrequested')
        }
        if (++statsReads === 1) {
          await statsReceipt.promise
          if (viewReturn) throw new Error('synthetic supplement failure off view')
        } else if (viewReturn) {
          await returnReceipt.promise
        }
        return summary(current, 2, requested ? (statsFirst ? 'incomplete' : 'complete') : 'unrequested')
      },
    })
    const list = await openRecap(test)
    const controls = recapRetryControls(list)
    const frame = () => [
      ...nodes(renderMoments(list.data)),
      ...(list.data.embeddedMapActivated && list.embeddedMap ? nodes(renderEmbeddedMap({ ...list.embeddedMap.data, ...list.embeddedMap.properties })) : []),
    ]
    const tab = mode => tapMomentsControl(list, frame().find(node =>
      node.attr?.bindtap === 'onSwitchView' && node.attr['data-mode'] === mode))
    const sample = () => {
      const banner = controls.banner()
      return {
        cards: frame().filter(node => withClass(node, 'recap-photo-card')).map(node => node.attr['data-id']),
        sameDay: controls.pairIds(),
        total: list.data.recapStats?.total ?? null,
        conflict: Boolean(banner && text(banner).includes('本月回忆有更新，请重试')),
        statsError: Boolean(banner && text(banner).includes('统计待更新')),
        statsRetryDisabled: controls.part('stats')?.attr.disabled ?? null,
        sameDayRetry: Boolean(controls.pairing() && !controls.pairing().attr.disabled),
      }
    }
    phase = 'preview-fails'
    await list.onPullDownRefresh()
    assert.ok(controls.part('preview'))
    assert.deepEqual(sample().sameDay, original.map(item => item.id))
    const start = test.recapCalls.length
    const stops = test.stoppedRefreshes
    const reads = () => test.recapCalls.slice(start).filter(([, , month]) => month === 11).map(([method]) => method)
    phase = 'handoff'
    const pairing = stalePairing ? tapMomentsControl(list, controls.pairing()) : undefined
    const retryPreview = tapMomentsControl(list, controls.part('preview'))
    const pull = list.onPullDownRefresh()
    if (viewReturn) tab('timeline')
    else selectMonth(list, 10)
    await tick()
    assert.deepEqual(sample().cards, viewReturn ? [] : [october.id])
    assert.equal(test.stoppedRefreshes - stops, 1)
    previewReceipt.resolve()
    await tick()
    const offMonthReads = reads()
    assert.deepEqual(sample().cards, viewReturn ? [] : [october.id])
    assert.equal(sample().statsError, false)
    if (returnAfterStats) {
      statsReceipt.resolve()
      await Promise.all([retryPreview, pull])
      assert.deepEqual(sample().cards, viewReturn ? [] : [october.id])
      assert.equal(sample().statsError, false)
    }
    if (viewReturn) tab('recap')
    else if (handoff === '横滑') {
      const album = frame().find(node => node.tag === 'wx-swiper' && withClass(node, 'recap-album'))
      const currentItemId = '2026-11'
      const slides = nodes(album).filter(node => node.tag === 'wx-swiper-item')
      list[album.attr.bindchange]({
        currentTarget: { dataset: { revision: album.attr['data-revision'] } },
        detail: { current: slides.findIndex(node => node.attr.itemId === currentItemId), currentItemId, source: 'touch' },
      })
    } else selectMonth(list, 11)
    await tick()
    const returned = sample()
    pairingReceipt.resolve()
    await pairing
    const afterOldPairing = sample()
    statsReceipt.resolve()
    returnReceipt.resolve()
    await Promise.all([retryPreview, pull])
    await tick()
    const settled = sample()
    if (statsFirst && controls.pairing()) await tapMomentsControl(list, controls.pairing())
    const final = sample()
    console.log(`round 132 ${handoff}: ${JSON.stringify({ offMonthReads, returned, afterOldPairing, settled, final, reads: reads(), pairVersions })}`)
    const currentIds = current.map(item => item.id)
    const sharedReads = [...(stalePairing ? ['pair'] : []), 'list', 'stats']
    assert.deepEqual(offMonthReads, sharedReads, 'the pulled preview starts one statistics follow-up while off-month')
    assert.deepEqual(returned.cards, currentIds)
    assert.deepEqual(returned.sameDay, [])
    assert.deepEqual(afterOldPairing.sameDay, [], 'an older candidate cannot restore cards during the statistics follow-up')
    assert.equal(returned.conflict, false)
    assert.equal(returned.statsError, viewReturn)
    assert.equal(returned.statsRetryDisabled, viewReturn ? true : null)
    assert.equal(settled.sameDayRetry, statsFirst)
    assert.deepEqual(final, {
      cards: currentIds, sameDay: currentIds.slice(0, 2), total: current.length,
      conflict: false, statsError: false, statsRetryDisabled: null, sameDayRetry: false,
    })
    assert.deepEqual(reads(), [...sharedReads, ...(viewReturn ? ['stats'] : statsFirst || stalePairing ? ['pair'] : [])])
    assert.deepEqual(pairVersions, stalePairing ? [1, 2] : statsFirst ? [2] : [])
    assert.equal(test.stoppedRefreshes - stops, 1)
  }
}

for (const entry of ['详情页返回后统计失败', '回顾视图接续预览重试', '切月接续预览重试且统计失败', '详情页返回后旧同日读取仍在途']) {
  cases[`第133轮：${entry}时恢复过期同日候选`] = async () => {
    const staleRead = entry === '详情页返回后旧同日读取仍在途'
    const fromDetail = staleRead || entry === '详情页返回后统计失败'
    const fromTab = entry === '回顾视图接续预览重试'
    const fails = !staleRead && !fromTab
    const previewReceipt = Promise.withResolvers()
    const statsReceipt = Promise.withResolvers()
    const oldPairReceipt = Promise.withResolvers()
    const newPairReceipt = Promise.withResolvers()
    const oldItems = [preview('old-a'), { ...preview('old-b'), authorRole: 'B' }]
    const newItems = [preview('new-a'), { ...preview('new-b'), authorRole: 'B' }]
    const october = { ...preview('october'), momentDate: '2026-10-20' }
    const date = oldItems[0].momentDate
    const ids = items => items.map(item => item.id)
    const summary = (items, version) => ({
      total: 2, countA: 1, countB: 1, sameDayStatus: 'complete', sameDay: [{ date, a: items[0], b: items[1] }],
      recapCandidates: { month: '2026-11', version, pairs: [[date, ...ids(items)]] },
    })
    let phase = 'open'
    const statsOptions = []
    const pairVersions = []
    const test = scenario({
      recordsBySpace: { space: [...oldItems, october] },
      async readMonthPage({ year, month }) {
        test.recapCalls.push(['list', year, month])
        if (month === 10) return { items: [october], total: 1 }
        if (month !== 11) return { items: [], total: 0 }
        if (phase === 'failed preview') throw new Error('synthetic preview failure')
        if (phase === 'recover') await previewReceipt.promise
        return { items: oldItems, total: 2 }
      },
      async recapStatsResponse(_year, month, requested, candidates) {
        if (month !== 11) return {}
        if (typeof candidates === 'object') {
          pairVersions.push(candidates.version)
          return candidates.version === 1 ? oldPairReceipt.promise : newPairReceipt.promise
        }
        if (phase === 'recover' || phase === 'retry stats') statsOptions.push(requested)
        if (phase === 'recover') {
          await statsReceipt.promise
          if (fails) throw new Error('synthetic statistics failure')
          if (staleRead) return { ...summary(newItems, 2), sameDayStatus: 'incomplete', sameDay: [] }
        }
        if (phase === 'failed pairing') return { ...summary(oldItems, 1), sameDayStatus: 'incomplete', sameDay: [] }
        return phase === 'recover' || phase === 'retry stats' ? summary(newItems, 2) : summary(oldItems, 1)
      },
    })
    const list = await openRecap(test)
    const controls = recapRetryControls(list)
    const frame = () => [
      ...nodes(renderMoments(list.data)),
      ...(list.data.embeddedMapActivated && list.embeddedMap ? nodes(renderEmbeddedMap({ ...list.embeddedMap.data, ...list.embeddedMap.properties })) : []),
    ]
    const tab = mode => tapMomentsControl(list, frame().find(node =>
      node.attr?.bindtap === 'onSwitchView' && node.attr['data-mode'] === mode))
    const sample = () => ({
      previews: frame().filter(node => withClass(node, 'recap-photo-card')).map(node => node.attr['data-id']),
      pairs: controls.pairIds(),
      loading: /正在翻看这一月…/.test(text(renderMoments(list.data))),
      statsRetryDisabled: controls.part('stats')?.attr.disabled ?? null,
      previewRetry: Boolean(controls.part('preview')),
      sameDayRetryDisabled: controls.pairing()?.attr.disabled ?? null,
      sameDayLoading: /正在更新同日回忆/.test(text(renderMoments(list.data))),
    })
    assert.deepEqual(controls.pairIds(), ids(oldItems))
    if (staleRead) {
      phase = 'failed pairing'
      await list.onPullDownRefresh()
    } else if (!fromDetail) {
      phase = 'failed preview'
      await list.onPullDownRefresh()
      assert.ok(controls.part('preview'))
    }
    const start = test.recapCalls.length
    const reads = () => test.recapCalls.slice(start).filter(([, , month]) => month === 11).map(([method]) => method)
    const beforeStops = test.stoppedRefreshes
    const oldPair = staleRead ? tapMomentsControl(list, controls.pairing()) : undefined
    phase = 'recover'
    const previewRetry = fromDetail ? undefined : tapMomentsControl(list, controls.part('preview'))
    if (fromDetail) {
      tapMomentsControl(list, frame().find(node => node.attr?.bindtap === 'onTapRecapSameDay'))
      assert.match(test.destinations.at(-1), /id=old-a/)
      list.onHide()
    } else if (fromTab) tab('timeline')
    else selectMonth(list, 10)
    await tick()
    if (!fromDetail) assert.deepEqual(sample().previews, fromTab ? [] : [october.id])
    test.advance(15000)
    const awayReads = reads()
    let returning
    if (fromDetail) returning = list.onShow()
    else if (fromTab) tab('recap')
    else selectMonth(list, 11)
    await tick()
    const afterReturn = sample()
    previewReceipt.resolve()
    await tick()
    const afterPreview = sample()
    const midReads = reads()
    statsReceipt.resolve()
    await Promise.all([previewRetry, returning])
    await tick()
    const settled = sample()
    if (fails && controls.part('stats') && !controls.part('stats').attr.disabled) {
      phase = 'retry stats'
      await tapMomentsControl(list, controls.part('stats'))
      await tick()
    }
    let afterOldPair
    if (staleRead) {
      const retry = controls.pairing()
      const newPair = retry && !retry.attr.disabled ? tapMomentsControl(list, retry) : undefined
      oldPairReceipt.resolve({ sameDayStatus: 'complete', sameDay: summary(oldItems, 1).sameDay })
      await oldPair
      afterOldPair = sample()
      newPairReceipt.resolve({ sameDayStatus: 'complete', sameDay: summary(newItems, 2).sameDay })
      await newPair
    }
    const final = sample()
    const observed = { awayReads, afterReturn, afterPreview, midReads, settled, afterOldPair, final,
      reads: reads(), statsOptions, pairVersions, stops: test.stoppedRefreshes - beforeStops }
    console.log(`round 133 ${entry}: ${JSON.stringify(observed)}`)
    assert.deepEqual(awayReads, staleRead ? ['pair'] : fromDetail ? [] : ['list'])
    assert.deepEqual(afterReturn.previews, ids(oldItems))
    assert.deepEqual(afterReturn.pairs, [])
    assert.equal(afterReturn.sameDayLoading, false)
    assert.deepEqual(afterPreview.pairs, [], 'stale same-day cards must stay hidden until fresh statistics are available')
    assert.deepEqual(midReads, [...awayReads, ...(fromDetail ? ['stats', 'list'] : ['stats'])])
    const visible = { previews: ids(oldItems), pairs: [], loading: false, statsRetryDisabled: null,
      previewRetry: false, sameDayRetryDisabled: null, sameDayLoading: false }
    if (fails) assert.deepEqual(settled, { ...visible, statsRetryDisabled: false })
    if (staleRead) {
      assert.deepEqual(settled, { ...visible, sameDayRetryDisabled: false })
      assert.deepEqual(afterOldPair, { ...visible, sameDayRetryDisabled: true, sameDayLoading: true })
    }
    assert.deepEqual(final, { ...visible, pairs: ids(newItems) })
    assert.deepEqual(reads(), [...midReads, ...(fails ? ['stats'] : staleRead ? ['pair'] : [])])
    assert.deepEqual(statsOptions, fails ? [true, true] : [true])
    assert.deepEqual(pairVersions, staleRead ? [1, 2] : [])
    assert.equal(test.stoppedRefreshes - beforeStops, 0)
  }
}

for (const entry of ['预热先返回再横滑', '横滑后预热先于延时返回', '重试统计途中候选过期', '重试预览途中候选过期', '重试统计途中旧同日请求过期']) {
  cases[`第134轮：${entry}时恢复过期同日候选`] = async () => {
    const part = entry.startsWith('重试') ? (entry.includes('统计') ? 'stats' : 'preview') : undefined
    const warmBeforeSwipe = entry === '预热先返回再横滑'
    const overlapsPair = entry.includes('旧同日请求')
    const receipt = Promise.withResolvers()
    const statsSupplement = Promise.withResolvers()
    const oldPairReceipt = Promise.withResolvers()
    const newPairReceipt = Promise.withResolvers()
    const pairVersions = []
    const oldItems = [preview('old-a'), { ...preview('old-b'), authorRole: 'B' }]
    const updatedItems = oldItems.map(item => ({ ...item, content: `已更新 ${item.id}` }))
    const october = { ...preview('october'), momentDate: '2026-10-20' }
    const ids = oldItems.map(item => item.id)
    const date = oldItems[0].momentDate
    const sameDay = items => [{ date, a: items[0], b: items[1] }]
    const candidates = { month: '2026-11', version: 1, pairs: [[date, ...ids]] }
    let phase = 'open'
    const statsOptions = []
    const run = scenario({
      recordsBySpace: { space: [...oldItems, october] },
      async readMonthPage({ year, month }) {
        run.recapCalls.push(['list', year, month])
        if (month === 10) return { items: [october], total: 1 }
        if (month !== 11) return { items: [], total: 0 }
        if (phase === 'fail' && part === 'preview') throw new Error('synthetic preview failure')
        if (phase === 'recover' && part !== 'stats') await receipt.promise
        return { items: oldItems, total: 2, timelineVersion: 1 }
      },
      async recapStatsResponse(_year, month, requested, pairing) {
        if (month !== 11) return {}
        if (typeof pairing === 'object') {
          pairVersions.push(pairing.version)
          if (overlapsPair) return (pairing.version === 1 ? oldPairReceipt : newPairReceipt).promise
          return { sameDayStatus: 'complete', sameDay: sameDay(updatedItems) }
        }
        if (phase === 'pair error') return { recapCandidates: candidates, sameDayStatus: 'incomplete', sameDay: [] }
        if (phase === 'fail' && part === 'stats') throw new Error('synthetic statistics failure')
        if (phase === 'recover') {
          statsOptions.push(requested)
          await (part === 'preview' ? statsSupplement : receipt).promise
          if (!requested) return { recapCandidates: overlapsPair ? { ...candidates, version: 2 } : candidates }
          if (part === 'stats') return { recapCandidates: candidates, sameDayStatus: 'incomplete', sameDay: [] }
          return { recapCandidates: candidates, sameDayStatus: 'complete', sameDay: sameDay(updatedItems) }
        }
        return { recapCandidates: candidates, sameDayStatus: 'complete', sameDay: sameDay(oldItems) }
      },
    })
    const list = await openRecap(run)
    const controls = recapRetryControls(list)
    const frame = () => [
      ...nodes(renderMoments(list.data)),
      ...(list.data.embeddedMapActivated && list.embeddedMap ? nodes(renderEmbeddedMap({ ...list.embeddedMap.data, ...list.embeddedMap.properties })) : []),
    ]
    const cards = () => frame().filter(node => withClass(node, 'recap-photo-card')).map(node => node.attr['data-id'])
    const sample = () => ({ cards: cards(), pairs: controls.pairIds(),
      updated: text(renderMoments(list.data)).includes('已更新 old-a'),
      statsRetry: Boolean(controls.part('stats')), previewRetry: Boolean(controls.part('preview')),
      pairRetry: controls.pairing()?.attr.disabled ?? null,
      pairLoading: /正在更新同日回忆/.test(text(renderMoments(list.data))) })
    assert.deepEqual(controls.pairIds(), ids)
    if (part) {
      if (overlapsPair) {
        phase = 'pair error'
        await list.onPullDownRefresh()
      }
      phase = 'fail'
      await list.onPullDownRefresh()
      assert.ok(controls.part(part))
      run.advance(14999)
    } else {
      run.advance(15000)
    }
    const start = run.recapCalls.length
    const reads = () => run.recapCalls.slice(start).filter(([, , month]) => month === 11).map(([method]) => method)
    phase = 'recover'
    let recovery, afterSwipe, oldPair
    if (part) {
      if (overlapsPair) oldPair = tapMomentsControl(list, controls.pairing())
      recovery = tapMomentsControl(list, controls.part(part))
      await tick()
      run.advance(1)
    } else {
      await list.loadRecap(false, { month: 10, turn: 'newer' })
      await tick()
      assert.deepEqual(cards(), [october.id])
      assert.deepEqual(reads().slice().sort(), ['list', 'stats'])
      if (warmBeforeSwipe) {
        receipt.resolve()
        await tick()
        assert.deepEqual(cards(), [october.id])
      }
      const album = frame().find(node => node.tag === 'wx-swiper' && withClass(node, 'recap-album'))
      const currentItemId = '2026-11'
      const slides = nodes(album).filter(node => node.tag === 'wx-swiper-item')
      list[album.attr.bindchange]({
        currentTarget: { dataset: { revision: album.attr['data-revision'] } },
        detail: { current: slides.findIndex(node => node.attr.itemId === currentItemId), currentItemId, source: 'touch' },
      })
      afterSwipe = sample()
    }
    receipt.resolve()
    await tick()
    const afterPreview = part === 'preview' ? sample() : undefined
    statsSupplement.resolve()
    await recovery
    await tick()
    const settled = sample()
    const versionsAtSettlement = [...pairVersions]
    let afterOldPair
    if (overlapsPair) {
      oldPairReceipt.resolve({ sameDayStatus: 'complete', sameDay: sameDay(oldItems) })
      await tick()
      afterOldPair = sample()
      newPairReceipt.resolve({ sameDayStatus: 'complete', sameDay: sameDay(updatedItems) })
      await oldPair
      await tick()
    } else if (part === 'stats' && controls.pairing()) await tapMomentsControl(list, controls.pairing())
    const final = sample()
    console.log(`round 134 ${entry}: ${JSON.stringify({ afterSwipe, afterPreview, settled, versionsAtSettlement, afterOldPair, final, reads: reads(), statsOptions })}`)
    const visible = { cards: ids, pairs: [], updated: false, statsRetry: overlapsPair, previewRetry: overlapsPair,
      pairRetry: null, pairLoading: false }
    if (!part) assert.deepEqual(afterSwipe.pairs, [])
    if (part === 'preview') assert.deepEqual(afterPreview.pairs, [])
    if (overlapsPair) {
      assert.deepEqual(versionsAtSettlement, [1, 2], 'version 2 starts before the expired version 1 receipt arrives')
      assert.deepEqual(settled, { ...visible, pairLoading: true })
      assert.deepEqual(afterOldPair, settled)
    } else if (part === 'stats') assert.deepEqual(settled, { ...visible, pairRetry: false })
    assert.deepEqual(final, { ...visible, pairs: ids, updated: true })
    const expectedReads = !part ? ['stats', 'list', 'pair'] : part === 'preview' ? ['list', 'stats'] : ['stats', 'pair']
    assert.deepEqual(reads(), overlapsPair ? ['pair', ...expectedReads] : expectedReads)
    assert.deepEqual(statsOptions, [Boolean(part) && !overlapsPair])
  }
}

for (const entry of ['下拉等待慢预览', '切入预热月后预览失败', '点击时候选已过期', '同日重试途中候选过期']) {
  cases[`第135轮：${entry}`] = async () => {
    const warm = entry.startsWith('切入')
    const manual = entry.includes('点击') || entry.includes('同日重试')
    const expiresInFlight = entry.startsWith('同日重试')
    const month = warm ? 10 : 11
    const key = `2026-${month}`
    const originals = ['a', 'b'].map((id, index) => ({ ...preview(id), authorRole: index ? 'B' : 'A', momentDate: `${key}-20` }))
    const other = preview('november')
    const ids = originals.map(item => item.id)
    const sameDay = marker => [{ date: originals[0].momentDate,
      a: { ...originals[0], content: marker }, b: originals[1] }]
    const previewReceipt = Promise.withResolvers()
    const retryReceipt = Promise.withResolvers()
    const recoveryReceipt = Promise.withResolvers()
    let phase = warm ? 'warming' : 'open'
    let statsReads = 0
    const run = scenario({
      recordsBySpace: { space: warm ? [...originals, other] : originals },
      async readMonthPage({ year, month: selected }) {
        run.recapCalls.push(['list', year, selected])
        if (selected !== month) return { items: warm ? [other] : [], total: Number(warm), timelineVersion: 1 }
        if (phase === 'warming' || phase === 'pull') await previewReceipt.promise
        return { items: originals, total: 2, timelineVersion: 1 }
      },
      async recapStatsResponse(_year, selected, includeSameDay, pairing) {
        if (selected !== month) return {}
        if (typeof pairing === 'object') {
          await retryReceipt.promise
          return { sameDayStatus: 'complete', sameDay: sameDay('过期候选原文') }
        }
        assert.equal(includeSameDay, phase !== 'warming')
        const recapCandidates = { month: key, version: 1, pairs: [[originals[0].momentDate, ...ids]] }
        statsReads++
        if (phase === 'recover') {
          await recoveryReceipt.promise
          return { recapCandidates, sameDayStatus: 'complete', sameDay: sameDay('已重新确认原文') }
        }
        if (phase === 'warming') return { recapCandidates }
        return { recapCandidates, sameDayStatus: phase === 'incomplete' ? 'incomplete' : 'complete',
          sameDay: phase === 'open' ? sameDay('原缓存') : sameDay('过期候选原文') }
      },
    })
    const list = await openRecap(run)
    const controls = recapRetryControls(list)
    const frame = () => renderMoments(list.data)
    const cards = () => nodes(frame()).filter(node => withClass(node, 'recap-photo-card')).map(node => node.attr['data-id'])
    const stopsBefore = run.stoppedRefreshes
    const sample = () => ({ cards: cards(), pairs: controls.pairIds(),
      expired: text(frame()).includes('过期候选原文'), recovered: text(frame()).includes('已重新确认原文'),
      pairRetry: controls.pairing()?.attr.disabled ?? null,
      previewRetry: controls.part('preview')?.attr.disabled ?? null,
      stops: run.stoppedRefreshes - stopsBefore })
    let work, start
    if (manual) {
      phase = 'incomplete'
      await list.onPullDownRefresh()
      const retry = controls.pairing()
      assert.ok(retry && !retry.attr.disabled)
      start = run.recapCalls.length
      run.advance(expiresInFlight ? 14999 : 15000)
      phase = 'recover'
      work = tapMomentsControl(list, retry)
      if (expiresInFlight) {
        await tick()
        run.advance(1)
      }
      retryReceipt.resolve()
    } else {
      start = warm ? 0 : run.recapCalls.length
      if (warm) {
        assert.deepEqual(cards(), [other.id])
        selectMonth(list, month)
      } else {
        phase = 'pull'
        work = list.onPullDownRefresh()
      }
      await tick()
      assert.equal(statsReads, warm ? 1 : 2)
      run.advance(15000)
      phase = 'recover'
      if (warm) previewReceipt.reject(new Error('合成预热预览失败'))
      else previewReceipt.resolve()
    }
    await tick()
    const beforeRecovery = sample()
    recoveryReceipt.resolve()
    await work
    await tick()
    const settled = sample()
    if (warm && controls.part('preview')) await tapMomentsControl(list, controls.part('preview'))
    const final = sample()
    const reads = run.recapCalls.slice(start).filter(([, , selected]) => selected === month).map(([method]) => method)
    console.log(`round 135 ${entry}: ${JSON.stringify({ beforeRecovery, settled, final, reads })}`)
    const pending = { cards: warm ? [] : ids, pairs: [], expired: false, recovered: false, pairRetry: null,
      previewRetry: warm ? true : null, stops: manual ? 1 : 0 }
    assert.deepEqual(beforeRecovery, pending)
    const recovered = { ...pending, pairs: ids, recovered: true, previewRetry: warm ? false : null, stops: warm ? 0 : 1 }
    assert.deepEqual(settled, recovered)
    assert.deepEqual(final, { ...recovered, cards: ids, previewRetry: null })
    assert.deepEqual(reads, warm ? ['stats', 'list', 'stats', 'list'] : manual ?
      (expiresInFlight ? ['pair', 'stats'] : ['stats']) : ['stats', 'list', 'stats'])
  }
}

for (const entry of ['候选在预热失败前到期后点月份', '候选在预热失败后到期再横滑', '切月补读统计失败后分项重试']) {
  cases[`第136轮：${entry}`] = async () => {
    const swipe = entry.includes('横滑')
    const statsFail = entry.includes('补读统计失败')
    const key = '2026-10'
    const originals = ['oct-a', 'oct-b'].map((id, index) => ({
      ...preview(id), authorRole: index ? 'B' : 'A', momentDate: `${key}-20`,
    }))
    const other = preview('november')
    const ids = originals.map(item => item.id)
    const date = originals[0].momentDate
    const warmPreview = Promise.withResolvers()
    const recovery = Promise.withResolvers()
    const statsOptions = []
    let previewReads = 0
    const run = scenario({
      recordsBySpace: { space: [...originals, other] },
      async readMonthPage({ year, month }) {
        run.recapCalls.push(['list', year, month])
        if (month !== 10) return { items: month === 11 ? [other] : [], total: Number(month === 11), timelineVersion: 1 }
        if (++previewReads === 1) await warmPreview.promise
        return { items: originals, total: 2, timelineVersion: 1 }
      },
      async recapStatsResponse(_year, month, includeSameDay, pairing) {
        if (month !== 10) return {}
        assert.equal(typeof pairing, 'boolean')
        statsOptions.push(includeSameDay)
        const recapCandidates = { month: key, version: 1, pairs: [[date, ...ids]] }
        if (statsOptions.length === 1) return { recapCandidates }
        if (statsOptions.length === 2) await recovery.promise
        return { recapCandidates, sameDayStatus: 'complete', sameDay: [{ date, a: originals[0], b: originals[1] }] }
      },
    })
    const list = await openRecap(run)
    const controls = recapRetryControls(list)
    const frame = () => renderMoments(list.data)
    const reads = () => run.recapCalls.filter(([, , month]) => month === 10).map(([method]) => method)
    const sample = () => ({
      cards: nodes(frame()).filter(node => withClass(node, 'recap-photo-card')).map(node => node.attr['data-id']),
      pairs: controls.pairIds(),
      preview: controls.part('preview')?.attr.disabled ?? null,
      stats: controls.part('stats')?.attr.disabled ?? null,
      previewError: text(frame()).includes('预览待更新'),
      statsError: text(frame()).includes('统计待更新'),
      reads: reads(),
    })
    if (!swipe) run.advance(15000)
    warmPreview.reject(new Error('合成预热预览失败'))
    await tick()
    const offMonth = sample()
    if (swipe) run.advance(15000)
    if (swipe) {
      const album = nodes(frame()).find(node => node.tag === 'wx-swiper' && withClass(node, 'recap-album'))
      const slides = nodes(album).filter(node => node.tag === 'wx-swiper-item')
      list[album.attr.bindchange]({
        currentTarget: { dataset: { revision: album.attr['data-revision'] } },
        detail: { current: slides.findIndex(node => node.attr.itemId === key), currentItemId: key, source: 'touch' },
      })
    } else selectMonth(list, 10)
    await tick()
    const entering = sample()
    if (statsFail) recovery.reject(new Error('合成统计补读失败'))
    else recovery.resolve()
    await tick()
    const settled = sample()
    if (statsFail && controls.part('stats')) await tapMomentsControl(list, controls.part('stats'))
    const afterStats = sample()
    if (controls.part('preview')) await tapMomentsControl(list, controls.part('preview'))
    const final = sample()
    console.log(`round 136 ${entry}: ${JSON.stringify({ offMonth, entering, settled, afterStats, final, statsOptions })}`)
    const warmingReads = ['stats', 'list']
    const idle = { cards: [other.id], pairs: [], preview: null, stats: null, previewError: false, statsError: false, reads: warmingReads }
    const pending = { ...idle, cards: [], preview: true, previewError: true, reads: [...warmingReads, 'stats'] }
    const recovered = { ...pending, pairs: ids, preview: false, reads: [...pending.reads, ...(statsFail ? ['stats'] : [])] }
    assert.deepEqual(offMonth, idle)
    assert.deepEqual(entering, pending)
    assert.deepEqual(settled, statsFail ? { ...pending, preview: false, stats: false, statsError: true } : recovered)
    assert.deepEqual(afterStats, recovered)
    assert.deepEqual(final, { ...recovered, cards: ids, preview: null, previewError: false, reads: [...recovered.reads, 'list'] })
    assert.deepEqual(statsOptions, statsFail ? [false, true, true] : [false, true])
  }
}

for (const entry of ['月份按钮接续有效同日候选', '横滑后同日失败并切回分项恢复', '切月后同日读取过期且补读失败']) {
  cases[`第137轮：${entry}`] = async () => {
    const swipe = entry.startsWith('横滑')
    const expires = entry.includes('过期')
    const key = '2026-10'
    const october = ['oct-a', 'oct-b'].map((id, index) => ({
      ...preview(id), authorRole: index ? 'B' : 'A', momentDate: `${key}-20`,
    }))
    const november = preview('november')
    const ids = october.map(item => item.id)
    const date = october[0].momentDate
    const warmPreview = Promise.withResolvers()
    const nextPreview = Promise.withResolvers()
    const firstPair = Promise.withResolvers()
    const sameDay = [{ date, a: october[0], b: october[1] }]
    const recapCandidates = { month: key, version: 1, pairs: [[date, ...ids]] }
    let previewReads = 0
    let pairReads = 0
    let failSupplement = false
    const options = []
    const run = scenario({
      recordsBySpace: { space: [...october, november] },
      async readMonthPage({ year, month }) {
        run.recapCalls.push(['list', year, month])
        if (month !== 10) return { items: month === 11 ? [november] : [], total: Number(month === 11), timelineVersion: 1 }
        await (++previewReads === 1 ? warmPreview.promise : nextPreview.promise)
        return { items: october, total: 2, timelineVersion: 1 }
      },
      async recapStatsResponse(_year, month, includeSameDay, pairing) {
        if (month !== 10) return {}
        options.push(typeof pairing === 'object' ? pairing : includeSameDay)
        if (typeof pairing === 'object') {
          if (++pairReads === 1) {
            await firstPair.promise
            if (swipe) throw new Error('合成同日读取失败')
          }
          return { sameDayStatus: 'complete', sameDay }
        }
        if (failSupplement) {
          failSupplement = false
          throw new Error('合成统计补读失败')
        }
        return { recapCandidates, ...(includeSameDay ? { sameDayStatus: 'complete', sameDay } : {}) }
      },
    })
    const list = await openRecap(run)
    const controls = recapRetryControls(list)
    const frame = () => renderMoments(list.data)
    const reads = () => run.recapCalls.filter(([, , month]) => month === 10).map(([method]) => method)
    const sample = () => {
      const tree = frame()
      return {
        cards: nodes(tree).filter(node => withClass(node, 'recap-photo-card')).map(node => node.attr['data-id']),
        pairs: controls.pairIds(),
        preview: controls.part('preview')?.attr.disabled ?? null,
        stats: controls.part('stats')?.attr.disabled ?? null,
        pair: controls.pairing()?.attr.disabled ?? null,
        previewError: text(tree).includes('预览待更新'),
        statsError: text(tree).includes('统计待更新'),
        reads: reads(),
      }
    }
    warmPreview.reject(new Error('合成预热预览失败'))
    await tick()
    const offMonth = sample()
    if (swipe) {
      const album = nodes(frame()).find(node => node.tag === 'wx-swiper' && withClass(node, 'recap-album'))
      const slides = nodes(album).filter(node => node.tag === 'wx-swiper-item')
      list[album.attr.bindchange]({
        currentTarget: { dataset: { revision: album.attr['data-revision'] } },
        detail: { current: slides.findIndex(node => node.attr.itemId === key), currentItemId: key, source: 'touch' },
      })
    } else selectMonth(list, 10)
    await tick()
    const entering = sample()
    nextPreview.resolve()
    if (expires) {
      run.advance(15000)
      failSupplement = true
    }
    firstPair.resolve()
    await tick()
    const settled = sample()
    let returnToNovember, returned, afterFirstRetry
    if (swipe) {
      selectMonth(list, 11)
      await tick()
      returnToNovember = sample()
      selectMonth(list, 10)
      await tick()
      returned = sample()
      if (controls.part('preview')) await tapMomentsControl(list, controls.part('preview'))
      afterFirstRetry = sample()
      if (controls.pairing()) await tapMomentsControl(list, controls.pairing())
    } else {
      if (expires && controls.part('stats')) await tapMomentsControl(list, controls.part('stats'))
      afterFirstRetry = sample()
      if (controls.part('preview')) await tapMomentsControl(list, controls.part('preview'))
    }
    const final = sample()
    console.log(`round 137 ${entry}: ${JSON.stringify({ offMonth, entering, settled, returnToNovember, returned, afterFirstRetry, final, options })}`)
    const idle = { cards: [november.id], pairs: [], preview: null, stats: null, pair: null,
      previewError: false, statsError: false, reads: ['stats', 'list'] }
    const enteringExpected = { ...idle, cards: [], preview: false, previewError: true, reads: [...idle.reads, 'pair'] }
    assert.deepEqual(offMonth, idle)
    assert.deepEqual(entering, enteringExpected)
    if (swipe) {
      const failed = { ...enteringExpected, pair: false }
      assert.deepEqual(settled, failed)
      assert.deepEqual(returnToNovember, { ...idle, reads: failed.reads })
      assert.deepEqual(returned, failed)
      assert.deepEqual(afterFirstRetry, { ...failed, cards: ids, preview: null, previewError: false, reads: [...failed.reads, 'list'] })
      assert.deepEqual(final, { ...afterFirstRetry, pairs: ids, pair: null, reads: [...afterFirstRetry.reads, 'pair'] })
    } else {
      assert.deepEqual(settled, expires ? { ...enteringExpected, stats: false, statsError: true,
        reads: [...enteringExpected.reads, 'stats'] } : { ...enteringExpected, pairs: ids })
      assert.deepEqual(afterFirstRetry, expires ? { ...enteringExpected, pairs: ids,
        reads: [...enteringExpected.reads, 'stats', 'stats'] } : settled)
      assert.deepEqual(final, { ...afterFirstRetry, cards: ids, preview: null, previewError: false, reads: [...afterFirstRetry.reads, 'list'] })
    }
    assert.deepEqual(options, swipe ? [false, recapCandidates, recapCandidates] :
      expires ? [false, recapCandidates, true, true] : [false, recapCandidates])
  }
}

for (const entry of ['月份按钮返回', '横滑返回', '从时间线切回', '原候选期限到期', '重试返回冲突版本']) {
  cases[`第138轮：${entry}`] = async () => {
    const expires = entry === '原候选期限到期'
    const conflict = entry === '重试返回冲突版本'
    const key = '2026-10'
    const october = ['oct-a', 'oct-b'].map((id, index) => ({
      ...preview(id), authorRole: index ? 'B' : 'A', momentDate: `${key}-20`,
    }))
    const november = preview('november')
    const ids = october.map(item => item.id)
    const date = october[0].momentDate
    const sameDay = [{ date, a: october[0], b: october[1] }]
    const recapCandidates = { month: key, version: 1, pairs: [[date, ...ids]] }
    let previewReads = 0
    const run = scenario({
      recordsBySpace: { space: [...october, november] },
      async readMonthPage({ year, month }) {
        run.recapCalls.push(['list', year, month])
        if (month !== 10) return { items: month === 11 ? [november] : [], total: Number(month === 11), timelineVersion: 1 }
        const attempt = ++previewReads
        if (conflict && attempt === 2) return {
          items: [{ ...october[0], images: ['fixture.jpg'] }], total: 2, timelineVersion: 2,
        }
        if (attempt <= 2) throw new Error(`合成预览失败 ${attempt}`)
        return { items: october, total: 2, timelineVersion: 1 }
      },
      async recapStatsResponse(_year, month, includeSameDay, pairing) {
        if (month !== 10) return {}
        if (typeof pairing === 'object') {
          assert.deepEqual(pairing, recapCandidates)
          return { sameDayStatus: 'complete', sameDay }
        }
        return { recapCandidates, ...(includeSameDay ? { sameDayStatus: 'complete', sameDay } : {}) }
      },
    })
    const list = await openRecap(run)
    const controls = recapRetryControls(list)
    const frame = () => [
      ...nodes(renderMoments(list.data)),
      ...(list.data.embeddedMapActivated && list.embeddedMap ? nodes(renderEmbeddedMap({ ...list.embeddedMap.data, ...list.embeddedMap.properties })) : []),
    ]
    const tapTab = mode => tapMomentsControl(list, frame().find(node =>
      node.attr?.bindtap === switchView && node.attr['data-mode'] === mode))
    const returnFromTimeline = async () => {
      tapTab('timeline')
      await tick()
      tapTab('recap')
      await tick()
    }
    const sample = () => {
      const banner = controls.banner()
      const message = banner ? text(banner) : ''
      return {
        month: list.data.recapMonth,
        cards: frame().filter(node => withClass(node, 'recap-photo-card')).map(node => node.attr['data-id']),
        pairs: controls.pairIds(),
        retry: controls.part('preview')?.attr.disabled ?? null,
        error: message.match(/预览待更新（([^）]+)）/)?.[1] ?? null,
        conflict: message.includes('本月回忆有更新，请重试'),
        reads: run.recapCalls.filter(([, , month]) => month === 10).map(([method]) => method),
      }
    }
    selectMonth(list, 10)
    await tick()
    const initial = sample()
    run.advance(10000)
    if (controls.part('preview')) await tapMomentsControl(list, controls.part('preview'))
    const retried = sample()
    let offMonth
    if (entry === '月份按钮返回' || entry === '横滑返回') {
      selectMonth(list, 11)
      await tick()
      offMonth = sample()
      if (entry === '横滑返回') {
        const album = frame().find(node => node.tag === 'wx-swiper' && withClass(node, 'recap-album'))
        const slides = nodes(album).filter(node => node.tag === 'wx-swiper-item')
        list[album.attr.bindchange]({
          currentTarget: { dataset: { revision: album.attr['data-revision'] } },
          detail: { current: slides.findIndex(node => node.attr.itemId === key), currentItemId: key, source: 'touch' },
        })
      } else selectMonth(list, 10)
      await tick()
    } else {
      if (expires) run.advance(4999)
      await returnFromTimeline()
    }
    const returned = sample()
    let atExpiry
    if (expires) {
      run.advance(1)
      await returnFromTimeline()
      atExpiry = sample()
    }
    if (!conflict && controls.part('preview')) await tapMomentsControl(list, controls.part('preview'))
    const final = sample()
    console.log(`round 138 ${entry}: ${JSON.stringify({ initial, retried, offMonth, returned, atExpiry, final })}`)

    const pending = { month: 10, cards: [], pairs: ids, retry: false, error: '请稍后重试', conflict: false,
      reads: ['stats', 'list', 'pair'] }
    const failed = { ...pending, reads: [...pending.reads, 'list'] }
    const recovered = { ...failed, cards: ids, retry: null, error: null }
    assert.deepEqual(initial, pending)
    if (conflict) {
      assert.deepEqual(retried, { ...failed, cards: [ids[0]], error: '预览数量有更新，请重试', conflict: true })
      assert.deepEqual(returned, { ...recovered, reads: [...failed.reads, 'stats', 'list'] })
      return
    }
    assert.deepEqual(retried, failed)
    if (offMonth) assert.deepEqual(offMonth, { ...recovered, month: 11, cards: [november.id], pairs: [] })
    assert.deepEqual(returned, failed)
    if (expires) assert.deepEqual(atExpiry, { ...failed, reads: [...failed.reads, 'stats'] })
    assert.deepEqual(final, { ...recovered, reads: [...(expires ? atExpiry.reads : failed.reads), 'list'] })
  }
}

for (const [part, outcome, returnBy = '横滑', reverseReceipt, expires] of [
  ['preview', '成功'], ['preview', '再次失败'], ['preview', '版本变化'],
  ['stats', '成功'], ['stats', '再次失败'], ['preview', '再次失败', '月份按钮'],
  ['preview', '成功', '横滑', '切换中'], ['preview', '成功', '横滑', '切换后'],
  ['preview', '再次失败', '横滑', '切换中'], ['preview', '再次失败', '横滑', '切换后'],
  ['stats', '成功', '横滑', '切换中'], ['stats', '成功', '横滑', '切换后'],
  ['stats', '再次失败', '横滑', '切换中'], ['stats', '再次失败', '横滑', '切换后'],
  ['preview', '版本变化', '横滑', '切换中'], ['preview', '版本变化', '月份按钮', '切换后'],
  ['stats', '再次失败', '月份按钮', '切换后', true],
]) {
  const name = `${part === 'stats' ? '统计' : '预览'}重试${outcome}`
  cases[reverseReceipt ? `第140轮：反向横滑${reverseReceipt}收到${name}回执，${expires ? '过期后' : '随后'}用${returnBy}查看` :
    `第139轮：${returnBy}返回时${name}`] = async () => {
    const key = '2026-10'
    const october = ['oct-a', 'oct-b'].map((id, index) => ({
      ...preview(id), authorRole: index ? 'B' : 'A', momentDate: `${key}-20`,
    }))
    const november = preview('november')
    const ids = october.map(item => item.id)
    const date = october[0].momentDate
    const sameDay = [{ date, a: october[0], b: october[1] }]
    const candidates = { month: key, version: 1, pairs: [[date, ...ids]] }
    const receipt = Promise.withResolvers()
    const statsOnly = part === 'stats'
    const fails = outcome === '再次失败'
    const conflict = outcome === '版本变化'
    let statsReads = 0, previewReads = 0
    const run = scenario({
      recordsBySpace: { space: [...october, november] },
      async readMonthPage({ year, month }) {
        run.recapCalls.push(['list', year, month])
        if (month !== 10) return { items: month === 11 ? [november] : [], total: Number(month === 11), timelineVersion: 1 }
        if (!statsOnly) {
          const attempt = ++previewReads
          if (attempt === 1) throw new Error('合成预览失败')
          if (attempt === 2) await receipt.promise
        }
        return { items: october, total: 2, timelineVersion: conflict ? 2 : 1 }
      },
      async recapStatsResponse(_year, month, includeSameDay, pairing) {
        if (month !== 10) return {}
        if (typeof pairing === 'object') {
          assert.deepEqual(pairing, candidates)
          return { sameDayStatus: 'complete', sameDay }
        }
        const attempt = ++statsReads
        if (statsOnly) {
          // Initial prewarm and first foreground entry both fail before the manual retry.
          if (attempt <= 2) throw new Error('合成统计失败')
          if (attempt === 3) await receipt.promise
        }
        return { recapCandidates: { ...candidates, version: conflict && attempt > 1 ? 2 : 1 },
          ...(includeSameDay ? { sameDayStatus: 'complete', sameDay } : {}) }
      },
    })
    const list = await openRecap(run)
    const controls = recapRetryControls(list)
    const frame = () => [
      ...nodes(renderMoments(list.data)),
      ...(list.data.embeddedMapActivated && list.embeddedMap ? nodes(renderEmbeddedMap({ ...list.embeddedMap.data, ...list.embeddedMap.properties })) : []),
    ]
    const sample = () => {
      const banner = controls.banner()
      const message = banner ? text(banner) : ''
      return {
        month: list.data.recapMonth,
        cards: frame().filter(node => withClass(node, 'recap-photo-card')).map(node => node.attr['data-id']),
        pairs: controls.pairIds(),
        preview: controls.part('preview')?.attr.disabled ?? null,
        stats: controls.part('stats')?.attr.disabled ?? null,
        previewError: message.includes('预览待更新'), statsError: message.includes('统计待更新'),
        conflict: message.includes('本月回忆有更新，请重试'),
        reads: run.recapCalls.filter(([, , month]) => month === 10).map(([method]) => method),
      }
    }
    selectMonth(list, 10)
    await tick()
    const initial = sample()
    assert.equal(initial[part], false)
    const retrying = tapMomentsControl(list, controls.part(part))
    await tick()
    selectMonth(list, 11)
    await tick()
    const away = sample()
    const swipe = monthKey => {
      const album = frame().find(node => node.tag === 'wx-swiper' && withClass(node, 'recap-album'))
      const slides = nodes(album).filter(node => node.tag === 'wx-swiper-item')
      const current = slides.findIndex(node => node.attr.itemId === monthKey)
      assert.notEqual(current, -1)
      list[album.attr.bindchange]({
        currentTarget: { dataset: { revision: album.attr['data-revision'] } },
        detail: { current, currentItemId: monthKey, source: 'touch' },
      })
    }
    const returnToOctober = () => returnBy === '横滑' ? swipe(key) : selectMonth(list, 10)
    if (reverseReceipt) swipe(key)
    else returnToOctober()
    const returning = sample()
    if (reverseReceipt) swipe('2026-11')
    const reversing = reverseReceipt && sample()
    if (reverseReceipt === '切换后') await tick()
    // Settle the original receipt either before the swiper callback or after November is displayed.
    if (fails) receipt.reject(new Error('合成重试再次失败'))
    else receipt.resolve()
    await retrying
    await tick()
    const reversed = reverseReceipt && sample()
    if (reverseReceipt) {
      if (expires) run.advance(15000)
      returnToOctober()
      await tick()
    }
    const settled = sample()
    const recoveryPart = conflict ? 'stats' : part
    if (controls.part(recoveryPart)?.attr.disabled === false) await tapMomentsControl(list, controls.part(recoveryPart))
    const final = sample()
    console.log(`round ${reverseReceipt ? 140 : 139} ${returnBy} ${part} ${outcome} ${reverseReceipt ?? ''}: ` +
      JSON.stringify({ initial, away, returning, ...(reverseReceipt ? { reversing, reversed } : {}), settled, final }))

    const reads = statsOnly ? ['stats', 'list', 'stats', 'list', 'stats'] : ['stats', 'list', 'pair', 'list']
    const clean = { month: 10, cards: ids, pairs: ids, preview: null, stats: null,
      previewError: false, statsError: false, conflict: false, reads }
    const failed = { ...clean, ...(statsOnly ? { pairs: [], stats: false, statsError: true } :
      { cards: [], preview: false, previewError: true }) }
    const novemberOnly = { ...clean, month: 11, cards: [november.id], pairs: [] }
    assert.deepEqual(away, novemberOnly)
    assert.deepEqual(returning, { ...failed, [part]: null, [`${part}Error`]: false })
    if (reverseReceipt) {
      assert.deepEqual(reversing, novemberOnly)
      assert.deepEqual(reversed, novemberOnly)
    }
    if (expires) {
      const refreshed = { ...clean, reads: [...reads, 'stats', 'list'] }
      assert.deepEqual(settled, refreshed)
      assert.deepEqual(final, refreshed)
      return
    }
    assert.deepEqual(settled, fails ? failed : conflict ? { ...clean, preview: false, stats: false, conflict: true } : clean)
    assert.deepEqual(final, { ...clean, reads: fails || conflict ? [...reads, recoveryPart === 'stats' ? 'stats' : 'list'] : reads })
  }
}

for (const [entry, timing, outcome, expires, mode] of [
  ['视图标签', '切出前', '统计失败'], ['视图标签', '切出时', '统计失败'], ['视图标签', '时间线显示后', '统计失败'],
  ['查看全部与返回相册', '切出前', '统计失败'], ['查看全部与返回相册', '切出时', '统计失败'],
  ['查看全部与返回相册', '时间线显示后', '统计失败'],
  ['视图标签', '切出前', '预览版本变化'], ['视图标签', '切出时', '预览版本变化'],
  ['查看全部与返回相册', '切出时', '预览版本变化'], ['查看全部与返回相册', '时间线显示后', '预览版本变化'],
  ['查看全部与返回相册', '切回后', '统计失败'], ['视图标签', '时间线显示后', '预览失败'],
  ['查看全部与返回相册', '时间线显示后', '统计成功'], ['视图标签', '时间线显示后', '统计失败', true],
  ...[['足迹', 'map'], ['相册合辑', 'collections']].flatMap(([label, mode]) => [
    [label, '目标视图显示后', '统计失败', false, mode],
    [label, '目标视图显示后', '预览失败', false, mode],
    [label, '目标视图显示后', '预览版本变化', false, mode],
    [label, '切回后', '统计失败', false, mode],
    [label, '切回后', '预览版本变化', false, mode],
    [label, '目标视图显示后', '统计成功', false, mode],
    [label, '目标视图显示后', '统计失败', true, mode],
  ]),
]) {
  const round = mode ? 142 : 141
  cases[`第${round}轮：${entry}，${timing}收到${outcome}回执${expires ? '，到期才返回' : ''}`] = async () => {
    const key = '2026-11'
    const memories = [preview('nov-a'), { ...preview('nov-b'), authorRole: 'B' }]
    const ids = memories.map(item => item.id)
    const date = memories[0].momentDate
    const sameDay = [{ date, a: memories[0], b: memories[1] }]
    const monthly = entry === '查看全部与返回相册'
    const statsOnly = outcome.startsWith('统计')
    const conflict = outcome === '预览版本变化'
    const fails = outcome.endsWith('失败')
    const receipt = Promise.withResolvers()
    const timeline = Promise.withResolvers()
    let statsReads = 0, previewReads = 0, timelineReads = 0, collectionReads = 0
    const run = scenario({
      feedItems: [preview('timeline-only')], recordsBySpace: { space: memories },
      async readCollections() {
        collectionReads++
        return { tags: [{ key: 'daily', count: 2 }], places: [] }
      },
      async readMonthPage({ year, month, limit }) {
        if (limit === 20) {
          timelineReads++
          await timeline.promise
          return { items: [preview('month-timeline-only')], total: 1, timelineVersion: 1 }
        }
        run.recapCalls.push(['list', year, month])
        if (month !== 11) return { items: [], total: 0, timelineVersion: 1 }
        const attempt = ++previewReads
        if (!statsOnly && attempt === 1) throw new Error('合成预览失败')
        if (!statsOnly && attempt === 2) await receipt.promise
        return { items: memories, total: 2, timelineVersion: conflict ? 2 : 1 }
      },
      async recapStatsResponse(_year, month, includeSameDay, pairing) {
        if (month !== 11) return {}
        if (typeof pairing === 'object') return { sameDayStatus: 'complete', sameDay }
        const attempt = ++statsReads
        if (statsOnly && attempt === 1) throw new Error('合成统计失败')
        if (statsOnly && attempt === 2) await receipt.promise
        return { recapCandidates: { month: key, version: conflict && attempt > 1 ? 2 : 1, pairs: [[date, ...ids]] },
          ...(includeSameDay ? { sameDayStatus: 'complete', sameDay } : {}) }
      },
    })
    const list = run.openMoments()
    await list.onShow()
    const controls = recapRetryControls(list)
    const frame = () => [
      ...nodes(renderMoments(list.data)),
      ...(list.data.embeddedMapActivated && list.embeddedMap ? nodes(renderEmbeddedMap({ ...list.embeddedMap.data, ...list.embeddedMap.properties })) : []),
    ]
    const tap = predicate => tapMomentsControl(list, frame().find(predicate))
    const tab = mode => {
      const reading = tap(node => node.attr?.bindtap === switchView && node.attr['data-mode'] === mode)
      if (mode === 'recap' && monthly) openRecapDetails(list)
      return reading
    }
    const part = statsOnly ? 'stats' : 'preview'
    const reads = () => run.recapCalls.filter(([, , month]) => month === 11).map(([method]) => method)
    const recap = () => {
      const message = controls.banner() ? text(controls.banner()) : ''
      return {
        cards: frame().filter(node => withClass(node, 'recap-photo-card')).map(node => node.attr['data-id']),
        pairs: controls.pairIds(),
        stats: controls.part('stats')?.attr.disabled ?? null,
        preview: controls.part('preview')?.attr.disabled ?? null,
        statsError: message.includes('统计待更新'), previewError: message.includes('预览待更新'),
        conflict: message.includes('本月回忆有更新，请重试'),
        status: frame().some(node => withClass(node, 'load-more') && text(node) === '正在翻看这一月…'),
      }
    }
    const feed = () => ({
      selected: frame().some(node => withClass(node, 'map-panel')) ? 'map' :
        frame().find(node => withClass(node, 'seg-sticker') && withClass(node, 'is-on'))?.attr['data-mode'],
      cards: frame().filter(node => node.attr?.bindtap === 'onTapScene' && !node.attr['data-detail-scope'])
        .map(node => node.attr['data-id']),
      recap: recap(),
    })
    const destinationVisible = () => frame().some(node => withClass(node, mode === 'map' ? 'map-panel' : 'collections-panel'))
    const destinationReady = () => frame().some(node => withClass(node, mode === 'map' ? 'map-empty__illustration' : 'coll-card__label'))
    tab('recap')
    await tick()
    assert.equal(controls.part(part)?.attr.disabled, false)
    const beforeRetry = reads().length
    const retrying = tapMomentsControl(list, controls.part(part))
    const settle = async () => {
      if (fails) receipt.reject(new Error('合成重试再次失败'))
      else receipt.resolve()
      await retrying
      await tick()
    }
    await tick()
    const original = reads()
    assert.deepEqual(original.slice(beforeRetry), [statsOnly ? 'stats' : 'list'])
    if (timing === '切出前') await settle()
    if (monthly) tap(node => node.attr?.bindtap === 'onOpenRecap')
    else tab(mode ?? 'timeline')
    const leaving = feed()
    if (mode) assert.equal(destinationVisible(), true)
    if (timing === '切出时') await settle()
    timeline.resolve()
    await tick()
    const onTimeline = feed()
    if (mode) assert.equal(destinationReady(), true)
    if (timing === '时间线显示后' || timing === '目标视图显示后') await settle()
    const afterTimeline = feed()
    if (mode) assert.equal(destinationReady(), true)
    if (expires) run.advance(15000)
    if (monthly) tap(node => node.attr?.bindtap === 'onReturnToRecapAlbum')
    else tab('recap')
    const rejoining = recap()
    if (timing === '切回后') await settle()
    await tick()
    const returned = recap()
    const automatic = reads().slice(original.length)
    const recoveryPart = conflict ? 'stats' : part
    if (!expires && controls.part(recoveryPart)?.attr.disabled === false) await tapMomentsControl(list, controls.part(recoveryPart))
    const final = recap()
    const manual = reads().slice(original.length + automatic.length)
    console.log(`round ${round} ${entry} ${timing} ${outcome}${expires ? ' 到期' : ''}: ` +
      JSON.stringify({ rejoining, returned, automatic, manual, timelineReads, mapReads: run.mapReads, collectionReads }))

    const empty = { cards: [], pairs: [], stats: null, preview: null, statsError: false, previewError: false, conflict: false, status: false }
    const clean = { ...empty, cards: ids, pairs: ids }
    assert.deepEqual(leaving, { selected: mode ?? 'timeline', cards: monthly || mode ? [] : ['timeline-only'], recap: empty })
    assert.deepEqual(onTimeline, { selected: mode ?? 'timeline', cards: mode ? [] : [monthly ? 'month-timeline-only' : 'timeline-only'], recap: empty })
    assert.deepEqual(afterTimeline, onTimeline)
    assert.equal(timelineReads, Number(monthly))
    if (mode) {
      assert.equal(run.mapReads, Number(mode === 'map'))
      assert.equal(collectionReads, Number(mode === 'collections'))
      assert.equal(destinationVisible(), false)
    }
    if (timing === '切回后') assert.equal(rejoining.status, true)
    assert.deepEqual({ returned, automatic, manual, final }, {
      returned: expires ? clean : fails ? statsOnly ? { ...clean, pairs: [], stats: false, statsError: true } :
        { ...clean, cards: [], preview: false, previewError: true } : conflict ? { ...clean, stats: false, preview: false, conflict: true } : clean,
      automatic: expires ? ['stats', 'list'] : [],
      manual: !expires && (fails || conflict) ? [recoveryPart === 'stats' ? 'stats' : 'list'] : [],
      final: clean,
    })
  }
}

for (const entry of ['回忆详情', '补记本月']) {
  for (const [outcome, part, timing, wait = 0] of [
    ['预览数量和版本变化', 'preview', '隐藏中', 14999],
    ['预览数量和版本变化', 'preview', '隐藏中', 15000],
    ['预览数量和版本变化', 'preview', '显示后'],
    ['仅版本变化', 'preview', '隐藏中'],
    ['仅版本变化', 'preview', '显示后'],
    ['预览失败', 'preview', '隐藏中'],
    ['预览失败', 'preview', '显示后'],
    ['预览成功', 'preview', '隐藏中'],
    ['统计失败', 'stats', '隐藏中'],
    ['统计失败', 'stats', '显示后'],
    ['统计成功', 'stats', '隐藏中'],
    ['统计失败', 'stats', '隐藏中', 15000],
  ]) {
    cases[`第143轮：${entry}，${timing}收到${outcome}回执${wait ? `，${wait} 毫秒返回` : ''}`] = async () => {
      const key = '2026-11'
      const memories = [
        { ...preview('return-a'), images: ['fixture.jpg'] },
        { ...preview('return-b'), authorRole: 'B' },
      ]
      const ids = memories.map(item => item.id)
      const date = memories[0].momentDate
      const sameDay = [{ date, a: memories[0], b: memories[1] }]
      const statsOnly = part === 'stats'
      // Compose requires a month summary, so fail its first refresh after a successful opening.
      const cachedStats = statsOnly && entry === '补记本月'
      const statsFailure = cachedStats ? 2 : 1
      const countChanged = outcome === '预览数量和版本变化'
      const changed = outcome.endsWith('版本变化')
      const fails = outcome.endsWith('失败')
      const expires = wait === 15000
      const receipt = Promise.withResolvers()
      let previews = 0, stats = 0
      const run = scenario({
        followBackLifecycle: true,
        recordsBySpace: { space: memories },
        async readMonthPage({ year, month, limit }) {
          run.recapCalls.push([limit === 1 ? 'photo' : 'list', year, month])
          if (month !== 11) return { items: [], total: 0, timelineVersion: 1 }
          const attempt = ++previews
          if (!statsOnly && attempt === 1) throw new Error('合成预览失败')
          if (!statsOnly && attempt === 2) await receipt.promise
          return { items: countChanged && attempt === 2 ? memories.slice(0, 1) : memories,
            total: 2, timelineVersion: changed ? 2 : 1 }
        },
        async recapStatsResponse(_year, month, includeSameDay, pairing) {
          if (month !== 11) return {}
          if (typeof pairing === 'object') return { sameDayStatus: 'complete', sameDay }
          const attempt = ++stats
          if (statsOnly && attempt === statsFailure) throw new Error('合成统计失败')
          if (statsOnly && attempt === statsFailure + 1) await receipt.promise
          return { recapCandidates: { month: key, version: changed && attempt > 1 ? 2 : 1, pairs: [[date, ...ids]] },
            ...(includeSameDay ? { sameDayStatus: 'complete', sameDay } : {}) }
        },
      })
      const list = run.openMoments()
      await list.onShow()
      const controls = recapRetryControls(list)
      const frame = () => [
      ...nodes(renderMoments(list.data)),
      ...(list.data.embeddedMapActivated && list.embeddedMap ? nodes(renderEmbeddedMap({ ...list.embeddedMap.data, ...list.embeddedMap.properties })) : []),
    ]
      tapMomentsControl(list, frame().find(node => node.attr?.bindtap === switchView && node.attr['data-mode'] === 'recap'))
      await tick()
      if (cachedStats) await list.onPullDownRefresh()
      assert.equal(controls.part(part)?.attr.disabled, false)
      const reads = () => run.recapCalls.filter(([, , month]) => month === 11).map(([method]) => method)
      const beforeRetry = reads().length
      const retrying = tapMomentsControl(list, controls.part(part))
      await tick()
      const retryReads = reads()
      assert.deepEqual(retryReads.slice(beforeRetry), [statsOnly ? 'stats' : 'list'])
      const settle = async () => {
        if (fails) receipt.reject(new Error('合成重试再次失败'))
        else receipt.resolve()
        await retrying
        await tick()
      }
      let goBack
      if (entry === '回忆详情') {
        tapMomentsControl(list, frame().find(node => node.attr?.['data-id'] === ids[0] &&
          (statsOnly ? node.attr['data-detail-scope'] === 'recap' : node.attr.bindtap === 'onTapRecapSameDay')))
        const navigation = run.navigations.at(-1)
        assert.equal(new URLSearchParams(navigation.url.split('?')[1]).get('id'), ids[0])
        const detail = await run.openDetail(navigation.url)
        assert.equal(run.pages.at(-1), detail)
        assert.deepEqual(run.detailReads, [ids[0]])
        goBack = run.nativeBack
      } else {
        tapMomentsControl(list, recapActions(list)[0])
        assert.deepEqual(run.destinations, [`${route}?recapMonth=${key}`])
        const form = await run.openCompose(run.destinations[0])
        assert.equal(run.pages.at(-1), form)
        const exit = nodes(renderCompose(form.data)).find(node => node.attr?.bindtap === exitBinding)
        if (exit) goBack = () => chooseComposeExit(form, exit)
        else goBack = run.nativeBack
      }
      assert.equal(list.pageVisible, false)
      const receiptDelay = countChanged && wait ? 10000 : 0
      run.advance(receiptDelay)
      if (timing === '隐藏中') await settle()
      assert.deepEqual(reads(), retryReads)
      run.advance(wait - receiptDelay)
      await goBack()
      assert.deepEqual(run.backCalls, [list.route])
      assert.equal(run.pages.at(-1), list)
      assert.equal(list.pageVisible, true)
      if (timing === '显示后') {
        await tick()
        assert.match(text(renderMoments(list.data)), /正在翻看这一月…/)
        assert.deepEqual(reads(), retryReads)
        await settle()
      }
      await run.foreground
      await tick()
      const sample = () => {
        const banner = controls.banner()
        const message = banner ? text(banner) : ''
        return {
          cards: frame().filter(node => withClass(node, 'recap-photo-card')).map(node => node.attr['data-id']),
          pairs: controls.pairIds(),
          stats: controls.part('stats')?.attr.disabled ?? null,
          preview: controls.part('preview')?.attr.disabled ?? null,
          statsError: message.includes('统计待更新'), previewError: message.includes('预览待更新'),
          countError: message.includes('预览数量有更新'), versionError: message.includes('本月回忆有更新，请重试'),
        }
      }
      const returned = sample()
      const automatic = reads().slice(retryReads.length)
      for (const recovery of changed ? ['stats', 'preview'] : fails ? [part] : []) {
        const control = controls.part(recovery)
        if (control?.attr.disabled === false) await tapMomentsControl(list, control)
      }
      await tick()
      const manual = reads().slice(retryReads.length + automatic.length)
      const final = sample()
      console.log(`round 143 ${entry} ${timing} ${outcome} ${wait}: ` + JSON.stringify({ returned, automatic, manual, final }))
      const clean = { cards: ids, pairs: ids, stats: null, preview: null,
        statsError: false, previewError: false, countError: false, versionError: false }
      const expected = changed ? { ...clean, cards: countChanged ? ids.slice(0, 1) : ids, stats: false, preview: false,
        previewError: countChanged, countError: countChanged, versionError: true } :
        fails && statsOnly ? { ...clean, pairs: cachedStats ? ids : [], stats: false, statsError: true } :
          fails ? { ...clean, cards: [], preview: false, previewError: true } : clean
      const expiredPreview = { ...clean, cards: ids.slice(0, 1), preview: false, previewError: true, countError: true }
      assert.deepEqual({ returned, automatic, manual, final }, {
        returned: expires ? countChanged ? expiredPreview : clean : expected,
        automatic: expires ? countChanged ? ['stats'] : ['stats', 'list'] : [],
        manual: expires ? countChanged ? ['list'] : [] :
          countChanged ? ['stats', 'list'] : changed || statsOnly && fails ? ['stats'] : fails ? ['list'] : [],
        final: clean,
      })
    }
  }
}

function recapReadFixture({ count = 8, oldCloud = false, failure } = {}) {
  let fail = failure
  const calls = []
  const rows = Array.from({ length: count }, (_, index) => ({
    ...preview(`recap-${index}`), content: `第 ${index + 1} 条回忆`, kind: 'post',
    momentDate: `2026-11-${String(20 - index).padStart(2, '0')}`,
    ...(index === 6 ? { images: ['cloud://fixture/early.jpg'], coverUrl: 'https://example.invalid/early.jpg' } : {}),
  }))
  const fixture = scenario({ async invokeCloud(action, payload) {
    calls.push({ action, payload })
    const { year, month, limit, recapOldestYear, recapPreview, mediaFilter } = payload
    const result = data => ({ ok: true, data })
    if (action === 'getOnThisDay') return result([])
    if (recapOldestYear) return result({ oldestYear: 2026 })
    const entries = month && month !== 11 ? [] : rows
    if (month === 11 && fail && (fail === 'stats' ? action === 'getMomentsStats' : action === 'listMoments' && limit === 6)) {
      return { ok: false, error: '合成读取失败' }
    }
    if (action === 'getMomentsStats') {
      return result({ year, month, total: entries.length, countA: entries.length, countB: 0, placeCount: 0,
        recapCandidates: { month: `2026-${month}`, version: 7, pairs: [] }, sameDayStatus: 'complete', sameDay: [] })
    }
    assert.equal(action, 'listMoments')
    const selected = mediaFilter === 'image' ? entries.filter(row => row.images?.length) : entries
    return result({ items: selected.slice(0, limit).map(row => recapPreview && !oldCloud ? row : {
      ...row, commentCount: 2, likeCount: 2, likedByMe: true,
    }), total: selected.length, hasMore: selected.length > limit, nextCursor: null, timelineVersion: 7 })
  } })
  return { ...fixture, calls, recover() { fail = undefined } }
}

cases['P-2 B 邻月延后 1500 ms，在隐藏、卸载、换月和换视图时取消'] = async () => {
  for (const cancel of ['hide', 'unload', 'month', 'view', null]) {
    const scheduled = []
    const h = scenario({ onRecapWarmupScheduled(run, delay, timer) { scheduled.push({ run, delay, timer }) } })
    const list = await openRecap(h)
    const warmer = scheduled.find(item => item.delay === 1500)
    assert.equal(warmer?.delay, 1500)
    assert.equal(warmer.timer.unrefCalled, true)
    const neighborReads = () => h.recapCalls.filter(([, , month]) => month !== 11).length
    assert.equal(neighborReads(), 0)
    if (cancel === 'hide') list.onHide()
    if (cancel === 'unload') list.onUnload()
    if (cancel === 'month') void list.loadRecap(false, { month: 10 })
    if (cancel === 'view') switchTo(list, 'map')
    assert.equal(warmer.timer.cancelled, Boolean(cancel))
    const before = neighborReads()
    warmer.run()
    await tick()
    if (cancel !== 'month') assert.equal(neighborReads() - before, cancel ? 0 : 2)
    assert.ok(!h.recapCalls.some(([, , month]) => month === 12), '跳过 11 月之后的未来月预热')
    if (cancel !== 'unload') list.onUnload()
  }
}

cases['第160轮：首屏、早期照片及邻月预热使用预览选项，整月保留互动并兼容旧云'] = async () => {
  async function run(oldCloud) {
    const fixture = recapReadFixture({ oldCloud })
    const list = await openRecap(fixture)
    const frame = nodes(renderMoments(list.data))
    const reads = () => fixture.calls.filter(({ action, payload }) => action === 'listMoments' && payload.month)
      .map(({ payload }) => [payload.month, payload.limit, payload.recapPreview, payload.mediaFilter])
    assert.deepEqual(reads(), [[11, 6, true, undefined], [11, 1, true, 'image'], [10, 6, true, undefined]])
    assert.equal(list.data.recapStats.total, 8)
    assert.equal(frame.filter(node => withClass(node, 'recap-photo-card')).length, 7)
    assert.equal(list.data.recapAlbumCovers['2026-11'].memory.coverUrl, 'https://example.invalid/early.jpg')
    await tapMomentsControl(list, frame.find(node => node.attr?.bindtap === 'onOpenRecap'))
    await tick()
    assert.deepEqual(reads().slice(3), [[11, 20, undefined, undefined]])
    const timeline = nodes(renderMoments(list.data))
    assert.equal(timeline.find(node => node.attr?.catchtap === 'onToggleSceneLike').attr.ariaLabel, '已点赞，取消点赞，2 个赞')
    assert.equal(text(timeline.find(node => withClass(node, 'scene__pulse-comments'))), '2 条留言')
    list.onUnload()
    return structuredClone(frame)
  }
  assert.deepEqual(await run(false), await run(true))
}

cases['第160轮：空月及统计、预览单独失败后的重试保留预览范围'] = async () => {
  const empty = recapReadFixture({ count: 0 })
  const emptyPage = await openRecap(empty)
  assert.equal(emptyPage.data.recapStats.total, 0)
  assert.match(text(renderMoments(emptyPage.data)), /这个月还很安静/)
  assert.ok(empty.calls.filter(({ action }) => action === 'listMoments').every(({ payload }) => !payload.mediaFilter))
  emptyPage.onUnload()

  for (const part of ['stats', 'preview']) {
    const fixture = recapReadFixture({ count: 6, failure: part })
    const list = await openRecap(fixture)
    const frame = nodes(renderMoments(list.data))
    assert.equal(list.data.recapMemories.length, part === 'stats' ? 6 : 0)
    assert.equal(list.data.recapStats?.total, part === 'stats' ? undefined : 6)
    assert.equal(fixture.calls.some(({ payload }) => payload.month === 10 || payload.month === 12), false)
    const retry = frame.find(node => node.attr?.catchtap === 'onRetryRecapPart' && node.attr['data-part'] === part)
    const start = fixture.calls.length
    fixture.recover()
    await tapMomentsControl(list, retry)
    await tick()
    assert.deepEqual(fixture.calls.slice(start).map(({ action, payload }) => [action, payload.month, payload.recapPreview]),
      [part === 'stats' ? ['getMomentsStats', 11, undefined] : ['listMoments', 11, true]])
    assert.equal(list.data.recapStats.total, 6)
    assert.equal(list.data.recapMemories.length, 6)
    assert.equal(list.data.secondaryError, '')
    list.onUnload()
  }
}

cases['第160轮：同页同条件的预览和普通读取各自去重'] = async () => {
  const fixture = recapReadFixture()
  const list = fixture.openMoments()
  await list.onShow()
  fixture.calls.length = 0
  const options = { year: 2026, month: 11, limit: 6, cursor: null }
  const [recap, timeline] = await Promise.all([
    fixture.listMomentsPage({ ...options, recapPreview: true }), fixture.listMomentsPage(options),
    fixture.listMomentsPage({ ...options, recapPreview: true }), fixture.listMomentsPage(options),
  ])
  assert.deepEqual(fixture.calls.map(({ action, payload }) => [action, payload.recapPreview]),
    [['listMoments', true], ['listMoments', undefined]])
  assert.equal(recap.items[0].commentCount, undefined)
  assert.deepEqual([timeline.items[0].commentCount, timeline.items[0].likeCount], [2, 2])
  list.onUnload()
}

for (const entry of ['同日详情返页', '空白回顾返页', '同日详情返页后切换视图']) {
  cases[`第166轮：${entry}时慢预览期间的滚动恢复`] = async () => {
    const cold = entry === '空白回顾返页'
    const switched = entry === '同日详情返页后切换视图'
    const memories = [preview('same-day-a'), { ...preview('same-day-b'), authorRole: 'B' }]
    const date = memories[0].momentDate
    const sameDay = [{ date, a: memories[0], b: memories[1] }]
    const started = Promise.withResolvers()
    const receipt = Promise.withResolvers()
    let previews = 0
    const run = scenario({
      followBackLifecycle: true,
      feedItems: memories,
      recordsBySpace: { space: memories },
      async readMonthPage({ month }) {
        if (month !== 11) return { items: [], total: 0 }
        if (++previews === 1 && !cold) throw new Error('合成预览失败')
        started.resolve()
        await receipt.promise
        return { items: memories, total: memories.length, timelineVersion: 1 }
      },
      async recapStatsResponse(_year, month, includeSameDay) {
        if (month !== 11) return {}
        return { countA: 1, countB: 1, recapCandidates: { month: '2026-11', version: 1, pairs: [[date, ...memories.map(item => item.id)]] },
          ...(includeSameDay ? { sameDayStatus: 'complete', sameDay } : {}) }
      },
    })
    const list = run.openMoments()
    const frame = () => [
      ...nodes(renderMoments(list.data)),
      ...(list.data.embeddedMapActivated && list.embeddedMap ? nodes(renderEmbeddedMap({ ...list.embeddedMap.data, ...list.embeddedMap.properties })) : []),
    ]
    const tab = mode => tapMomentsControl(list, frame().find(node => node.attr?.bindtap === switchView && node.attr['data-mode'] === mode))
    const cards = name => frame().filter(node => withClass(node, name))
    await list.onShow()
    if (cold) list.onPageScroll({ scrollTop: 620 })
    tab('recap')
    await tick()
    assert.equal(cards('recap-photo-card').length, 0)
    assert.equal(cards('recap-same-day__card').length, cold ? 0 : 2)
    let returning
    if (cold) {
      list.onHide()
      returning = list.onShow()
    } else {
      list.onPageScroll({ scrollTop: 620 })
      tapMomentsControl(list, cards('recap-same-day__card')[0])
      await run.openDetail(run.navigations.at(-1).url)
      assert.deepEqual(run.detailReads, [memories[0].id])
      await run.nativeBack()
      returning = run.foreground
    }
    await started.promise
    if (switched) tab('collections')
    await tick()
    const pending = {
      scrolls: [...run.restoredScroll], previews: cards('recap-photo-card').length,
      sameDay: cards('recap-same-day__card').length, loading: list.data.recapLoading,
    }
    receipt.resolve()
    await returning
    await tick()
    const settled = { scrolls: [...run.restoredScroll], previews: cards('recap-photo-card').length, mode: list.data.viewMode }
    console.log(`第166轮 ${entry}：${JSON.stringify({ pending, settled, reads: previews })}`)
    assert.equal(previews, cold ? 1 : 2)
    assert.deepEqual(settled, { scrolls: switched ? [] : [620], previews: switched ? 0 : 2, mode: switched ? 'collections' : 'recap' })
    assert.deepEqual(pending, { scrolls: cold || switched ? [] : [620], previews: 0, sameDay: cold || switched ? 0 : 2, loading: !switched })
    list.onUnload()
  }
}

for (const issue of ['统计失败', '预览失败', '版本不一致']) {
  cases[`第166轮：确认空月后返页${issue}时封面提示可以查看当月回忆`] = async () => {
    let expired = false
    const monthReads = []
    const run = scenario({
      async readMonthPage({ year, month, recapPreview }) {
        if (month === 11) {
          monthReads.push([year, month, Boolean(recapPreview)])
          if (expired && recapPreview && issue === '预览失败') throw new Error('合成预览失败')
        }
        return { items: [], total: 0, timelineVersion: expired && month === 11 && issue === '版本不一致' ? 2 : 1 }
      },
      async recapStatsResponse(year, month) {
        if (expired && month === 11 && issue === '统计失败') throw new Error('合成统计失败')
        return { recapCandidates: { month: `${year}-${String(month).padStart(2, '0')}`, version: 1, pairs: [] },
          sameDayStatus: 'complete', sameDay: [] }
      },
    })
    const list = await openRecap(run)
    const cover = () => nodes(renderMoments(list.data)).find(node => withClass(node, 'recap-cover') && node.attr['data-key'] === '2026-11')
    const sample = node => ({
      disabled: recapCoverOpen(node).attr.disabled, copy: text(nodes(node).find(child => withClass(child, 'recap-cover__sub'))),
      count: text(nodes(node).find(child => withClass(child, 'recap-cover__number'))),
    })
    assert.deepEqual(sample(cover()), { disabled: true, copy: '本月没有回忆', count: '0' })
    list.onHide()
    run.advance(16_000)
    expired = true
    await list.onShow()
    await tick()
    assert.deepEqual([list.data.recapStatsFailed, list.data.recapPreviewFailed, list.data.recapTotalsChanged],
      ['统计失败', '预览失败', '版本不一致'].map(state => state === issue))
    const current = cover()
    const returned = sample(current)
    tapMomentsControl(list, recapCoverOpen(current))
    await tick()
    const opened = [list.data.viewMode, list.data.dateYear, list.data.dateMonth]
    console.log(`第166轮 空月返页${issue}：${JSON.stringify({ returned, opened, monthReads })}`)
    assert.deepEqual(opened, ['timeline', 2026, 11])
    assert.deepEqual(monthReads, [[2026, 11, true], [2026, 11, true], [2026, 11, false]])
    assert.deepEqual(returned, { disabled: false, copy: '查看当月回忆 →', count: '0' })
    list.onUnload()
  }
}

for (const { label, year, now, advance = 16000, target } of [
  { label: '同年异月', year: 2026, target: '2026-11' },
  { label: '跨年', year: 2025, target: '2026-11' },
  { label: '北京时间刚跨年（设备仍在去年）', year: 2026, now: '2026-12-31T15:59:30Z', advance: 30000, target: '2027-01' },
]) {
  cases[`第168轮：${label}一键回本月，控件同步且丢弃旧回包`] = async () => {
    const { promise: oldMonth, resolve: finishOldMonth } = Promise.withResolvers()
    const today = { ...preview('当月回忆'), momentDate: `${target}-01` }
    const test = scenario({ now, tz: 'America/Los_Angeles', recordsBySpace: { space: [today] } })
    test.responses.set(`${year}-6`, () => oldMonth)
    const list = await openRecap(test)
    const frame = () => [
      ...nodes(renderMoments(list.data)),
      ...(list.data.embeddedMapActivated && list.embeddedMap ? nodes(renderEmbeddedMap({ ...list.embeddedMap.data, ...list.embeddedMap.properties })) : []),
    ]
    const home = () => frame().find(node => node.tag === 'wx-button' && text(node) === '回本月')
    const album = () => frame().find(node => node.tag === 'wx-swiper' && withClass(node, 'recap-album'))
    const picker = () => frame().find(node => node.attr?.bindchange === pickYear)
    const swipe = (swiper, current, source = 'touch') => {
      const slide = nodes(swiper).filter(node => node.tag === 'wx-swiper-item')[current]
      return list[swiper.attr.bindchange]({ currentTarget: { dataset: { revision: swiper.attr['data-revision'] } },
        detail: { current, currentItemId: slide.attr.itemId, source } })
    }
    const selected = () => {
      const swiper = album()
      return nodes(swiper).filter(node => node.tag === 'wx-swiper-item')[swiper.attr.current].attr.itemId
    }
    assert.equal(home(), undefined, '当前月不显示回本月')
    if (year !== list.data.recapYear) {
      selectYear(list, list.data.recapYears.indexOf(year))
      assert.equal(list.data.recapYears[picker().attr.value], year, '正常年份选择仍生效')
      assert.match(text(picker()), new RegExp(`${year} 年`))
    }
    selectMonth(list, 6)
    assert.equal(selected(), `${year}-06`)
    assert.equal(list.data.recapLoading, true)
    assert.deepEqual(test.recapCalls.filter(([, y, m]) => y === year && m === 6), [['stats', year, 6], ['list', year, 6]])
    const beforeJump = album()
    const beforePicker = picker()
    const button = home()
    assert.ok(button, '历史月份应提供编译 WXML 的回本月按钮')
    test.advance(advance)
    const from = test.recapCalls.length
    tapMomentsControl(list, button)
    const [targetYear, targetMonth] = target.split('-').map(Number)
    assert.equal(selected(), target, '一次点击即选中业务年月')
    assert.equal(list.data.recapYears[picker().attr.value], targetYear)
    assert.match(text(picker()), new RegExp(`${targetYear} 年`))
    assert.equal(frame().find(node => node.attr?.bindtap === pickMonth && node.attr.ariaPressed).attr['data-month'], targetMonth)
    assert.equal(home(), undefined, '不等请求返回就收起入口')
    assert.notEqual(album().attr['data-revision'], beforeJump.attr['data-revision'], '程序跳月刷新原生 swiper')
    if (targetYear !== year) {
      assert.notEqual(picker().attr['data-revision'], beforePicker.attr['data-revision'])
      list[beforePicker.attr.bindchange]({ currentTarget: { dataset: { revision: beforePicker.attr['data-revision'] } },
        detail: { value: String(beforePicker.attr.value) } })
    }
    swipe(beforeJump, beforeJump.attr.current - 1)
    const freshAlbum = album()
    const neighborIndex = freshAlbum.attr.current - 1
    swipe(freshAlbum, neighborIndex, '')
    assert.equal(selected(), target, '旧控件和程序回调都不能改掉跳转结果')
    assert.deepEqual(test.recapCalls.slice(from), [['stats', targetYear, targetMonth], ['list', targetYear, targetMonth]],
      '点击只发出目标月的即时读，不经过另一个年/月')
    await tick()
    assert.deepEqual(list.data.recapMemories.map(item => item.id), [today.id])
    finishOldMonth([{ ...preview('迟到的历史月份'), momentDate: `${year}-06-01` }])
    await tick()
    assert.equal(selected(), target)
    assert.equal(home(), undefined)
    assert.deepEqual(list.data.recapMemories.map(item => item.id), [today.id])
    swipe(album(), neighborIndex)
    await tick()
    const neighbor = nodes(freshAlbum).filter(node => node.tag === 'wx-swiper-item')[neighborIndex].attr.itemId
    assert.equal(selected(), neighbor, '更新后的 swiper 仍接受真正的横滑')
    assert.ok(home())
    list.onUnload()
  }
}

cases['第168轮：停在当月跨过北京时间月界后出现回本月，不自动跳转'] = async () => {
  const timers = []
  const test = scenario({ now: '2026-11-30T15:59:30Z', tz: 'America/Los_Angeles',
    onBusinessTimerScheduled: (callback, delay) => timers.push({ callback, delay }) })
  const list = await openRecap(test)
  const frame = () => nodes(renderMoments(list.data))
  const home = () => frame().find(node => node.attr?.bindtap === 'onReturnToCurrentRecapMonth')
  const caption = () => text(frame().find(node => withClass(node, 'recap-album-nav__current')))
  assert.equal(caption(), '2026 年 11 月')
  assert.equal(home(), undefined)
  const midnight = timers.shift()
  assert.equal(midnight.delay, 30000)
  const from = test.recapCalls.length
  test.advance(midnight.delay)
  midnight.callback()
  assert.equal(caption(), '2026 年 11 月')
  assert.deepEqual(test.recapCalls.slice(from), [])
  tapMomentsControl(list, home())
  await tick()
  assert.equal(caption(), '2026 年 12 月')
  assert.equal(home(), undefined)
  assert.deepEqual(test.recapCalls.slice(from).filter(([, year, month]) => year === 2026 && month === 12),
    [['stats', 2026, 12], ['list', 2026, 12]])
  list.onUnload()
}

cases['第361轮：上一年同月复用选月、空月、缓存、回本月与返相册'] = async () => {
  const years = Promise.withResolvers()
  let yearReads = 0
  const record = { ...preview('上一年十一月的合成回忆'), momentDate: '2025-11-20' }
  const run = scenario({ startDate: '2025-01-01', recordsBySpace: { space: [record] },
    oldestRecapYear: () => { yearReads++; return years.promise },
  })
  const list = await openRecap(run)
  const frame = () => nodes(renderMoments(list.data))
  const control = handler => frame().find(node => (node.attr?.bindtap ?? node.attr?.catchtap) === handler)
  const shortcut = () => control('onPreviousRecapYearSameMonth')
  const picker = () => frame().find(node => node.attr?.bindchange === pickYear)
  const selected = () => text(frame().find(node => withClass(node, 'recap-album-nav__current')))
  try {
    assert.equal(shortcut(), undefined, '起始日期已给出上一年，仍需等历史年份确认')
    years.resolve(2025)
    await tick()
    const firstShortcut = shortcut()
    assert.equal(text(firstShortcut), '上一年同月')
    const dateControls = nodes(frame().find(node => withClass(node, 'recap-date-controls')))
    assert.ok(dateControls.some(node => node.attr?.bindchange === pickYear))
    assert.ok(dateControls.some(node => node.attr?.bindtap === 'onPreviousRecapYearSameMonth'))
    selectMonth(list, 6)
    await tick()
    const oldPicker = picker()
    const oldMonth = frame().find(node => node.attr?.bindtap === pickMonth && node.attr['data-month'] === 7)
    const oldHome = control('onReturnToCurrentRecapMonth')
    const emptyShortcut = shortcut()
    const from = run.recapCalls.length
    tapMomentsControl(list, firstShortcut)
    assert.equal(selected(), '2026 年 6 月')
    tapMomentsControl(list, emptyShortcut)
    assert.equal(selected(), '2025 年 6 月')
    assert.equal(list.data.recapYears[picker().attr.value], 2025)
    assert.equal(shortcut(), undefined, '已到确认的最早年')
    list[oldPicker.attr.bindchange]({ currentTarget: { dataset: { revision: oldPicker.attr['data-revision'] } }, detail: { value: '0' } })
    for (const stale of [emptyShortcut, oldMonth, oldHome]) tapMomentsControl(list, stale)
    assert.equal(selected(), '2025 年 6 月')
    assert.deepEqual(run.recapCalls.slice(from), [['stats', 2025, 6], ['list', 2025, 6]])
    await tick()
    assert.equal(frame().find(node => node.tag === 'wx-empty-state' && node.attr.illustration === 'stamp').attr.title, '这个月还很安静')
    assert.ok(run.recapCalls.slice(from).every(([, year, month]) => year === 2025 && [5, 6, 7].includes(month)))
    assert.equal(yearReads, 1)
    tapMomentsControl(list, control('onReturnToCurrentRecapMonth'))
    assert.equal(selected(), '2026 年 11 月')
    assert.equal(control('onReturnToCurrentRecapMonth'), undefined)
    const cached = run.recapCalls.length
    selectMonth(list, 6)
    tapMomentsControl(list, shortcut())
    assert.equal(selected(), '2025 年 6 月')
    assert.deepEqual(run.recapCalls.slice(cached), [], '往返后复用原有月份缓存')
    tapMomentsControl(list, control('onReturnToCurrentRecapMonth'))
    tapMomentsControl(list, shortcut())
    await tick()
    assert.equal(selected(), '2025 年 11 月')
    assert.equal(yearReads, 1)
    const cover = frame().find(node => node.attr?.bindtap === 'onTapRecapCover' && node.attr['data-key'] === '2025-11')
    tapMomentsControl(list, cover)
    await tick()
    assert.deepEqual([list.data.viewMode, list.data.dateYear, list.data.dateMonth], ['timeline', 2025, 11])
    tapMomentsControl(list, control('onReturnToRecapAlbum'))
    await tick()
    assert.equal(selected(), '2025 年 11 月')
    assert.ok(control('onReturnToCurrentRecapMonth'))
    console.log('第361轮：单击到上一年同月，空月即时读 2 次，往返命中缓存 0 次读，返相册保留 2025-11')
  } finally {
    list.onUnload()
  }
}

cases['第361轮：历史年失败后原按钮可重试，换空间与边界收窄拦截旧入口'] = async () => {
  const other = Promise.withResolvers()
  let yearReads = 0, oldest = 2023
  const run = scenario({ startDate: '2026-01-01', oldestRecapYear: async space => {
    if (++yearReads === 1) throw new Error('合成年份请求失败')
    return space === 'space' ? oldest : other.promise
  } })
  const list = await openRecap(run)
  const control = handler => nodes(renderMoments(list.data)).find(node => node.attr?.bindtap === handler)
  const shortcut = () => control('onPreviousRecapYearSameMonth')
  try {
    assert.equal(shortcut(), undefined)
    await tapMomentsControl(list, control('onRetryRecapYears'))
    const stale = shortcut()
    assert.ok(stale)
    oldest = 2026
    await list.onPullDownRefresh()
    assert.equal(shortcut(), undefined)
    tapMomentsControl(list, stale)
    assert.equal(list.data.recapYear, 2026)
    oldest = 2023
    await list.onPullDownRefresh()
    const priorSpace = shortcut()
    assert.ok(priorSpace)
    run.switchSpace('other', 'B')
    const beforeShow = run.recapCalls.length
    tapMomentsControl(list, priorSpace)
    assert.equal(run.recapCalls.length, beforeShow)
    await list.onShow()
    assert.equal(shortcut(), undefined)
    other.resolve(null)
    await tick()
    assert.equal(shortcut(), undefined, '最早记录为空且起始年是当年')
    tapMomentsControl(list, priorSpace)
    assert.equal(list.data.recapYear, 2026)
  } finally {
    list.onUnload()
  }
}

cases['第170轮：首页新稿的日期控件在正文前，选择一次就写入补记日期'] = async () => {
  const h = scenario()
  const landing = await h.openHome()
  const newMemory = nodes(renderHome(landing.data)).find(node => node.attr?.['data-new-draft'] === true)
  tapMomentsControl(landing, newMemory)
  assert.deepEqual(h.destinations, [route])
  const form = await h.openCompose(h.destinations[0])
  const frame = () => renderCompose(form.data)
  const before = frame()
  const [picker] = datePickers(before)
  const positions = nodes(before)
  const textareaIndex = positions.findIndex(node => node.tag === 'wx-textarea')
  const dateBeforeBody = textareaIndex >= 0 && positions.indexOf(picker) < textareaIndex
  assert.equal(picker.attr.disabled, false)
  assert.equal(picker.attr.value, '2026-11-20')
  form[picker.attr.bindchange]({ detail: { value: '2026-08-07' } })
  const after = frame()
  const [selected] = datePickers(after)
  const input = nodes(after).find(node => node.tag === 'wx-textarea')
  form[input.attr.bindinput]({ detail: { value: '合成补记' } })
  await submitFromTemplate(form, '保存')
  console.log(`第170轮 新稿：正文前日期入口=${Number(dateBeforeBody)}，选择=1 次，保存=${h.posts.length} 次，日期=${h.posts[0]?.momentDate}`)
  assert.equal(dateBeforeBody, true)
  assert.match(text(picker), /回忆日期 · 今天$/)
  assert.match(text(selected), /回忆日期 · 2026-08-07$/)
  assert.equal(datePickers(after).length, 1)
  assert.deepEqual(h.posts.map(post => post.momentDate), ['2026-08-07'])
  assert.deepEqual(h.modals, [])
}

cases['第170轮：月回顾在继续旧稿之前区分旧稿原日期和新稿默认日期'] = async () => {
  const { test: h, form, draft, drafts } = await openCrossMonthDraft()
  const choice = renderCompose(form.data)
  const originalDateVisible = text(choice).includes(draft.momentDate)
  assert.match(text(choice), /本次补记的默认日期是 2026-11-20/)
  assert.equal(datePickers(choice).length, 0)
  await submitFromTemplate(form, '继续旧稿')
  const resumed = renderCompose(form.data)
  const [picker] = datePickers(resumed)
  const positions = nodes(resumed)
  const textareaIndex = positions.findIndex(node => node.tag === 'wx-textarea')
  const dateBeforeBody = textareaIndex >= 0 && positions.indexOf(picker) < textareaIndex
  console.log(`第170轮 跨月旧稿：选择前原日期可见=${Number(originalDateVisible)}，正文前日期入口=${Number(dateBeforeBody)}，继续=1 次，发布=${h.posts.length} 次`)
  assert.equal(originalDateVisible, true)
  assert.equal(dateBeforeBody, true)
  assert.equal(picker.attr.disabled, false)
  assert.equal(picker.attr.value, draft.momentDate)
  assert.match(text(picker), /回忆日期 · 2026-09-08$/)
  assert.equal(form.requestId, draft.requestId)
  assert.deepEqual(drafts[''], draft)
  assert.deepEqual([h.saves.length, h.draftClears.length, h.posts.length], [0, 0, 0])
}

for (const entry of ['预览重试', '错误横幅']) {
  cases[`第186轮：同日原文返页后的旧${entry}不能借另一个账号读取`] = async () => {
    const entries = [preview('same-a'), { ...preview('same-b'), authorRole: 'B' }]
    const next = [preview('other-a'), { ...preview('other-b'), authorRole: 'B' }]
    const date = entries[0].momentDate
    let current = entries
    let failed = false
    const run = scenario({
      followBackLifecycle: true, recordsBySpace: { space: entries, other: next },
      async recapStatsResponse(_year, month, requested) {
        return month === 11 && requested ? { sameDayStatus: 'complete', sameDay: [{ date, a: current[0], b: current[1] }] } : {}
      },
    })
    run.responses.set('2026-11', method => {
      if (method === 'list' && failed) throw new Error('合成预览读取失败')
      return current
    })
    const list = await openRecap(run)
    const controls = recapRetryControls(list)
    const frame = () => [
      ...nodes(renderMoments(list.data)),
      ...(list.data.embeddedMapActivated && list.embeddedMap ? nodes(renderEmbeddedMap({ ...list.embeddedMap.data, ...list.embeddedMap.properties })) : []),
    ]
    const cards = () => frame().filter(node => withClass(node, 'recap-photo-card')).map(node => node.attr['data-id'])
    failed = true
    await list.onPullDownRefresh()
    list.onPageScroll({ scrollTop: 620 })
    tapMomentsControl(list, frame().find(node => node.attr?.bindtap === 'onTapRecapSameDay'))
    await run.openDetail(run.navigations.at(-1).url)
    await run.nativeBack()
    await run.foreground
    await tick()
    assert.deepEqual([run.detailReads, run.restoredScroll, controls.pairIds()], [['same-a'], [620], ['same-a', 'same-b']])
    const old = entry === '预览重试' ? controls.part('preview') : controls.banner()
    const readCount = run.recapCalls.length
    const reads = from => run.recapCalls.slice(from).filter(([, , month]) => month === 11).map(([method]) => method)
    current = next
    run.switchSpace('other', 'B', 'other-user')
    await tapMomentsControl(list, old)
    await tick()
    const stale = { reads: reads(readCount), loading: list.data.recapLoading }
    await list.onShow()
    await tick()
    assert.deepEqual([controls.pairIds(), cards()], [['other-b', 'other-a'], []])
    failed = false
    const beforeRetry = run.recapCalls.length
    await tapMomentsControl(list, controls.part('preview'))
    const recovered = { reads: reads(beforeRetry), cards: cards(), retry: Boolean(controls.part('preview')) }
    console.log(`第186轮 同日返页${entry}：${JSON.stringify({ scroll: run.restoredScroll, stale, recovered })}`)
    assert.deepEqual(recovered, { reads: ['list'], cards: ['other-b', 'other-a'], retry: false })
    assert.deepEqual(stale, { reads: [], loading: false })
    list.onUnload()
  }
}

cases['第186轮：从月回顾连续查看预览照片，不必先打开原文'] = async () => {
  const photoUrls = ['https://example.invalid/first.jpg', 'https://example.invalid/second.jpg']
  const [first, second] = photoUrls.map((url, index) => ({
    ...preview(`photo-${index + 1}`, `https://example.invalid/thumb-${index + 1}.jpg`), images: [url],
  }))
  const video = { ...preview('video', 'https://example.invalid/poster.jpg'), images: [], videos: ['https://example.invalid/motion.mp4'] }
  const live = { ...preview('live', 'https://example.invalid/live.jpg'), images: [], livePhotos: [
    { cover: 'https://example.invalid/live.jpg', video: 'https://example.invalid/live.mp4', duration: 2 },
  ] }
  const previews = []
  const photos = [first, video, second, live, preview('text')]
  const h = scenario({ followBackLifecycle: true, recordsBySpace: { space: photos },
    resolveCloudUrls: async ids => Object.fromEntries(ids.map(id => [id, id])),
    onPreviewImage(options) {
      previews.push([options.current, [...options.urls]])
      options.success?.({ errMsg: 'previewImage:ok' })
    },
  })
  const list = await openRecap(h)
  const frame = () => nodes(renderMoments(list.data))
  const card = id => frame().find(node => node.attr?.['data-detail-scope'] === 'recap' && node.attr['data-id'] === id)
  const browse = () => frame().filter(node => node.attr?.bindtap === 'onPreviewRecapPhoto')
  const start = h.recapCalls.length
  const entry = browse()[0]
  const openFromDetail = async id => {
    tapMomentsControl(list, card(id))
    const detail = await h.openDetail(h.navigations.at(-1).url)
    await tick()
    const detailFrame = nodes(renderDetail(detail.data))
    const image = detailFrame.find(node => node.attr?.bindload === 'onImgLoad')
    detail[image.attr.bindload]({ currentTarget: { dataset: { key: image.attr['data-key'], src: image.attr['data-src'] } } })
    await tapMomentsControl(detail, detailFrame.find(node => node.attr?.bindtap === 'onTapImage'))
  }
  if (entry) await tapMomentsControl(list, entry)
  else {
    await openFromDetail(first.id)
    await h.nativeBack()
    await h.foreground
    await openFromDetail(second.id)
  }
  // Derived native gestures (not replayed here): swipe once, or close the first photo before returning to the month.
  const operations = entry ? 2 : 6
  const observed = { entries: browse().length, operations,
    launches: previews.map(([current, urls]) => ({ current, urls })), detailReads: [...h.detailReads],
    neighborReads: h.neighborReads.length, monthReads: h.recapCalls.length - start }
  console.log(`第186轮 连续查看两张：${JSON.stringify(observed)}`)
  assert.deepEqual(observed, { entries: 1, operations: 2,
    launches: [{ current: photoUrls[0], urls: photoUrls }], detailReads: [], neighborReads: 0, monthReads: 0 })
  assert.equal(text(entry), '看本页照片')
  assert.match(text(renderMoments(list.data)), /打开后可左右滑动/)
  tapMomentsControl(list, card(second.id))
  await h.openDetail(h.navigations.at(-1).url)
  assert.deepEqual(h.detailReads, [second.id])
  list.onUnload()
}

for (const failure of ['签链失败', '原生预览失败']) {
  cases[`第186轮：${failure}后可从原卡片重试，不重读月份`] = async () => {
    const first = 'cloud://fixture/first.jpg'
    const second = 'cloud://fixture/second.jpg'
    const thumb = 'https://example.invalid/thumb.jpg'
    const original = 'https://example.invalid/first.jpg?sign=old'
    const fresh = 'https://example.invalid/first.jpg?sign=fresh'
    const next = 'https://example.invalid/second.jpg'
    const photos = [first, second].map((id, i) => ({
      ...preview(`photo-${i + 1}`, i ? next : thumb), images: [id],
      ...(i ? {} : { storedPreviewURLs: [thumb], previewOriginals: { [thumb]: first } }),
    }))
    const nativeFailure = failure === '原生预览失败'
    const signed = new Map(nativeFailure ? [[first, original], [second, next]] : [])
    const requests = [], invalidated = [], launches = []
    const sign = Promise.withResolvers()
    const h = scenario({ recordsBySpace: { space: photos },
      peekCachedUrl: id => signed.get(id) ?? '',
      invalidateCachedUrl: id => { invalidated.push(id); signed.delete(id) },
      async resolveCloudUrls(ids) {
        requests.push([...ids])
        if (!nativeFailure && requests.length === 1) await sign.promise
        if (requests.length > 1 || nativeFailure) {
          signed.set(first, fresh)
          signed.set(second, next)
        }
        return Object.fromEntries(signed)
      },
      onPreviewImage(options) { launches.push(options) },
    })
    const list = await openRecap(h)
    const button = () => nodes(renderMoments(list.data)).find(node => node.attr?.bindtap === 'onPreviewRecapPhoto')
    const before = h.recapCalls.length
    // Both failures use the same current control and leave the original card intact.
    const old = button()
    assert.equal(text(old), '看本页照片')
    const pending = tapMomentsControl(list, old)
    if (nativeFailure) {
      assert.equal(requests.length, 0, 'cached links do not wait for signing')
      assert.deepEqual([launches[0].current, [...launches[0].urls]], [original, [original, next]])
      launches[0].fail({ errMsg: 'previewImage:fail' })
      launches[0].complete({ errMsg: 'previewImage:fail' })
    } else {
      assert.equal(text(button()), '正在打开照片…')
      assert.equal(button().attr.disabled, true)
      await tapMomentsControl(list, old)
      assert.deepEqual(requests, [[first, second]])
      assert.equal(launches.length, 0)
      sign.resolve()
    }
    await pending
    assert.equal(button().attr.disabled, false)
    assert.deepEqual(h.toasts, ['照片未能打开，请再点一次'])
    await tapMomentsControl(list, button())
    const last = launches.at(-1)
    last.success({ errMsg: 'previewImage:ok' })
    assert.deepEqual([last.current, [...last.urls]], [fresh, [fresh, next]])
    assert.deepEqual(requests, nativeFailure ? [[first]] : [[first, second], [first, second]])
    assert.deepEqual(invalidated, nativeFailure ? [first] : [])
    assert.deepEqual([h.recapCalls.length - before, h.navigations.length], [0, 0])
    console.log(`第186轮 ${failure}恢复：${JSON.stringify({ requests: requests.length, previews: launches.length, monthReads: 0, toasts: h.toasts.length })}`)
    list.onUnload()
  }
}

for (const exit of ['隐藏返页', '切月再切回', '账号往返', '原图刷新']) {
  cases[`第186轮：${exit}后迟到签链不能打开旧照片`] = async () => {
    const oldID = 'cloud://fixture/old.jpg'
    const newID = 'cloud://fixture/new.jpg'
    let item = { ...preview('photo', 'https://example.invalid/thumb.jpg'), images: [oldID] }
    const first = Promise.withResolvers()
    const launches = [], requests = []
    const h = scenario({ recordsBySpace: { space: [item] },
      async resolveCloudUrls(ids) {
        requests.push([...ids])
        if (requests.length === 1) await first.promise
        return Object.fromEntries(ids.map(id => [id, `https://example.invalid/${id.split('/').at(-1)}`]))
      },
      onPreviewImage(options) { launches.push(options.current); options.success({ errMsg: 'previewImage:ok' }) },
    })
    h.responses.set('2026-11', () => [item])
    const list = await openRecap(h)
    const button = () => nodes(renderMoments(list.data)).find(node => node.attr?.bindtap === 'onPreviewRecapPhoto')
    const initial = button()
    const pending = tapMomentsControl(list, initial)
    assert.equal(button().attr.disabled, true)
    if (exit === '隐藏返页') {
      list.onHide()
      await list.onShow()
    } else if (exit === '切月再切回') {
      selectMonth(list, 10)
      await tick()
      selectMonth(list, 11)
      await tick()
    } else if (exit === '账号往返') {
      h.switchSpace('other', 'B', 'other-user')
      h.switchSpace('space', 'A', 'author')
    } else {
      item = { ...item, images: [newID] }
      await list.onPullDownRefresh()
    }
    first.resolve()
    await pending
    if (exit !== '账号往返') await tapMomentsControl(list, initial)
    assert.deepEqual([launches.length, h.toasts.length, button().attr.disabled], [0, 0, false])
    await tapMomentsControl(list, button())
    assert.deepEqual(requests, [[oldID], [exit === '原图刷新' ? newID : oldID]])
    assert.deepEqual(launches, [exit === '原图刷新' ? 'https://example.invalid/new.jpg' : 'https://example.invalid/old.jpg'])
    list.onUnload()
  }
}

cases['第186轮：同日原文打开后，旧签链即使在极快关闭详情后返回也不弹图'] = async () => {
  const photo = { ...preview('photo', 'https://example.invalid/thumb.jpg'), images: ['cloud://fixture/photo.jpg'] }
  const sameDay = { date: photo.momentDate, a: photo, b: { id: 'same-b', content: '合成原文' } }
  const sign = Promise.withResolvers()
  const previews = []
  const h = scenario({ recordsBySpace: { space: [photo] },
    async recapStatsResponse(_, month, requested) {
      return month === 11 && requested ? { sameDayStatus: 'complete', sameDay: [sameDay] } : {}
    },
    async resolveCloudUrls() {
      await sign.promise
      return { [photo.images[0]]: 'https://example.invalid/photo.jpg' }
    },
    onPreviewImage(options) { previews.push(options.current); options.success({ errMsg: 'previewImage:ok' }) },
  })
  const list = await openRecap(h)
  const frame = () => nodes(renderMoments(list.data))
  const button = () => frame().find(node => node.attr?.bindtap === 'onPreviewRecapPhoto')
  const pending = tapMomentsControl(list, button())
  assert.equal(button().attr.disabled, true)
  tapMomentsControl(list, frame().find(node => node.attr?.bindtap === 'onTapRecapSameDay'))
  assert.match(h.navigations.at(-1).url, /id=photo/)
  // Exercise the close event before any page lifecycle callback has retired the pending request.
  h.closeLastDetail()
  sign.resolve()
  await pending
  assert.deepEqual([previews, h.toasts, button().attr.disabled], [[], [], false])
  await tapMomentsControl(list, button())
  assert.deepEqual(previews, ['https://example.invalid/photo.jpg'])
  list.onUnload()
}

cases['第186轮：相邻照片签链缺失时可先看当前照片，返页可见部分失败并重试'] = async () => {
  const ids = ['cloud://fixture/first.jpg', 'cloud://fixture/second.jpg']
  const originals = ['https://example.invalid/first.jpg', 'https://example.invalid/second.jpg']
  const entries = ids.map((id, index) => ({ ...preview(`photo-${index + 1}`), images: [id] }))
  const signed = new Map()
  const requests = [], previews = []
  const h = scenario({ recordsBySpace: { space: entries },
    peekCachedUrl: id => signed.get(id) ?? '',
    async resolveCloudUrls(idsToSign) {
      requests.push([...idsToSign])
      if (requests.length === 1) signed.set(ids[0], originals[0])
      else signed.set(ids[1], originals[1])
      return Object.fromEntries(signed)
    },
    onPreviewImage(options) { previews.push([...options.urls]); options.success({ errMsg: 'previewImage:ok' }) },
  })
  const list = await openRecap(h)
  const frame = () => renderMoments(list.data)
  const button = () => nodes(frame()).find(node => node.attr?.bindtap === 'onPreviewRecapPhoto')
  const notice = () => text(nodes(frame()).find(node => withClass(node, 'recap-photo-hint')))
  const from = h.recapCalls.length
  await tapMomentsControl(list, button())
  assert.deepEqual(previews, [[originals[0]]])
  list.onHide()
  await list.onShow()
  const returned = notice()
  assert.equal(button().attr.disabled, false)
  await tapMomentsControl(list, button())
  console.log(`第186轮 部分签链失败：${JSON.stringify({ returned, previews: previews.map(urls => urls.length), requests: requests.map(ids => ids.length), monthReads: h.recapCalls.length - from })}`)
  assert.deepEqual(requests, [ids, [ids[1]]])
  assert.deepEqual(previews, [[originals[0]], originals])
  assert.equal(h.recapCalls.length - from, 0)
  assert.equal(returned, '上次有 1 张原图未加载，可重试。')
  assert.equal(notice(), '打开后可左右滑动')
  list.onUnload()
}

for (const [order, pairFirst, changed] of [
  ['同日先返回', true, false], ['预览先返回', false, false],
  ['预览换版先返回', false, true], ['同日先返回后预览换版', true, true],
]) {
  cases[`第191轮：预览重试中切月往返，再独立重试同日（${order}）`] = async () => {
    const november = [preview('nov-a'), { ...preview('nov-b'), authorRole: 'B' }]
    const october = { ...preview('oct'), momentDate: '2026-10-20' }
    const [a, b] = november
    const day = a.momentDate
    const sameDay = [{ date: day, a, b }]
    const newer = [preview('new-a'), { ...preview('new-b'), authorRole: 'B' }]
    const pages = Promise.withResolvers()
    const pairs = Promise.withResolvers()
    let phase = 'initial'
    const h = scenario({
      recordsBySpace: { space: [...november, october] },
      async readMonthPage({ year, month }) {
        h.recapCalls.push(['list', year, month])
        if (month !== 11) return { items: month === 10 ? [october] : [], total: Number(month === 10) }
        if (phase === 'failure') throw new Error('合成预览失败')
        if (phase === 'recovery') return pages.promise
        return { items: november, total: 2, timelineVersion: 1 }
      },
      recapStatsResponse(_year, month, includeSameDay, candidates) {
        if (month !== 11) return { sameDayStatus: 'complete', sameDay: [] }
        if (typeof candidates === 'object') {
          assert.equal(candidates.version, 1)
          return pairs.promise
        }
        if (phase === 'update stats') {
          assert.equal(includeSameDay, true)
          return { recapCandidates: { month: '2026-11', version: 2, pairs: [[day, newer[0].id, newer[1].id]] },
            sameDayStatus: 'complete', sameDay: [{ date: day, a: newer[0], b: newer[1] }] }
        }
        return { recapCandidates: { month: '2026-11', version: 1, pairs: [[day, a.id, b.id]] },
          ...(includeSameDay ? phase === 'failure' ? { sameDayStatus: 'incomplete' } : { sameDayStatus: 'complete', sameDay } : {}) }
      },
    })
    const list = await openRecap(h)
    const controls = recapRetryControls(list)
    const sample = () => ({
      month: list.data.recapMonth,
      cards: nodes(renderMoments(list.data)).filter(node => withClass(node, 'recap-photo-card') && !node.attr.disabled && node.attr.bindtap)
        .map(node => node.attr['data-id']),
      pairs: controls.pairIds(), sameDayButton: controls.pairing() ? text(controls.pairing()).trim() : null,
      pairBusy: /正在更新同日回忆/.test(text(renderMoments(list.data))),
      conflict: /本月回忆有更新/.test(text(renderMoments(list.data))),
      pairUpdated: text(renderMoments(list.data)).includes('重试后原文'),
    })
    phase = 'failure'
    await list.onPullDownRefresh()
    const oldRetry = controls.pairing()
    assert.equal(oldRetry.attr.disabled, false)
    const from = h.recapCalls.length
    const reads = () => h.recapCalls.slice(from).filter(([, , month]) => month === 11).map(([method]) => method)
    phase = 'recovery'
    const pendingPreview = tapMomentsControl(list, controls.part('preview'))
    selectMonth(list, 10)
    await tick()
    const neighbor = sample()
    tapMomentsControl(list, oldRetry)
    selectMonth(list, 11)
    await tick()
    const returned = sample()
    tapMomentsControl(list, oldRetry)
    const retry = controls.pairing()
    const pendingPair = retry?.attr.disabled === false ? tapMomentsControl(list, retry) : undefined
    if (pendingPair) tapMomentsControl(list, retry) // A second event queued from the same rendering.
    const active = sample()
    const newCards = changed ? newer : november
    const completePreview = () => pages.resolve({ items: newCards, total: 2, timelineVersion: changed ? 2 : 1 })
    const completePair = () => pairs.resolve({ sameDayStatus: 'complete', sameDay: [{ date: day, a: { ...a, content: '重试后原文' }, b }] })
    if (pairFirst) {
      completePair()
      await pendingPair
    } else {
      completePreview()
      await pendingPreview
      await tick()
    }
    const first = sample()
    completePair()
    completePreview()
    await Promise.all([pendingPair, pendingPreview])
    await tick()
    const settled = sample()
    const needsStats = /请先重试统计，再更新同日回忆/.test(text(renderMoments(list.data)))
    const shownAsPrevious = /以下为上次结果/.test(text(renderMoments(list.data)))
    const afterPairReads = reads()
    let final = settled
    if (changed) {
      if (pendingPair) tapMomentsControl(list, retry) // The former candidate is no longer retryable.
      phase = 'update stats'
      await tapMomentsControl(list, controls.part('stats'))
      await tick()
      final = sample()
    }
    console.log(`第191轮 ${order}：${JSON.stringify({ neighbor, returned, active, first, settled, final, reads: reads() })}`)
    list.onUnload()
    const ids = november.map(item => item.id)
    const idle = { sameDayButton: null, pairBusy: false, conflict: false, pairUpdated: false }
    assert.deepEqual(neighbor, { ...idle, month: 10, cards: ['oct'], pairs: [] })
    assert.deepEqual(returned, { ...idle, month: 11, cards: ids, pairs: ids, sameDayButton: '重试同日回忆' })
    assert.deepEqual(active, { ...returned, sameDayButton: '更新中…', pairBusy: true })
    assert.deepEqual(afterPairReads, ['list', 'pair'])
    assert.deepEqual(first.cards, (pairFirst ? november : newCards).map(item => item.id))
    assert.equal(first.pairBusy, !pairFirst && !changed)
    assert.equal(first.pairUpdated, pairFirst, 'the pair can recover while the preview is still pending')
    assert.equal(needsStats, changed && !pairFirst)
    assert.equal(shownAsPrevious, changed)
    assert.deepEqual(settled, { ...idle, month: 11, cards: newCards.map(item => item.id), pairs: ids, conflict: changed,
      pairUpdated: !changed || pairFirst })
    if (changed) {
      const newIds = newer.map(item => item.id)
      assert.deepEqual(final, { ...idle, month: 11, cards: newIds, pairs: newIds })
      assert.deepEqual(reads(), ['list', 'pair', 'stats'])
    }
  }
}

// Like the cursor suite, run the historical cloud only when its ref is available locally (CI may be shallow).
const recapPreviousCloud = process.env.OURS_PREVIOUS_CLOUD_REF
for (const part of recapPreviousCloud ? ['stats', 'preview'] : []) {
  cases[`第191轮：旧云 ${recapPreviousCloud} 的 ${part} 局部恢复保留已显示回忆`] = async () => {
    const { loadCloud, post } = require('./verify-map-boundaries.cjs')
    const sourceText = execFileSync('git', ['show', `${recapPreviousCloud}:cloudfunctions/ours/index.js`],
      { cwd: path.join(__dirname, '..'), encoding: 'utf8' })
    const row = (id, date, authorRole) => post(id, 31, 121, { momentDate: date, authorRole, content: id })
    const legacy = loadCloud([
      row('nov-a', '2026-11-20', 'A'), row('nov-b', '2026-11-20', 'B'), row('oct', '2026-10-20', 'A'),
    ], [], { sourceText, momentOrderVersion: 2 })
    const receipt = Promise.withResolvers()
    const calls = []
    const target = part === 'stats' ? 'getMomentsStats' : 'listMoments'
    let phase = 'initial'
    const h = scenario({ async invokeCloud(action, payload) {
      calls.push({ action, payload })
      if (action === target && payload.month === 11) {
        if (phase === 'failure') return { ok: false, error: '合成局部读取失败' }
        if (phase === 'recovery') await receipt.promise
      }
      return legacy.invoke(action, payload)
    } })
    const list = await openRecap(h)
    const controls = recapRetryControls(list)
    const cards = () => nodes(renderMoments(list.data)).filter(node => withClass(node, 'recap-photo-card')).map(node => node.attr['data-id'])
    const ids = ['nov-b', 'nov-a']
    assert.deepEqual(cards(), ids)
    phase = 'failure'
    await list.onPullDownRefresh()
    const failed = cards()
    const from = calls.length
    phase = 'recovery'
    const retry = tapMomentsControl(list, controls.part(part))
    selectMonth(list, 10)
    await tick()
    const neighbor = cards()
    selectMonth(list, 11)
    await tick()
    const returned = cards()
    receipt.resolve()
    await retry
    await tick()
    const final = cards()
    const novemberReads = calls.slice(from).filter(({ payload }) => payload.month === 11).map(({ action }) => action)
    console.log(`第191轮 旧云 ${part}：${JSON.stringify({ failed, neighbor, returned, final, novemberReads })}`)
    assert.deepEqual({ failed, neighbor, returned, final, novemberReads }, { failed: ids, neighbor: ['oct'], returned: ids, final: ids, novemberReads: [target] })
    assert.equal(list.data.recapStats.total, 2)
    assert.equal(controls.banner(), undefined)
    assert.equal(controls.pairing(), undefined, '9f75610 does not provide same-day originals')
    list.onUnload()
  }
}

cases['第214轮：选月网格用原生按钮并把选中标记移到所点月份'] = async () => {
  const list = await openRecap(scenario())
  try {
    const monthButtons = () => nodes(renderMoments(list.data)).filter(node => node.attr?.bindtap === pickMonth)
    const checkSelection = selected => {
      const buttons = monthButtons()
      assert.deepEqual(buttons.map(node => node.attr['data-month']), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12])
      for (const button of buttons) {
        const month = button.attr['data-month']
        const marked = month === selected
        assert.equal(button.tag, 'wx-button')
        assert.ok(!button.attr.disabled)
        const occupancy = list.data.recapMonthOccupancy[month]
        assert.equal(button.attr.ariaLabel, `2026 年 ${month} 月${occupancy ? `，${occupancy}` : ''}`)
        assert.equal(Boolean(button.attr.ariaPressed), marked)
        assert.equal(withClass(button, 'is-on'), marked)
        assert.equal(text(button), `${month}月${marked ? '✓' : ''}${occupancy || ''}`)
      }
    }
    checkSelection(11)
    selectMonth(list, 3)
    assert.equal(list.data.recapMonth, 3)
    checkSelection(3)
    await tick()
    checkSelection(3)
  } finally {
    list.onUnload()
  }
}

cases['第228轮：有照月可在选月网格前打开照片，无照月不显示入口'] = async () => {
  const urls = ['https://example.invalid/nov-first.jpg', 'https://example.invalid/nov-second.jpg']
  const photos = urls.map((url, index) => ({ ...preview(`nov-photo-${index}`, url), images: [url] }))
  const textOnly = { ...preview('oct-text'), momentDate: '2026-10-20' }
  const launches = []
  const h = scenario({
    recordsBySpace: { space: [...photos, textOnly] },
    onPreviewImage(options) {
      launches.push({ current: options.current, urls: [...options.urls] })
      options.success?.({ errMsg: 'previewImage:ok' })
    },
  })
  const list = await openRecap(h)
  try {
    const frame = nodes(renderMoments(list.data))
    const entries = frame.filter(node => node.attr?.bindtap === 'onPreviewRecapPhoto')
    assert.equal(entries.length, 1)
    const [entry] = entries
    assert.equal(entry.tag, 'wx-button')
    assert.equal(text(entry), '看本页照片')
    const sectionIndex = name => {
      const index = frame.findIndex(node => withClass(node, name))
      assert.ok(index >= 0, `missing ${name}`)
      return index
    }
    const before = [h.recapCalls.length, h.feedCalls.length]
    await tapMomentsControl(list, entry)
    assert.deepEqual(launches, [{ current: urls[0], urls }])
    assert.deepEqual([h.recapCalls.length, h.feedCalls.length, h.detailReads.length, h.navigations.length], [...before, 0, 0])

    const checkNoPhotoMonth = async (month, expectedSection) => {
      selectMonth(list, month)
      await tick()
      assert.equal(list.data.recapMonth, month)
      const selected = nodes(renderMoments(list.data))
      assert.ok(selected.some(node => withClass(node, expectedSection)))
      assert.equal(selected.filter(node => withClass(node, 'recap-photo-controls')).length, 0)
      assert.equal(selected.filter(node => node.attr?.bindtap === 'onPreviewRecapPhoto').length, 0)
    }
    await checkNoPhotoMonth(10, 'recap-photo-grid')
    await checkNoPhotoMonth(9, 'recap-empty')

    const order = ['recap-album-nav', 'recap-stats', 'recap-photo-controls', 'recap-months', 'recap-photo-grid']
    const renderedOrder = [...order].sort((a, b) => sectionIndex(a) - sectionIndex(b))
    console.log(`第228轮 月回顾编译顺序：${renderedOrder.join(' → ')}；预览 ${launches.length} 次；点开额外列表/月份读取 0；无照月入口 0`)
    assert.deepEqual(renderedOrder, order)
  } finally {
    list.onUnload()
  }
}

cases['第237及248轮：统计后和预览末尾都能打开完整月份，继续翻页看到预览外的记录'] = async () => {
  const photo = 'https://example.invalid/november.jpg'
  const records = Array.from({ length: 21 }, (_, index) => ({
    ...preview(`november-${index}`),
    authorRole: index % 2 ? 'A' : 'B',
    images: index === 0 ? [photo] : [],
  }))
  const h = scenario({
    recordsBySpace: { space: records },
    recapStatsResponse: (year, month) => month === 11 ? { countA: 10, countB: 11 } : {},
  })
  const list = await openRecap(h)
  const frame = () => nodes(renderMoments(list.data))
  const entries = tree => tree.filter(node => node.attr?.bindtap === 'onOpenRecap')
  const ids = () => frame().filter(node => withClass(node, 'scene')).map(node => node.attr['data-id'])
  const novemberReads = () => h.recapCalls.filter(([action, year, month]) =>
    action === 'list' && year === 2026 && month === 11).length
  try {
    const recap = frame()
    const [entry] = entries(recap)
    const continuation = recap.find(node => withClass(node, 'recap-preview-more'))
    const contribution = recap.findIndex(node => withClass(node, 'recap-share'))
    const grid = recap.findIndex(node => withClass(node, 'recap-photo-grid'))
    const previewCards = recap.filter(node => withClass(node, 'recap-photo-card'))
    const returnToMonthPicker = recap.find(node => node.attr?.bindtap === 'onReturnToRecapMonthPicker')
    assert.ok(returnToMonthPicker && recap.indexOf(returnToMonthPicker) > recap.indexOf(previewCards.at(-1)))
    const reads = h.recapCalls.length
    const scrolls = h.restoredScroll.length
    tapMomentsControl(list, returnToMonthPicker)
    const index = frame().find(node => withClass(node, 'recap-details'))
    const picker = nodes(index).find(node => node.attr?.id === 'recap-month-picker')
    assert.equal(index.attr.scrollIntoView, picker.attr.id)
    assert.equal(h.restoredScroll.length, scrolls)
    assert.equal(list.data.recapMonth, 11)
    assert.equal(h.recapCalls.length, reads)
    console.log(`第274轮：${previewCards.length} 张预览后点击一次回到选月，增加 0 次读取`)
    assert.ok(contribution >= 0 && grid >= 0 && previewCards.length > 0)
    assert.ok(!previewCards.some(node => node.attr['data-id'] === records.at(-1).id))
    const precedingCards = previewCards.filter(node => recap.indexOf(node) < recap.indexOf(entry)).length
    assert.equal(precedingCards, 0, '统计与全部回忆入口之间的预览卡数')
    assert.ok(recap.indexOf(entry) < contribution && contribution < grid)
    assert.equal(text(entry), '查看当月全部回忆 →')
    assert.ok(continuation, '预览末尾应该能直接继续浏览')
    assert.equal(continuation.tag, 'wx-button')
    assert.ok(recap.indexOf(continuation) > recap.indexOf(previewCards.at(-1)))
    assert.match(text(continuation), /查看整月回忆/)
    list.onPageScroll({ scrollTop: 870 })
    const before = novemberReads()
    tapMomentsControl(list, continuation)
    await tick()
    assert.deepEqual([list.data.viewMode, list.data.dateYear, list.data.dateMonth], ['timeline', 2026, 11])
    assert.equal(novemberReads() - before, 1)
    assert.equal(ids().length, 20)
    await list.onReachBottom()
    assert.equal(novemberReads() - before, 2)
    assert.deepEqual([...ids()].sort(), records.map(record => record.id).sort())

    tapMomentsControl(list, frame().find(node => node.attr?.bindtap === 'onReturnToRecapAlbum'))
    await tick()
    assert.equal(h.restoredScroll.at(-1), 870)
    h.responses.set('2026-10', () => [{ ...preview('october'), momentDate: '2026-10-09' }])
    selectMonth(list, 10)
    await tick()
    assert.equal(frame().some(node => withClass(node, 'recap-preview-more')), false)
    assert.equal(frame().some(node => node.attr?.bindtap === 'onReturnToRecapMonthPicker'), false)
    const scrollsAfterSwitch = h.restoredScroll.length
    tapMomentsControl(list, returnToMonthPicker)
    assert.equal(h.restoredScroll.length, scrollsAfterSwitch)
    const readsAfterSwitch = novemberReads()
    tapMomentsControl(list, entry)
    tapMomentsControl(list, continuation)
    assert.deepEqual([list.data.viewMode, list.data.recapMonth], ['recap', 10])
    assert.equal(novemberReads(), readsAfterSwitch)
    console.log(`第237轮：统计到全部回忆前经过的预览卡 ${previewCards.length} → ${precedingCards}；第248轮：预览末尾继续，整月两页共 ${records.length} 条`)
  } finally {
    list.onUnload()
  }
}

cases['第253轮：月回顾一次直达整月照片并保留回退月份'] = async () => {
  const records = Array.from({ length: 9 }, (_, index) => ({
    ...preview(`recap-photo-month-${index}`),
    images: index === 0 || index === 8 ? [`https://example.invalid/month-photo-${index}.jpg`] : [],
  }))
  const h = scenario({ recordsBySpace: { space: records } })
  const list = await openRecap(h)
  const frame = () => nodes(renderMoments(list.data))
  const find = binding => frame().find(node => node.attr?.bindtap === binding)
  const cards = () => frame().filter(node => withClass(node, 'scene')).map(node => node.attr['data-id'])
  const reads = () => h.recapCalls.filter(([action, year, month]) => action === 'list' && year === 2026 && month === 11).length
  try {
    assert.ok(find('onPreviewRecapPhoto'))
    assert.ok(!frame().some(node => withClass(node, 'recap-photo-card') && node.attr['data-id'] === records[8].id))
    const baselineReads = reads()
    tapMomentsControl(list, find('onOpenRecap'))
    await tick()
    tapMomentsControl(list, find('onTogglePhotos'))
    await tick()
    assert.deepEqual(cards(), [records[0].id, records[8].id])
    assert.equal(reads() - baselineReads, 2)
    tapMomentsControl(list, find('onReturnToRecapAlbum'))
    await tick()
    const direct = find('onOpenRecapPhotos')
    assert.ok(direct, '月回顾需要直达整月照片的入口')
    const before = reads()
    tapMomentsControl(list, direct)
    await tick()
    assert.deepEqual([list.data.viewMode, list.data.dateYear, list.data.dateMonth, list.data.mediaFilter], ['timeline', 2026, 11, 'image'])
    assert.deepEqual(frame().filter(node => withClass(node, 'photo-album__tile')).map(node => node.attr['data-id']),
      [records[0].id, records[8].id])
    assert.equal(reads() - before, 1)
    tapMomentsControl(list, find('onReturnToRecapAlbum'))
    await tick()
    assert.deepEqual([list.data.viewMode, list.data.recapMonth], ['recap', 11])
    tapMomentsControl(list, direct)
    assert.equal(list.data.viewMode, 'recap', '旧的月回顾按钮不能再次打开时间线')
  } finally {
    list.onUnload()
  }
}

cases['第239轮：稀疏月份网格显示已加载月份的回忆状态'] = async () => {
  const h = scenario()
  h.responses.set('2026-9', () => [{ ...preview('september'), momentDate: '2026-09-20' }])
  h.responses.set('2026-12', method => {
    if (method === 'list') throw new Error('预览暂不可用')
    return []
  })
  const list = await openRecap(h)
  const frame = () => nodes(renderMoments(list.data))
  const month = value => frame().find(node => node.attr?.bindtap === pickMonth && node.attr['data-month'] === value)
  const occupancy = value => nodes(month(value)).find(node => withClass(node, 'recap-month__occupancy'))
  try {
    selectMonth(list, 9)
    await tick()
    selectMonth(list, 11)
    await tick()
    assert.equal(list.data.recapAlbumCovers['2026-09'], undefined, '九月已离开相邻封面范围')
    const populated = occupancy(9)
    const empty = occupancy(10)
    const before = h.recapCalls.length
    let taps = 0
    if (populated) {
      tapMomentsControl(list, month(9))
      taps++
      await tick()
    } else {
      for (const expected of [10, 9]) {
        tapMomentsControl(list, frame().find(node => node.attr?.['data-step'] === -1))
        taps++
        await tick()
        assert.equal(list.data.recapMonth, expected)
      }
    }
    const reads = h.recapCalls.length - before
    console.log(`第239轮：九月状态 ${populated ? text(populated) : '无提示'}，十月状态 ${empty ? text(empty) : '无提示'}；十一月回到九月 ${taps} 次点击，新增 ${reads} 次月读取`)
    assert.equal(populated && text(populated), '有回忆')
    assert.equal(empty && text(empty), '无回忆')
    assert.equal(taps, 1)
    assert.equal(reads, 0)
    assert.equal(list.data.recapMemories[0].id, 'september')
    assert.equal(month(9).attr.ariaLabel, '2026 年 9 月，有回忆')
    assert.equal(month(9).attr.ariaPressed, true)
    assert.equal(month(10).attr.ariaLabel, '2026 年 10 月，无回忆')
    assert.equal(occupancy(12), undefined, '预览失败时不能把零统计当作已确认空月')
    assert.equal(occupancy(7), undefined, '未加载月份保持普通月份入口')
    assert.equal(month(7).attr.ariaLabel, '2026 年 7 月')
    assert.equal(h.recapCalls.some(([, , value]) => value === 7), false, '月份网格不会触发额外读取')
    selectMonth(list, 7)
    await tick()
    assert.equal(list.data.recapMonth, 7)
    assert.equal(text(occupancy(7)), '无回忆')

    h.advance(15001)
    selectYear(list, 1)
    await tick()
    assert.equal(occupancy(9), undefined, '跨年不会沿用同月提示')
    selectYear(list, 0)
    await tick()
    assert.equal(text(occupancy(9)), '有回忆', '读取期限过后，仍可据最近一次确认结果寻找月份')
    h.responses.set('2026-9', () => [])
    const beforeRefresh = h.recapCalls.length
    selectMonth(list, 9)
    await tick()
    assert.ok(h.recapCalls.slice(beforeRefresh).some(([action, year, value]) => action === 'list' && year === 2026 && value === 9))
    assert.equal(text(occupancy(9)), '无回忆', '打开过期月份会重新读取并更新状态')

    h.switchSpace('another-space', 'B')
    await list.onShow()
    await tick()
    assert.equal(occupancy(7), undefined, '切换空间清除旧空间的月份提示')
  } finally {
    list.onUnload()
  }
}

cases['第287轮：空月卡直接打开已确认有回忆的同年月份'] = async () => {
  const h = scenario()
  h.responses.set('2026-9', () => [{ ...preview('september'), momentDate: '2026-09-20' }])
  h.responses.set('2026-12', method => {
    if (method === 'list') throw new Error('预览暂不可用')
    return []
  })
  const list = await openRecap(h)
  const frame = () => nodes(renderMoments(list.data))
  const emptyCard = () => frame().find(node => withClass(node, 'recap-empty') && /这个月还很安静/.test(text(node)))
  const shortcut = () => nodes(emptyCard() ?? '').find(node => node.attr?.bindtap === 'onOpenKnownRecapMonth')
  try {
    assert.equal(shortcut(), undefined, '没有已确认的有回忆月份时不展示入口')
    selectMonth(list, 9)
    await tick()
    selectMonth(list, 11)
    await tick()
    assert.ok(emptyCard(), '十一月已确认没有回忆')
    const target = shortcut()
    console.log(`第287轮：十一月空月卡就地回看入口 ${target ? 1 : 0} 个`)
    assert.ok(target, '空月卡内可直接选择已确认的有回忆月份')
    assert.match(text(target), /看 9 月回忆/)
    assert.equal(nodes(emptyCard()).filter(node => node.attr?.bindtap === 'onTapRecapCompose').length, 1)
    const reads = h.recapCalls.length
    tapMomentsControl(list, target)
    await tick()
    assert.equal(list.data.recapMonth, 9)
    assert.equal(list.data.recapMemories[0].id, 'september')
    assert.equal(h.recapCalls.length, reads)
    assert.equal(shortcut(), undefined)

    h.responses.set('2026-4', () => [{ ...preview('april'), momentDate: '2026-04-12' }])
    selectMonth(list, 4)
    await tick()
    selectMonth(list, 11)
    await tick()
    assert.match(text(shortcut()), /看 9 月回忆/, '优先选择离空月最近的已确认月份')
    tapMomentsControl(list, target)
    assert.equal(list.data.recapMonth, 11, '回到同一空月后拒绝之前的事件')
    selectMonth(list, 12)
    await tick()
    assert.equal(shortcut(), undefined, '读取失败的月份不显示入口')
    selectYear(list, 1)
    await tick()
    selectMonth(list, 11)
    await tick()
    assert.equal(shortcut(), undefined, '另一年不沿用九月的结果')
    tapMomentsControl(list, target)
    assert.equal(list.data.recapYear, 2025)
    assert.equal(list.data.recapMonth, 11)

    selectYear(list, 0)
    await tick()
    assert.ok(shortcut())
    const switchedTarget = shortcut()
    h.switchSpace('another-space', 'B')
    tapMomentsControl(list, switchedTarget)
    assert.equal(list.data.recapMonth, 11, '换空间后迟到点击不能打开旧月份')
    await list.onShow()
    await tick()
    assert.equal(shortcut(), undefined, '换空间不保留旧月份结果')
  } finally {
    list.onUnload()
  }
}

cases['第259轮：月回顾可在打开前区分同日同文的照片和视频'] = async () => {
  const h = scenario()
  const cover = 'https://fixture.invalid/shared.jpg'
  const base = { ...preview('text'), content: '在桥上等日落', images: [] }
  h.responses.set('2026-11', () => [
    base,
    { ...base, id: 'photo', images: [cover] },
    { ...base, id: 'video', videos: ['https://fixture.invalid/sunset.mp4'], videoCover: cover },
    { ...base, id: 'mixed', images: [cover], videos: ['https://fixture.invalid/sunset.mp4'], videoCover: cover },
  ])
  const list = await openRecap(h)
  try {
    const cards = nodes(renderMoments(list.data)).filter(node => node.attr?.['data-detail-scope'] === 'recap')
    const media = card => text(nodes(card).find(node => withClass(node, 'recap-photo-type')) ?? '')
    const types = cards.map(media)
    console.log(`第259轮月回顾同日同文：媒体类型可见 ${types.filter(Boolean).length}/3`)
    assert.deepEqual(types, ['', '照片', '视频', '照片和视频'])
    const video = cards.find(card => media(card) === '视频')
    assert.match(video.attr.ariaLabel, /视频/)
    const reads = h.recapCalls.length
    tapMomentsControl(list, video)
    assert.equal(new URL(h.destinations.at(-1), 'https://fixture.invalid').searchParams.get('id'), 'video')
    assert.equal(h.recapCalls.length, reads)
  } finally {
    list.onUnload()
  }
}

cases['第299轮：双方只在统计图例显示一次，照片按预览文件计数'] = async () => {
  const first = 'https://fixture.invalid/first.jpg'
  const second = 'https://fixture.invalid/second.jpg'
  const records = [
    { ...preview('two-photos'), images: [first, second] },
    { ...preview('same-photo'), authorRole: 'B', images: [first] },
    preview('text'),
  ]
  for (const [role, labels] of [['A', ['我 2', 'TA 1']], ['B', ['TA 2', '我 1']]]) {
    const h = scenario({ recordsBySpace: { space: records }, recapStatsResponse: () => ({ countA: 2, countB: 1, placeCount: 1 }) })
    h.switchSpace('space', role)
    const list = await openRecap(h)
    try {
      const card = nodes(renderMoments(list.data)).find(node => withClass(node, 'recap-stats'))
      assert.ok(card)
      assert.deepEqual(nodes(card).filter(node => withClass(node, 'recap-metric')).map(text), ['3条回忆', '1个地点', '2张照片'])
      const legend = nodes(card).find(node => withClass(node, 'recap-share__legend'))
      assert.deepEqual(Array.from(legend.children, text), labels)
      for (const [roleKey, width] of [['a', 67], ['b', 33]]) {
        const perspective = roleKey === role.toLowerCase() ? 'you' : 'them'
        const bar = nodes(card).find(node => withClass(node, `recap-share__bar-${roleKey}`))
        const dot = nodes(legend).find(node => withClass(node, `recap-share__dot--${roleKey}`))
        assert.equal(bar.attr.style, `width: ${width}%;`)
        assert.ok(withClass(bar, `recap-share__bar--${perspective}`))
        assert.ok(withClass(dot, `recap-share__dot--${perspective}`))
      }
      for (const [percentA, percentB] of [[100, 0], [0, 100]]) {
        const recapStats = { ...list.data.recapStats, percentA, percentB }
        const bar = nodes(renderMoments({ ...list.data, recapStats })).find(node => withClass(node, 'recap-share__bar'))
        const segments = nodes(bar).filter(node => withClass(node, 'recap-share__bar-a') || withClass(node, 'recap-share__bar-b'))
        assert.equal(segments.length, 1)
        assert.ok(withClass(segments[0], percentA ? 'recap-share__bar-a' : 'recap-share__bar-b'))
        assert.equal(segments[0].attr.style, 'width: 100%;')
      }
      assert.deepEqual(h.recapCalls.filter(([, , month]) => month === 11), [['stats', 2026, 11], ['list', 2026, 11]])
    } finally {
      list.onUnload()
    }
  }
}

cases['第299轮：照片筛选总条数和未加载的照片张数不进入统计卡'] = async () => {
  const records = Array.from({ length: 11 }, (_, index) => preview(`record-${index}`))
  const reads = []
  const h = scenario({ recordsBySpace: { space: records }, readMonthPage: async ({ month, limit, mediaFilter }) => {
    if (month !== 11) return { items: [], total: 0, hasMore: false }
    reads.push([limit, mediaFilter])
    if (mediaFilter === 'image') {
      const images = ['https://fixture.invalid/first.jpg', 'https://fixture.invalid/second.jpg']
      return { items: [{ ...records[6], images }], total: 5, hasMore: true }
    }
    return { items: records.slice(0, limit), total: 11, hasMore: true }
  } })
  const list = await openRecap(h)
  try {
    const card = nodes(renderMoments(list.data)).find(node => withClass(node, 'recap-stats'))
    assert.ok(card)
    assert.deepEqual(nodes(card).filter(node => withClass(node, 'recap-metric')).map(text), ['11条回忆', '0个地点', '2张照片'])
    assert.deepEqual(reads, [[6, undefined], [1, 'image']])
    assert.deepEqual(h.recapCalls.filter(([, , month]) => month === 11), [['stats', 2026, 11]])
  } finally {
    list.onUnload()
  }
}

cases['第299轮：旧记录沿用月统计角色口径，缺失统计或照片时不补数字'] = async () => {
  for (const missing of ['photos', 'stats', 'preview']) {
    const records = [preview('text'), { ...preview('partner'), authorRole: 'B' },
      { ...preview('legacy'), authorRole: undefined, videoCover: 'https://fixture.invalid/cover.jpg' }]
    if (missing === 'stats') records[0].images = ['https://fixture.invalid/photo.jpg']
    const h = scenario({ recordsBySpace: { space: records }, recapStatsResponse: () => {
      if (missing === 'stats') throw new Error('fixture stats unavailable')
      // The monthly endpoint counts every non-A record toward B, including legacy roles.
      return { countA: 1, countB: 2, placeCount: 0 }
    }, ...(missing === 'preview' ? { readMonthPage: async () => { throw new Error('fixture preview unavailable') } } : {}) })
    h.switchSpace('space', 'B')
    const list = await openRecap(h)
    try {
      const card = nodes(renderMoments(list.data)).find(node => withClass(node, 'recap-stats'))
      if (missing === 'stats') {
        assert.equal(card, undefined)
        assert.equal(list.data.recapStatsFailed, true)
        assert.equal(list.data.recapPreviewPhotoCount, 1)
        assert.ok(recapRetryControls(list).banner())
        continue
      }
      assert.ok(card)
      assert.deepEqual(nodes(card).filter(node => withClass(node, 'recap-metric')).map(text), ['3条回忆', '0个地点'])
      const legend = nodes(card).find(node => withClass(node, 'recap-share__legend'))
      assert.deepEqual(Array.from(legend.children, text), ['TA 1', '我 2'])
      assert.equal(nodes(card).find(node => withClass(node, 'recap-share__bar-b')).attr.style, 'width: 67%;')
    } finally {
      list.onUnload()
    }
  }
}

cases['第303轮：本月主调直达同月主题，返回原相册位置'] = async () => {
  const records = [
    { ...preview('travel'), tag: 'travel' },
    { ...preview('daily'), tag: 'daily', authorRole: 'B' },
    { ...preview('older'), tag: 'travel', momentDate: '2026-10-20' },
  ]
  const check = async (useShortcut, role) => {
    const reads = []
    const h = scenario({ recordsBySpace: { space: records }, recapStatsResponse: () => ({ topTag: 'travel' }),
      async readMonthPage({ year, month, tag, limit, recapPreview }) {
        const monthKey = `${year}-${String(month).padStart(2, '0')}`
        if (!recapPreview) reads.push([year, month, tag ?? ''])
        const items = records.filter(item => item.momentDate.startsWith(monthKey) && (!tag || item.tag === tag))
        return { items: items.slice(0, limit), total: items.length, hasMore: false }
      },
    })
    h.switchSpace('space', role)
    const list = await openRecap(h)
    const find = (handler, key) => nodes(renderMoments(list.data)).find(node =>
      node.attr?.bindtap === handler && (!key || node.attr['data-key'] === key))
    try {
      list.onPageScroll({ scrollTop: 480 })
      const before = reads.length
      if (useShortcut) {
        const action = find('onOpenRecapTopTag')
        assert.ok(action, '本月主调应可以直接打开')
        assert.match(text(action), /旅行/)
        tapMomentsControl(list, action)
        tapMomentsControl(list, action)
      } else {
        tapMomentsControl(list, find('onOpenRecap'))
        await tick()
        tapMomentsControl(list, find('onPickFilter', 'travel'))
      }
      await tick()
      assert.deepEqual([list.data.viewMode, list.data.dateYear, list.data.dateMonth, list.data.filterTag], ['timeline', 2026, 11, 'travel'])
      assert.deepEqual(Array.from(list.rawMoments, item => item.id), ['travel'])
      tapMomentsControl(list, find('onReturnToRecapAlbum'))
      await tick()
      await new Promise(resolve => setTimeout(resolve, 0))
      assert.deepEqual([list.data.viewMode, list.data.recapYear, list.data.recapMonth], ['recap', 2026, 11])
      assert.equal(h.restoredScroll.at(-1), 480)
      return reads.slice(before)
    } finally {
      list.onUnload()
    }
  }
  const baseline = await check(false, 'A')
  assert.deepEqual(baseline, [[2026, 11, ''], [2026, 11, 'travel']])
  for (const role of ['A', 'B']) assert.deepEqual(await check(true, role), [[2026, 11, 'travel']])
}

cases['第303轮：旧月主调事件失效，无法识别的旧标签不显示入口'] = async () => {
  const records = [preview('november'), { ...preview('october'), momentDate: '2026-10-20' }]
  const h = scenario({ recordsBySpace: { space: records },
    recapStatsResponse: (_, month) => ({ topTag: month === 11 ? 'travel' : 'unknown-legacy-tag' }),
  })
  const list = await openRecap(h)
  const action = () => nodes(renderMoments(list.data)).find(node => node.attr?.bindtap === 'onOpenRecapTopTag')
  try {
    const stale = action()
    assert.ok(stale)
    selectMonth(list, 10)
    await tick()
    assert.equal(action(), undefined)
    const reads = h.recapCalls.length
    tapMomentsControl(list, stale)
    assert.deepEqual([list.data.viewMode, list.data.recapMonth, h.recapCalls.length], ['recap', 10, reads])
  } finally {
    list.onUnload()
  }
}

const recapCardPhoto = (list, id) => {
  const tile = nodes(renderMoments(list.data)).find(node => withClass(node, 'recap-photo-tile') &&
    node.children.some(child => child.attr?.['data-id'] === id))
  assert.ok(tile)
  return tile.children.find(node => node.attr?.bindtap === 'onPreviewRecapCardPhoto')
}
const recapDiaryPhoto = (list, id) => nodes(renderMoments(list.data)).find(node =>
  node.attr?.bindtap === 'onTapRecapPreviewImage' && node.attr['data-id'] === id)
const recapPhotoReads = h => [h.recapCalls.length, h.feedCalls.length, h.detailReads.length, h.neighborReads.length, h.navigations.length]

cases['第323轮：主预览卡区分语音与混合媒体，保留原文和照片入口'] = async () => {
  const photo = 'https://example.invalid/recap-photo.jpg'
  const voices = [null, { fileID: 'cloud://fixture/voice.mp3', duration: 7 }]
  const h = scenario({ recordsBySpace: { space: [
    { ...preview('pure'), content: '', voices },
    { ...preview('mixed', photo), images: [photo], previewImages: [photo], voices },
    { ...preview('without'), voices: [null, {}, { fileID: 1 }, { fileID: '  ' }] },
  ] } })
  const list = await openRecap(h)
  try {
    const frame = nodes(renderMoments(list.data))
    const cards = frame.filter(node => withClass(node, 'recap-photo-card'))
    assert.deepEqual(cards.map(card => card.attr['data-id']), ['pure', 'mixed', 'without'])
    assert.match(text(cards[0]), /语音记录/)
    assert.match(cards[0].attr.ariaLabel, /查看原文.*语音记录/)
    assert.match(text(cards[1]), /照片 · 含语音/)
    assert.match(cards[1].attr.ariaLabel, /查看原文.*照片 · 含语音/)
    assert.doesNotMatch(text(cards[2]) + cards[2].attr.ariaLabel, /语音/)
    assert.equal(recapEntryImage(list, cards[1]).attr.src, photo)
    assert.equal(recapDiaryPhoto(list, 'mixed').tag, 'wx-button')
    assert.equal(recapDiaryPhoto(list, 'pure'), undefined)
    const before = recapPhotoReads(h)
    tapMomentsControl(list, cards[0])
    assert.match(h.navigations.at(-1).url, /id=pure(?:&|$)/)
    assert.deepEqual(recapPhotoReads(h), [...before.slice(0, 4), before[4] + 1])
  } finally {
    list.onUnload()
  }
}

cases['第323轮：从选中月份一次进入语音列表，旧事件零请求并恢复搜索'] = async () => {
  const voices = [{ fileID: 'cloud://fixture/month-voice.mp3', duration: 5 }]
  const november = { ...preview('november'), voices }
  const october = { ...preview('october'), momentDate: '2026-10-20', images: ['https://example.invalid/oct.jpg'], voices }
  const september = Array.from({ length: 6 }, (_, index) => ({
    ...preview(`september-${index}`), momentDate: '2026-09-20', images: ['https://example.invalid/sep.jpg'],
  }))
  const hiddenVoice = { ...preview('hidden-voice'), momentDate: '2026-09-19', voices }
  const records = [november, october, ...september, hiddenVoice]
  const monthReads = []
  const h = scenario({ recordsBySpace: { space: records },
    readFeed: async () => [november],
    readMonthPage: async options => {
      monthReads.push(structuredClone(options))
      const items = records.filter(item => Number(item.momentDate.slice(5, 7)) === options.month &&
        (options.mediaFilter !== 'voice' || item.voices?.length))
      return { items: items.slice(0, options.limit), total: items.length, hasMore: items.length > options.limit }
    },
  })
  const list = h.openMoments()
  try {
    await list.onShow()
    const frame = () => [
      ...nodes(renderMoments(list.data)),
      ...(list.data.embeddedMapActivated && list.embeddedMap ? nodes(renderEmbeddedMap({ ...list.embeddedMap.data, ...list.embeddedMap.properties })) : []),
    ]
    const button = handler => frame().find(node => node.attr?.bindtap === handler)
    const voiceButton = () => button('onOpenRecapVoices')
    const requestCounts = () => [monthReads.length, ...recapPhotoReads(h)]
    const search = frame().find(node => node.attr?.bindconfirm === 'onSearchConfirm')
    list[search.attr.bindinput]({ detail: { value: '散步' } })
    await list[search.attr.bindconfirm]({ detail: { value: '散步' } })
    list[search.attr.bindinput]({ detail: { value: '想找的下一条' } })
    await tick()
    const searchFilters = structuredClone(list.feedFilters())
    assert.equal(searchFilters.keyword, '散步')
    switchTo(list, 'recap')
    await tick()
    const old = voiceButton()
    assert.equal(old.attr['data-month-key'], '2026-11')
    selectMonth(list, 9)
    await tick()
    assert.equal(voiceButton(), undefined)
    assert.equal(frame().filter(node => withClass(node, 'recap-photo-card')).length, 6)
    assert.ok(frame().some(node => withClass(node, 'recap-preview-more') && /查看整月回忆/.test(text(node))))
    assert.doesNotMatch(text(renderMoments(list.data)), /没有语音|无录音/)
    const beforeNoVoice = requestCounts()
    tapMomentsControl(list, old)
    await tick()
    assert.deepEqual(requestCounts(), beforeNoVoice)
    assert.deepEqual([list.data.viewMode, list.data.recapMonth], ['recap', 9])
    selectMonth(list, 10)
    await tick()
    const current = voiceButton()
    assert.equal(current.tag, 'wx-button')
    assert.match(current.attr.ariaLabel, /2026 年 10 月.*语音/)
    const before = requestCounts()
    tapMomentsControl(list, old)
    await tick()
    assert.deepEqual(requestCounts(), before)
    assert.deepEqual([list.data.viewMode, list.data.recapMonth], ['recap', 10])
    await tapMomentsControl(list, current)
    tapMomentsControl(list, current)
    await tick()
    assert.deepEqual(requestCounts(), [before[0] + 1, ...before.slice(1)])
    assert.deepEqual(monthReads.slice(before[0]).map(({ year, month, mediaFilter }) => [year, month, mediaFilter]), [[2026, 10, 'voice']])
    assert.deepEqual([list.data.viewMode, list.data.dateYear, list.data.dateMonth, list.data.mediaFilter, list.data.submittedKeyword],
      ['timeline', 2026, 10, 'voice', ''])
    assert.ok(frame().some(node => node.attr?.['data-id'] === 'october'))
    tapMomentsControl(list, button('onReturnToRecapAlbum'))
    await tick()
    assert.deepEqual([list.data.viewMode, list.data.recapMonth], ['recap', 10])
    const afterReturn = requestCounts()
    tapMomentsControl(list, current)
    await tick()
    assert.deepEqual(requestCounts(), afterReturn)
    assert.equal(list.data.viewMode, 'recap')
    switchTo(list, 'timeline')
    await tick()
    assert.deepEqual(structuredClone(list.feedFilters()), searchFilters)
    assert.equal(list.data.draftKeyword, '想找的下一条')
  } finally {
    list.onUnload()
  }
}

cases['第324轮：原生月回顾按已知媒体直达所选月，保持照片、回程与搜索'] = async () => {
  const voice = { voices: [{ fileID: 'cloud://fixture/voice.mp3', duration: 5 }] }
  const video = { videos: ['cloud://fixture/video.mp4'] }
  const live = { livePhotos: [{ cover: 'https://example.invalid/live.jpg', video: 'cloud://fixture/live.mov', duration: 3 }] }
  const photo = { images: ['https://example.invalid/photo.jpg'] }
  const record = (id, month, media = {}, day = 20) => ({
    ...preview(id), ...media, momentDate: `2026-${String(month).padStart(2, '0')}-${day}`,
  })
  const records = [
    record('only-voice', 11, voice), record('only-video', 10, video), record('only-live', 9, live),
    record('mixed', 8, { ...photo, ...video, ...live, ...voice }), record('extra-video', 8, video), record('extra-voice', 8, voice),
    record('old', 7, { videos: [' '], livePhotos: [{}], voices: [{ fileID: ' ' }] }),
    ...Array.from({ length: 5 }, (_, i) => record(`text-${i}`, 7)), record('beyond-preview', 7, video, 19),
  ]
  const reads = []
  let pending
  const h = scenario({ recordsBySpace: { space: records }, readFeed: async () => [records[0]],
    async readMonthPage(options) {
      reads.push(structuredClone(options))
      const { month, mediaFilter, limit, recapPreview } = options
      if (mediaFilter && !recapPreview) await pending?.promise
      const fields = { video: 'videos', live: 'livePhotos', voice: 'voices' }
      const items = records.filter(item => Number(item.momentDate.slice(5, 7)) === month &&
        (!mediaFilter || (mediaFilter === 'image' ? item.images?.length || item.livePhotos?.some(p => p.cover) : item[fields[mediaFilter]]?.length)))
      return { items: items.slice(0, limit), total: items.length, hasMore: items.length > limit, timelineVersion: 1 }
    },
  })
  const list = h.openMoments()
  try {
    await list.onShow()
    const frame = () => [
      ...nodes(renderMoments(list.data)),
      ...(list.data.embeddedMapActivated && list.embeddedMap ? nodes(renderEmbeddedMap({ ...list.embeddedMap.data, ...list.embeddedMap.properties })) : []),
    ]
    const byHandler = handler => frame().find(node => node.attr?.bindtap === handler)
    const actions = () => frame().find(node => withClass(node, 'recap-photo-actions'))
    const buttons = () => actions() ? nodes(actions()).filter(node => node.tag === 'wx-button') : []
    const assertActions = (labels, month) => {
      assert.deepEqual(buttons().map(text), labels)
      for (const button of buttons()) assert.equal(button.attr['data-month-key'], `2026-${String(month).padStart(2, '0')}`)
      const direct = frame().filter(node => ['onOpenRecapMedia', 'onOpenRecapVoices'].includes(node.attr?.bindtap))
      assert.deepEqual(direct.map(text), labels.filter(label => label.startsWith('当月')))
      if (!labels.includes('看本页照片')) assert.equal(frame().some(node => withClass(node, 'recap-photo-hint')), false)
    }
    const search = frame().find(node => node.attr?.bindconfirm === 'onSearchConfirm')
    list[search.attr.bindinput]({ detail: { value: '散步' } })
    await list[search.attr.bindconfirm]({ detail: { value: '散步' } })
    list[search.attr.bindinput]({ detail: { value: '下一个关键词' } })
    const savedSearch = structuredClone(list.feedFilters())
    assert.equal(savedSearch.keyword, '散步')
    switchTo(list, 'recap')
    await tick()

    let previous
    const open = async (month, media, label, expectedIds) => {
      const button = buttons().find(node => text(node) === label)
      assert.match(button.attr.ariaLabel, new RegExp(`2026 年 ${month} 月`))
      const before = reads.length
      const otherReads = recapPhotoReads(h)
      if (previous) tapMomentsControl(list, previous)
      await tick()
      assert.equal(reads.length, before)
      assert.equal(list.data.viewMode, 'recap')
      const scrollTop = 470 + month
      list.onPageScroll({ scrollTop })
      pending = Promise.withResolvers()
      const opening = tapMomentsControl(list, button)
      tapMomentsControl(list, button)
      await tick()
      assert.deepEqual(reads.slice(before).map(({ year, month, mediaFilter, recapPreview }) => [year, month, mediaFilter, recapPreview]),
        [[2026, month, media, undefined]])
      assert.deepEqual(recapPhotoReads(h), otherReads)
      pending.resolve()
      await opening
      pending = null
      assert.deepEqual([list.data.viewMode, list.data.dateYear, list.data.dateMonth, list.data.mediaFilter, list.data.submittedKeyword, list.data.contextLabel],
        ['timeline', 2026, month, media, '', `2026 年 ${month} 月`])
      const visible = new Set(frame().map(node => node.attr?.['data-id']))
      for (const item of records) assert.equal(visible.has(item.id), expectedIds.includes(item.id), item.id)
      const beforeReturn = h.restoredScroll.length
      tapMomentsControl(list, byHandler('onReturnToRecapAlbum'))
      await tick()
      assert.deepEqual([list.data.viewMode, list.data.recapYear, list.data.recapMonth], ['recap', 2026, month])
      assert.deepEqual(h.restoredScroll.slice(beforeReturn), [scrollTop])
      const afterReturn = reads.length
      tapMomentsControl(list, button)
      await tick()
      assert.equal(reads.length, afterReturn)
      assert.equal(list.data.viewMode, 'recap')
      previous = button
    }

    assertActions(['当月语音'], 11)
    await open(11, 'voice', '当月语音', ['only-voice'])
    selectMonth(list, 10)
    await tick()
    assertActions(['当月视频'], 10)
    await open(10, 'video', '当月视频', ['only-video'])
    selectMonth(list, 9)
    await tick()
    assertActions(['整月照片列表', '当月实况'], 9)
    await open(9, 'live', '当月实况', ['only-live'])
    selectMonth(list, 8)
    await tick()
    const mixedActions = ['看本页照片', '整月照片列表', '当月视频', '当月实况', '当月语音']
    assertActions(mixedActions, 8)
    await open(8, 'video', '当月视频', ['mixed', 'extra-video'])
    assertActions(mixedActions, 8)
    assert.ok(recapDiaryPhoto(list, 'mixed'))
    selectMonth(list, 7)
    await tick()
    assertActions([], 7)
    assert.equal(frame().filter(node => withClass(node, 'recap-photo-card')).length, 6)
    assert.doesNotMatch(text(renderMoments(list.data)), /没有(?:视频|实况|语音)|无(?:视频|实况|语音)/)
    switchTo(list, 'timeline')
    await tick()
    assert.deepEqual(structuredClone(list.feedFilters()), savedSearch)
    assert.equal(list.data.draftKeyword, '下一个关键词')
  } finally {
    pending?.resolve()
    list.onUnload()
  }
}

cases['第325轮：按需查找预览外媒体，验证结果、空态、失败重试和回程'] = async () => {
  const record = (id, date, media) => ({ ...preview(id), momentDate: date, ...media })
  const records = [
    record('known-voice', '2026-11-20', { voices: [{ fileID: 'cloud://fixture/known.mp3', duration: 5 }] }),
    ...Array.from({ length: 5 }, (_, i) => record(`text-${i}`, '2026-11-20')),
    record('outside-preview', '2026-11-19', { videos: ['cloud://fixture/outside.mp4'] }),
    record('october-voice', '2026-10-20', { voices: [{ fileID: 'cloud://fixture/october.mp3', duration: 5 }] }),
  ]
  const reads = []
  let failOctoberVoice = true
  const h = scenario({ recordsBySpace: { space: records },
    recapStatsResponse(year, month) {
      if (year === 2026 && month === 10) throw new Error('合成统计失败')
    },
    async readMonthPage(options) {
      const { year, month, mediaFilter, limit, recapPreview } = options
      reads.push([year, month, mediaFilter, recapPreview])
      if (month === 10 && recapPreview) throw new Error('合成预览失败')
      if (month === 10 && mediaFilter === 'voice' && failOctoberVoice) throw new Error('合成语音筛选失败')
      const fields = { image: 'images', live: 'livePhotos', video: 'videos', voice: 'voices' }
      const items = records.filter(item => Number(item.momentDate.slice(5, 7)) === month &&
        (!mediaFilter || item[fields[mediaFilter]]?.length))
      return { items: items.slice(0, limit), total: items.length, hasMore: items.length > limit, timelineVersion: 1 }
    },
  })
  const list = await openRecap(h)
  const frame = () => nodes(renderMoments(list.data))
  const control = handler => frame().find(node => node.attr?.bindtap === handler)
  const options = () => frame().filter(node => node.tag === 'wx-button' && /^查找(?:视频|实况|语音)$/.test(text(node)))
  const toggle = () => control('onToggleRecapMediaLookup')
  const countReads = () => [reads.length, ...recapPhotoReads(h)]
  const expand = async labels => {
    const before = countReads()
    assert.equal(toggle().tag, 'wx-button')
    assert.equal(toggle().attr.ariaExpanded, false)
    assert.deepEqual(options(), [])
    await tapMomentsControl(list, toggle())
    await tick()
    assert.deepEqual(countReads(), before)
    assert.equal(toggle().attr.ariaExpanded, true)
    assert.deepEqual(options().map(text), labels)
  }
  const readOnce = async (button, month, media) => {
    const before = reads.length
    const otherReads = recapPhotoReads(h)
    const request = tapMomentsControl(list, button)
    tapMomentsControl(list, button)
    await request
    await tick()
    assert.deepEqual(reads.slice(before), [[2026, month, media, undefined]])
    assert.deepEqual(recapPhotoReads(h), otherReads)
    assert.deepEqual([list.data.viewMode, list.data.dateYear, list.data.dateMonth, list.data.mediaFilter],
      ['timeline', 2026, month, media])
  }
  const back = async (month, staleButton, scrollTop) => {
    const before = reads.length
    const scrollCount = h.restoredScroll.length
    tapMomentsControl(list, control('onReturnToRecapAlbum'))
    await tick()
    assert.ok(reads.slice(before).every(([, , media, preview]) => !media || preview))
    const afterReturn = countReads()
    tapMomentsControl(list, staleButton)
    await tick()
    assert.deepEqual(countReads(), afterReturn)
    assert.deepEqual([list.data.viewMode, list.data.recapMonth, toggle().attr.ariaExpanded], ['recap', month, true])
    assert.deepEqual(h.restoredScroll.slice(scrollCount), [scrollTop])
  }
  try {
    assert.equal(text(control('onOpenRecapVoices')), '当月语音')
    assert.ok(!frame().some(node => node.attr?.['data-id'] === 'outside-preview'))
    await expand(['查找视频', '查找实况'])
    const video = options()[0]
    assert.match(video.attr.ariaLabel, /2026 年 11 月.*视频/)
    list.onPageScroll({ scrollTop: 380 })
    await readOnce(video, 11, 'video')
    assert.ok(frame().some(node => node.attr?.['data-id'] === 'outside-preview'))
    await back(11, video, 380)

    const live = options()[1]
    await tapMomentsControl(list, toggle())
    const before = countReads()
    await tapMomentsControl(list, live)
    assert.deepEqual(countReads(), before)
    await expand(['查找视频', '查找实况'])
    list.onPageScroll({ scrollTop: 400 })
    await readOnce(options()[1], 11, 'live')
    assert.match(text(renderMoments(list.data)), /没有符合条件的回忆/)
    await back(11, live, 400)

    selectMonth(list, 10)
    await tick()
    assert.equal(list.data.recapStatsFailed, true)
    assert.equal(list.data.recapPreviewFailed, true)
    await expand(['查找视频', '查找实况', '查找语音'])
    const voice = options()[2]
    list.onPageScroll({ scrollTop: 420 })
    await readOnce(voice, 10, 'voice')
    assert.match(text(control('onRetry')), /点此重试/)
    await back(10, voice, 420)
    list.onPageScroll({ scrollTop: 440 })
    await readOnce(options()[2], 10, 'voice')
    failOctoberVoice = false
    await readOnce(control('onRetry'), 10, 'voice')
    assert.ok(frame().some(node => node.attr?.['data-id'] === 'october-voice'))
    await back(10, voice, 440)

    const oldToggle = toggle()
    selectMonth(list, 9)
    await tick()
    assert.match(text(renderMoments(list.data)), /本月没有回忆/)
    assert.equal(toggle(), undefined)
    const emptyReads = countReads()
    tapMomentsControl(list, oldToggle)
    await tick()
    assert.deepEqual(countReads(), emptyReads)
    assert.deepEqual(options(), [])
  } finally {
    list.onUnload()
  }
}

cases['第326轮：整月列表从空态和失败直接切换媒体，拒绝旧回包并恢复相册'] = async () => {
  const voice = { ...preview('round326-voice'), momentDate: '2026-11-20',
    voices: [{ fileID: 'cloud://fixture/voice.mp3', duration: 5 }] }
  const video = { ...preview('round326-video'), momentDate: '2026-11-19', videos: ['cloud://fixture/video.mp4'] }
  const records = [voice, video]
  const reads = []
  const delayedVideo = Promise.withResolvers()
  let failVoice = false
  const h = scenario({ recordsBySpace: { space: records }, async readMonthPage(options) {
    const { year, month, mediaFilter, recapPreview } = options
    if (!recapPreview) reads.push([year, month, mediaFilter])
    if (!recapPreview && mediaFilter === 'video') await delayedVideo.promise
    if (!recapPreview && mediaFilter === 'voice' && failVoice) throw new Error('合成语音请求失败')
    const items = mediaFilter === 'voice' ? [voice] : mediaFilter === 'video' ? [video] : mediaFilter ? [] : records
    return { items, total: items.length, hasMore: false, timelineVersion: 1 }
  } })
  const list = h.openMoments()
  const frame = () => nodes(renderMoments(list.data))
  const control = handler => frame().find(node => node.attr?.bindtap === handler)
  const choices = () => frame().filter(node => node.attr?.bindtap === 'onPickTimelineMedia')
  const choice = media => choices().find(node => node.attr['data-media'] === media)
  const selected = expected => {
    assert.deepEqual(choices().map(text), ['全部', '语音', '视频', '实况'])
    assert.deepEqual(choices().filter(node => node.attr.ariaPressed).map(text), [expected])
    assert.match(choices().find(node => node.attr.ariaPressed).attr.class, /\bis-on\b/)
  }
  const hasRecord = id => frame().some(node => node.attr?.['data-id'] === id)
  const readOnce = (button, media) => {
    const before = reads.length
    const pending = tapMomentsControl(list, button)
    tapMomentsControl(list, button)
    assert.deepEqual(reads.slice(before), [[2026, 11, media]])
    return pending
  }
  try {
    await list.onShow()
    assert.deepEqual(choices().map(text), ['语音', '视频', '实况'])
    switchTo(list, 'recap')
    await tick()
    const lookup = () => control('onToggleRecapMediaLookup')
    await tapMomentsControl(list, lookup())
    list.onPageScroll({ scrollTop: 326 })
    await readOnce(control('onOpenRecapVoices'), 'voice')
    selected('语音')
    assert.ok(hasRecord(voice.id))

    await readOnce(choice('live'), 'live')
    assert.match(text(renderMoments(list.data)), /没有符合条件的回忆/)
    selected('实况')
    const oldVideo = readOnce(choice('video'), 'video')
    failVoice = true
    await readOnce(choice('voice'), 'voice')
    assert.match(text(control('onRetry')), /加载失败/)
    selected('语音')
    await readOnce(choice('all'), undefined)
    delayedVideo.resolve()
    await oldVideo
    selected('全部')
    assert.ok(hasRecord(voice.id) && hasRecord(video.id))
    const before = reads.length
    await tapMomentsControl(list, choice('all'))
    assert.equal(reads.length, before)

    await readOnce(choice('voice'), 'voice')
    failVoice = false
    await readOnce(control('onRetry'), 'voice')
    assert.ok(hasRecord(voice.id) && !hasRecord(video.id))
    await readOnce(choice('video'), 'video')
    selected('视频')
    assert.ok(hasRecord(video.id) && !hasRecord(voice.id))

    const back = async scrollTop => {
      const beforeScroll = h.restoredScroll.length
      tapMomentsControl(list, control('onReturnToRecapAlbum'))
      await tick()
      assert.deepEqual([list.data.viewMode, list.data.recapYear, list.data.recapMonth], ['recap', 2026, 11])
      assert.deepEqual(h.restoredScroll.slice(beforeScroll), [scrollTop])
      assert.equal(lookup().attr.ariaExpanded, true)
    }
    await back(326)
    list.onPageScroll({ scrollTop: 426 })
    await readOnce(control('onOpenRecap'), undefined)
    await tick()
    selected('全部')
    await back(426)
  } finally {
    delayedVideo.resolve()
    list.onUnload()
  }
}

for (const mode of ['当前云', '旧云', '交叉']) {
  const legacy = mode === '旧云'
  cases[`第327轮 / 第328轮：整月语音详情原生翻阅并回到原列表（${mode}）`] = async () => {
    const voice = (id, momentDate) => ({ ...preview(id), momentDate, images: [],
      voices: [{ fileID: `cloud://fixture/${id}.mp3`, duration: 5 }] })
    const first = voice('round327-first', '2026-11-20')
    const next = voice('round327-next', '2026-11-18')
    const otherMedia = { ...preview('round327-video'), momentDate: '2026-11-19', videos: ['cloud://fixture/video.mp4'] }
    const otherMonth = voice('round327-october', '2026-10-20')
    const records = [first, otherMedia, next, otherMonth]
    const monthReads = []
    let frozenCloud
    if (legacy && recapPreviousCloud) {
      const { loadCloud, post } = require('./verify-map-boundaries.cjs')
      const sourceText = execFileSync('git', ['show', `${recapPreviousCloud}:cloudfunctions/ours/index.js`],
        { cwd: path.join(__dirname, '..'), encoding: 'utf8' })
      frozenCloud = loadCloud(records.map(item => post(item.id, 31, 121, item)), [], { sourceText })
    }
    const h = scenario({ recordsBySpace: { space: records }, followBackLifecycle: true,
      async readMonthPage({ year, month, mediaFilter, recapPreview, limit, skip = 0 }) {
        if (!recapPreview) monthReads.push([year, month, mediaFilter])
        if (frozenCloud && !recapPreview) {
          const response = await frozenCloud.invoke('listMoments', { year, month, mediaFilter, limit, skip })
          assert.equal(response.ok, true, response.error)
          return response.data
        }
        const prefix = `${year}-${String(month).padStart(2, '0')}-`
        const items = records.filter(item => item.momentDate.startsWith(prefix) && (!mediaFilter ||
          (mediaFilter === 'voice' && item.voices?.length) || (mediaFilter === 'video' && item.videos?.length)))
        return { items: items.slice(skip, skip + limit), total: items.length, hasMore: skip + limit < items.length,
          ...(legacy ? {} : { timelineVersion: 1 }) }
      },
      async readNeighbors(id) {
        const filters = h.neighborReads.at(-1)[1]
        if (frozenCloud) {
          const response = await frozenCloud.invoke('getMomentNeighbors', { ...filters, momentId: id })
          assert.equal(response.ok, true, response.error)
          return response.data
        }
        if (legacy || (mode === '交叉' && h.neighborReads.length % 2 === 1)) {
          const index = records.findIndex(item => item.id === id)
          return { index: index + 1, total: records.length, prevId: records[index - 1]?.id, nextId: records[index + 1]?.id }
        }
        const items = records.filter(item => (!filters?.month || Number(item.momentDate.slice(5, 7)) === filters.month) &&
          (!filters?.year || Number(item.momentDate.slice(0, 4)) === filters.year) &&
          (filters?.mediaFilter !== 'voice' || item.voices?.length))
        const index = items.findIndex(item => item.id === id)
        return { index: index + 1, total: items.length, prevId: items[index - 1]?.id, nextId: items[index + 1]?.id,
          ...(legacy ? {} : { timelineVersion: 1 }) }
      },
    })
    const list = await openRecap(h)
    const controls = () => nodes(renderMoments(list.data))
    const cards = () => controls().filter(node => withClass(node, 'scene') && node.attr?.bindtap === 'onTapScene')
    try {
      await tapMomentsControl(list, controls().find(node => node.attr?.bindtap === 'onToggleRecapMediaLookup'))
      const beforeList = monthReads.length
      await tapMomentsControl(list, controls().find(node => node.attr?.bindtap === 'onOpenRecapVoices'))
      const scope = { year: 2026, month: 11, mediaFilter: 'voice' }
      assert.deepEqual(monthReads.slice(beforeList), [[2026, 11, 'voice']])
      assert.deepEqual(cards().map(node => node.attr['data-id']), [first.id, next.id])
      list.onPageScroll({ scrollTop: 327 })
      tapMomentsControl(list, cards()[0])
      const navigation = h.navigations.at(-1)
      const channel = new EventEmitter()
      for (const [event, handler] of Object.entries(navigation.events)) channel.on(event, handler)
      navigation.success({ eventChannel: channel })
      const detail = await h.openDetail(navigation.url, channel)
      const detailControls = () => nodes(renderDetail(detail.data))
      const neighbor = handler => detailControls().find(node => node.attr?.bindtap === handler)
      const browsingScope = () => detailControls().filter(node => withClass(node, 'recap-media-scope')).map(text)
      assert.equal(detail.data.item?.id, first.id, detail.data.loadError)
      assert.deepEqual(browsingScope(), ['正在翻阅 · 2026 年 11 月 · 语音回忆 · 第 1 条 / 共 2 条'])
      assert.equal(neighbor('onTapPrev').attr.disabled, true)
      assert.equal(neighbor('onTapNext').attr['data-neighbor-id'], next.id)
      await tapMomentsControl(detail, neighbor('onTapNext'))
      assert.equal(detail.data.item?.id, next.id)
      assert.deepEqual(browsingScope(), ['正在翻阅 · 2026 年 11 月 · 语音回忆 · 第 2 条 / 共 2 条'])
      assert.equal(neighbor('onTapNext').attr.disabled, true)
      assert.equal(neighbor('onTapPrev').attr['data-neighbor-id'], first.id)
      await tapMomentsControl(detail, neighbor('onTapPrev'))
      assert.equal(detail.data.item?.id, first.id)
      await tapMomentsControl(detail, neighbor('onTapNext'))
      assert.equal(detail.data.item?.id, next.id)
      const visited = [first.id, next.id, first.id, next.id]
      assert.deepEqual(h.detailReads, visited)
      assert.deepEqual(h.neighborReads, visited.map(id => [id, scope]))
      const legacyReads = legacy ? 4 : mode === '交叉' ? 2 : 0
      assert.deepEqual(monthReads.slice(beforeList + 1), Array.from({ length: legacyReads }, () => [2026, 11, undefined]))
      const beforeBack = monthReads.length
      const beforeScroll = h.restoredScroll.length
      await h.nativeBack()
      await h.foreground
      assert.deepEqual(h.backCalls, ['pages/moments/moments'])
      assert.deepEqual([list.data.dateYear, list.data.dateMonth, list.data.mediaFilter], [2026, 11, 'voice'])
      assert.deepEqual(cards().map(node => node.attr['data-id']), [first.id, next.id])
      assert.deepEqual(monthReads.slice(beforeBack), [])
      assert.deepEqual(h.restoredScroll.slice(beforeScroll), [327])
    } finally {
      list.onUnload()
    }
  }
}

for (const change of ['当前移月', '当前删除', '邻条移出媒体', '邻条删除', '邻条换序', '低版本迟到', '旧云邻条删除']) {
  cases[`第329轮：整月语音连看 · ${change}`] = async () => {
    const voice = (id, day) => ({ ...preview(id), momentDate: `2026-11-${day}`, images: [],
      voices: [{ fileID: `cloud://fixture/${id}.mp3`, duration: 5 }] })
    const a = voice('round329-a', 21), b = voice('round329-b', 20), c = voice('round329-c', 19)
    const records = [a, b, c]
    let version = 8
    const versionedScope = () => records.filter(m => m.momentDate.startsWith('2026-11-') && m.voices?.length)
      .sort((left, right) => right.momentDate.localeCompare(left.momentDate))
    const position = (id, items = versionedScope(), timelineVersion = version) => {
      const index = items.findIndex(item => item.id === id)
      return { index: index + 1, total: items.length, timelineVersion,
        prevId: index > 0 ? items[index - 1].id : null, nextId: index < 0 ? null : items[index + 1]?.id ?? null }
    }
    const entered = Promise.withResolvers(), release = Promise.withResolvers()
    const reads = []
    const h = scenario({ recordsBySpace: { space: records }, followBackLifecycle: true,
      readDetail: snapshot => snapshot ?? null,
      async readMonthPage({ mediaFilter, recapPreview }) {
        if (!recapPreview) reads.push(mediaFilter)
        const items = mediaFilter === 'voice' ? versionedScope() : records.filter(m => m.momentDate.startsWith('2026-11-'))
        return { items, total: items.length, hasMore: false, timelineVersion: version }
      },
      async readNeighbors(id) {
        if (change === '低版本迟到' && id === b.id) {
          entered.resolve()
          await release.promise
          return position(id, [a, b, c], 7)
        }
        if (change === '旧云邻条删除' && id === b.id) {
          entered.resolve()
          await release.promise
          return { index: 2, total: 3, prevId: a.id, nextId: c.id }
        }
        return position(id)
      },
    })
    const list = await openRecap(h)
    const controls = () => nodes(renderMoments(list.data))
    const cards = () => controls().filter(n => withClass(n, 'scene') && n.attr?.bindtap === 'onTapScene')
    try {
      await tapMomentsControl(list, controls().find(n => n.attr?.bindtap === 'onToggleRecapMediaLookup'))
      await tapMomentsControl(list, controls().find(n => n.attr?.bindtap === 'onOpenRecapVoices'))
      list.onPageScroll({ scrollTop: 329 })
      tapMomentsControl(list, cards()[0])
      const navigation = h.navigations.at(-1)
      const channel = new EventEmitter()
      for (const [event, handler] of Object.entries(navigation.events)) channel.on(event, handler)
      navigation.success({ eventChannel: channel })
      const detail = await h.openDetail(navigation.url, channel)
      const frame = () => nodes(renderDetail(detail.data))
      const control = name => frame().find(n => n.attr?.bindtap === name)
      const scopeText = () => frame().filter(n => withClass(n, 'recap-media-scope')).map(text).join('')
      assert.match(scopeText(), /第 1 条 \/ 共 3 条/)
      const oldNext = control('onTapNext')
      const delayed = change === '低版本迟到' || change === '旧云邻条删除'
      const flip = delayed ? tapMomentsControl(detail, oldNext) : null
      if (delayed) {
        await entered.promise
        assert.equal(control('onTapNext').attr.disabled, true)
      }
      version++
      if (change === '当前移月') a.momentDate = '2026-10-21'
      if (change === '当前删除') records.splice(records.indexOf(a), 1)
      if (change === '邻条移出媒体') b.voices = []
      if (change.endsWith('邻条删除')) records.splice(records.indexOf(b), 1)
      if (change === '邻条换序') b.momentDate = '2026-11-18'
      if (change === '低版本迟到') records.splice(records.indexOf(c), 1)
      release.resolve()
      await (flip ?? tapMomentsControl(detail, oldNext))
      assert.deepEqual([detail.data.item?.id, detail.data.navIndex, detail.data.navTotal], [a.id, 0, 0])
      assert.doesNotMatch(scopeText(), /第 .* 条/)
      assert.match(text(control('onRefreshRecapMedia')), /刷新/)
      assert.equal(control('onTapNext'), undefined)
      const afterFlip = h.detailReads.length
      await tapMomentsControl(detail, oldNext)
      assert.equal(h.detailReads.length, afterFlip)
      await tapMomentsControl(detail, control('onRefreshRecapMedia'))
      if (change === '当前删除') {
        assert.equal(detail.data.item, null)
      } else if (change === '当前移月') {
        assert.equal(detail.data.item?.id, a.id)
        assert.equal(control('onTapNext'), undefined)
        assert.match(frame().map(text).join(' '), /已不在/)
      } else {
        const expected = position(a.id)
        assert.match(scopeText(), new RegExp(`第 ${expected.index} 条 / 共 ${expected.total} 条`))
        assert.equal(control('onTapNext').attr['data-neighbor-id'], expected.nextId)
      }
      const beforeBack = reads.length
      const beforeScroll = h.restoredScroll.length
      await tapMomentsControl(detail, control('onReturnToRecapMediaList'))
      await h.foreground
      assert.deepEqual(h.backCalls, ['pages/moments/moments'])
      assert.deepEqual([list.data.dateYear, list.data.dateMonth, list.data.mediaFilter], [2026, 11, 'voice'])
      assert.deepEqual(cards().map(n => n.attr['data-id']), versionedScope().map(m => m.id))
      assert.deepEqual(reads.slice(beforeBack), ['voice'])
      assert.ok(h.restoredScroll.slice(beforeScroll).includes(329))
    } finally {
      release.resolve()
      list.onUnload()
    }
  }
}

for (const change of ['无变化', '深分页删除', '打开的卡片重排', '首屏卡片重排', '锚点移出已读页', '失败后重试', '切月后旧回执', '切筛选后旧回执']) {
  cases[`第330轮：整月语音列表回程 · ${change}`] = async () => {
    const voice = (id, month = '11') => ({ ...preview(id), momentDate: `2026-${month}-20`, images: [],
      voices: [{ fileID: `cloud://fixture/${id}.mp3`, duration: 5 }] })
    const november = Array.from({ length: 90 }, (_, index) => voice(`voice-${index}`))
    const october = [voice('october', '10')]
    const records = [...november, ...october]
    const reads = []
    const entered = Promise.withResolvers(), receipt = Promise.withResolvers()
    let version = 1, fail = false, hold = false, list
    const frame = () => [
      ...nodes(renderMoments(list.data)),
      ...(list.data.embeddedMapActivated && list.embeddedMap ? nodes(renderEmbeddedMap({ ...list.embeddedMap.data, ...list.embeddedMap.properties })) : []),
    ]
    const control = (handler, matches = () => true) => frame().find(node => node.attr?.bindtap === handler && matches(node))
    const cards = () => frame().filter(node => withClass(node, 'scene') && node.attr?.bindtap === 'onTapScene')
    const viewport = {
      scrollTop: 0,
      scrollTo(scrollTop) { this.scrollTop = scrollTop },
      cards(selector) {
        assert.equal(selector, '.reel-stream .scene')
        const header = 360 + (control('onRetry') ? 80 : 0)
        return cards().map((node, index) => {
          const top = header + index * 200 - this.scrollTop
          return { dataset: { id: node.attr['data-id'] }, top, bottom: top + 180 }
        })
      },
    }
    const cardTop = id => viewport.cards('.reel-stream .scene').find(card => card.dataset.id === id)?.top
    const h = scenario({ recordsBySpace: { space: records }, followBackLifecycle: true, viewport,
      async readMonthPage({ year, month, mediaFilter, recapPreview, limit, skip = 0 }) {
        if (!recapPreview) reads.push([year, month, mediaFilter, skip])
        if (month === 11 && mediaFilter === 'voice' && skip === 0) {
          if (fail) throw new Error('断网')
          if (hold) {
            hold = false
            entered.resolve()
            await receipt.promise
            if (change === '切筛选后旧回执') throw new Error('迟到的旧错误')
          }
        }
        const items = mediaFilter === 'video' ? [preview('november-video')] : month === 11 ? november : october
        return { items: items.slice(skip, skip + limit), total: items.length, hasMore: skip + limit < items.length,
          timelineVersion: version }
      },
      async readNeighbors(id) {
        const index = november.findIndex(item => item.id === id)
        return { index: index + 1, total: november.length, timelineVersion: version,
          prevId: november[index - 1]?.id, nextId: november[index + 1]?.id }
      },
    })
    list = await openRecap(h)
    try {
      const toggle = control('onToggleRecapMediaLookup')
      if (toggle && !control('onOpenRecapVoices')) await tapMomentsControl(list, toggle)
      await tapMomentsControl(list, control('onOpenRecapVoices'))
      await tapMomentsControl(list, control('onRetryMore'))
      await tapMomentsControl(list, control('onRetryMore'))
      assert.equal(cards().length, 60)
      assert.equal(typeof viewport.cards('.reel-stream .scene')[59].top, 'number')
      const atTop = change === '首屏卡片重排'
      const openedIndex = atTop ? 1 : change === '深分页删除' ? 55 : 57
      const opened = november[openedIndex]
      const nearby = change === '深分页删除' ? november[openedIndex + 1] : opened
      const offset = atTop ? 0 : 360 + 55 * 200 + 24
      viewport.scrollTo(offset)
      list.onPageScroll({ scrollTop: offset })
      const originalTop = cardTop(nearby.id)
      tapMomentsControl(list, cards()[openedIndex])
      const navigation = h.navigations.at(-1)
      assert.equal(new URL(navigation.url, 'https://example.invalid').searchParams.get('fromRecapMedia'), '1')
      const channel = new EventEmitter()
      for (const [event, handler] of Object.entries(navigation.events)) channel.on(event, handler)
      navigation.success({ eventChannel: channel })
      const detail = await h.openDetail(navigation.url, channel)
      assert.equal(detail.data.item?.id, opened.id)
      if (change !== '无变化') {
        version++
        h.markStale()
      }
      if (change === '深分页删除') {
        november.splice(openedIndex, 1)
        records.splice(records.indexOf(opened), 1)
        channel.emit('momentDeleted', opened.id)
      }
      if (change.includes('卡片重排')) november.splice(32, 0, ...november.splice(openedIndex, 1))
      if (change === '锚点移出已读页') november.unshift(...Array.from({ length: 12 }, (_, i) => voice(`new-${i}`)))
      const retry = ['失败后重试', '切月后旧回执', '切筛选后旧回执'].includes(change)
      if (retry) fail = true
      const afterOpening = reads.length
      await tapMomentsControl(detail, nodes(renderDetail(detail.data)).find(node => node.attr?.bindtap === 'onReturnToRecapMediaList'))
      await h.foreground
      await tick()
      assert.deepEqual([list.data.dateYear, list.data.dateMonth, list.data.mediaFilter], [2026, 11, 'voice'])
      if (retry) {
        const retryButton = control('onRetry')
        assert.match(text(retryButton), /刷新失败/)
        const failedTop = cardTop(nearby.id)
        fail = false
        if (change === '失败后重试') {
          november.unshift(voice('new-on-retry'))
          await tapMomentsControl(list, retryButton)
          assert.equal(control('onRetry'), undefined)
          assert.deepEqual({ failedTop, recoveredTop: cardTop(nearby.id) }, { failedTop: originalTop, recoveredTop: originalTop })
        } else {
          hold = true
          const oldRetry = tapMomentsControl(list, retryButton)
          await entered.promise
          const switchMonth = change === '切月后旧回执'
          if (switchMonth) await tapMomentsControl(list, control('onStepTimelineMonth', node => node.attr['data-month-offset'] === -1))
          else {
            openTimelineFilters(list)
            await tapMomentsControl(list, control('onPickTimelineMedia', node => node.attr['data-media'] === 'video'))
          }
          const scope = switchMonth ? [10, 'voice', ['october']] : [11, 'video', ['november-video']]
          const scrollCount = h.restoredScroll.length
          receipt.resolve()
          await oldRetry
          await tapMomentsControl(list, retryButton)
          assert.deepEqual([list.data.dateMonth, list.data.mediaFilter, cards().map(node => node.attr['data-id'])], scope)
          assert.equal(control('onRetry'), undefined)
          assert.equal(list.data.loading, false)
          assert.equal(h.restoredScroll.length, scrollCount)
          assert.ok(!h.toasts.includes('迟到的旧错误'))
        }
      } else {
        assert.deepEqual(reads.slice(afterOpening).map(read => read[3]), change === '无变化' ? [] :
          change === '锚点移出已读页' ? [0, 40, 60] : [0, 40])
        assert.equal(cardTop(nearby.id), originalTop, `回程在原高度显示 ${nearby.id}`)
        if (change === '深分页删除') assert.equal(cardTop(opened.id), undefined)
      }
    } finally {
      receipt.resolve()
      list.onUnload()
    }
  }
}

cases['第310轮：同组 3 张照片从第 2 张打开，保留本页与整月入口'] = async () => {
  const urls = [1, 2, 3].map(i => `https://example.invalid/photo-${i}.jpg`)
  const records = [
    { ...preview('first'), images: urls.slice(0, 1) },
    { ...preview('second'), images: urls.slice(1) },
    ...Array.from({ length: 5 }, (_, i) => preview(`text-${i}`)),
  ]
  const launches = []
  const h = scenario({ recordsBySpace: { space: records }, onPreviewImage(options) {
    launches.push({ current: options.current, urls: [...options.urls] })
    options.success({ errMsg: 'previewImage:ok' })
  } })
  const list = await openRecap(h)
  try {
    const frame = nodes(renderMoments(list.data))
    const page = frame.find(node => node.attr?.bindtap === 'onPreviewRecapPhoto')
    const month = frame.find(node => node.attr?.bindtap === 'onOpenRecapPhotos')
    const start = recapCardPhoto(list, 'second')
    assert.equal(text(page), '看本页照片')
    assert.equal(text(month), '整月照片列表')
    assert.equal(start.tag, 'wx-button')
    assert.equal(text(start), '从这里看')
    assert.equal(recapCardPhoto(list, 'text-0'), undefined)
    const before = recapPhotoReads(h)
    await tapMomentsControl(list, page)
    await tapMomentsControl(list, start)
    assert.deepEqual(launches, [{ current: urls[0], urls }, { current: urls[1], urls }])
    assert.deepEqual(recapPhotoReads(h), before)
    console.log('第310轮：同组 3 张，原生入口旧 current=第 1 张，新 current=第 2 张；额外列表、详情、相邻读取与导航均为 0')
  } finally {
    list.onUnload()
  }
}

cases['第310轮：目标签链失败提示回退，仍可从本页看照片、重试或打开原文'] = async () => {
  const first = 'https://example.invalid/first.jpg'
  const target = 'cloud://fixture/target.jpg'
  const signed = 'https://example.invalid/target.jpg'
  const third = 'https://example.invalid/third.jpg'
  const launches = []
  let canSign = false
  const h = scenario({ recordsBySpace: { space: [
    { ...preview('first'), images: [first] }, { ...preview('second', third), images: [target, third] },
  ] }, async resolveCloudUrls(ids) {
    assert.deepEqual([...ids], [target])
    if (!canSign) throw new Error('sign unavailable')
    return { [target]: signed }
  }, onPreviewImage(options) {
    launches.push({ current: options.current, urls: [...options.urls] })
    options.success({ errMsg: 'previewImage:ok' })
  } })
  const list = await openRecap(h)
  try {
    const before = recapPhotoReads(h)
    await tapMomentsControl(list, recapCardPhoto(list, 'second'))
    assert.deepEqual(launches, [])
    assert.deepEqual(h.toasts, ['照片未打开，可重试或看原文'])
    const frame = nodes(renderMoments(list.data))
    await tapMomentsControl(list, frame.find(node => node.attr?.bindtap === 'onPreviewRecapPhoto'))
    canSign = true
    await tapMomentsControl(list, recapCardPhoto(list, 'second'))
    assert.deepEqual(launches, [{ current: first, urls: [first, third] }, { current: signed, urls: [first, signed, third] }])
    assert.deepEqual(recapPhotoReads(h), before)
    const original = frame.find(node => node.attr?.bindtap === 'onTapScene' && node.attr['data-id'] === 'second')
    assert.ok(!nodes(original).some(node => node.attr?.bindtap === 'onPreviewRecapCardPhoto'))
    tapMomentsControl(list, original)
    await h.openDetail(h.navigations.at(-1).url)
    assert.deepEqual(h.detailReads, ['second'])
  } finally {
    list.onUnload()
  }
}

cases['第310轮：切月拒绝旧按钮和迟到签链，切回可从当前卡片打开'] = async () => {
  const target = 'cloud://fixture/target.jpg'
  const signed = 'https://example.invalid/target.jpg'
  const sign = Promise.withResolvers()
  const launches = []
  let signCalls = 0
  const h = scenario({ recordsBySpace: { space: [
    { ...preview('november'), images: [target] }, { ...preview('october'), momentDate: '2026-10-20' },
  ] }, async resolveCloudUrls() {
    if (++signCalls === 1) await sign.promise
    return { [target]: signed }
  }, onPreviewImage(options) {
    launches.push(options.current)
    options.success({ errMsg: 'previewImage:ok' })
  } })
  const list = await openRecap(h)
  try {
    const old = nodes(renderMoments(list.data)).find(node => node.attr?.bindtap === 'onPreviewRecapPhoto')
    const pending = tapMomentsControl(list, old)
    assert.equal(nodes(renderMoments(list.data)).find(node => node.attr?.bindtap === 'onPreviewRecapPhoto').attr.disabled, true)
    selectMonth(list, 10)
    await tick()
    assert.equal(list.data.recapMonth, 10)
    assert.equal(recapCardPhoto(list, 'october'), undefined)
    await tapMomentsControl(list, old)
    selectMonth(list, 11)
    await tick()
    assert.equal(list.data.recapMonth, 11)
    await tapMomentsControl(list, old)
    sign.resolve()
    await pending
    assert.deepEqual([signCalls, launches, h.toasts], [1, [], []])
    const before = recapPhotoReads(h)
    await tapMomentsControl(list, nodes(renderMoments(list.data)).find(node => node.attr?.bindtap === 'onPreviewRecapPhoto'))
    assert.deepEqual([signCalls, launches, recapPhotoReads(h)], [2, [signed], before])
  } finally {
    sign.resolve()
    list.onUnload()
  }
}

function recapPhotoLookupFixture({ versioned = true, lookup, photoAt = 8 } = {}) {
  const photo = 'https://example.invalid/recap-eighth.jpg'
  const monthRecords = month => Array.from({ length: 9 }, (_, index) => ({
    ...preview(`${month}-memory-${index + 1}`), kind: 'post',
    momentDate: `2026-${month}-${20 - index}`,
    ...(month === 11 && index + 1 === photoAt ? { images: [photo], coverUrl: photo } : {}),
  }))
  const november = monthRecords(11)
  const october = monthRecords(10)
  const calls = []
  const h = scenario({ async invokeCloud(action, payload) {
    const { year, month, limit, mediaFilter, recapPreview, recapOldestYear, photoAlbum } = payload
    const entries = month === 11 ? november : month === 10 ? october : []
    const ok = data => ({ ok: true, data })
    if (action === 'getOnThisDay') return ok([])
    if (recapOldestYear) return ok({ oldestYear: 2026 })
    if (action === 'getMomentsStats') {
      return ok({ year, month, total: entries.length, countA: entries.length, countB: 0, placeCount: 0,
        ...(versioned ? { recapCandidates: { month: `2026-${month}`, version: 7, pairs: [] }, sameDayStatus: 'complete' } : {}),
      })
    }
    assert.equal(action, 'listMoments')
    calls.push({ year, month, limit, recapPreview, mediaFilter, ...(photoAlbum ? { photoAlbum } : {}) })
    const selected = mediaFilter === 'image' ? entries.filter(item => item.images?.length) : entries
    const page = { items: selected.slice(0, limit), total: selected.length, hasMore: selected.length > limit,
      ...(versioned ? { timelineVersion: 7 } : {}) }
    if (month === 11 && recapPreview && mediaFilter === 'image' && lookup) return lookup(page)
    return ok(page)
  } })
  return { h, november, calls }
}

const recapPhotoControls = list => nodes(renderMoments(list.data)).filter(node =>
  node.attr?.bindtap === 'onPreviewRecapPhoto' || node.attr?.bindtap === 'onOpenRecapPhotos')

cases['T1:B1 月回顾照片补查失败后一次点击打开第 8 条照片'] = async () => {
  const { h, november, calls } = recapPhotoLookupFixture({ lookup: () => ({ ok: false, error: '合成照片补查失败' }) })
  const list = await openRecap(h)
  try {
    const frame = () => [
      ...nodes(renderMoments(list.data)),
      ...(list.data.embeddedMapActivated && list.embeddedMap ? nodes(renderEmbeddedMap({ ...list.embeddedMap.data, ...list.embeddedMap.properties })) : []),
    ]
    assert.equal(renderedRecapStats(renderMoments(list.data)).total, '9')
    assert.deepEqual(frame().filter(node => withClass(node, 'recap-photo-card')).map(node => node.attr['data-id']),
      november.slice(0, 6).map(item => item.id))
    const lookups = () => calls.filter(call => call.month === 11 && call.mediaFilter === 'image')
    const supplement = { year: 2026, month: 11, limit: 1, recapPreview: true, mediaFilter: 'image' }
    assert.deepEqual(lookups(), [supplement])
    const controls = recapPhotoControls(list)
    assert.equal(controls.length, 1, '补查失败后，编译 WXML 应保留可点击的整月照片入口')
    const [entry] = controls
    assert.equal(entry.tag, 'wx-button')
    assert.equal(text(entry), '整月照片列表')
    assert.match(text(renderMoments(list.data)), /暂未确认本月照片/)
    assert.ok(!frame().some(node => node.attr?.bindtap === 'onRetrySecondary'))
    tapMomentsControl(list, entry)
    await tick()
    assert.deepEqual([list.data.viewMode, list.data.dateYear, list.data.dateMonth, list.data.mediaFilter], ['timeline', 2026, 11, 'image'])
    assert.deepEqual(frame().filter(node => withClass(node, 'photo-album__tile')).map(node => node.attr['data-id']), [november[7].id])
    assert.deepEqual(lookups(), [supplement, { ...supplement, limit: 20, recapPreview: undefined, photoAlbum: true }])
  } finally {
    list.onUnload()
  }
}

cases['T1:B1 旧云缺版本字段时保留第 8 条照片，纯文字和空月无照片入口'] = async () => {
  const { h, november, calls } = recapPhotoLookupFixture({ versioned: false })
  const list = await openRecap(h)
  try {
    assert.deepEqual(recapPhotoControls(list).map(text), ['看本页照片', '整月照片列表'])
    assert.ok(recapDiaryPhoto(list, november[7].id), 'the supplemental photo must remain clickable in the diary')
    assert.equal(list.data.recapMemories.length, 7)

    selectMonth(list, 10)
    await tick()
    assert.equal(renderedRecapStats(renderMoments(list.data)).total, '9')
    assert.deepEqual(recapPhotoControls(list), [])
    assert.equal(calls.filter(call => call.month === 10 && call.mediaFilter === 'image').length, 1)

    selectMonth(list, 9)
    await tick()
    assert.match(text(renderMoments(list.data)), /这个月还很安静/)
    assert.deepEqual(recapPhotoControls(list), [])
    assert.ok(calls.every(call => call.month !== 9 || !call.mediaFilter))
  } finally {
    list.onUnload()
  }
}

cases['T1:B1 首屏已有正常照片时保留两个入口且不发补查'] = async () => {
  const { h, november, calls } = recapPhotoLookupFixture({ photoAt: 1 })
  const list = await openRecap(h)
  try {
    assert.deepEqual(recapPhotoControls(list).map(text), ['看本页照片', '整月照片列表'])
    assert.ok(recapDiaryPhoto(list, november[0].id), 'the preview photo must remain clickable in the diary')
    assert.deepEqual(calls.filter(call => call.month === 11), [
      { year: 2026, month: 11, limit: 6, recapPreview: true, mediaFilter: undefined },
    ])
  } finally {
    list.onUnload()
  }
}

for (const [label, response] of [
  ['回执版本不同', page => ({ ...page, timelineVersion: 8 })],
  ['云端报告版本变化', () => ({ items: [], hasMore: false, timelineVersion: 8, timelineChanged: true })],
  ['空回执缺少总数', () => ({ items: [], hasMore: false, timelineVersion: 7 })],
]) {
  cases[`T1:B1 ${label}时可打开整月照片`] = async () => {
    const { h } = recapPhotoLookupFixture({ lookup: page => ({ ok: true, data: response(page) }) })
    const list = await openRecap(h)
    try {
      assert.equal(list.data.recapMemories.length, 6)
      assert.deepEqual(recapPhotoControls(list).map(text), ['整月照片列表'])
    } finally {
      list.onUnload()
    }
  }
}

cases['T1:B1 切月忽略迟到补查和旧按钮，切回可看补查成功的照片'] = async () => {
  const lookup = Promise.withResolvers()
  let attempts = 0
  const { h, november, calls } = recapPhotoLookupFixture({ async lookup(page) {
    if (++attempts === 1) return { ok: false, error: '合成照片补查失败' }
    await lookup.promise
    return { ok: true, data: page }
  } })
  const list = await openRecap(h)
  try {
    const [oldEntry] = recapPhotoControls(list)
    assert.equal(text(oldEntry), '整月照片列表')
    const refresh = list.onPullDownRefresh()
    await tick()
    assert.equal(attempts, 2)
    assert.deepEqual(recapPhotoControls(list), [])

    selectMonth(list, 10)
    await tick()
    const before = calls.length
    tapMomentsControl(list, oldEntry)
    lookup.resolve()
    await refresh
    await tick()
    assert.deepEqual([list.data.viewMode, list.data.recapMonth, calls.length], ['recap', 10, before])
    assert.deepEqual(recapPhotoControls(list), [])

    selectMonth(list, 11)
    await tick()
    tapMomentsControl(list, oldEntry)
    assert.deepEqual([list.data.viewMode, list.data.recapMonth, calls.length], ['recap', 11, before])
    assert.deepEqual(recapPhotoControls(list).map(text), ['看本页照片', '整月照片列表'])
    assert.ok(recapDiaryPhoto(list, november[7].id), 'the supplemental photo must remain clickable in the diary')
  } finally {
    lookup.resolve()
    list.onUnload()
  }
}

cases['T2:B1 整月照片册首页、后页第三张、跨页及原文回程'] = async () => {
  const file = (id, index) => `cloud://fixture/${id}-${index}.jpg`
  const small = id => `cloud://fixture/${id}-small.jpg`
  const records = Array.from({ length: 43 }, (_, index) => {
    const id = `photo-${String(index).padStart(2, '0')}`
    const images = index === 1 ? [] : Array.from({ length: index === 39 ? 3 : 1 }, (_, i) => file(id, i))
    return {
      ...preview(id), kind: 'post', createdAt: 100 - index, images,
      imagePreviews: images.slice(0, 1).map(image => ({ image, fileID: small(id) })),
      ...(index === 1 ? { livePhotos: [{ cover: file(id, 'live'), video: 'cloud://fixture/live.mp4', duration: 3 }] } : {}),
      ...(index === 0 ? { videoCover: 'cloud://fixture/video-cover.jpg', videos: ['cloud://fixture/video.mp4'] } : {}),
    }
  })
  const cache = new Map()
  let showLoading
  const signed = [], reads = [], h = scenario({
    recordsBySpace: { space: records }, followBackLifecycle: true,
    context: Promise.resolve({ mode: 'recap', recapMonth: { year: 2026, month: 11 } }),
    onBusinessTimerScheduled(callback, delay) {
      if (delay === 250) showLoading = callback
    },
    peekCachedUrl: id => cache.get(id) ?? '',
    async resolveCloudUrls(files) {
      signed.push(...files)
      for (const src of files) cache.set(src, `https://fixture.invalid/${src.split('/').at(-1)}`)
      return Object.fromEntries(files.map(src => [src, cache.get(src)]))
    },
    async invokeCloud(action, payload) {
      const ok = data => ({ ok: true, data })
      if (action === 'getOnThisDay') return ok([])
      if (payload.recapOldestYear) return ok({ oldestYear: 2026 })
      const batch = payload.month === 11 || !payload.month ? records : []
      if (action === 'getMomentsStats') return ok({ year: payload.year, month: payload.month, total: batch.length,
        countA: batch.length, countB: 0, placeCount: 0, timelineVersion: 7,
        recapCandidates: { month: `2026-${String(payload.month).padStart(2, '0')}`, version: 7, pairs: [] }, sameDayStatus: 'complete' })
      assert.equal(action, 'listMoments')
      const { cursor, limit } = payload
      if (payload.photoAlbum) reads.push([cursor?.id ?? null, payload.expectedTimelineVersion, payload.includeTotal])
      const start = cursor ? batch.findIndex(item => item.id === cursor.id) + 1 : 0
      const items = batch.slice(start, start + limit).map(item => payload.recapPreview && item.images[0]
        ? { ...item, coverUrl: small(item.id), previewOriginals: { [small(item.id)]: item.images[0] } } : item)
      const hasMore = start + limit < batch.length
      const last = items.at(-1)
      return ok({ items, hasMore, ...(payload.includeTotal === false ? {} : { total: batch.length }), timelineVersion: 7,
        nextCursor: hasMore ? { id: last.id, createdAt: last.createdAt, momentDate: last.momentDate } : null })
    },
  })
  const list = h.openMoments()
  const frame = () => nodes(renderMoments(list.data))
  const control = (handler, match = () => true) => frame().find(node => node.attr?.bindtap === handler && match(node.attr))
  const photos = () => frame().filter(node => withClass(node, 'photo-album__tile'))
  try {
    await list.onShow()
    await tick()
    assert.equal(list.data.viewMode, 'recap')
    assert.equal(photos().length, 0)
    const first = recapDiaryPhoto(list, 'photo-00')
    assert.equal(nodes(first).find(node => withClass(node, 'recap-photo-image')).attr.src, small('photo-00'))
    const live = frame().find(node => withClass(node, 'recap-diary-entry') && node.attr['data-id'] === 'photo-01')
    assert.match(text(live), /实况/)
    openRecapDetails(list)
    assert.deepEqual(signed, [])
    await tapMomentsControl(list, control('onOpenRecapPhotos'))
    assert.equal(photos().length, 20)
    assert.deepEqual(reads, [[null, undefined, undefined]])
    assert.deepEqual(signed, [])
    await tapMomentsControl(list, control('onRetryMore'))
    const third = JSON.stringify(['photo-39', file('photo-39', 2)])
    assert.equal(photos().length, 42)
    assert.equal(photos().at(-1).attr['data-photo-key'], third)
    list.onPageScroll({ scrollTop: 1640 })
    await tapMomentsControl(list, control('onTapAlbumPhoto', attr => attr['data-photo-key'] === third))
    assert.equal(list.data.albumViewer.photo.key, third)
    assert.deepEqual(signed, [file('photo-39', 2), file('photo-39', 1)])
    const media = frame().find(node => withClass(node, 'album-viewer__media'))
    const event = { currentTarget: { dataset: { attempt: media.attr['data-attempt'] } } }
    list[media.attr.catchtouchstart]({ ...event, touches: [{ clientX: 240, clientY: 100 }] })
    await list[media.attr.catchtouchend]({ ...event, changedTouches: [{ clientX: 60, clientY: 103 }] })
    assert.deepEqual(reads, [[null, undefined, undefined], ['photo-19', 7, false], ['photo-39', 7, false]])
    assert.equal(list.data.albumViewer.photo.id, 'photo-40')
    showLoading = undefined
    const returnToWarmPhoto = tapMomentsControl(list, control('onStepAlbumPhoto', attr => attr['data-step'] === -1))
    assert.equal(list.data.albumViewer.photo.key, third)
    assert.equal(list.data.albumViewer.url, cache.get(file('photo-39', 2)))
    assert.equal(list.data.albumViewer.state, 'loading')
    const zoom = () => control('onPreviewAlbumPhoto', attr => attr.disabled !== undefined)
    assert.equal(zoom().attr.disabled, true)
    assert.doesNotMatch(text(renderMoments(list.data)), /原图加载中/)
    assert.equal(typeof showLoading, 'function')
    showLoading()
    assert.match(text(renderMoments(list.data)), /原图加载中/)
    assert.equal(zoom().attr.disabled, true)
    const warmImage = frame().find(node => node.attr?.bindload === 'onAlbumPhotoLoad')
    assert.equal(warmImage.attr.src, cache.get(file('photo-39', 2)))
    list[warmImage.attr.bindload](event)
    assert.equal(list.data.albumViewer.state, 'loading')
    list[warmImage.attr.bindload]({ currentTarget: { dataset: { attempt: warmImage.attr['data-attempt'] } } })
    assert.equal(list.data.albumViewer.state, 'ready')
    assert.equal(zoom().attr.disabled, false)
    assert.doesNotMatch(text(renderMoments(list.data)), /原图加载中/)
    await returnToWarmPhoto
    assert.deepEqual(signed, [file('photo-39', 2), file('photo-39', 1), file('photo-40', 0), file('photo-41', 0)])
    tapMomentsControl(list, control('onOpenAlbumOriginal'))
    const navigation = h.navigations.at(-1)
    const channel = new EventEmitter()
    for (const [name, listener] of Object.entries(navigation.events)) channel.on(name, listener)
    navigation.success({ eventChannel: channel })
    await h.openDetail(navigation.url, channel)
    assert.deepEqual(h.detailReads, ['photo-39'])
    await h.nativeBack()
    await h.foreground
    assert.equal(list.data.albumViewer.photo.key, third)
    assert.equal(h.restoredScroll.at(-1), 1640)
    assert.equal(reads.length, 3)
    tapMomentsControl(list, control('onCloseAlbumViewer'))
    tapMomentsControl(list, control('onReturnToRecapAlbum'))
    await tick()
    assert.equal(list.data.recapMonth, 11)
    const previewTiles = frame().filter(node => node.attr?.bindtap === 'onTapRecapPreviewImage')
    assert.equal(previewTiles.length, 6)
    const firstTile = recapDiaryPhoto(list, 'photo-00')
    await tapMomentsControl(list, firstTile)
    assert.equal(h.restoredScroll.at(-1), '#feed-photo-album')
    assert.equal(list.data.albumViewer.photo.id, 'photo-00')
    tapMomentsControl(list, control('onCloseAlbumViewer'))
    assert.equal(photos().length, 20)
    assert.equal(list.data.albumViewer, null)
    tapMomentsControl(list, control('onReturnToRecapAlbum'))
    await tick()
    const selected = recapDiaryPhoto(list, 'photo-04')
    await tapMomentsControl(list, selected)
    assert.equal(list.data.albumViewer.photo.original, file('photo-04', 0))
    for (let i = 4; i < 20; i++) {
      await tapMomentsControl(list, control('onStepAlbumPhoto', attr => attr['data-step'] === 1))
    }
    const nextPagePhoto = list.data.albumViewer.photo.key
    assert.equal(list.data.albumViewer.photo.id, 'photo-20')
    tapMomentsControl(list, control('onCloseAlbumViewer'))
    tapMomentsControl(list, control('onReturnToRecapAlbum'))
    await tick()
    const resume = control('onOpenRecapPhotos')
    assert.equal(text(resume), '接着看照片')
    await tapMomentsControl(list, resume)
    assert.equal(list.data.albumViewer.photo.key, nextPagePhoto)
    assert.equal(list.data.albumViewer.photo.original, file('photo-20', 0))
    console.log('T2 O4 预览第 5 张直达原图、跨首批到第 21 张、接着看恢复第 21 张')
  } finally {
    list.onUnload()
  }
}

cases['T2:B1 旧图无独立缩略图及原图加载失败可重试'] = async () => {
  const original = 'cloud://fixture/legacy-no-thumbnail.jpg'
  const unavailable = 'https://fixture.invalid/unavailable.jpg'
  const recovered = 'https://fixture.invalid/recovered.jpg'
  const item = { ...preview('legacy-photo'), images: [original] }
  const requests = []
  const h = scenario({ recordsBySpace: { space: [item] },
    async resolveCloudUrls(ids) {
      requests.push(...ids)
      return { [original]: requests.length === 1 ? unavailable : recovered }
    },
  })
  const list = await openRecap(h)
  const frame = () => nodes(renderMoments(list.data))
  const control = name => frame().find(node => node.attr?.bindtap === name)
  const image = () => frame().find(node => withClass(node, 'album-viewer__image'))
  function dispatchImage(handler, node = image()) {
    return list[node.attr[handler]]({ currentTarget: { dataset: { attempt: node.attr['data-attempt'] } } })
  }
  try {
    const tile = frame().find(node => node.attr?.bindtap === 'onTapRecapPreviewImage')
    assert.match(text(tile), /查看原图/)
    assert.equal(nodes(tile).find(node => withClass(node, 'recap-photo-image')), undefined)
    assert.deepEqual(requests, [])
    await tapMomentsControl(list, tile)
    const oldImage = image()
    dispatchImage('binderror')
    assert.match(text(control('onRetryAlbumPhoto')), /原图未加载/)
    await tapMomentsControl(list, control('onRetryAlbumPhoto'))
    dispatchImage('bindload')
    dispatchImage('binderror', oldImage)
    assert.deepEqual(requests, [original, original])
    assert.equal(image().attr.src, recovered)
    assert.equal(list.data.albumViewer.state, 'ready')
  } finally {
    list.onUnload()
  }
}

for (const type of ['Tag', 'Place']) {
  cases[`T2:B1 ${type} 合辑沿现有入口共用照片网格并能返回`] = async () => {
    const item = { ...preview('collection-photo'), images: ['https://fixture.invalid/collection-1.jpg', 'https://fixture.invalid/collection-2.jpg'] }
    const h = scenario({ feedItems: [item], readCollections: async () => ({
      tags: [{ key: 'travel', count: 1 }], places: [{ key: '31,121', name: '合成地点', count: 1 }],
    }) })
    const list = h.openMoments()
    const frame = () => [
      ...nodes(renderMoments(list.data)),
      ...(list.data.embeddedMapActivated && list.embeddedMap ? nodes(renderEmbeddedMap({ ...list.embeddedMap.data, ...list.embeddedMap.properties })) : []),
    ]
    try {
      await list.onShow()
      switchTo(list, 'collections')
      await tick()
      await openCollectionPhotos(list, `onTapCollection${type}`)
      assert.equal(list.data.mediaFilter, 'image')
      assert.equal(type === 'Tag' ? list.data.filterTag : list.data.locationKey, type === 'Tag' ? 'travel' : '31,121')
      const tiles = frame().filter(node => withClass(node, 'photo-album__tile'))
      assert.equal(tiles.length, 2)
      await tapMomentsControl(list, tiles[1])
      assert.equal(list.data.albumViewer.photo.original, item.images[1])
      tapMomentsControl(list, frame().find(node => node.attr?.bindtap === 'onCloseAlbumViewer'))
      tapMomentsControl(list, frame().find(node => node.attr?.bindtap === 'onReturnToCollections'))
      await tick()
      assert.equal(list.data.viewMode, 'collections')
    } finally {
      list.onUnload()
    }
  }
}

cases['第335轮 主题照片合辑原文返回重排，迟到原图链接保留当前位置'] = async () => {
  const first = 'https://fixture.invalid/first.jpg'
  const selected = 'cloud://fixture/selected.jpg'
  const signed = 'https://fixture.invalid/selected.jpg'
  const original = Promise.withResolvers()
  const requested = []
  const item = { ...preview('reordered-photo-album'), images: [first, selected] }
  const h = scenario({
    recordsBySpace: { space: [item] }, readFeed: async () => [item], followBackLifecycle: true,
    readCollections: async () => ({ tags: [{ key: 'travel', count: 1 }], places: [] }),
    async resolveCloudUrls(ids) {
      const firstViewerRequest = !requested.length && ids.includes(selected)
      requested.push(...ids)
      return firstViewerRequest ? original.promise : { [selected]: signed }
    },
  })
  const list = h.openMoments()
  const frame = () => nodes(renderMoments(list.data))
  const control = (name, matches = () => true) => frame().find(node => node.attr?.bindtap === name && matches(node.attr))
  const previous = () => control('onStepAlbumPhoto', attr => attr['data-step'] === -1)
  const next = () => control('onStepAlbumPhoto', attr => attr['data-step'] === 1)
  try {
    await list.onShow()
    switchTo(list, 'collections')
    await tick()
    await openCollectionPhotos(list, 'onTapCollectionTag')
    await tick()
    const open = tapMomentsControl(list, control('onTapAlbumPhoto', attr => attr['data-photo-key'] === JSON.stringify([item.id, selected])))
    assert.deepEqual(requested, [selected])
    assert.equal(previous().attr.disabled, false)
    tapMomentsControl(list, control('onOpenAlbumOriginal'))
    const navigation = h.navigations.at(-1)
    const channel = new EventEmitter()
    for (const [name, listener] of Object.entries(navigation.events)) channel.on(name, listener)
    navigation.success({ eventChannel: channel })
    await h.openDetail(navigation.url, channel)
    assert.deepEqual(h.detailReads, [item.id])
    item.images = [selected, first]
    h.markStale()
    await h.nativeBack()
    await h.foreground
    assert.equal(list.data.albumViewer.photo.original, selected)
    assert.equal(list.data.albumViewer.index, 0)
    assert.equal(previous().attr.disabled, true)
    assert.equal(next().attr.disabled, false)
    original.resolve({ [selected]: signed })
    await open
    assert.equal(frame().find(node => withClass(node, 'album-viewer__image')).attr.src, signed)
    const signsBeforeNext = requested.length
    const controls = [previous().attr.disabled, next().attr.disabled]
    console.log(`  第335轮主题合辑：回原图，顺序重排后迟到签链，上一张/下一张禁用=${controls.join('/')}`)
    assert.deepEqual(controls, [true, false])
    await tapMomentsControl(list, next())
    assert.equal(list.data.albumViewer.photo.original, first)
    tapMomentsControl(list, control('onCloseAlbumViewer'))
    tapMomentsControl(list, control('onReturnToCollections'))
    await tick()
    assert.equal(list.data.viewMode, 'collections')
    assert.deepEqual(requested.slice(signsBeforeNext), [selected], '向后切到直链照片时，只预取相邻原图')
  } finally {
    original.resolve({ [selected]: signed })
    list.onUnload()
  }
}

cases['第430轮 主题合辑跳过同源照片并与详情邻条分别回原图'] = async () => {
  const first = { ...preview('first-source'), kind: 'post', tag: 'travel', content: '码头三景', images: ['first.jpg', 'middle.jpg', 'last.jpg'] }
  const second = { ...preview('second-source'), kind: 'post', tag: 'travel', authorRole: 'B', content: '灯塔', images: ['second.jpg'] }
  const records = [first, second]
  const h = scenario({ recordsBySpace: { space: records }, readFeed: async () => records, followBackLifecycle: true,
    resolveCloudUrls: async () => ({}),
    readCollections: async () => ({ tags: [{ key: 'travel', count: 2 }], places: [] }),
    readNeighbors: async id => ({ index: id === first.id ? 1 : 2, total: 2,
      nextId: id === first.id ? second.id : '', prevId: id === second.id ? first.id : '' }),
    readDetail: snapshot => {
      if (snapshot.id === second.id && h.detailReads.filter(id => id === second.id).length === 2) throw new Error('第二条合成首读失败')
      return snapshot
    },
  })
  const list = h.openMoments()
  const control = (name, match = () => true) => nodes(renderMoments(list.data))
    .find(node => node.attr?.bindtap === name && match(node.attr))
  const step = offset => control('onStepAlbumPhoto', attr => attr['data-step'] === offset && !attr['data-skip-source'])
  const nextSource = () => control('onStepAlbumPhoto', attr => attr['data-step'] === 1 && attr['data-skip-source'])
  const detailControl = (page, name) => nodes(renderDetail(page.data)).find(node => node.attr?.bindtap === name && !node.attr.disabled)
  const openOriginal = async () => {
    await tapMomentsControl(list, control('onOpenAlbumOriginal'))
    const navigation = h.navigations.at(-1)
    const channel = new EventEmitter()
    for (const [name, listener] of Object.entries(navigation.events)) channel.on(name, listener)
    navigation.success({ eventChannel: channel })
    return h.openDetail(navigation.url, channel)
  }
  const back = async (photo, scrollTop) => {
    await h.nativeBack()
    await h.foreground
    assert.equal(list.data.albumViewer.photo.original, photo)
    assert.equal(h.restoredScroll.at(-1), scrollTop)
    assert.deepEqual([list.data.filterTag, list.data.mediaFilter], ['travel', 'image'])
  }
  try {
    await list.onShow()
    switchTo(list, 'collections')
    await tick()
    await openCollectionPhotos(list, 'onTapCollectionTag')
    await tick()
    assert.deepEqual(visibleAlbumPhotos(list).map(photo => photo.original), [...first.images, ...second.images])
    await tapMomentsControl(list, control('onTapAlbumPhoto', attr => attr['data-photo-key'] === JSON.stringify([first.id, first.images[0]])))
    list.onPageScroll({ scrollTop: 610 })
    const reading = await openOriginal()
    await tick()
    assert.ok(detailControl(reading, 'onTapNext'), JSON.stringify({ item: reading.data.item?.id,
      status: reading.data.neighborContextStatus, next: reading.data.nextId, reads: h.neighborReads, error: reading.data.loadError }))
    await tapMomentsControl(reading, detailControl(reading, 'onTapNext'))
    assert.equal(reading.data.item?.id, second.id)
    await tapMomentsControl(reading, detailControl(reading, 'onTapPrev'))
    assert.equal(reading.data.item?.id, first.id)
    await back(first.images[0], 610)

    await tapMomentsControl(list, step(1))
    assert.equal(list.data.albumViewer.photo.original, first.images[1], '普通翻图保留同源照片')
    await tapMomentsControl(list, step(-1))
    let actions = 1 // 打开第二条原文
    if (nextSource()) {
      await tapMomentsControl(list, nextSource())
      actions++
    } else {
      while (list.data.albumViewer.photo.id === first.id) {
        await tapMomentsControl(list, step(1))
        actions++
        assert.ok(actions <= 4, '逐张翻到另一条来源')
      }
    }
    assert.equal(list.data.albumViewer.photo.original, second.images[0])
    assert.equal(nextSource(), undefined, '结尾无需跨来源入口')
    list.onPageScroll({ scrollTop: 730 })
    const detail = await openOriginal()
    await tapMomentsControl(detail, detailControl(detail, 'onRetry'))
    assert.equal(detail.data.item?.id, second.id)
    await back(second.images[0], 730)
    tapMomentsControl(list, control('onCloseAlbumViewer'))
    tapMomentsControl(list, control('onReturnToCollections'))
    await tick()
    assert.equal(list.data.viewMode, 'collections')
    assert.equal(h.navigations.length, 2)
    assert.deepEqual(h.detailReads, [first.id, second.id, first.id, second.id, second.id])
    console.log(`  旧详情邻条 2 次动作读到第二条，回第一张；相册看到第二张来源原图并打开原文 ${actions} 次动作，回第二来源原图`)
    assert.equal(actions, 2)
  } finally {
    list.onUnload()
  }
}

cases['第430轮 主题合辑跨页切换照片来源失败后可原地重试'] = async () => {
  const record = (id, images = [`${id}.jpg`]) => ({ ...preview(id), kind: 'post', tag: 'travel', images })
  const preceding = Array.from({ length: 19 }, (_, index) => record(`preceding-${index}`))
  const multi = record('page-edge', ['edge-first.jpg', 'edge-middle.jpg', 'edge-last.jpg'])
  const next = record('next-page')
  const records = [...preceding, multi, next]
  const reads = []
  const h = scenario({ recordsBySpace: { space: records }, readCollections: async () => ({ tags: [{ key: 'travel', count: records.length }], places: [] }),
    readFeed: async ({ tag, mediaFilter, skip = 0 }) => {
      reads.push([tag, mediaFilter, skip])
      if (skip === 20 && reads.filter(read => read[2] === 20).length === 1) throw new Error('合成下一页首读断线')
      return records
    },
  })
  const list = h.openMoments()
  const frame = () => nodes(renderMoments(list.data))
  const control = (name, match = () => true) => frame().find(node => node.attr?.bindtap === name && match(node.attr))
  const step = (offset, skipSource) => control('onStepAlbumPhoto', attr =>
    attr['data-step'] === offset && Boolean(attr['data-skip-source']) === skipSource)
  const openPhoto = async (id, src) => tapMomentsControl(list, control('onTapAlbumPhoto', attr =>
    attr['data-photo-key'] === JSON.stringify([id, src])))
  try {
    await list.onShow()
    switchTo(list, 'collections')
    await tick()
    await openCollectionPhotos(list, 'onTapCollectionTag')
    await tick()
    assert.deepEqual(reads, [[undefined, undefined, 0], ['travel', undefined, 0], ['travel', 'image', 0]])
    assert.equal(list.data.hasMore, true)
    await openPhoto(multi.id, multi.images[1])
    await tapMomentsControl(list, step(-1, true))
    assert.equal(list.data.albumViewer.photo.id, preceding.at(-1).id)
    await tapMomentsControl(list, step(1, false))
    assert.equal(list.data.albumViewer.photo.original, multi.images[0])
    const position = () => text(frame().find(node => withClass(node, 'album-viewer__position')))
    assert.equal(position(), '相册第 20 张，已加载 22 张')
    list.onPageScroll({ scrollTop: 590 })
    const forward = step(1, true)
    assert.match(text(forward), /下一条的照片/)
    const loading = tapMomentsControl(list, forward)
    assert.equal(step(1, true).attr.disabled, true)
    await tapMomentsControl(list, forward)
    await loading
    assert.deepEqual(reads.slice(3), [['travel', 'image', 20]])
    assert.ok(frame().some(node => withClass(node, 'album-viewer__status') && /更多照片加载失败/.test(text(node))))
    assert.equal(list.data.albumViewer.photo.original, multi.images[0])
    assert.equal(position(), '相册第 20 张，已加载 22 张')
    assert.deepEqual([list.data.filterTag, list.data.mediaFilter, list.pageScrollTop], ['travel', 'image', 590])
    await tapMomentsControl(list, step(1, true))
    assert.deepEqual(reads.slice(3), [['travel', 'image', 20], ['travel', 'image', 20]])
    assert.equal(list.data.albumViewer.photo.original, next.images[0])
    assert.equal(position(), '相册第 23 张，共 23 张')
    assert.equal(list.data.loadMoreError, '')
    assert.equal(step(1, true), undefined)
    await tapMomentsControl(list, forward)
    assert.equal(list.data.albumViewer.photo.original, next.images[0], '旧照片的翻页入口已失效')
    assert.deepEqual([list.data.filterTag, list.data.mediaFilter, list.pageScrollTop], ['travel', 'image', 590])
    console.log('  跨来源分页首次失败留在原图，连点合并，重试一次到下一来源，保留主题、照片和 590 px')
  } finally {
    list.onUnload()
  }
}

cases['第429轮 主题照片合辑连续查看两条原文后回到各自照片'] = async () => {
  const first = { ...preview('first-album-memory'), tag: 'travel', content: '在码头等日落', images: ['https://fixture.invalid/first-original.jpg'] }
  const second = { ...preview('second-album-memory'), authorRole: 'B', tag: 'travel', content: '在灯塔前看海', images: ['https://fixture.invalid/second-original.jpg'] }
  const records = [first, second]
  const h = scenario({ recordsBySpace: { space: records }, readFeed: async () => records,
    followBackLifecycle: true, readCollections: async () => ({ tags: [{ key: 'travel', count: 2 }], places: [] }),
    readDetail: snapshot => {
      if (h.detailReads.length === 2) throw new Error('合成第二条原文首读失败')
      return snapshot
    },
  })
  const list = h.openMoments()
  const control = (name, match = () => true) => nodes(renderMoments(list.data))
    .find(node => node.attr?.bindtap === name && match(node.attr))
  const sourceContext = () => nodes(renderMoments(list.data)).find(node => withClass(node, 'album-viewer__source'))
  const sourceLabels = []
  const visit = async (item, scrollTop) => {
    const label = [item.authorRole === 'A' ? '我' : 'TA', item.content].join(' · ')
    sourceLabels.push([label, sourceContext() ? text(sourceContext()) : ''])
    assert.equal(list.data.albumViewer.photo.original, item.images[0])
    list.onPageScroll({ scrollTop })
    await tapMomentsControl(list, control('onOpenAlbumOriginal'))
    const navigation = h.navigations.at(-1)
    const channel = new EventEmitter()
    for (const [name, listener] of Object.entries(navigation.events)) channel.on(name, listener)
    navigation.success({ eventChannel: channel })
    const detail = await h.openDetail(navigation.url, channel)
    assert.equal(h.detailReads.at(-1), item.id)
    if (h.navigations.length === 2) {
      const retry = nodes(renderDetail(detail.data)).find(node => node.attr?.bindtap === 'onRetry' && !node.attr.disabled)
      assert.ok(retry, '第二条原文首读失败仍可原地重试')
      await tapMomentsControl(detail, retry)
    }
    assert.equal(detail.data.item?.id, item.id)
    await h.nativeBack()
    await h.foreground
    assert.equal(list.data.albumViewer.photo.original, item.images[0])
    assert.equal(h.restoredScroll.at(-1), scrollTop)
    sourceLabels.push([label, sourceContext() ? text(sourceContext()) : ''])
  }
  try {
    await list.onShow()
    switchTo(list, 'collections')
    await tick()
    await openCollectionPhotos(list, 'onTapCollectionTag')
    await tick()
    const ordered = visibleAlbumPhotos(list).map(photo => records.find(record => record.id === photo.id))
    assert.equal(ordered.length, 2)
    const key = JSON.stringify([ordered[0].id, ordered[0].images[0]])
    await tapMomentsControl(list, control('onTapAlbumPhoto', attr => attr['data-photo-key'] === key))
    await visit(ordered[0], 610)
    await tapMomentsControl(list, control('onStepAlbumPhoto', attr => attr['data-step'] === 1))
    await visit(ordered[1], 730)
    assert.equal(h.navigations.length, 2)
    assert.deepEqual(h.detailReads, [ordered[0].id, ordered[1].id, ordered[1].id])
    console.log(`  第429轮照片原文线索 ${JSON.stringify(sourceLabels)}，详情读取 ${h.detailReads.length} 次`)
    assert.deepEqual(sourceLabels.map(([, shown]) => shown), sourceLabels.map(([expected]) => expected))
    tapMomentsControl(list, control('onCloseAlbumViewer'))
    tapMomentsControl(list, control('onReturnToCollections'))
    await tick()
    assert.equal(list.data.viewMode, 'collections')
  } finally {
    list.onUnload()
  }
}

cases['第384轮 主题照片册打开伴侣原文后定位原图，首读失败可重试并回到同一张'] = async () => {
  const photos = [1, 2, 3].map(number => `https://fixture.invalid/album-original-${number}.jpg`)
  const item = { ...preview('partner-photos'), authorRole: 'B', tag: 'travel', content: '伴侣的三张照片', images: photos }
  const h = scenario({ recordsBySpace: { space: [item] }, readFeed: async () => [item], followBackLifecycle: true,
    readCollections: async () => ({ tags: [{ key: 'travel', count: 1 }], places: [] }),
    resolveCloudUrls: async ids => Object.fromEntries(ids.map(id => [id, id])),
    readDetail: snapshot => {
      if (h.detailReads.length === 1) throw new Error('合成原文首读失败')
      return { ...snapshot, images: [photos[2], photos[0], photos[1]] }
    },
  })
  const list = h.openMoments()
  const controls = () => nodes(renderMoments(list.data))
  const control = (handler, match = () => true) => controls().find(node => node.attr?.bindtap === handler && match(node.attr))
  try {
    await list.onShow()
    switchTo(list, 'collections')
    await tick()
    await openCollectionPhotos(list, 'onTapCollectionTag')
    await tick()
    const key = JSON.stringify([item.id, photos[2]])
    await tapMomentsControl(list, control('onTapAlbumPhoto', attr => attr['data-photo-key'] === key))
    list.onPageScroll({ scrollTop: 610 })
    tapMomentsControl(list, control('onOpenAlbumOriginal'))
    const navigation = h.navigations.at(-1)
    const channel = new EventEmitter()
    for (const [name, listener] of Object.entries(navigation.events)) channel.on(name, listener)
    const reading = h.openDetail(navigation.url, channel)
    navigation.success({ eventChannel: channel })
    const detail = await reading
    const detailFrame = () => nodes(renderDetail(detail.data))
    const locate = () => detailFrame().find(node => node.attr?.bindtap === 'onLocateAlbumOriginalPhoto')
    assert.equal(locate(), undefined)
    const retry = detailFrame().find(node => node.attr?.bindtap === 'onRetry' && !node.attr.disabled)
    assert.ok(retry, '详情首读失败仍提供原地重试')
    await tapMomentsControl(detail, retry)
    const gallery = () => detailFrame().find(node => withClass(node, 'gallery__swiper'))
    assert.equal(gallery().attr.current, 0)
    assert.equal(detail.data.albumOriginalPhotoPosition, 1)
    assert.equal(locate(), undefined)
    tapMomentsControl(detail, detailFrame().find(node => node.attr?.bindtap === 'onTapGalleryDot' && node.attr['data-index'] === 1))
    assert.equal(gallery().attr.current, 1)
    const beforeLocate = h.restoredScroll.length
    const locateButton = locate()
    if (locateButton) tapMomentsControl(detail, locateButton)
    const scrolls = h.restoredScroll.slice(beforeLocate)
    const target = detailFrame().find(node => `#${node.attr?.id}` === scrolls[0])
    assert.equal(gallery().attr.current, 0)
    const frame = nodes(target).filter(node => node.tag === 'wx-swiper-item')[gallery().attr.current]
    const src = nodes(frame).find(node => node.attr?.bindload === 'onImgLoad')?.attr.src
    const targetLabel = locateButton ? text(locateButton) : null
    assert.match(text(renderDetail(detail.data)), /伴侣的三张照片/)
    await h.nativeBack()
    await h.foreground
    assert.equal(list.data.albumViewer.photo.key, key)
    assert.equal(h.restoredScroll.at(-1), 610)
    await tapMomentsControl(list, control('onStepAlbumPhoto', attr => attr['data-step'] === -1))
    assert.equal(list.data.albumViewer.photo.original, photos[1])
    tapMomentsControl(list, control('onCloseAlbumViewer'))
    tapMomentsControl(list, control('onReturnToCollections'))
    await tick()
    assert.equal(list.data.viewMode, 'collections')
    assert.deepEqual(h.detailReads, [item.id, item.id])
    assert.equal(h.navigations.length, 1)
    console.log(`  第384轮定位：入口=${targetLabel ?? '无'}，定位=${scrolls.length}，原图=${src ?? '无'}，详情读=${h.detailReads.length}，原图返程=同一张，恢复=610`)
    assert.equal(locateButton?.tag, 'wx-button')
    assert.equal(targetLabel, '回到刚才那张')
    assert.deepEqual(scrolls, ['#detail-photo-gallery'])
    assert.equal(src, photos[2])
  } finally {
    list.onUnload()
  }
}

cases['照片墙实况封面按原图标识定位混排中的第二帧，默认静止'] = async () => {
  const cover = 'https://fixture.invalid/live.jpg'
  const item = { ...preview('live-still'), images: ['https://fixture.invalid/still.jpg'],
    livePhotos: [{ cover, video: 'https://fixture.invalid/live.mov', duration: 3 }] }
  const h = scenario({ recordsBySpace: { space: [item] }, readFeed: async () => [item], followBackLifecycle: true,
    resolveCloudUrls: async ids => Object.fromEntries(ids.map(id => [id, id])) })
  const list = h.openMoments({ filtersOpen: false })
  const find = predicate => nodes(renderMoments(list.data)).find(node => node.attr && predicate(node.attr))
  try {
    await list.onShow()
    await tapMomentsControl(list, find(a => a.bindtap === 'onTogglePhotoWall'))
    await tick()
    await tapMomentsControl(list, find(a => a.bindtap === 'onTapAlbumPhoto' && a['data-photo-key'] === JSON.stringify([item.id, cover])))
    tapMomentsControl(list, find(a => a.bindtap === 'onOpenAlbumOriginal'))
    const nav = h.navigations.at(-1)
    const channel = new EventEmitter()
    const sent = []
    channel.on('albumOriginalPhoto', (id, fileID) => sent.push([id, fileID]))
    const reading = h.openDetail(nav.url, channel)
    nav.success({ eventChannel: channel })
    const detail = await reading
    assert.deepEqual(sent, [[item.id, cover]])
    const frame = nodes(renderDetail(detail.data))
    assert.equal(frame.find(node => withClass(node, 'gallery__swiper')).attr.current, 1)
    const live = frame.find(node => node.tag === 'wx-live-photo')
    assert.equal(live.attr.cover, cover)
    assert.ok(!live.attr.autoplay)
    await h.nativeBack()
    await h.foreground
    assert.equal(list.data.albumViewer.photo.original, cover)
  } finally { list.onUnload() }
}

cases['第384轮 照片册原文返回刷新后保留同一张图并更新编号和发生日'] = async () => {
  const photos = [1, 2, 3].map(number => `https://fixture.invalid/album-date-${number}.jpg`)
  const item = { ...preview('partner-edited-photos'), authorRole: 'B', tag: 'travel', images: photos }
  let feed = [item]
  const h = scenario({ recordsBySpace: { space: [item] }, readFeed: async () => feed, followBackLifecycle: true,
    readCollections: async () => ({ tags: [{ key: 'travel', count: 1 }], places: [] }),
    resolveCloudUrls: async ids => Object.fromEntries(ids.map(id => [id, id])),
  })
  const list = h.openMoments()
  const frame = () => nodes(renderMoments(list.data))
  const control = (handler, match = () => true) => frame().find(node => node.attr?.bindtap === handler && match(node.attr))
  const header = () => text(frame().find(node => withClass(node, 'album-viewer__photo-label')))
  try {
    await list.onShow()
    switchTo(list, 'collections')
    await tick()
    await openCollectionPhotos(list, 'onTapCollectionTag')
    await tick()
    const key = JSON.stringify([item.id, photos[2]])
    await tapMomentsControl(list, control('onTapAlbumPhoto', attr => attr['data-photo-key'] === key))
    const previous = header()
    tapMomentsControl(list, control('onOpenAlbumOriginal'))
    const navigation = h.navigations.at(-1)
    const channel = new EventEmitter()
    for (const [name, listener] of Object.entries(navigation.events)) channel.on(name, listener)
    const reading = h.openDetail(navigation.url, channel)
    navigation.success({ eventChannel: channel })
    await reading
    feed = [{ ...item, momentDate: '2026-11-18', images: [photos[2], photos[0], photos[1]] }]
    h.markStale()
    await h.nativeBack()
    await h.foreground
    assert.equal(list.data.albumViewer.photo.key, key)
    const refreshed = header()
    await tapMomentsControl(list, control('onStepAlbumPhoto', attr => attr['data-step'] === 1))
    assert.equal(list.data.albumViewer.photo.original, photos[0])
    console.log(`  第384轮照片信息：打开=${previous}，刷新=${refreshed}，选择保持，下一张可用`)
    assert.equal(previous, '2026-11-20 · 第 3 张照片')
    assert.equal(refreshed, '2026-11-18 · 第 1 张照片')
  } finally {
    list.onUnload()
  }
}

function recapDayFixture({ readDay, readTimeline, readDetail, secondDay = false, recordedDays = false, drafts,
  version = () => 7, date = '2026-11-20', now, resolveCloudUrls, resolveCloudUrl, createInnerAudioContext } = {}) {
  const adjacentDate = offset => {
    const day = new Date(`${date}T00:00:00Z`)
    day.setUTCDate(day.getUTCDate() + offset)
    return day.toISOString().slice(0, 10)
  }
  const previousDate = adjacentDate(-1)
  const nextDate = adjacentDate(1)
  const days = ['next-date', 'a1', 'b1', 'a2', 'b2', 'a3', 'previous-date'].map((id, index) => ({
    ...preview(id), kind: 'post', createdAt: 100 - index, images: [], authorRole: id.startsWith('b') ? 'B' : 'A',
    momentDate: index === 0 ? nextDate : index === 6 ? previousDate : date,
    content: `合成原文 ${id}`,
  }))
  days.find(item => item.id === 'b2').hasVoice = true
  const [, a, b] = days
  const otherDate = days[0].momentDate
  const otherA = days[0]
  const otherB = { ...otherA, id: 'other-b', authorRole: 'B' }
  if (secondDay) days.unshift(otherB)
  const pairs = [{ date, a, b }, ...(secondDay ? [{ date: otherDate, a: otherA, b: otherB }] : [])]
  const dayReads = [], cloudReads = []
  const h = scenario({ now, drafts, readDetail, resolveCloudUrls, resolveCloudUrl, createInnerAudioContext,
    recordsBySpace: { space: days }, followBackLifecycle: true,
    async invokeCloud(action, payload) {
      cloudReads.push({ action, payload })
      if (action === 'listMoments' && payload.dayMemoryDate) {
        assert.equal(payload.dayMemoryIncludeVoice, true)
      } else {
        assert.equal(Object.hasOwn(payload, 'dayMemoryIncludeVoice'), false)
      }
      const ok = data => ({ ok: true, data })
      if (action === 'getOnThisDay') return ok([])
      if (payload.recapOldestYear) return ok({ oldestYear: 2026 })
      const matchesRange = value => (!payload.year || Number(value.slice(0, 4)) === payload.year) &&
        (!payload.month || Number(value.slice(5, 7)) === payload.month)
      const items = days.filter(item => matchesRange(item.momentDate))
      if (action === 'getMomentsStats') return ok({ year: payload.year, month: payload.month,
        total: items.length, countA: items.filter(item => item.authorRole === 'A').length,
        countB: items.filter(item => item.authorRole === 'B').length, placeCount: 0,
        timelineVersion: version(), sameDayStatus: 'complete', sameDay: payload.month ? pairs.filter(pair => matchesRange(pair.date)) : [],
        ...(recordedDays ? { recordedDays: [otherDate, date, previousDate].filter(matchesRange).map(day => ({
          date: day, count: items.filter(item => item.momentDate === day).length,
        })).filter(day => day.count) } : {}),
      })
      assert.equal(action, payload.keyword ? 'searchMoments' : 'listMoments')
      if (action === 'searchMoments') assert.equal(payload.searchListProjection, true)
      if (payload.dayMemoryDate) {
        assert.ok((recordedDays ? days : pairs).some(item => (item.momentDate ?? item.date) === payload.dayMemoryDate))
        assert.deepEqual([payload.year, payload.month], payload.dayMemoryDate.split('-').slice(0, 2).map(Number))
        dayReads.push(payload)
        if (readDay) return readDay(payload, days, dayReads.length)
        const response = payload.dayMemoryCursor ? {
          items: days.slice(3), hasMore: false,
        } : {
          items: days.slice(0, 3), hasMore: true,
          nextCursor: { id: b.id, createdAt: b.createdAt, momentDate: date },
        }
        return ok({ matchedDate: date, timelineVersion: version(), ...response })
      }
      if (!payload.recapPreview && readTimeline) return readTimeline(payload, items)
      return ok({ items: items.slice(0, payload.limit), hasMore: items.length > payload.limit, total: items.length, timelineVersion: version() })
    },
  })
  return Object.assign(h, { cloudReads, dayReads, date, days })
}

// 第350轮修前定向：编译模板仅有 11-20，单方日期 0 个；进回顾时按日读取 0 次。
cases['第350轮 月回顾直接点发生日，单方、空月、迟到与原文返位'] = async () => {
  const late = Promise.withResolvers()
  const h = recapDayFixture({ recordedDays: true, readDay({ dayMemoryDate }, days, count) {
    if (count === 4) return late.promise
    return { ok: true, data: { matchedDate: dayMemoryDate, timelineVersion: 7,
      items: days.filter(item => item.momentDate === dayMemoryDate), hasMore: false } }
  } })
  h.days.find(item => item.id === 'previous-date').authorRole = 'B'
  const list = await openRecap(h)
  const frame = () => nodes(renderMoments(list.data))
  const controls = handler => frame().filter(node => node.attr?.bindtap === handler)
  const dates = () => controls('onToggleRecapDay').map(node => node.attr['data-date'])
  const dateButton = date => controls('onToggleRecapDay').find(node => node.attr['data-date'] === date)
  const entries = () => controls('onOpenRecapDayEntry')
  try {
    console.log(`第350轮月回顾对照 ${JSON.stringify({ dates: dates(), dayReads: h.dayReads.length })}`)
    assert.deepEqual(dates(), ['2026-11-21', h.date, '2026-11-19'])
    assert.match(text(dateButton(h.date)), /5 条/)
    assert.match(text(dateButton('2026-11-21')), /1 条/)
    assert.equal(h.dayReads.length, 0)
    await tapMomentsControl(list, dateButton('2026-11-21'))
    assert.deepEqual(entries().map(text), ['我合成原文 next-date'])
    await tapMomentsControl(list, dateButton('2026-11-19'))
    assert.deepEqual(entries().map(text), ['TA合成原文 previous-date'])
    async function openOriginalAndBack(index, id, scrollTop) {
      const scrolls = h.restoredScroll.length
      list.onPageScroll({ scrollTop })
      tapMomentsControl(list, entries()[index])
      const navigation = h.navigations.at(-1)
      assert.match(navigation.url, /fromRecapDay=1/)
      const channel = new EventEmitter()
      for (const [name, listener] of Object.entries(navigation.events)) channel.on(name, listener)
      const opening = h.openDetail(navigation.url, channel)
      navigation.success({ eventChannel: channel })
      assert.equal((await opening).data.item.id, id)
      await h.nativeBack()
      await h.foreground
      await tick()
      assert.deepEqual(h.restoredScroll.slice(scrolls), [scrollTop])
    }
    await openOriginalAndBack(0, 'previous-date', 480)
    assert.deepEqual([list.data.recapDayPanel.date, entries().length, h.dayReads.length], ['2026-11-19', 1, 2])
    await tapMomentsControl(list, dateButton(h.date))
    assert.deepEqual(entries().map(node => node.attr['data-id']), ['a1', 'b1', 'a2', 'b2', 'a3'])
    assert.deepEqual(controls('onTapRecapSameDay').map(node => node.attr['data-id']), ['a1', 'b1'])
    await openOriginalAndBack(3, 'b2', 640)
    assert.deepEqual([list.data.recapDayPanel.date, entries().length, h.dayReads.length], [h.date, 5, 3])
    const stale = dateButton('2026-11-21')
    const pending = tapMomentsControl(list, stale)
    await selectMonth(list, 10)
    await tick()
    assert.deepEqual(dates(), [])
    assert.match(text(renderMoments(list.data)), /这个月还很安静/)
    await selectMonth(list, 11)
    await tick()
    await tapMomentsControl(list, dateButton('2026-11-19'))
    late.resolve({ ok: true, data: { matchedDate: '2026-11-21', items: [h.days[0]], hasMore: false } })
    await pending
    await tapMomentsControl(list, stale)
    assert.deepEqual([list.data.recapDayPanel.date, entries()[0].attr['data-id'], h.dayReads.length], ['2026-11-19', 'previous-date', 5])
    console.log('第350轮月回顾回程：单方 480 px、多人同日 640 px，两次返回新增按日读取 0；空月日期 0，迟到没有改写新面板')
  } finally {
    late.resolve({ ok: false, error: '结束合成请求' })
    list.onUnload()
  }
}

cases['T2:B1 同日摘要展开 A3 B2 五条，详情相邻限当天并保留位置'] = async () => {
  const h = recapDayFixture()
  const list = await openRecap(h)
  const frame = () => nodes(renderMoments(list.data))
  const control = (handler, id) => frame().find(node => (node.attr?.bindtap ?? node.attr?.bindconfirm) === handler && (!id || node.attr['data-id'] === id))
  const entries = () => frame().filter(node => node.attr?.bindtap === 'onOpenRecapDayEntry')
  const channel = new EventEmitter()
  try {
    assert.match(text(renderMoments(list.data)), /同一天，我们都写了/)
    assert.doesNotMatch(text(renderMoments(list.data)), /有回忆的日期/)
    assert.equal(control('onToggleRecapDay').attr['data-date'], h.date)
    assert.deepEqual([entries().length, h.dayReads.length], [0, 0])
    await tapMomentsControl(list, control('onToggleRecapDay'))
    assert.deepEqual(h.dayReads.map(({ dayMemoryCursor, expectedTimelineVersion }) => [dayMemoryCursor?.id, expectedTimelineVersion]),
      [[undefined, undefined], ['b1', 7]])
    assert.deepEqual(entries().map(node => node.attr['data-id']), ['a1', 'b1', 'a2', 'b2', 'a3'])
    assert.equal(entries().filter(node => /^我/.test(text(node))).length, 3)
    assert.equal(entries().filter(node => /^TA/.test(text(node))).length, 2)
    assert.match(text(control('onOpenRecapDayEntry', 'b2')), /TA · 语音/)
    assert.doesNotMatch(text(control('onOpenRecapDayEntry', 'a2')), /语音/)
    list.onPageScroll({ scrollTop: 1234 })
    tapMomentsControl(list, control('onOpenRecapDayEntry', 'b2'))
    const navigation = h.navigations.at(-1)
    assert.match(navigation.url, /fromRecapDay=1/)
    for (const [name, listener] of Object.entries(navigation.events)) channel.on(name, listener)
    const opening = h.openDetail(navigation.url, channel)
    navigation.success({ eventChannel: channel })
    const detail = await opening
    assert.deepEqual([detail.data.item.id, detail.data.prevId, detail.data.nextId, detail.data.navTotal], ['b2', 'a2', 'a3', 5])
    const neighbor = handler => nodes(renderDetail(detail.data)).find(node => node.attr?.bindtap === handler)
    await tapMomentsControl(detail, neighbor('onTapNext'))
    assert.deepEqual([detail.data.item.id, detail.data.nextId, detail.data.navIndex], ['a3', '', 5])
    await tapMomentsControl(detail, neighbor('onTapPrev'))
    assert.equal(detail.data.item.id, 'b2')
    assert.deepEqual(h.detailReads, ['b2', 'a3', 'b2'])
    assert.deepEqual(h.neighborReads, [])
    await tick()
    const scrolls = h.restoredScroll.length
    await h.nativeBack()
    await h.foreground
    await tick()
    assert.deepEqual([list.data.recapMonth, list.data.recapDayPanel.date, entries().length], [11, h.date, 5])
    assert.deepEqual(h.restoredScroll.slice(scrolls), [1234])
    assert.equal(h.dayReads.length, 2)
    const direct = control('onTapRecapSameDay', 'a1')
    tapMomentsControl(list, direct)
    const editedNavigation = h.navigations.at(-1)
    assert.match(editedNavigation.url, /fromRecapDay=1/)
    const editedChannel = new EventEmitter()
    for (const [name, listener] of Object.entries(editedNavigation.events)) editedChannel.on(name, listener)
    const editedDetail = h.openDetail(editedNavigation.url, editedChannel)
    editedNavigation.success({ eventChannel: editedChannel })
    await editedDetail
    h.days.find(item => item.id === 'a2').content = '合成编辑后的摘录'
    h.markStale()
    await h.nativeBack()
    await h.foreground
    assert.equal(h.dayReads.length, 4)
    assert.match(text(control('onOpenRecapDayEntry', 'a2')), /合成编辑后的摘录/)
  } finally {
    list.onUnload()
  }
}

cases['T2:B1 同日展开失败可重试并忽略切月后的旧回执'] = async () => {
  const delayed = Promise.withResolvers()
  const h = recapDayFixture({ readDay: async (_, days, count) => {
    if (count === 1) return { ok: false, error: '合成读取失败' }
    if (count === 2) await delayed.promise
    return { ok: true, data: { matchedDate: days[1].momentDate, items: days.slice(1, 6), hasMore: false, timelineVersion: 7 } }
  } })
  const list = await openRecap(h)
  const control = handler => nodes(renderMoments(list.data)).find(node => node.attr?.bindtap === handler)
  try {
    const original = control('onToggleRecapDay')
    await tapMomentsControl(list, original)
    assert.match(text(control('onRetryRecapDay')), /当天原文加载失败/)
    const retry = tapMomentsControl(list, control('onRetryRecapDay'))
    await tick()
    assert.equal(list.data.recapDayPanel.state, 'loading')
    selectMonth(list, 10)
    await tick()
    delayed.resolve()
    await retry
    await tapMomentsControl(list, original)
    assert.deepEqual([list.data.recapMonth, list.data.recapDayPanel, h.dayReads.length], [10, null, 2])
    selectMonth(list, 11)
    await tick()
    await tapMomentsControl(list, control('onToggleRecapDay'))
    assert.equal(list.data.recapDayPanel.entries.length, 5)
  } finally {
    list.onUnload()
  }
}

cases['浏览收尾：照片册当前已加载原图可独立放大，换图和迟到回调隔离'] = async () => {
  const urls = ['https://fixture.invalid/current-1.jpg', 'https://fixture.invalid/current-2.jpg']
  const launches = []
  const h = scenario({ recordsBySpace: { space: [{ ...preview('native-album'), images: urls }] },
    onPreviewImage: options => launches.push(options),
  })
  const list = await openRecap(h)
  const frame = () => nodes(renderMoments(list.data))
  const button = (name, match = () => true) => frame().find(node => node.attr?.bindtap === name && match(node.attr))
  const zoom = () => button('onPreviewAlbumPhoto')
  const image = () => frame().find(node => withClass(node, 'album-viewer__image'))
  const dispatch = (node, binding) => list[node.attr[binding]]({ currentTarget: { dataset: { attempt: node.attr['data-attempt'] } } })
  try {
    await tapMomentsControl(list, recapDiaryPhoto(list, 'native-album'))
    assert.equal(zoom().attr.disabled, true)
    dispatch(zoom(), 'bindtap')
    assert.deepEqual(launches, [])
    const firstImage = image()
    dispatch(firstImage, 'bindload')
    const firstZoom = zoom()
    tapMomentsControl(list, firstZoom)
    tapMomentsControl(list, firstZoom)
    assert.deepEqual(launches.map(({ current, urls }) => [current, [...urls]]), [[urls[0], [urls[0]]]])
    const key = list.data.albumViewer.photo.key
    list.onHide()
    launches[0].success({ errMsg: 'previewImage:ok' })
    await list.onShow()
    assert.equal(list.data.albumViewer.photo.key, key)
    tapMomentsControl(list, zoom())
    await tapMomentsControl(list, button('onStepAlbumPhoto', attr => attr['data-step'] === 1))
    dispatch(firstImage, 'bindload')
    tapMomentsControl(list, firstZoom)
    assert.equal(zoom().attr.disabled, true)
    launches[1].fail({ errMsg: 'previewImage:fail late' })
    assert.deepEqual(h.toasts, [])
    dispatch(image(), 'bindload')
    tapMomentsControl(list, zoom())
    launches[2].complete({ errMsg: 'previewImage:fail' })
    launches[2].fail({ errMsg: 'previewImage:fail' })
    assert.deepEqual(h.toasts, ['未能放大照片，请重试'])
    assert.equal(list.data.albumViewer.photo.original, urls[1])
    tapMomentsControl(list, zoom())
    assert.deepEqual(launches.slice(2).map(({ current, urls }) => [current, [...urls]]), [[urls[1], [urls[1]]], [urls[1], [urls[1]]]])
  } finally {
    list.onUnload()
  }
}

for (const changed of [false, true]) {
  cases[`浏览收尾：同日第二页失败保留四条，${changed ? '变版从首重读' : '同版只重试续页'}`] = async () => {
    const secondPage = Promise.withResolvers()
    const h = recapDayFixture({ readDay(payload, days, count) {
      const date = days[1].momentDate
      const cursor = item => ({ id: item.id, createdAt: item.createdAt, momentDate: date })
      const ok = data => ({ ok: true, data: { matchedDate: date, ...data } })
      if (count === 1) return ok({ items: days.slice(1, 5), hasMore: true, nextCursor: cursor(days[4]), timelineVersion: 7 })
      if (count === 2) return secondPage.promise
      if (!changed) return ok({ items: [days[4], days[5]], hasMore: false, timelineVersion: 7 })
      if (count === 3) return ok({ items: [], hasMore: false, timelineVersion: 8, timelineChanged: true })
      return ok({ items: days.slice(1, 6).map(item => ({ ...item, content: `新版 ${item.id}` })), hasMore: false, timelineVersion: 8 })
    } })
    const list = await openRecap(h)
    const frame = () => [
      ...nodes(renderMoments(list.data)),
      ...(list.data.embeddedMapActivated && list.embeddedMap ? nodes(renderEmbeddedMap({ ...list.embeddedMap.data, ...list.embeddedMap.properties })) : []),
    ]
    const button = name => frame().find(node => node.attr?.bindtap === name)
    const entries = () => frame().filter(node => node.attr?.bindtap === 'onOpenRecapDayEntry')
    const assertStatus = expected => {
      const statuses = frame().filter(node => withClass(node, 'recap-day-status'))
      assert.deepEqual(statuses.map(node => [node.attr.ariaRole, text(node).trim()]), [['status', expected]])
    }
    try {
      assert.equal(frame().some(node => withClass(node, 'recap-day-status')), false)
      const expand = tapMomentsControl(list, button('onToggleRecapDay'))
      await tick()
      assertStatus('已加载 4 条，正在加载更多…')
      secondPage.resolve({ ok: false, error: '合成续页失败' })
      await expand
      assertStatus('已加载 4 条')
      assert.match(text(button('onRetryRecapDay')), /更多原文加载失败/)
      assert.deepEqual(entries().map(node => node.attr['data-id']), ['a1', 'b1', 'a2', 'b2'])
      assert.ok(entries().every(node => !node.attr.disabled))
      tapMomentsControl(list, entries()[2])
      const navigation = h.navigations.at(-1)
      const channel = new EventEmitter()
      for (const [name, listener] of Object.entries(navigation.events)) channel.on(name, listener)
      const opening = h.openDetail(navigation.url, channel)
      navigation.success({ eventChannel: channel })
      const detail = await opening
      assert.deepEqual([detail.data.item.id, detail.data.navTotal], ['a2', 4])
      await h.nativeBack()
      await h.foreground
      assertStatus('已加载 4 条')
      assert.equal(h.dayReads.length, 2)
      const retry = button('onRetryRecapDay')
      await tapMomentsControl(list, retry)
      await tapMomentsControl(list, retry)
      assert.deepEqual(entries().map(node => node.attr['data-id']), ['a1', 'b1', 'a2', 'b2', 'a3'])
      assert.deepEqual(h.dayReads.map(request => [request.dayMemoryCursor?.id, request.expectedTimelineVersion]),
        [[undefined, undefined], ['b2', 7], ['b2', 7], ...(changed ? [[undefined, undefined]] : [])])
      assert.equal(button('onRetryRecapDay'), undefined)
      assertStatus('共 5 条，已全部加载')
      if (changed) assert.ok(entries().every(node => /新版/.test(text(node))))
      const reads = h.dayReads.length
      channel.emit('momentDeleted', 'a2')
      assert.deepEqual(entries().map(node => node.attr['data-id']), ['a1', 'b1', 'b2', 'a3'])
      assertStatus('共 4 条，已全部加载')
      assert.equal(h.dayReads.length, reads)
    } finally {
      list.onUnload()
    }
  }
}

cases['浏览收尾：同日续页回执在同月切日后失效'] = async () => {
  const pending = Promise.withResolvers()
  const h = recapDayFixture({ secondDay: true, async readDay({ dayMemoryDate: date, dayMemoryCursor }, days) {
    const items = days.filter(item => item.momentDate === date)
    const ok = data => ({ ok: true, data: { matchedDate: date, timelineVersion: 7, ...data } })
    if (items.length === 2) return ok({ items, hasMore: false })
    if (dayMemoryCursor) {
      await pending.promise
      return ok({ items: items.slice(4), hasMore: false })
    }
    const last = items[3]
    return ok({ items: items.slice(0, 4), hasMore: true, nextCursor: { id: last.id, createdAt: last.createdAt, momentDate: date } })
  } })
  const list = await openRecap(h)
  const frame = () => nodes(renderMoments(list.data))
  const toggle = date => frame().find(node => node.attr?.bindtap === 'onToggleRecapDay' && node.attr['data-date'] === date)
  const ids = () => frame().filter(node => node.attr?.bindtap === 'onOpenRecapDayEntry').map(node => node.attr['data-id'])
  try {
    const first = tapMomentsControl(list, toggle(h.date))
    await tick()
    assert.deepEqual(ids(), ['a1', 'b1', 'a2', 'b2'])
    assert.equal(h.dayReads.at(-1).dayMemoryCursor.id, 'b2')
    await tapMomentsControl(list, toggle('2026-11-21'))
    assert.deepEqual(ids(), ['other-b', 'next-date'])
    pending.resolve()
    await first
    assert.deepEqual(ids(), ['other-b', 'next-date'])
    assert.equal(list.data.recapDayPanel.date, '2026-11-21')
  } finally {
    list.onUnload()
  }
}

cases['第348轮：跨月媒体读取失败后重试、连续看原文并返回正在浏览的相册'] = async () => {
  const voice = (id, month, day) => ({ ...preview(id), momentDate: `2026-${month}-${day}`, images: [],
    voices: [{ fileID: `cloud://fixture/${id}.mp3`, duration: 5 }] })
  const november = voice('november-voice', '11', '20')
  const october = [voice('october-voice-first', '10', '20'), voice('october-voice-next', '10', '19')]
  const records = [november, ...october]
  const reads = []
  let failOctober = true
  const h = scenario({ recordsBySpace: { space: records }, followBackLifecycle: true,
    async readMonthPage({ month, mediaFilter, recapPreview, limit, skip = 0 }) {
      if (!recapPreview) reads.push([month, mediaFilter])
      if (month === 10 && mediaFilter === 'voice' && failOctober) throw new Error('合成跨月断线')
      const items = month === 11 ? [november] : month === 10 ? october : []
      return { items: items.slice(skip, skip + limit), total: items.length, hasMore: false, timelineVersion: 1 }
    },
    async readNeighbors(id) {
      const index = october.findIndex(item => item.id === id)
      return { index: index + 1, total: october.length, nextId: october[index + 1]?.id,
        prevId: october[index - 1]?.id, timelineVersion: 1 }
    },
  })
  const list = await openRecap(h)
  const control = (handler, attr = {}) => nodes(renderMoments(list.data)).find(node => node.attr?.bindtap === handler &&
    Object.entries(attr).every(([key, value]) => node.attr[key] === value))
  try {
    list.onPageScroll({ scrollTop: 620 })
    await tapMomentsControl(list, control('onOpenRecapVoices'))
    const novemberReturn = control('onReturnToRecapAlbum')
    await tapMomentsControl(list, control('onStepTimelineMonth', { 'data-month-offset': -1 }))
    assert.match(text(control('onRetry')), /重试/)
    const failedMonthReturn = control('onReturnToRecapAlbum')?.attr['data-month-key']
    await tapMomentsControl(list, novemberReturn)
    assert.deepEqual([list.data.viewMode, list.data.dateMonth, list.data.mediaFilter], ['timeline', 10, 'voice'])
    failOctober = false
    await tapMomentsControl(list, control('onRetry'))
    list.onPageScroll({ scrollTop: 348 })
    tapMomentsControl(list, control('onTapScene', { 'data-id': october[0].id }))
    const navigation = h.navigations.at(-1)
    const channel = new EventEmitter()
    for (const [event, handler] of Object.entries(navigation.events)) channel.on(event, handler)
    navigation.success({ eventChannel: channel })
    const detail = await h.openDetail(navigation.url, channel)
    const detailControl = handler => nodes(renderDetail(detail.data)).find(node => node.attr?.bindtap === handler)
    assert.equal(detail.data.item?.id, october[0].id)
    assert.equal(detailControl('onTapNext')?.attr['data-neighbor-id'], october[1].id,
      JSON.stringify({ url: navigation.url, failedMonthReturn, scope: detail.data.recapMediaScope, reads: h.neighborReads,
        index: detail.data.navIndex, total: detail.data.navTotal, next: detail.data.nextId, status: detail.data.neighborContextStatus,
        outside: detail.data.outsideTag, rendered: nodes(renderDetail(detail.data)).map(node => node.attr?.bindtap).filter(Boolean) }))
    await tapMomentsControl(detail, detailControl('onTapNext'))
    assert.equal(detail.data.item?.id, october[1].id)
    const detailFrame = nodes(renderDetail(detail.data))
    const returnControls = detailFrame.filter(node => node.attr?.bindtap === 'onReturnToRecapMediaList')
    assert.equal(returnControls.length, 1)
    const [detailReturn] = returnControls
    assert.ok(detailFrame.indexOf(detailReturn) > detailFrame.findIndex(node => node.attr?.id === 'detail-comment-compose'))
    console.log(`第443轮 正文末尾整月列表入口 ${Number(Boolean(detailReturn))} 个`)
    if (detailReturn) await tapMomentsControl(detail, detailReturn)
    else await h.nativeBack()
    await h.foreground
    await tick()
    assert.deepEqual([list.data.dateMonth, list.data.mediaFilter, h.restoredScroll.at(-1)], [10, 'voice', 348])
    assert.deepEqual(reads, [[11, 'voice'], [10, 'voice'], [10, 'voice']])
    assert.deepEqual(h.neighborReads, october.map(({ id }) => [id, { year: 2026, month: 10, mediaFilter: 'voice' }]))
    assert.deepEqual({ failedMonthReturn, detailReturn: Boolean(detailReturn), recoveredMonthReturn: control('onReturnToRecapAlbum')?.attr['data-month-key'] },
      { failedMonthReturn: '2026-10', detailReturn: true, recoveredMonthReturn: '2026-10' })
    openTimelineFilters(list)
    assert.ok(control('onPickTimelineMedia', { 'data-media': 'live' }))
    tapMomentsControl(list, control('onReturnToRecapAlbum'))
    await tick()
    assert.deepEqual([list.data.viewMode, list.data.recapMonth, h.restoredScroll.at(-1)], ['recap', 10, 0])
    openRecapDetails(list)
    await tapMomentsControl(list, control('onOpenRecapVoices'))
    assert.ok(control('onTapScene', { 'data-id': october[0].id }))
  } finally {
    list.onUnload()
  }
}

cases['第394轮：月回顾从双方条数直达作者原文，读取失败可原位重试并返回'] = async () => {
  const records = [preview('my-story'), { ...preview('partner-story'), authorRole: 'B' },
    { ...preview('same-partner-october'), authorRole: 'B', momentDate: '2026-10-20' }]
    .map(record => ({ ...record, images: [] }))
  const make = (failPartner, myRole = 'A') => {
    const reads = []
    const h = scenario({ recordsBySpace: { space: records }, followBackLifecycle: true,
      recapStatsResponse: () => ({ countA: 1, countB: 1 }),
      async readMonthPage({ year, month, authorFilter, recapPreview, limit }) {
        if (!recapPreview) reads.push([year, month, authorFilter ?? ''])
        if (!recapPreview && authorFilter === 'partner' && failPartner) {
          failPartner = false
          throw new Error('synthetic offline')
        }
        const wantedRole = authorFilter === 'me' ? myRole : myRole === 'A' ? 'B' : 'A'
        const hits = records.filter(record => record.momentDate.startsWith(`${year}-${String(month).padStart(2, '0')}`) &&
          (!authorFilter || record.authorRole === wantedRole))
        return { items: hits.slice(0, limit), total: hits.length, hasMore: false }
      },
    })
    h.switchSpace('space', myRole)
    return { h, reads }
  }
  const find = (list, handler, key, value) => nodes(renderMoments(list.data)).find(node =>
    node.attr?.bindtap === handler && (!key || node.attr[key] === value))
  const baseline = make(false)
  const before = await openRecap(baseline.h)
  before.setData({ capsuleOnly: true, mood: 'rainy' })
  tapMomentsControl(before, find(before, 'onOpenRecap'))
  await tick()
  assert.equal(before.data.capsuleOnly, false)
  assert.equal(before.data.mood, '')
  assert.equal(before.feedFilters().capsuleOnly, undefined)
  assert.equal(before.feedFilters().mood, undefined)
  tapMomentsControl(before, find(before, 'onPickTimelineAuthor', 'data-author', 'partner'))
  await tick()
  assert.deepEqual(baseline.reads, [[2026, 11, ''], [2026, 11, 'partner']])
  before.onUnload()

  const { h, reads } = make(true, 'B')
  const list = await openRecap(h)
  const control = (handler, key, value) => find(list, handler, key, value)
  try {
    list.onPageScroll({ scrollTop: 486 })
    const shortcut = control('onOpenRecapAuthor', 'data-author', 'partner')
    console.log(`第394轮 ${shortcut ? 1 : 2} 次点按打开同月 TA，旧路径读取 ${baseline.reads.length} 次`)
    assert.ok(shortcut, '同月 TA 应可从图例直达')
    assert.match(shortcut.attr.ariaLabel, /TA.*1/)
    list.setData({ capsuleOnly: true, mood: 'sunset' })
    tapMomentsControl(list, shortcut)
    tapMomentsControl(list, shortcut)
    await tick()
    assert.equal(list.data.capsuleOnly, false)
    assert.equal(list.data.mood, '')
    assert.equal(list.feedFilters().capsuleOnly, undefined)
    assert.equal(list.feedFilters().mood, undefined)
    assert.deepEqual(reads, [[2026, 11, 'partner']])
    assert.match(text(control('onRetry')), /重试/)
    tapMomentsControl(list, control('onRetry'))
    await tick()
    assert.deepEqual([list.data.dateMonth, list.data.authorFilter], [11, 'partner'])
    assert.deepEqual(Array.from(list.rawMoments, ({ id }) => id), ['my-story'])
    tapMomentsControl(list, control('onTapScene', 'data-id', 'my-story'))
    const navigation = h.navigations.at(-1)
    const channel = new EventEmitter()
    for (const [event, handler] of Object.entries(navigation.events)) channel.on(event, handler)
    navigation.success({ eventChannel: channel })
    const detail = await h.openDetail(navigation.url, channel)
    assert.equal(detail.data.item?.id, 'my-story')
    assert.deepEqual(h.neighborReads.map(([, filter]) => filter), [{ year: 2026, month: 11, authorFilter: 'partner' }])
    await h.nativeBack()
    await h.foreground
    await tick()
    assert.equal(list.data.authorFilter, 'partner')
    assert.deepEqual(reads, [[2026, 11, 'partner'], [2026, 11, 'partner']])
    tapMomentsControl(list, control('onReturnToRecapAlbum'))
    await tick()
    assert.deepEqual([list.data.viewMode, list.data.recapMonth, h.restoredScroll.at(-1)], ['recap', 11, 486])
    tapMomentsControl(list, control('onOpenRecapAuthor', 'data-author', 'me'))
    await tick()
    assert.deepEqual(Array.from(list.rawMoments, ({ id }) => id), ['partner-story'])
    assert.deepEqual(reads.at(-1), [2026, 11, 'me'])
  } finally {
    list.onUnload()
  }
}

cases['第442轮：本月足迹空完成回执可原位重试'] = async () => {
  const h = scenario({ recordsBySpace: { space: [preview('has-a-place')] }, recapStatsResponse: () => ({ placeCount: 1, mappedPlaceCount: 1 }) })
  const list = await openRecap(h)
  const control = () => nodes(renderMoments(list.data)).find(node => node.attr?.bindtap === 'onOpenRecapMap')
  const tap = () => tapMomentsControl(list, control())
  try {
    tap()
    const first = h.navigations[0]
    first.complete?.({})
    tap()
    console.log(`第442轮 本月足迹空回执后提示 ${h.toasts.length} 次，重试导航 ${h.navigations.length - 1} 次`)
    assert.deepEqual(h.toasts, ['未能打开当月足迹，请重试'])
    assert.deepEqual(h.destinations, Array(2).fill('/subpages/map/map?month=2026-11'))
    first.fail({ errMsg: 'navigateTo:fail late' })
    tap()
    assert.equal(h.navigations.length, 2)
    h.navigations[1].success?.({})
    h.navigations[1].complete?.({})
    assert.equal(h.toasts.length, 1)
    list.onHide()
    await list.onShow()
    assert.deepEqual([list.data.viewMode, list.data.recapMonth], ['recap', 11])
    tap()
    assert.equal(h.navigations.length, 3)
  } finally {
    list.onUnload()
  }
}

cases['第394轮：本月足迹只收到失败 complete 后仍可重试'] = async () => {
  const h = scenario({ recordsBySpace: { space: [preview('has-a-place')] }, recapStatsResponse: () => ({ placeCount: 1, mappedPlaceCount: 1 }) })
  const list = await openRecap(h)
  const control = () => nodes(renderMoments(list.data)).find(node => node.attr?.bindtap === 'onOpenRecapMap')
  try {
    const failure = { errMsg: 'navigateTo:fail synthetic offline' }
    tapMomentsControl(list, control())
    const first = h.navigations[0]
    first.complete?.(failure)
    tapMomentsControl(list, control())
    console.log(`第394轮 足迹失败后的重试导航 ${h.navigations.length - 1} 次，提示 ${h.toasts.length} 次`)
    assert.deepEqual(h.destinations, Array(2).fill('/subpages/map/map?month=2026-11'))
    assert.deepEqual(h.toasts, ['未能打开当月足迹，请重试'])
    first.fail(failure)
    tapMomentsControl(list, control())
    assert.equal(h.navigations.length, 2, '过期失败不能解除当前导航锁')
    list.onHide()
    h.navigations[1].complete({ errMsg: 'navigateTo:ok' })
    await list.onShow()
    assert.deepEqual([list.data.viewMode, list.data.recapMonth], ['recap', 11])
    tapMomentsControl(list, control())
    assert.equal(h.navigations.length, 3)
  } finally {
    list.onUnload()
  }
}

cases['第397轮：展开历史日后直接补记，失败重试并返回该日原文'] = async () => {
  const date = '2026-11-19'
  const ordinaryDraft = { content: '仍在写的普通草稿', requestId: 'ordinary-draft', momentDate: '2026-11-20', images: [] }
  const h = recapDayFixture({ recordedDays: true, drafts: { '': ordinaryDraft }, readDay({ dayMemoryDate }, days) {
    const added = h.posts.map(post => ({ ...post, id: 'added-memory', authorRole: 'A', images: [] }))
    return { ok: true, data: { matchedDate: dayMemoryDate, timelineVersion: 7,
      items: [...added, ...days].filter(item => item.momentDate === dayMemoryDate), hasMore: false } }
  } })
  const list = await openRecap(h)
  const find = (handler, value) => nodes(renderMoments(list.data)).find(node =>
    node.attr?.bindtap === handler && (!value || node.attr['data-date'] === value))
  try {
    await tapMomentsControl(list, find('onToggleRecapDay', date))
    const action = find('onComposeRecapDay', date)
    if (!action) {
      tapMomentsControl(list, find('onTapRecapCompose'))
      const baseline = await h.openCompose(h.destinations.at(-1))
      assert.notEqual(baseline.data.momentDate, date)
      assert.ok(datePickers(renderCompose(baseline.data)).length)
    }
    console.log(`第397轮 从已选日预填发生日需 ${action ? 1 : 3} 次操作`)
    assert.ok(action)
    assert.equal(find('onComposeRecapDay', '2026-11-21'), undefined)
    list.onPageScroll({ scrollTop: 540 })
    tapMomentsControl(list, action)
    const failure = { errMsg: 'navigateTo:fail synthetic offline' }
    h.navigations[0].fail(failure)
    assert.match(h.toasts.at(-1), /未能打开/)
    tapMomentsControl(list, action)
    tapMomentsControl(list, action)
    assert.equal(h.navigations.length, 2)
    const form = await h.openCompose(h.destinations.at(-1))
    assert.equal(form.data.momentDate, date, JSON.stringify({ error: form.data.editError, url: h.destinations.at(-1), visible: list.pageVisible }))
    assert.equal(form.data.content, '')
    form.onContentInput({ detail: { value: '给这天再留一条回忆' } })
    await tapMomentsControl(form, nodes(renderCompose(form.data)).find(node => node.attr?.bindtap === 'onSubmit'))
    const returnButton = nodes(renderCompose(form.data)).find(node => node.attr?.bindtap === 'onReturnAfterSave')
    assert.equal(text(returnButton).trim(), '返回月回顾')
    await tapMomentsControl(form, returnButton)
    await tick()
    await h.foreground
    await tick()
    assert.equal(h.posts.length, 1)
    assert.equal(h.posts[0].momentDate, date)
    assert.equal(h.posts[0].content, '给这天再留一条回忆')
    assert.ok(h.draftClears.length > 0 && h.draftClears.every(([, , , draftId]) => draftId === 'new-request'), '仅清除独立草稿槽位')
    assert.equal(ordinaryDraft.content, '仍在写的普通草稿')
    assert.deepEqual([list.data.recapMonth, list.data.recapDayPanel?.date, h.restoredScroll.at(-1)], [11, date, 540])
    assert.deepEqual(Array.from(list.data.recapDayPanel.entries, entry => entry.id), ['added-memory', 'previous-date'])
  } finally {
    list.onUnload()
  }
}

cases['第397轮：原补记本月只回失败完成时可以重试'] = async () => {
  const h = recapDayFixture({ recordedDays: true })
  const list = await openRecap(h)
  const button = () => recapActions(list)[0]
  try {
    tapMomentsControl(list, button())
    const old = h.navigations[0]
    const failure = { errMsg: 'navigateTo:fail synthetic offline' }
    old.complete?.(failure)
    tapMomentsControl(list, button())
    console.log(`第397轮 普通补记失败后重新导航 ${h.navigations.length - 1} 次，提示 ${h.toasts.length} 次`)
    assert.equal(h.navigations.length, 2)
    assert.equal(h.toasts.length, 1)
    old.fail(failure)
    tapMomentsControl(list, button())
    assert.equal(h.navigations.length, 2)
  } finally {
    list.onUnload()
  }
}

cases['第443轮：补记本月只回空完成时提示并可重试'] = async () => {
  const h = recapDayFixture({ recordedDays: true })
  const list = await openRecap(h)
  const tap = () => tapMomentsControl(list, recapActions(list)[0])
  try {
    tap()
    const old = h.navigations[0]
    old.complete?.({})
    tap()
    console.log(`第443轮 补记空完成后提示 ${h.toasts.length} 次，重试导航 ${h.navigations.length - 1} 次`)
    assert.deepEqual(h.toasts, ['未能打开发回忆页面，请重试'])
    assert.equal(h.navigations.length, 2)
    old.fail({ errMsg: 'navigateTo:fail synthetic offline' })
    tap()
    assert.equal(h.navigations.length, 2)
    h.navigations[1].success?.({ eventChannel: new EventEmitter() })
    h.navigations[1].complete?.({})
    tap()
    assert.equal(h.navigations.length, 2, '明确成功后的空完成应保留导航锁')
    assert.equal(h.toasts.length, 1)
  } finally {
    list.onUnload()
  }
}

const recapDayControl = (list, handler, date) => nodes(renderMoments(list.data)).find(node =>
  node.attr?.bindtap === handler && (!date || node.attr['data-date'] === date))
const recapDayResponse = ({ dayMemoryDate }, days) => ({ ok: true, data: {
  matchedDate: dayMemoryDate, timelineVersion: 7, items: days.filter(item => item.momentDate === dayMemoryDate), hasMore: false,
} })

for (const [route, pending, retryTimeline, changed] of [
  ['续页在途', true, true, false],
  ['续页失败', false, true, false],
  ['时间线读取失败即返回', false, false, false],
  ['时间线确认新版', true, true, true],
]) {
  cases[`第446轮：${route}后返回原日期面板`] = async () => {
    const late = Promise.withResolvers()
    const replacement = Promise.withResolvers()
    const timelineReads = []
    const failure = { ok: false, error: '合成读取失败' }
    let version = 7
    const h = recapDayFixture({ recordedDays: true, version: () => version, readDay(payload, days, count) {
      const items = days.filter(item => item.momentDate === payload.dayMemoryDate)
      const ok = (items, extra) => ({ ok: true, data: { matchedDate: payload.dayMemoryDate,
        timelineVersion: version, items, hasMore: false, ...extra } })
      if (count === 1) return ok(items.slice(0, 2), { hasMore: true,
        nextCursor: { id: items[1].id, createdAt: items[1].createdAt, momentDate: payload.dayMemoryDate } })
      if (count === 2) return pending ? late.promise : failure
      if (changed) return replacement.promise.then(() => ok(items.slice(1).map(item => ({ ...item, content: `新版 ${item.id}` }))))
      return ok(items.slice(2))
    }, readTimeline(payload, records) {
      if (!payload.momentDate) return { ok: true, data: { items: records, total: records.length, hasMore: false, timelineVersion: version } }
      timelineReads.push(payload.momentDate)
      if (timelineReads.length === 1) return failure
      if (changed) version = 8
      const items = records.filter(item => item.momentDate === payload.momentDate)
      return { ok: true, data: { items, total: items.length, hasMore: false, timelineVersion: version } }
    } })
    const list = await openRecap(h)
    const control = handler => recapDayControl(list, handler, h.date) ?? recapDayControl(list, handler)
    const entries = () => nodes(renderMoments(list.data)).filter(node => node.attr?.bindtap === 'onOpenRecapDayEntry')
      .map(node => [node.attr['data-id'], text(node)])
    try {
      const reading = tapMomentsControl(list, control('onToggleRecapDay'))
      if (pending) await tick()
      else await reading
      assert.equal(h.dayReads.length, 2)
      const first = entries()
      assert.deepEqual(first.map(([id]) => id), ['a1', 'b1'])
      const shortcut = control('onOpenRecapDayTimeline')
      console.log(`第446轮 续页${pending ? '在途' : '失败'}，已显示 ${first.length} 条，直达入口 ${Number(Boolean(shortcut))}`)
      assert.ok(shortcut, '已有原文时可以直达当天时间线')
      list.onPageScroll({ scrollTop: 540 })
      tapMomentsControl(list, shortcut)
      tapMomentsControl(list, shortcut)
      await tick()
      assert.deepEqual(timelineReads, [h.date])
      assert.match(text(control('onRetry')), /重试/)
      if (retryTimeline) {
        tapMomentsControl(list, control('onRetry'))
        await tick()
        assert.deepEqual(timelineReads, [h.date, h.date])
        assert.deepEqual(Array.from(list.rawMoments, item => item.id), ['a1', 'b1', 'a2', 'b2', 'a3'])
      }
      const scrollCount = h.restoredScroll.length
      await tapMomentsControl(list, control('onReturnToRecapAlbum'))
      if (changed) {
        await new Promise(resolve => setTimeout(resolve, 20))
        assert.equal(h.dayReads.length, 3)
        assert.equal(h.restoredScroll.slice(scrollCount).includes(540), false, '新版内容未返回时不提前定位')
        replacement.resolve()
      }
      await new Promise(resolve => setTimeout(resolve, 20))
      assert.deepEqual([list.data.viewMode, list.data.recapDayPanel?.date, h.restoredScroll.at(-1)], ['recap', h.date, 540])
      const restored = entries()
      tapMomentsControl(list, shortcut)
      assert.equal(list.data.viewMode, 'recap', '旧入口事件不能离开恢复后的面板')
      if (pending) {
        late.resolve({ ok: true, data: { matchedDate: h.date, timelineVersion: 7, hasMore: false,
          items: [{ ...h.days.find(item => item.id === 'a2'), content: '旧续页回执' }] } })
        await reading
        assert.deepEqual(entries(), restored, '已离开的请求不能写回恢复后的面板')
      }
      if (changed) {
        assert.deepEqual(restored.map(([id]) => id), ['b1', 'a2', 'b2', 'a3'])
        assert.ok(restored.every(([, content]) => content.includes('新版')))
        assert.equal(h.dayReads.length, 3)
        assert.equal(h.dayReads[2].dayMemoryCursor, undefined)
        assert.equal(h.dayReads[2].expectedTimelineVersion, undefined)
        assert.equal(control('onRetryRecapDay'), undefined)
        console.log('第446轮 确认新版后无旧游标读取，返原日 540 px，4 条新版原文')
        return
      }
      assert.deepEqual(restored, first)
      assert.equal(h.dayReads.length, 2, '返回不重读首批，也不擅自续读')
      assert.match(text(control('onRetryRecapDay')), pending ? /继续加载/ : /重试/)
      await tapMomentsControl(list, control('onRetryRecapDay'))
      assert.equal(h.dayReads.length, 3)
      assert.deepEqual(h.dayReads[2].dayMemoryCursor, h.dayReads[1].dayMemoryCursor)
      assert.equal(h.dayReads[2].expectedTimelineVersion, 7)
      assert.deepEqual(entries().map(([id]) => id), ['a1', 'b1', 'a2', 'b2', 'a3'])
      console.log(`第446轮 返回原日 540 px，保留 ${first.length} 条，以原游标及版本续至 ${entries().length} 条`)
    } finally {
      late.resolve(failure)
      replacement.resolve()
      list.onUnload()
    }
  }
}

cases['第400轮：月回顾直达当天时间线，失败重试并返回原日'] = async () => {
  const reads = []
  let failDay = false
  const h = recapDayFixture({ recordedDays: true, readDay: recapDayResponse, readTimeline(payload, records) {
    const date = payload.momentDate ?? ''
    reads.push(date)
    if (date && failDay) {
      failDay = false
      return { ok: false, error: '合成读取失败' }
    }
    const items = records.filter(item => !date || item.momentDate === date)
    return { ok: true, data: { items, total: items.length, hasMore: false, timelineVersion: 7 } }
  } })
  const list = await openRecap(h)
  const control = (handler, date) => recapDayControl(list, handler, date)
  try {
    await tapMomentsControl(list, control('onToggleRecapDay', h.date))
    const shortcut = control('onOpenRecapDayTimeline', h.date)
    reads.length = 0
    if (!shortcut) {
      switchTo(list, 'timeline')
      await tick()
      const picker = datePickers(renderMoments(list.data)).find(node => node.attr.bindchange === 'onPickTimelineDay')
      assert.ok(picker)
      await list[picker.attr.bindchange]({ currentTarget: { dataset: { pickerRevision: picker.attr['data-picker-revision'] } }, detail: { value: h.date } })
      console.log(`第400轮 修前：当天快捷入口 0，切换时间线后手选日期，请求 ${JSON.stringify(reads)}`)
      assert.equal(list.data.dateDay, h.date)
      assert.deepEqual(reads, [h.date])
    }
    assert.ok(shortcut, '展开当天后应能直接进入该日时间线')
    list.onPageScroll({ scrollTop: 540 })
    failDay = true
    tapMomentsControl(list, shortcut)
    tapMomentsControl(list, shortcut)
    await tick()
    assert.deepEqual(reads, [h.date])
    assert.match(text(control('onRetry')), /重试/)
    tapMomentsControl(list, control('onRetry'))
    await tick()
    assert.deepEqual(reads, [h.date, h.date])
    assert.deepEqual(Array.from(list.rawMoments, ({ id }) => id), ['a1', 'b1', 'a2', 'b2', 'a3'])
    tapMomentsControl(list, control('onReturnToRecapAlbum'))
    await new Promise(resolve => setTimeout(resolve, 20))
    assert.deepEqual([list.data.viewMode, list.data.recapDayPanel?.date, h.restoredScroll.at(-1)], ['recap', h.date, 540])
    assert.equal(h.dayReads.length, 1)
    console.log(`第400轮 修后：快捷入口 1，首次及重试请求 ${JSON.stringify(reads)}，返原日 540 px`)
  } finally {
    list.onUnload()
  }
}

cases['第400轮：日期 A→B→A 后旧展开事件不收起当前日期'] = async () => {
  const h = recapDayFixture({ recordedDays: true, readDay: recapDayResponse })
  const list = await openRecap(h)
  const toggle = date => recapDayControl(list, 'onToggleRecapDay', date)
  try {
    const oldA = toggle(h.date)
    await tapMomentsControl(list, oldA)
    await tapMomentsControl(list, toggle('2026-11-21'))
    await tapMomentsControl(list, toggle(h.date))
    await tapMomentsControl(list, oldA)
    const visible = list.data.recapDayPanel?.date === h.date
    console.log(`第400轮 旧 A 事件后原日仍展开 ${Number(visible)}，读取 ${h.dayReads.length} 次`)
    assert.ok(visible)
    assert.equal(h.dayReads.length, 3)
    await tapMomentsControl(list, toggle(h.date))
    assert.equal(list.data.recapDayPanel, null)
  } finally {
    list.onUnload()
  }
}

for (const changed of [false, true]) {
  const route = changed ? '搜索原文后遇到版本更新' : '打开原文后版本不变'
  cases[`第400轮：当天时间线${route}，返回原日及原滚动位置`] = async () => {
    const reads = []
    const keyword = changed ? 'b2' : ''
    let timelineVersion = 7
    const h = recapDayFixture({ recordedDays: true, version: () => timelineVersion,
      readDay(payload, days) {
        return { ok: true, data: { ...recapDayResponse(payload, days).data, timelineVersion } }
      },
      readTimeline(payload, records) {
        const { year, month, momentDate, keyword: query } = payload
        if (momentDate || query) reads.push({ year, month, momentDate, keyword: query || '' })
        const items = records.filter(item => (!momentDate || item.momentDate === momentDate) &&
          (!query || item.content.includes(query)))
        return { ok: true, data: { items, total: items.length, hasMore: false, timelineVersion } }
      },
    })
    if (keyword) h.days.find(item => item.id === 'previous-date').content = `另一天的 ${keyword}`
    const list = await openRecap(h)
    const frame = () => [
      ...nodes(renderMoments(list.data)),
      ...(list.data.embeddedMapActivated && list.embeddedMap ? nodes(renderEmbeddedMap({ ...list.embeddedMap.data, ...list.embeddedMap.properties })) : []),
    ]
    const control = (handler, id) => frame().find(node => (node.attr?.bindtap ?? node.attr?.bindconfirm) === handler && (!id || node.attr['data-id'] === id))
    const cards = () => frame().filter(node => node.attr?.bindtap === 'onTapScene').map(node => node.attr['data-id'])
    const day = () => frame().filter(node => node.attr?.bindtap === 'onOpenRecapDayEntry')
    const scope = { year: 2026, month: 11, momentDate: h.date }
    const originalIds = ['a1', 'b1', 'a2', 'b2', 'a3']
    try {
      await tapMomentsControl(list, recapDayControl(list, 'onToggleRecapDay', h.date))
      assert.deepEqual(day().map(node => node.attr['data-id']), originalIds)
      list.onPageScroll({ scrollTop: 540 })
      tapMomentsControl(list, recapDayControl(list, 'onOpenRecapDayTimeline', h.date))
      await tick()
      assert.deepEqual(cards(), originalIds)

      if (keyword) {
        const input = frame().find(node => node.attr?.bindinput === 'onSearchInput')
        assert.ok(input)
        list[input.attr.bindinput]({ detail: { value: keyword } })
        tapMomentsControl(list, control('onSearchConfirm'))
        await tick()
        assert.deepEqual(cards(), ['b2'])
      }

      list.onPageScroll({ scrollTop: 320 })
      tapMomentsControl(list, control('onTapScene', 'b2'))
      const navigation = h.navigations.at(-1)
      const channel = new EventEmitter()
      for (const [event, handler] of Object.entries(navigation.events)) channel.on(event, handler)
      navigation.success({ eventChannel: channel })
      const detail = await h.openDetail(navigation.url, channel)
      assert.equal(detail.data.item?.id, 'b2')
      assert.deepEqual(h.detailReads, ['b2'])
      assert.deepEqual(h.neighborReads, [['b2', { ...scope, ...(keyword ? { keyword } : {}) }]])

      if (changed) {
        timelineVersion++
        h.days.find(item => item.id === 'b2').content = `合成原文 ${keyword}（更新）`
        h.days.splice(h.days.findIndex(item => item.id === 'a3'), 1)
        h.advance(16_000)
      }
      await h.nativeBack()
      await h.foreground
      await tick()
      assert.equal(list.data.viewMode, 'timeline')
      assert.equal(list.data.dateDay, h.date)
      assert.deepEqual(cards(), changed ? ['b2'] : originalIds)
      assert.equal(h.restoredScroll.at(-1), 320)
      if (changed) assert.match(text(control('onTapScene', 'b2')), /更新/)
      assert.deepEqual(reads, [
        { ...scope, keyword: '' },
        ...(changed ? [{ ...scope, keyword }, { ...scope, keyword }] : []),
      ])

      tapMomentsControl(list, control('onReturnToRecapAlbum'))
      await tick()
      await tick()
      assert.equal(list.data.viewMode, 'recap')
      assert.deepEqual(day().map(node => node.attr['data-id']), changed ? originalIds.slice(0, -1) : originalIds)
      assert.match(text(control('onOpenRecapDayEntry', 'b2')), changed ? /更新/ : /合成原文 b2/)
      assert.equal(h.restoredScroll.at(-1), 540)
      assert.deepEqual(h.dayReads.map(payload => payload.dayMemoryDate), changed ? [h.date, h.date] : [h.date])
      console.log(`第400轮 ${route}：日期 ${h.date}，原文返时间线 320 px，返回相册 540 px，按日原文读取 ${h.dayReads.length} 次`)
    } finally {
      list.onUnload()
    }
  }
}

for (const searching of [false, true]) {
  const route = searching ? '带搜索跨年翻日、失败重试' : '无搜索翻到前一天'
  cases[`第402轮：月回顾当天时间线${route}，打开原文并返回原日`] = async () => {
    const origin = searching ? '2026-12-31' : '2026-11-20'
    const target = searching ? '2027-01-01' : '2026-11-19'
    const offset = searching ? 1 : -1
    const targetId = searching ? 'next-date' : 'previous-date'
    const keyword = searching ? '合成原文' : ''
    const scope = (momentDate, query = '') => {
      const [year, month] = momentDate.split('-').map(Number)
      return { year, month, momentDate, ...(query ? { keyword: query } : {}) }
    }
    let fail = searching
    const h = recapDayFixture({ date: origin, now: searching ? '2027-01-02T12:00:00Z' : '2026-11-22T12:00:00Z',
      recordedDays: true, readDay: recapDayResponse,
      readTimeline({ momentDate, keyword: query }, records) {
        if (momentDate === target && fail) {
          fail = false
          return { ok: false, error: '合成读取失败' }
        }
        const items = records.filter(item => (!momentDate || item.momentDate === momentDate) &&
          (!query || item.content.includes(query)))
        return { ok: true, data: { items, total: items.length, hasMore: false, timelineVersion: 7 } }
      },
    })
    const list = await openRecap(h)
    const frame = () => [
      ...nodes(renderMoments(list.data)),
      ...(list.data.embeddedMapActivated && list.embeddedMap ? nodes(renderEmbeddedMap({ ...list.embeddedMap.data, ...list.embeddedMap.properties })) : []),
    ]
    const control = (handler, attr, value) => frame().find(node => (node.attr?.bindtap ?? node.attr?.bindconfirm) === handler &&
      (!attr || node.attr[attr] === value))
    const steps = () => frame().filter(node => node.attr?.bindtap === 'onStepTimelineDay')
    const reads = () => h.cloudReads.map(({ action, payload: { year, month, momentDate, keyword: query } }) =>
      [action, { year, month, momentDate, ...(query ? { keyword: query } : {}) }])
    try {
      if (searching) {
        await selectYear(list, list.data.recapYears.indexOf(2026))
        await tick()
        await selectMonth(list, 12)
        await tick()
      }
      await tapMomentsControl(list, recapDayControl(list, 'onToggleRecapDay', origin))
      list.onPageScroll({ scrollTop: 540 })
      tapMomentsControl(list, recapDayControl(list, 'onOpenRecapDayTimeline', origin))
      await tick()
      const unsearchedSteps = steps().length
      if (searching) {
        const input = frame().find(node => node.attr?.bindinput === 'onSearchInput')
        assert.ok(input)
        list[input.attr.bindinput]({ detail: { value: keyword } })
        await tapMomentsControl(list, control('onSearchConfirm'))
        await tick()
      }
      const step = control('onStepTimelineDay', 'data-day-offset', offset)
      const readStart = h.cloudReads.length
      if (step) {
        await tapMomentsControl(list, step)
        await tick()
      }
      const activeScope = [list.data.dateYear, list.data.dateMonth, list.data.dateDay, list.data.submittedKeyword]
      const back = control('onReturnToRecapAlbum')
      console.log(`第402轮 ${route} ${JSON.stringify({ unsearchedSteps, step: Boolean(step), activeScope,
        hasRecapReturn: Boolean(back), reads: reads().slice(readStart) })}`)
      assert.equal(unsearchedSteps, 2)
      assert.ok(step)
      const targetScope = scope(target, keyword)
      assert.deepEqual(activeScope, [targetScope.year, targetScope.month, target, keyword])
      assert.ok(back)
      if (searching) {
        const retry = control('onRetry')
        assert.match(text(retry), /重试/)
        await tapMomentsControl(list, retry)
        await tick()
      }
      // A queued tap from the original date must never step the newly rendered date.
      await tapMomentsControl(list, step)
      await tick()
      const expectedRead = [searching ? 'searchMoments' : 'listMoments', targetScope]
      assert.deepEqual(reads().slice(readStart), searching ? [expectedRead, expectedRead] : [expectedRead])
      assert.deepEqual(frame().filter(node => node.attr?.bindtap === 'onTapScene').map(node => node.attr['data-id']), [targetId])

      list.onPageScroll({ scrollTop: 320 })
      tapMomentsControl(list, control('onTapScene', 'data-id', targetId))
      const navigation = h.navigations.at(-1)
      const channel = new EventEmitter()
      for (const [event, handler] of Object.entries(navigation.events)) channel.on(event, handler)
      navigation.success({ eventChannel: channel })
      const detail = await h.openDetail(navigation.url, channel)
      assert.equal(detail.data.item?.id, targetId)
      assert.deepEqual(h.detailReads, [targetId])
      assert.deepEqual(h.neighborReads, [[targetId, targetScope]])
      await h.nativeBack()
      await h.foreground
      await tick()
      assert.deepEqual([list.data.dateDay, list.data.submittedKeyword, h.restoredScroll.at(-1)], [target, keyword, 320])
      const returnStart = h.cloudReads.length
      tapMomentsControl(list, control('onReturnToRecapAlbum'))
      await tick()
      await tick()
      const { year, month } = scope(origin)
      assert.deepEqual([list.data.viewMode, list.data.recapYear, list.data.recapMonth, list.data.recapDayPanel?.date,
        h.restoredScroll.at(-1)], ['recap', year, month, origin, 540])
      assert.deepEqual(h.dayReads.map(payload => payload.dayMemoryDate), [origin])
      const returnReads = h.cloudReads.slice(returnStart)
      assert.equal(returnReads.filter(({ payload }) => payload.momentDate || payload.dayMemoryDate || payload.keyword).length, 0)
      assert.equal(returnReads.filter(({ action, payload }) => action === 'listMoments' && !payload.recapPreview).length, 0)
      console.log(`第402轮 ${route}：原文 ${targetId}，返时间线 320 px，返相册 ${origin} / 540 px，` +
        `返程日期、搜索或原文读取 0，既有回顾读取 ${returnReads.length}`)
    } finally {
      list.onUnload()
    }
  }
}

cases['第403轮：月相册全屏照片打开实际发生日，失败重试、纯文字原文和原图回程'] = async () => {
  const photo = 'https://fixture.invalid/backdated-second.jpg'
  const h = recapDayFixture({ recordedDays: true, readDay({ dayMemoryDate }, days, count) {
    if (count === 1) return { ok: false, error: '合成同日读取失败' }
    return { ok: true, data: { matchedDate: dayMemoryDate, timelineVersion: 7,
      items: days.filter(item => item.momentDate === dayMemoryDate), hasMore: false } }
  }, readTimeline({ mediaFilter }, items) {
    const matches = mediaFilter === 'image' ? items.filter(item => item.images.length) : items
    return { ok: true, data: { items: matches, total: matches.length, hasMore: false, timelineVersion: 7 } }
  } })
  const original = h.days.find(item => item.id === 'a1')
  original.createdAt = Date.parse('2026-12-01T12:00:00Z')
  original.images = ['https://fixture.invalid/backdated-first.jpg', photo]
  const list = await openRecap(h)
  const frame = () => nodes(renderMoments(list.data))
  const control = (handler, attr, value) => frame().find(node => (node.attr?.bindtap ?? node.attr?.bindconfirm) === handler &&
    (!attr || node.attr[attr] === value))
  const tap = (handler, attr, value) => tapMomentsControl(list, control(handler, attr, value))
  const key = JSON.stringify([original.id, photo])
  try {
    await tap('onOpenRecapPhotos')
    list.onPageScroll({ scrollTop: 540 })
    await tap('onTapAlbumPhoto', 'data-photo-key', key)
    assert.equal(list.data.albumViewer.photo.date, h.date)
    const day = control('onOpenAlbumDay')
    console.log(`第403轮全屏照片操作：当天按钮 ${Number(Boolean(day))}，整月按钮 ${Number(Boolean(control('onShowAllAlbumMemories')))}，按日读取 ${h.dayReads.length}`)
    assert.ok(day, '全屏照片应有一步打开实际发生日的入口')
    await tap('onOpenAlbumDay')
    const retry = control('onRetryAlbumDay')
    assert.equal(text(retry), '当天回忆未加载完成 · 重试')
    assert.equal(frame().filter(node => node.attr?.bindtap === 'onOpenAlbumDayEntry').length, 0)
    await tapMomentsControl(list, retry)
    await tapMomentsControl(list, retry)
    await tapMomentsControl(list, day)
    assert.deepEqual(h.dayReads.map(({ year, month, dayMemoryDate, dayMemoryIncludeVoice, mediaFilter }) =>
      [year, month, dayMemoryDate, dayMemoryIncludeVoice, mediaFilter]),
    [[2026, 11, h.date, true, undefined], [2026, 11, h.date, true, undefined]])
    assert.deepEqual(frame().filter(node => node.attr?.bindtap === 'onOpenAlbumDayEntry').map(node => node.attr['data-id']),
      ['a1', 'b1', 'a2', 'b2', 'a3'])
    await tap('onOpenAlbumDayEntry', 'data-id', 'b1')
    const navigation = h.navigations.at(-1)
    const channel = new EventEmitter()
    for (const [event, handler] of Object.entries(navigation.events)) channel.on(event, handler)
    navigation.success({ eventChannel: channel })
    const detail = await h.openDetail(navigation.url, channel)
    assert.equal(detail.data.item?.id, 'b1')
    await h.nativeBack()
    await h.foreground
    assert.ok(control('onOpenAlbumDayEntry', 'data-id', 'b1'))
    await tap('onCloseAlbumDay')
    assert.equal(list.data.albumViewer.photo.key, key)
    assert.equal(h.restoredScroll.at(-1), 540)
    assert.equal(h.dayReads.length, 2)
    await tap('onCloseAlbumViewer')
    assert.ok(control('onTapAlbumPhoto', 'data-photo-key', key))
    console.log(`第403轮：${h.date} 图文 5 条，打开纯文字 b1，返第 2 张照片／相册 540 px，按日读取共 2 次（含一次失败）`)
  } finally {
    list.onUnload()
  }
}

for (const mode of ['续页失败', '在途打开原文', '当天为空']) {
  cases[`第404轮：全屏照片的当天回忆 · ${mode}`] = async () => {
    const secondPage = Promise.withResolvers()
    const ok = (date, data) => ({ ok: true, data: { matchedDate: date, timelineVersion: 7, ...data } })
    const h = recapDayFixture({ recordedDays: true, readDay({ dayMemoryDate: date }, days, count) {
      if (mode === '当天为空') return ok(date, { items: [], hasMore: false })
      if (count === 1) return ok(date, { items: days.slice(1, 5), hasMore: true, nextCursor: {
        id: days[4].id, createdAt: days[4].createdAt, momentDate: date,
      } })
      if (count === 2) return secondPage.promise
      return ok(date, { items: [days[4], days[5]], hasMore: false })
    }, readTimeline({ mediaFilter }, items) {
      const matches = mediaFilter === 'image' ? items.filter(item => item.images.length) : items
      return { ok: true, data: { items: matches, total: matches.length, hasMore: false, timelineVersion: 7 } }
    } })
    const photo = 'https://fixture.invalid/day-second.jpg'
    const original = h.days.find(item => item.id === 'a1')
    original.images = ['https://fixture.invalid/day-first.jpg', photo]
    const key = JSON.stringify([original.id, photo])
    const list = await openRecap(h)
    const frame = () => [
      ...nodes(renderMoments(list.data)),
      ...(list.data.embeddedMapActivated && list.embeddedMap ? nodes(renderEmbeddedMap({ ...list.embeddedMap.data, ...list.embeddedMap.properties })) : []),
    ]
    const controls = handler => frame().filter(node => node.attr?.bindtap === handler)
    const tap = node => tapMomentsControl(list, node)
    const dayEntries = () => controls('onOpenAlbumDayEntry')
    const ids = () => dayEntries().map(node => node.attr['data-id'])
    const status = () => frame().find(node => withClass(node, 'album-viewer__status'))
    const firstIds = ['a1', 'b1', 'a2', 'b2']
    try {
      await tap(controls('onOpenRecapPhotos')[0])
      list.onPageScroll({ scrollTop: 540 })
      await tap(controls('onTapAlbumPhoto').find(node => node.attr['data-photo-key'] === key))
      const open = controls('onOpenAlbumDay')[0]
      const pending = tap(open)
      await tick()
      if (mode === '当天为空') {
        await pending
        assert.equal(text(status()), '当天没有可查看的回忆')
        assert.deepEqual(ids(), [])
        assert.equal(controls('onRetryAlbumDay').length, 0)
        assert.equal(h.dayReads.length, 1)
        await tap(controls('onCloseAlbumDay')[0])
        assert.equal(list.data.albumViewer.photo.key, key)
        return
      }
      assert.equal(h.dayReads.length, 2)
      const loadingIds = ids()
      if (mode === '续页失败') {
        secondPage.resolve({ ok: false, error: '合成续页失败' })
        await pending
      }
      console.log(`第404轮 ${mode}：在途可见 ${loadingIds.length} 条，当前可见 ${ids().length} 条，按日读取 ${h.dayReads.length} 次`)
      assert.deepEqual(loadingIds, firstIds, '第二页在途时应显示首批已确认条目')
      assert.deepEqual(ids(), firstIds, '续页失败时应保留首批已确认条目')
      assert.equal(status().attr.ariaRole, 'status')
      assert.equal(text(status()), mode === '续页失败' ? '已加载 4 条' : '已加载 4 条，正在加载更多…')
      await tap(open)
      const entry = dayEntries().find(node => node.attr['data-id'] === 'b1')
      assert.match(text(entry), /合成原文 b1/)
      await tap(entry)
      await tap(entry)
      assert.equal(h.navigations.length, 1)
      const navigation = h.navigations.at(-1)
      const channel = new EventEmitter()
      for (const [event, listener] of Object.entries(navigation.events)) channel.on(event, listener)
      const opening = h.openDetail(navigation.url, channel)
      navigation.success({ eventChannel: channel })
      const detail = await opening
      assert.deepEqual([detail.data.item?.id, detail.data.item?.content, detail.data.navTotal], ['b1', '合成原文 b1', 4])
      assert.equal(list.data.albumDayPanel.state, 'failed')
      await h.nativeBack()
      await h.foreground
      assert.deepEqual(ids(), firstIds)
      assert.equal(text(status()), '已加载 4 条')
      assert.equal(h.dayReads.length, 2, '打开原文和返回当天面板不应新增按日读取')
      const retry = controls('onRetryAlbumDay')[0]
      assert.equal(text(retry), '更多回忆加载失败 · 重试')
      const resume = tap(retry)
      await tap(retry)
      await resume
      if (mode === '在途打开原文') {
        secondPage.resolve(ok(h.date, { items: [{ ...h.days[5], content: '过期的续页原文' }], hasMore: false }))
        await pending
      }
      assert.deepEqual(h.dayReads.map(({ dayMemoryDate, dayMemoryCursor, expectedTimelineVersion }) =>
        [dayMemoryDate, dayMemoryCursor, expectedTimelineVersion]), [
        [h.date, undefined, undefined],
        [h.date, { id: 'b2', createdAt: h.days[4].createdAt, momentDate: h.date }, 7],
        [h.date, { id: 'b2', createdAt: h.days[4].createdAt, momentDate: h.date }, 7],
      ])
      assert.deepEqual(ids(), [...firstIds, 'a3'])
      assert.match(text(dayEntries().at(-1)), /合成原文 a3/)
      assert.equal(controls('onRetryAlbumDay').length, 0)
      await tap(controls('onCloseAlbumDay')[0])
      assert.equal(list.data.albumViewer.photo.key, key)
      assert.equal(list.data.albumViewer.photo.original, photo)
      assert.equal(h.restoredScroll.at(-1), 540)
      assert.equal(h.dayReads.length, 3)
      console.log(`第404轮 ${mode}：打开原文 b1，回程新增按日读取 0，续读 b2 / 版本 7，合并 5 条并返回原图`)
    } finally {
      secondPage.resolve({ ok: false, error: '释放合成续页' })
      list.onUnload()
    }
  }
}

for (const mode of ['同版本', '对端改期', '对端删除且按日失败', '版本检查失败']) {
  cases[`第405轮：全屏照片当天回忆返页 · ${mode}`] = async () => {
    const feedReceipt = Promise.withResolvers()
    const dayReceipt = Promise.withResolvers()
    const changed = mode !== '同版本'
    const weakDay = mode === '对端删除且按日失败'
    const weakFeed = mode === '版本检查失败'
    let returning = false
    let feedReads = 0
    const version = () => returning && changed ? 8 : 7
    const dayResult = (date, days) => ({ ok: true, data: {
      matchedDate: date, timelineVersion: version(), hasMore: false,
      items: days.filter(item => item.momentDate === date && (!returning || !changed || item.id !== 'b2')),
    } })
    const h = recapDayFixture({ recordedDays: true, version,
      readDay({ dayMemoryDate: date }, days, count) {
        if (count === 2 && !weakFeed) return dayReceipt.promise
        return dayResult(date, days)
      }, async readTimeline({ mediaFilter, expectedTimelineVersion }, items) {
        if (returning && mediaFilter === 'image' && ++feedReads === 1) {
          await feedReceipt.promise
          if (weakFeed) return { ok: false, error: '合成版本检查失败' }
        }
        if (expectedTimelineVersion === version()) return { ok: true, data: { items: [], hasMore: false, timelineUnchanged: true, timelineVersion: version() } }
        const matches = mediaFilter === 'image' ? items.filter(item => item.images.length) : items
        return { ok: true, data: { items: matches, total: matches.length, hasMore: false, timelineVersion: version() } }
      },
    })
    const photo = 'https://fixture.invalid/return-second.jpg'
    const original = h.days.find(item => item.id === 'a1')
    original.images = ['https://fixture.invalid/return-first.jpg', photo]
    const key = JSON.stringify([original.id, photo])
    const list = await openRecap(h)
    const controls = handler => nodes(renderMoments(list.data)).filter(node => node.attr?.bindtap === handler)
    const tap = node => tapMomentsControl(list, node)
    const rows = () => controls('onOpenAlbumDayEntry')
    const ids = () => rows().map(node => node.attr['data-id'])
    const firstIds = ['a1', 'b1', 'a2', 'b2', 'a3']
    const currentIds = firstIds.filter(id => id !== 'b2')
    try {
      await tap(controls('onOpenRecapPhotos')[0])
      list.onPageScroll({ scrollTop: 540 })
      await tap(controls('onTapAlbumPhoto').find(node => node.attr['data-photo-key'] === key))
      await tap(controls('onOpenAlbumDay')[0])
      assert.deepEqual(ids(), firstIds)
      const oldRow = rows().find(node => node.attr['data-id'] === 'b2')
      await tap(rows().find(node => node.attr['data-id'] === 'b1'))
      const navigation = h.navigations.at(-1)
      const channel = new EventEmitter()
      for (const [event, listener] of Object.entries(navigation.events)) channel.on(event, listener)
      const opening = h.openDetail(navigation.url, channel)
      navigation.success({ eventChannel: channel })
      const detail = await opening
      assert.equal(detail.data.item?.id, 'b1')
      returning = true
      const partnerIndex = h.days.findIndex(item => item.id === 'b2')
      if (mode === '对端改期') h.days[partnerIndex].momentDate = '2026-11-19'
      if (weakDay) h.days.splice(partnerIndex, 1)
      await h.nativeBack()
      await tick()
      const pendingIds = ids()
      const pendingReadCount = feedReads
      const canTapOld = pendingIds.includes('b2')
      await tap(oldRow)
      const pendingNavCount = h.navigations.length
      feedReceipt.resolve()
      await tick()
      const checkingDayIds = ids()
      dayReceipt.resolve(weakDay ? { ok: false, error: '合成按日读取失败' } : dayResult(h.date, h.days))
      await h.foreground
      console.log(`第405轮 ${mode}：版本检查在途 ${pendingReadCount} 次，旧行可见 ${Number(canTapOld)}／点击导航总数 ${pendingNavCount}，按日在途 ${checkingDayIds.length} 条，返页 ${ids().join(',')}，按日共 ${h.dayReads.length} 次`)
      assert.equal(pendingReadCount, 1, '暖缓存返页也应检查时间线版本')
      assert.deepEqual(pendingIds, [], '版本待确认时不显示旧行')
      assert.equal(pendingNavCount, 1, '版本待确认时旧行不可点击')
      if (weakDay || weakFeed) {
        assert.deepEqual(ids(), [])
        const retry = controls('onRetryAlbumDay')[0]
        assert.ok(retry, '弱网失败后应可在当天面板重试')
        await tap(retry)
      }
      if (changed) {
        assert.deepEqual(checkingDayIds, [], '新版本按日请求在途时不显示旧行')
        assert.deepEqual(ids(), currentIds)
        await tap(oldRow)
        assert.equal(h.navigations.length, 1)
      } else {
        assert.deepEqual(ids(), firstIds)
      }
      assert.equal(h.dayReads.length, changed ? weakDay ? 3 : 2 : 1)
      assert.ok(h.dayReads.every(({ dayMemoryDate, dayMemoryCursor }) => dayMemoryDate === h.date && !dayMemoryCursor))
      await tap(controls('onCloseAlbumDay')[0])
      assert.equal(list.data.albumViewer.photo.key, key)
      assert.equal(list.data.albumViewer.photo.original, photo)
      assert.equal(h.restoredScroll.at(-1), 540)
    } finally {
      feedReceipt.resolve()
      dayReceipt.resolve({ ok: false, error: '释放合成当日回执' })
      list.onUnload()
    }
  }
}

for (const mode of ['续读补齐', '续页失败同版回程', '换版失败重试']) {
  cases[`第406轮：全屏照片当天回忆筛选 · ${mode}`] = async () => {
    const next = Promise.withResolvers()
    const refresh = Promise.withResolvers()
    const changed = mode === '换版失败重试'
    const failsContinuation = mode === '续页失败同版回程'
    let version = 7
    const ok = (date, items, cursor) => ({ ok: true, data: {
      matchedDate: date, timelineVersion: version, items, hasMore: Boolean(cursor), nextCursor: cursor,
    } })
    const h = recapDayFixture({ recordedDays: true, version: () => version,
      readDay({ dayMemoryDate: date, dayMemoryCursor }, days, count) {
        if (count === 1) return ok(date, days.slice(1, 5), { id: 'b2', createdAt: days[4].createdAt, momentDate: date })
        if (count === 2) return next.promise
        if (changed && count === 3) return refresh.promise
        if (dayMemoryCursor) return ok(date, days.slice(4, 6))
        return ok(date, days.filter(item => item.momentDate === date))
      },
      readTimeline({ mediaFilter, expectedTimelineVersion }, items) {
        if (expectedTimelineVersion === version) return { ok: true, data: { items: [], hasMore: false, timelineUnchanged: true, timelineVersion: version } }
        const matches = mediaFilter === 'image' ? items.filter(item => item.images.length) : items
        return { ok: true, data: { items: matches, total: matches.length, hasMore: false, timelineVersion: version } }
      },
    })
    const [, photoEntry, textEntry, voiceEntry, mixedEntry, videoEntry] = h.days
    const photo = 'https://fixture.invalid/filter-second.jpg'
    Object.assign(photoEntry, { images: ['https://fixture.invalid/filter-first.jpg', photo], hasPhoto: true, content: '今天也一起散步' })
    Object.assign(voiceEntry, { hasVoice: true, content: photoEntry.content })
    Object.assign(mixedEntry, { hasLive: true, content: '' })
    Object.assign(videoEntry, { hasVideo: true })
    const key = JSON.stringify([photoEntry.id, photo])
    const list = await openRecap(h)
    const frame = () => [
      ...nodes(renderMoments(list.data)),
      ...(list.data.embeddedMapActivated && list.embeddedMap ? nodes(renderEmbeddedMap({ ...list.embeddedMap.data, ...list.embeddedMap.properties })) : []),
    ]
    const controls = handler => frame().filter(node => node.attr?.bindtap === handler)
    const tap = node => tapMomentsControl(list, node)
    const rows = () => controls('onOpenAlbumDayEntry')
    const row = id => rows().find(node => node.attr['data-id'] === id)
    const ids = () => rows().map(node => node.attr['data-id'])
    const filters = () => controls('onFilterAlbumDayMedia')
    const selected = () => filters().filter(node => node.attr.ariaPressed).map(text)
    const pick = label => tap(filters().find(node => text(node) === label))
    const status = () => frame().filter(node => node.attr?.ariaRole === 'status').map(text)
    const io = () => [h.cloudReads.length, h.detailReads.length, h.neighborReads.length,
      h.posts.length, h.edits.length, h.saves.length, h.draftClears.length, h.startDateWrites.length]
    try {
      await tap(controls('onOpenRecapPhotos')[0])
      list.onPageScroll({ scrollTop: 540 })
      await tap(controls('onTapAlbumPhoto').find(node => node.attr['data-photo-key'] === key))
      const opening = tap(controls('onOpenAlbumDay')[0])
      await tick()
      assert.deepEqual(ids(), [photoEntry.id, textEntry.id, voiceEntry.id, mixedEntry.id])
      assert.equal(h.dayReads.length, 2)
      console.log(`第406轮 ${mode}：续页在途 ${ids().length} 行，筛选 ${filters().length} 项，同文同行 ${Number(text(row(photoEntry.id)) === text(row(voiceEntry.id)))}`)
      assert.notEqual(text(row(photoEntry.id)), text(row(voiceEntry.id)), '同一作者、同一正文、不同媒体应能区分')
      assert.match(row(photoEntry.id).attr.ariaLabel, /照片/)
      assert.match(row(voiceEntry.id).attr.ariaLabel, /语音/)
      assert.match(text(row(mixedEntry.id)), /实况照片 · 语音/)
      assert.equal(text(row(mixedEntry.id)).match(/语音/g).length, 1)
      assert.deepEqual(selected(), ['全部'])
      const firstIO = io()
      const stalePhoto = row(photoEntry.id)
      await pick('照片')
      assert.deepEqual(ids(), [photoEntry.id])
      await pick('视频')
      assert.deepEqual(ids(), [])
      assert.ok(status().includes('已加载的回忆中暂无视频'))
      await pick('实况')
      assert.deepEqual(ids(), [mixedEntry.id])
      await pick('语音')
      assert.deepEqual(ids(), [voiceEntry.id, mixedEntry.id])
      await tap(stalePhoto)
      assert.equal(h.navigations.length, 0)
      assert.deepEqual(io(), firstIO)
      if (mode === '续读补齐') await pick('视频')
      next.resolve(failsContinuation ? { ok: false, error: '合成续页失败' } : ok(h.date, [mixedEntry, videoEntry]))
      await opening
      const target = mode === '续读补齐' ? videoEntry : voiceEntry
      const selection = mode === '续读补齐' ? '视频' : '语音'
      assert.deepEqual(selected(), [selection])
      assert.deepEqual(ids(), target === videoEntry ? [videoEntry.id] : [voiceEntry.id, mixedEntry.id])
      assert.equal(controls('onRetryAlbumDay').length, Number(failsContinuation))
      const beforeDetail = io()
      const targetRow = row(target.id)
      await tap(targetRow)
      assert.equal(h.navigations.length, 1)
      const navigation = h.navigations.at(-1)
      const channel = new EventEmitter()
      for (const [event, listener] of Object.entries(navigation.events)) channel.on(event, listener)
      const detailOpening = h.openDetail(navigation.url, channel)
      navigation.success({ eventChannel: channel })
      const detail = await detailOpening
      assert.equal(detail.data.item?.id, target.id)
      assert.deepEqual(io(), [beforeDetail[0], beforeDetail[1] + 1, ...beforeDetail.slice(2)])
      if (changed) {
        version = 8
        voiceEntry.hasVoice = false
        mixedEntry.momentDate = '2026-11-19'
      }
      await h.nativeBack()
      if (changed) {
        await tick()
        assert.deepEqual(ids(), [])
        assert.deepEqual(selected(), [selection])
        refresh.resolve({ ok: false, error: '合成新版本首批失败' })
      }
      await h.foreground
      assert.deepEqual(selected(), [selection])
      assert.equal(h.dayReads.length, changed ? 3 : 2)
      if (changed || failsContinuation) {
        assert.deepEqual(ids(), changed ? [] : [voiceEntry.id, mixedEntry.id])
        await tap(controls('onRetryAlbumDay')[0])
        assert.equal(h.dayReads.at(-1).dayMemoryCursor?.id, changed ? undefined : 'b2')
        assert.equal(h.dayReads.at(-1).expectedTimelineVersion, changed ? undefined : 7)
      }
      assert.deepEqual(selected(), [selection])
      assert.deepEqual(ids(), changed ? [] : target === videoEntry ? [videoEntry.id] : [voiceEntry.id, mixedEntry.id])
      if (changed) assert.ok(status().includes('当天没有语音回忆'))
      const afterReturn = io()
      await pick('全部')
      assert.deepEqual(ids(), changed ? [photoEntry.id, textEntry.id, voiceEntry.id, videoEntry.id] :
        [photoEntry.id, textEntry.id, voiceEntry.id, mixedEntry.id, videoEntry.id])
      await tap(controls('onCloseAlbumDay')[0])
      assert.equal(list.data.albumViewer.photo.key, key)
      assert.equal(list.data.albumViewer.photo.original, photo)
      assert.equal(h.restoredScroll.at(-1), 540)
      assert.deepEqual(io(), afterReturn)
      assert.equal(h.cloudReads.slice(beforeDetail[0]).filter(({ action, payload }) => action === 'listMoments' &&
        !payload.dayMemoryDate && !payload.recapPreview && payload.mediaFilter === 'image').length, 1)
      assert.deepEqual(io().slice(3), [0, 0, 0, 0, 0])
      console.log(`第406轮 ${mode}：返回筛选 ${selection}，按日 ${h.dayReads.length} 次，筛选和关闭额外读写 0，返回第 2 张原图／540 px`)
    } finally {
      next.resolve({ ok: false, error: '释放合成续页' })
      refresh.resolve({ ok: false, error: '释放合成刷新' })
      list.onUnload()
    }
  }
}

for (const mode of ['语音', '全部', '候选失去语音与重试']) {
  cases[`第407轮：当天回忆原文相邻导航 · ${mode}`] = async () => {
    let failRead = false
    let version = 7
    const h = recapDayFixture({ recordedDays: true, version: () => version,
      readDay({ dayMemoryDate }, days) {
        return { ok: true, data: { matchedDate: dayMemoryDate, timelineVersion: version,
          items: days.filter(item => item.momentDate === dayMemoryDate), hasMore: false } }
      },
      readDetail(record) {
        if (failRead && record.id === 'a3') {
          failRead = false
          throw new Error('合成相邻详情读取失败')
        }
        return structuredClone(record)
      },
    })
    const [, photoEntry, firstVoice, textEntry, middleVoice, lastVoice] = h.days
    const original = 'https://fixture.invalid/day-second.jpg'
    photoEntry.images = ['https://fixture.invalid/day-first.jpg', original]
    photoEntry.hasPhoto = true
    for (const record of [firstVoice, middleVoice, lastVoice]) {
      record.hasVoice = true
      record.voices = [{ fileID: `https://fixture.invalid/${record.id}.mp3`, duration: 5 }]
    }
    const key = JSON.stringify([photoEntry.id, original])
    const list = await openRecap(h)
    const controls = handler => nodes(renderMoments(list.data)).filter(node => node.attr?.bindtap === handler)
    const rows = () => controls('onOpenAlbumDayEntry')
    const rowIds = () => rows().map(node => node.attr['data-id'])
    const tap = node => tapMomentsControl(list, node)
    const filters = () => controls('onFilterAlbumDayMedia')
    const selection = mode === '全部' ? '全部' : '语音'
    try {
      await tap(controls('onOpenRecapPhotos')[0])
      list.onPageScroll({ scrollTop: 540 })
      await tap(controls('onTapAlbumPhoto').find(node => node.attr['data-photo-key'] === key))
      await tap(controls('onOpenAlbumDay')[0])
      await tap(filters().find(node => text(node) === selection))
      const all = selection === '全部'
      assert.deepEqual(rowIds(), (all ? [photoEntry, firstVoice, textEntry, middleVoice, lastVoice] :
        [firstVoice, middleVoice, lastVoice]).map(record => record.id))
      await tap(rows().find(node => node.attr['data-id'] === firstVoice.id))
      const navigation = h.navigations.at(-1)
      const channel = new EventEmitter()
      for (const [event, listener] of Object.entries(navigation.events)) channel.on(event, listener)
      const opening = h.openDetail(navigation.url, channel)
      navigation.success({ eventChannel: channel })
      const detail = await opening
      const frame = () => nodes(renderDetail(detail.data))
      const control = handler => frame().find(node => node.attr?.bindtap === handler)
      const position = () => frame().find(node => withClass(node, 'nav-bar__pos'))?.attr.ariaLabel
      const changed = mode === '候选失去语音与重试'
      const firstPosition = position()
      assert.equal(detail.data.item?.id, firstVoice.id)
      if (changed) {
        middleVoice.voices = []
        delete middleVoice.hasVoice
        version++
        failRead = true
      }
      await tapMomentsControl(detail, control('onTapNext'))
      console.log(`第407轮 ${mode}：${firstVoice.id} 点下一条后显示 ${detail.data.item?.id}，位置 ${position()}，详情读取 ${h.detailReads.join(' → ')}`)
      if (changed) {
        assert.equal(detail.data.item?.id, firstVoice.id)
        assert.ok(text(renderDetail(detail.data)).includes('未能打开相邻回忆，可再次点翻页重试'))
        await tapMomentsControl(detail, control('onTapNext'))
      }
      const expected = all ? textEntry : changed ? lastVoice : middleVoice
      assert.equal(detail.data.item?.id, expected.id)
      assert.equal(Boolean(control('onTapVoice')), !all)
      assert.equal(firstPosition, all ? '第 2 条，共 5 条' : '第 1 条，共 3 条')
      assert.equal(position(), all ? '第 3 条，共 5 条' : changed ? '第 2 条，共 2 条' : '第 2 条，共 3 条')
      await tapMomentsControl(detail, control('onTapPrev'))
      assert.equal(detail.data.item?.id, firstVoice.id)
      assert.deepEqual(h.detailReads, changed ? [firstVoice.id, middleVoice.id, lastVoice.id, lastVoice.id, firstVoice.id] :
        [firstVoice.id, expected.id, firstVoice.id])
      assert.deepEqual(h.neighborReads, [])
      await h.nativeBack()
      await h.foreground
      assert.deepEqual(filters().filter(node => node.attr.ariaPressed).map(text), [selection])
      assert.deepEqual(rowIds(), (all ? [photoEntry, firstVoice, textEntry, middleVoice, lastVoice] :
        changed ? [firstVoice, lastVoice] : [firstVoice, middleVoice, lastVoice]).map(record => record.id))
      await tap(controls('onCloseAlbumDay')[0])
      assert.equal(list.data.albumViewer.photo.key, key)
      assert.equal(list.data.albumViewer.photo.original, original)
      assert.equal(h.restoredScroll.at(-1), 540)
      assert.deepEqual([h.posts.length, h.edits.length, h.saves.length], [0, 0, 0])
      console.log(`第407轮 ${mode}：上一条回到 ${firstVoice.id}，返页保留 ${selection}，关闭后回到第 2 张原图／540 px`)
    } finally {
      list.onUnload()
    }
  }
}

for (const mode of ['同版本', '换序后跨页', '原条目删除', '续页期间主动滚动']) {
  cases[`第408轮：全屏照片当天回忆定位原条目 · ${mode}`] = async () => {
    let version = 7
    const secondPage = Promise.withResolvers()
    const secondPageStarted = Promise.withResolvers()
    const userScroll = mode === '续页期间主动滚动'
    const deleted = mode === '原条目删除'
    const paged = mode === '换序后跨页' || userScroll
    const original = 'https://fixture.invalid/day-scroll-second.jpg'
    const h = recapDayFixture({ recordedDays: true, version: () => version,
      async readDay({ dayMemoryDate, dayMemoryCursor }, days) {
        const items = days.filter(item => item.momentDate === dayMemoryDate)
        const response = { matchedDate: dayMemoryDate, timelineVersion: version }
        if (version === 8 && paged) {
          if (dayMemoryCursor) {
            secondPageStarted.resolve()
            if (userScroll) await secondPage.promise
            return { ok: true, data: { ...response, items: items.slice(20), hasMore: false } }
          }
          const { id, createdAt } = items[19]
          return { ok: true, data: { ...response, items: items.slice(0, 20), hasMore: true,
            nextCursor: { id, createdAt, momentDate: dayMemoryDate } } }
        }
        return { ok: true, data: { ...response, items, hasMore: false } }
      },
    })
    const photoEntry = h.days.find(item => item.id === 'a1')
    photoEntry.images = ['https://fixture.invalid/day-scroll-first.jpg', original]
    photoEntry.hasPhoto = true
    const target = h.days.find(item => item.id === 'a3')
    target.hasVoice = true
    const filler = Array.from({ length: 26 }, (_, i) => ({ ...target, id: `voice-${i}`,
      content: `合成语音回忆 ${i}。${'在这里记录当天的事情。'.repeat(6)}` }))
    h.days.splice(h.days.indexOf(target), 0, ...filler)
    h.days.forEach((item, index) => { item.createdAt = 100 - index })
    const key = JSON.stringify([photoEntry.id, original])
    const list = await openRecap(h)
    const frame = () => [
      ...nodes(renderMoments(list.data)),
      ...(list.data.embeddedMapActivated && list.embeddedMap ? nodes(renderEmbeddedMap({ ...list.embeddedMap.data, ...list.embeddedMap.properties })) : []),
    ]
    const controls = handler => frame().filter(node => node.attr?.bindtap === handler)
    const scrollView = () => frame().find(node => withClass(node, 'album-viewer__days'))
    const row = () => controls('onOpenAlbumDayEntry').find(node => node.attr['data-id'] === target.id)
    const rowIndex = () => controls('onOpenAlbumDayEntry').findIndex(node => node.attr['data-id'] === target.id)
    const tap = node => tapMomentsControl(list, node)
    const scroll = () => {
      const { attr } = scrollView()
      assert.ok(attr.bindscroll)
      list[attr.bindscroll]({ currentTarget: { dataset: { attempt: attr['data-attempt'], filter: attr['data-filter'] } },
        detail: { scrollTop: 240 } })
    }
    try {
      await tap(controls('onOpenRecapPhotos')[0])
      list.onPageScroll({ scrollTop: 540 })
      await tap(controls('onTapAlbumPhoto').find(node => node.attr['data-photo-key'] === key))
      await tap(controls('onOpenAlbumDay')[0])
      await tap(controls('onFilterAlbumDayMedia').find(node => text(node) === '语音'))
      assert.equal(rowIndex(), 27)
      assert.ok(!scrollView().attr.scrollIntoView)
      await tap(row())
      const navigation = h.navigations.at(-1)
      const channel = new EventEmitter()
      for (const [event, listener] of Object.entries(navigation.events)) channel.on(event, listener)
      const opening = h.openDetail(navigation.url, channel)
      navigation.success({ eventChannel: channel })
      const detail = await opening
      assert.equal(detail.data.item?.id, target.id)
      if (deleted || paged) {
        version++
        h.days.splice(h.days.indexOf(target), 1)
        if (!deleted) h.days.splice(22, 0, target)
        h.days.forEach((item, index) => { item.createdAt = 100 - index })
      }
      await h.nativeBack()
      if (userScroll) {
        await secondPageStarted.promise
        assert.equal(row(), undefined)
        assert.ok(!scrollView().attr.scrollIntoView)
        scroll()
        secondPage.resolve()
      }
      await h.foreground
      const targetBinding = scrollView().attr.scrollIntoView
      console.log(`第408轮 ${mode}：原条目索引 27 → ${rowIndex()}，模板滚动目标 ${targetBinding || '空'}，按日读取 ${h.dayReads.length} 次`)
      assert.deepEqual(controls('onFilterAlbumDayMedia').filter(node => node.attr.ariaPressed).map(text), ['语音'])
      assert.equal(rowIndex(), deleted ? -1 : paged ? 18 : 27)
      if (deleted || userScroll) assert.ok(!targetBinding)
      else {
        assert.ok(row().attr.id, '点击的原条目需要有滚动控件 ID')
        assert.equal(targetBinding, row().attr.id, '回程滚动目标必须指向点击的原条目')
        scroll()
        assert.ok(!scrollView().attr.scrollIntoView, '滑动后不再持有回程目标')
      }
      assert.equal(h.dayReads.length, paged ? 3 : deleted ? 2 : 1)
      await tap(controls('onCloseAlbumDay')[0])
      assert.deepEqual([list.data.albumViewer.photo.key, list.data.albumViewer.photo.original, h.restoredScroll.at(-1)],
        [key, original, 540])
    } finally {
      secondPage.resolve()
      list.onUnload()
    }
  }
}

for (const mode of ['语音', '视频与详情重试', '媒体已移除', '全部', '语音邻条失去媒体与重试', '视频邻条失去媒体与重试']) {
  cases[`第409轮／第412轮：全屏照片当天回忆定位播放器 · ${mode}`] = async () => {
    const video = mode.startsWith('视频')
    const skipNeighbor = mode.includes('邻条')
    const removed = mode === '媒体已移除'
    const media = mode === '全部' ? '全部' : video ? '视频' : '语音'
    let failDetail = video && !skipNeighbor
    let failNeighbor = skipNeighbor
    let audioContexts = 0
    let destroyedAudio = 0
    const played = []
    const h = recapDayFixture({ recordedDays: true, readDay: recapDayResponse,
      resolveCloudUrls: async ids => Object.fromEntries(ids.map(id => [id, id])),
      resolveCloudUrl: async id => id,
      createInnerAudioContext() {
        audioContexts++
        let onPlay
        return {
          onPlay(callback) { onPlay = callback }, onEnded() {}, onError() {},
          play() { played.push(this.src); onPlay() }, destroy() { destroyedAudio++ },
        }
      },
      readDetail(record) {
        if (failDetail && record.id === target.id) {
          failDetail = false
          throw new Error('合成详情首读失败')
        }
        if (failNeighbor && record.id === fallback.id) {
          failNeighbor = false
          throw new Error('合成相邻详情读取失败')
        }
        if ((removed && record.id === target.id) || (skipNeighbor && record.id === neighbor.id)) {
          return structuredClone(video ? { ...record, hasVideo: false, videos: [] } : { ...record, hasVoice: false, voices: [] })
        }
        return structuredClone(record)
      },
    })
    const [, photo, target, plain, neighbor, fallback] = h.days
    const original = 'https://fixture.invalid/round409-second.jpg'
    Object.assign(photo, { images: ['https://fixture.invalid/round409-first.jpg', original], hasPhoto: true })
    for (const record of [target, neighbor, ...(skipNeighbor ? [fallback] : [])]) {
      Object.assign(record, { hasVoice: true, voices: [{ fileID: `https://fixture.invalid/${record.id}.mp3`, duration: 5 }],
        hasVideo: true, videos: [`https://fixture.invalid/${record.id}.mp4`] })
    }
    const key = JSON.stringify([photo.id, original])
    const list = await openRecap(h)
    const controls = handler => nodes(renderMoments(list.data)).filter(node => node.attr?.bindtap === handler)
    const tap = node => tapMomentsControl(list, node)
    try {
      await tap(controls('onOpenRecapPhotos')[0])
      list.onPageScroll({ scrollTop: 540 })
      await tap(controls('onTapAlbumPhoto').find(node => node.attr['data-photo-key'] === key))
      await tap(controls('onOpenAlbumDay')[0])
      if (media !== '全部') await tap(controls('onFilterAlbumDayMedia').find(node => text(node) === media))
      const readStart = h.cloudReads.length
      const scrollStart = h.restoredScroll.length
      await tap(controls('onOpenAlbumDayEntry').find(node => node.attr['data-id'] === target.id))
      const navigation = h.navigations.at(-1)
      const channel = new EventEmitter()
      for (const [event, listener] of Object.entries(navigation.events)) channel.on(event, listener)
      const opening = h.openDetail(navigation.url, channel)
      navigation.success({ eventChannel: channel })
      const detail = await opening
      const frame = () => nodes(renderDetail(detail.data))
      const control = handler => frame().find(node => node.attr?.bindtap === handler)
      const firstReadFailed = video && !skipNeighbor
      if (firstReadFailed) {
        assert.match(text(control('onRetry')), /重试/)
        assert.deepEqual(h.restoredScroll.slice(scrollStart), [])
        await tapMomentsControl(detail, control('onRetry'))
      }
      const selector = video ? '#detail-video-player' : '#detail-voice-player'
      const jumps = () => h.restoredScroll.slice(scrollStart)
      const checkVideoControls = record => {
        const player = frame().find(node => node.attr?.src === `https://fixture.invalid/${record.id}.mp4`)
        assert.ok(player?.attr.controls)
        assert.ok(player.attr.showCenterPlayBtn)
        assert.ok(!player.attr.autoplay)
      }
      assert.equal(detail.data.item?.id, target.id)
      assert.match(text(renderDetail(detail.data)), /合成原文 b1/)
      assert.equal(frame().some(node => node.attr?.id === selector.slice(1)), !removed)
      assert.equal(detail.data.item.voicePlaying, false)
      assert.equal(detail.data.item.voiceLoading, false)
      checkVideoControls(target)
      const filtered = media !== '全部' && !removed
      assert.deepEqual(jumps(), filtered ? [selector] : [])
      const expectedReads = [...(firstReadFailed ? [target.id] : []), target.id]
      if (skipNeighbor) {
        await tapMomentsControl(detail, control('onTapNext'))
        assert.equal(detail.data.item?.id, target.id)
        assert.match(text(renderDetail(detail.data)), /未能打开相邻回忆，可再次点翻页重试/)
        assert.deepEqual(jumps(), [selector], '跳过失去媒体的邻条，读失败期间保持原定位')
        expectedReads.push(neighbor.id, fallback.id)
      }
      if (!removed) {
        const next = skipNeighbor ? fallback : filtered ? neighbor : plain
        await tapMomentsControl(detail, control('onTapNext'))
        expectedReads.push(next.id)
        assert.equal(detail.data.item?.id, next.id)
        assert.equal(audioContexts, 0, '打开和翻页定位均不创建音频实例')
        assert.equal(detail.data.item.voicePlaying, false)
        assert.equal(detail.data.item.voiceLoading, false)
        if (video) checkVideoControls(next)
        if (filtered && !video) {
          await tapMomentsControl(detail, control('onTapVoice'))
          assert.deepEqual(played, [next.voices[0].fileID])
          assert.equal(detail.data.item.voicePlaying, true)
        }
        await tapMomentsControl(detail, control('onTapPrev'))
        expectedReads.push(target.id)
        assert.equal(detail.data.item?.id, target.id)
        console.log(`第412轮 ${mode}：首条 → 下一条 → 上一条 ${JSON.stringify(jumps())}，详情 ${h.detailReads.join(' → ')}`)
        assert.deepEqual(jumps(), filtered ? [selector, selector, selector] : [0, 0])
        assert.equal(detail.data.item.voicePlaying, false)
        assert.equal(destroyedAudio, filtered && !video ? 1 : 0)
      }
      assert.deepEqual(h.cloudReads.slice(readStart), [], '详情与相邻导航无需重读按日或整月列表')
      await h.nativeBack()
      await h.foreground
      assert.deepEqual(controls('onFilterAlbumDayMedia').filter(node => node.attr.ariaPressed).map(text), [media])
      await tap(controls('onCloseAlbumDay')[0])
      assert.deepEqual([list.data.albumViewer.photo.key, list.data.albumViewer.photo.original, h.restoredScroll.at(-1)],
        [key, original, 540])
      assert.deepEqual(h.detailReads, expectedReads)
      assert.deepEqual(h.neighborReads, [])
      assert.deepEqual(h.cloudReads.slice(readStart).map(({ action, payload }) =>
        [action, payload.photoAlbum, payload.mediaFilter, payload.year, payload.month]),
      [['listMoments', true, 'image', 2026, 11]], '回程沿用现有照片合辑刷新预算')
      assert.equal(h.dayReads.length, 1)
      assert.equal(audioContexts, filtered && !video ? 1 : 0)
    } finally {
      list.onUnload()
    }
  }
}

cases['第410轮：全屏照片当天时间线 · 确切日期、重试、原文与回程'] = async () => {
  let failTimeline = true
  const h = recapDayFixture({ recordedDays: true, readDay: recapDayResponse, readTimeline(payload, records) {
    const { momentDate, mediaFilter } = payload
    if (momentDate && failTimeline) {
      failTimeline = false
      return { ok: false, error: '合成时间线读取失败' }
    }
    const items = records.filter(item => (!momentDate || item.momentDate === momentDate) &&
      (mediaFilter !== 'image' || item.images.length))
    return { ok: true, data: { items, total: items.length, hasMore: false, timelineVersion: 7 } }
  } })
  const photo = 'https://fixture.invalid/round410-second.jpg'
  const original = h.days.find(item => item.id === 'a1')
  original.createdAt = Date.parse('2026-12-01T12:00:00Z')
  original.images = ['https://fixture.invalid/round410-first.jpg', photo]
  original.hasPhoto = true
  const key = JSON.stringify([original.id, photo])
  const list = await openRecap(h)
  const frame = () => nodes(renderMoments(list.data))
  const control = (handler, attr, value) => frame().find(node =>
    [node.attr?.bindtap, node.attr?.catchtap].includes(handler) && (!attr || node.attr[attr] === value))
  const tap = (handler, attr, value) => tapMomentsControl(list, control(handler, attr, value))
  try {
    await tap('onOpenRecapPhotos')
    list.onPageScroll({ scrollTop: 540 })
    await tap('onTapAlbumPhoto', 'data-photo-key', key)
    await tap('onOpenAlbumDay')
    await tap('onFilterAlbumDayMedia', 'data-filter', '照片')
    const visibleRows = () => frame().filter(node => node.attr?.bindtap === 'onOpenAlbumDayEntry')
      .map(node => node.attr['data-id'])
    const previousRows = visibleRows()
    assert.ok(previousRows.includes(original.id))
    const dayScroll = () => frame().find(node => node.attr?.bindscroll === 'onAlbumDayScroll')
    const scroller = dayScroll()
    list[scroller.attr.bindscroll]({ currentTarget: { dataset: {
      attempt: scroller.attr['data-attempt'], filter: scroller.attr['data-filter'],
    } }, detail: { scrollTop: 112 } })
    const shortcut = control('onOpenAlbumDayTimeline')
    console.log(`第410轮 全屏当天入口 ${Number(Boolean(shortcut))}，按日回忆读取 ${h.dayReads.length} 次`)
    assert.ok(shortcut)
    assert.equal(text(shortcut), '查看当天时间线')
    const readStart = h.cloudReads.length
    tapMomentsControl(list, shortcut)
    tapMomentsControl(list, shortcut)
    await tick()
    assert.equal(list.data.dateDay, h.date)
    assert.equal(list.data.albumViewer, null)
    assert.match(text(control('onRetry')), /重试/)
    await tap('onRetry')
    await tick()
    assert.deepEqual(Array.from(list.rawMoments, item => item.id), ['a1', 'b1', 'a2', 'b2', 'a3'])
    list.onPageScroll({ scrollTop: 320 })
    const originalCard = control('onTapScene', 'data-id', 'b1')
    assert.ok(originalCard)
    await tapMomentsControl(list, originalCard)
    const navigation = h.navigations.at(-1)
    const channel = new EventEmitter()
    for (const [event, handler] of Object.entries(navigation.events)) channel.on(event, handler)
    navigation.success({ eventChannel: channel })
    const detail = await h.openDetail(navigation.url, channel)
    assert.equal(detail.data.item?.id, 'b1')
    await h.nativeBack()
    await h.foreground
    assert.equal(list.data.dateDay, h.date)
    await tap('onReturnToRecapAlbum')
    await tapMomentsControl(list, shortcut)
    assert.deepEqual(visibleRows(), previousRows)
    assert.equal(dayScroll()?.attr.scrollTop, 112)
    assert.equal(list.data.albumDayPanel?.filter, '照片')
    assert.equal(list.data.albumDayPanel?.date, h.date)
    await tap('onCloseAlbumDay')
    assert.equal(list.data.albumViewer?.photo.key, key)
    assert.equal(h.restoredScroll.at(-1), 540)
    assert.equal(h.dayReads.length, 1)
    const listReads = h.cloudReads.slice(readStart).filter(({ action }) => action === 'listMoments')
    assert.deepEqual(listReads.map(({ payload }) => [payload.year, payload.month, payload.momentDate, payload.photoAlbum]), [
      [2026, 11, h.date, undefined], [2026, 11, h.date, undefined], [2026, 11, undefined, true],
    ])
  } finally {
    list.onUnload()
  }
}

cases['第410轮：关闭再打开同日，旧面板原文行失效'] = async () => {
  const h = recapDayFixture({ recordedDays: true, readDay: recapDayResponse })
  const original = h.days.find(item => item.id === 'a1')
  original.images = ['https://fixture.invalid/round410-stale-row.jpg']
  const key = JSON.stringify([original.id, original.images[0]])
  const list = await openRecap(h)
  const control = (handler, attr, value) => nodes(renderMoments(list.data)).find(node =>
    node.attr?.bindtap === handler && (!attr || node.attr[attr] === value))
  const tap = (handler, attr, value) => tapMomentsControl(list, control(handler, attr, value))
  const row = () => control('onOpenAlbumDayEntry', 'data-id', 'b1')
  try {
    await tap('onOpenRecapPhotos')
    await tap('onTapAlbumPhoto', 'data-photo-key', key)
    await tap('onOpenAlbumDay')
    const first = row()
    const firstAttempt = first.attr['data-attempt']
    await tap('onCloseAlbumDay')
    await tap('onOpenAlbumDay')
    const current = row()
    const currentAttempt = current.attr['data-attempt']
    assert.equal(list.data.albumDayPanel?.date, h.date)
    assert.equal(list.data.albumViewer?.photo.key, key)
    assert.equal(typeof firstAttempt, 'number')
    assert.equal(typeof currentAttempt, 'number')
    assert.notEqual(firstAttempt, currentAttempt)
    await tapMomentsControl(list, first)
    console.log(`第410轮 旧行代次 ${firstAttempt} → ${currentAttempt}，旧事件后原文导航 ${h.navigations.length} 次`)
    assert.equal(h.navigations.length, 0)
    assert.equal(list.data.albumDayPanel?.attempt, currentAttempt)
    await tapMomentsControl(list, current)
    assert.equal(h.navigations.length, 1)
    assert.match(h.navigations[0].url, /[?&]id=b1(?:&|$)/)
    assert.equal(h.dayReads.length, 2)
  } finally {
    list.onUnload()
  }
}

cases['第413轮：全屏照片当天补记与返回'] = async () => {
  let version = 7
  const ordinary = { content: '普通草稿仍在写', requestId: 'ordinary', momentDate: '2026-11-23', images: [] }
  const drafts = { '': ordinary }
  const h = recapDayFixture({ recordedDays: true, drafts, version: () => version, readDay(payload, days, count) {
    if (count === 2) return { ok: false, error: '合成当天读取失败' }
    const response = recapDayResponse(payload, days)
    response.data.timelineVersion = version
    return response
  } })
  const original = h.days.find(item => item.id === 'a1')
  original.createdAt = Date.parse('2026-12-01T12:00:00Z')
  const photo = 'https://fixture.invalid/round413-second.jpg'
  original.images = ['https://fixture.invalid/round413-first.jpg', photo]
  const key = JSON.stringify([original.id, photo])
  const list = await openRecap(h)
  const control = (handler, attr, value) => nodes(renderMoments(list.data)).find(node =>
    [node.attr?.bindtap, node.attr?.catchtap].includes(handler) && (!attr || node.attr[attr] === value))
  const tap = (handler, attr, value) => tapMomentsControl(list, control(handler, attr, value))
  const assertPosition = () => {
    assert.equal(list.data.albumViewer?.photo.key, key)
    assert.equal(list.data.albumDayPanel?.date, h.date)
    assert.equal(list.data.albumDayPanel?.filter, '照片')
  }
  const formControl = (form, handler) => nodes(renderCompose(form.data)).find(node => node.attr?.bindtap === handler)
  try {
    await tap('onOpenRecapPhotos')
    await tap('onTapAlbumPhoto', 'data-photo-key', key)
    await tap('onOpenAlbumDay')
    await tap('onFilterAlbumDayMedia', 'data-filter', '照片')
    assertPosition()
    assert.notEqual(h.date, '2026-12-01')
    assert.ok(control('onOpenAlbumDayTimeline'))
    assert.equal(h.dayReads.length, 1)
    const action = control('onComposeAlbumDay')
    assert.ok(action, '全屏当天实际编译模板应提供补记入口')
    assert.equal(text(action), '补记这一天')
    tapMomentsControl(list, action)
    const first = h.navigations[0]
    const navFailure = { errMsg: 'navigateTo:fail synthetic offline' }
    first.complete(navFailure)
    assert.match(h.toasts.at(-1), /未能打开/)
    tapMomentsControl(list, action)
    first.fail(navFailure)
    tapMomentsControl(list, action)
    assert.equal(h.navigations.length, 2)
    const cancelled = await h.openCompose(h.destinations.at(-1))
    assert.equal(cancelled.data.momentDate, h.date)
    assert.equal(cancelled.data.content, '')
    cancelled.onContentInput({ detail: { value: '取消时保留独立稿' } })
    await h.nativeBack()
    await h.foreground
    assertPosition()
    assert.equal(h.dayReads.length, 1)
    assert.ok(h.saves.some(draft => draft.content === '取消时保留独立稿'))
    assert.equal(drafts[''], ordinary)
    tapMomentsControl(list, action)
    assert.equal(h.navigations.length, 2, '旧面板按钮失效')
    await tap('onComposeAlbumDay')
    const form = await h.openCompose(h.destinations.at(-1))
    assert.equal(form.data.momentDate, h.date)
    assert.equal(form.data.content, '')
    form.onContentInput({ detail: { value: '补在照片发生当天' } })
    await tapMomentsControl(form, formControl(form, 'onSubmit'))
    assert.equal(h.posts.length, 1)
    assert.equal(h.posts[0].momentDate, h.date)
    assert.equal(text(formControl(form, 'onReturnAfterSave')).trim(), '返回照片当天')
    assert.ok(h.draftClears.length && h.draftClears.every(([, , , id]) => id === 'new-request'))
    const nativeReturn = form.navigateComposeReturn.bind(form)
    form.navigateComposeReturn = async () => { throw new Error('合成原生返回失败') }
    await tapMomentsControl(form, formControl(form, 'onReturnAfterSave'))
    assert.equal(text(formControl(form, 'onReturnAfterSave')).trim(), '重试返回')
    assert.equal(h.dayReads.length, 1)
    version++
    h.days.push({ ...original, id: 'round413-added', content: h.posts[0].content, hasPhoto: true,
      images: ['https://fixture.invalid/round413-added.jpg'] })
    form.navigateComposeReturn = nativeReturn
    await tapMomentsControl(form, formControl(form, 'onReturnAfterSave'))
    await h.foreground
    assertPosition()
    assert.equal(h.dayReads.length, 2)
    assert.ok(control('onRetryAlbumDay'))
    await tap('onRetryAlbumDay')
    assertPosition()
    assert.ok(control('onOpenAlbumDayEntry', 'data-id', 'round413-added'))
    assert.equal(h.posts.length, 1)
    assert.deepEqual(h.dayReads.map(read => read.dayMemoryDate), [h.date, h.date, h.date])
    console.log(`第413轮 ${h.date}：取消保持第 2 张和照片筛选，版本 ${version - 1} → ${version} 后补读失败可重试，发布 ${h.posts.length} 次`)
  } finally {
    list.onUnload()
  }
}

cases['第437轮：取消月回顾原生看图保留签链，真实失败只提示一次且可重试'] = async () => {
  const photo = 'cloud://fixture/round437.jpg'
  const url = 'https://example.invalid/round437.jpg?sign=one'
  const signed = new Map([[photo, url]])
  const invalidated = [], launches = [], signedReads = []
  const h = scenario({ recordsBySpace: { space: [{ ...preview('round437'), images: [photo] }] },
    peekCachedUrl: id => signed.get(id),
    invalidateCachedUrl(id) { invalidated.push(id); signed.delete(id) },
    async resolveCloudUrls(ids) {
      signedReads.push([...ids])
      signed.set(photo, url)
      return { [photo]: url }
    },
    onPreviewImage(options) { launches.push(options) },
  })
  const list = await openRecap(h)
  try {
    const current = () => nodes(renderMoments(list.data)).find(node => node.attr?.bindtap === 'onPreviewRecapPhoto')
    const readsBefore = recapPhotoReads(h)
    const signsBefore = signedReads.length
    const cancel = { errMsg: 'previewImage:fail cancel' }
    await tapMomentsControl(list, current())
    launches[0].fail(cancel)
    launches[0].complete(cancel)
    await tapMomentsControl(list, current())
    launches[1].complete(cancel)
    const afterCancel = { toasts: [...h.toasts], invalidated: [...invalidated], signs: signedReads.length - signsBefore }
    const beforeThird = current()
    await tapMomentsControl(list, beforeThird)
    launches[1].fail(cancel)
    await tapMomentsControl(list, beforeThird)
    assert.equal(launches.length, 3, '迟到取消不能释放当前看图请求')
    const failure = { errMsg: 'previewImage:fail unavailable' }
    launches[2].fail(failure)
    launches[2].complete(failure)
    await tapMomentsControl(list, current())
    launches[3].success({ errMsg: 'previewImage:ok' })
    assert.deepEqual(launches.map(launch => launch.current), [url, url, url, url])
    assert.deepEqual(recapPhotoReads(h), readsBefore)
    console.log(`第437轮月回顾两种取消=${JSON.stringify(afterCancel)}；真失败后原入口重试`)
    assert.deepEqual(afterCancel, { toasts: [], invalidated: [], signs: 0 })
    assert.deepEqual(h.toasts, ['照片未能打开，请再点一次'])
    assert.deepEqual(invalidated, [photo])
    assert.equal(signedReads.length - signsBefore, 1)
  } finally {
    list.onUnload()
  }
}

for (const path of ['媒体查找', '当月全部回忆', '月视频关键词搜索']) {
  cases[`第448轮：${path}、视频原文与相册回程`] = async () => {
    const voice = { ...preview('round448-voice'), voices: [{ fileID: 'cloud://fixture/voice.mp3', duration: 5 }] }
    const video = (id, month) => ({ ...preview(id), momentDate: `2026-${month}-19`, images: [],
      videos: [`https://fixture.invalid/${id}.mp4`] })
    const november = video('round448-november', 11)
    const october = video('round448-october', 10)
    const records = [voice, november, october]
    const reads = []
    let failVideo = true
    const h = scenario({ recordsBySpace: { space: records }, followBackLifecycle: true,
      resolveCloudUrls: async ids => Object.fromEntries(ids.map(id => [id, id])),
      async readMonthPage({ year, month, mediaFilter, keyword, recapPreview, limit }) {
        if (!recapPreview) reads.push([year, month, mediaFilter, keyword])
        if (!recapPreview && month === 10 && mediaFilter === 'video' && failVideo) throw new Error('合成视频列表断线')
        const items = (month === 11 ? (recapPreview ? [voice] : [voice, november]) : [october])
          .filter(item => (!mediaFilter || (mediaFilter === 'voice' ? item.voices : item.videos)) &&
            (!keyword || item.content.includes(keyword)))
        return { items: items.slice(0, limit), total: items.length, hasMore: false, timelineVersion: 1 }
      },
      async readNeighbors() { return { index: 1, total: 1, timelineVersion: 1 } },
    })
    const list = await openRecap(h)
    const frame = () => [
      ...nodes(renderMoments(list.data)),
      ...(list.data.embeddedMapActivated && list.embeddedMap ? nodes(renderEmbeddedMap({ ...list.embeddedMap.data, ...list.embeddedMap.properties })) : []),
    ]
    const control = (handler, attrs = {}) => frame().find(node => (node.attr?.bindtap ?? node.attr?.bindconfirm) === handler &&
      Object.entries(attrs).every(([key, value]) => node.attr[key] === value))
    const tap = (handler, attrs) => tapMomentsControl(list, control(handler, attrs))
    const choice = media => tap('onPickTimelineMedia', { 'data-media': media })
    const openOriginal = async id => {
      await tap('onTapScene', { 'data-id': id })
      const navigation = h.navigations.at(-1)
      const channel = new EventEmitter()
      for (const [event, handler] of Object.entries(navigation.events)) channel.on(event, handler)
      navigation.success({ eventChannel: channel })
      const detail = await h.openDetail(navigation.url, channel)
      await tick()
      assert.equal(detail.data.item?.id, id)
      return detail
    }
    try {
      list.onPageScroll({ scrollTop: 448 })
      if (path === '当月全部回忆') {
        await tap('onOpenRecap')
        await choice('voice')
      } else if (path === '媒体查找') {
        await tap('onToggleRecapMediaLookup')
        assert.equal(text(control('onOpenRecapMedia')), '查找视频')
        await tap('onOpenRecapMedia')
        await choice('voice')
      } else {
        await tap('onOpenRecapVoices')
      }
      let start = reads.length
      await choice('video')
      assert.deepEqual(reads.slice(start), [[2026, 11, 'video', undefined]])
      assert.ok(control('onTapScene', { 'data-id': november.id }))
      if (path === '月视频关键词搜索') {
        const input = frame().find(node => node.attr?.bindinput === 'onSearchInput')
        list[input.attr.bindinput]({ detail: { value: 'november' } })
        await tap('onSearchConfirm')
        await tick()
        list.onPageScroll({ scrollTop: 448 })
        const detail = await openOriginal(november.id)
        const back = nodes(renderDetail(detail.data)).find(node => node.attr?.bindtap === 'onReturnToFilteredTimeline')
        console.log(`第448轮 ${path}：明确返搜索入口=${Number(Boolean(back))}，邻条范围=${JSON.stringify(h.neighborReads)}`)
        assert.deepEqual(h.neighborReads, [[november.id, { keyword: 'november', year: 2026, month: 11, mediaFilter: 'video' }]])
        assert.ok(back, JSON.stringify({ url: h.navigations.at(-1).url, searchReturn: detail.data.canReturnToSearchResults,
          scope: detail.data.recapMediaScope, found: detail.data.found, system: detail.data.item?.isSystem, error: detail.data.loadError }))
        start = reads.length
        await tapMomentsControl(detail, back)
        await h.foreground
        await tick()
        assert.deepEqual([list.data.submittedKeyword, list.data.dateMonth, list.data.mediaFilter, h.restoredScroll.at(-1)],
          ['november', 11, 'video', 448])
        assert.equal(reads.length, start)
        return
      }
      if (path === '媒体查找') {
        await choice('voice')
        await choice('video')
        assert.deepEqual(reads.slice(start), ['video', 'voice', 'video'].map(media => [2026, 11, media, undefined]))
      }
      start = reads.length
      await tap('onStepTimelineMonth', { 'data-month-offset': -1 })
      const failedReturn = control('onReturnToRecapAlbum')?.attr['data-month-key']
      assert.match(text(control('onRetry')), /重试/)
      failVideo = false
      await tap('onRetry')
      list.onPageScroll({ scrollTop: 348 })
      const detail = await openOriginal(october.id)
      const back = nodes(renderDetail(detail.data)).find(node => node.attr?.bindtap === 'onReturnToRecapMediaList')
      console.log(`第448轮 ${path}：切换=1 点按/1 读取，失败返回=${failedReturn ?? '无'}，原文返回=${Number(Boolean(back))}`)
      assert.deepEqual(reads.slice(start), [[2026, 10, 'video', undefined], [2026, 10, 'video', undefined]])
      assert.deepEqual(h.neighborReads, [[october.id, { year: 2026, month: 10, mediaFilter: 'video' }]])
      assert.equal(failedReturn, '2026-10')
      assert.ok(back)
      await tapMomentsControl(detail, back)
      await h.foreground
      await tick()
      assert.equal(reads.length, start + 2)
      assert.deepEqual([list.data.dateMonth, list.data.mediaFilter, h.restoredScroll.at(-1)], [10, 'video', 348])
      await tap('onReturnToRecapAlbum')
      await tick()
      await new Promise(resolve => setTimeout(resolve, 0))
      assert.deepEqual([list.data.viewMode, list.data.recapMonth, h.restoredScroll.at(-1)], ['recap', 10, 0])
    } finally {
      list.onUnload()
    }
  }
}

cases['第453轮：月相册当天切回同月列表后保留相册回程'] = async () => {
  const reads = []
  const h = recapDayFixture({ recordedDays: true, readDay: recapDayResponse, readTimeline(payload, records) {
    const { year, month, momentDate } = payload
    if (year && month) reads.push([year, month, momentDate])
    const items = records.filter(item => !momentDate || item.momentDate === momentDate)
    return { ok: true, data: { items, total: items.length, hasMore: false, timelineVersion: 7 } }
  } })
  const list = await openRecap(h)
  const control = (handler, date) => recapDayControl(list, handler, date)
  try {
    await tapMomentsControl(list, control('onToggleRecapDay', h.date))
    list.onPageScroll({ scrollTop: 510 })
    await tapMomentsControl(list, control('onOpenRecapDayTimeline', h.date))
    await tick()
    assert.deepEqual(reads, [[2026, 11, h.date]])
    const month = control('onShowTimelineDayMonth')
    assert.ok(month, '回顾当天时间线应提供查看本月入口')
    await tapMomentsControl(list, month)
    assert.deepEqual(reads, [[2026, 11, h.date], [2026, 11, undefined]])
    assert.equal(list.data.dateDay, '')
    assert.equal(list.data.total, h.days.length)
    await tapMomentsControl(list, control('onReturnToRecapAlbum'))
    await new Promise(resolve => setTimeout(resolve, 20))
    assert.deepEqual([list.data.viewMode, list.data.recapDayPanel?.date, h.restoredScroll.at(-1)], ['recap', h.date, 510])
    assert.equal(h.dayReads.length, 1)
  } finally {
    list.onUnload()
  }
}

async function round457MonthAlbum() {
  const images = ['https://fixture.invalid/457-a.jpg', 'https://fixture.invalid/457-b.jpg', 'https://fixture.invalid/457-c.jpg']
  const record = { ...preview('round457-album'), kind: 'post', images }
  const launches = []
  const h = scenario({ recordsBySpace: { space: [record] }, followBackLifecycle: true,
    onPreviewImage: options => launches.push(options),
  })
  const list = await openRecap(h)
  const frame = () => nodes(renderMoments(list.data))
  const button = (handler, predicate = () => true) => frame().find(node =>
    node.attr?.bindtap === handler && predicate(node.attr))
  const image = () => frame().find(node => withClass(node, 'album-viewer__image'))
  await tapMomentsControl(list, recapDiaryPhoto(list, record.id))
  const step = offset => tapMomentsControl(list, button('onStepAlbumPhoto', attrs => attrs['data-step'] === offset))
  const openOriginal = async () => {
    list.onPageScroll({ scrollTop: 457 })
    await tapMomentsControl(list, button('onOpenAlbumOriginal'))
    const navigation = h.navigations.at(-1)
    const channel = new EventEmitter()
    for (const [name, listener] of Object.entries(navigation.events)) channel.on(name, listener)
    navigation.success({ eventChannel: channel })
    const detail = await h.openDetail(navigation.url, channel)
    assert.equal(detail.data.item?.id, record.id)
    assert.equal(list.pageVisible, false)
  }
  const back = async () => {
    await h.nativeBack()
    await h.foreground
    assert.equal(h.restoredScroll.at(-1), 457)
  }
  const dispatchImage = (node, binding) => list[node.attr[binding]]({ currentTarget: { dataset: { attempt: node.attr['data-attempt'] } } })
  return { h, list, frame, button, image, step, openOriginal, back, dispatchImage, images, launches }
}

cases['第457轮 月相册翻图并从原文返回时显示当前照片位置'] = async () => {
  const { h, list, frame, button, step, openOriginal, back, images } = await round457MonthAlbum()
  const position = () => frame().find(node => withClass(node, 'album-viewer__position'))
  const monthListReads = () => h.recapCalls.filter(([method, year, month]) => method === 'list' && year === 2026 && month === 11).length
  const readsBefore = monthListReads()
  try {
    const seen = [position() && text(position())]
    await step(1)
    seen.push(position() && text(position()))
    assert.equal(monthListReads() - readsBefore, 0)
    await openOriginal()
    await back()
    assert.equal(list.data.albumViewer.photo.original, images[1])
    seen.push(position() && text(position()))
    assert.equal(monthListReads() - readsBefore, 1, '保留既有的月照片列表返页复查')
    await step(1)
    assert.equal(list.data.albumViewer.photo.original, images[2])
    seen.push(position() && text(position()))
    assert.equal(monthListReads() - readsBefore, 1)
    tapMomentsControl(list, button('onCloseAlbumViewer'))
    assert.equal(position(), undefined)
    await tapMomentsControl(list, button('onReturnToRecapAlbum'))
    assert.deepEqual([list.data.viewMode, list.data.recapMonth], ['recap', 11])
    assert.deepEqual(seen, ['相册第 1 张，共 3 张', '相册第 2 张，共 3 张', '相册第 2 张，共 3 张', '相册第 3 张，共 3 张'])
  } finally {
    list.onUnload()
  }
}

for (const binding of ['bindload', 'binderror']) {
  cases[`第457轮 月相册读原文期间保留当前原图的 ${binding} 回执`] = async () => {
    const { h, list, button, image, step, openOriginal, back, dispatchImage, images, launches } = await round457MonthAlbum()
    try {
      const previousImage = image()
      await step(1)
      const currentImage = image()
      await openOriginal()
      dispatchImage(previousImage, 'bindload')
      dispatchImage(previousImage, 'binderror')
      assert.equal(list.data.albumViewer.state, 'loading')
      dispatchImage(currentImage, binding)
      await back()
      assert.equal(list.data.albumViewer.photo.original, images[1])
      const zoom = () => button('onPreviewAlbumPhoto')
      if (binding === 'binderror') {
        const retry = button('onRetryAlbumPhoto')
        assert.ok(retry, '回程应显示原图重试入口')
        await tapMomentsControl(list, retry)
        dispatchImage(currentImage, 'binderror')
        assert.equal(list.data.albumViewer.state, 'loading')
        dispatchImage(image(), 'bindload')
      }
      assert.equal(zoom().attr.disabled, false, '回程可以放大已加载原图')
      await tapMomentsControl(list, binding === 'bindload' ? image() : zoom())
      assert.deepEqual(launches.map(({ current }) => current), [images[1]])
      assert.deepEqual(h.detailReads, ['round457-album'])
    } finally {
      list.onUnload()
    }
  }
}

for (const role of ['A', 'B']) {
  cases[`第465批：本月主调跨月续看并返回所选月回顾 · ${role}`] = async () => {
    const records = [
      { ...preview('november-trip'), tag: 'travel' },
      { ...preview('october-trip'), images: [], tag: 'travel', authorRole: 'B', momentDate: '2026-10-20' },
      { ...preview('october-daily'), tag: 'daily', momentDate: '2026-10-21' },
    ]
    const reads = []
    const h = scenario({ recordsBySpace: { space: records }, recapStatsResponse: () => ({ topTag: 'travel' }),
      followBackLifecycle: true,
      async readMonthPage({ year, month, tag, limit, recapPreview }) {
        if (!recapPreview) reads.push([year, month, tag])
        const prefix = `${year}-${String(month).padStart(2, '0')}`
        const items = records.filter(item => item.momentDate.startsWith(prefix) && (!tag || tag === item.tag))
        return { items: items.slice(0, limit), total: items.length, hasMore: false }
      },
    })
    h.switchSpace('space', role)
    const list = await openRecap(h)
    const control = (binding, offset) => nodes(renderMoments(list.data)).find(node => node.attr?.bindtap === binding &&
      (offset === undefined || node.attr['data-month-offset'] === offset))
    try {
      tapMomentsControl(list, control('onOpenRecapTopTag'))
      await tick()
      assert.deepEqual(reads, [[2026, 11, 'travel']])
      const previous = control('onStepTimelineMonth', -1)
      console.log(`第465批 本月主调内切到上月的按钮 ${Number(Boolean(previous))} 个`)
      assert.ok(previous)
      await tapMomentsControl(list, previous)
      await tapMomentsControl(list, previous)
      assert.deepEqual(reads, [[2026, 11, 'travel'], [2026, 10, 'travel']])
      assert.deepEqual(Array.from(list.rawMoments, item => item.id), ['october-trip'])
      assert.ok(control('onStepTimelineMonth', 1))
      list.onPageScroll({ scrollTop: 320 })
      const story = nodes(renderMoments(list.data)).find(node => node.attr?.bindtap === 'onTapScene' &&
        node.attr['data-id'] === 'october-trip')
      tapMomentsControl(list, story)
      const navigation = h.navigations.at(-1)
      const channel = new EventEmitter()
      for (const [event, handler] of Object.entries(navigation.events)) channel.on(event, handler)
      navigation.success({ eventChannel: channel })
      const detail = await h.openDetail(navigation.url, channel)
      assert.equal(detail.data.item?.id, 'october-trip')
      await h.nativeBack()
      await h.foreground
      await tick()
      assert.deepEqual([list.data.dateMonth, list.data.filterTag, h.restoredScroll.at(-1)], [10, 'travel', 320])
      assert.deepEqual(reads, [[2026, 11, 'travel'], [2026, 10, 'travel']])
      tapMomentsControl(list, control('onReturnToRecapAlbum'))
      await tick()
      assert.deepEqual([list.data.viewMode, list.data.recapYear, list.data.recapMonth], ['recap', 2026, 10])
    } finally {
      list.onUnload()
    }
  }
}

cases['第466批：从上月找日、连看照片和原文，退出整页后续看'] = async () => {
  const images = ['https://fixture.invalid/466-a.jpg', 'https://fixture.invalid/466-b.jpg', 'https://fixture.invalid/466-c.jpg']
  const h = recapDayFixture({ now: '2026-12-03T09:00:00Z', recordedDays: true,
    readTimeline({ mediaFilter }, items) {
      const matches = mediaFilter === 'image' ? items.filter(item => item.images.length) : items
      return { ok: true, data: { items: matches, total: matches.length, hasMore: false, timelineVersion: 7 } }
    },
  })
  const record = h.days.find(item => item.id === 'a1')
  const partner = h.days.find(item => item.id === 'b1')
  record.images = images
  const button = (list, handler, predicate = () => true) => nodes(renderMoments(list.data)).find(node =>
    node.attr?.bindtap === handler && predicate(node.attr))
  const openLastMonth = async () => {
    const list = await openRecap(h)
    const previousMonth = button(list, 'onStepRecapAlbum', a => a['data-step'] === -1)
    await tapMomentsControl(list, previousMonth)
    assert.equal(list.data.recapMonth, 11)
    return list
  }
  const list = await openLastMonth()
  await tapMomentsControl(list, recapDiaryPhoto(list, record.id))
  await tapMomentsControl(list, button(list, 'onStepAlbumPhoto', a => a['data-step'] === 1))
  await tapMomentsControl(list, button(list, 'onOpenAlbumDay'))
  assert.equal(list.data.albumDayPanel?.date, record.momentDate)
  await tapMomentsControl(list, button(list, 'onOpenAlbumDayEntry', a => a['data-id'] === partner.id))
  const navigation = h.navigations.at(-1)
  const channel = new EventEmitter()
  for (const [event, handler] of Object.entries(navigation.events)) channel.on(event, handler)
  navigation.success({ eventChannel: channel })
  const detail = await h.openDetail(navigation.url, channel)
  assert.equal(detail.data.item?.id, partner.id)
  await h.nativeBack()
  await h.foreground
  await tapMomentsControl(list, button(list, 'onCloseAlbumDay'))
  assert.equal(list.data.albumViewer?.photo.original, images[1])
  await tapMomentsControl(list, button(list, 'onCloseAlbumViewer'))
  await tapMomentsControl(list, button(list, 'onReturnToRecapAlbum'))
  list.onHide()
  list.onUnload()

  const reopened = await openLastMonth()
  try {
    const existingAlbumButton = button(reopened, 'onOpenRecapPhotos')
    assert.ok(existingAlbumButton)
    const monthListReads = () => h.cloudReads.filter(({ action, payload }) => action === 'listMoments' &&
      payload.month === 11 && payload.mediaFilter === 'image').length
    const before = monthListReads()
    await tapMomentsControl(reopened, existingAlbumButton)
    const after = monthListReads()
    console.log(`第466批重新进入相册后点按=1，命中上次照片=${Number(reopened.data.albumViewer?.photo.original === images[1])}，当月列表读取=${after - before}`)
    assert.equal(reopened.data.albumViewer?.photo.original, images[1], '重开后一次点按恢复精确照片')
    assert.match(text(existingAlbumButton), /接着看/)
    assert.equal(after - before, 1)
    await tapMomentsControl(reopened, button(reopened, 'onStepAlbumPhoto', a => a['data-step'] === 1))
    assert.equal(reopened.data.albumViewer?.photo.original, images[2])
  } finally {
    reopened.onUnload()
  }

  h.switchSpace('space', 'A', 'another-account')
  const otherAccount = await openLastMonth()
  try {
    const photos = button(otherAccount, 'onOpenRecapPhotos')
    assert.match(text(photos), /整月照片列表/)
    await tapMomentsControl(otherAccount, photos)
    assert.equal(otherAccount.data.albumViewer, null)
  } finally {
    otherAccount.onUnload()
  }

  h.switchSpace('space', 'A', 'author')
  record.images = [images[0]]
  const missing = await openLastMonth()
  try {
    const photos = button(missing, 'onOpenRecapPhotos')
    assert.match(text(photos), /接着看/)
    await tapMomentsControl(missing, photos)
    assert.equal(missing.data.albumViewer, null)
    assert.deepEqual(visibleAlbumPhotos(missing).map(photo => photo.original), [images[0]])
    await tapMomentsControl(missing, button(missing, 'onReturnToRecapAlbum'))
    await tick()
    assert.match(text(button(missing, 'onOpenRecapPhotos')), /整月照片列表/)
  } finally {
    missing.onUnload()
  }
}

cases['第466批：从月回顾按伴侣查找跨月并从原文回到所选月'] = async () => {
  const records = [
    { ...preview('466-my-oct'), momentDate: '2026-10-20', images: [] },
    { ...preview('466-partner-oct'), momentDate: '2026-10-20', authorRole: 'B', images: [] },
    { ...preview('466-partner-nov'), authorRole: 'B', images: [] },
  ]
  const reads = []
  const h = scenario({ recordsBySpace: { space: records }, followBackLifecycle: true,
    recapStatsResponse: () => ({ countA: 1, countB: 1 }),
    async readMonthPage({ year, month, authorFilter, recapPreview }) {
      if (!recapPreview) reads.push([year, month, authorFilter])
      const items = records.filter(item => Number(item.momentDate.slice(5, 7)) === month &&
        (!authorFilter || item.authorRole === 'B'))
      return { items, total: items.length, hasMore: false }
    },
  })
  const list = await openRecap(h)
  const control = (handler, key, value) => nodes(renderMoments(list.data)).find(node =>
    node.attr?.bindtap === handler && (!key || node.attr[key] === value))
  try {
    await tapMomentsControl(list, control('onOpenRecapAuthor', 'data-author', 'partner'))
    await tick()
    await tapMomentsControl(list, control('onStepTimelineMonth', 'data-month-offset', -1))
    await tick()
    assert.deepEqual(Array.from(list.rawMoments, ({ id }) => id), ['466-partner-oct'])
    list.onPageScroll({ scrollTop: 320 })
    tapMomentsControl(list, control('onTapScene', 'data-id', '466-partner-oct'))
    const navigation = h.navigations.at(-1)
    const channel = new EventEmitter()
    for (const [event, handler] of Object.entries(navigation.events)) channel.on(event, handler)
    navigation.success({ eventChannel: channel })
    assert.equal((await h.openDetail(navigation.url, channel)).data.item?.id, '466-partner-oct')
    await h.nativeBack()
    await h.foreground
    await tick()
    assert.deepEqual([list.data.dateMonth, list.data.authorFilter, h.restoredScroll.at(-1)], [10, 'partner', 320])
    assert.deepEqual(reads, [[2026, 11, 'partner'], [2026, 10, 'partner']])
    const returnControl = control('onReturnToRecapAlbum')
    console.log(`第466批作者跨月读完原文，返回所选月入口=${Number(Boolean(returnControl))}`)
    assert.ok(returnControl)
    await tapMomentsControl(list, returnControl)
    assert.deepEqual([list.data.viewMode, list.data.recapMonth], ['recap', 10])
  } finally {
    list.onUnload()
  }
}

cases['第467批：同一合成上月从首屏看照片、找日期及空月'] = async () => {
  const photo = 'https://fixture.invalid/467-first.jpg'
  const h = recapDayFixture({ now: '2026-12-03T09:00:00Z', recordedDays: true,
    readDay({ dayMemoryDate }, days) {
      return { ok: true, data: { matchedDate: dayMemoryDate, timelineVersion: 7,
        items: days.filter(item => item.momentDate === dayMemoryDate), hasMore: false } }
    },
  })
  for (const record of h.days) record.hasVoice = false
  const record = h.days.find(item => item.id === 'a1')
  record.images = [photo]
  const open = async () => {
    const list = await openRecap(h)
    const frame = () => [
      ...nodes(renderMoments(list.data)),
      ...(list.data.embeddedMapActivated && list.embeddedMap ? nodes(renderEmbeddedMap({ ...list.embeddedMap.data, ...list.embeddedMap.properties })) : []),
    ]
    const control = (handler, matches = () => true) => frame().find(node =>
      node.attr?.bindtap === handler && matches(node.attr))
    const previous = () => control('onStepRecapAlbum', a => a['data-step'] === -1)
    const names = ['onStepRecapAlbum', 'onToggleRecapDetails', 'onTapRecapPreviewImage', 'onOpenRecapPhotos',
      'onToggleRecapDay', 'onToggleRecapMediaLookup', 'onTapRecapSameDay']
    const order = () => frame().map(node => node.attr?.bindtap).filter((handler, i, all) =>
      names.includes(handler) && all.indexOf(handler) === i)
    const tap = async node => { await tapMomentsControl(list, node); await tick() }
    const targetDay = () => control('onToggleRecapDay', a => a['data-date'] === h.date)
    return { list, frame, control, previous, order, tap, targetDay }
  }
  const mixed = await open()
  try {
    assert.equal(mixed.list.data.recapMonth, 12)
    await mixed.tap(mixed.previous())
    assert.equal(mixed.list.data.recapMonth, 11)
    const mixedOrder = mixed.order()
    console.log(`第467批混合月控件顺序 ${mixedOrder.join(' → ')}`)
    assert.deepEqual(mixedOrder.slice(0, 2), ['onStepRecapAlbum', 'onToggleRecapDetails'])
    assert.ok(mixedOrder.includes('onOpenRecapPhotos'))
    assert.ok(mixedOrder.includes('onTapRecapPreviewImage'))
    assert.ok(mixedOrder.includes('onTapRecapSameDay'))
    assert.equal(mixed.control('onTapAlbumPhoto'), undefined)
    await mixed.tap(recapDiaryPhoto(mixed.list, record.id))
    assert.equal(mixed.list.data.albumViewer?.photo.original, photo)
    await mixed.tap(mixed.control('onCloseAlbumViewer'))
    const returnToMonth = mixed.control('onReturnToRecapAlbum')
    if (returnToMonth) await mixed.tap(returnToMonth)
    assert.equal(mixed.list.data.viewMode, 'recap')
    openRecapDetails(mixed.list)
    await mixed.tap(mixed.targetDay())
    assert.equal(mixed.list.data.recapDayPanel?.date, h.date)
    assert.ok(mixed.control('onOpenRecapDayEntry', a => a['data-id'] === 'b1'))
    assert.equal(h.navigations.length, 0)
    console.log('第467批混合月 从回顾入口点按至首图=3，至指定日=3，页面跳转各=0；从已选月各=1')
    await mixed.tap(mixed.previous())
    assert.equal(mixed.list.data.recapMonth, 10)
    assert.match(text(renderMoments(mixed.list.data)), /这个月还很安静/)
    const empty = mixed.frame().find(node => withClass(node, 'recap-empty'))
    assert.equal(nodes(empty).filter(node => node.attr?.bindtap === 'onTapRecapCompose').length, 1)
    assert.ok(!mixed.targetDay() && !mixed.control('onOpenRecapPhotos') && !mixed.control('onToggleRecapMediaLookup'))
    console.log('第467批空月 照片／日期／媒体查找入口=0，补记=1')
  } finally {
    mixed.list.onUnload()
  }

  record.images = []
  h.switchSpace('space', 'A', 'text-only')
  const textOnly = await open()
  try {
    await textOnly.tap(textOnly.previous())
    assert.equal(textOnly.list.data.recapMonth, 11)
    const textOrder = textOnly.order()
    console.log(`第467批纯文字月控件顺序 ${textOrder.join(' → ')}`)
    assert.deepEqual(textOrder.slice(0, 2), ['onStepRecapAlbum', 'onToggleRecapDetails'])
    assert.ok(textOrder.includes('onTapRecapSameDay'))
    assert.ok(!textOnly.control('onTapRecapPreviewImage') && !textOnly.control('onPreviewRecapPhoto'))
    await textOnly.tap(textOnly.targetDay())
    assert.ok(textOnly.control('onOpenRecapDayEntry', a => a['data-id'] === 'b1'))
    assert.equal(h.navigations.length, 0)
    console.log('第467批纯文字月 从回顾入口点按至指定日=3、页面跳转=0，首图及本页照片入口=0')
  } finally {
    textOnly.list.onUnload()
  }
}

cases['第481批 从一天的原文回去，就地连看前后有回忆的日期'] = async () => {
  const older = '2026-11-19'
  const newer = '2026-11-21'
  let failOlder = true
  const h = recapDayFixture({ recordedDays: true, readDay({ dayMemoryDate }, days) {
    if (dayMemoryDate === older && failOlder) {
      failOlder = false
      return { ok: false, error: '合成读取失败' }
    }
    return { ok: true, data: { matchedDate: dayMemoryDate, timelineVersion: 7,
      items: days.filter(item => item.momentDate === dayMemoryDate), hasMore: false } }
  } })
  h.days.find(item => item.id === 'previous-date').authorRole = 'B'
  const list = await openRecap(h)
  const control = (handler, match = () => true) => nodes(renderMoments(list.data)).find(node =>
    node.attr?.bindtap === handler && match(node.attr))
  const day = date => control('onToggleRecapDay', a => a['data-date'] === date)
  const adjacent = date => control('onStepRecapDay', a => a['data-date'] === date)
  const indexTarget = () => nodes(renderMoments(list.data)).find(node => withClass(node, 'recap-details')).attr.scrollIntoView
  const openOriginal = async (id, top) => {
    list.onPageScroll({ scrollTop: top })
    const reads = h.dayReads.length
    tapMomentsControl(list, control('onOpenRecapDayEntry', a => a['data-id'] === id))
    const nav = h.navigations.at(-1)
    const channel = new EventEmitter()
    for (const [name, listener] of Object.entries(nav.events)) channel.on(name, listener)
    const opening = h.openDetail(nav.url, channel)
    nav.success({ eventChannel: channel })
    assert.equal((await opening).data.item.id, id)
    await h.nativeBack()
    await h.foreground
    await tick()
    assert.equal(h.restoredScroll.at(-1), top)
    assert.equal(h.dayReads.length, reads)
  }
  try {
    assert.equal(adjacent(older), undefined)
    await tapMomentsControl(list, day(h.date))
    await openOriginal('b1', 640)
    const goOlder = adjacent(older)
    const goNewer = adjacent(newer)
    const recentScrolls = h.restoredScroll.length
    await tapMomentsControl(list, goOlder || day(older))
    await tick()
    assert.deepEqual(h.restoredScroll.slice(recentScrolls), [])
    assert.equal(indexTarget(), `recap-day-${older}`)
    console.log(`第481批从当天原文列表末尾可就地往前=${Number(Boolean(goOlder))}、往后=${Number(Boolean(goNewer))}；抽屉定位=${indexTarget()}`)
    assert.equal(list.data.recapDayPanel.state, 'failed')
    await tapMomentsControl(list, control('onRetryRecapDay'))
    await openOriginal('previous-date', 700)
    if (goNewer) await tapMomentsControl(list, goNewer)
    assert.deepEqual(h.dayReads.map(read => read.dayMemoryDate), [h.date, older, older])
    assert.ok(goOlder && goNewer)
    assert.equal(adjacent(older), undefined)
    await tapMomentsControl(list, adjacent(h.date))
    assert.equal(indexTarget(), `recap-day-${h.date}`)
    await tapMomentsControl(list, adjacent(newer))
    assert.equal(indexTarget(), `recap-day-${newer}`)
    assert.equal(adjacent(newer), undefined)
    assert.equal(list.data.recapDayPanel.date, newer)
    assert.deepEqual(h.dayReads.map(read => read.dayMemoryDate), [h.date, older, older, h.date, newer])
    assert.deepEqual(h.restoredScroll, [640, 700])
    assert.equal(h.navigations.length, 2)
    console.log('第481批三次原位切日=3 次按日读取、3 次定位、0 次跳页；两次原文返位=640/700 px、额外按日读取=0；失败手动重试=1 次读取')
  } finally {
    list.onUnload()
  }
}

cases['第481批 补记打开期间迟到的日期控件不切日，失败后可正常切'] = async () => {
  const older = '2026-11-19'
  const h = recapDayFixture({ recordedDays: true, readDay({ dayMemoryDate }, days) {
    return { ok: true, data: { matchedDate: dayMemoryDate, timelineVersion: 7,
      items: days.filter(item => item.momentDate === dayMemoryDate), hasMore: false } }
  } })
  const list = await openRecap(h)
  const control = (handler, date) => nodes(renderMoments(list.data)).find(node =>
    node.attr?.bindtap === handler && node.attr['data-date'] === date)
  try {
    await tapMomentsControl(list, control('onToggleRecapDay', h.date))
    const stale = control('onToggleRecapDay', older)
    const staleAdjacent = control('onStepRecapDay', older)
    const staleCollapse = control('onToggleRecapDay', h.date)
    tapMomentsControl(list, control('onComposeRecapDay', h.date))
    assert.match(h.navigations.at(-1).url, /anniversaryDateDraft=/)
    const reads = h.dayReads.length
    await tapMomentsControl(list, stale)
    const wrongReads = h.dayReads.length - reads
    console.log(`第481批补记导航期间旧日期控件额外读取=${wrongReads}`)
    await tapMomentsControl(list, staleAdjacent)
    await tapMomentsControl(list, staleCollapse)
    assert.equal(h.dayReads.length, reads)
    assert.deepEqual(h.restoredScroll, [])
    assert.equal(list.data.recapDayPanel.date, h.date)
    h.navigations.at(-1).fail()
    assert.equal(wrongReads, 0)
    assert.equal(list.data.recapDayPanel.date, h.date)
    await tapMomentsControl(list, control('onToggleRecapDay', older))
    assert.equal(list.data.recapDayPanel.date, older)
    assert.equal(h.dayReads.length - reads, 1)
    console.log('第481批补记导航期间旧相邻控件读取=0、旧收起误切=0；失败后当前日期控件读取=1')
  } finally {
    list.onUnload()
  }
}

cases['整改 T2 月回顾仅历史地名，新旧云均可打开当月对应回忆'] = async () => {
  for (const legacy of [false, true]) {
    const location = { name: ' 合成旧站 ', latitude: null, longitude: null }
    const history = { ...preview('historical'), kind: 'post', location }
    const unrelated = { ...preview('unrelated'), kind: 'post', location: null }
    const records = [history, unrelated]
    const place = { key: 'name:合成旧站', name: '合成旧站', count: 1 }
    const h = scenario({ recordsBySpace: { space: records }, async invokeCloud(action, payload) {
      const ok = data => ({ ok: true, data })
      if (action === 'getOnThisDay') return ok([])
      if (payload.recapOldestYear) return ok({ oldestYear: 2026 })
      const month = payload.month === 11 ? records : []
      if (action === 'getMomentsStats') return ok({ year: payload.year, month: payload.month,
        total: month.length, countA: month.length, countB: 0, placeCount: month.length ? 1 : 0,
        ...(legacy ? {} : { mappedPlaceCount: 0, historicalPlaces: month.length ? [place] : [] }),
      })
      assert.equal(action, 'listMoments')
      if (legacy && payload.locationKey) return { ok: false, error: '地点无效' }
      const items = payload.locationKey ? [history] : month
      return ok({ items, total: items.length, hasMore: false })
    } })
    const list = await openRecap(h)
    const frame = () => [
      ...nodes(renderMoments(list.data)),
      ...(list.data.embeddedMapActivated && list.embeddedMap ? nodes(renderEmbeddedMap({ ...list.embeddedMap.data, ...list.embeddedMap.properties })) : []),
    ]
    const control = handler => frame().find(node => node.attr?.bindtap === handler)
    try {
      assert.equal(text(control('onOpenRecap')), '查看当月全部回忆 →')
      const picker = frame().find(node => node.attr?.bindchange === 'onPickRecapMonthTitle')
      assert.equal(picker.tag, 'wx-picker')
      assert.equal(picker.attr.value, '2026-11')
      const choose = async value => {
        const title = frame().find(node => node.attr?.bindchange === 'onPickRecapMonthTitle')
        await list[title.attr.bindchange]({ currentTarget: { dataset: { monthKey: title.attr['data-month-key'], revision: title.attr['data-revision'] } }, detail: { value } })
        await tick()
        assert.deepEqual([list.data.recapYear, list.data.recapMonth], value.split('-').map(Number))
      }
      await choose('2026-10')
      await choose('2026-11')
      if (legacy) {
        const scrolls = h.restoredScroll.length
        await tapMomentsControl(list, control('onOpenRecapMap'))
        await tick()
        assert.equal(frame().find(node => withClass(node, 'recap-details')).attr.scrollIntoView, 'recap-historical-places')
        assert.equal(h.restoredScroll.length, scrolls)
      }
      assert.equal(control('onOpenRecapMap'), undefined)
      assert.equal(h.navigations.length, 0)
      assert.match(text(control('onOpenRecapHistoricalPlace')), /合成旧站/)
      await tapMomentsControl(list, control('onOpenRecapHistoricalPlace'))
      await tick()
      assert.deepEqual(Array.from(list.rawMoments, item => item.id), ['historical'])
      assert.deepEqual([list.data.dateYear, list.data.dateMonth, list.data.locationKey], [2026, 11, place.key])
      tapMomentsControl(list, control('onReturnToRecapAlbum'))
      await tick()
      assert.equal(list.data.recapMonth, 11)
      console.log(`T2 ${legacy ? '旧云' : '当前云'}历史地点，空地图跳转=${h.navigations.length}，对应回忆=historical，回程=2026-11`)
    } finally {
      list.onUnload()
    }
  }
}

cases['整改 T2 模板按旧站名查找叠加正文作者日期并撤销'] = async () => {
  const place = { key: '30.0000,121.0000', name: '新站名', aliases: ['旧站名'], address: '合成地址', count: 2 }
  const record = { ...preview('result'), content: '合成正文中的词', kind: 'post', authorRole: 'B' }
  const reads = []
  const h = scenario({ recordsBySpace: { space: [record] }, readCollections: async () => ({ tags: [], places: [place] }),
    async invokeCloud(action, payload) {
      reads.push({ action, payload })
      if (action === 'getOnThisDay') return { ok: true, data: [] }
      if (payload.recapOldestYear) return { ok: true, data: { oldestYear: 2026 } }
      assert.ok(action === 'listMoments' || action === 'searchMoments')
      return { ok: true, data: { items: [record], total: 1, hasMore: false } }
    } })
  const list = h.openMoments({ filtersOpen: false })
  const frame = () => nodes(renderMoments(list.data))
  const control = (handler, match = () => true, attr = 'bindtap') => frame().find(node => node.attr?.[attr] === handler && match(node.attr))
  const tap = handler => tapMomentsControl(list, control(handler))
  const event = node => ({ currentTarget: { dataset: Object.fromEntries(Object.entries(node.attr)
    .filter(([key]) => key.startsWith('data-')).map(([key, value]) => [key.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase()), value])) } })
  const type = (handler, value, attr = 'bindinput') => list[handler]({ ...event(control(handler, undefined, attr)), detail: { value } })
  try {
    await list.onShow()
    const filterGroup = () => frame().find(node => withClass(node, 'timeline-more-filters'))
    assert.equal(filterGroup(), undefined)
    assert.equal(control('onPickTimelineDay', undefined, 'bindchange'), undefined)
    assert.equal(control('onTimelinePlaceInput', undefined, 'bindinput'), undefined)
    const feedCount = () => reads.filter(r => r.action === 'listMoments' || r.action === 'searchMoments').length
    const beforeFilters = feedCount()
    await tap('onToggleTimelineFilters')
    assert.ok(filterGroup())
    await tapMomentsControl(list, control('onPickTimelineAuthor', a => a['data-author'] === 'partner'))
    await type('onPickTimelineDay', record.momentDate, 'bindchange')
    assert.equal(feedCount(), beforeFilters)
    assert.equal(text(control('onApplyTimelineFilters')), '查看回忆 · 已选 2 项')
    await tap('onApplyTimelineFilters')
    assert.equal(feedCount(), beforeFilters + 1)
    assert.equal(filterGroup(), undefined)
    await type('onSearchInput', '合成正文')
    await type('onSearchConfirm', '合成正文', 'bindconfirm')
    await type('onSearchInput', '尚未提交的词')
    assert.equal(control('onTimelinePlaceInput', undefined, 'bindinput'), undefined)
    await tap('onToggleTimelineFilters')
    assert.equal(frame().filter(node => node.attr?.bindtap === 'onToggleTimelinePlaces').length, 1)
    await tap('onToggleTimelinePlaces')
    assert.ok(control('onTimelinePlaceInput', undefined, 'bindinput'))
    await type('onTimelinePlaceInput', '旧站名')
    await tap('onPickTimelinePlace')
    assert.equal(list.data.locationKey, '')
    await tap('onApplyTimelineFilters')
    const { action, payload } = reads.findLast(read => read.action === 'searchMoments')
    assert.equal(action, 'searchMoments')
    assert.deepEqual([payload.locationKey, payload.authorFilter, payload.momentDate, payload.keyword],
      [place.key, 'partner', record.momentDate, '合成正文'])
    assert.equal(list.data.searchKeyword, '尚未提交的词')
    assert.equal(filterGroup(), undefined)
    assert.ok(frame().some(node => withClass(node, 'timeline-current-conditions')))
    await tap('onUndoTimelineFilters')
    assert.equal(list.data.locationKey, '')
    assert.deepEqual([list.data.searchKeyword, list.data.submittedKeyword, list.data.authorFilter, list.data.dateDay],
      ['尚未提交的词', '合成正文', 'partner', record.momentDate])
  } finally {
    list.onUnload()
  }
}

cases['月日记首屏先读原文，选择年月和详情是独立入口'] = async () => {
  const photo = 'https://example.invalid/december-cover.jpg'
  const record = { ...preview('december-memory'), momentDate: '2026-12-05', content: '窝在沙发上，突然不想出门了。', images: [photo], previewImages: [photo] }
  const h = scenario({ recordsBySpace: { space: [record] } })
  const list = h.openMoments()
  const tree = () => nodes(renderMoments(list.data))
  const find = name => tree().find(node => withClass(node, name))
  try {
    await list.onShow()
    await list[switchView]({ currentTarget: { dataset: { mode: 'recap' } } })
    openRecapDetails(list)
    selectMonth(list, 12)
    await tick()
    const toggle = () => find('recap-details-toggle')
    if (toggle()?.attr.ariaExpanded) await tapMomentsControl(list, toggle())
    assert.equal(toggle()?.attr.ariaExpanded, false)
    assert.equal(find('recap-stats'), undefined)
    assert.equal(find('recap-months'), undefined)
    const album = find('recap-album')
    assert.equal(album?.tag, 'wx-swiper')
    assert.equal(album.attr.hidden, false)
    const cover = nodes(album).find(node => withClass(node, 'recap-cover') && node.attr['data-key'] === '2026-12')
    const media = nodes(cover).find(node => withClass(node, 'recap-cover__media'))
    const reel = media.children.find(node => withClass(node, 'recap-reel-action--on-photo'))
    assert.ok(media.children.some(node => withClass(node, 'recap-cover__image')))
    assert.equal(reel?.attr.catchtap, 'onOpenMemoryReel')
    assert.equal(reel.attr['data-month-key'], '2026-12')
    assert.ok(cover.children.includes(recapCoverOpen(cover)), '整张封面和放映分别是独立按钮')
    const styles = fs.readFileSync('miniprogram/pages/moments/moments.wxss', 'utf8')
    assert.match(styles, /\.view-tabs__indicator\s*\{[^}]*transition:\s*transform /)
    assert.match(styles, /@media\s*\(prefers-reduced-motion: reduce\)\s*\{\s*\.view-tabs__indicator[^}]*transition:\s*none;/)
    assert.match(styles, /\.recap-months\s*\{[^}]*grid-template-columns:\s*repeat\(4, minmax\(0, 1fr\)\);/)
    assert.match(styles, /\.recap-reel-action--on-photo\s*\{[^}]*right:\s*14rpx;\s*bottom:\s*14rpx;/)
    assert.ok(tree().some(node => node.tag === 'wx-picker' && node.attr.bindchange === 'onPickRecapMonthTitle'))
    const diary = find('recap-photo-grid')
    assert.ok(diary)
    const readingOrder = tree().map(node => node.attr?.class?.split(/\s+/) || [])
    assert.ok(readingOrder.findIndex(classes => classes.includes('recap-album')) <
      readingOrder.findIndex(classes => classes.includes('recap-photo-grid')))
    assert.match(text(diary), /2026-12-05.*突然不想出门了/)
    const article = nodes(diary).find(node => node.attr?.bindtap === 'onTapScene')
    const originalPhoto = nodes(diary).find(node => node.attr?.bindtap === 'onTapRecapPreviewImage')
    assert.equal(article?.attr['data-id'], record.id)
    assert.equal(originalPhoto?.attr['data-id'], record.id)
    assert.notEqual(article, originalPhoto)
    const before = [h.recapCalls.length, h.feedCalls.length]
    list.onRetapCurrentTab()
    assert.equal(h.restoredScroll.at(-1), 0)
    assert.deepEqual([list.data.viewMode, list.data.recapYear, list.data.recapMonth], ['recap', 2026, 12])
    await tapMomentsControl(list, tree().find(node => node.attr?.bindtap === 'onOpenRecapPostcard'))
    assert.equal(tree().find(node => node.tag === 'wx-postcard-sheet')?.attr.mode, 'recap')
    list.onCloseRecapPostcard()
    await tapMomentsControl(list, toggle())
    assert.equal(toggle()?.attr.ariaExpanded, true)
    assert.ok(find('recap-stats'))
    assert.equal(tree().find(node => node.tag === 'wx-bottom-sheet' && node.attr.title?.includes('索引'))?.attr.draggable, true)
    assert.equal(nodes(find('recap-months')).filter(node => withClass(node, 'recap-month')).length, 12)
    await tapMomentsControl(list, toggle())
    assert.equal(find('recap-stats'), undefined)
    assert.deepEqual([h.recapCalls.length, h.feedCalls.length], before)
    tapMomentsControl(list, article)
    assert.equal(new URL(h.navigations.at(-1).url, 'https://mini.test').searchParams.get('id'), record.id)
  } finally { list.onUnload() }
}

cases['顶栏四槽位与独立照片墙，视图切换保留照片及筛选状态'] = async () => {
  const photo = 'https://example.invalid/tab-photo.jpg'
  const run = scenario({ feedItems: [{ ...preview('tab-photo', photo), images: [photo] }, preview('tab-text')] })
  const list = run.openMoments()
  const tree = () => nodes(renderMoments(list.data))
  const tabs = () => nodes(tree().find(node => withClass(node, 'view-tabs'))).filter(node => node.attr?.ariaRole === 'tab')
  const visiblePhotoIds = () => Array.from(tree().filter(node => withClass(node, 'photo-album__tile')), node => node.attr['data-id'])
  const selected = () => tabs().find(node => node.attr.ariaSelected)?.attr.ariaLabel
  const tap = label => tapMomentsControl(list, tabs().find(node => node.attr.ariaLabel === label))
  const photoWall = () => tree().find(node => node.attr?.bindtap === 'onTogglePhotoWall')
  const togglePhotoWall = () => tapMomentsControl(list, photoWall())
  try {
    await list.onShow()
    assert.deepEqual(Array.from(tabs(), node => node.attr.ariaLabel), ['时间轴', '足迹', '合辑', '回顾'])
    assert.equal(selected(), '时间轴')
    const before = run.feedCalls.length
    await togglePhotoWall()
    await tick()
    assert.equal(selected(), '时间轴')
    assert.deepEqual([list.data.viewMode, list.data.mediaFilter, list.data.photoAlbumMode], ['timeline', '', true])
    assert.equal(photoWall().attr.ariaPressed, true)
    assert.equal(list.data.hasActiveFilters, false)
    assert.doesNotMatch(text(renderMoments(list.data)), /筛选中的回忆|照片 ×|查看全部回忆/)
    assert.equal(tree().some(node => withClass(node, 'moments-tool__dot')), false)
    assert.equal(tree().some(node => withClass(node, 'moments-context')), false)
    const filters = list.timelineFilterSelection()
    list.onRetapCurrentTab()
    assert.equal(run.restoredScroll.at(-1), 0)
    assert.deepEqual(list.timelineFilterSelection(), filters)
    assert.deepEqual(visiblePhotoIds(), ['tab-photo'])
    assert.equal(run.feedCalls.length, before + 1)
    await tap('足迹')
    await tick()
    assert.equal(list.data.viewMode, 'map')
    assert.equal(selected(), '足迹')
    assert.ok(tree().some(node => withClass(node, 'view-tabs--map')))
    assert.equal(tree().some(node => withClass(node, 'moments-tools')), false)
    const fromMap = run.feedCalls.length
    await tap('时间轴')
    await tick()
    assert.equal(photoWall().attr.ariaPressed, true)
    assert.deepEqual(visiblePhotoIds(), ['tab-photo'])
    assert.equal(run.feedCalls.length, fromMap)
    await togglePhotoWall()
    await tick()
    assert.equal(photoWall().attr.ariaPressed, false)
    assert.deepEqual(visiblePhotoIds(), [])
    assert.deepEqual([list.data.mediaFilter, list.data.photoAlbumMode], ['', false])
    list.applyMomentsContext({ locationKey: '', label: '', dateFilter: { year: 2024 }, mood: 'healing' })
    await list.refresh()
    assert.equal(run.feedCalls.at(-1).year, 2024)
    assert.equal(run.feedCalls.at(-1).month, undefined)
    assert.equal(run.feedCalls.at(-1).mood, 'healing')
    assert.equal(list.data.hasActiveFilters, true)
    assert.equal(list.data.canReturnToRecapAlbum, false)
  } finally { list.onUnload() }
}

cases['B9+P9：月回顾放映脱离无校验 rawMoments，按年月+版本确定分页续卷；仅单向预热 1 个邻月且弱网跳过'] = async () => {
  const queries = []
  let failVol2 = true
  const page1Items = Array.from({ length: 30 }, (_, i) => ({
    id: `m-2026-11-${i + 1}`,
    momentDate: `2026-11-${String(28 - Math.floor(i / 2)).padStart(2, '0')}`,
    createdAt: 1700000000000 - i * 1000,
    content: `第 ${i + 1} 条`,
    images: [`https://example.invalid/11-${i + 1}.jpg`],
  }))
  const page2Items = [{
    id: 'm-2026-11-31',
    momentDate: '2026-11-01',
    createdAt: 1699900000000,
    content: '第 31 条',
    images: ['https://example.invalid/11-31.jpg'],
  }]
  const networkTypes = ['wifi', '3g', 'none', '2g']
  let netIndex = 0
  const scheduled = []
  const h = scenario({
    onRecapWarmupScheduled(run, delay) {
      if (delay === 1500) scheduled.push(run)
    },
    readMonthPage(opts) {
      queries.push(structuredClone(opts))
      if (opts.recapPreview) {
        return { items: page1Items.slice(0, 6), total: 31, hasMore: true, nextCursor: null, timelineVersion: 9 }
      }
      if (opts.cursor) {
        if (failVol2) return Promise.reject(new Error('续卷网络异常'))
        return { items: page2Items, total: 31, hasMore: false, nextCursor: null, timelineVersion: 9 }
      }
      return { items: page1Items, total: 31, hasMore: true, nextCursor: { id: 'm-2026-11-30', momentDate: '2026-11-14', createdAt: 1 }, timelineVersion: 9 }
    },
  })
  h.wx.getNetworkType = ({ success }) => success?.({ networkType: networkTypes[netIndex] ?? 'wifi' })
  const list = await openRecap(h)
  try {
    // Inject stale mismatched-version rawMoments from another month/timeline into memory
    list.rawMoments = [{ id: 'stale-raw', momentDate: '2026-11-29', createdAt: 9999999999999, images: ['https://example.invalid/stale.jpg'] }]
    list.timelineVersion = 1
    list.setData({ hasMore: true })
    await list.onOpenMemoryReel({ currentTarget: { dataset: { monthKey: '2026-11', revision: list.data.recapControlRevision } } })
    const reelQuery = queries.find(q => !q.recapPreview && !q.cursor)
    assert.ok(reelQuery)
    assert.equal(reelQuery.reelProjection, true)
    assert.equal(reelQuery.limit, 30)
    assert.equal(reelQuery.year, 2026)
    assert.equal(reelQuery.month, 11)
    assert.equal(list.data.memoryReel.slides.some(s => s.id === 'stale-raw'), false, '绝不混入过期的 rawMoments')
    assert.equal(list.data.memoryReel.slides.length, 30)
    assert.equal(list.data.reelHasMore, true)
    assert.equal(list.data.reelVolumeLabel, '第 1 卷')
    // Continuation failure & retry
    await list.onLoadMoreMemoryReel()
    assert.equal(list.data.reelLoadMoreFailed, true)
    failVol2 = false
    await list.onRetryMoreMemoryReel()
    assert.equal(list.data.reelLoadMoreFailed, false)
    assert.equal(list.data.reelHasMore, false)
    assert.equal(list.data.reelVolumeLabel, '第 2 卷')
    assert.deepEqual(Array.from(list.data.memoryReel.slides, s => s.id), ['m-2026-11-31'])
    list.onCloseMemoryReel()
    // P9 single-direction warmup & weak-network skip
    queries.length = 0
    await list.loadRecap(false, { year: 2026, month: 9, turn: 'older' })
    const afterOlder = queries.length
    assert.equal(list.recapWarmDirection, -1)
    await list.warmRecapNeighbors(2026, 9, list.likeOwner)
    const olderWarmedMonths = queries.slice(afterOlder).map(q => q.month)
    assert.deepEqual(olderWarmedMonths, [8], '向下翻旧月时仅预热 2026-08 一个月')
    // Flip direction newer -> warms +1 month only
    queries.length = 0
    await list.loadRecap(false, { year: 2026, month: 7, turn: 'newer' })
    const afterNewer = queries.length
    assert.equal(list.recapWarmDirection, 1)
    await list.warmRecapNeighbors(2026, 7, list.likeOwner)
    const newerWarmedMonths = queries.slice(afterNewer).map(q => q.month)
    assert.deepEqual(newerWarmedMonths, [8], '向上翻新月时仅预热 2026-08 一个月')
    // Weak/offline networks (3g, none, 2g) skip prewarm completely
    for (netIndex = 1; netIndex <= 3; netIndex++) {
      queries.length = 0
      list.recapCache = {}
      await list.warmRecapNeighbors(2026, 6, list.likeOwner)
      assert.equal(queries.length, 0, `${networkTypes[netIndex]} 弱网/断网下跳过预热`)
    }
    void scheduled
  } finally { list.onUnload() }
}

const entries = Object.entries(cases)
let started = 0, passed = 0, failed = 0
for (const [name, check] of entries) {
  test(name, async () => {
    started++
    try {
      await check()
      passed++
    } catch (error) {
      failed++
      throw error
    }
  })
}
after(() => {
  console.log(`recap regression: ${passed} passed, ${failed} failed, ${started - passed - failed} incomplete, ${entries.length - started} skipped`)
})
