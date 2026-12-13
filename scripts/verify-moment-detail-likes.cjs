const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const test = require('node:test')
const vm = require('node:vm')
const ts = require('typescript')
const { loadCuratedSheet } = require('./curated-sheet-fixture.cjs')

const source = ts.transpileModule(
  fs.readFileSync(path.join(__dirname, '../miniprogram/pages/moment-detail/moment-detail.ts'), 'utf8'),
  { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } },
).outputText
const flush = () => new Promise(resolve => setImmediate(resolve))
const likes = (likedByB, count) => ({ likedByA: !likedByB && count > 0, likedByB, count })
const neighbors = (prevId = null, nextId = null) => ({ prevId, nextId, index: prevId ? 2 : 1, total: 2 })

function mount({ readMoment } = {}) {
  let page
  let staleMarks = 0
  const requests = []
  const toasts = []
  const patches = []
  const timers = new Map()
  const haptics = []
  const hold = (action, ...args) => new Promise((resolve, reject) => {
    requests.push({ action, args, resolve, reject })
  })
  const modules = {
    '../../app': { getAppInstance: () => ({ waitBoot: async () => {} }) },
    '../../services/page-boot': { ensureCloudReadyState: async () => 'ready' },
    '../../services/session': {},
    '../../utils/haptics': { lightHaptic() { haptics.push('light') }, mediumHaptic() { haptics.push('medium') } },
    '../../services/theme': { getThemeStyle: () => '', syncTheme() {} },
    '../../services/store': {
      getIdentity: () => ({ role: 'B' }),
      getMoment: readMoment || (async id => ({ id, images: [], authorRole: 'A', createdAt: Date.now() })),
      commentDraftKey: id => `comment:${id}`,
      listCommentsPage: async () => ({ items: [], nextCursor: null }),
      getMomentLikes: id => hold('read likes', id),
      getMomentNeighbors: id => hold('read neighbors', id),
      setMomentLike: (id, liked) => hold('write like', id, liked),
    },
    '../../services/format': { formatSlate: () => ({ md: '', dow: '' }) },
    '../../utils/moment-time': {
      momentDateOf: moment => moment.momentDate || new Date(moment.createdAt + 8 * 3600000).toISOString().slice(0, 10),
      momentDisplayAt: moment => moment.createdAt,
    },
    '../../utils/tags': { tagLabel: () => '' },
    '../../services/moments-list-state': { markMomentsListStale() { staleMarks++ }, followMomentEdits: () => () => {} },
    '../../utils/cloud-url-cache': {},
  }
  modules['./detail-store'] = modules['../../services/store']
  vm.runInNewContext(source, {
    require(id) {
      if (id === '../../utils/curated-sheet') return loadCuratedSheet({})
      assert.ok(modules[id], `Unexpected dependency ${id}`)
      return modules[id]
    },
    exports: {}, Error,
    setTimeout(callback, delay) {
      const timer = Symbol()
      timers.set(timer, { callback, delay })
      return timer
    },
    clearTimeout(timer) { timers.delete(timer) },
    wx: { getStorageSync() {}, vibrateShort() {}, showToast({ title }) { toasts.push(title) } },
    Page(definition) { page = definition },
  })
  page.setData = patch => { patches.push(patch); Object.assign(page.data, patch) }
  const take = (action, ...args) => {
    const request = requests.shift()
    assert.equal(request?.action, action)
    assert.deepEqual(request.args, args)
    return request
  }
  const read = async id => {
    await flush()
    return { likes: take('read likes', id), neighbors: take('read neighbors', id) }
  }
  const finishRead = async (opening, id, snapshot, adjacent) => {
    const pending = await read(id)
    pending.likes.resolve(snapshot)
    pending.neighbors.resolve(adjacent ?? neighbors())
    await opening
  }
  const expectLike = (liked, count, liking = false) => {
    assert.deepEqual([page.data.liked, page.data.likeCount, page.data.liking], [liked, count, liking])
  }
  return { page, read, take, finishRead, expectLike, requests, patches, toasts, timers, haptics, staleMarks: () => staleMarks }
}

test('双人点赞快照显示共鸣静态章，取消点赞不会触发微光', async () => {
  const { page, take, finishRead, haptics, timers } = mount()
  await finishRead(page.onLoad({ id: 'a' }), 'a', { likedByA: true, likedByB: true, count: 2 })
  assert.equal(page.data.likeEcho, '彼此都喜欢')
  assert.equal(page.data.mutualLikeGlow, false)
  const writing = page.onToggleLike()
  take('write like', 'a', false).resolve({ likedByA: true, likedByB: false, count: 1 })
  await writing
  assert.notEqual(page.data.likeEcho, '彼此都喜欢')
  assert.deepEqual(haptics, [])
  assert.equal(timers.size, 0)
})

test('先亮心，可信双赞回执后才出现一次 550ms 共鸣', async () => {
  const { page, take, finishRead, haptics, timers } = mount()
  await finishRead(page.onLoad({ id: 'a' }), 'a', { likedByA: true, likedByB: false, count: 1 })
  const writing = page.onToggleLike()
  assert.equal(page.data.liked, true)
  assert.notEqual(page.data.likeEcho, '彼此都喜欢')
  assert.equal(page.data.mutualLikeGlow, false)
  assert.deepEqual(haptics, ['light'])
  assert.equal(timers.size, 0)
  take('write like', 'a', true).resolve({ likedByA: true, likedByB: true, count: 2 })
  await writing
  const pending = page.mutualLikeTimer
  const beat = timers.get(pending)
  assert.ok(beat.delay > 0 && beat.delay <= 270)
  timers.delete(pending)
  beat.callback()
  assert.equal(page.data.mutualLikeGlow, true)
  assert.deepEqual(haptics, ['light', 'medium'])
  const glow = timers.get(page.mutualLikeTimer)
  assert.equal(glow.delay, 550)
  glow.callback()
  assert.equal(page.data.mutualLikeGlow, false)
  assert.equal(page.data.likeEcho, '彼此都喜欢')
  assert.equal(timers.size, 0)
})

test('不完整、矛盾或单方回执不触发共鸣，撤销或隐藏取消第二拍', async () => {
  for (const mode of ['incomplete', 'invalid', 'single', 'undo', 'hide']) {
    const { page, take, finishRead, haptics, timers } = mount()
    await finishRead(page.onLoad({ id: 'a' }), 'a', { likedByA: false, likedByB: false, count: 0 })
    const writing = page.onToggleLike()
    take('write like', 'a', true).resolve({ likedByA: mode !== 'single', likedByB: true,
      count: mode === 'invalid' || mode === 'single' ? 1 : 2, summaryUnavailable: mode === 'incomplete' })
    await writing
    if (mode === 'undo' || mode === 'hide') {
      const beat = timers.get(page.mutualLikeTimer)
      assert.ok(beat)
      if (mode === 'undo') {
        const undo = page.onToggleLike()
        take('write like', 'a', false).resolve({ likedByA: true, likedByB: false, count: 1 })
        await undo
        assert.equal(page.data.likePopRevision, -1)
      } else page.onHide()
      beat.callback()
    }
    assert.equal(page.data.mutualLikeGlow, false)
    assert.equal(timers.size, 0)
    assert.deepEqual(haptics, ['light'])
  }
})

test('微光随失败回滚、后台隐藏和卸载清理，迟到回执不会补触发', async () => {
  for (const exit of ['reject', 'onHide', 'onUnload']) {
    const { page, take, finishRead, haptics, timers } = mount()
    await finishRead(page.onLoad({ id: 'a' }), 'a', { likedByA: true, likedByB: false, count: 1 })
    const writing = page.onToggleLike()
    const request = take('write like', 'a', true)
    const timer = page.mutualLikeTimer
    assert.equal(timers.size, 0)
    if (exit === 'reject') request.reject(Object.assign(new Error('操作失败'), { business: true }))
    else {
      page[exit]()
      assert.equal(timers.has(timer), false)
      request.resolve({ likedByA: true, likedByB: true, count: 2 })
    }
    await writing
    assert.equal(page.data.mutualLikeGlow, false)
    assert.equal(timers.has(timer), false)
    assert.deepEqual(haptics, ['light'])
    if (exit === 'reject') assert.notEqual(page.data.likeEcho, '彼此都喜欢')
  }
})

test('an older read cannot overwrite a successful like while neighbors are still loading', async () => {
  const { page, read, take, expectLike, staleMarks } = mount()
  const opening = page.onLoad({ id: 'a' })
  const pending = await read('a')
  pending.likes.resolve(likes(false, 0))
  await flush()

  const writing = page.onToggleLike()
  expectLike(true, 1, true)
  take('write like', 'a', true).resolve(likes(true, 2))
  await writing
  expectLike(true, 2)

  pending.neighbors.resolve(neighbors(null, 'b'))
  await opening
  expectLike(true, 2)
  assert.equal(page.data.nextId, 'b')
  assert.equal(staleMarks(), 1)
})

test('same-page return preserves the confirmed baseline and lets a fresh read update it', async () => {
  const { page, read, take, finishRead, expectLike } = mount()
  await finishRead(page.onLoad({ id: 'a' }), 'a', likes(true, 2))
  const returning = page.onShow()
  const pending = await read('a')
  expectLike(true, 2)
  const writing = page.onToggleLike()
  expectLike(false, 1, true)
  take('write like', 'a', false).resolve(likes(false, 1))
  await writing
  pending.likes.resolve(likes(true, 2))
  pending.neighbors.resolve(neighbors())
  await returning
  expectLike(false, 1)

  await finishRead(page.onShow(), 'a', likes(false, 0))
  expectLike(false, 0)
})

test('a same-record refresh keeps the write in flight and supplies rollback on failure', async () => {
  const { page, read, take, finishRead, expectLike, requests, toasts, staleMarks } = mount()
  await finishRead(page.onLoad({ id: 'a' }), 'a', likes(false, 0))
  const writing = page.onToggleLike()
  const write = take('write like', 'a', true)
  const returning = page.onShow()
  const pending = await read('a')
  await page.onToggleLike()
  assert.equal(requests.length, 0)
  pending.likes.resolve(likes(false, 1))
  pending.neighbors.resolve(neighbors())
  await returning
  expectLike(true, 1, true)

  write.reject(Object.assign(new Error('写入失败'), { business: true }))
  await writing
  expectLike(false, 1)
  assert.deepEqual(toasts, ['写入失败'])
  assert.equal(staleMarks(), 0)
})

test('切回 A 时接续原点赞，期间只写一次且 B 的失败不干扰 A', async () => {
  const { page, read, take, finishRead, expectLike, requests, toasts, staleMarks } = mount()
  await finishRead(page.onLoad({ id: 'a' }), 'a', likes(false, 0), neighbors(null, 'b'))
  const writingA = page.onToggleLike()
  const writeA = take('write like', 'a', true)
  await finishRead(page.goNeighbor('next'), 'b', likes(false, 1), neighbors('a'))
  expectLike(false, 1)
  const writingB = page.onToggleLike()
  const writeB = take('write like', 'b', true)
  await finishRead(page.goNeighbor('prev'), 'a', likes(false, 0), neighbors(null, 'b'))
  void page.onToggleLike()
  assert.equal(requests.length, 0)
  expectLike(true, 1, true)

  writeB.reject(new Error('旧页面的写入失败'))
  await flush()
  take('read likes', 'b').reject(new Error('回查也失败'))
  await writingB
  expectLike(true, 1, true)
  writeA.resolve(likes(true, 2))
  await writingA
  expectLike(true, 2)
  assert.deepEqual(toasts, [])
  assert.equal(staleMarks(), 2)

  const cancelling = page.onToggleLike()
  take('write like', 'a', false).resolve(likes(false, 1))
  await cancelling
  expectLike(false, 1)
  assert.equal(staleMarks(), 3)
})

test('第461批 相邻读取期间旧点赞不写，失败后仍可原位点赞', async () => {
  let rejectNeighbor
  const { page, take, finishRead, expectLike, requests } = mount({
    readMoment: async id => id === 'b'
      ? new Promise((resolve, reject) => { rejectNeighbor = reject })
      : { id, images: [], authorRole: 'A', createdAt: Date.now() },
  })
  await finishRead(page.onLoad({ id: 'a' }), 'a', likes(false, 1), neighbors(null, 'b'))
  const event = { currentTarget: { dataset: { momentRevision: page.data.neighborMomentRevision } } }
  const paging = page.goNeighbor('next')
  void page.onToggleLike(event)
  assert.deepEqual(requests.map(request => request.action), [], '相邻读取期间不能写上一条')
  expectLike(false, 1)
  rejectNeighbor(new Error('offline'))
  await paging
  const writing = page.onToggleLike(event)
  take('write like', 'a', true).resolve(likes(true, 2))
  await writing
  expectLike(true, 2)
})

test('刷新点赞失败后，完整写入回执清除已解决的重试提示', async () => {
  const { page, read, take, finishRead, expectLike, requests } = mount()
  await finishRead(page.onLoad({ id: 'a' }), 'a', likes(false, 0))
  const returning = page.onShow()
  const pending = await read('a')
  pending.likes.reject(new Error('点赞读取失败'))
  pending.neighbors.resolve(neighbors())
  await returning
  assert.match(page.data.interactionError, /点此重试/)

  const writing = page.onToggleLike()
  take('write like', 'a', true).resolve(likes(true, 2))
  await writing
  expectLike(true, 2)
  assert.equal(page.data.interactionError, '')
  void page.onRetryInteractions()
  assert.equal(requests.length, 0)
})

test('完整点赞回执后仍可单独重试相邻记录读取', async () => {
  const { page, read, take, finishRead, expectLike, requests } = mount()
  await finishRead(page.onLoad({ id: 'a' }), 'a', likes(false, 0))
  const returning = page.onShow()
  const pending = await read('a')
  pending.likes.reject(new Error('点赞读取失败'))
  pending.neighbors.reject(new Error('相邻记录读取失败'))
  await returning

  const writing = page.onToggleLike()
  take('write like', 'a', true).resolve(likes(true, 2))
  await writing
  assert.match(page.data.interactionError, /点此重试/)

  const retry = page.onRetryInteractions()
  take('read neighbors', 'a').resolve(neighbors(null, 'b'))
  await retry
  assert.equal(requests.length, 0)
  assert.equal(page.data.nextId, 'b')
  assert.equal(page.data.interactionError, '')
  expectLike(true, 2)
})

for (const succeeds of [true, false]) {
  test(`unload discards a delayed read and a ${succeeds ? 'successful' : 'failed'} write's page callbacks`, async () => {
    const { page, read, take, finishRead, expectLike, patches, toasts, staleMarks } = mount()
    const opening = page.onLoad({ id: 'a' })
    const pending = await read('a')
    pending.likes.resolve(likes(false, 0))
    await flush()
    const writing = page.onToggleLike()
    const write = take('write like', 'a', true)
    page.onUnload()
    const patchCount = patches.length

    pending.neighbors.resolve(neighbors(null, 'b'))
    if (succeeds) write.resolve(likes(true, 2))
    else {
      write.reject(new Error('页面已卸载'))
      await flush()
      take('read likes', 'a').resolve(likes(true, 2))
    }
    await Promise.all([opening, writing])
    assert.equal(patches.length, patchCount)
    assert.deepEqual(toasts, [])
    assert.equal(staleMarks(), 1)

    await finishRead(page.onLoad({ id: 'a' }), 'a', likes(true, 1))
    expectLike(true, 1)
  })
}


test('#30 回查失败后，连续点击只读状态，成功后才能再写', async () => {
  const { page, take, finishRead, expectLike, requests } = mount()
  await finishRead(page.onLoad({ id: 'a' }), 'a', likes(false, 0))
  const writing = page.onToggleLike()
  take('write like', 'a', true).reject(new Error('回执丢失'))
  await flush()
  const checking = take('read likes', 'a')
  await page.onToggleLike()
  assert.equal(requests.length, 0)
  checking.reject(new Error('回查失败'))
  await writing
  assert.match(page.data.interactionError, /未确认/)
  assert.equal(page.data.likeUnavailable, true)
  const confirming = page.onToggleLike()
  const read = take('read likes', 'a')
  await page.onToggleLike()
  assert.equal(requests.length, 0)
  read.resolve(likes(true, 2))
  await confirming
  expectLike(true, 2)
  assert.equal(page.data.interactionError, '')
})

test('首次点赞读取失败只重试失败项，已加载的相邻记录不丢失', async () => {
  const { page, read, take, requests, expectLike } = mount()
  const opening = page.onLoad({ id: 'a' })
  const pending = await read('a')
  pending.likes.reject(new Error('点赞读取失败'))
  await flush()
  assert.equal(page.data.likeUnavailable, true)
  assert.match(page.data.interactionError, /点此重试/)
  await page.onToggleLike()
  assert.equal(requests.length, 0)
  pending.neighbors.resolve(neighbors(null, 'b'))
  await opening
  assert.equal(page.data.nextId, 'b')
  const template = fs.readFileSync(path.join(__dirname, '../miniprogram/pages/moment-detail/moment-detail.wxml'), 'utf8')
  const binding = template.match(/wx:if="{{interactionError}}"[^>]*bindtap="([^"]+)"/)[1]
  const itemBeforeRetry = page.data.item
  const retry = page[binding]()
  await page[binding]()
  assert.equal(requests.length, 1)
  assert.equal(page.data.likeUnavailable, true)
  take('read likes', 'a').resolve(likes(true, 2))
  await retry
  expectLike(true, 2)
  assert.equal(page.data.likeUnavailable, false)
  assert.equal(page.data.interactionError, '')
  assert.equal(page.data.nextId, 'b')
  assert.equal(page.data.item, itemBeforeRetry)
  const write = page.onToggleLike()
  take('write like', 'a', false).resolve(likes(false, 1))
  await write
  expectLike(false, 1)
})


test('详情首次读取点赞期间提示等待，确认前不写入', async () => {
  const { page, read, take, requests, expectLike, toasts } = mount()
  const opening = page.onLoad({ id: 'a' })
  const pending = await read('a')
  assert.equal(page.data.likeUnavailable, true)
  await page.onToggleLike()
  assert.equal(requests.length, 0)
  assert.deepEqual(toasts, ['正在读取点赞状态'])
  pending.likes.resolve(likes(true, 2))
  pending.neighbors.resolve(neighbors())
  await opening
  const cancel = page.onToggleLike()
  take('write like', 'a', false).resolve(likes(false, 1))
  await cancel
  expectLike(false, 1)
})

test('详情取消点赞已提交时保留另一人的计数，并单独重试统计', async () => {
  const { page, take, finishRead, expectLike, toasts, staleMarks } = mount()
  await finishRead(page.onLoad({ id: 'a' }), 'a', likes(true, 2))
  const writing = page.onToggleLike()
  take('write like', 'a', false).resolve({ ...likes(false, 0), summaryUnavailable: true })
  await writing
  expectLike(false, 1)
  assert.equal(staleMarks(), 1)
  take('read likes', 'a').reject(new Error('统计暂不可用'))
  await flush()
  assert.equal(page.data.likeUnavailable, false)
  assert.match(page.data.interactionError, /点此重试/)
  const retry = page.onRetryInteractions()
  take('read likes', 'a').resolve(likes(false, 0))
  await retry
  expectLike(false, 0)
  assert.deepEqual(toasts, [])
})

function captureTap(page, handler) {
  const template = fs.readFileSync(path.join(__dirname, '../miniprogram/pages/moment-detail/moment-detail.wxml'), 'utf8')
  const control = template.match(new RegExp(`<[^>]+bindtap="${handler}"[^>]*>`, 'g')).at(-1)
  const dataset = Object.fromEntries([...control.matchAll(/data-([\w-]+)="{{(\w+)}}"/g)]
    .map(([, name, field]) => [name.replace(/-([a-z])/g, (_, letter) => letter.toUpperCase()), page.data[field]]))
  return () => page[handler]({ currentTarget: { dataset } })
}

for (const returning of [false, true]) {
  test(`第182轮 ${returning ? 'A→B→A' : 'A→B'} 后的迟到点赞点击失效`, async t => {
    const { page, take, finishRead, expectLike, requests } = mount()
    await finishRead(page.onLoad({ id: 'a' }), 'a', likes(false, 0), neighbors(null, 'b'))
    const staleLike = captureTap(page, 'onToggleLike')
    await finishRead(page.goNeighbor('next'), 'b', likes(false, 0), neighbors('a'))
    if (returning) await finishRead(page.goNeighbor('prev'), 'a', likes(false, 0), neighbors(null, 'b'))
    const moment = returning ? 'a' : 'b'
    const stale = staleLike()
    const result = { moment, writes: requests.map(({ args }) => args), liked: page.data.liked }
    if (requests.length) take('write like', moment, true).resolve(likes(true, 1))
    await stale
    t.diagnostic(JSON.stringify(result))
    assert.deepEqual(result, { moment, writes: [], liked: false })
    const current = captureTap(page, 'onToggleLike')()
    take('write like', moment, true).resolve(likes(true, 1))
    await current
    expectLike(true, 1)
  })
}

test('第182轮 切到 B 后，A 的点赞重试不能消耗 B 的失败状态', async t => {
  const { page, read, take, requests, expectLike } = mount()
  const openWithFailure = async (opening, id, adjacent) => {
    const pending = await read(id)
    pending.likes.reject(new Error('合成读取中断'))
    pending.neighbors.resolve(adjacent)
    await opening
  }
  await openWithFailure(page.onLoad({ id: 'a' }), 'a', neighbors(null, 'b'))
  const staleRetry = captureTap(page, 'onRetryInteractions')
  await openWithFailure(page.goNeighbor('next'), 'b', neighbors('a'))
  const stale = staleRetry()
  const result = { reads: requests.map(({ args }) => args), errorVisible: !!page.data.interactionError }
  if (requests.length) take('read likes', 'b').resolve(likes(false, 0))
  await stale
  t.diagnostic(JSON.stringify(result))
  assert.deepEqual(result, { reads: [], errorVisible: true })
  const current = captureTap(page, 'onRetryInteractions')()
  take('read likes', 'b').resolve(likes(true, 1))
  await current
  expectLike(true, 1)
  assert.equal(page.data.prevId, 'a')
})
