const assert = require('node:assert/strict')
const { execFileSync } = require('node:child_process')
const { EventEmitter } = require('node:events')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const ts = require('typescript')
const { loadCuratedSheet } = require('./curated-sheet-fixture.cjs')
const { chooseComposeExit, exitBinding, mockComposeExitSheets } = require('./compose-exit-fixture.cjs')

const root = path.join(__dirname, '..')
const args = process.argv.slice(2)
const caseArg = args.find(arg => arg.startsWith('--case='))
const sourceDir = args.find(arg => !arg.startsWith('--')) || path.join(root, 'miniprogram/pages/home')
const template = './home.wxml'
const markup = fs.readFileSync(path.join(sourceDir, template), 'utf8')
function resolveCompiler() {
  const devToolsCompiler = '/Applications/wechatwebdevtools.app/Contents/Resources/app.asar.unpacked/node_modules/wcc-exec/wcc'
  const bundledCompiler = { darwin: 'mac/wcc', linux: 'linux/wcc', win32: 'windows/wcc.exe' }[process.platform]
  let compiler = process.env.WXML_COMPILER
  if (!compiler && process.platform === 'darwin' && fs.existsSync(devToolsCompiler)) compiler = devToolsCompiler
  if (!compiler && bundledCompiler) {
    compiler = require.resolve(`miniprogram-compiler/bin/${bundledCompiler}`)
    if (process.platform !== 'win32') {
      const mode = fs.statSync(compiler).mode & 0o777
      if ((mode & 0o100) === 0) fs.chmodSync(compiler, mode | 0o100)
    }
  }
  assert.ok(compiler, 'Set WXML_COMPILER to the path of a WeChat WXML compiler')
  return compiler
}
let compilerPath
const compiler = () => (compilerPath ??= resolveCompiler())
function compileHomeView() {
  const view = vm.createContext({ window: {}, console })
  vm.runInContext(execFileSync(compiler(), [template], { cwd: sourceDir, encoding: 'utf8' }), view)
  return view.$gwx(template)
}
let compiledHomeView
const render = data => (compiledHomeView ??= compileHomeView())(data)
const nodes = node => node && typeof node === 'object' ? [node, ...(node.children ?? []).flatMap(nodes)] : []
const byClass = (node, name) => nodes(node).filter(n => n.attr?.class?.split(/\s+/).includes(name))
const text = node => typeof node === 'string' ? node.trim() : (node?.children ?? []).map(text).join('')
function assertLoadingCover(node) {
  const [paper] = byClass(node, 'recent-card__placeholder--loading')
  assert.equal(paper?.attr.ariaLabel, '正在加载封面')
  assert.equal(paper.attr.ariaRole, 'status')
  assert.match(paper.attr.class, /skeleton-shimmer/)
  assert.doesNotMatch(text(node), /正在加载封面/)
}
function dispatch(page, node, binding, detail) {
  const handler = node?.attr?.[binding]
  assert.equal(typeof page[handler], 'function', `编译模板应绑定 ${binding}`)
  const dataset = Object.fromEntries(Object.entries(node.attr)
    .filter(([key]) => key.startsWith('data-')).map(([key, value]) => [key.slice(5).replace(/-([a-z])/g, (_, letter) => letter.toUpperCase()), value]))
  return page[handler]({ type: binding.replace(/^(?:bind|catch)/, ''), currentTarget: { dataset }, detail })
}
const emptyComposeEntry = tree => nodes(tree).find(node => node.tag === 'wx-empty-state')
const newComposeEntry = tree => emptyComposeEntry(tree) ?? byClass(tree, 'memory-prompt--new')[0]
const primaryComposeEntry = tree => byClass(tree, 'memory-prompt')[0] ?? emptyComposeEntry(tree)
const composeBinding = entry => entry?.tag === 'wx-empty-state' ? 'bind:action' : 'bindtap'
// 首次读取失败后仍能创建回忆，借此入口验证导航保护。
const loadingComposeEntry = page => newComposeEntry(render({ ...page.data, recentLoaded: false, recentError: '加载失败' }))
const refreshRecent = page => {
  page.homeCache = null
  return page.refreshRecent(page.currentHomeRequest())
}
const compile = file => ts.transpileModule(fs.readFileSync(file, 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText
const homeSource = compile(path.join(sourceDir, 'home.ts'))
const listStateSource = compile(path.join(root, 'miniprogram/services/moments-list-state.ts'))
const sessionSource = compile(path.join(root, 'miniprogram/services/session.ts'))
const bootSource = compile(path.join(root, 'miniprogram/services/page-boot.ts'))
const mediaSource = compile(path.join(root, 'miniprogram/utils/media-url.ts'))
const dateSource = compile(path.join(root, 'miniprogram/services/date.ts'))
const draftSource = compile(path.join(root, 'miniprogram/services/compose-draft.ts'))
const mini = path.join(root, 'miniprogram')
const compiledSources = new Map()
function miniSource(file) {
  if (!compiledSources.has(file)) compiledSources.set(file, compile(path.join(mini, `${file}.ts`)))
  return compiledSources.get(file)
}

const couple = { id: 'fixture-space', startDate: '2026-01-10', memberA: {}, memberB: {} }
const ready = { status: 'ready', role: 'B', openid: 'fixture-user', couple }
const cached = { ...ready, coupleId: couple.id }
const moment = (id, fields = {}) => ({ id, content: id, images: [], authorRole: 'B', ...fields })
const anniversary = title => ({ title, label: '还有 3 天' })
const turn = () => new Promise(resolve => setImmediate(resolve))

function deferred() {
  let resolve, reject
  const promise = new Promise((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}

function beijingClock(start = '2026-02-20T12:00:00') {
  let now = Date.parse(`${start}+08:00`)
  const timers = new Map()
  let nextId = 0
  return {
    Date: class extends Date {
      constructor(...args) { super(...(args.length ? args : [now])) }
      static now() { return now }
    },
    setTimeout(callback, delay) {
      const id = ++nextId
      timers.set(id, { callback, due: now + delay })
      return id
    },
    clearTimeout: id => timers.delete(id),
    pending: () => timers.size,
    advanceTo(time) {
      const end = typeof time === 'number' ? time : Date.parse(`${time}+08:00`)
      assert.ok(end >= now, '模拟时钟只向前推进')
      let timer
      while ((timer = [...timers].sort((a, b) => a[1].due - b[1].due)[0]) && timer[1].due <= end) {
        const [id, { callback, due }] = timer
        now = due
        timers.delete(id)
        callback()
      }
      now = end
    },
  }
}

function fixture({ initial = cached, bootstrap = async () => ready, waitBoot = async () => {},
  moments = async () => [], nextAnn = async () => null, resolveCover = async () => '',
  resolvePendingInvite = async () => 'none', clock = beijingClock(), realApp = false, partnerInvite, getTempFileURL,
  anniversaryCloud, detailCloud, navigate, relaunch, switchTab, throughCloud = false, allowHomeCache = true,
  listAnn = async () => [], realHomeView = false, draftIO = {}, previewImage, pageScrollTo = () => {}, onCloudRequest,
  createInnerAudioContext, randomOldMoments, ritualCloud, sheetWx, getMoment } = {}) {
  const calls = { bootstrap: 0, moments: 0, ann: 0, stop: 0 }
  const invalidatedCovers = []
  const cachedCovers = new Map()
  const redirects = []
  const navigations = []
  const toasts = []
  const patches = []
  const patchBytes = []
  const themeChrome = []
  const storage = new Map()
  const wx = {
    getStorageSync(key) {
      if (key === 'OURS_SESSION_V1') return initial
      if (key.startsWith('OURS_PARTNER_INVITE_V1:')) return partnerInvite
      if (key.startsWith('OURS_DRAFT_') || key === 'OURS_COMPOSE_DRAFT') draftIO.onRead?.(key)
      return storage.get(key)
    },
    getStorageInfoSync: () => ({ keys: [...storage.keys()] }),
    setStorageSync(key, value) { storage.set(key, value) },
    removeStorageSync(key) { storage.delete(key) },
    env: { USER_DATA_PATH: '/data' },
    getFileSystemManager: () => ({
      accessSync(file) {
        draftIO.onAccessSync?.(file)
        if (!draftIO.files?.has(file)) throw new Error('fixture file missing')
      },
      ...(draftIO.access ? { access: draftIO.access } : {}),
      readdirSync: () => [],
      mkdirSync() {},
      unlinkSync: file => draftIO.files?.delete(file),
      copyFile: options => draftIO.copy?.(options),
    }),
    getSystemInfoSync: () => ({ windowWidth: 390, windowHeight: 720 }),
    getNetworkType: ({ success }) => success({ networkType: 'wifi' }),
    reLaunch: options => {
      redirects.push(options.url)
      if (relaunch) relaunch(options)
      else options.success?.({ errMsg: 'reLaunch:ok' })
    },
    showToast: ({ title }) => toasts.push(title),
    stopPullDownRefresh: () => { calls.stop++ },
    previewImage,
    pageScrollTo,
    ...sheetWx,
    createInnerAudioContext,
    navigateTo: options => {
      navigations.push(options.url)
      if (navigate) navigate(options)
      else options.complete?.()
    },
    switchTab: options => {
      navigations.push(options.url)
      if (switchTab) switchTab(options)
      else options.success?.({ errMsg: 'switchTab:ok' })
    },
  }
  let page, application
  const pageStack = []
  const haptics = load(miniSource('utils/haptics'), {})
  function load(source, modules) {
    const exports = {}
    vm.runInNewContext(source, {
      exports, wx, Error, Page: definition => { page = definition },
      App: definition => { application = definition },
      getApp: () => application, getCurrentPages: () => pageStack,
      Date: clock.Date, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout,
      require(id) {
        if (id === '../../utils/curated-sheet') return loadCuratedSheet(wx, sheetWx ? clock : undefined)
        if (id === '../../utils/haptics') return haptics
        assert.ok(Object.hasOwn(modules, id), `意外的模块 ${id}`)
        return modules[id]
      },
    })
    return exports
  }
  const actions = []
  const cloudApi = throughCloud && load(miniSource('services/cloud-api'), {})
  const session = load(sessionSource, {
    './cloud-api': cloudApi || { callOurs(action, payload) { assert.equal(action, 'bootstrap'); return bootstrap(++calls.bootstrap, payload) } },
  })
  if (throughCloud) wx.cloud = {
    init() {},
    async callFunction({ name, data: { action, payload } }) {
      assert.equal(name, 'ours')
      actions.push(action)
      onCloudRequest?.({ action, payload })
      let data
      if (action === 'bootstrap') data = await bootstrap(++calls.bootstrap, payload)
      else if (action === 'listMoments' && payload.randomOldPreview && randomOldMoments) data = await randomOldMoments(payload)
      else if (action === 'listMoments' && !payload.recentPreview && detailCloud &&
          (payload.dayMemoryDate || payload.expectedTimelineVersion !== undefined)) {
        data = await detailCloud(action, payload)
        if (data instanceof Error) return { result: { ok: false, error: data.message } }
      } else if (action === 'listMoments') {
        assert.equal(payload.recentPreview, true)
        assert.equal(payload.recentPreviewOrder, 'published')
        const reply = await moments(++calls.moments, payload.coupleId)
        if (reply instanceof Error) return { result: { ok: false, error: reply.message } }
        data = Array.isArray(reply) ? { items: reply } : reply
      } else if (action === 'getNextAnniversary') data = await nextAnn(++calls.ann)
      else if (action === 'listAnniversaries') data = await listAnn(payload.coupleId)
      else if (action === 'getMomentDetail' && detailCloud) {
        const { filters, includeNeighbors, includeLikes, commentLimit, ...scope } = payload
        const item = await detailCloud('getMoment', scope)
        if (item instanceof Error) return { result: { ok: false, error: item.message } }
        const [comments, likes, neighbors] = await Promise.all([
          item && commentLimit !== false && detailCloud('listCommentsPage', scope),
          item && includeLikes !== false && detailCloud('getMomentLikes', scope),
          item && includeNeighbors && detailCloud('getMomentNeighbors', { ...scope, ...filters }),
        ])
        data = { moment: item ?? null, ...(comments && { comments }), ...(likes && { likes }), ...(neighbors && { neighbors }) }
      } else if (ritualCloud && ['getLatestNote', 'getCapsuleSummary', 'listNotes', 'sendNote', 'markNoteRead', 'listWishes'].includes(action)) {
        data = await ritualCloud(action, payload)
        if (data instanceof Error) return { result: { ok: false, error: data.message } }
      } else if (detailCloud) data = await detailCloud(action, payload)
      else if (action === 'deleteMoment') data = { ok: true }
      else assert.fail(`unexpected cloud action ${action}`)
      return { result: { ok: true, data } }
    },
  }
  const theme = realHomeView ? load(miniSource('services/theme'), {}) : {
    getThemeStyle: () => '', getThemeId: () => '', syncTheme() {}, applyThemeChrome() {},
  }
  if (realHomeView) {
    for (const method of ['setNavigationBarColor', 'setBackgroundColor', 'setTabBarStyle']) {
      wx[method] = options => themeChrome.push([method, options])
    }
  }
  const date = load(dateSource, {})
  const drafts = load(draftSource, { './session': session, './date': date })
  const draftWriter = load(miniSource('pages/compose/compose-draft-writer'), {
    '../../services/date': date, '../../services/compose-draft': drafts,
  })
  const app = realApp ? load(miniSource('app'), {
    './config/env': { CLOUD_ENV_ID: 'fixture-only' }, './services/session': session, './services/compose-draft': drafts,
    './services/theme': theme, './services/upload-cleanup': { retryUploadCleanup: async () => {} },
  }) : { getAppInstance: () => ({
    waitBoot,
    resolvePendingInvite: retry => resolvePendingInvite(retry, session.syncSession),
    redirectToSetup: () => wx.reLaunch({ url: '/pages/setup/setup' }),
  }) }
  const boot = load(bootSource, { '../app': app, './session': session })
  if (getTempFileURL) wx.cloud = { ...wx.cloud, getTempFileURL }
  const coverCache = getTempFileURL ? load(miniSource('utils/cloud-url-cache'), {
    '../services/session': session,
    '../services/cloud-api': { callOurs: async () => ({}) },
  }) : {
    peekCachedUrl: id => cachedCovers.get(id),
    invalidateCachedUrl: id => cachedCovers.delete(id),
    async resolveCloudUrls(ids) {
      return Object.fromEntries(await Promise.all(Array.from(ids, async id => [id,
        id.startsWith('cloud://') ? cachedCovers.get(id) || await coverCache.resolveCloudUrl(id) : id])))
    },
    async resolveCloudUrl(id) {
      const url = await resolveCover(id)
      if (url) cachedCovers.set(id, url)
      return url
    },
  }
  const media = load(mediaSource, {
    '../services/store': {
      async resolveCloudUrl(id) {
        const url = await coverCache.resolveCloudUrl(id)
        if (!url) throw new Error('媒体加载失败')
        return url
      },
    },
    './cloud-url-cache': coverCache,
  })
  const truncate = load(miniSource('utils/truncate-text'), {})
  const storeCloud = cloudApi || { callOurs: (action, payload) => anniversaryCloud(session.requireSession().openid, action, payload) }
  const storeCleanup = { retryUploadCleanup: async () => {} }
  const mediaUpload = load(miniSource('services/media-upload'), {})
  const store = (throughCloud || anniversaryCloud) && load(miniSource('services/store'), {
    './cloud-api': storeCloud, './session': session, './date': date,
    './upload-cleanup': storeCleanup, './media-upload': mediaUpload,
    '../utils/cloud-url-cache': coverCache, '../utils/async-pool': {}, '../utils/truncate-text': truncate,
  })
  const serviceDeps = { '../../services/cloud-api': storeCloud, '../../services/session': session, '../../services/store': store }
  const detailStore = store && load(miniSource('pages/moment-detail/detail-store'), {
    ...serviceDeps, '../../utils/cloud-url-cache': coverCache,
  })
  const mapStore = store && load(miniSource('subpages/map/map-store'), {
    ...serviceDeps,
    '../../services/date': date,
    '../../utils/cloud-url-cache': coverCache,
    '../../utils/truncate-text': truncate,
  })
  const anniversaryStore = store && load(miniSource('subpages/anniversaries/anniversary-store'), {
    '../../services/cloud-api': storeCloud, '../../services/session': session,
  })
  const composeStore = store && load(miniSource('pages/compose/compose-store'), {
    '../../services/cloud-api': storeCloud, '../../services/session': session,
    '../../services/store': store, '../../services/media-upload': mediaUpload,
    '../../services/upload-cleanup': storeCleanup, '../../utils/async-pool': {},
  })
  const listState = load(listStateSource, { './moments-feed-cache': { invalidateMomentsFeedPrefetch() {} } })
  const pickedTicket = load(miniSource('utils/picked-ticket'), {})
  const coupleCover = load(miniSource('utils/couple-cover'), { './cloud-url-cache': coverCache })
  load(homeSource, {
    '../../utils/couple-cover': coupleCover,
    '../../utils/picked-ticket': pickedTicket,
    '../../app': app,
    '../../services/date': date,
    '../../services/session': session,
    '../../services/compose-draft': drafts,
    '../../utils/truncate-text': truncate,
    '../../services/cloud-api': {
      callOurs: cloudApi?.callOurs,
      getHomeWriteRevision: () => allowHomeCache ? cloudApi?.getHomeWriteRevision?.() : undefined,
    },
    '../../services/page-boot': boot,
    '../../services/moments-list-state': listState,
    '../../services/theme': theme,
    '../../services/store': throughCloud ? {
      ...store,
      // Existing cases exercise the core read contract with optional Store exports absent.
      ...(ritualCloud ? {} : { getLatestNote: undefined, getCapsuleSummary: undefined }),
    } : {
      getCouple: () => session.getSession()?.couple ?? null,
      getAnniversaryScope: () => {
        const current = session.getSession()
        return current?.status === 'ready' ? JSON.stringify([current.openid, current.coupleId]) : ''
      },
      getIdentity: () => session.requireSession(),
      daysBetween: date.daysBetween,
      getMoment,
      async listHomeRecentMoments(limit) {
        assert.equal(limit, 5)
        const rows = await moments(++calls.moments, session.getSession()?.coupleId)
        const items = rows.map(m => ({
          id: m.id, content: m.content.slice(0, 40), authorRole: m.authorRole,
          createdAt: m.createdAt, momentDate: m.momentDate,
          imageCount: m.images.length, livePhotoCount: m.livePhotos?.length || 0,
          hasVideo: Boolean(m.videos?.length), hasVoice: Boolean(m.voices?.length),
          coverSource: m.coverUrl || m.images[0] || m.livePhotos?.[0]?.cover || m.videoCover || '',
          coverFileID: m.coverFileID,
          coverOriginalSource: m.coverOriginalSource,
        }))
        return { items, order: 'occurred' }
      },
      getNextAnniversary(options) {
        const attempt = ++calls.ann
        return store ? store.getNextAnniversary(options) : nextAnn(attempt)
      },
    },
    '../../utils/tags': load(miniSource('utils/tags'), {}),
    '../../services/format': realHomeView ? load(miniSource('services/format'), {}) :
      { formatSlate: () => ({ md: '01.10', dow: '周六' }) },
    '../../utils/media-url': media,
    '../../utils/cloud-url-cache': {
      resolveCloudUrls: coverCache.resolveCloudUrls,
      peekCachedUrl: coverCache.peekCachedUrl,
      invalidateCachedUrl(id) {
        invalidatedCovers.push(id)
        coverCache.invalidateCachedUrl(id)
      },
    },
    '../../utils/moment-time': realHomeView ? load(miniSource('utils/moment-time'), { '../services/date': date }) :
      { momentDateOf: () => '2026-01-10', momentDisplayAt: () => 1, UNKNOWN_MOMENT_DATE: '0000-00-00' },
  })
  const home = page
  home.setData = (values, rendered) => {
    patchBytes.push(Buffer.byteLength(JSON.stringify(values), 'utf8'))
    patches.push({ ...values })
    for (const [key, value] of Object.entries(values)) {
      const match = key.match(/^recent\[(\d+)\]\.(authorLabel|cover|coverToken|coverState|coverUsingOriginal|aspectClass)$/)
      if (match) home.data.recent[Number(match[1])][match[2]] = value
      else home.data[key] = value
    }
    rendered?.()
  }
  function loadProfilePage() {
    load(miniSource('pages/profile/profile'), {
      '../../utils/couple-cover': coupleCover,
      '../../utils/picked-ticket': pickedTicket,
      '../../app': app, '../../services/date': date, '../../services/session': session,
      '../../services/theme': theme, '../../services/store': store,
      '../../utils/media-url': media, '../../utils/cloud-url-cache': coverCache, '../../utils/avatar': {},
      '../../services/moments-list-state': listState,
      '../../services/cloud-api': cloudApi || { getHomeWriteRevision: () => undefined },
    })
    const profile = page
    profile.setData = values => Object.assign(profile.data, values)
    return profile
  }
  function loadComposePage() {
    if (draftIO.navigateBack) wx.navigateBack = draftIO.navigateBack
    if (draftIO.showModal) wx.showModal = draftIO.showModal
    load(miniSource('pages/compose/compose'), {
      '../../utils/picked-ticket': pickedTicket,
      './compose-store': composeStore,
      '../../app': app, '../../services/date': date, '../../services/session': session,
      '../../services/compose-draft': drafts, './compose-draft-writer': draftWriter, '../../services/page-boot': boot,
      '../../services/theme': theme, '../../services/store': store,
      '../../services/moments-list-state': listState, '../../services/moments-feed-cache': {},
      '../../utils/cloud-url-cache': coverCache,
      '../../utils/moment-time': load(miniSource('utils/moment-time'), { '../services/date': date }),
      './live-photo-util': load(miniSource('pages/compose/live-photo-util'), {}),
      '../../utils/tags': load(miniSource('utils/tags'), {}),
    })
    const compose = page
    mockComposeExitSheets(compose, wx)
    compose.setData = values => Object.assign(compose.data, values)
    return compose
  }
    function loadMomentsTimeline(store, embeddedMapContainer) {
      const format = load(miniSource('services/format'), {})
      const tags = load(miniSource('utils/tags'), {})
      const time = load(miniSource('utils/moment-time'), { '../services/date': date })
      const timeline = load(miniSource('utils/moments-timeline'), {
        '../services/date': date, '../services/format': format, './tags': tags, './moment-time': time,
      })
      const placeLabels = load(miniSource('utils/place-labels'), {})
      load(miniSource('pages/moments/moments'), {
        '../../services/store': {
          getCouple: () => session.getSession()?.couple,
          getIdentity: session.requireSession,
          getMomentsBriefStats: async () => ({ total: 1, countA: 0, countB: 1 }),
          ...store,
        },
        '../../utils/tags': tags, '../../utils/moment-time': time, '../../utils/moments-timeline': timeline,
        '../../utils/place-labels': placeLabels,
        '../../utils/cloud-url-cache': coverCache,
        '../../services/page-boot': boot, '../../services/session': session,
        '../../services/cloud-api': cloudApi || { getHomeWriteRevision: () => undefined },
        '../../services/date': date, '../../services/moments-list-state': listState,
        '../../services/theme': { getThemeStyle: () => '', getThemeId: () => '', syncTheme() {} },
        '../../services/moments-feed-cache': {
          feedCacheKey: () => '', takePrefetchedFeed: async () => null, invalidateMomentsFeedPrefetch() {},
        },
      })
      const timelinePage = page
      let embeddedComp = null
      timelinePage.selectComponent = selector => selector === '#embedded-map' ? embeddedComp : null
      timelinePage.setData = (values, done) => {
        Object.assign(timelinePage.data, values)
        if (embeddedComp) embeddedComp.syncFromHost()
        if (done) queueMicrotask(done)
      }
      if (embeddedMapContainer) {
        let compDef
        vm.runInNewContext(miniSource('subpages/map/components/embedded-map/embedded-map'), {
          exports: {}, wx, Error, Component: def => { compDef = def },
          Date: clock.Date, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout,
          require(id) {
            if (id === '../../../../services/session') return session
            if (id === '../../../../utils/haptics') return haptics
            if (id === '../../../../utils/place-labels') return placeLabels
            if (id === '../../map-store') return store
            assert.ok(false, `unexpected embedded-map dep ${id}`)
          },
        })
        const host = {
          properties: Object.fromEntries(Object.entries(compDef.properties).map(([k, v]) => [k, structuredClone(v.value)])),
          data: structuredClone(compDef.data),
          setData(values, done) { Object.assign(this.data, values); if (done) queueMicrotask(done) },
          triggerEvent(name, detail) {
            const map = { ready: 'onEmbeddedMapReady', placeselect: 'onEmbeddedMapPlaceSelect', openfootprint: 'onEmbeddedMapOpenFootprint',
              openplace: 'onEmbeddedMapOpenPlace', openstory: 'onEmbeddedMapOpenStory', recordvisit: 'onEmbeddedMapRecordVisit', compose: 'onTapCompose' }
            if (map[name]) timelinePage[map[name]]?.({ detail })
          },
          ...compDef.methods,
          syncFromHost() {
            const prev = { ...this.properties }
            this.properties.active = timelinePage.data.bootState === 'ready' && timelinePage.data.viewMode === 'map'
            this.properties.themeId = timelinePage.data.themeId
            this.properties.refreshToken = timelinePage.data.embeddedMapRefreshToken
            this.properties.invalidateToken = timelinePage.data.embeddedMapInvalidateToken
            this.properties.checkToken = timelinePage.data.embeddedMapCheckToken
            this.properties.resetToken = timelinePage.data.embeddedMapResetToken
            this.properties.hideToken = timelinePage.data.embeddedMapHideToken
            this.properties.mountAttempt = timelinePage.data.embeddedMapAttempt
            if (!this._attached && timelinePage.data.embeddedMapActivated) {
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
            }
          },
        }
        embeddedComp = host
        embeddedMapContainer.embeddedMap = host
      }
      return timelinePage
    }
  function loadMomentDetail(channel, navigateBack) {
    assert.ok(throughCloud)
    wx.navigateBack = navigateBack
    const modals = []
    wx.showModal = options => modals.push(options)
    load(miniSource('pages/moment-detail/moment-detail'), {
      './detail-store': detailStore,
      '../../services/store': store,
      '../../services/session': session, '../../services/page-boot': boot,
      '../../services/format': load(miniSource('services/format'), {}),
      '../../utils/moment-time': load(miniSource('utils/moment-time'), { '../services/date': date }),
      '../../utils/tags': load(miniSource('utils/tags'), {}),
      '../../utils/cloud-url-cache': coverCache, '../../services/moments-list-state': listState,
      '../../services/theme': theme,
    })
    const detail = page
    detail.getOpenerEventChannel = () => channel
    detail.setData = (values, done) => {
      for (const [key, value] of Object.entries(values)) {
        const fields = key.split('.')
        const target = fields.slice(0, -1).reduce((data, field) => data[field], detail.data)
        target[fields.at(-1)] = value
      }
      done?.()
    }
    return { detail, modals }
  }
  function loadBindPage(validatePartnerInvite) {
    load(miniSource('pages/bind/bind'), {
      './bind-store': { validatePartnerInvite }, '../../services/page-boot': boot,
      '../../services/session': session, '../../services/theme': theme,
    })
    const bindPage = page
    bindPage.setData = values => Object.assign(bindPage.data, values)
    return bindPage
  }
  function loadAnniversariesPage() {
    assert.ok(anniversaryStore)
    load(miniSource('subpages/anniversaries/anniversaries'), {
      './anniversary-store': anniversaryStore,
      '../../utils/partner-note-hints': { readPartnerNoteHints: async () => [] },
      '../../services/store': store, '../../services/page-boot': boot, '../../app': app,
      '../../services/date': date, '../../services/theme': theme, '../../services/session': session,
      '../../services/moments-list-state': listState,
    })
    const anniversaries = page
    anniversaries.setData = (values, rendered) => {
      Object.assign(anniversaries.data, values)
      rendered?.()
    }
    return anniversaries
  }
  return { page: home, application, pageStack, session, calls, actions, redirects, navigations, toasts, patches, patchBytes,
    themeChrome, storage, drafts: { ...drafts, ...draftWriter }, cachedCovers, invalidatedCovers, loadProfilePage, loadComposePage, loadMomentsTimeline, loadBindPage, loadAnniversariesPage, loadMomentDetail,
    space: () => session.getSession()?.coupleId,
    syncExternalSession: () => session.syncSession(true), deleteMoment: id => detailStore.deleteMoment(id),
    readWishes: () => store.listWishes({ fresh: true }),
    peekWishCounts: () => store.peekWishCounts(),
    writeWish: (action, input) => store.writeWish(action, input),
    loadCollectionCovers: () => load(miniSource('services/collection-covers'), {
      './cloud-api': cloudApi, './session': session, '../utils/cloud-url-cache': coverCache,
    }),
    cloudApi, store, mapStore,
    publishMoment: input => composeStore.addMoment(input),
    updateMoment: (id, input) => composeStore.updateMoment(id, input), truncateText: truncate.truncateText }
}

const ids = page => Array.from(page.data.recent, row => row.id)
const coverPatches = patches => patches.flatMap(patch => Object.entries(patch).filter(([key]) => /\.cover$/.test(key)))

async function verifyHomeCuratedSheetLoading() {
  const clock = beijingClock()
  const transitions = []
  const listeners = new Set()
  const { page, toasts } = fixture({ clock, sheetWx: {
    showLoading(options) {
      assert.equal(options.title, '正在准备…')
      assert.equal(options.mask, false)
      transitions.push('show')
    },
    hideLoading: () => transitions.push('hide'),
    onLazyLoadError: listener => listeners.add(listener),
    offLazyLoadError: listener => listeners.delete(listener),
  } })
  const open = () => {
    page.setData({ postcard: { id: 'fixture-postcard', location: '' } })
    page.onSavePostcard({ currentTarget: { dataset: { id: 'fixture-postcard' } } })
    assert.ok(page.data.postcardExport)
    assert.equal(listeners.size, 1)
    return page.data.sheetAttempt
  }
  const ready = attempt => page.onCuratedSheetReady({ detail: { attempt } })
  const fail = () => [...listeners][0]({ type: 'subpackage', subpackage: [{ root: '/subpages/curated' }] })
  const advance = time => clock.advanceTo('2026-02-20T12:00:' + time)
  try {
    await page.onShow()
    const baselineTimers = clock.pending()
    const warm = open()
    advance('00.249')
    ready(warm)
    page.onClosePostcardExport()
    advance('00.250')
    assert.deepEqual(transitions, [], '快路径不能关闭业务已有的 loading')

    open()
    fail()
    assert.equal(page.data.postcardExport, null)
    assert.deepEqual(transitions, [], '250ms 前失败不关闭业务 loading')
    assert.equal(toasts.length, 1)

    const slow = open()
    advance('00.500')
    ready(warm)
    assert.deepEqual(transitions, ['show'], '旧 ready 不关闭当前 loading')
    ready(slow)
    page.onClosePostcardExport()
    assert.deepEqual(transitions, ['show', 'hide'])

    open()
    advance('00.750')
    fail()
    assert.equal(toasts.length, 2)
    assert.deepEqual(transitions, ['show', 'hide', 'show', 'hide'])

    open()
    advance('01.000')
    const oldError = [...listeners][0]
    page.setHomeScope('new-space', true)
    assert.equal(page.data.postcardExport, null)
    assert.equal(clock.pending(), baselineTimers, '切空间清理 250ms 和 8 秒定时器')
    oldError({ type: 'subpackage', subpackage: 'curated' })
    advance('09.000')
    assert.equal(toasts.length, 2, '切空间后没有迟到失败提示')
    assert.equal(listeners.size, 0)
    assert.deepEqual(transitions, ['show', 'hide', 'show', 'hide', 'show', 'hide'])

    await page.refresh(true)
    open()
    advance('17.000')
    assert.equal(toasts.length, 3)
    assert.equal(page.data.postcardExport, null)
    assert.deepEqual(transitions.slice(-2), ['show', 'hide'])
    open()
    advance('17.250')
    page.onHide()
    assert.equal(listeners.size, 0)
    assert.deepEqual(transitions.slice(-2), ['show', 'hide'])
    advance('26.000')
    assert.equal(toasts.length, 3, '离开页面后没有迟到失败提示')
  } finally {
    page.onUnload()
  }
}

async function verifyWishWritesInvalidateHomeCache() {
  let reply = deferred()
  const run = fixture({ realApp: true, throughCloud: true, detailCloud: async () => reply.promise })
  run.application.onShow({})
  await startAnniversaryHome(run)
  const { page, actions, cloudApi } = run
  try {
    for (const action of ['addWish', 'updateWish', 'fulfillWish', 'deleteWish']) {
      const revision = cloudApi.getHomeWriteRevision()
      page.onHide()
      const write = cloudApi.callOurs(action, { coupleId: run.space(), id: 'wish' })
      assert.equal(cloudApi.getHomeWriteRevision(), undefined, '在途写入时缓存不可用')
      reply.resolve({ ok: true })
      await write
      assert.equal(cloudApi.getHomeWriteRevision(), revision + 1)
      actions.length = 0
      await page.onShow()
      assert.deepEqual(actions, ['bootstrap', 'listMoments', 'getNextAnniversary'], '短时间回页也能读取更新后的内容')
      reply = deferred()
    }
  } finally {
    page.onUnload()
  }
}

async function verifyRelationshipTimeSlip() {
  for (const [startDate, date, expected] of [
    ['2024-01-31', '2024-02-29', '1 个月 · 约 696 小时'],
    ['2024-01-31', '2024-03-01', '1 个月零 1 天 · 约 720 小时'],
    ['2023-01-31', '2024-03-01', '1 年 1 个月零 1 天 · 约 9480 小时'],
    ['2024-02-29', '2025-02-27', '11 个月零 29 天 · 约 8736 小时'],
    ['2024-02-29', '2025-02-28', '1 年 · 约 8760 小时'],
    ['2024-02-29', '2024-02-29', '今天，是我们在一起的第一天'],
    ['2025-02-29', '2025-03-01', ''],
    ['2024-03-02', '2024-03-01', ''],
    ['', '2024-03-01', ''],
    [undefined, '2024-03-01', ''],
  ]) {
    const vibrations = []
    const clock = beijingClock(date + 'T23:59:50')
    const run = fixture({ clock, throughCloud: true,
      sheetWx: { vibrateShort: ({ type }) => vibrations.push(type) } })
    const { page } = run
    page.renderRelationship({ ...couple, startDate }, false, 'B', false)
    const find = name => byClass(render(page.data), name)[0]
    assert.equal(find('hero__time-slip'), undefined)
    const button = find('hero__time-toggle')
    if (!expected) {
      assert.equal(button, undefined)
      page.onToggleRelationshipTime()
      assert.deepEqual(vibrations, [])
    } else {
      assert.equal(button.attr.ariaExpanded, false)
      dispatch(page, button, 'bindtap')
      assert.equal(find('hero__time-toggle').attr.ariaExpanded, true)
      assert.equal(text(find('hero__time-slip')), expected)
      if (date === '2025-02-27') {
        page.scheduleMidnightUpdate()
        clock.advanceTo('2025-02-28T00:00:00')
        assert.equal(text(find('hero__time-slip')), '1 年 · 约 8760 小时')
      }
      dispatch(page, find('hero__time-toggle'), 'bindtap')
      assert.equal(find('hero__time-slip'), undefined)
      assert.deepEqual(vibrations, ['light', 'light'])
    }
    assert.deepEqual(run.actions, [], '查看换算没有云调用')
    page.onUnload()
  }
}

async function verifyPickedTicketAndMilestone() {
  const clock = beijingClock('2026-02-20T23:59:58')
  let server = { ...ready, couple: { ...couple, startDate: '2025-02-20' } }
  const switches = []
  const run = fixture({ realApp: true, throughCloud: true, clock, bootstrap: async () => server,
    switchTab(options) { switches.push([options, run.application.globalData.pendingProfilePostcard]) } })
  const { page, storage, actions, navigations, application } = run
  const key = 'ours_picked_ticket_v1'
  const ticket = { id: 'suki', title: '巷口寿喜烧', day: '2026-02-20', mode: 'food', pickedAt: clock.Date.now() }
  const find = name => byClass(render(page.data), name)[0]
  const revisit = async value => {
    page.onHide()
    storage.set(key, value)
    await page.onShow()
  }
  page.route = 'pages/home/home'
  run.pageStack.push(page)
  application.onShow({})
  try {
    await page.onLoad({})
    await page.onShow()
    const reads = actions.length
    assert.match(text(find('home-picks')), /今晚吃什么 · 周末去哪，摇一签/)
    for (const [mode, label] of Object.entries({ food: '今晚去吃', place: '今天去逛', movie: '今晚去看', wishes: '今天赴约' })) {
      await revisit({ [run.space()]: { ...ticket, mode } })
      assert.equal(text(byClass(find('home-picks'), 'home-ritual-sub')[0]), label + ' · ' + ticket.title)
      dispatch(page, find('home-picks'), 'bindtap')
      assert.equal(navigations.at(-1), '/subpages/picks/picks?mode=' + mode + '&ticket=1')
    }
    for (const value of [{ other: ticket }, { ...ticket, spaceId: 'other' }, { ...ticket, mode: 'bad' }, '{']) {
      await revisit(value)
      assert.equal(page.data.pickedTicket, null)
    }
    await revisit(ticket)
    assert.equal(page.data.pickedTicket.mode, 'food')
    await revisit(JSON.stringify({ ...ticket, spaceId: run.space() }))
    assert.match(text(find('home-picks')), /今晚去吃 · 巷口寿喜烧/)
    assert.deepEqual(actions.slice(reads), [], '短时返页读取票根不访问云端')
    dispatch(page, find('home-greeting--milestone'), 'bindtap')
    const [[options, intent]] = switches
    assert.equal(options.url, '/pages/profile/profile')
    assert.equal(intent.milestoneTitle, '相伴 1 周年')
    assert.equal(intent.isCurrent(), true)
    options.fail()
    assert.equal(application.globalData.pendingProfilePostcard, undefined)
    assert.equal(page.data.navigating, false)
    dispatch(page, find('home-greeting--milestone'), 'bindtap')
    assert.equal(switches.length, 2)
    switches[1][0].complete()
    for (const days of [100, 520]) {
      const startDate = new Date(Date.parse(ticket.day) - (days - 1) * 86400000).toISOString().slice(0, 10)
      page.renderRelationship({ ...couple, startDate }, false, 'B', false)
      dispatch(page, find('home-greeting--milestone'), 'bindtap')
      assert.equal(switches.at(-1)[1].milestoneTitle, '相伴第 ' + days + ' 天')
      switches.at(-1)[0].complete()
    }
    clock.advanceTo('2026-02-21T00:00:00')
    assert.equal(page.data.pickedTicket, null)
    dispatch(page, find('home-picks'), 'bindtap')
    assert.equal(navigations.at(-1), '/subpages/picks/picks')
    server = { ...server, couple: { ...server.couple, id: 'new-space' } }
    await run.syncExternalSession()
    assert.equal(switches[1][1].isCurrent(), false)
    await revisit({ [couple.id]: { ...ticket, day: '2026-02-21' } })
    assert.equal(page.data.pickedTicket, null)
    await revisit({ ...ticket, day: '2026-02-21' })
    assert.equal(page.data.pickedTicket, null, '无归属的单张票根不能跨空间沿用')
    await revisit({ [run.space()]: { ...ticket, day: '2026-02-21' } })
    assert.equal(page.data.pickedTicket.mode, 'food')
  } finally { page.onUnload() }
}

async function verifyDeskRecovery() {
  const clock = beijingClock()
  const inbox = ['第一张', '第二张'].map((content, i) => ({ id: 'in-' + i, content, fromRole: 'A', toRole: 'B', readAt: null, createdAt: clock.Date.now() }))
  const sends = []
  const reply = deferred()
  let reads = 0
  const run = fixture({ throughCloud: true, clock, async ritualCloud(action, payload) {
    if (action === 'getCapsuleSummary') return { unlockedToday: [] }
    if (action === 'getLatestNote') {
      if (++reads === 2) return new Error('第二张暂时无法读取')
      return { unread: inbox[0], latest: inbox[0], unreadCount: inbox.length }
    }
    if (action === 'markNoteRead') { assert.equal(payload.noteId, inbox.shift().id); return {} }
    if (action === 'listNotes') return inbox
    assert.equal(action, 'sendNote')
    sends.push(payload)
    if (sends.length === 1) return reply.promise
    return { ...inbox[0], fromRole: 'B', toRole: 'A', id: 'sent', content: payload.content }
  } })
  const { page, actions } = run
  const find = name => byClass(render(page.data), name)[0]
  try {
    await page.onLoad({})
    await page.onShow()
    await turn()
    await dispatch(page, find('desk-note__action'), 'bindtap')
    clock.advanceTo('2026-02-20T12:00:01')
    assert.equal(page.data.unreadCount, 1)
    const retry = find('desk-note__retry')
    assert.equal(text(retry), '已收下 ✓ · 还有来信，轻触重试')
    await dispatch(page, retry, 'bindtap')
    assert.equal(page.data.deskUnread.id, 'in-1')
    assert.equal(page.data.unreadCount, 1)
    assert.equal(actions.filter(a => a === 'markNoteRead').length, 1)
    await page.onOpenDesk()
    assert.equal(find('desk-sheet__history').tag, 'wx-scroll-view')
    assert.equal(byClass(find('desk-sheet__history'), 'desk-sheet__input').length, 0)
    dispatch(page, find('desk-sheet__input'), 'bindinput', { value: '　 ' })
    assert.equal(find('desk-sheet__send').attr.disabled, true)
    dispatch(page, find('desk-sheet__input'), 'bindinput', { value: '写给你' })
    assert.equal(find('desk-sheet__send').attr.disabled, false)
    const sending = dispatch(page, find('desk-sheet__send'), 'bindtap')
    assert.equal(page.data.deskInput, '')
    assert.match(text(find('desk-sheet__row--pending')), /写给你.*投递中/)
    assert.ok(!find('desk-sheet__input').attr.disabled)
    dispatch(page, find('desk-sheet__input'), 'bindinput', { value: '下一封' })
    page.setData({ sessionError: true })
    reply.resolve(new Error('模拟回执丢失'))
    await sending
    page.setData({ sessionError: false })
    assert.equal(page.data.deskBusy, false)
    page.onCloseDesk()
    await page.onOpenDesk()
    const button = find('desk-sheet__retry')
    assert.equal(button.tag, 'wx-button')
    assert.match(text(find('desk-sheet__row')), /写给你.*重新送出/)
    await dispatch(page, button, 'bindtap')
    await dispatch(page, button, 'bindtap')
    assert.equal(sends.length, 2)
    assert.ok(sends[0].requestId)
    assert.equal(sends[0].requestId, sends[1].requestId)
    assert.equal(sends[1].content, '写给你')
    assert.equal(page.data.deskInput, '下一封')
    assert.equal(find('desk-sheet__retry'), undefined)
    assert.equal(page.data.deskRows[0].id, 'sent')
    page.onCloseDesk()
    await page.onAcceptDeskNote()
    page.onHide()
    assert.equal(clock.pending(), 0)
    assert.equal(page.data.deskStamped, false)
    assert.equal(page.data.deskUnread, null)
  } finally { page.onUnload() }
}

async function verifyRecentRetap() {
  const scrolls = []
  const run = fixture({ moments: async () => [moment('a'), moment('b'), moment('c')], pageScrollTo: o => scrolls.push(o) })
  const { page, patches } = run
  const find = name => byClass(render(page.data), name)[0]
  const scroll = scrollLeft => dispatch(page, find('recent__scroller'), 'bindscroll', { scrollLeft, scrollWidth: 1020 })
  try {
    await page.onLoad({})
    await page.onShow()
    page.onRetapCurrentTab()
    assert.equal(scrolls.length, 0)
    assert.equal(text(find('recent__position')), '01 / 03')
    scroll(335)
    assert.equal(text(find('recent__position')), '02 / 03')
    const count = patches.length
    scroll(340)
    scroll(350)
    assert.equal(patches.length, count)
    page.onPageScroll({ scrollTop: 420 })
    page.onRetapCurrentTab()
    assert.equal(scrolls[0].scrollTop, 0)
    assert.equal(page.data.recentScroll, 'returning')
    assert.equal(find('recent__scroller').attr.scrollIntoView, 'home-recent-start')
    assert.equal(find('recent__scroller').attr.scrollWithAnimation, true)
    scroll(0)
    assert.equal(text(find('recent__position')), '01 / 03')
    assert.equal(page.data.recentScroll, 'start')
  } finally { page.onUnload() }
}

async function verifyDeskShortNotes() {
  const reply = deferred()
  const saves = new Map()
  const sends = []
  const vibrations = []
  const run = fixture({ throughCloud: true, sheetWx: { vibrateShort: ({ type }) => vibrations.push(type) },
    async ritualCloud(action, payload) {
      if (action === 'getCapsuleSummary') return { unlockedToday: [] }
      if (action === 'getLatestNote') return { unread: null, latest: null }
      if (action === 'listNotes') return []
      assert.equal(action, 'sendNote')
      const { requestId, content } = payload
      sends.push([content, requestId])
      if (!saves.has(requestId)) saves.set(requestId, { id: requestId, content, fromRole: 'B', toRole: 'A', readAt: null, createdAt: Date.now() })
      if (sends.length === 1) {
        await reply.promise
        return new Error('合成回执丢失')
      }
      return saves.get(requestId)
    },
  })
  const { page } = run
  try {
    await page.onLoad({})
    await page.onShow()
    await page.onOpenDesk()
    const buttons = () => byClass(render(page.data), 'desk-sheet__short-note')
    const tap = button => dispatch(page, button, 'bindtap')
    assert.deepEqual(Array.from(buttons(), text), ['收到啦', '抱抱你', '马上回家', '想你'])
    assert.equal(sends.length, 0, '空便签簿不会自动发送')
    page.onDeskInput({ detail: { value: '保留正在写的纸条' } })
    const first = buttons()[0]
    const firstAttempt = tap(first)
    assert.ok(buttons().every(button => button.attr.disabled))
    tap(first)
    tap(buttons()[1])
    assert.equal(sends.length, 1)
    reply.resolve()
    await firstAttempt
    assert.equal(text(byClass(render(page.data), 'desk-sheet__retry')[0]), '重新送出')
    await tap(buttons()[1])
    await tap(buttons()[0])
    assert.deepEqual(sends.map(([content]) => content), ['收到啦', '抱抱你', '收到啦'])
    assert.equal(sends[0][1], sends[2][1], '不同短签成功后，原失败短签仍可按同一 ID 重试')
    assert.equal(saves.size, 2)
    assert.deepEqual(Array.from(page.data.deskRows, note => [note.content, note.isMine]), [['收到啦', true], ['抱抱你', true]])
    assert.equal(page.data.deskInput, '保留正在写的纸条')
    assert.deepEqual(vibrations, ['light', 'light', 'light'])
    page.onCloseDesk()
    await tap(first)
    assert.equal(sends.length, 3, '关闭抽屉后忽略旧控件事件')
  } finally {
    page.onUnload()
  }
}

async function verifyHomeRituals() {
  const noteReply = deferred()
  const recentReply = deferred()
  const anniversaryReply = deferred()
  const clock = beijingClock()
  const note = { id: 'desk-in', content: '傍晚一起散步吧', fromRole: 'A', toRole: 'B', fromNickname: '小甲', readAt: null, createdAt: clock.Date.now() }
  const capsule = { id: 'capsule/a', unlockDate: '2026-02-20' }
  const run = fixture({ realApp: true, throughCloud: true, clock,
    moments: () => recentReply.promise,
    nextAnn: () => anniversaryReply.promise,
    randomOldMoments: async () => ({ items: [], remaining: 0, total: 0 }),
    async ritualCloud(action, payload) {
      if (action === 'getLatestNote') return noteReply.promise
      if (action === 'getCapsuleSummary') return { lockedCount: 0, nextLocked: null, unlockedToday: [capsule] }
      if (action === 'listNotes') return [note]
      if (action === 'markNoteRead') { assert.equal(payload.noteId, note.id); return { ok: true } }
      assert.equal(action, 'sendNote')
      assert.equal(payload.content, '好呀')
      assert.ok(payload.requestId)
      return { ...note, id: 'desk-out', content: payload.content, fromRole: 'B', toRole: 'A', fromNickname: '' }
    },
  })
  const { page, actions } = run
  page.route = 'pages/home/home'
  run.pageStack.push(page)
  run.application.onShow({})
  await page.onLoad({})
  const showing = page.onShow()
  await turn()
  assert.deepEqual(actions, ['bootstrap', 'listMoments', 'getNextAnniversary', 'getLatestNote', 'getCapsuleSummary'],
    '最近回忆和纪念日尚待回执时，纸条和胶囊已经发出')
  assert.equal(page.data.capsuleToday.id, capsule.id, '胶囊不受两条慢请求阻塞')
  recentReply.resolve([moment('recent', { momentDate: '2026-02-18' }), moment('earlier', { momentDate: '2026-02-17' })])
  anniversaryReply.resolve({ id: 'ann-dinner', title: '一起吃饭', date: '2026-02-23', daysLeft: 3 })
  await showing
  assert.equal(page.data.nextAnn.title, '一起吃饭')
  assert.equal(page.data.recent.length, 2)
  assert.equal(page.data.deskUnread, null, '首屏不等待纸条')
  noteReply.resolve({ unread: note, latest: note, unreadCount: 1 })
  await turn()
  assert.equal(page.data.deskUnread.author, '小甲')
  assert.equal(page.data.capsuleToday.id, capsule.id)
  const coreReadCount = actions.length
  page.onHide()
  await page.onShow()
  assert.deepEqual(actions.slice(coreReadCount), [], '有纸条/胶囊接口时，15 秒内回页也必须零云调用')
  await page.onOpenDesk()
  assert.equal(page.data.deskRows[0].id, note.id)
  assert.equal(page.data.deskRows[0].isMine, false)
  page.onDeskInput({ detail: { value: '好呀' } })
  await page.onSendDeskNote()
  assert.equal(page.data.deskRows[0].id, 'desk-out')
  const sheet = () => byClass(render(page.data), 'desk-sheet')[0]
  assert.equal(byClass(sheet(), 'desk-sheet__row--mine').length, 1)
  assert.equal(byClass(sheet(), 'desk-note__receipt').length, 0)
  await page.onAcceptDeskNote()
  assert.equal(page.data.deskStamped, true)
  assert.equal(text(byClass(sheet(), 'desk-note__receipt')[0]), '已阅 ✓')
  clock.advanceTo('2026-02-20T12:00:01')
  assert.equal(page.data.deskUnread, null)
  const touch = (clientX, clientY) => ({ identifier: 1, clientX, clientY })
  await page.onDrawPostcard()
  const first = page.data.postcard.id
  page.onPostcardTouchStart({ touches: [touch(0, 0)] })
  await page.onPostcardTouchEnd({ changedTouches: [touch(48, 0)] })
  assert.equal(page.data.postcard.id, first)
  page.onPostcardTouchStart({ touches: [touch(0, 0)] })
  await page.onPostcardTouchEnd({ changedTouches: [touch(60, 40)] })
  assert.equal(page.data.postcard.id, first)
  page.onPostcardTouchStart({ touches: [touch(0, 0)] })
  await page.onPostcardTouchEnd({ changedTouches: [touch(-49, 7)] })
  assert.notEqual(page.data.postcard.id, first)
  const second = page.data.postcard.id
  const before = actions.length
  const swipe = x => {
    page.onPostcardTouchStart({ touches: [touch(0, 0)] })
    return page.onPostcardTouchEnd({ changedTouches: [touch(x, 0)] })
  }
  await swipe(65)
  assert.equal(page.data.postcard.id, first)
  await swipe(65)
  assert.equal(page.postcardCursor, 0)
  assert.equal(page.data.postcard.id, first)
  await swipe(-65)
  assert.equal(page.data.postcard.id, second)
  await swipe(65)
  await dispatch(page, byClass(render(page.data), 'home-postcard__again')[0], 'bindtap')
  assert.equal(page.data.postcard.id, second)
  assert.equal(page.postcardHistory.length, 2)
  assert.equal(actions.length, before)
  const story = byClass(render(page.data), 'home-postcard__story')[0]
  const buttons = byClass(render(page.data), 'home-postcard__actions')[0].children
  assert.deepEqual(Array.from(buttons, text), ['再拾一张', '存明信片'])
  dispatch(page, buttons[1], 'bindtap')
  assert.equal(page.data.postcardExport.id, page.data.postcard.id)
  page.onClosePostcardExport()
  dispatch(page, story, 'bindlongpress')
  assert.equal(page.data.postcardExport.id, page.data.postcard.id)
  dispatch(page, story, 'bindtap')
  assert.equal(run.navigations.length, 0)
  page.onClosePostcardExport()
  await page.applyRecentDeletion(first, { isCurrent: () => true })
  assert.equal(page.postcardCursor, -1)
  assert.equal(page.postcardHistory.length, 0)
  page.onOpenCapsule()
  assert.ok(run.navigations.includes('/pages/moment-detail/moment-detail?id=capsule%2Fa'))
  page.onUnload()
}

async function verifyCapsuleAndUnreadQueue() {
  const clock = beijingClock()
  const notes = ['第一张纸条', '第二张纸条'].map((content, i) => ({
    id: `note-${i}`, content, fromRole: 'A', toRole: 'B', readAt: null, createdAt: clock.Date.now(),
  }))
  const today = ['due-1', 'due-2'].map(id => ({ id, unlockDate: '2026-02-20' }))
  const next = { id: 'locked', unlockDate: '2026-02-23', daysLeft: 3 }
  const locked = moment(next.id, { authorRole: 'A', createdAt: clock.Date.now(), momentDate: '2026-02-18',
    capsuleLocked: true, capsuleDaysLeft: 3, unlockDate: next.unlockDate, content: '封内内容', images: ['/private.jpg'] })
  const earlier = moment('older', { momentDate: '2026-02-17', mood: 'sunny', location: { name: '花园' } })
  const run = fixture({ realApp: true, throughCloud: true, clock, moments: async () => [locked, earlier],
    async ritualCloud(action, payload) {
      if (action === 'getCapsuleSummary') return { lockedCount: 1, nextLocked: next, unlockedToday: today }
      if (action === 'getLatestNote') return { unread: notes[0], latest: notes[0], unreadCount: notes.length }
      if (action === 'listWishes') return { items: [], version: 3, counts: { done: 2, total: 3, open: 1 } }
      assert.equal(action, 'markNoteRead')
      assert.equal(payload.noteId, notes[0].id)
      notes.shift()
      return { ok: true }
    },
  })
  const { page, actions, storage } = run
  page.route = 'pages/home/home'
  run.pageStack.push(page)
  run.application.onShow({})
  await page.onLoad({})
  await page.onShow()
  await turn()
  const view = () => render(page.data)
  assert.match(text(byClass(view(), 'recent-capsule')[0]), /寄给未来的时光胶囊还有 3 天拆封/)
  assert.doesNotMatch(text(view()), /封内内容/)
  assert.equal(page.partnerMemories.find(row => row.id === locked.id).snippet, '寄来一封时光胶囊')
  const pool = page.homePostcardPool([locked])
  assert.ok(pool.every(row => row.id !== locked.id))
  assert.equal(pool[0].moodLabel, '晴')
  assert.equal(pool[0].location, '花园')
  assert.match(text(byClass(view(), 'capsule-seal')[0]), /有 2 封寄给今天/)
  assert.equal(byClass(view(), 'capsule-next').length, 0)
  assert.match(text(view()), /还有 1 张未读/)

  await run.readWishes()
  const readCount = actions.length
  const openedKey = 'ours_capsule_opened_v1'
  storage.set(openedKey, [JSON.stringify([run.space(), today[0].id])])
  page.onHide()
  await page.onShow()
  assert.equal(page.data.capsuleToday.id, today[1].id)
  assert.match(text(byClass(view(), 'home-wishes')[0]), /已赴约 2 \/ 3/)
  assert.deepEqual(actions.slice(readCount), [])
  storage.set(openedKey, today.map(({ id }) => JSON.stringify([run.space(), id])))
  page.onHide()
  await page.onShow()
  assert.equal(page.data.capsuleToday, null)
  assert.match(text(byClass(view(), 'capsule-next')[0]), /最近一封 3 天后拆封/)
  assert.deepEqual(actions.slice(readCount), [])

  await dispatch(page, byClass(view(), 'desk-note__action')[0], 'bindtap')
  assert.equal(page.ritualRead, null)
  assert.deepEqual(actions.slice(readCount), ['markNoteRead', 'getLatestNote'])
  clock.advanceTo('2026-02-20T12:00:01')
  assert.equal(page.data.deskUnread.content, '第二张纸条')
  assert.equal(page.data.unreadCount, 1)
  clock.advanceTo('2026-02-21T00:00:01')
  assert.match(text(byClass(view(), 'recent-capsule')[0]), /还有 2 天拆封/)
  assert.match(text(byClass(view(), 'capsule-next')[0]), /最近一封 2 天后拆封/)
  clock.advanceTo('2026-02-23T00:00:01')
  assert.match(text(byClass(view(), 'recent-capsule')[0]), /已到拆封日/)
  assert.doesNotMatch(text(view()), /封内内容|还有 0 天/)
  dispatch(page, byClass(view(), 'recent-card--sealed')[0], 'bindtap')
  assert.equal(run.navigations.at(-1), '/pages/moment-detail/moment-detail?id=locked')
  page.onHide()
  await page.applyRecentDeletion(locked.id, { isCurrent: () => true })
  assert.equal(page.data.nextLockedCapsule, null)
  assert.equal(byClass(view(), 'recent-capsule').length, 0)
  page.onUnload()
}

async function verifyRitualRefreshAfterWritesAndFailures() {
  const clock = beijingClock()
  let nextLocked = null
  let note = null
  const failing = new Set()
  const priorNote = deferred()
  let deferNote = false
  const run = fixture({ realApp: true, throughCloud: true, clock,
    detailCloud: async (action, payload) => {
      if (action === 'addMoment' || action === 'updateMomentFields') {
        nextLocked = { id: 'fresh-capsule', unlockDate: payload.unlockDate }
      } else if (action === 'deleteMoment') nextLocked = null
      else assert.fail(action)
      return { id: 'fresh-capsule' }
    },
    async ritualCloud(action) {
      if (failing.has(action)) throw new Error('temporary network interruption')
      if (action === 'getCapsuleSummary') return { lockedCount: Number(!!nextLocked), nextLocked, unlockedToday: [] }
      if (action === 'listNotes') return note ? [note] : []
      assert.equal(action, 'getLatestNote')
      if (deferNote) return priorNote.promise
      return { unread: note, latest: note, unreadCount: Number(!!note) }
    },
  })
  const { page, actions, cloudApi } = run
  run.pageStack.push(page)
  run.application.onShow({})
  await page.onLoad({})
  await page.onShow()
  await turn()
  const count = action => actions.filter(value => value === action).length
  const writes = [['addMoment', '2026-02-23'], ['updateMomentFields', '2026-02-26'], ['deleteMoment', null]]
  for (const [action, unlockDate] of writes) {
    const reads = count('getCapsuleSummary')
    page.onHide()
    await cloudApi.callOurs(action, { coupleId: run.space(), momentId: 'fresh-capsule', unlockDate })
    await page.onShow()
    await turn()
    assert.equal(count('getCapsuleSummary'), reads + 1, `${action} 后 15 秒内回首页立即发起读取`)
    assert.equal(page.data.nextLockedCapsule?.unlockDate ?? null, unlockDate)
  }

  note = { id: 'partner-note', content: '下拉刚收到', fromRole: 'A', readAt: null, createdAt: clock.Date.now() }
  deferNote = true
  await page.onPullDownRefresh()
  const reads = count('getLatestNote')
  deferNote = false
  await page.onPullDownRefresh()
  await turn()
  assert.equal(count('getLatestNote'), reads + 1, '下拉绕过节流和在途请求合并')
  assert.equal(page.data.deskUnread.content, note.content)
  priorNote.resolve({ unread: null, latest: null, unreadCount: 0 })
  await turn()
  assert.equal(page.data.deskUnread.id, note.id, '旧下拉回执不能覆盖新纸条')

  for (const failedReads of [['getLatestNote'], ['getCapsuleSummary'], ['getLatestNote', 'getCapsuleSummary']]) {
    failedReads.forEach(action => failing.add(action))
    await page.onPullDownRefresh()
    await turn()
    clock.advanceTo(clock.Date.now() + 400)
    await turn()
    assert.equal(page.ritualRead, null, `传输重试结束后，${failedReads.join('、')} 失败不写节流时间`)
    failing.clear()
    const attempts = count('getLatestNote')
    page.onHide()
    await page.onShow()
    await turn()
    assert.equal(count('getLatestNote'), attempts + 1, '同一秒返页即重试')
    assert.equal(page.data.deskUnread.id, note.id)
  }
  await page.onOpenDesk()
  const textarea = byClass(render(page.data), 'desk-sheet__input')[0]
  assert.equal(String(textarea.attr.cursorSpacing), '36')
  page.onUnload()
}

async function verifyWishCountsRejectOldWriteRace() {
  const olderReads = [deferred(), deferred()]
  const initial = { total: 1, open: 1, done: 0 }
  const written = { total: 1, open: 0, done: 1 }
  let next = 0
  const run = fixture({ throughCloud: true,
    detailCloud: async action => {
      assert.equal(action, 'fulfillWish')
      return { version: 8 }
    },
    async ritualCloud(action) {
      if (action === 'getLatestNote') return { unread: null, latest: null }
      if (action === 'getCapsuleSummary') return { unlockedToday: [] }
      assert.equal(action, 'listWishes')
      return [
        { items: [], version: 7, counts: initial }, olderReads[0].promise, olderReads[1].promise,
        { items: [], version: 8, counts: written },
      ][next++]
    },
  })
  await run.page.onShow()
  await run.readWishes()
  assert.deepEqual(run.peekWishCounts(), initial)
  const old = olderReads.map(() => run.readWishes())
  await turn()
  await run.writeWish('fulfillWish', { wishId: 'wish', fulfilled: true, version: 7 })
  assert.equal(run.peekWishCounts(), undefined)
  const snapshot = { items: [], version: 7, counts: initial }
  olderReads[0].resolve(snapshot)
  await old[0]
  assert.equal(run.peekWishCounts(), undefined, '旧请求先于新读到达，也不能复活旧计数')
  await run.readWishes()
  olderReads[1].resolve(snapshot)
  await old[1]
  assert.deepEqual(run.peekWishCounts(), written)
  run.page.onUnload()
}

async function verifyCollectionCoversAfterEdits() {
  const clock = beijingClock()
  const stale = deferred()
  const rows = { 'one:part': '/before.jpg', one: '/unrelated.jpg' }
  let hold = false
  const run = fixture({ clock, throughCloud: true, detailCloud: async (action, payload) => {
    if (action === 'getCollectionCovers') {
      if (hold) return stale.promise
      return payload.ids.filter(id => rows[id]).map(id => ({ id, excerpt: id, src: rows[id], original: rows[id] }))
    }
    if (action === 'updateMomentFields') rows[payload.momentId] = '/after.jpg'
    else if (action === 'deleteMoment') delete rows[payload.momentId]
    else assert.fail(action)
    return {}
  } })
  await run.page.onShow()
  const { readCollectionCover: read, invalidateCollectionCover } = run.loadCollectionCovers()
  async function flushCoverReads() {
    clock.advanceTo(clock.Date.now() + 24)
    await turn()
  }
  const originals = [read('one:part', 1), read('one:part', 2), read('one', 1)]
  await flushCoverReads()
  assert.deepEqual(await Promise.all(originals).then(values => values.map(item => item.src)),
    ['/before.jpg', '/before.jpg', '/unrelated.jpg'])
  hold = true
  const old = read('one:part', 3)
  await flushCoverReads()
  await run.cloudApi.callOurs('updateMomentFields', { coupleId: run.space(), momentId: 'one:part' })
  assert.equal(await old, null)
  const unrelatedReads = run.actions.length
  assert.equal((await read('one', 1)).src, '/unrelated.jpg')
  assert.equal(run.actions.length, unrelatedReads)
  hold = false
  const newReads = [1, 2, 3].map(version => read('one:part', version))
  await flushCoverReads()
  stale.resolve([{ id: 'one:part', excerpt: '', src: '/stale.jpg', original: '/stale.jpg' }])
  await turn()
  assert.deepEqual((await Promise.all(newReads)).map(item => item.src), Array(3).fill('/after.jpg'))
  assert.equal((await read('one:part', 3)).src, '/after.jpg')
  await run.deleteMoment('one:part')
  const deleted = read('one:part', 1)
  await flushCoverReads()
  assert.equal(await deleted, null)
  const queued = read('one', 2)
  invalidateCollectionCover()
  assert.equal(await queued, null)
  const newQueued = read('one', 2)
  const expectedActions = run.actions.length + 1
  await flushCoverReads()
  assert.equal((await newQueued).src, '/unrelated.jpg')
  assert.equal(run.actions.length, expectedActions)
  run.page.onUnload()
}

async function verifyCloudRevisionAndRetryPolicies() {
  const clock = beijingClock()
  const heavyActions = ['getAnnualZine', 'listMapPlaces', 'listMomentCollections', 'getYearHeatmap', 'getMomentsStats']
  const heavyReply = deferred()
  const pageReply = deferred()
  const attempts = new Map()
  const requests = []
  let listAttempts = 0
  const run = fixture({ clock, throughCloud: true, onCloudRequest: request => requests.push(request),
    moments: async () => ++listAttempts === 1 ? pageReply.promise : [],
    detailCloud: async (action, payload) => {
      if (heavyActions.includes(action)) return heavyReply.promise
      if (['addPick', 'updatePick', 'deletePick'].includes(action)) return { id: 'pick' }
      assert.ok(['addLoverNote', 'updateLoverNote', 'deleteLoverNote'].includes(action), action)
      const count = (attempts.get(action) || 0) + 1
      attempts.set(action, count)
      if (count === 1 || payload.noteId === 'cancelled') throw new Error('模拟弱网断线')
      return { id: payload.noteId, version: payload.version + 1 }
    },
  })
  const { cloudApi } = run
  const payload = { coupleId: run.space() }
  const aggregate = heavyActions.map(action => cloudApi.callOurs(action, payload))
  const list = cloudApi.callOurs('listMoments', { ...payload, recentPreview: true, recentPreviewOrder: 'published' })
  await turn()
  clock.advanceTo(clock.Date.now() + 5400)
  await list
  assert.equal(listAttempts, 2, '普通分页 5 秒超时并发补读')
  assert.equal(run.actions.filter(action => heavyActions.includes(action)).length, 5)
  clock.advanceTo(clock.Date.now() + 5000)
  heavyReply.resolve({ ok: true })
  await Promise.all(aggregate)
  assert.equal(run.actions.filter(action => heavyActions.includes(action)).length, 5, '聚合慢回包只请求一次')
  pageReply.resolve([])
  for (const action of ['addPick', 'updatePick', 'deletePick']) {
    const revision = cloudApi.getHomeWriteRevision()
    const pending = cloudApi.callOurs(action, payload)
    assert.equal(cloudApi.getHomeWriteRevision(), undefined)
    await pending
    assert.equal(cloudApi.getHomeWriteRevision(), revision + 1)
  }
  for (const action of ['addLoverNote', 'updateLoverNote', 'deleteLoverNote']) {
    const note = { ...payload, noteId: 'stable-id', version: 4 }
    const write = cloudApi.callOurs(action, note, { canRetry: () => true })
    await turn()
    clock.advanceTo(clock.Date.now() + 400)
    assert.deepEqual(await write, { id: note.noteId, version: note.version + 1 })
    assert.deepEqual(requests.filter(request => request.action === action).map(request => request.payload), [note, note])
  }
  const cancelled = cloudApi.callOurs('addLoverNote', { ...payload, noteId: 'cancelled' }, { canRetry: () => false })
  await assert.rejects(cancelled, /弱网断线/)
  assert.equal(attempts.get('addLoverNote'), 3)
}

async function verifyVersionedReadsSendBusinessDate() {
  const clock = beijingClock('2026-02-20T23:59:59')
  const requests = []
  const { store, mapStore } = fixture({ clock, throughCloud: true,
    onCloudRequest: request => requests.push(request),
    detailCloud: async (action, payload) => {
      const date = new clock.Date(clock.Date.now() + 8 * 3_600_000).toISOString().slice(0, 10)
      const warm = payload.expectedTimelineVersion === 0 && payload.expectedDate === date
      if (action === 'listMoments') return { items: [], timelineVersion: 0, timelineUnchanged: warm, hasMore: false }
      if (action === 'listMomentCollections') return warm ? { timelineVersion: 0, timelineUnchanged: true } :
        { timelineVersion: 0, tags: [], places: [] }
      assert.equal(action, 'listMapPlaces')
      return warm ? { timelineVersion: 0, unchanged: true, mapProtocol: 2 } :
        { timelineVersion: 0, mapProtocol: 2, places: [], cities: [] }
    },
  })
  const legacy = await store.listMomentsPage({ cursor: null, expectedTimelineVersion: 0 })
  assert.equal(legacy.timelineUnchanged, false)
  assert.equal('expectedDate' in requests.at(-1).payload, false)
  assert.deepEqual((await store.listMomentCollections(0)).tags, [])
  assert.equal('expectedDate' in requests.at(-1).payload, false)
  const cachedDate = legacy.cachedDate
  assert.equal(cachedDate, '2026-02-20')
  assert.equal((await store.listMomentsPage({ cursor: null, expectedTimelineVersion: 0, expectedDate: cachedDate })).timelineUnchanged, true)
  assert.equal((await store.listMomentCollections(0, cachedDate)).timelineUnchanged, true)
  const beforeMidnight = await mapStore.listMapPlaces({ deferCoverUrls: true })
  assert.equal(await mapStore.listMapPlaces({ deferCoverUrls: true }), beforeMidnight)
  await mapStore.assertMapTimelineVersion(0, beforeMidnight.cachedDate)
  assert.deepEqual(requests.map(({ action, payload }) => [action, payload.expectedTimelineVersion, payload.expectedDate]), [
    ['listMoments', 0, undefined], ['listMomentCollections', 0, undefined],
    ['listMoments', 0, cachedDate], ['listMomentCollections', 0, cachedDate],
    ['listMapPlaces', undefined, undefined], ['listMapPlaces', 0, cachedDate], ['listMapPlaces', 0, cachedDate],
  ])
  clock.advanceTo('2026-02-21T00:00:00')
  const afterMidnight = await mapStore.listMapPlaces({ deferCoverUrls: true })
  assert.notEqual(afterMidnight, beforeMidnight)
  assert.equal(afterMidnight.cachedDate, '2026-02-21')
  assert.equal(requests.at(-1).payload.expectedTimelineVersion, 0)
  assert.equal(requests.at(-1).payload.expectedDate, beforeMidnight.cachedDate)
}

async function verifyHomeRoundTripCalls() {
  const readActions = ['bootstrap', 'listMoments', 'getNextAnniversary']
  const roundTrip = async ({ page }) => { page.onHide(); await page.onShow() }
  const start = async options => {
    const run = fixture({ realApp: true, throughCloud: true, ...options })
    run.page.route = 'pages/home/home'
    run.pageStack.push(run.page)
    run.application.onShow({})
    await run.page.onLoad({})
    await run.page.onShow()
    assert.deepEqual(run.actions, readActions)
    run.actions.length = 0
    return run
  }
  const measure = async allowHomeCache => {
    const run = await start({ allowHomeCache })
    const counts = []
    for (let index = 0; index < 3; index++) {
      await roundTrip(run)
      assert.deepEqual(run.actions, allowHomeCache ? [] : readActions)
      counts.push(run.actions.length)
      run.actions.length = 0
    }
    run.page.onUnload()
    return counts
  }
  const before = await measure(false)
  const after = await measure(true)
  assert.deepEqual([before, after], [[3, 3, 3], [0, 0, 0]])
  console.log(`  三轮无写入往返，wx.cloud.callFunction 对照 ${before.join('+')} → ${after.join('+')}`)

  const clock = beijingClock('2026-02-20T23:59:58')
  let bootstrapResult = ready
  const run = await start({
    clock, bootstrap: async () => bootstrapResult, nextAnn: async () => anniversary('纪念日'),
    navigate: options => options.success?.({ errMsg: 'navigateTo:ok' }),
  })
  const [picks] = byClass(render(run.page.data), 'home-picks')
  await dispatch(run.page, picks, 'bindtap')
  await dispatch(run.page, picks, 'bindtap')
  assert.deepEqual(run.navigations, ['/subpages/picks/picks'])
  await roundTrip(run)
  assert.deepEqual(run.actions, [], '点开签筒并在缓存窗口内返回首页，入口发起 0 次云调用')

  const expectRefresh = async visit => {
    run.actions.length = 0
    await visit()
    assert.deepEqual(run.actions, readActions)
  }
  await expectRefresh(() => run.page.onPullDownRefresh())
  await run.deleteMoment('fixture-moment')
  assert.equal(run.actions.at(-1), 'deleteMoment')
  await expectRefresh(() => roundTrip(run))
  run.application.onShow({})
  await expectRefresh(() => roundTrip(run))
  run.page.onHide()
  clock.advanceTo('2026-02-21T00:00:01')
  await expectRefresh(() => run.page.onShow())
  clock.advanceTo('2026-02-21T00:00:17')
  await expectRefresh(() => roundTrip(run))
  bootstrapResult = { ...ready, openid: 'new-account' }
  await run.syncExternalSession()
  await expectRefresh(() => roundTrip(run))
  bootstrapResult = { status: 'expired', openid: 'new-account' }
  await run.syncExternalSession()
  run.actions.length = 0
  await roundTrip(run)
  assert.deepEqual(run.actions, ['bootstrap'])
  assert.equal(run.page.data.ready, false)
  assert.equal(run.page.data.nextAnn, null)
  assert.deepEqual(ids(run.page), [])
  assert.equal(run.redirects.at(-1), '/pages/setup/setup')
  run.page.onUnload()
}

async function homeReturnFixture(clock) {
  const destination = '/subpages/anniversaries/anniversaries'
  const readActions = ['bootstrap', 'listMoments', 'getNextAnniversary']
  const coverUrl = index => `https://storage.example.test/cover-${index}.jpg?signature=fixture-${index}`
  let record = { id: 'fixture-anniversary', title: '合成纪念日', date: '2026-02-23', yearly: false }
  let rows = Array.from({ length: 5 }, (_, index) => ({
    id: `fixture-${index}`, content: `第 ${index + 1} 条记录`, momentDate: '2026-02-19',
    authorRole: index % 2 ? 'A' : 'B', imageCount: 1, livePhotoCount: 0, hasVideo: false, hasVoice: false,
    coverSource: coverUrl(index), coverFileID: `cloud://fixture/cover-${index}.jpg`,
    coverOriginalSource: `cloud://fixture/original-${index}.jpg`,
  }))
  let server = ready
  const run = fixture({
    clock, realApp: true, throughCloud: true, realHomeView: true,
    bootstrap: async () => server,
    moments: async () => rows,
    listAnn: async () => record ? [record] : [],
    nextAnn: async () => {
      if (!record) return null
      const daysLeft = Math.ceil((Date.parse(`${record.date}T00:00:00+08:00`) - clock.Date.now()) / 86400000)
      return { ...record, daysLeft, label: `还有 ${daysLeft} 天` }
    },
    navigate(options) { options.success?.(); options.complete?.() },
  })
  const { page, application, pageStack, actions, navigations, patches, patchBytes, themeChrome, storage } = run
  const view = () => render(page.data)
  const cards = () => byClass(view(), 'recent-card')
  const images = () => byClass(view(), 'recent-card__image')
  page.route = 'pages/home/home'
  pageStack.push(page)
  application.onShow({})
  await page.onLoad({})
  await page.onShow()
  await turn()
  assert.deepEqual(actions, readActions)
  for (const image of images()) dispatch(page, image, 'bindload')

  async function roundTrip(advance) {
    const occurrenceDate = text(byClass(view(), 'ann__date')[0])
    const day = new clock.Date(clock.Date.now() + 8 * 3600000).toISOString().slice(0, 10)
    dispatch(page, byClass(view(), 'ann__open')[0] || byClass(view(), 'ann-entry')[0], 'bindtap')
    const url = navigations.at(-1)
    assert.equal(url, occurrenceDate ? anniversaryFocusUrl('fixture-anniversary', occurrenceDate, day) : destination)
    page.onHide()
    const target = run.loadAnniversariesPage()
    target.route = destination.slice(1)
    pageStack.push(target)
    target.onLoad(Object.fromEntries(new URL(url, 'https://fixture.test').searchParams))
    await target.onShow()
    assert.equal(target.data.list[0]?.title, record?.title)
    advance()
    target.onHide()
    target.onUnload()
    assert.equal(pageStack.pop(), target)
    return measureRefresh(() => page.onShow())
  }

  async function measureRefresh(refresh) {
    const patchStart = patches.length
    const actionStart = actions.length
    const chromeStart = themeChrome.length
    await refresh()
    await turn()
    return {
      patches: patches.slice(patchStart),
      bytes: patchBytes.slice(patchStart).reduce((sum, size) => sum + size, 0),
      cloud: actions.slice(actionStart),
      chrome: themeChrome.slice(chromeStart),
    }
  }
  return {
    ...run, view, cards, images, roundTrip, measureRefresh, readActions, coverUrl,
    rows: () => rows, setRows: value => { rows = value }, setRecord: value => { record = value },
    setServer: value => { server = value },
  }
}

async function verifyHomeReturnSubmissions() {
  for (const seconds of [5, 20]) {
    const clock = beijingClock()
    const { page, view, cards, images, roundTrip, readActions, coverUrl } = await homeReturnFixture(clock)
    const beforeView = JSON.stringify(view())
    const content = () => cards().map(node => [node.attr['data-id'], text(byClass(node, 'recent-card__caption')[0])])
    const before = content()
    const beforeImages = images().map(node => node.attr)
    assert.equal(before.length, 5)
    assert.deepEqual(beforeImages.map(node => node.src), Array.from({ length: 5 }, (_, index) => coverUrl(index)))
    const result = await roundTrip(() => clock.advanceTo(`2026-02-20T12:00:${String(seconds).padStart(2, '0')}`))
    assert.equal(JSON.stringify(view()), beforeView, '相同回包下返页模板完整一致')
    assert.deepEqual(content(), before)
    assert.deepEqual(images().map(node => node.attr), beforeImages)
    assert.match(anniversaryText(page), /合成纪念日2026-02-23还有 3 天/)
    assert.deepEqual(result.cloud, seconds === 20 ? readActions : [])
    assert.equal(page.data.navigating, false)
    assert.deepEqual(result.chrome, [], '主题未变化时返页复用同一个页面的原生样式')
    console.log(`  纪念日返回 ${seconds} 秒：setData ${result.patches.length} 次 / ${result.bytes} B，云调用 ${result.cloud.length} 次，可见卡片 ${cards().length} 张`)
    const [maxPatches, maxBytes] = seconds === 20 ? [5, 104] : [1, 20]
    const navigationReset = result.patches.filter(patch => Object.hasOwn(patch, 'openingAnniversary'))
    assert.deepEqual(navigationReset, [{ navigating: false, openingAnniversary: false }])
    const waitingStateBytes = Buffer.byteLength(',"openingAnniversary":false', 'utf8')
    assert.ok(result.patches.length <= maxPatches && result.bytes - waitingStateBytes <= maxBytes, '相同页面数据无需重复提交')
    for (const patch of result.patches) {
      assert.ok(Object.keys(patch).every(key => ['navigating', 'openingAnniversary', 'recentLoading', 'annLoading'].includes(key)))
    }
    page.onUnload()
  }
}

async function verifyHomeNormalRefreshSubmissions(foreground) {
  const clock = beijingClock()
  const { page, application, view, cards, calls, measureRefresh, readActions } = await homeReturnFixture(clock)
  const before = JSON.stringify(view())
  const result = await measureRefresh(async () => {
    if (!foreground) return page.onPullDownRefresh()
    for (const second of [1, 2, 3]) {
      page.onHide()
      clock.advanceTo(`2026-02-20T12:00:0${second}`)
      application.onShow({})
      await page.onShow()
    }
  })
  const scenario = foreground ? '前后台 3 次' : '正常下拉'
  console.log(`  ${scenario}：setData ${result.patches.length} 次 / ${result.bytes} B，云调用 ${result.cloud.length} 次，可见卡片 ${cards().length} 张`)
  assert.equal(cards().length, 5)
  assert.equal(JSON.stringify(view()), before, '相同回包下刷新前后的模板完整一致')
  assert.deepEqual(result.cloud, foreground ? [...readActions, ...readActions, ...readActions] : readActions)
  assert.equal(calls.stop, foreground ? 0 : 1)
  const [maxPatches, maxBytes] = foreground ? [12, 252] : [4, 84]
  assert.ok(result.patches.length <= maxPatches && result.bytes <= maxBytes, '正常刷新只提交可见进度')
  assert.ok(result.patches.every(patch => !Object.hasOwn(patch, 'sessionLoading')))
  page.onUnload()
}

async function verifyHomeRefreshSessionFailure() {
  const clock = beijingClock()
  const { page, view, calls, setServer, measureRefresh, readActions } = await homeReturnFixture(clock)
  const snapshot = () => JSON.stringify(view())
  const before = snapshot()
  const status = () => byClass(view(), 'home-status')[0]
  const failure = deferred()
  setServer(failure.promise)
  const pull = await measureRefresh(async () => {
    const refreshing = page.onPullDownRefresh()
    await turn()
    assert.equal(status(), undefined)
    assert.match(anniversaryText(page), /正在更新纪念日…/)
    failure.reject(new Error('合成会话请求失败'))
    await turn()
    clock.advanceTo('2026-02-20T12:00:00.400')
    await refreshing
  })
  assert.deepEqual(pull.cloud, ['bootstrap', ...readActions])
  assert.equal(calls.stop, 1)
  assert.match(text(status()), /轻触重新连线/)

  const recovery = deferred()
  setServer(recovery.promise)
  const retry = await measureRefresh(async () => {
    const retrying = dispatch(page, status(), 'bindtap')
    await turn()
    assert.match(text(status()), /正在重新连线…/)
    recovery.resolve(ready)
    await retrying
  })
  assert.deepEqual(retry.cloud, ['bootstrap'])
  assert.equal(snapshot(), before, '关系恢复后回到原卡片和纪念日')
  page.onUnload()
}

async function verifyHomeReturnChanges() {
  const clock = beijingClock('2026-02-20T23:58:00')
  const run = await homeReturnFixture(clock)
  const { page, view, cards, images, roundTrip, readActions, storage } = run
  const [first, second, ...rest] = run.rows()
  const returnAt = async time => {
    const result = await roundTrip(() => clock.advanceTo(time))
    assert.deepEqual(result.cloud, readActions)
    return result
  }
  const captions = () => cards().map(node => text(byClass(node, 'recent-card__caption')[0]))
  const date = () => text(byClass(cards()[0], 'recent-card__date')[0])
  const days = () => text(byClass(view(), 'hero__day-num')[0])
  const oldImage = images()[0]
  const oldDays = days()
  const edited = { ...first, content: '第 1 条更新', momentDate: '2026-02-18', authorRole: 'A', hasVideo: true }
  run.setRows([edited, second, ...rest])
  run.setRecord({ id: 'fixture-anniversary', title: '合成纪念日', date: '2026-02-24', yearly: false })
  run.setServer({ ...ready, couple: { ...couple, startDate: '2026-01-11', memberA: { nickname: '搭档' } } })
  storage.set('OURS_THEME_ID', 'mint')
  const changed = await returnAt('2026-02-20T23:58:20')
  assert.equal(cards().length, 5)
  assert.equal(captions()[0], edited.content)
  assert.equal(date(), '2026.02.18 · WED')
  assert.equal(page.data.recent[0].authorLabel, '搭档')
  assert.equal(byClass(cards()[0], 'recent-card__play').length, 1)
  assert.equal(images()[0].attr['data-token'], oldImage.attr['data-token'])
  assert.match(anniversaryText(page), /合成纪念日2026-02-24还有 4 天/)
  assert.equal(text(byClass(view(), 'hero__since')[0]), '始于 2026.01.11')
  assert.equal(Number(days()), Number(oldDays) - 1)
  assert.match(byClass(view(), 'page')[0].attr.style, /--c-bg:#F3F6F3/)
  assert.equal(byClass(view(), 'fab').length, 0)
  assert.equal(changed.chrome.find(([method]) => method === 'setNavigationBarColor')[1].backgroundColor, '#F3F6F3')

  const renewed = { ...edited, coverSource: `${first.coverSource}-renewed` }
  run.setRows([renewed, second, ...rest])
  await returnAt('2026-02-20T23:58:40')
  assert.equal(page.data.recent[0].coverSource, renewed.coverSource, '新签名仍进入页面状态')
  assert.deepEqual(images()[0].attr, oldImage.attr, '已加载的同文件封面保留原地址和事件 token')

  run.setRows([second, renewed, ...rest])
  await returnAt('2026-02-20T23:59:00')
  assert.deepEqual(cards().map(node => node.attr['data-id']), [second.id, first.id, ...rest.map(row => row.id)])
  assert.deepEqual(images()[1].attr, oldImage.attr)

  run.setRows([second, ...rest])
  await returnAt('2026-02-21T00:00:01')
  assert.equal(cards().length, 4)
  assert.ok(!cards().some(node => node.attr['data-id'] === first.id))
  assert.match(anniversaryText(page), /合成纪念日2026-02-24还有 3 天/)
  assert.equal(days(), oldDays)

  const other = { ...couple, id: 'fixture-other-space', startDate: '2026-02-01', memberB: null }
  run.setServer({ ...ready, openid: 'fixture-other-account', role: 'A', couple: other })
  run.setRows([{ ...second, content: '新账号的回忆' }])
  run.setRecord(null)
  let loadingAfterSwitch = ''
  const setData = page.setData
  page.setData = values => {
    setData(values)
    if (values.ready === false) loadingAfterSwitch = text(byClass(view(), 'home-entry__loading')[0])
  }
  const switched = await returnAt('2026-02-21T00:00:21')
  assert.equal(run.space(), other.id)
  assert.ok(switched.patches.some(patch => patch.ready === false && patch.recent?.length === 0))
  assert.equal(loadingAfterSwitch, '正在加载我们的空间…')
  assert.deepEqual(captions(), ['新账号的回忆'])
  assert.notEqual(images()[0].attr['data-token'], oldImage.attr['data-token'])
  assert.equal(anniversaryText(page), '查看或添加纪念日')
  assert.equal(byClass(view(), 'bind-card').length, 1)
  page.onUnload()
}

async function verifySharedRefresh() {
  const connection = deferred()
  const records = deferred()
  const card = deferred()
  const { page, calls } = fixture({
    bootstrap: () => connection.promise,
    moments: () => records.promise,
    nextAnn: () => card.promise,
  })
  await page.onLoad({})
  const show = page.onShow()
  await turn()
  assert.equal(page.data.days, 42, '有缓存时应该先显示在一起天数')
  connection.resolve(ready)
  await turn()
  const pull = page.onPullDownRefresh()
  const secondPull = page.onPullDownRefresh()
  await turn()
  const stopBeforeRecords = calls.stop
  records.resolve([moment('fresh')])
  await turn()
  const stopBeforeAnn = calls.stop
  const recentBeforeAnn = ids(page)
  card.resolve(null)
  await Promise.all([show, pull, secondPull])
  const actual = [calls.bootstrap, calls.moments, calls.ann, stopBeforeRecords, stopBeforeAnn, calls.stop]
  console.log(`  会话/最近记录/纪念日请求=${actual.slice(0, 3).join('/')}，记录返回前/纪念日返回前/结束时停止下拉=${actual.slice(3).join('/')}`)
  assert.deepEqual(actual, [1, 1, 1, 0, 0, 1])
  assert.deepEqual(recentBeforeAnn, ['fresh'])
  assert.equal(page.data.recentLoading, false)
}

async function verifyConnectionStates() {
  let offline = true
  const { page, calls } = fixture({ initial: null, bootstrap: async () => {
    if (offline) throw new Error('fixture offline')
    return { ...ready, couple: { ...couple, memberB: null }, role: 'A' }
  } })
  const hiddenCalls = []
  page.getTabBar = () => ({ setHidden: value => hiddenCalls.push(value) })
  await page.onLoad({})
  await page.onShow()
  assert.deepEqual(hiddenCalls, [true])
  const offlineState = [page.data.ready, page.data.sessionError, page.data.recentError, calls.moments]
  const [retryButton] = byClass(render(page.data), 'home-status')
  assert.equal(retryButton.tag, 'wx-button')
  offline = false
  await dispatch(page, retryButton, 'bindtap')
  const retryState = [page.data.ready, page.data.bound, page.data.recentLoaded, page.data.sessionError]
  page.onHide()
  page.onUnload()
  assert.deepEqual(hiddenCalls, [true, false], '就绪释放底栏，离页和卸载不重复释放')

  const boot = deferred()
  const missing = fixture({ initial: null, waitBoot: () => boot.promise, bootstrap: async () => ({ status: 'needsInviteCode' }) })
  const load = missing.page.onLoad({})
  const pull = missing.page.onPullDownRefresh()
  await turn()
  const requestsBeforeBoot = missing.calls.bootstrap
  boot.resolve()
  await Promise.all([load, pull])
  const redirectState = [requestsBeforeBoot, missing.redirects[0] || '无', missing.page.data.ready, missing.calls.stop]
  console.log(`  冷启动断网=${JSON.stringify(offlineState)}，重试=${JSON.stringify(retryState)}，未激活下拉=${JSON.stringify(redirectState)}`)
  assert.deepEqual(offlineState, [false, true, '', 0])
  assert.deepEqual(retryState, [true, false, true, false])
  assert.deepEqual(redirectState, [0, '/pages/setup/setup', false, 1])
  assert.match(markup, /wx:elif="{{sessionLoading \|\| sessionError}}"[\s\S]*?bindtap="onRetrySession"/)
}

async function verifyAnnIndependence() {
  const records = deferred()
  const { page, calls } = fixture({
    moments: () => records.promise,
    nextAnn: async () => anniversary('独立结果'),
  })
  const show = page.onShow()
  await turn()
  const early = [calls.ann, page.data.nextAnn?.title || '无']
  records.reject(new Error('fixture records offline'))
  await show
  const afterRecentError = [page.data.recentError, page.data.nextAnn?.title || '无']

  const failing = fixture({ nextAnn: async attempt => {
    if (attempt === 2) throw new Error('fixture ann offline')
    return attempt === 1 ? anniversary('上次标题') : null
  } })
  await failing.page.onShow()
  assert.equal(failing.page.data.nextAnn?.title, '上次标题')
  await failing.page.onPullDownRefresh()
  await turn()
  const failed = failing.page.data
  const failedAnn = [failed.nextAnn?.title || '无', Boolean(failed.annError), failed.recentError]
  await dispatch(failing.page, anniversaryRetry(failing.page), 'bindtap')
  const recovered = [failed.nextAnn?.title || '无', Boolean(failed.annError), failing.calls.ann]
  console.log(`  记录待定=${JSON.stringify(early)}，记录失败=${JSON.stringify(afterRecentError)}，纪念日失败=${JSON.stringify(failedAnn)}，重试=${JSON.stringify(recovered)}`)
  assert.deepEqual(early, [1, '独立结果'])
  assert.deepEqual(afterRecentError, ['fixture records offline', '独立结果'])
  assert.deepEqual(failedAnn, ['上次标题', true, ''])
  assert.deepEqual(recovered, ['无', false, 3])
  assert.match(markup, /class="ann__open"[^>]*bindtap="onTapAnniversary"/)
  assert.match(markup, /wx:elif="{{annError}}"[^>]*>[^<]*显示上次结果/)
  assert.match(markup, /class="ann__retry [^"]*"[^>]*bindtap="onRetryAnniversary"/)

  const firstFailure = fixture({ nextAnn: async () => { throw new Error('fixture ann offline') } })
  await firstFailure.page.onShow()
  assert.equal(firstFailure.page.data.nextAnn, null)
  assert.equal(firstFailure.page.data.annError, true)
  assert.equal(firstFailure.page.data.recentLoaded, true)
}

async function verifyLateAnn() {
  const oldAnn = deferred()
  const { page } = fixture({ nextAnn: attempt => attempt === 1 ? oldAnn.promise : Promise.resolve(anniversary('新结果')) })
  const previous = page.onShow()
  await turn()
  page.onHide?.()
  const revisiting = page.onShow()
  await turn()
  const before = page.data.nextAnn?.title
  oldAnn.resolve(anniversary('迟到旧结果'))
  await Promise.all([previous, revisiting])
  console.log(`  返回首页后的纪念日=${before}，旧请求完成后=${page.data.nextAnn?.title}`)
  assert.equal(before, '新结果')
  assert.equal(page.data.nextAnn?.title, '新结果')
}

async function verifyCoverFailure() {
  const { page, toasts, navigations } = fixture({
    moments: async () => [
      moment('broken-video', { videoCover: 'cloud://missing', videos: ['fixture-video'], authorRole: 'A' }),
      moment('healthy', { images: ['cloud://ok'] }),
      moment('text-only'),
    ],
    resolveCover: async id => id === 'cloud://ok' ? '/fixture-cover.jpg' : '',
    nextAnn: async () => anniversary('正常纪念日'),
  })
  await page.onLoad({})
  await page.onShow()
  // 摘要刷新结束后，独立的封面回填也完成再检查媒体展示。
  await turn()
  console.log(`  最近记录=${JSON.stringify(ids(page))}，列表错误=${JSON.stringify(page.data.recentError)}，提示=${JSON.stringify(toasts)}`)
  assert.deepEqual(ids(page), ['broken-video', 'healthy', 'text-only'])
  assert.deepEqual(Array.from(page.data.recent, row => [row.cover, row.hasVideo, row.authorLabel]), [
    ['', true, 'TA'], ['/fixture-cover.jpg', false, '我'], ['', false, '我'],
  ])
  assert.equal(page.data.recentError, '')
  assert.equal(page.data.recentLoading, false)
  assert.equal(page.data.recentLoaded, true)
  assert.deepEqual(Array.from(page.data.recent, row => row.coverState), ['error', 'loading', ''])
  assert.equal(byClass(render(page.data), 'recent-card__cover-retry').length, 1)
  assert.deepEqual(toasts, [])
  page.onTapMoment({ currentTarget: { dataset: { id: 'healthy' } } })
  dispatch(page, anniversaryEntry(page), 'bindtap')
  assert.deepEqual(navigations, ['/pages/moment-detail/moment-detail?id=healthy', '/subpages/anniversaries/anniversaries'])
}

async function verifyProgressiveCovers() {
  const records = deferred()
  const slow = deferred()
  const fast = deferred()
  const failed = deferred()
  const { page, calls, patches, toasts, syncExternalSession } = fixture({
    moments: () => records.promise,
    resolveCover: id => ({ 'cloud://slow': slow, 'cloud://fast': fast, 'cloud://failed': failed })[id].promise,
  })
  await page.onLoad({})
  const pull = page.onPullDownRefresh()
  await turn()
  records.resolve([
    moment('slow', { content: '长途旅行', images: ['cloud://slow'], videos: ['fixture-video'] }),
    moment('fast', { livePhotos: [{ cover: 'cloud://fast' }] }),
    moment('failed', { images: ['cloud://failed'] }),
    moment('text'),
  ])
  await turn()
  console.log(`  封面全部待定时的摘要=${JSON.stringify(ids(page))}，结束下拉=${calls.stop}`)
  assert.deepEqual(ids(page), ['slow', 'fast', 'failed', 'text'])
  assert.equal(page.data.recentLoaded, true)
  assert.equal(page.data.recentLoading, false)
  assert.equal(calls.stop, 1)
  await pull
  const recent = page.data.recent
  assert.deepEqual(Array.from(recent, row => [row.caption, row.mediaTag, row.hasVideo, row.cover]), [
    ['长途旅行', '1图·视频', true, ''], ['fast', '1实况', false, ''], ['failed', '1图', false, ''], ['text', '', false, ''],
  ])
  assert.equal(patches.filter(patch => Object.hasOwn(patch, 'recent')).length, 1)
  const patchStart = patches.length
  await syncExternalSession()
  fast.resolve('/fast.jpg')
  await turn()
  assert.deepEqual(coverPatches(patches.slice(patchStart)), [])
  assert.equal(recent[0].cover, '')
  assert.equal(recent[1].cover, '')
  failed.resolve('')
  slow.resolve('/slow.jpg')
  await turn()
  const updates = patches.slice(patchStart)
  assert.equal(updates.length, 1)
  assert.deepEqual(coverPatches(updates), [['recent[0].cover', '/slow.jpg'], ['recent[1].cover', '/fast.jpg']])
  assert.equal(updates[0]['recent[2].coverState'], 'error')
  assert.equal(recent[2].cover, '')
  assert.equal(page.data.recent, recent)
  assert.equal(page.data.recentError, '')
  assert.deepEqual(toasts, [])
  assert.match(markup, /wx:key="id"/)
  assert.deepEqual(Array.from(page.data.recent.slice(0, 2), item => item.mediaTag), ['1图·视频', '1实况'])

  const files = Array.from({ length: 5 }, (_, i) => `cloud://batch-cover-${i}`)
  const signing = deferred()
  const requests = []
  const batch = fixture({
    moments: async attempt => files.map((file, i) => moment(`record-${attempt}-${i}`, { images: [file] })),
    async getTempFileURL({ fileList }) {
      requests.push(Array.from(fileList))
      await signing.promise
      return { fileList: Array.from(fileList, (fileID, i) => ({ fileID, status: 0, tempFileURL: `/signed-${i}.jpg` })) }
    },
  })
  await batch.page.onShow()
  await turn()
  assert.deepEqual(requests, [files])
  const beforeSign = batch.patches.length
  signing.resolve()
  await turn()
  const signed = batch.patches.slice(beforeSign)
  const covers = files.map((_, i) => `/signed-${i}.jpg`)
  assert.equal(signed.length, 1)
  assert.deepEqual(coverPatches(signed).map(([, url]) => url), covers)

  const beforeRefresh = batch.patches.length
  await batch.page.onPullDownRefresh()
  const refreshed = batch.patches.slice(beforeRefresh)
  assert.deepEqual(requests, [files], '新列表复用五张签名，无额外 RPC')
  assert.deepEqual(Array.from(refreshed.find(patch => patch.recent).recent, item => item.cover), covers,
    '首个列表补丁已带齐缓存封面')
  assert.deepEqual(coverPatches(refreshed), [])
  batch.page.onUnload()
}

async function verifyLateRecent() {
  for (const fails of [false, true]) {
    const older = deferred()
    const coverRequests = []
    const { page, patches, toasts } = fixture({
      moments: attempt => attempt === 1 ? older.promise : Promise.resolve([moment('new-summary')]),
      resolveCover: async id => { coverRequests.push(id); return '/unexpected.jpg' },
    })
    await page.onLoad({})
    const first = page.onShow()
    await turn()
    page.onHide()
    const second = page.onShow()
    await turn()
    assert.deepEqual(ids(page), ['new-summary'])
    const count = patches.length
    if (fails) older.reject(new Error('迟到列表错误'))
    else older.resolve([moment('old-summary', { images: ['cloud://old'] })])
    await Promise.all([first, second])
    assert.equal(patches.length, count)
    assert.deepEqual(ids(page), ['new-summary'])
    assert.deepEqual(coverRequests, [])
    assert.deepEqual(toasts, [])
  }
}

async function verifyReorderedList(returnToPage) {
  const oldCover = deferred()
  const removedCover = deferred()
  const newCover = deferred()
  const reordered = deferred()
  const { page, calls, patches } = fixture({
    moments: async attempt => attempt === 1 ? [
      moment('shared', { images: ['cloud://old'] }),
      moment('removed', { images: ['cloud://removed'] }),
    ] : reordered.promise,
    resolveCover: id => ({ 'cloud://old': oldCover, 'cloud://removed': removedCover, 'cloud://new': newCover })[id].promise,
  })
  await page.onLoad({})
  const show = page.onShow()
  await turn()
  assert.deepEqual(ids(page), ['shared', 'removed'])
  assert.equal(page.data.recentLoading, false)
  await show
  if (returnToPage) page.onHide()
  const refresh = returnToPage ? page.onShow() : page.onPullDownRefresh()
  await turn()
  assert.equal(calls.moments, 2)
  assert.deepEqual(ids(page), ['shared', 'removed'], '同一账号刷新期间保留上次摘要')
  assert.equal(page.data.ready, true)
  reordered.resolve([moment('inserted'), moment('shared', { images: ['cloud://new'] })])
  await turn()
  assert.deepEqual(ids(page), ['inserted', 'shared'])
  assert.equal(page.data.recentLoading, false)
  await refresh
  const patchStart = patches.length
  newCover.resolve('/new.jpg')
  await turn()
  oldCover.resolve('/obsolete.jpg')
  removedCover.resolve('/removed.jpg')
  await turn()
  assert.deepEqual(coverPatches(patches.slice(patchStart)), [['recent[1].cover', '/new.jpg']])
  assert.deepEqual(Array.from(page.data.recent, row => row.cover), ['', '/new.jpg'])
}

async function verifyAccountChangeWhileLoadingRecent() {
  const oldRecords = deferred()
  const oldAnn = deferred()
  const other = { ...ready, openid: 'other-user', role: 'A' }
  let server = ready
  const { page, patches, toasts, syncExternalSession } = fixture({
    bootstrap: async () => server,
    moments: attempt => attempt === 1 ? oldRecords.promise : Promise.resolve([moment('other-record')]),
    nextAnn: attempt => attempt === 1 ? oldAnn.promise : Promise.resolve(null),
  })
  await page.onLoad({})
  const first = page.onShow()
  await turn()
  server = other
  await syncExternalSession()
  oldRecords.resolve([moment('wrong-account')])
  oldAnn.resolve(anniversary('旧账号纪念日'))
  await first
  assert.equal(page.data.recentLoaded, false)
  assert.equal(page.data.nextAnn, null)
  assert.equal(page.data.ready, false)
  assert.ok(patches.every(patch => !patch.recent?.some(row => row.id === 'wrong-account')))
  assert.deepEqual(toasts, [])
  await page.onShow()
  assert.deepEqual(ids(page), ['other-record'])
  assert.equal(page.data.recent[0].authorLabel, 'TA')
}

async function verifyCoverAccountBoundaries() {
  const atSwitch = deferred()
  const afterReturn = deferred()
  const otherCover = deferred()
  let server = ready
  const { page, patches, calls, redirects, syncExternalSession } = fixture({
    bootstrap: async () => server,
    moments: async attempt => {
      if (attempt === 1) return [
        moment('shared', { images: ['cloud://old-account'] }),
        moment('extra', { images: ['cloud://at-switch'] }),
      ]
      if (attempt === 2) return [moment('shared', { images: ['cloud://other'] })]
      return [moment('shared', { images: ['/current.jpg'] })]
    },
    nextAnn: async attempt => anniversary(`纪念日 ${attempt}`),
    resolveCover: id => ({ 'cloud://old-account': afterReturn, 'cloud://at-switch': atSwitch, 'cloud://other': otherCover })[id].promise,
  })
  await page.onLoad({})
  const initialShow = page.onShow()
  await turn()
  assert.deepEqual(ids(page), ['shared', 'extra'])
  assert.equal(page.data.recentLoading, false)
  await initialShow
  server = { ...ready, openid: 'other-user' }
  await syncExternalSession()
  const switchStart = patches.length
  atSwitch.resolve('/wrong-account.jpg')
  await turn()
  assert.ok(patches.slice(switchStart).every(patch => !Object.hasOwn(patch, 'recent[1].cover')))
  afterReturn.resolve('/obsolete-account.jpg')
  await turn()
  assert.ok(patches.slice(switchStart).every(patch => !Object.hasOwn(patch, 'recent[1].cover')))
  assert.deepEqual(ids(page), [])
  assert.equal(page.data.nextAnn, null)
  const otherShow = page.onShow()
  await turn()
  assert.deepEqual(ids(page), ['shared'])
  assert.equal(page.data.recentLoading, false)
  await otherShow

  page.onHide()
  server = { status: 'needsInviteCode', openid: '' }
  await syncExternalSession()
  const missing = page.onShow()
  assert.equal(page.data.ready, false)
  assert.deepEqual(ids(page), [])
  await missing
  assert.deepEqual(redirects, ['/pages/setup/setup'])
  assert.equal(calls.moments, 2)
  otherCover.resolve('/other-account.jpg')
  await turn()
  assert.deepEqual(ids(page), [])

  page.onHide()
  server = ready
  await syncExternalSession()
  await page.onShow()
  await turn()
  assert.equal(page.data.recent[0].cover, '/current.jpg')
}

async function verifySessionRoundTripWithoutPageEvent() {
  const oldCover = deferred()
  let server = ready
  const { page, patches, syncExternalSession } = fixture({
    bootstrap: async () => server,
    moments: async attempt => [moment('same-id', { images: [attempt === 1 ? 'cloud://old' : '/current.jpg'] })],
    resolveCover: () => oldCover.promise,
  })
  await page.onLoad({})
  const show = page.onShow()
  await turn()
  assert.deepEqual(ids(page), ['same-id'])
  assert.equal(page.data.recentLoading, false)
  await show
  server = { status: 'needsInviteCode', openid: '' }
  await syncExternalSession()
  server = ready
  await syncExternalSession()
  const patchStart = patches.length
  oldCover.resolve('/obsolete.jpg')
  await turn()
  assert.deepEqual(ids(page), [])
  assert.ok(patches.slice(patchStart).every(patch => !Object.hasOwn(patch, 'recent[0].cover')))
  await page.onPullDownRefresh()
  await turn()
  assert.equal(page.data.recent[0].cover, '/current.jpg')
}

async function verifyIndependentRetries() {
  const slowAnn = deferred()
  const recentRetry = deferred()
  const first = fixture({
    moments: attempt => {
      if (attempt === 1) return Promise.reject(new Error('最近记录离线'))
      return recentRetry.promise
    },
    nextAnn: () => slowAnn.promise,
  })
  const show = first.page.onShow()
  await turn()
  assert.equal(first.page.data.recentError, '最近记录离线')
  assert.equal(first.page.data.recentLoading, false)
  assert.equal(first.page.data.annLoading, true)
  assert.match(text(render(first.page.data)), /正在加载纪念日…/)
  const retries = [first.page.onRetryRecent(), first.page.onRetryRecent()]
  assert.equal(first.page.data.recentLoading, true)
  assert.match(text(render(first.page.data)), /正在加载最近记录…/)
  assert.equal(first.calls.moments, 2)
  assert.equal(first.calls.bootstrap, 1)
  recentRetry.resolve([moment('恢复的记录')])
  await turn()
  assert.deepEqual(ids(first.page), ['恢复的记录'])
  assert.equal(first.page.data.recentError, '')
  assert.equal(first.page.data.recentLoading, false)
  assert.equal(first.page.data.annLoading, true)
  assert.equal(first.calls.ann, 1)
  slowAnn.resolve(anniversary('恢复后的纪念日'))
  await Promise.all([show, ...retries])
  assert.equal(first.page.data.nextAnn.title, '恢复后的纪念日')

  const slowRecent = deferred()
  const annRetry = deferred()
  const second = fixture({
    moments: () => slowRecent.promise,
    nextAnn: attempt => attempt === 1 ? Promise.reject(new Error('纪念日离线')) : annRetry.promise,
  })
  const secondShow = second.page.onShow()
  await turn()
  assert.equal(second.page.data.annError, true)
  assert.equal(second.page.data.annLoading, false)
  const retryButton = anniversaryRetry(second.page)
  const annRetries = [dispatch(second.page, retryButton, 'bindtap'), dispatch(second.page, retryButton, 'bindtap')]
  assert.equal(second.page.data.annLoading, true)
  assert.equal(second.calls.ann, 2)
  assert.equal(second.calls.bootstrap, 1)
  annRetry.resolve(anniversary('单独恢复的纪念日'))
  await Promise.all(annRetries)
  assert.equal(second.page.data.annError, false)
  assert.equal(second.page.data.annLoading, false)
  assert.equal(second.page.data.nextAnn.title, '单独恢复的纪念日')
  assert.equal(second.page.data.recentLoading, true)
  assert.equal(second.calls.moments, 1)
  slowRecent.resolve([])
  await secondShow
  assert.equal(second.page.data.recentLoaded, true)
  assert.match(markup, /{{recentLoading && \(recentLoaded \|\| recentError\)}}/)
}

async function verifyRecentTextAndCoverFeedback() {
  const rows = [
    moment('text', { content: '散步回来，我们在门口聊了很久。' }),
    moment('failed', { content: '窗台的新花', images: ['cloud://fixture-failed'] }),
    moment('pending', { content: '下雨的傍晚', images: ['/fixture-pending.jpg'] }),
  ]
  const coverReads = []
  const retryAddress = deferred()
  const { page, calls, navigations } = fixture({
    moments: async () => rows,
    resolveCover(id) {
      coverReads.push(id)
      assert.equal(id, 'cloud://fixture-failed')
      if (coverReads.length === 1) return '/fixture-broken.jpg'
      if (coverReads.length === 2) return ''
      return retryAddress.promise
    },
  })
  const card = id => {
    const found = byClass(render(page.data), 'recent-card').find(node => node.attr['data-id'] === id)
    assert.ok(found, `编译模板应显示 ${id} 卡片`)
    return found
  }
  const media = id => byClass(card(id), 'recent-card__media')[0]
  const image = id => byClass(card(id), 'recent-card__image')[0]
  const retry = id => byClass(card(id), 'recent-card__cover-retry')[0]
  const trigger = (node, binding) => dispatch(page, node, binding)
  const open = id => {
    const target = card(id)
    assert.match(byClass(target, 'recent-card__open')[0].attr.ariaLabel, /^查看回忆/)
    trigger(target, 'bindtap')
    assert.equal(navigations.at(-1), `/pages/moment-detail/moment-detail?id=${id}`)
  }
  const snapshot = () => rows.map(({ id }) => ({
    preview: text(media(id) ?? byClass(card(id), 'recent-card__caption')[0]),
    src: image(id)?.attr.src,
    retry: Boolean(retry(id)),
  }))

  await page.onLoad({})
  await page.onShow()
  await turn()
  assert.equal(image('failed')?.attr.src, '/fixture-broken.jpg')
  trigger(image('failed'), 'binderror')
  const first = snapshot()
  open('text')
  open('pending')
  open('failed')
  page.onHide()

  await page.onShow()
  await turn()
  const returned = snapshot()
  const readsBeforeRetry = { ...calls }
  const retrying = trigger(retry('failed'), 'catchtap')
  const retryBeforeAddress = snapshot()[1]
  retryAddress.resolve('/fixture-recovered.jpg')
  await retrying
  const retryBeforeLoad = snapshot()[1]
  const pendingImage = image('pending')
  const recoveredImage = image('failed')
  assert.deepEqual(calls, readsBeforeRetry, '封面重试不重读会话、最近记录或纪念日')
  assert.deepEqual(coverReads, Array(3).fill('cloud://fixture-failed'))
  assert.equal(navigations.length, 3, 'catchtap 重试不应进入原文')
  open('failed')

  // 修复前模板没有 bindload，仍记录同一组实际渲染的前后反馈。
  if (pendingImage?.attr.bindload) trigger(pendingImage, 'bindload')
  if (recoveredImage?.attr.bindload) trigger(recoveredImage, 'bindload')
  const finished = snapshot()
  page.onHide()
  console.log(`  WXML 首屏=${JSON.stringify(first)}；返回=${JSON.stringify(returned)}；重试地址待定=${retryBeforeAddress.preview}；地址已到、图片待定=${retryBeforeLoad.preview}；完成=${JSON.stringify(finished)}；额外摘要读取=0`)

  const textPreview = { preview: rows[0].content, src: undefined, retry: false }
  const failedPreview = { preview: '封面加载失败 · 点击重试', src: undefined, retry: true }
  const pendingPreview = { preview: '', src: '/fixture-pending.jpg', retry: false }
  assert.deepEqual(first, [textPreview, failedPreview, pendingPreview])
  assert.deepEqual(returned, first)
  assert.deepEqual(retryBeforeAddress, { preview: '', src: undefined, retry: false })
  assert.deepEqual(retryBeforeLoad, { ...pendingPreview, src: '/fixture-recovered.jpg' })
  assert.equal(pendingImage?.attr.bindload, 'onRecentCoverLoad')
  assert.equal(recoveredImage?.attr.bindload, 'onRecentCoverLoad')
  assert.deepEqual(finished, [textPreview,
    { preview: '', src: '/fixture-recovered.jpg', retry: false },
    { preview: '', src: '/fixture-pending.jpg', retry: false },
  ])
}

async function verifyCoverContinuityAndRetry() {
  const refreshCover = deferred()
  const retryCover = deferred()
  const attempts = []
  const { page, calls, navigations, cachedCovers, invalidatedCovers, toasts } = fixture({
    moments: async attempt => {
      const same = moment('same', { images: ['cloud://same'] })
      const local = moment('local', { images: ['/native.jpg'] })
      return attempt === 1 ? [same, local] : [local, same]
    },
    resolveCover: id => {
      attempts.push(id)
      if (attempts.length === 1) return Promise.resolve('/initial.jpg')
      if (attempts.length === 2) return refreshCover.promise
      if (attempts.length === 3) return Promise.resolve('')
      return retryCover.promise
    },
  })
  await page.onShow()
  await turn()
  assert.equal(page.data.recent[0].cover, '/initial.jpg')
  const originalToken = page.data.recent[0].coverToken
  cachedCovers.delete('cloud://same') // Simulate signature expiry before refreshing the list.
  await page.onPullDownRefresh()
  assert.deepEqual(ids(page), ['local', 'same'])
  assert.equal(attempts.length, 2)
  assert.equal(page.data.recent[1].cover, '/initial.jpg', '同源记录换位也保留旧封面')
  refreshCover.resolve('')
  await turn()
  assert.equal(page.data.recent[1].cover, '/initial.jpg', '解析失败时保留旧封面')
  assert.equal(page.data.recent[1].coverToken, originalToken, '同源刷新复用原生图片节点')
  assert.ok(byClass(render(page.data), 'recent-card__image').some(node => node.attr.src === '/initial.jpg'))

  const eventFor = index => ({ currentTarget: { dataset: {
    token: page.data.recent[index].coverToken, revision: page.data.coverRetryRevision,
  } } })
  const broken = eventFor(1)
  cachedCovers.set('cloud://same', '/initial.jpg')
  page.onRecentCoverError(broken)
  assert.deepEqual(invalidatedCovers, ['cloud://same'])
  assert.equal(page.data.recent[1].cover, '')
  assert.equal(page.data.recent[1].coverState, 'error')
  assert.equal(byClass(render(page.data), 'recent-card__image').length, 1)
  assert.equal(text(byClass(render(page.data), 'recent-card__cover-retry')[0]), '封面加载失败 · 点击重试')
  assert.equal(page.data.recent[0].cover, '/native.jpg')
  await page.onRetryRecentCover(eventFor(1))
  assert.equal(page.data.recent[1].coverState, 'error', '解析再次失败保持可重试')
  const retry = page.onRetryRecentCover(eventFor(1))
  assert.equal(page.data.recent[1].coverState, 'loading')
  const duplicate = page.onRetryRecentCover(eventFor(1))
  assert.equal(attempts.length, 4)
  retryCover.resolve('/replacement.jpg')
  await Promise.all([retry, duplicate])
  page.onRecentCoverError(broken)
  assert.equal(page.data.recent[1].cover, '/replacement.jpg')
  assert.equal(page.data.recent[1].coverState, 'loading')

  page.onRecentCoverError(eventFor(0))
  assert.equal(page.data.recent[0].coverState, 'error', '直链由原生图片错误触发占位')
  await page.onRetryRecentCover(eventFor(0))
  assert.equal(page.data.recent[0].cover, '/native.jpg')
  assert.deepEqual(invalidatedCovers, ['cloud://same'])
  assert.equal(calls.moments, 2)
  assert.equal(page.data.recentError, '')
  assert.deepEqual(navigations, [])
  assert.deepEqual(toasts, [])
  assert.match(markup, /<image [^>]*src="{{item.cover}}"[^>]*binderror="onRecentCoverError"/)
  assert.match(markup, /wx:elif="{{item.coverState !== 'loading'}}" class="recent-card__placeholder[^>]*>[\s\S]*?catchtap="onRetryRecentCover"/)

  const renewed = deferred()
  let resolutions = 0
  const fresh = fixture({
    moments: async () => [moment('same', { images: ['cloud://same'] })],
    resolveCover: () => ++resolutions === 1 ? Promise.resolve('/before.jpg') : renewed.promise,
  })
  await fresh.page.onShow()
  const previous = fresh.page.data.recent[0].coverToken
  fresh.cachedCovers.delete('cloud://same')
  await fresh.page.onPullDownRefresh()
  assert.equal(fresh.page.data.recent[0].cover, '/before.jpg')
  renewed.resolve('/after.jpg')
  await turn()
  assert.equal(fresh.page.data.recent[0].cover, '/after.jpg')
  fresh.page.onRecentCoverError({ currentTarget: { dataset: { token: previous } } })
  assert.equal(fresh.page.data.recent[0].cover, '/after.jpg')
  assert.deepEqual(fresh.invalidatedCovers, [])

  const expired = fixture({
    moments: async () => [moment('expired', {
      coverUrl: 'https://storage.example.test/cover.jpg?token=expired',
      coverFileID: 'cloud://recent-cover',
    })],
    resolveCover: async id => {
      assert.equal(id, 'cloud://recent-cover')
      return 'https://storage.example.test/cover.jpg?token=renewed'
    },
  })
  await expired.page.onShow()
  await turn()
  assert.match(expired.page.data.recent[0].cover, /token=expired$/)
  const coverEvent = () => ({ currentTarget: { dataset: {
    token: expired.page.data.recent[0].coverToken, revision: expired.page.data.coverRetryRevision,
  } } })
  expired.page.onRecentCoverError(coverEvent())
  await expired.page.onRetryRecentCover(coverEvent())
  assert.match(expired.page.data.recent[0].cover, /token=renewed$/)
  assert.equal(expired.calls.moments, 1, '续签单个封面无需重新读取首页列表')
  await expired.page.onShow()
  await turn()
  assert.match(expired.page.data.recent[0].cover, /token=renewed$/, '刷新后不回填摘要中的过期链接')
}

async function verifyPreviewOriginalFallback() {
  const reads = []
  let unsignedOriginalReads = 0
  const { page, calls, invalidatedCovers } = fixture({
    moments: async () => [
      moment('broken', { coverUrl: 'cloud://broken-preview', coverFileID: 'cloud://broken-preview', coverOriginalSource: 'cloud://broken-original' }),
      moment('healthy', { coverUrl: 'cloud://healthy-preview', coverFileID: 'cloud://healthy-preview', coverOriginalSource: 'cloud://healthy-original' }),
      moment('unsigned', { coverUrl: 'cloud://unsigned-preview', coverFileID: 'cloud://unsigned-preview', coverOriginalSource: 'cloud://unsigned-original' }),
    ],
    async resolveCover(id) {
      reads.push(id)
      switch (id) {
        case 'cloud://broken-preview': return '/broken-preview.jpg'
        case 'cloud://broken-original': return '/broken-original.jpg'
        case 'cloud://healthy-preview': return '/healthy-preview.jpg'
        case 'cloud://unsigned-preview': return ''
        case 'cloud://unsigned-original': return ++unsignedOriginalReads === 1 ? '/unsigned-original-broken.jpg' : '/unsigned-original-retried.jpg'
        default: assert.fail(`不应请求 ${id}`)
      }
    },
  })
  const card = id => byClass(render(page.data), 'recent-card').find(node => node.attr['data-id'] === id)
  const image = id => byClass(card(id), 'recent-card__image')[0]
  await page.onShow()
  await turn()
  const healthy = image('healthy').attr
  assert.equal(image('unsigned').attr.src, '/unsigned-original-broken.jpg')
  assert.deepEqual(reads, ['cloud://broken-preview', 'cloud://healthy-preview', 'cloud://unsigned-preview', 'cloud://unsigned-original'])

  const brokenPreview = image('broken')
  const fallback = dispatch(page, brokenPreview, 'binderror')
  assertLoadingCover(card('broken'))
  await fallback
  const original = image('broken')
  assert.equal(original.attr.src, '/broken-original.jpg')
  assert.notEqual(original.attr['data-token'], brokenPreview.attr['data-token'])
  dispatch(page, brokenPreview, 'binderror')
  dispatch(page, original, 'bindload')
  assert.equal(image('broken').attr.src, '/broken-original.jpg')
  assert.doesNotMatch(text(card('broken')), /正在加载封面|封面加载失败/)
  assert.deepEqual(image('healthy').attr, healthy)

  dispatch(page, image('unsigned'), 'binderror')
  const retry = byClass(card('unsigned'), 'recent-card__cover-retry')[0]
  assert.equal(text(retry), '封面加载失败 · 点击重试')
  await dispatch(page, retry, 'catchtap')
  assert.equal(image('unsigned').attr.src, '/unsigned-original-retried.jpg')
  assert.deepEqual(reads.slice(4), ['cloud://broken-original', 'cloud://unsigned-original'])
  assert.deepEqual(invalidatedCovers, ['cloud://broken-preview', 'cloud://unsigned-original'])
  assert.equal(calls.moments, 1)
}

async function verifyCoverIdentityAcrossSignatures() {
  const lateSignature = deferred()
  const lateOriginal = deferred()
  const replacement = deferred()
  const reads = []
  const first = { coverUrl: 'https://storage.example.test/preview?sign=old', coverFileID: 'cloud://preview' }
  const edited = { coverFileID: 'cloud://edited', coverOriginalSource: 'cloud://edited-original' }
  let row = first
  const { page, patches, invalidatedCovers } = fixture({
    moments: async () => [moment('edited', row)],
    resolveCover(id) {
      reads.push(id)
      if (id === first.coverFileID) return lateSignature.promise
      if (id === edited.coverOriginalSource) return lateOriginal.promise
      assert.equal(id, 'cloud://new-preview')
      return replacement.promise
    },
  })
  const media = () => byClass(render(page.data), 'recent-card__media')[0]
  const image = () => byClass(media(), 'recent-card__image')[0]
  await page.onShow()
  await turn()
  const firstImage = image()
  row = { ...first, coverUrl: first.coverFileID }
  await page.onPullDownRefresh()
  assert.deepEqual(reads, [first.coverFileID])
  dispatch(page, firstImage, 'bindload')
  const beforeLateSignature = patches.length
  lateSignature.resolve('https://storage.example.test/preview?sign=late')
  await turn()
  assert.equal(image().attr.src, first.coverUrl)
  assert.equal(image().attr['data-token'], firstImage.attr['data-token'])
  assert.deepEqual(patches.slice(beforeLateSignature), [])

  const beforeRenewal = patches.length
  row = { ...first, coverUrl: 'https://storage.example.test/preview?sign=new' }
  await page.onPullDownRefresh()
  await turn()
  assert.equal(image().attr.src, first.coverUrl)
  assert.equal(image().attr['data-token'], firstImage.attr['data-token'])
  assert.doesNotMatch(text(media()), /正在加载封面/)
  assert.deepEqual(coverPatches(patches.slice(beforeRenewal)), [])
  assert.deepEqual(reads, [first.coverFileID])

  // Even if a response reuses the signature string, a new file ID needs a new image node.
  row = { ...edited, coverUrl: row.coverUrl }
  await page.onPullDownRefresh()
  const editedImage = image()
  assert.equal(editedImage.attr.src, row.coverUrl)
  assert.notEqual(editedImage.attr['data-token'], firstImage.attr['data-token'])
  dispatch(page, firstImage, 'binderror')
  assert.equal(image().attr.src, row.coverUrl)
  const fallback = dispatch(page, editedImage, 'binderror')
  assert.deepEqual(reads, [first.coverFileID, edited.coverOriginalSource])

  row = { coverUrl: 'cloud://new-preview', coverFileID: 'cloud://new-preview', coverOriginalSource: 'cloud://new-original' }
  await page.onPullDownRefresh()
  assert.equal(image(), undefined)
  assertLoadingCover(media())
  assert.equal(page.data.recent[0].coverUsingOriginal, false)
  replacement.resolve('/new-preview.jpg')
  await turn()
  assert.equal(image().attr.src, '/new-preview.jpg')
  assert.notEqual(image().attr['data-token'], editedImage.attr['data-token'])
  dispatch(page, image(), 'bindload')
  const currentImage = image().attr
  const beforeLateReply = patches.length
  lateOriginal.resolve('/old-original.jpg')
  await fallback
  dispatch(page, editedImage, 'binderror')
  assert.deepEqual(image().attr, currentImage)
  assert.deepEqual(patches.slice(beforeLateReply), [])
  assert.deepEqual(reads, [first.coverFileID, edited.coverOriginalSource, 'cloud://new-preview'])
  assert.deepEqual(invalidatedCovers, [])
}

async function verifyStaleSessionSummary() {
  const recent = deferred()
  const recovery = deferred()
  const oldSession = { ...cached, couple: { ...couple, memberB: null } }
  const updated = { ...ready, couple: { ...couple, startDate: '2026-03-01' } }
  const { page, calls, redirects } = fixture({
    initial: oldSession,
    bootstrap: attempt => attempt === 1 ? Promise.reject(new Error('会话离线')) : recovery.promise,
    moments: () => recent.promise,
    nextAnn: async () => anniversary('仍可更新的纪念日'),
  })
  await page.onShow()
  assert.equal(page.data.ready, true)
  assert.equal(page.data.startDate, couple.startDate)
  assert.equal(page.data.bound, false)
  assert.equal(page.data.sessionError, true)
  assert.equal(page.data.sessionLoading, false)
  assert.match(text(render(page.data)), /轻触重新连线/)
  assert.equal(page.data.nextAnn, null)
  assert.equal(page.data.recentLoading, false)
  assert.equal(page.data.recentError, '')
  assert.deepEqual(calls, { bootstrap: 1, moments: 0, ann: 0, stop: 0 })
  const [retryButton] = byClass(render(page.data), 'home-status')
  assert.equal(retryButton.tag, 'wx-button')
  const retry = dispatch(page, retryButton, 'bindtap')
  assert.equal(page.data.sessionLoading, true)
  assert.equal(page.data.startDate, couple.startDate)
  const [busyButton] = byClass(render(page.data), 'home-status')
  assert.equal(busyButton.attr.disabled, true)
  assert.match(text(busyButton), /正在重新连线…/)
  recovery.resolve(updated)
  await turn()
  assert.equal(page.data.recentLoading, true)
  recent.reject(new Error('记录单独失败'))
  await retry
  assert.equal(page.data.startDate, updated.couple.startDate)
  assert.equal(page.data.bound, true)
  assert.equal(page.data.sessionError, false)
  assert.equal(page.data.sessionLoading, false)
  assert.equal(byClass(render(page.data), 'home-status').length, 0)
  assert.equal(page.data.recentError, '记录单独失败')
  assert.equal(page.data.nextAnn.title, '仍可更新的纪念日')
  assert.deepEqual(calls, { bootstrap: 2, moments: 1, ann: 1, stop: 0 })
  assert.deepEqual(redirects, [])
  assert.match(markup, /wx:if="{{sessionError}}"[^>]*bindtap="onRetrySession">[\s\S]*?轻触重新连线/)
}

async function verifyRecentNicknameReceipt(switchSession) {
  const memberA = { openid: 'fixture-partner', nickname: '缓存昵称' }
  const memberB = { openid: ready.openid, nickname: '自己的旧昵称' }
  const oldCouple = { ...couple, memberA, memberB }
  const confirmed = switchSession ? {
    ...ready, openid: 'fixture-next-user', role: 'A',
    couple: {
      ...couple, id: 'fixture-next-space',
      memberA: { openid: 'fixture-next-user', nickname: '另一个自己' },
      memberB: { openid: 'fixture-next-partner', nickname: '新空间伙伴' },
    },
  } : {
    ...ready,
    couple: {
      ...oldCouple, memberA: { ...memberA, nickname: ' 伙伴新昵称 ' },
      memberB: { ...memberB, nickname: '自己的新昵称' },
    },
  }
  const clock = beijingClock()
  const recovery = deferred()
  const replacement = deferred()
  const coverID = 'cloud://fixture/recent-cover.jpg'
  let coverReads = 0
  const { page, actions, calls } = fixture({
    clock, throughCloud: true, initial: { ...cached, couple: oldCouple },
    async bootstrap(attempt) {
      if (attempt === 1) return { ...ready, couple: oldCouple }
      if (attempt <= 3) throw new Error('合成关系读取失败')
      return attempt === 4 ? recovery.promise : confirmed
    },
    async moments(_, space) {
      if (space === oldCouple.id) return [moment('partner', { authorRole: 'A', images: [coverID] }), moment('self')]
      assert.equal(space, confirmed.couple.id)
      return replacement.promise
    },
    async resolveCover(id) {
      assert.equal(id, coverID)
      coverReads++
      return '/fixture-recent-cover.jpg'
    },
  })
  const nodesFor = name => byClass(render(page.data), name)
  const labels = () => Array.from(page.data.recent, card => card.authorLabel)
  const status = () => nodesFor('home-status')[0]
  const image = () => nodesFor('recent-card__image')[0]

  await page.onLoad({})
  await page.onShow()
  page.onHide()
  const actionStartBeforeOffline = actions.length
  const opening = page.onShow()
  await turn()
  clock.advanceTo('2026-02-20T12:00:01')
  await opening
  await turn()
  assert.deepEqual(actions.slice(actionStartBeforeOffline), ['bootstrap', 'bootstrap', 'listMoments', 'getNextAnniversary'])
  assert.match(text(status()), /轻触重新连线/)
  const before = labels()
  assert.deepEqual(before, ['缓存昵称', '自己的旧昵称'])
  const initialCover = image().attr
  dispatch(page, image(), 'bindload')
  const loadedCover = image().attr
  assert.equal(loadedCover.src, initialCover.src)
  assert.equal(loadedCover['data-token'], initialCover['data-token'])
  assert.doesNotMatch(loadedCover.class, /--loading/)
  assert.equal(coverReads, 1)

  const actionStart = actions.length
  const retry = dispatch(page, status(), 'bindtap')
  await turn()
  assert.match(text(status()), /正在重新连线/)
  assert.deepEqual(labels(), before)
  recovery.resolve(confirmed)
  if (switchSession) {
    await turn()
    assert.deepEqual(labels(), [], '换会话后等待新记录时应清除旧卡片')
    replacement.resolve([moment('next-partner'), moment('next-self', { authorRole: 'A' })])
  }
  await retry
  const after = labels()
  const retryActions = actions.slice(actionStart)
  assert.equal(status(), undefined)
  if (switchSession) {
    console.log(`  B 切到新空间 A：旧卡片已清空，重试返回后=${after.join('／')}，云调用=${retryActions.join('／')}`)
    assert.deepEqual(after, ['新空间伙伴', '另一个自己'])
    assert.deepEqual(ids(page), ['next-partner', 'next-self'])
    assert.deepEqual(retryActions, ['bootstrap', 'listMoments', 'getNextAnniversary'])
  } else {
    assert.deepEqual(ids(page), ['partner', 'self'])
    assert.deepEqual(image().attr, loadedCover, '重试关系应保留已经加载的封面')
    assert.equal(coverReads, 1, '重试关系无需重新解析封面')
    assert.deepEqual(retryActions, ['bootstrap'])
    assert.equal(calls.stop, 0)
    await page.onPullDownRefresh()
    const pulled = labels()
    console.log(`  B 首页 WXML：首读失败=${before.join('／')}，重试后=${after.join('／')}（横幅消失，云调用=${retryActions.join('／')}），下拉后=${pulled.join('／')}`)
    assert.deepEqual(pulled, ['伙伴新昵称', '自己的新昵称'])
    assert.deepEqual(after, pulled, '关系重试成功后应立即更新双方昵称')
  }
  page.onUnload()
}

async function verifyColdStartLoading() {
  const boot = deferred()
  const connection = deferred()
  const records = deferred()
  const ann = deferred()
  const { page, calls, patches } = fixture({
    initial: null,
    waitBoot: () => boot.promise,
    bootstrap: () => connection.promise,
    moments: () => records.promise,
    nextAnn: () => ann.promise,
  })
  const state = () => [page.data.ready, page.data.sessionLoading, page.data.sessionError, page.data.recentLoading, page.data.annLoading]
  assert.deepEqual(state(), [false, true, false, false, false])
  assert.equal(text(byClass(render(page.data), 'home-entry__loading')[0]), '正在加载我们的空间…')
  const load = page.onLoad({})
  const show = page.onShow()
  await turn()
  assert.equal(calls.bootstrap, 0)
  assert.deepEqual(state(), [false, true, false, false, false])
  assert.equal(text(byClass(render(page.data), 'home-entry__loading')[0]), '正在加载我们的空间…')
  boot.resolve()
  await load
  await turn()
  assert.equal(calls.bootstrap, 1)
  assert.deepEqual(state(), [false, true, false, false, false])
  assert.equal(text(byClass(render(page.data), 'home-entry__loading')[0]), '正在加载我们的空间…')
  const handoffStart = patches.length
  connection.resolve(ready)
  await turn()
  const handoff = patches.slice(handoffStart).find(patch => patch.sessionLoading === false)
  assert.equal(handoff?.recentLoading, true, '同一帧结束会话加载并交接给最近记录骨架')
  assert.deepEqual(state(), [true, false, false, true, true])
  assert.equal(byClass(render(page.data), 'home-entry__loading').length, 0)
  assert.equal(byClass(render(page.data), 'recent__skeleton').length, 1)
  const cachedSessionLoading = { ...page.data, ready: true, sessionLoading: true, recentLoading: false }
  assert.equal(byClass(render(cachedSessionLoading), 'recent__skeleton').length, 1)
  records.resolve([])
  ann.resolve(null)
  await show
  assert.deepEqual(state(), [true, false, false, false, false])
  assert.match(markup, /wx:elif="{{sessionLoading \|\| sessionError}}"[\s\S]*?wx:if="{{sessionLoading}}"[^>]*>正在加载我们的空间…/)
}

async function verifyForegroundDate() {
  const pending = deferred()
  const clock = beijingClock('2026-01-10T23:59:59')
  const run = fixture({
    bootstrap: count => count === 1 ? Promise.resolve(ready) : pending.promise,
    clock,
  })
  const renderedDays = () => text(byClass(render(run.page.data), 'hero__day-num')[0])
  await run.page.onShow()
  assert.equal(renderedDays(), '1')
  run.page.onHide()
  clock.advanceTo('2026-01-11T00:00:00')
  const showing = run.page.onShow()
  await turn()
  assert.equal(run.calls.bootstrap, 2, '前台会话刷新已开始但仍未返回')
  const whilePending = renderedDays()
  pending.resolve(ready)
  await showing
  assert.equal(whilePending, '2', '午夜后返回首页，等待云端时也应显示第 2 天')
  assert.equal(renderedDays(), '2')
}

async function verifyIdleMidnight() {
  const clock = beijingClock('2026-01-10T23:59:59')
  const { page, calls } = fixture({ clock })
  const renderedDays = () => text(byClass(render(page.data), 'hero__day-num')[0])
  await page.onLoad({})
  await page.onShow()
  const before = renderedDays()
  page.setData({ postcard: { id: 'midnight-card', date: '2026-01-09', ageLabel: '昨天' } })
  clock.advanceTo('2026-01-10T23:59:59.999')
  assert.equal(renderedDays(), '1')
  assert.equal(page.data.postcard.ageLabel, '昨天')
  clock.advanceTo('2026-01-11T00:00:00')
  assert.equal(page.data.postcard.ageLabel, '2 天前')
  const midnight = renderedDays()
  console.log(`  首页持续可见，午夜前/午夜时显示第 ${before}/${midnight} 天`)
  assert.deepEqual([before, midnight], ['1', '2'])
  clock.advanceTo('2026-01-12T00:00:00')
  assert.equal(renderedDays(), '3', '持续闲置时下一晚仍自动更新')
  assert.deepEqual(calls, { bootstrap: 1, moments: 1, ann: 3, stop: 0 })
  assert.equal(clock.pending(), 1)

  page.onHide()
  assert.equal(clock.pending(), 0)
  clock.advanceTo('2026-01-13T00:00:00')
  assert.equal(renderedDays(), '3')
  await page.onShow()
  assert.equal(renderedDays(), '4')
  assert.equal(clock.pending(), 1)
  page.onUnload()
  assert.equal(clock.pending(), 0)
}

function anniversaryText(page) {
  const view = render(page.data)
  return text(byClass(view, 'ann')[0] || byClass(view, 'ann-entry')[0])
}

function anniversaryEntry(page) {
  const view = render(page.data)
  return byClass(view, 'ann__open')[0] || byClass(view, 'ann-entry')[0]
}

const anniversaryRetry = page => byClass(render(page.data), 'ann__retry')[0]
const anniversaryEntryTitle = page => text(byClass(render(page.data), 'ann__title')[0])
const anniversaryDestination = '/subpages/anniversaries/anniversaries'
function anniversaryFocusUrl(id, occurrenceDate, day = '2026-02-20', space = couple.id) {
  const scope = JSON.stringify([cached.openid, space])
  return `${anniversaryDestination}?focus=${encodeURIComponent(JSON.stringify({ id, scope, day, occurrenceDate }))}`
}
const sameDayAnniversary = { id: 'fixture-a', title: '同日约定甲', date: '2026-02-20', daysLeft: 0, label: '就是今天' }
const replacementAnniversary = { ...sameDayAnniversary, id: 'fixture-b', title: '同日约定乙' }
const tomorrowAnniversary = { ...sameDayAnniversary, id: 'fixture-tomorrow', date: '2026-02-21', title: '次日约定' }
const otherAnniversarySpace = { ...ready, couple: { ...couple, id: 'fixture-other-space' } }

async function startAnniversaryHome(run) {
  run.page.route = 'pages/home/home'
  run.pageStack.push(run.page)
  await run.page.onLoad({})
  return run.page.onShow()
}

async function verifyAnniversaryMidnightCloudRead(previousInFlight, hide = false) {
  const clock = beijingClock('2026-02-20T23:59:59')
  const previous = deferred()
  const today = deferred()
  const run = fixture({
    clock, throughCloud: true,
    nextAnn: attempt => attempt === 1 ? previous.promise : today.promise,
  })
  const { page, calls } = run
  const showing = startAnniversaryHome(run)
  await turn()
  assert.equal(calls.ann, 1)
  if (!previousInFlight) {
    previous.resolve(sameDayAnniversary)
    await showing
    assert.equal(anniversaryEntryTitle(page), sameDayAnniversary.title)
  }
  if (hide) page.onHide()
  clock.advanceTo('2026-02-21T00:00:00')
  const returning = hide ? page.onShow() : undefined
  await turn()
  if (previousInFlight) {
    previous.resolve(sameDayAnniversary)
    await turn()
  }
  const state = () => ({ reads: calls.ann, title: anniversaryEntryTitle(page), loading: page.data.annLoading })
  const beforeToday = state()
  today.resolve(tomorrowAnniversary)
  await Promise.all([showing, returning])
  await turn()
  const afterToday = state()
  console.log(`  跨日云摘要（旧请求在途=${previousInFlight}，返页=${hide}）：${JSON.stringify({ beforeToday, afterToday })}`)
  page.onUnload()
  assert.deepEqual({ beforeToday, afterToday }, {
    beforeToday: { reads: 2, title: '', loading: true },
    afterToday: { reads: 2, title: tomorrowAnniversary.title, loading: false },
  })
}

async function verifyAnniversaryRetryAfterMidnight() {
  const previous = deferred()
  const clock = beijingClock('2026-02-20T23:59:59')
  const run = fixture({
    clock, throughCloud: true,
    nextAnn: async attempt => {
      if (attempt === 1) return previous.promise
      if (attempt <= 3) throw new Error('合成纪念日离线')
      return tomorrowAnniversary
    },
  })
  const { page, calls } = run
  const showing = startAnniversaryHome(run)
  await turn()
  assert.equal(calls.ann, 1)
  clock.advanceTo('2026-02-21T00:00:00')
  await turn()
  clock.advanceTo('2026-02-21T00:00:00.400')
  await turn()
  const retry = anniversaryRetry(page)
  const retrying = retry && dispatch(page, retry, 'bindtap')
  await turn()
  const beforeOldReceipt = { retryVisible: Boolean(retry), reads: calls.ann, title: anniversaryEntryTitle(page) }
  previous.resolve(sameDayAnniversary)
  await Promise.all([showing, retrying])
  const afterOldReceipt = { reads: calls.ann, title: anniversaryEntryTitle(page) }
  console.log(`  昨日回执仍在途时重试当日摘要：${JSON.stringify({ beforeOldReceipt, afterOldReceipt })}`)
  page.onUnload()
  assert.deepEqual({ beforeOldReceipt, afterOldReceipt }, {
    beforeOldReceipt: { retryVisible: true, reads: 4, title: tomorrowAnniversary.title },
    afterOldReceipt: { reads: 4, title: tomorrowAnniversary.title },
  })
}

async function verifyReplacedAnniversaryEntry(previous, next, switchSpace = false) {
  const pending = []
  let session = ready
  let summary = previous
  const run = fixture({
    throughCloud: true, bootstrap: async () => session, nextAnn: async () => summary,
    navigate: request => pending.push(request),
  })
  const { page, calls, navigations } = run
  await startAnniversaryHome(run)
  assert.equal(anniversaryEntryTitle(page), previous?.title ?? '')
  const oldEntry = anniversaryEntry(page)
  summary = next
  if (switchSpace) session = otherAnniversarySpace
  await page.onPullDownRefresh()
  assert.equal(run.space(), session.couple.id)
  assert.equal(anniversaryEntryTitle(page), next.title)
  assert.equal(byClass(render(page.data), 'ann__open').length, 1)
  assert.equal(calls.ann, 2)
  const currentEntry = anniversaryEntry(page)
  dispatch(page, oldEntry, 'bindtap')
  const oldNavigations = navigations.splice(0)
  pending.splice(0).forEach(request => request.complete())
  dispatch(page, currentEntry, 'bindtap')
  dispatch(page, currentEntry, 'bindtap')
  console.log(`  纪念日换入口 ${previous?.id ?? '空态'} → ${next.id}：旧／当前导航 ${oldNavigations.length}/${navigations.length}`)
  page.onUnload()
  assert.deepEqual({ oldNavigations, navigations }, {
    oldNavigations: [], navigations: [anniversaryFocusUrl(next.id, next.date, undefined, session.couple.id)],
  })
}

async function verifyCurrentAnniversaryEntryDuringFailure() {
  const clock = beijingClock()
  const read = deferred()
  const run = fixture({
    clock, throughCloud: true,
    nextAnn: attempt => {
      if (attempt === 1) return Promise.resolve(sameDayAnniversary)
      if (attempt === 2) return read.promise
      return Promise.reject(new Error('合成纪念日离线'))
    },
  })
  const { page, calls, navigations } = run
  await startAnniversaryHome(run)
  const pulling = page.onPullDownRefresh()
  await turn()
  assert.equal(calls.ann, 2)
  assert.match(anniversaryEntry(page).attr.ariaLabel, /查看全部/)
  assert.doesNotMatch(text(anniversaryEntry(page)), /就是今天/)
  dispatch(page, anniversaryEntry(page), 'bindtap')
  read.reject(new Error('合成纪念日离线'))
  await turn()
  clock.advanceTo('2026-02-20T12:00:00.400')
  await pulling
  assert.equal(calls.ann, 3)
  assert.ok(anniversaryRetry(page))
  dispatch(page, anniversaryEntry(page), 'bindtap')
  page.onUnload()
  assert.deepEqual(navigations, [anniversaryDestination, anniversaryDestination])
}

async function measureReplacedAnniversaryRetry(stale, switchSpace) {
  const clock = beijingClock()
  let session = ready
  const run = fixture({
    clock, throughCloud: true, bootstrap: async () => session,
    nextAnn: async attempt => {
      if (attempt <= 4) throw new Error('合成纪念日离线')
      return replacementAnniversary
    },
  })
  const { page, calls } = run
  const showing = startAnniversaryHome(run)
  await turn()
  assert.equal(calls.ann, 1)
  clock.advanceTo('2026-02-20T12:00:00.400')
  await showing
  assert.equal(calls.ann, 2)
  const oldButton = anniversaryRetry(page)
  assert.ok(oldButton)
  if (switchSpace) session = otherAnniversarySpace
  const pulling = page.onPullDownRefresh()
  await turn()
  assert.equal(calls.ann, 3)
  clock.advanceTo('2026-02-20T12:00:00.800')
  await pulling
  assert.equal(run.space(), session.couple.id)
  assert.equal(calls.ann, 4)
  const currentButton = anniversaryRetry(page)
  assert.ok(currentButton)
  const button = stale ? oldButton : currentButton
  await Promise.all([dispatch(page, button, 'bindtap'), dispatch(page, button, 'bindtap')])
  const result = { reads: calls.ann - 4, retryVisible: Boolean(anniversaryRetry(page)), title: anniversaryEntryTitle(page) }
  page.onUnload()
  return result
}

async function verifyReplacedAnniversaryRetry(switchSpace) {
  const old = await measureReplacedAnniversaryRetry(true, switchSpace)
  const current = await measureReplacedAnniversaryRetry(false, switchSpace)
  console.log(`  纪念日再次失败（切空间=${switchSpace}）：${JSON.stringify({ old, current })}`)
  assert.deepEqual({ old, current }, {
    old: { reads: 0, retryVisible: true, title: '' },
    current: { reads: 1, retryVisible: false, title: replacementAnniversary.title },
  })
}

async function verifyRescheduledAnniversary(returnFromAnniversaries) {
  const clock = beijingClock()
  const bootstrap = deferred()
  const readSummary = deferred()
  const editorIdentity = { ...cached, openid: 'fixture-editor', role: 'A' }
  let record = { id: 'fixture-anniversary', title: '合成约定', date: '2026-02-20', yearly: false }
  const cloudCalls = []
  const anniversaryCloud = async (openid, action, payload) => {
    assert.equal(payload.coupleId, cached.coupleId)
    cloudCalls.push([openid, action])
    if (action === 'listAnniversaries') return [{ ...record }]
    if (action === 'updateAnniversaryOnce') {
      assert.equal(openid, editorIdentity.openid)
      assert.equal(payload.anniversaryId, record.id)
      assert.equal(payload.baseline.date, record.date)
      assert.equal(payload.changes.date, '2026-02-23')
      record = { ...record, ...payload.changes }
      return { requestId: payload.requestId, saved: { ...record } }
    }
    assert.equal(action, 'getNextAnniversary')
    assert.equal(openid, cached.openid)
    if (record.date === '2026-02-23') await readSummary.promise
    const daysLeft = (Date.parse(record.date) - Date.parse('2026-02-20')) / 86400000
    return { ...record, daysLeft, label: daysLeft ? `还有 ${daysLeft} 天` : '就是今天' }
  }
  const { page, calls, navigations, loadAnniversariesPage } = fixture({
    clock, anniversaryCloud,
    bootstrap: attempt => attempt === 1 ? Promise.resolve(ready) : bootstrap.promise,
  })
  const open = () => dispatch(page, byClass(render(page.data), 'ann__open')[0], 'bindtap')
  await page.onShow()
  const before = anniversaryText(page)
  const initialCalls = { ...calls }
  if (returnFromAnniversaries) open()
  page.onHide()
  const reader = returnFromAnniversaries ? loadAnniversariesPage() : null
  if (reader) await reader.onShow()

  const editor = fixture({ clock, anniversaryCloud, initial: editorIdentity, bootstrap: async () => editorIdentity })
    .loadAnniversariesPage()
  await editor.onShow()
  assert.equal(editor.data.list[0]?.label, '就是今天')
  editor.onEdit({ currentTarget: { dataset: { id: record.id } } })
  editor.onPickDate({ detail: { value: '2026-02-23' } })
  await editor.onSubmitEdit()
  assert.equal(editor.data.list[0]?.label, '还有 3 天')
  editor.onUnload()
  reader?.onUnload()
  assert.equal(anniversaryText(page), before)
  assert.deepEqual(calls, initialCalls, '离开首页期间不多读')

  const returning = page.onShow()
  const immediate = anniversaryText(page)
  await turn()
  const whileBootstrap = anniversaryText(page)
  const bootstrapCalls = { ...calls }
  open()
  bootstrap.resolve(ready)
  await turn()
  const whileSummary = anniversaryText(page)
  const summaryCalls = { ...calls }
  readSummary.resolve()
  await returning
  const after = anniversaryText(page)
  console.log(`  WXML：${before} → ${whileBootstrap} → ${whileSummary} → ${after}；回首页次数（会话/纪念日/最近记录）=${calls.bootstrap - initialCalls.bootstrap}/${calls.ann - initialCalls.ann}/${calls.moments - initialCalls.moments}`)
  assert.match(before, /就是今天/)
  for (const waiting of [immediate, whileBootstrap, whileSummary]) {
    assert.match(waiting, /正在更新纪念日/)
    assert.doesNotMatch(waiting, /就是今天|还有 3 天/)
  }
  assert.match(after, /还有 3 天/)
  assert.doesNotMatch(after, /就是今天|正在更新纪念日/)
  assert.deepEqual(initialCalls, { bootstrap: 1, ann: 1, moments: 1, stop: 0 })
  assert.deepEqual(bootstrapCalls, { bootstrap: 2, ann: 1, moments: 1, stop: 0 })
  assert.deepEqual(summaryCalls, { bootstrap: 2, ann: 2, moments: 2, stop: 0 })
  assert.deepEqual(calls, summaryCalls)
  assert.deepEqual(navigations, returnFromAnniversaries
    ? [anniversaryFocusUrl(record.id, '2026-02-20'), anniversaryDestination]
    : [anniversaryDestination])
  assert.deepEqual(cloudCalls.filter(([, action]) => action !== 'listAnniversaries'), [
    [cached.openid, 'getNextAnniversary'], [editorIdentity.openid, 'updateAnniversaryOnce'],
    [cached.openid, 'getNextAnniversary'],
  ])
  page.onUnload()
}

async function verifyAnniversaryWaitingEnds() {
  const invite = deferred()
  const connection = deferred()
  const changed = deferred()
  const newSummary = deferred()
  let firstReturn = true
  const { page, calls } = fixture({
    resolvePendingInvite: force => {
      if (!force || !firstReturn) return Promise.resolve('none')
      firstReturn = false
      return invite.promise
    },
    bootstrap: attempt => [Promise.resolve(ready), connection.promise, changed.promise][attempt - 1],
    nextAnn: async attempt => {
      if (attempt === 1) return { title: '旧空间的约定', label: '就是今天' }
      if (attempt === 2) throw new Error('合成摘要请求失败')
      return attempt === 3 ? { title: '旧空间的约定', label: '就是今天' } : newSummary.promise
    },
  })
  await page.onShow()
  page.onHide()
  const returning = page.onShow()
  assert.match(anniversaryText(page), /正在更新纪念日/)
  invite.resolve('pending')
  await returning
  assert.equal(page.data.annLoading, false)
  assert.match(text(render(page.data)), /轻触重新连线/)
  assert.deepEqual(calls, { bootstrap: 1, ann: 1, moments: 1, stop: 0 })

  page.onHide()
  const retry = page.onShow()
  await turn()
  connection.reject(new Error('合成会话请求失败'))
  await retry
  const failed = render(page.data)
  assert.match(anniversaryText(page), /更新失败，显示上次结果/)
  assert.doesNotMatch(anniversaryText(page), /就是今天|正在更新纪念日/)
  const retryButton = byClass(failed, 'ann__retry')[0]
  assert.equal(retryButton?.attr?.bindtap, 'onRetryAnniversary')
  await Promise.all([dispatch(page, retryButton, 'bindtap'), dispatch(page, retryButton, 'bindtap')])
  assert.match(anniversaryText(page), /旧空间的约定就是今天/)
  assert.deepEqual(calls, { bootstrap: 2, ann: 3, moments: 2, stop: 0 })

  page.onHide()
  const switching = page.onShow()
  assert.match(anniversaryText(page), /正在更新纪念日/)
  changed.resolve({ ...ready, openid: 'fixture-new-account', couple: { ...couple, id: 'fixture-new-space' } })
  await turn()
  const switchingView = render(page.data)
  assert.doesNotMatch(anniversaryText(page), /旧空间的约定|就是今天|正在更新纪念日/)
  assert.match(anniversaryText(page), /正在加载纪念日/)
  assert.equal(byClass(switchingView, 'ann-entry').length, 0)
  newSummary.resolve(anniversary('新空间的约定'))
  await switching
  assert.match(anniversaryText(page), /新空间的约定还有 3 天/)
  assert.equal(page.data.annLoading, false)
  assert.deepEqual(calls, { bootstrap: 3, ann: 4, moments: 3, stop: 0 })
  page.onUnload()
}

async function verifyAnniversaryMidnight() {
  const clock = beijingClock('2028-02-29T23:59:59')
  const { page, calls } = fixture({
    clock,
    nextAnn: async () => ({
      title: '年度闰日',
      label: new clock.Date().getTime() < Date.parse('2028-03-01T00:00:00+08:00') ? '就是今天' : '还有 364 天',
    }),
  })
  await page.onShow()
  const before = anniversaryText(page)
  clock.advanceTo('2028-02-29T23:59:59.999')
  assert.equal(calls.ann, 1)
  clock.advanceTo('2028-03-01T00:00:00')
  await turn()
  const after = anniversaryText(page)
  console.log(`  WXML：${before} → ${after}；纪念日/最近记录/会话读取=${calls.ann}/${calls.moments}/${calls.bootstrap}`)
  assert.match(before, /年度闰日就是今天/)
  assert.match(after, /年度闰日还有 364 天/)
  assert.deepEqual(calls, { ann: 2, moments: 1, bootstrap: 1, stop: 0 })
}

async function verifyAnniversaryMidnightInFlight() {
  const clock = beijingClock('2028-02-29T23:59:59')
  const old = deferred()
  const today = deferred()
  const { page, calls } = fixture({
    clock,
    nextAnn: attempt => [old.promise, today.promise, Promise.resolve(null)][attempt - 1],
  })
  const showing = page.onShow()
  await turn()
  const shared = page.onPullDownRefresh()
  assert.equal(calls.ann, 1, '同一天合并在途摘要')
  clock.advanceTo('2028-03-01T00:00:00')
  old.resolve({ title: '一次约定', label: '就是今天' })
  await showing
  await shared
  const afterOld = anniversaryText(page)
  console.log(`  WXML：前一日请求晚到后为「${afterOld}」；纪念日/最近记录读取=${calls.ann}/${calls.moments}`)
  assert.match(afterOld, /正在加载纪念日/)
  assert.doesNotMatch(afterOld, /一次约定|就是今天/)
  assert.equal(calls.ann, 2, '旧请求不能结束新日加载，也不能重复读取')
  assert.equal(calls.moments, 1)
  today.reject(new Error('合成网络错误'))
  await turn()
  const failedView = render(page.data)
  assert.match(anniversaryText(page), /加载失败/)
  assert.doesNotMatch(anniversaryText(page), /一次约定|就是今天|上次结果/)
  const retry = byClass(failedView, 'ann__retry')[0]
  assert.ok(retry)
  await dispatch(page, retry, 'bindtap')
  assert.equal(anniversaryText(page), '查看或添加纪念日')
  assert.deepEqual([calls.ann, calls.moments], [3, 1])
}

async function verifyAnniversaryMidnightForeground() {
  const clock = beijingClock('2028-02-29T23:59:59')
  const session = deferred()
  const foregroundSession = deferred()
  const old = deferred()
  const { page, calls } = fixture({
    clock,
    bootstrap: count => [Promise.resolve(ready), session.promise, foregroundSession.promise][count - 1],
    nextAnn: attempt => [
      Promise.resolve({ title: '一次约定', label: '就是今天' }), old.promise, Promise.resolve(null),
    ][attempt - 1],
  })
  await page.onShow()
  const before = anniversaryText(page)
  const refreshing = page.onPullDownRefresh()
  // Let the same-day session refresh reach the anniversary read before hiding the page.
  await turn()
  assert.equal(calls.ann, 1, '会话未确认时不发出新摘要请求')
  assert.match(anniversaryText(page), /正在更新纪念日/)
  assert.doesNotMatch(anniversaryText(page), /就是今天/)
  session.resolve(ready)
  await turn()
  assert.equal(calls.ann, 2)
  page.onHide()
  clock.advanceTo('2028-03-01T00:00:00')
  assert.equal(calls.ann, 2, '后台跨午夜不读取')
  const showing = page.onShow()
  await turn()
  assert.equal(calls.ann, 2, '回前台后等待会话确认')
  const onReturn = anniversaryText(page)
  foregroundSession.resolve(ready)
  await showing
  old.resolve({ title: '迟到的一次约定', label: '就是今天' })
  await refreshing
  const after = anniversaryText(page)
  console.log(`  WXML：${before} → 回前台立即「${onReturn}」→ 旧请求晚到后「${after}」；纪念日/最近记录读取=${calls.ann}/${calls.moments}`)
  assert.match(before, /一次约定就是今天/)
  assert.equal(onReturn, '查看或添加纪念日')
  assert.equal(after, '查看或添加纪念日')
  assert.deepEqual([calls.ann, calls.moments], [3, 3])
}

async function verifyEditedStartDate() {
  const update = deferred()
  const clock = beijingClock('2026-01-15T12:00:00')
  const { page, calls } = fixture({
    clock,
    bootstrap: attempt => attempt === 1 ? Promise.resolve(ready) : update.promise,
  })
  const hero = () => {
    const tree = render(page.data)
    return ['hero__since', 'hero__day-num'].map(name => text(byClass(tree, name)[0]))
  }
  await page.onShow()
  const before = hero()
  page.onHide()
  const returning = page.onShow()
  await turn()
  assert.equal(calls.bootstrap, 2)
  assert.deepEqual(hero(), before)
  update.resolve({ ...ready, couple: { ...couple, startDate: '2026-01-13' } })
  await returning
  const after = hero()
  console.log(`  开始日期和天数 ${before.join(' / ')} → ${after.join(' / ')}`)
  assert.deepEqual(before, ['始于 2026.01.10', '6'])
  assert.deepEqual(after, ['始于 2026.01.13', '3'])
}

async function verifySummaryErrorAfterQuickSwitch() {
  const oldRecentRetry = deferred()
  const oldAnnRetry = deferred()
  const { page, navigations, toasts } = fixture({
    moments: async attempt => {
      if (attempt === 1) throw new Error('最近记录暂时离线')
      if (attempt === 2) return oldRecentRetry.promise
      return [moment('返回后的记录')]
    },
    nextAnn: async attempt => {
      if (attempt === 1) throw new Error('纪念日暂时离线')
      if (attempt === 2) return oldAnnRetry.promise
      return anniversary('返回后的纪念日')
    },
  })
  await page.onShow()
  const failed = render(page.data)
  assert.equal(byClass(failed, 'recent__error').length, 1)
  assert.equal(byClass(failed, 'ann__retry').length, 1)
  const retries = [page.onRetryRecent(), dispatch(page, anniversaryRetry(page), 'bindtap')]
  const allMemories = byClass(failed, 'recent__more')[0]
  assert.equal(text(allMemories), '全部回忆')
  page[allMemories.attr.bindtap]()
  page.onHide()
  await page.onShow()
  oldRecentRetry.reject(new Error('旧重试迟到失败'))
  oldAnnRetry.resolve(anniversary('旧重试迟到成功'))
  await Promise.all(retries)
  const recovered = render(page.data)
  assert.deepEqual(navigations, ['/pages/moments/moments'])
  assert.equal(text(byClass(recovered, 'recent-card__caption')[0]), '返回后的记录')
  assert.equal(text(byClass(recovered, 'ann__title')[0]), '返回后的纪念日')
  assert.equal(byClass(recovered, 'recent__error').length, 0)
  assert.equal(byClass(recovered, 'ann__retry').length, 0)
  assert.deepEqual(toasts, ['最近记录暂时离线'])
}

async function verifyAnniversaryEntryWhileOffline() {
  const first = deferred()
  const returning = deferred()
  const retry = deferred()
  const { page, calls, navigations } = fixture({
    nextAnn: attempt => [first, returning, retry][attempt - 1].promise,
  })
  const destination = '/subpages/anniversaries/anniversaries'
  const open = () => dispatch(page, anniversaryEntry(page), 'bindtap')
  const show = page.onShow()
  await turn()
  assert.match(anniversaryText(page), /正在加载纪念日/)
  assert.equal(anniversaryEntry(page), undefined)
  first.resolve(anniversary('上次纪念日'))
  await show

  page.onHide()
  const foreground = page.onShow()
  await turn()
  const updatingText = text(byClass(render(page.data), 'ann')[0])
  open()
  returning.reject(new Error('纪念日弱网超时'))
  await foreground
  const failedView = render(page.data)
  const failedText = text(byClass(failedView, 'ann')[0])
  open()
  await turn()
  assert.deepEqual(navigations, [destination, destination], '有缓存摘要时可直接打开纪念日')
  assert.equal(calls.ann, 2)
  assert.equal(byClass(failedView, 'ann-entry').length, 0)
  assert.match(markup, /class="ann-entry [^"]*"[^>]*bindtap="onTapAnniversary"/)
  assert.match(updatingText, /上次纪念日.*正在更新纪念日…/)
  assert.match(failedText, /上次纪念日.*显示上次结果/)
  assert.equal(byClass(failedView, 'ann__retry').length, 1)

  const retryButton = byClass(failedView, 'ann__retry')[0]
  const retries = [dispatch(page, retryButton, 'bindtap'), dispatch(page, retryButton, 'bindtap')]
  assert.equal(calls.ann, 3)
  assert.equal(navigations.length, 2)
  retry.resolve(null)
  await Promise.all(retries)
  assert.equal(page.data.annError, false)
  assert.equal(byClass(render(page.data), 'ann-entry').length, 1)

  const offline = fixture({ nextAnn: async () => { throw new Error('首次获取摘要失败') } })
  await offline.page.onShow()
  const offlineView = render(offline.page.data)
  assert.equal(anniversaryEntry(offline.page), undefined)
  assert.equal(byClass(offlineView, 'ann__retry').length, 1)
  assert.deepEqual(offline.navigations, [])
  assert.equal(offline.calls.ann, 1)
  page.onUnload()
  offline.page.onUnload()
}

async function verifyOnThisDayPath() {
  const view = vm.createContext({ window: {}, console })
  const template = 'pages/moments/moments.wxml'
  vm.runInContext(execFileSync(compiler(), ['-d', '-cc', '0', template], { cwd: mini, encoding: 'utf8' }), view)
  const renderTimeline = view.$gwx(template)
  const requests = []
  const run = fixture({ navigate: options => options.complete({ errMsg: 'navigateTo:ok' }) })
  let response = 'offline'
  const recent = moment('fixture-recent', { content: '最近的一起散步', momentDate: '2026-02-19', createdAt: Date.UTC(2026, 1, 19) })
  const old = moment('fixture-old?&', { content: '去年的一起散步', momentDate: '2025-02-20', createdAt: Date.UTC(2025, 1, 20) })
  const timeline = run.loadMomentsTimeline({
    listMapPlaces: async () => { assert.fail('首页回忆入口应回到无筛选时间线') },
    listMomentsPage: async filters => {
      requests.push('timeline')
      assert.ok(!Object.values(filters).some(value => typeof value === 'string' && value), '沿用无筛选回忆入口')
      return { total: 1, items: [recent], hasMore: false }
    },
    getOnThisDayMoments: async () => {
      requests.push('onThisDay')
      if (response === 'offline') throw new Error('fixture weak network')
      return response === 'hit' ? [old] : []
    },
  })
  const tap = (page, node) => {
    assert.ok(node?.attr?.bindtap, '入口必须来自实际 WXML')
    return page[node.attr.bindtap]({ currentTarget: { dataset: {
      id: node.attr['data-id'], detailScope: node.attr['data-detail-scope'],
    } } })
  }
  await run.page.onShow()
  const home = render(run.page.data)
  assert.doesNotMatch(text(home), /那年今日/)
  assert.deepEqual(requests, [], '首页渲染时没有年回访预取')
  timeline.setData({ viewMode: 'map', locationKey: 'fixture-place', filterTag: 'travel', mediaFilter: 'image' })
  tap(run.page, byClass(home, 'recent__more')[0])
  assert.deepEqual(run.navigations, ['/pages/moments/moments'])
  run.page.onHide()
  await timeline.onShow()
  await turn()
  const offline = renderTimeline(timeline.data)
  assert.equal(timeline.data.viewMode, 'timeline')
  assert.equal(byClass(offline, 'otd-strip').length, 0)
  assert.equal(byClass(offline, 'reel-stream').length, 1, '旧日请求失败仍可浏览正常时间线')
  assert.deepEqual(requests.slice().sort(), ['onThisDay', 'timeline'])
  assert.deepEqual(run.toasts, [])

  response = 'hit'
  await timeline.onPullDownRefresh()
  await turn()
  const populated = renderTimeline(timeline.data)
  const ticket = byClass(populated, 'otd-ticket')[0]
  assert.equal(text(byClass(populated, 'otd-strip__label')[0]), '那年今日')
  assert.match(text(ticket), /去年的一起散步/)
  tap(timeline, ticket)
  assert.deepEqual(run.navigations, ['/pages/moments/moments', `/pages/moment-detail/moment-detail?id=${encodeURIComponent(old.id)}&fromOnThisDay=1`])
  assert.deepEqual(requests.slice(2).sort(), ['onThisDay', 'timeline'], '点旧日卡片只导航')

  response = 'empty'
  await timeline.onPullDownRefresh()
  await turn()
  const empty = renderTimeline(timeline.data)
  assert.equal(byClass(empty, 'otd-strip').length, 0)
  assert.equal(byClass(empty, 'reel-stream').length, 1)
  assert.deepEqual(run.toasts, [])
  console.log('  首页回访预取=0；实际入口点击=2；旧日请求失败或无结果时均保留时间线')
}

function compileDetailTemplate() {
  const template = 'pages/moment-detail/moment-detail.wxml'
  const view = vm.createContext({ window: {}, console })
  vm.runInContext(execFileSync(compiler(), ['-d', '-cc', '0', template], { cwd: mini, encoding: 'utf8' }), view)
  return view.$gwx(template)
}

async function verifyRecentVoiceRoundTrip(scenario) {
  const voice = { fileID: 'https://fixture.test/partner.mp3', duration: 8 }
  const photos = scenario === 'ready' ? ['https://fixture.test/partner.jpg'] : []
  const featured = moment('round426-voice', {
    authorRole: 'A', content: '合成伴侣原文', voices: [voice], hasVoice: true,
    images: photos, imageCount: photos.length, coverSource: photos[0] ?? '',
  })
  const own = moment('round426-own')
  const older = moment('round426-older')
  const newer = moment('round426-newer')
  const removed = scenario === 'removed'
  const pending = []
  const scrolls = []
  const played = []
  let audioContexts = 0
  let detailReads = 0
  const run = fixture({ throughCloud: true, realHomeView: true, allowHomeCache: false,
    createInnerAudioContext() {
      audioContexts++
      let onPlay
      return {
        onPlay(callback) { onPlay = callback },
        onEnded() {}, onError() {}, stop() {}, destroy() {},
        play() { played.push(this.src); onPlay() },
      }
    },
    moments: async attempt => ({
      items: attempt === 1 ? [own, featured, older] : [newer, own, featured, older], recentPreviewOrder: 'published',
    }),
    navigate: options => pending.push(options),
    pageScrollTo: options => scrolls.push({ ...options }),
    resolveCover: async source => source,
    detailCloud(action, { momentId }) {
      assert.equal(momentId, featured.id)
      if (action === 'getMoment') {
        detailReads++
        if (scenario === 'retry' && detailReads === 1) return new Error('合成原文首读失败')
        return removed ? { ...featured, voices: [], hasVoice: false } : featured
      }
      if (action === 'getMomentLikes') return { likedByMe: false, likeCount: 0 }
      if (action === 'getMomentNeighbors') return { prevId: own.id, nextId: older.id, index: 2, total: 3 }
      if (action === 'listCommentsPage') return { items: [], nextCursor: null }
      assert.fail(`unexpected detail action ${action}`)
    },
  })
  const { page } = run
  await page.onShow()
  await turn()
  const homeRoot = () => render(page.data)
  const scroller = () => byClass(homeRoot(), 'recent__scroller')[0]
  const card = () => byClass(scroller(), 'recent-card').find(node => node.attr['data-id'] === featured.id)
  const voiceEntry = () => byClass(card(), 'recent-card__voice')[0]
  assert.match(voiceEntry().attr.ariaLabel, /听语音/)
  assert.equal(byClass(homeRoot(), 'recent__partner-latest').length, 0)
  assert.equal(byClass(homeRoot(), 'recent-card__voice').length, voiceEntry() ? 1 : 0)
  page[scroller().attr.bindscroll]({ detail: { scrollLeft: 280 } })
  const entry = voiceEntry() ?? byClass(card(), 'recent-card__open')[0]
  dispatch(page, entry, 'catchtap')
  if (scenario === 'retry') {
    pending[0].fail({ errMsg: 'navigateTo:fail fixture' })
    assert.equal(run.toasts.length, 1)
    dispatch(page, entry, 'catchtap')
  }
  dispatch(page, entry, 'catchtap')
  assert.equal(pending.length, scenario === 'retry' ? 2 : 1)
  assert.equal(run.calls.moments, 1)
  assert.equal(detailReads, 0, '首页导航不提前读取全文或语音')
  const request = pending.at(-1)
  const channel = new EventEmitter()
  for (const [event, listener] of Object.entries(request.events ?? {})) channel.on(event, listener)
  request.complete({ errMsg: 'navigateTo:ok' })
  page.onHide()
  const { detail } = run.loadMomentDetail(channel)
  const route = Object.fromEntries(new URL(request.url, 'https://fixture.test').searchParams)
  await Promise.all([detail.onLoad(route), detail.onShow()])
  const renderDetail = compileDetailTemplate()
  const detailRoot = () => renderDetail(detail.data)
  if (scenario === 'retry') {
    assert.deepEqual(scrolls, [])
    const retry = nodes(detailRoot()).find(node => node.attr?.bindtap === 'onRetry')
    await dispatch(detail, retry, 'bindtap')
  }
  assert.match(text(detailRoot()), /合成伴侣原文/)
  assert.equal(detail.data.item.id, featured.id)
  assert.equal(detail.data.item.voicePlaying, false)
  assert.equal(detail.data.item.voiceLoading, false)
  const player = nodes(detailRoot()).find(node => node.attr?.id === 'detail-voice-player')
  assert.equal(Boolean(player), !removed)
  assert.equal(audioContexts, 0, '定位播放器不应自动播放')
  if (player) {
    const control = byClass(player, 'voice-play__control')[0]
    await dispatch(detail, control, 'bindtap')
    assert.deepEqual(played, [voice.fileID])
    assert.equal(detail.data.item.voicePlaying, true)
  }
  detail.onHide()
  detail.onUnload()
  await page.onShow()
  assert.equal(scroller().attr.scrollIntoView, 'home-recent-card-2')
  assert.equal(run.calls.moments, 2)
  assert.equal(detailReads, scenario === 'retry' ? 2 : 1)
  page.onUnload()
  console.log(`  ${scenario}：语音直达入口 ${Number(text(entry) === '听语音')}，播放器定位 ${scrolls.length} 次，首页原卡从第 2 移至第 3 卡，原文读取 ${detailReads} 次`)
  assert.deepEqual(scrolls, removed ? [] : [{ selector: '#detail-voice-player', duration: 0 }])
  assert.equal(route.homeVoice, '1')
}

async function verifyHomePhotoRoundTrip(entry) {
  const [a, cover, c] = ['a', 'cover?x=1&y=2', 'c'].map(name => `https://fixture.test/original/${name}.jpg`)
  const thumbID = 'cloud://fixture/thumb.jpg'
  const thumbUrl = 'https://fixture.test/thumb.jpg?temporary=1'
  const mixed = entry === 'mixed' || entry === 'mixed-photo'
  const featured = moment('fixture-photo', { images: entry === 'single' ? [cover] : [cover, a, c],
    ...(mixed ? { videos: ['https://fixture.test/video.mp4'] } : {}),
    coverUrl: thumbUrl, imagePreviews: [{ image: cover, fileID: thumbID }], createdAt: Date.UTC(2026, 1, 19) })
  const adjacent = moment('fixture-other', { createdAt: featured.createdAt + 1000 })
  const reordered = { ...featured, images: entry === 'single' ? [cover] : [a, cover, c] }
  const pending = []
  const previews = []
  const run = fixture({ throughCloud: true, realApp: true,
    moments: async () => [adjacent, featured],
    navigate: options => pending.push(options),
    previewImage: options => previews.push(options),
    detailCloud(action, { momentId }) {
      assert.equal(momentId, featured.id)
      if (action === 'getMoment') return reordered
      if (action === 'getMomentLikes') return { likedByMe: false, likeCount: 0 }
      if (action === 'getMomentNeighbors') return { prevId: adjacent.id, nextId: null, index: 2, total: 2 }
      if (action === 'listCommentsPage') return { items: [], nextCursor: null }
      assert.fail(`unexpected detail action ${action}`)
    },
  })
  const { page, application, pageStack } = run
  page.route = 'pages/home/home'
  pageStack.push(page)
  application.onShow({})
  await page.onLoad({})
  await page.onShow()
  await turn()
  const scroller = () => byClass(render(page.data), 'recent__scroller')[0]
  const card = () => byClass(scroller(), 'recent-card')[1]
  const photo = () => byClass(card(), 'recent-card__image')[0]
  assert.equal(photo()?.attr.src, thumbUrl, JSON.stringify(page.data.recent))
  dispatch(page, photo(), 'bindload')
  const media = byClass(card(), 'recent-card__media')[0]
  const startsPreview = entry === 'photo' || entry === 'single' || entry === 'mixed-photo'
  if (startsPreview) {
    const button = mixed ? byClass(card(), 'recent-card__mixed-photo')[0] : byClass(media, 'recent-card__photo')[0]
    assert.equal(nodes(button).find(node => node.tag === 'wx-ui-icon')?.attr.name, 'photo')
    assert.match(button.attr.ariaLabel, /打开照片/)
    if (mixed) {
      assert.equal(byClass(media, 'recent-card__photo').length, 0)
      assert.equal(byClass(media, 'recent-card__play').length, 1)
      assert.equal(byClass(card(), 'recent-card__open').length, 1)
    }
    const opening = dispatch(page, button, 'catchtap')
    dispatch(page, button, 'catchtap')
    await opening
    assert.equal(pending.length, 0)
    assert.equal(previews.length, 1)
    const first = previews[0]
    assert.equal(first.current, cover)
    assert.deepEqual(Array.from(first.urls), reordered.images)
    page.onHide()
    first.complete({ errMsg: 'previewImage:ok' })
    await page.onShow()
    assert.equal(previews.length, 1, '关闭预览不会自动再打开')
    assert.deepEqual(byClass(scroller(), 'recent-card').map(node => node.attr['data-id']), [adjacent.id, featured.id])
    assert.equal(photo().attr.src, thumbUrl)
    assert.deepEqual(run.actions.filter(action => ['getMoment', 'getMomentDetail'].includes(action)), ['getMoment'])
    assert.deepEqual(run.toasts, [])
    console.log(`  ${entry} → 单击原生预览，打开位置=${reordered.images.indexOf(first.current) + 1}/${reordered.images.length}，返页卡片=2，详情读取=1`)
    page.onUnload()
    return
  }
  if (entry === 'mixed' || entry === 'photo-body') dispatch(page, media, 'catchtap')
  else dispatch(page, card(), 'bindtap')
  dispatch(page, card(), 'bindtap') // a second tap during the same transition
  assert.equal(pending.length, 1)
  const request = pending[0]
  const channel = new EventEmitter()
  for (const [event, listener] of Object.entries(request.events ?? {})) channel.on(event, listener)
  page.onHide()
  const { detail } = run.loadMomentDetail(channel)
  pageStack.push(detail)
  const opened = detail.onLoad(Object.fromEntries(new URL(request.url, 'https://fixture.test').searchParams))
  request.success({ eventChannel: channel })
  request.complete({ errMsg: 'navigateTo:ok' })
  await Promise.all([opened, detail.onShow()])
  const beforeSecondTap = previews.length
  let clicks = 1
  const renderDetail = compileDetailTemplate()
  const detailRoot = () => renderDetail(detail.data)
  const clickCoverInDetail = async () => {
    const image = nodes(detailRoot()).find(node => node.attr?.bindload === 'onImgLoad' && node.attr.src === cover)
    assert.ok(image, JSON.stringify({ item: detail.data.item, error: detail.data.loadError, actions: run.actions }))
    dispatch(detail, image, 'bindload')
    const tile = byClass(detailRoot(), 'widescreen').find(node => node.attr['data-src'] === cover)
    await dispatch(detail, tile, 'bindtap')
    clicks++
  }
  if (!previews.length) await clickCoverInDetail()
  const firstPreview = previews[0]
  assert.ok(firstPreview)
  assert.equal(firstPreview.current, cover)
  assert.deepEqual(Array.from(firstPreview.urls), reordered.images)
  assert.equal(detail.data.item.id, featured.id)

  const coverNode = () => byClass(detailRoot(), 'widescreen').find(node => node.attr['data-src'] === cover)
  const keyBefore = coverNode().attr['data-key']
  detail.onHide()
  firstPreview.complete({ errMsg: 'previewImage:ok' })
  await detail.onShow()
  assert.equal(detail.data.item.id, featured.id)
  assert.equal(previews.length, 1, '关闭预览不会自动再打开')
  const keyAfter = coverNode().attr['data-key']
  detail.onHide()
  detail.onUnload()
  pageStack.pop()
  await page.onShow()
  assert.deepEqual(byClass(scroller(), 'recent-card').map(node => node.attr['data-id']), [adjacent.id, featured.id])
  assert.equal(photo().attr.src, thumbUrl)
  console.log(`  ${entry} → 首次点击原生预览=${beforeSecondTap}，点击=${clicks}，打开位置=${reordered.images.indexOf(firstPreview.current) + 1}/${reordered.images.length}，退回详情节点同键=${keyBefore === keyAfter}，首页同一批卡=2，详情读取=${run.actions.filter(action => action === 'getMomentDetail').length}`)
  const route = new URL(request.url, 'https://fixture.test')
  assert.equal(beforeSecondTap, 0)
  assert.equal(clicks, 2)
  assert.equal(keyAfter, keyBefore)
  assert.deepEqual(run.toasts, [])
  assert.match((byClass(card(), 'recent-card__photo')[0] || byClass(card(), 'recent-card__mixed-photo')[0]).attr.ariaLabel, /打开照片/)
  assert.deepEqual([...route.searchParams.keys()], ['id'])
  page.onUnload()
}

async function verifyHomePhotoReplaced() {
  const thumbID = 'cloud://fixture/thumb-reused.jpg'
  const thumb = 'https://fixture.test/thumb-reused.jpg'
  let original = 'cloud://fixture/old.jpg'
  const pending = [], previews = []
  const { page } = fixture({ throughCloud: true, navigate: request => pending.push(request),
    previewImage: request => previews.push(request), resolveCover: async id => id === original ? '/fixture-new-original.jpg' : '',
    detailCloud: action => {
      assert.equal(action, 'getMoment')
      return moment('fixture-cover', { images: [original, '/fixture-adjacent.jpg'] })
    },
    moments: async () => [{ id: 'fixture-cover', createdAt: Date.UTC(2026, 1, 19), authorRole: 'B',
      content: '封面替换', imageCount: 2, livePhotoCount: 0, hasVideo: false, hasVoice: false,
      coverSource: thumb, coverFileID: thumbID, coverOriginalSource: original }] })
  await page.onShow()
  await turn()
  const media = () => byClass(render(page.data), 'recent-card__media')[0]
  const button = () => byClass(media(), 'recent-card__photo')[0]
  const loadPhoto = () => dispatch(page, byClass(media(), 'recent-card__image')[0], 'bindload')
  loadPhoto()
  const old = button()
  original = 'cloud://fixture/new.jpg'
  await page.onPullDownRefresh()
  await turn()
  loadPhoto()
  assert.notEqual(button().attr['data-token'], old.attr['data-token'])
  await dispatch(page, old, 'catchtap')
  assert.equal(previews.length, 0)
  await dispatch(page, button(), 'catchtap')
  assert.equal(pending.length, 0)
  assert.equal(previews.length, 1)
  assert.equal(previews[0].current, '/fixture-new-original.jpg')
  page.onUnload()
}

async function verifyHomeCompleteOnly(name) {
  const pending = []
  const { page, toasts } = fixture({ navigate: request => pending.push(request),
    bootstrap: async () => name === 'bind-card' ? { ...ready, couple: { ...couple, memberB: null } } : ready,
    moments: async () => [moment('fixture-cover', { images: ['/a.jpg', '/b.jpg'], videos: ['/fixture.mp4'] })] })
  await page.onShow()
  await turn()
  const root = () => render(page.data)
  const tap = () => dispatch(page, name === 'memory-prompt' ? loadingComposeEntry(page) : byClass(root(), name)[0],
    name === 'recent-card__media' ? 'catchtap' : 'bindtap')
  dispatch(page, byClass(root(), 'recent-card__image')[0], 'bindload')
  tap()
  const failed = { errMsg: 'navigateTo:fail synthetic stack full' }
  const first = pending[0]
  first.complete(failed)
  const afterFailure = { locked: page.data.navigating, toasts: toasts.length }
  tap()
  const second = pending[1]
  const sent = []
  const channel = { eventChannel: { emit: (...args) => sent.push(args) } }
  first.success(channel)
  first.fail(failed)
  first.complete(failed)
  tap()
  assert.deepEqual(afterFailure, { locked: false, toasts: 1 })
  assert.deepEqual(sent, [])
  assert.equal(pending.length, 2)
  second.complete({ errMsg: 'navigateTo:ok' })
  tap()
  second.success(channel)
  second.success(channel)
  assert.equal(sent.length, 0)
  assert.equal(pending.length, 2)
  assert.equal(toasts.length, 1)
  page.onUnload()
}

async function verifyRecentDeletionReceipt(order) {
  const renderDetail = compileDetailTemplate()
  const removed = moment('fixture-deleted?&', { createdAt: Date.UTC(2026, 1, 19) })
  const retained = moment('fixture-retained', { createdAt: Date.UTC(2026, 1, 18), authorRole: 'A' })
  const replacement = moment('fixture-next', { createdAt: Date.UTC(2026, 1, 17), authorRole: 'A' })
  const baseline = [removed, retained]
  const write = deferred()
  const oldRead = deferred()
  const newRead = deferred()
  const channel = new EventEmitter()
  const receipts = []
  channel.on('momentDeleted', id => receipts.push(id))
  let navigation
  let returning
  let backCalls = 0
  const run = fixture({
    throughCloud: true, realApp: true,
    moments: async attempt => {
      if (order === 'during-read') {
        if (attempt === 2) return oldRead.promise
        if (attempt === 3) return newRead.promise
      }
      return attempt < 3 ? baseline : [retained, replacement]
    },
    detailCloud(action, { momentId }) {
      assert.equal(momentId, removed.id)
      if (action === 'getMoment') return removed
      if (action === 'getMomentLikes') return { likedByMe: false, likeCount: 0 }
      if (action === 'getMomentNeighbors') return { prevId: null, nextId: retained.id, index: 1, total: 2 }
      if (action === 'listCommentsPage') return { items: [], nextCursor: null }
      assert.equal(action, 'deleteMoment')
      return write.promise
    },
    navigate(options) {
      navigation = options
      for (const [event, listener] of Object.entries(options.events ?? {})) channel.on(event, listener)
      options.success?.({ eventChannel: channel })
      options.complete?.()
    },
  })
  const { page, application, pageStack, calls, navigations } = run
  const cards = () => byClass(render(page.data), 'recent-card')
  const cardIds = () => cards().map(node => node.attr['data-id'])
  const summary = () => text(byClass(render(page.data), 'recent__contributors')[0])
  page.route = 'pages/home/home'
  pageStack.push(page)
  application.onShow({})
  await page.onLoad({})
  await page.onShow()
  assert.deepEqual(cardIds(), [removed.id, retained.id])
  assert.equal(summary(), '')
  const oldCard = cards()[0]
  dispatch(page, oldCard, 'bindtap')
  assert.equal(navigation.url, `/pages/moment-detail/moment-detail?id=${encodeURIComponent(removed.id)}`)
  page.onHide()
  const { detail, modals } = run.loadMomentDetail(channel, async () => {
    backCalls++
    detail.onHide()
    detail.onUnload()
    pageStack.pop()
    returning = page.onShow()
  })
  pageStack.push(detail)
  await detail.onLoad(Object.fromEntries(new URL(navigation.url, 'https://fixture.test').searchParams))
  await detail.onShow()
  const toggleMore = nodes(renderDetail(detail.data)).find(node => node.attr?.bindtap === 'onToggleMore')
  dispatch(detail, toggleMore, 'bindtap')
  const remove = nodes(renderDetail(detail.data)).find(node => node.attr?.bindtap === 'onTapDelete')
  assert.equal(remove?.attr['data-moment-id'], removed.id)
  dispatch(detail, remove, 'bindtap')
  const confirmation = modals.shift()
  assert.equal(confirmation.confirmText, '删除')
  const deleting = confirmation.success({ confirm: true })
  assert.equal(detail.data.momentDeletionStatus, 'pending')
  assert.deepEqual(receipts, [])
  assert.deepEqual(cardIds(), [removed.id, retained.id], '确认前保留原卡片')
  if (order !== 'before-return') {
    await detail.onHide()
    detail.onUnload()
    pageStack.pop()
    returning = page.onShow()
    await turn()
    if (order === 'after-return') await returning
    assert.equal(calls.moments, 2)
    assert.deepEqual(cardIds(), [removed.id, retained.id], '写入待定时返回仍保留原卡片')
  }
  write.resolve({ ok: true })
  await deleting
  assert.deepEqual(receipts, [removed.id], '真实详情只发出一次已确认回执')
  assert.equal(backCalls, order === 'before-return' ? 1 : 0)
  const immediately = cardIds()
  assert.equal(summary(), '', '撤卡后单条布局即时隐藏双方条数')
  if (order === 'during-read') oldRead.resolve(baseline)
  await returning
  await turn()
  const afterOldRead = cardIds()
  newRead.resolve([retained, replacement])
  await turn()
  const afterRead = cardIds()
  assert.equal(summary(), '')
  const reads = calls.moments
  dispatch(page, oldCard, 'bindtap')
  const reopened = navigations.length > 1
  console.log(`  ${order}：确认后卡片=${immediately.join(',')}，回读后=${afterRead.join(',')}，最近回忆读取=${reads}，旧卡片可重开=${reopened}`)
  assert.deepEqual(immediately, [retained.id], '确认后立即撤下已删除卡片')
  if (order === 'during-read') assert.deepEqual(afterOldRead, [retained.id], '补读返回前，旧快照也不能恢复卡片')
  assert.deepEqual(afterRead, order === 'before-return' ? [retained.id] : [retained.id, replacement.id], '旧回读不能还原已删除卡片')
  assert.equal(reads, order === 'before-return' ? 2 : 3, '迟到确认只补读一次，确认先到则复用返回读')
  assert.equal(reopened, false, '已撤下的旧卡片事件不能重开详情')
  dispatch(page, cards()[0], 'bindtap')
  assert.equal(navigations.at(-1), '/pages/moment-detail/moment-detail?id=fixture-retained')
  page.onUnload()
}

async function verifyRecentDetailReturn() {
  const offline = deferred()
  const deleted = deferred()
  const newer = moment('newer', { images: ['/cached-cover.jpg'] })
  const old = moment('old', { content: '旧记录', createdAt: Date.UTC(2020, 1, 20) })
  const edited = { ...old, content: '编辑后的旧记录' }
  const run = fixture({
    moments: attempt => {
      if (attempt === 3) return offline.promise
      if (attempt === 5) return deleted.promise
      return Promise.resolve([newer, attempt === 4 ? edited : old])
    },
  })
  const { page, calls, navigations } = run
  const tree = () => render(page.data)
  const cards = () => byClass(tree(), 'recent-card')
  const openOld = () => {
    const card = cards()[1]
    assert.equal(card.attr['data-id'], old.id)
    page[card.attr.bindtap]({ currentTarget: { dataset: { id: card.attr['data-id'] } } })
    assert.equal(navigations.at(-1), '/pages/moment-detail/moment-detail?id=old')
    page.onHide()
  }
  const statusBelowCards = (className, copy) => {
    const recent = byClass(tree(), 'recent')[0]
    const scroller = byClass(recent, 'recent__scroller')[0]
    const status = byClass(recent, className)[0]
    assert.ok(scroller && status)
    const order = nodes(recent)
    assert.ok(order.indexOf(scroller) < order.indexOf(status), '返回提示不能在卡片之前占据高度')
    assert.match(text(status), copy)
    assert.equal(byClass(scroller, 'recent-card__image')[0].attr.src, '/cached-cover.jpg')
    return status
  }

  await page.onLoad({})
  await page.onShow()
  openOld()
  await page.onShow()
  assert.equal(text(byClass(cards()[1], 'recent-card__caption')[0]), '旧记录')
  assert.equal(calls.moments, 2)

  openOld()
  const afterEdit = page.onShow()
  await turn()
  assert.deepEqual(ids(page), ['newer', 'old'])
  statusBelowCards('recent__status', /正在翻新记忆/)
  offline.reject(new Error('合成弱网'))
  await afterEdit
  const error = statusBelowCards('recent__error', /暂时没刷新成功，轻触重试.*合成弱网.*重试/)
  assert.equal(text(byClass(cards()[1], 'recent-card__caption')[0]), '旧记录')
  await dispatch(page, byClass(error, 'recent__retry')[0], 'bindtap')
  assert.equal(text(byClass(cards()[1], 'recent-card__caption')[0]), '编辑后的旧记录')
  assert.equal(byClass(tree(), 'recent__error').length, 0)

  openOld()
  const afterDelete = page.onShow()
  await turn()
  statusBelowCards('recent__status', /正在翻新记忆/)
  deleted.resolve([newer])
  await afterDelete
  assert.deepEqual(cards().map(card => card.attr['data-id']), ['newer'])
  assert.deepEqual([navigations.length, calls.moments, calls.ann], [3, 5, 4], '入口只导航，弱网重试只请求最近摘要')
}

async function verifyRecentCoverDetailReturn(repeatSignature) {
  const signed = name => `https://storage.example.test/${name}.jpg?sign=fixture`
  const original = signed('first-summary')
  const visible = signed('first-recovered')
  const fresh = signed('first-renewed')
  const firstID = 'cloud://first-cover'
  const deletedID = 'cloud://deleted-cover'
  const first = moment('first', { content: '原首张回忆', coverUrl: original, coverFileID: firstID, images: [firstID] })
  const removed = moment('removed', { content: '已删除回忆', images: [deletedID] })
  const published = moment('published', { content: '另一端新发布', authorRole: 'A', images: [signed('published')] })

  const renewed = repeatSignature ? visible : fresh
  const oldResolution = deferred()
  const returnList = deferred()
  const renewal = deferred()
  const clock = beijingClock()
  let resolutions = 0
  let deletedResolutions = 0
  let rows = [first, removed]
  const { page, calls, navigations, invalidatedCovers } = fixture({
    clock,
    moments: async attempt => attempt === 2 ? returnList.promise : rows,
    async getTempFileURL({ fileList: [fileID] }) {
      let tempFileURL
      if (fileID === deletedID) {
        deletedResolutions++
        tempFileURL = await oldResolution.promise
      } else {
        assert.equal(fileID, firstID)
        switch (++resolutions) {
          case 1: tempFileURL = visible; break
          case 2: tempFileURL = await renewal.promise; break
          case 3: tempFileURL = signed('first-manual-retry'); break
          default: assert.fail('意外的封面解析')
        }
      }
      // 第一次续签模拟短寿命地址，真实缓存会扣除提前续签的 30 秒。
      return { fileList: [{ fileID, tempFileURL, status: 0, maxAge: 31 }] }
    },
  })
  const cards = () => byClass(render(page.data), 'recent-card')
  const image = card => byClass(card, 'recent-card__image')[0]
  const retry = card => byClass(card, 'recent-card__cover-retry')[0]
  const snapshot = () => cards().map(card => [card.attr['data-id'], text(byClass(card, 'recent-card__caption')[0]), image(card)?.attr.src])
  const dispatch = (node, binding) => {
    const handler = node.attr[binding]
    assert.equal(typeof page[handler], 'function', `编译模板应绑定 ${binding}`)
    const dataset = Object.fromEntries(Object.entries(node.attr)
      .filter(([key]) => key.startsWith('data-')).map(([key, value]) => [key.slice(5), value]))
    return page[handler]({ currentTarget: { dataset } })
  }

  await page.onLoad({})
  await page.onShow()
  assert.equal(image(cards()[0]).attr.src, original)
  dispatch(image(cards()[0]), 'binderror')
  await dispatch(retry(cards()[0]), 'catchtap')
  const entryTree = render(page.data)
  const oldImage = byClass(entryTree, 'recent-card__image')[0]
  assert.equal(oldImage.attr.src, visible)
  const tapTarget = nodes(entryTree).find(node => node.attr?.bindtap && nodes(node).includes(oldImage))
  assert.ok(tapTarget, '首张缩略图应通过编译模板中的 tap 入口打开')
  dispatch(tapTarget, 'bindtap')
  assert.deepEqual(navigations, ['/pages/moment-detail/moment-detail?id=first'])
  page.onHide()
  rows = [published, first]
  clock.advanceTo('2026-02-20T12:00:02')
  const returning = page.onShow()
  await turn()
  assert.deepEqual(snapshot(), [[first.id, first.content, visible], [removed.id, removed.content, undefined]])
  returnList.resolve(rows)
  await returning
  assert.deepEqual(snapshot(), [[published.id, published.content, signed('published')], [first.id, first.content, visible]])
  assert.equal(resolutions, 2, '相同摘要签名返回后，应通过文件 ID 解析替换地址')
  assert.equal(deletedResolutions, 1, '被删除记录在离页前确实已发起封面解析')
  oldResolution.resolve(signed('deleted-late'))
  await turn()
  assert.deepEqual(snapshot(), [[published.id, published.content, signed('published')], [first.id, first.content, visible]])

  dispatch(oldImage, 'binderror')
  assert.ok(retry(cards()[1]), '旧图加载失败时，移位后的原卡片应仍可重试')
  renewal.resolve(renewed)
  await turn()
  assert.equal(image(cards()[0]).attr.src, signed('published'))
  if (renewed === visible) {
    assert.ok(retry(cards()[1]), '解析返回同一个刚失败的签名地址时保留重试入口')
    await dispatch(retry(cards()[1]), 'catchtap')
  } else {
    assert.equal(image(cards()[1])?.attr.src, fresh, '旧图迟到的原生错误不能丢弃正在解析的新地址')
    const failed = image(cards()[1])
    dispatch(oldImage, 'binderror')
    assert.equal(image(cards()[1]).attr.src, fresh, '重复送达的旧节点错误不能清除新封面')
    dispatch(failed, 'binderror')
    await dispatch(retry(cards()[1]), 'catchtap')
  }
  assert.deepEqual(snapshot(), [[published.id, published.content, signed('published')],
    [first.id, first.content, signed('first-manual-retry')]])
  assert.equal(resolutions, 3, '重试应绕过已经报错的缓存地址')
  assert.deepEqual(invalidatedCovers, [firstID])
  assert.equal(calls.moments, 2, '单张封面的重试不重新读取列表')
}

async function verifyCoverWhenReturnListFails(destination, useOriginal) {
  const pendingCover = deferred()
  const returnList = deferred()
  const reads = []
  const previewID = 'cloud://return-preview'
  const originalID = 'cloud://return-original'
  const record = moment('return-cover', {
    content: '弱网前的回忆',
    coverUrl: '/return-preview.jpg',
    coverFileID: previewID,
    ...(useOriginal ? { coverOriginalSource: originalID } : {}),
  })
  const { page, calls, navigations } = fixture({
    moments: attempt => attempt === 1 ? Promise.resolve([record]) : returnList.promise,
    resolveCover: id => {
      reads.push(id)
      if (reads.length === 1) return pendingCover.promise
      return Promise.resolve('/manual-recovery.jpg')
    },
    navigate: options => options.success(),
  })
  const first = name => byClass(render(page.data), name)[0]
  const image = () => first('recent-card__image')
  const retry = () => first('recent-card__cover-retry')
  const source = useOriginal ? originalID : previewID

  await page.onLoad({})
  await page.onShow()
  const broken = image()
  assert.equal(broken.attr.src, '/return-preview.jpg')
  const fallback = dispatch(page, broken, 'binderror')
  const coverRequest = useOriginal ? fallback : dispatch(page, retry(), 'catchtap')
  assert.deepEqual(reads, [source])
  assertLoadingCover(first('recent-card'))

  const opensDetail = destination === 'recent-card'
  dispatch(page, first(destination), 'bindtap')
  assert.deepEqual(navigations, [opensDetail ? '/pages/moment-detail/moment-detail?id=return-cover' : '/pages/moments/moments'])
  page.onHide()
  if (!opensDetail) {
    pendingCover.resolve(useOriginal ? '/recovered-original.jpg' : '')
    await coverRequest
  }
  const returning = page.onShow()
  await turn()
  assert.equal(calls.moments, 2)
  returnList.reject(new Error('合成列表弱网失败'))
  await returning
  if (opensDetail) {
    pendingCover.resolve(useOriginal ? '/recovered-original.jpg' : '')
    await coverRequest
  }

  assert.equal(text(first('recent-card__caption')), record.content)
  assert.match(text(first('recent__error')), /暂时没刷新成功，轻触重试.*合成列表弱网失败/)
  if (useOriginal) {
    assert.equal(image()?.attr.src, '/recovered-original.jpg', '回退到原图的成功回执应更新仍在显示的卡片')
    assert.deepEqual(reads, [source])
  } else {
    assert.equal(text(retry()), '封面加载失败 · 点击重试', '续签失败后应退出占位并恢复单图重试入口')
    await dispatch(page, retry(), 'catchtap')
    assert.equal(image()?.attr.src, '/manual-recovery.jpg')
    assert.deepEqual(reads, [source, source])
  }
  dispatch(page, broken, 'binderror')
  dispatch(page, image(), 'bindload')
  assert.doesNotMatch(text(first('recent-card')), /正在加载封面|封面加载失败/)
  assert.equal(calls.moments, 2, '封面恢复不重复读取最近回忆')
  assert.equal(navigations.length, 1, '封面重试不触发卡片导航')
}

async function verifyNativeCoverEventAfterLifecycle(scenario) {
  const pendingOriginal = deferred()
  const reads = []
  const preview = 'cloud://lifecycle-preview'
  const original = 'cloud://lifecycle-original'
  const nextPreview = 'cloud://lifecycle-next-preview'
  const urls = {
    [preview]: '/lifecycle-preview.jpg',
    [original]: '/lifecycle-original.jpg',
    [nextPreview]: '/lifecycle-next-preview.jpg',
  }
  const record = (fileID, content) => moment('lifecycle-cover', {
    content, coverUrl: fileID, coverFileID: fileID, coverOriginalSource: original,
  })
  const { page, calls, navigations, patches, invalidatedCovers } = fixture({
    moments: async attempt => scenario === 'replacement' && attempt === 2
      ? [moment('new-neighbor'), record(nextPreview, '换批后的回忆')]
      : [record(preview, '原来的回忆')],
    async getTempFileURL({ fileList }) {
      reads.push(...fileList)
      if (scenario === 'background' && fileList.includes(original)) await pendingOriginal.promise
      return { fileList: fileList.map(fileID => ({ fileID, status: 0, tempFileURL: urls[fileID] })) }
    },
    navigate: options => options.success(),
  })
  const card = () => byClass(render(page.data), 'recent-card').find(node => node.attr['data-id'] === 'lifecycle-cover')
  const image = () => byClass(card(), 'recent-card__image')[0]
  await page.onLoad({})
  await page.onShow()
  await turn()
  const oldImage = image()
  assert.equal(oldImage.attr.src, urls[preview])
  assertLoadingCover(card())
  if (scenario !== 'unloaded-load') dispatch(page, oldImage, 'bindload')

  if (scenario === 'replacement') {
    const more = byClass(render(page.data), 'recent__more')[0]
    dispatch(page, more, 'bindtap')
    assert.deepEqual(navigations, ['/pages/moments/moments'])
  } else if (scenario === 'unloaded-error') {
    dispatch(page, card(), 'bindtap')
    assert.deepEqual(navigations, ['/pages/moment-detail/moment-detail?id=lifecycle-cover'])
  }
  page.onHide()

  if (scenario.startsWith('unloaded-')) {
    page.onUnload()
    const beforeEvent = patches.length
    await dispatch(page, oldImage, scenario === 'unloaded-load' ? 'bindload' : 'binderror')
    assert.deepEqual({
      viewWrites: patches.length - beforeEvent,
      invalidatedCovers,
      signingReads: reads.slice(1),
      recentReads: calls.moments,
    }, { viewWrites: 0, invalidatedCovers: [], signingReads: [], recentReads: 1 },
    '已卸载首页的图片事件不应写视图、清除共享签名或触发续签')
    return
  }

  if (scenario === 'background') {
    const fallback = dispatch(page, oldImage, 'binderror')
    await page.onShow()
    pendingOriginal.resolve()
    await fallback
    await turn()
    assert.equal(image()?.attr.src, urls[original], '同一封面的列表刷新应接续原图，不能重新挂载已失败的预览')
    dispatch(page, image(), 'bindload')
    assert.doesNotMatch(text(card()), /正在加载封面|封面加载失败/)
    assert.deepEqual(invalidatedCovers, [preview])
    assert.deepEqual(reads, [preview, original])
    assert.deepEqual(navigations, [])
  } else {
    await page.onShow()
    await turn()
    const currentImage = image()
    assert.equal(currentImage.attr.src, urls[nextPreview])
    const beforeEvents = patches.length
    await dispatch(page, oldImage, 'binderror')
    dispatch(page, oldImage, 'bindload')
    assert.equal(patches.length, beforeEvents)
    assert.equal(image()?.attr.src, urls[nextPreview])
    assert.match(text(card()), /换批后的回忆/)
    dispatch(page, currentImage, 'bindload')
    assert.doesNotMatch(text(card()), /正在加载封面/)
    assert.deepEqual(invalidatedCovers, [])
    assert.deepEqual(reads, [preview, nextPreview])
  }
  assert.equal(calls.moments, 2)
  page.onUnload()
}

async function verifyCoverRetryAcrossReturn() {
  const broken = '/round183-broken.jpg'
  const fileID = 'cloud://round183-cover'
  const recovered = '/round183-recovered.jpg'
  const renewal = deferred()
  const reads = []
  const { page, calls, navigations, patches, invalidatedCovers } = fixture({
    moments: async attempt => {
      if (attempt > 1) throw new Error('合成返页列表失败')
      return [moment('round183', { images: [fileID] })]
    },
    resolveCover: source => {
      reads.push(source)
      return reads.length === 1 ? Promise.resolve(broken) : renewal.promise
    },
  })
  const find = name => byClass(render(page.data), name)[0]
  const image = () => find('recent-card__image')
  const retry = () => find('recent-card__cover-retry')
  await page.onLoad({})
  await page.onShow()
  await turn()
  const oldImage = image()
  assert.equal(oldImage?.attr.src, broken)
  dispatch(page, oldImage, 'bindload')
  page.onHide()
  await dispatch(page, oldImage, 'binderror')
  assert.deepEqual(invalidatedCovers, [fileID])
  const hiddenRetry = retry()
  assert.ok(hiddenRetry, '隐藏后收到当前封面错误，保留原位重试')
  const beforeHiddenTap = patches.length
  dispatch(page, hiddenRetry, 'catchtap')
  assert.deepEqual({ writes: patches.length - beforeHiddenTap, reads: reads.slice(1) }, { writes: 0, reads: [] },
    '隐藏页迟到的重试点击不应更改界面或续签')

  await page.onShow()
  assert.equal(calls.moments, 2)
  assert.match(text(find('recent__error')), /暂时没刷新成功，轻触重试/)
  const currentRetry = retry()
  assert.ok(currentRetry, '列表读取失败后仍可原位重试')
  const beforeOldTap = patches.length
  dispatch(page, hiddenRetry, 'catchtap')
  assert.deepEqual({ writes: patches.length - beforeOldTap, reads: reads.slice(1) }, { writes: 0, reads: [] },
    '返页后丢弃隐藏期间旧重试节点的点击')
  const pending = dispatch(page, currentRetry, 'catchtap')
  dispatch(page, currentRetry, 'catchtap')
  dispatch(page, oldImage, 'bindload')
  await dispatch(page, oldImage, 'binderror')
  assertLoadingCover(find('recent-card'))
  assert.deepEqual(reads, [fileID, fileID])
  renewal.resolve(recovered)
  await pending
  assert.equal(image()?.attr.src, recovered)
  dispatch(page, image(), 'bindload')
  assert.doesNotMatch(text(find('recent-card')), /正在加载封面|封面加载失败/)
  assert.deepEqual(invalidatedCovers, [fileID])
  assert.equal(calls.moments, 2)
  assert.deepEqual(navigations, [])
  console.log('  隐藏与返页旧点击各 0 次续签，当前重试连点共 1 次续签、0 次导航、0 次额外列表读取')
  page.onUnload()
}

async function verifyCachedInviteRecovery() {
  const joined = { ...ready, couple: { ...couple, memberB: { nickname: '乙' } } }
  const inviteAttempts = []
  const clock = beijingClock('2028-02-29T23:59:59')
  const { page, calls, redirects } = fixture({
    clock,
    initial: { ...cached, couple: { ...couple, memberB: null } },
    bootstrap: async () => joined,
    resolvePendingInvite: async (retry, sync) => {
      inviteAttempts.push(retry)
      if (!retry) return 'pending'
      await sync(true)
      return 'resolved'
    },
    moments: async () => [moment('恢复后的记录')],
    nextAnn: async () => anniversary('恢复后的纪念日'),
  })
  await page.onShow()
  const status = byClass(render(page.data), 'home-status')[0]
  assert.match(text(status), /轻触重新连线/)
  assert.equal(page.data.bound, false)
  assert.deepEqual([calls.moments, calls.ann], [0, 0])
  clock.advanceTo('2028-03-01T00:00:00')
  assert.deepEqual([calls.moments, calls.ann], [0, 0], '跨午夜也应等待邀请确认')

  await Promise.all([page[status.attr.bindtap](), page[status.attr.bindtap]()])
  const tree = render(page.data)
  console.log(`  缓存关系下邀请成功后，记录与纪念日请求=${calls.moments}/${calls.ann}`)
  assert.deepEqual(inviteAttempts, [false, true])
  assert.equal(calls.bootstrap, 1)
  assert.equal(page.data.bound, true)
  assert.equal(page.data.sessionError, false)
  assert.deepEqual(redirects, [])
  assert.deepEqual([calls.moments, calls.ann], [1, 1])
  assert.equal(text(byClass(tree, 'recent-card__caption')[0]), '恢复后的记录')
  assert.equal(text(byClass(tree, 'ann__title')[0]), '恢复后的纪念日')
}

async function verifyJoinedSpaceRefresh() {
  const view = vm.createContext({ window: {}, console })
  const bindTemplate = 'pages/bind/bind.wxml'
  const momentsTemplate = 'pages/moments/moments.wxml'
  const embeddedMapTemplate = 'subpages/map/components/embedded-map/embedded-map.wxml'
  vm.runInContext(execFileSync(compiler(), ['-d', '-cc', '0', bindTemplate, momentsTemplate, embeddedMapTemplate], { cwd: mini, encoding: 'utf8' }), view)
  const renderBind = view.$gwx(bindTemplate)
  const renderMoments = view.$gwx(momentsTemplate)
  const renderEmbeddedMap = view.$gwx(embeddedMapTemplate)
  const tap = (page, node) => {
    assert.ok(node?.attr?.bindtap, '必须使用渲染出来的 WXML 入口')
    const dataset = Object.fromEntries(Object.entries(node.attr).filter(([key]) => key.startsWith('data-'))
      .map(([key, value]) => [key.slice(5).replace(/-([a-z])/g, (_, letter) => letter.toUpperCase()), value]))
    return page[node.attr.bindtap]({ currentTarget: { dataset } })
  }

  const token = 'fixture-invite-235'
  const joined = { ...ready, couple: { ...couple, id: 'joined-235', startDate: '2026-02-01', memberA: { openid: 'fixture-owner' } } }
  const owner = { ...joined, openid: 'fixture-owner', role: 'A', couple: { ...joined.couple, memberB: null } }
  const inviter = fixture({
    initial: null, bootstrap: async () => owner,
    partnerInvite: { token, expiresAt: Date.parse('2026-02-27T12:00:00+08:00') },
  })
  const bind = inviter.loadBindPage(async value => {
    assert.equal(value, token)
    return { status: 'valid' }
  })
  bind.onLoad()
  await bind.onShow()
  const prepareButton = nodes(renderBind(bind.data)).find(node => node.attr?.bindtap === 'onPrepareInvite')
  assert.equal(text(prepareButton), '校验邀请链接')
  await tap(bind, prepareButton)
  const shareButton = nodes(renderBind(bind.data)).find(node => node.attr?.openType === 'share')
  assert.equal(text(shareButton), '分享给 TA')
  assert.ok(Object.values(shareButton.attr).includes('share'), JSON.stringify(shareButton.attr))
  const event = { from: 'button', target: { dataset: { shareRevision: shareButton.attr['data-share-revision'] } } }
  const invite = new URL(bind.onShareAppMessage(event).path, 'https://fixture.invalid')
  assert.equal(invite.pathname, '/pages/home/home')
  bind.onHide()

  const verification = deferred()
  const homeSpaces = []
  let failHome = false
  const run = fixture({
    initial: { status: 'needsInviteCode', openid: joined.openid, role: 'B', coupleId: null, couple: null },
    realApp: true,
    bootstrap: async (attempt, payload) => {
      if (attempt === 1) assert.equal(payload.inviteToken, token)
      if (attempt === 3) return verification.promise
      return joined
    },
    moments: async (_, space) => {
      homeSpaces.push(space)
      if (failHome) throw new Error('首页上次更新失败')
      return [moment('新空间的最近记录')]
    },
    nextAnn: async () => {
      if (failHome) throw new Error('纪念日上次更新失败')
      return anniversary('新空间的纪念日')
    },
  })
  const { page, calls } = run
  await Promise.all([page.onLoad(Object.fromEntries(invite.searchParams)), page.onShow()])
  const firstHome = render(page.data)
  assert.match(text(firstHome), /2026\.02\.01/)
  assert.match(text(byClass(firstHome, 'recent')[0]), /新空间的最近记录/)
  assert.match(text(byClass(firstHome, 'ann')[0]), /新空间的纪念日/)
  assert.equal(byClass(firstHome, 'bind-card').length, 0)
  assert.deepEqual(homeSpaces, [joined.couple.id])

  const firstFeed = deferred()
  const mapSpaces = []
  let failMap = false
  const mapHolder = {}
  const timeline = run.loadMomentsTimeline({
    listMomentsPage: () => firstFeed.promise,
    getOnThisDayMoments: async () => [],
    listMapPlaces: async () => {
      mapSpaces.push(run.space())
      if (failMap) throw new Error('足迹上次更新失败')
      return { places: [{ id: '31.2000,121.4000', name: '新空间的第一站', latitude: 31.2, longitude: 121.4, momentCount: 1 }], cities: [] }
    },
    getSelectedMapPlaceStory: async place => place,
    mapPlaceCoverUrl: () => '',
    resolveMapPlaceCover: async () => '',
  }, mapHolder)
  tap(page, byClass(firstHome, 'recent__more')[0])
  assert.deepEqual(run.navigations, ['/pages/moments/moments'])
  page.onHide()
  const showingTimeline = timeline.onShow()
  await turn()
  const mapTab = nodes(renderMoments(timeline.data)).find(node => node.attr?.['data-mode'] === 'map')
  tap(timeline, mapTab)
  await turn()
  assert.match(text(renderEmbeddedMap({ ...mapHolder.embeddedMap.properties, ...mapHolder.embeddedMap.data })), /新空间的第一站/)
  firstFeed.resolve({ total: 0, items: [], hasMore: false })
  await showingTimeline
  const openingMapReads = mapSpaces.length

  failMap = true
  await timeline.onPullDownRefresh()
  const failedMap = renderEmbeddedMap({ ...mapHolder.embeddedMap.properties, ...mapHolder.embeddedMap.data })
  const mapRetry = byClass(failedMap, 'err-banner')[0]
  assert.match(text(mapRetry), /足迹上次更新失败/)
  assert.match(text(failedMap), /新空间的第一站/)
  failMap = false
  const beforeMapRetry = mapSpaces.length
  tap(mapHolder.embeddedMap, mapRetry)
  await turn()
  const recoveredMap = renderEmbeddedMap({ ...mapHolder.embeddedMap.properties, ...mapHolder.embeddedMap.data })
  assert.equal(mapSpaces.length - beforeMapRetry, 1)
  assert.doesNotMatch(text(recoveredMap), /足迹上次更新失败/)
  assert.match(text(recoveredMap), /新空间的第一站/)
  assert.ok(mapSpaces.every(space => space === joined.couple.id))
  timeline.onHide()

  failHome = true
  await page.onShow()
  const failedHome = render(page.data)
  assert.match(text(failedHome), /首页上次更新失败/)
  assert.equal(byClass(failedHome, 'ann__retry').length, 1)
  page.onHide()
  failHome = false
  const beforeReturn = [calls.moments, calls.ann]
  const foreground = page.onShow()
  await turn()
  assert.equal(calls.bootstrap, 3)
  const returning = render(page.data)
  assert.match(anniversaryText(page), /更新失败，显示上次结果/)
  const retries = [tap(page, byClass(returning, 'recent__retry')[0]), tap(page, byClass(returning, 'ann__retry')[0])]
  await turn()
  verification.resolve(joined)
  await Promise.all([foreground, ...retries])
  const recoveredHome = render(page.data)
  const reads = [calls.moments - beforeReturn[0], calls.ann - beforeReturn[1]]
  console.log(`  首次打开足迹（时间线仍在刷新）请求 ${openingMapReads} 次；前台校验期间点重试，首页最近记录/纪念日请求 ${reads.join('/')}`)
  assert.match(text(byClass(recoveredHome, 'recent')[0]), /新空间的最近记录/)
  assert.match(text(byClass(recoveredHome, 'ann')[0]), /新空间的纪念日/)
  assert.equal(byClass(recoveredHome, 'recent__error').length + byClass(recoveredHome, 'ann__retry').length, 0)
  assert.ok(homeSpaces.every(space => space === joined.couple.id))
  assert.deepEqual(reads, [1, 1], '同一次进入前台，首页重试应该复用正在进行的刷新')
  page.onHide()
}

async function verifyNavigationSerialization() {
  const pending = []
  const recordNavigation = request => pending.push(request)
  const unbound = { ...ready, couple: { ...couple, memberB: null } }
  const { page, navigations, toasts } = fixture({
    bootstrap: async () => unbound,
    moments: async () => [moment('fixture?&')],
    navigate: recordNavigation,
    switchTab: recordNavigation,
  })
  await page.onShow()
  const tap = name => dispatch(page, name === 'memory-prompt' ? loadingComposeEntry(page) : byClass(render(page.data), name)[0], 'bindtap')
  const fail = request => {
    const error = { errMsg: 'fixture navigation failed' }
    request.fail(error)
    request.complete?.(error)
  }
  for (const [name, url, message] of [
    ['recent-card', '/pages/moment-detail/moment-detail?id=fixture%3F%26', '未能打开回忆，请重试'],
    ['memory-prompt', '/pages/compose/compose', '未能打开写回忆，请重试'],
    ['bind-card', '/pages/bind/bind', '未能打开邀请页，请重试'],
    ['ann-entry', '/subpages/anniversaries/anniversaries', '未能打开纪念日，请重试'],
    ['recent__more', '/pages/moments/moments', '未能打开全部回忆，请重试'],
  ]) {
    const before = navigations.length
    const beforeToasts = toasts.length
    tap(name)
    tap(name)
    tap('memory-prompt')
    assert.deepEqual(navigations.slice(before), [url], '在途导航应合并连续点击')
    fail(pending.at(-1))
    assert.deepEqual(toasts.slice(beforeToasts), [message])
    tap(name)
    assert.deepEqual(navigations.slice(before), [url, url], '失败后可点击同一入口重试')
    fail(pending.at(-1))
    assert.deepEqual(toasts.slice(beforeToasts), [message, message])
  }
  tap('memory-prompt')
  const successful = pending.at(-1)
  successful.success()
  successful.complete()
  const beforeReturn = navigations.length
  tap('memory-prompt')
  assert.equal(navigations.length, beforeReturn, '导航已成功，等待实际返回才重新启用入口')
  page.onHide()
  await page.onShow()
  tap('memory-prompt')
  assert.equal(navigations.length, beforeReturn + 1)
  page.onUnload()
}

async function verifyOpenPageRetry(name, url, message, mode) {
  const pending = []
  const { page, navigations, toasts } = fixture({
    bootstrap: async () => ({ ...ready, couple: { ...couple, memberB: null } }),
    moments: async () => [moment('fixture?&')],
    navigate(request) {
      pending.push(request)
      if (pending.length !== 1) return
      if (mode !== 'throw') request.fail({ errMsg: 'navigateTo:fail' })
      if (mode !== 'fail') throw new Error('synthetic native navigation error')
    },
  })
  await page.onShow()
  const tap = () => dispatch(page, name === 'memory-prompt' ? loadingComposeEntry(page) : byClass(render(page.data), name)[0], 'bindtap')
  const disabled = () => Boolean(byClass(render(page.data), 'recent__more')[0].attr.disabled)
  let escaped
  try { tap() } catch (error) { escaped = error.message }
  const afterFailure = { escaped, disabled: disabled(), toasts: [...toasts] }
  tap()
  assert.deepEqual({ afterFailure, navigations }, {
    afterFailure: { escaped: undefined, disabled: false, toasts: [message] },
    navigations: [url, url],
  })

  const [old, current] = pending
  old.fail({ errMsg: 'navigateTo:fail' })
  old.complete?.()
  tap()
  assert.equal(disabled(), true)
  assert.deepEqual(toasts, [message])
  assert.deepEqual(navigations, [url, url])
  current.success()
  current.complete?.()
  tap()
  assert.equal(disabled(), true)
  assert.deepEqual(navigations, [url, url])
  page.onHide()
  await page.onShow()
  assert.equal(disabled(), false)
  tap()
  assert.deepEqual(navigations, [url, url, url])
  page.onHide()
  pending[2].fail({ errMsg: 'navigateTo:fail' })
  pending[2].complete?.()
  assert.deepEqual(toasts, [message])
  await page.onShow()
  tap()
  const latest = pending.at(-1)
  page.onUnload()
  latest.fail({ errMsg: 'navigateTo:fail' })
  latest.complete?.()
  assert.deepEqual(toasts, [message])
}

const recentNavigationUrl = '/pages/moment-detail/moment-detail?id=fixture-recent'
const allMomentsUrl = '/pages/moments/moments'
const recentNavigationFailure = '未能打开回忆，请重试'
const allMomentsFailure = '未能打开全部回忆，请重试'
const homeNavigationError = { errMsg: 'synthetic navigation failure' }

async function homeNavigationFixture() {
  const sessionA = { ...ready, couple: { ...couple, memberB: null } }
  let server = sessionA
  const pending = []
  const run = fixture({
    bootstrap: async () => server,
    moments: async () => [moment('fixture-recent')],
    navigate: request => pending.push(request),
    switchTab: request => pending.push(request),
  })
  await run.page.onShow()
  const node = name => name === 'memory-prompt' ? loadingComposeEntry(run.page) : byClass(render(run.page.data), name)[0]
  const tap = name => {
    const entry = node(name)
    assert.ok(entry, `编译首页应显示 ${name}`)
    if (!entry.attr.disabled) dispatch(run.page, entry, 'bindtap')
  }
  const roundTrip = async (sameIdentity = false) => {
    server = sameIdentity ? { ...sessionA } : { ...sessionA, openid: 'fixture-other-user' }
    await run.syncExternalSession()
    server = sessionA
    await run.syncExternalSession()
  }
  return { ...run, pending, tap, roundTrip, disabled: () => Boolean(node('recent__more')?.attr.disabled) }
}

async function verifyNavigationSessionReplacement(entry, next = 'recent-card', refresh = false, oldSucceeded = false) {
  const { page, pending, tap, roundTrip, navigations, toasts, patches, disabled } = await homeNavigationFixture()
  tap(entry)
  const [old] = pending
  assert.equal(disabled(), true)
  if (oldSucceeded) old.success()
  await roundTrip()
  if (refresh) await page.onPullDownRefresh()
  const disabledBeforeTap = disabled()
  if (!refresh && next === 'recent-card') {
    // The old card is visible until Home reconciles, but its previous owner may not open it.
    tap(next)
    assert.equal(navigations.length, 1)
    await page.onShow()
  }
  tap(next)
  const [, current] = pending
  const afterTap = navigations.length
  const patchStart = patches.length
  old.fail(homeNavigationError)
  old.complete?.(homeNavigationError)
  old.success()
  const oldWrites = patches.slice(patchStart).filter(patch => Object.hasOwn(patch, 'navigating')).length
  const oldToasts = [...toasts]
  const lockedAfterOld = disabled()
  tap('recent-card')
  const afterDuplicate = navigations.length
  current?.fail(homeNavigationError)
  const currentToasts = toasts.slice(oldToasts.length)
  const nextUrl = next === 'recent__more' ? allMomentsUrl : recentNavigationUrl
  const nextFailure = next === 'recent__more' ? allMomentsFailure : recentNavigationFailure
  console.log(`  ${entry} → ${next}：重按后调用=${afterTap}，旧回调写锁=${oldWrites}，旧提示=${oldToasts.length}，新锁保留=${lockedAfterOld}，再点后调用=${afterDuplicate}，新失败提示=${currentToasts.length}`)
  assert.deepEqual({ afterTap, secondUrl: navigations[1], oldWrites, oldToasts, lockedAfterOld, afterDuplicate, currentToasts,
    disabledAfterFailure: disabled(), ...(refresh ? { disabledBeforeTap } : {}) }, {
    afterTap: 2, secondUrl: nextUrl, oldWrites: 0, oldToasts: [], lockedAfterOld: true, afterDuplicate: 2,
    currentToasts: [nextFailure], disabledAfterFailure: false, ...(refresh ? { disabledBeforeTap: false } : {}),
  })
  page.onUnload()
}

async function verifyNavigationLateFailure(entry) {
  const { page, pending, tap, roundTrip, toasts, navigations, disabled } = await homeNavigationFixture()
  tap(entry)
  await roundTrip()
  pending[0].fail(homeNavigationError)
  pending[0].complete?.(homeNavigationError)
  const unlocked = !disabled()
  if (entry === 'recent-card') {
    tap(entry)
    assert.equal(navigations.length, 1)
    await page.onShow()
  }
  tap(entry)
  console.log(`  ${entry}：旧失败先到，提示=${toasts.length}，已解锁=${unlocked}，重按后调用=${navigations.length}`)
  assert.deepEqual({ toasts, unlocked, calls: navigations.length }, { toasts: [], unlocked: true, calls: 2 })
  page.onUnload()
}

async function verifyNavigationSameSession() {
  const { page, pending, tap, roundTrip, toasts, navigations, disabled } = await homeNavigationFixture()
  tap('recent-card')
  await roundTrip(true)
  await page.onPullDownRefresh()
  tap('recent-card')
  assert.deepEqual(navigations, [recentNavigationUrl])
  assert.equal(disabled(), true)
  pending[0].fail(homeNavigationError)
  assert.deepEqual(toasts, [recentNavigationFailure])
  assert.equal(disabled(), false)
  page.onUnload()
}

async function verifyNavigationInactive(entry, unload) {
  const { page, pending, tap, navigations, patches, toasts, disabled } = await homeNavigationFixture()
  tap(entry)
  const [old] = pending
  if (unload) page.onUnload()
  else page.onHide()
  const patchStart = patches.length
  tap('recent-card')
  old.fail(homeNavigationError)
  old.complete?.(homeNavigationError)
  const inactive = { calls: navigations.length, writes: patches.slice(patchStart).length, toasts: [...toasts] }
  let afterReturn
  if (!unload) {
    await page.onShow()
    const enabled = !disabled()
    tap(entry)
    old.fail(homeNavigationError)
    old.complete?.(homeNavigationError)
    afterReturn = { enabled, calls: navigations.length, locked: disabled(), toasts: [...toasts] }
    page.onUnload()
  }
  console.log(`  ${entry} ${unload ? '卸载' : '隐藏'}后：调用=${inactive.calls}，页面写入=${inactive.writes}，提示=${inactive.toasts.length}${afterReturn ? `，返回后调用=${afterReturn.calls}，新锁保留=${afterReturn.locked}` : ''}`)
  assert.deepEqual(inactive, { calls: 1, writes: 0, toasts: [] })
  if (!unload) assert.deepEqual(afterReturn, { enabled: true, calls: 2, locked: true, toasts: [] })
}

async function verifyNavigationSwitchUnloadHandoff(stale) {
  const run = await homeNavigationFixture()
  run.tap('recent__more')
  const queries = []
  const timeline = run.loadMomentsTimeline({
    listMomentsPage: async ({ locationKey }) => {
      queries.push(locationKey)
      return { items: [], total: 0, hasMore: false }
    },
    getOnThisDayMoments: async () => [],
  })
  timeline.setData({ locationKey: 'old-station', contextLabel: '旧站' })
  const showing = timeline.onShow()
  await turn()
  assert.deepEqual(queries, [])
  if (stale) await run.roundTrip()
  run.page.onUnload()
  await turn()
  const afterUnload = queries.length
  if (stale) run.pending[0].fail(homeNavigationError)
  else run.pending[0].success()
  await showing
  console.log(`  全部回忆源页卸载（会话${stale ? '已失效' : '仍有效'}）：原生切页=${run.navigations.length}，回调前目标页查询=${afterUnload}，总查询=${queries.length}`)
  assert.deepEqual({ afterUnload, queries, toasts: run.toasts }, {
    afterUnload: stale ? 1 : 0, queries: [stale ? 'old-station' : undefined], toasts: [],
  })
}

async function verifyHomeSearchJump() {
  const file = 'moments.wxml'
  const context = vm.createContext({ window: {}, console })
  vm.runInContext(execFileSync(compiler(), [file], {
    cwd: path.join(root, 'miniprogram/pages/moments'), encoding: 'utf8',
  }), context)
  const renderTarget = context.$gwx(file)
  const clock = beijingClock()
  const target = moment('round468-memory', { content: '合成回忆', momentDate: '2025-07-15' })
  const run = fixture({ moments: async () => [target], clock,
    navigate: options => options.success?.({ errMsg: 'navigateTo:ok' }) })
  const { page } = run
  await page.onShow()
  const reads = []
  const timeline = run.loadMomentsTimeline({
    listMomentsPage: async ({ keyword }) => {
      reads.push(keyword ?? '')
      return { items: [target], total: 1, hasMore: false }
    },
    getOnThisDayMoments: async () => [],
  })
  const view = () => renderTarget(timeline.data)
  const input = () => byClass(view(), 'search-bar__input')[0]
  try {
    const home = render(page.data)
    assert.equal(byClass(home, 'recent__find').length, 0)
    assert.equal(byClass(home, 'recent__recap').length, 0)
    dispatch(page, byClass(home, 'recent__more')[0], 'bindtap')
    page.onHide()
    await timeline.onShow()
    assert.equal(Boolean(input().attr.focus), false)
    assert.deepEqual(run.navigations, ['/pages/moments/moments'])
    assert.deepEqual(reads, [''])
    timeline[input().attr.bindconfirm]({ detail: { value: target.content } })
    await turn()
    assert.deepEqual(reads, ['', target.content])
    assert.equal(Boolean(input().attr.focus), false)
    dispatch(timeline, byClass(view(), 'scene')[0], 'bindtap')
    assert.equal(run.navigations.length, 2)
    assert.match(run.navigations[1], /\/pages\/moment-detail\/moment-detail\?id=round468-memory(?:&|$)/)
    timeline.onHide()
    await timeline.onShow()
    assert.deepEqual(reads, ['', target.content], '从原文返回复用搜索列表')
    assert.equal(byClass(view(), 'scene')[0].attr['data-id'], target.id)
  } finally {
    timeline.onUnload()
    page.onUnload()
  }
}

async function verifySpaceSearch(fromTab) {
  const renderTimeline = compileTimelineView()
  const space = { ...couple, memberA: { openid: 'partner' }, memberB: { openid: ready.openid } }
  const active = { ...cached, couple: space }
  const date = '2025-07-15'
  const place = '湖边公园'
  const target = moment('partner-at-park', { momentDate: date, locationName: place, authorRole: 'A' })
  const entries = [
    moment('other-year', { momentDate: '2024-07-15', locationName: place, authorRole: 'A' }),
    moment('other-place', { momentDate: date, locationName: '湿地公园', authorRole: 'A' }),
    moment('my-record', { momentDate: date, locationName: place }),
    target,
  ]
  const detailReads = []
  const detailChannel = new EventEmitter()
  const run = fixture({ throughCloud: true, realHomeView: true, initial: active, bootstrap: async () => active,
    moments: async () => [],
    navigate(request) {
      Object.entries(request.events ?? {}).forEach(([event, listener]) => detailChannel.on(event, listener))
      request.success?.({ eventChannel: detailChannel })
    },
    detailCloud(action, { momentId }) {
      if (action === 'getMoment') {
        detailReads.push(momentId)
        return target
      }
      if (action === 'getMomentLikes') return { likedByMe: false, likeCount: 0 }
      if (action === 'getMomentNeighbors') return { prevId: null, nextId: null, index: 1, total: 1 }
      if (action === 'listCommentsPage') return { items: [], nextCursor: null }
      assert.fail(`unexpected local action ${action}`)
    },
  })
  const profile = run.loadProfilePage()
  const { detail } = run.loadMomentDetail(detailChannel)
  const reads = []
  const timeline = run.loadMomentsTimeline({
    async listMomentsPage(filters) {
      const { keyword, momentDate, authorFilter } = filters
      reads.push([keyword, momentDate, authorFilter])
      const items = entries.filter(item => (!keyword || item.locationName.includes(keyword)) &&
        (!momentDate || item.momentDate === momentDate) && (!authorFilter || item.authorRole === 'A'))
      return { items, total: items.length, hasMore: false }
    },
    getOnThisDayMoments: async () => [],
    listMomentCollections: async () => ({ places: [] }),
  })
  const input = () => byClass(renderTimeline(timeline.data), 'search-bar__input')[0]
  const control = (binding, handler) => nodes(renderTimeline(timeline.data)).find(node => node.attr?.[binding] === handler)
  const taps = []
  try {
    await profile.onShow()
    assert.equal(profile.data.profileConfirmation, 'confirmed')
    assert.equal(run.calls.moments, 0, '打开「我们」不应读取近期回忆')
    profile.onHide()
    if (fromTab) {
      const { tabBar: { list } } = require('../miniprogram/app.json')
      assert.equal(list.find(tab => tab.text === '回忆')?.pagePath, 'pages/moments/moments')
      taps.push('切到回忆')
    } else {
      taps.push('切到首页', '全部回忆')
      await run.page.onShow()
      dispatch(run.page, byClass(render(run.page.data), 'recent__more')[0], 'bindtap')
      run.page.onHide()
    }
    await timeline.onShow()
    assert.deepEqual(run.navigations, fromTab ? [] : ['/pages/moments/moments'])
    assert.equal(Boolean(input().attr.focus), false)
    assert.equal(reads.length, 1)
    taps.push('提交地点', '展开筛选', '选日期', '选作者', '查看回忆', '打开原文')
    dispatch(timeline, input(), 'bindinput', { value: place })
    dispatch(timeline, input(), 'bindconfirm', { value: place })
    await turn()
    await dispatch(timeline, control('bindtap', 'onToggleTimelineFilters'), 'bindtap')
    assert.equal(timeline.data.timelineFiltersOpen, true)
    dispatch(timeline, control('bindchange', 'onPickTimelineDay'), 'bindchange', { value: date })
    await turn()
    const partner = nodes(renderTimeline(timeline.data)).find(node => node.attr?.bindtap === 'onPickTimelineAuthor' &&
      node.attr['data-author'] === 'partner')
    dispatch(timeline, partner, 'bindtap')
    await turn()
    assert.equal(timeline.data.filterDraft.dateDay, date)
    assert.equal(timeline.data.filterDraft.authorFilter, 'partner')
    assert.equal(reads.length, 2, '暂选日期、作者时不提前请求')
    await dispatch(timeline, control('bindtap', 'onApplyTimelineFilters'), 'bindtap')
    assert.equal(timeline.data.timelineFiltersOpen, false)
    const expectedReads = [['', '', ''], [place, '', ''], [place, date, 'partner']]
    assert.deepEqual(reads.map(read => read.map(value => value || '')), expectedReads)
    const cards = () => byClass(renderTimeline(timeline.data), 'scene')
    assert.deepEqual(cards().map(node => node.attr['data-id']), [target.id])
    dispatch(timeline, cards()[0], 'bindtap')
    assert.equal(run.navigations.length, fromTab ? 1 : 2)
    const detailUrl = run.navigations.at(-1)
    assert.match(detailUrl, /\/pages\/moment-detail\/moment-detail\?id=partner-at-park(?:&|$)/)
    timeline.onHide()
    await detail.onLoad(Object.fromEntries(new URL(detailUrl, 'https://fixture.test').searchParams))
    assert.equal(detail.data.item.content, target.content)
    detail.onHide()
    detail.onUnload()
    await timeline.onShow()
    assert.deepEqual(detailReads, [target.id])
    assert.equal(reads.length, expectedReads.length)
    assert.deepEqual(cards().map(node => node.attr['data-id']), [target.id])
    assert.equal(timeline.data.submittedKeyword, place)
    assert.equal(timeline.data.dateDay, date)
    assert.equal(timeline.data.authorFilter, 'partner')
    console.log(`  ${taps.join(' → ')}：${taps.length} 次操作，时间线读取 ${reads.length} 次，返页追加 0 次`)
  } finally {
    timeline.onUnload()
    profile.onUnload()
    run.page.onUnload()
  }
}

async function verifyMomentsSwitchReturn(oldFailed) {
  const switches = []
  const run = fixture({ switchTab: request => switches.push(request) })
  const { page, toasts } = run
  const button = () => byClass(render(page.data), 'recent__more')[0]
  const open = () => dispatch(page, button(), 'bindtap')
  const fail = request => request.fail({ errMsg: 'switchTab:fail' })
  const success = request => request.success({ errMsg: 'switchTab:ok' })
  await page.onShow()
  open()
  const [old] = switches
  page.onHide()
  await page.onShow()
  assert.equal(Boolean(button().attr.disabled), false)
  open()
  open()
  assert.equal(switches.length, 2, '首页返回后首击应切页，连点仍只发起一次新请求')
  const [, current] = switches
  if (oldFailed) fail(old)
  else success(old)
  assert.equal(Boolean(button().attr.disabled), true)
  assert.deepEqual(toasts, [])

  const queries = []
  const timeline = run.loadMomentsTimeline({
    listMomentsPage: async ({ locationKey }) => {
      queries.push(locationKey)
      return { items: [moment('全部回忆')], total: 1, hasMore: false }
    },
    getOnThisDayMoments: async () => [],
  })
  timeline.setData({ locationKey: 'old-station', contextLabel: '旧站' })
  page.onHide()
  const showing = timeline.onShow()
  await turn()
  assert.equal(timeline.data.locationKey, 'old-station')
  assert.deepEqual(queries, [])
  success(current)
  await showing
  assert.equal(timeline.data.locationKey, '')
  assert.equal(timeline.data.contextLabel, '')
  assert.deepEqual(queries, [undefined])
  assert.deepEqual(run.navigations, ['/pages/moments/moments', '/pages/moments/moments'])
}

async function verifyBootNavigationFailure() {
  const pending = []
  const { page, application, pageStack, redirects, calls } = fixture({
    initial: null,
    realApp: true,
    bootstrap: async () => ({ status: 'needsInviteCode', openid: 'fixture-user' }),
    relaunch: options => pending.push(options),
  })
  page.route = 'pages/home/home'
  pageStack.push(page)
  const booting = application.runBoot()
  const loading = page.onLoad({})
  const showing = page.onShow()
  await turn()
  const retryButton = () => byClass(render(page.data), 'home-status')[0]
  const loadingText = () => text(byClass(render(page.data), 'home-entry__loading')[0])
  assert.deepEqual(redirects, ['/pages/setup/setup'])
  assert.equal(loadingText(), '正在加载我们的空间…')
  assert.equal(retryButton(), undefined)
  const failure = { errMsg: 'reLaunch:fail fixture' }
  pending[0].fail(failure)
  pending[0].complete?.(failure)
  await Promise.all([booting, loading, showing])
  assert.equal(text(retryButton()), '连接失败 · 点击重试')
  assert.equal(calls.moments + calls.ann, 0)

  const retrying = dispatch(page, retryButton(), 'bindtap')
  await turn()
  assert.deepEqual(redirects, ['/pages/setup/setup', '/pages/setup/setup'])
  assert.equal(loadingText(), '正在加载我们的空间…')
  pending[1].success({ errMsg: 'reLaunch:ok' })
  pending[1].complete?.({ errMsg: 'reLaunch:ok' })
  await retrying
  assert.equal(retryButton(), undefined)
  assert.equal(loadingText(), '')
  assert.equal(calls.moments + calls.ann, 0)
  page.onUnload()
}

const newDraftKey = 'OURS_DRAFT_V2_fixture-space_B_new'
const accountDraftKey = (slot, openid = ready.openid) => `${slot}:account:${openid}`
const draftIndexKey = (spaceId = couple.id, role = ready.role, openid = ready.openid) =>
  `OURS_DRAFT_INDEX_V1_${spaceId}_${role}_${encodeURIComponent(openid)}`
const composeUrl = '/pages/compose/compose'
const resumeDraftUrl = draft => `${composeUrl}?draftRequest=${encodeURIComponent(draft.requestId)}`
const savedNewDraft = (fields = {}) => ({
  requestId: '1580000000000_fixture', content: '仅存在本机的合成草稿', tagSelected: 'daily', momentDate: '2026-02-18',
  location: '', locationFull: null, images: [], video: '', videoCover: '', livePhotos: [], voice: null, ...fields,
})

function expandHomeDrafts(page) {
  if (!page.data.draftsExpanded) {
    const toggle = byClass(render(page.data), 'home-drafts__toggle')[0]
    if (toggle) dispatch(page, toggle, 'bindtap')
  }
}

function homeComposeEntry(page) {
  const node = name => byClass(render(page.data), name)[0]
  const entry = () => primaryComposeEntry(render(page.data))
  return {
    action: () => entry()?.attr.actionText ?? text(node('memory-prompt__title')),
    label: () => entry()?.attr.ariaLabel,
    enabled: () => !entry()?.attr.disabled,
    tap(name = 'memory-prompt') {
      const control = name === 'memory-prompt' ? entry() : node(name)
      return dispatch(page, control, composeBinding(control))
    },
  }
}

async function verifyHomeDraftFirstShow() {
  for (const initial of [null, cached]) {
    const feed = deferred()
    const draft = savedNewDraft({ ownerOpenid: ready.openid })
    const pending = []
    const reads = []
    const { page, actions, storage, navigations } = fixture({
      initial, throughCloud: true, moments: () => feed.promise, navigate: options => pending.push(options),
      draftIO: { onRead: key => reads.push(key) },
    })
    storage.set(newDraftKey, draft)
    await page.onLoad({})
    const showing = page.onShow()
    await turn()
    const entry = homeComposeEntry(page)
    assert.equal(entry.action(), '继续未发布的草稿', '已有新稿的首次首页不必等最近回忆加载完成')
    assert.equal(entry.label(), `继续草稿，回忆日期 ${draft.momentDate}，${draft.content}`)
    assert.ok(entry.enabled())
    assert.equal(text(byClass(render(page.data), 'memory-prompt__preview')[0]), draft.content)
    entry.tap()
    assert.deepEqual(navigations, [resumeDraftUrl(draft)], '一次点击即进入原发布页，不需先点状态提示')
    entry.tap('memory-prompt')
    pending[0].success()
    pending[0].complete()
    entry.tap()
    assert.deepEqual(navigations, [resumeDraftUrl(draft)], '两个入口仍共用原有导航锁')
    assert.equal(entry.enabled(), false)
    feed.resolve([])
    await showing
    assert.deepEqual(actions, ['bootstrap', 'listMoments', 'getNextAnniversary'])
    assert.deepEqual(reads, [accountDraftKey(newDraftKey), newDraftKey, draftIndexKey(), draftIndexKey()])
    assert.deepEqual(storage.get(newDraftKey), draft)
    page.onUnload()
  }
}

async function verifyHomeDraftReturn() {
  let copy
  const files = new Set(['/new.jpg'])
  const { page, application, pageStack, storage, drafts, actions, navigations } = fixture({
    realApp: true, throughCloud: true, draftIO: { files, copy: options => { copy = options } },
    navigate(options) { options.success(); options.complete() },
  })
  page.route = 'pages/home/home'
  pageStack.push(page)
  application.onShow({})
  await page.onLoad({})
  const entry = homeComposeEntry(page)
  await page.onShow()
  assert.deepEqual(actions, ['bootstrap', 'listMoments', 'getNextAnniversary'])
  assert.equal(entry.action(), '记第一条回忆')
  entry.tap()
  assert.deepEqual(navigations, [composeUrl])
  page.onHide()
  const save = drafts.saveComposeDraft(savedNewDraft({ content: '', images: ['/new.jpg'] }))
  const beforeReturn = actions.length
  await page.onShow()
  assert.equal(entry.action(), '记第一条回忆', '未完成的媒体保存不提前标为可续写')
  assert.ok(entry.enabled(), '等本机保存时仍可立即点击原入口')
  assert.equal(storage.has(newDraftKey), false)
  files.add(copy.destPath)
  copy.success()
  const saved = await save
  await turn()
  assert.equal(entry.action(), '继续未发布的草稿', '复用云摘要的返页也跟进本机保存')
  entry.tap('memory-prompt')
  assert.deepEqual(navigations, [composeUrl, resumeDraftUrl(saved.draft)])
  page.onHide()
  await drafts.clearComposeDraft(saved.draft.requestId)
  await page.onShow()
  assert.equal(entry.action(), '记第一条回忆', '发布成功或放弃清除草稿后，返回不再提示续写')
  assert.equal(entry.label(), '记录一条回忆')
  assert.deepEqual(actions.slice(beforeReturn), [], '仅本机草稿变化不增加云端读取')
  page.onUnload()
}

async function verifyHomeDraftIgnoresOtherSlots() {
  const reads = []
  const { page, storage, navigations } = fixture({ draftIO: { onRead: key => reads.push(key) } })
  for (const key of ['OURS_DRAFT_V2_fixture-space_B_edit-id', 'OURS_DRAFT_V2_fixture-space_A_new',
    'OURS_DRAFT_V2_other-space_B_new', 'OURS_COMPOSE_DRAFT']) storage.set(key, savedNewDraft())
  await page.onShow()
  const entry = homeComposeEntry(page)
  assert.equal(entry.action(), '记第一条回忆')
  assert.equal(entry.label(), '记录一条回忆')
  assert.deepEqual(reads, [accountDraftKey(newDraftKey), newDraftKey, draftIndexKey(), draftIndexKey()], '只读取当前空间、角色和账号的新稿槽')
  entry.tap('memory-prompt')
  assert.deepEqual(navigations, [composeUrl])
  page.onUnload()
}

async function verifyHomeDraftUnavailable() {
  let failRead = false
  const { page, storage, navigations } = fixture({
    draftIO: { onRead() { if (failRead) throw new Error('fixture storage unavailable') } },
  })
  const entry = homeComposeEntry(page)
  const returnWith = async (draft, expected, readFails = false) => {
    page.onHide()
    failRead = readFails
    storage.set(newDraftKey, draft)
    await page.onShow()
    assert.equal(entry.action(), expected)
    assert.deepEqual(storage.get(newDraftKey), draft, '首页不修写或清除草稿')
  }
  await page.onShow()
  for (const draft of [{ content: 'no request id' }, savedNewDraft({ requestId: '../invalid' }),
    savedNewDraft({ content: 42 }), savedNewDraft({ momentDate: null }), savedNewDraft({ images: 'invalid' }),
    savedNewDraft({ content: '', images: ['/expired.jpg'] })]) await returnWith(draft, '记第一条回忆')
  await returnWith(savedNewDraft({ images: ['/expired.jpg'], momentDate: '2025-01-01' }), '继续未发布的草稿')
  await returnWith(savedNewDraft({ content: '', tagSelected: 'travel' }), '继续未发布的草稿')
  for (const tagSelected of ['food', 'date', 'walk', 'festival']) {
    await returnWith(savedNewDraft({ content: '', tagSelected, images: ['/expired.jpg'] }), '继续未发布的草稿')
  }
  await returnWith(savedNewDraft(), '记第一条回忆', true)
  entry.tap()
  assert.deepEqual(navigations, [composeUrl], '存储出错不阻断打开和发布页自己的恢复流程')
  page.onUnload()
}

async function verifyHomeDraftPublishStates() {
  const { page, drafts, storage, navigations } = fixture({ navigate(options) { options.success(); options.complete() } })
  const entry = homeComposeEntry(page)
  await page.onShow()
  for (const state of [{ pendingResult: true }, { publishCorrection: true }, { existingMomentId: 'published' }, { publishDeleted: true }]) {
    page.onHide()
    const saved = await drafts.saveComposeDraft(savedNewDraft())
    if (state.existingMomentId) await drafts.saveComposeDraft(savedNewDraft(state))
    else drafts.protectComposePublishRequest(saved, state)
    const locked = structuredClone(storage.get(newDraftKey))
    await page.onShow()
    assert.equal(entry.action(), state.pendingResult ? '有一页回忆正在路上' : '继续未发布的草稿')
    entry.tap()
    assert.deepEqual(structuredClone(storage.get(newDraftKey)), locked, '不解锁、不替换、不绕过发布页的确认流程')
  }
  assert.deepEqual(navigations, [`${composeUrl}?confirmRequest=${encodeURIComponent(savedNewDraft().requestId)}`,
    ...Array(3).fill(resumeDraftUrl(savedNewDraft()))])
  page.onUnload()
}

async function verifyHomeDraftSessionIsolation() {
  const coldReads = []
  const cold = fixture({
    bootstrap: async () => ({ ...ready, openid: 'other-account' }),
    draftIO: { onRead: key => coldReads.push(key) },
  })
  cold.storage.set(newDraftKey, savedNewDraft())
  await cold.page.onShow()
  assert.equal(homeComposeEntry(cold.page).action(), '记第一条回忆', '启动校准发现同一槽位已换账号，不显示缓存账号的新稿')
  assert.deepEqual(coldReads, [accountDraftKey(newDraftKey, 'other-account'), newDraftKey,
    draftIndexKey(couple.id, ready.role, 'other-account'), draftIndexKey(couple.id, ready.role, 'other-account')])
  cold.page.onUnload()

  let server = ready
  const reads = []
  const { page, storage, syncExternalSession } = fixture({
    bootstrap: async () => server, draftIO: { onRead: key => reads.push(key) },
  })
  const entry = homeComposeEntry(page)
  storage.set(newDraftKey, savedNewDraft())
  await page.onShow()
  assert.equal(entry.action(), '继续未发布的草稿')
  const showAs = async next => {
    page.onHide()
    server = next
    await syncExternalSession()
    await page.onShow()
  }
  await showAs({ ...ready, openid: 'other-account' })
  assert.equal(entry.action(), '记第一条回忆', '同空间同角色的不同身份不沿用已观察到的旧归属')
  assert.deepEqual(reads, [accountDraftKey(newDraftKey), newDraftKey, draftIndexKey(), draftIndexKey(),
    accountDraftKey(newDraftKey, 'other-account'), newDraftKey,
    draftIndexKey(couple.id, ready.role, 'other-account'), draftIndexKey(couple.id, ready.role, 'other-account')])
  await showAs({ ...ready, openid: 'other-account', role: 'A' })
  assert.equal(entry.action(), '记第一条回忆')
  storage.set('OURS_DRAFT_V2_other-space_A_new', savedNewDraft({ requestId: 'other-new' }))
  await showAs({ ...ready, openid: 'other-account', role: 'A', couple: { ...couple, id: 'other-space' } })
  assert.equal(entry.action(), '继续未发布的草稿', '切空间后读取自己的新稿')
  await showAs({ status: 'expired', openid: 'other-account' })
  assert.equal(entry.action(), '')
  await showAs(ready)
  assert.equal(entry.action(), '继续未发布的草稿')
  const roleSlot = 'OURS_DRAFT_V2_fixture-space_A_new'
  const spaceSlot = 'OURS_DRAFT_V2_other-space_A_new'
  assert.deepEqual(reads.slice(8), [accountDraftKey(roleSlot, 'other-account'), roleSlot,
    draftIndexKey(couple.id, 'A', 'other-account'), draftIndexKey(couple.id, 'A', 'other-account'),
    accountDraftKey(spaceSlot, 'other-account'), spaceSlot,
    draftIndexKey('other-space', 'A', 'other-account'), draftIndexKey('other-space', 'A', 'other-account'),
    accountDraftKey(newDraftKey), newDraftKey, draftIndexKey()])
  page.onUnload()
}

async function verifyHomeDraftLateSave(disposition) {
  let copy, server = ready
  const reads = []
  const files = new Set(['/new.jpg'])
  const { page, drafts, patches, syncExternalSession } = fixture({
    bootstrap: async () => server,
    draftIO: { files, copy: options => { copy = options }, onRead: key => reads.push(key) },
  })
  const entry = homeComposeEntry(page)
  await page.onShow()
  page.onHide()
  const saving = drafts.saveComposeDraft(savedNewDraft({ images: ['/new.jpg'] })).catch(error => error)
  await page.onShow()
  assert.equal(entry.action(), '记第一条回忆')
  assert.equal(renderedDraftAttachment(page), '')
  if (disposition === 'switch') {
    server = { ...ready, couple: { ...couple, id: 'other-space' } }
    await syncExternalSession()
  } else if (disposition === 'hide') page.onHide()
  else page.onUnload()
  const before = [reads.length, patches.length]
  files.add(copy.destPath)
  copy.success()
  await saving
  await turn()
  assert.equal(renderedDraftAttachment(page), '')
  assert.equal(patches.length, before[1], '过时保存完成后不回写页面')
  assert.deepEqual(reads.slice(before[0]), disposition === 'switch' ? [] : [accountDraftKey(newDraftKey), newDraftKey],
    '活跃会话的保存只复核自己的草稿槽，已离开的首页不再读')
  if (disposition === 'hide') {
    await page.onShow()
    assert.equal(entry.action(), '继续未发布的草稿')
    assert.equal(renderedDraftAttachment(page), '照片')
  } else if (disposition === 'switch') {
    assert.equal(entry.action(), '记第一条回忆')
    await page.onPullDownRefresh()
    assert.equal(entry.action(), '记第一条回忆')
    assert.deepEqual(reads.slice(-3), ['OURS_DRAFT_V2_other-space_B_new', draftIndexKey('other-space'), draftIndexKey('other-space')])
  }
  page.onUnload()
}

async function verifyHomeDraftColdOwner(owned) {
  const image = '/fixture-legacy-photo.jpg'
  const stored = savedNewDraft({ images: [image], ...(owned ? { ownerOpenid: ready.openid } : { openid: ready.openid, role: ready.role }) })
  const other = { ...ready, openid: 'other-account' }
  const { page, storage, navigations } = fixture({
    initial: null, bootstrap: async () => other, draftIO: { files: new Set([image]) },
  })
  storage.set(newDraftKey, stored)
  await page.onShow()
  const entry = homeComposeEntry(page)
  const action = entry.action()
  const attachment = renderedDraftAttachment(page)
  entry.tap()
  console.log(`  冷启动 ${owned ? '有归属' : '无归属'}：${action}，附件类型 ${attachment || '—'}，导航 ${navigations.length} 次`)
  assert.equal(action, owned ? '记第一条回忆' : '继续未发布的草稿')
  assert.equal(attachment, owned ? '' : '照片')
  assert.ok(!text(render(page.data)).includes(stored.content))
  assert.deepEqual(navigations, [owned ? composeUrl : resumeDraftUrl(stored)])
  assert.deepEqual(storage.get(newDraftKey), stored)
  page.onUnload()
}

async function verifyHomeDraftStableReturn() {
  const { page, application, pageStack, storage, patches, actions, navigations, loadComposePage } = fixture({
    realApp: true, throughCloud: true, navigate(options) { options.success(); options.complete() },
  })
  page.route = 'pages/home/home'
  pageStack.push(page)
  storage.set(newDraftKey, savedNewDraft({ ownerOpenid: ready.openid }))
  application.onShow({})
  await page.onLoad({})
  await page.onShow()
  const entry = homeComposeEntry(page)
  assert.equal(entry.action(), '继续未发布的草稿')
  entry.tap()
  page.onHide()
  const compose = loadComposePage()
  const opening = compose.onLoad({})
  compose.onShow()
  await opening
  assert.equal(compose.data.content, savedNewDraft().content)
  compose.onHide()
  compose.onUnload()
  await compose.draftSaveQueue
  const before = patches.length
  const cloudBefore = actions.length
  const returning = page.onShow()
  const initialLabel = entry.action()
  await returning
  await turn()
  const updates = patches.slice(before).filter(patch => Object.hasOwn(patch, 'canContinueDraft'))
    .map(patch => patch.canContinueDraft)
  console.log(`  返首页：续写状态更新 ${JSON.stringify(updates)}，新增云调用 ${actions.length - cloudBefore}`)
  assert.deepEqual(updates, [], 'the same local draft should not flash back to Record')
  assert.equal(initialLabel, '继续未发布的草稿')
  assert.equal(entry.action(), '继续未发布的草稿')
  assert.equal(actions.length - cloudBefore, 0)
  entry.tap('memory-prompt')
  assert.deepEqual(navigations, Array(2).fill(resumeDraftUrl(savedNewDraft())))
  page.onUnload()
}

async function verifyHomeDraftSameRoleHandover() {
  const other = { ...ready, openid: 'other-account' }
  let server = ready
  const { page, drafts, storage, syncExternalSession } = fixture({ bootstrap: async () => server })
  storage.set(newDraftKey, savedNewDraft())
  await page.onShow()
  const entry = homeComposeEntry(page)
  assert.equal(entry.action(), '继续未发布的草稿')
  page.onHide()
  server = other
  await syncExternalSession()
  await page.onShow()
  assert.equal(entry.action(), '记第一条回忆')
  page.onHide()
  await drafts.saveComposeDraft(savedNewDraft({ requestId: 'other-account-draft', content: '接手账号的新稿' }))
  await page.onShow()
  assert.equal(entry.action(), '继续未发布的草稿')
  assert.equal(storage.get(newDraftKey).ownerOpenid, undefined)
  assert.equal(storage.get(accountDraftKey(newDraftKey, other.openid)).ownerOpenid, other.openid)
  assert.equal(drafts.clearComposeDraft('other-account-draft'), true)
  const restarted = fixture({ initial: null, bootstrap: async () => other })
  for (const [key, value] of storage) restarted.storage.set(key, value)
  await restarted.page.onShow()
  const restartedEntry = homeComposeEntry(restarted.page)
  assert.equal(restartedEntry.action(), '记第一条回忆', '冷启动后不重新提示之前隐藏的共享草稿')
  restarted.page.onHide()
  await restarted.drafts.saveComposeDraft(savedNewDraft({ requestId: 'other-restarted-draft', content: '清除后新写的正文' }))
  await restarted.page.onShow()
  assert.equal(restartedEntry.action(), '继续未发布的草稿')
  assert.equal(restarted.drafts.readComposeDraft().content, '清除后新写的正文')
  assert.equal(restarted.storage.get(newDraftKey).content, savedNewDraft().content)
  restarted.page.onUnload()
  page.onHide()
  server = ready
  await syncExternalSession()
  await page.onShow()
  assert.equal(entry.action(), '继续未发布的草稿')
  assert.equal(drafts.readComposeDraft().content, savedNewDraft().content)
  page.onUnload()
}

async function verifyPartnerTextPreviewOnForeground() {
  const partnerText = '今天回家的路上看到一片晚霞，想起我们上次一起散步。'
  const photoCaption = '一起吃的晚饭'
  const { page, application, pageStack, actions, navigations } = fixture({
    realApp: true, throughCloud: true,
    moments: async count => [
      ...(count === 1 ? [] : [moment('partner-note', { content: partnerText, authorRole: 'A' })]),
      moment('our-photo', { content: photoCaption, images: ['/fixture-dinner.jpg'] }),
    ],
  })
  const card = id => byClass(render(page.data), 'recent-card').find(node => node.attr['data-id'] === id)
  page.route = 'pages/home/home'
  pageStack.push(page)
  application.onShow({})
  await page.onLoad({})
  await page.onShow()
  assert.equal(card('partner-note'), undefined, '另一端尚未发布时首页没有该卡')
  page.onHide()
  actions.length = 0
  application.onShow({})
  await page.onShow()
  await turn()

  const partnerCard = card('partner-note')
  assert.ok(partnerCard, '回到前台后显示对方刚发表的回忆')
  assert.match(byClass(partnerCard, 'recent-card__open')[0].attr.ariaLabel, /TA/)
  const occurrences = text(partnerCard).split(partnerText).length - 1
  const photoCard = card('our-photo')
  assert.equal(text(byClass(photoCard, 'recent-card__caption')[0]), photoCaption)
  assert.equal(byClass(photoCard, 'recent-card__image')[0].attr.src, '/fixture-dinner.jpg')
  dispatch(page, partnerCard, 'bindtap')
  const listReads = actions.filter(action => action === 'listMoments').length
  console.log(`  对方新卡正文 ${occurrences} 处，点按导航 ${navigations.length} 次，前台最近记录读取 ${listReads} 次`)
  assert.deepEqual(navigations, ['/pages/moment-detail/moment-detail?id=partner-note'])
  assert.equal(listReads, 1)
  assert.equal(occurrences, 1, '同一条纯文字预览在卡片中只显示一次')
  page.onUnload()
}

async function verifyRecentTapAfterListReplacement() {
  const previous = moment('removed-by-partner', { images: ['/old.jpg'] })
  const published = moment('new-partner-photo', { authorRole: 'A', images: ['/new.jpg'] })
  const reply = deferred()
  const { page, application, pageStack, calls, navigations } = fixture({
    realApp: true, throughCloud: true, moments: attempt => attempt === 1 ? [previous] : reply.promise,
  })
  const card = () => byClass(render(page.data), 'recent-card')[0]
  page.route = 'pages/home/home'
  pageStack.push(page)
  application.onShow({})
  await page.onLoad({})
  await page.onShow()
  const oldCard = card()
  assert.equal(oldCard.attr['data-id'], previous.id)

  page.onHide()
  application.onShow({})
  const returning = page.onShow()
  await turn()
  assert.equal(card().attr['data-id'], previous.id, '返页等待时保留旧卡')
  assert.equal(calls.moments, 2)
  reply.resolve([published])
  await returning
  assert.equal(card().attr['data-id'], published.id)
  assert.equal(byClass(card(), 'recent-card__image')[0].attr.src, '/new.jpg')
  dispatch(page, oldCard, 'bindtap')
  const staleTaps = navigations.length
  dispatch(page, card(), 'bindtap')
  console.log(`  返页替换旧卡后：旧节点导航 ${staleTaps} 次，总导航 ${navigations.length} 次，返页读取 ${calls.moments - 1} 次`)
  assert.equal(staleTaps, 0, '已从列表撤下的旧卡点击不能打开详情')
  assert.deepEqual(navigations, ['/pages/moment-detail/moment-detail?id=new-partner-photo'])
  page.onUnload()
}

async function verifyManualRecentRefresh() {
  const previous = moment('previous-photo', { images: ['/previous.jpg'] })
  const published = moment('latest-partner-photo', { authorRole: 'A', images: ['/latest.jpg'] })
  const failure = deferred()
  const success = deferred()
  const { page, application, pageStack, actions, navigations } = fixture({
    realApp: true, throughCloud: true,
    moments: attempt => [() => [previous], () => failure.promise, () => success.promise][attempt - 1](),
  })
  const find = name => byClass(render(page.data), name)[0]
  page.route = 'pages/home/home'
  pageStack.push(page)
  application.onShow({})
  await page.onLoad({})
  await page.onShow()
  dispatch(page, find('recent-card__image'), 'bindload')
  actions.length = 0
  page.onHide()
  await page.onShow()
  assert.deepEqual(actions, [], '小程序内短时返页仍命中既有缓存')
  assert.equal(find('recent-card').attr['data-id'], previous.id)
  assert.equal(find('recent__refresh'), undefined)

  const first = refreshRecent(page)
  const duplicate = refreshRecent(page)
  assert.equal(page.data.recentLoading, true)
  assert.equal(find('recent-card').attr['data-id'], previous.id)
  assert.match(text(find('recent__status')), /正在翻新记忆/)
  assert.deepEqual(actions, ['listMoments'])
  failure.resolve(new Error('合成刷新失败'))
  await Promise.all([first, duplicate])
  assert.match(text(find('recent__error')), /暂时没刷新成功，轻触重试/)
  assert.equal(page.data.recentLoading, false)
  assert.equal(find('recent-card').attr['data-id'], previous.id)

  const retry = dispatch(page, find('recent__retry'), 'bindtap')
  success.resolve([published, previous])
  await retry
  assert.equal(find('recent__error'), undefined)
  assert.equal(find('recent-card').attr['data-id'], published.id)
  assert.equal(byClass(find('recent-card'), 'recent-card__image')[0].attr.src, '/latest.jpg')
  dispatch(page, find('recent-card'), 'bindtap')
  assert.deepEqual(actions, ['listMoments', 'listMoments'])
  assert.deepEqual(navigations, ['/pages/moment-detail/moment-detail?id=latest-partner-photo'])
  console.log('  更新连点、失败后重试各读取最近记录 1 次，打开对方新照片 1 次')
  page.onUnload()
}

async function verifyHomeWithoutCheckins(role) {
  const clock = beijingClock('2026-02-20T23:59:59')
  const memberA = { openid: 'fixture-member-a' }
  const memberB = { openid: 'fixture-member-b' }
  const session = {
    status: 'ready', role, openid: (role === 'A' ? memberA : memberB).openid,
    couple: { ...couple, memberA, memberB },
  }
  const { page, application, pageStack, actions } = fixture({
    clock, realApp: true, throughCloud: true, initial: null, bootstrap: async () => session,
    moments: async () => [moment('fixture-home-entry')],
  })
  const counts = []
  const verify = (phase, expectedRead) => {
    const sent = actions.splice(0)
    const checkins = sent.filter(action => /checkin/i.test(action))
    assert.deepEqual(checkins, [], phase)
    if (expectedRead) assert.ok(sent.includes(expectedRead), phase)
    const tree = render(page.data)
    assert.equal(byClass(tree, 'recent-card')[0]?.attr['data-id'], 'fixture-home-entry', phase)
    assert.doesNotMatch(text(tree), /签到/, phase)
    assert.equal(byClass(tree, 'checkin').length, 0, phase)
    counts.push(phase + ' ' + checkins.length)
  }

  page.route = 'pages/home/home'
  pageStack.push(page)
  application.onShow({})
  await page.onLoad({})
  await page.onShow()
  await turn()
  verify('首次加载', 'listMoments')

  await page.onPullDownRefresh()
  await turn()
  verify('下拉刷新', 'listMoments')

  page.onHide()
  await page.onShow()
  await turn()
  verify('短时返页')

  page.onHide()
  application.onShow({})
  await page.onShow()
  await turn()
  verify('回前台', 'listMoments')

  await refreshRecent(page)
  verify('更新最近记录', 'listMoments')

  clock.advanceTo('2026-02-21T00:00:00')
  await turn()
  verify('跨午夜', 'getNextAnniversary')
  page.onUnload()
  console.log('  ' + role + ' 端签到请求数：' + counts.join('，'))
}

async function homePhotoRecoveryFixture({ detailRead, listRead, bootstrap, getTempFileURL, clock } = {}) {
  const featured = moment('round196-photo', {
    content: '下雨后又绕回江边，看见那家小店亮着灯，便在树下停了一会儿，等车经过才继续散步。',
    images: ['cloud://round196-cover', '/next.jpg', '/first.jpg'], createdAt: Date.UTC(2026, 1, 19),
    coverUrl: '/round196-thumbnail.jpg', imagePreviews: [{ image: 'cloud://round196-cover', fileID: 'cloud://round196-thumb' }],
  })
  const next = moment('round196-other', { content: '另一条回忆' })
  const reordered = { ...featured, images: ['/first.jpg', 'cloud://round196-cover', '/next.jpg'] }
  const previews = [], navigations = [], signings = []
  let reads = 0
  const run = fixture({ throughCloud: true, bootstrap, getTempFileURL, clock,
    moments: async attempt => listRead ? listRead(attempt, [next, featured]) : [next, featured],
    resolveCover: async id => {
      signings.push(id)
      return `/round196-original-${signings.length}.jpg`
    },
    navigate: request => navigations.push(request), previewImage: request => previews.push(request),
    detailCloud(action) {
      if (action === 'getMoment') {
        reads++
        return detailRead ? detailRead(reads, reordered) : reordered
      }
      if (action === 'resolveMediaUrls' && getTempFileURL) return {}
      if (action === 'getMomentLikes') return { likedByMe: false, likeCount: 0 }
      if (action === 'getMomentNeighbors') return { prevId: next.id, nextId: null, index: 2, total: 2 }
      if (action === 'listCommentsPage') return { items: [], nextCursor: null }
      assert.fail(`unexpected detail action ${action}`)
    },
  })
  const { page } = run
  await page.onLoad({})
  await page.onShow()
  await turn()
  const root = () => render(page.data)
  const card = () => byClass(root(), 'recent-card').find(node => node.attr['data-id'] === featured.id)
  const part = name => byClass(card(), `recent-card__${name}`)[0]
  const photoControl = () => part('photo') || part('media')
  const tap = node => dispatch(page, node, node?.attr?.catchtap ? 'catchtap' : 'bindtap')
  dispatch(page, part('image'), 'bindload')
  return { ...run, root, part, photoControl, tap, featured, next, previews, nativeNavigations: navigations, signings }
}

async function verifyHomePhotoPartialSigning() {
  const first = 'cloud://round196-cover'
  const second = 'cloud://round286-second'
  const clock = beijingClock()
  const signings = []
  let recover = false
  let failAll = false
  let reads = 0
  let replace = false
  const { page, root, part, photoControl, tap, previews, nativeNavigations, calls, patches } = await homePhotoRecoveryFixture({
    clock,
    detailRead: (_, moment) => { reads++; return { ...moment, images: [first, second] } },
    listRead: (_, rows) => replace ? rows.slice(0, 1) : rows,
    async getTempFileURL({ fileList }) {
      signings.push(Array.from(fileList))
      return { fileList: fileList.map(fileID => ({ fileID,
        status: failAll || (fileID === second && !recover) ? -1 : 0,
        tempFileURL: fileID === first ? '/round286-first.jpg' : '/round286-second.jpg',
        maxAge: fileID === second ? 31 : undefined,
      })) }
    },
  })
  const status = () => text(part('photo-status'))
  const initialReads = [calls.moments, calls.ann]
  const open = async () => { await tap(photoControl()); return previews.at(-1) }
  const returnFrom = async request => {
    page.onHide()
    const hiddenPatches = patches.length
    request.success({ errMsg: 'previewImage:ok' })
    assert.equal(patches.length, hiddenPatches)
    await page.onShow()
    await turn()
  }
  try {
    const partial = await open()
    assert.equal(previews.length, 1)
    assert.deepEqual(Array.from(partial.urls), ['/round286-first.jpg'])
    assert.equal(partial.current, '/round286-first.jpg')
    await returnFrom(partial)
    console.log(`  两图同组签链=${JSON.stringify(signings)}，原生 urls=${JSON.stringify(partial.urls)}，返卡提示=${status() || '无'}`)
    assert.match(status(), /1 张照片未加载，可重试/)
    assert.match(photoControl().attr.ariaLabel, /重试看照片/)

    const stillPartial = await open()
    assert.equal(previews.length, 2)
    assert.deepEqual(Array.from(stillPartial.urls), ['/round286-first.jpg'])
    stillPartial.success({ errMsg: 'previewImage:ok' })
    assert.match(status(), /1 张照片未加载/)
    recover = true
    const full = await open()
    partial.fail({ errMsg: 'previewImage:fail late' })
    assert.match(status(), /正在打开照片/)
    await returnFrom(full)
    assert.deepEqual(Array.from(full.urls), ['/round286-first.jpg', '/round286-second.jpg'])
    assert.equal(status(), '')
    assert.deepEqual(signings, [[first, second], [second], [second], [second], [second]])
    const returnReads = [calls.moments - initialReads[0], calls.ann - initialReads[1]]
    assert.deepEqual([reads, ...returnReads, nativeNavigations.length], [3, 2, 2, 0])
    console.log(`  再失败仍可看首图，恢复后原生 urls=${JSON.stringify(full.urls)}，详情读取=${reads}，两次返页原有最近记录/纪念日读取=${returnReads.join('/')}`)

    // Force both previously signed URLs out to exercise a fresh all-failed group.
    const failingNative = await open()
    failingNative.fail({ errMsg: 'previewImage:fail expired' })
    failAll = true
    clock.advanceTo('2026-02-20T12:00:02')
    await tap(photoControl())
    assert.match(status(), /^照片打开失败，可重试$/)
    assert.equal(previews.length, 4)

    failAll = false
    recover = false
    const beforeReplace = await open()
    beforeReplace.success({ errMsg: 'previewImage:ok' })
    assert.match(status(), /1 张照片未加载/)
    replace = true
    await refreshRecent(page)
    assert.equal(byClass(root(), 'recent-card__photo-status').length, 0)
  } finally {
    page.onUnload()
  }
}

async function verifyHomePhotoFailureInPlace() {
  const run = await homePhotoRecoveryFixture({ listRead: (attempt, rows) => attempt === 1 ? rows : new Error('合成弱网') })
  const { page, part, photoControl, tap, featured, previews, nativeNavigations, signings, calls } = run
  const old = photoControl()
  const pending = tap(old)
  tap(old)
  const busy = text(part('photo-status'))
  await pending
  await turn()
  let detail
  // Run the pre-change path through the real detail page, not a simulated Home failure.
  if (nativeNavigations.length) {
    const request = nativeNavigations[0]
    const channel = new EventEmitter()
    page.onHide()
    detail = run.loadMomentDetail(channel).detail
    const opened = detail.onLoad(Object.fromEntries(new URL(request.url, 'https://fixture.test').searchParams))
    request.success({ eventChannel: channel })
    await Promise.all([opened, detail.onShow()])
    await turn()
  }
  assert.equal(previews.length, 1)
  const original = previews[0].current
  assert.deepEqual(Array.from(previews[0].urls), ['/first.jpg', original, '/next.jpg'])
  previews[0].fail({ errMsg: 'previewImage:fail offline' })
  if (detail) {
    detail.onHide()
    detail.onUnload()
    await page.onShow()
  }
  const failure = text(part('photo-status'))
  console.log(`  原生失败：首页忙碌=${busy || '无'}，卡片恢复反馈=${failure || '无'}，详情导航=${nativeNavigations.length}，最近记录读取=${calls.moments}`)
  assert.match(failure, /照片打开失败/)
  assert.match(busy, /正在打开照片/)
  const retry = photoControl()
  assert.match(retry.attr.ariaLabel, /重试看照片/)
  assert.equal(part('image').attr.src, '/round196-thumbnail.jpg')
  assert.equal(text(part('caption')), run.truncateText(featured.content, 40))
  tap(old)
  assert.equal(previews.length, 1)
  const retrying = tap(retry)
  tap(retry)
  await retrying
  await turn()
  assert.equal(previews.length, 2)
  assert.notEqual(previews[1].current, original)
  assert.deepEqual(Array.from(previews[1].urls), ['/first.jpg', previews[1].current, '/next.jpg'])
  assert.deepEqual(signings, [featured.images[0], featured.images[0]])
  previews[1].success({ errMsg: 'previewImage:ok' })
  assert.equal(text(part('photo-status')), '')
  assert.deepEqual([nativeNavigations.length, calls.moments, calls.ann], [0, 1, 1])
  page.onUnload()
}

async function verifyHomePhotoReturnReceipt() {
  const { page, part, photoControl, tap, previews, nativeNavigations, next, featured, calls } = await homePhotoRecoveryFixture()
  const oldControl = photoControl()
  await tap(oldControl)
  await turn()
  console.log(`  照片点击首页原生调用=${previews.length}，详情导航=${nativeNavigations.length}`)
  assert.equal(previews.length, 1, '首页直接打开原生照片')
  const first = previews[0]
  page.onHide()
  await page.onShow()
  const returnReads = calls.moments
  await tap(oldControl)
  assert.equal(previews.length, 1, '返回后上一轮控件不再打开照片')
  assert.equal(calls.moments, returnReads)
  const current = photoControl()
  await tap(current)
  assert.equal(previews.length, 2)
  first.fail({ errMsg: 'previewImage:fail late' })
  first.complete({ errMsg: 'previewImage:fail late' })
  assert.match(text(part('photo-status')), /正在打开照片/)
  assert.equal(photoControl().attr.disabled, true)
  await tap(current)
  assert.equal(previews.length, 2)
  previews[1].complete({ errMsg: 'previewImage:ok' })
  assert.equal(text(part('photo-status')), '')
  assert.deepEqual(ids(page), [next.id, featured.id])
  assert.equal(part('image').attr.src, '/round196-thumbnail.jpg')
  assert.equal(nativeNavigations.length, 0)
  page.onUnload()
}

async function verifyHomePhotoFailureWhileHidden() {
  const { page, part, photoControl, tap, previews, signings, patches, calls } = await homePhotoRecoveryFixture({
    listRead: (attempt, rows) => attempt === 1 ? rows : new Error('返页合成弱网'),
  })
  await tap(photoControl())
  assert.equal(previews.length, 1)
  const first = previews[0]
  page.onHide()
  const hiddenPatches = patches.length
  first.complete({ errMsg: 'previewImage:fail offline while hidden' })
  first.fail({ errMsg: 'previewImage:fail duplicate' })
  const hiddenWrites = patches.length - hiddenPatches
  assert.equal(hiddenWrites, 0, '隐藏期间不写页面')
  await page.onShow()
  const state = text(part('photo-status'))
  console.log(`  隐藏时收到失败：隐藏写入=${hiddenWrites}，返页原卡=${state || '无'}`)
  assert.match(state, /照片打开失败/)
  const listReads = calls.moments
  await tap(photoControl())
  assert.equal(previews.length, 2)
  assert.notEqual(previews[1].current, first.current)
  assert.equal(signings.length, 2)
  assert.equal(calls.moments, listReads)
  page.onUnload()
}

async function verifyHomePhotoMissing() {
  const { page, part, photoControl, tap, previews, nativeNavigations, signings } = await homePhotoRecoveryFixture({
    detailRead: (_, row) => ({ ...row, images: ['/replacement.jpg', '/next.jpg'] }),
  })
  await tap(photoControl())
  assert.equal(previews.length, 0, '只按原图匹配，不打开替代照片')
  assert.deepEqual(signings, [])
  assert.match(text(part('photo-status')), /照片可能已变更.*查看回忆/)
  assert.equal(part('image').attr.src, '/round196-thumbnail.jpg')
  await tap(part('open'))
  assert.equal(nativeNavigations.length, 1)
  page.onUnload()
}

async function verifyOldRecentListRetry() {
  const row = moment('round196-stays', { content: '保留原卡' })
  const { page, calls } = fixture({ moments: async attempt => attempt === 1 || attempt === 4 ? [row] : new Error('合成列表弱网') })
  const root = () => render(page.data)
  const retry = () => byClass(root(), 'recent__retry')[0] || byClass(root(), 'recent__error')[0]
  const tap = control => dispatch(page, control, 'bindtap')
  await page.onShow()
  await page.onPullDownRefresh()
  const old = retry()
  await tap(old)
  const current = retry()
  const before = calls.moments
  await tap(old)
  console.log(`  下一次列表失败后旧重试额外读取=${calls.moments - before}`)
  assert.equal(calls.moments, before)
  assert.equal(current.tag, 'wx-button')
  assert.equal(current.attr.ariaLabel, '重试加载最近记录')
  assert.equal(text(byClass(root(), 'recent-card__caption')[0]), '保留原卡')
  const recovered = tap(current)
  tap(current)
  await recovered
  assert.equal(calls.moments, before + 1)
  assert.equal(retry(), undefined)
  page.onUnload()
}

async function verifyHomePhotoSessionChange() {
  let server = ready
  const { page, part, photoControl, tap, previews, actions, syncExternalSession } = await homePhotoRecoveryFixture({ bootstrap: async () => server })
  const old = photoControl()
  await tap(old)
  assert.equal(previews.length, 1)
  server = { ...ready, openid: 'round196-other-account' }
  await syncExternalSession()
  const reads = () => actions.filter(action => action === 'getMoment').length
  await tap(old)
  assert.equal(reads(), 1)
  await page.onShow()
  await turn()
  await tap(old)
  assert.equal(reads(), 1, '即使新账号返回相同记录 ID，旧控件也不读详情')
  dispatch(page, part('image'), 'bindload')
  await tap(photoControl())
  assert.equal(previews.length, 2)
  previews[0].fail({ errMsg: 'previewImage:fail old account' })
  assert.equal(photoControl().attr.disabled, true)
  assert.equal(reads(), 2)
  page.onUnload()
}

async function verifyHomePhotoWaitInvalidation(reason) {
  const response = deferred()
  const { page, part, photoControl, tap, previews, nativeNavigations, actions, featured } = await homePhotoRecoveryFixture({
    detailRead: (attempt, row) => attempt === 1 ? response.promise : row,
    listRead: (attempt, rows) => reason === 'replaced' && attempt > 1 ? [rows[0]] : rows,
  })
  const old = photoControl()
  const opening = tap(old)
  await turn()
  const before = { reads: actions.filter(action => action === 'getMoment').length, busy: text(part('photo-status')), navigation: nativeNavigations.length }
  if (reason === 'replaced') await page.onPullDownRefresh()
  else { page.onHide(); await page.onShow() }
  response.resolve({ ...featured, images: ['/late.jpg', featured.images[0]] })
  await opening
  await turn()
  await tap(old)
  console.log(`  ${reason}：${JSON.stringify(before)}，迟到原生预览=${previews.length}`)
  assert.deepEqual(before, { reads: 1, busy: '正在打开照片…', navigation: 0 })
  assert.equal(previews.length, 0)
  assert.equal(nativeNavigations.length, 0)
  assert.equal(text(part('photo-status')), '')
  if (reason !== 'replaced') {
    await tap(photoControl())
    assert.equal(previews.length, 1)
  }
  page.onUnload()
}

async function verifyHomeRecentReadableControls() {
  const { page, part, photoControl, tap, featured, nativeNavigations } = await homePhotoRecoveryFixture()
  const photo = photoControl()
  const details = part('open')
  const caption = part('caption')
  console.log(`  编译节点：照片=${photo.tag}/${photo.attr.ariaLabel}，回忆=${details.tag}/${details.attr.ariaLabel}，正文=${caption.tag}`)
  assert.equal(photo.tag, 'wx-button')
  assert.match(photo.attr.ariaLabel, /打开照片.*01\.10.*我/)
  assert.equal(details.tag, 'wx-view')
  assert.match(details.attr.ariaLabel, /查看回忆.*01\.10.*我/)
  assert.equal(caption.tag, 'wx-text')
  assert.equal(caption.attr.bindtap, undefined)
  assert.equal(nodes(photo).includes(caption), false)
  assert.equal(text(byClass(details, 'recent-card__caption')[0]), text(caption))
  assert.equal(part('image').attr.ariaHidden, true)
  await tap(details)
  assert.equal(nativeNavigations.length, 1)
  assert.equal(new URL(nativeNavigations[0].url, 'https://fixture.test').searchParams.get('id'), featured.id)
  assert.equal(new URL(nativeNavigations[0].url, 'https://fixture.test').searchParams.has('fromHomePhoto'), false)
  page.onUnload()
}

async function verifyRecentCardIdentityBeforeMedia() {
  const own = moment('our-photo', { content: '海边散步', images: ['/fixture-own.jpg'] })
  const partner = moment('partner-photo', { content: own.content, images: ['/fixture-partner.jpg'], authorRole: 'A' })
  const { page, navigations } = fixture({ throughCloud: true, moments: async () => [own, partner] })
  await page.onLoad({})
  await page.onShow()
  await turn()
  const cards = byClass(render(page.data), 'recent-card')
  assert.equal(cards.length, 2)
  let identifiable = 0
  for (const [index, expectedAuthor] of ['我', 'TA'].entries()) {
    const card = cards[index]
    const [date] = byClass(card, 'recent-card__date')
    const [caption] = byClass(card, 'recent-card__caption')
    const [author] = byClass(card, 'recent-card__who')
    const ordered = nodes(card)
    assert.match(byClass(card, 'recent-card__open')[0].attr.ariaLabel, new RegExp(expectedAuthor))
    assert.match(text(date), /01\.10/)
    assert.equal(text(author), expectedAuthor)
    if (ordered.indexOf(date) > ordered.indexOf(caption) && ordered.indexOf(author) > ordered.indexOf(caption)) identifiable++
  }
  console.log(`  同日同正文的照片卡，尾注可辨识作者和日期 ${identifiable}/${cards.length}`)
  assert.equal(identifiable, 2)
  dispatch(page, byClass(cards[1], 'recent-card__open')[0], 'catchtap')
  assert.deepEqual(navigations, ['/pages/moment-detail/moment-detail?id=partner-photo'])
  page.onUnload()
}

async function verifyHomeWritingPromptOrder(kind) {
  const feed = deferred()
  const hasDraft = kind === 'draft'
  const { page, actions, storage, navigations } = fixture({
    throughCloud: true, moments: () => feed.promise,
  })
  if (hasDraft) storage.set(newDraftKey, savedNewDraft())
  const selectedTabs = []
  page.getTabBar = () => ({ syncTab: index => selectedTabs.push(index) })
  const tracked = ['hero', 'memory-prompt', 'recent', 'recent__skeleton', 'recent-card', 'empty-stage']
  const promptLabel = hasDraft ? `继续草稿，回忆日期 ${savedNewDraft().momentDate}` : '记录一条回忆'
  const assertMarkup = expectedOrder => {
    const tree = render(page.data)
    const order = nodes(tree).flatMap(node => {
      const name = node.attr?.class?.split(/\s+/).find(token => tracked.includes(token))
      return name ? [name] : []
    })
    const prompt = primaryComposeEntry(tree)
    console.log(`  ${kind}: ${order.join(' → ')}`)
    assert.deepEqual(order, expectedOrder)
    const nav = nodes(tree).find(node => node.tag === 'wx-nav-bar')
    assert.equal(text(byClass(nav, 'home-wordmark')[0]), 'OURS')
    assert.equal(byClass(nav, 'hero__day-num').length, 0)
    assert.ok(byClass(byClass(tree, 'home-masthead')[0], 'hero__day-num')[0])
    assert.equal(byClass(tree, 'fab').length, 0)
    if (prompt) {
      assert.equal(prompt.attr.ariaLabel, promptLabel)
      assert.ok(!prompt.attr.disabled)
    }
    return { tree, prompt }
  }

  await page.onLoad({})
  const showing = page.onShow()
  await turn()
  const loadingPrompt = assertMarkup(['hero', 'recent', 'recent__skeleton', ...(hasDraft ? ['memory-prompt'] : [])]).prompt
  assert.equal(Boolean(loadingPrompt), hasDraft)
  const note = moment('round217-note', { content: '晚饭后一起散步' })
  feed.resolve(kind === 'empty' ? [] : [note])
  await showing

  const expectedOrder = {
    recent: ['hero', 'recent', 'recent-card'],
    draft: ['hero', 'recent', 'recent-card', 'memory-prompt', 'memory-prompt'],
    empty: ['hero', 'recent', 'empty-stage'],
  }
  const { tree, prompt } = assertMarkup(expectedOrder[kind])
  const recent = byClass(tree, 'recent')[0]
  const empty = byClass(recent, 'empty-stage')[0]
  if (kind === 'empty') {
    assert.equal(byClass(empty, 'memory-prompt').length, 0)
    assert.equal(prompt, emptyComposeEntry(empty))
    assert.equal(prompt.attr.title, '第一页还空着')
    assert.equal(prompt.attr.actionText, '记第一条回忆')
  } else {
    assert.equal(byClass(recent, 'memory-prompt').length, 0)
    assert.equal(byClass(recent, 'recent-card')[0].attr['data-id'], note.id)
    if (!hasDraft) assert.equal(prompt, undefined)
  }
  const entry = prompt ?? loadingComposeEntry(page)
  dispatch(page, entry, composeBinding(entry))
  assert.deepEqual(selectedTabs, [0])
  assert.deepEqual(navigations, [hasDraft ? resumeDraftUrl(savedNewDraft()) : composeUrl])
  assert.deepEqual(actions, ['bootstrap', 'listMoments', 'getNextAnniversary'])
  page.onUnload()
}

async function verifyHomeJournalHierarchy(kind) {
  const photo = moment('fixture-photo', { content: '一起走过雨后的街道', images: ['/fixture-journal.jpg'] })
  const note = moment('fixture-note', { content: '晚饭后聊到很晚', authorRole: 'A' })
  const rows = kind === 'empty' ? [] : kind === 'photo' ? [photo] : kind === 'note' ? [note] : [photo, note]
  const pending = deferred()
  const partner = { openid: 'fixture-partner', nickname: '阿遥' }
  const session = { ...ready, couple: { ...couple, memberA: partner } }
  const { page, storage, navigations } = fixture({
    initial: { ...session, coupleId: couple.id }, bootstrap: async () => session,
    moments: attempt => attempt === 2 ? pending.promise : Promise.resolve(rows),
    nextAnn: async () => anniversary('合成纪念日'),
  })
  if (kind === 'empty') storage.set(newDraftKey, savedNewDraft())
  await page.onLoad({})
  await page.onShow()
  await turn()
  const tree = render(page.data)
  const node = (name, root = tree) => byClass(root, name)[0]
  const recent = node('recent')
  const ann = node('ann')
  const compose = node('memory-prompt')
  const scroller = node('recent__scroller')
  const order = nodes(tree)
  assert.ok(recent && ann)
  assert.deepEqual(byClass(recent, 'recent-card').map(card => card.attr['data-id']), rows.map(row => row.id))
  assert.equal(Boolean(node('recent-card__media')), rows.includes(photo))
  assert.equal(node('recent__return'), undefined, '首页停留在最新一条时无需回到最新')
  assert.equal(byClass(tree, 'memory-prompt').length, kind === 'empty' ? 1 : 0)
  const observed = [recent, ann].sort((a, b) => order.indexOf(a) - order.indexOf(b))
    .map(item => item.attr.class.split(' ')[0])
  console.log(`  ${kind}: ${observed.join(' → ')}，记录入口在最近区=${Boolean(node('memory-prompt', recent))}，单条布局=${Boolean(node('recent__scroller--single'))}`)
  assert.deepEqual(observed, ['recent', 'ann'])

  if (kind === 'empty') {
    assert.equal(emptyComposeEntry(node('empty-stage')).attr.title, '第一页还空着')
    assert.equal(node('memory-prompt', recent), undefined)
    assert.equal(newComposeEntry(tree).attr.ariaLabel, '记录一条回忆')
    assert.equal(compose.attr.ariaLabel, `继续草稿，回忆日期 ${savedNewDraft().momentDate}`)
    dispatch(page, compose, 'bindtap')
    assert.deepEqual(navigations, [resumeDraftUrl(savedNewDraft())])
  } else {
    assert.equal(Boolean(node('recent__scroller--single')), rows.length === 1)
    assert.equal(scroller.attr.scrollX, rows.length > 1, JSON.stringify(scroller.attr))
    assert.equal(node('memory-prompt', recent), undefined)
    if (rows.includes(photo)) {
      dispatch(page, node('recent-card__image'), 'bindload', { width: 800, height: 1200 })
      const loaded = render(page.data)
      assert.ok(byClass(loaded, 'recent-card__photo')[0])
      assert.ok(byClass(loaded, 'recent-card__media--portrait')[0])
      assert.equal(byClass(loaded, 'recent-card__image')[0].attr.mode, rows.length === 1 ? 'aspectFit' : 'aspectFill')
      assert.ok(byClass(loaded, 'anim-card-rise')[0])
    }
    dispatch(page, node('recent-card__open'), 'catchtap')
    assert.deepEqual(navigations, [`/pages/moment-detail/moment-detail?id=${rows[0].id}`])
  }

  const refreshing = refreshRecent(page)
  await turn()
  const during = render(page.data)
  assert.ok(node('recent__status', during))
  assert.equal(Boolean(node('empty-stage', during)), kind === 'empty')
  pending.reject(new Error('合成弱网'))
  await refreshing
  const failed = render(page.data)
  assert.match(text(node('recent__error', failed)), kind === 'empty' ? /更新失败，重试查看新记录/ : /暂时没刷新成功，轻触重试/)
  assert.deepEqual(byClass(failed, 'recent-card').map(card => card.attr['data-id']), rows.map(row => row.id))
  assert.equal(node('memory-prompt', failed)?.attr.ariaLabel, compose?.attr.ariaLabel)
  assert.equal(Boolean(node('empty-stage', failed)), kind === 'empty')
  assert.equal(Boolean(node('recent__scroller--single', failed)), rows.length === 1)
  if (kind === 'empty') assert.match(text(node('empty-stage', failed)), /上次还没有记录/)
  page.onUnload()
}

async function verifyHomeJournalFirstRead() {
  const firstRead = deferred()
  const { page, calls, navigations } = fixture({
    moments: attempt => attempt === 1 ? firstRead.promise : Promise.resolve([]),
  })
  const node = name => byClass(render(page.data), name)[0]
  await page.onLoad({})
  const showing = page.onShow()
  await turn()
  assert.ok(node('recent__skeleton'))
  assert.equal(node('empty-stage'), undefined)
  assert.equal(node('memory-prompt'), undefined)
  firstRead.reject(new Error('合成首读断线'))
  await showing
  assert.equal(node('memory-prompt').attr.ariaLabel, '记录一条回忆')
  assert.equal(node('empty-stage'), undefined)
  assert.match(text(node('recent__error')), /^加载失败.*合成首读断线/)
  const failed = render(page.data)
  const recoveryControls = ['recent__refresh', 'recent__retry'].flatMap(name => byClass(failed, name))
  console.log(`  首读断线：可见恢复按钮=${recoveryControls.length}（${recoveryControls.map(control => text(control)).join('、')}）`)
  assert.deepEqual(recoveryControls.map(control => text(control)), ['重试'])
  await dispatch(page, recoveryControls[0], 'bindtap')
  assert.equal(calls.moments, 2)
  assert.equal(node('recent__refresh'), undefined)
  assert.equal(node('recent__retry'), undefined)
  const compose = emptyComposeEntry(render(page.data))
  assert.equal(compose.attr.ariaLabel, '记录一条回忆')
  dispatch(page, compose, composeBinding(compose))
  assert.deepEqual(navigations, [composeUrl])
  page.onUnload()
}

async function verifyEmptyRecentForegroundRefresh() {
  const refresh = deferred()
  const retry = deferred()
  const published = moment('round211-partner-note', { authorRole: 'A', content: '刚刚记下的一件小事' })
  const { page, application, pageStack, calls, navigations } = fixture({
    realApp: true, throughCloud: true,
    moments: attempt => [() => [], () => refresh.promise, () => retry.promise][attempt - 1](),
  })
  const find = name => byClass(render(page.data), name)[0]
  const snapshot = () => {
    const tree = render(page.data)
    const order = nodes(tree)
    const findNode = name => byClass(tree, name)[0]
    const status = findNode('recent__status') || findNode('recent__error')
    const compose = emptyComposeEntry(tree)
    const update = findNode('recent__refresh')
    return {
      title: text(byClass(findNode('empty-stage'), 'key')[0]),
      status: text(status),
      statusBeforeCompose: order.indexOf(status) < order.indexOf(compose),
      compose: compose.attr.ariaLabel,
      update: update ? (update.attr.disabled ? 'disabled' : 'enabled') : 'hidden',
    }
  }
  page.route = 'pages/home/home'
  pageStack.push(page)
  application.onShow({})
  await page.onLoad({})
  await page.onShow()
  assert.equal(emptyComposeEntry(find('empty-stage')).attr.title, '第一页还空着')

  page.onHide()
  application.onShow({})
  const returning = page.onShow()
  await turn()
  const during = snapshot()
  assert.equal(calls.moments, 2)
  refresh.resolve(new Error('合成回前台弱网'))
  await returning
  const failed = snapshot()
  const retryButton = find('recent__retry')
  assert.equal(retryButton.tag, 'wx-button')
  const recovering = dispatch(page, retryButton, 'bindtap')
  const duplicate = dispatch(page, retryButton, 'bindtap')
  await turn()
  assert.equal(find('recent__retry'), undefined)
  assert.equal(calls.moments, 3)
  retry.resolve([published])
  await Promise.all([recovering, duplicate])
  assert.equal(find('empty-stage'), undefined)
  assert.equal(find('recent__error'), undefined)
  assert.equal(find('recent__status'), undefined)
  dispatch(page, find('recent-card__open'), 'catchtap')
  assert.deepEqual(navigations, [`/pages/moment-detail/moment-detail?id=${published.id}`])
  page.onUnload()

  console.log(`  回前台等待 ${JSON.stringify(during)}；失败 ${JSON.stringify(failed)}；重试读取 ${calls.moments - 2} 次`)
  assert.deepEqual(during, {
    title: '上次还没有记录', status: '正在翻新记忆…', statusBeforeCompose: true,
    compose: '记录一条回忆', update: 'hidden',
  })
  assert.deepEqual(failed, {
    title: '上次还没有记录', status: '更新失败，重试查看新记录：合成回前台弱网重试', statusBeforeCompose: true,
    compose: '记录一条回忆', update: 'hidden',
  })
}

async function verifyAnniversarySummaryEntry() {
  const baseline = args.includes('--baseline')
  const target = { ...sameDayAnniversary, id: 'fixture/北海?&%#', yearly: false }
  const list = [...Array.from({ length: 6 }, (_, index) => ({ ...target, id: `fixture-tie-${index}` })), target]
  const { render: renderAnniversaries } = require('./verify-anniversaries-page.cjs')
  for (const [scenario, summary, expectedScrolls] of [
    ['当前摘要', target, baseline ? 0 : 1],
    ['空态', null, 0],
    ['无有效倒计时', { ...target, daysLeft: undefined }, 0],
    ['摘要缺少条目 ID', { ...target, id: undefined }, 0],
  ]) {
    const reads = []
    const scrolls = []
    const run = fixture({
      anniversaryCloud: async (_, action) => {
        reads.push(action)
        if (action === 'listAnniversaries') return list
        assert.equal(action, 'getNextAnniversary')
        return summary
      },
      pageScrollTo: options => scrolls.push({ ...options }),
    })
    const { page, calls, navigations } = run
    await startAnniversaryHome(run)
    const entry = anniversaryEntry(page)
    assert.equal(entry.tag, 'wx-button')
    if (summary === target) assert.match(entry.attr.ariaLabel, baseline ? /查看全部/ : /查看这条/)
    if (summary?.daysLeft === 0 && !summary.id) assert.match(entry.attr.ariaLabel, /查看全部/)
    dispatch(page, entry, 'bindtap')
    assert.deepEqual(navigations, [expectedScrolls ? anniversaryFocusUrl(target.id, target.date) : anniversaryDestination])
    assert.equal(calls.ann, 1, '点击无需再读首页摘要')
    page.onHide()
    const anniversaries = run.loadAnniversariesPage()
    const query = new URL(navigations[0], 'https://fixture.test').searchParams
    anniversaries.onLoad?.(Object.fromEntries(query))
    await anniversaries.onShow()
    const cards = byClass(renderAnniversaries(anniversaries.data), 'item')
    const index = cards.findIndex(card => nodes(card).some(node => node.attr?.bindtap === 'onShowDayMemories' && node.attr['data-id'] === target.id))
    assert.equal(index, 6, '同名同日位置按实际编译模板中的条目 ID 核对')
    assert.deepEqual(scrolls, expectedScrolls ? [{ selector: `#${cards[index].attr.id}`, duration: 0 }] : [])
    assert.equal(anniversaries.data.nameQuery, '')
    assert.equal(anniversaries.data.nameMatchId, '')
    assert.deepEqual(reads, ['getNextAnniversary', 'listAnniversaries'])
    console.log(`  ${scenario}：${text(entry)}，点击 ${navigations.length} 次，自动定位 ${scrolls.length} 次，目标卡前 ${index} 张卡，列表读取 1 次`)
    anniversaries.onUnload()
    page.onUnload()
  }
}

async function verifyAnniversaryNativeNavigation(summary) {
  const clock = beijingClock()
  const pending = []
  const run = fixture({ clock, nextAnn: async () => summary, navigate: request => pending.push(request) })
  const { page, navigations, toasts } = run
  await startAnniversaryHome(run)
  const entry = () => anniversaryEntry(page)
  const busy = () => Boolean(entry().attr.disabled)
  const tap = () => dispatch(page, entry(), 'bindtap')
  const failure = '未能打开纪念日，请重试'
  const destination = summary ? anniversaryFocusUrl(summary.id, summary.date) : anniversaryDestination
  assert.equal(entry().tag, 'wx-button')
  assert.match(entry().attr.ariaLabel, summary ? /同日约定甲.*查看这条纪念日/ : /查看或添加纪念日/)
  assert.equal(busy(), false)
  const idleTimers = clock.pending()

  tap()
  assert.deepEqual(navigations, [destination])
  assert.equal(busy(), true)
  assert.match(text(entry()), /正在打开纪念日…/)
  tap() // Simulate a second tap delivered before the disabled state reaches the view.
  clock.advanceTo('2026-02-20T12:00:04.999')
  assert.equal(navigations.length, 1)
  assert.equal(busy(), true)
  assert.deepEqual(toasts, [])
  clock.advanceTo('2026-02-20T12:00:05.000')
  assert.equal(busy(), false)
  assert.doesNotMatch(text(entry()), /正在打开纪念日/)
  assert.equal(anniversaryEntryTitle(page), summary?.title ?? '')
  assert.deepEqual(toasts, [failure])

  tap()
  pending[0].fail(homeNavigationError)
  pending[0].complete(homeNavigationError)
  pending[0].success()
  assert.equal(busy(), true)
  assert.deepEqual(toasts, [failure])
  if (summary) pending[1].fail(homeNavigationError)
  pending[1].complete(homeNavigationError)
  assert.equal(busy(), false)
  assert.equal(clock.pending(), idleTimers)
  assert.deepEqual(toasts, [failure, failure])

  tap()
  if (summary) pending[2].success()
  else pending[2].complete({ errMsg: 'navigateTo:ok' })
  assert.equal(clock.pending(), idleTimers)
  clock.advanceTo('2026-02-20T12:00:10.000')
  assert.equal(busy(), true)
  assert.deepEqual(toasts, [failure, failure])
  page.onHide()
  await page.onShow()
  assert.equal(busy(), false)
  tap()
  page.onHide()
  assert.equal(clock.pending(), 0)
  clock.advanceTo('2026-02-20T12:00:15.000')
  assert.deepEqual(toasts, [failure, failure])
  await page.onShow()
  assert.equal(busy(), false)
  assert.deepEqual(navigations, Array(4).fill(destination))
  page.onUnload()
  assert.equal(clock.pending(), 0)
}

async function verifyAnniversaryEmptyNavigationResult() {
  const clock = beijingClock()
  const pending = []
  const run = fixture({ clock, nextAnn: async () => sameDayAnniversary, navigate: request => pending.push(request) })
  const { page, navigations, toasts } = run
  await startAnniversaryHome(run)
  const entry = () => anniversaryEntry(page)
  const tap = () => dispatch(page, entry(), 'bindtap')
  const failure = '未能打开纪念日，请重试'
  try {
    tap()
    pending[0].complete({})
    console.log(`第446轮 首页纪念日仅回空完成，提示 ${toasts.length} 次`)
    assert.equal(Boolean(entry().attr.disabled), false)
    assert.deepEqual(toasts, [failure])
    tap()
    assert.deepEqual(navigations, Array(2).fill(anniversaryFocusUrl(sameDayAnniversary.id, sameDayAnniversary.date)))
    pending[0].fail(homeNavigationError)
    assert.equal(Boolean(entry().attr.disabled), true)
    pending[1].success()
    pending[1].complete({})
    tap()
    assert.equal(navigations.length, 2)
    assert.deepEqual(toasts, [failure])
  } finally {
    page.onUnload()
  }
}

async function verifyNextAnniversaryOccurrenceDate() {
  const clock = beijingClock('2026-12-31T23:55:00')
  const annual = { id: 'new-year', title: '跨年散步', date: '2020-01-02', daysLeft: 2, label: '还有 2 天' }
  const refreshed = deferred()
  const run = fixture({ clock, throughCloud: true,
    nextAnn: attempt => attempt === 1 ? Promise.resolve(annual) : refreshed.promise,
  })
  await startAnniversaryHome(run)
  const { page, calls, navigations } = run
  const occurrence = () => byClass(render(page.data), 'ann__date')[0]
  assert.ok(occurrence(), '首页直接显示下一次发生日期')
  assert.equal(text(occurrence()), '2027-01-02')
  assert.match(text(anniversaryEntry(page)), /还有 2 天/)
  assert.equal(calls.ann, 1)
  dispatch(page, anniversaryEntry(page), 'bindtap')
  assert.deepEqual(navigations, [anniversaryFocusUrl(annual.id, '2027-01-02', '2026-12-31')])
  clock.advanceTo('2027-01-01T00:00:03')
  await turn()
  assert.equal(occurrence(), undefined, '跨日回读未确认前不显示旧日期')
  refreshed.resolve({ ...annual, daysLeft: 1, label: '还有 1 天' })
  await page.annTask
  assert.equal(text(occurrence()), '2027-01-02')
  assert.match(anniversaryText(page), /就是明天/)
  assert.equal(calls.ann, 2)
  page.onUnload()
}

async function verifyRecentCardPositions() {
  const first = moment('position-first', { content: '海边', images: ['/fixture-position.jpg'] })
  const second = moment('position-second', { content: '海边', authorRole: 'A' })
  const third = moment('position-third', { content: '晚饭' })
  const { page, calls, navigations } = fixture({
    moments: async attempt => attempt === 1 ? [first, second, third] : [second, first],
  })
  function cards() {
    return byClass(render(page.data), 'recent-card').map(card => {
      const position = byClass(card, 'recent-card__position')[0]
      return [card.attr['data-id'], position && text(position)]
    })
  }
  await page.onLoad({})
  await page.onShow()
  assert.deepEqual(cards(), [[first.id, undefined], [second.id, undefined], [third.id, undefined]])
  await refreshRecent(page)
  assert.deepEqual(cards(), [[second.id, undefined], [first.id, undefined]])
  const reordered = byClass(render(page.data), 'recent-card')[1]
  dispatch(page, byClass(reordered, 'recent-card__open')[0], 'catchtap')
  assert.deepEqual(navigations, [`/pages/moment-detail/moment-detail?id=${first.id}`])
  assert.equal(calls.moments, 2)
  assert.equal(byClass(render({ ...page.data, recent: page.data.recent.slice(0, 1) }), 'recent-card__position').length, 0)
  page.onUnload()
}

async function verifyRecentCardContentTypes() {
  const liveCover = deferred()
  const content = '海边散步'
  const rows = [
    moment('type-text', { content }),
    moment('type-photo', { content, images: ['/fixture-type-photo.jpg'] }),
    moment('type-live', { content, livePhotos: [{ cover: 'cloud://fixture-type-live', video: '/fixture-live.mp4' }] }),
    moment('type-video', { content, images: ['/fixture-type-video.jpg'], videos: ['/fixture-video.mp4'] }),
    moment('type-voice', { content: '', voices: ['/fixture-voice.mp3'] }),
  ]
  const noBadges = ['—', '—', '—', '—', '—']
  let coverReads = 0
  const { page, calls, navigations } = fixture({
    throughCloud: true,
    moments: async () => rows,
    resolveCover: () => ++coverReads === 1 ? liveCover.promise : '/fixture-type-live.jpg',
  })
  const cards = () => byClass(render(page.data), 'recent-card')
  const part = (card, name) => byClass(card, `recent-card__${name}`)[0]
  function inspect(phase) {
    const rendered = cards()
    assert.deepEqual(rendered.map(card => card.attr['data-id']), rows.map(row => row.id))
    const labels = rendered.map(card => {
      const label = part(card, 'media-badge')
      if (label) assert.ok(nodes(part(card, 'media')).includes(label))
      if (part(card, 'play')) return '视频'
      return text(label) || '—'
    })
    console.log(`  ${phase}，媒体角标：${labels.join(' / ')}`)
    return labels
  }

  await page.onLoad({})
  await page.onShow()
  await turn()
  const loading = inspect('封面待定')
  liveCover.resolve('')
  await turn()
  assert.ok(part(cards()[2], 'cover-retry'))
  for (const index of [1, 3]) dispatch(page, part(cards()[index], 'image'), 'bindload')
  const mixed = inspect('照片和视频封面就绪、实况封面失败')
  await dispatch(page, part(cards()[2], 'cover-retry'), 'catchtap')
  dispatch(page, part(cards()[2], 'image'), 'bindload')
  const recovered = inspect('实况封面重试成功')
  assert.deepEqual([loading, mixed, recovered], [noBadges, ['—', '—', '—', '视频', '—'], ['—', '—', '1实况', '视频', '—']])

  const rendered = cards()
  assert.equal(byClass(rendered[4], 'recent-card__media-badge').length, 0)
  assert.match(part(rendered[4], 'voice').attr.ariaLabel, /听语音/)
  assert.equal(part(rendered[0], 'media'), undefined)
  assert.equal(part(rendered[4], 'media'), undefined)
  assert.ok(part(rendered[1], 'photo'))
  assert.ok(part(rendered[3], 'play'))
  assert.deepEqual(rendered.map(card => byClass(card, 'recent-card__open').length), [1, 1, 1, 1, 1])
  dispatch(page, part(rendered[3], 'open'), 'catchtap')
  assert.deepEqual(navigations, ['/pages/moment-detail/moment-detail?id=type-video'])
  assert.equal(calls.moments, 1)
  assert.equal(coverReads, 2)
  page.onUnload()
}

async function verifyRecentLocationBeforeCover() {
  const places = ['合成码头', '合成灯塔']
  const rows = places.map((locationName, index) => ({
    id: `location-${index}`, locationName, content: '同一天的合成回忆', authorRole: 'B', momentDate: '2026-11-29',
    imageCount: 2, livePhotoCount: 0, hasVideo: false, hasVoice: false, coverSource: '/fixture-shared-coast.jpg',
  }))
  const renamed = { ...rows[1], locationName: '合成瞭望台' }
  const { locationName, ...withoutName } = renamed
  const legacy = rows.map(({ locationName: name, coverSource, ...row }, index) => ({
    ...row, images: [coverSource, '/fixture-second.jpg'],
    location: { ...(index ? {} : { name: `  ${name}  ` }), address: '合成地址', latitude: 30, longitude: 121 },
  }))
  const replies = [rows, [rows[0], renamed], [rows[0], withoutName], legacy]
  const requests = []
  const { page, calls, navigations } = fixture({ throughCloud: true,
    moments: async attempt => replies[attempt - 1], onCloudRequest: request => requests.push(request) })
  const cards = () => byClass(render(page.data), 'recent-card')
  const visible = () => cards().map(card => {
    const location = byClass(card, 'recent-card__location')[0]
    if (!location) return ''
    const order = nodes(card)
    const media = byClass(card, 'recent-card__media')[0]
    assert.ok(media && order.indexOf(location) > order.indexOf(media))
    return text(location)
  })
  const refresh = () => refreshRecent(page)
  await page.onLoad({})
  await page.onShow()
  await turn()
  const initial = visible()
  assert.deepEqual(initial, places)
  dispatch(page, byClass(cards()[1], 'recent-card__open')[0], 'catchtap')
  assert.deepEqual(navigations, ['/pages/moment-detail/moment-detail?id=location-1'])
  assert.equal(calls.moments, 1)
  await refresh()
  assert.deepEqual(visible(), [places[0], locationName])
  await refresh()
  assert.deepEqual(visible(), [places[0], ''])
  await refresh()
  assert.deepEqual(visible(), [places[0], ''])
  assert.doesNotMatch(cards().map(text).join(' '), /合成地址|30,\s*121/)
  assert.ok(page.data.recent.every(card => !Object.hasOwn(card, 'location')))
  const reads = requests.filter(request => request.action === 'listMoments')
  assert.equal(reads.length, 4)
  for (const { payload } of reads) {
    assert.deepEqual(Object.keys(payload).sort(), ['coupleId', 'limit', 'recentPreview', 'recentPreviewOrder', 'skip', 'skipLatestOccurrence'])
    assert.equal(payload.skipLatestOccurrence, true)
  }
  console.log('第357轮 地点 2/2；单改名称、移除字段与旧普通回包均通过；每次读取 1 次摘要')
  page.onUnload()
}

async function verifyRecentCaptionBeforeCover() {
  const captions = ['在码头等日落', '沿着海堤找灯塔', '']
  const rows = captions.map((content, index) => ({
    id: `coast-${index}`, content, authorRole: 'B', momentDate: '2026-11-29',
    imageCount: 2, livePhotoCount: 0, hasVideo: false, hasVoice: false,
    coverSource: '/fixture-shared-coast.jpg',
  }))
  const { page, calls, navigations } = fixture({ throughCloud: true, moments: async () => rows })
  const cards = () => byClass(render(page.data), 'recent-card')
  function captionsAfterCover(phase) {
    const visible = cards().map(card => {
      const order = nodes(card)
      const media = byClass(card, 'recent-card__media')[0]
      const captions = byClass(card, 'recent-card__caption')
      assert.ok(media)
      assert.ok(captions.length <= 1)
      return captions.filter(caption => order.indexOf(caption) > order.indexOf(media)).map(text).join('')
    })
    console.log(`  ${phase}，封面下可读正文 ${visible.filter(Boolean).length}/2：${visible.map(label => label || '—').join(' / ')}`)
    return visible
  }

  await page.onLoad({})
  await page.onShow()
  await turn()
  const loading = captionsAfterCover('封面加载中')
  for (const card of cards()) dispatch(page, byClass(card, 'recent-card__image')[0], 'bindload')
  const ready = captionsAfterCover('封面已就绪')
  const target = cards().find(card => text(byClass(card, 'recent-card__caption')[0]) === captions[1])
  dispatch(page, byClass(target, 'recent-card__open')[0], 'catchtap')
  assert.deepEqual(navigations, ['/pages/moment-detail/moment-detail?id=coast-1'])
  assert.equal(calls.moments, 1)
  assert.equal(byClass(cards()[2], 'recent-card__caption').length, 0)
  assert.deepEqual([loading, ready], [captions, captions])
  page.onUnload()
}

async function verifyPublishedCardOpensDuringCoverResolution() {
  const previous = moment('round361-previous')
  const photo = 'cloud://fixture/round361-photo.jpg'
  const signing = deferred()
  let published
  const { page, application, pageStack, actions, navigations, calls, publishMoment } = fixture({
    realApp: true, throughCloud: true, realHomeView: true,
    moments: async () => ({ items: published ? [published, previous] : [previous], recentPreviewOrder: 'published' }),
    resolveCover: id => {
      assert.equal(id, photo)
      return signing.promise
    },
    detailCloud: async (action, payload) => {
      if (action === 'getPublishedMoment') return null
      if (action === 'validateMoment') return {}
      assert.equal(action, 'addMoment')
      return published = moment('round361-published', payload)
    },
  })
  const tree = () => render(page.data)
  const card = () => byClass(tree(), 'recent-card')[0]
  const open = () => byClass(card(), 'recent-card__open')[0]
  page.route = 'pages/home/home'
  pageStack.push(page)
  application.onShow({})
  try {
    await page.onLoad({})
    await page.onShow()
    assert.equal(card().attr['data-id'], previous.id)
    dispatch(page, loadingComposeEntry(page), 'bindtap')
    assert.deepEqual(navigations, ['/pages/compose/compose'])
    page.onHide()
    await publishMoment({ content: '刚发布的合成照片', images: [photo], location: null,
      momentDate: '2026-02-20', requestId: 'round361-request' })
    assert.equal(actions.filter(action => action === 'addMoment').length, 1)
    await page.onShow()
    assert.equal(calls.moments, 2)
    assert.equal(card().attr['data-id'], published.id)
    const pressed = open()
    const pressedCard = card()
    const loadingMedia = byClass(pressedCard, 'recent-card__media')[0]
    assertLoadingCover(loadingMedia)
    const initialToken = page.data.recent[0].coverToken
    signing.resolve('https://fixture.test/round361-photo.jpg')
    await turn()
    const image = byClass(card(), 'recent-card__image')[0]
    assert.ok(image)
    assert.notEqual(image.attr['data-token'], initialToken)
    dispatch(page, image, 'bindload')
    assert.equal(page.data.recent[0].coverState, '')
    dispatch(page, pressed, 'catchtap')
    const url = '/pages/moment-detail/moment-detail?id=round361-published'
    console.log(`  新卡已显示，封面版本 ${initialToken}→${image.attr['data-token']}，回执后原文点击导航 ${navigations.length - 1} 次`)
    assert.deepEqual(navigations.slice(1), [url], '封面状态更新不应吞掉同一条回忆的原文点击')
    dispatch(page, loadingMedia, 'catchtap')
    assert.deepEqual(navigations.slice(1), [url], '旧封面上的媒体事件仍受封面版本约束')
    dispatch(page, pressedCard, 'bindtap')
    dispatch(page, open(), 'catchtap')
    assert.deepEqual(navigations.slice(1), [url, url, url], '卡身与当前原文按钮仍打开同一条回忆')
  } finally {
    page.onUnload()
  }
}

async function verifyRecentPublicationOrder() {
  const createdAt = Date.parse('2026-12-01T09:00:00+08:00')
  const newerDays = Array.from({ length: 5 }, (_, index) => ({
    id: `nov-${index}`, momentDate: `2026-11-2${5 - index}`, createdAt: createdAt - (index + 1) * 1000,
    content: '十一月的回忆', authorRole: 'A', imageCount: 0, coverSource: '',
  }))
  const backdated = { ...newerDays[0], id: 'backdated', momentDate: '2021-05-03', createdAt, content: '刚补记的回忆' }
  const published = [backdated, ...newerDays.slice(0, 4)]
  const replies = [newerDays, { items: published, recentPreviewOrder: 'published' },
    new Error('offline'), { items: published, recentPreviewOrder: 'occurred' }]
  const { page, calls } = fixture({ throughCloud: true, realHomeView: true,
    clock: beijingClock('2026-12-01T12:00:00'), moments: async attempt => replies[attempt - 1] })
  const section = name => byClass(byClass(render(page.data), 'recent')[0], name)[0]
  const refresh = () => refreshRecent(page)
  const title = () => text(section('recent__title'))

  await page.onLoad({})
  await page.onShow()
  await turn()
  assert.equal(title(), '最近回忆')
  assert.equal(ids(page).includes('backdated'), false)
  await refresh()
  assert.equal(title(), '最近发布')
  assert.equal(ids(page)[0], 'backdated')
  assert.match(text(section('recent-card__date')), /^2021\.05\.03 · MON$/)
  await refresh()
  assert.equal(title(), '最近发布')
  assert.match(text(section('recent__error')), /暂时没刷新成功，轻触重试/)
  await refresh()
  assert.equal(title(), '最近回忆', '仅顺序标记改变时也更新标题')
  assert.equal(calls.moments, 4)
  console.log('  旧云漏补记 → 新云首卡为 2021.05.03；刷新失败保留原顺序，降级回包切换标题，共 4 次读取')
  page.onUnload()
}

async function verifyRecentBackfillBadge() {
  const beforeMidnight = Date.parse('2026-11-30T15:59:59Z')
  const afterMidnight = Date.parse('2026-11-30T16:00:00Z')
  const preview = (id, fields) => moment(id, { coverSource: '', ...fields })
  const ordinary = preview('same-beijing-day', { momentDate: '2026-12-01', createdAt: afterMidnight + 1, homeBackfill: false })
  const old = preview('backfill?&', { momentDate: '2021-05-03', createdAt: afterMidnight, homeBackfill: true })
  const midnight = preview('beijing-midnight', { momentDate: '2026-11-30', createdAt: afterMidnight, homeBackfill: true })
  const inferred = preview('normalized-legacy-day', { momentDate: '2026-11-30', createdAt: afterMidnight })
  const legacy = moment('legacy-no-explicit-day', { sortAt: afterMidnight, createdAt: beforeMidnight })
  const legacyTime = moment('legacy-time-only', { time: beforeMidnight })
  const published = [ordinary, old, midnight, inferred, legacy]
  const oldCloud = published.map(({ homeBackfill, ...row }) => row)
  const degraded = published.map(row => row === midnight ? { ...row, homeBackfill: false } : row)
  const invalid = [
    preview('invalid-calendar-day', { momentDate: '2026-02-30', createdAt: afterMidnight }),
    preview('unknown-date', { momentDate: '0000-00-00', createdAt: beforeMidnight }),
    ...['true', 1, null].map((homeBackfill, i) => preview(`invalid-badge-${i}`, {
      momentDate: old.momentDate, createdAt: afterMidnight, homeBackfill,
    })),
  ]
  const replies = [oldCloud, { items: published, recentPreviewOrder: 'published' },
    { items: degraded, recentPreviewOrder: 'occurred' }, { items: invalid, recentPreviewOrder: 'published' }, [legacyTime]]
  const { page, navigations } = fixture({ throughCloud: true, realHomeView: true,
    clock: beijingClock('2026-12-01T12:00:00'), moments: async attempt => replies[attempt - 1] })
  const tree = () => render(page.data)
  const cards = () => byClass(tree(), 'recent-card')
  const find = (card, part) => byClass(card, `recent-card__${part}`)[0]
  const refresh = () => refreshRecent(page)
  const check = (rows, markedIds) => {
    const rendered = cards()
    assert.deepEqual(rendered.map(card => card.attr['data-id']), rows.map(row => row.id))
    const marked = rendered.filter(card => find(card, 'backfill')).map(card => card.attr['data-id'])
    const announced = rendered.filter(card => /补记/.test(find(card, 'open').attr.ariaLabel)).map(card => card.attr['data-id'])
    console.log(`  编译卡片 ${rows.map(row => row.id).join('、')}，可见标识=${marked.join('、') || '无'}，可达提示=${announced.join('、') || '无'}`)
    assert.deepEqual(marked, markedIds, '只在发生日和北京时间发布日明确且不同时显示补记')
    assert.deepEqual(announced, markedIds)
    rendered.forEach((card, index) => {
      const isMarked = markedIds.includes(card.attr['data-id'])
      const date = text(find(card, 'date'))
      assert.equal(find(card, 'open').attr.ariaLabel,
        `查看回忆，${date}${isMarked ? '，补记，所示为发生日期' : ''}，我，第 ${index + 1} 条`)
      if (isMarked) {
        const badge = find(card, 'backfill')
        assert.equal(text(badge), '补记')
        assert.equal(badge.attr.ariaHidden, true)
      }
    })
  }

  try {
    await page.onShow()
    await turn()
    assert.match(text(find(cards()[1], 'date')), /^2021\.05\.03 · MON$/)
    assert.match(text(find(cards()[2], 'date')), /^2026\.11\.30 · MON$/)
    check(oldCloud, [])
    const legacyDate = text(find(cards()[4], 'date'))
    assert.match(legacyDate, /^2026\.12\.01 · TUE$/, '旧云完整记录仍可按 sortAt 展示日期')
    dispatch(page, find(cards()[1], 'open'), 'catchtap')
    assert.deepEqual(navigations, ['/pages/moment-detail/moment-detail?id=backfill%3F%26'])
    await refresh()
    check(published, [old.id, midnight.id])
    assert.match(text(find(cards()[3], 'date')), /^2026\.11\.30 · MON$/)
    await refresh()
    check(degraded, [old.id])
    assert.match(text(find(cards()[2], 'date')), /^2026\.11\.30 · MON$/, '只变补记字段也能移除标识')
    await refresh()
    check(invalid, [])
    assert.equal(text(find(cards()[1], 'date')), '日期未知')
    await refresh()
    check([legacyTime], [])
    assert.match(text(find(cards()[0], 'date')), /^2026\.11\.30 · MON$/, '旧云完整记录仍可按 time 展示日期')
  } finally {
    page.onUnload()
  }
}

async function verifyRecentFullDates() {
  const dates = ['2026-02-28', '2024-02-28', '2018-02-28', '0000-00-00']
  const rows = dates.map((momentDate, index) => ({
    id: `annual-photo-${index}`, momentDate, content: '固定机位再拍一张', authorRole: 'B',
    imageCount: 1, livePhotoCount: 0, hasVideo: false, hasVoice: false,
    coverSource: '/same-annual-photo.jpg',
  }))
  const { page, calls, navigations } = fixture({ throughCloud: true, realHomeView: true, moments: async () => rows })
  const cards = () => byClass(render(page.data), 'recent-card')
  const labelFor = card => text(byClass(card, 'recent-card__date')[0])

  await page.onLoad({})
  await page.onShow()
  await turn()
  const initial = cards().map(labelFor)
  const labelsWithYear = initial.filter(label => /^\d{4}\./.test(label)).length

  rows[2] = { ...rows[2], momentDate: '2007-02-28' } // Same month, day and weekday.
  await refreshRecent(page)
  const refreshed = cards().map(labelFor)
  console.log(`  年份可辨 ${labelsWithYear}/3；初读 ${initial.join(' / ')}；只改年份后 ${refreshed[2]}；最近记录读取 ${calls.moments} 次`)
  assert.deepEqual(Array.from(initial), ['2026.02.28 · SAT', '2024.02.28 · WED', '2018.02.28 · WED', '日期未知'])
  assert.deepEqual(Array.from(refreshed), [initial[0], initial[1], '2007.02.28 · WED', initial[3]])
  const target = cards().find(card => labelFor(card).startsWith('2007.'))
  const open = byClass(target, 'recent-card__open')[0]
  assert.match(markup, /class="recent-card__body recent-card__open"[^>]*aria-label="[^\"]*item\.dateLabel/)
  dispatch(page, open, 'catchtap')
  assert.deepEqual(navigations, ['/pages/moment-detail/moment-detail?id=annual-photo-2'])
  assert.equal(calls.moments, 2)
  page.onUnload()
}

function compileTimelineView() {
  const template = 'pages/moments/moments.wxml'
  const view = vm.createContext({ window: {}, console })
  vm.runInContext(execFileSync(compiler(), [template], { cwd: mini, encoding: 'utf8' }), view)
  return view.$gwx(template)
}

async function verifyHomeSwitchCompleteOnly() {
  const baseline = process.argv.includes('--round447-before')
  const requests = []
  const run = fixture({ switchTab: request => requests.push(request) })
  const { page, toasts } = run
  const open = () => dispatch(page, byClass(render(page.data), 'recent__more')[0], 'bindtap')
  try {
    await page.onShow()
    open()
    requests[0].complete()
    open()
    console.log(`  全部回忆空完成：提示 ${toasts.length} 次，原位重按后累计切页 ${requests.length} 次`)
    if (baseline) {
      assert.deepEqual(toasts, [])
      assert.equal(requests.length, 1)
      requests[0].fail()
      return
    }
    assert.deepEqual(toasts, ['未能打开全部回忆，请重试'])
    assert.equal(requests.length, 2)
    requests[0].success()
    requests[0].fail()
    assert.equal(page.data.navigating, true)
    requests[1].complete({ errMsg: 'switchTab:ok' })
    requests[1].fail()
    requests[1].complete()
    assert.equal(page.data.navigating, true)
    assert.equal(toasts.length, 1)
    page.onHide()
    const timeline = run.loadMomentsTimeline({
      listMomentsPage: async () => ({ items: [moment('after-complete')], total: 1, hasMore: false }),
      getOnThisDayMoments: async () => [],
    })
    try {
      await timeline.onShow()
      assert.ok(timeline.data.rows.some(row => row.key === 'after-complete'))
    } finally {
      timeline.onUnload()
    }
  } finally {
    page.onUnload()
  }
}

async function verifyRecentContributors() {
  const pair = {
    ...couple,
    memberA: { openid: 'fixture-a', nickname: '阿遥' },
    memberB: { openid: 'fixture-b', nickname: '小满' },
  }
  const rows = ['A', 'A', 'B', 'A', 'B'].map((authorRole, index) =>
    moment(`contributors-${index}`, { content: '沿河散步', authorRole }))
  const results = []
  for (const role of ['A', 'B']) {
    const session = { ...ready, couple: pair, role, openid: role === 'A' ? 'fixture-a' : 'fixture-b' }
    const { page, calls, navigations } = fixture({
      initial: { ...session, coupleId: pair.id }, bootstrap: async () => session,
      moments: async attempt => attempt === 1 ? rows : attempt === 2 ? rows.slice(0, 2) : rows.slice(0, 1),
    })
    const tree = () => render(page.data)
    const cards = () => byClass(tree(), 'recent-card')
    const heading = () => byClass(tree(), 'recent__heading')[0]
    const summary = () => text(byClass(heading(), 'recent__contributors')[0])
    const refresh = () => refreshRecent(page)
    await page.onLoad({})
    await page.onShow()

    const initial = summary()
    const authors = page.data.recent.map(card => card.authorLabel)
    const ownCards = authors.filter(author => author === pair[`member${role}`].nickname).length
    const controls = nodes(heading()).filter(node => node.tag === 'wx-button').length
    const target = cards()[role === 'A' ? 2 : 0]
    dispatch(page, byClass(target, 'recent-card__open')[0], 'catchtap')
    assert.deepEqual(navigations, [`/pages/moment-detail/moment-detail?id=${target.attr['data-id']}`])
    assert.equal(calls.moments, 1)
    assert.equal(byClass(heading(), 'recent__recap').length, 0)
    assert.equal(controls, 1)
    assert.deepEqual(cards().map(card => card.attr['data-id']), rows.map(row => row.id))

    await refresh()
    const refreshed = summary()
    await refresh()
    const single = summary()
    results.push([initial, refreshed, single])
    assert.equal(calls.moments, 3)
    const readings = [initial, refreshed].filter(Boolean).length
    console.log(`  ${role} 端：区头可辨双方条数=${readings}/2；五张卡逐卡数=${ownCards}/${authors.length - ownCards}；区头=${initial || '无'} → ${refreshed || '无'} → ${single || '无'}；区头按钮=${controls}，最近记录读取=${calls.moments}，目标详情导航=${navigations.length}`)
    page.onUnload()
  }
  assert.deepEqual(results, [
    ['', '', ''],
    ['', '', ''],
  ])
}

function partnerRecentBatch(firstRole) {
  const otherRole = firstRole === 'A' ? 'B' : 'A'
  return [firstRole, firstRole, otherRole, firstRole, otherRole].map((authorRole, index) =>
    moment(`partner-recent-${firstRole}-${index}?&`, { authorRole, momentDate: `2026-02-${20 - index}` }))
}

async function verifyOwnRecentPublishedRoundTrip() {
  const partnerRows = partnerRecentBatch('A').filter(row => row.authorRole === 'A')
  const original = moment('round472-previous', { momentDate: '2026-01-15' })
  let published
  let rows = [original]
  let order = 'published'
  const requests = []
  let detailReads = 0
  const run = fixture({
    realApp: true, throughCloud: true, realHomeView: true, allowHomeCache: false,
    moments: async () => ({ items: rows, recentPreviewOrder: order }),
    navigate: options => requests.push(options),
    detailCloud(action, payload) {
      if (action === 'getPublishedMoment') return null
      if (action === 'validateMoment') return {}
      if (action === 'addMoment') return published = moment('round472-own-backfill', payload)
      assert.equal(payload.momentId, published.id)
      if (action === 'getMoment') { detailReads++; return published }
      if (action === 'getMomentLikes') return { likedByMe: false, likeCount: 0 }
      if (action === 'getMomentNeighbors') return { prevId: '', nextId: '', index: 1, total: 1 }
      if (action === 'listCommentsPage') return { items: [], nextCursor: null }
      assert.fail(`unexpected detail action ${action}`)
    },
  })
  const { page, application, pageStack, actions, calls } = run
  const tree = () => render(page.data)
  const find = name => byClass(tree(), name)[0]
  const refresh = () => refreshRecent(page)
  page.route = 'pages/home/home'
  pageStack.push(page)
  application.onShow({})
  try {
    await page.onLoad({})
    await page.onShow()
    dispatch(page, loadingComposeEntry(page), 'bindtap')
    assert.equal(requests[0].url, '/pages/compose/compose')
    requests[0].success({ errMsg: 'navigateTo:ok' })
    page.onHide()
    await run.publishMoment({ content: '刚补记的旧日散步', momentDate: '2021-04-03',
      images: [], location: null, requestId: 'round472-publish' })
    rows = [...partnerRows.slice(0, 2), published, original]
    await page.onShow()
    const cards = byClass(tree(), 'recent-card')
    const ownIndex = cards.findIndex(card => card.attr['data-id'] === published.id)
    const listReads = calls.moments
    assert.equal(ownIndex, 2)
    const scroller = find('recent__scroller')
    page[scroller.attr.bindscroll]({ detail: { scrollLeft: 280 } })
    dispatch(page, byClass(cards[ownIndex], 'recent-card__open')[0], 'catchtap')
    const expectedUrl = `/pages/moment-detail/moment-detail?id=${published.id}`
    assert.equal(requests[1].url, expectedUrl)
    assert.equal(calls.moments, listReads)
    assert.equal(detailReads, 0)
    requests[1].success({ errMsg: 'navigateTo:ok' })
    page.onHide()
    const { detail } = run.loadMomentDetail(new EventEmitter())
    await Promise.all([detail.onLoad({ id: published.id }), detail.onShow()])
    assert.match(text(compileDetailTemplate()(detail.data)), /刚补记的旧日散步/)
    detail.onUnload()
    rows = [partnerRows[2], ...rows]
    await page.onShow()
    assert.equal(find('recent__scroller').attr.scrollIntoView, 'home-recent-card-3')
    assert.equal(calls.moments, listReads + 1)
    assert.equal(detailReads, 1)
    assert.equal(actions.filter(action => action === 'addMoment').length, 1)
    order = 'occurred'
    await refresh()
    assert.equal(page.data.recentOrder, 'occurred')
    order = 'published'
    await refresh()
    assert.equal(page.data.recentOrder, 'published')
    assert.equal(byClass(tree(), 'recent__partner-latest').length, 0)
  } finally {
    page.onUnload()
  }
}

async function verifyPartnerShortcutReturnAfterReorder() {
  let rows = partnerRecentBatch('B')
  const featured = rows[2]
  const requests = []
  const { page, calls } = fixture({ throughCloud: true, allowHomeCache: false,
    moments: async () => rows, navigate: options => requests.push(options) })
  const find = name => byClass(render(page.data), name)[0]
  try {
    await page.onLoad({})
    await page.onShow()
    dispatch(page, byClass(byClass(render(page.data), 'recent-card')[2], 'recent-card__open')[0], 'catchtap')
    assert.equal(requests[0].url, `/pages/moment-detail/moment-detail?id=${encodeURIComponent(featured.id)}`)
    requests[0].success({ errMsg: 'navigateTo:ok' })
    page.onHide()
    rows = [moment('round472-new-update'), ...rows.slice(0, 4)]
    await page.onShow()
    const destination = find('recent__scroller').attr.scrollIntoView
    console.log(`  伴侣原文返回：原卡第 3→4，原生定位 ${destination || '无'}，首页列表共读 ${calls.moments} 次`)
    assert.equal(destination, 'home-recent-card-3')
    assert.equal(calls.moments, 2)
  } finally {
    page.onUnload()
  }
}

async function verifyPartnerRecentShortcut() {
  const observed = []
  for (const firstRole of ['A', 'B']) {
    const rows = partnerRecentBatch(firstRole)
    for (const role of ['A', 'B']) {
      const session = { ...ready, role, openid: `fixture-${role}` }
      const requests = []
      const { page, actions, storage, calls, navigations } = fixture({
        throughCloud: true, initial: { ...session, coupleId: couple.id }, bootstrap: async () => session,
        moments: async () => rows,
        navigate(options) { requests.push(options); options.complete() },
      })
      await page.onLoad({})
      await page.onShow()
      const tree = render(page.data)
      const cards = byClass(tree, 'recent-card')
      assert.deepEqual(cards.map(card => card.attr['data-id']), rows.map(row => row.id))
      const targetIndex = role === firstRole ? 2 : 0
      const cardOpen = byClass(cards[targetIndex], 'recent-card__open')[0]
      const url = `/pages/moment-detail/moment-detail?id=${encodeURIComponent(rows[targetIndex].id)}`
      assert.equal(cardOpen.attr['data-id'], rows[targetIndex].id)
      const heading = byClass(tree, 'recent__heading')[0]
      assert.equal(byClass(heading, 'recent__contributors').length, 0)
      const shortcuts = byClass(heading, 'recent__partner-latest')
      observed.push(shortcuts.length)
      const beforeActions = actions.slice()
      const beforeStorage = [...storage]
      dispatch(page, cardOpen, 'catchtap')
      assert.deepEqual(navigations, [url])
      assert.deepEqual(actions, beforeActions)
      assert.deepEqual([...storage], beforeStorage)
      assert.equal(calls.moments, 1)
      page.onUnload()
    }
  }
  assert.deepEqual(observed, [0, 0, 0, 0])
}

async function verifyHomeDraftDate() {
  const feed = deferred()
  const { page, storage, actions, navigations } = fixture({
    realApp: true, throughCloud: true, moments: () => feed.promise,
    navigate(options) { options.success(); options.complete() },
  })
  const draft = savedNewDraft({ momentDate: '2024-02-29', ownerOpenid: ready.openid })
  const visibleDate = () => text(byClass(render(page.data), 'memory-prompt__sub')[0])
  const entry = homeComposeEntry(page)
  storage.set(newDraftKey, draft)
  await page.onLoad({})
  const showing = page.onShow()
  await turn()
  const duringLoad = visibleDate()
  feed.resolve([])
  await showing
  const afterLoad = visibleDate()
  const label = entry.label()
  assert.equal(text(byClass(render(page.data), 'memory-prompt__preview')[0]), draft.content)
  entry.tap()
  assert.deepEqual(navigations, [resumeDraftUrl(draft)])
  const before = actions.length
  page.onHide()
  storage.set(newDraftKey, { ...draft, momentDate: '2025-03-01' })
  await page.onShow()
  const afterEdit = visibleDate()
  page.onHide()
  storage.set(newDraftKey, { ...draft, momentDate: '2025-02-29' })
  await page.onShow()
  const invalid = visibleDate()
  assert.equal(entry.action(), '继续未发布的草稿')
  page.onHide()
  storage.delete(newDraftKey)
  await page.onShow()
  assert.equal(entry.action(), '记第一条回忆')
  assert.equal(visibleDate(), '', '没有草稿时只显示新建记录入口')
  assert.equal(actions.length - before, 0)
  console.log(`  加载中、空列表、只改日期：${[duringLoad, afterLoad, afterEdit].join(' / ')}`)
  assert.deepEqual([duringLoad, afterLoad, afterEdit, invalid], [
    '回忆日期 2024-02-29', '回忆日期 2024-02-29', '回忆日期 2025-03-01', '未写完的一页',
  ])
  assert.equal(label, `继续草稿，回忆日期 2024-02-29，${draft.content}`)
  page.onUnload()
}

async function verifySameDayDraftLocations() {
  const slot = `${accountDraftKey(newDraftKey)}:draft:location`
  const reads = []
  let active = ready
  const { page, storage, actions, navigations } = fixture({ throughCloud: true,
    bootstrap: async () => active, draftIO: { onRead: key => reads.push(key) },
    navigate(options) { options.success(); options.complete() } })
  const name = '合成公园'
  const firstAddress = '东门，' + '合成长地址'.repeat(20)
  const shared = { name, latitude: 30, longitude: 120 }
  const first = savedNewDraft({ ownerOpenid: ready.openid, images: ['cloud://fixture/shared.jpg'],
    content: '同一段合成正文', location: name, locationFull: { ...shared, address: firstAddress } })
  const second = { ...first, requestId: 'location-extra', locationFull: { ...shared, address: '西门' } }
  const cards = () => byClass(render(page.data), 'memory-prompt')
    .filter(card => byClass(card, 'memory-prompt__preview').length)
  const locations = () => byClass(render(page.data), 'memory-prompt__location').map(text)
  const card = binding => byClass(render(page.data), 'memory-prompt').find(node => node.attr.bindtap === binding)
  const draftEntries = () => [...storage].filter(([key]) => key.startsWith('OURS_DRAFT_V2_'))
  try {
    await page.onLoad({})
    storage.set(newDraftKey, first)
    storage.set(slot, second)
    const saved = structuredClone(draftEntries())
    const cloudBefore = actions.length
    reads.length = 0
    await page.onShow()
    assert.equal(cards().length, 1, '收拢时只显示首份草稿')
    expandHomeDrafts(page)
    assert.equal(cards().length, 2)
    for (const className of ['sub', 'preview', 'attachment']) {
      assert.equal(...cards().map(node => text(byClass(node, `memory-prompt__${className}`)[0])))
    }
    assert.deepEqual(reads, [accountDraftKey(newDraftKey), newDraftKey, draftIndexKey(), draftIndexKey(), slot])
    assert.deepEqual(draftEntries(), saved)
    console.log(`  编译首页地点 ${locations().length}/2，草稿读取 ${reads.length}，云动作 ${actions.length - cloudBefore}`)
    assert.equal(actions.length - cloudBefore, 3)
    for (const [binding, address, url] of [['onTapCompose', firstAddress, resumeDraftUrl(first)],
      ['onTapAdditionalDraft', '西门', `${composeUrl}?draftId=location&draftRequest=location-extra`]]) {
      expandHomeDrafts(page)
      const entry = card(binding)
      const location = `地点 ${name} · ${address}`
      assert.equal(text(byClass(entry, 'memory-prompt__location')[0]), location)
      assert.equal(entry.attr.ariaLabel, `继续草稿，回忆日期 ${first.momentDate}，照片，${location}，${first.content}`)
      const before = navigations.length
      dispatch(page, entry, 'bindtap')
      assert.deepEqual(navigations.slice(before), [url])
      page.onHide()
      assert.deepEqual(locations(), [])
      await page.onShow()
    }
    page.onHide()
    assert.deepEqual(locations(), [])
    storage.set(newDraftKey, { ...first, ownerOpenid: undefined })
    storage.set(slot, { ...second, pendingResult: true })
    await page.onShow()
    assert.deepEqual(locations(), [])
    assert.equal(card('onTapCompose').attr.ariaLabel, `继续草稿，回忆日期 ${first.momentDate}，照片`)
    expandHomeDrafts(page)
    dispatch(page, card('onTapAdditionalDraft'), 'bindtap')
    assert.equal(navigations.at(-1), `${composeUrl}?draftId=location&confirmRequest=location-extra`)
    for (const special of [{ publishCorrection: second.locationFull }, { publishDeleted: true }, { existingMomentId: 'fixture' }]) {
      storage.set(newDraftKey, { ...first, ...special })
      storage.set(slot, { ...second, ...special })
      await page.onShow()
      assert.deepEqual(locations(), [])
    }
    storage.delete(draftIndexKey())
    storage.set(newDraftKey, first)
    storage.set(slot, { ...second, ownerOpenid: undefined })
    await page.onShow()
    assert.deepEqual(locations(), [`地点 ${name}`])
    const verification = deferred()
    active = verification.promise
    const switching = page.onPullDownRefresh()
    assert.deepEqual(locations(), [], '身份重新核实期间立即隐藏地点')
    verification.resolve({ ...ready, openid: 'round356-other-account' })
    await switching
    assert.deepEqual(locations(), [])
    active = { ...ready, couple: { ...ready.couple, id: 'round356-other-space' } }
    await page.onPullDownRefresh()
    assert.deepEqual(locations(), [])
  } finally {
    page.onUnload()
  }
}

async function verifyHomeDraftAccessiblePreviews() {
  const slot = `${accountDraftKey(newDraftKey)}:draft:round365-extra`
  const { page, storage, navigations } = fixture({ throughCloud: true,
    navigate(options) { options.success(); options.complete() },
  })
  const location = '合成公园'
  const shared = { ownerOpenid: ready.openid, images: ['cloud://fixture/shared.jpg'], location,
    locationFull: { name: location, latitude: 30, longitude: 120 } }
  const primary = savedNewDraft({ ...shared, content: '清晨散步' })
  const extra = savedNewDraft({ ...shared, content: '傍晚看鸟', requestId: 'round365-extra-request' })
  storage.set(newDraftKey, primary)
  storage.set(slot, extra)
  const cards = () => byClass(render(page.data), 'memory-prompt')
  const card = binding => cards().find(node => node.attr.bindtap === binding)
  const entries = [
    ['onTapCompose', primary, resumeDraftUrl(primary)],
    ['onTapAdditionalDraft', extra, `${composeUrl}?draftId=round365-extra&draftRequest=${extra.requestId}`],
  ]
  try {
    await page.onLoad({})
    await page.onShow()
    expandHomeDrafts(page)
    const labels = entries.map(([binding, draft]) => {
      const node = card(binding)
      assert.equal(text(byClass(node, 'memory-prompt__sub')[0]), `回忆日期 ${draft.momentDate}`)
      assert.equal(text(byClass(node, 'memory-prompt__attachment')[0]), '照片')
      assert.equal(text(byClass(node, 'memory-prompt__location')[0]), `地点 ${location}`)
      assert.equal(text(byClass(node, 'memory-prompt__preview')[0]), draft.content)
      return node.attr.ariaLabel
    })
    console.log(`  同日、同附件、同地点草稿的编译按钮名称 ${new Set(labels).size}/2`)
    assert.deepEqual(labels, entries.map(([, draft]) =>
      `继续草稿，回忆日期 ${draft.momentDate}，照片，地点 ${location}，${draft.content}`))
    for (const [binding, , url] of entries) {
      expandHomeDrafts(page)
      const before = navigations.length
      dispatch(page, card(binding), 'bindtap')
      assert.deepEqual(navigations.slice(before), [url])
      page.onHide()
      assert.ok(cards().every(node => !entries.some(([, draft]) => node.attr.ariaLabel?.includes(draft.content))))
      await page.onShow()
    }
    page.onHide()
    storage.set(slot, { ...extra, pendingResult: true })
    await page.onShow()
    expandHomeDrafts(page)
    const confirmation = card('onTapAdditionalDraft')
    assert.match(confirmation.attr.ariaLabel, /^确认发布结果，回忆日期 /)
    assert.ok(!confirmation.attr.ariaLabel.includes(extra.content))
    assert.ok(!confirmation.attr.ariaLabel.includes(location))
    dispatch(page, confirmation, 'bindtap')
    assert.equal(navigations.at(-1), `${composeUrl}?draftId=round365-extra&confirmRequest=${extra.requestId}`)
  } finally {
    page.onUnload()
  }
}

async function verifySameDayDraftPreviews() {
  const photo = 'cloud://fixture/kept.jpg'
  const slot = `${accountDraftKey(newDraftKey)}:draft:extra`
  let active = ready
  const run = fixture({ throughCloud: true, bootstrap: async () => active,
    navigate(options) { options.success(); options.complete() } })
  const { page, storage, navigations, loadComposePage } = run
  const first = savedNewDraft({ ownerOpenid: ready.openid, images: [photo], content: '第一份\n 公园  ' + '👨‍👩‍👧'.repeat(29) })
  const second = savedNewDraft({ ownerOpenid: ready.openid, images: [photo], requestId: 'extra', content: '第二份\t河边' })
  storage.set(newDraftKey, first)
  storage.set(slot, second)
  const stored = structuredClone([...storage])
  const cards = () => byClass(render(page.data), 'memory-prompt').filter(card => byClass(card, 'memory-prompt__preview').length)
  const previews = () => cards().map(card => text(byClass(card, 'memory-prompt__preview')[0])).sort()
  await page.onLoad({})
  await page.onShow()
  expandHomeDrafts(page)
  assert.deepEqual(previews(), ['第一份 公园 ' + '👨‍👩‍👧'.repeat(21) + '…', '第二份 河边'])
  assert.ok(cards().every(card => text(byClass(card, 'memory-prompt__attachment')[0]) === '照片'))
  for (const [binding, expected, url] of [['onTapCompose', first, resumeDraftUrl(first)], ['onTapAdditionalDraft', second, `${composeUrl}?draftId=extra&draftRequest=extra`]]) {
    expandHomeDrafts(page)
    const card = cards().find(node => node.attr.bindtap === binding)
    assert.ok(card)
    dispatch(page, card, 'bindtap')
    assert.equal(navigations.at(-1), url)
    page.onHide()
    const compose = loadComposePage()
    await compose.onLoad(Object.fromEntries(new URL(url, 'https://fixture.test').searchParams))
    assert.equal(compose.requestId, expected.requestId)
    assert.equal(compose.data.content, expected.content)
    assert.deepEqual([...compose.data.images], expected.images)
    await page.onShow()
  }
  assert.deepEqual([...storage].filter(([key]) => key.startsWith('OURS_DRAFT_V2_')), stored)
  page.onHide()
  storage.set(slot, { ...second, pendingResult: true })
  storage.set(newDraftKey, { ...first, content: ' \n ' })
  await page.onShow()
  expandHomeDrafts(page)
  assert.deepEqual(previews(), [])
  assert.ok(byClass(render(page.data), 'memory-prompt').some(card => text(card).includes('有一页回忆正在路上')))
  page.onHide()
  active = { ...ready, openid: 'other-preview-owner' }
  await page.onShow()
  assert.deepEqual(previews(), [])
  page.onUnload()
}

async function verifyHomeDraftAttachmentSummary() {
  const date = '2024-02-29'
  const image = '/fixture-draft-photo.jpg'
  const secondImage = '/fixture-draft-second-photo.jpg'
  const recording = '/fixture-draft-voice.mp3'
  const examples = [
    { name: '文字', label: '', fields: { content: '稍后继续写的合成文字\n' + '长正文'.repeat(18) + '末段仅保存在本机' } },
    { name: '照片', label: '照片', fields: { content: '', images: [image] } },
    { name: '语音', label: '语音', fields: { content: '', voice: { path: recording, duration: 4 } } },
    { name: '多图', label: '2 张照片',
      fields: { content: '', images: [image, secondImage] } },
  ]
  const observed = []
  for (const [index, { name, label, fields }] of examples.entries()) {
    const draft = savedNewDraft({ ...fields, requestId: `round265-${index}`, momentDate: date, ownerOpenid: ready.openid })
    const slot = index === 2 ? accountDraftKey(newDraftKey) : newDraftKey
    const localValues = [draft.content, '末段仅保存在本机', image, secondImage, recording, draft.requestId].filter(Boolean)
    const assertLocal = (value, message) => {
      const serialized = JSON.stringify(value)
      assert.ok(localValues.every(local => !serialized.includes(local)), message)
    }
    const labels = []
    for (const hasRecent of [false, true]) {
      const feed = deferred()
      const reads = []
      const { page, storage, patches, actions, navigations, loadComposePage } = fixture({
        throughCloud: true, moments: () => feed.promise,
        draftIO: { files: new Set([image, secondImage, recording]), onRead: key => reads.push(key) },
        onCloudRequest: request => assertLocal(request, '云请求不携带本机草稿内容'),
        navigate(options) { options.success(); options.complete() },
      })
      storage.set(slot, draft)
      const inspect = placement => {
        const tree = render(page.data)
        const [card] = byClass(tree, 'home-drafts__entry')
        const recent = byClass(tree, 'recent')[0]
        const contentClass = placement === '空列表' ? 'recent__empty' : placement === '加载中' ? 'recent__skeleton' : 'recent-card'
        const recentContent = byClass(recent, contentClass)[0]
        const order = nodes(tree)
        assert.ok(recentContent && card && order.indexOf(recentContent) < order.indexOf(card))
        assert.equal(newComposeEntry(tree)?.attr.ariaLabel, placement === '加载中' ? undefined : '记录一条回忆')
        assert.equal(text(byClass(card, 'memory-prompt__sub')[0]), `回忆日期 ${date}`)
        assert.equal(text(byClass(card, 'memory-prompt__title')[0]), '继续未发布的草稿')
        const actual = text(byClass(card, 'memory-prompt__attachment')[0])
        const preview = text(byClass(card, 'memory-prompt__preview')[0])
        assert.equal(card.attr.ariaLabel, `继续草稿，回忆日期 ${date}${actual ? `，${actual}` : ''}${preview ? `，${preview}` : ''}`)
        assertLocal(card, '卡片不包含完整正文或媒体路径')
        assertLocal(patches, '首页页面数据不提交完整正文、媒体路径或稿件编号')
        return { card, actual, placement }
      }

      await page.onLoad({})
      const showing = page.onShow()
      await turn()
      const loading = inspect('加载中')
      feed.resolve(hasRecent ? [moment('round265-recent')] : [])
      await showing
      const loaded = inspect(hasRecent ? '有记录' : '空列表')
      const taken = hasRecent ? [loaded] : [loading, loaded]
      labels.push(...taken.map(({ actual, placement }) => `${placement}=${actual || '—'}`))
      observed.push(...taken.map(({ actual }) => [actual, label]))
      assert.deepEqual(reads, slot === newDraftKey
        ? [accountDraftKey(newDraftKey), newDraftKey, draftIndexKey(), draftIndexKey()]
        : [slot, draftIndexKey(), draftIndexKey()])
      assert.deepEqual(actions, ['bootstrap', 'listMoments', 'getNextAnniversary'])
      dispatch(page, index === 0 && !hasRecent ? loading.card : loaded.card, 'bindtap')
      assert.deepEqual(navigations, [resumeDraftUrl(draft)])
      page.onHide()
      const compose = loadComposePage()
      const opening = compose.onLoad({ draftRequest: draft.requestId })
      compose.onShow()
      await opening
      assert.equal(compose.requestId, draft.requestId)
      assert.equal(compose.data.content, draft.content)
      assert.equal(compose.data.momentDate, date)
      assert.deepEqual(Array.from(compose.data.images), draft.images)
      assert.equal(compose.data.voice?.path, draft.voice?.path)
      assert.deepEqual(storage.get(slot), draft)
      assert.deepEqual(actions, ['bootstrap', 'listMoments', 'getNextAnniversary'])
      page.onUnload()
    }
    console.log(`  ${name}同日稿 ${date}：${labels.join(' / ')}，每次点击进原稿 1 次，首页云调用 3 次`)
  }
  assert.deepEqual(observed.map(([actual]) => actual), observed.map(([, expected]) => expected))
}

function renderedDraftAttachment(page) {
  return text(byClass(render(page.data), 'memory-prompt__attachment')[0])
}

async function verifyHomeDraftAttachmentCold() {
  const image = '/fixture-cold-photo.jpg'
  const draft = savedNewDraft({ images: [image] })
  const connection = deferred()
  const clock = beijingClock()
  const reads = []
  const { page, storage, actions, patches } = fixture({
    throughCloud: true, clock,
    bootstrap: attempt => attempt <= 2 ? connection.promise : Promise.resolve(ready),
    draftIO: { files: new Set([image]), onRead: key => reads.push(key) },
  })
  storage.set(newDraftKey, draft)
  const showing = page.onShow()
  await turn()
  assert.deepEqual(actions, ['bootstrap'])
  assert.deepEqual(reads, [], '冷态核验进行中不读草稿')
  assert.equal(renderedDraftAttachment(page), '')
  connection.reject(new Error('fixture offline'))
  await turn()
  clock.advanceTo('2026-02-20T12:00:00.400')
  await showing
  assert.equal(homeComposeEntry(page).label(), `继续草稿，回忆日期 ${draft.momentDate}`)
  assert.equal(renderedDraftAttachment(page), '')
  assert.ok(!patches.some(patch => patch.draftAttachment))
  assert.deepEqual(reads, [accountDraftKey(newDraftKey), newDraftKey])

  await page.onRetrySession()
  assert.equal(renderedDraftAttachment(page), '照片', '已有会话重试确认当前空间后可显示固定类型')
  assert.equal(text(byClass(render(page.data), 'memory-prompt__preview')[0]), '', '核验会话不会为历史稿补上所有权')
  assert.ok(!text(render(page.data)).includes(draft.content))
  assert.equal(homeComposeEntry(page).label(), `继续草稿，回忆日期 ${draft.momentDate}，照片`)
  assert.deepEqual(storage.get(newDraftKey), draft)
  assert.equal(actions.filter(action => action === 'bootstrap').length, 3)
  console.log('  冷态核验中 / 失败 / 重试成功：— / — / 照片')
  page.onUnload()
}

async function verifyHomeDraftAttachmentScope() {
  const image = '/fixture-scoped-photo.jpg'
  const recording = '/fixture-scoped-voice.mp3'
  const video = '/fixture-scoped-video.mp4'
  const old = savedNewDraft({ images: [image] })
  const nextAccount = { ...ready, openid: 'round265-next' }
  const nextSpace = { ...nextAccount, couple: { ...couple, id: 'round265-space' } }
  const nextDraft = savedNewDraft({ requestId: 'round265-next-voice', content: '', voice: { path: recording }, ownerOpenid: nextAccount.openid })
  const nextSlot = accountDraftKey(newDraftKey, nextAccount.openid)
  const spaceSlot = 'OURS_DRAFT_V2_round265-space_B_new'
  const clock = beijingClock()
  let bootstrap = Promise.resolve(ready)
  const reads = []
  const { page, application, pageStack, storage, patches, actions } = fixture({
    realApp: true, throughCloud: true, clock, bootstrap: () => bootstrap,
    draftIO: { files: new Set([image, recording, video]), onRead: key => reads.push(key) },
  })
  page.route = 'pages/home/home'
  pageStack.push(page)
  storage.set(newDraftKey, old)
  storage.set(spaceSlot, savedNewDraft({ requestId: 'round265-next-video', content: '', video, ownerOpenid: nextAccount.openid }))
  await page.onShow()
  assert.equal(renderedDraftAttachment(page), '照片')

  const connection = deferred()
  bootstrap = connection.promise
  const before = reads.length
  const forced = page.onPullDownRefresh()
  assert.equal(renderedDraftAttachment(page), '', '开始身份重核即撤下当前标签')
  await turn()
  assert.deepEqual(reads.slice(before), [])
  connection.resolve(nextAccount)
  await forced
  assert.equal(homeComposeEntry(page).action(), '记第一条回忆')
  assert.equal(renderedDraftAttachment(page), '', '同空间同角色换号后兼容槽旧稿不显示类型')
  assert.deepEqual(reads.slice(before), [nextSlot, newDraftKey,
    draftIndexKey(couple.id, ready.role, nextAccount.openid), draftIndexKey(couple.id, ready.role, nextAccount.openid)])

  storage.set(nextSlot, nextDraft)
  await page.onPullDownRefresh()
  assert.equal(renderedDraftAttachment(page), '语音')
  const beforeForegroundSwitch = actions.length
  const invite = deferred()
  bootstrap = invite.promise
  const foreground = application.onShow({ query: { inviteToken: 'fixture-round265-invite' } })
  assert.equal(renderedDraftAttachment(page), '', '应用处理前台邀请前立即撤下旧空间标签')
  invite.resolve(nextSpace)
  await foreground
  assert.equal(renderedDraftAttachment(page), '')
  assert.deepEqual(actions.slice(beforeForegroundSwitch), ['bootstrap'])
  const beforeSpace = reads.length
  await page.onPullDownRefresh()
  assert.deepEqual(reads.slice(beforeSpace), [accountDraftKey(spaceSlot, nextAccount.openid), spaceSlot,
    draftIndexKey(nextSpace.couple.id, nextAccount.role, nextAccount.openid), draftIndexKey(nextSpace.couple.id, nextAccount.role, nextAccount.openid)])
  assert.equal(renderedDraftAttachment(page), '视频')
  page.onHide()
  assert.equal(renderedDraftAttachment(page), '')
  const disconnect = deferred()
  bootstrap = disconnect.promise
  const returning = page.onPullDownRefresh()
  await turn()
  disconnect.reject(new Error('fixture reconnect failed'))
  await turn()
  clock.advanceTo('2026-02-20T12:00:00.400')
  await returning
  assert.equal(renderedDraftAttachment(page), '', '曾确认过的会话在本次校验失败时也隐藏类型')
  assert.equal(text(byClass(render(page.data), 'memory-prompt__preview')[0]), '', '会话失败不能显示预览')
  assert.deepEqual(storage.get(newDraftKey), old)
  console.log('  同角色换号 / 新账号自己的稿 / 前台邀请核验 / 新空间稿 / 会话重核失败：— / 语音 / — / 视频 / —')
  page.onUnload()
}

async function verifyHomeDraftAttachmentChanges() {
  const image = '/fixture-attachment.jpg'
  const clip = '/fixture-attachment-live.mp4'
  const recording = '/fixture-attachment.mp3'
  const files = new Set([image, clip, recording])
  const { page, storage, patches, actions } = fixture({ realApp: true, throughCloud: true, draftIO: { files } })
  const draft = savedNewDraft({ images: [image], ownerOpenid: ready.openid })
  storage.set(newDraftKey, draft)
  await page.onLoad({})
  await page.onShow()
  assert.equal(renderedDraftAttachment(page), '照片')
  const before = actions.length
  storage.set(newDraftKey, { ...draft, images: [], livePhotos: [{ cover: image, video: clip }], voiceCandidate: { path: recording } })
  await page.onShow()
  assert.equal(renderedDraftAttachment(page), '实况 · 语音', '日期与续写状态相同也更新类型')
  files.delete(clip)
  files.delete(recording)
  const beforeExpiry = patches.length
  await page.onShow()
  assert.equal(renderedDraftAttachment(page), '有附件已失效', '已失效的实况和语音不再作为可用类型列出')
  assert.deepEqual(patches.slice(beforeExpiry).filter(patch => Object.hasOwn(patch, 'draftAttachment')),
    [{ draftAttachment: '有附件已失效', draftPreview: draft.content }])
  assert.equal(homeComposeEntry(page).label(), `继续草稿，回忆日期 ${draft.momentDate}，有附件已失效，${draft.content}`)
  storage.delete(newDraftKey)
  await page.onShow()
  assert.equal(renderedDraftAttachment(page), '')
  assert.equal(homeComposeEntry(page).action(), '记第一条回忆')
  assert.deepEqual(actions.slice(before), [])
  console.log('  同日附件替换 / 文件失效 / 清除草稿：实况 · 语音 / 有附件已失效 / —，返页新增云调用 0 次')
  page.onUnload()
}

async function verifyReturnToNewestRecent() {
  const rows = Array.from({ length: 5 }, (_, index) => moment(`recent-scroll-${index}`, {
    momentDate: `2026-02-${20 - index}`, content: '沿河散步',
  }))
  const { page, calls, navigations, patches } = fixture({ throughCloud: true, moments: async () => rows })
  const tree = () => render(page.data)
  const scroller = () => byClass(tree(), 'recent__scroller')[0]
  const cards = () => byClass(scroller(), 'recent-card')
  const returnButton = () => byClass(tree(), 'recent__return')[0]
  const scroll = scrollLeft => {
    const handler = page[scroller().attr.bindscroll]
    handler?.call(page, { detail: { scrollLeft } })
  }

  await page.onLoad({})
  await page.onShow()
  assert.equal(returnButton(), undefined)
  scroll(800)
  const available = Number(Boolean(returnButton()))
  console.log(`  五条记录，横滑后可直接返回最新的入口 ${available} 个；首页列表读取 ${calls.moments} 次`)
  assert.equal(available, 1)
  assert.equal(text(returnButton()), '回到最新')
  assert.equal(scroller().attr.scrollWithAnimation, false)
  const beforeScroll = patches.length
  scroll(790)
  scroll(780)
  assert.equal(patches.length, beforeScroll, '横滑期间位置状态不变时无需提交页面数据')
  dispatch(page, returnButton(), 'bindtap')
  assert.equal(returnButton().attr.disabled, true)
  assert.equal(scroller().attr.scrollWithAnimation, true)
  assert.equal(scroller().attr.scrollIntoView, byClass(tree(), 'recent__track')[0].attr.id)
  assert.notEqual(scroller().attr.scrollIntoView, cards()[0].attr.id, '回到含左侧留白的列表起点')
  assert.ok(cards()[0].attr.id)
  assert.equal(cards()[0].attr['data-id'], rows[0].id)
  assert.deepEqual(navigations, [])
  assert.equal(calls.moments, 1)

  scroll(0)
  assert.equal(returnButton(), undefined)
  assert.ok(!scroller().attr.scrollIntoView)
  scroll(800)
  rows.unshift(moment('recent-scroll-new', { momentDate: '2026-02-21', content: '沿河散步' }))
  rows.pop()
  await refreshRecent(page)
  assert.ok(!scroller().attr.scrollIntoView, '刷新列表保留当前横滑位置')
  dispatch(page, returnButton(), 'bindtap')
  assert.equal(scroller().attr.scrollIntoView, byClass(tree(), 'recent__track')[0].attr.id)
  assert.equal(cards()[0].attr['data-id'], 'recent-scroll-new')
  scroll(0)
  dispatch(page, byClass(cards()[0], 'recent-card__open')[0], 'catchtap')
  assert.deepEqual(navigations, ['/pages/moment-detail/moment-detail?id=recent-scroll-new'])
  assert.equal(calls.moments, 2)

  scroll(400)
  rows.splice(1)
  await refreshRecent(page)
  assert.equal(returnButton(), undefined)
  rows.push(moment('recent-scroll-second'))
  await refreshRecent(page)
  assert.equal(returnButton(), undefined, '从单条恢复多条时在起点开始翻看')
  assert.equal(scroller().attr.scrollX, true)
  assert.equal(scroller().attr.scrollWithAnimation, false)
  assert.ok(!scroller().attr.scrollIntoView)
  page.onUnload()
}

async function verifyRecentDayLink() {
  const day = '2025-12-31'
  const origin = moment('round383-backfill', { momentDate: day, createdAt: Date.UTC(2026, 0, 2), homeBackfill: true })
  const other = moment('round383-other', { momentDate: day, authorRole: 'A', content: '同天另一条合成原文' })
  const published = moment('round383-newer', { momentDate: '2026-02-19' })
  const unknown = moment('round383-unknown')
  const invalid = moment('round383-invalid', { momentDate: '2025-02-29' })
  let rows = [published, origin, unknown, invalid]
  let originDetail = origin
  const pending = []
  const dayReads = []
  const detailReads = []
  const scrolls = []
  const clock = beijingClock()
  const run = fixture({ clock, throughCloud: true, realHomeView: true, allowHomeCache: false,
    moments: async () => ({ items: rows.map(row => ({ ...row, coverSource: '', imageCount: 0 })), recentPreviewOrder: 'published' }),
    navigate: options => pending.push(options), pageScrollTo: options => scrolls.push(options),
    detailCloud(action, payload) {
      if (action === 'listMoments') {
        dayReads.push(payload)
        if (dayReads.length === 1) return new Error('合成首读失败')
        return { matchedDate: day, items: [origin, other, published], hasMore: false }
      }
      if (action === 'getMoment') {
        detailReads.push(payload.momentId)
        return payload.momentId === other.id ? other : originDetail
      }
      if (action === 'getMomentLikes') return { likedByMe: false, likeCount: 0 }
      if (action === 'getMomentNeighbors') return { prevId: '', nextId: '', index: 1, total: 1 }
      if (action === 'listCommentsPage') return { items: [], nextCursor: null }
      assert.fail(`unexpected detail action ${action}`)
    },
  })
  const { page, calls } = run
  const tree = () => render(page.data)
  const cards = () => byClass(tree(), 'recent-card')
  const card = () => cards().find(node => node.attr['data-id'] === origin.id)
  const scroller = () => byClass(tree(), 'recent__scroller')[0]
  const date = () => byClass(card(), 'recent-card__date')[0]
  let detail
  async function openRequest(request) {
    const channel = new EventEmitter()
    for (const [event, listener] of Object.entries(request.events ?? {})) channel.on(event, listener)
    page.onHide()
    detail = run.loadMomentDetail(channel).detail
    const opened = detail.onLoad(Object.fromEntries(new URL(request.url, 'https://fixture.test').searchParams))
    request.success({ eventChannel: channel })
    request.complete({ errMsg: 'navigateTo:ok' })
    await Promise.all([opened, detail.onShow()])
  }
  try {
    await page.onShow()
    assert.match(text(date()), /2025\.12\.31/)
    assert.match(text(card()), /补记/)
    const beforeRoute = date().attr.catchtap
    if (beforeRoute) {
      assert.equal(date().tag, 'wx-button')
      assert.match(date().attr.ariaLabel, /同日回忆.*2025\.12\.31.*第 2 条/)
      for (const id of [unknown.id, invalid.id]) {
        const row = cards().find(node => node.attr['data-id'] === id)
        assert.equal(byClass(row, 'recent-card__date')[0].tag, 'wx-text')
      }
      const old = date()
      rows[1] = { ...origin, momentDate: '2025-12-30' }
      await refreshRecent(page)
      dispatch(page, old, 'catchtap')
      assert.equal(pending.length, 0, '改期后旧日期不能打开旧日或新日')
      rows[1] = origin
      await refreshRecent(page)
    }
    page[scroller().attr.bindscroll]({ detail: { scrollLeft: 420 } })
    const readsBeforeTap = calls.moments
    const entry = beforeRoute ? date() : byClass(card(), 'recent-card__open')[0]
    dispatch(page, entry, 'catchtap')
    dispatch(page, entry, 'catchtap')
    assert.equal(pending.length, 1)
    await openRequest(pending[0])
    const renderDetail = compileDetailTemplate()
    const control = handler => nodes(renderDetail(detail.data)).find(node => node.attr?.bindtap === handler)
    const tap = handler => dispatch(detail, control(handler), 'bindtap')
    const assertDayScrollTarget = () => {
      clock.advanceTo('2026-02-20T12:00:00')
      const tree = renderDetail(detail.data)
      const [sheetScroll] = byClass(tree, 'detail-sheet')
      assert.equal(sheetScroll.tag, 'wx-scroll-view')
      assert.equal(sheetScroll.attr.scrollY, true)
      assert.equal(sheetScroll.attr.scrollIntoView, 'detail-same-day')
      assert.ok(nodes(sheetScroll).some(node => node.attr?.id === sheetScroll.attr.scrollIntoView))
    }
    const clicks = beforeRoute ? 1 : 3
    if (!detail.data.moreOpen) tap('onToggleMore')
    if (!beforeRoute) await tap('onToggleSameDayMemories')
    assertDayScrollTarget()
    assert.match(text(control('onLoadSameDayMemories')), /点此重试/)
    assert.deepEqual(detailReads, [origin.id])
    assert.equal(dayReads.length, 1)
    assert.equal(calls.moments, readsBeforeTap)
    const retry = control('onLoadSameDayMemories')
    await Promise.all([dispatch(detail, retry, 'bindtap'), dispatch(detail, retry, 'bindtap')])
    assert.deepEqual(dayReads.map(read => [read.dayMemoryDate, read.coupleId]), [[day, couple.id], [day, couple.id]])
    const entryOther = control('onOpenSameDayMemory')
    assert.equal(entryOther.attr['data-id'], other.id)
    await tap('onOpenSameDayMemory')
    assert.equal(detail.data.item.content, other.content)
    await tap('onReturnToSameDayMemories')
    assert.equal(detail.data.item.id, origin.id)
    assert.equal(control('onToggleSameDayMemories').attr.ariaExpanded, true)
    assert.equal(dayReads.length, 2)
    assert.deepEqual(detailReads, [origin.id, other.id, origin.id])
    assertDayScrollTarget()
    assert.equal(scrolls.filter(options => options.selector === '#detail-same-day').length, 0)
    detail.onHide()
    detail.onUnload()
    detail = null
    rows = [published, other, origin, unknown, invalid]
    await page.onShow()
    assert.equal(page.data.recentScroll, 'away')
    assert.equal(scroller().attr.scrollIntoView, card().attr.id)
    assert.equal(card().attr.id, 'home-recent-card-2')
    assert.equal(calls.moments, readsBeforeTap + 1)
    console.log(`  打开同日回忆点击=${clicks}，原文初读=1，同日初读=1，重试=1，读另一条并返回列表附加日期读=0，首页返程原卡=${card().attr.id}`)
    assert.equal(clicks, 1, '原位日期应单击直达')

    dispatch(page, date(), 'catchtap')
    pending[1].fail({ errMsg: 'navigateTo:fail fixture' })
    assert.match(run.toasts.at(-1), /同日回忆.*重试/)
    originDetail = { ...origin, momentDate: '2025-12-30' }
    dispatch(page, date(), 'catchtap')
    await openRequest(pending[2])
    assert.equal(detail.data.item.sameDayDate, '2025-12-30')
    assert.equal(detail.data.moreOpen, false)
    assert.equal(control('onToggleSameDayMemories'), undefined)
    assert.equal(dayReads.length, 2, '详情已改期时不自动打开旧日期或新日期')
  } finally {
    detail?.onUnload()
    page.onUnload()
  }
}

async function verifyRecentRefreshWhileNavigating() {
  const pending = []
  const row = moment('round383-recent')
  const { page, calls, toasts } = fixture({ moments: async () => [row], navigate: request => pending.push(request) })
  const find = name => byClass(render(page.data), name)[0]
  try {
    await page.onShow()
    dispatch(page, find('recent-card__open'), 'catchtap')
    assert.equal(pending.length, 1)
    assert.equal(find('recent__refresh'), undefined)
    const before = calls.moments
    await page.onRefreshRecent()
    const extraReads = calls.moments - before
    pending[0].fail({ errMsg: 'navigateTo:fail fixture' })
    assert.match(toasts.at(-1), /未能打开回忆/)
    await page.onRefreshRecent()
    assert.equal(calls.moments - before, extraReads + 1, '切页失败后，当前更新仍可执行')
    console.log(`  切页期间迟到的首页更新读取=${extraReads}，切页失败后主动更新读取=1`)
    assert.equal(extraReads, 0, '切页锁期间不更新首页列表')
  } finally {
    page.onUnload()
  }
}

async function verifyRecentTopicRoundTrip() {
  const origin = moment('topic-origin', { tag: 'travel', momentDate: '2026-02-17', content: '合成出发记录' })
  const target = moment('topic-target', { tag: 'travel', momentDate: '2025-01-04', authorRole: 'A', content: '合成旅途中伴侣原文' })
  const other = moment('topic-other', { tag: 'daily', momentDate: '2026-02-19' })
  const requests = [], switches = [], detailReads = [], feedReads = [], scrolls = []
  let recent = [other, origin]
  const run = fixture({ throughCloud: true, realHomeView: true,
    moments: async () => recent,
    pageScrollTo: options => scrolls.push(options.scrollTop),
    navigate: options => requests.push(options),
    switchTab: options => switches.push(options),
    detailCloud(action, { momentId }) {
      if (action === 'getMoment') {
        detailReads.push(momentId)
        return [origin, target, other].find(row => row.id === momentId)
      }
      if (action === 'getMomentLikes') return { likedByMe: false, likeCount: 0 }
      if (action === 'getMomentNeighbors') return { prevId: null, nextId: null, index: 1, total: 1 }
      if (action === 'listCommentsPage') return { items: [], nextCursor: null }
      assert.fail(`unexpected local action ${action}`)
    },
  })
  const { page, calls } = run
  const timeline = run.loadMomentsTimeline({
    listMomentsPage: async ({ tag }) => {
      feedReads.push(tag)
      const items = [origin, target, other].filter(row => row.tag === tag)
      return { items, total: items.length, hasMore: false }
    },
    getOnThisDayMoments: async () => [],
  })
  const listTree = compileTimelineView()
  const detailTree = compileDetailTemplate()
  const home = () => render(page.data)
  const scroller = () => byClass(home(), 'recent__scroller')[0]
  const card = id => byClass(scroller(), 'recent-card').find(node => node.attr['data-id'] === id)
  const topic = () => byClass(card(origin.id), 'recent-card__topic-link')[0]
  const control = (tree, handler, id) => nodes(tree).find(node => node.attr?.bindtap === handler &&
    (id === undefined || node.attr['data-id'] === id))
  let taps = 0
  const tap = (instance, node, binding) => { taps++; return dispatch(instance, node, binding) }
  async function openDetail(request) {
    const channel = new EventEmitter()
    Object.entries(request.events ?? {}).forEach(([event, listener]) => channel.on(event, listener))
    request.success?.({ eventChannel: channel })
    const { detail } = run.loadMomentDetail(channel)
    await detail.onLoad(Object.fromEntries(new URL(request.url, 'https://fixture.test').searchParams))
    return detail
  }
  try {
    await page.onShow()
    page[scroller().attr.bindscroll]({ detail: { scrollLeft: 420 } })
    const direct = topic()
    if (direct) {
      assert.match(direct.attr.ariaLabel, /旅行/)
      tap(page, direct, 'catchtap')
      dispatch(page, direct, 'catchtap')
      assert.equal(switches.length, 1, '重复点按只切一次 Tab')
    } else {
      tap(page, byClass(card(origin.id), 'recent-card__open')[0], 'catchtap')
      const detail = await openDetail(requests[0])
      tap(detail, control(detailTree(detail.data), 'onToggleMore'), 'bindtap')
      tap(detail, control(detailTree(detail.data), 'onBrowseMomentTag'), 'bindtap')
      detail.onHide()
      detail.onUnload()
    }
    switches[0].success({ errMsg: 'switchTab:ok' })
    page.onHide()
    await timeline.onShow()
    const filtered = () => listTree(timeline.data)
    assert.deepEqual(feedReads, ['travel'])
    assert.equal(control(filtered(), 'onTapScene', other.id), undefined)
    const candidate = control(filtered(), 'onTapScene', target.id)
    assert.ok(candidate)
    timeline.onPageScroll({ scrollTop: 380 })
    tap(timeline, candidate, 'bindtap')
    const detail = await openDetail(requests.at(-1))
    timeline.onHide()
    assert.equal(detail.data.item.content, target.content)
    detail.onHide()
    detail.onUnload()
    await timeline.onShow()
    await turn()
    assert.equal(timeline.data.filterTag, 'travel')
    assert.ok(control(filtered(), 'onTapScene', target.id))
    assert.equal(scrolls.at(-1), 380, '返回时实际提交滚动恢复指令')
    assert.deepEqual(feedReads, ['travel'], '返回主题列表不重读')
    assert.equal(calls.moments, 1, '往返主题列表和详情期间没有读取首页')
    console.log(`  同主题直达=${Number(Boolean(direct))}；到伴侣原文点按=${taps}；详情跳转=${requests.length}；详情读取=${detailReads.join(',')}；主题列表读取=${feedReads.length}；返页滚动=${timeline.pageScrollTop}`)
    timeline.onHide()
    recent = [origin, other]
    await page.onShow()
    assert.equal(scroller().attr.scrollIntoView, 'home-recent-first', '列表重排后仍恢复对应首页卡')
    assert.equal(taps, 2)
    assert.deepEqual(detailReads, [target.id])
    assert.equal(requests.length, 1)

    const stale = topic()
    recent = [{ ...origin, tag: 'rant' }, { ...other, tag: undefined }].map(({ id, tag, content, momentDate, authorRole }) => ({
      id, tag, content, momentDate, authorRole, coverSource: '', imageCount: 0, livePhotoCount: 0, hasVideo: false, hasVoice: false,
    }))
    await refreshRecent(page)
    assert.equal(text(topic()), '吐槽')
    assert.equal(byClass(card(other.id), 'recent-card__topic-link').length, 0)
    dispatch(page, stale, 'catchtap')
    assert.equal(switches.length, 1, '卡片改标签后丢弃旧主题按钮')
    dispatch(page, topic(), 'catchtap')
    switches[1].fail({ errMsg: 'switchTab:fail fixture' })
    assert.match(run.toasts.at(-1), /同主题回忆.*重试/)
    dispatch(page, topic(), 'catchtap')
    assert.equal(switches.length, 3, '切页失败后可以立即重试')
  } finally {
    timeline.onUnload()
    page.onUnload()
  }
}

async function verifyTopicReentryReadsOnlyFirstPage() {
  const rows = Array.from({ length: 75 }, (_, index) => moment(`topic-${index}`, {
    tag: 'travel', momentDate: '2026-02-13', content: `合成旅行条目 ${index}`,
  }))
  const reads = [], switches = [], scrolls = []
  const run = fixture({ throughCloud: true, realHomeView: true, switchTab: request => switches.push(request),
    pageScrollTo: options => scrolls.push(options.scrollTop),
    detailCloud(action, { momentId }) {
      if (action === 'getMoment') return rows.find(row => row.id === momentId)
      if (action === 'getMomentLikes') return { likedByMe: false, likeCount: 0 }
      if (action === 'getMomentNeighbors') return { prevId: null, nextId: null, index: 1, total: 1 }
      if (action === 'listCommentsPage') return { items: [], nextCursor: null }
      assert.fail(`unexpected local action ${action}`)
    },
  })
  const timeline = run.loadMomentsTimeline({
    listMomentsPage: async ({ tag, cursor, limit }) => {
      const start = Number(cursor ?? 0)
      if (tag === 'travel') reads.push([start, limit])
      const end = start + limit
      return { items: rows.slice(start, end), total: rows.length, hasMore: end < rows.length,
        ...(end < rows.length ? { nextCursor: String(end) } : {}) }
    },
    getOnThisDayMoments: async () => [],
  })
  const renderList = compileTimelineView()
  const renderDetail = compileDetailTemplate()
  try {
    await run.page.onShow()
    run.page.onHide()
    await timeline.onShow()
    const toggleFilters = nodes(renderList(timeline.data)).find(node => node.attr?.bindtap === 'onToggleTimelineFilters')
    await dispatch(timeline, toggleFilters, 'bindtap')
    const travel = nodes(renderList(timeline.data)).find(node => node.attr?.bindtap === 'onPickFilter' && node.attr['data-key'] === 'travel')
    await dispatch(timeline, travel, 'bindtap')
    await turn()
    await timeline.onReachBottom()
    await timeline.onReachBottom()
    assert.equal(timeline.data.skip, 60)
    timeline.onPageScroll({ scrollTop: 1000 })
    timeline.onHide()
    const { detail } = run.loadMomentDetail(new EventEmitter())
    await detail.onLoad({ id: rows[0].id })
    const toggleMore = nodes(renderDetail(detail.data)).find(node => node.attr?.bindtap === 'onToggleMore')
    dispatch(detail, toggleMore, 'bindtap')
    const tag = nodes(renderDetail(detail.data)).find(node => node.attr?.bindtap === 'onBrowseMomentTag')
    dispatch(detail, tag, 'bindtap')
    detail.onHide()
    detail.onUnload()
    const before = reads.length
    switches[0].success({ errMsg: 'switchTab:ok' })
    await timeline.onShow()
    const requests = reads.slice(before)
    console.log(`  从详情重新进入主题，旧深度 60；读 ${JSON.stringify(requests)}；首屏载入 ${timeline.data.skip} 条；回顶 ${scrolls.at(-1)} px`)
    assert.equal(scrolls.at(-1), 0)
    assert.deepEqual(requests, [[0, 20]])
    assert.equal(timeline.data.skip, 20)
    assert.equal(timeline.data.hasMore, true)
    await timeline.onReachBottom()
    assert.deepEqual(reads.at(-1), [20, 20])
    assert.equal(timeline.data.skip, 40)
  } finally {
    timeline.onUnload()
    run.page.onUnload()
  }
}

async function verifyRecentPlaceLink() {
  const keys = ['30.0000,120.0000', '32.0000,118.0000', '34.0000,116.0000']
  const rows = [keys[0], keys[1], 'name:合成公园', undefined, '95.0000,118.0000'].map((locationKey, index) => ({
    id: `recent-place-${index}`, locationName: '合成公园', locationKey,
    content: '合成回忆', authorRole: 'B', momentDate: '2026-11-29', coverSource: '',
    imageCount: 0, livePhotoCount: 0, hasVideo: false, hasVoice: false,
  }))
  const switches = []
  const run = fixture({ throughCloud: true,
    moments: async attempt => [attempt === 1 ? rows[0] : { ...rows[0], locationKey: keys[2] }, ...rows.slice(1)],
    switchTab: options => switches.push(options),
  })
  const { page, calls, navigations, toasts } = run
  const reads = []
  const timeline = run.loadMomentsTimeline({
    listMomentsPage: async query => {
      reads.push(query)
      const items = rows.filter(row => row.locationKey === query.locationKey)
      return { items: items.map(row => moment(row.id)), hasMore: false, total: items.length }
    },
    getOnThisDayMoments: async () => [],
  })
  const cards = () => byClass(render(page.data), 'recent-card')
  const links = () => cards().map(card => byClass(card, 'recent-card__location-link')[0])
  try {
    await page.onShow()
    const original = links()
    console.log(`  同名地点卡 5，编译直达入口 ${original.filter(Boolean).length}`)
    assert.deepEqual(original.map(Boolean), [true, true, false, false, false])
    assert.ok(original.slice(0, 2).every(link => text(link).includes('合成公园')))
    const scroller = () => byClass(render(page.data), 'recent__scroller')[0]
    page[scroller().attr.bindscroll]({ detail: { scrollLeft: 420 } })
    await refreshRecent(page)
    dispatch(page, original[0], 'catchtap')
    assert.equal(switches.length, 0, '地点变更后旧按钮不能打开旧站或新站')
    const current = links()[1]
    dispatch(page, current, 'catchtap')
    dispatch(page, current, 'catchtap')
    assert.equal(switches.length, 1)
    switches[0].fail({ errMsg: 'switchTab:fail fixture' })
    assert.match(toasts.at(-1), /同地点回忆.*重试/)
    dispatch(page, links()[1], 'catchtap')
    switches[1].success({ errMsg: 'switchTab:ok' })
    page.onHide()
    await timeline.onShow()
    assert.equal(calls.moments, 2, '打开地点没有新增首页摘要读')
    assert.equal(reads.length, 1)
    assert.equal(reads[0].locationKey, keys[1])
    assert.equal(reads[0].locationName, undefined)
    assert.equal(timeline.data.contextLabel, '合成公园')
    assert.equal(timeline.data.locationKey, keys[1])
    assert.deepEqual(navigations, Array(2).fill('/pages/moments/moments'))
    timeline.onHide()
    await page.onShow()
    assert.equal(calls.moments, 3)
    assert.equal(page.data.recentScroll, 'away')
    assert.equal(scroller().attr.scrollIntoView || '', '')
    console.log('  精准 Tab 列表读 1，地点名查询 0，打开附加摘要读 0，回首页摘要读 1，返页定位指令 0')
  } finally {
    timeline.onUnload()
    page.onUnload()
  }
}

async function verifyRecentTimelineTail(scenario) {
  const rows = Array.from({ length: scenario === 'single' ? 1 : scenario === 'empty' ? 0 : 5 },
    (_, index) => moment(`recent-tail-${index}`))
  const switches = []
  const run = fixture({
    moments: async attempt => {
      if (scenario === 'offline' && attempt > 1) throw new Error('合成断线')
      return rows
    },
    switchTab: options => switches.push(options),
  })
  const { page, calls, navigations, toasts } = run
  const tree = () => render(page.data)
  const scroller = () => byClass(tree(), 'recent__scroller')[0]
  const timelineEntries = () => nodes(tree()).filter(node => node.attr?.bindtap === 'onTapMoments')
  const heading = () => byClass(tree(), 'recent__more')[0]
  const reads = []
  const timeline = run.loadMomentsTimeline({
    listMomentsPage: async query => {
      reads.push(query)
      return { items: rows, total: rows.length, hasMore: false }
    },
    getOnThisDayMoments: async () => [],
  })
  try {
    await page.onShow()
    assert.equal(calls.moments, 1)
    assert.deepEqual(timelineEntries(), [heading()])
    if (rows.length < 2) {
      assert.equal(Boolean(scroller()), rows.length === 1)
      assert.equal(Boolean(scroller()?.attr.scrollX), false)
      return
    }
    const track = byClass(scroller(), 'recent__track')[0]
    const cards = byClass(track, 'recent-card')
    const offset = 1080
    page[scroller().attr.bindscroll]({ detail: { scrollLeft: offset } })
    assert.equal(cards.length, rows.length)
    assert.ok(byClass(cards.at(-1), 'recent-card__open')[0])
    assert.equal(text(heading()), '全部回忆')
    if (scenario === 'offline') {
      await refreshRecent(page)
      assert.match(text(byClass(tree(), 'recent__error')[0]), /暂时没刷新成功，轻触重试/)
    }
    const budget = calls.moments
    dispatch(page, heading(), 'bindtap')
    dispatch(page, heading(), 'bindtap')
    assert.equal(switches.length, 1)
    if (scenario === 'offline') {
      switches[0].fail({ errMsg: 'switchTab:fail fixture offline' })
      assert.equal(toasts.at(-1), '未能打开全部回忆，请重试')
      assert.equal(page.data.navigating, false)
      dispatch(page, heading(), 'bindtap')
      assert.equal(switches.length, 2)
    }
    assert.equal(calls.moments, budget)
    switches.at(-1).success({ errMsg: 'switchTab:ok' })
    page.onHide()
    await timeline.onShow()
    assert.deepEqual(navigations, Array(switches.length).fill('/pages/moments/moments'))
    assert.equal(reads.length, 1)
    assert.equal(reads[0].keyword ?? '', '')
    timeline.onHide()
    await page.onShow()
    assert.equal(calls.moments, budget + 1)
    assert.equal(page.data.recentScroll, 'away')
    assert.equal(scroller().attr.scrollIntoView || '', '')
    assert.equal(scroller().attr.scrollLeft || 0, 0, '返页不发出覆盖原生偏移的定位指令')
    assert.deepEqual(timelineEntries(), [heading()])
    assert.equal(page.data.navigating, false)
    console.log(`  ${scenario}：全部回忆入口 1，Tab 列表读 1，打开附加摘要读 0，回首页摘要读 1，返页定位指令 0`)
  } finally {
    timeline.onUnload()
    page.onUnload()
  }
}

async function verifyRecentReturnReorder(scenario) {
  const rows = ['first', 'opened', 'third', 'fourth', 'fifth'].map(id => moment(id))
  const pending = deferred()
  let navigation
  const { page, calls, navigations } = fixture({
    navigate: options => {
      navigation = options
      options.success?.({ errMsg: 'navigateTo:ok' })
    },
    moments: async attempt => {
      if (attempt === 1) return rows
      if (scenario === 'stable') return rows
      if (scenario === 'deleted') return [moment('new'), rows[0], ...rows.slice(2)]
      if (scenario === 'detail-delete') return [moment('new'), rows[0], ...rows.slice(2)]
      if (scenario === 'retry' && attempt === 2) throw new Error('合成断线')
      return pending.promise
    },
  })
  const tree = () => render(page.data)
  const scroller = () => byClass(tree(), 'recent__scroller')[0]
  const cards = () => byClass(scroller(), 'recent-card')
  const pitch = 280 // Fixed card spacing in the synthetic viewport.
  let scrollLeft = pitch
  let lastCommand = ''
  const scroll = offset => {
    scrollLeft = offset
    page[scroller().attr.bindscroll]({ detail: { scrollLeft } })
  }
  const applyScrollCommand = () => {
    const command = scroller().attr.scrollIntoView || ''
    if (command && command !== lastCommand) {
      const track = byClass(tree(), 'recent__track')[0]
      const index = command === track.attr.id ? 0 : cards().findIndex(card => card.attr.id === command)
      assert.ok(index >= 0, `定位目标 ${command} 必须指向列表起点或当期卡片`)
      scroll(index * pitch)
    }
    lastCommand = command
    return command
  }
  const atOffset = () => cards()[scrollLeft / pitch].attr['data-id']
  const reordered = [moment('new'), ...rows.slice(0, 4)]
  try {
    await page.onLoad({})
    await page.onShow()
    scroll(pitch)
    assert.equal(atOffset(), 'opened')
    dispatch(page, byClass(cards()[1], 'recent-card__open')[0], 'catchtap')
    assert.deepEqual(navigations, ['/pages/moment-detail/moment-detail?id=opened'])
    page.onHide()
    if (scenario === 'detail-delete') navigation.events.momentDeleted('opened')
    const shown = page.onShow()
    if (scenario === 'retry') {
      await shown
      assert.equal(atOffset(), 'opened')
      assert.equal(applyScrollCommand(), '')
      const retry = byClass(tree(), 'recent__retry')[0]
      assert.ok(retry)
      const retried = dispatch(page, retry, 'bindtap')
      pending.resolve(reordered)
      await retried
      assert.ok(!byClass(tree(), 'recent__retry').length)
      const retainedIndex = cards().findIndex(card => card.attr['data-id'] === 'opened')
      assert.equal(retainedIndex, 2)
      assert.ok(applyScrollCommand())
      assert.equal(atOffset(), 'opened')
      assert.equal(retainedIndex * pitch - scrollLeft, 0)
      assert.equal(calls.moments, 3)
      console.log(`  第335轮首页：弱网重试后原卡序号=${retainedIndex + 1}；合成偏移差=${retainedIndex * pitch - scrollLeft}px；摘要读取=${calls.moments}`)
      return
    }
    if (scenario === 'swipe') {
      dispatch(page, scroller(), 'bindtouchmove')
      scroll(3 * pitch)
    }
    if (scenario === 'latest') {
      dispatch(page, byClass(tree(), 'recent__return')[0], 'bindtap')
      assert.equal(applyScrollCommand(), byClass(tree(), 'recent__track')[0].attr.id)
      assert.equal(scrollLeft, 0)
    }
    pending.resolve(reordered)
    await shown
    const command = applyScrollCommand()
    assert.equal(calls.moments, 2)
    if (scenario === 'deleted' || scenario === 'detail-delete') {
      assert.ok(!cards().some(card => card.attr['data-id'] === 'opened'))
      assert.ok(command)
      assert.equal(atOffset(), scenario === 'deleted' ? 'first' : 'third')
    } else {
      const expected = { stable: 'opened', swipe: 'third', latest: 'new' }
      assert.equal(command, '')
      assert.equal(atOffset(), expected[scenario])
    }
  } finally {
    page.onUnload()
  }
}

async function verifyRecentPhotoReturnReorder(scenario) {
  const update = deferred()
  const partner = moment('round345-partner', { authorRole: 'A' })
  let detailReads = 0
  const { page, root, photoControl, tap, featured, next, previews, calls, nativeNavigations, signings } = await homePhotoRecoveryFixture({
    detailRead: (_, detail) => { detailReads++; return detail },
    listRead: (attempt, rows) => {
      const visible = [...rows, moment('round345-third'), moment('round345-fourth'), moment('round345-fifth')]
      if (attempt === 1) return visible
      if (scenario === 'retry' && attempt === 2) return new Error('返页合成断线')
      return update.promise.then(() => [partner, ...visible.slice(0, 4)])
    },
  })
  const scroller = () => byClass(root(), 'recent__scroller')[0]
  const cards = () => byClass(scroller(), 'recent-card')
  const idAt = index => cards()[index].attr['data-id']
  const pitch = 280 // Fixed card spacing in the synthetic viewport.
  let slot = 1
  const scroll = index => {
    slot = index
    page[scroller().attr.bindscroll]({ detail: { scrollLeft: index * pitch } })
  }
  const failure = scenario === 'failure'
  try {
    scroll(slot)
    assert.equal(idAt(slot), featured.id)
    await tap(photoControl())
    assert.equal(previews.length, 1)
    assert.deepEqual(Array.from(previews[0].urls), ['/first.jpg', '/round196-original-1.jpg', '/next.jpg'])
    assert.equal(previews[0].current, '/round196-original-1.jpg')
    let refreshing
    if (failure) {
      previews[0].fail({ errMsg: 'previewImage:fail offline' })
      refreshing = refreshRecent(page)
    } else {
      page.onHide()
      previews[0].success({ errMsg: 'previewImage:ok' })
      refreshing = page.onShow()
    }
    if (scenario === 'retry') {
      await refreshing
      assert.equal(idAt(slot), featured.id)
      refreshing = tap(byClass(root(), 'recent__retry')[0])
    }
    if (scenario === 'swipe') {
      dispatch(page, scroller(), 'bindtouchmove')
      scroll(3)
    }
    update.resolve()
    await refreshing
    const command = scroller().attr.scrollIntoView || ''
    if (command) {
      const target = cards().findIndex(card => card.attr.id === command)
      assert.ok(target >= 0, '编译模板给出的目标必须仍在列表中')
      scroll(target)
    }
    const delta = (cards().findIndex(card => card.attr['data-id'] === featured.id) - slot) * pitch
    const status = text(byClass(root(), 'recent-card__photo-status')[0])
    console.log(`  ${scenario}：当前卡=${idAt(slot)}，原卡偏差=${delta}px，原卡提示=${status || '无'}，摘要/详情/签链/导航=${calls.moments}/${detailReads}/${signings.length}/${nativeNavigations.length}`)
    assert.deepEqual([calls.moments, detailReads, signings.length, nativeNavigations.length], [scenario === 'retry' ? 3 : 2, 1, 1, 0])
    assert.equal(status, failure ? '照片打开失败，可重试' : '')
    assert.equal(idAt(0), partner.id)
    if (scenario === 'swipe') {
      assert.equal(command, '')
      assert.equal(idAt(slot), 'round345-third')
    } else {
      assert.equal(delta, 0)
      assert.equal(idAt(slot), featured.id)
    }
    dispatch(page, scroller(), 'bindtouchmove')
    scroll(slot - 1)
    await tap(byClass(cards()[slot], 'recent-card__open')[0])
    assert.equal(nativeNavigations.at(-1)?.url, `/pages/moment-detail/moment-detail?id=${scenario === 'swipe' ? featured.id : next.id}`)
    assert.equal(scroller().attr.scrollIntoView || '', '')
  } finally {
    page.onUnload()
  }
}

async function verifyAdditionalDraftStaleCard() {
  const { page, application, pageStack, storage, actions, navigations, loadComposePage } = fixture({
    realApp: true, throughCloud: true, navigate(options) { options.success(); options.complete() },
  })
  page.route = 'pages/home/home'
  pageStack.push(page)
  application.onShow({})
  const cards = () => byClass(render(page.data), 'memory-prompt')
  const card = handler => cards().find(node => node.attr.bindtap === handler)
  const primary = () => card('onTapCompose') ?? emptyComposeEntry(render(page.data))
  const extra = () => card('onTapAdditionalDraft')
  const preview = node => text(byClass(node, 'memory-prompt__preview')[0])
  const tap = node => dispatch(page, node, composeBinding(node))
  const open = async node => {
    const before = navigations.length
    tap(node)
    assert.equal(navigations.length, before + 1)
    page.onHide()
    const compose = loadComposePage()
    const options = Object.fromEntries(new URL(navigations.at(-1), 'https://fixture.test').searchParams)
    const opening = compose.onLoad(options)
    compose.onShow()
    await opening
    return compose
  }
  const back = async compose => {
    compose.onHide()
    compose.onUnload()
    await compose.draftSaveQueue
    await page.onShow()
  }
  const edit = (compose, value) => compose.onContentInput({ detail: { value } })

  try {
    await page.onLoad({})
    await page.onShow()
    const cloudBefore = actions.length
    const first = await open(primary())
    edit(first, '第一份合成草稿')
    await back(first)
    const newButton = newComposeEntry(render(page.data))
    const second = await open(newButton)
    assert.notEqual(second.requestId, first.requestId)
    assert.ok(second.draftId)
    assert.equal(second.data.content, '')
    edit(second, '第二份合成草稿')
    await back(second)
    assert.equal(preview(primary()), '第一份合成草稿')
    expandHomeDrafts(page)
    assert.equal(preview(extra()), '第二份合成草稿')

    const firstAgain = await open(primary())
    assert.equal(firstAgain.requestId, first.requestId)
    assert.equal(firstAgain.data.content, '第一份合成草稿')
    edit(firstAgain, '第一份合成草稿已编辑')
    await back(firstAgain)
    expandHomeDrafts(page)
    const secondAgain = await open(extra())
    assert.equal(secondAgain.requestId, second.requestId)
    assert.equal(secondAgain.data.content, '第二份合成草稿')
    edit(secondAgain, '第二份合成草稿已编辑')
    await back(secondAgain)
    expandHomeDrafts(page)
    assert.equal(preview(primary()), '第一份合成草稿已编辑')
    assert.equal(preview(extra()), '第二份合成草稿已编辑')
    assert.equal(actions.length - cloudBefore, 0, '双草稿切换及编辑返页不追加云读取')

    expandHomeDrafts(page)
    const staleCard = extra()
    const slot = `${accountDraftKey(newDraftKey)}:draft:${second.draftId}`
    const saved = storage.get(slot)
    assert.equal(saved.content, '第二份合成草稿已编辑')
    page.onHide()
    storage.set(slot, { ...saved, pendingResult: true })
    await page.onShow()
    expandHomeDrafts(page)
    assert.ok(text(extra()).includes('有一页回忆正在路上'))
    const before = navigations.length
    tap(staleCard)
    console.log(`  旧续写卡额外导航 ${navigations.length - before} 次，目标 ${navigations.length === before ? '无' : navigations.at(-1)}`)
    assert.equal(navigations.length, before, '旧续写卡不得跳转到当前的待确认发布请求')
    const confirmationCard = extra()
    const confirming = await open(confirmationCard)
    assert.equal(confirming.requestId, saved.requestId)
    assert.equal(confirming.data.pendingResult, true)
    await back(confirming)

    // Replace the record after the card has rendered, before compose reads it.
    const replacement = { ...saved, requestId: 'round346-replacement', content: '同槽位的另一份合成草稿' }
    storage.set(slot, replacement)
    expandHomeDrafts(page)
    const blocked = await open(extra())
    assert.equal(blocked.data.editError, '这份草稿已变化，请返回后重新打开')
    assert.equal(blocked.data.canPost, false)
    assert.equal(blocked.data.content, '')
    await back(blocked)
    assert.deepEqual(storage.get(slot), replacement)
    expandHomeDrafts(page)
    assert.equal(preview(extra()), replacement.content)
    const afterReturn = navigations.length
    tap(confirmationCard)
    assert.equal(navigations.length, afterReturn, '已刷新时，旧确认卡不得打开同槽位的新请求')
    const reopened = await open(extra())
    assert.equal(reopened.requestId, replacement.requestId)
    assert.equal(reopened.data.content, replacement.content)
    await back(reopened)

    expandHomeDrafts(page)
    const ordinaryCard = extra()
    const pendingReplacement = { ...storage.get(slot), pendingResult: true }
    storage.set(slot, pendingReplacement)
    const blockedOrdinary = await open(ordinaryCard)
    assert.equal(blockedOrdinary.data.editError, '这份草稿已变化，请返回后重新打开')
    assert.equal(blockedOrdinary.data.canPost, false)
    await back(blockedOrdinary)
    assert.deepEqual(storage.get(slot), pendingReplacement)
    expandHomeDrafts(page)
    assert.ok(text(extra()).includes('有一页回忆正在路上'))
    console.log('  两份草稿分别编辑返页，新增云读取 0 次；同槽位换请求或进入待确认时提示返回，刷新后可重开')
  } finally {
    page.onUnload()
  }
}

async function verifyDraftAttachmentLossOnHome(pending) {
  const requestId = 'round453-extra'
  const photo = `/data/ours-draft-${requestId}/photo.jpg`
  const lost = `/data/ours-draft-${requestId}/lost.jpg`
  const primaryPhoto = '/data/ours-draft-round453-primary/photo.jpg'
  const files = new Set([photo, lost, primaryPhoto])
  let exits = 0
  const warning = '有附件已失效'
  const { page, application, pageStack, storage, actions, navigations, loadComposePage } = fixture({
    realApp: true, throughCloud: true, navigate(options) { options.success(); options.complete() },
    draftIO: {
      files,
      navigateBack(options) { exits++; options.success() },
      showModal(options) {
        assert.equal(options.title, '部分附件未保存')
        options.success({ confirm: true })
      },
    },
  })
  const slot = `${accountDraftKey(newDraftKey)}:draft:round453-extra`
  const primary = savedNewDraft({ requestId: 'round453-primary', ownerOpenid: ready.openid, images: [primaryPhoto] })
  const extra = { ...primary, requestId, images: [photo, lost], ...(pending ? { pendingResult: true } : {}) }
  const card = binding => byClass(render(page.data), 'memory-prompt').find(node => node.attr.bindtap === binding)
  const primaryCard = () => card('onTapCompose')
  const extraCard = () => card('onTapAdditionalDraft')
  const attachment = node => text(byClass(node, 'memory-prompt__attachment')[0])
  const openExtra = async () => {
    const before = navigations.length
    dispatch(page, extraCard(), 'bindtap')
    assert.equal(navigations.length, before + 1)
    assert.equal(navigations.at(-1), `${composeUrl}?draftId=round453-extra&${pending ? 'confirmRequest' : 'draftRequest'}=${requestId}`)
    page.onHide()
    const compose = loadComposePage()
    const options = Object.fromEntries(new URL(navigations.at(-1), 'https://fixture.test').searchParams)
    const opening = compose.onLoad(options)
    compose.onShow()
    await opening
    assert.equal(compose.requestId, requestId)
    assert.equal(compose.data.pendingResult, pending)
    assert.equal(compose.data.content, extra.content)
    assert.deepEqual(Array.from(compose.data.images), [photo])
    assert.equal(compose.data.missingAttachments.photo, 1)
    return compose
  }
  page.route = 'pages/home/home'
  pageStack.push(page)
  application.onShow({})
  storage.set(accountDraftKey(newDraftKey), primary)
  storage.set(slot, extra)
  try {
    await page.onLoad({})
    await page.onShow()
    expandHomeDrafts(page)
    assert.equal(attachment(extraCard()), '2 张照片')
    const cloudBefore = actions.length
    files.delete(lost)
    page.onHide()
    await page.onShow()
    expandHomeDrafts(page)
    const extraLabel = attachment(extraCard())
    console.log(`  ${pending ? '待确认' : '续写'}草稿：正常稿「${attachment(primaryCard())}」，失效稿「${extraLabel}」`)
    assert.equal(attachment(primaryCard()), '照片')
    assert.equal(extraLabel, `照片 · ${warning}`)
    assert.ok(extraCard().attr.ariaLabel.includes(warning))
    assert.deepEqual(storage.get(slot), extra, '首页仅提示，保留本机草稿')

    const compose = await openExtra()
    if (!pending) {
      compose.onContentInput({ detail: { value: '退出前继续写入的合成正文' } })
      const file = './compose.wxml'
      const view = vm.createContext({ window: {}, console })
      vm.runInContext(execFileSync(compiler(), [file], { cwd: path.join(mini, 'pages/compose'), encoding: 'utf8' }), view)
      const exit = nodes(view.$gwx(file)(compose.data)).find(node => node.attr?.bindtap === exitBinding)
      assert.equal(text(exit), '离开')
      await chooseComposeExit(compose, exit)
      assert.equal(exits, 1)
    }
    compose.onHide()
    compose.onUnload()
    await compose.draftSaveQueue
    await page.onShow()
    expandHomeDrafts(page)
    assert.equal(attachment(extraCard()), `照片 · ${warning}`)
    if (!pending) {
      assert.equal(text(byClass(extraCard(), 'memory-prompt__preview')[0]), '退出前继续写入的合成正文')
      assert.equal(storage.get(slot).requestId, requestId)
      assert.equal(storage.get(slot).missingAttachments.photo, 1)
    }
    assert.deepEqual(storage.get(accountDraftKey(newDraftKey)), primary)
    assert.equal(actions.length - cloudBefore, 0)
    console.log(`  回程保留原草稿和附件状态，保存退出 ${exits} 次，新增云动作 ${actions.length - cloudBefore} 次`)
  } finally {
    page.onUnload()
  }
}

async function verifyExplicitDraftTag(tag, legacy = false) {
  const photo = '/data/ours-draft-tag-fixture/photo.jpg'
  const files = new Set([photo])
  const run = fixture({ realApp: true, throughCloud: true, draftIO: { files },
    navigate(options) { options.success(); options.complete() } })
  const { page, storage, navigations, loadComposePage, drafts } = run
  const slot = accountDraftKey(newDraftKey)
  try {
    await page.onShow()
    if (legacy) {
      storage.set(slot, savedNewDraft({ requestId: 'tag-fixture', ownerOpenid: ready.openid, content: '', tagSelected: tag, images: [photo] }))
    } else {
      const form = loadComposePage()
      await form.onLoad({})
      form.onShow()
      form.requestId = 'tag-fixture'
      form.setData({ images: [photo] })
      form.onPickTag({ currentTarget: { dataset: { key: tag } } })
      assert.equal(form.data.tagSelected, tag)
      form.saveDraft()
      await form.draftSaveQueue
      assert.equal(drafts.readComposeDraft().tagExplicit, true)
      form.onUnload()
      await form.draftSaveQueue
    }
    files.delete(photo)
    await page.refreshDraftEntry(page.currentHomeRequest())
    assert.equal(page.data.canContinueDraft, !legacy || tag === 'food')
    const card = primaryComposeEntry(render(page.data))
    dispatch(page, card, composeBinding(card))
    if (legacy && tag === 'daily') {
      assert.equal(navigations.at(-1), composeUrl)
    } else {
      assert.match(text(card), /有附件已失效/)
      assert.equal(navigations.at(-1), `${composeUrl}?draftRequest=tag-fixture`)
      const form = loadComposePage()
      await form.onLoad({ draftRequest: 'tag-fixture' })
      form.onShow()
      assert.equal(form.requestId, 'tag-fixture')
      assert.equal(form.data.tagSelected, tag)
      assert.equal(form.data.missingAttachments.photo, 1)
      assert.equal(form.data.tagExplicit, legacy ? null : true)
      if (!legacy) {
        form.onPickTag({ currentTarget: { dataset: { key: tag } } })
        assert.equal(form.data.tagSelected, '')
        assert.equal(form.draftSnapshot().tagExplicit, false)
      }
      form.onUnload()
      await form.draftSaveQueue
    }
    assert.ok(drafts.readComposeDraft())
  } finally {
    page.onUnload()
  }
}

async function verifyFoldedDraftProbes() {
  const files = new Set()
  const sync = []
  const asyncPaths = []
  const lost = '/data/folded-1-0.jpg'
  const clock = beijingClock()
  let holdProbe
  const run = fixture({ realApp: true, throughCloud: true, clock, draftIO: { files,
    onAccessSync: file => sync.push(file),
    access({ path, success, fail }) {
      asyncPaths.push(path)
      if (path === lost) holdProbe = fail
      else queueMicrotask(files.has(path) ? success : fail)
    },
  } })
  const { page, storage } = run
  const slot = accountDraftKey(newDraftKey)
  for (let i = 1; i <= 20; i++) {
    const images = Array.from({ length: 9 }, (_, j) => `/data/folded-${i}-${j}.jpg`)
    images.filter(file => file !== lost).forEach(file => files.add(file))
    storage.set(`${slot}:draft:${i}`, savedNewDraft({ requestId: `folded-${i}`, ownerOpenid: ready.openid,
      momentDate: `2026-02-${String(i).padStart(2, '0')}`, images }))
  }
  try {
    await page.onShow()
    assert.equal(sync.length, 18)
    assert.equal(asyncPaths.length, 0)
    assert.equal(page.data.additionalDrafts.filter(row => row.ordinaryIndex <= 2).length, 2)
    for (let i = 0; i < 6; i++) {
      clock.advanceTo('2026-02-20T12:00:00')
      await turn()
    }
    assert.equal(asyncPaths.length, 162)
    assert.equal(new Set(asyncPaths).size, 162)
    assert.equal(sync.length, 18)
    assert.equal(page.data.additionalDrafts[0].draftId, '20')
    assert.ok(holdProbe)
    holdProbe()
    await turn()
    assert.equal(page.data.additionalDrafts[0].draftId, '1')
    assert.match(page.data.additionalDrafts[0].attachment, /有附件已失效/)
    assert.equal(page.data.ordinaryDraftCount, 19)
    const pending = page.refreshDraftEntry(page.currentHomeRequest())
    clock.advanceTo('2026-02-20T12:00:00')
    await turn()
    const beforeHide = asyncPaths.length
    page.onHide()
    clock.advanceTo('2026-02-20T12:00:00')
    await pending
    assert.equal(asyncPaths.length, beforeHide)
    assert.equal(page.data.additionalDrafts.length, 0, 'hidden page does not restore an old draft result')
    console.log('  20×9 照片：首屏同步探测 18，折叠后异步探测 162 次且不重复，旧草稿附件异常提至首位，离页取消后续批次')
  } finally {
    page.onUnload()
  }
}

async function verifyT1DraftGrouping() {
  const clock = beijingClock()
  const { page, storage, navigations, loadComposePage } = fixture({ realApp: true, throughCloud: true, clock,
    moments: async () => [moment('t1-recent', { content: '最新合成回忆' })],
    navigate(options) { options.success(); options.complete() },
  })
  const slot = accountDraftKey(newDraftKey)
  const draft = (requestId, fields = {}) => savedNewDraft({ requestId, ownerOpenid: ready.openid, content: requestId, ...fields })
  const park = { name: '合成公园', latitude: 30, longitude: 120 }
  const photo = 'cloud://fixture/t1-draft-photo.jpg'
  const parkDraft = { content: '同一段合成正文', location: park.name, images: [photo] }
  storage.set(slot, draft('t1-primary'))
  for (const [key, fields] of [
    ['first', { ...parkDraft, locationFull: { ...park, address: '东门' } }],
    ['second', {}], ['third', { ...parkDraft, locationFull: { ...park, address: '西门' } }],
    ['pending', { pendingResult: true }], ['expired', { images: ['/tmp/t1-absent.jpg'] }],
  ]) {
    storage.set(`${slot}:draft:${key}`, draft(`t1-${key}`, fields))
  }
  const tree = () => render(page.data)
  const cards = () => byClass(tree(), 'memory-prompt')
  const group = () => byClass(tree(), 'home-drafts')[0]
  const toggle = () => nodes(group()).find(node => node.attr?.bindtap === 'onToggleDrafts')
  const card = id => cards().find(node => node.attr['data-draft-id'] === id)
  const assertPriority = () => {
    const extras = cards().filter(node => node.attr.bindtap === 'onTapAdditionalDraft')
    assert.deepEqual(extras.slice(0, 2).map(node => node.attr['data-draft-id']), ['pending', 'expired'])
    assert.equal(card('pending').attr['data-confirm-request'], 't1-pending')
    assert.match(text(card('expired')), /有附件已失效/)
  }
  try {
    await page.onShow()
    clock.advanceTo('2026-02-20T12:00:00')
    await turn()
    const markup = tree()
    assert.ok(nodes(markup).indexOf(byClass(markup, 'recent-card')[0]) < nodes(markup).indexOf(byClass(markup, 'home-drafts')[0]))
    assert.equal(cards().length, 2, '收拢后只显示首份草稿和记录入口')
    assert.equal(card('pending'), undefined)
    assert.equal(card('first'), undefined)
    assert.equal(toggle().attr.ariaLabel, '展开其余 5 份草稿')
    dispatch(page, toggle(), 'bindtap')
    assert.equal(cards().length, 7)
    assertPriority()
    const east = card('first')
    for (const [entry, address] of [[east, '东门'], [card('third'), '西门']]) {
      assert.equal(text(byClass(entry, 'memory-prompt__location')[0]), `地点 ${park.name} · ${address}`)
      assert.equal(text(byClass(entry, 'memory-prompt__attachment')[0]), '照片')
      assert.equal(text(byClass(entry, 'memory-prompt__preview')[0]), parkDraft.content)
      assert.match(entry.attr.ariaLabel, new RegExp(`照片，地点 ${park.name} · ${address}，${parkDraft.content}$`))
    }
    dispatch(page, toggle(), 'bindtap')
    assert.equal(cards().length, 2)
    assert.equal(card('expired'), undefined)
    dispatch(page, east, 'bindtap')
    assert.deepEqual(navigations, [], '已折叠草稿的迟到点击不打开页面')
    dispatch(page, toggle(), 'bindtap')
    dispatch(page, card('first'), 'bindtap')
    assert.deepEqual(navigations, [`${composeUrl}?draftId=first&draftRequest=t1-first`])
    page.onHide()
    const compose = loadComposePage()
    try {
      const loading = compose.onLoad(Object.fromEntries(new URL(navigations[0], 'https://fixture.test').searchParams))
      compose.onShow()
      await loading
      assert.equal(compose.requestId, 't1-first')
      assert.equal(compose.data.locationFull.address, '东门')
      assert.deepEqual(Array.from(compose.data.images), [photo])
    } finally {
      compose.onUnload()
      await compose.draftSaveQueue
    }
    console.log('  最近记录在草稿前，默认只显示首份草稿，展开后待确认及失效草稿排序优先；展开后按地点辨认，同一原稿点击 1 次打开')
  } finally {
    page.onUnload()
  }
}

async function verifyT1OriginalPublishRecovery(mode) {
  const { loadCloud } = require('./verify-map-boundaries.cjs')
  const records = []
  const cloud = loadCloud(records, [], { memberB: { openid: ready.openid } })
  const requestId = `t1-v1-${mode}`
  const late = mode === 'late' || mode === 'correction'
  const changed = mode === 'correction'
  const alreadyWritten = mode === 'written'
  const draft = savedNewDraft({ ownerOpenid: ready.openid, requestId, content: '本机合成回忆', pendingResult: true, images: [] })
  const requests = []
  const homeSession = { ...ready, couple: { ...ready.couple, id: 'space', startDate: '2020-01-01' } }
  const deliver = async (action, payload) => {
    const result = await cloud.invokeAs(ready.openid, action, payload)
    assert.equal(result.ok, true, result.error)
    return result.data
  }
  const { page, application, pageStack, storage, navigations, loadComposePage, actions } = fixture({
    realApp: true, throughCloud: true, initial: homeSession, bootstrap: async () => homeSession,
    navigate(options) { options.success(); options.complete() },
    draftIO: { showModal(options) { options.success({ confirm: true }) } },
    onCloudRequest({ action, payload }) {
      if (['getPublishedMoment', 'validateMoment', 'addMoment'].includes(action)) requests.push([action, payload.requestId])
    },
    detailCloud: deliver,
  })
  const disk = accountDraftKey(newDraftKey.replace(couple.id, 'space'))
  const original = { content: changed ? '迟到写入的原正文' : draft.content, tag: draft.tagSelected,
    momentDate: draft.momentDate, location: null, images: [], requestId }
  storage.set(disk, draft)
  page.route = 'pages/home/home'
  pageStack.push(page)
  application.onShow({})
  const file = './compose.wxml'
  const view = vm.createContext({ window: {}, console })
  vm.runInContext(execFileSync(compiler(), [file], { cwd: path.join(mini, 'pages/compose'), encoding: 'utf8' }), view)
  const button = (form, action) => nodes(view.$gwx(file)(form.data)).find(node => node.attr?.bindtap === action && !node.attr.disabled)
  try {
    await page.onLoad({})
    await page.onShow()
    const card = byClass(render(page.data), 'memory-prompt').find(node => /有一页回忆正在路上/.test(text(node)))
    assert.ok(card)
    dispatch(page, card, 'bindtap')
    assert.equal(navigations.at(-1), `${composeUrl}?confirmRequest=${requestId}`)
    page.onHide()
    const form = loadComposePage()
    const loading = form.onLoad(Object.fromEntries(new URL(navigations.at(-1), 'https://fixture.test').searchParams))
    form.onShow()
    await loading
    assert.equal(button(form, 'onRetryOriginalPublish'), undefined)
    assert.deepEqual(requests, [])
    if (alreadyWritten) await deliver('addMoment', original)
    const beforeQuery = actions.length
    await dispatch(form, button(form, 'onSubmit'), 'bindtap')
    assert.deepEqual(actions.slice(beforeQuery), ['getPublishedMoment'])
    assert.deepEqual(requests, [['getPublishedMoment', requestId]])
    if (alreadyWritten) {
      assert.equal(records.length, 1)
      assert.equal(form.data.saved, true, form.data.uploadFailure)
      assert.equal(button(form, 'onRetryOriginalPublish'), undefined)
      console.log('  写入后丢回执：首次查询取回已写结果，新增写请求 0 次，记录 1 条')
      form.onUnload()
      return
    }
    assert.equal(records.length, 0)
    assert.equal(storage.get(disk).pendingResult, true)
    if (late) await deliver('addMoment', original)
    const retry = button(form, 'onRetryOriginalPublish')
    assert.equal(text(retry), '重新提交这份回忆')
    await Promise.all([dispatch(form, retry, 'bindtap'), dispatch(form, retry, 'bindtap')])
    assert.deepEqual(requests.filter(([action]) => action === 'getPublishedMoment'), [
      ['getPublishedMoment', requestId], ['getPublishedMoment', requestId],
    ])
    assert.deepEqual(requests.filter(([action]) => action === 'addMoment'), late ? [] : [['addMoment', requestId]])
    assert.equal(records.length, 1)
    const replay = await deliver('addMoment', original)
    assert.equal(records.length, 1)
    assert.equal(replay.id, records[0]._id)
    if (changed) {
      assert.equal(form.data.existingMomentId, replay.id)
      assert.equal(form.data.content, draft.content)
      const correction = button(form, 'onApplyPublishCorrection')
      assert.ok(correction)
      await dispatch(form, correction, 'bindtap')
      assert.match(navigations.at(-1), new RegExp(`id=${replay.id}.*correction=${requestId}`))
    } else assert.equal(form.data.saved, true, form.data.uploadFailure)
    console.log(`  ${mode}：首次只查，显式重试写请求 ${Number(!late)} 次，原编号去重后记录 ${records.length} 条`)
    form.onUnload()
  } finally {
    page.onUnload()
  }
}

async function verifyPrimaryDraftExitAndStaleEntry() {
  const slot = accountDraftKey(newDraftKey)
  const original = savedNewDraft({ requestId: 'round457-original', ownerOpenid: ready.openid, content: '原草稿' })
  const replacement = { ...original, requestId: 'round457-replacement', content: '替换后的草稿' }
  const requests = []
  const clock = beijingClock()
  let exits = 0
  const { page, application, pageStack, storage, navigations, loadComposePage } = fixture({
    realApp: true, throughCloud: true, clock,
    navigate(options) { options.success(); options.complete() },
    draftIO: { navigateBack(options) { exits++; options.success() } },
    onCloudRequest({ action, payload }) {
      if (['getPublishedMoment', 'validateMoment', 'addMoment'].includes(action)) requests.push([action, payload.requestId])
    },
    detailCloud(action) {
      if (action === 'getPublishedMoment') return null
      if (action === 'validateMoment') return {}
      assert.equal(action, 'addMoment')
      throw new Error('合成传输失败')
    },
  })
  const entry = name => byClass(render(page.data), name)[0]
  const tap = node => dispatch(page, node, 'bindtap')
  const file = './compose.wxml'
  const view = vm.createContext({ window: {}, console })
  vm.runInContext(execFileSync(compiler(), [file], { cwd: path.join(mini, 'pages/compose'), encoding: 'utf8' }), view)
  const composeTap = (form, binding, label) => {
    const button = nodes(view.$gwx(file)(form.data)).find(node => node.attr?.bindtap === binding && !node.attr.disabled)
    assert.equal(text(button), label)
    return binding === exitBinding ? chooseComposeExit(form, button) : dispatch(form, button, 'bindtap')
  }
  const open = async node => {
    const before = navigations.length
    tap(node)
    assert.equal(navigations.length, before + 1)
    page.onHide()
    const form = loadComposePage()
    const options = Object.fromEntries(new URL(navigations.at(-1), 'https://fixture.test').searchParams)
    const loading = form.onLoad(options)
    form.onShow()
    await loading
    return form
  }
  const back = async form => {
    form.onHide()
    form.onUnload()
    await form.draftSaveQueue
    await page.onShow()
  }
  page.route = 'pages/home/home'
  pageStack.push(page)
  application.onShow({})
  storage.set(slot, original)
  try {
    await page.onLoad({})
    await page.onShow()
    const oldCard = entry('memory-prompt')
    storage.set(slot, replacement)
    const stale = await open(oldCard)
    const staleOpenedReplacement = stale.data.content === replacement.content
    const staleError = stale.data.editError
    await back(stale)
    const replacementUnchanged = JSON.stringify(storage.get(slot)) === JSON.stringify(replacement)

    const ordinaryPrompt = entry('memory-prompt')
    const form = await open(entry('memory-prompt'))
    assert.equal(form.requestId, replacement.requestId)
    assert.equal(form.data.content, replacement.content)
    const submitting = composeTap(form, 'onSubmit', '保存')
    await turn()
    assert.deepEqual(requests.filter(([action]) => action === 'addMoment'), [['addMoment', replacement.requestId]])
    clock.advanceTo('2026-02-20T12:00:01')
    await submitting
    assert.deepEqual(requests.filter(([action]) => action === 'addMoment'), [
      ['addMoment', replacement.requestId], ['addMoment', replacement.requestId],
    ])
    assert.equal(form.data.pendingResult, true)
    await composeTap(form, exitBinding, '离开')
    await back(form)
    assert.equal(exits, 1)
    assert.equal(storage.get(slot).requestId, replacement.requestId)
    assert.match(text(entry('memory-prompt')), /有一页回忆正在路上/)

    const before = navigations.length
    tap(ordinaryPrompt)
    const stalePromptNavigations = navigations.length - before
    if (stalePromptNavigations) {
      page.onHide()
      await page.onShow()
    }
    const confirming = await open(entry('memory-prompt'))
    assert.equal(confirming.requestId, replacement.requestId)
    assert.equal(confirming.data.pendingResult, true)
    const beforeConfirm = requests.length
    await composeTap(confirming, 'onSubmit', '查询保存结果')
    assert.deepEqual(requests.slice(beforeConfirm), [['getPublishedMoment', replacement.requestId]])
    assert.equal(storage.get(slot).pendingResult, true)
    await back(confirming)
    console.log(`  旧卡误开替换草稿 ${Number(staleOpenedReplacement)} 次，旧写回忆入口额外导航 ${stalePromptNavigations} 次，保存退出 ${exits} 次，待确认回程查询 ${requests.length - beforeConfirm} 次、重发 0 次`)
    assert.equal(staleOpenedReplacement, false)
    assert.equal(replacementUnchanged, true)
    assert.equal(staleError, '这份草稿已变化，请返回后重新打开')
    assert.equal(stalePromptNavigations, 0)

    const pendingDraft = structuredClone(storage.get(slot))
    const editableDraft = { ...pendingDraft, pendingResult: false }
    for (const changed of [editableDraft, pendingDraft]) {
      const card = entry('memory-prompt')
      storage.set(slot, changed)
      const blocked = await open(card)
      assert.equal(blocked.data.editError, '这份草稿已变化，请返回后重新打开')
      assert.equal(blocked.data.canPost, false)
      await back(blocked)
      assert.deepEqual(storage.get(slot), changed)
    }
    assert.deepEqual(requests.slice(beforeConfirm), [['getPublishedMoment', replacement.requestId]])
    console.log('  同一请求在可续写与待确认间双向变化，2 次均提示返回，新增发布动作 0 次')
  } finally {
    page.onUnload()
  }
}

async function verifyPrimaryDraftWhileAdditionalSavePending(outcome) {
  const image = '/round371-draft.jpg'
  const files = new Set([image])
  const primary = savedNewDraft({ requestId: 'round371-primary', content: '第一份已保存的草稿', ownerOpenid: ready.openid })
  const additional = savedNewDraft({ requestId: 'round371-extra', content: '第二份正在保存的草稿', ownerOpenid: ready.openid, images: [image] })
  const primaryKey = accountDraftKey(newDraftKey)
  let copy
  const { page, application, pageStack, actions, drafts, storage, navigations, loadComposePage } = fixture({
    realApp: true, throughCloud: true, draftIO: { files, copy: options => { copy = options } },
    navigate(options) { options.success(); options.complete() },
  })
  const entry = homeComposeEntry(page)
  const extra = () => byClass(render(page.data), 'memory-prompt').find(node => node.attr.bindtap === 'onTapAdditionalDraft')
  const finishCopy = () => {
    if (outcome === 'failure') {
      files.delete(image)
      copy.fail({ errMsg: 'copyFile:fail fixture' })
    } else {
      files.add(copy.destPath)
      copy.success()
    }
  }
  let saving
  let settled = false
  try {
    page.route = 'pages/home/home'
    pageStack.push(page)
    application.onShow({})
    await page.onLoad({})
    await page.onShow()
    page.onHide()
    await drafts.saveComposeDraft(primary)
    await page.onShow()
    const primaryLabel = `继续草稿，回忆日期 ${primary.momentDate}，${primary.content}`
    assert.equal(entry.label(), primaryLabel)
    const primaryBefore = structuredClone(storage.get(primaryKey))
    const before = actions.length
    const newButton = newComposeEntry(render(page.data))
    dispatch(page, newButton, composeBinding(newButton))
    assert.deepEqual(navigations, [`${composeUrl}?newDraft=1`])
    page.onHide()
    saving = drafts.saveComposeDraft(additional, '', false, false, { draftId: 'round371-extra' })
      .then(result => ({ result }), error => ({ error })).finally(() => { settled = true })
    await page.onShow()
    await turn()
    assert.ok(copy, '第二份草稿的媒体复制尚未回执')
    assert.equal(settled, false)
    console.log(`  独立草稿落盘等待中：首页首稿操作 ${entry.action()}，第二份卡 ${extra() ? '已显示' : '未显示'}`)
    assert.equal(entry.action(), '继续未发布的草稿', '独立草稿落盘不得隐藏已保存的主草稿')
    assert.equal(entry.label(), primaryLabel)
    assert.ok(entry.enabled())
    assert.equal(extra(), undefined)
    entry.tap()
    assert.deepEqual(navigations, [`${composeUrl}?newDraft=1`, resumeDraftUrl(primary)])
    page.onHide()
    const compose = loadComposePage()
    await compose.onLoad({ draftRequest: primary.requestId })
    assert.equal(compose.requestId, primary.requestId)
    assert.equal(compose.data.content, primary.content)
    assert.equal(settled, false, '恢复主草稿无需等待第二份落盘')
    compose.onUnload()
    await page.onShow()
    finishCopy()
    const { result, error } = await saving
    await turn()
    assert.equal(entry.action(), '继续未发布的草稿')
    assert.deepEqual(storage.get(primaryKey), primaryBefore)
    if (outcome === 'success') {
      assert.ok(result)
      expandHomeDrafts(page)
      assert.ok(text(extra()).includes(additional.content))
      dispatch(page, extra(), 'bindtap')
      assert.equal(navigations.at(-1), `${composeUrl}?draftId=round371-extra&draftRequest=${additional.requestId}`)
    } else {
      assert.ok(error || result?.missingMedia, '合成复制失败应留下失败或缺图结果')
      expandHomeDrafts(page)
      if (extra()) assert.ok(!text(extra()).includes('照片'), '失效附件不再标成可用照片')
    }
    assert.deepEqual(actions.slice(before), [], '草稿返页和续写无需额外云请求')
  } finally {
    page.onUnload()
    if (copy && !settled) finishCopy()
    await saving
  }
}

async function verifyInviteTapAfterPairing() {
  const pending = []
  let server = { ...ready, couple: { ...couple, memberB: null } }
  const { page, navigations } = fixture({
    bootstrap: async () => server,
    navigate: request => pending.push(request),
  })
  const invite = () => byClass(render(page.data), 'bind-card')
  await page.onShow()
  assert.equal(invite().length, 1)
  const unpairedCard = invite()[0]
  dispatch(page, unpairedCard, 'bindtap')
  assert.deepEqual(navigations, ['/pages/bind/bind'])
  pending[0].fail({ errMsg: 'navigateTo:fail fixture navigation' })

  server = ready
  await page.onPullDownRefresh()
  assert.equal(invite().length, 0, '首页已确认对方加入并收起邀请入口')
  const before = navigations.length
  dispatch(page, unpairedCard, 'bindtap')
  const extraNavigations = navigations.length - before
  page.onUnload()
  assert.equal(extraNavigations, 0, `配对后旧邀请点击额外打开邀请页 ${extraNavigations} 次`)
}

async function verifyInviteButtonSemantics() {
  const pending = []
  const { page, navigations } = fixture({
    bootstrap: async () => ({ ...ready, couple: { ...couple, memberB: null } }),
    navigate: request => pending.push(request),
  })
  const invite = () => byClass(render(page.data), 'bind-card')[0]
  try {
    await page.onShow()
    const button = invite()
    assert.equal(button?.tag, 'wx-button', '未配对首页邀请卡应是原生按钮')
    assert.equal(button.attr.ariaLabel, '邀请 TA 加入')
    assert.equal(Boolean(button.attr.disabled), false)
    dispatch(page, button, 'bindtap')
    assert.deepEqual(navigations, ['/pages/bind/bind'])
    assert.equal(invite().attr.disabled, true)
    dispatch(page, button, 'bindtap')
    assert.equal(navigations.length, 1)
    pending[0].fail({ errMsg: 'navigateTo:fail fixture navigation' })
    assert.equal(Boolean(invite().attr.disabled), false)
    dispatch(page, invite(), 'bindtap')
    assert.deepEqual(navigations, ['/pages/bind/bind', '/pages/bind/bind'])
    pending[1].fail({ errMsg: 'navigateTo:fail fixture retry' })
  } finally {
    page.onUnload()
  }
}

async function verifyLeapDayRelationshipAnniversary() {
  const session = { ...ready, couple: { ...couple, startDate: '2024-02-29' } }
  for (const day of ['2025-02-28', '2026-02-28', '2027-02-28', '2028-02-28', '2028-02-29']) {
    const run = fixture({ clock: beijingClock(`${day}T12:00:00`), bootstrap: async () => session })
    try {
      await startAnniversaryHome(run)
      const greeting = byClass(render(run.page.data), 'home-greeting--milestone')[0]
      if (day === '2028-02-28') assert.equal(greeting, undefined, day)
      else assert.match(text(greeting), new RegExp(`相伴 ${Number(day.slice(0, 4)) - 2024} 周年`), day)
    } finally {
      run.page.onUnload()
    }
  }
}

async function verifyPostcardClearedAfterEdit() {
  const clock = beijingClock()
  let row = moment('old-edited', { momentDate: '2024-02-20', content: '编辑前的正文' })
  const run = fixture({ clock, realApp: true, throughCloud: true, realHomeView: true,
    moments: async () => [row],
    randomOldMoments: async () => ({ items: [row], total: 1, remaining: 0 }),
    detailCloud(action, payload) {
      assert.equal(action, 'updateMomentFields')
      return row = { ...row, content: payload.content }
    },
  })
  const { page, actions } = run
  try {
    run.application.onShow({})
    await startAnniversaryHome(run)
    await dispatch(page, byClass(render(page.data), 'home-postcard__draw')[0], 'bindtap')
    assert.match(text(byClass(render(page.data), 'home-postcard')[0]), /编辑前的正文/)
    actions.length = 0
    page.onHide()
    clock.advanceTo('2026-02-20T12:00:05')
    await page.onShow()
    assert.ok(page.data.postcard, '未写入时返页保留明信片')
    assert.deepEqual(actions, [], '15 秒内未写入返页没有云调用')

    page.onHide()
    await run.updateMoment(row.id, { content: '编辑后的正文' })
    actions.length = 0
    await page.onShow()
    assert.match(text(render(page.data)), /编辑后的正文/)
    assert.doesNotMatch(text(render(page.data)), /编辑前的正文/)
    assert.equal(page.data.postcard, null)
    assert.equal(page.data.postcardLoading, false)
    assert.deepEqual(actions, ['bootstrap', 'listMoments', 'getNextAnniversary'], '仅重新读取原有首页数据')
  } finally {
    page.onUnload()
  }
}

async function verifyPostcardDrawCycles(full = false) {
  const clock = beijingClock()
  const requests = []
  const row = (id, momentDate) => ({ id, momentDate, authorRole: 'B', content: id })
  const pool = Array.from({ length: full ? 6 : 2 }, (_, index) => row(`old-${index}`, `2024-01-0${index + 1}`))
  const nextItems = full ? [row('old-unseen', '2023-12-01'), row('old-unseen-2', '2023-12-02')] : []
  const run = fixture({ clock, realApp: true, throughCloud: true, realHomeView: true,
    moments: async () => [row('today', '2026-02-20')],
    randomOldMoments(payload) {
      requests.push(structuredClone(payload))
      return requests.length === 1
        ? { items: pool, total: pool.length + nextItems.length, remaining: nextItems.length }
        : { items: nextItems, total: nextItems.length, remaining: 0 }
    },
  })
  run.application.onShow({})
  await startAnniversaryHome(run)
  const { page, actions, toasts } = run
  actions.length = 0
  await dispatch(page, byClass(render(page.data), 'home-postcard__draw')[0], 'bindtap')
  const first = page.data.postcard.id
  assert.equal(requests[0].today, '2026-02-20')
  assert.equal(requests[0].limit, 6)
  assert.deepEqual(requests[0].excludeIds, [])
  const drawAgain = () => dispatch(page, byClass(render(page.data), 'home-postcard__again')[0], 'bindtap')
  page.onHide()
  clock.advanceTo('2026-02-20T12:00:14.999')
  await page.onShow()
  await drawAgain()
  const second = page.data.postcard.id
  assert.notEqual(second, first)
  const drawn = [first, second]
  for (let index = 2; index < pool.length; index++) {
    await drawAgain()
    assert.ok(!drawn.includes(page.data.postcard.id))
    drawn.push(page.data.postcard.id)
  }
  assert.deepEqual(actions, ['listMoments'], '15 秒内返页和抽取池内剩余卡片均不增加云调用')
  if (!full) clock.advanceTo('2026-02-20T12:00:15')
  await drawAgain()
  assert.deepEqual(requests[1].excludeIds, drawn)
  if (full) {
    for (let index = 0; index < nextItems.length; index++) {
      const id = page.data.postcard.id
      assert.ok(nextItems.some(item => item.id === id) && !drawn.includes(id))
      drawn.push(id)
      assert.deepEqual([...page.postcardDrawnIds], drawn, '云端最后一批仍有本地未看卡片时保留抽取记录')
      await drawAgain()
    }
    assert.ok(drawn.includes(page.data.postcard.id))
    assert.notEqual(page.data.postcard.id, drawn.at(-1))
  } else {
    assert.equal(page.data.postcard.id, first)
  }
  assert.deepEqual([...page.postcardDrawnIds], [page.data.postcard.id], '所有候选都看完后才重开循环')
  assert.deepEqual(actions, ['listMoments', 'listMoments'], '新格式空结果不会退回最近记录接口')
  assert.deepEqual(toasts, [])
  page.onUnload()
}

async function verifyHomeAvatarResignsAfterOffline() {
  const fileID = 'cloud://fixture/avatar.jpg'
  const stale = 'https://example.invalid/avatar-stale.jpg'
  const fresh = 'https://example.invalid/avatar-fresh.jpg'
  const current = { ...ready, couple: { ...couple, memberB: { avatarUrl: fileID } } }
  let signings = 0
  let offline = false
  const clock = beijingClock()
  const run = fixture({ clock, initial: { ...current, coupleId: couple.id }, bootstrap: async () => current,
    resolveCover: async id => {
      assert.equal(id, fileID)
      signings++
      return offline ? '' : signings === 1 ? stale : fresh
    },
  })
  await startAnniversaryHome(run)
  await turn()
  const { page } = run
  assert.equal(page.data.youAvatar, stale)
  const avatarError = src => page.onYouAvatarError({ currentTarget: { dataset: { src } } })
  offline = true
  avatarError(stale)
  await turn()
  assert.equal(signings, 2)
  assert.equal(page.data.youAvatar, '')
  assert.equal(!!page.avatarLinks.get(fileID).retried, false)
  offline = false
  page.onHide()
  await page.onShow()
  await turn()
  assert.equal(page.data.youAvatar, fresh)
  avatarError(fresh)
  await turn()
  assert.equal(page.avatarLinks.get(fileID).retried, true)
  assert.equal(page.data.youAvatar, '')
  assert.equal(signings, 3)
  page.onHide()
  clock.advanceTo('2026-02-20T12:00:30')
  await page.onShow()
  assert.equal(signings, 3, '失败后 30 秒内保留重试限制')
  page.onHide()
  clock.advanceTo('2026-02-20T12:00:30.001')
  await page.onShow()
  await turn()
  assert.equal(signings, 4)
  assert.equal(page.data.youAvatar, fresh, '30 秒后可再次加载已恢复的签链')
  page.onUnload()
}

async function verifyHomeAvatarErrorDuringSigning() {
  const fileID = 'cloud://fixture/avatar.jpg'
  const stale = 'https://example.invalid/avatar-stale.jpg'
  const fresh = 'https://example.invalid/avatar-fresh.jpg'
  const current = { ...ready, couple: { ...couple, memberB: { avatarUrl: fileID } } }
  let signings = 0
  const run = fixture({ initial: { ...current, coupleId: couple.id }, bootstrap: async () => current,
    resolveCover: async () => ++signings === 1 ? stale : fresh,
  })
  const { page } = run
  const setData = page.setData.bind(page)
  page.setData = (patch, callback) => {
    setData(patch, callback)
    if (patch.youAvatar === stale) {
      assert.equal(page.avatarLinks.get(fileID).pending, true)
      page.onYouAvatarError({ currentTarget: { dataset: { src: stale } } })
      assert.equal(page.avatarLinks.get(fileID).needsRetry, true)
    }
  }
  await startAnniversaryHome(run)
  await turn()
  assert.equal(signings, 2)
  assert.equal(page.data.youAvatar, fresh)
  page.onUnload()
}

async function verifyLazyCoverReturnAndRefreshCancellation() {
  const clock = beijingClock()
  const pending = deferred()
  const rows = Array.from({ length: 5 }, (_, index) => moment(`photo-${index}`, { images: [`/photo-${index}.jpg`] }))
  const run = fixture({ clock, realApp: true, throughCloud: true, realHomeView: true,
    moments: attempt => attempt === 1 ? Promise.resolve(rows) : pending.promise,
  })
  run.application.onShow({})
  await startAnniversaryHome(run)
  const { page, actions } = run
  assert.equal(page.data.recent.length, 5)
  assert.ok(page.data.recent.slice(2).every(item => item.cover && item.coverState === 'loading'))
  actions.length = 0
  page.onHide()
  clock.advanceTo('2026-02-20T12:00:14.999')
  await page.onShow()
  assert.deepEqual(actions, [], '已有图片地址的屏外卡片不阻止 15 秒内复用首页')

  const refresh = page.onPullDownRefresh()
  await turn()
  assert.equal(page.data.recentLoading, true)
  page.onHide()
  assert.equal(page.data.recentLoading, false, '取消在途刷新立即结束最近记录骨架')
  pending.resolve([moment('stale')])
  await refresh
  assert.deepEqual(ids(page), rows.map(row => row.id))
  page.onUnload()
}

async function verifyPublishedWishTicket() {
  const run = fixture({ throughCloud: true })
  await startAnniversaryHome(run)
  const space = run.space()
  const key = 'ours_picked_ticket_v1'
  const draw = pickedAt => run.storage.set(key, { [space]: { id: 'one', mode: 'wishes', pickedAt, title: '看海' } })
  const compose = run.loadComposePage()
  compose.isSyncFormCurrent = compose.isDraftIdentityCurrent = () => true
  compose.draftIdentity = { coupleId: space }
  compose.wishFulfill = { coupleId: space, wishId: 'one', pickedAt: 41 }
  compose.pageHidden = true
  for (const redraw of [true, false]) {
    draw(41)
    const reply = deferred()
    run.store.listWishes = () => reply.promise
    compose.setData({ savedPublishId: 'published', saved: true, wishReceipt: true, wishSyncFailed: true })
    const pending = compose.retryWishLink()
    if (redraw) draw(42)
    reply.resolve({ items: [{ id: 'one', fulfilled: true, momentId: 'published' }] })
    await pending
    assert.equal(compose.data.wishSyncFailed, false)
    assert.equal(run.storage.get(key)[space]?.pickedAt, redraw ? 42 : undefined)
  }
  run.page.onUnload()
}

async function verifyPublicationSources() {
  const reads = []
  const run = fixture({ moments: async () => [moment('local', { images: ['small.jpg'], coverFileID: 'cloud://thumb' })],
    getMoment: async id => { reads.push(id); return { id, images: ['cloud://found'], location: { name: '海边' } } } })
  await startAnniversaryHome(run)
  const { page } = run
  const preview = { content: '一张旧照', authorRole: 'A', imageCount: 1, coverSource: 'small.jpg', coverOriginalSource: 'cloud://large' }
  const cards = page.homePostcardPool([{ ...preview, id: 'local' }, { ...preview, id: 'old', locationName: '湖畔' },
    { ...preview, id: 'missing', coverFileID: 'cloud://fallback', coverOriginalSource: '' }])
  const byId = id => cards.find(item => item.id === id)
  assert.equal(byId('local').coverOriginalSource, 'cloud://large')
  assert.equal(byId('old').cover, 'small.jpg')
  page.postcardHistory = ['old', 'local', 'missing'].map(byId)
  page.postcardWriteRevision = undefined
  page.postcardCursor = 1
  const save = () => page.onSavePostcard({ currentTarget: { dataset: { id: page.data.postcard.id } } })
  const image = () => {
    const { attr } = nodes(render(page.data)).find(n => n.tag === 'wx-postcard-sheet')
    return attr.imageUrl ?? attr['image-url']
  }
  await page.turnPostcard(-1)
  save()
  assert.equal(image(), 'cloud://large')
  page.onClosePostcardExport()
  await page.turnPostcard(1)
  save()
  assert.equal(image(), 'cloud://large')
  assert.deepEqual(reads, [])
  page.onClosePostcardExport()
  await page.turnPostcard(1)
  save()
  assert.equal(image(), 'cloud://fallback')
  await turn()
  assert.equal(image(), 'cloud://fallback', '补读不得重置当前裁切')
  page.onClosePostcardExport()
  await page.turnPostcard(-1)
  await page.turnPostcard(1)
  save()
  assert.equal(image(), 'cloud://found')
  assert.deepEqual(reads, ['missing'])
  page.onClosePostcardExport()
  page.onUnload()
}

async function verifyPartnerNoteAcknowledgesNavigation() {
  let server = ready
  let navigation
  let feed = []
  const run = fixture({ bootstrap: async () => server, moments: async () => feed,
    navigate(options) { navigation = options },
  })
  await startAnniversaryHome(run)
  const { page, storage } = run
  for (const [fields, expected] of [
    [{ content: '海边   日落', imageCount: 1 }, '写下了『海边 日落』'],
    [{ imageCount: 1 }, '留下了一张照片'], [{ imageCount: 1, livePhotoCount: 1 }, '留下了一组照片'],
    [{ hasVoice: true }, '留了一段声音'],
    [{ capsuleLocked: true, content: '不能展示', imageCount: 3 }, '寄来一封时光胶囊'],
  ]) {
    page.rememberPartnerMemories([{ id: 'week-old', authorRole: 'A', createdAt: 1, content: '', ...fields }], page.currentHomeRequest())
    const note = text(byClass(render(page.data), 'partner-note__copy')[0])
    assert.equal(note, page.data.themName + expected)
    assert.doesNotMatch(note, /刚刚|点击翻看|不能展示/)
  }
  feed = [
    moment('partner-new', { authorRole: 'A', createdAt: 20, momentDate: '2026-02-19' }),
    moment('partner-older', { authorRole: 'A', createdAt: 10, momentDate: '2026-02-19' }),
    moment('partner-oldest', { authorRole: 'A', createdAt: 5, momentDate: '2026-02-19' }),
    moment('own-note', { authorRole: 'B', createdAt: 15, momentDate: '2026-02-19' }),
  ]
  await page.onPullDownRefresh()
  assert.equal(page.data.partnerNote.id, 'partner-new')
  assert.equal(page.data.partnerNote.count, 3)
  const clickNote = (id = 'partner-new') => page.onTapPartnerNote({ currentTarget: { dataset: { id } } })
  clickNote()
  const query = new URL(navigation.url, 'https://example.invalid').searchParams
  assert.equal(query.get('id'), 'partner-new')
  assert.deepEqual(JSON.parse(query.get('filters')), { authorFilter: 'partner' })
  navigation.fail()
  assert.equal(page.data.partnerNote.id, 'partner-new')
  assert.equal(storage.get(page.partnerWatermarkKey()), 0)
  clickNote()
  navigation.success()
  assert.equal(page.data.partnerNote.id, 'partner-older')
  assert.equal(page.data.partnerNote.count, 2)
  assert.equal(storage.get(page.partnerWatermarkKey()), 0)
  assert.deepEqual(Array.from(storage.get(page.partnerSeenIdsKey())), ['partner-new'])
  assert.match(JSON.stringify(render(page.data)), /又写了 2 页/)

  page.onHide()
  page.setHomeScope(page.accountScope, true)
  await page.onShow()
  assert.equal(page.data.partnerNote.count, 2, '从本地恢复时只排除已经打开的那条')
  page.openRecentMoment('partner-oldest', true)
  navigation.success()
  assert.equal(page.data.partnerNote.count, 1)
  assert.equal(page.data.partnerNote.id, 'partner-older')

  page.onHide()
  await page.onShow()
  page.onDismissPartnerNote({ currentTarget: { dataset: { id: 'partner-older' } } })
  assert.equal(page.data.partnerNote, null)
  assert.equal(storage.get(page.partnerWatermarkKey()), 20, '关闭时水位推进至最新时间戳，即使最新一条已经读过')
  assert.equal(page.seenPartnerIds.size, 0)
  assert.equal(storage.has(page.partnerSeenIdsKey()), false)

  feed = [31, 32, 33].map(createdAt => moment(`partner-${createdAt}`, { authorRole: 'A', createdAt }))
  await page.onPullDownRefresh()
  for (const [id, remaining] of [['partner-33', 2], ['partner-31', 1], ['partner-32', 0]]) {
    page.markPartnerMemorySeen(id)
    assert.equal(page.data.partnerNote?.count ?? 0, remaining)
    assert.equal(storage.get(page.partnerWatermarkKey()), remaining ? 20 : 33)
  }
  assert.equal(page.seenPartnerIds.size, 0, '逐条读完三条后清空单条已读记录')
  assert.equal(storage.has(page.partnerSeenIdsKey()), false)
  page.onHide()
  page.setHomeScope(page.accountScope, true)
  await page.onShow()
  assert.equal(page.data.partnerNote, null, '恢复首页时已读动态不会复活')

  feed = [moment('partner-later', { authorRole: 'A', createdAt: 40, momentDate: '2026-02-19' })]
  page.onHide()
  await page.onShow()
  assert.equal(page.data.partnerNote.id, 'partner-later')
  clickNote('partner-later')
  assert.equal(navigation.url, '/pages/moment-detail/moment-detail?id=partner-later')
  navigation.fail()
  server = { ...ready, couple: { ...couple, memberB: null } }
  await page.onPullDownRefresh()
  assert.equal(page.data.partnerNote, null)
  assert.equal(page.partnerMemories.length, 0)
  page.onUnload()
}

const homeCss = fs.readFileSync(path.join(sourceDir, 'home.wxss'), 'utf8')
const coverLine = 'TA 把这张照片放上了扉页'
const frontSession = (version = 1, props = {}) => ({
  ...cached, capabilities: { coupleCover: true }, couple: {
    ...couple, memberA: { openid: 'other', nickname: '同名' }, memberB: { openid: ready.openid, nickname: '同名' },
    coverVersion: version, coverPhotoVersion: version, coverUpdatedByRole: 'A',
    cover: { schemaVersion: 1, fileID: `cloud://fixture/covers/${couple.id}/${version}.jpg`, source: 'album', bytes: 200,
      width: 400, height: 800, home: { x: 0, y: 1, fit: 'contain', scale: 2 }, profile: { x: 1, y: 0, fit: 'fill', scale: 2 } },
    ...props,
  },
})
const plates = page => byClass(render(page.data), 'plate')
const seenCovers = run => [...run.storage].filter(([key]) => key.startsWith('OURS_COVER_SEEN_'))
const homeGreetingText = page => text(byClass(render(page.data), 'home-greeting')[0])

async function verifyFrontCold() {
  const start = frontSession(), boot = deferred(), ann = deferred()
  const run = fixture({ initial: start, realHomeView: true, bootstrap: () => boot.promise, nextAnn: () => ann.promise })
  const { page, storage, cachedCovers } = run
  storage.set('OURS_THEME_ID', 'darkroom')
  cachedCovers.set(start.couple.cover.fileID, 'https://fixture.test/cached')
  const shown = page.onShow()
  const [photo] = plates(page)
  assert.equal(photo.attr.src, 'https://fixture.test/cached', '首个同步渲染直接挂载已缓存封面')
  assert.equal(photo.attr.lazyLoad, false)
  assert.match(photo.attr.style, /^width:100rpx;height:200rpx;transform:translate3d\(167rpx,0rpx,0\)/)
  assert.equal(byClass(render(page.data), 'lit').length, 0)
  assert.equal(byClass(render(page.data), 'hero').length, 1)
  assert.match(page.data.themeStyle, /--c-cover-dim:0\.12/)
  assert.match(page.data.themeStyle, /--c-bg-rgb:\d+,\d+,\d+/)
  dispatch(page, photo, 'bindload')
  assert.equal(byClass(render(page.data), 'lit').length, 1)
  assert.notEqual(homeGreetingText(page), coverLine)
  boot.resolve(start)
  await turn()
  assert.equal(run.calls.ann, 1)
  assert.notEqual(homeGreetingText(page), coverLine)
  assert.deepEqual(seenCovers(run), [])
  let painted
  const submit = page.setData
  page.setData = (patch, done) => {
    if (patch.coverNotice) { submit(patch); painted = done }
    else submit(patch, done)
  }
  ann.resolve(null)
  await shown
  assert.equal(homeGreetingText(page), coverLine)
  assert.deepEqual(seenCovers(run), [], '渲染回调前不写入已读')
  painted()
  assert.deepEqual(seenCovers(run), [['OURS_COVER_SEEN_' + JSON.stringify([ready.openid, couple.id, 'B']), 1]])
  assert.equal(page.onShareAppMessage().imageUrl, '/assets/share-cover.png')
  assert.ok(!JSON.stringify(page.onShareAppMessage()).includes('fixture.test'))
  page.onHide()
  await page.onShow()
  assert.notEqual(homeGreetingText(page), coverLine)
  assert.equal(plates(page)[0].attr['data-id'], photo.attr['data-id'])
  page.onUnload()
}

async function verifyFrontPriority() {
  const today = { id: 'special', title: '纪念日'.repeat(25), daysLeft: 0, label: '今天' }
  for (const obstacle of ['ann', 'milestone', 'failed', 'mine', 'hidden']) {
    let block = true
    const server = () => frontSession(2, { startDate: obstacle === 'milestone' && block ? '2025-02-20' : couple.startDate,
      coverUpdatedByRole: obstacle === 'mine' ? 'B' : 'A' })
    const run = fixture({ initial: server(), bootstrap: async () => server(), nextAnn: async () => {
      if (block && obstacle === 'failed') throw Error('纪念日未确认')
      return block && obstacle === 'ann' ? today : null
    } })
    const { page } = run
    run.cachedCovers.set(server().couple.cover.fileID, 'https://fixture.test/cover')
    await page.onShow()
    if (obstacle === 'hidden') page.onHide()
    assert.notEqual(homeGreetingText(page), coverLine)
    assert.deepEqual(seenCovers(run), [])
    dispatch(page, plates(page)[0], 'bindload')
    if (obstacle === 'ann') assert.ok(homeGreetingText(page).includes(today.title))
    if (obstacle === 'milestone') assert.match(homeGreetingText(page), /周年/)
    assert.notEqual(homeGreetingText(page), coverLine, obstacle)
    assert.deepEqual(seenCovers(run), [], obstacle)
    block = false
    if (obstacle === 'hidden') await page.onShow()
    else await page.onPullDownRefresh()
    assert.equal(homeGreetingText(page) === coverLine, obstacle !== 'mine', obstacle)
    assert.equal(seenCovers(run).length, Number(obstacle !== 'mine'))
    page.onUnload()
  }
}

async function verifyFrontSwap() {
  let server = frontSession(1, { coverUpdatedByRole: 'B' })
  const pending = deferred(), signs = []
  const run = fixture({ initial: server, bootstrap: async () => server, throughCloud: true, realApp: true,
    detailCloud: async (action, payload) => {
      assert.equal(action, 'updateCoupleCover')
      assert.equal(payload.coupleId, couple.id)
      return { couple: server.couple }
    },
    moments: async () => [moment('past', { momentDate: '2026-02-14' })],
    randomOldMoments: async () => ({ items: [], total: 0, remaining: 0 }),
    resolveCover: id => { signs.push(id); return pending.promise },
  })
  const { page, session, cloudApi, cachedCovers } = run
  run.application.onShow({})
  cachedCovers.set(server.couple.cover.fileID, 'https://fixture.test/1')
  await page.onLoad({})
  await page.onShow()
  const old = plates(page)[0]
  dispatch(page, old, 'bindload')
  await page.onDrawPostcard()
  assert.equal(page.data.postcard.id, 'past')
  const history = page.postcardHistory, revision = cloudApi.getHomeWriteRevision()
  const change = async next => {
    page.onHide()
    server = next
    const version = cloudApi.getCoupleCoverWriteRevision()
    const result = cloudApi.callOurs('updateCoupleCover', { coupleId: couple.id })
    assert.equal(cloudApi.getCoupleCoverWriteRevision(), undefined)
    assert.equal(cloudApi.getHomeWriteRevision(), revision, '写封面期间也不能使抽卡历史失效')
    assert.equal(session.applyCoupleCoverUpdate((await result).couple), true)
    assert.equal(cloudApi.getCoupleCoverWriteRevision(), version + 1)
    const reads = run.actions.length
    await page.onShow()
    assert.equal(run.actions.length, reads, '命中会话时封面单独更新，无需重拉其他首页数据')
    assert.equal(cloudApi.getHomeWriteRevision(), revision)
    assert.equal(page.postcardHistory, history)
    assert.equal(page.data.postcard.id, 'past')
  }
  await change(frontSession(2))
  assert.equal(plates(page)[0].attr.src, old.attr.src)
  assert.deepEqual(signs, [server.couple.cover.fileID])
  const wide = frontSession(3)
  wide.couple.cover = { ...wide.couple.cover, width: 868, height: 400, home: wide.couple.cover.profile, profile: wide.couple.cover.home }
  cachedCovers.set(wide.couple.cover.fileID, 'https://fixture.test/3')
  await change(wide)
  pending.resolve('https://fixture.test/late')
  await turn()
  const [kept, incoming] = plates(page)
  assert.equal(kept.attr.src, old.attr.src)
  assert.match(kept.attr.class, /lit/)
  assert.equal(incoming.attr.src, 'https://fixture.test/3')
  assert.match(incoming.attr.style, /^width:868rpx;height:400rpx;transform:translate3d\(-434rpx,0rpx,0\)/)
  assert.deepEqual(seenCovers(run), [])
  dispatch(page, old, 'binderror')
  dispatch(page, old, 'bindload')
  assert.equal(plates(page).length, 2)
  dispatch(page, incoming, 'bindload')
  assert.equal(plates(page).at(-1).attr.src, incoming.attr.src)
  assert.equal(plates(page).length, 2, '淡入第一帧仍保留上一张，避免短暂白屏')
  dispatch(page, plates(page).at(-1), 'bindtransitionend')
  assert.equal(plates(page).length, 1, '淡入结束释放旧图')
  assert.equal(homeGreetingText(page), coverLine)
  assert.equal(seenCovers(run)[0][1], 3)
  const at = run.patches.length, calls = run.actions.length
  await page.onShow()
  assert.equal(run.actions.length, calls)
  assert.deepEqual(run.patches.slice(at), [], '同一版本复用不重挂也不发补丁')
  await change(frontSession(4, { cover: null }))
  dispatch(page, incoming, 'bindload')
  assert.equal(plates(page).length, 0)
  assert.equal(byClass(render(page.data), 'jacket').length, 0)
  assert.notEqual(homeGreetingText(page), coverLine)
  page.onUnload()
}

async function verifyFrontFallback() {
  const start = frontSession(), signed = deferred()
  let calls = 0
  const run = fixture({ initial: start, bootstrap: async () => start, realHomeView: true,
    resolveCover: () => { calls++; return signed.promise } })
  run.cachedCovers.set(start.couple.cover.fileID, 'https://fixture.test/expired')
  const { page } = run
  await page.onShow()
  const glow = page.data.daylightGlow
  const expired = plates(page)[0]
  dispatch(page, expired, 'binderror')
  dispatch(page, expired, 'binderror')
  dispatch(page, expired, 'bindload')
  assert.equal(calls, 1)
  assert.equal(plates(page).length, 0)
  signed.resolve('https://fixture.test/new')
  await turn()
  const renewed = plates(page)[0]
  assert.equal(renewed.attr.src, 'https://fixture.test/new')
  dispatch(page, expired, 'bindload')
  dispatch(page, renewed, 'binderror')
  dispatch(page, renewed, 'bindload')
  await turn()
  assert.equal(calls, 1)
  assert.equal(byClass(render(page.data), 'jacket').length, 0)
  assert.equal(plates(page).length, 0)
  assert.ok(glow && page.data.daylightGlow === glow)
  assert.deepEqual(run.toasts, [])
  assert.deepEqual(seenCovers(run), [])
  page.onUnload()
  for (const props of [{ memberB: null }, { cover: undefined }, { cover: { ...start.couple.cover, fileID: ' ' } },
    { cover: { ...start.couple.cover, width: 0 } }]) {
    const other = frontSession(1, props)
    const f = fixture({ initial: other, bootstrap: async () => other, resolveCover: () => { calls++; return '' } })
    await f.page.onShow()
    assert.equal(plates(f.page).length, 0)
    assert.equal(calls, 1)
    f.page.onUnload()
  }
}

async function verifyFrontIdentity() {
  for (const axis of ['openid', 'role', 'coupleId', 'coverVersion']) {
    let server = frontSession()
    const run = fixture({ initial: server, bootstrap: async () => server })
    run.cachedCovers.set(server.couple.cover.fileID, 'https://fixture.test/same')
    const { page } = run
    await page.onShow()
    const stale = plates(page)[0]
    let receipt
    const set = page.setData
    page.setData = (data, done) => { set(data); if (data.coverNotice) receipt = done; else done?.() }
    dispatch(page, stale, 'bindload')
    assert.equal(typeof receipt, 'function')
    server = frontSession()
    if (axis === 'openid') server.openid = 'alt'
    if (axis === 'role') server.role = 'A'
    if (axis === 'coupleId') server.couple.id = 'alt'
    if (axis === 'coverVersion') server.couple.coverVersion++
    await run.syncExternalSession()
    receipt()
    assert.deepEqual(seenCovers(run), [], axis)
    page.onHide()
    await page.onShow()
    const now = plates(page).at(-1)
    assert.notEqual(now.attr['data-id'], stale.attr['data-id'])
    if (axis !== 'coverVersion') assert.equal(plates(page).length, 1, '换身份后不可保留旧图')
    dispatch(page, stale, 'binderror')
    dispatch(page, stale, 'bindload')
    assert.equal(byClass(render(page.data), 'lit').length, axis === 'coverVersion' ? 1 : 0)
    assert.deepEqual(seenCovers(run), [])
    page.onUnload()
    const count = run.patches.length
    dispatch(page, now, 'bindload')
    assert.equal(run.patches.length, count)
  }
}

async function verifyStampMotion() {
  const clock = beijingClock(), reply = deferred()
  const note = { id: 'new', content: '一起吃饭', fromRole: 'A', toRole: 'B', createdAt: clock.Date.now() }
  const writes = []
  const run = fixture({ throughCloud: true, clock, async ritualCloud(action, payload) {
    if (action === 'getLatestNote') return { unread: note, latest: note, unreadCount: 1 }
    if (action === 'getCapsuleSummary') return { unlockedToday: [] }
    if (action === 'listNotes') return [{ ...note, id: 'prior', readAt: 1 }]
    assert.equal(action, 'markNoteRead')
    writes.push(payload.noteId)
    return writes.length === 1 ? reply.promise : { ok: true }
  } })
  const { page } = run
  await page.onShow()
  await turn()
  await page.onOpenDesk()
  const find = name => byClass(render(page.data), name)[0]
  const history = () => byClass(find('desk-sheet'), 'desk-note__receipt')[0].attr.class
  const tap = () => dispatch(page, find('desk-note__action'), 'bindtap')
  const first = tap()
  await tap()
  assert.deepEqual(writes, ['new'])
  assert.equal(find('stamped'), undefined)
  reply.resolve(new Error('本次写入失败'))
  await first
  assert.equal(find('stamped'), undefined)
  assert.equal(byClass(find('desk-note__paper'), 'desk-note__receipt').length, 0)
  assert.equal(history(), 'desk-note__receipt')
  await tap()
  assert.deepEqual(writes, ['new', 'new'])
  assert.equal(text(byClass(find('stamped'), 'desk-note__receipt')[0]), '已阅 ✓')
  assert.equal(byClass(find('desk-sheet'), 'stamped').length, 0)
  assert.equal(history(), 'desk-note__receipt')
  clock.advanceTo(clock.Date.now() + 649)
  assert.ok(find('stamped'))
  clock.advanceTo(clock.Date.now() + 1)
  assert.equal(find('stamped'), undefined)
  assert.equal(history(), 'desk-note__receipt')
  page.onUnload()
  assert.equal(clock.pending(), 0)
}

async function verifyDrawMotion() {
  const next = deferred(), pulses = []
  const record = id => moment(id, { momentDate: '2026-02-15' })
  let calls = 0
  const run = fixture({ throughCloud: true, realHomeView: true, moments: async () => [record('one')],
    randomOldMoments: () => ++calls === 1 ? { items: [], total: 1, remaining: 1 } : next.promise,
    sheetWx: { vibrateShort: ({ type }) => pulses.push(type) } })
  const { page } = run
  await page.onShow()
  const find = name => byClass(render(page.data), name)[0]
  const touch = x => ({ identifier: 8, clientX: x, clientY: 8 })
  const swipe = x => {
    page.onPostcardTouchStart({ touches: [touch(80)] })
    return page.onPostcardTouchEnd({ changedTouches: [touch(x)] })
  }
  await page.onDrawPostcard()
  assert.equal(page.data.postcard.id, 'one')
  const pending = swipe(0)
  await turn()
  assert.equal(page.data.postcardLoading, true)
  assert.equal(page.data.postcard.id, 'one')
  assert.equal(find('draw'), undefined)
  assert.deepEqual(pulses, ['light'])
  next.resolve({ items: [record('two')], total: 1, remaining: 0 })
  await pending
  assert.equal(page.data.postcard.id, 'two')
  assert.ok(find('draw'))
  assert.equal(find('back'), undefined)
  await swipe(160)
  assert.equal(page.data.postcard.id, 'one')
  assert.ok(find('back'))
  await swipe(160)
  assert.equal(pulses.length, 3, '没有更早的一张时不震动')
  await dispatch(page, find('home-postcard__again'), 'bindtap')
  assert.equal(page.data.postcard.id, 'two')
  assert.ok(find('draw'))
  assert.equal(find('back'), undefined)
  assert.deepEqual(pulses, Array(4).fill('light'))
  page.onUnload()
  const solo = fixture({ moments: async () => [record('only')], sheetWx: { vibrateShort: () => pulses.push('solo') } })
  await solo.page.onShow()
  await solo.page.onDrawPostcard()
  const before = solo.patches.length
  await solo.page.onDrawPostcard()
  assert.equal(solo.page.data.postcard.id, 'only')
  assert.equal(pulses.length, 5)
  assert.ok(!solo.patches.slice(before).some(p => 'postcardFade' in p || 'postcard' in p))
  solo.page.onUnload()
}

async function verifyFocusAndEntry() {
  const feed = deferred(), ann = deferred(), pulses = []
  const run = fixture({ moments: () => feed.promise, nextAnn: () => ann.promise,
    sheetWx: { vibrateShort: ({ type }) => pulses.push(type) } })
  const { page, patches } = run
  const find = name => byClass(render(page.data), name)
  const pending = page.onShow()
  await turn()
  assert.equal(find('enter').length, 2, 'Bento 首屏渲染即挂入场类，不在请求回包后再二次闪隐重播')
  feed.resolve([1, 2, 3, 4].map(i => moment('row' + i, { images: ['/photo' + i] })))
  await turn()
  assert.equal(find('enter').length, 2)
  assert.equal(find('pan').length, 4, '多图照片加载前即预留稳定缩放，完成时仅淡入不突跳')
  ann.resolve(null)
  await pending
  assert.equal(find('enter').length, 2)
  for (const image of find('recent-card__image')) dispatch(page, image, 'bindload', { width: 1024, height: 900 })
  assert.equal(find('pan').length, 4)
  assert.equal(find('anim-card-rise').length, 1)
  assert.equal(find('recent-slot')[0].attr.hoverClass, 'u-press--photo')
  assert.equal(find('recent-card')[0].attr.hoverClass, undefined)
  assert.equal(find('focus')[0].attr['data-id'], 'row1')
  assert.deepEqual(find('away').map(n => n.attr['data-id']), ['row2', 'row3', 'row4'])
  const scroll = scrollLeft => dispatch(page, find('recent__scroller')[0], 'bindscroll', { scrollWidth: 1360, scrollLeft })
  scroll(339)
  const count = patches.length
  scroll(341)
  scroll(352)
  assert.equal(patches.length, count)
  assert.equal(page.data.recentPosition, 2)
  for (const [name, id] of [['prior', 'row1'], ['focus', 'row2'], ['later', 'row3']]) {
    assert.deepEqual(find(name).map(n => n.attr['data-id']), [id])
  }
  assert.deepEqual(find('away').map(n => n.attr['data-id']), ['row1', 'row3', 'row4'])
  scroll(680)
  assert.equal(page.data.recentPosition, 3)
  assert.equal(find('focus')[0].attr['data-id'], 'row3')
  assert.deepEqual(find('away').map(n => n.attr['data-id']), ['row1', 'row2', 'row4'], '滑到第 3 张时第 1 张仍保持 .away 缩放类')
  assert.deepEqual(pulses, [])
  const [first, second] = page.data.recent
  assert.equal(byClass(render({ ...page.data, recent: [first, { ...second, hasVideo: true }] }), 'pan').length, 2)
  for (const recent of [[first], [{ ...first, hasVoice: true }, { ...second, coverState: 'error' }],
    [{ ...first, capsuleLocked: true }, { ...second, hasVideo: true, photoAlbum: false }]]) {
    const tree = render({ ...page.data, recent, recentPosition: 1 })
    assert.equal(byClass(tree, 'pan').length, 0)
    if (recent.length === 1) {
      assert.equal(byClass(tree, 'focus').length, 0)
      assert.equal(byClass(tree, 'away').length, 0)
    }
  }
  const calls = { ...run.calls }
  dispatch(page, find('hero__time-toggle')[0], 'bindtap')
  assert.equal(find('lean').length, 1)
  assert.equal(find('lean')[0].attr.ariaHidden, true)
  assert.equal(byClass(find('lean')[0], 'hero__avatar').length, 2)
  assert.deepEqual(run.calls, calls)
  assert.deepEqual(pulses, ['light'])
  dispatch(page, find('hero__time-toggle')[0], 'bindtap')
  assert.equal(find('lean').length, 0)
  assert.deepEqual(pulses, ['light', 'light'])
  page.onHide()
  await page.onShow()
  assert.equal(patches.filter(p => p.bentoTop).length, 1)
  assert.equal(patches.filter(p => p.bentoShortcuts).length, 1)
  page.onUnload()
}

async function verifyDayRollMotion() {
  const clock = beijingClock('2026-02-20T23:59:59')
  let server = ready
  const { page, patches } = fixture({ clock, bootstrap: async () => server })
  const rolls = () => patches.filter(p => p.roll === true).map(p => p.days)
  const number = () => byClass(render(page.data), 'hero__day-num')[0]
  await page.onShow()
  const first = page.data.days
  assert.doesNotMatch(number().attr.class, /roll/)
  clock.advanceTo('2026-02-21T00:00:00')
  await turn()
  assert.equal(text(number()), String(first + 1))
  assert.match(number().attr.class, /roll/)
  assert.deepEqual(rolls(), [first + 1])
  page.onHide()
  await page.onShow()
  assert.deepEqual(rolls(), [first + 1], '同日重入不重挂')
  page.onHide()
  clock.advanceTo('2026-02-22T00:00:00')
  await page.onShow()
  assert.deepEqual(rolls(), [first + 1, first + 2])
  server = { ...ready, couple: { ...couple, startDate: '2026-01-09' } }
  await page.onPullDownRefresh()
  assert.equal(page.data.days, first + 3)
  assert.doesNotMatch(number().attr.class, /roll/)
  page.onHide()
  clock.advanceTo('2026-02-24T00:00:00')
  await page.onShow()
  assert.doesNotMatch(number().attr.class, /roll/)
  page.onHide()
  clock.advanceTo('2026-02-25T00:00:00')
  server = { ...server, couple: { ...server.couple, id: 'switched' } }
  await page.onShow()
  assert.doesNotMatch(number().attr.class, /roll/)
  assert.equal(text(number()), String(first + 6))
  assert.deepEqual(rolls(), [first + 1, first + 2], '跨日后云端才确认换空间，乐观更新也不能先播一次')
  page.onUnload()
  assert.equal(clock.pending(), 0)
}

async function verifyHomeMotionStyles() {
  const css = homeCss.replace(/\s+/g, '')
  const has = str => assert.ok(css.includes(str), `缺少 ${str}`)
  for (const fragment of [
    '.jacket.hero__row{position:relative;min-height:200rpx', 'width:434rpx;height:200rpx;overflow:hidden',
    '.jacket.hero__copy{display:flex;flex-direction:column;align-items:flex-start',
    '.hero__byline{display:flex;align-items:center',
    '.jacket.hero__avatar{width:48rpx;height:48rpx', '.plate{opacity:0;transition:opacity160ms',
    '.plate.lit,.plate.lit+.shade{opacity:1',
    '.shade{background:rgba(0,0,0,var(--c-cover-dim,0));box-shadow:inset0012rpx10rpxvar(--c-bg);opacity:0;transition:opacity160ms',
    '.front::after{', 'rgba(var(--c-bg-rgb),.92)10%',
    '--clear:rgba(var(--c-bg-rgb),0)', 'var(--clear)85%,var(--c-bg)', 'var(--c-bg),var(--clear)10%,var(--clear)80%,var(--c-bg)',
    'button.hero__time-toggle{', 'font-weight:400',
    '.desk-note__actions{', 'min-width:calc(88px+3rpx)',
    '.desk-note__actions.desk-note__receipt{box-sizing:border-box;min-width:44px;text-align:center',
    '.recent-card__media{', 'border-radius:28rpx28rpx00;overflow:hidden',
    '.desk-note__paper.stamped::after{transform-origin:topright;animation:flatten160msforwards',
    '.desk-note__paper.stamped.desk-note__receipt{animation:stamp220ms90msboth',
    'scale(1.12)', 'scale(1)rotate(-6deg)', '.back{--x:-16rpx;--tilt:-1.1deg',
    'translate(var(--x,16rpx),6rpx)rotate(var(--tilt,1.1deg))', 'animation:draw230msvar(--glide)',
    '--glide:cubic-bezier(0.22,1,0.36,1)', 'transform:scale(1);transition:transform200msvar(--glide)',
    'scale(.985)', '--pan:-4rpx', '--pan:4rpx', 'translateX(var(--pan,0))scale(1.016)',
    'animation:lean260ms', '--lean:-5rpx', 'translateX(var(--lean,5rpx))', 'animation:roll180ms', 'translateY(5rpx)',
    '.capsule-seal.capsule-seal__wax{animation:warm720ms', '.home-greeting--anniversary.home-greeting__pilltext{animation:glint420ms',
    'animation:home-postcard-reveal220ms', 'translateY(6rpx)', '.enter+.enter{animation-delay:45ms',
  ]) has(fragment)
  assert.doesNotMatch(homeCss, /rotate[XY]\(180|object-position|infinite/)
  assert.equal((css.match(/animation:stamp/g) ?? []).length, 1)
  const reduce = css.split('@media(prefers-reduced-motion:reduce){')[1].split('}}')[0]
  assert.ok(reduce.includes('.plate,.shade,.recent-card,.recent-card__image{transition:none'))
  assert.ok(reduce.includes('.recent-card,.panimage{transform:none'))
  for (const name of ['.desk-note__paper.stamped::after', '.desk-note__paper.desk-note__receipt', '.draw',
    '.hero__avatar', '.roll', '.capsule-seal__wax', '.home-greeting__pilltext', '.enter', '.home-postcard__paper']) {
    assert.ok(reduce.includes(name), name)
  }
  assert.match(reduce, /animation:none!important/)
  const appCss = fs.readFileSync(path.join(mini, 'app.wxss'), 'utf8')
  assert.match(appCss, /prefers-reduced-motion:\s*reduce[\s\S]*?\.anim-card-rise[^{}]+\{\s*animation:\s*none/)
  assert.match(appCss, /prefers-reduced-motion:\s*reduce[\s\S]*?\.u-press--photo[^{}]+\{\s*transform:\s*none/)
  const tree = render({ ready: true, bound: true, plates: [], recent: [], nextAnn: { isToday: true, title: '今天' },
    relationshipMilestone: '里程碑', coverNotice: true, capsuleToday: { id: 'due' }, nextLockedCapsule: { daysLeft: 2 } })
  const [pill] = byClass(tree, 'home-greeting__pill')
  assert.equal(text(pill.children[0]), '✦')
  assert.equal(byClass(tree, 'home-greeting--milestone').length, 0)
  assert.ok(!text(tree).includes(coverLine))
  assert.equal(byClass(byClass(tree, 'capsule-seal')[0], 'capsule-seal__wax').length, 1)
  const later = render({ ready: true, bound: true, plates: [], recent: [], nextLockedCapsule: { daysLeft: 1 } })
  assert.equal(byClass(later, 'capsule-seal__wax').length, 0)
}

async function verifyB4DeleteMomentAction() {
  const run = fixture({ throughCloud: true, realApp: true, detailCloud: async () => ({ ok: true }) })
  const space = run.space()
  const coverMoment = 'cover-moment-id'
  const s = run.session.getSession()
  s.couple = { ...s.couple, cover: { schemaVersion: 1, fileID: 'cloud://cover', source: 'moment', sourceMomentId: coverMoment, bytes: 1, width: 10, height: 10 } }
  await run.cloudApi.callOurs('updateMomentFields', { coupleId: space, momentId: coverMoment, content: 'updated' })
  assert.equal(run.session.getSession().couple.cover.sourceMomentId, coverMoment, '普通编辑保留挂载封面')
  await run.cloudApi.callOurs('deleteMoment', { coupleId: space, momentId: coverMoment })
  assert.equal(run.session.getSession().couple.cover, null, 'deleteMoment 动作透传到 session 并清理已删回忆封面')
  run.page.onUnload()
}

async function verifyB5PartnerCoverNoticeAttribution() {
  const base = frontSession(1, { coverPhotoVersion: 1, coverPhotoByRole: 'A', coverUpdatedByRole: 'A' })
  const roleASession = { ...base, role: 'A', openid: 'other' }
  const framingOnlyByB = {
    ...roleASession,
    couple: { ...base.couple, coverVersion: 2, coverPhotoVersion: 1, coverPhotoByRole: 'A', coverUpdatedByRole: 'B' },
  }
  const photoReplacedByB = {
    ...roleASession,
    couple: {
      ...base.couple, coverVersion: 3, coverPhotoVersion: 2, coverPhotoByRole: 'B', coverUpdatedByRole: 'B',
      cover: { ...base.couple.cover, fileID: 'cloud://fixture/covers/space/replaced.jpg' },
    },
  }
  let server = framingOnlyByB
  const run = fixture({ initial: roleASession, bootstrap: async () => server, realHomeView: true })
  const { page } = run
  run.cachedCovers.set(base.couple.cover.fileID, 'https://fixture.test/a-photo')
  run.cachedCovers.set(photoReplacedByB.couple.cover.fileID, 'https://fixture.test/b-photo')
  await page.onShow()
  dispatch(page, plates(page)[0], 'bindload')
  assert.equal(page.data.coverNotice, false)
  assert.notEqual(homeGreetingText(page), coverLine, 'A 设照片后 B 仅调构图，A 回首页不误触发提示')
  assert.deepEqual(seenCovers(run), [])
  server = photoReplacedByB
  page.onHide()
  await page.onShow()
  dispatch(page, plates(page).at(-1), 'bindload')
  assert.equal(page.data.coverNotice, true)
  assert.equal(homeGreetingText(page), coverLine, 'B 换新照片后 A 回首页正常提示')
  page.onUnload()
}

async function verifyB6FrontRecoveryOnTabSwitch() {
  const start = frontSession()
  let online = false
  let resolveCalls = 0
  const run = fixture({
    initial: start,
    bootstrap: async () => start,
    realHomeView: true,
    allowHomeCache: true,
    realApp: true,
    resolveCover: async () => {
      resolveCalls++
      return online ? 'https://fixture.test/recovered-cover' : ''
    },
  })
  const { page } = run
  page.route = 'pages/home/home'
  run.pageStack.push(page)
  run.application.onShow({})
  await page.onLoad({})
  await page.onShow()
  assert.equal(resolveCalls, 2, '首轮连续失败两次')
  assert.equal(plates(page).length, 0)
  assert.equal(page.frontFailed, true)
  online = true
  page.onHide()
  await page.onShow()
  assert.equal(resolveCalls, 3, '恢复网络后普通切 Tab 返回（即使命中 15s 缓存）自动重新加载封面')
  assert.equal(plates(page).length, 1)
  assert.equal(plates(page)[0].attr.src, 'https://fixture.test/recovered-cover')
  dispatch(page, plates(page)[0], 'bindload')
  assert.equal(page.frontFailed, false)
  assert.equal(byClass(render(page.data), 'lit').length, 1)
  page.onUnload()
}

async function verifyP5BatchedCoverAndAvatarAndOriginalFallback() {
  const batches = []
  const session = {
    ...ready,
    couple: {
      ...couple,
      memberA: { openid: 'other', nickname: '甲', avatarUrl: 'cloud://fixture/avatar-a.jpg' },
      memberB: { openid: ready.openid, nickname: '乙', avatarUrl: 'cloud://fixture/avatar-b.jpg' },
      coverVersion: 1,
      cover: { schemaVersion: 1, fileID: 'cloud://fixture/front-cover.jpg', source: 'album', bytes: 100, width: 400, height: 200 },
    },
  }
  const rows = [
    moment('p1', { coverUrl: 'cloud://thumb-1', coverFileID: 'cloud://thumb-1', coverOriginalSource: 'cloud://orig-1' }),
    moment('p2', { coverUrl: 'cloud://thumb-2', coverFileID: 'cloud://thumb-2', coverOriginalSource: 'cloud://orig-2' }),
    moment('p3', { coverUrl: 'cloud://thumb-3', coverFileID: 'cloud://thumb-3', coverOriginalSource: 'cloud://orig-3' }),
  ]
  const run = fixture({
    initial: null,
    bootstrap: async () => session,
    moments: async () => rows,
    async getTempFileURL({ fileList }) {
      const ids = Array.from(fileList)
      batches.push(ids)
      return {
        fileList: ids.map(fileID => ({
          fileID,
          status: fileID.startsWith('cloud://thumb-') ? -1 : 0,
          tempFileURL: fileID.startsWith('cloud://thumb-') ? '' : `https://fixture.test/${encodeURIComponent(fileID)}`,
        })),
      }
    },
  })
  const { page } = run
  await page.onLoad({})
  await page.onShow()
  await turn()
  const frontBatch = batches.find(batch => batch.includes('cloud://fixture/front-cover.jpg'))
  assert.ok(frontBatch, '封面与头像应合批请求')
  assert.deepEqual(
    [...frontBatch].sort(),
    ['cloud://fixture/avatar-a.jpg', 'cloud://fixture/avatar-b.jpg', 'cloud://fixture/front-cover.jpg'],
    '封面与双人头像合并进单次 resolveCloudUrls 批量请求',
  )
  assert.equal(page.data.youAvatar, 'https://fixture.test/cloud%3A%2F%2Ffixture%2Favatar-b.jpg')
  assert.equal(page.data.themAvatar, 'https://fixture.test/cloud%3A%2F%2Ffixture%2Favatar-a.jpg')
  assert.equal(plates(page)[0].attr.src, 'https://fixture.test/cloud%3A%2F%2Ffixture%2Ffront-cover.jpg')

  const originalBatches = batches.filter(batch => batch.some(id => id.startsWith('cloud://orig-')))
  assert.equal(originalBatches.length, 1, '多张缩略图失败回退原图时合并进单次批签')
  assert.deepEqual([...originalBatches[0]].sort(), ['cloud://orig-1', 'cloud://orig-2', 'cloud://orig-3'])
  assert.deepEqual(page.data.recent.map(r => r.cover), [
    'https://fixture.test/cloud%3A%2F%2Forig-1',
    'https://fixture.test/cloud%3A%2F%2Forig-2',
    'https://fixture.test/cloud%3A%2F%2Forig-3',
  ])
  page.onUnload()
}

async function verifyP6SyncCapsuleEmptyShortCircuit() {
  const day = '2026-02-20'
  const f = fixture({ throughCloud: true })
  await f.page.onShow()
  const spyReads = []
  const origSync = f.storage.get.bind(f.storage)
  f.storage.get = key => {
    if (key === 'ours_capsule_opened_v1') spyReads.push(key)
    return origSync(key)
  }
  f.page.capsuleDue = []
  f.page.syncCapsuleReminder(day)
  assert.deepEqual(spyReads, [], 'capsuleDue 为空数组时短路不读 ours_capsule_opened_v1')
  f.page.capsuleDue = [{ id: 'c1', unlockDate: day }]
  f.page.syncCapsuleReminder(day)
  assert.deepEqual(spyReads, ['ours_capsule_opened_v1'], 'capsuleDue 非空时正常读取已开封记录')
  assert.equal(f.page.data.capsuleToday.id, 'c1')
  f.page.capsuleDue = []
  f.page.syncCapsuleReminder(day)
  assert.equal(f.page.data.capsuleToday, null)
  assert.equal(f.page.data.capsuleTodayCount, 0)
  assert.equal(spyReads.length, 1)
  f.page.onUnload()
}

async function verifyU4NoBentoFlash() {
  for (const mode of ['cached', 'uncached']) {
    const feed = deferred(), ann = deferred()
    const run = fixture({
      initial: mode === 'cached' ? cached : null,
      bootstrap: async () => ready,
      moments: () => feed.promise,
      nextAnn: () => ann.promise,
    })
    const { page } = run
    const seenWithoutEnter = { top: false, shortcuts: false }
    const origSetData = page.setData
    page.setData = (patch, done) => {
      origSetData(patch, done)
      const tree = render(page.data)
      for (const bento of byClass(tree, 'home-bento')) {
        const isShortcuts = bento.attr.class.includes('home-bento--shortcuts')
        const hasEnter = nodes(tree).some(n => n.attr?.class?.split(/\s+/).includes('enter') && nodes(n).includes(bento))
        if (!hasEnter) {
          if (isShortcuts) seenWithoutEnter.shortcuts = true
          else seenWithoutEnter.top = true
        }
      }
    }
    const showing = page.onShow()
    await turn()
    feed.resolve([moment('u4-row')])
    await turn()
    ann.resolve(null)
    await showing
    assert.deepEqual(seenWithoutEnter, { top: false, shortcuts: false }, `${mode}: 已展示的 Bento 模块绝不能在无 .enter 下先上屏再闪隐重播`)
    assert.equal(page.data.bentoTop, true)
    assert.equal(page.data.bentoShortcuts, true)
    page.onUnload()
  }
}

async function verifyU6CrossfadeReducedMotionAndJacketLayout() {
  const clock = beijingClock()
  let server = frontSession(1)
  const run = fixture({ initial: server, bootstrap: async () => server, clock, realHomeView: true })
  const { page, cachedCovers } = run
  cachedCovers.set(server.couple.cover.fileID, 'https://fixture.test/v1')
  await page.onShow()
  const first = plates(page)[0]
  dispatch(page, first, 'bindload')
  const tree1 = render(page.data)
  assert.equal(byClass(tree1, 'shade').length, 1)
  assert.equal(byClass(tree1, 'hero__byline').length, 1)
  assert.equal(byClass(byClass(tree1, 'hero__byline')[0], 'hero__avatars').length, 1, '有封面时头像位于 .hero__byline 文档流内')
  assert.equal(byClass(tree1, 'hero__avatars').length, 1)

  server = frontSession(2)
  cachedCovers.set(server.couple.cover.fileID, 'https://fixture.test/v2')
  page.onHide()
  await page.onShow()
  const second = plates(page).at(-1)
  dispatch(page, second, 'bindload')
  assert.equal(plates(page).length, 2)
  assert.ok(plates(page).every(p => p.attr.class.includes('lit')), '新旧 plate 均保持 lit，旧图垫底不透底')
  assert.equal(byClass(render(page.data), 'shade').length, 2)
  // Simulate prefers-reduced-motion where bindtransitionend never fires; 200ms fallback settles old plate.
  clock.advanceTo(clock.Date.now() + 199)
  assert.equal(plates(page).length, 2)
  clock.advanceTo(clock.Date.now() + 1)
  assert.equal(plates(page).length, 1)
  assert.equal(plates(page)[0].attr.src, 'https://fixture.test/v2')
  page.onUnload()
  assert.equal(clock.pending(), 0)
}

async function main() {
  const checks = [
    ['#r7-w2 B4 deleteMoment 透传动作闭合封面脱钩，普通编辑不误清', verifyB4DeleteMomentAction],
    ['#r7-w2 B5 A 设照片 B 仅调构图，A 回首页不误触发换封面提示', verifyB5PartnerCoverNoticeAttribution],
    ['#r7-w2 B6 首页封面连续失败两次后，恢复网络普通切 Tab 自动恢复', verifyB6FrontRecoveryOnTabSwitch],
    ['#r7-w2 P5 封面与双人头像单批签名，多张缩略图回退原图单批签名', verifyP5BatchedCoverAndAvatarAndOriginalFallback],
    ['#r7-w2 P6 syncCapsuleReminder 空数组短路跳过存储读取', verifyP6SyncCapsuleEmptyShortCircuit],
    ['#r7-w2 U4 Bento 首屏已展示后绝不二次挂 .enter 闪隐重播', verifyU4NoBentoFlash],
    ['#r7-w2 U6 crossfade 不透底、减动效 200ms 兜底结算、封面署名区文档流', verifyU6CrossfadeReducedMotionAndJacketLayout],
    ['#r6 同空间自然跨日才滚动，改期、多日与换空间不滚动', verifyDayRollMotion],
    ['#r6 扉页四边羽化、动效时序、火漆与减少动态效果', verifyHomeMotionStyles],
    ['#r6 折角与落章仅在成功回执后的 650ms 触发，抽屉隔离', verifyStampMotion],
    ['#r6 慢网保留旧相纸，前后翻向、无更多及落点震动', verifyDrawMotion],
    ['#r6 轨道入场、按压和焦点分层，双头像与 Bento 只入场一次', verifyFocusAndEntry],
    ['#r6 首页扉页冷缓存、暗房、云确认与渲染后一次性已读', verifyFrontCold],
    ['#r6 纪念日、里程碑、失败、自己更新与后台不抢占提示', verifyFrontPriority],
    ['#r6 独立封面版本热换、双画幅、迟到签名、移除与抽卡历史', verifyFrontSwap],
    ['#r6 重复错误仅重签一次，坏图、未绑定与旧数据回退', verifyFrontFallback],
    ['#r6 同图跨账号、角色、空间和版本隔离旧回执', verifyFrontIdentity],
    ['首页 2 月 29 日相伴周年按当年月末显示', verifyLeapDayRelationshipAnniversary],
    ['首页编辑返页收起旧明信片，未写入的缓存命中仍为零云调用', verifyPostcardClearedAfterEdit],
    ['#s3-postcard 抽完循环、15 秒缓存和空结果无二次云调用', verifyPostcardDrawCycles],
    ['#s4-postcard 抽完本地池后在缓存期内主动续抽，云端耗尽后重开循环', () => verifyPostcardDrawCycles(true)],
    ['#s3-avatar 头像断网重签失败后仍可恢复，新签名加载失败才结束重试', verifyHomeAvatarResignsAfterOffline],
    ['#s4-avatar 签链进行时收到图片失败，完成后补拉一次', verifyHomeAvatarErrorDuringSigning],
    ['R4 赴约关联重试只清原始票根，不删同一心愿的新抽签', verifyPublishedWishTicket],
    ['R4 旧照原图入池、合并、历史回退与补读不重置裁切', verifyPublicationSources],
    ['#s3-partner 伴侣新动态只在跳转成功后已读，解绑清空', verifyPartnerNoteAcknowledgesNavigation],
    ['首页屏外封面复用缓存，离页取消刷新立即收起骨架', verifyLazyCoverReturnAndRefreshCancellation],
    ['本轮五项 显式日常草稿', () => verifyExplicitDraftTag('daily')],
    ['本轮五项 遗留日常草稿', () => verifyExplicitDraftTag('daily', true)],
    ['本轮五项 显式美食草稿', () => verifyExplicitDraftTag('food')],
    ['本轮五项 遗留美食草稿', () => verifyExplicitDraftTag('food', true)],
    ['本轮五项 首页折叠草稿探测', verifyFoldedDraftProbes],
    ['#t1 草稿分组保留待确认和失效状态', verifyT1DraftGrouping],
    ...['undelivered', 'written', 'late', 'correction'].map(mode =>
      [`#t1-v1 首页待确认 ${mode}`, () => verifyT1OriginalPublishRecovery(mode)]),
    ['#round472 发布旧日补记后，从首页区头找回自己的原文并返回', verifyOwnRecentPublishedRoundTrip],
    ['#round472 伴侣原文返回时按原记录定位重排后的首页卡片', verifyPartnerShortcutReturnAfterReorder],
    ['#round457 首页主草稿失败退出、确认回程和旧入口', verifyPrimaryDraftExitAndStaleEntry],
    ...[false, true].map(pending =>
      [`#round453 首页续写前辨认附件失效的${pending ? '待确认' : '普通'}草稿`, () => verifyDraftAttachmentLossOnHome(pending)]),
    ['#round444 首页邀请卡有按钮名称、导航禁用及失败重试', verifyInviteButtonSemantics],
    ['#round423 配对刷新后忽略首页旧邀请点击', verifyInviteTapAfterPairing],
    ['#round383-day 首页发生日直达同日回忆及横滑返页', verifyRecentDayLink],
    ['#round470-topic 首页按主题直达伴侣原文并返回继续浏览', verifyRecentTopicRoundTrip],
    ['#round470-topic 从旧详情重新打开同主题只读首屏', verifyTopicReentryReadsOnlyFirstPage],
    ['#round375 首页同名异地的精准直达及返页', verifyRecentPlaceLink],
    ...['stable', 'offline', 'single', 'empty'].map(scenario =>
      [`#round374 首页尾端完整时间线 ${scenario}`, () => verifyRecentTimelineTail(scenario)]),
    ...['success', 'failure'].map(outcome =>
      [`#round371 独立草稿媒体落盘期间仍可从首页续写主草稿 ${outcome}`, () => verifyPrimaryDraftWhileAdditionalSavePending(outcome)]),
    ['#round365 同日同附件同地点草稿按短正文区分按钮名称', verifyHomeDraftAccessiblePreviews],
    ['#round361 从发布回首页，封面回包期间仍可打开新卡原文', verifyPublishedCardOpensDuringCoverResolution],
    ['#round356 首页同日同正文同附件草稿按地点辨认', verifySameDayDraftLocations],
    ['#round346 首页双草稿交替续写与陈旧草稿卡', verifyAdditionalDraftStaleCard],
    ...['closed', 'failure', 'retry', 'swipe'].map(scenario =>
      [`#round345 首页看照片后继续浏览 ${scenario}`, () => verifyRecentPhotoReturnReorder(scenario)]),
    ...['retry', 'stable', 'deleted', 'detail-delete', 'swipe', 'latest'].map(scenario =>
      [`#round335 首页原文回程 ${scenario}`, () => verifyRecentReturnReorder(scenario)]),
    ['#round317 首页补记标识、可达提示、跨午夜和原文入口', verifyRecentBackfillBadge],
    ['#round313 首页发布排序、补记真实日期和旧云降级', verifyRecentPublicationOrder],
    ['#round286 两图签链部分成功，返卡提示缺图并可重试', verifyHomePhotoPartialSigning],
    ...['ready', 'retry', 'removed'].map(scenario => [
      `#round426 首页伴侣语音直达及原卡回程 ${scenario}`, () => verifyRecentVoiceRoundTrip(scenario),
    ]),
    ['#round284 双方同批交错记录，直接按原位卡片打开对方回忆', verifyPartnerRecentShortcut],
    ['#round259 首页横滑后一次回到最新记录', verifyReturnToNewestRecent],
    ['#round255 首页最近记录区头不保留双方计数', verifyRecentContributors],
    ['#round447 全部回忆切页仅回完成时可恢复', verifyHomeSwitchCompleteOnly],
    ['#home-draft-date 首页续写前核对草稿日期', verifyHomeDraftDate],
    ['#round265 首页同日草稿在三个位置辨认附件且一次打开原稿', verifyHomeDraftAttachmentSummary],
    ['#round265 首页冷态未核验时隐藏附件类型，重试成功后恢复', verifyHomeDraftAttachmentCold],
    ['#round265 首页换账号或空间时清除旧附件类型', verifyHomeDraftAttachmentScope],
    ['#round265 首页同日更换、失效及清除附件时同步类型', verifyHomeDraftAttachmentChanges],
    ['#round248 首页混合回忆独立看照片，按原图定位并返回原卡', () => verifyHomePhotoRoundTrip('mixed-photo')],
    ['首页纯照片正文轻触进入详情、角标独立预览', () => verifyHomePhotoRoundTrip('photo-body')],
    ['#round245 首页同月同日的跨年补记可按年份区分，只改年份可刷新', verifyRecentFullDates],
    ['#round357 首页同文同封面回忆按地点辨认', verifyRecentLocationBeforeCover],
    ['#round241 首页同日同封面照片可在封面前按正文辨认并打开', verifyRecentCaptionBeforeCover],
    ['#round233 首页混合回忆在封面或正文前显示类型，封面失败和重试期间仍可辨认', verifyRecentCardContentTypes],
    ['#round230 首页纪念日显示本次发生日期，跨日未确认时隐藏旧日期', verifyNextAnniversaryOccurrenceDate],
    ['#round226 首页多张回忆可辨横滑顺序，刷新重排后位置和目标同步', verifyRecentCardPositions],
    ['#round221 首页同日照片可在原话前辨认作者和日期', verifyRecentCardIdentityBeforeMedia],
    ...['recent', 'draft', 'empty'].map(kind =>
      [`#round217 首页记录入口顺序 ${kind}`, () => verifyHomeWritingPromptOrder(kind)]),
    ['#round271 编译首页摘要按钮一次进入并定位对应的纪念日卡片', verifyAnniversarySummaryEntry],
    ['#round446 首页纪念日导航仅回空完成时提示并可重试', verifyAnniversaryEmptyNavigationResult],
    ['#round213 下个纪念日卡原生入口，等待、超时和返页重试', () => verifyAnniversaryNativeNavigation(sameDayAnniversary)],
    ['#round213 空态纪念日按钮原生入口，等待、超时和返页重试', () => verifyAnniversaryNativeNavigation(null)],
    ['#round211 回前台更新上次空列表，失败后原位重试并打开新记录', verifyEmptyRecentForegroundRefresh],
    ...['photo', 'note', 'mixed', 'empty'].map(kind =>
      [`#round200 首页日记优先与稀疏状态 ${kind}`, () => verifyHomeJournalHierarchy(kind)]),
    ['#round200 首读失败后确认空态并开始第一条记录', verifyHomeJournalFirstRead],
    ['#round196 原生预览弱网失败后同卡续签重试', verifyHomePhotoFailureInPlace],
    ['#round196 从原生预览返回后旧回执不解除新尝试', verifyHomePhotoReturnReceipt],
    ['#round196 隐藏期间收到原生失败，返页在原卡恢复', verifyHomePhotoFailureWhileHidden],
    ['#round196 封面原图已移除，不预览其他照片但可查看回忆', verifyHomePhotoMissing],
    ['#round196-list 列表再次失败后忽略旧重试按钮', verifyOldRecentListRetry],
    ['#round196 换账号后旧照片按钮和回执不影响新尝试', verifyHomePhotoSessionChange],
    ...['replaced', 'hidden'].map(reason => [`#round196 ${reason} 等待详情期间失效，不接管现有卡片`, () => verifyHomePhotoWaitInvalidation(reason)]),
    ['#round196 编译后照片与回忆按钮分别可达，正文独立', verifyHomeRecentReadableControls],
    ...['A', 'B'].map(role => [`#round201 ${role} 首页各入口零签到请求`, () => verifyHomeWithoutCheckins(role)]),
    ['#round183 隐藏后封面出错，返页列表失败后原位重试并忽略旧事件', verifyCoverRetryAcrossReturn],
    ['#round178 另一方发照片并移除旧记录后，返页忽略旧卡点击', verifyRecentTapAfterListReplacement],
    ['#round178 短时返页后就地更新，连点合并且失败后可重试', verifyManualRecentRefresh],
    ['#round176 回前台打开对方新发的纯文字回忆，正文只显示一次', verifyPartnerTextPreviewOnForeground],
    ...['photo', 'body', 'single', 'mixed'].map(entry =>
      [`#round170 首页 ${entry} 入口经详情预览并返回原卡`, () => verifyHomePhotoRoundTrip(entry)]),
    ['#round170 同缩略图重新关联原图后忽略旧封面事件', verifyHomePhotoReplaced],
    ...['recent-card__media', 'recent-card', 'memory-prompt', 'ann-entry', 'bind-card'].map(name =>
      [`#round170 ${name} 仅失败完成回执时可重按且忽略旧回执`, () => verifyHomeCompleteOnly(name)]),
    ['#round169 已观察到账号交接后保留无归属草稿并可续写当前账号新稿', verifyHomeDraftSameRoleHandover],
    ['#round169 冷启动隔离有明确其他账号归属的草稿', () => verifyHomeDraftColdOwner(true)],
    ['#round169 冷启动兼容没有可信归属的历史草稿', () => verifyHomeDraftColdOwner(false)],
    ['#round169 返首页保持原续写文字且只点一次', verifyHomeDraftStableReturn],
    ['#record-preview 同日同类草稿短正文与原路由', verifySameDayDraftPreviews],
    ['#round168 首次首页先显示可续写，两个编译 tap 入口共用原导航锁', verifyHomeDraftFirstShow],
    ['#round168 返页等待媒体落盘、清除后撤下续写且不增加云读取', verifyHomeDraftReturn],
    ['#round168 无新稿、编辑稿、旧版草稿或其他范围不显示续写', verifyHomeDraftIgnoresOtherSlots],
    ['#round168 无效稿、过期媒体及存储异常不阻断原入口', verifyHomeDraftUnavailable],
    ['#round168 待确认发布、补正及已有回执保留发布页保护', verifyHomeDraftPublishStates],
    ['#round168 换身份、角色及空间时只认当前范围的新稿', verifyHomeDraftSessionIsolation],
    ...['switch', 'hide', 'unload'].map(disposition =>
      [`#round168 本机保存晚于 ${disposition} 不回写过期首页`, () => verifyHomeDraftLateSave(disposition)]),
    ['#round163 首页关系重试回执更新同会话伙伴昵称', () => verifyRecentNicknameReceipt(false)],
    ['#round163 首页关系重试换空间及角色后隔离旧卡片', () => verifyRecentNicknameReceipt(true)],
    ['#round156 #round165 从纪念日返回时测量首页数据提交、云调用和可见卡片', verifyHomeReturnSubmissions],
    ['#round156 #round165 真实返回路径更新同量异值、封面换签、顺序、删除、跨日和账号', verifyHomeReturnChanges],
    ['#round165 正常首页频繁切前后台时测量提交和云调用', () => verifyHomeNormalRefreshSubmissions(true)],
    ['#round165 正常首页下拉刷新时测量提交和云调用', () => verifyHomeNormalRefreshSubmissions(false)],
    ['#round165 正常首页刷新失败后保留纪念日进度和关系重试', verifyHomeRefreshSessionFailure],
    ['#S1-B 跨分包快慢路径、失败、超时和切空间回执', verifyHomeCuratedSheetLoading],
    ['#S1-B 新增、编辑、完成和删除心愿使首页短时缓存失效', verifyWishWritesInvalidateHomeCache],
    ['时光浮签仅对有效开始日开放，并精确处理闰年与月末', verifyRelationshipTimeSlip],
    ['#D1 今日票根跨日、换空间、零云调用和周年卡交接', verifyPickedTicketAndMilestone],
    ['#D1 多封来信弱网重读、手写纸条原单重送不覆盖输入', verifyDeskRecovery],
    ['#D1 横滑按主卡更新，再点首页回顶和回最新', verifyRecentRetap],
    ['快捷短签防连点，回执丢失沿用同一发送 ID，保留草稿', verifyDeskShortNotes],
    ['#G2-A 首页纸条、胶囊、旧时光手势和短时回页零云调用', verifyHomeRituals],
    ['#polish-b 封缄防泄密、待拆队列、本机拆封与连续收纸条', verifyCapsuleAndUnreadQueue],
    ['#M1-B 返页刷新胶囊、下拉重读纸条、弱网后立刻重试', verifyRitualRefreshAfterWritesAndFailures],
    ['#M1-B 心愿写成功后迟到的旧读不能回写计数', verifyWishCountsRejectOldWriteRace],
    ['#M1-B 编辑与删除清除该回忆的全部封面版本并拒绝迟到读', verifyCollectionCoversAfterEdits],
    ['#M1-B 聚合超时、签筒写入失效及偏爱手账弱网重试', verifyCloudRevisionAndRetryPolicies],
    ['#M1-B 三个聚合读取按北京时间带版本，跨日重新读取足迹', verifyVersionedReadsSendBusinessDate],
    ['#59 首页真实生命周期和调用边界的三轮对照、失效和强刷', verifyHomeRoundTripCalls],
    ['#round435 最近回忆收到空导航回执后反馈并可重试', async () => {
      const { page, pending, tap, toasts, disabled } = await homeNavigationFixture()
      tap('recent-card')
      const first = pending[0]
      first.complete()
      console.log(`  空回执：提示=${toasts.length}，可重试=${!disabled()}`)
      assert.deepEqual(toasts, [recentNavigationFailure])
      assert.equal(disabled(), false)
      tap('recent-card')
      const retry = pending[1]
      first.fail(homeNavigationError)
      first.complete()
      assert.equal(disabled(), true)
      assert.equal(toasts.length, 1)
      retry.success()
      retry.complete()
      assert.equal(toasts.length, 1)
      page.onUnload()
    }],
    ['#D3 #50 首页入口导航失败提示与重试', verifyNavigationSerialization],
    ['#round30 最近回忆导航同步抛错后立即重试', () => verifyOpenPageRetry('recent-card', '/pages/moment-detail/moment-detail?id=fixture%3F%26', '未能打开回忆，请重试', 'throw')],
    ['#round30 首页写回忆导航同步抛错后立即重试', () => verifyOpenPageRetry('memory-prompt', '/pages/compose/compose', '未能打开写回忆，请重试', 'throw')],
    ['#round30 邀请导航同步抛错后立即重试', () => verifyOpenPageRetry('bind-card', '/pages/bind/bind', '未能打开邀请页，请重试', 'throw')],
    ['#round30 纪念日导航同步抛错后立即重试', () => verifyOpenPageRetry('ann-entry', '/subpages/anniversaries/anniversaries', '未能打开纪念日，请重试', 'throw')],
    ['#round30 最近回忆收到失败而无完成回调后立即重试', () => verifyOpenPageRetry('recent-card', '/pages/moment-detail/moment-detail?id=fixture%3F%26', '未能打开回忆，请重试', 'fail')],
    ['#round30 最近回忆先收到失败再同步抛错只提示一次', () => verifyOpenPageRetry('recent-card', '/pages/moment-detail/moment-detail?id=fixture%3F%26', '未能打开回忆，请重试', 'both')],
    ['#round31 会话往返后最近回忆可重按，旧失败不清除新锁', () => verifyNavigationSessionReplacement('recent-card')],
    ['#round31 会话往返后旧最近回忆先失败也不提示', () => verifyNavigationLateFailure('recent-card')],
    ['#round31 会话往返后旧全部回忆先失败也不提示', () => verifyNavigationLateFailure('recent__more')],
    ...['memory-prompt', 'bind-card', 'ann-entry', 'recent__more'].map(entry =>
      [`#round31 会话往返后 ${entry} 的旧锁不阻塞最近回忆`, () => verifyNavigationSessionReplacement(entry)]),
    ['#round31 会话往返并刷新后全部回忆按钮可重新切页', () => verifyNavigationSessionReplacement('recent__more', 'recent__more', true)],
    ['#round31 切页已成功但旧会话上下文尚未被取走，刷新后可重新切页', () => verifyNavigationSessionReplacement('recent__more', 'recent__more', true, true)],
    ['#round31 同会话刷新仍防连点，当前请求失败仍提示', verifyNavigationSameSession],
    ...['recent-card', 'recent__more'].flatMap(entry => [false, true].map(unload =>
      [`#round31 ${entry} ${unload ? '卸载' : '隐藏'}后旧事件不写页面或提示`, () => verifyNavigationInactive(entry, unload)])),
    ['#round31 首页卸载时结束已失效的待决切页交接', () => verifyNavigationSwitchUnloadHandoff(true)],
    ['#round31 首页卸载时保留有效的待决切页交接', () => verifyNavigationSwitchUnloadHandoff(false)],
    ['#round7 首页返回后可立即重试，旧成功不清除新请求', () => verifyMomentsSwitchReturn(false)],
    ['#round7 首页返回后可立即重试，旧失败不解锁新请求', () => verifyMomentsSwitchReturn(true)],
    ['#50 启动跳转失败后首页显示重试入口', verifyBootNavigationFailure],
    ['#28 只有失败预览回退到对应原图', verifyPreviewOriginalFallback],
    ['#28 同文件换签保持已显示封面，换文件后忽略旧回包', verifyCoverIdentityAcrossSignatures],
    ['#254 首页纯文字预览、封面失败和图片加载反馈', verifyRecentTextAndCoverFeedback],
    ['#252 同日改期后从纪念日短返回', () => verifyRescheduledAnniversary(true)],
    ['#252 同日改期后从后台返回', () => verifyRescheduledAnniversary(false)],
    ['#252 会话确认中止、失败重试和账号更换', verifyAnniversaryWaitingEnds],
    ['#round158 昨日云请求在途时跨午夜重新读纪念日', () => verifyAnniversaryMidnightCloudRead(true)],
    ['#round158 返页跨午夜时不合并仍在途的昨日云请求', () => verifyAnniversaryMidnightCloudRead(true, true)],
    ['#round158 昨日云请求已结束时跨午夜仍更新纪念日', () => verifyAnniversaryMidnightCloudRead(false)],
    ['#round158 次日摘要失败后重试不合并昨日云请求', verifyAnniversaryRetryAfterMidnight],
    ['#round158 刷新换成同日纪念日后忽略旧卡片', () => verifyReplacedAnniversaryEntry(sameDayAnniversary, replacementAnniversary)],
    ['#round158 同名同日换成新 ID 后忽略旧卡片', () => verifyReplacedAnniversaryEntry(sameDayAnniversary, { ...sameDayAnniversary, id: replacementAnniversary.id })],
    ['#round158 切空间换卡后忽略旧卡片', () => verifyReplacedAnniversaryEntry(sameDayAnniversary, replacementAnniversary, true)],
    ['#round158 摘要替换空态后忽略旧空态入口', () => verifyReplacedAnniversaryEntry(null, sameDayAnniversary)],
    ['#round158 摘要加载或失败时可点当前纪念日入口', verifyCurrentAnniversaryEntryDuringFailure],
    ['#round158 下拉再次失败后忽略旧纪念日重试', () => verifyReplacedAnniversaryRetry(false)],
    ['#round158 切空间再次失败后忽略旧纪念日重试', () => verifyReplacedAnniversaryRetry(true)],
    ['#251 首张封面详情返回并重排，迟到错误后续签得到新地址', () => verifyRecentCoverDetailReturn(false)],
    ['#251 首张封面详情返回并重排，迟到错误后续签重复地址', () => verifyRecentCoverDetailReturn(true)],
    ['#235 绑定后经首页进入足迹，刷新失败与前台重试', verifyJoinedSpaceRefresh],
    ['#195 首页旧记录详情返回时，弱网反馈保持在卡片下方', verifyRecentDetailReturn],
    ...['recent-card', 'recent__more'].flatMap(destination => [true, false].map(useOriginal =>
      [`#round144 ${destination} 返回列表失败，保留${useOriginal ? '原图回退成功' : '封面续签失败重试'}`,
        () => verifyCoverWhenReturnListFails(destination, useOriginal)])),
    ...[
      ['unloaded-load', '首页卸载后忽略迟到的图片加载成功'],
      ['unloaded-error', '首页卸载后图片错误不清除签名也不发起原图请求'],
      ['background', '已显示封面在后台报错，成功刷新同一封面时接续原图'],
      ['replacement', '全部回忆返回换批后忽略旧图片事件'],
    ].map(([scenario, label]) => [`#round145 ${label}`, () => verifyNativeCoverEventAfterLifecycle(scenario)]),
    ['#round61 最近回忆先确认删除再返回，过滤旧回读', () => verifyRecentDeletionReceipt('before-return')],
    ['#round61 最近回忆先返回再确认删除，立即撤卡并补读', () => verifyRecentDeletionReceipt('after-return')],
    ['#round61 最近回忆在返回读期间确认删除，旧回包不能恢复卡片', () => verifyRecentDeletionReceipt('during-read')],
    ['#round477-space-search 经首页按地点、日期、作者查空间旧回忆', () => verifySpaceSearch(false)],
    ['#round477-space-search 从我们页切到底部回忆组合查找并回到结果', () => verifySpaceSearch(true)],
    ['#round308 经首页全部回忆进入搜索并复用结果', verifyHomeSearchJump],
    ['首页经无筛选时间线进入那年今日，失败和空结果保留时间线', verifyOnThisDayPath],
    ['#162 缓存关系下的待确认邀请恢复后加载首页摘要', verifyCachedInviteRecovery],
    ['#55 首页持续可见时在北京时间午夜更新天数', verifyIdleMidnight],
    ['#197a 北京时间午夜重读年度闰日摘要', verifyAnniversaryMidnight],
    ['#197b 午夜两侧在途摘要互不覆盖，失败可重试', verifyAnniversaryMidnightInFlight],
    ['#197c 后台跨日不读取，回前台立即撤下旧摘要', verifyAnniversaryMidnightForeground],
    ['返回首页后同步调整过的开始日期和天数', verifyEditedStartDate],
    ['摘要出错后快速切走再返回，忽略旧重试', verifySummaryErrorAfterQuickSwitch],
    ['#42 纪念日待定或失败时只保留可用的摘要入口', verifyAnniversaryEntryWhileOffline],
    ['#29 午夜后返回首页时用缓存日期立即重算', verifyForegroundDate],
    ['#15 两个区块各自加载、去重及恢复', verifyIndependentRetries],
    ['#16 同源封面连续显示及原生图片失败重试', verifyCoverContinuityAndRetry],
    ['#17 会话使用上次关系状态及独立重试', verifyStaleSessionSummary],
    ['#18 无缓存冷启动加载反馈', verifyColdStartLoading],
    ['刷新合并及下拉指示', verifySharedRefresh],
    ['冷启动断网、恢复及未激活跳转', verifyConnectionStates],
    ['纪念日独立加载、失败和重试', verifyAnnIndependence],
    ['返回首页后忽略迟到的旧纪念日', verifyLateAnn],
    ['单个封面失败仍展示最近记录', verifyCoverFailure],
    ['#round233-covers 封面待定时先展示摘要，再合并更新封面', verifyProgressiveCovers],
    ['旧列表成功或失败均不再回写', verifyLateRecent],
    ['同账号返回保留摘要，列表重排后忽略旧封面', () => verifyReorderedList(true)],
    ['同页下拉后忽略已换位或移除记录的旧封面', () => verifyReorderedList(false)],
    ['账号切换时丢弃旧列表和旧纪念日', verifyAccountChangeWhileLoadingRecent],
    ['账号切换、无账号和切回时隔离旧封面', verifyCoverAccountBoundaries],
    ['会话退出又恢复时，即使页面未重进也忽略旧封面', verifySessionRoundTripWithoutPageEvent],
  ]
  const selected = caseArg ? checks.filter(([name]) => name.split(' ').includes(`#${caseArg.slice('--case='.length)}`)) : checks
  assert.ok(selected.length, `未知测试编号 ${caseArg}`)
  let failures = 0
  for (const [name, verify] of selected) {
    let timer
    try {
      await Promise.race([
        verify(),
        new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('测试等待未完成')), 3000) }),
      ])
      console.log(`PASS ${name}`)
    } catch (error) {
      failures++
      console.error(`FAIL ${name}\n${error.message}`)
    } finally {
      clearTimeout(timer)
    }
  }
  console.log(`首页离线验证 ${selected.length - failures}/${selected.length} 通过`)
  if (failures) process.exitCode = 1
}

main().catch(error => { console.error(error); process.exitCode = 1 })
