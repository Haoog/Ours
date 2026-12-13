const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const test = require('node:test')
const ts = require('typescript')
const vm = require('node:vm')

const root = path.join(__dirname, '../miniprogram')
const scripts = new Map()
function loader(globals, mocks) {
  const context = vm.createContext(globals)
  const modules = new Map()
  function load(file) {
    if (Object.hasOwn(mocks, file)) return mocks[file]
    if (modules.has(file)) return modules.get(file)
    if (!scripts.has(file)) {
      const source = fs.readFileSync(path.join(root, file), 'utf8')
      const { outputText } = ts.transpileModule(source, {
        compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
      })
      scripts.set(file, new vm.Script(`(function (exports, require) {\n${outputText}\n})`, { filename: file }))
    }
    const exports = {}
    modules.set(file, exports)
    scripts.get(file).runInContext(context)(exports, id => load(path.join(path.dirname(file), `${id}.ts`)))
    return exports
  }
  return load
}

const success = data => ({ ok: true, data })
const flush = () => new Promise(resolve => setImmediate(resolve))
const storage = new Map()
let session = { status: 'ready', openid: 'a', coupleId: 'one' }
let verified = false
const drainCalls = []
let drainHandler = async () => success()
let failStorage = false
let handler = async () => ({ queued: 1 })
let calls = []
let now = 0
let nextTimer = 1
const timers = new Map()
const fakeDate = class extends Date { static now() { return now } }
const warnings = []
const testConsole = { ...console, warn: (...args) => warnings.push(args) }
async function advance(ms) {
  const end = now + ms
  for (;;) {
    const next = [...timers.entries()].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at)[0]
    if (!next) break
    now = next[1].at
    timers.delete(next[0])
    next[1].fn()
    await flush()
  }
  now = end
}
function resetTimers() { timers.clear(); now = 0 }
const wx = {
  getStorageSync: key => { if (failStorage) throw Error('storage'); return storage.get(key) || '' },
  setStorageSync: (key, value) => { if (failStorage) throw Error('storage'); storage.set(key, structuredClone(value)) },
  cloud: {
    async callFunction({ name, data: { action, payload } }) {
      assert.equal(name, 'ours')
      if (action === 'runMediaCleanup') {
        drainCalls.push(structuredClone(payload))
        return { result: await drainHandler() }
      }
      assert.equal(action, 'cleanupUploadedFiles')
      calls.push(structuredClone(payload))
      const receipt = await handler(payload)
      return { result: receipt?.ok === false ? receipt : success(receipt) }
    },
  },
}
function load() {
  return loader({
    wx, console: testConsole, Date: fakeDate, Error,
    setTimeout: (fn, delay) => { const id = nextTimer++; timers.set(id, { fn, at: now + delay }); return id },
    clearTimeout: id => timers.delete(id),
  }, {
    'services/session.ts': { getSession: () => session, getVerifiedReadySession: () => verified ? session : null },
  })('services/upload-cleanup.ts')
}
const owner = { openid: 'a', coupleId: 'one' }
const entries = () => storage.get('OURS_UPLOAD_CLEANUP_V1') || []
test('上传回收保留失败记录、退避重试并隔离账号和空间', async () => {
  let q = load()
  q.holdUpload(owner, 'cloud://one.bucket/moments/one/a')
  q.holdUpload(owner, 'cloud://one.bucket/moments/one/a')
  assert.equal(entries().length, 1, 'deduplicate')
  await q.retryUploadCleanup()
  assert.equal(calls.length, 0, 'in-flight upload is held')
  q.releaseUploads(owner, ['cloud://one.bucket/moments/one/a'], new Set())
  handler = async () => ({ ok: false, error: 'backup gate' })
  await q.retryUploadCleanup()
  assert.equal(entries().length, 1, 'business failure persists')
  assert.equal(warnings.at(-1)[0], '待清理文件将在下次重试')
  assert.equal(warnings.at(-1)[1].business, true)
  q = load()
  handler = async () => { throw Error('network') }
  await q.retryUploadCleanup()
  assert.equal(entries().length, 1, 'network failure persists after restart')
  assert.equal(warnings.at(-1)[1].message, 'network')
  handler = async () => ({ queued: 1 })
  await advance(30000)
  assert.equal(entries().length, 0, 'success removes entry after backoff')
  resetTimers()
  q.holdUpload(owner, 'cloud://one.bucket/moments/one/published')
  q.releaseUploads(owner, ['cloud://one.bucket/moments/one/published'], new Set(['cloud://one.bucket/moments/one/published']))
  assert.equal(entries().length, 0, 'confirmed published file removed locally')
  q.holdUpload(owner, 'cloud://one.bucket/moments/one/uncertain')
  q.releaseUploads(owner, ['cloud://one.bucket/moments/one/uncertain'], new Set())
  calls = []
  session = { status: 'ready', openid: 'b', coupleId: 'one' }
  await q.retryUploadCleanup()
  session = { status: 'ready', openid: 'a', coupleId: 'two' }
  await q.retryUploadCleanup()
  assert.equal(calls.length, 0, 'member and space isolation')
  session = { status: 'ready', ...owner }
  q = load()
  await q.retryUploadCleanup()
  assert.equal(calls[0].fileIDs[0], 'cloud://one.bucket/moments/one/uncertain', 'uncertain publication goes through server delayed reference checks')
  q.holdUpload(owner, 'cloud://one.bucket/moments/one/bad')
  q.holdUpload(owner, 'cloud://one.bucket/moments/one/good')
  q.releaseUploads(owner, ['cloud://one.bucket/moments/one/bad', 'cloud://one.bucket/moments/one/good'], new Set())
  const malformed = [{ ...owner, fileID: 'cloud://one.bucket/moments/two/wrong' }, null, { ...owner, fileID: 'cloud://one.bucket/moments/one/../invalid' }]
  storage.set('OURS_UPLOAD_CLEANUP_V1', [malformed[0], ...entries(), ...malformed.slice(1)])
  handler = async p => ({ queued: 1, acceptedFileIDs: p.fileIDs.filter(id => !id.endsWith('/bad')) })
  await q.retryUploadCleanup()
  assert.equal(calls.at(-1).fileIDs.length, 2, 'only valid records go in the same request')
  assert.deepEqual(storage.get('OURS_UPLOAD_CLEANUP_QUARANTINE_V1'), malformed)
  assert.deepEqual(entries().map(e => e.fileID), ['cloud://one.bucket/moments/one/bad'], 'one failure does not block others')
  failStorage = true
  assert.throws(() => q.holdUpload(owner, 'cloud://one.bucket/moments/one/storage'), /storage/)
  handler = async () => ({ queued: 1 })
  assert.equal(await q.fallbackUploadCleanup(owner, ['cloud://one.bucket/moments/one/storage']), true)
  handler = async () => { throw Error('network') }
  assert.equal(await q.fallbackUploadCleanup(owner, ['cloud://one.bucket/moments/one/storage']), false)
  failStorage = false
  assert.equal(entries().length, 1, 'storage failure does not overwrite existing queue')
  // Failed publication recording must retain the in-memory hold and never enqueue it.
  resetTimers(); storage.clear(); calls = []; q = load()
  q.holdUpload(owner, 'cloud://one.bucket/moments/one/published-storage-failure')
  failStorage = true
  assert.throws(() => q.releaseUploads(owner, ['cloud://one.bucket/moments/one/published-storage-failure'], new Set(['cloud://one.bucket/moments/one/published-storage-failure'])), /storage/)
  failStorage = false; handler = async () => ({ queued: 1 })
  await q.retryUploadCleanup()
  assert.equal(calls.length, 0, 'failed storage update keeps published file held')
  q.releaseUploads(owner, ['cloud://one.bucket/moments/one/published-storage-failure'], new Set(['cloud://one.bucket/moments/one/published-storage-failure']))
  assert.equal(entries().length, 0)

  resetTimers(); storage.clear(); calls = []; q = load()
  for (let i = 0; i < 125; i++) q.holdUpload(owner, `cloud://one.bucket/moments/one/${i}`)
  q.releaseUploads(owner, entries().map(e => e.fileID), new Set())
  handler = async p => { if (Number(p.fileIDs[0].split('/').pop()) < 50) throw Error('persistent failure'); return { queued: p.fileIDs.length } }
  await q.retryUploadCleanup()
  assert.deepEqual(calls.map(call => call.fileIDs.length), [50], '50 files require one request')
  await advance(200)
  assert.deepEqual(calls.map(call => call.fileIDs.length), [50, 50, 25], 'later batches advance automatically')
  assert.equal(entries().length, 50, 'later successful entries are removed despite earlier failures')
  await advance(29799)
  assert.equal(calls.length, 3, 'failed entries respect backoff')
  await advance(1)
  assert.equal(calls.length, 4, 'failed entries retry after backoff')
  assert.equal(warnings.filter(([message, error]) =>
    message === '待清理文件将在下次重试' && error?.message === 'persistent failure').length, 2, 'each failed batch is logged once')
  await advance(59999)
  assert.equal(calls.length, 4, 'repeated failures use longer backoff')

  resetTimers(); storage.clear(); calls = []; q = load()
  for (let i = 0; i < 60; i++) q.holdUpload(owner, `cloud://one.bucket/moments/one/switch-${i}`)
  q.releaseUploads(owner, entries().map(e => e.fileID), new Set())
  handler = async p => ({ queued: p.fileIDs.length })
  await q.retryUploadCleanup()
  session = { status: 'ready', openid: 'a', coupleId: 'two' }
  await advance(1000)
  assert.deepEqual(calls.map(call => call.fileIDs.length), [50], 'scheduled old-space batch stops after switch')
  session = { status: 'ready', ...owner }
  resetTimers(); storage.clear(); calls = []; q = load()
  q.holdUpload(owner, 'cloud://one.bucket/moments/one/inflight-1')
  q.holdUpload(owner, 'cloud://one.bucket/moments/one/inflight-2')
  q.releaseUploads(owner, entries().map(e => e.fileID), new Set())
  let resolveRequest
  handler = () => new Promise(resolve => { resolveRequest = resolve })
  const inflight = q.retryUploadCleanup()
  session = { status: 'ready', openid: 'a', coupleId: 'two' }
  resolveRequest({ queued: 1 })
  await inflight
  assert.equal(calls.length, 1, 'space switch stops an in-flight batch')
  assert.equal(entries().length, 2, 'old session response does not alter local queue')
  session = { status: 'ready', ...owner }
  resetTimers(); storage.clear(); calls = []; q = load()
  q.holdUpload(owner, 'cloud://one.bucket/moments/one/network')
  q.releaseUploads(owner, ['cloud://one.bucket/moments/one/network'], new Set())
  handler = async () => { throw Error('network') }
  await q.retryUploadCleanup()
  for (let i = 0; i < 5; i++) await q.retryUploadCleanup()
  await advance(29999)
  assert.equal(calls.length, 1, 'network failures and repeated events do not hot loop')
  resetTimers(); storage.clear(); calls = []; q = load()
  failStorage = true; handler = async () => { throw Error('offline') }
  assert.equal(await q.fallbackUploadCleanup(owner, ['cloud://one.bucket/moments/one/emergency']), false)
  session = { status: 'ready', openid: 'b', coupleId: 'one' }
  failStorage = false; handler = async () => ({ queued: 1 }); calls = []
  await q.retryUploadCleanup()
  assert.equal(calls.length, 0, 'emergency record is isolated on account switch')
  assert.equal(entries().length, 1, 'emergency record persists when storage recovers')
  session = { status: 'ready', ...owner }
  await q.retryUploadCleanup()
  await advance(30000)
  assert.equal(calls[0].fileIDs[0], 'cloud://one.bucket/moments/one/emergency')
  assert.equal(entries().length, 0)

  resetTimers(); storage.clear(); calls = []; q = load()
  failStorage = true; handler = async () => { throw Error('offline') }
  assert.equal(await q.fallbackUploadCleanup(owner, ['cloud://one.bucket/moments/one/network-recovery']), false)
  handler = async () => ({ queued: 1 }); calls = []
  await q.retryUploadCleanup()
  await advance(30000)
  assert.equal(calls[0].fileIDs[0], 'cloud://one.bucket/moments/one/network-recovery', 'network recovery registers while storage remains unavailable')
  failStorage = false; resetTimers()

  resetTimers(); storage.clear(); calls = []; q = load()
  q.holdUpload(owner, 'cloud://one.bucket/moments/one/reheld')
  q.releaseUploads(owner, ['cloud://one.bucket/moments/one/reheld'], new Set())
  handler = () => new Promise(resolve => { resolveRequest = resolve })
  const oldRequest = q.retryUploadCleanup()
  q.holdUpload(owner, 'cloud://one.bucket/moments/one/reheld')
  resolveRequest({ queued: 1 }); await oldRequest
  assert.equal(entries().length, 1, 'old response cannot remove new hold')
  q.releaseUploads(owner, ['cloud://one.bucket/moments/one/reheld'], new Set())
  handler = async () => ({ queued: 1 })
  await q.retryUploadCleanup()
  assert.equal(entries().length, 0)
  resetTimers()
})

test('小程序重进后等云端确认会话，再回收本机遗留上传', async () => {
  let app, network, resolveBoot
  let bootCalls = 0
  const fileID = 'cloud://one.bucket/moments/one/orphan'
  const cached = { status: 'ready', ...owner, role: 'A', couple: { id: owner.coupleId } }
  const disk = new Map([['OURS_SESSION_V1', cached], ['OURS_UPLOAD_CLEANUP_V1', [{ ...owner, fileID }]]])
  const cleanupCalls = []
  const drains = []
  const modals = []
  const appWx = {
    showModal: options => modals.push(structuredClone(options)),
    getStorageSync: key => structuredClone(disk.get(key)),
    setStorageSync: (key, value) => disk.set(key, structuredClone(value)),
    cloud: {
      init() {},
      async callFunction({ name, data: { action, payload } }) {
        assert.equal(name, 'ours')
        if (action === 'bootstrap') {
          if (++bootCalls <= 2) throw { errMsg: 'cloud.callFunction:fail offline' }
          return { result: await new Promise(resolve => { resolveBoot = resolve }) }
        }
        if (action === 'runMediaCleanup') {
          drains.push(structuredClone(payload))
          return { result: success() }
        }
        assert.equal(action, 'cleanupUploadedFiles')
        cleanupCalls.push(structuredClone(payload))
        return { result: success({ queued: 1 }) }
      },
    },
    onNetworkStatusChange: fn => { network = fn },
  }
  const modules = loader({
    wx: appWx, console, App: value => { app = value }, getCurrentPages: () => [], Date: fakeDate,
    setTimeout: (fn, delay) => { const id = nextTimer++; timers.set(id, { fn, at: now + delay }); return id },
    clearTimeout: id => timers.delete(id),
  }, {
    'config/env.ts': { CLOUD_ENV_ID: 'test' },
    'services/theme.ts': { applyThemeChrome() {} },
  })
  modules('app.ts')
  app.onLaunch({})
  await flush()
  await advance(400)
  await app.waitBoot()
  assert.equal(bootCalls, 2)
  assert.deepEqual(modals.map(({ title }) => title), ['暂时连不上'])
  assert.match(modals[0].content, /网络异常，请重试/)
  app.onShow({})
  assert.deepEqual(cleanupCalls, [], 'cached session is not verified')
  assert.deepEqual(drains, [])

  network({ isConnected: true }); network({ isConnected: true })
  assert.equal(bootCalls, 3, 'reconnect starts one verification')
  assert.deepEqual(cleanupCalls, [], 'verification must finish before cleanup')
  assert.equal(disk.get('OURS_UPLOAD_CLEANUP_V1').length, 1)
  resolveBoot(success(cached))
  await app.waitBoot()
  await flush()
  assert.deepEqual(cleanupCalls, [{ coupleId: owner.coupleId, fileIDs: [fileID] }])
  assert.deepEqual(drains, [{ coupleId: owner.coupleId, background: true }])
  assert.deepEqual(disk.get('OURS_UPLOAD_CLEANUP_V1'), [])
  network({ isConnected: true })
  await flush()
  assert.equal(cleanupCalls.length, 1, 'confirmed local cleanup is not repeated')
  assert.equal(drains.length, 1)
  resetTimers()
})

test('冷启动清理错峰 3.5 秒，热返可补跑，隐藏和换号均保护旧队列', async () => {
  for (const change of ['none', 'hide', 'account']) {
    resetTimers()
    let app, network, unrefs = 0
    let ready = { status: 'ready', ...owner, role: 'A' }
    const fileID = 'cloud://one.bucket/moments/one/cold'
    const disk = new Map([['OURS_UPLOAD_CLEANUP_V1', [{ ...owner, fileID }]]])
    const sent = []
    const modules = loader({
      wx: {
        cloud: { init() {} },
        getStorageSync: key => disk.get(key),
        setStorageSync: (key, value) => disk.set(key, value),
        onNetworkStatusChange: callback => { network = callback },
      },
      console, App: value => { app = value }, getCurrentPages: () => [], Date: fakeDate,
      setTimeout(fn, delay) {
        const token = { unref() { unrefs++ } }
        timers.set(token, { fn, at: now + delay })
        return token
      },
      clearTimeout: token => timers.delete(token),
    }, {
      'config/env.ts': { CLOUD_ENV_ID: 'test' },
      'services/theme.ts': { applyThemeChrome() {} },
      'services/session.ts': {
        bootstrapSession: async () => ready, getSession: () => ready, getVerifiedReadySession: () => ready,
        captureSessionAccount: () => () => true,
      },
      'services/cloud-api.ts': { async callOurs(action) { sent.push(action); return { queued: 1 } } },
    })
    modules('app.ts')
    app.onLaunch({})
    app.onShow({})
    await app.waitBoot()
    await flush()
    app.onShow({})
    network({ isConnected: true })
    assert.equal(unrefs, 1)
    await advance(3499)
    assert.deepEqual(sent, [])
    if (change === 'hide') {
      app.onHide()
      assert.equal(timers.size, 0)
    } else if (change === 'account') ready = { ...ready, openid: 'b' }
    await advance(1)
    if (change !== 'none') assert.deepEqual(sent, [])
    if (change === 'hide') {
      app.onShow({})
      await flush()
    }
    assert.deepEqual(sent, change === 'account' ? [] : ['cleanupUploadedFiles', 'runMediaCleanup'])
    assert.equal(disk.get('OURS_UPLOAD_CLEANUP_V1').length, change === 'account' ? 1 : 0)
  }
  resetTimers()
})

test('已验证会话按空间节流云端回收，挂起和失败均不重复发送', async () => {
  resetTimers()
  storage.clear()
  const q = load()
  const cached = { status: 'ready', ...owner }
  session = cached
  await q.retryUploadCleanup()
  assert.equal(drainCalls.length, 0, 'cached ready identity cannot drain cloud tasks')
  verified = true
  let finishDrain
  drainHandler = () => new Promise(resolve => { finishDrain = resolve })
  await q.retryUploadCleanup()
  assert.deepEqual(drainCalls, [{ coupleId: 'one', background: true }])
  await advance(19999)
  await q.retryUploadCleanup()
  assert.equal(drainCalls.length, 1, 'a pending cloud call suppresses duplicates')
  await advance(40000)
  await q.retryUploadCleanup()
  assert.equal(drainCalls.length, 1, 'the cloud adapter timed out but the space is still throttled')
  await advance(1)
  drainHandler = async () => { throw Error('lease busy') }
  await q.retryUploadCleanup()
  assert.equal(drainCalls.length, 2, 'throttle expiry allows a new call after the adapter timeout')
  finishDrain(success())
  await flush()
  await q.retryUploadCleanup()
  assert.equal(drainCalls.length, 2)
  await q.retryUploadCleanup()
  assert.equal(drainCalls.length, 2, 'a failed drain is also throttled')
  session = { ...cached, coupleId: 'two' }
  await q.retryUploadCleanup()
  assert.equal(drainCalls.at(-1).coupleId, 'two', 'one space does not consume another space’s interval')
  await advance(60000)
  const oldScope = q.retryUploadCleanup()
  session = null
  await oldScope
  assert.equal(drainCalls.length, 3, 'a switched session does not send the old space’s drain')
  resetTimers()
})

test('扉页只回收当前空间已放弃的文件，部分确认后退避，非法路径隔离', async () => {
  resetTimers()
  storage.clear()
  calls = []
  session = { status: 'ready', ...owner }
  verified = false
  const q = load()
  const root = 'cloud://one.bucket/covers/one/'
  const saved = root + 'saved.jpg', discard = root + 'discard.jpg', later = root + 'retry.jpg'
  const avatar = 'cloud://one.bucket/avatars/one/avatar.jpg'
  const moment = 'cloud://one.bucket/moments/one/moment.jpg'
  const invalid = [root, root + '../escape', root + '/empty', 'cloud://one.bucket/covers/two/wrong.jpg']
  storage.set('OURS_UPLOAD_CLEANUP_V1', invalid.map(fileID => ({ ...owner, fileID })))
  for (const id of [saved, discard, discard, later, avatar, moment]) q.holdUpload(owner, id)
  assert.deepEqual(entries().map(e => e.fileID), [saved, discard, later, avatar, moment])
  assert.deepEqual(storage.get('OURS_UPLOAD_CLEANUP_QUARANTINE_V1').map(e => e.fileID), invalid)
  await q.scheduleCleanup()
  assert.equal(calls.length, 0)
  q.releaseUpload(owner, saved, true)
  q.releaseUpload(owner, discard, false)
  q.releaseUpload(owner, later, false)
  handler = async () => ({ queued: 1, acceptedFileIDs: [discard] })
  await q.scheduleCleanup()
  assert.deepEqual(calls, [{ coupleId: owner.coupleId, fileIDs: [discard, later] }])
  assert.deepEqual(entries().map(e => e.fileID), [later, avatar, moment])
  handler = async () => ({ queued: 1 })
  await advance(29999)
  assert.equal(calls.length, 1)
  await advance(1)
  assert.deepEqual(calls.at(-1).fileIDs, [later])
  assert.deepEqual(entries().map(e => e.fileID), [avatar, moment])
  q.releaseUploads(owner, [avatar, moment], new Set([avatar, moment]))
  assert.deepEqual(entries(), [])
  resetTimers()
  storage.clear()
})

for (const registered of [true, false]) {
  test(`本地回收写入失败，云端登记${registered ? '成功时提示本地存储异常' : '失败时提醒记录仅保存在本次运行'}`, async () => {
    const recoveryKey = 'OURS_UPLOAD_CLEANUP_V1'
    const cached = { status: 'ready', ...owner, role: 'A', couple: { id: owner.coupleId } }
    const disk = new Map([['OURS_SESSION_V1', cached]])
    const modals = [], toasts = [], registrations = [], uploads = []
    let storageUnavailable = false
    let online = registered
    const publishWx = {
      getStorageSync: key => structuredClone(disk.get(key)),
      setStorageSync(key, value) {
        if (key === recoveryKey && storageUnavailable) throw Error('storage unavailable')
        disk.set(key, structuredClone(value))
      },
      showModal: options => modals.push(structuredClone(options)),
      showToast: options => toasts.push(structuredClone(options)),
      getFileSystemManager: () => ({ getFileInfo: ({ success }) => success({ size: 8 }) }),
      cloud: {
        uploadFile({ cloudPath, success }) {
          const fileID = `cloud://one.bucket/${cloudPath}`
          uploads.push(fileID)
          success({ fileID })
        },
        async callFunction({ name, data: { action, payload } }) {
          assert.equal(name, 'ours')
          switch (action) {
            case 'getPublishedMoment': return { result: success(null) }
            case 'validateMoment': return { result: success() }
            case 'registerUploadIntent': return { result: success({ cloudPath: payload.cloudPath }) }
            case 'addMoment':
              assert.deepEqual(Array.from(payload.images), uploads)
              assert.deepEqual(disk.get(recoveryKey), [{ ...owner, fileID: uploads[0] }])
              storageUnavailable = true
              return { result: { ok: false, error: '发布失败' } }
            case 'cleanupUploadedFiles':
              registrations.push(structuredClone(payload))
              if (!online) throw { errMsg: 'cloud.callFunction:fail offline' }
              return { result: success({ queued: 1, acceptedFileIDs: payload.fileIDs }) }
            default: assert.fail(`Unexpected cloud action ${action}`)
          }
        },
      },
    }
    const modules = loader({
      wx: publishWx, console: testConsole, Date: fakeDate,
      setTimeout: (fn, delay) => { const id = nextTimer++; timers.set(id, { fn, at: now + delay }); return id },
      clearTimeout: id => timers.delete(id),
    }, {})
    const { addMoment } = modules('pages/compose/compose-store.ts')
    await assert.rejects(addMoment({ content: '上传回收提醒', images: ['/image.jpg'], location: null, requestId: 'cleanup-test' }), /发布失败/)
    await flush()
    assert.equal(uploads.length, 1)
    const registration = { coupleId: owner.coupleId, fileIDs: uploads }
    assert.deepEqual(registrations, registered ? [registration, registration] : [registration])
    // The immediate fallback can succeed while the durable row still awaits acknowledgment.
    assert.deepEqual(disk.get(recoveryKey), [{ ...owner, fileID: uploads[0] }])
    assert.deepEqual(toasts, registered ? [{ title: '本地存储不可用', icon: 'none', duration: 3000 }] : [])
    assert.deepEqual(modals, registered ? [] : [{
      title: '清理记录暂未保存',
      content: '请恢复网络和本地存储，并切回原账号和空间以重试。记录暂时仅保存在本次运行中，退出小程序后可能丢失。',
      showCancel: false,
    }])

    storageUnavailable = false
    online = true
    await advance(29999)
    assert.equal(registrations.length, registered ? 2 : 1, 'the failed local acknowledgment is backed off')
    await advance(1)
    assert.deepEqual(disk.get(recoveryKey), [])
    assert.deepEqual(registrations.at(-1), registration)
    assert.equal(registrations.length, registered ? 3 : 2)
    assert.equal(toasts.length, registered ? 1 : 0)
    assert.equal(modals.length, registered ? 0 : 1)
    resetTimers()
  })
}
