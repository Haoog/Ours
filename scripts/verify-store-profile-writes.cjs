const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const ts = require('typescript')
const { loadCuratedSheet } = require('./curated-sheet-fixture.cjs')

function load(file, mocks, wx, expose = '', timers = { setTimeout, clearTimeout }) {
  const filename = path.join(__dirname, '..', file)
  const source = fs.readFileSync(filename, 'utf8')
  const code = file.endsWith('.ts') ? ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText : source
  const exports = {}
  vm.runInThisContext(`(function (exports, require, wx, setTimeout, clearTimeout, Page, Date) {\n${code}\n${expose}\n})`, { filename })(
    exports, id => {
      if (id === '../../utils/curated-sheet') return loadCuratedSheet(wx)
      assert(Object.hasOwn(mocks, id), `Unmocked dependency: ${id}`)
      return mocks[id]
    }, wx, timers.setTimeout, timers.clearTimeout, wx?.Page, timers.Date ?? Date,
  )
  return exports
}

const original = {
  id: 'space', startDate: '2024-01-01', streakDays: 1,
  memberA: { openid: 'a', nickname: 'old', avatarUrl: 'old-avatar' },
  memberB: { openid: 'b', nickname: 'partner', avatarUrl: 'old-b-avatar' },
}
const newDate = '2024-02-01'

function client() {
  const pending = []
  const writes = []
  const api = { callOurs: (action, payload) => new Promise(resolve => pending.push({ action, payload, resolve })) }
  const wx = { getStorageSync() {}, setStorageSync: (_, value) => writes.push(structuredClone(value)), removeStorageSync() {} }
  const session = load('miniprogram/services/session.ts', { './cloud-api': api }, wx)
  const store = load('miniprogram/services/store.ts', {
    './media-upload': load('miniprogram/services/media-upload.ts', {}, wx),
    './cloud-api': api, './session': session, './upload-cleanup': {},
    '../utils/cloud-url-cache': {}, '../utils/async-pool': {}, './date': {},
    '../utils/truncate-text': load('miniprogram/utils/truncate-text.ts', {}),
  }, wx)
  async function bootstrap(couple = original, role = 'A') {
    const request = session.bootstrapSession()
    const next = pending.pop()
    assert.equal(next.action, 'bootstrap')
    next.resolve(couple
      ? { status: 'ready', openid: couple[`member${role}`].openid, role, couple: structuredClone(couple) }
      : { status: 'needsInviteCode', openid: 'other' })
    return request
  }
  return { store, session, bootstrap, pending, writes }
}

async function verifyNormalProfile() {
  const { store, bootstrap, pending, writes } = client()
  await bootstrap(original, 'B')
  const result = store.updateProfile({ nickname: 'new B', avatarUrl: '' })
  const request = pending.pop()
  assert.equal(request.action, 'updateProfile')
  const { writeId, ...payload } = request.payload
  assert.match(writeId, /^[a-z0-9]+:\d+$/)
  assert.deepEqual(payload, {
    coupleId: 'space', nickname: 'new B', avatarUrl: '', writeBase: { memberB_nickname: '', memberB_avatarUrl: '' },
  })
  const memberB = { ...original.memberB, nickname: 'new B', avatarUrl: '' }
  request.resolve({ ...original, memberB })
  assert.deepEqual(await result, { ...original, memberB })
  assert.deepEqual(store.getCouple(), { ...original, memberB })
  assert.deepEqual(writes.at(-1).couple, store.getCouple())
}

async function verifyResponseOrder(order) {
  const { store, bootstrap, pending, writes } = client()
  const before = await bootstrap()
  const results = [store.updateStartDate(newDate), store.updateProfile({ nickname: 'new A' })]
  assert.deepEqual(pending.map(({ action, payload: { writeId, ...payload } }) => [action, payload]), [
    ['updateStartDate', { coupleId: 'space', startDate: newDate, writeBase: { startDate: '' } }],
    ['updateProfile', { coupleId: 'space', nickname: 'new A', writeBase: { memberA_nickname: '' } }],
  ])
  const latest = { ...original, streakDays: 4, memberA: { ...original.memberA, avatarUrl: 'new-avatar' } }
  assert.notEqual(await bootstrap(latest), before, '同一身份刷新会替换会话对象')
  const snapshots = [{ ...original, startDate: newDate }, { ...original, memberA: { ...original.memberA, nickname: 'new A' } }]
  for (const i of order) {
    pending[i].resolve(snapshots[i])
    assert.deepEqual(await results[i], snapshots[i])
  }
  assert.deepEqual(store.getCouple(), { ...latest, startDate: newDate, memberA: { ...latest.memberA, nickname: 'new A' } })
  assert.deepEqual(writes.at(-1).couple, store.getCouple())
}

async function verifyRefreshStartedBeforeWrite() {
  const { store, session, bootstrap, pending, writes } = client()
  await bootstrap()
  const staleRefresh = session.syncSession(true)
  const staleRequest = pending.shift()
  const saved = store.updateStartDate(newDate)
  const current = { ...original, startDate: newDate }
  pending.shift().resolve(current)
  await saved

  const freshRefresh = session.syncSession(true)
  const freshRequest = pending.shift()
  assert.notEqual(freshRefresh, staleRefresh, 'A manual refresh after saving must read again')
  staleRequest.resolve({ status: 'ready', openid: 'a', role: 'A', couple: original })
  assert.equal((await staleRefresh).couple.startDate, newDate)
  assert.equal(store.getCouple().startDate, newDate)
  assert.equal(writes.at(-1).couple.startDate, newDate)

  freshRequest.resolve({ status: 'ready', openid: 'a', role: 'A', couple: current })
  assert.equal((await freshRefresh).couple.startDate, newDate)
}

async function verifySessionSwitch(next) {
  const { store, session, bootstrap, pending, writes } = client()
  await bootstrap()
  const results = [store.updateStartDate(newDate), store.updateProfile({ nickname: 'late' })]
  await next({ bootstrap, session, pending })
  const current = structuredClone(session.getSession())
  const writeCount = writes.length
  pending[1].resolve({ ...original, memberA: { ...original.memberA, nickname: 'late' } })
  pending[0].resolve({ ...original, startDate: newDate })
  await Promise.all(results)
  assert.deepEqual(session.getSession(), current, '旧请求不得修改当前会话')
  assert.equal(writes.length, writeCount, '旧请求不得持久化')
}

function cloudProfile() {
  const { id, ...fields } = structuredClone(original)
  const doc = { _id: id, ...fields, mediaCleanup: {} }
  let transaction = Promise.resolve()
  let openid = 'a'
  let loseCommitResult = false
  const db = {
    command: { or: clauses => clauses, set: value => value },
    collection(name) {
      assert.equal(name, 'couples')
      return {
        where: clauses => ({ limit: () => ({ async get() {
          const matches = clauses.some(clause => {
            const [field, value] = Object.entries(clause)[0]
            return doc[field.split('.')[0]]?.openid === value
          })
          return { data: matches ? [structuredClone(doc)] : [] }
        } }) }),
        doc(id) {
          assert.equal(id, doc._id)
          return {
            get: async () => ({ data: structuredClone(doc) }),
            async update({ data }) {
              for (const [key, value] of Object.entries(data)) {
                const [member, field] = key.split('.')
                if (field) doc[member][field] = value
                else doc[key] = value
              }
            },
          }
        },
      }
    },
    runTransaction(run) {
      const pending = transaction.then(async () => {
        const previous = doc.profileWriteVersions
        const result = await run(db)
        if (loseCommitResult && doc.profileWriteVersions !== previous) {
          loseCommitResult = false
          throw new Error('synthetic transaction acknowledgement lost')
        }
        return result
      })
      transaction = pending.catch(() => {})
      return pending
    },
  }
  const cloud = load('cloudfunctions/ours/index.js', {
    'wx-server-sdk': { init() {}, database: () => db, getWXContext: () => ({ OPENID: openid }) },
    crypto: require('node:crypto'), https: {}, util: require('node:util'),
    'node:perf_hooks': require('node:perf_hooks'), 'node:url': require('node:url'),
  }, undefined, 'Object.assign(exports, { updateProfile, updateStartDate })')
  return {
    ...cloud, doc, id,
    useAccount: value => { openid = value },
    loseNextProfileCommitResult: () => { loseCommitResult = true },
  }
}

async function verifyCloudProfile() {
  const { updateProfile, doc, id } = cloudProfile()
  const avatarUrl = `cloud://synthetic/avatars/${id}/new.jpg`
  // 旧客户端可继续局部写入，头像和昵称分别保留。
  await Promise.all([
    updateProfile('a', { coupleId: id, avatarUrl }),
    updateProfile('a', { coupleId: id, nickname: 'new A' }),
  ])
  assert.deepEqual(doc.memberA, { openid: 'a', nickname: 'new A', avatarUrl })
  const result = await updateProfile('b', { coupleId: id, nickname: 'new B', avatarUrl: '' })
  assert.equal(result.id, id)
  assert.deepEqual(result.memberA, doc.memberA)
  assert.deepEqual(result.memberB, { openid: 'b', nickname: 'new B', avatarUrl: '' })
}

async function verifyLateNetworkCall(action, field, oldFields, newFields) {
  const server = cloudProfile()
  const requests = []
  const timers = new Map()
  const runTimer = ms => {
    const timer = [...timers].find(([, value]) => value.ms === ms)
    assert.ok(timer, `missing ${ms}ms timer`)
    timers.delete(timer[0])
    timer[1].fn()
  }
  const api = load('miniprogram/services/cloud-api.ts', {}, { cloud: {
    callFunction: ({ data: { action, payload } }) => new Promise(resolve => requests.push({ action, payload, resolve })),
  } }, '', {
    setTimeout(fn, ms) {
      const key = Symbol()
      timers.set(key, { fn, ms })
      return key
    },
    clearTimeout: key => timers.delete(key),
  })
  const settle = async request => {
    try {
      const data = await server[request.action]('a', request.payload)
      request.resolve({ result: { ok: true, data } })
      return { data }
    } catch (error) {
      request.resolve({ result: { ok: false, error: error.message } })
      return { error }
    }
  }
  const first = { coupleId: server.id, writeId: 'clientold:1', writeBase: { [field]: '' }, ...oldFields }
  const originalCall = api.callOurs(action, first)
  runTimer(20000)
  await new Promise(resolve => setImmediate(resolve))
  runTimer(400)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(requests.length, 2)
  assert.deepEqual(requests[0].payload, requests[1].payload, '网络重试必须复用写入编号和基线')
  const retry = await settle(requests[1])
  assert.equal(retry.data.profileWriteVersions[field], first.writeId)
  await originalCall

  // Simulate a newer successful save before the old original call reaches the transaction.
  const next = api.callOurs(action, { ...first, writeId: 'clientold:2', ...newFields })
  assert.equal((await settle(requests[2])).data.profileWriteVersions[field], 'clientold:2')
  await next
  const expected = structuredClone(server.doc)
  assert.match((await settle(requests[0])).error.message, /资料已更新/)
  assert.deepEqual(server.doc, expected, '迟到的旧调用不能改变已提交的新值')

  // Replay the latest write without mutating fields or their versions.
  const replay = await server[action]('a', requests[2].payload)
  assert.equal(replay.profileWriteVersions[field], 'clientold:2')
  assert.deepEqual(server.doc, expected)

  // A tokenless legacy call still works and advances the revision. A retry from
  // an upgraded client also cannot undo it, even if its first copy never ran.
  await server[action]('a', { coupleId: server.id, ...oldFields })
  assert.notEqual(server.doc.profileWriteVersions[field], 'clientold:2')
  const legacy = structuredClone(server.doc)
  await assert.rejects(server[action]('a', {
    ...first, writeId: 'clientold:3', writeBase: { [field]: 'clientold:2' }, ...newFields,
  }), /资料已更新/)
  assert.deepEqual(server.doc, legacy)

  const currentVersion = server.doc.profileWriteVersions[field]
  await server[action]('a', {
    ...first, writeId: 'newclient:1', writeBase: { [field]: currentVersion }, ...newFields,
  })
  assert.equal(server.doc.profileWriteVersions[field], 'newclient:1')
}

async function verifySameFieldResponses() {
  const { store, bootstrap, pending, writes } = client()
  await bootstrap()
  const first = store.updateProfile({ nickname: 'first' })
  const second = store.updateProfile({ nickname: 'second' })
  const field = 'memberA_nickname'
  function respond(index, nickname) {
    const request = pending[index]
    request.resolve({
      ...original, memberA: { ...original.memberA, nickname }, profileWriteVersions: { [field]: request.payload.writeId },
    })
  }
  respond(1, 'second')
  await second
  const count = writes.length
  respond(0, 'first')
  await first
  assert.equal(store.getCouple().memberA.nickname, 'second')
  assert.equal(writes.length, count)
  const avatar = store.updateProfile({ avatarUrl: 'new-avatar' })
  assert.equal(pending[2].payload.nickname, undefined)
  assert.deepEqual(pending[2].payload.writeBase, { memberA_avatarUrl: '' })
  pending[2].resolve({ ...original, memberA: { ...original.memberA, avatarUrl: 'new-avatar' },
    profileWriteVersions: { memberA_avatarUrl: pending[2].payload.writeId } })
  await avatar
  assert.equal(store.getCouple().memberA.nickname, 'second')
  assert.equal(store.getCouple().memberA.avatarUrl, 'new-avatar')
}

async function profilePage() {
  const server = cloudProfile()
  const calls = []
  const toasts = []
  const modals = []
  const transport = { send: event => server.main(event) }
  const avatarID = 'cloud://synthetic/avatars/space/new.jpg'
  const releases = []
  let uploads = 0
  const wx = {
    getStorageSync() {}, setStorageSync() {}, removeStorageSync() {},
    cloud: {
      async callFunction({ data }) {
        calls.push(data)
        return { result: await transport.send(data) }
      },
      uploadFile({ success }) {
        uploads++
        success({ fileID: avatarID })
      },
    },
    getFileSystemManager: () => ({ accessSync() {} }),
    showLoading() {}, hideLoading() {},
    showToast: toast => toasts.push(toast),
    showModal: modal => modals.push(modal),
  }
  let now = Date.now()
  class Clock extends Date {
    constructor(...args) { super(...(args.length ? args : [now])) }
    static now() { return now }
  }
  const clock = { setTimeout: (run, ms) => setTimeout(run, ms === 400 ? 0 : ms), clearTimeout, Date: Clock }
  const api = load('miniprogram/services/cloud-api.ts', {}, wx, '', clock)
  const session = load('miniprogram/services/session.ts', { './cloud-api': api }, wx, '', clock)
  const date = load('miniprogram/services/date.ts', {})
  const store = load('miniprogram/services/store.ts', {
    './media-upload': load('miniprogram/services/media-upload.ts', {}, wx),
    './cloud-api': api, './session': session, './upload-cleanup': {
      holdUpload() {}, releaseUploads: (_, [fileID], published) => releases.push(published.has(fileID)), retryUploadCleanup() {},
    },
    '../utils/cloud-url-cache': {}, '../utils/async-pool': {}, './date': date,
    '../utils/truncate-text': load('miniprogram/utils/truncate-text.ts', {}),
  }, wx)
  const haptics = load('miniprogram/utils/haptics.ts', {}, wx)
  const urlCache = { peekCachedUrl: () => '' }
  let page
  load('miniprogram/pages/profile/profile.ts', {
    '../../utils/couple-cover': load('miniprogram/utils/couple-cover.ts', { './cloud-url-cache': urlCache }, wx, '', clock),
    '../../utils/picked-ticket': load('miniprogram/utils/picked-ticket.ts', {}, wx, '', clock),
    '../../utils/haptics': haptics,
    '../../app': { getAppInstance: () => ({ waitBoot: async () => {} }) },
    '../../services/session': session,
    '../../services/cloud-api': api,
    '../../services/store': { ...store, daysBetween: start => date.daysBetween(start, '2024-02-10') },
    '../../services/moments-list-state': {},
    '../../services/date': { ...date, todayKey: () => '2024-02-10' },
    '../../services/theme': {
      THEME_OPTIONS: [{ id: 'lavender', label: 'Lavender' }], getThemeId: () => 'lavender', getThemeStyle: () => '', applyThemeChrome() {},
    },
    '../../utils/avatar': {}, '../../utils/cloud-url-cache': urlCache,
    '../../utils/media-url': { toDisplayUrl: async url => url },
  }, { ...wx, Page: value => { page = value } }, '', { ...clock, setTimeout() {}, clearTimeout() {} })
  page.setData = patch => Object.assign(page.data, patch)
  await page.onShow()
  calls.length = 0
  let setup
  load('miniprogram/pages/setup/setup.ts', {
    '../../utils/haptics': haptics,
    '../../app': {}, '../../services/session': session, '../../services/store': store,
    '../../services/date': date, '../../services/theme': { getThemeStyle: () => '' },
  }, { ...wx, Page: value => { setup = value } }, '', { setTimeout() {}, clearTimeout() {} })
  setup.setData = patch => Object.assign(setup.data, patch)
  setup.isActivationAccount = session.captureSessionAccount()
  return { page, setup, store, session, server, calls, toasts, modals, transport, avatarID, releases,
    advanceClock: ms => { now += ms }, get uploads() { return uploads },
  }
}

function pickDate(run, value) {
  run.page.onPickStartDate({ detail: { value } })
  return run.modals.at(-1).success({ confirm: true })
}

async function verifyLostDateReplies() {
  const observations = []
  for (const committed of [true, false]) {
    const run = await profilePage()
    run.transport.send = async event => {
      if (event.action !== 'updateStartDate') return run.server.main(event)
      if (committed) assert.equal((await run.server.main(event)).ok, true)
      throw new Error('synthetic lost reply')
    }
    await pickDate(run, newDate)
    observations.push({ committed, cloudDate: run.server.doc.startDate, date: run.page.data.startDate,
      days: run.page.data.days, writes: run.calls.filter(call => call.action === 'updateStartDate').length,
      reads: run.calls.filter(call => call.action === 'bootstrap').length, toast: run.toasts.at(-1)?.title })
  }
  console.log('开始日期回执丢失观测', JSON.stringify(observations))
  assert.deepEqual(observations, [
    { committed: true, cloudDate: newDate, date: newDate, days: 10, writes: 2, reads: 1, toast: '已更新' },
    { committed: false, cloudDate: original.startDate, date: original.startDate, days: 41,
      writes: 2, reads: 1, toast: '保存结果未能确认' },
  ])
}

async function verifyDateWriteOutcomes() {
  const run = await profilePage()
  await pickDate(run, '2024-02-30')
  assert.deepEqual(run.calls.map(call => call.action), ['updateStartDate'])
  assert.match(run.toasts.at(-1).title, /日期/)
  assert.equal(run.page.data.profileError, '')

  // The visible value reaches the attempted value from a different write, while the confirmation read fails.
  run.calls.length = 0
  run.transport.send = async event => {
    if (event.action === 'bootstrap') return { ok: false, error: 'synthetic read rejected' }
    if (run.calls.length === 1) {
      await run.server.updateStartDate('a', { coupleId: 'space', startDate: newDate })
      throw new Error('synthetic lost reply')
    }
    const reply = await run.server.main(event)
    assert.match(reply.error, /资料已更新/)
    return reply
  }
  // Keep the existing session cache at the requested value, without this write's receipt.
  run.store.getCouple().startDate = newDate
  await pickDate(run, newDate)
  assert.equal(run.server.doc.startDate, newDate)
  assert.equal(run.toasts.at(-1).title, '保存结果未能确认')
  assert.equal(run.page.data.startDate, original.startDate)
  assert.equal(run.page.data.profileError, '保存结果未能确认，点击刷新资料')
  assert.equal(run.page.data.dateLocked, false)
  run.transport.send = event => run.server.main(event)
  await run.page.onRetryProfile()
  assert.equal(run.page.data.startDate, newDate)
  assert.equal(run.toasts.at(-1).title, '保存结果未能确认', '刷新不得把别的写入报成本次成功')
  await pickDate(run, '2024-02-03')
  assert.equal(run.page.data.startDate, '2024-02-03')
  assert.equal(run.toasts.at(-1).title, '已更新')
  const ambiguousCommit = await profilePage()
  ambiguousCommit.server.loseNextProfileCommitResult()
  await pickDate(ambiguousCommit, newDate)
  assert.deepEqual(ambiguousCommit.calls.map(call => call.action), ['updateStartDate', 'bootstrap'])
  assert.equal(ambiguousCommit.page.data.startDate, newDate)
  assert.equal(ambiguousCommit.toasts.at(-1).title, '已更新')

  const matchingValue = await profilePage()
  matchingValue.transport.send = async event => {
    if (event.action === 'updateStartDate') {
      await matchingValue.server.updateStartDate('a', { coupleId: 'space', startDate: newDate })
      throw new Error('synthetic lost reply')
    }
    return matchingValue.server.main(event)
  }
  await pickDate(matchingValue, newDate)
  assert.equal(matchingValue.server.doc.startDate, newDate)
  assert.equal(matchingValue.page.data.startDate, original.startDate)
  assert.equal(matchingValue.toasts.at(-1).title, '保存结果未能确认')
  console.log('开始日期明确拒绝不回查；云事务回执丢失、同值异编号、缓存、回查失败和重新编辑通过')
}

function pauseConfirmation(run, action, committed = true) {
  let enter, release
  const entered = new Promise(resolve => { enter = resolve })
  const wait = new Promise(resolve => { release = resolve })
  let paused = false
  run.transport.send = async event => {
    if (event.action === action && !paused) {
      if (committed) assert.equal((await run.server.main(event)).ok, true)
      throw new Error('synthetic lost reply')
    }
    const reply = await run.server.main(event)
    if (event.action === 'bootstrap' && !paused) {
      paused = true
      enter()
      await wait
    }
    return reply
  }
  return { entered, release }
}

async function verifyConfirmationAcrossSessions() {
  for (const mode of ['hidden', 'hidden-unconfirmed', 'switch', 'switch-back']) {
    const run = await profilePage()
    const pending = pauseConfirmation(run, 'updateStartDate', mode !== 'hidden-unconfirmed')
    const saving = pickDate(run, newDate)
    await pending.entered
    run.page.onHide()
    if (mode.startsWith('switch')) {
      run.server.useAccount('b')
      await run.page.onShow()
      assert.equal(run.page.data.role, 'B')
      if (mode === 'switch-back') {
        run.page.onHide()
        run.server.useAccount('a')
        run.advanceClock(15_001)
        await run.page.onShow()
        assert.equal(run.page.data.role, 'A')
      }
      run.server.doc.startDate = '2024-02-04'
      await run.page.onRetryProfile()
    }
    pending.release()
    await saving
    if (mode.startsWith('hidden')) {
      assert.equal(run.page.data.startDate, original.startDate, '隐藏时不得更新视图')
      await run.page.onShow()
      assert.equal(run.page.data.startDate, mode === 'hidden' ? newDate : original.startDate)
      assert.equal(run.page.data.profileError, mode === 'hidden' ? '' : '保存结果未能确认，点击刷新资料')
    } else {
      assert.equal(run.page.data.startDate, '2024-02-04')
      assert.equal(run.page.data.profileError, '')
    }
    assert.equal(run.page.data.dateLocked, false)
    assert.deepEqual(run.toasts, [])
  }
  console.log('日期回查跨隐藏、同空间换账号及切回通过（旧回调 0 次提示）')
}

function editNickname(run, content) {
  run.page.onEditNickname()
  return run.modals.at(-1).success({ confirm: true, content })
}

async function verifyNicknameReconciliation() {
  const run = await profilePage()
  const pending = pauseConfirmation(run, 'updateProfile')
  const older = editNickname(run, '先前昵称')
  await pending.entered
  let releaseNew
  const newWrite = new Promise(resolve => { releaseNew = resolve })
  run.transport.send = async event => {
    if (event.action === 'updateProfile') await newWrite
    return run.server.main(event)
  }
  const newer = editNickname(run, '新昵称')
  pending.release()
  await older
  assert.equal(run.page.data.youName, original.memberA.nickname)
  assert.equal(run.store.getIdentity().nickname, original.memberA.nickname)
  run.page.onEditNickname()
  assert.equal(run.modals.at(-1).content, '新昵称')
  assert.deepEqual(run.toasts, [])
  releaseNew()
  await newer
  assert.equal(run.page.data.youName, '新昵称')
  assert.equal(run.server.doc.memberA.nickname, '新昵称')
  assert.deepEqual(run.toasts.map(toast => toast.title), ['已更新'])

  const confirmed = await profilePage()
  const delayed = pauseConfirmation(confirmed, 'updateProfile')
  const saving = editNickname(confirmed, '已核对昵称')
  await delayed.entered
  delayed.release()
  await saving
  assert.equal(confirmed.page.data.youName, '已核对昵称')
  assert.equal(confirmed.toasts.at(-1).title, '已更新')
  console.log('昵称回执丢失确认通过；迟到回查未覆盖正在保存的新昵称或草稿')
}

async function verifyAvatarReconciliation() {
  for (const entry of ['profile', 'setup']) {
    for (const committed of [true, false]) {
      const run = await profilePage()
      const pending = pauseConfirmation(run, 'updateProfile', committed)
      let saving
      if (entry === 'profile') {
        run.page.avatarDraft = { path: '/fixture.jpg', fileID: '', isSessionCurrent: run.page.captureSession() }
        saving = run.page.onRetryAvatar()
      } else {
        saving = run.setup.finishAvatar('/fixture.jpg', false)
      }
      await pending.entered
      pending.release()
      await saving
      const page = entry === 'profile' ? run.page : run.setup
      assert.equal(page.data.avatarRetry, !committed)
      assert.equal(run.uploads, 1)
      if (!committed) {
        if (entry === 'profile') assert.equal(page.data.avatarUnconfirmed, true)
        else assert.match(page.data.statusMessage, /头像保存结果未能确认/)
        assert.deepEqual(run.releases, [])
        assert.deepEqual(run.toasts, [])
        await page.onRetryAvatar()
      }
      assert.equal(run.uploads, 1, '头像重试须复用已上传文件')
      assert.equal(run.store.getIdentity().avatarUrl, run.avatarID)
      assert.deepEqual(run.releases, [true], '已核对的头像无需清理')
    }
  }
  console.log('资料页和激活页头像各两种结果通过；未确认保留上传文件，重试不重复上传')
}

async function verifyProfileWritesOnReturn() {
  const observations = []
  for (const [field, offline] of [['nickname', false], ['avatarUrl', false], ['nickname', true]]) {
    const run = await profilePage()
    const { page, server } = run
    const newName = '合成昵称甲'
    const partner = { nickname: '合成昵称乙', avatarUrl: 'cloud://synthetic/avatars/space/partner.jpg' }
    const write = Promise.withResolvers()
    const oldRead = Promise.withResolvers()
    const freshRead = Promise.withResolvers()
    const returnEntered = Promise.withResolvers()
    const readRetried = Promise.withResolvers()
    let reads = 0
    let recentReads = 0
    let online = !offline
    run.transport.send = async event => {
      if (event.action === 'updateProfile') {
        await write.promise
        return server.main(event)
      }
      if (event.action === 'listMoments' && event.payload.recentPreview) {
        recentReads++
        return server.main(event)
      }
      const read = ++reads
      if (read === 1) {
        const reply = await server.main(event)
        returnEntered.resolve()
        await oldRead.promise
        return reply
      }
      await freshRead.promise
      if (!online) {
        if (read === 3) readRetried.resolve()
        throw new Error('synthetic network timeout')
      }
      return server.main(event)
    }
    const localAvatar = '/round-187-avatar.jpg'
    if (field === 'avatarUrl') {
      page.avatarDraft = { path: localAvatar, fileID: '', isSessionCurrent: page.captureSession(), saving: false, failed: false }
    }
    const saving = field === 'nickname' ? editNickname(run, newName) : page.onRetryAvatar()
    await new Promise(resolve => setImmediate(resolve))
    assert.deepEqual(run.calls.map(call => call.action), ['updateProfile'])
    page.onHide()
    const returning = page.onShow()
    await returnEntered.promise
    await server.updateProfile('b', { coupleId: server.id, ...partner })
    write.resolve()
    await new Promise(resolve => setImmediate(resolve))
    const value = () => field === 'nickname' ? page.data.youName : page.data.youAvatarSrc
    const summary = () => ({
      self: value(), partner: page.data.themName, partnerAvatar: page.data.themAvatarSrc,
      status: page.data.profileConfirmation, retry: page.data.profileError,
    })
    const immediate = { ...summary(), reads }
    freshRead.resolve()
    await saving
    if (offline && immediate.reads > 1) await readRetried.promise
    await new Promise(resolve => setImmediate(resolve))
    const afterRead = { ...summary(), reads }
    if (offline) {
      online = true
      // On the unfixed page an invalidated return read still has to settle before the retry is offered.
      if (immediate.reads === 1) {
        oldRead.resolve()
        await returning
      }
      await page.onRetryProfile()
    }
    oldRead.resolve()
    await returning
    assert.equal(recentReads, 0, '资料写入后返回或重试时不读取回忆列表')
    observations.push({
      field, offline, immediate, afterRead, final: { ...summary(), reads }, uploads: run.uploads,
      writes: run.calls.filter(call => call.action === 'updateProfile').length, toasts: run.toasts.map(toast => toast.title),
    })
  }
  console.log('第 187 轮资料写入返页', JSON.stringify(observations))
  assert.deepEqual(observations, [['nickname', false], ['avatarUrl', false], ['nickname', true]].map(([field, offline]) => {
    const own = field === 'nickname' ? '合成昵称甲' : 'cloud://synthetic/avatars/space/new.jpg'
    const cached = { partner: 'partner', partnerAvatar: 'old-b-avatar' }
    const fresh = {
      self: own, partner: '合成昵称乙', partnerAvatar: 'cloud://synthetic/avatars/space/partner.jpg', status: 'confirmed', retry: '',
    }
    return {
      field, offline,
      immediate: { ...cached, self: field === 'nickname' ? own : '/round-187-avatar.jpg', status: 'checking', retry: '', reads: 2 },
      afterRead: offline ? { ...cached, self: own, status: 'cached', retry: '资料暂时离线，点击重试', reads: 3 } : { ...fresh, reads: 2 },
      final: { ...fresh, reads: offline ? 4 : 2 }, uploads: field === 'nickname' ? 0 : 1, writes: 1, toasts: [],
    }
  }))
}

async function main() {
  if (process.argv.includes('--profile-write-return')) return verifyProfileWritesOnReturn()
  await verifyProfileWritesOnReturn()
  await verifyLostDateReplies()
  await verifyDateWriteOutcomes()
  await verifyConfirmationAcrossSessions()
  await verifyNicknameReconciliation()
  await verifyAvatarReconciliation()
  await verifyNormalProfile()
  await verifyResponseOrder([1, 0])
  await verifyResponseOrder([0, 1])
  await verifyRefreshStartedBeforeWrite()
  await verifySessionSwitch(({ bootstrap }) => bootstrap(original, 'B'))
  await verifySessionSwitch(async ({ bootstrap }) => {
    await bootstrap(original, 'B')
    await bootstrap()
  })
  await verifySessionSwitch(({ bootstrap }) => bootstrap(null))
  await verifySessionSwitch(({ session, pending }) => {
    const redeem = session.redeemAccessCodeAndCache({ code: 'local-test', startDate: original.startDate, nickname: 'old' })
    const request = pending.pop()
    assert.equal(request.action, 'redeemAccessCode')
    request.resolve({ ...structuredClone(original), viewer: { openid: 'a', role: 'A' } })
    return redeem
  })
  await verifyCloudProfile()
  await verifySameFieldResponses()
  await verifyLateNetworkCall('updateProfile', 'memberA_nickname', { nickname: '第一次' }, { nickname: '第二次' })
  await verifyLateNetworkCall('updateProfile', 'memberA_avatarUrl',
    { avatarUrl: `cloud://synthetic/avatars/${original.id}/first.jpg` },
    { avatarUrl: `cloud://synthetic/avatars/${original.id}/second.jpg` })
  await verifyLateNetworkCall('updateStartDate', 'startDate', { startDate: newDate }, { startDate: original.startDate })
  await verifyWishVersionAndQueryOptions()
  console.log('资料写入回归通过（#5 网络重试、过期调用、旧端兼容、响应乱序和会话隔离）')
}

async function verifyWishVersionAndQueryOptions() {
  const calls = []
  let session = { status: 'ready', openid: 'a', role: 'A', coupleId: 'space', couple: { ...original } }
  const api = {
    callOurs: async (action, payload) => {
      calls.push({ action, payload })
      if (action === 'bootstrap') return session
      if (action === 'listWishes') {
        return {
          items: [
            { id: 'w1', title: '未实现', category: 'travel', createdAt: 1, createdByRole: 'A', fulfilled: false },
            { id: 'w2', title: '已实现', category: 'food', createdAt: 2, createdByRole: 'B', fulfilled: true },
          ],
          version: 3,
          counts: { total: 2, open: 1, done: 1 },
        }
      }
      if (action === 'listMoments') {
        return { items: [], total: 0, hasMore: false }
      }
      return {}
    },
  }
  const wx = { getStorageSync() {}, setStorageSync() {}, removeStorageSync() {} }
  const sess = load('miniprogram/services/session.ts', { './cloud-api': api }, wx)
  const st = load('miniprogram/services/store.ts', {
    './media-upload': load('miniprogram/services/media-upload.ts', {}, wx),
    './cloud-api': api, './session': sess, './upload-cleanup': {},
    '../utils/cloud-url-cache': {}, '../utils/async-pool': {}, './date': { todayKey: () => '2026-12-12' },
    '../utils/truncate-text': load('miniprogram/utils/truncate-text.ts', {}),
  }, wx)

  await sess.bootstrapSession()
  const wishes = await st.listWishes({ openOnly: true })
  assert.equal(calls.at(-1).payload.openOnly, true)
  assert.deepEqual(wishes.items.map(item => item.id), ['w1'], '旧云忽略 openOnly 时客户端也兜底过滤')
  assert.deepEqual(st.peekWishCounts(), { total: 2, open: 1, done: 1 })

  session = { ...session, wishVersion: 4 }
  await sess.bootstrapSession()
  assert.equal(st.peekWishCounts(), undefined, '远端 wishVersion 领先本地缓存时返回 undefined 促使重拉')

  await st.listHomeRecentMoments(5)
  assert.equal(calls.at(-1).payload.skipLatestOccurrence, true)

  await st.listMomentsPage({ reelProjection: true, cursor: null })
  assert.equal(calls.at(-1).payload.reelProjection, true)
}

let finished = false
process.once('beforeExit', () => {
  if (finished) return
  console.error('资料写入回归未全部结束')
  process.exitCode = 1
})
main().catch(error => {
  console.error(error)
  process.exitCode = 1
}).finally(() => { finished = true })
