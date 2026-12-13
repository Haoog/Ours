const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const test = require('node:test')
const vm = require('node:vm')
const ts = require('typescript')

function compile(relativePath) {
  const filename = path.join(__dirname, '../miniprogram', relativePath)
  const source = ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText
  return { filename, source }
}

const cacheModule = compile('utils/cloud-url-cache.ts')
const appModule = compile('app.ts')
const sessionModule = compile('services/session.ts')
const cloudApiModule = compile('services/cloud-api.ts')
const storageKey = 'OURS_URL_CACHE'
const sessionKey = 'OURS_SESSION_V1'
const startTime = 1000000
const ttl = 90 * 60 * 1000
const avatar = 'cloud://mock/avatars/space-a/avatar.jpg'
const cover = 'cloud://mock/moments/space-a/cover.jpg'
const video = 'cloud://mock/moments/space-a/video.mp4'
const ready = { status: 'ready', openid: 'user-a', coupleId: 'space-a', role: 'A' }
const readyIdentity = session => session?.status === 'ready'
  ? JSON.stringify([session.openid, session.coupleId, session.role])
  : ''
const storedEntries = storage => JSON.parse(storage.get(storageKey)).entries
const url = name => `https://media.test/${name}`
const found = (fileID, tempFileURL, maxAge) => ({ fileID, tempFileURL, maxAge, status: 0 })
const readyData = (session = ready) => ({ ...session, couple: { id: session.coupleId } })
const success = data => ({ ok: true, data })
const flush = () => new Promise(resolve => setImmediate(resolve))

function deferred() {
  let resolve, reject
  const promise = new Promise((done, fail) => { resolve = done; reject = fail })
  return { promise, resolve, reject }
}

function mount({ sdk, fallback, callFunction, storage = new Map() } = {}) {
  let session = ready
  let generation = 0
  let now = startTime
  const sdkCalls = []
  const fallbackCalls = []
  const storageReads = []
  const storageWrites = []
  const timers = []
  let app
  let networkChange
  const modules = {
    '../services/session': {
      getSession: () => session,
      captureCoupleWriteSession() {
        assert.ok(session?.status === 'ready' && session.coupleId)
        const captured = generation
        return { getCurrent: () => captured === generation && session?.status === 'ready' ? session : null }
      },
    },
  }
  const context = vm.createContext({
    Date: { now: () => now },
    App: definition => { app = definition },
    getCurrentPages: () => [],
    setTimeout(run, delay) {
      const timer = { run, at: now + delay }
      timers.push(timer)
      return timer
    },
    clearTimeout(timer) {
      const index = timers.indexOf(timer)
      if (index >= 0) timers.splice(index, 1)
    },
    wx: {
      getStorageSync(key) {
        storageReads.push(key)
        return storage.get(key)
      },
      setStorageSync(key, data) {
        storageWrites.push(key)
        storage.set(key, data)
      },
      removeStorageSync: key => storage.delete(key),
      onNetworkStatusChange: callback => { networkChange = callback },
      showModal: options => assert.fail(options.content),
      reLaunch: ({ success }) => success(),
      cloud: {
        init() {},
        async callFunction({ name, data: { action, payload } }) {
          assert.equal(name, 'ours')
          if (action === 'resolveMediaUrls') {
            const { coupleId, fileIDs } = payload
            const call = { action, coupleId, fileIDs: Array.from(fileIDs) }
            fallbackCalls.push(call)
            if (!callFunction) return { result: success(await fallback?.(call, fallbackCalls.length) ?? {}) }
          }
          return { result: await callFunction(action, payload) }
        },
        async getTempFileURL({ fileList }) {
          const ids = Array.from(fileList)
          sdkCalls.push(ids)
          return sdk?.(ids, sdkCalls.length) ?? { fileList: [] }
        },
      },
    },
  })
  function load({ source, filename }, dependencies) {
    const exports = {}
    const require = id => {
      assert.ok(Object.hasOwn(dependencies, id), `Unexpected dependency ${id}`)
      return dependencies[id]
    }
    vm.runInContext(`(function (exports, require) {\n${source}\n})`, context, { filename })(exports, require)
    return exports
  }
  if (callFunction) {
    const api = load(cloudApiModule, {})
    const sessions = load(sessionModule, { './cloud-api': api })
    modules['../services/cloud-api'] = api
    modules['../services/session'] = sessions
    load(appModule, {
      './config/env': { CLOUD_ENV_ID: 'mock' },
      './services/session': sessions,
      './services/theme': { applyThemeChrome() {} },
      './services/compose-draft': { invalidateComposeDraftCheckCache() {} },
      './services/upload-cleanup': { retryUploadCleanup() {} },
    })
  }
  return {
    ...load(cacheModule, modules), sdkCalls, fallbackCalls, storage, storageReads, storageWrites, app,
    sessions: modules['../services/session'],
    reconnect: () => networkChange({ isConnected: true }),
    setSession(next) {
      if (readyIdentity(session) !== readyIdentity(next)) generation++
      session = next
    },
    advance(ms) {
      now += ms
      for (let index = timers.findIndex(timer => timer.at <= now); index >= 0; index = timers.findIndex(timer => timer.at <= now)) {
        const [timer] = timers.splice(index, 1)
        timer.run()
      }
    },
  }
}

test('SDK 未解析头像时只走一次 SDK，兜底在途和头像重访都复用链接', async () => {
  const link = url('avatar')
  const reply = deferred()
  const cache = mount({ fallback: () => reply.promise })
  const original = cache.resolveCloudUrl(avatar)
  await flush()
  const revisit = cache.resolveCloudUrl(avatar)
  await flush()
  assert.deepEqual(cache.sdkCalls, [[avatar]])
  assert.deepEqual(cache.fallbackCalls, [{ action: 'resolveMediaUrls', coupleId: 'space-a', fileIDs: [avatar] }])
  reply.resolve({ [avatar]: link })
  assert.deepEqual(await Promise.all([original, revisit]), [link, link])
  assert.equal(await cache.resolveCloudUrl(avatar), link)
  assert.equal(cache.peekCachedUrl(avatar), link)
  assert.deepEqual(cache.sdkCalls, [[avatar]])
})

test('重叠批次和单文件调用只申请各自缺失的文件', async () => {
  const first = deferred()
  const cache = mount({ sdk: () => first.promise })
  const direct = url('already-resolved')
  const left = cache.resolveCloudUrls([avatar, cover, cover, ''])
  assert.deepEqual(cache.sdkCalls, [[avatar, cover]])
  const right = cache.resolveCloudUrls([cover, video, direct])
  const single = cache.resolveCloudUrl(cover)
  assert.deepEqual(cache.sdkCalls, [[avatar, cover], [video]])
  first.resolve({ fileList: [found(avatar, url('avatar')), found(cover, url('cover')), found(video, url('video'))] })
  assert.deepEqual({ ...await left }, { [avatar]: url('avatar'), [cover]: url('cover') })
  assert.deepEqual({ ...await right }, { [cover]: url('cover'), [video]: url('video'), [direct]: direct })
  assert.equal(await single, url('cover'))
  assert.equal(cache.fallbackCalls.length, 0)
})

test('同 tick 单图请求按 50 个切批，回填释放旧等待且只在原会话命中', async () => {
  const reply = deferred()
  const cache = mount({ sdk: () => reply.promise })
  const ids = Array.from({ length: 51 }, (_, i) => `cloud://batch-${i}`)
  const waits = ids.map(id => cache.resolveCloudUrlBatched(id))
  assert.deepEqual(cache.sdkCalls, [])
  await flush()
  assert.deepEqual(cache.sdkCalls, [ids.slice(0, 50), ids.slice(50)])
  const seeded = url('seeded')
  cache.seedCachedUrls([{ fileID: ids[0], url: seeded }])
  assert.equal(await waits[0], seeded)
  assert.equal(await cache.resolveCloudUrl(ids[0]), seeded)
  reply.resolve({ fileList: ids.map(id => found(id, url('sdk'))) })
  assert.equal((await Promise.all(waits))[50], url('sdk'))
  assert.equal(cache.peekCachedUrl(ids[0]), seeded)
  cache.setSession({ ...ready, openid: 'different-user' })
  assert.equal(cache.peekCachedUrl(ids[0]), '')
  assert.equal(await cache.resolveCloudUrl(ids[0]), url('sdk'))
  assert.equal(cache.sdkCalls.length, 3)
})

test('立即派发接管同文件的待合批请求，其余图片仍合批', async () => {
  const cache = mount({ sdk: batch => ({ fileList: batch.map(id => found(id, url('sdk'))) }) })
  const images = [avatar, cover, video].map(id => cache.resolveCloudUrlBatched(id))
  assert.deepEqual(cache.sdkCalls, [])
  const immediate = cache.resolveCloudUrl(cover)
  assert.deepEqual(cache.sdkCalls, [[cover]])
  assert.deepEqual(await Promise.all([...images, immediate]), Array(4).fill(url('sdk')))
  assert.deepEqual(cache.sdkCalls, [[cover], [avatar, video]])
})

test('三段流程均保持 50 个一批，兜底和 SDK 重试只申请仍缺失的文件', async () => {
  const ids = Array.from({ length: 106 }, (_, index) => `cloud://mock/file-${index}`)
  const cache = mount({
    sdk(batch, count) {
      if (count === 1) return { fileList: [found(ids[0], url('sdk'))] }
      return { fileList: count > 3 ? batch.map(id => found(id, url('retry'))) : [] }
    },
    fallback: ({ fileIDs }) => fileIDs.includes(ids[1]) ? { [ids[1]]: url('fallback') } : {},
  })
  const result = await cache.resolveCloudUrls(ids)
  assert.deepEqual(cache.sdkCalls, [
    ids.slice(0, 50), ids.slice(50, 100), ids.slice(100),
    ids.slice(2, 52), ids.slice(52, 102), ids.slice(102),
  ])
  assert.deepEqual(cache.fallbackCalls.map(call => call.fileIDs), [ids.slice(1, 51), ids.slice(51, 101), ids.slice(101)])
  const expected = Object.fromEntries(ids.map(id => [id, url('retry')]))
  expected[ids[0]] = url('sdk')
  expected[ids[1]] = url('fallback')
  assert.deepEqual({ ...result }, expected)
})

test('兜底失败后只串行发起一次 SDK 重试，各阶段加入的调用共享结果', async () => {
  const first = deferred()
  const fallback = deferred()
  const retry = deferred()
  const cache = mount({
    sdk: (_ids, count) => count === 1 ? first.promise : retry.promise,
    fallback: () => fallback.promise,
  })
  const original = cache.resolveCloudUrls([avatar, cover])
  const duringFirst = cache.resolveCloudUrl(avatar)
  await flush()
  assert.deepEqual(cache.sdkCalls, [[avatar, cover]])
  assert.deepEqual(cache.fallbackCalls, [])

  first.resolve({ fileList: [found(cover, url('cover'))] })
  await flush()
  const duringFallback = cache.resolveCloudUrl(avatar)
  await flush()
  assert.deepEqual(cache.sdkCalls, [[avatar, cover]])
  assert.deepEqual(cache.fallbackCalls.map(call => call.fileIDs), [[avatar]])

  fallback.reject(new Error('fallback unavailable'))
  await flush()
  assert.deepEqual(cache.sdkCalls, [[avatar, cover], [avatar]])
  const duringRetry = cache.resolveCloudUrl(avatar)
  await flush()
  assert.deepEqual(cache.sdkCalls, [[avatar, cover], [avatar]])
  assert.equal(cache.fallbackCalls.length, 1)

  const recovered = url('recovered')
  retry.resolve({ fileList: [found(avatar, recovered)] })
  assert.deepEqual({ ...await original }, { [avatar]: recovered, [cover]: url('cover') })
  assert.deepEqual(await Promise.all([duringFirst, duringFallback, duringRetry]), [recovered, recovered, recovered])
  assert.equal(cache.peekCachedUrl(avatar), recovered)
})

test('两次 SDK 均失败时共享失败结果，下一次调用可重新申请', async () => {
  const cache = mount({
    sdk(_ids, count) {
      if (count <= 2) throw new Error('SDK unavailable')
      return { fileList: [found(avatar, url('recovered'))] }
    },
  })
  const first = cache.resolveCloudUrl(avatar)
  const joined = cache.resolveCloudUrl(avatar)
  assert.deepEqual(await Promise.all([first, joined]), ['', ''])
  assert.equal(cache.peekCachedUrl(avatar), '')
  assert.deepEqual(cache.sdkCalls, [[avatar], [avatar]])
  assert.equal(cache.fallbackCalls.length, 1)
  assert.equal(await cache.resolveCloudUrl(avatar), url('recovered'))
  assert.deepEqual(cache.sdkCalls, [[avatar], [avatar], [avatar]])
  assert.equal(cache.fallbackCalls.length, 1)
})

test('同一有效会话刷新可共享，空间、账号和非 ready 状态各自申请', async () => {
  const replies = Array.from({ length: 5 }, deferred)
  const cache = mount({ sdk: (_ids, count) => replies[count - 1].promise })
  const oldSpace = cache.resolveCloudUrl(avatar)
  cache.setSession({ ...ready })
  const refreshed = cache.resolveCloudUrl(avatar)
  await flush()
  cache.setSession({ ...ready, coupleId: 'space-b' })
  const newSpace = cache.resolveCloudUrl(avatar)
  await flush()
  cache.setSession({ ...ready, coupleId: 'space-b', openid: 'user-b' })
  const newUser = cache.resolveCloudUrl(avatar)
  await flush()
  cache.setSession({ ...ready, coupleId: 'space-b', openid: 'user-b', status: 'expired' })
  const expired = cache.resolveCloudUrl(avatar)
  await flush()
  assert.deepEqual(cache.sdkCalls, [[avatar], [avatar], [avatar], [avatar]])
  replies[3].resolve({ fileList: [] })
  await flush()
  assert.equal(cache.sdkCalls.length, 5)
  replies[4].resolve({ fileList: [] })
  assert.equal(await expired, '')
  replies[2].resolve({ fileList: [] })
  replies[1].resolve({ fileList: [found(avatar, url('old-space'))] })
  replies[0].resolve({ fileList: [] })
  assert.deepEqual(await Promise.all([oldSpace, refreshed, newSpace, newUser]), ['', '', '', ''])
  assert.deepEqual(cache.sdkCalls, [[avatar], [avatar], [avatar], [avatar], [avatar]])
  assert.deepEqual(cache.fallbackCalls, [])
  assert.equal(cache.peekCachedUrl(avatar), '')
})

test('切换会话无需等待新的媒体调用，旧 SDK 回包被丢弃且不发起兜底', async () => {
  const old = deferred()
  const cache = mount({ sdk: (_ids, count) => count === 1 ? old.promise : { fileList: [found(avatar, url('sdk-only'))] } })
  const previous = cache.resolveCloudUrls([avatar, cover])
  await flush()
  cache.setSession(null)
  old.resolve({ fileList: [found(avatar, url('previous'))] })
  assert.deepEqual({ ...await previous }, {})
  assert.equal(cache.peekCachedUrl(avatar), '')
  assert.equal(await cache.resolveCloudUrl(avatar), url('sdk-only'))
  assert.deepEqual(cache.sdkCalls, [[avatar, cover], [avatar]])
  assert.deepEqual(cache.fallbackCalls, [])
})

test('切换空间时，已发出的兜底回包无法覆盖当前空间的结果', async () => {
  const old = deferred()
  const cache = mount({ fallback: ({ coupleId }) => coupleId === 'space-a' ? old.promise : { [avatar]: url('current') } })
  const previous = cache.resolveCloudUrl(avatar)
  await flush()
  cache.setSession({ ...ready, coupleId: 'space-b' })
  assert.equal(await cache.resolveCloudUrl(avatar), url('current'))
  old.resolve({ [avatar]: url('previous') })
  assert.equal(await previous, '')
  assert.equal(cache.peekCachedUrl(avatar), url('current'))
  assert.deepEqual(cache.sdkCalls, [[avatar], [avatar]])
  assert.deepEqual(cache.fallbackCalls.map(call => call.coupleId), ['space-a', 'space-b'])
})

test('ABA 中途无媒体调用，迟到的 SDK 回包和旧代次待保存链接均被丢弃', async () => {
  const old = deferred()
  const cache = mount({ sdk: (_ids, count) => count === 1 ? { fileList: [found(cover, url('old-cover'))] } : old.promise })
  assert.equal(await cache.resolveCloudUrl(cover), url('old-cover'))
  const first = cache.resolveCloudUrl(avatar)
  const joined = cache.resolveCloudUrl(avatar)
  await flush()
  cache.setSession({ ...ready, coupleId: 'space-b' })
  cache.setSession({ ...ready })
  old.resolve({ fileList: [found(avatar, url('old-sdk'))] })
  const waiters = await Promise.all([first, joined])
  cache.advance(5000)
  assert.deepEqual({
    waiters,
    sdkCalls: cache.sdkCalls.length,
    fallbackCalls: cache.fallbackCalls.length,
    memory: [cache.peekCachedUrl(avatar), cache.peekCachedUrl(cover)],
    diskWrites: cache.storageWrites.length,
  }, { waiters: ['', ''], sdkCalls: 2, fallbackCalls: 0, memory: ['', ''], diskWrites: 0 })

  const timerOnly = mount({ sdk: () => ({ fileList: [found(cover, url('old-cover'))] }) })
  assert.equal(await timerOnly.resolveCloudUrl(cover), url('old-cover'))
  timerOnly.setSession({ ...ready, coupleId: 'space-b' })
  timerOnly.setSession({ ...ready })
  timerOnly.advance(5000)
  assert.deepEqual(timerOnly.storageWrites, [])
  assert.equal(timerOnly.peekCachedUrl(cover), '')
})

test('ABA 中途无媒体调用，返回 A 后新等待者独立签名且不被旧兜底回包覆盖', async () => {
  const old = deferred()
  const replacement = deferred()
  const cache = mount({
    sdk: (_ids, count) => count === 1 ? { fileList: [] } : replacement.promise,
    fallback: () => old.promise,
  })
  const oldWaiters = []
  const first = cache.resolveCloudUrl(avatar).then(link => oldWaiters.push(link))
  const joined = cache.resolveCloudUrl(avatar).then(link => oldWaiters.push(link))
  await flush()
  assert.equal(cache.fallbackCalls.length, 1)
  cache.setSession({ ...ready, coupleId: 'space-b' })
  cache.setSession({ ...ready })
  const current = cache.resolveCloudUrl(avatar)
  const overlap = cache.resolveCloudUrl(avatar)
  await flush()
  const oldBeforeReply = oldWaiters.slice()
  old.resolve({ [avatar]: url('old-fallback') })
  await flush()
  const beforeReplacement = cache.peekCachedUrl(avatar)
  replacement.resolve({ fileList: [found(avatar, url('new-sdk'))] })
  const currentWaiters = await Promise.all([current, overlap])
  await Promise.all([first, joined])
  cache.advance(5000)
  const cold = mount({ storage: cache.storage })
  const sameSpace = cold.peekCachedUrl(avatar)
  cold.setSession({ ...ready, coupleId: 'space-b' })
  const otherSpace = cold.peekCachedUrl(avatar)
  cold.setSession({ ...ready, openid: 'user-b' })
  const otherUser = cold.peekCachedUrl(avatar)
  cold.setSession({ ...ready, role: 'B' })
  const otherRole = cold.peekCachedUrl(avatar)
  assert.deepEqual({
    oldBeforeReply, beforeReplacement, currentWaiters, oldWaiters, sameSpace, otherSpace, otherUser, otherRole,
    sdkCalls: cache.sdkCalls.length,
    fallbackCalls: cache.fallbackCalls.length,
  }, {
    oldBeforeReply: ['', ''], beforeReplacement: '', currentWaiters: [url('new-sdk'), url('new-sdk')],
    oldWaiters: ['', ''], sameSpace: url('new-sdk'), otherSpace: '', otherUser: '', otherRole: '',
    sdkCalls: 2, fallbackCalls: 1,
  })
})

test('切换空间立即结束旧等待，释放一个物理名额后才签新空间', async () => {
  const previousIds = Array.from({ length: 201 }, (_, index) => `cloud://mock/space-a/file-${index}`)
  const currentAvatar = 'cloud://mock/avatars/space-b/avatar.jpg'
  const old = Array.from({ length: 4 }, deferred)
  const cache = mount({
    sdk: (ids, count) => ids[0] === currentAvatar
      ? { fileList: [found(currentAvatar, url('new-space'))] }
      : old[count - 1].promise,
  })
  const previous = cache.resolveCloudUrls(previousIds)
  await flush()
  const oldBatches = [0, 50, 100, 150].map(start => previousIds.slice(start, start + 50))
  assert.deepEqual(cache.sdkCalls, oldBatches)

  cache.setSession({ ...ready, coupleId: 'space-b' })
  let currentResult
  const current = cache.resolveCloudUrl(currentAvatar).then(result => { currentResult = result })
  await flush()
  assert.deepEqual({ ...await previous }, {})
  assert.deepEqual(cache.sdkCalls, oldBatches)
  assert.equal(currentResult, undefined)
  assert.equal(cache.fallbackCalls.length, 0)

  old[2].resolve({ fileList: [found(previousIds[100], url('old-space'))] })
  await current
  assert.deepEqual(cache.sdkCalls, [...oldBatches, [currentAvatar]])
  assert.equal(currentResult, url('new-space'))
  for (const index of [3, 0, 1]) {
    old[index].resolve({ fileList: [found(previousIds[index * 50], url('late-old-space'))] })
    await flush()
  }
  cache.advance(5000)
  assert.deepEqual(cache.sdkCalls, [...oldBatches, [currentAvatar]])
  assert.deepEqual(cache.fallbackCalls, [])
  assert.deepEqual(previousIds.filter(id => cache.peekCachedUrl(id)), [])
  assert.equal(cache.peekCachedUrl(currentAvatar), url('new-space'))
  assert.deepEqual(storedEntries(cache.storage), {
    [currentAvatar]: { url: url('new-space'), expires: startTime + ttl },
  })
})

test('主动失效后旧 SDK 请求不能回填缓存或清除替代请求', async () => {
  const old = deferred()
  const replacement = deferred()
  const cache = mount({ sdk: (_ids, count) => count === 1 ? old.promise : replacement.promise })
  const stale = cache.resolveCloudUrl(avatar)
  await flush()
  cache.invalidateCachedUrl(avatar)
  const current = cache.resolveCloudUrl(avatar)
  old.resolve({ fileList: [found(avatar, url('stale'))] })
  assert.equal(await stale, '')
  await flush()
  assert.equal(cache.peekCachedUrl(avatar), '')
  const overlap = cache.resolveCloudUrl(avatar)
  await flush()
  assert.deepEqual(cache.sdkCalls, [[avatar], [avatar]])
  assert.deepEqual(cache.fallbackCalls, [])
  replacement.resolve({ fileList: [found(avatar, url('current'))] })
  assert.deepEqual(await Promise.all([current, overlap]), [url('current'), url('current')])
})

test('主动失效后首个调用与复用调用立即结束等待，替代请求可正常完成', async () => {
  const old = deferred()
  const cache = mount({
    sdk: (_ids, count) => count === 1 ? old.promise : { fileList: [found(cover, url('replacement'))] },
  })
  const settled = []
  const first = cache.resolveCloudUrl(cover).then(result => settled.push(['first', result]))
  const joined = cache.resolveCloudUrl(cover).then(result => settled.push(['joined', result]))
  await flush()
  cache.invalidateCachedUrl(cover)
  await flush()
  assert.deepEqual(settled.sort(), [['first', ''], ['joined', '']])
  assert.equal(await cache.resolveCloudUrl(cover), url('replacement'))
  old.resolve({ fileList: [found(cover, url('old'))] })
  await Promise.all([first, joined])
  await flush()
  assert.deepEqual(cache.sdkCalls, [[cover], [cover]])
  assert.equal(cache.fallbackCalls.length, 0)
  assert.equal(cache.peekCachedUrl(cover), url('replacement'))
})

test('主动失效后，迟到的云函数回包也无法写回持久缓存', async () => {
  const old = deferred()
  const cache = mount({
    sdk: (_ids, count) => ({ fileList: count === 1 ? [] : [found(avatar, url('current'))] }),
    fallback: () => old.promise,
  })
  const stale = cache.resolveCloudUrl(avatar)
  await flush()
  assert.equal(cache.fallbackCalls.length, 1)
  cache.invalidateCachedUrl(avatar)
  assert.equal(await cache.resolveCloudUrl(avatar), url('current'))
  old.resolve({ [avatar]: url('stale') })
  assert.equal(await stale, '')
  await flush()
  cache.advance(5000)
  assert.equal(cache.peekCachedUrl(avatar), url('current'))
  assert.equal(storedEntries(cache.storage)[avatar].url, url('current'))
  assert.deepEqual(cache.sdkCalls, [[avatar], [avatar]])
})

test('主动失效后，迟到的 SDK 重试回包也无法覆盖新链接', async () => {
  const retry = deferred()
  const cache = mount({
    sdk(_ids, count) {
      if (count === 1) return { fileList: [] }
      if (count === 2) return retry.promise
      return { fileList: [found(avatar, url('current'))] }
    },
  })
  const stale = cache.resolveCloudUrl(avatar)
  await flush()
  assert.deepEqual(cache.sdkCalls, [[avatar], [avatar]])
  cache.invalidateCachedUrl(avatar)
  assert.equal(await cache.resolveCloudUrl(avatar), url('current'))
  retry.resolve({ fileList: [found(avatar, url('stale'))] })
  assert.equal(await stale, '')
  assert.equal(cache.peekCachedUrl(avatar), url('current'))
  assert.deepEqual(cache.sdkCalls, [[avatar], [avatar], [avatar]])
})

test('保留 SDK 提前过期、90 分钟上限、兜底 TTL 和冷启动读取', async () => {
  const cache = mount({
    sdk: ids => ({
      fileList: [found(avatar, url('short'), 40), found(cover, url('cap'), 7200)]
        .filter(item => ids.includes(item.fileID)),
    }),
    fallback: () => ({ [video]: url('fallback') }),
  })
  await cache.resolveCloudUrls([avatar, cover, video])
  cache.advance(5000)
  assert.deepEqual(storedEntries(cache.storage), {
    [avatar]: { url: url('short'), expires: startTime + 10000 },
    [cover]: { url: url('cap'), expires: startTime + ttl },
    [video]: { url: url('fallback'), expires: startTime + ttl },
  })
  const cold = mount({ storage: cache.storage })
  assert.equal(cold.peekCachedUrl(cover), url('cap'))
  assert.deepEqual({ ...await cold.resolveCloudUrls([avatar, cover]) }, { [avatar]: url('short'), [cover]: url('cap') })
  assert.deepEqual(cold.sdkCalls, [])
  assert.deepEqual(cold.fallbackCalls, [])
  cache.advance(4999)
  assert.equal(cache.peekCachedUrl(avatar), url('short'))
  cache.advance(1)
  assert.equal(cache.peekCachedUrl(avatar), '')
  assert.equal(await cache.resolveCloudUrl(avatar), url('short'))
  assert.deepEqual(cache.sdkCalls, [[avatar, cover, video], [avatar]])
  cache.advance(ttl - 10000)
  assert.equal(cache.peekCachedUrl(cover), '')
  assert.equal(cache.peekCachedUrl(video), '')
})

test('升级保留无归属记录时，冷启动不会读取旧链接，首次成功签名写入带归属格式', async () => {
  const legacy = JSON.stringify({
    [avatar]: { url: url('unscoped'), expires: startTime + ttl },
    [cover]: { url: url('legacy-cover'), expires: startTime + ttl },
  })
  const storage = new Map([[storageKey, legacy]])
  const cache = mount({
    storage,
    sdk: ids => ({ fileList: ids.map(id => found(id, url('fresh'))) }),
    callFunction(action) {
      assert.equal(action, 'bootstrap')
      return success(readyData())
    },
  })
  assert.equal(cache.peekCachedUrl(avatar), '')
  assert.deepEqual(cache.storageReads, [sessionKey])
  assert.equal(storage.get(storageKey), legacy)
  cache.app.onLaunch({})
  await cache.app.waitBoot()
  assert.equal(cache.peekCachedUrl(avatar), '')
  assert.equal(await cache.resolveCloudUrl(avatar), url('fresh'))
  assert.deepEqual(cache.sdkCalls, [[avatar]])
  cache.advance(5000)
  assert.deepEqual(JSON.parse(storage.get(storageKey)), {
    owner: '["user-a","space-a","A"]',
    entries: { [avatar]: { url: url('fresh'), expires: startTime + ttl } },
  })
})

test('带归属的磁盘记录冷启动时等到匹配会话才读取，重进与同身份刷新均无需签名', async () => {
  const persisted = JSON.stringify({
    owner: '["user-a","space-a","A"]',
    entries: { [cover]: { url: url('owned-cover'), expires: startTime + ttl } },
  })
  const storage = new Map([[storageKey, persisted]])
  const boot = () => {
    const reply = deferred()
    const cache = mount({ storage, callFunction: action => {
      assert.equal(action, 'bootstrap')
      return reply.promise
    } })
    cache.app.onLaunch({})
    async function confirm(session) {
      reply.resolve(success(readyData(session)))
      await cache.app.waitBoot()
    }
    return { cache, confirm }
  }

  const first = boot()
  assert.equal(first.cache.peekCachedUrl(cover), '')
  assert.deepEqual(first.cache.storageReads, [sessionKey])
  await first.confirm({ ...ready, coupleId: 'space-b' })
  assert.equal(first.cache.peekCachedUrl(cover), '')
  assert.equal(storage.get(storageKey), persisted)
  assert.deepEqual(first.cache.sdkCalls, [])

  storage.delete(sessionKey)
  const second = boot()
  assert.equal(second.cache.peekCachedUrl(cover), '')
  assert.deepEqual(second.cache.storageReads, [sessionKey])
  await second.confirm(ready)
  assert.equal(await second.cache.resolveCloudUrl(cover), url('owned-cover'))
  assert.deepEqual(second.cache.sdkCalls, [])

  const reentered = boot()
  assert.equal(reentered.cache.peekCachedUrl(cover), url('owned-cover'))
  const beforeRefresh = reentered.cache.sessions.getSession()
  await reentered.confirm(ready)
  assert.notEqual(reentered.cache.sessions.getSession(), beforeRefresh)
  assert.equal(await reentered.cache.resolveCloudUrl(cover), url('owned-cover'))
  assert.deepEqual(reentered.cache.storageReads, [sessionKey, storageKey])
  assert.deepEqual(reentered.cache.sdkCalls, [])
  assert.equal(storage.get(storageKey), persisted)
})

test('#99 启动、保存和读取均从持久缓存剔除过期 URL', async () => {
  const storage = new Map([[storageKey, JSON.stringify({
    owner: readyIdentity(ready),
    entries: {
      [avatar]: { url: url('before-boot'), expires: startTime - 1 },
      [cover]: { url: url('expires-before-save'), expires: startTime + 1000 },
      [video]: { url: url('expires-before-read'), expires: startTime + 6000 },
    },
  })]])
  const cache = mount({ storage, sdk: ids => ({ fileList: ids.map(id => found(id, url('fresh'))) }) })
  assert.equal(cache.peekCachedUrl(avatar), '')
  assert.equal(storedEntries(storage)[avatar], undefined)
  assert.equal(await cache.resolveCloudUrl(avatar), url('fresh'))
  cache.advance(5000)
  assert.equal(storedEntries(storage)[cover], undefined)
  assert.equal(storedEntries(storage)[video].url, url('expires-before-read'))
  cache.advance(1000)
  assert.equal(cache.peekCachedUrl(video), '')
  assert.equal(storedEntries(storage)[video], undefined)
  const restarted = mount({ storage })
  assert.equal(restarted.peekCachedUrl(cover), '')
  assert.equal(restarted.peekCachedUrl(video), '')
  assert.equal(restarted.peekCachedUrl(avatar), url('fresh'))
})

test('#100 首批挂起仍启动后续批次，超时后兜底且迟到回包无效', async () => {
  const ids = Array.from({ length: 256 }, (_, index) => `cloud://mock/file-${index}`)
  const replies = Array.from({ length: 6 }, deferred)
  const cache = mount({
    sdk: (_ids, count) => replies[count - 1]?.promise ?? { fileList: [] },
    fallback: ({ fileIDs }) => fileIDs[0] === ids[0] ? { [ids[0]]: url('fallback') } : {},
  })
  const request = cache.resolveCloudUrls([...ids, ids[0]])
  const duplicate = cache.resolveCloudUrl(ids[50])
  await flush()
  assert.equal(cache.sdkCalls.length, 4)
  assert.deepEqual(cache.sdkCalls[1], ids.slice(50, 100))
  replies[1].resolve({ fileList: [found(ids[50], url('second'))] })
  assert.equal(await duplicate, url('second'))
  await flush()
  assert.equal(cache.sdkCalls.length, 5)
  replies[4].resolve({ fileList: [found(ids[200], url('fifth'))] })
  await flush()
  replies[5].resolve({ fileList: [] })
  replies[2].resolve({ fileList: [] })
  replies[3].resolve({ fileList: [] })
  await flush()
  cache.advance(4000)
  const result = await request
  assert.deepEqual(Object.keys(result), [ids[0], ids[50], ids[200]])
  assert.equal(result[ids[0]], url('fallback'))
  replies[0].resolve({ fileList: [found(ids[0], url('late')), found(ids[1], url('late-missing'))] })
  await flush()
  cache.advance(5000)
  assert.equal(cache.peekCachedUrl(ids[0]), url('fallback'))
  assert.equal(cache.peekCachedUrl(ids[1]), '')
  assert.equal(storedEntries(cache.storage)[ids[1]], undefined)
})

test('#100 兜底及重试均挂起时结束等待，之后可重新签名', async () => {
  const hangingSdk = deferred()
  const hangingFallback = deferred()
  const cache = mount({
    sdk: (_ids, count) => count < 3 ? hangingSdk.promise : { fileList: [found(cover, url('replacement'))] },
    fallback: () => hangingFallback.promise,
  })
  const waiting = cache.resolveCloudUrl(cover)
  for (let attempt = 0; attempt < 3; attempt++) {
    await flush()
    cache.advance(4000)
  }
  assert.equal(await waiting, '')
  assert.equal(cache.sdkCalls.length, 2)
  assert.equal(cache.fallbackCalls.length, 1)
  assert.equal(await cache.resolveCloudUrl(cover), url('replacement'))
  hangingFallback.resolve({ [cover]: url('late-fallback') })
  hangingSdk.resolve({ fileList: [found(cover, url('late-sdk'))] })
  await flush()
  assert.equal(cache.peekCachedUrl(cover), url('replacement'))
})

test('启动期间联网恢复并刷新同一会话，媒体调用跨 SDK 和兜底超时仍共享签名', async () => {
  const firstBoot = deferred()
  const firstSdk = deferred()
  const fallback = deferred()
  const retry = deferred()
  const calls = []
  const session = { ...readyData(), coupleId: ready.coupleId }
  const storage = new Map([[sessionKey, session], [storageKey, JSON.stringify({
    owner: '["user-a","space-a","A"]',
    entries: { [cover]: { url: url('persisted-cover'), expires: startTime + ttl } },
  })]])
  let bootstrapCalls = 0
  const cache = mount({
    storage,
    sdk: (_ids, count) => count === 1 ? firstSdk.promise : retry.promise,
    callFunction(action, payload) {
      calls.push([action, payload.coupleId, Array.from(payload.fileIDs ?? [])])
      if (action === 'resolveMediaUrls') return fallback.promise
      assert.equal(action, 'bootstrap')
      bootstrapCalls++
      if (bootstrapCalls === 1) return firstBoot.promise
      if (bootstrapCalls === 2) throw new Error('offline')
      return success(readyData())
    },
  })
  cache.app.onLaunch({})
  const original = cache.resolveCloudUrls([avatar, cover])
  assert.equal(cache.sessions.getSession(), session)
  cache.reconnect()
  firstBoot.reject(new Error('offline'))
  await flush()
  cache.advance(400)
  await cache.app.waitBoot()
  assert.notEqual(cache.sessions.getSession(), session)
  assert.equal(bootstrapCalls, 3)
  const afterRecovery = cache.resolveCloudUrl(avatar)
  assert.equal(await cache.resolveCloudUrl(cover), url('persisted-cover'))
  assert.deepEqual(cache.sdkCalls, [[avatar]])

  cache.advance(3600)
  await flush()
  const duringFallback = cache.resolveCloudUrl(avatar)
  assert.deepEqual(calls.filter(call => call[0] === 'resolveMediaUrls'), [['resolveMediaUrls', 'space-a', [avatar]]])
  cache.advance(4000)
  await flush()
  const duringRetry = cache.resolveCloudUrls([avatar, cover])
  assert.deepEqual(cache.sdkCalls, [[avatar], [avatar]])
  firstSdk.resolve({ fileList: [found(avatar, url('late-sdk'))] })
  fallback.resolve(success({ [avatar]: url('late-fallback') }))
  await flush()
  assert.equal(cache.peekCachedUrl(avatar), '')

  const recovered = url('recovered')
  retry.resolve({ fileList: [found(avatar, recovered)] })
  assert.deepEqual({ ...await original }, { [avatar]: recovered, [cover]: url('persisted-cover') })
  assert.deepEqual(await Promise.all([afterRecovery, duringFallback]), [recovered, recovered])
  assert.deepEqual({ ...await duringRetry }, { [avatar]: recovered, [cover]: url('persisted-cover') })
  cache.advance(5000)
  assert.equal(storedEntries(storage)[avatar].url, recovered)
  assert.equal(storedEntries(storage)[cover].url, url('persisted-cover'))
  assert.deepEqual(cache.sdkCalls, [[avatar], [avatar]])
})

test('真实会话 generation 经 A→B→A 后，旧 SDK、兜底和重试的并行等待全部结束', async () => {
  const replies = Array.from({ length: 3 }, deferred)
  let identity = ready
  const replacement = deferred()
  let newGeneration = false
  const cache = mount({
    sdk(ids, count) {
      if (newGeneration) return replacement.promise
      if (ids[0] === avatar) return replies[0].promise
      if (ids[0] === video && count > 3) return replies[2].promise
      return { fileList: [] }
    },
    callFunction(action, payload) {
      if (action === 'bootstrap') return success(readyData(identity))
      assert.equal(action, 'resolveMediaUrls')
      assert.equal(payload.coupleId, 'space-a')
      return payload.fileIDs[0] === cover ? replies[1].promise : success({})
    },
  })
  cache.app.onLaunch({})
  await cache.app.waitBoot()
  const captured = cache.sessions.captureCoupleWriteSession()
  const old = []
  for (const id of [avatar, cover, video]) {
    old.push(cache.resolveCloudUrl(id))
    await flush()
  }
  assert.deepEqual(cache.sdkCalls, [[avatar], [cover], [video], [video]])
  identity = { ...ready, coupleId: 'space-b' }
  await cache.sessions.bootstrapSession()
  identity = ready
  await cache.sessions.bootstrapSession()
  assert.equal(captured.getCurrent(), null)

  newGeneration = true
  const current = cache.resolveCloudUrls([avatar, cover, video])
  const joined = cache.resolveCloudUrl(video)
  assert.deepEqual(await Promise.all(old), ['', '', ''])
  replies[0].resolve({ fileList: [found(avatar, url('old-sdk'))] })
  replies[1].resolve(success({ [cover]: url('old-fallback') }))
  replies[2].resolve({ fileList: [found(video, url('old-retry'))] })
  await flush()
  assert.deepEqual([avatar, cover, video].map(id => cache.peekCachedUrl(id)), ['', '', ''])
  assert.deepEqual(cache.sdkCalls, [[avatar], [cover], [video], [video], [avatar, cover, video]])

  const link = url('current')
  replacement.resolve({ fileList: [avatar, cover, video].map(id => found(id, link)) })
  assert.deepEqual({ ...await current }, { [avatar]: link, [cover]: link, [video]: link })
  assert.equal(await joined, link)
  cache.advance(5000)
  assert.deepEqual(storedEntries(cache.storage), Object.fromEntries(
    [avatar, cover, video].map(id => [id, { url: link, expires: startTime + ttl }]),
  ))
})

test('#28 only a failed or unsigned derivative resolves the original for that component', async () => {
  const module = compile('components/thumbnail-image/thumbnail-image.ts')
  const originalA = 'cloud://mock/moments/space-a/a.jpg'
  const originalB = 'cloud://mock/moments/space-a/b.jpg'
  const derived = url('shared-derivative')
  const signing = [], thumbnails = []
  const replyA = deferred()
  let definition
  vm.runInNewContext(module.source, {
    exports: {}, Component: value => { definition = value },
    require: () => ({
      requestThumbnail(source) {
        thumbnails.push(source)
        return { result: Promise.resolve(''), cancel() {} }
      },
      invalidateThumbnail() {}, retainThumbnailDisplay: () => () => {}, peekCachedUrl: () => '',
      toDisplayUrl(id) { signing.push(id); return id === originalA ? replyA.promise : Promise.resolve(url('original-b')) },
    }),
  }, { filename: module.filename })
  function component(src, original, stored = true) {
    const errors = []
    let observe
    const instance = {
      ...definition.methods, errors, data: { ...definition.data }, properties: { src, original, stored, maxEdge: 480 },
      setData(update, callback) { Object.assign(this.data, update); callback?.() },
      createIntersectionObserver() {
        return { relativeToViewport() { return this }, observe(_selector, callback) { observe = callback }, disconnect() {} }
      },
      triggerEvent(event) { errors.push(event) },
      native(handler) {
        this[handler]({ currentTarget: { dataset: { path: this.data.displaySrc, attempt: this.data.imageAttempt } } })
      },
    }
    definition.lifetimes.ready.call(instance)
    instance.show = () => observe({ intersectionRatio: 1 })
    return instance
  }
  const first = component(derived, originalA)
  const second = component(derived, originalB)
  first.show()
  second.show()
  second.native('onImageLoad')
  assert.equal(second.data.status, 'ready')
  assert.deepEqual(signing, [])

  first.native('onImageError')
  assert.deepEqual(signing, [originalA])
  assert.deepEqual(first.errors, [])
  first.properties.original = originalB
  definition.observers.original.call(first)
  replyA.resolve(url('stale-a'))
  await flush()
  assert.equal(first.data.displaySrc, derived)
  first.native('onImageError')
  await flush()
  assert.equal(first.data.displaySrc, url('original-b'))
  first.native('onImageLoad')
  assert.equal(first.data.status, 'ready')
  assert.equal(second.data.displaySrc, derived)

  const unsigned = component(originalB, originalB, false)
  assert.deepEqual(signing, [originalA, originalB])
  unsigned.show()
  await flush()
  assert.equal(unsigned.data.displaySrc, url('original-b'))
  unsigned.native('onImageError')
  assert.deepEqual(unsigned.errors, ['error'])
  assert.deepEqual(thumbnails, [originalB], 'only the unsigned source requests a derivative')
  assert.deepEqual(signing, [originalA, originalB, originalB])
})

test('#100 云侧签名首批挂起仍处理后续文件并只返回各批自己的结果', async () => {
  const source = fs.readFileSync(path.resolve(__dirname, '../cloudfunctions/ours/index.js'), 'utf8')
  const start = source.indexOf('async function resolveFileUrls(')
  const end = source.indexOf('\nconst MEDIA_FILTER_FIELDS', start)
  const first = deferred()
  const timers = new Set()
  const calls = []
  const ids = Array.from({ length: 201 }, (_, index) => `cloud://server/file-${index}`)
  const resolveFileUrls = vm.runInNewContext(`${source.slice(start, end)}\nresolveFileUrls`, {
    cloud: {
      async getTempFileURL({ fileList }) {
        calls.push(Array.from(fileList))
        if (fileList[0] === ids[0]) return first.promise
        return { fileList: [...fileList.map(id => found(id, url(id))), found(ids[0], url('out-of-batch'))] }
      },
    },
    setTimeout(run, delay) {
      assert.equal(delay, 3000)
      timers.add(run)
      return run
    },
    clearTimeout: run => timers.delete(run),
  })
  const pending = resolveFileUrls([...ids, ids[50]], 3000)
  assert.equal(calls.length, 4)
  await flush()
  assert.equal(calls.length, 5)
  assert.deepEqual(calls.flat(), ids)
  assert.equal(timers.size, 1)
  for (const timer of timers) timer()
  const result = await pending
  assert.deepEqual(Object.keys(result), ids.slice(50))
  first.resolve({ fileList: [found(ids[0], url('late'))] })
  await flush()
  assert.equal(result[ids[0]], undefined)
})

test('P6 256 项容量淘汰走 5 秒防抖合并写，坏链主动失效与切账号仍及时生效', async () => {
  const ids = Array.from({ length: 256 }, (_, index) => `cloud://mock/p6-${index}`)
  const newcomer = 'cloud://mock/p6-newcomer'
  const cache = mount({ sdk: batch => ({ fileList: batch.map(id => found(id, url(id))) }) })
  await cache.resolveCloudUrls(ids)
  assert.equal(cache.storageWrites.length, 0)
  cache.advance(5000)
  assert.equal(cache.storageWrites.length, 1)
  assert.equal(await cache.resolveCloudUrl(newcomer), url(newcomer))
  assert.equal(cache.peekCachedUrl(ids[0]), '', '内存中已按 LRU 淘汰最久未用项')
  assert.equal(cache.storageWrites.length, 1, '容量 LRU 淘汰不再绕过防抖立刻同步 JSON.stringify 落盘')
  cache.advance(5000)
  assert.equal(cache.storageWrites.length, 2, '5 秒防抖到期后合并写入淘汰结果')
  cache.invalidateCachedUrl(ids[1])
  assert.equal(cache.peekCachedUrl(ids[1]), '')
  assert.equal(cache.storageWrites.length, 3, '坏链主动失效仍立即清理持久缓存')
  cache.setSession({ ...ready, openid: 'user-b' })
  assert.equal(cache.peekCachedUrl(newcomer), '', '切换账号后立即隔离缓存')
})

// The standard cache check also runs the T3:B1 signing regressions.
require('./verify-t3-b1-signing.cjs')
