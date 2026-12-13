const assert = require('node:assert/strict')
const { readFileSync } = require('node:fs')
const { join } = require('node:path')
const test = require('node:test')
const vm = require('node:vm')
const ts = require('typescript')

const directory = join(__dirname, '../miniprogram')
const read = file => readFileSync(join(directory, file), 'utf8')
const current = read('utils/cloud-url-cache.ts')
const before = process.env.OURS_T3_CACHE_BEFORE && readFileSync(process.env.OURS_T3_CACHE_BEFORE, 'utf8')
const clockStart = 1_000_000
const storageKey = 'OURS_URL_CACHE'
const localOriginal = 'wxfile://original.jpg'
const cloudFile = index => `cloud://fixture/file-${index}`
const signed = fileID => `https://media.test/${fileID.split('/').at(-1)}`
const response = (files, maxAge) => ({ fileList: files.map(fileID => ({ fileID, tempFileURL: signed(fileID), status: 0, maxAge })) })
const flush = () => new Promise(resolve => setImmediate(resolve))

function deferred() {
  let resolve, reject
  const promise = new Promise((done, fail) => { resolve = done; reject = fail })
  return { promise, resolve, reject }
}

function mount({ source = current, sdk = response, fallback = () => ({}), storage = new Map(), now = clockStart } = {}) {
  let generation = 0
  let session = { status: 'ready', coupleId: 'space-a', openid: 'owner', role: 'A' }
  const calls = []
  let active = 0
  let peak = 0
  let writes = 0
  const timers = new Map()
  let timerId = 0
  async function track(kind, files, request) {
    calls.push({ kind, files: Array.from(files) })
    active++
    peak = Math.max(active, peak)
    try { return await request() } finally { active-- }
  }
  const context = vm.createContext({
    Date: { now: () => now }, getCurrentPages: () => [],
    setTimeout(run, delay) { timers.set(++timerId, { run, at: now + delay }); return timerId },
    clearTimeout(id) { timers.delete(id) },
    wx: {
      getStorageSync: key => storage.get(key),
      setStorageSync(key, data) { writes++; storage.set(key, data) },
      removeStorageSync: key => storage.delete(key),
      cloud: {
        getTempFileURL: ({ fileList }) => track('sdk', fileList, () => sdk(Array.from(fileList))),
        callFunction: ({ name, data: { action, payload } }) => {
          assert.equal(name, 'ours')
          assert.equal(action, 'resolveMediaUrls')
          assert.equal(payload.coupleId, session.coupleId)
          return track('fallback', payload.fileIDs, async () => ({
            result: { ok: true, data: await fallback(Array.from(payload.fileIDs)) },
          }))
        },
      },
    },
  })
  function load(text, dependencies) {
    const exports = {}
    const { outputText } = ts.transpileModule(text, {
      compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.CommonJS },
    })
    vm.runInContext(`(function (exports, require) {\n${outputText}\n})`, context)(exports, id => {
      assert.ok(Object.hasOwn(dependencies, id), id)
      return dependencies[id]
    })
    return exports
  }
  const modules = {
    '../services/session': {
      getSession: () => session,
      captureCoupleWriteSession() {
        const captured = generation
        return { getCurrent: () => generation === captured ? session : null }
      },
    },
    '../services/cloud-api': load(read('services/cloud-api.ts'), {}),
  }
  return {
    ...load(source, modules), storage, calls,
    get now() { return now }, get peak() { return peak }, get active() { return active },
    get timers() { return timers.size }, get writes() { return writes },
    switchSpace() { generation++; session = { ...session, coupleId: 'space-b' } },
    async advance(ms) {
      const end = now + ms
      await flush() // Start the same-tick collector before advancing the fake clock.
      for (;;) {
        const due = [...timers].filter(([, timer]) => timer.at <= end).sort((a, b) => a[1].at - b[1].at)[0]
        if (!due) break
        const [id, timer] = due
        timers.delete(id)
        now = timer.at
        timer.run()
        await flush()
      }
      now = end
      await flush()
    },
  }
}

async function saturation(source) {
  const hanging = deferred()
  const cache = mount({ source, sdk: () => hanging.promise, fallback: () => hanging.promise })
  const ids = Array.from({ length: 201 }, (_, index) => cloudFile(index))
  const first = cache.resolveCloudUrls(ids)
  await flush()
  assert.equal(cache.calls.length, 4)
  cache.switchSpace()
  let settledAt
  const second = cache.resolveCloudUrls([cloudFile('space-b'), localOriginal]).then(result => {
    settledAt = cache.now - clockStart
    return result
  })
  await cache.advance(24_000)
  assert.deepEqual({ ...await first }, {})
  assert.deepEqual({ ...await second }, { [localOriginal]: localOriginal })
  const measured = { peak: cache.peak, requests: cache.calls.length, timers: cache.timers, settledAt }
  hanging.resolve({ fileList: [] })
  await flush()
  return measured
}

test('#66 a stuck queue has a finite budget across space changes and preserves direct original paths', async () => {
  const after = await saturation(current)
  assert.deepEqual(after, { peak: 4, requests: 4, timers: 0, settledAt: 12_000 })
  if (before) {
    const baseline = await saturation(before)
    assert.ok(baseline.peak > after.peak)
    console.log('  synthetic saturation baseline → current', baseline, after)
  }
  const hanging = deferred()
  const hit = cloudFile('cached')
  const storage = new Map([[storageKey, JSON.stringify({
    owner: JSON.stringify(['owner', 'space-a', 'A']),
    entries: { [hit]: { url: signed(hit), expires: clockStart + 60_000 } },
  })]])
  const cache = mount({ sdk: () => hanging.promise, storage })
  const request = cache.resolveCloudUrls(Array.from({ length: 2200 }, (_, index) => cloudFile(index)))
  await flush()
  assert.equal(cache.timers, 4 + 32, 'running and queued batch timers are bounded')
  assert.deepEqual({ ...await cache.resolveCloudUrls([hit, localOriginal]) }, {
    [hit]: signed(hit), [localOriginal]: localOriginal,
  })
  assert.equal(cache.calls.length, 4, 'valid cache hits do not need a physical slot')
  await cache.advance(24_000)
  assert.deepEqual({ ...await request }, {})
  assert.equal(cache.calls.length, 4)
  assert.equal(cache.timers, 0)
  assert.equal(cache.active, 4, 'all physical requests remain pending after the caller deadlines')

  const newProcess = mount({ storage, now: cache.now })
  assert.equal(await newProcess.resolveCloudUrl(hit), signed(hit))
  assert.equal(newProcess.calls.length, 0)
  const freshFile = cloudFile('reentered')
  assert.equal(await newProcess.resolveCloudUrl(freshFile), signed(freshFile))
  assert.equal(newProcess.peak, 1)
  assert.equal(cache.active, 4, 'recreating the cache does not settle the old SDK calls')
  hanging.resolve(response([cloudFile(0)]))
  await flush()
  assert.equal(cache.active, 0)
  assert.equal(cache.peekCachedUrl(cloudFile(0)), '')
})

test('#66 a timed-out physical fallback retains its slot; physical success and failure recover capacity', async () => {
  const missing = cloudFile('fallback')
  const rawFallback = deferred()
  const rawSdk = deferred()
  const cache = mount({
    sdk: ids => ids[0] === missing ? { fileList: [] } : ids[0] === cloudFile('recovery') ? response(ids) : rawSdk.promise,
    fallback: () => rawFallback.promise,
  })
  const first = cache.resolveCloudUrl(missing)
  await flush()
  assert.equal(cache.active, 1)
  assert.equal(cache.calls.at(-1).kind, 'fallback')
  const many = cache.resolveCloudUrls(Array.from({ length: 200 }, (_, index) => cloudFile(index)))
  await cache.advance(12_000)
  assert.equal(await first, '')
  assert.equal(cache.active, 4)
  assert.equal(cache.peak, 4)
  const recovered = cache.resolveCloudUrl(cloudFile('recovery'))
  await flush()
  assert.equal(cache.calls.some(call => call.files.includes(cloudFile('recovery'))), false)
  rawFallback.reject(new Error('SDK failure after logical deadline'))
  assert.equal(await recovered, signed(cloudFile('recovery')))
  assert.equal(cache.active, 3, 'settling the fallback freed just one slot')
  assert.equal(cache.peak, 4)
  rawSdk.resolve({ fileList: [] })
  assert.deepEqual({ ...await many }, {})
  await flush()
  assert.equal(cache.active, 0)
  assert.equal(cache.peekCachedUrl(missing), '')
})

test('#66 ordinary misses keep the successful fallback and one SDK retry', async () => {
  const viaFallback = cloudFile('server')
  const viaRetry = cloudFile('retry')
  const missing = cloudFile('missing')
  let sdkAttempts = 0
  const cache = mount({
    sdk() { return ++sdkAttempts === 1 ? { fileList: [] } : response([viaRetry]) },
    fallback: () => ({ [viaFallback]: signed(viaFallback) }),
  })
  const all = cache.resolveCloudUrls([viaFallback, viaRetry, missing])
  const duplicate = cache.resolveCloudUrl(viaFallback)
  assert.deepEqual({ ...await all }, { [viaFallback]: signed(viaFallback), [viaRetry]: signed(viaRetry) })
  assert.equal(await duplicate, signed(viaFallback))
  assert.deepEqual(cache.calls, [
    { kind: 'sdk', files: [viaFallback, viaRetry, missing] },
    { kind: 'fallback', files: [viaFallback, viaRetry, missing] },
    { kind: 'sdk', files: [viaRetry, missing] },
  ])
})

test('#66 invalidation cancels unused queued work without freeing any running request', async () => {
  const running = deferred()
  const cache = mount({ sdk: () => running.promise })
  const ids = Array.from({ length: 201 }, (_, index) => cloudFile(index))
  const pending = cache.resolveCloudUrls(ids)
  const shared = cache.resolveCloudUrl(ids[200])
  await flush()
  assert.equal(cache.calls.length, 4)
  assert.equal(cache.timers, 5)
  cache.invalidateCachedUrl(ids[200])
  assert.equal(await shared, '')
  assert.equal(cache.timers, 4)
  for (const id of ids.slice(0, 200)) cache.invalidateCachedUrl(id)
  assert.deepEqual({ ...await pending }, {})
  assert.equal(cache.timers, 0)
  assert.equal(cache.active, 4)
  running.resolve(response(ids))
  await flush()
  assert.equal(cache.calls.length, 4)
  assert.equal(cache.peekCachedUrl(ids[0]), '')
})

test('#66 capacity, throttling and invalidation survive a fresh app process', async () => {
  const ids = Array.from({ length: 256 }, (_, index) => cloudFile(index))
  const expiresSoon = cloudFile('expires')
  const newcomer = cloudFile('new')
  const cache = mount({ sdk: files => response(files, files[0] === expiresSoon ? 31 : undefined) })
  assert.equal(Object.keys(await cache.resolveCloudUrls(ids)).length, 256)
  assert.equal(cache.writes, 0)
  await cache.advance(5000)
  assert.equal(cache.writes, 1)
  assert.equal(cache.peekCachedUrl(ids[0]), signed(ids[0]))
  assert.equal(await cache.resolveCloudUrl(newcomer), signed(newcomer))
  assert.equal(cache.peekCachedUrl(ids[1]), '')
  assert.equal(cache.writes, 1, 'persisted eviction defers disk write until the next debounced flush')
  cache.invalidateCachedUrl(ids[2])
  assert.equal(await cache.resolveCloudUrl(expiresSoon), signed(expiresSoon))
  await cache.advance(5000)
  assert.equal(cache.writes, 3)
  const persisted = JSON.parse(cache.storage.get(storageKey)).entries
  assert.ok(Object.keys(persisted).length <= 256)
  assert.equal(persisted[expiresSoon], undefined)
  const restarted = mount({ storage: cache.storage, now: cache.now })
  for (const id of [ids[1], ids[2], expiresSoon]) assert.equal(restarted.peekCachedUrl(id), '')
  assert.equal(restarted.peekCachedUrl(ids[0]), signed(ids[0]))
  assert.equal(restarted.peekCachedUrl(newcomer), signed(newcomer))
  assert.equal(restarted.calls.length, 0)

  const legacyDisk = new Map(cache.storage)
  const snapshot = JSON.parse(legacyDisk.get(storageKey))
  snapshot.entries[expiresSoon] = { url: signed(expiresSoon), expires: cache.now - 1 }
  legacyDisk.set(storageKey, JSON.stringify(snapshot))
  const cold = mount({ storage: legacyDisk, now: cache.now })
  assert.equal(cold.peekCachedUrl(expiresSoon), '')
  assert.equal(JSON.parse(legacyDisk.get(storageKey)).entries[expiresSoon], undefined)
})
