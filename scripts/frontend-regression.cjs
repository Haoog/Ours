const assert = require('assert')
const fs = require('fs')
const vm = require('vm')
const ts = require('../node_modules/typescript')
const { loadCuratedSheet } = require('./curated-sheet-fixture.cjs')
const placeLabels = {}
const placeLabelsSource = ts.transpileModule(fs.readFileSync('miniprogram/utils/place-labels.ts', 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS },
}).outputText
vm.runInNewContext(placeLabelsSource, { exports: placeLabels })

function pageFactory(file, modules, wx) {
  let definition
  const source = ts.transpileModule(fs.readFileSync(file, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } }).outputText
  const fallback = new Proxy({}, { get: () => () => undefined })
  const dependencies = { '../../utils/place-labels': placeLabels, './detail-store': modules['../../services/store'], ...modules }
  vm.runInNewContext(source, { require: id => id === '../../utils/curated-sheet' ? loadCuratedSheet(wx) : dependencies[id] || fallback, exports: {}, Page: value => { definition = value }, wx, console, setTimeout, clearTimeout, setInterval, clearInterval, Promise, Date, Math, Number, Error })
  return () => ({
    ...definition,
    data: JSON.parse(JSON.stringify(definition.data)),
    setData(values, cb) {
      for (const [path, value] of Object.entries(values)) {
        const keys = path.replace(/\[(\d+)\]/g, '.$1').split('.')
        let target = this.data
        for (let index = 0; index < keys.length - 1; index++) {
          const key = keys[index]
          target[key] ??= /^\d+$/.test(keys[index + 1]) ? [] : {}
          target = target[key]
        }
        target[keys.at(-1)] = value
      }
      cb?.()
    },
  })
}

function page(file, modules, wx) {
  return pageFactory(file, modules, wx)()
}
const theme = { getThemeStyle: () => '', syncTheme() {} }

function sessionHarness(cachedSession) {
  const requests = []
  const key = 'OURS_SESSION_V1'
  const storage = new Map(cachedSession ? [[key, cachedSession]] : [])
  const redirects = []
  const tabSwitches = []
  const timers = []
  const modals = []
  const toasts = []
  const navigation = []
  let now = 100000
  let networkChange
  let currentPage = { route: 'pages/home/home' }
  let holdNavigation = false
  const wx = {
    cloud: { init() {} },
    getStorageSync: key => storage.get(key),
    setStorageSync: (key, value) => storage.set(key, structuredClone(value)),
    removeStorageSync: key => storage.delete(key),
    reLaunch(options) {
      redirects.push(options.url)
      navigation.push(options)
      if (!holdNavigation) options.success?.()
    },
    onNetworkStatusChange: callback => { networkChange = callback },
    switchTab: ({ url }) => tabSwitches.push(url),
    showModal: options => modals.push(options),
    showToast: options => toasts.push(options.title),
    showLoading() {},
    hideLoading() {},
  }
  const load = (file, modules, globals = {}) => {
    const exports = {}
    const source = ts.transpileModule(fs.readFileSync(file, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } }).outputText
    vm.runInNewContext(source, { require: id => modules[id], exports, wx, Error, Date: { now: () => now }, ...globals })
    return exports
  }
  const cloud = {
    callOurs(action, input) {
      return new Promise((resolve, reject) => requests.push({ action, input, resolve, reject }))
    },
  }
  const loadSession = () => load('miniprogram/services/session.ts', { './cloud-api': cloud })
  const session = loadSession()
  let app
  load('miniprogram/app.ts', {
    './config/env': {}, './services/session': session,
    './services/theme': { applyThemeChrome() {} },
    './services/upload-cleanup': { retryUploadCleanup() {} },
  }, { App: definition => { app = definition }, getCurrentPages: () => [currentPage] })
  const getAppInstance = () => app
  const { ensureCloudReady, handleInviteQuery } = load('miniprogram/services/page-boot.ts', {
    '../app': { getAppInstance }, './session': session,
  })
  const store = load('miniprogram/services/store.ts', {
    './cloud-api': cloud, './session': session, './date': {},
  })
  const date = load('miniprogram/services/date.ts', {}, { Date })
  let setup
  load('miniprogram/pages/setup/setup.ts', {
    '../../services/store': store, '../../services/session': session, '../../services/date': date,
    '../../app': { getAppInstance }, '../../services/theme': theme,
    '../../utils/haptics': load('miniprogram/utils/haptics.ts'),
  }, { Page: definition => { setup = definition }, Date, setTimeout: callback => timers.push(callback) })
  setup.setData = values => Object.assign(setup.data, values)
  const take = action => {
    const request = requests.shift()
    assert.strictEqual(request?.action, action)
    return request
  }
  return {
    session, app, setup, ensureCloudReady, handleInviteQuery, storage, key, redirects, tabSwitches, timers,
    take, requests, loadSession, modals, toasts, navigation, advance: ms => { now += ms },
    reconnect: () => networkChange({ isConnected: true }),
    disconnect: () => networkChange({ isConnected: false }),
    openSetup: () => { currentPage = Object.assign(setup, { route: 'pages/setup/setup' }) },
    leaveSetup: () => { currentPage = { route: 'pages/home/home' } },
    openAnotherPage: () => { currentPage = { route: 'pages/profile/profile' } },
    holdNavigation: () => { holdNavigation = true },
  }
}

async function verifyInviteArrivingDuringBoot() {
  const { app, session, requests, take, redirects } = sessionHarness()
  app.onLaunch({})
  const initial = take('bootstrap')
  const old = app.onShow({ query: { inviteToken: 'earlier-invite' } })
  const latest = app.onShow({ query: { inviteToken: 'latest-invite' } })
  assert.equal(requests.length, 0)
  initial.resolve({ status: 'needsInviteCode', openid: 'user' })
  await new Promise(resolve => setImmediate(resolve))
  const joining = take('bootstrap')
  assert.equal(joining.input.inviteToken, 'latest-invite')
  assert.deepEqual(redirects, [])
  let pageCanBoot = false
  const pageWait = app.waitBoot().then(() => { pageCanBoot = true })
  await Promise.resolve()
  assert.equal(pageCanBoot, false)
  const duplicate = app.onShow({ query: { inviteToken: 'latest-invite' } })
  assert.equal(requests.length, 0)
  joining.resolve({ status: 'ready', openid: 'user', role: 'B', couple: { id: 'space' } })
  await Promise.all([old, latest, duplicate, pageWait])
  assert.equal(session.getSession().role, 'B')
  assert.deepEqual(redirects, [], 'the current home page can use the joined session directly')

  const cold = sessionHarness()
  const options = { query: { inviteToken: 'cold-invite' } }
  cold.app.onLaunch(options)
  cold.app.onShow(options)
  const direct = cold.take('bootstrap')
  assert.equal(direct.input.inviteToken, 'cold-invite')
  assert.equal(cold.requests.length, 0)
  direct.resolve({ status: 'ready', openid: 'user', role: 'B', couple: { id: 'space' } })
  await cold.app.waitBoot()
  assert.equal(cold.session.getSession().role, 'B')
  assert.deepEqual(cold.redirects, [])
}

async function verifyInviteRecovery() {
  const partner = { openid: 'guest', nickname: 'B' }
  const couple = { id: 'space', memberA: { openid: 'owner' }, memberB: partner }
  const ready = { status: 'ready', openid: partner.openid, role: 'B', couple }
  const offline = sessionHarness()
  const query = { inviteToken: 'retry-invite' }
  offline.app.onLaunch({ query })
  const initialEntry = offline.handleInviteQuery(query)
  offline.take('bootstrap').reject(new Error('offline'))
  await initialEntry
  assert.equal(offline.requests.length, 0)
  offline.openSetup()
  await offline.setup.onLoad()
  offline.reconnect()
  const stale = offline.session.syncSession()
  const recovery = offline.take('bootstrap')
  const ordinary = offline.take('bootstrap')
  assert.equal(recovery.input.inviteToken, query.inviteToken)
  assert.equal(ordinary.input.inviteToken, '')
  recovery.resolve(ready)
  await offline.app.waitBoot()
  ordinary.resolve({ status: 'needsInviteCode', openid: partner.openid })
  assert.equal((await stale).role, 'B')
  assert.equal(offline.storage.get(offline.key).role, 'B')
  assert.deepEqual(offline.tabSwitches, ['/pages/home/home'])

  const existing = sessionHarness()
  existing.openSetup()
  existing.app.onLaunch({})
  existing.take('bootstrap').reject(new Error('offline'))
  await existing.setup.onLoad()
  existing.reconnect()
  existing.take('bootstrap').resolve(ready)
  await existing.app.waitBoot()
  assert.deepEqual(existing.tabSwitches, ['/pages/home/home'])

  const expired = sessionHarness()
  const expiredQuery = { inviteToken: 'expired-invite' }
  expired.holdNavigation()
  expired.app.onLaunch({ query: expiredQuery })
  expired.app.onShow({ query: expiredQuery })
  let homeCanContinue = false
  const pageEntry = expired.handleInviteQuery(expiredQuery).then(() => { homeCanContinue = true })
  expired.take('bootstrap').reject(new Error('邀请链接已过期'))
  await new Promise(resolve => setImmediate(resolve))
  const statusCheck = expired.take('bootstrap')
  assert.equal(statusCheck.input.inviteToken, '')
  assert.deepEqual(expired.redirects, [], '等待无邀请续查确认后再决定是否跳转')
  assert.deepEqual(expired.modals, [])
  statusCheck.resolve({ status: 'needsInviteCode', openid: 'guest' })
  await expired.app.waitBoot()
  assert.equal(expired.app.getSetupConnection(), 'needsInviteCode')
  assert.equal(homeCanContinue, false)
  expired.app.redirectToSetup()
  assert.deepEqual(expired.redirects, ['/pages/setup/setup'])
  assert.equal(expired.modals.length, 0)
  expired.navigation[0].fail(new Error('navigation failed'))
  await pageEntry
  assert.equal(expired.modals.length, 1)
  assert.equal(expired.modals[0].content, '邀请链接已过期')
  await expired.app.onShow({ query: expiredQuery })
  assert.equal(expired.requests.length, 0)
  expired.app.redirectToSetup()
  assert.equal(expired.redirects.length, 2)
  expired.navigation[1].success()

  const readyAfterRejection = sessionHarness()
  readyAfterRejection.app.onLaunch({ query: expiredQuery })
  readyAfterRejection.take('bootstrap').reject(new Error('邀请链接已过期'))
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(readyAfterRejection.redirects, [])
  assert.deepEqual(readyAfterRejection.modals, [])
  const readyCheck = readyAfterRejection.take('bootstrap')
  assert.equal(readyCheck.input.inviteToken, '')
  readyCheck.resolve(ready)
  await readyAfterRejection.app.waitBoot()
  assert.equal(readyAfterRejection.session.getSession().coupleId, 'space')
  assert.deepEqual(readyAfterRejection.redirects, [])
  assert.deepEqual(readyAfterRejection.modals.map(({ title }) => title), ['无法加入空间'])
  await readyAfterRejection.app.onShow({ query: expiredQuery })
  assert.equal(readyAfterRejection.requests.length, 0)

  const supersededRejection = sessionHarness()
  supersededRejection.app.onLaunch({ query: expiredQuery })
  supersededRejection.take('bootstrap').reject(new Error('邀请链接已过期'))
  await new Promise(resolve => setImmediate(resolve))
  const pendingStatus = supersededRejection.take('bootstrap')
  assert.equal(pendingStatus.input.inviteToken, '')
  const accepted = supersededRejection.app.onShow({ query: { inviteToken: 'valid-invite' } })
  pendingStatus.resolve({ status: 'needsInviteCode', openid: partner.openid })
  await new Promise(resolve => setImmediate(resolve))
  const joining = supersededRejection.take('bootstrap')
  assert.equal(joining.input.inviteToken, 'valid-invite')
  joining.resolve(ready)
  await accepted
  assert.equal(supersededRejection.session.getSession().coupleId, 'space')
  assert.deepEqual(supersededRejection.modals, [], '新邀请成功加入后不弹出已过期邀请的错误')

  for (const reconnectDuringCheck of [false, true]) {
    const cached = sessionHarness({ ...ready, coupleId: couple.id })
    assert.equal(cached.session.getVerifiedReadySession(), null)
    cached.app.onLaunch({ query: expiredQuery })
    cached.take('bootstrap').reject(new Error('邀请链接已过期'))
    await new Promise(resolve => setImmediate(resolve))
    const statusCheck = cached.take('bootstrap')
    assert.equal(statusCheck.input.inviteToken, '')
    if (reconnectDuringCheck) cached.reconnect()
    statusCheck.reject(new Error('offline'))
    await new Promise(resolve => setImmediate(resolve))
    assert.deepEqual(cached.redirects, [], '拒邀续查断网时保留已有缓存用户所在页面')
    if (reconnectDuringCheck) {
      assert.deepEqual(cached.modals, [], '续查完成前暂缓提示拒邀')
      const retry = cached.take('bootstrap')
      assert.equal(retry.input.inviteToken, '')
      retry.resolve(ready)
    }
    await cached.app.waitBoot()
    assert.equal(cached.session.getSession().coupleId, couple.id)
    assert.deepEqual(cached.redirects, [])
    assert.deepEqual(cached.modals.map(({ content }) => content), ['邀请链接已过期'])
    assert.equal(cached.requests.length, 0)
  }

  const failedStatusCheck = sessionHarness()
  failedStatusCheck.holdNavigation()
  failedStatusCheck.app.onLaunch({ query: expiredQuery })
  const failedEntry = failedStatusCheck.handleInviteQuery(expiredQuery)
  failedStatusCheck.take('bootstrap').reject(new Error('邀请链接已过期'))
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(failedStatusCheck.redirects, [])
  const failedCheck = failedStatusCheck.take('bootstrap')
  assert.equal(failedCheck.input.inviteToken, '')
  failedCheck.reject(new Error('offline'))
  await failedStatusCheck.app.waitBoot()
  assert.deepEqual(failedStatusCheck.redirects, ['/pages/setup/setup'])
  assert.deepEqual(failedStatusCheck.modals, [])
  failedStatusCheck.navigation[0].fail(new Error('navigation failed'))
  await failedEntry
  assert.deepEqual(failedStatusCheck.modals.map(({ title }) => title), ['无法加入空间'])
  assert.equal(failedStatusCheck.modals[0].content, '邀请链接已过期')
  await failedStatusCheck.app.onShow({ query: expiredQuery })
  assert.equal(failedStatusCheck.requests.length, 0)
}

async function verifyReconnectDuringStartup() {
  const h = sessionHarness()
  h.openSetup()
  h.app.onLaunch({})
  const initial = h.take('bootstrap')
  const setupLoad = h.setup.onLoad()
  h.reconnect()
  h.reconnect()
  assert.equal(h.requests.length, 0, '恢复事件不会并发发起启动请求')
  initial.reject(new Error('offline'))
  await new Promise(resolve => setImmediate(resolve))
  const retry = h.take('bootstrap')
  h.reconnect()
  retry.reject(new Error('offline again'))
  await new Promise(resolve => setImmediate(resolve))
  const recovery = h.take('bootstrap')
  h.reconnect()
  recovery.resolve({ status: 'ready', openid: 'owner', role: 'A', couple: { id: 'space' } })
  await setupLoad
  assert.deepEqual(h.tabSwitches, ['/pages/home/home'])
  assert.deepEqual(h.modals, [])
  assert.equal(h.requests.length, 0, '校验成功后无需再发启动请求')

  const disconnected = sessionHarness()
  disconnected.app.onLaunch({})
  disconnected.reconnect()
  disconnected.disconnect()
  disconnected.take('bootstrap').reject(new Error('offline'))
  await disconnected.app.waitBoot()
  assert.equal(disconnected.requests.length, 0, '再次断网会取消尚未开始的补跑')
  assert.equal(disconnected.modals.at(-1).title, '暂时连不上')
}

async function verifyInviteDeduplicationScope() {
  const h = sessionHarness()
  const query = { inviteToken: 'shared-card' }
  h.app.onLaunch({ query })
  h.take('bootstrap').resolve({ status: 'ready', openid: 'existing-member', couple: { id: 'existing-space' } })
  await h.app.waitBoot()
  await h.app.onShow({ query })
  assert.equal(h.requests.length, 0, '同一会话继续去重')

  const switched = h.session.syncSession(true)
  h.take('bootstrap').resolve({ status: 'needsInviteCode', openid: 'new-member' })
  await switched
  h.openAnotherPage()
  const joined = h.handleInviteQuery(query)
  const request = h.take('bootstrap')
  assert.equal(request.input.inviteToken, query.inviteToken)
  request.resolve({ status: 'ready', openid: 'new-member', role: 'B', couple: { id: 'invited-space' } })
  await joined
  assert.equal(h.storage.get(h.key).coupleId, 'invited-space')
  assert.deepEqual(h.redirects, ['/pages/home/home'])
}

async function verifyJoinedHomeNavigationRetry() {
  for (const outcome of ['joined', 'sameSpace', undefined]) {
    const h = sessionHarness()
    const token = 'join-and-open-home'
    h.openAnotherPage()
    h.holdNavigation()
    const startup = h.app.runBoot()
    const invitation = h.app.runBoot(token)
    h.take('bootstrap').resolve({ status: 'needsInviteCode', openid: 'guest' })
    await new Promise(resolve => setImmediate(resolve))
    h.take('bootstrap').resolve({
      status: 'ready', openid: 'guest', role: 'B', couple: { id: 'space' }, inviteOutcome: outcome,
    })
    await Promise.all([startup, invitation])
    assert.deepEqual(h.redirects, ['/pages/home/home'])
    h.navigation[0].fail()
    await h.app.waitEntryNavigation()
    assert.match(h.toasts.at(-1), /重新打开邀请卡重试/)

    const retry = h.app.onShow({ query: { inviteToken: token } })
    const duplicate = h.handleInviteQuery({ inviteToken: token })
    assert.deepEqual(h.redirects, ['/pages/home/home', '/pages/home/home'])
    assert.equal(h.requests.length, 0, 'retrying navigation must not redeem the invite again')
    h.navigation[1].success()
    await Promise.all([retry, duplicate])
    await h.app.onShow({ query: { inviteToken: token } })
    assert.equal(h.redirects.length, 2)
    assert.equal(h.requests.length, 0)
  }
}

async function verifyObsoleteInviteFailureAfterActivation() {
  const h = sessionHarness()
  h.app.onLaunch({ query: { inviteToken: 'old-invite' } })
  const joining = h.take('bootstrap')
  const refreshing = h.session.syncSession()
  const refresh = h.take('bootstrap')
  const activation = h.session.redeemAccessCodeAndCache({ code: 'valid', nickname: 'A', startDate: '2026-01-01' })
  const couple = { id: 'activated-space', memberA: { openid: 'user' } }
  h.take('redeemAccessCode').resolve(couple)
  const ready = await activation

  joining.reject(new Error('邀请链接已过期'))
  await h.app.waitBoot()
  assert.deepStrictEqual(h.redirects, [], 'an obsolete invite must not return an activated user to setup')
  assert.deepStrictEqual(h.modals, [], 'an obsolete invite must not display an error after activation')
  refresh.reject(new Error('offline'))
  assert.strictEqual(await refreshing, ready)
  assert.strictEqual(h.storage.get(h.key).coupleId, couple.id)
  assert.strictEqual(await h.ensureCloudReady(), true)
}

async function verifyRedemptionIdentity() {
  const { session, take, storage, key } = sessionHarness()
  const startup = session.syncSession()
  take('bootstrap').resolve({ status: 'needsInviteCode', openid: 'previous-account' })
  await startup
  const activation = session.redeemAccessCodeAndCache({ code: 'valid', nickname: 'A', startDate: '2026-01-01' })
  const redeem = take('redeemAccessCode')
  assert.equal(redeem.input.includeViewer, true)
  const couple = { id: 'space', memberA: { openid: 'owner' }, memberB: { openid: 'actual-partner' } }
  redeem.resolve({ ...couple, viewer: { openid: 'actual-partner', role: 'B' } })
  assert.equal((await activation).role, 'B')
  assert.equal(storage.get(key).openid, 'actual-partner')
  assert.equal(storage.get(key).couple.viewer, undefined)

  const legacy = session.redeemAccessCodeAndCache({ code: 'valid', nickname: 'A', startDate: '2026-01-01' })
  take('redeemAccessCode').resolve(couple)
  await new Promise(resolve => setImmediate(resolve))
  take('bootstrap').resolve({ status: 'ready', openid: 'owner', role: 'A', couple })
  assert.equal((await legacy).openid, 'owner')
}

async function verifySessionActivation() {
  const invite = { code: 'activation-code', nickname: 'A', startDate: '2026-01-01' }
  const couple = { id: 'space', memberA: { openid: 'user' } }
  const needsInvite = { status: 'needsInviteCode', openid: 'user' }
  const { session, app, setup, ensureCloudReady, storage, key, redirects, tabSwitches, timers, take, requests, loadSession, advance, openSetup, leaveSetup } = sessionHarness()
  assert.strictEqual(session.getSession(), null)
  openSetup()
  app.onLaunch({})
  const setupLoad = setup.onLoad()
  const initial = take('bootstrap')
  assert.strictEqual(initial.input.inviteToken, '')
  initial.resolve(needsInvite)
  await setupLoad
  const staleSync = session.syncSession(true)
  const staleQuery = take('bootstrap')
  assert.strictEqual(session.syncSession(true), staleSync)

  assert.strictEqual(session.createCoupleAndCache, session.redeemAccessCodeAndCache)
  setup.setData({ accessCode: invite.code, nickname: invite.nickname, startDate: invite.startDate })
  const activation = setup.onSubmit()
  const redemption = take('redeemAccessCode')
  assert.strictEqual(redemption.input.code, invite.code)
  const booting = app.runBoot()
  const boot = take('bootstrap')
  redemption.resolve(couple)
  await activation
  const ready = session.requireSession()
  assert.strictEqual(ready.status, 'ready')
  assert.strictEqual(session.coupleId(), couple.id)
  const coldSession = loadSession()
  assert.strictEqual(coldSession.getSession().coupleId, couple.id)
  const coldRefresh = coldSession.syncSession()
  take('bootstrap').resolve({ status: 'ready', openid: 'user', couple })
  assert.strictEqual((await coldRefresh).coupleId, couple.id)

  boot.resolve(needsInvite)
  await booting
  assert.strictEqual(app.globalData.booted, true)
  assert.deepStrictEqual(redirects, [])
  assert.strictEqual(timers.length, 1)
  timers.shift()()
  assert.deepStrictEqual(tabSwitches, ['/pages/home/home'])
  leaveSetup()
  const guard = ensureCloudReady()
  await Promise.resolve()
  assert.strictEqual(requests.length, 0)
  assert.strictEqual(await guard, true)

  const forced = session.syncSession(true)
  const currentQuery = take('bootstrap')
  staleQuery.resolve(needsInvite)
  assert.strictEqual(await staleSync, ready)
  assert.strictEqual(session.getSession(), ready)
  assert.strictEqual(storage.get(key).status, 'ready')
  assert.strictEqual(session.syncSession(), forced)
  currentQuery.resolve({ status: 'revoked', openid: 'user' })
  const revoked = await forced
  assert.strictEqual(revoked.status, 'revoked')
  assert.strictEqual(await session.syncSession(), revoked)
  assert.strictEqual(storage.has(key), false)
  assert.strictEqual(loadSession().getSession(), null)
  const revokedGuard = ensureCloudReady()
  await Promise.resolve()
  assert.strictEqual(requests.length, 0)
  assert.strictEqual(await revokedGuard, false)
  assert.deepStrictEqual(redirects, ['/pages/setup/setup'])

  advance(15000)
  const retryable = session.syncSession()
  take('bootstrap').reject(new Error('offline'))
  await assert.rejects(retryable, /offline/)
  assert.strictEqual(session.getSession(), revoked)
  const retry = session.syncSession()
  take('bootstrap').resolve({ status: 'ready', openid: 'partner', role: 'B', couple })
  assert.strictEqual((await retry).role, 'B')

  const direct = session.bootstrapSession({ inviteToken: 'another-token', nickname: 'B', avatarUrl: 'avatar' })
  const directQuery = take('bootstrap')
  assert.strictEqual(directQuery.input.inviteToken, 'another-token')
  assert.strictEqual(directQuery.input.nickname, 'B')
  assert.strictEqual(directQuery.input.avatarUrl, 'avatar')
  const failedActivation = session.redeemAccessCodeAndCache(invite)
  take('redeemAccessCode').reject(new Error('invalid code'))
  await assert.rejects(failedActivation, /invalid code/)
  directQuery.resolve(needsInvite)
  assert.strictEqual((await direct).status, 'needsInviteCode')
  assert.strictEqual(storage.has(key), false)
}

async function verifyMomentDetailComments() {
  const requests = []
  const modals = []
  const toasts = []
  const storage = new Map()
  const hold = (action, ...args) => new Promise((resolve, reject) => {
    requests.push({ action, args, resolve, reject })
  })
  const take = (action, ...args) => {
    const request = requests.shift()
    assert.strictEqual(request?.action, action)
    assert.deepStrictEqual(request.args, args)
    return request
  }
  const flush = () => new Promise(resolve => setImmediate(resolve))
  const mountDetail = pageFactory('miniprogram/pages/moment-detail/moment-detail.ts', {
    '../../app': { getAppInstance: () => ({ waitBoot: async () => {} }) },
    '../../services/theme': theme,
    '../../services/page-boot': { ensureCloudReadyState: async () => 'ready' },
    '../../services/session': { captureCoupleWriteSession: () => ({ getCurrent: () => ({ status: 'ready' }) }) },
    '../../services/store': {
      getIdentity: () => ({ role: 'A' }),
      getMoment: async id => ({ id, images: [], authorRole: 'A', createdAt: Date.now() }),
      commentDraftKey: id => `comment:${id}`,
      listCommentsPage: (id, cursor) => cursor ? hold('more', id, cursor) : hold('list', id),
      getMomentLikes: async () => ({ count: 0, likedByA: false }),
      getMomentNeighbors: id => hold('neighbors', id),
      addComment: (id, content) => hold('add', id, content),
      deleteComment: id => hold('delete', id),
    },
    '../../services/format': { formatSlate: () => ({ md: '', dow: '' }) },
    '../../utils/media-url': { resolveMomentImages: async () => [], resolveMomentLivePhotos: async () => [] },
  }, {
    getStorageSync: key => storage.get(key),
    setStorageSync: (key, value) => storage.set(key, structuredClone(value)),
    removeStorageSync: key => storage.delete(key),
    showModal: options => modals.push(options.success),
    showToast: ({ title }) => toasts.push(title),
    vibrateShort() {},
  })
  const chronological = ['existing', 'new', 'already-listed', 'deleted-before-response', 'late', 'retained']
  const comment = id => ({ id, content: id, authorRole: 'A', createdAt: chronological.indexOf(id) })
  const pageOf = (ids, nextCursor = null) => ({ items: ids.map(comment), nextCursor })
  const detail = mountDetail()
  const assertComments = (...ids) => assert.deepStrictEqual(Array.from(detail.data.comments, c => c.id), ids)
  const submit = text => {
    detail.onCommentInput({ detail: { value: text } })
    return detail.onSubmitComment()
  }
  const openDelete = id => {
    detail.onDeleteComment({ currentTarget: { dataset: { id } } })
    return modals.shift()
  }
  const load = async (id, comments) => {
    await flush()
    take('list', id).resolve(pageOf(comments))
    return take('neighbors', id)
  }
  const neighbors = { prevId: 'a', nextId: 'b', index: 1, total: 2 }

  const opening = detail.onLoad({ id: 'a' })
  await flush()
  const initialComments = take('list', 'a')
  const initialNeighbors = take('neighbors', 'a')
  assert.strictEqual(detail.data.loading, false)
  const pendingStatus = detail.data.commentsStatus
  assertComments()
  const posting = submit('new')
  take('add', 'a', 'new').resolve(comment('new'))
  await posting
  assertComments('new')
  initialComments.resolve(pageOf(['existing']))
  await flush()
  assertComments('existing', 'new')
  assert.strictEqual(pendingStatus, 'loading')
  assert.strictEqual(detail.data.commentsStatus, 'ready')
  assert.strictEqual(detail.data.nextId, '')
  initialNeighbors.resolve(neighbors)
  await opening
  assert.strictEqual(detail.data.nextId, 'b')

  const refresh = detail.onShow()
  await flush()
  const refreshComments = take('list', 'a')
  const refreshNeighbors = take('neighbors', 'a')
  assert.strictEqual(detail.data.commentsStatus, 'ready')
  assertComments('existing', 'new')
  const deleting = openDelete('existing')({ confirm: true })
  const deletion = take('delete', 'existing')
  assertComments('new')
  refreshComments.resolve(pageOf(['existing', 'new']))
  await flush()
  assertComments('new')
  refreshNeighbors.resolve(neighbors)
  await refresh
  deletion.reject(Object.assign(new Error('delete failed'), { business: true }))
  await deleting
  assertComments('existing', 'new')
  assert.deepStrictEqual(toasts, ['delete failed'])

  const removing = openDelete('existing')({ confirm: true })
  const remove = take('delete', 'existing')
  const reentry = detail.onShow()
  await flush()
  const reentryComments = take('list', 'a')
  const reentryNeighbors = take('neighbors', 'a')
  remove.resolve()
  await removing
  reentryComments.resolve(pageOf(['existing', 'new']))
  reentryNeighbors.resolve(neighbors)
  await reentry
  assertComments('new')

  const sendingAcrossRefresh = submit('already-listed')
  const listedAdd = take('add', 'a', 'already-listed')
  const superseded = detail.onShow()
  await flush()
  const staleComments = take('list', 'a')
  const staleNeighbors = take('neighbors', 'a')
  detail.onHide()
  const latest = detail.onShow()
  const latestNeighbors = await load('a', ['new', 'already-listed'])
  latestNeighbors.resolve(neighbors)
  await latest
  listedAdd.resolve(comment('already-listed'))
  await sendingAcrossRefresh
  staleComments.resolve(pageOf(['existing', 'new']))
  staleNeighbors.resolve(neighbors)
  await superseded
  assertComments('new', 'already-listed')

  const delayedPosting = submit('deleted-before-response')
  const delayedAdd = take('add', 'a', 'deleted-before-response')
  const visibleBeforeResponse = detail.onShow()
  const visibleNeighbors = await load('a', ['new', 'already-listed', 'deleted-before-response'])
  visibleNeighbors.resolve(neighbors)
  await visibleBeforeResponse
  const earlyDelete = openDelete('deleted-before-response')({ confirm: true })
  take('delete', 'deleted-before-response').resolve()
  await earlyDelete
  delayedAdd.resolve(comment('deleted-before-response'))
  await delayedPosting
  assertComments('new', 'already-listed')

  const commentStateBeforeNavigation = detail.commentState
  const staleDeleting = openDelete('already-listed')({ confirm: true })
  const staleDelete = take('delete', 'already-listed')
  const staleConfirm = openDelete('new')
  const stalePosting = submit('late')
  const staleAdd = take('add', 'a', 'late')
  detail.onTapNext()
  const nextNeighbors = await load('b', [])
  nextNeighbors.resolve(neighbors)
  await flush()
  assert.strictEqual(detail.data.commentDraft, '')
  assert.strictEqual(detail.data.commentSubmitting, false)

  staleDelete.reject(Object.assign(new Error('old detail delete failed'), { business: true }))
  await staleDeleting
  assertComments()

  detail.onTapPrev()
  const previousNeighbors = await load('a', ['new'])
  previousNeighbors.resolve(neighbors)
  await flush()
  assert.strictEqual(detail.data.commentDraft, 'late')
  assert.strictEqual(detail.data.commentUnconfirmed, true)
  assert.strictEqual(detail.commentState, commentStateBeforeNavigation)
  assert.strictEqual(detail.data.commentSubmitting, true)
  assertComments('new')
  const confirmingAfterReturn = staleConfirm({ confirm: true })
  assert.strictEqual(requests.length, 0, 'a confirmation from the previous visit to A must not delete a comment')
  await confirmingAfterReturn
  assertComments('new')
  await submit('fresh')
  assert.strictEqual(requests.length, 0)
  const deletingAfterReturn = openDelete('new')({ confirm: true })
  take('delete', 'new').resolve()
  await deletingAfterReturn
  assertComments()
  staleAdd.resolve(comment('late'))
  await stalePosting
  assertComments('late')
  assert.strictEqual(detail.data.commentSubmitting, false)
  assert.strictEqual(detail.data.commentDraft, 'fresh')
  const freshPosting = detail.onSubmitComment()
  const freshAdd = take('add', 'a', 'fresh')
  detail.onUnload()
  freshAdd.reject(new Error('late send failure'))
  await freshPosting
  assert.deepStrictEqual(toasts, ['delete failed'])
  assert.strictEqual(requests.length, 0)

  const fresh = mountDetail()
  const firstRead = fresh.onLoad({ id: 'a' })
  await flush()
  const failedComments = take('list', 'a')
  const deferredNeighbors = take('neighbors', 'a')
  assert.strictEqual(fresh.data.commentsStatus, 'loading')
  failedComments.reject(new Error('comments offline'))
  await flush()
  assert.strictEqual(fresh.data.commentsStatus, 'error')
  assert.strictEqual(fresh.data.interactionError, '')
  assert.strictEqual(fresh.data.comments.length, 0)
  const retry = fresh.onRetryComments()
  void fresh.onRetryComments()
  assert.strictEqual(fresh.data.commentsStatus, 'loading')
  take('list', 'a').resolve(pageOf([]))
  await retry
  assert.strictEqual(fresh.data.commentsStatus, 'empty')
  assert.strictEqual(fresh.data.comments.length, 0)
  assert.strictEqual(requests.length, 0)
  deferredNeighbors.resolve(neighbors)
  await firstRead

  const populated = fresh.onShow()
  const populatedNeighbors = await load('a', ['retained'])
  populatedNeighbors.resolve(neighbors)
  await populated
  const failedRefresh = fresh.onShow()
  await flush()
  const failedRefreshComments = take('list', 'a')
  const failedRefreshNeighbors = take('neighbors', 'a')
  assert.strictEqual(fresh.data.comments[0]?.id, 'retained')
  failedRefreshComments.reject(new Error('refresh offline'))
  await flush()
  assert.strictEqual(fresh.data.commentsStatus, 'error')
  assert.strictEqual(fresh.data.comments[0]?.id, 'retained')
  failedRefreshNeighbors.resolve(neighbors)
  await failedRefresh

  const refreshAfterFailure = fresh.onRetryComments()
  take('list', 'a').resolve(pageOf(['retained']))
  await refreshAfterFailure
  fresh.onDeleteComment({ currentTarget: { dataset: { id: 'retained' } } })
  const deleteLast = modals.shift()({ confirm: true })
  assert.strictEqual(fresh.data.comments.length, 0)
  assert.strictEqual(fresh.data.commentsStatus, 'ready')
  take('delete', 'retained').resolve()
  await deleteLast
  assert.strictEqual(fresh.data.commentsStatus, 'empty')

  const cursor = { id: 'existing', createdAt: 0 }
  const paginated = fresh.onShow()
  await flush()
  take('list', 'a').resolve(pageOf(['existing'], cursor))
  take('neighbors', 'a').resolve(neighbors)
  await paginated
  const more = fresh.onLoadMoreComments()
  void fresh.onLoadMoreComments()
  assert.strictEqual(fresh.data.commentsMoreStatus, 'loading')
  take('more', 'a', cursor).reject(new Error('more comments offline'))
  await more
  assert.strictEqual(fresh.data.commentsMoreStatus, 'error')
  assert.strictEqual(fresh.data.comments[0]?.id, 'existing')
  const retried = fresh.onLoadMoreComments()
  take('more', 'a', cursor).resolve(pageOf(['new']))
  await retried
  assert.deepStrictEqual(Array.from(fresh.data.comments, c => c.id), ['existing', 'new'])
  assert.strictEqual(fresh.data.commentsHasMore, false)
  assert.strictEqual(requests.length, 0)
}

async function verifyMapSelection() {
  const requests = []
  const contexts = []
  const tabs = []
  const stories = []
  const feedDetails = []
  const feedScrolls = []
  const toasts = []
  const feedQueries = []
  let pullStops = 0
  const listState = {}
  const switches = []
  const switchTab = options => {
    tabs.push(options.url)
    switches.push(options)
  }
  const listStateSource = ts.transpileModule(fs.readFileSync('miniprogram/services/moments-list-state.ts', 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS },
  }).outputText
  vm.runInNewContext(listStateSource, {
    exports: listState,
    wx: { switchTab },
    require: () => ({ invalidateMomentsFeedPrefetch() {} }),
  })
  const takeContext = listState.takeMomentsContext
  listState.takeMomentsContext = () => takeContext()?.then(context => {
    if (context) contexts.push({ locationKey: context.locationKey, label: context.label })
    return context
  }) ?? null
  const finishSwitch = (failed = false) => {
    assert.equal(switches.length, 1)
    const request = switches.shift()
    const event = { errMsg: failed ? 'switchTab:fail' : 'switchTab:ok' }
    if (failed) request.fail?.(event)
    else request.success?.(event)
    request.complete?.(event)
    return request
  }
  const mapTheme = { ...theme, getThemeId: () => '' }
  const newMap = pageFactory('miniprogram/subpages/map/map.ts', {
    '../../app': { getAppInstance: () => ({ waitBoot: async () => {} }) },
    '../../services/theme': mapTheme,
    '../../services/page-boot': { ensureCloudReadyState: async () => 'ready' },
    '../../services/session': {
      getSession: () => ({ status: 'ready', openid: 'author', coupleId: 'space' }),
      captureCoupleWriteSession: () => ({ getCurrent: () => ({ status: 'ready' }) }),
    },
    './map-store': {
      listMapPlaces: () => new Promise((resolve, reject) => requests.push({ resolve, reject })),
      mapPlaceCoverUrl: () => '',
      getSelectedMapPlaceStory: async place => place,
      rememberMapPlaceCoverFailure: (place, url) => ({ place, failedUrls: url ? [url] : [], retry: false }),
      resolveMapPlaceCover: async () => '',
      sameMapPlaceCover: () => false,
      listMapPlaceVisits: async () => ({ total: 0, recent: [], first: null, timelineVersion: 0 }),
      assertMapTimelineVersion: async () => {},
      MAP_PROTOCOL: 2,
    },
    '../../services/moments-list-state': listState,
  }, {
    navigateTo: options => stories.push(options),
    showToast: ({ title }) => toasts.push(title),
    stopPullDownRefresh: () => { pullStops++ },
  })
  let momentsReadiness = 'ready'
  const tags = {}
  const tagSource = ts.transpileModule(fs.readFileSync('miniprogram/utils/tags.ts', 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS },
  }).outputText
  vm.runInNewContext(tagSource, { exports: tags })
  const moments = page('miniprogram/pages/moments/moments.ts', {
    '../../utils/tags': tags,
    '../../services/date': { todayKey: (now = new Date()) => new Date(now.getTime() + 8 * 3600000).toISOString().slice(0, 10) },
    '../../services/theme': mapTheme,
    '../../services/page-boot': { ensureCloudReadyState: async () => momentsReadiness },
    '../../services/moments-list-state': listState,
    '../../services/store': {
      listMomentsPage: async ({ locationKey, locationName, tag, keyword, year, month }) => {
        feedQueries.push({ locationKey, locationName, tag, keyword, year, month })
        const items = (locationKey ? [locationKey] : ['a', 'b']).map(id => ({ id }))
        return { items, total: items.length, hasMore: false }
      },
      getIdentity: () => ({ role: 'A' }),
      getCouple: () => ({ startDate: '2026-01-01' }),
      getMomentsBriefStats: async () => ({ total: 2 }),
      getOnThisDayMoments: async () => [],
      getOldestRecapYear: async () => 2026,
      getMomentsStats: async () => ({ total: 2, countA: 2, countB: 0 }),
    },
    '../../utils/moments-timeline': {
      buildTimelineRows: items => items.map(({ id }) => ({ key: id })),
      scenesFromMoments: () => [],
    },
  }, {
    showToast: ({ title }) => toasts.push(title),
    navigateTo: ({ url }) => feedDetails.push(url),
    pageScrollTo: options => feedScrolls.push({ ...options }),
  })
  const take = async () => {
    await new Promise(resolve => setImmediate(resolve))
    assert.strictEqual(requests.length, 1)
    return requests.shift()
  }
  const result = (...places) => ({ places, cities: places.length ? [{ name: '杭州', count: places.length }] : [] })
  const a = { id: 'a', name: '第一站', momentCount: 1 }
  const b = { id: 'b', name: '第二站', momentCount: 2, latestMomentId: 'b-old' }
  const c = { id: 'c', name: '第三站', momentCount: 1 }
  const updatedB = { ...b, name: '第二站新名称', latestMomentId: 'b-new', latestMomentContent: '刚更新的故事' }
  const tap = (map, id) => map.onTapPlace({ currentTarget: { dataset: { id } } })
  const selectMarker = (map, id) => map.onSelectMapPlace({ detail: { id } })
  const assertSelected = (map, place) => {
    assert.strictEqual(map.data.selectedPlaceId, place.id)
    assert.strictEqual(map.data.selectedPlace, map.data.places.find(item => item.id === place.id))
    assert.strictEqual(map.data.selectedPlace.name, place.name)
  }
  const show = async (map, ...places) => {
    const showing = map.onShow()
    const request = await take()
    request.resolve(result(...places))
    await showing
  }

  let map = newMap()
  map.onLoad()
  await show(map, a, b, c)
  assertSelected(map, a)
  tap(map, b.id)
  map.onTapStory()
  assert.strictEqual(stories.length, 1)
  assert.strictEqual(stories[0].url, `/pages/moment-detail/moment-detail?id=b-old&filters=${encodeURIComponent(JSON.stringify({ locationKey: b.id }))}`)
  stories[0].complete?.({ errMsg: 'navigateTo:ok' })
  map.onHide()
  await show(map, c, a, updatedB)
  assertSelected(map, updatedB)
  assert.strictEqual(map.data.selectedPlace.latestContent, updatedB.latestMomentContent)
  map.onTapStory()
  assert.strictEqual(stories.length, 2)
  assert.strictEqual(stories[1].url, `/pages/moment-detail/moment-detail?id=b-new&filters=${encodeURIComponent(JSON.stringify({ locationKey: b.id }))}`)
  stories[1].complete?.({ errMsg: 'navigateTo:ok' })
  map.onHide()
  const leaving = map.onShow()
  const unloadedRequest = await take()
  const beforeUnload = map.onShow()
  const beforeUnloadRequest = await take()
  const mapMarkup = fs.readFileSync('miniprogram/subpages/map/map.wxml', 'utf8')
  const placeAllMemories = mapMarkup.match(/<button\b([^>]*\bclass="place-memories\b[^>]*)>([^<]+)<\/button>/)
  assert.ok(placeAllMemories, 'selected station exposes its all-memories button')
  const [, buttonAttributes, buttonLabel] = placeAllMemories
  assert.match(buttonAttributes, /data-place-action-revision="{{placeActionRevision}}"/)
  assert.match(buttonAttributes, /aria-label="查看{{selectedPlace\.name}}/)
  assert.equal(buttonLabel, "{{monthKey ? '查看本月全部回忆' : '查看全部回忆'}}")
  const [, openPlaceMemories] = buttonAttributes.match(/\bcatchtap="(\w+)"/) ?? []
  assert.equal(openPlaceMemories, 'onOpenPlace')
  map[openPlaceMemories]({ currentTarget: { dataset: { placeActionRevision: map.data.placeActionRevision } } })
  assert.deepStrictEqual(tabs, ['/pages/moments/moments'])
  finishSwitch()
  beforeUnloadRequest.resolve(result(a, updatedB, c))
  await beforeUnload
  const oldMap = map
  oldMap.onUnload()
  await moments.onShow()
  assert.deepStrictEqual(feedQueries.map(query => query.locationKey), [b.id])
  assert.strictEqual(moments.data.contextLabel, updatedB.name)

  moments.onPageScroll({ scrollTop: 480 })
  moments.onTapScene({ currentTarget: { dataset: { id: b.id, feedSceneRevision: moments.data.feedActionRevision } } })
  assert.deepStrictEqual(feedDetails, [
    `/pages/moment-detail/moment-detail?id=${b.id}&filters=${encodeURIComponent(JSON.stringify({ locationKey: b.id }))}`,
  ])
  moments.onHide()
  await moments.onShow()
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.deepStrictEqual(feedScrolls, [{ scrollTop: 480, duration: 0 }])
  assert.deepStrictEqual(feedQueries.map(query => query.locationKey), [b.id])
  assert.strictEqual(moments.data.contextLabel, updatedB.name)
  assert.deepStrictEqual(Array.from(moments.data.rows, row => row.key), [b.id])

  const home = page('miniprogram/pages/home/home.ts', {
    '../../services/theme': theme,
    '../../services/moments-list-state': listState,
    '../../services/session': { syncSession: async () => undefined, getVerifiedReadySession: () => null, isReadySessionFresh: () => false },
    '../../services/date': {
      todayKey: () => new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 10),
      msUntilNextBusinessDay: () => 86400000,
    },
    '../../services/store': {
      getCouple: () => ({ startDate: '2026-01-01' }),
      getIdentity: () => ({ role: 'A' }),
      daysBetween: () => 1,
      listHomeRecentMoments: async () => ({ items: [], order: 'occurred' }),
      getNextAnniversary: async () => null,
    },
  }, {
    getSystemInfoSync: () => ({ windowWidth: 390, windowHeight: 720 }),
    showToast: ({ title }) => {
      if (title === '未能打开全部回忆，请重试') toasts.push(title)
    },
  })
  const detail = page('miniprogram/pages/moment-detail/moment-detail.ts', {
    '../../services/moments-list-state': listState,
    '../../services/store': {
      getIdentity: () => ({ role: 'A' }),
      commentDraftKey: id => `author:space:${id}`,
    },
  }, { showToast: ({ title }) => toasts.push(title) })
  detail.bootState = 'ready'
  detail.commentState = { momentId: 'outside', draftKey: 'author:space:outside', role: 'A' }
  detail.setData({ found: true, item: { id: 'outside' }, outsideTag: true })
  const homeMarkup = fs.readFileSync('miniprogram/pages/home/home.wxml', 'utf8')
  const homeAllMemories = homeMarkup.match(/aria-label="全部回忆"[^>]*bindtap="(\w+)"/)[1]
  const app = JSON.parse(fs.readFileSync('miniprogram/app.json', 'utf8'))
  const momentsTab = app.tabBar.list.find(tab => tab.pagePath === 'pages/moments/moments')
  const showMomentsTab = async () => {
    home.onHide()
    await moments.onShow()
  }
  const finishHomeSwitch = async () => {
    const showing = showMomentsTab()
    assert.equal(finishSwitch().url, `/${momentsTab.pagePath}`)
    await showing
  }
  const assertAllMemories = () => {
    assert.equal(moments.data.viewMode, 'timeline')
    assert.equal(moments.data.contextLabel, '')
    assert.equal(moments.data.hasActiveFilters, false)
    assert.equal(moments.data.searchKeyword, '')
    assert.equal(moments.data.draftKeyword, '')
    assert.equal(moments.data.searchActive, false)
    assert.ok(Object.values(feedQueries.at(-1)).every(value => value === undefined))
    assert.deepEqual(Array.from(moments.data.rows, row => row.key), ['a', 'b'])
  }

  moments.onPickFilter({ currentTarget: { dataset: { key: 'travel' } } })
  moments.onSearchConfirm({ detail: { value: '甲站' } })
  moments.onSearchInput({ detail: { value: '未提交草稿' } })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(feedQueries.at(-1).locationKey, b.id)
  assert.equal(feedQueries.at(-1).tag, 'travel')
  assert.equal(feedQueries.at(-1).keyword, '甲站')
  assert.deepEqual(Array.from(moments.data.rows, row => row.key), [b.id])

  await home.onShow()
  assert.equal(home.data.ready, true)
  await showMomentsTab()
  assert.equal(moments.data.contextLabel, updatedB.name)
  assert.equal(moments.data.filterTag, 'travel')
  assert.equal(moments.data.submittedKeyword, '甲站')
  assert.equal(moments.data.draftKeyword, '未提交草稿')

  await home.onShow()
  home[homeAllMemories]()
  home[homeAllMemories]()
  finishSwitch(true)
  assert.equal(toasts.pop(), '未能打开全部回忆，请重试')
  await showMomentsTab()
  assert.equal(listState.takeMomentsContext(), null)
  assert.equal(moments.data.locationKey, b.id)
  assert.equal(moments.data.submittedKeyword, '甲站')

  await home.onShow()
  home[homeAllMemories]()
  await finishHomeSwitch()
  assertAllMemories()

  moments.onSwitchView({ currentTarget: { dataset: { mode: 'recap' } } })
  await new Promise(resolve => setImmediate(resolve))
  moments.onOpenRecap()
  await new Promise(resolve => setImmediate(resolve))
  assert.ok(feedQueries.at(-1).year && feedQueries.at(-1).month)
  moments.onSwitchView({ currentTarget: { dataset: { mode: 'recap' } } })
  await home.onShow()
  await showMomentsTab()
  assert.equal(moments.data.viewMode, 'recap')
  await home.onShow()
  home[homeAllMemories]()
  await finishHomeSwitch()
  assertAllMemories()
  assert.equal(listState.takeMomentsContext(), null)

  map = newMap()
  map.onLoad()
  await show(map, a, updatedB, c)
  assertSelected(map, updatedB)
  unloadedRequest.reject(new Error('unloaded request'))
  await leaving
  assert.strictEqual(oldMap.data.loadError, '')
  assert.deepStrictEqual(toasts, [])
  // A pending map switch owns its location even when Home tries to reset it.
  await home.onShow()
  map.onOpenPlace()
  home[homeAllMemories]()
  assert.equal(switches.length, 1)
  const showingMapContext = showMomentsTab()
  home[homeAllMemories]()
  assert.equal(switches.length, 1)
  finishSwitch()
  await showingMapContext
  assert.deepStrictEqual(contexts.at(-1), { locationKey: b.id, label: updatedB.name })
  assert.equal(feedQueries.at(-1).locationKey, b.id)

  // Reverse the entry order. A failed Home switch leaves the current filter intact.
  await home.onShow()
  home[homeAllMemories]()
  map.onOpenPlace()
  const failedHome = finishSwitch(true)
  assert.equal(toasts.pop(), '未能打开全部回忆，请重试')
  await showMomentsTab()
  assert.equal(moments.data.locationKey, b.id)
  tap(map, a.id)
  map.onOpenPlace()
  failedHome.fail({ errMsg: 'switchTab:fail' })
  failedHome.complete?.({ errMsg: 'switchTab:fail' })
  assert.deepEqual(toasts, [])
  finishSwitch()
  home[homeAllMemories]()
  assert.equal(switches.length, 0)
  await showMomentsTab()
  assert.equal(feedQueries.at(-1).locationKey, a.id)

  detail.onTapAllMoments()
  detail.onTapAllMoments()
  finishSwitch(true)
  assert.equal(toasts.pop(), '未能打开全部回忆，请重试')
  await showMomentsTab()
  assert.equal(moments.data.locationKey, a.id)
  assert.equal(listState.takeMomentsContext(), null)

  const embeddedMapSource = ts.transpileModule(fs.readFileSync('miniprogram/subpages/map/components/embedded-map/embedded-map.ts', 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText
  let embeddedCompDef
  const embeddedDeps = {
    '../../../../services/session': { getSession: () => ({ status: 'ready', openid: 'author', coupleId: 'space' }) },
    '../../../../utils/haptics': { lightHaptic() {} },
    '../../../../utils/place-labels': placeLabels,
    '../../map-store': {
      listMapPlaces: async () => ({ places: [], cities: [] }),
      getMapPlaceStory: async place => place,
      getSelectedMapPlaceStory: async place => place,
      mapPlaceCoverUrl: () => '',
      rememberMapPlaceCoverFailure: (place, url) => ({ place, failedUrls: url ? [url] : [], retry: false }),
      resolveMapPlaceCover: async () => '',
      sameMapPlaceCover: () => false,
    },
  }
  vm.runInNewContext(embeddedMapSource, {
    require: id => embeddedDeps[id] || {},
    exports: {}, Component: def => { embeddedCompDef = def },
    wx: { showToast: ({ title }) => toasts.push(title) },
    console, setTimeout, clearTimeout, Promise, Date, Math, Number, Error, Set, Map,
  })
  const embeddedMap = {
    properties: Object.fromEntries(Object.entries(embeddedCompDef.properties).map(([k, v]) => [k, JSON.parse(JSON.stringify(v.value))])),
    data: JSON.parse(JSON.stringify(embeddedCompDef.data)),
    setData(values, cb) { Object.assign(this.data, values); cb?.() },
    triggerEvent(name, detail) {
      const map = { ready: 'onEmbeddedMapReady', placeselect: 'onEmbeddedMapPlaceSelect', openfootprint: 'onEmbeddedMapOpenFootprint',
        openplace: 'onEmbeddedMapOpenPlace', openstory: 'onEmbeddedMapOpenStory', recordvisit: 'onEmbeddedMapRecordVisit', compose: 'onTapCompose' }
      if (map[name]) moments[map[name]]?.({ detail })
    },
    ...embeddedCompDef.methods,
  }
  moments.embeddedMap = embeddedMap
  moments.selectComponent = s => s === '#embedded-map' ? embeddedMap : null
  const momentsMarkup = fs.readFileSync('miniprogram/subpages/map/components/embedded-map/embedded-map.wxml', 'utf8')
  const embeddedPlaceEntry = momentsMarkup.match(/bindtap="(\w+)">查看本站所有月份的回忆 <ui-icon[^>]*name="chevron-right"[^>]*\/><\/button>/)
  assert.ok(embeddedPlaceEntry, '内嵌足迹应保留本站所有月份入口')
  const [, embeddedAllMemories] = embeddedPlaceEntry
  moments.pageVisible = true
  moments.likeOwner = moments.currentLikeOwner()
  moments.setData({ bootState: 'ready', viewMode: 'map' })
  embeddedMap.properties.active = true
  embeddedMap.setData({ selectedMapPlace: c })
  embeddedCompDef.lifetimes.attached.call(embeddedMap)
  const priorQueries = feedQueries.length
  const embeddedPlaceEvent = { currentTarget: { dataset: {
    placeId: c.id,
    placeEntryRevision: embeddedMap.data.placeEntryRevision,
  } } }
  embeddedMap[embeddedAllMemories](embeddedPlaceEvent)
  embeddedMap[embeddedAllMemories](embeddedPlaceEvent)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(switches.length, 0)
  assert.equal(feedQueries.length, priorQueries + 1)
  assert.equal(moments.data.viewMode, 'timeline')
  assert.equal(moments.data.contextLabel, c.name)
  assert.equal(feedQueries.at(-1).locationKey, c.id)

  momentsReadiness = 'offline'
  tap(map, b.id)
  map.onOpenPlace()
  finishSwitch()
  await showMomentsTab()
  assert.equal(moments.data.bootState, 'offline')
  assert.equal(listState.isOpeningMomentsContext(), false, 'offline list must release the shared route')
  moments.onHide()
  momentsReadiness = 'ready'
  await showMomentsTab()
  assert.equal(moments.data.locationKey, c.id, 'ordinary tab must not inherit an abandoned offline entry')

  momentsReadiness = 'offline'
  map.onOpenPlace()
  const offlineTab = showMomentsTab()
  finishSwitch()
  await offlineTab
  momentsReadiness = 'ready'
  await moments.onRetry()
  assert.equal(feedQueries.at(-1).locationKey, b.id, 'retry during the same visit keeps the confirmed entry')

  tap(map, a.id)
  map.onOpenPlace()
  const nativeTab = showMomentsTab()
  await new Promise(resolve => setImmediate(resolve))
  const overtaken = switches.shift()
  const failedTab = { errMsg: 'switchTab:fail' }
  const toastsBeforeFailure = toasts.length
  overtaken.complete(failedTab)
  assert.equal(listState.isOpeningMomentsContext(), false, 'failed complete releases the shared route before fail')
  await nativeTab
  overtaken.fail(failedTab)
  assert.deepEqual(toasts.slice(toastsBeforeFailure), ['未能打开本站回忆，请重试'])
  toasts.pop()
  assert.equal(moments.data.locationKey, b.id, 'ordinary tab must not consume a failed switch')
  assert.equal(listState.isOpeningMomentsContext(), false)

  moments.onHide()
  detail.onTapAllMoments()
  detail.onHide()
  detail.onUnload()
  const showingAllMemories = moments.onShow()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(moments.data.locationKey, b.id)
  finishSwitch()
  await showingAllMemories
  assertAllMemories()

  const older = map.onShow()
  const olderRequest = await take()
  const pulling = map.onPullDownRefresh()
  const pullRequest = await take()
  tap(map, a.id)
  selectMarker(map, c.id)
  tap(map, 'unknown')
  assertSelected(map, c)
  olderRequest.resolve(result(a, b))
  await older
  assertSelected(map, c)
  assert.strictEqual(map.data.loading, true)
  pullRequest.resolve(result(updatedB, a, c))
  await pulling
  assertSelected(map, c)
  assert.strictEqual(map.data.loading, false)
  assert.strictEqual(pullStops, 1)
  map.onOpenPlace()
  finishSwitch()
  await showMomentsTab()
  assert.deepStrictEqual(contexts.at(-1), { locationKey: c.id, label: c.name })

  const late = map.onShow()
  const lateRequest = await take()
  await show(map, updatedB, a)
  assertSelected(map, updatedB)
  lateRequest.reject(new Error('superseded request'))
  await late
  assert.strictEqual(map.data.loadError, '')
  assert.strictEqual(map.data.loading, false)
  assert.deepStrictEqual(toasts, [])
  map.onOpenPlace()
  finishSwitch()
  await showMomentsTab()
  assert.deepStrictEqual(contexts.at(-1), { locationKey: b.id, label: updatedB.name })

  await show(map)
  assert.strictEqual(map.data.empty, true)
  assert.strictEqual(map.data.selectedPlaceId, '')
  assert.strictEqual(map.data.selectedPlace, null)
  const contextCount = contexts.length
  map.onOpenPlace()
  assert.strictEqual(contexts.length, contextCount)
  await show(map, a, updatedB)
  assertSelected(map, a)
  home.onUnload()
  moments.onUnload()
}

async function main() {
  await verifySessionActivation()
  await verifyInviteRecovery()
  await verifyObsoleteInviteFailureAfterActivation()
  await verifyRedemptionIdentity()
  await verifyInviteArrivingDuringBoot()
  await verifyReconnectDuringStartup()
  await verifyInviteDeduplicationScope()
  await verifyJoinedHomeNavigationRetry()
  if (process.argv.includes('--session-only')) {
    console.log('Startup session and invitation regression checks passed')
    return
  }
  await verifyMomentDetailComments()
  await verifyMapSelection()

  const directoryName = '124-Ours-2026-01-01-1.zip'
  let names = ['123-Ours-2026-01-01-1.zip', 'draft.mp3', 'unrelated.zip', directoryName]
  let confirm
  const deleted = []
  const deleteStorage = new Map()
  const deleteSession = { status: 'ready', coupleId: 'c', openid: 'user' }
  const deleteKey = 'OURS_BACKUP_PROGRESS_V1:c:user'
  const deleteInfo = { snapshotFileID: 'snapshot', parts: 1, createdAt: 123 }
  const deletePackage = { part: 0, name: 'Ours-2026-01-01-1.zip', path: '/private/123-Ours-2026-01-01-1.zip', missing: 0 }
  deleteStorage.set(deleteKey, { info: deleteInfo, nextPart: 1, packages: [deletePackage], deletedParts: [] })
  const wxBackup = { env: { USER_DATA_PATH: '/private' }, getStorageSync: key => deleteStorage.get(key), setStorageSync: (key, value) => deleteStorage.set(key, structuredClone(value)), removeStorageSync: key => deleteStorage.delete(key), getFileSystemManager: () => ({
    readdirSync: () => names,
    statSync: filePath => {
      const name = filePath.slice('/private/'.length)
      if (!names.includes(name)) throw new Error('missing')
      return { isFile: () => name !== directoryName }
    },
    unlink: ({ filePath, success }) => { deleted.push(filePath); names = names.filter(n => !filePath.endsWith(n)); success() },
  }), showModal: opts => { confirm = opts.success }, showToast() {} }
  const backup = page('miniprogram/subpages/backup/backup.ts', { '../../services/theme': theme, '../../services/session': { requireSession: () => deleteSession, coupleId: () => deleteSession.coupleId, captureCoupleWriteSession: () => ({ getCurrent: () => deleteSession }) } }, wxBackup)
  backup.restoreProgress()
  backup.refreshLocalPackages()
  assert.equal(backup.data.localPackages.length, 1)
  const packageEvent = { currentTarget: { dataset: { path: deletePackage.path } } }
  const cancelledDelete = backup.onDeleteLocal(packageEvent)
  confirm({ confirm: false })
  await cancelledDelete
  assert.equal(deleted.length, 0)
  const confirmedDelete = backup.onDeleteLocal(packageEvent)
  confirm({ confirm: true })
  await confirmedDelete
  assert.deepEqual(deleted, ['/private/123-Ours-2026-01-01-1.zip'])
  assert.deepEqual(deleteStorage.get(deleteKey).deletedParts, [0]); assert.equal(deleteStorage.get(deleteKey).packages.length, 0)
  assert(names.includes('draft.mp3') && names.includes('unrelated.zip'))

  const files = new Map([['draft.mp3', 'draft'], ['99-Ours-2026-01-01-1.zip', 'existing']])
  const filename = path => path.slice('/private/'.length)
  let cloudMode = 'fail'
  let httpStatus = 500, cloudStatus = 200, omitURL = false, refreshedURL = false
  const cloudTempPath = '/tmp/backup.zip'
  const exportRequests = [], httpDownloads = [], cloudDownloads = [], renamed = []
  const issuedFileIDs = new Map()
  let copies = 0
  const storage = new Map()
  const session = { coupleId: 'c', openid: 'user' }
  const createdAt = Date.now()
  const progressKey = 'OURS_BACKUP_PROGRESS_V1:c:user'
  const info = { snapshotFileID: 'snapshot', parts: 2, createdAt }
  storage.set(progressKey, { info, nextPart: 0, packages: [] })
  const expectedDigest = 'c'.repeat(64)
  const disk = {
    readdirSync: () => [...files.keys()],
    statSync: filePath => {
      if (!files.has(filename(filePath))) throw new Error('missing')
      return { isFile: () => true }
    },
    getFileInfo: ({ filePath, success, fail }) => {
      const data = files.get(filename(filePath))
      if (data === undefined) return fail()
      success({ size: data.length, digest: data === 'complete' ? expectedDigest : '0'.repeat(64) })
    },
    unlinkSync: path => { if (!files.delete(filename(path))) throw new Error('missing') },
    copyFile: ({ srcPath, destPath, success, fail }) => {
      assert.equal(srcPath, cloudTempPath)
      assert.ok(!files.has(filename(destPath)), 'HTTP partial must be removed before cloud copy')
      copies++
      if (cloudMode === 'copy-fail') {
        files.set(filename(destPath), 'partial copy')
        return fail({ errMsg: 'copyFile:fail copy failed' })
      }
      files.set(filename(destPath), 'complete')
      success()
    },
    rename: ({ oldPath, newPath, success, fail }) => {
      if (oldPath === cloudTempPath) return fail({ errMsg: 'rename:fail cross-device' })
      assert.ok(!files.has(filename(newPath)), 'rename must not overwrite a saved ZIP')
      renamed.push(filename(newPath))
      files.set(filename(newPath), files.get(filename(oldPath)))
      files.delete(filename(oldPath))
      success()
    },
  }
  const createBackupPage = pageFactory('miniprogram/subpages/backup/backup.ts', {
    '../../services/theme': theme,
    '../../services/session': { coupleId: () => 'c', requireSession: () => session, captureCoupleWriteSession: () => ({ getCurrent: () => session }) },
    '../../services/cloud-api': { callOurs: async (action, payload) => {
      assert.equal(action, 'exportBackupPart')
      assert.equal(payload.coupleId, session.coupleId)
      assert.equal(payload.snapshotFileID, info.snapshotFileID)
      assert.ok([0, 1].includes(payload.part))
      exportRequests.push({ action, ...payload })
      const volume = payload.part + 1
      let fileID = issuedFileIDs.get(volume) ?? `cloud://backup-${volume}`
      if (payload.replaceFileID === fileID) fileID = `${fileID}-replacement`
      issuedFileIDs.set(volume, fileID)
      return {
        fileID,
        url: omitURL ? undefined : `https://backup.invalid/${volume}${refreshedURL ? '?renewed=1' : ''}`,
        name: `Ours-2026-01-01-${volume}.zip`, missing: 0,
        expiresAt: createdAt + 60000, bytes: 'complete'.length, sha256: expectedDigest,
      }
    } },
  }, {
    env: { USER_DATA_PATH: '/private' }, getFileSystemManager: () => disk,
    getStorageSync: key => structuredClone(storage.get(key)),
    setStorageSync: (key, value) => storage.set(key, structuredClone(value)),
    downloadFile: ({ url, filePath, success }) => {
      httpDownloads.push(url)
      files.set(filename(filePath), 'partial HTTP')
      success({ statusCode: httpStatus })
    },
    cloud: { downloadFile: async ({ fileID }) => {
      cloudDownloads.push(fileID)
      if (cloudMode === 'fail') throw { errMsg: 'cloud.downloadFile:fail cloud offline' }
      return { statusCode: cloudStatus, tempFilePath: cloudStatus === 503 ? '' : cloudTempPath }
    } },
  })
  const downloading = createBackupPage()
  const stale = createBackupPage()
  try {
    await downloading.restoreProgress()
    await stale.restoreProgress()
    const request = part => ({ action: 'exportBackupPart', coupleId: 'c', snapshotFileID: info.snapshotFileID, part })
    const activity = () => [exportRequests.length, httpDownloads.length, cloudDownloads.length, copies, renamed.length]
    const legacyFiles = new Map(files)
    const receipt = part => storage.get(progressKey).receipts[part].result
    await downloading.onContinue(); downloading.refreshLocalPackages()
    assert.equal(downloading.data.error, 'cloud.downloadFile:fail cloud offline')
    assert.equal(downloading.data.nextPart, 0)
    assert.deepStrictEqual(activity(), [1, 1, 1, 0, 0])
    assert.deepStrictEqual(files, legacyFiles)
    assert.equal(downloading.data.localPackages.length, 1)

    cloudMode = 'copy-fail'
    await downloading.onContinue()
    assert.equal(downloading.data.error, 'copyFile:fail copy failed')
    assert.equal(downloading.data.nextPart, 0)
    assert.deepStrictEqual(activity(), [1, 2, 2, 1, 0])
    assert.equal(receipt(0).retry, undefined)
    assert.deepStrictEqual(files, legacyFiles)

    cloudMode = 'success'
    httpStatus = 403
    cloudStatus = 503
    await downloading.onContinue()
    assert.match(downloading.data.error, /云存储下载失败.*503/)
    assert.equal(downloading.data.nextPart, 0)
    assert.deepStrictEqual(activity(), [1, 3, 3, 1, 0])
    assert.equal(receipt(0).retry, 'url')
    assert.deepStrictEqual(files, legacyFiles)

    httpStatus = 500
    cloudStatus = 200
    refreshedURL = true
    await downloading.onContinue()
    assert.equal(downloading.data.error, '')
    assert.equal(downloading.data.nextPart, 1)
    assert.deepStrictEqual(activity(), [2, 4, 4, 2, 1])
    assert.deepStrictEqual(exportRequests, [request(0), request(0)])
    assert.deepStrictEqual(httpDownloads, [
      ...Array(3).fill('https://backup.invalid/1'), 'https://backup.invalid/1?renewed=1',
    ])
    assert.deepStrictEqual(cloudDownloads, Array(4).fill('cloud://backup-1'))
    const firstName = `${createdAt}-Ours-2026-01-01-1.zip`
    const secondName = `${createdAt}-Ours-2026-01-01-2.zip`
    const firstFiles = new Map([...legacyFiles, [firstName, 'complete']])
    assert.deepStrictEqual(files, firstFiles)
    const firstProgress = structuredClone(storage.get(progressKey))

    // The old button refreshes to volume 2. A new tap can then download that volume.
    assert.equal(stale.data.nextPart, 0)
    const beforeStaleTap = activity()
    await stale.onContinue()
    assert.equal(stale.data.nextPart, 1)
    assert.equal(stale.data.error, '')
    assert.deepStrictEqual(activity(), beforeStaleTap)
    assert.deepStrictEqual(storage.get(progressKey), firstProgress)

    omitURL = true
    cloudStatus = 404
    await stale.onContinue()
    assert.match(stale.data.error, /云存储下载失败.*404/)
    assert.equal(stale.data.nextPart, 1)
    assert.deepStrictEqual(activity(), [3, 4, 5, 2, 1])
    assert.equal(receipt(1).retry, 'file')
    assert.deepStrictEqual(files, firstFiles)

    cloudStatus = 200
    await stale.onContinue()
    assert.equal(stale.data.error, '')
    assert.equal(stale.data.batchComplete, true)
    const completedProgress = storage.get(progressKey)
    assert.equal(completedProgress.nextPart, 2)
    assert.deepStrictEqual(completedProgress.packages.map(({ part, path }) => [part, filename(path)]), [[0, firstName], [1, secondName]])
    const secondExport = request(1)
    assert.deepStrictEqual(exportRequests.slice(beforeStaleTap[0]), [secondExport, { ...secondExport, replaceFileID: 'cloud://backup-2' }])
    assert.deepStrictEqual(cloudDownloads.slice(beforeStaleTap[2]), ['cloud://backup-2', 'cloud://backup-2-replacement'])
    assert.deepStrictEqual(renamed, [firstName, secondName])
    assert.deepStrictEqual(activity(), [4, 4, 6, 3, 2])
    const afterComplete = activity()
    await stale.onContinue()
    assert.deepStrictEqual(activity(), afterComplete)
    assert.deepStrictEqual(storage.get(progressKey), completedProgress)

    // An older progress record can leave the exact destination ZIP untracked.
    const savedFiles = new Map([
      ['draft.mp3', 'draft'], ['99-Ours-2026-01-01-1.zip', 'existing'],
      [firstName, 'complete'], [secondName, 'complete'],
    ])
    assert.deepStrictEqual(files, savedFiles)
    storage.set(progressKey, firstProgress)
    assert.equal(downloading.data.nextPart, 1)
    const beforeCollision = activity()
    await downloading.onContinue()
    assert.match(downloading.data.error, /已存在/)
    assert.equal(storage.get(progressKey).nextPart, 1)
    assert.deepStrictEqual(exportRequests.slice(beforeCollision[0]), [secondExport])
    assert.deepStrictEqual(activity().slice(1), beforeCollision.slice(1))
    const afterCollision = activity()
    await downloading.onContinue()
    assert.match(downloading.data.error, /已存在/)
    assert.deepStrictEqual(activity(), afterCollision)
    assert.equal(storage.get(progressKey).nextPart, 1)
    assert.deepStrictEqual(files, savedFiles)
  } finally {
    downloading.onUnload()
    stale.onUnload()
  }

  let fail = true
  const home = page('miniprogram/pages/home/home.ts', {
    '../../services/theme': theme,
    '../../services/session': { syncSession: async () => {}, getVerifiedReadySession: () => null, isReadySessionFresh: () => false },
    '../../services/store': { getCouple: () => ({ startDate: '2020-01-01', memberB: true }), listHomeRecentMoments: async () => { if (fail) throw new Error('offline'); return { items: [], order: 'occurred' } }, getNextAnniversary: async () => null, getIdentity: () => ({ role: 'A' }), daysBetween: () => 1 },
    '../../services/date': { todayKey: () => '2026-11-20' },
  }, { showToast() {} })
  await home.refresh(); assert.equal(home.data.recentLoaded, false); assert.equal(home.data.recentError, 'offline')
  assert.equal(home.data.bound, true); assert.equal(home.data.days, 1); assert.equal(home.data.startDate, '2020-01-01')
  fail = false; await home.refresh(); assert.equal(home.data.recentLoaded, true); assert.equal(home.data.recentError, '')
  home.data.recent = [{ id: 'old' }]; home.data.hasRecent = true; fail = true; await home.refresh(); assert.equal(home.data.recent[0].id, 'old'); assert.equal(home.data.recentError, 'offline')

  const composeSession = { status: 'ready', openid: 'author', role: 'A', coupleId: 'space' }
  const composeModules = {
    '../../services/theme': theme, '../../services/date': { todayKey: () => '2026-01-01' },
    '../../services/session': { getSession: () => composeSession, captureCoupleWriteSession: () => ({ getCurrent: () => composeSession }) },
  }
  let audio, plays = 0, destroyed = 0
  const compose = page('miniprogram/pages/compose/compose.ts', { ...composeModules, '../../utils/cloud-url-cache': { resolveCloudUrl: async path => path } }, { createInnerAudioContext: () => (audio = { onPlay: fn => { audio.played = fn }, onPause: fn => { audio.paused = fn }, onEnded() {}, onError() {}, play() { plays++; this.played() }, pause() { this.paused() }, stop() {}, destroy() { destroyed++ } }), showToast() {} })
  compose.draftIdentity = composeSession
  compose.data.voice = { path: '/draft.mp3', duration: 3 }
  await compose.onToggleVoicePreview(); assert.equal(plays, 1); assert.equal(compose.data.voicePlaying, true)
  await compose.onToggleVoicePreview(); assert.equal(compose.data.voicePlaying, false)
  await compose.onToggleVoicePreview(); assert.equal(plays, 2)
  compose.onHide(); assert.equal(destroyed, 1); assert.equal(compose.data.voicePlaying, false)

  let resolveVoice, lateAudio = 0
  const hiddenCompose = page('miniprogram/pages/compose/compose.ts', { ...composeModules, '../../utils/cloud-url-cache': { resolveCloudUrl: () => new Promise(resolve => { resolveVoice = resolve }) } }, { createInnerAudioContext: () => { lateAudio++; throw new Error('should not play') }, showToast() {} })
  hiddenCompose.draftIdentity = composeSession
  hiddenCompose.data.voice = { path: 'cloud://voice', duration: 3 }
  const pendingVoice = hiddenCompose.onToggleVoicePreview()
  hiddenCompose.onHide(); resolveVoice('/voice.mp3'); await pendingVoice
  assert.equal(lateAudio, 0); assert.equal(hiddenCompose.data.voiceLoading, false); assert.equal(hiddenCompose.data.voicePlaying, false)

  let choose, modalCount = 0, toastCount = 0, settings = 0
  const locationSession = { status: 'ready', openid: 'author', role: 'A', coupleId: 'space' }
  const location = page('miniprogram/pages/compose/compose.ts', {
    '../../services/theme': theme, '../../services/date': { todayKey: () => '2026-01-01' },
    '../../services/session': { getSession: () => locationSession, captureCoupleWriteSession: () => ({ getCurrent: () => locationSession }) },
  }, {
    chooseLocation: options => { choose = options },
    showModal: options => { modalCount++; options.success({ confirm: true }) },
    openSetting: () => { settings++ }, showToast: () => { toastCount++ },
  })
  location.draftIdentity = locationSession
  location.onPickLocation(); choose.fail({ errMsg: 'chooseLocation:fail cancel' }); assert.equal(modalCount + toastCount, 0)
  location.onPickLocation(); choose.fail({ errMsg: 'chooseLocation:fail auth deny' }); assert.equal(modalCount, 1); assert.equal(settings, 1)
  location.onPickLocation(); choose.fail({ errMsg: 'chooseLocation:fail network error' }); assert.equal(toastCount, 1)
  console.log('frontend regression checks passed')
}
let completed = false
process.once('beforeExit', code => {
  if (completed || code !== 0) return
  console.error('Frontend regression exited before main() completed; an awaited Promise may still be pending.')
  process.exitCode = 1
})
main().then(() => {
  completed = true
}).catch(error => {
  console.error(error)
  process.exitCode = 1
})
