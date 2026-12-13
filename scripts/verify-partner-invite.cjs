const assert = require('node:assert/strict')
const { createHash, randomBytes } = require('node:crypto')
const { execFileSync } = require('node:child_process')
const { test } = require('node:test')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const ts = require('typescript')

const root = path.resolve(__dirname, '..')
const compile = file => ts.transpileModule(fs.readFileSync(path.join(root, file), 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText
const homeSource = compile('miniprogram/pages/home/home.ts')
const pageSource = compile('miniprogram/pages/bind/bind.ts')
const pageBootSource = compile('miniprogram/services/page-boot.ts')
const sessionSource = compile('miniprogram/services/session.ts')
const storeSource = compile('miniprogram/services/store.ts')
const bindStoreSource = compile('miniprogram/pages/bind/bind-store.ts')
const cloudSource = compile('miniprogram/services/cloud-api.ts')
const pageTemplate = fs.readFileSync(path.join(root, 'miniprogram/pages/bind/bind.wxml'), 'utf8')
const serverSource = fs.readFileSync(path.join(root, 'cloudfunctions/ours/index.js'), 'utf8')
const week = 7 * 24 * 60 * 60 * 1000
const setupPath = '/pages/setup/setup'
const fallbackPath = '/pages/home/home'

const devToolsWcc = '/Applications/wechatwebdevtools.app/Contents/Resources/app.asar.unpacked/node_modules/wcc-exec/wcc'
const bundledWcc = { darwin: 'mac/wcc', linux: 'linux/wcc', win32: 'windows/wcc.exe' }[process.platform]
const wcc = process.env.OURS_WCC || process.env.WXML_COMPILER || (fs.existsSync(devToolsWcc) ? devToolsWcc :
  require.resolve(`miniprogram-compiler/bin/${bundledWcc}`))
if (process.platform !== 'win32' && !(fs.statSync(wcc).mode & 0o100)) {
  fs.chmodSync(wcc, (fs.statSync(wcc).mode & 0o777) | 0o100)
}
const bindWxml = './pages/bind/bind.wxml'
const homeWxml = './pages/home/home.wxml'
const view = { window: {}, console }
vm.runInNewContext(execFileSync(wcc, [bindWxml, homeWxml], {
  cwd: path.join(root, 'miniprogram'), encoding: 'utf8',
}), view)
const renderBind = view.$gwx(bindWxml)
const renderHome = view.$gwx(homeWxml)

function renderedNodes(node) {
  return node && typeof node === 'object' ? [node, ...(node.children ?? []).flatMap(renderedNodes)] : []
}

function renderedButtons(node) {
  return renderedNodes(node).filter(node => node.tag === 'wx-button')
}

function renderedText(node) {
  return typeof node === 'string' ? node : (node?.children ?? []).map(renderedText).join('')
}

function bindButton(page, label) {
  const button = renderedButtons(renderBind(page.data)).find(node => renderedText(node) === label)
  assert(button, `Missing rendered button: ${label}`)
  return button.attr
}

function shareButtonEvent(button) {
  assert.equal(button.openType, 'share')
  return { from: 'button', target: { dataset: { shareRevision: button['data-share-revision'] } } }
}

function tapShareButton(page) {
  assert(page.data.inviteAvailable && page.data.inviteReady && !page.data.inviteLoading &&
    page.data.shareRevision && !page.data.inviteChecking && !page.data.inviteCheckFailed, 'The native share button must be available')
  return page.onShareAppMessage(shareButtonEvent(bindButton(page, '分享给 TA')))
}

function tapRetryButton(page) {
  assert(page.data.inviteCheckFailed && !page.data.inviteChecking && !page.data.inviteLoading)
  const { bindtap } = bindButton(page, '重新校验邀请链接')
  return page[bindtap]()
}

function harness(source = serverSource) {
  let now = Date.UTC(2026, 0, 1)
  const serverDate = class extends Date {
    constructor(...args) { super(...(args.length ? args : [now])) }
    static now() { return now }
  }
  const storage = new Map()
  const collections = new Map()
  const command = { or: parts => ({ parts }), set: value => value }
  let transactionQueue = Promise.resolve()
  const db = {
    command,
    collection(name) {
      if (!collections.has(name)) collections.set(name, new Map())
      const records = collections.get(name)
      return {
        where(filter) {
          const matches = row => (filter.parts || [filter]).some(part =>
            Object.entries(part).every(([key, expected]) =>
              key.split('.').reduce((value, field) => value?.[field], row) === expected))
          return { limit: count => ({ get: async () => ({ data: [...records.values()].filter(matches).slice(0, count).map(row => structuredClone(row)) }) }) }
        },
        doc(id) {
          return {
            get: async () => ({ data: structuredClone(records.get(id)) }),
            set: async ({ data }) => records.set(id, { ...structuredClone(data), _id: id }),
            update: async ({ data }) => Object.assign(records.get(id), structuredClone(data)),
          }
        },
      }
    },
    runTransaction(callback) {
      const result = transactionQueue.then(() => callback(db))
      transactionQueue = result.catch(() => {})
      return result
    },
  }
  let caller
  const sdk = { init() {}, database: () => db, getWXContext: () => ({ OPENID: caller }) }
  const exports = {}
  vm.runInNewContext(source, {
    exports, Date: serverDate, process: { env: {} }, console,
    require: id => id === 'wx-server-sdk' ? sdk : require(id),
  })
  function callCloud(openid, action, payload) {
    caller = openid
    return exports.main({ action, payload })
  }
  async function callAs(openid, action, payload) {
    const result = await callCloud(openid, action, payload)
    if (!result.ok) throw new Error(result.error)
    return result.data
  }

  const createOnServer = (openid, coupleId) => callAs(openid, 'createPartnerInvite', { coupleId })
  const openCard = (openid, card, nickname) => callAs(openid, 'bootstrap', {
    inviteToken: new URL(card, 'https://offline.test').searchParams.get('inviteToken'),
    nickname,
  })
  const addSpace = (id, openid, nickname = 'A') => db.collection('couples').doc(id).set({ data: {
    startDate: '2026-01-01', memberA: { openid, nickname }, memberB: null,
  } })

  const updateSpace = (id, data) => db.collection('couples').doc(id).update({ data })

  const addAccessCode = code => db.collection('access_codes').doc('fixture-code').set({ data: {
    codeHash: createHash('sha256').update(code).digest('hex'), status: 'unused',
  } })
  const state = {
    createCalls: 0, baselineCalls: 0, modalCalls: 0, bootCalls: 0, sessionRefreshCalls: 0, checkedTokens: [],
    online: true, storageWritable: true, createPayloads: [], deliver: result => result, clockOffset: 0, tabCalls: [],
    removedStorageKeys: [],
  }
  const timers = new Map()
  function runtime({ withSessionCache = false } = {}) {
    let openid
    let session
    let modal
    async function refreshSession() {
      state.sessionRefreshCalls++
      if (!state.online) throw new Error('offline')
      session = await callAs(openid, 'bootstrap', {})
      session.coupleId = session.couple?.id
      return session
    }
    const wx = {
      hideShareMenu: ({ menus }) => assert.deepEqual(Array.from(menus), ['shareAppMessage', 'shareTimeline']),
      getStorageSync: key => structuredClone(storage.get(key)),
      setStorageSync(key, value) {
        if (!state.storageWritable) throw new Error('storage unavailable')
        storage.set(key, structuredClone(value))
      },
      removeStorageSync(key) {
        state.removedStorageKeys.push(key)
        storage.delete(key)
      },
      navigateTo: ({ url }) => { state.destination = url },
      switchTab(options) { state.tabCalls.push(options) },
      setNavigationBarTitle({ title }) { state.navigationTitle = title },
      showModal: options => { state.modalCalls++; modal = options; state.onModal?.(options) },
      showToast() {},
      getRandomValues(options) {
        if (state.randomValues) return state.randomValues(options)
        options.success(randomValuesResult(options.length))
        options.complete?.({ errMsg: 'getRandomValues:ok' })
      },
      cloud: {
        async callFunction({ data: { action, payload } }) {
          if (action === 'bootstrap') {
            state.sessionRefreshCalls++
            if (!state.online) throw new Error('offline')
            const result = await callCloud(openid, action, payload)
            return { result: state.bootstrapDeliver ? await state.bootstrapDeliver(result) : result }
          }
          if (action === 'createPartnerInviteOnce') {
            state.createCalls++
            state.createPayloads.push(structuredClone(payload))
            if (!state.online) throw new Error('offline')
            const result = state.createReply
              ? await state.createReply(payload)
              : await callCloud(openid, action, payload)
            return { result: await state.deliver(result) }
          }
          if (action === 'getPartnerInviteBaseline') {
            state.baselineCalls++
            if (!state.online) throw new Error('offline')
            const result = await callCloud(openid, action, payload)
            return { result: state.baselineDeliver ? await state.baselineDeliver(result) : result }
          }
          assert.equal(action, 'validatePartnerInvite')
          state.checkedTokens.push(payload.token)
          if (!state.online) throw new Error('offline')
          const result = state.validationReply
            ? await state.validationReply(payload)
            : await callCloud(openid, action, payload)
          return { result }
        },
      },
    }
    const sessionModule = {
      getSession: () => session, requireSession: () => session, syncSession: refreshSession, coupleId: () => session.coupleId,
      captureCoupleWriteSession() {
        const { openid, coupleId, role } = session
        return {
          coupleId,
          role,
          getCurrent: () => session.status === 'ready' && session.openid === openid &&
            session.coupleId === coupleId && session.role === role ? session : null,
        }
      },
    }
    const modules = {
      '../../services/theme': { getThemeStyle: () => '', syncTheme() {} },
      '../../utils/haptics': { lightHaptic() {} },
      '../../services/page-boot': { async ensureCloudReady() { state.bootCalls++; return state.online } },
      '../../services/session': sessionModule,
      './session': sessionModule,
    }
    let definition
    class ClientDate extends Date {
      constructor(...args) { super(...(args.length ? args : [ClientDate.now()])) }
      static now() { return now + state.clockOffset }
    }
    const context = vm.createContext({
      wx, Date: ClientDate, Error, Page: options => { definition = options },
      setTimeout: (callback, delay) => {
        const id = Symbol()
        timers.set(id, { callback, at: now + delay })
        if (delay === 400) setImmediate(() => {
          if (timers.delete(id)) callback()
        })
        return id
      },
      clearTimeout: id => timers.delete(id),
    })
    function load(source) {
      const exports = {}
      vm.runInContext(`(function(exports, require) {\n${source}\n})`, context)(exports, id => modules[id] || {})
      return exports
    }
    modules['./cloud-api'] = load(cloudSource)
    if (withSessionCache) {
      modules['./session'] = modules['../../services/session'] = load(sessionSource)
      modules['../app'] = { getAppInstance: () => ({
        async waitBoot() {},
        redirectToSetup() { state.destination = setupPath },
      }) }
      modules['../../services/page-boot'] = load(pageBootSource)
    }
    modules['../../services/cloud-api'] = modules['./cloud-api']
    modules['../../services/store'] = load(storeSource)
    modules['./bind-store'] = load(bindStoreSource)
    load(pageSource)
    return {
      async signIn(user) {
        openid = user
        if (withSessionCache) return modules['./session'].bootstrapSession({ confirmIdentity: true })
        session = await callAs(openid, 'bootstrap', {})
        session.coupleId = session.couple?.id
      },
      switchScope(user, coupleId) {
        openid = user
        session = {
          ...session, openid, coupleId,
          couple: { ...session.couple, id: coupleId, memberA: { ...session.couple.memberA, openid } },
        }
      },
      openFromHome() {
        const bindPage = definition
        load(homeSource)
        const home = {
          ...definition, data: { ...structuredClone(definition.data), ready: true, bound: false },
          setData(patch) { Object.assign(this.data, patch) },
        }
        definition = bindPage
        const entry = renderedNodes(renderHome(home.data)).find(node => node.attr?.class === 'bind-card')
        assert(entry, 'The home invitation card must be visible')
        home[entry.attr.bindtap]()
        assert.equal(state.destination, '/pages/bind/bind')
        return this.open()
      },
      async open() {
        const page = { ...definition, data: structuredClone(definition.data) }
        page.setData = patch => Object.assign(page.data, patch)
        await page.onLoad?.()
        return { page, shown: page.onShow?.() }
      },
      confirm(page, confirm = true, handler = 'onGenerateInvite') {
        page[handler]()
        assert(modal, 'The generate button must ask for confirmation')
        const options = modal
        modal = null
        const result = options.success({ confirm })
        options.complete?.()
        return result
      },
    }
  }
  function advance(ms, runTimers = true) {
    now += ms
    if (!runTimers) return
    for (const [id, entry] of timers) {
      if (entry.at > now) continue
      timers.delete(id)
      entry.callback()
    }
  }
  const storedInvites = () => [...(collections.get('space_invites')?.values() ?? [])]
  const inviteCount = () => storedInvites().length
  const pointer = async coupleId => (await db.collection('couples').doc(coupleId).get()).data.inviteTokenHash
  return { addAccessCode, addSpace, advance, callAs, callCloud, createOnServer, inviteCount, openCard, pointer, runtime, state, storage, storedInvites, updateSpace }
}

function randomValuesResult(length) {
  return { errMsg: 'getRandomValues:ok', randomValues: Uint8Array.from(randomBytes(length)).buffer }
}

const shareEvent = page => ({ from: 'button', target: { dataset: { shareRevision: page.data.shareRevision } } })
const assertNeutral = card => {
  assert.equal(card.path, fallbackPath)
  assert.equal(card.title, '打开我们的「Ours」')
  assert.equal(card.imageUrl, '/assets/share-cover.png')
  assert.equal(card.promise, undefined)
}
const share = async page => {
  if (!page.data.shareRevision) await page.onPrepareInvite()
  if (page.data.shareRevision) return tapShareButton(page).path
  const card = page.onShareAppMessage(shareEvent(page))
  assertNeutral(card)
  return card.path
}

async function verifyReopenAndJoin() {
  const test = harness()
  await test.addSpace('space', 'owner')
  const legacyInvite = await test.createOnServer('owner', 'space')
  const firstRuntime = test.runtime()
  await firstRuntime.signIn('owner')
  const { page, shown } = await firstRuntime.open()
  await shown
  assert.equal(test.state.createCalls, 0, 'Opening with an empty cache must leave existing cards alone')
  await firstRuntime.confirm(page, false)
  assert.equal(test.state.createCalls, 0, 'Cancelling must not create an invitation')
  const legacyCard = `/pages/home/home?inviteToken=${legacyInvite.token}`
  assert.equal((await test.openCard('guest', legacyCard)).role, 'B')
  page.onUnload()

  await test.addSpace('other-space', 'other-owner')
  await firstRuntime.signIn('other-owner')
  const original = await firstRuntime.open()
  await original.shown
  await firstRuntime.confirm(original.page)
  assert.equal(original.page.data.inviteReady, true)
  const oldCard = await share(original.page)
  assert(oldCard.startsWith('/pages/home/home?inviteToken='))
  original.page.onUnload()
  test.advance(week - 1)

  for (const runtime of [firstRuntime, test.runtime()]) {
    await runtime.signIn('other-owner')
    const reopened = await runtime.open()
    await reopened.shown
    assert(await share(reopened.page) === oldCard, 'Reopening must share the same card, including after restart')
    reopened.page.onUnload()
  }
  assert.equal(test.state.createCalls, 1)
  const joined = await test.openCard('new-guest', oldCard)
  assert.equal(joined.role, 'B')
  assert.equal(joined.couple.id, 'other-space')
  await firstRuntime.signIn('other-owner')
  const bound = await firstRuntime.open()
  await bound.shown
  assert.equal(bound.page.data.inviteAvailable, false)
  assert.equal(await share(bound.page), fallbackPath)
}

async function verifyRotationAndExpiry() {
  const test = harness()
  await test.addSpace('space', 'owner')
  const runtime = test.runtime()
  await runtime.signIn('owner')
  const { page, shown } = await runtime.open()
  await shown
  await runtime.confirm(page)
  const firstCard = await share(page)
  // A different client can replace the server invite without updating this device's cache.
  await test.createOnServer('owner', 'space')
  await page.onShow()
  assert.equal(await share(page), fallbackPath, 'A card rotated on another device must not be shared')
  assert.match(page.data.inviteNotice, /已失效/)
  assert.equal(test.state.createCalls, 1, 'Validation must not perform an implicit replacement')
  await assert.rejects(() => test.openCard('guest', firstCard), /已失效/)
  await runtime.confirm(page)
  const secondCard = await share(page)
  assert(secondCard !== firstCard && secondCard !== fallbackPath)
  const [[key, expiredEntry]] = test.storage
  test.advance(week)
  assert.equal(page.data.inviteReady, false, 'An open page must stop offering a card at expiry')
  assert.equal(await share(page), fallbackPath)

  // When the app is closed at expiry, disk can still contain the old entry.
  test.storage.set(key, expiredEntry)
  const coldRuntime = test.runtime()
  await coldRuntime.signIn('owner')
  const reopened = await coldRuntime.open()
  await reopened.shown
  assert.equal(await share(reopened.page), fallbackPath)
  assert.equal(test.storage.size, 0)
  assert.equal(test.state.createCalls, 2, 'Expiry must not trigger an automatic request')
  await assert.rejects(() => test.openCard('guest', secondCard), /已过期/)
  await runtime.confirm(page)
  assert.equal((await test.openCard('guest', await share(page))).couple.id, 'space')
}

async function verifyConcurrencyAndRecovery() {
  const test = harness()
  await test.addSpace('space', 'owner')
  await test.addSpace('other-space', 'other-owner')
  const runtime = test.runtime()
  await runtime.signIn('owner')
  const { page, shown } = await runtime.open()
  await shown
  let release
  const delayed = new Promise(resolve => { release = resolve })
  test.state.deliver = invite => delayed.then(() => invite)
  const sibling = await runtime.open()
  await sibling.shown
  const generating = runtime.confirm(page)
  const concurrent = runtime.confirm(sibling.page)
  await new Promise(setImmediate)
  assert.equal(test.state.createCalls, 1, 'Concurrent pages must share the same creation request')
  page.onUnload()
  sibling.page.onUnload()
  const reopened = await runtime.open()
  assert.equal(await share(reopened.page), fallbackPath)
  release()
  await Promise.all([generating, concurrent, reopened.shown])
  assert.equal(test.state.createCalls, 1)
  const originalCard = await share(reopened.page)
  assert(originalCard !== fallbackPath)
  test.state.online = false
  assert.equal(await share(reopened.page), fallbackPath)
  assert.match(reopened.page.data.inviteError, /联网后重试/)
  test.state.online = true
  assert.equal(await share(reopened.page), originalCard)

  // Simulate a committed rotation whose result was lost in transit.
  test.state.deliver = () => { throw new Error('response lost') }
  await runtime.confirm(reopened.page)
  assert.match(reopened.page.data.inviteError, /恢复邀请链接/)
  assert.equal(await share(reopened.page), fallbackPath)
  assert.equal([...test.storage.keys()].filter(key => key.endsWith(':pending')).length, 1)
  const [attempt, automaticRetry] = test.state.createPayloads.slice(1)
  assert.equal(automaticRetry.requestId, attempt.requestId)
  assert.equal(test.inviteCount(), 2, 'Two transport attempts for the rotation must commit one invite')
  const rotationPointer = await test.pointer('space')
  reopened.page.onGenerateInvite()
  assert.equal(test.state.modalCalls, 3, 'An unconfirmed result must block a second rotation')
  const recover = bindButton(reopened.page, '恢复邀请链接').bindtap
  test.state.online = false
  reopened.page.onHide()
  await reopened.page.onShow()
  assert.match(reopened.page.data.inviteError, /连接失败/)
  assert.equal(await share(reopened.page), fallbackPath)
  assert.equal(test.state.createCalls, 3)
  test.state.online = true
  test.state.deliver = result => result
  test.state.storageWritable = false
  await reopened.page[recover]()
  const recoveredCard = await share(reopened.page)
  assert(recoveredCard.endsWith(attempt.token))
  assert.equal(await test.pointer('space'), rotationPointer)
  await reopened.page.onShow()
  assert(await share(reopened.page) === recoveredCard, 'Memory must retain the latest invite if storage is unavailable')

  test.state.storageWritable = true
  const restarted = test.runtime()
  await restarted.signIn('owner')
  const refreshesBeforeRecovery = test.state.sessionRefreshCalls
  const afterRestart = await restarted.open()
  await afterRestart.shown
  assert.equal(test.state.sessionRefreshCalls, refreshesBeforeRecovery, 'A saved request resumes without a forced membership read')
  assert(await share(afterRestart.page) === recoveredCard, 'Restart must recover the same committed card from pending storage')
  assert.equal(test.state.createPayloads.at(-1).requestId, attempt.requestId)
  await assert.rejects(() => test.openCard('guest', originalCard), /已失效/)
  await restarted.confirm(afterRestart.page)
  assert.notEqual(test.state.createPayloads.at(-1).requestId, attempt.requestId)
  assert.notEqual(await share(afterRestart.page), recoveredCard)
  assert.equal(test.inviteCount(), 3, 'An explicitly confirmed replacement must rotate once')
  await assert.rejects(() => test.openCard('guest', recoveredCard), /已失效/)

  runtime.switchScope('other-owner', 'space')
  assert.equal(await share(reopened.page), fallbackPath, 'An existing page must stop sharing after an account change')
  await reopened.page.onShow()
  assert.equal(await share(reopened.page), fallbackPath)
  runtime.switchScope('owner', 'other-space')
  await reopened.page.onShow()
  assert.equal(await share(reopened.page), fallbackPath, 'The same account in another space must not reuse the card')
  test.state.online = false
  await reopened.page.onShow()
  assert(reopened.page.data.inviteError)
  test.state.online = true
  await reopened.page.refreshInvite()
  assert.equal(reopened.page.data.inviteAvailable, true)
}

async function verifyConcurrentServerRetryAndLateDelivery() {
  const test = harness()
  await test.addSpace('space', 'owner')
  const runtime = test.runtime()
  await runtime.signIn('owner')
  const { page, shown } = await runtime.open()
  await shown
  const deliveries = []
  test.state.deliver = result => new Promise(resolve => deliveries.push(() => resolve(result)))
  const generating = runtime.confirm(page)
  await new Promise(setImmediate)
  assert.equal(deliveries.length, 1)
  test.advance(20000)
  await new Promise(setImmediate)
  await new Promise(setImmediate)
  assert.equal(deliveries.length, 2)
  test.advance(20000)
  await generating
  assert.equal(page.data.invitePending, true)

  const payload = test.state.createPayloads[0]
  const replay = () => test.callAs('owner', 'createPartnerInviteOnce', payload)
  const [one, two] = await Promise.all([replay(), replay()])
  assert.equal(one.status, 'created')
  assert.equal(one.expiresAt, two.expiresAt)
  assert.equal(one.expiresAt, test.storedInvites()[0].expiresAt)
  assert.equal(test.inviteCount(), 1)
  assert(!JSON.stringify([one, two, test.storedInvites()]).includes(payload.token))

  test.state.deliver = result => result
  page.onUnload()
  const reopened = await runtime.open()
  await reopened.shown
  const recovered = await share(reopened.page)
  assert(recovered.endsWith(payload.token))
  await runtime.confirm(reopened.page)
  const replacement = await share(reopened.page)
  const pointer = await test.pointer('space')
  assert.notEqual(replacement, recovered)
  deliveries.forEach(deliver => deliver())
  await new Promise(setImmediate)
  assert(await share(reopened.page) === replacement, 'Late network replies must not restore the old card')
  assert.equal((await replay()).status, 'superseded')
  assert.equal(await test.pointer('space'), pointer)
  assert.equal(test.inviteCount(), 2)
  await assert.rejects(() => test.openCard('guest', recovered), /已失效/)
}

async function verifyDelayedFirstWrite() {
  const test = harness()
  await test.addSpace('space', 'owner')
  const runtime = test.runtime()
  await runtime.signIn('owner')
  const { page, shown } = await runtime.open()
  await shown
  test.state.createReply = () => { throw new Error('request never arrived') }
  await runtime.confirm(page)
  assert.equal(test.inviteCount(), 0)
  assert.equal(page.data.invitePending, true)
  const delayed = test.state.createPayloads[0]

  await test.createOnServer('owner', 'space')
  const pointer = await test.pointer('space')
  test.state.createReply = undefined
  await page.refreshInvite()
  assert.match(page.data.inviteNotice, /另一次换发/)
  assert.equal(page.data.invitePending, false)
  assert.equal((await test.callAs('owner', 'createPartnerInviteOnce', delayed)).status, 'superseded')
  assert.equal(await test.pointer('space'), pointer)
  assert.equal(test.inviteCount(), 1)
  await runtime.confirm(page)
  assert.notEqual(await test.pointer('space'), pointer)
  assert.equal(test.inviteCount(), 2)
}

async function verifyPendingTerminalOutcome(mode) {
  const test = harness()
  await test.addSpace('space', 'owner')
  await test.addSpace('other-space', 'other-owner')
  const runtime = test.runtime()
  await runtime.signIn('owner')
  const { page, shown } = await runtime.open()
  await shown
  if (mode === 'rejected') {
    await runtime.confirm(page)
    const previous = await share(page)
    const pointer = await test.pointer('space')
    // An old server rejects the new action before entering the invitation transaction.
    test.state.createReply = () => ({ ok: false, error: '未知 action: createPartnerInviteOnce' })
    await runtime.confirm(page)
    assert.match(page.data.inviteError, /云端需要更新/)
    assert.equal(page.data.invitePending, false)
    assert.equal(test.state.createCalls, 2)
    assert.equal(test.inviteCount(), 1)
    assert.equal(await test.pointer('space'), pointer)
    assert.equal(test.storage.size, 1)
    assert(await share(page) === previous, 'The previous card can still be shared after validation')
    test.state.storageWritable = false
    await runtime.confirm(page)
    assert.match(page.data.inviteError, /生成邀请失败/)
    assert.equal(test.state.createCalls, 2, 'An unsaved intent must never be sent')
    assert(await share(page) === previous)
    return
  }

  test.state.deliver = () => { throw new Error('response lost') }
  await runtime.confirm(page)
  const payload = test.state.createPayloads[0]
  assert.equal(page.data.invitePending, true)
  const restarted = test.runtime()
  await restarted.signIn('other-owner')
  await (await restarted.open()).shown
  assert.equal(test.state.createCalls, 2, 'Another account/space must not resume this request')
  test.state.deliver = result => result
  if (mode === 'expired') test.advance(24 * 60 * 60 * 1000)
  if (mode === 'superseded') await test.createOnServer('owner', 'space')
  if (mode === 'joined') await test.openCard('guest', `/pages/home/home?inviteToken=${payload.token}`)
  await page.refreshInvite()
  assert.equal(page.data.invitePending, false)
  assert.equal(await share(page), fallbackPath)
  assert.equal(test.storage.size, 0)
  assert.match(page.data.inviteNotice, { expired: /超过邀请恢复期限/, joined: /对方已加入/, superseded: /另一次换发/ }[mode])
  if (mode === 'expired') assert.equal(test.state.createCalls, 2, 'Local expiry must avoid another write attempt')
  assert.equal((await test.callAs('owner', 'createPartnerInviteOnce', payload)).status, mode)
  assert.equal(test.inviteCount(), mode === 'superseded' ? 2 : 1)
}

async function verifyValidationRecovery() {
  const test = harness()
  await test.addSpace('space', 'owner')
  const runtime = test.runtime()
  await runtime.signIn('owner')
  const { page, shown } = await runtime.open()
  await shown
  await runtime.confirm(page)
  const [[key, invite]] = test.storage
  const missingAction = '未知 action: validatePartnerInvite'
  const updateHint = /当前环境的云端需要更新邀请校验/
  test.state.validationReply = () => ({ ok: false, error: missingAction })
  assert.equal(await share(page), fallbackPath)
  assert.match(page.data.inviteError, updateHint)
  assert.equal(page.data.inviteCheckFailed, true)
  page.onHide()
  await page.onShow()
  assert.match(page.data.inviteError, updateHint)
  const sessionRefreshCalls = test.state.sessionRefreshCalls
  await tapRetryButton(page)
  assert.match(page.data.inviteError, updateHint)
  assert.deepEqual(test.storage.get(key), invite)

  for (const reply of [
    () => { throw new Error(missingAction) },
    () => ({ ok: false, error: `${missingAction} (代理错误)` }),
    () => ({ ok: false, error: '未知 action: otherAction' }),
    () => undefined,
  ]) {
    test.state.validationReply = reply
    await page.onRetryInviteValidation()
    assert.equal(page.data.inviteError, '暂时无法确认邀请链接，请联网后重试')
    assert.deepEqual(test.storage.get(key), invite)
  }

  test.state.validationReply = () => ({ ok: false, error: '无权访问该空间' })
  await page.onRetryInviteValidation()
  assert.equal(page.data.inviteError, '无权访问该空间')
  assert.equal(page.data.inviteCheckFailed, true)
  assert.deepEqual(test.storage.get(key), invite)

  test.state.validationReply = undefined
  await page.onRetryInviteValidation()
  assert.equal(page.data.inviteError, '')
  assert.equal(page.data.inviteCheckFailed, false)
  assert.equal(await share(page), `/pages/home/home?inviteToken=${invite.token}`)
  assert.deepEqual(test.state.checkedTokens, Array(8).fill(invite.token))
  const parallel = await Promise.all([page.onPrepareInvite(), page.onPrepareInvite()])
  assert.deepEqual(parallel, [true, true])
  const event = shareEvent(page)
  assert.equal(tapShareButton(page).path, `/pages/home/home?inviteToken=${invite.token}`)
  assertNeutral(page.onShareAppMessage(event))
  assert.equal(test.state.checkedTokens.length, 9)
  assert.equal(test.state.createCalls, 1, 'Rechecking and sharing must never regenerate an invite')

  test.state.validationReply = () => ({ ok: false, error: missingAction })
  assert.equal(await share(page), fallbackPath)
  await test.createOnServer('owner', 'space')
  test.state.validationReply = undefined
  const bootCalls = test.state.bootCalls
  await tapRetryButton(page)
  assert.match(page.data.inviteNotice, /已失效/)
  assert.equal(page.data.inviteReady, false)
  assert.equal(page.data.inviteCheckFailed, false)
  assert.equal(bindButton(page, '生成邀请链接').bindtap, 'onGenerateInvite')
  assert.equal(test.storage.size, 0)
  assert.equal(test.state.bootCalls, bootCalls)
  assert.equal(test.state.sessionRefreshCalls, sessionRefreshCalls)
  assert.equal(test.state.checkedTokens.length, 11)
  assert.equal(test.state.createCalls, 1)
}

async function verifyRotationAfterValidationFailure() {
  const test = harness()
  await test.addSpace('space', 'owner')
  const runtime = test.runtime()
  await runtime.signIn('owner')
  const { page, shown } = await runtime.open()
  await shown
  await runtime.confirm(page)
  await page.onPrepareInvite()
  const obsoleteShare = shareEvent(page)
  test.advance(30000)
  const [[key, oldInvite]] = test.storage
  test.state.validationReply = () => { throw new Error('offline') }
  assert.equal(await share(page), fallbackPath)
  assert.ok(page.data.inviteCheckFailed)
  const generate = bindButton(page, '重新生成链接').bindtap
  assert.equal(generate, 'onGenerateInvite')
  await runtime.confirm(page, false, generate)
  assert.deepEqual(test.storage.get(key), oldInvite)
  assert.equal(test.state.createCalls, 1)

  await runtime.confirm(page, true, generate)
  const replacement = test.storage.get(key)
  assert.notEqual(replacement.token, oldInvite.token)
  assert.equal(page.data.inviteCheckFailed, false)
  assert.equal(page.data.inviteError, '')
  assertNeutral(page.onShareAppMessage(obsoleteShare))
  assertNeutral(page.onShareAppMessage(shareEvent(page)))
  assertNeutral(page.onShareAppMessage({ from: 'menu' }))
  test.state.validationReply = undefined
  await page.onPrepareInvite()
  assertNeutral(page.onShareAppMessage(obsoleteShare))
  assert.equal(tapShareButton(page).path, `/pages/home/home?inviteToken=${replacement.token}`)
  assert.equal(test.state.createCalls, 2)
  await assert.rejects(() => test.openCard('guest', `/pages/home/home?inviteToken=${oldInvite.token}`), /已失效/)
  page.onUnload()
}

async function verifyInviteClockBoundary(seconds) {
  const test = harness()
  await test.addSpace('space', 'owner')
  const runtime = test.runtime()
  await runtime.signIn('owner')
  const { page, shown } = await runtime.open()
  await shown
  test.state.clockOffset = seconds * 1000
  await runtime.confirm(page)
  assert.equal(page.data.invitePending, false)
  assert.equal(page.data.inviteReady, seconds === 300)
  assert.equal(test.inviteCount(), seconds === 300 ? 1 : 0)
  if (seconds === 301) {
    assert.equal(page.data.inviteError, '设备时间比服务器快超过 5 分钟，请开启自动设置时间后重试邀请')
    assert.equal(test.storage.size, 0, '校准时钟后必须能用新请求生成')
    assertNeutral(page.onShareAppMessage(shareEvent(page)))
    test.state.clockOffset = 0
    await runtime.confirm(page, true, bindButton(page, '生成邀请链接').bindtap)
    assert.equal(test.state.createCalls, 2)
    assert.notEqual(test.state.createPayloads[0].requestId, test.state.createPayloads[1].requestId)
  }
  assert.equal(page.data.inviteError, '')
  assert.equal(test.inviteCount(), 1)
  assert.match(await share(page), /^\/pages\/home\/home\?inviteToken=/)
  page.onUnload()
}

async function verifyEmptyNicknames() {
  const test = harness()
  await test.addAccessCode('OURSVALID')
  const owner = await test.callAs('owner', 'redeemAccessCode', {
    code: 'OURS-VALID', startDate: '2026-01-01', nickname: '  ', includeViewer: true,
  })
  assert.equal(owner.memberA.nickname, '你')
  const invite = await test.createOnServer('owner', owner.id)
  const guest = await test.callAs('guest', 'bootstrap', { inviteToken: invite.token, nickname: '  ' })
  assert.equal(guest.inviteOutcome, 'joined')
  assert.equal(guest.couple.memberB.nickname, '')
  const runtime = test.runtime()
  await runtime.signIn('guest')
  const { page, shown } = await runtime.open()
  await shown
  assert.equal(page.data.youName, '你')
  assert.equal(page.data.themName, '你')
  assertNeutral(page.onShareAppMessage(shareEvent(page)))
  page.onUnload()
  await runtime.signIn('owner')
  const ownerView = await runtime.open()
  await ownerView.shown
  assert.equal(ownerView.page.data.themName, 'TA')
  assert.match(ownerView.page.data.inviteNotice, /对方已加入/)
  ownerView.page.onUnload()
}

async function verifyShareDeadlineAndReturn(lateStatus) {
  const test = harness()
  await test.addSpace('space', 'owner')
  const runtime = test.runtime()
  await runtime.signIn('owner')
  const { page, shown } = await runtime.openFromHome()
  await shown
  assert.match(pageTemplate, /<button wx:else[^>]*bindtap="onGenerateInvite">生成邀请链接/)
  assert.match(pageTemplate, /<button wx:if="{{shareRevision}}" open-type="share"[^>]*>分享给 TA/)
  await runtime.confirm(page)
  const [[key, invite]] = test.storage
  const cardPath = `/pages/home/home?inviteToken=${invite.token}`
  assert.equal(page.data.shareRevision, 0)
  assert.equal(bindButton(page, '校验邀请链接').bindtap, 'onPrepareInvite')
  await page.onPrepareInvite()
  assert.equal(tapShareButton(page).path, cardPath)
  // The user cancels in the native panel and later returns to the foreground.
  page.onHide()
  await page.onShow()
  assert.equal(test.state.createCalls, 1)
  assert.equal(test.state.checkedTokens.length, 1, 'Returning must not start a share')

  let finishSlowCheck
  test.state.validationReply = () => new Promise(resolve => { finishSlowCheck = resolve })
  const slowCheck = page.onPrepareInvite()
  assert.equal(page.data.shareRevision, 0)
  assertNeutral(page.onShareAppMessage(shareEvent(page)))
  assert.equal(page.data.inviteChecking, true)
  test.advance(2499)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(page.data.inviteChecking, true)
  test.advance(1)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(page.data.inviteChecking, false, 'The page must leave its loading state after the validation timeout')
  assert.equal(await slowCheck, false)
  assert.equal(page.data.inviteCheckFailed, true)
  assert.match(page.data.inviteError, /校验超时/)
  page.onHide()
  await page.onShow()
  assert.equal(page.data.inviteCheckFailed, true, 'Foregrounding preserves the retry for the same link')
  assert.match(page.data.inviteError, /校验超时/)
  const { bindtap } = bindButton(page, '重新校验邀请链接')
  const bootCalls = test.state.bootCalls
  const sessionRefreshCalls = test.state.sessionRefreshCalls
  let finishRetry
  test.state.validationReply = () => new Promise(resolve => { finishRetry = resolve })
  const retry = tapRetryButton(page)
  page[bindtap]() // A second tap was already queued before the loading button rendered.
  assert.deepEqual(test.state.checkedTokens, Array(3).fill(invite.token))
  assert.equal(test.state.bootCalls, bootCalls)
  assert.equal(test.state.sessionRefreshCalls, sessionRefreshCalls)

  test.advance(500)
  finishSlowCheck({ ok: true, data: { status: lateStatus } })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(page.data.inviteChecking, true, 'A late response must leave the retry loading')
  assert.deepEqual(test.storage.get(key), invite, 'The late result cannot clear the saved link')
  assert.match(page.data.inviteError, /校验超时/, 'The late result cannot overwrite the retry prompt')
  assert.equal(await slowCheck, false)

  finishRetry({ ok: true, data: { status: 'valid' } })
  await retry
  test.state.validationReply = undefined
  assert.equal(tapShareButton(page).path, cardPath)
  assert.deepEqual(test.storage.get(key), invite)
  assert.equal(page.data.inviteReady, true)
  assert.equal(page.data.inviteError, '')
  assert.equal(test.state.createCalls, 1, 'Cancelling, retrying, and sharing again must reuse the original link')
  assert.deepEqual(test.state.checkedTokens, Array(3).fill(invite.token))
}

async function verifyExpiryDuringValidation(mode) {
  const test = harness()
  await test.addSpace('space', 'owner')
  const runtime = test.runtime()
  await runtime.signIn('owner')
  const { page, shown } = await runtime.open()
  await shown
  await runtime.confirm(page)
  const [[key, invite]] = test.storage
  const bootCalls = test.state.bootCalls
  test.advance(week - 100)

  let finishOldCheck
  test.state.validationReply = mode === 'pending'
    ? () => new Promise(resolve => { finishOldCheck = resolve })
    : () => { throw new Error('offline') }
  const oldCheck = page.onPrepareInvite()
  if (!finishOldCheck) {
    assert.equal(await oldCheck, false)
    assert.equal(page.data.inviteCheckFailed, true)
    assert.deepEqual(test.storage.get(key), invite)
    bindButton(page, '重新校验邀请链接')
  }
  test.advance(100, mode !== 'queuedRetry')
  if (mode === 'queuedRetry') await tapRetryButton(page)

  assert.equal(page.data.inviteCheckFailed, false, 'An expired link must leave the validation failure state')
  assert.equal(page.data.inviteChecking, false, 'An expired link must leave the validation loading state')
  assert.equal(page.data.inviteReady, false)
  assert.equal(page.data.inviteError, '')
  assert.equal(test.storage.has(key), false)
  assert.equal(test.state.bootCalls, bootCalls, 'Expiry and a queued retry must not refresh the session')
  assert.deepEqual(test.state.checkedTokens, [invite.token])
  assert.equal(test.state.createCalls, 1)

  await runtime.confirm(page, true, bindButton(page, '生成邀请链接').bindtap)
  const replacement = test.storage.get(key)
  assert.notEqual(replacement.token, invite.token)
  if (finishOldCheck) {
    finishOldCheck({ ok: true, data: { status: 'invalid' } })
    assert.equal(await oldCheck, false)
    assert.deepEqual(test.storage.get(key), replacement)
    assert.equal(page.data.inviteNotice, '')
  }
  test.state.validationReply = undefined
  assert.equal(await share(page), `/pages/home/home?inviteToken=${replacement.token}`)
}

async function verifyRetryAfterReplacement() {
  const test = harness()
  await test.addSpace('space', 'owner')
  const runtime = test.runtime()
  await runtime.signIn('owner')
  const { page, shown } = await runtime.open()
  await shown
  await runtime.confirm(page)
  const [[key, invite]] = test.storage
  const sibling = await runtime.open()
  await sibling.shown

  test.state.validationReply = () => { throw new Error('offline') }
  assert.equal(await share(page), fallbackPath)
  await runtime.confirm(sibling.page, true, bindButton(sibling.page, '重新生成链接').bindtap)
  const replacement = test.storage.get(key)
  const bootCalls = test.state.bootCalls
  const sessionRefreshCalls = test.state.sessionRefreshCalls
  await tapRetryButton(page)
  assert.deepEqual(test.state.checkedTokens, [invite.token], 'Retry for the old link must not validate its replacement')
  assert.equal(test.state.bootCalls, bootCalls)
  assert.equal(test.state.sessionRefreshCalls, sessionRefreshCalls)
  assert.equal(test.state.createCalls, 2)
  assert.equal(page.data.inviteCheckFailed, false)
  assert.equal(page.data.inviteError, '')
  assert.deepEqual(test.storage.get(key), replacement)
  test.state.validationReply = undefined
  assert.equal(await share(page), `/pages/home/home?inviteToken=${replacement.token}`)
}

async function verifyReplacementDuringValidation(lateStatus) {
  const test = harness()
  await test.addSpace('space', 'owner')
  const runtime = test.runtime()
  await runtime.signIn('owner')
  const { page, shown } = await runtime.open()
  await shown
  await runtime.confirm(page)
  const [[key, invite]] = test.storage
  const sibling = await runtime.open()
  await sibling.shown

  const replies = []
  test.state.validationReply = () => new Promise(resolve => replies.push(resolve))
  const oldCheck = page.onPrepareInvite()
  await runtime.confirm(sibling.page, true, bindButton(sibling.page, '重新生成链接').bindtap)
  const replacement = test.storage.get(key)
  assert.notEqual(replacement.token, invite.token)

  assertNeutral(page.onShareAppMessage({ from: 'menu' }))
  const nextCheck = page.onPrepareInvite()
  assert.deepEqual(test.state.checkedTokens, [invite.token, replacement.token])
  replies[0]({ ok: true, data: { status: lateStatus } })
  assert.equal(await oldCheck, false)
  assert.equal(page.data.inviteChecking, true, 'The old response must not finish the replacement check')
  assert.equal(page.data.inviteNotice, '')
  assert.deepEqual(test.storage.get(key), replacement)
  const parallelCheck = page.onPrepareInvite()
  assert.deepEqual(test.state.checkedTokens, [invite.token, replacement.token], 'The replacement check must stay deduplicated')
  replies[1]({ ok: true, data: { status: 'valid' } })
  const replacementPath = `/pages/home/home?inviteToken=${replacement.token}`
  assert.deepEqual(await Promise.all([nextCheck, parallelCheck]), [true, true])
  assert.equal(tapShareButton(page).path, replacementPath)
  assert.equal(page.data.inviteChecking, false)
  assert.equal(test.state.createCalls, 2)
}

const inviteReshareHint = /如需再次分享，请先校验这条邀请链接/

async function verifyShareCancellation(resumePage, t) {
  const fixture = harness()
  await fixture.addSpace('space', 'owner')
  const sender = fixture.runtime({ withSessionCache: true })
  await sender.signIn('owner')
  const { page, shown } = await sender.openFromHome()
  await shown
  await sender.confirm(page, true, bindButton(page, '生成邀请链接').bindtap)
  const key = 'OURS_PARTNER_INVITE_V1:owner:space'
  const invite = fixture.storage.get(key)
  assert(invite)
  const pointer = await fixture.pointer('space')
  assert.doesNotMatch(renderedText(renderBind(page.data)), inviteReshareHint)

  await page[bindButton(page, '校验邀请链接').bindtap]()
  const firstEvent = shareButtonEvent(bindButton(page, '分享给 TA'))
  const firstCard = page.onShareAppMessage(firstEvent)
  assert.equal(firstCard.path, `/pages/home/home?inviteToken=${invite.token}`)
  // Cancel without a delivery callback. Some native panels leave the page visible.
  if (resumePage) {
    page.onHide()
    fixture.advance(5000)
    await page.onShow()
  }
  const returnedText = renderedText(renderBind(page.data))
  assertNeutral(page.onShareAppMessage(firstEvent))
  assert.doesNotMatch(returnedText, /已发送|分享成功/)
  assert.deepEqual(fixture.state.checkedTokens, [invite.token])
  const beforeRetry = {
    validations: fixture.state.checkedTokens.length,
    creates: fixture.state.createCalls,
    confirmations: fixture.state.modalCalls,
  }
  await page[bindButton(page, '校验邀请链接').bindtap]()
  assert.equal(tapShareButton(page).path, firstCard.path)
  const retry = {
    validations: fixture.state.checkedTokens.length - beforeRetry.validations,
    creates: fixture.state.createCalls - beforeRetry.creates,
    confirmations: fixture.state.modalCalls - beforeRetry.confirmations,
  }
  assert.deepEqual(retry, { validations: 1, creates: 0, confirmations: 0 })
  assert.deepEqual(fixture.state.checkedTokens, [invite.token, invite.token])
  assert.equal(fixture.state.modalCalls, 1)
  assert.equal(fixture.state.createCalls, 1)
  assert.equal(fixture.inviteCount(), 1)
  assert.deepEqual(fixture.storage.get(key), invite)
  assert.equal(await fixture.pointer('space'), pointer)

  const { runtime } = require('./verify-page-entry-recovery.cjs')
  const receiver = runtime(null, (action, payload) => fixture.callCloud('partner', action, payload))
  const cardUrl = new URL(firstCard.path, 'https://offline.test')
  const card = { path: cardUrl.pathname.slice(1), query: Object.fromEntries(cardUrl.searchParams) }
  const app = receiver.launch(card)
  await app.waitBoot()
  assert.equal(receiver.session().getSession().role, 'B')
  assert.equal(receiver.session().getSession().coupleId, 'space')
  page.onHide()
  await page.onShow()
  const joinedText = renderedText(renderBind(page.data))
  assert.match(joinedText, /对方已加入空间/)
  assert.doesNotMatch(joinedText, inviteReshareHint)
  assert.deepEqual(bindActions(page), ['前往首页'])
  page.onUnload()

  const hintCount = returnedText.split(inviteReshareHint).length - 1
  t.diagnostic(`visible reuse hints: ${hintCount}; retry taps: 2; extra validations: ${retry.validations}; extra creates: ${retry.creates}; extra confirmations: ${retry.confirmations}`)
  assert.equal(hintCount, 1, 'The rendered page should explain how to check the same invite before sharing again')
}

async function verifyReshareAfterLinkChanges(mode) {
  const fixture = harness()
  await fixture.addSpace('space', 'owner')
  const sender = fixture.runtime({ withSessionCache: true })
  await sender.signIn('owner')
  const { page, shown } = await sender.openFromHome()
  await shown
  await sender.confirm(page, true, bindButton(page, '生成邀请链接').bindtap)
  const key = 'OURS_PARTNER_INVITE_V1:owner:space'
  const oldInvite = fixture.storage.get(key)
  assert(oldInvite)
  await page[bindButton(page, '校验邀请链接').bindtap]()
  const oldEvent = shareButtonEvent(bindButton(page, '分享给 TA'))
  const oldCard = page.onShareAppMessage(oldEvent)
  assert.equal(oldCard.path, `/pages/home/home?inviteToken=${oldInvite.token}`)
  const textAfterShare = renderedText(renderBind(page.data))

  if (mode === 'rotation') {
    const rotate = bindButton(page, '重新生成链接').bindtap
    await sender.confirm(page, false, rotate)
    assert.equal(fixture.state.createCalls, 1)
    assert.deepEqual(fixture.storage.get(key), oldInvite)
    assert.equal(renderedText(renderBind(page.data)), textAfterShare)
    await sender.confirm(page, true, rotate)
    const replacement = fixture.storage.get(key)
    assert.notEqual(replacement.token, oldInvite.token)
    assert.equal(fixture.state.createCalls, 2)
    assert.doesNotMatch(renderedText(renderBind(page.data)), inviteReshareHint)
    await page[bindButton(page, '校验邀请链接').bindtap]()
    assertNeutral(page.onShareAppMessage(oldEvent))
    assert.equal(tapShareButton(page).path, `/pages/home/home?inviteToken=${replacement.token}`)
  } else if (mode === 'expired') {
    fixture.advance(week)
    assert.equal(fixture.storage.has(key), false)
    bindButton(page, '生成邀请链接')
  } else {
    await fixture.createOnServer('owner', 'space')
    await page[bindButton(page, '校验邀请链接').bindtap]()
    assert.match(renderedText(renderBind(page.data)), /旧邀请链接已失效/)
    bindButton(page, '生成邀请链接')
  }
  assertNeutral(page.onShareAppMessage(oldEvent))
  if (mode !== 'rotation') assert.doesNotMatch(renderedText(renderBind(page.data)), inviteReshareHint)
  assert.match(textAfterShare, inviteReshareHint)
  page.onUnload()
}

async function verifyRemoteReplacementAfterShare(resumePage, t) {
  const fixture = harness()
  await fixture.addSpace('space', 'owner')
  const sender = fixture.runtime({ withSessionCache: true })
  await sender.signIn('owner')
  const { page, shown } = await sender.openFromHome()
  await shown
  await sender.confirm(page, true, bindButton(page, '生成邀请链接').bindtap)
  const key = 'OURS_PARTNER_INVITE_V1:owner:space'
  const original = fixture.storage.get(key)
  await page[bindButton(page, '校验邀请链接').bindtap]()
  const shareEvent = shareButtonEvent(bindButton(page, '分享给 TA'))
  assert.equal(page.onShareAppMessage(shareEvent).path, `/pages/home/home?inviteToken=${original.token}`)

  if (resumePage) page.onHide()
  const oldPointer = await fixture.pointer('space')
  await fixture.createOnServer('owner', 'space')
  assert.notEqual(await fixture.pointer('space'), oldPointer)
  const before = {
    members: fixture.state.sessionRefreshCalls,
    validations: fixture.state.checkedTokens.length,
    baselines: fixture.state.baselineCalls,
    creates: fixture.state.createCalls,
    confirmations: fixture.state.modalCalls,
  }
  if (resumePage) {
    fixture.advance(5000)
    await page.onShow()
  }

  const returnedText = renderedText(renderBind(page.data))
  const memberReads = fixture.state.sessionRefreshCalls - before.members
  const automaticChecks = fixture.state.checkedTokens.length - before.validations
  assert.equal(memberReads, resumePage ? 1 : 0)
  assert.equal(automaticChecks, 0)
  assert.deepEqual(fixture.storage.get(key), original, 'Keep the cached invite until its status is checked')
  assertNeutral(page.onShareAppMessage(shareEvent))
  await page[bindButton(page, '校验邀请链接').bindtap]()
  assert.deepEqual(fixture.state.checkedTokens, [original.token, original.token])
  assert.match(renderedText(renderBind(page.data)), /旧邀请链接已失效/)
  assert.equal(fixture.storage.has(key), false)
  assert.equal(bindButton(page, '生成邀请链接').bindtap, 'onGenerateInvite')
  assert.equal(fixture.state.baselineCalls, before.baselines)
  assert.equal(fixture.state.createCalls, before.creates)
  assert.equal(fixture.state.modalCalls, before.confirmations)
  page.onUnload()

  const falseClaims = (returnedText.match(/仍可使用|打开卡片即可加入/g) ?? []).length
  t.diagnostic(`member reads: ${memberReads}; automatic checks: ${automaticChecks}; checks on tap: 1; unverified claims: ${falseClaims}`)
  assert.doesNotMatch(returnedText, /已发送|分享成功/)
  assert.equal(falseClaims, 0)
  assert.match(returnedText, inviteReshareHint)
  assert.match(returnedText, /看看 TA 来了吗/)
  assert.doesNotMatch(returnedText, /分享给 TA/)
  assert.equal(bindButton(page, '看看 TA 来了吗').bindtap, 'onCheckPartner')
}

async function verifyReceiptAfterAuthorizationRecovery(mode, t, reopen = false) {
  const fixture = harness()
  await fixture.addSpace('space', 'owner')
  const sender = fixture.runtime({ withSessionCache: true })
  await sender.signIn('owner')
  const { page, shown } = await sender.openFromHome()
  await shown
  await sender.confirm(page, true, bindButton(page, '生成邀请链接').bindtap)
  await page[bindButton(page, '校验邀请链接').bindtap]()
  const firstCard = tapShareButton(page)
  const key = 'OURS_PARTNER_INVITE_V1:owner:space'
  const original = fixture.storage.get(key)

  // The transaction commits the rotation, but neither delivery returns the receipt.
  fixture.state.deliver = () => { throw new Error('response lost') }
  await sender.confirm(page, true, bindButton(page, '重新生成链接').bindtap)
  const [firstAttempt, transportRetry] = fixture.state.createPayloads.slice(1)
  assert.deepEqual(transportRetry, firstAttempt)
  const pointer = await fixture.pointer('space')
  assert.notEqual(firstAttempt.token, original.token)
  assert.equal(fixture.inviteCount(), 2)
  assert.equal(bindButton(page, '恢复邀请链接').bindtap, 'refreshInvite')

  await fixture.updateSpace('space', mode === 'paused' ? { status: 'suspended' } : { expiresAt: 1 })
  fixture.state.deliver = result => result
  await page[bindButton(page, '恢复邀请链接').bindtap]()
  const deniedView = renderBind(page.data)
  const authorizationHint = mode === 'paused' ? /已被暂停使用/ : /授权已过期/
  assert.match(renderedText(deniedView), authorizationHint)
  const actionCount = renderedButtons(deniedView).filter(button => renderedText(button) === '恢复邀请链接').length
  const rotationCount = renderedButtons(deniedView).filter(button => renderedText(button) === '重新生成链接').length
  const pendingCount = Number(fixture.storage.has(`${key}:pending`))
  t.diagnostic(`stored pending receipt: ${pendingCount}; recover buttons: ${actionCount}; replacement buttons: ${rotationCount}`)
  assert.deepEqual({ pendingCount, actionCount, rotationCount }, { pendingCount: 1, actionCount: 1, rotationCount: 0 })
  assertNeutral(page.onShareAppMessage(shareEvent(page)))
  assert.deepEqual(fixture.state.createPayloads.at(-1), firstAttempt)

  if (reopen) {
    page.onHide()
    fixture.advance(15000)
    const attempts = fixture.state.createCalls
    await page.onShow()
    assert.equal(fixture.state.destination, setupPath, 'An unavailable space should still follow the normal setup route')
    assert.equal(fixture.state.createCalls, attempts)
    assert.deepEqual(fixture.storage.get(`${key}:pending`), {
      requestId: firstAttempt.requestId, token: firstAttempt.token, baseline: firstAttempt.baseline,
    })
    page.onUnload()
  }

  await fixture.updateSpace('space', { status: 'active', expiresAt: null })
  const before = { creates: fixture.state.createCalls, modals: fixture.state.modalCalls, baselines: fixture.state.baselineCalls }
  let recoveryPage = page
  if (reopen) {
    const restarted = fixture.runtime({ withSessionCache: true })
    await restarted.signIn('owner')
    const reopened = await restarted.openFromHome()
    await reopened.shown
    recoveryPage = reopened.page
  } else {
    await page[bindButton(page, '恢复邀请链接').bindtap]()
  }
  assert.deepEqual(fixture.state.createPayloads.at(-1), firstAttempt)
  assert.equal(fixture.state.createCalls - before.creates, 1)
  assert.equal(fixture.state.modalCalls, before.modals)
  assert.equal(fixture.state.baselineCalls, before.baselines)
  assert.equal(fixture.storage.has(`${key}:pending`), false)
  assert.equal(fixture.storage.get(key).token, firstAttempt.token)
  assert.equal(await fixture.pointer('space'), pointer)
  assert.equal(fixture.inviteCount(), 2)
  await recoveryPage[bindButton(recoveryPage, '校验邀请链接').bindtap]()
  const recovered = tapShareButton(recoveryPage)
  assert.equal(recovered.path, `/pages/home/home?inviteToken=${firstAttempt.token}`)
  assert.notEqual(recovered.path, firstCard.path)
  t.diagnostic(`recovery via ${reopen ? 'reopening the page' : 'one tap'}; same-request replays: 1; new invites: 0; extra confirmations: 0`)
  recoveryPage.onUnload()
}

async function verifyReshareRetryFeedback(t) {
  const fixture = harness()
  await fixture.addSpace('space', 'owner')
  const sender = fixture.runtime({ withSessionCache: true })
  await sender.signIn('owner')
  const { page, shown } = await sender.openFromHome()
  await shown
  await sender.confirm(page, true, bindButton(page, '生成邀请链接').bindtap)
  await page[bindButton(page, '校验邀请链接').bindtap]()
  const card = tapShareButton(page)
  // The native sheet closes without a result. The next check actually fails offline.
  fixture.state.online = false
  await page[bindButton(page, '校验邀请链接').bindtap]()
  const failedText = renderedText(renderBind(page.data))
  assert.match(failedText, /请联网后重试/)

  fixture.state.online = true
  let release
  fixture.state.validationReply = payload => new Promise(resolve => {
    release = () => resolve(fixture.callCloud('owner', 'validatePartnerInvite', payload))
  })
  const before = { creates: fixture.state.createCalls, modals: fixture.state.modalCalls, checks: fixture.state.checkedTokens.length }
  const retry = page[bindButton(page, '重新校验邀请链接').bindtap]()
  assert(release, 'The retry button must start validation')
  const checkingView = renderBind(page.data)
  const staleErrors = (renderedText(checkingView).match(/请联网后重试/g) ?? []).length
  const feedback = renderedButtons(checkingView).filter(button => renderedText(button) === '正在重新校验邀请链接…')
  t.diagnostic(`stale failure messages: ${staleErrors}; inline retry indicators: ${feedback.length}; checks for retry: ${fixture.state.checkedTokens.length - before.checks}`)
  assert.equal(staleErrors, 0, 'Do not show the previous failure while a retry is in progress')
  assert.equal(feedback.length, 1)
  assert.equal(feedback[0].attr.loading, true)
  assert.equal(feedback[0].attr.disabled, true)
  assert.equal(renderedButtons(checkingView).some(button => button.attr.openType === 'share'), false)
  release()
  assert.equal(await retry, true)
  assert.equal(tapShareButton(page).path, card.path)
  assert.equal(fixture.state.checkedTokens.length - before.checks, 1)
  assert.equal(fixture.state.createCalls, before.creates)
  assert.equal(fixture.state.modalCalls, before.modals)
  const replacementHint = '重新生成后，之前发出的邀请卡会失效。'
  const hints = failedText.split(replacementHint).length - 1
  t.diagnostic(`replacement consequence shown before opening the confirmation: ${hints}`)
  assert.equal(hints, 1)
  assert.match(failedText, /重新校验邀请链接重新生成链接重新生成后，之前发出的邀请卡会失效。/)
  assert.ok(!renderedText(checkingView).includes(replacementHint))
  page.onUnload()
}

async function verifyShareConfirmationExpiry(t) {
  const fixture = harness()
  await fixture.addSpace('space', 'owner')
  const sender = fixture.runtime({ withSessionCache: true })
  await sender.signIn('owner')
  const { page, shown } = await sender.openFromHome()
  await shown
  await sender.confirm(page, true, bindButton(page, '生成邀请链接').bindtap)
  const key = 'OURS_PARTNER_INVITE_V1:owner:space'
  const invite = fixture.storage.get(key)
  const pointer = await fixture.pointer('space')
  const expiryHint = /发送前需要重新校验，原邀请仍有效/g
  const hintCount = () => (renderedText(renderBind(page.data)).match(expiryHint) ?? []).length
  await page[bindButton(page, '校验邀请链接').bindtap]()

  fixture.advance(29999)
  const oldEvent = shareButtonEvent(bindButton(page, '分享给 TA'))
  assert.equal(hintCount(), 0)
  const before = {
    checks: fixture.state.checkedTokens.length,
    creates: fixture.state.createCalls,
    modals: fixture.state.modalCalls,
  }
  fixture.advance(1)
  const actions = bindActions(page)
  const hints = hintCount()
  const automaticChecks = fixture.state.checkedTokens.length - before.checks
  assertNeutral(page.onShareAppMessage(oldEvent))
  assert.equal(hintCount(), hints, 'A queued share callback must preserve the explanation')
  assert.deepEqual(fixture.storage.get(key), invite)

  await page[bindButton(page, '校验邀请链接').bindtap]()
  assert.equal(hintCount(), 0)
  assertNeutral(page.onShareAppMessage(oldEvent))
  assert.equal(tapShareButton(page).path, `/pages/home/home?inviteToken=${invite.token}`)
  assert.equal(hintCount(), 0, 'Requesting a share card must not show an expiry message')
  assert.deepEqual(fixture.state.checkedTokens, [invite.token, invite.token])
  assert.equal(await fixture.pointer('space'), pointer)
  assert.deepEqual(fixture.storage.get(key), invite)
  assert.equal(fixture.state.createCalls, before.creates)
  assert.equal(fixture.state.modalCalls, before.modals)
  assert.equal(fixture.inviteCount(), 1)
  page.onUnload()

  t.diagnostic(`actions at 30s: ${actions.join(', ')} | visible expiry hints: ${hints} | automatic checks: ${automaticChecks} | checks on tap: 1 | extra creates: 0 | extra confirmations: 0`)
  assert.deepEqual(actions, ['校验邀请链接', '重新生成链接', '看看 TA 来了吗'])
  assert.equal(automaticChecks, 0)
  assert.equal(hints, 1, 'Explain why the share button reverted while the link is still valid')
}

function bindActions(page) {
  return Array.from(renderedButtons(renderBind(page.data)), renderedText)
}

function joinedButtonTap(page, label) {
  const button = bindButton(page, label)
  return () => page[button.bindtap]({ currentTarget: { dataset: { joinedRevision: button['data-joined-revision'] } } })
}

async function verifyJoinedRefreshRetry(t) {
  const fixture = harness()
  await fixture.addSpace('space', 'owner')
  const sender = fixture.runtime({ withSessionCache: true })
  await sender.signIn('owner')
  const { page, shown } = await sender.openFromHome()
  await shown
  await sender.confirm(page, true, bindButton(page, '生成邀请链接').bindtap)
  await page[bindButton(page, '校验邀请链接').bindtap]()
  const card = tapShareButton(page)
  await fixture.openCard('partner', card.path, '新成员')
  const inviteKey = 'OURS_PARTNER_INVITE_V1:owner:space'
  const before = { reads: fixture.state.sessionRefreshCalls, checks: fixture.state.checkedTokens.length,
    writes: fixture.state.createCalls, modals: fixture.state.modalCalls }
  fixture.state.bootstrapDeliver = () => { throw new Error('offline') }
  await page[bindButton(page, '校验邀请链接').bindtap]()
  await new Promise(setImmediate)
  await new Promise(setImmediate)

  const text = renderedText(renderBind(page.data))
  const actions = bindActions(page)
  const joinedHints = (text.match(/对方已加入空间/g) ?? []).length
  const errors = (text.match(/暂时无法刷新成员信息/g) ?? []).length
  t.diagnostic(`joined notices: ${joinedHints}; errors: ${errors}; retry buttons: ${actions.filter(label => label === '刷新成员信息').length}; home buttons: ${actions.filter(label => label === '前往首页').length}; failed member reads: ${fixture.state.sessionRefreshCalls - before.reads}; validations: ${fixture.state.checkedTokens.length - before.checks}; invitation writes: ${fixture.state.createCalls - before.writes}`)
  assert.equal(joinedHints, 1)
  assert.equal(errors, 1)
  assert.equal(fixture.state.sessionRefreshCalls - before.reads, 2, 'The offline bootstrap includes its transport retry')
  assert.equal(fixture.state.checkedTokens.length - before.checks, 1)
  assert.equal(fixture.storage.has(inviteKey), false)
  const beforeRetry = fixture.state.sessionRefreshCalls
  const beforeRemoval = fixture.state.removedStorageKeys.length

  let release
  fixture.state.bootstrapDeliver = result => new Promise(resolve => { release = () => resolve(result) })
  const retryLabel = actions.includes('刷新成员信息') ? '刷新成员信息' : '重试'
  const tapRetry = joinedButtonTap(page, retryLabel)
  const retry = tapRetry()
  await new Promise(setImmediate)
  assert(release, 'The rendered retry button starts a member read')
  if (retryLabel !== '重试') tapRetry()
  const checkingView = renderBind(page.data)
  const checkingText = renderedText(checkingView)
  const progress = renderedButtons(checkingView).filter(button => renderedText(button) === '正在刷新成员信息…')
  const checkingHints = (checkingText.match(/对方已加入空间/g) ?? []).length
  const staleErrors = (checkingText.match(/暂时无法刷新成员信息/g) ?? []).length
  release()
  await retry
  t.diagnostic(`recovery taps: 1; member reads: ${fixture.state.sessionRefreshCalls - beforeRetry}; invite writes: ${fixture.state.createCalls - before.writes}; local removals: ${fixture.state.removedStorageKeys.length - beforeRemoval}; joined notices during retry: ${checkingHints}; stale errors: ${staleErrors}; inline progress indicators: ${progress.length}`)
  assert.deepEqual(actions, ['前往首页', '刷新成员信息'])
  assert.equal(checkingHints, 1)
  assert.equal(staleErrors, 0)
  assert.equal(progress.length, 1)
  assert.equal(progress[0].attr.disabled, true)
  assert.equal(progress[0].attr.loading, true)
  assert.match(renderedText(renderBind(page.data)), /新成员/)
  assert.deepEqual(bindActions(page), ['前往首页'])
  assert.equal(fixture.state.sessionRefreshCalls - beforeRetry, 1)
  assert.equal(fixture.state.createCalls, before.writes)
  assert.equal(fixture.state.checkedTokens.length - before.checks, 1)
  assert.equal(fixture.state.modalCalls, before.modals)
  assert.equal(fixture.state.removedStorageKeys.length - beforeRemoval, 0)
  assert.equal(fixture.inviteCount(), 1)
  page.onUnload()
}

async function verifyJoinedContinue(t) {
  const fixture = harness()
  await fixture.addSpace('space', 'owner')
  const invite = await fixture.createOnServer('owner', 'space')
  await fixture.callAs('partner', 'bootstrap', { inviteToken: invite.token, nickname: '新成员' })
  const sender = fixture.runtime({ withSessionCache: true })
  await sender.signIn('owner')
  const before = fixture.state.sessionRefreshCalls
  const { page, shown } = await sender.open()
  await shown
  const text = renderedText(renderBind(page.data))
  const actions = bindActions(page)
  const inviteTags = (text.match(/邀请 TA/g) ?? []).length
  t.diagnostic(`home buttons: ${actions.filter(label => label === '前往首页').length}; invite headings: ${inviteTags}; extra member reads: ${fixture.state.sessionRefreshCalls - before}; invitation writes: ${fixture.state.createCalls}`)
  assert.match(text, /新成员.*对方已加入空间/)
  assert.deepEqual(actions, ['前往首页'])
  assert.equal(inviteTags, 0)
  assert.equal(fixture.state.navigationTitle, '双人空间')
  assert.equal(fixture.state.sessionRefreshCalls - before, 0)
  const beforeRemoval = fixture.state.removedStorageKeys.length

  const tapHome = joinedButtonTap(page, '前往首页')
  tapHome()
  tapHome()
  assert.deepEqual(fixture.state.tabCalls.map(call => call.url), ['/pages/home/home'])
  const first = fixture.state.tabCalls[0]
  first.complete?.({})
  const failedView = renderedText(renderBind(page.data))
  t.diagnostic(`第434轮 无结果回执提示数：${(failedView.match(/未能打开首页/g) ?? []).length}，按钮禁用：${Boolean(bindButton(page, '前往首页').disabled)}`)
  assert.match(failedView, /未能打开首页/)
  assert.equal(Boolean(bindButton(page, '前往首页').disabled), false)
  joinedButtonTap(page, '前往首页')()
  assert.equal(fixture.state.tabCalls.length, 2)
  const second = fixture.state.tabCalls[1]
  first.fail({ errMsg: 'switchTab:fail late' })
  assert.equal(bindButton(page, '前往首页').disabled, true)
  second.fail({ errMsg: 'switchTab:fail fixture' })
  assert.match(renderedText(renderBind(page.data)), /未能打开首页/)
  joinedButtonTap(page, '前往首页')()
  assert.equal(fixture.state.tabCalls.length, 3)
  const third = fixture.state.tabCalls[2]
  third.success?.({ errMsg: 'switchTab:ok' })
  third.complete?.({})
  assert.equal(bindButton(page, '前往首页').disabled, true)
  assert.doesNotMatch(renderedText(renderBind(page.data)), /未能打开首页/)
  page.onHide()
  await page.onShow()
  assert.deepEqual(bindActions(page), ['前往首页'])
  assert.doesNotMatch(renderedText(renderBind(page.data)), /未能打开首页/)
  assert.equal(fixture.state.sessionRefreshCalls - before, 0)
  assert.equal(fixture.state.removedStorageKeys.length - beforeRemoval, 0)
  assert.equal(fixture.state.checkedTokens.length, 0)
  assert.equal(fixture.state.createCalls, 0)
  t.diagnostic('continue: 1 tap and 1 native call; retry after navigation failure: 1 tap and 1 native call; extra member reads, invite checks and writes: 0')
  page.onUnload()
}

async function verifyJoinedActionsAfterScopeChange(t) {
  const fixture = harness()
  await fixture.addSpace('space', 'owner')
  await fixture.addSpace('other-space', 'other-owner', '另一位发起人')
  const otherInvite = await fixture.createOnServer('other-owner', 'other-space')
  await fixture.callAs('other-partner', 'bootstrap', { inviteToken: otherInvite.token, nickname: '另一位伴侣' })
  const sender = fixture.runtime({ withSessionCache: true })
  await sender.signIn('owner')
  const { page, shown } = await sender.open()
  await shown
  await sender.confirm(page, true, bindButton(page, '生成邀请链接').bindtap)
  const invite = fixture.storage.get('OURS_PARTNER_INVITE_V1:owner:space')
  await fixture.callAs('partner', 'bootstrap', { inviteToken: invite.token, nickname: '旧空间成员' })
  fixture.state.bootstrapDeliver = () => ({ ok: false, error: 'fixture member info unavailable' })
  await page[bindButton(page, '校验邀请链接').bindtap]()
  await new Promise(setImmediate)
  const actions = bindActions(page)
  t.diagnostic(`buttons available for stale-event test: ${actions.length}`)
  const tapRetry = joinedButtonTap(page, '刷新成员信息')
  const tapHome = joinedButtonTap(page, '前往首页')

  let release
  fixture.state.bootstrapDeliver = result => new Promise(resolve => { release = () => resolve(result) })
  const pending = tapRetry()
  await new Promise(setImmediate)
  assert(release)
  fixture.state.bootstrapDeliver = undefined
  await sender.signIn('other-owner')
  const beforeStaleTap = fixture.state.sessionRefreshCalls
  tapRetry()
  tapHome()
  assert.equal(fixture.state.sessionRefreshCalls, beforeStaleTap)
  assert.equal(fixture.state.tabCalls.length, 0)
  page.onHide()
  await page.onShow()
  const current = renderedText(renderBind(page.data))
  release()
  await pending
  assert.equal(renderedText(renderBind(page.data)), current)
  assert.match(current, /另一位发起人.*另一位伴侣/)
  assert.doesNotMatch(current, /旧空间成员|暂时无法刷新成员信息/)
  assert.deepEqual(bindActions(page), ['前往首页'])
  tapRetry()
  tapHome()
  assert.equal(fixture.state.tabCalls.length, 0, 'The old button must not navigate even with a newer joined button visible')
  assert.equal(fixture.state.sessionRefreshCalls, beforeStaleTap)
  assert.equal(fixture.state.createCalls, 1)
  joinedButtonTap(page, '前往首页')()
  assert.deepEqual(fixture.state.tabCalls.map(call => call.url), ['/pages/home/home'])
  t.diagnostic('old controls: 0 member reads, 0 navigation calls, 0 invite writes; late read: 0 changes to the new space')
  page.onUnload()
}

async function verifyNativeShareGuard() {
  const test = harness()
  await test.addSpace('space', 'owner')
  const runtime = test.runtime()
  await runtime.signIn('owner')
  const { page, shown } = await runtime.open()
  await shown
  await runtime.confirm(page)
  assertNeutral(page.onShareAppMessage(shareEvent(page)))
  assert.equal(test.state.checkedTokens.length, 0)

  test.advance(week - 100)
  await page.onPrepareInvite()
  const expired = shareEvent(page)
  assert.ok(page.data.shareRevision)
  test.advance(100, false) // The expiry timer has not reached the view layer yet.
  assertNeutral(page.onShareAppMessage(expired))
  assert.equal(page.data.shareRevision, 0)

  await runtime.confirm(page)
  await page.onPrepareInvite()
  const hidden = shareEvent(page)
  page.onHide()
  assertNeutral(page.onShareAppMessage(hidden))
  await page.onShow()
  await page.onPrepareInvite()
  assertNeutral(page.onShareAppMessage(hidden))
  assertNeutral(page.onShareAppMessage({ from: 'menu' }))
  const localRotation = shareEvent(page)
  await runtime.confirm(page)
  assertNeutral(page.onShareAppMessage(localRotation))
  await page.onPrepareInvite()
  test.advance(30000)
  assert.equal(page.data.shareRevision, 0)
  assert.ok(page.data.inviteReady, 'A short-lived confirmation can expire independently of the link')
  assert.notEqual(await share(page), fallbackPath)
  page.onUnload()
}

test('T5:B1 邀请方留在原页主动确认加入，新增邀请创建为 0', async t => {
  const fixture = harness()
  await fixture.addSpace('space', 'owner')
  const runtime = fixture.runtime({ withSessionCache: true })
  await runtime.signIn('owner')
  const { page, shown } = await runtime.openFromHome()
  await shown
  await runtime.confirm(page, true, bindButton(page, '生成邀请链接').bindtap)
  await page[bindButton(page, '校验邀请链接').bindtap]()
  const card = tapShareButton(page)
  const check = () => page[bindButton(page, '看看 TA 来了吗').bindtap]()
  await check()
  assert.match(renderedText(renderBind(page.data)), /对方还未加入空间/)
  assert.ok(page.data.inviteReady)
  const version = page.loadVersion
  assert.equal((await fixture.openCard('partner', card.path, '新成员')).role, 'B')
  const { createCalls, sessionRefreshCalls, baselineCalls } = fixture.state
  assert.equal(createCalls, 1)
  await check()
  assert.equal(page.loadVersion, version, '原邀请页一直保持打开')
  assert.equal(fixture.state.createCalls - createCalls, 0)
  assert.equal(fixture.state.sessionRefreshCalls - sessionRefreshCalls, 1)
  assert.equal(fixture.state.baselineCalls - baselineCalls, 0)
  const view = renderBind(page.data)
  assert.match(renderedText(view), /新成员.*对方已加入空间/)
  assert.deepEqual(renderedButtons(view).map(renderedText), ['前往首页'])
  t.diagnostic('主动确认新增会话读取 1 次，邀请创建 0 次')
  page.onUnload()
})

test('T5:B1 旧云邀请已被使用时，原页查询只走既有 bootstrap', {
  skip: !process.env.OURS_PREVIOUS_CLOUD_REF && '需要 OURS_PREVIOUS_CLOUD_REF',
}, async t => {
  const previous = execFileSync('git', ['show',
    `${process.env.OURS_PREVIOUS_CLOUD_REF}:cloudfunctions/ours/index.js`], { cwd: root, encoding: 'utf8' })
  const fixture = harness(previous)
  await fixture.addSpace('space', 'owner')
  const invite = await fixture.createOnServer('owner', 'space')
  const runtime = fixture.runtime({ withSessionCache: true })
  await runtime.signIn('owner')
  const { page, shown } = await runtime.openFromHome()
  await shown
  const version = page.loadVersion
  assert.equal((await fixture.openCard('partner', `/pages/home/home?inviteToken=${invite.token}`, '旧云新成员')).role, 'B')
  const reads = fixture.state.sessionRefreshCalls
  await page[bindButton(page, '看看 TA 来了吗').bindtap]()
  assert.equal(page.loadVersion, version)
  assert.equal(fixture.state.sessionRefreshCalls - reads, 1)
  assert.equal(fixture.state.createCalls, 0)
  assert.match(renderedText(renderBind(page.data)), /旧云新成员.*对方已加入空间/)
  t.diagnostic('旧云：新增会话读取 1 次，邀请创建 0 次')
  page.onUnload()
})

async function verifyInviterReturn(elapsed, reopen = false) {
  const test = harness()
  await test.addSpace('space', 'owner')
  const runtime = test.runtime({ withSessionCache: true })
  await runtime.signIn('owner')
  const { page, shown } = await runtime.openFromHome()
  await shown
  await runtime.confirm(page, true, bindButton(page, '生成邀请链接').bindtap)
  await page[bindButton(page, '校验邀请链接').bindtap]()
  const card = tapShareButton(page)
  const beforeReturn = test.state.sessionRefreshCalls
  if (reopen) page.onUnload()
  else page.onHide()
  assert.equal((await test.openCard('partner', card.path, '新成员')).role, 'B')
  test.advance(elapsed)
  const returned = reopen ? await runtime.open() : { page, shown: page.onShow() }
  await returned.shown
  const view = renderBind?.(returned.page.data)
  assert.deepEqual({
    bootstrapCalls: test.state.sessionRefreshCalls - beforeReturn,
    memberName: returned.page.data.themName,
    inviteAvailable: returned.page.data.inviteAvailable,
    buttons: view && Array.from(renderedButtons(view), renderedText),
  }, { bootstrapCalls: 1, memberName: '新成员', inviteAvailable: false, buttons: view && ['前往首页'] })
  if (view) {
    assert.match(renderedText(view), /新成员/)
    assert.match(renderedText(view), /对方已加入空间/)
  }
  assert.equal(test.state.createCalls, 1)
  assert.equal(test.state.checkedTokens.length, 1)
  assert.equal([...test.storage.values()].some(value => value.token), false)
  returned.page.onHide()
  await returned.page.onShow()
  assert.equal(test.state.sessionRefreshCalls - beforeReturn, 1, 'Confirmed membership needs no extra read on return')
}

async function verifyReturnWithoutUsableInvite() {
  const test = harness()
  await test.addSpace('space', 'owner')
  const runtime = test.runtime({ withSessionCache: true })
  await runtime.signIn('owner')
  const beforeOpen = test.state.sessionRefreshCalls
  const { page, shown } = await runtime.open()
  await shown
  assert.equal(test.state.sessionRefreshCalls, beforeOpen)
  page.onHide()
  test.advance(5000)
  await page.onShow()
  assert.equal(test.state.sessionRefreshCalls, beforeOpen)
  page.onHide()
  test.advance(10000)
  await page.onShow()
  assert.equal(test.state.sessionRefreshCalls, beforeOpen + 1)
  assert.equal(test.state.createCalls, 0)

  await runtime.confirm(page, true, bindButton(page, '生成邀请链接').bindtap)
  page.onHide()
  test.advance(week - 5000)
  await runtime.signIn('owner')
  const beforeExpiry = test.state.sessionRefreshCalls
  test.advance(5000)
  await page.onShow()
  assert.equal(test.state.sessionRefreshCalls, beforeExpiry, 'An expired link needs no forced refresh')
  assert.equal(page.data.inviteReady, false)
  assert.equal(bindButton(page, '生成邀请链接').bindtap, 'onGenerateInvite')
  assert.equal(test.state.createCalls, 1)
}

async function verifyRotationDuringReturn(partnerJoins) {
  const test = harness()
  await test.addSpace('space', 'owner')
  const runtime = test.runtime({ withSessionCache: true })
  await runtime.signIn('owner')
  const { page, shown } = await runtime.open()
  await shown
  await runtime.confirm(page)
  const oldCard = await share(page)
  const beforeReturn = test.state.sessionRefreshCalls
  let resumeBaseline
  test.state.baselineDeliver = result => new Promise(resolve => { resumeBaseline = () => resolve(result) })
  const rotating = runtime.confirm(page, true, bindButton(page, '重新生成链接').bindtap)
  await new Promise(setImmediate)
  page.onHide()
  if (partnerJoins) await test.openCard('partner', oldCard, '新成员')
  test.advance(5000)
  const returning = page.onShow()
  await new Promise(setImmediate)
  assert.equal(test.state.sessionRefreshCalls, beforeReturn, 'The in-flight rotation owns recovery before its receipt')
  assert.equal(test.state.createCalls, 1)
  assert.equal(page.data.inviteLoading, true)
  if (renderBind) assert.equal(renderedButtons(renderBind(page.data)).length, 0)

  if (!partnerJoins) {
    let resumeReceipt
    test.state.deliver = result => new Promise(resolve => { resumeReceipt = () => resolve(result) })
    resumeBaseline()
    await new Promise(setImmediate)
    assert.equal(test.state.createCalls, 2)
    assert.equal(test.inviteCount(), 2)
    page.onHide()
    const secondReturn = page.onShow()
    await new Promise(setImmediate)
    assert.equal(test.state.sessionRefreshCalls, beforeReturn)
    assert.equal(page.data.inviteLoading, true)
    resumeReceipt()
    await secondReturn
  } else {
    resumeBaseline()
  }
  await Promise.all([rotating, returning])
  assert.equal(test.state.createCalls, 2, 'Returning must use the same in-flight request')
  assert.equal(page.data.inviteLoading, false)
  assert.equal(page.data.invitePending, false)
  assert.equal([...test.storage.keys()].some(key => key.endsWith(':pending')), false)
  if (partnerJoins) {
    assert.equal(test.inviteCount(), 1)
    assert.equal(test.state.sessionRefreshCalls, beforeReturn + 1)
    assert.equal(page.data.themName, '新成员')
    assert.match(page.data.inviteNotice, /对方已加入/)
    if (renderBind) assert.deepEqual(bindActions(page), ['前往首页'])
  } else {
    const replacement = await share(page)
    assert.notEqual(replacement, fallbackPath)
    assert.notEqual(replacement, oldCard)
  }
}

async function verifyDelayedReturnAcrossAccounts() {
  const test = harness()
  await test.addSpace('space', 'owner')
  await test.addSpace('other-space', 'other-owner', '另一位发起人')
  const runtime = test.runtime({ withSessionCache: true })
  await runtime.signIn('owner')
  const { page, shown } = await runtime.open()
  await shown
  await runtime.confirm(page)
  const card = await share(page)
  const [inviteKey, invite] = [...test.storage].find(([, value]) => value.token)
  page.onHide()
  await test.openCard('partner', card, '旧空间成员')
  test.advance(5000)
  let resumeRead
  test.state.bootstrapDeliver = result => new Promise(resolve => { resumeRead = () => resolve(result) })
  const returning = page.onShow()
  await new Promise(setImmediate)
  assert.equal(typeof resumeRead, 'function', 'Returning should have started a membership read')
  test.state.bootstrapDeliver = undefined
  await runtime.signIn('other-owner')
  resumeRead()
  await returning
  assert.equal(page.data.inviteLoading, false)
  assert.equal(page.data.inviteAvailable, false)
  assert.equal(page.data.themName, 'TA')
  assert.deepEqual(test.storage.get(inviteKey), invite)
  await page.onShow()
  assert.equal(page.data.youName, '另一位发起人')
  assert.equal(bindButton(page, '生成邀请链接').bindtap, 'onGenerateInvite')
  assertNeutral(page.onShareAppMessage(shareEvent(page)))
  assert.equal(test.state.createCalls, 1)
}

async function verifyRandomValuesCompleteFailure(replacing) {
  const test = harness()
  await test.addSpace('space', 'owner')
  const runtime = test.runtime()
  await runtime.signIn('owner')
  const { page, shown } = await runtime.open()
  await shown
  if (replacing) await runtime.confirm(page)
  const label = replacing ? '重新生成链接' : '生成邀请链接'
  const confirm = () => runtime.confirm(page, true, bindButton(page, label).bindtap)
  const beforeCreate = test.state.createCalls
  const saved = [...test.storage]
  const pointer = await test.pointer('space')
  let failedRequest
  test.state.randomValues = options => {
    failedRequest = options
    options.complete?.({ errMsg: 'getRandomValues:fail fixture' })
  }
  let settled = false
  const failed = confirm().then(() => { settled = true })
  await new Promise(setImmediate)
  assert.deepEqual({ settled, loading: page.data.inviteLoading, calls: test.state.createCalls - beforeCreate }, {
    settled: true, loading: false, calls: 0,
  }, 'A standalone failed completion must unlock generation immediately')
  await failed
  assert.match(page.data.inviteError, /生成邀请失败.*重试/)
  if (renderBind) assert.match(renderedText(renderBind(page.data)), /生成邀请失败.*重试/)
  assert.equal(page.data.invitePending, false)
  assert.deepEqual([...test.storage], saved)
  assert.equal(await test.pointer('space'), pointer)

  let retryRequest
  test.state.randomValues = options => {
    retryRequest = options
    options.complete?.({ errMsg: 'getRandomValues:ok' })
  }
  const retry = confirm()
  await new Promise(setImmediate)
  assert.equal(page.data.inviteLoading, true, 'A successful completion must wait for the success callback')
  assert.equal(test.state.createCalls, beforeCreate)
  failedRequest.success(randomValuesResult(failedRequest.length))
  await new Promise(setImmediate)
  assert.equal(test.state.createCalls, beforeCreate, 'A late callback from the failed attempt must stay settled')

  const random = randomValuesResult(retryRequest.length)
  retryRequest.success(random)
  retryRequest.complete?.({ errMsg: random.errMsg })
  retryRequest.success(random)
  await retry
  assert.equal(page.data.inviteLoading, false)
  assert.equal(page.data.invitePending, false)
  assert.equal(page.data.inviteError, '')
  assert.equal(bindButton(page, '校验邀请链接').bindtap, 'onPrepareInvite')
  assert.equal(test.state.createCalls, beforeCreate + 1)
  assert.equal(test.inviteCount(), beforeCreate + 1)
}

async function verifyJoinedFeedbackAndViewer() {
  const test = harness()
  await test.addSpace('space', 'owner')
  const runtime = test.runtime()
  await runtime.signIn('owner')
  const { page, shown } = await runtime.open()
  await shown
  const invite = await test.createOnServer('owner', 'space')
  await test.callAs('partner', 'bootstrap', { inviteToken: invite.token, nickname: '新成员' })
  test.state.baselineDeliver = result => {
    test.state.online = false
    return result
  }
  await runtime.confirm(page)
  assert.match(page.data.inviteNotice, /对方已加入/)
  assert.match(page.data.inviteError, /刷新成员信息/)
  assert.equal(page.data.inviteAvailable, false)
  await page.refreshInvite()
  assert.match(page.data.inviteNotice, /对方已加入/)
  assert.match(page.data.inviteError, /刷新成员信息/)
  assert.equal(page.data.inviteAvailable, false)
  test.state.online = true
  await page.refreshInvite()
  assert.equal(page.data.inviteError, '')
  assert.equal(test.state.createCalls, 0, '发现已加入和重试成员信息都不应发出生成请求')
  assert.match(page.data.inviteNotice, /对方已加入/)
  assert.equal(page.data.themName, '新成员')
  assert.equal(page.data.inviteAvailable, false)
  assert.equal(await share(page), fallbackPath)
  await assert.rejects(() => test.createOnServer('owner', 'space'), /已经连接/)
  const legacy = await test.callAs('partner', 'redeemAccessCode', {})
  const optedIn = await test.callAs('partner', 'redeemAccessCode', { includeViewer: true })
  assert.equal(legacy.viewer, undefined)
  assert.equal(optedIn.viewer.openid, 'partner')
  assert.equal(optedIn.viewer.role, 'B')
  assert.equal(optedIn.memberA.openid, 'owner')
}

async function verifyExistingSpaceInvite(coldStart) {
  const test = harness()
  await test.addSpace('mine', 'a')
  await test.addSpace('theirs', 'other')
  const same = await test.createOnServer('a', 'mine')
  const other = await test.createOnServer('other', 'theirs')
  const { runtime } = require('./verify-page-entry-recovery.cjs')
  const run = runtime(null, (action, payload) => test.callCloud('a', action, payload))
  const card = { query: { inviteToken: other.token } }
  const app = run.launch(coldStart ? card : {})
  await app.waitBoot()
  if (!coldStart) await app.onShow(card)
  await app.onShow(card)
  assert.equal(run.session().getSession().coupleId, 'mine')
  assert.equal(run.session().getSession().role, 'A')
  assert.deepEqual(run.native.modal.map(({ title, content }) => [title, content]), [
    ['无法加入空间', '你已加入一个双人空间，无法加入邀请中的其他空间。'],
  ])
  assert.deepEqual(run.native.relaunch, [])
  assert.deepEqual(run.requests.map(({ payload }) => payload.inviteToken), coldStart ? [other.token] : ['', other.token])
  await app.onShow({ query: { inviteToken: same.token } })
  assert.equal(run.native.modal.length, 1, '同一空间的卡片应该安静打开')
  assert.equal((await test.callAs('other', 'bootstrap', {})).couple.memberB, null)
  assert.equal((await test.callAs('a', 'bootstrap', {})).couple.memberB, null)
}

async function verifyAppInviteRetry() {
  const appSource = ts.transpileModule(fs.readFileSync(path.join(root, 'miniprogram/app.ts'), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText
  let app
  const cachedReady = { status: 'ready', openid: 'partner', role: 'B', coupleId: 'space', couple: { id: 'space' } }
  let session = cachedReady
  let verifiedSession = null
  let cleanupCalls = 0
  const boots = [], modals = []
  const modules = {
    './config/env': { CLOUD_ENV_ID: 'local' },
    './services/session': {
      getSession: () => session,
      getVerifiedReadySession: () => session === verifiedSession && session?.status === 'ready' ? session : null,
      captureSessionAccount: () => () => true,
      StaleSessionError: class extends Error {},
      bootstrapSession: ({ inviteToken }) => new Promise((resolve, reject) => boots.push({
        inviteToken, reject, resolve(status, openid) {
          session = { status, openid }
          verifiedSession = session
          resolve(session)
        },
      })),
    },
    './services/theme': { applyThemeChrome() {} },
    './services/upload-cleanup': { async retryUploadCleanup() { cleanupCalls += 1 } },
  }
  vm.runInNewContext(appSource, {
    App: definition => { app = definition }, exports: {}, require: id => modules[id], Error,
    getCurrentPages: () => [{ route: 'pages/setup/setup' }],
    wx: { cloud: { init() {} }, showModal: modal => modals.push(modal) },
  })
  const card = { query: { inviteToken: 'same-card' } }
  app.onLaunch(card)
  const first = app.onShow(card)
  assert.equal(cleanupCalls, 0, 'a ready session loaded from storage cannot trigger cleanup')
  assert.equal(boots.length, 1, 'launch and show share the in-flight invitation')
  boots[0].reject(new Error('暂时断网'))
  await first
  assert.equal(modals.at(-1).title, '暂时连不上')

  const retry = app.onShow(card)
  assert.equal(boots[1].inviteToken, card.query.inviteToken)
  assert.equal(app.onShow(card), retry)
  assert.equal(boots.length, 2, 'same card retries once after the temporary failure')
  boots[1].resolve('needsInviteCode')
  await retry
  await app.onShow(card)
  assert.equal(boots.length, 2, 'consumed token is deduplicated even without a ready session')

  for (const message of ['邀请链接已失效', '邀请链接已过期', '该空间已满']) {
    const invalidCard = { query: { inviteToken: message } }
    const before = boots.length
    const beforeModals = modals.length
    session = null
    const invalid = app.onShow(invalidCard)
    boots[before].reject(new Error(message))
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(boots.length, before + 2, 'definitive rejection automatically checks the account')
    assert.equal(boots[before + 1].inviteToken, undefined)
    assert.equal(app.getSetupConnection(), 'connecting')
    assert.equal(app.onShow(invalidCard), invalid)
    boots[before + 1].resolve('needsInviteCode', 'fresh-account')
    await invalid
    assert.equal(app.getSetupConnection(), 'needsInviteCode')
    assert.equal(modals.at(-1).title, '无法加入空间')
    assert.equal(modals.at(-1).content, message)
    await app.onShow(invalidCard)
    assert.equal(boots.length, before + 2, 'definitive rejection consumes the token under the confirmed account')
    assert.equal(modals.length, beforeModals + 1)
  }

  // Setup confirms a ready session independently of app boot.
  const previousCleanupCalls = cleanupCalls
  session = verifiedSession = { ...cachedReady }
  app.onShow({})
  assert.equal(cleanupCalls, previousCleanupCalls + 1, 'a verified ready session can trigger cleanup on show')
}

test('App invite retry', verifyAppInviteRetry)
test('Reopen and join', verifyReopenAndJoin)
test('Rotation and expiry', verifyRotationAndExpiry)
test('Concurrent pages and recovery after a lost receipt', verifyConcurrencyAndRecovery)
test('Concurrent server retry and late delivery', verifyConcurrentServerRetryAndLateDelivery)
test('Delayed first write', verifyDelayedFirstWrite)
for (const mode of ['expired', 'superseded', 'joined', 'rejected']) {
  test(`Pending invite gets terminal result: ${mode}`, () => verifyPendingTerminalOutcome(mode))
}
test('Validation recovery', verifyValidationRecovery)
for (const mode of ['timer', 'queuedRetry', 'pending']) {
  test(`Invite expires during validation: ${mode}`, () => verifyExpiryDuringValidation(mode))
}
test('Validation retry after replacement', verifyRetryAfterReplacement)
for (const status of ['valid', 'invalid']) {
  test(`Share deadline and return with late ${status} validation`, () => verifyShareDeadlineAndReturn(status))
  test(`Replacement during validation with late ${status} result`, () => verifyReplacementDuringValidation(status))
}
test('round171 reuse the same invitation after cancelling share in place', t => verifyShareCancellation(false, t))
test('round171 reuse the same invitation after cancelling share and returning', t => verifyShareCancellation(true, t))
for (const mode of ['rotation', 'expired', 'invalid']) {
  test(`round172 invite reuse hint follows the original link: ${mode}`, () => verifyReshareAfterLinkChanges(mode))
}
test('round173 returns to the invite page 5s after remote replacement', t => verifyRemoteReplacementAfterShare(true, t))
test('round173 remote replacement while the invite page stays visible', t => verifyRemoteReplacementAfterShare(false, t))
for (const mode of ['paused', 'expired']) {
  test(`round185 recovers the same lost invite receipt after authorization is ${mode}`, t => verifyReceiptAfterAuthorizationRecovery(mode, t))
}
test('round185 resumes the same invite from disk after the suspended session sent the owner to setup',
  t => verifyReceiptAfterAuthorizationRecovery('paused', t, true))
test('round185 retries the same invitation after share cancellation without stale failure feedback', verifyReshareRetryFeedback)
test('第424轮：邀请确认窗口取消和成功完成回调不误报，真实失败可重试', async () => {
  const fixture = harness()
  await fixture.addSpace('space', 'owner')
  const runtime = fixture.runtime()
  await runtime.signIn('owner')
  const { page, shown } = await runtime.open()
  await shown
  const label = '生成邀请链接'
  const tap = () => page[bindButton(page, label).bindtap]()
  const visibleError = () => renderedNodes(renderBind(page.data)).map(renderedText)
    .some(value => value.trim() === '无法打开确认窗口，请重试')
  fixture.state.onModal = options => options.complete({ errMsg: 'showModal:ok', confirm: false, cancel: true })
  tap()
  console.log(`正常取消的错误提示=${Number(visibleError())}`)
  assert.equal(visibleError(), false)
  assert.equal(fixture.state.createCalls, 0)
  fixture.state.onModal = options => options.complete({ errMsg: 'showModal:fail system error' })
  tap()
  assert.equal(visibleError(), true)
  assert.equal(fixture.state.createCalls, 0)
  fixture.state.onModal = undefined
  await runtime.confirm(page, false, bindButton(page, label).bindtap)
  assert.equal(visibleError(), false)
  assert.equal(fixture.state.createCalls, 0)
  await runtime.confirm(page, true, bindButton(page, label).bindtap)
  assert.equal(fixture.state.createCalls, 1)
  assert.equal(page.data.inviteReady, true)
})

test('round195 retries member details in place after validation confirms the join', verifyJoinedRefreshRetry)
test('round195 continues from an already joined space and retries a failed navigation', verifyJoinedContinue)
test('round195 ignores joined controls and a late read from the previous space', verifyJoinedActionsAfterScopeChange)
test('Native share guard', verifyNativeShareGuard)
test('round204 explains share confirmation expiry and rechecks the same invite', verifyShareConfirmationExpiry)
test('Joined feedback and viewer identity', verifyJoinedFeedbackAndViewer)
test('Existing space invite on cold start', () => verifyExistingSpaceInvite(true))
test('Existing space invite on warm start', () => verifyExistingSpaceInvite(false))
test('Rotation after validation failure', verifyRotationAfterValidationFailure)
for (const seconds of [300, 301]) {
  test(`Invite clock boundary at ${seconds}s`, () => verifyInviteClockBoundary(seconds))
}
test('Empty nicknames retain joined feedback', verifyEmptyNicknames)

test('round166 owner returns 5s after the partner joins', () => verifyInviterReturn(5000))
test('round166 owner returns at the 15s session expiry after the partner joins', () => verifyInviterReturn(15000))
test('round166 owner reopens the page 5s after the partner joins', () => verifyInviterReturn(5000, true))
test('round166 empty and expired invites keep the normal session TTL', verifyReturnWithoutUsableInvite)
test('round166 return during an in-flight rotation', () => verifyRotationDuringReturn(false))
test('round166 partner joins while a rotation is in flight', () => verifyRotationDuringReturn(true))
test('round166 delayed membership read stays scoped to the original account', verifyDelayedReturnAcrossAccounts)
test('round166 random values failure in complete unlocks initial generation', () => verifyRandomValuesCompleteFailure(false))
test('round166 random values failure in complete preserves the previous link', () => verifyRandomValuesCompleteFailure(true))
