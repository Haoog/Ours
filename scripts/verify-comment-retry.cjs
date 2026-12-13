const assert = require('node:assert/strict')
const { createHash } = require('node:crypto')
const { execFileSync } = require('node:child_process')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const test = require('node:test')
const vm = require('node:vm')
const ts = require('typescript')
const { loadCuratedSheet } = require('./curated-sheet-fixture.cjs')

const read = file => fs.readFileSync(path.join(__dirname, '..', file), 'utf8')
const loadTS = file => ts.transpileModule(read(file), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText
const source = {
  server: read('cloudfunctions/ours/index.js'),
  page: loadTS('miniprogram/pages/moment-detail/moment-detail.ts'),
  store: loadTS('miniprogram/services/store.ts'),
  detailStore: loadTS('miniprogram/pages/moment-detail/detail-store.ts'),
  truncateText: loadTS('miniprogram/utils/truncate-text.ts'),
  urlCache: loadTS('miniprogram/utils/cloud-url-cache.ts'),
  cloud: loadTS('miniprogram/services/cloud-api.ts'),
  template: read('miniprogram/pages/moment-detail/moment-detail.wxml'),
}
const once = 'addCommentOnce'
const payload = { coupleId: 'space', momentId: 'first', content: '你好', requestId: 'request_123' }

function deferred() {
  let resolve
  const promise = new Promise(done => { resolve = done })
  return { promise, resolve }
}

function confirmOriginal(page) {
  return page.onConfirmComment({ currentTarget: { dataset: { requestId: page.data.commentUnconfirmedRequestId } } })
}

function fixture({ realAvatarCache = false, serverSource = source.server } = {}) {
  let rows = {
    couples: {
      space: { memberA: { openid: 'author-a' }, memberB: { openid: 'author-b' } },
      other: { memberA: { openid: 'author-a' } },
    },
    moments: {
      first: { coupleId: 'space', kind: 'post' },
      second: { coupleId: 'space', kind: 'post' },
      system: { coupleId: 'space', kind: 'system' },
      outside: { coupleId: 'other', kind: 'post' },
    },
    moment_comments: {},
  }
  let openid
  let viewer = 'author-a'
  let space = 'space'
  let sessionGeneration = 0
  const storage = new Map()
  const pageQueries = []
  let tail = Promise.resolve()
  let legacyWrites = 0
  let commentWrites = 0
  let now = Date.now()
  const calls = []
  const toasts = []
  const mock = {
    moderate: async () => ({ result: { suggest: 'pass' } }),
    loseCommitAck: false,
    transport: async (event, send) => send(event),
  }
  const compare = (a, b) => a < b ? -1 : a > b ? 1 : 0
  const matches = (row, filter) => Object.entries(filter).every(([key, value]) => {
    if (key === '$and') return value.every(clause => matches(row, clause))
    if (key === '$or') return value.some(clause => matches(row, clause))
    if (value && Object.hasOwn(value, '$gt')) return row[key] > value.$gt
    return row[key] === value
  })
  const collection = (tables, name, transactional = false) => {
    const table = tables[name]
    assert.ok(table, `Unexpected collection: ${name}`)
    return {
      doc: id => ({
        async get() {
          if (!Object.hasOwn(table, id)) throw new Error('DOCUMENT_NOT_EXIST')
          return { data: structuredClone(table[id]) }
        },
        async remove() { delete table[id] },
        async update({ data }) { Object.assign(table[id], structuredClone(data)) },
        async set({ data }) {
          assert.ok(transactional && name === 'moment_comments')
          table[id] = { ...structuredClone(data), _id: id }
        },
      }),
      async add({ data }) {
        assert.ok(!transactional && name === 'moment_comments')
        const id = `legacy-${++legacyWrites}`
        table[id] = { ...structuredClone(data), _id: id }
        return { _id: id }
      },
      where(filter) {
        const order = []
        const directions = []
        return {
          orderBy(field, direction) {
            assert.ok(direction === 'asc' || direction === 'desc')
            order.push(field)
            directions.push(direction)
            return this
          },
          limit: limit => ({
            async get() {
              if (name === 'moment_comments') pageQueries.push({ order, limit,
                ...(directions.includes('desc') ? { directions } : {}),
              })
              const data = Object.values(table).filter(row => matches(row, filter)).sort((a, b) => {
                for (const [index, field] of order.entries()) {
                  const result = compare(a[field], b[field])
                  if (result) return directions[index] === 'desc' ? -result : result
                }
                return 0
              })
              return { data: structuredClone(data.slice(0, limit)) }
            },
          }),
        }
      },
    }
  }
  const db = {
    collection: name => collection(rows, name),
    command: {
      set: value => value, gt: value => ({ $gt: value }),
      and: parts => ({ $and: parts }), or: parts => ({ $or: parts }),
    },
    runTransaction(run) {
      const result = tail.then(async () => {
        const staged = structuredClone(rows)
        const value = await run({ collection: name => collection(staged, name, true) })
        const added = Object.keys(staged.moment_comments).length > Object.keys(rows.moment_comments).length
        rows = staged
        if (added) {
          commentWrites++
          if (mock.loseCommitAck) {
            mock.loseCommitAck = false
            throw new Error('commit acknowledgement lost')
          }
        }
        return value
      })
      tail = result.catch(() => {})
      return result
    },
  }
  const cloud = {
    DYNAMIC_CURRENT_ENV: 'offline-fixture', init() {}, database: () => db,
    getWXContext: () => ({ OPENID: openid }),
    openapi: { security: { msgSecCheck: input => mock.moderate(input) } },
  }
  function run(code, modules, globals) {
    const exports = {}
    vm.runInNewContext(code, {
      exports, Error, console, setTimeout, clearTimeout,
      Date: class extends Date { static now() { return ++now } },
      require: id => {
        if (id === '../../utils/curated-sheet') return loadCuratedSheet(globals?.wx)
        assert.ok(Object.hasOwn(modules, id), `Unexpected module: ${id}`)
        return modules[id]
      },
      ...globals,
    })
    return exports
  }
  const server = run(serverSource, {
    'wx-server-sdk': cloud, crypto: require('node:crypto'), https: {}, util: require('node:util'),
    'node:perf_hooks': require('node:perf_hooks'), 'node:url': require('node:url'),
  })
  const main = async (event, author = 'author-a') => {
    openid = author
    return structuredClone(await server.main(event))
  }
  const avatarSigning = []
  const wx = {
    cloud: { async getTempFileURL({ fileList }) {
      avatarSigning.push([...fileList])
      return { fileList: fileList.map(fileID => ({ fileID, status: 0, tempFileURL: `https://fixture.invalid/${fileID.slice(8)}` })) }
    }, async callFunction({ name, data }) {
      assert.equal(name, 'ours')
      calls.push(structuredClone(data))
      return { result: await mock.transport(data, event => main(event, viewer)) }
    } },
    getStorageSync: key => structuredClone(storage.get(key)),
    setStorageSync: (key, value) => storage.set(key, structuredClone(value)),
    removeStorageSync: key => storage.delete(key),
    showActionSheet(options) {
      if (mock.showActionSheet) return mock.showActionSheet(options)
      options.success({ tapIndex: 0 })
    },
    setClipboardData: options => mock.setClipboardData?.(options),
    showModal(options) {
      mock.confirmDelete = (confirm = true) => options.success({ confirm })
      return mock.showModal?.(options)
    },
    vibrateShort() {}, showToast: toast => toasts.push(toast.title),
    previewImage: options => mock.previewImage?.(options),
    pageScrollTo: options => mock.pageScrollTo?.(options),
  }
  const api = run(source.cloud, {}, { wx, setTimeout: (fn, ms) => setTimeout(fn, ms === 400 ? 0 : ms) })
  const session = {
    coupleId: () => space,
    requireSession() {
      if (mock.signedOut) throw new Error('尚未完成空间初始化')
      return { openid: viewer, coupleId: space }
    },
    getSession: () => ({
      status: 'ready', openid: viewer, coupleId: space, role: viewer === 'author-b' ? 'B' : 'A',
      get couple() { return mock.getCouple?.(space) ?? null },
    }),
    captureCoupleWriteSession() {
      const generation = sessionGeneration
      return {
        coupleId: space, role: session.getSession().role,
        getCurrent: () => generation === sessionGeneration && !mock.signedOut ? session.getSession() : null,
      }
    },
  }
  const store = run(source.store, {
    './cloud-api': api, './session': session, './date': {},
    './upload-cleanup': {}, './media-upload': {}, '../utils/cloud-url-cache': {},
    '../utils/truncate-text': run(source.truncateText, {}),
  })
  const detailStore = run(source.detailStore, {
    '../../services/cloud-api': api, '../../services/session': session,
    '../../services/store': store, '../../utils/cloud-url-cache': {},
  })
  const urlCache = realAvatarCache ? run(source.urlCache, { '../services/session': session }, { wx }) :
    { resolveCloudUrls: async ids => Object.fromEntries(ids.map(id => [id, id])) }
  let defaultDefinition
  function definePage(overrides) {
    let definition
    run(source.page, {
      '../../services/store': {
        ...store, getIdentity: () => ({ openid: viewer, role: viewer === 'author-b' ? 'B' : 'A' }),
        getMoment: async id => {
          await mock.beforeGetMoment?.()
          return { ...rows.moments[id], id, content: '', authorRole: 'A', images: [] }
        },
        getMomentLikes: async () => ({ count: 0 }),
        ...overrides.store,
      },
      './detail-store': {
        ...detailStore, getMomentDetail: undefined, ...overrides.store,
        getMomentNeighbors: async id => id === 'first'
          ? { nextId: 'second', index: 1, total: 2 }
          : { prevId: 'first', index: 2, total: 2 },
      },
      '../../app': { getAppInstance: () => ({ waitBoot: async () => {} }) },
      '../../services/page-boot': { ensureCloudReadyState: async () => mock.signedOut ? 'offline' : 'ready' },
      '../../services/session': session,
      '../../services/format': { formatSlate: () => ({}) },
      '../../utils/moment-time': {
        momentDateOf: moment => moment.momentDate || '0000-00-00', momentDisplayAt: () => 0,
        UNKNOWN_MOMENT_DATE: '0000-00-00',
      },
      '../../utils/tags': { tagLabel: () => '' },
      '../../utils/cloud-url-cache': urlCache,
      '../../services/moments-list-state': overrides.listState ?? { markMomentsListStale() {}, followMomentEdits: () => () => {} },
      '../../utils/haptics': { lightHaptic() {} },
      '../../services/theme': { getThemeStyle: () => '', syncTheme() {} },
    }, { wx, ...overrides.clock, getCurrentPages: () => overrides.stack ?? [], Page: page => { definition = page } })
    return definition
  }
  function mount(overrides = {}) {
    const definition = overrides.store || overrides.listState ? definePage(overrides) :
      (defaultDefinition ??= definePage(overrides))
    const page = {
      ...definition, data: structuredClone(definition.data),
      pendingCommentWrites: new Map(), pendingLikeWrites: new Map(),
    }
    if (overrides.channel) page.getOpenerEventChannel = () => overrides.channel
    page.setData = (patch, rendered) => {
      for (const [key, value] of Object.entries(patch)) {
        const fields = key.replace(/\[(\d+)\]/g, '.$1').split('.')
        const target = fields.slice(0, -1).reduce((obj, field) => obj[field], page.data)
        target[fields.at(-1)] = value
      }
      rendered?.()
    }
    return page
  }
  const page = mount()
  const input = value => page.onCommentInput({ detail: { value } })
  const send = () => page.onSubmitComment()
  return {
    mock, wx, main, api, page, mount, input, send, toasts, calls, pageQueries, avatarSigning,
    setScope(account, coupleId = 'space') {
      if (viewer !== account || space !== coupleId) sessionGeneration++
      viewer = account
      space = coupleId
    },
    seedComment(id, createdAt, momentId = 'first', coupleId = 'space') {
      return rows.moment_comments[id] = { _id: id, createdAt, momentId, coupleId, content: id, authorRole: 'A', authorOpenid: 'author-a' }
    },
    posts: () => calls.filter(call => call.action === once || call.action === 'addComment'),
    comments: () => Object.values(rows.moment_comments),
    writes: () => commentWrites,
  }
}

test('automatic retry after a committed response is lost returns the original comment; a deliberate resend creates another', async () => {
  const f = fixture()
  await f.page.onLoad({ id: 'first' })
  let committed
  f.mock.transport = async (event, send) => {
    const response = await send(event)
    if (event.action === once && !committed) {
      committed = response.data
      throw new Error('response lost after commit')
    }
    if (event.action === once && f.posts().length === 2) assert.deepEqual(response.data, committed)
    return response
  }
  f.input(' 你好 ')
  await Promise.all([f.send(), f.send()])
  const [first, retry] = f.posts()
  assert.deepEqual(retry, first)
  assert.equal(first.action, once)
  assert.equal(f.writes(), 1)
  assert.equal(f.page.data.commentDraft, '')
  assert.equal(f.page.data.comments[0].id, committed.id)
  assert.deepEqual(f.toasts, [])

  f.input('你好')
  await f.send()
  assert.notEqual(f.posts()[2].payload.requestId, first.payload.requestId)
  assert.equal(f.writes(), 2)
  assert.deepEqual(f.comments().map(c => c.content), ['你好', '你好'])
  assert.equal(new Set(Array.from(f.page.data.comments, c => c.id)).size, 2)
})

test('超长留言不进入待确认，旧版本留下的超长请求收到拒绝后保留草稿', async () => {
  const f = fixture()
  const { page } = f
  await page.onLoad({ id: 'first' })
  const content = '🌙'.repeat(501)
  const message = '留言最多 500 个字哦'
  f.input(content)
  await f.send()
  assert.equal(f.posts().length, 0)
  assert.equal(page.data.commentUnconfirmed, false)
  assert.equal(f.toasts.at(-1), message)

  const key = page.commentState.draftKey
  const draft = f.wx.getStorageSync(key)
  f.wx.setStorageSync(key, { ...draft, pending: [{ content, requestId: payload.requestId, attempts: 1 }] })
  page.onUnload()
  const reopened = f.mount()
  await reopened.onLoad({ id: 'first' })
  assert.equal(reopened.data.commentUnconfirmed, true)
  await confirmOriginal(reopened)
  assert.equal(f.posts().length, 1)
  assert.equal(f.writes(), 0)
  assert.equal(reopened.data.commentUnconfirmed, false)
  assert.equal(reopened.data.commentDraft, content)
  assert.equal(reopened.data.commentSendError, message)
  assert.deepEqual(f.wx.getStorageSync(key).pending, [])
  reopened.onUnload()
})

test('manual retry after both responses are lost merges a comment already shown by refresh', async () => {
  const f = fixture()
  await f.page.onLoad({ id: 'first' })
  f.mock.transport = async (event, send) => {
    await send(event)
    throw new Error('response lost')
  }
  f.input('你好')
  await f.send()
  assert.equal(f.posts().length, 2)
  assert.equal(f.page.data.commentDraft, '你好')
  assert.equal(f.writes(), 1)
  f.mock.transport = (event, send) => send(event)
  await f.page.onShow()
  assert.equal(f.page.data.comments.length, 1)
  f.input(' 你好 ')
  await f.send()
  assert.equal(f.posts().length, 3)
  for (const call of f.posts()) assert.deepEqual(call, f.posts()[0])
  assert.equal(f.page.data.comments.length, 1)
  assert.equal(f.page.data.commentDraft, '')
  assert.equal(f.writes(), 1)
})

test('two concurrent dispatches that both miss the initial read converge inside the transaction', async () => {
  const f = fixture()
  const event = { action: once, payload }
  const bothModerating = deferred()
  let arrivals = 0
  f.mock.moderate = async () => {
    if (++arrivals === 2) bothModerating.resolve()
    await bothModerating.promise
    return { result: { suggest: 'pass' } }
  }
  const [first, retry] = await Promise.all([f.main(event), f.main(event)])
  const id = createHash('sha256').update(JSON.stringify(['space', 'first', 'author-a', payload.requestId])).digest('hex').slice(0, 32)
  assert.equal(arrivals, 2)
  assert.deepEqual(first, retry)
  assert.equal(first.ok, true)
  assert.equal(first.data.id, id)
  assert.deepEqual(Object.keys(first.data).sort(), ['authorOpenid', 'authorRole', 'content', 'coupleId', 'createdAt', 'id', 'momentId'])
  const { id: commentId, ...comment } = first.data
  assert.deepEqual(f.comments(), [{ ...comment, _id: commentId,
    replyRequestHash: createHash('sha256').update('null').digest('hex'),
  }])
  assert.equal(f.writes(), 1)

  f.mock.moderate = async () => { throw new Error('moderation unavailable') }
  assert.deepEqual(await f.main(event), first)
  const conflict = await f.main({ ...event, payload: { ...payload, content: '其他正文' } })
  assert.equal(conflict.commentRejected, true)
  assert.match(conflict.error, /不匹配/)
  assert.equal(f.writes(), 1)
})

test('同文回应 A、B 各用自己的请求，乱序确认保留新草稿', async t => {
  const f = fixture()
  const { page } = f
  const ui = commentControls(t, page)
  for (const id of ['reply-a', 'reply-b']) {
    Object.assign(f.seedComment(id, 1), { authorRole: 'B', authorOpenid: 'author-b' })
  }
  await page.onLoad({ id: 'first' })
  await ui.respond(f, 'reply-a')
  ui.input('  一样的回复  ')()
  f.mock.transport = async (event, send) => {
    const result = await send(event)
    if (event.action === once) throw new Error('合成弱网：回执丢失')
    return result
  }
  await ui.tap('comment-compose__send')()
  const original = f.posts()[0].payload
  assert.equal(original.replyToCommentId, 'reply-a')
  assert.equal(page.data.commentRetryDraft, true)
  const staleSend = ui.tap('comment-compose__send')
  await ui.respond(f, 'reply-b')
  await staleSend()
  assert.equal(f.writes(), 1)
  assert.equal(page.data.commentRetryDraft, false)
  const held = deferred()
  const seen = deferred()
  f.mock.transport = async (event, send) => {
    const result = await send(event)
    if (event.action === once && event.payload.requestId === original.requestId) {
      seen.resolve()
      await held.promise
    }
    return result
  }
  const confirm = ui.optional('onConfirmComment')
  const confirming = boundEvent(page, confirm, 'tap')()
  await seen.promise
  page.onHide()
  await page.onShow()
  assert.equal(page.data.commentResponseOrigin.id, 'reply-b')
  held.resolve()
  await confirming
  assert.deepEqual(f.posts().at(-1).payload, original)
  assert.equal(page.data.commentResponseOrigin.id, 'reply-b')
  assert.equal(page.data.commentDraft, '  一样的回复  ')
  assert.equal(page.data.commentRetryDraft, false)
  const reopened = f.mount()
  await reopened.onLoad({ id: 'first' })
  assert.equal(reopened.data.commentResponseOrigin.id, 'reply-b')
  assert.equal(reopened.data.commentDraft, '  一样的回复  ')
  assert.equal(reopened.data.commentRetryDraft, false)
  reopened.onUnload()
  const control = ui.optional('onCancelCommentResponse')
  await boundEvent(page, control, 'tap')()
  assert.equal(page.data.commentResponseOrigin, null)
  await ui.respond(f, 'reply-b')
  await ui.tap('comment-compose__send')()
  const second = f.posts().at(-1).payload
  assert.equal(second.content, original.content)
  assert.equal(second.replyToCommentId, 'reply-b')
  assert.notEqual(second.requestId, original.requestId)
  assert.equal(page.data.commentDraft, '')
  assert.equal(page.data.commentResponseSent, true)
  assert.equal(f.writes(), 2)
  assert.equal((await f.main({ action: once, payload: original })).data.replyToCommentId, 'reply-a')
  assert.equal((await f.main({ action: once, payload: { ...original, replyToCommentId: 'reply-b' } })).commentRejected, true)
  assert.equal(f.writes(), 2)
  t.diagnostic('A 的重复确认沿用原 ID 与目标，B 草稿保持可发送；两条同文回复最终各写 1 次')
})

test('旧云遗漏已失效回复对象时重试沿用原记录', async () => {
  const f = fixture()
  const request = { ...payload, replyToCommentId: 'missing-reply' }
  const first = await f.main({ action: once, payload: request })
  assert.equal(first.data.replyToCommentId, undefined)
  const stored = f.comments()[0]
  delete stored.replyRequestHash
  assert.deepEqual(await f.main({ action: once, payload: request }), first)
  f.seedComment('present-reply', 1)
  const otherTarget = await f.main({ action: once, payload: { ...request, replyToCommentId: 'present-reply' } })
  assert.equal(otherTarget.commentRejected, true)
  assert.equal(stored.replyToCommentId, undefined)
  assert.equal(f.writes(), 1)
})

test('第 201 条留言删除回执按 ID 点读，旧云才走 11 页', async t => {
  const previousRef = process.env.OURS_PREVIOUS_CLOUD_REF
  for (const mode of ['point', 'previous']) {
    const f = fixture()
    const { page } = f
    const ui = commentControls(t, page)
    const ids = Array.from({ length: 220 }, (_, index) => `row-${String(index + 1).padStart(3, '0')}`)
    ids.forEach((id, index) => f.seedComment(id, index + 1))
    await page.onLoad({ id: 'first' })
    while (page.data.commentsHasMore) await ui.loadMore()
    const target = ids[200]
    let returned = 0
    f.mock.transport = async (event, send) => {
      if (event.action === 'deleteComment') {
        assert.equal((await send(event)).ok, true)
        throw new Error('合成弱网：删除回执丢失')
      }
      if (mode === 'previous' && event.action === 'getCommentDeleteStatus') {
        if (!previousRef) return { ok: false, error: '未知 action: getCommentDeleteStatus' }
        return oldCloud.main(event)
      }
      const result = await send(event)
      if (event.action === 'listCommentsPage') returned += result.data.items.length
      return result
    }
    const oldCloud = mode === 'previous' && previousRef ? fixture({ serverSource: require('node:child_process').execFileSync('git',
      ['show', `${previousRef}:cloudfunctions/ours/index.js`], { cwd: path.join(__dirname, '..'), encoding: 'utf8' }) }) : null
    const start = f.calls.length
    ui.remove(target)
    await f.mock.confirmDelete()
    const reads = f.calls.slice(start).filter(({ action }) => action !== 'deleteComment')
    assert.equal(reads.filter(({ action }) => action === 'getCommentDeleteStatus').length, 1)
    assert.equal(reads.filter(({ action }) => action === 'listCommentsPage').length, mode === 'point' ? 0 : 11)
    assert.equal(returned, mode === 'point' ? 0 : 219)
    assert.equal(ui.commentIds().includes(target), false)
    assert.equal(ui.optional('onConfirmCommentDelete'), undefined)
    t.diagnostic(`${mode}: 点读 1 次，分页 ${reads.length - 1} 次，共返回 ${returned} 条分页留言`)
    page.onUnload()
  }
})

test('an edited draft and a switched record survive delayed acknowledgements', async () => {
  const f = fixture()
  await f.page.onLoad({ id: 'first' })
  const hold = () => {
    const received = deferred()
    const release = deferred()
    f.mock.transport = async (event, send) => {
      const result = await send(event)
      if (event.action === once && event.payload.momentId === 'first') {
        received.resolve()
        await release.promise
      }
      return result
    }
    return { received: received.promise, release: release.resolve }
  }
  const edit = hold()
  f.input('你好')
  const sending = f.send()
  await edit.received
  f.input('修改后的正文')
  edit.release()
  await sending
  assert.equal(f.page.data.commentDraft, '修改后的正文')
  assert.equal(f.page.data.comments[0].content, '你好')

  const previous = hold()
  const previousSend = f.send()
  await previous.received
  await f.page.goNeighbor('next')
  f.input('修改后的正文')
  await f.send()
  previous.release()
  await previousSend
  assert.equal(f.page.data.comments.length, 1)
  assert.equal(f.page.data.comments[0].id, f.comments().find(c => c.momentId === 'second')._id)
  assert.equal(f.page.data.commentDraft, '')
  assert.equal(new Set(f.posts().map(call => call.payload.requestId)).size, 3)
})

test('returning to a moment keeps its pending send and displays the eventual comment', async () => {
  const f = fixture()
  await f.page.onLoad({ id: 'first' })
  const received = deferred()
  const release = deferred()
  f.mock.transport = async (event, send) => {
    if (event.action === once) {
      received.resolve()
      await release.promise
    }
    return send(event)
  }
  f.input('还在发送')
  const sending = f.send()
  await received.promise
  await f.page.goNeighbor('next')
  assert.equal(f.page.data.commentSubmitting, false)
  await f.page.goNeighbor('prev')
  const submittingOnReturn = f.page.data.commentSubmitting
  assert.equal(f.page.data.comments.length, 0)
  release.resolve()
  await sending
  assert.deepEqual(Array.from(f.page.data.comments, comment => comment.content), ['还在发送'])
  assert.equal(submittingOnReturn, true)
  assert.equal(f.page.data.commentSubmitting, false)
  assert.equal(f.page.data.commentDraft, '')
  assert.equal(f.posts().length, 1)
})

test('definitive rejection ends a fresh intent; an uncertain attempt keeps its request number', async () => {
  const f = fixture()
  await f.page.onLoad({ id: 'first' })
  f.input('   ')
  await f.send()
  assert.equal(f.posts().length, 0)
  f.input('你好')
  f.mock.moderate = async () => ({ result: { suggest: 'risky' } })
  await f.send()
  assert.equal(f.posts().length, 1)
  assert.match(f.page.data.commentSendError, /不合适/)
  assert.deepEqual(f.toasts, [])
  assert.equal(f.page.data.commentDraft, '你好')

  f.mock.transport = async (event, send) => {
    if (f.posts().length === 2) throw new Error('request result unknown')
    return send(event)
  }
  await f.send()
  assert.notEqual(f.posts()[1].payload.requestId, f.posts()[0].payload.requestId)
  assert.deepEqual(f.posts()[2], f.posts()[1])
  assert.match(f.toasts.at(-1), /不合适/)
  f.mock.transport = (event, send) => send(event)
  await f.send()
  assert.deepEqual(f.posts()[3], f.posts()[1])
  assert.equal(f.writes(), 0)

  f.input('改写')
  f.input('你好')
  f.mock.moderate = async () => ({ result: { suggest: 'pass' } })
  f.mock.loseCommitAck = true
  await f.send()
  assert.deepEqual(f.posts()[4], f.posts()[1])
  assert.match(f.toasts.at(-1), /commit acknowledgement lost/)
  assert.equal(f.writes(), 1)
  await f.send()
  assert.deepEqual(f.posts()[5], f.posts()[4])
  assert.equal(f.writes(), 1)
  assert.equal(f.page.data.commentDraft, '')
})

test('#1 a deleted committed comment exits confirmation after automatic or manual retry', async t => {
  for (const manual of [false, true]) await t.test(manual ? '手动确认' : '自动重试', async () => {
    const f = fixture()
    await f.page.onLoad({ id: 'first' })
    let committed
    f.mock.transport = async (event, send) => {
      if (event.action !== once) return send(event)
      if (!committed) {
        committed = (await send(event)).data
        const deletion = { action: 'deleteComment', payload: { coupleId: 'space', commentId: committed.id } }
        assert.match((await f.main(deletion, 'author-b')).error, /只能删除自己的评论/)
        assert.equal((await f.main(deletion, 'author-a')).ok, true)
        throw new Error('lost response')
      }
      if (manual) throw new Error('lost retry response')
      return send(event)
    }
    f.input('你好')
    await f.send()
    if (manual) {
      assert.ok(f.page.data.commentUnconfirmedRequestId)
      f.mock.transport = (event, send) => send(event)
      await confirmOriginal(f.page)
    }
    assert.equal(f.page.data.commentUnconfirmedRequestId, '')
    assert.equal(f.page.data.commentDraft, '')
    assert.match(f.toasts.at(-1), /已发送.*被删除/)
    assert.equal(f.writes(), 1)
    assert.deepEqual(f.posts().map(post => post.payload.requestId), Array(manual ? 3 : 2).fill(f.posts()[0].payload.requestId))
    const list = await f.main({ action: 'listCommentsPage', payload })
    assert.deepEqual(list.data.items, [])
  })
})

test('server validates target and key, scopes IDs, and keeps the legacy action compatible', async () => {
  const f = fixture()
  const submit = (patch, author) => f.main({ action: once, payload: { ...payload, ...patch } }, author)
  for (const [patch, message] of [
    [{ requestId: undefined }, /请求编号/], [{ requestId: 'bad!' }, /请求编号/],
    [{ content: '  ' }, /填写/], [{ momentId: 'system' }, /系统卡片/],
    [{ momentId: 'outside' }, /动态不存在/], [{ momentId: 'missing' }, /动态不存在/],
  ]) {
    const result = await submit(patch)
    assert.equal(result.ok, false)
    assert.equal(result.commentRejected, true)
    assert.match(result.error, message)
  }
  const denied = await submit({}, 'non-member')
  assert.equal(denied.ok, false)
  assert.match(denied.error, /无权访问/)
  assert.equal(f.comments().length, 0)

  const a = await submit({})
  const b = await submit({}, 'author-b')
  const otherMoment = await submit({ momentId: 'second' })
  const otherSpace = await submit({ coupleId: 'other', momentId: 'outside' })
  assert.equal(b.data.authorRole, 'B')
  assert.equal(new Set([a, b, otherMoment, otherSpace].map(result => result.data.id)).size, 4)
  const legacy = { action: 'addComment', payload: { coupleId: 'space', momentId: 'first', content: ' 你好 ' } }
  const [oldFirst, oldSecond] = [await f.main(legacy), await f.main(legacy)]
  assert.equal(oldFirst.ok, true)
  assert.equal(oldFirst.data.content, '你好')
  assert.notEqual(oldFirst.data.id, oldSecond.data.id)
  assert.deepEqual(Object.keys(oldFirst.data).sort(), Object.keys(a.data).sort())
})

test('an older cloud function never receives a fallback legacy write', async () => {
  const f = fixture()
  await f.page.onLoad({ id: 'first' })
  f.mock.transport = async (event, send) => {
    if (event.action === once) return { ok: false, error: `未知 action: ${once}` }
    return send(event)
  }
  f.input('你好')
  await f.send()
  assert.deepEqual(f.posts().map(call => call.action), [once])
  assert.equal(f.comments().length, 0)
  assert.match(f.toasts.at(-1), /未知 action/)

  f.mock.transport = async () => { throw new Error('request lost') }
  await assert.rejects(f.api.callOurs(once, {}), /request lost/)
  await assert.rejects(f.api.callOurs('addComment', payload), /request lost/)
  assert.deepEqual(f.posts().map(call => call.action), [once, once, 'addComment'])
})

test('#64 keeps each unsent draft on A → B → A and clears only the sent draft', async () => {
  const f = fixture()
  await f.page.onLoad({ id: 'first' })
  f.input('  A 的草稿  ')
  await f.page.goNeighbor('next')
  assert.equal(f.page.data.commentDraft, '')
  f.input('B 的草稿')
  await f.page.goNeighbor('prev')
  assert.equal(f.page.data.commentDraft, '  A 的草稿  ')
  await f.send()
  assert.equal(f.page.data.commentDraft, '')
  assert.equal(f.posts()[0].payload.content, 'A 的草稿')
  await f.page.goNeighbor('next')
  assert.equal(f.page.data.commentDraft, 'B 的草稿')
})

test('a long multiline comment survives reopening, sending and reloading', async () => {
  // #89 暂保留换行键和页面发送按钮。官方 confirm 只提供 value，键盘上方按钮文案为“完成”。
  // 在 iOS 和 Android 真机确认换行、候选词上屏、收键盘均不触发发送，再评估能否有独立且明确的键盘发送入口。
  // 本用例只检查模板和草稿逻辑，下方直接调用 confirm 处理函数的用例也不验证输入法事件。
  const commentInput = source.template.match(/<textarea\b[^>]*class="comment-compose__input[^"]*"[^>]*>/s)?.[0] ?? ''
  assert.match(commentInput, /\bconfirm-type="return"/)
  assert.match(commentInput, /\bshow-confirm-bar="{{false}}"/)
  assert.match(commentInput, /\bbindinput="onCommentInput"/)

  const f = fixture()
  const content = `第一段\n\n${'LongUnbrokenToken'.repeat(28)}\n\n最后一段 👩‍❤️‍👩`
  await f.page.onLoad({ id: 'first' })
  f.input(content)
  f.page.onUnload()
  const reopened = f.mount()
  await reopened.onLoad({ id: 'first' })
  assert.equal(reopened.data.commentDraft, content)
  assert.equal(f.posts().length, 0)
  await reopened.onSubmitComment()
  assert.equal(f.posts()[0].payload.content, content)
  assert.equal(reopened.data.comments[0].content, content)
  reopened.onUnload()
  const reloaded = f.mount()
  await reloaded.onLoad({ id: 'first' })
  assert.equal(reloaded.data.comments[0].content, content)
})

test('keyboard confirmation sends the final value even when bindinput still has an older draft', async t => {
  const f = fixture()
  const ui = commentControls(t, f.page)
  await f.page.onLoad({ id: 'first' })
  ui.input('旧文字')()
  await ui.confirm('  最终文字  ')()
  assert.deepEqual(f.posts().map(call => call.payload.content), ['最终文字'])
  assert.equal(f.page.data.commentDraft, '')
})

test('an empty final keyboard value clears the older draft without sending it', async t => {
  const f = fixture()
  const ui = commentControls(t, f.page)
  await f.page.onLoad({ id: 'first' })
  ui.input('已从键盘删除')()
  await ui.confirm('')()
  assert.equal(f.posts().length, 0)
  assert.equal(f.page.data.commentDraft, '')
  f.page.onUnload()
  const reopened = f.mount()
  await reopened.onLoad({ id: 'first' })
  assert.equal(reopened.data.commentDraft, '')
})

test('a final keyboard edit during a send is saved as a draft without starting another request', async t => {
  const f = fixture()
  const ui = commentControls(t, f.page)
  await f.page.onLoad({ id: 'first' })
  const release = deferred()
  f.mock.transport = async (event, send) => {
    await release.promise
    return send(event)
  }
  f.input('正在发送的评论')
  const sending = f.send()
  assert.equal(f.page.data.commentSubmitting, true)
  await ui.confirm('发送期间编辑的草稿')()
  release.resolve()
  await sending
  assert.deepEqual(f.posts().map(call => call.payload.content), ['正在发送的评论'])
  assert.equal(f.page.data.commentDraft, '发送期间编辑的草稿')
  f.page.onUnload()
  const reopened = f.mount()
  await reopened.onLoad({ id: 'first' })
  assert.equal(reopened.data.commentDraft, '发送期间编辑的草稿')
  assert.equal(reopened.data.commentUnconfirmed, false)
})

test('#70 shows sending feedback and a distinct confirmation action when the write is uncertain', async t => {
  const f = fixture()
  const ui = commentControls(t, f.page)
  await f.page.onLoad({ id: 'first' })
  const release = deferred()
  f.mock.transport = async (event, send) => {
    const result = await send(event)
    if (event.action === once) {
      await release.promise
      throw new Error('response lost')
    }
    return result
  }
  assert.equal(ui.control('comment-compose__send'), undefined)
  assert.equal(f.page.data.commentCanSend, false)
  ui.input(' \t　')()
  assert.equal(f.page.data.commentCanSend, false)
  await ui.confirm(' \t　')()
  assert.equal(f.posts().length, 0, 'blank keyboard confirmation must not send a comment')

  ui.input('发送反馈')()
  assert.equal(f.page.data.commentCanSend, true)
  const confirm = ui.confirm('发送反馈')
  const sending = confirm()
  assert.equal(f.page.data.commentSubmitting, true)
  assert.equal(ui.control('comment-compose__send').attr.disabled, true)
  await f.send()
  await confirm()
  assert.equal(f.posts().length, 1, 'keyboard and page button share the same in-flight send')
  assert.match(source.template, /bindtap="onSubmitComment">{{commentSubmitting \? '发送中…'/)
  release.resolve()
  await sending
  assert.equal(f.page.data.commentSubmitting, false)
  assert.equal(f.page.data.commentUnconfirmed, true)
  assert.match(source.template, /commentRetryDraft \? '重试确认' : '发送'/)
  assert.equal(commentNodeText(ui.control('comment-retry__action')), '用原文重试确认')
  assert.equal(commentNodeText(ui.control('comment-retry__text')), '发送反馈')
  assert.equal(f.page.data.commentUnconfirmedText, '发送反馈')
  f.mock.transport = (event, send) => send(event)
  await ui.confirm('  发送反馈  ')()
  assert.deepEqual(f.posts()[2], f.posts()[0])
  assert.equal(f.writes(), 1)
  assert.equal(f.page.data.commentUnconfirmed, false)
  assert.equal(f.page.data.commentUnconfirmedText, '')
})

test('#71 restores the request and original text in a new page with account, space and moment isolation', async () => {
  const f = fixture()
  await f.page.onLoad({ id: 'first' })
  f.mock.transport = async (event, send) => {
    const result = await send(event)
    if (event.action === once) throw new Error('response lost after commit')
    return result
  }
  f.input('  原始评论  ')
  await f.send()
  assert.equal(f.writes(), 1)
  assert.deepEqual(f.posts()[1], f.posts()[0])
  f.page.onUnload()

  for (const [account, space, id] of [
    ['author-b', 'space', 'first'], ['author-a', 'other', 'first'], ['author-a', 'space', 'second'],
  ]) {
    f.setScope(account, space)
    const isolated = f.mount()
    await isolated.onLoad({ id })
    assert.equal(isolated.data.commentDraft, '')
    assert.equal(isolated.data.commentUnconfirmed, false)
    assert.equal(isolated.data.commentUnconfirmedText, '')
    isolated.onCommentInput({ detail: { value: `${account}/${space}/${id}` } })
    isolated.onUnload()
  }

  f.setScope('author-a')
  const reopened = f.mount()
  await reopened.onLoad({ id: 'first' })
  assert.equal(reopened.data.commentDraft, '  原始评论  ')
  assert.equal(reopened.data.commentUnconfirmed, true)
  assert.equal(reopened.data.commentUnconfirmedText, '原始评论')
  assert.equal(reopened.data.commentRetryDraft, true)
  reopened.onCommentInput({ detail: { value: '稍后发送的修改' } })
  assert.equal(reopened.data.commentUnconfirmedText, '原始评论')
  f.mock.transport = (event, send) => send(event)
  await confirmOriginal(reopened)
  assert.deepEqual(f.posts()[2], f.posts()[0])
  assert.equal(f.writes(), 1)
  assert.equal(reopened.data.comments.length, 1)
  assert.equal(reopened.data.commentDraft, '稍后发送的修改')
  assert.equal(reopened.data.commentUnconfirmed, false)
  await reopened.onSubmitComment()
  assert.notEqual(f.posts()[3].payload.requestId, f.posts()[0].payload.requestId)
  assert.equal(f.writes(), 2)
})

test('#100 expands the complete pending original without editing or sending it, and resets across scopes', async t => {
  const f = fixture()
  const { page } = f
  const ui = commentControls(t, page)
  const original = [...Array.from({ length: 11 }, (_, i) => `第 ${i + 1} 行合成评论`), '原文末尾可见'].join('\n')
  await page.onLoad({ id: 'first' })
  f.mock.transport = async (event, send) => {
    const result = await send(event)
    if (event.action === once) throw new Error('response lost after commit')
    return result
  }
  f.input(original)
  await f.send()
  f.input('另一条草稿\n可以继续选字')
  const firstPost = f.posts()[0]
  const isExpanded = () => page.data.commentUnconfirmed &&
    page.data.expandedCommentRequestId === page.data.commentUnconfirmedRequestId
  const toggle = () => ui.tap('comment-retry__toggle')()
  assert.equal(isExpanded(), false)
  toggle()
  assert.equal(isExpanded(), true)
  assert.equal(page.data.commentUnconfirmedText, original)
  assert.equal(page.data.commentDraft, '另一条草稿\n可以继续选字')
  toggle()
  assert.equal(isExpanded(), false)
  toggle()
  assert.deepEqual(f.posts(), [firstPost, firstPost])

  await page.goNeighbor('next')
  assert.equal(page.data.commentUnconfirmedText, '')
  assert.equal(isExpanded(), false)
  await page.goNeighbor('prev')
  assert.equal(page.data.commentUnconfirmedText, original)
  assert.equal(isExpanded(), false)

  toggle()
  const oldRead = deferred()
  f.mock.beforeGetMoment = () => oldRead.promise
  const oldRefresh = page.loadAll('first')
  assert.equal(page.data.loading, true)
  page.onHide()
  f.setScope('author-b')
  toggle()
  delete f.mock.beforeGetMoment
  const switched = page.onShow()
  assert.equal(page.data.commentUnconfirmedText, '')
  assert.equal(isExpanded(), false)
  await switched
  oldRead.resolve()
  await oldRefresh
  assert.equal(page.data.commentUnconfirmedText, '')
  assert.equal(isExpanded(), false)
  page.onHide()
  f.setScope('author-a')
  await page.onShow()
  assert.equal(page.data.commentUnconfirmedText, original)
  assert.equal(isExpanded(), false)

  toggle()
  page.onHide()
  f.mock.signedOut = true
  await page.onShow()
  assert.equal(page.data.commentUnconfirmedText, '')
  assert.equal(isExpanded(), false)
  f.mock.signedOut = false
  await page.onShow()
  assert.equal(page.data.commentUnconfirmedText, original)
  assert.equal(isExpanded(), false)

  f.mock.transport = (event, send) => send(event)
  toggle()
  await confirmOriginal(page)
  assert.deepEqual(f.posts(), [firstPost, firstPost, firstPost])
  assert.equal(f.writes(), 1)
  assert.equal(page.data.commentUnconfirmedText, '')
  assert.equal(isExpanded(), false)
  assert.equal(page.data.commentDraft, '另一条草稿\n可以继续选字')
})

function compileTemplate(t, pageName) {
  const pageDirectory = path.join(__dirname, '../miniprogram/pages', pageName)
  const template = `./${path.basename(pageName)}.wxml`
  const devToolsCompiler = '/Applications/wechatwebdevtools.app/Contents/Resources/app.asar.unpacked/node_modules/wcc-exec/wcc'
  const bundledCompiler = { darwin: 'mac/wcc', linux: 'linux/wcc', win32: 'windows/wcc.exe' }[process.platform]
  let compiler = process.env.WXML_COMPILER ||
    (process.platform === 'darwin' && fs.existsSync(devToolsCompiler) ? devToolsCompiler :
      require.resolve(`miniprogram-compiler/bin/${bundledCompiler}`))
  if (process.platform !== 'win32' && !(fs.statSync(compiler).mode & 0o100)) {
    // The npm binary can lack an execute bit. Leave the shared dependency alone.
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ours-comment-wcc-'))
    t.after(() => fs.rmSync(directory, { recursive: true }))
    const executable = path.join(directory, 'wcc')
    fs.copyFileSync(compiler, executable)
    fs.chmodSync(executable, 0o700)
    compiler = executable
  }
  const view = vm.createContext({ window: {}, console })
  vm.runInContext(execFileSync(compiler, [template], { cwd: pageDirectory, encoding: 'utf8' }), view)
  return view.$gwx(template)
}

const renderNodes = node => node?.tag ? [node, ...(node.children ?? []).flatMap(renderNodes)] : []
const hasClass = (node, name) => node.attr?.class?.split(/\s+/).includes(name)

function boundEvent(page, node, type, detail = {}) {
  assert.ok(node, `missing control for ${type}`)
  assert.equal(!!node.attr.disabled, false)
  const handler = node.attr[`bind${type}`]
  assert.equal(typeof page[handler], 'function')
  const dataset = Object.fromEntries(Object.entries(node.attr)
    .filter(([key]) => key.startsWith('data-'))
    .map(([key, value]) => [key.slice(5).replace(/-([a-z])/g, (_, letter) => letter.toUpperCase()), value]))
  return () => page[handler]({ type, currentTarget: { dataset }, detail })
}

function commentControls(t, page, render = compileTemplate(t, 'moment-detail')) {
  const nodes = () => renderNodes(render(page.data))
  const find = predicate => nodes().find(predicate)
  const control = name => find(node => hasClass(node, name))
  const action = handler => find(node => node.attr?.bindtap === handler)
  const optional = handler => {
    const existing = action(handler)
    const toggle = action('onToggleMore')
    if (!existing && !page.data.moreOpen && toggle && !toggle.attr.disabled) {
      boundEvent(page, toggle, 'tap')()
      return action(handler)
    }
    return existing
  }
  const respond = (fixture, id) => {
    const node = find(node => node.attr?.bindtap === 'onCommentActions' && node.attr['data-id'] === id)
    const original = fixture.mock.showActionSheet
    let opened
    fixture.mock.showActionSheet = menu => {
      const tapIndex = menu.itemList.indexOf('回应这条留言')
      assert.ok(tapIndex >= 0, '留言操作菜单提供回应')
      opened = menu.success({ tapIndex })
    }
    try {
      boundEvent(page, node, 'tap')()
      return opened
    } finally { fixture.mock.showActionSheet = original }
  }
  const more = () => find(node => node.attr?.bindtap === 'onLoadMoreComments' && !node.attr['data-latest'])
  return {
    find, optional, respond,
    commentIds: () => nodes().filter(node => hasClass(node, 'comment')).map(node => node.attr['data-comment-id']),
    control,
    input: value => boundEvent(page, control('comment-compose__input'), 'input', { value }),
    confirm: value => boundEvent(page, control('comment-compose__input'), 'confirm', { value }),
    tap: name => boundEvent(page, control(name), 'tap'),
    more,
    loadMore: () => boundEvent(page, more(), 'tap')(),
    remove: id => boundEvent(page, find(node => node.attr?.bindtap === 'onCommentActions' && node.attr['data-id'] === id), 'tap')(),
    next: () => boundEvent(page, optional('onTapNext'), 'tap')(),
    prev: () => boundEvent(page, optional('onTapPrev'), 'tap')(),
  }
}

test('印章留言经自动重试及重开后确认，沿用正文、印章 ID 和回复引用', async t => {
  const f = fixture()
  const { page } = f
  const render = compileTemplate(t, 'moment-detail')
  const ui = commentControls(t, page, render)
  Object.assign(f.seedComment('partner-origin', 1), { authorRole: 'B', authorOpenid: 'author-b' })
  Object.assign(f.seedComment('unknown-stamp', 2), { stampId: '__proto__' })
  await page.onLoad({ id: 'first' })
  await ui.respond(f, 'partner-origin')
  ui.input('抱抱')()
  let hides = 0
  f.wx.hideKeyboard = () => { hides++ }
  assert.equal(ui.control('comment-stamps__choice'), undefined)
  ui.tap('comment-stamps__toggle')()
  assert.equal(hides, 1)
  assert.ok(ui.control('comment-stamps__hint').children.includes('点印章直接送出'))
  boundEvent(page, ui.control('comment-compose__input'), 'focus')()
  assert.equal(ui.control('comment-stamps__choice'), undefined)
  assert.equal(page.data.commentDraft, '抱抱')
  assert.equal(page.data.commentResponseOrigin.id, 'partner-origin')
  ui.tap('comment-stamps__toggle')()
  const stamps = renderNodes(render(page.data)).filter(node => hasClass(node, 'comment-stamps__choice'))
  assert.deepEqual(stamps.map(node => [node.attr['data-stamp-id'], node.attr.ariaLabel]), [
    ['hug', '发送印章：抱抱'], ['pretty', '发送印章：太好看了'], ['again', '发送印章：下次还去'],
    ['noted', '发送印章：记小本本'], ['cuddle', '发送印章：贴贴'], ['yummy', '发送印章：馋了'],
    ['miss', '发送印章：想你'], ['perfect', '发送印章：满分'],
  ])
  f.mock.transport = async (event, send) => {
    const response = await send(event)
    if (event.action === once) throw new Error('合成弱网：印章回执丢失')
    return response
  }
  const sendStamp = boundEvent(page, stamps[0], 'tap')
  await Promise.all([sendStamp(), sendStamp()])
  assert.equal(f.posts().length, 2)
  assert.equal(f.writes(), 1)
  const request = f.posts()[0].payload
  assert.equal(request.stampId, 'hug')
  assert.equal(request.content, '抱抱')
  assert.equal(request.replyToCommentId, 'partner-origin')
  assert.deepEqual(f.posts()[1].payload, request)
  assert.equal(page.data.commentDraft, '抱抱')
  assert.equal(page.data.commentRetryDraft, false, '同文普通留言和印章是两种请求')
  assert.equal(page.data.commentUnconfirmedRequestId, request.requestId)
  const pendingStamp = ui.control('comment-retry')
  assert.ok(renderNodes(pendingStamp).some(node => hasClass(node, 'comment-stamp')))
  assert.ok(renderNodes(pendingStamp).some(node => hasClass(node, 'comment-retry__action')))
  page.onUnload()

  f.mock.transport = (event, send) => send(event)
  const reopened = f.mount()
  const reopenedUI = commentControls(t, reopened, render)
  await reopened.onLoad({ id: 'first' })
  await confirmOriginal(reopened)
  assert.equal(f.posts().length, 3)
  assert.deepEqual(f.posts()[2].payload, request)
  assert.equal(f.writes(), 1)
  assert.equal(reopened.data.commentDraft, '抱抱')
  assert.equal(reopened.data.commentUnconfirmed, false)
  const comment = reopenedUI.find(node => hasClass(node, 'comment') && node.attr['data-comment-id'] === f.comments().find(c => c.stampId === 'hug')._id)
  assert.ok(renderNodes(comment).some(node => hasClass(node, 'comment-stamp')))
  assert.ok(renderNodes(comment).some(node => hasClass(node, 'comment__quote')))
  const legacy = reopenedUI.find(node => hasClass(node, 'comment') && node.attr['data-comment-id'] === 'unknown-stamp')
  assert.ok(renderNodes(legacy).some(node => hasClass(node, 'comment__text')))
  reopened.onUnload()
})

test('旧云接收印章但只返回文字留言，保留已有回执并提示一次', async t => {
  const f = fixture()
  const { page } = f
  const ui = commentControls(t, page)
  let receipt
  f.mock.transport = async (event, send) => {
    if (event.action !== once) return send(event)
    const legacyPayload = { ...event.payload }
    delete legacyPayload.stampId
    const result = await send({ ...event, payload: legacyPayload })
    receipt = result.data
    return result
  }
  await page.onLoad({ id: 'first' })
  ui.tap('comment-stamps__toggle')()
  await boundEvent(page, ui.control('comment-stamps__choice'), 'tap')()
  assert.equal(f.posts().length, 1)
  assert.equal(f.posts()[0].payload.stampId, 'hug')
  assert.equal(f.writes(), 1)
  assert.equal(receipt.stampId, undefined)
  assert.deepEqual(f.toasts, ['已按文字留言发送'])
  assert.equal(page.data.commentUnconfirmed, false)
  const row = ui.find(node => hasClass(node, 'comment') && node.attr['data-comment-id'] === receipt.id)
  assert.ok(renderNodes(row).some(node => hasClass(node, 'comment__text') && node.children.includes('抱抱')))
  assert.ok(!renderNodes(row).some(node => hasClass(node, 'comment-stamp')))
  page.onUnload()
})

test('详情暗房冲印传相片和实况封面的稳定文件 ID 与展示链接', async t => {
  const f = fixture({ realAvatarCache: true })
  const render = compileTemplate(t, 'moment-detail')
  const photo = 'cloud://space/photo.jpg'
  const cover = 'cloud://space/live.jpg'
  const checks = [
    { photos: [photo, cover], locked: false },
    { photos: [photo], locked: false },
    { photos: [photo, cover], locked: true },
  ]
  for (const { photos, locked } of checks) {
    const page = f.mount({ store: { getMoment: async id => ({
      id, kind: 'post', authorRole: 'A', content: '', images: [photo], capsuleLocked: locked,
      livePhotos: photos.includes(cover) ? [{ cover, video: 'https://example.test/live.mp4', duration: 1 }] : [],
    }) } })
    await page.onLoad({ id: 'first' })
    const ui = commentControls(t, page, render)
    const entry = ui.optional('onOpenFilmStrip')
    if (!locked && photos.length >= 2) {
      boundEvent(page, entry, 'tap')()
      const sheet = ui.find(node => node.tag === 'wx-film-strip-sheet')
      assert.ok(sheet)
      assert.ok(renderNodes(entry).some(node => node.children?.includes('暗房冲印')))
      assert.deepEqual(Array.from(page.data.filmPhotos, row => row.fileID), photos)
      assert.deepEqual(Array.from(page.data.filmPhotos, row => row.url), photos.map(id => `https://fixture.invalid/${id.slice(8)}`))
      assert.match(source.template, /<film-strip-sheet[^>]+photos="{{filmPhotos}}"/)
      assert.equal(sheet.attr.dateLabel, page.data.item.dateLabel)
      assert.equal(sheet.attr.location, page.data.item.location)
      assert.equal(sheet.attr.authorLine, page.data.item.author)
      page.onCloseFilmStrip()
      assert.equal(ui.find(node => node.tag === 'wx-film-strip-sheet'), undefined)
    } else {
      assert.equal(entry, undefined)
    }
    if (locked) {
      assert.equal(ui.control('comment-stamps__toggle'), undefined)
      await page.submitComment({ stampId: 'hug' })
      assert.equal(f.posts().length, 0)
    }
    page.onUnload()
  }
})

test('照片墙按原文件定位第七张或实况，翻走后才可返回，冲印沿用当前照片', async t => {
  const render = compileTemplate(t, 'moment-detail')
  for (const target of [6, 8]) {
    const f = fixture()
    const files = Array.from({ length: 9 }, (_, i) => `cloud://space/${i}.jpg`)
    const page = f.mount({ channel: {
      on(name, fn) { if (name === 'albumOriginalPhoto') fn('first', files[target], () => true) }, off() {}, emit() {},
    }, store: { getMoment: async id => ({ id, images: files.slice(0, 8), authorRole: 'A',
      livePhotos: [{ cover: files[8], video: 'cloud://space/8.mp4', duration: 2 }] }) } })
    await page.onLoad({ id: 'first', fromAlbumPhoto: '1' })
    const ui = commentControls(t, page, render)
    const locate = () => ui.find(node => node.attr?.bindtap === 'onLocateAlbumOriginalPhoto')
    assert.equal(ui.control('gallery__swiper').attr.current, target)
    assert.equal(ui.control('gallery__counter-value').children.join(''), `0${target + 1} / 09`)
    assert.equal(locate(), undefined)
    const live = ui.find(node => node.tag === 'wx-live-photo')
    assert.equal(live.attr.cover, files[8])
    assert.ok(!live.attr.autoplay)
    boundEvent(page, ui.control('gallery__swiper'), 'change', { current: 2, source: 'touch' })()
    assert.equal(page.data.galleryIndex, 2)
    assert.ok(locate().children.includes('回到刚才那张'))
    boundEvent(page, locate(), 'tap')()
    assert.equal(page.data.galleryIndex, target)
    assert.equal(locate(), undefined)
    boundEvent(page, ui.optional('onOpenFilmStrip'), 'tap')()
    assert.equal(ui.find(node => node.tag === 'wx-film-strip-sheet').attr.initialIndex, target)
    page.onUnload()
  }
})

test('实况原文入口没有传事件时只接受本次同空间的照片墙目标', async () => {
  const cover = 'cloud://space/live.jpg'
  for (const mode of ['current', 'old', 'switched', 'day', 'missing']) {
    const f = fixture()
    const album = { route: 'pages/moments/moments', currentLikeOwner: () => mode === 'switched' ? 'other' : 'owner',
      data: { albumViewer: { attempt: 2, photo: { id: 'first', original: cover, live: true } } },
      albumReturn: { photoId: 'first', attempt: mode === 'old' ? 1 : 2, owner: 'owner', dayPanel: mode === 'day' ? {} : undefined } }
    const page = f.mount({ stack: [album, {}], store: { getMoment: async id => ({ id, authorRole: 'A',
      images: ['cloud://space/one.jpg'], livePhotos: [{ cover: mode === 'missing' ? 'cloud://space/new.jpg' : cover,
        video: 'cloud://space/live.mp4', duration: 1 }] }) } })
    await page.onLoad({ id: 'first' })
    assert.equal(page.data.galleryIndex, mode === 'current' ? 1 : 0, mode)
    page.onUnload()
  }
})

test('信笺展开即写标记，重读不重复落盘，切后台中断计时，长短信纸分档', async t => {
  const render = compileTemplate(t, 'moment-detail')
  for (const interrupt of ['seal', 'reveal', 'none']) {
    const f = fixture()
    const timers = new Map()
    const clock = { setTimeout(fn, ms) { const id = Symbol(); timers.set(id, { fn, ms }); return id }, clearTimeout(id) { timers.delete(id) } }
    const run = id => { const task = timers.get(id); timers.delete(id); task.fn() }
    const page = f.mount({ clock, store: { getMoment: async id => ({ id, authorRole: 'A', images: [],
      content: '字'.repeat(interrupt === 'none' ? 81 : 80), capsuleUnlocked: true, unlockDate: '2026-01-02' }) } })
    const writes = []
    const save = f.wx.setStorageSync
    f.wx.setStorageSync = (key, value) => { if (key === 'ours_capsule_opened_v1') writes.push(value); save(key, value) }
    await page.onLoad({ id: 'first' })
    const ui = commentControls(t, page, render)
    const date = page.data.item.capsuleDate
    ui.tap('capsule-letter--ready')()
    assert.equal(writes.length, 0)
    if (interrupt === 'seal') {
      const id = page.capsuleTimer
      page.onHide()
      assert.equal(timers.has(id), false)
      assert.equal(page.data.capsuleCover, true)
    } else {
      run(page.capsuleTimer)
      assert.equal(writes.length, 1)
      assert.equal(renderNodes(render(page.data)).filter(n => hasClass(n, 'capsule-burst__spark')).length, 5)
      assert.equal(!!ui.control('caption--long'), interrupt === 'none')
      if (interrupt === 'reveal') {
        const id = page.capsuleBurstTimer
        page.onHide()
        assert.equal(timers.has(id), false)
      } else {
        run(page.capsuleBurstTimer)
        assert.equal(writes.length, 1)
        const calls = f.calls.length
        ui.tap('capsule-opened')()
        assert.equal(page.data.capsuleCover, false)
        assert.equal(page.data.capsuleOpening, true)
        run(page.capsuleTimer)
        run(page.capsuleBurstTimer)
        assert.equal(f.calls.length, calls)
        assert.equal(page.data.item.capsuleDate, date)
      }
    }
    assert.equal(writes.length, interrupt === 'seal' ? 0 : 1)
    page.onUnload()
  }
})

test('波形横拖由视图层接管，竖滑放行，松手精确定位一次，忽略迟到测量和合成点击', async t => {
  const base = 'miniprogram/pages/moment-detail/components/voice-wave/voice-wave'
  const render = compileTemplate(t, 'moment-detail/components/voice-wave')
  const module = { exports: {} }
  vm.runInNewContext(read(base + '.wxml').match(/<wxs[^>]*>([\s\S]*?)<\/wxs>/)[1], { module })
  let config, measured
  vm.runInNewContext(loadTS(base + '.ts'), { exports: {}, Component: value => { config = value }, require: () => ({ lightHaptic() {} }) })
  const f = fixture()
  const page = f.page
  const seeks = []
  const voice = { fileID: 'cloud://voice', duration: 23 }
  Object.assign(page.data, { loading: false, item: { voiceIndex: 0, voicePlaying: true, voiceDuration: 23, voices: [voice] } })
  page.audioCtx = { duration: 23, seek: x => seeks.push(x) }
  const wave = { ...config.methods, data: { ...config.data, duration: 23 }, setData(patch) { Object.assign(this.data, patch) },
    createSelectorQuery: () => ({ select() { return this }, boundingClientRect(fn) { measured = fn; return this }, exec() {} }),
    triggerEvent(name, detail) { assert.equal(name, 'seek'); page.onSeekVoice({ detail, currentTarget: { dataset: { voiceRevision: page.data.voiceControlRevision } } }) },
  }
  const state = {}
  const owner = { getState: () => state, callMethod: (name, args) => wave[name](args) }
  const point = (clientX, clientY) => ({ touches: [{ clientX, clientY }], currentTarget: { dataset: { enabled: true } } })
  const { start, move } = module.exports
  const end = { changedTouches: [{ clientX: 95 }] }
  start(point(10, 10), owner)
  assert.equal(move(point(15, 38), owner), undefined)
  wave.endDrag(end)
  const rect = { left: 10, width: 230 }
  measured(rect)
  assert.deepEqual(seeks, [])
  start(point(10, 10), owner)
  measured(rect)
  assert.equal(move(point(60, 11), owner), false)
  move(point(90, 12), owner)
  assert.equal(wave.data.dragLabel, '00:08 / 00:23')
  assert.ok(renderNodes(render(wave.data)).some(node => hasClass(node, 'voice-wave__preview')))
  assert.deepEqual(seeks, [])
  wave.endDrag(end)
  wave.onTapBars(end)
  assert.deepEqual(seeks, [8.5])
  start(point(10, 10), owner)
  move(point(110, 10), owner)
  wave.endDrag(end)
  config.pageLifetimes.hide.call(wave)
  measured(rect)
  assert.deepEqual(seeks, [8.5])
})

const modalFailed = { errMsg: 'showModal:fail unavailable' }
const modalConfirmed = { errMsg: 'showModal:ok', confirm: true, cancel: false }
const modalCancelled = { errMsg: 'showModal:ok', confirm: false, cancel: true }

async function commentDeleteFixture(t) {
  const f = fixture()
  const render = compileTemplate(t, 'moment-detail')
  const controls = page => commentControls(t, page, render)
  const modals = []
  f.mock.showModal = options => modals.push(options)
  f.seedComment('target', 1)
  f.seedComment('neighbor', 1, 'second')
  await f.page.onLoad({ id: 'first' })
  return {
    ...f, controls, modals,
    deletes: () => f.calls.filter(call => call.action === 'deleteComment').map(call => call.payload.commentId),
  }
}

for (const receipt of ['fail 后 complete', '仅失败 complete', '同步异常']) {
  test(`第167轮 评论删除确认打开失败可重试 · ${receipt}`, async t => {
    const f = await commentDeleteFixture(t)
    const { modals, deletes } = f
    const ui = f.controls(f.page)
    if (receipt === '同步异常') {
      f.mock.showModal = options => {
        modals.push(options)
        if (modals.length === 1) throw new Error(modalFailed.errMsg)
      }
    }
    let thrown = false
    try { ui.remove('target') } catch { thrown = true }
    const first = modals[0]
    if (receipt === 'fail 后 complete') first.fail?.(modalFailed)
    if (receipt !== '同步异常') first.complete?.(modalFailed)
    const afterFailure = { thrown, toasts: [...f.toasts], deletes: deletes(), visible: ui.commentIds() }

    ui.remove('target')
    const tapAgain = boundEvent(f.page, ui.find(node => node.attr?.bindtap === 'onCommentActions'), 'tap')
    first.fail?.(modalFailed)
    first.complete?.(modalFailed)
    await first.success(modalConfirmed)
    tapAgain()
    assert.deepEqual({ afterFailure, attempts: modals.length, toasts: f.toasts, deletes: deletes() }, {
      afterFailure: { thrown: false, toasts: ['未能打开删除确认，请重试'], deletes: [], visible: ['target'] },
      attempts: 2, toasts: ['未能打开删除确认，请重试'], deletes: [],
    })
    const retry = modals[1]
    await retry.success(modalConfirmed)
    retry.complete?.(modalConfirmed)
    await retry.success(modalConfirmed)
    assert.deepEqual(deletes(), ['target'])
    assert.deepEqual(ui.commentIds(), [])
  })
}

for (const receipt of ['取消', '仅成功 complete']) {
  test(`第167轮 评论删除确认静默关闭且可重试 · ${receipt}`, async t => {
    const f = await commentDeleteFixture(t)
    const ui = f.controls(f.page)
    const remove = () => ui.remove('target')
    remove()
    const first = f.modals[0]
    remove()
    const beforeClose = f.modals.length
    if (receipt === '取消') await first.success(modalCancelled)
    first.complete?.(receipt === '取消' ? modalCancelled : { errMsg: 'showModal:ok' })
    remove()
    first.fail?.(modalFailed)
    await first.success(modalConfirmed)
    assert.deepEqual({ beforeClose, attempts: f.modals.length, toasts: f.toasts, deletes: f.deletes() },
      { beforeClose: 1, attempts: 2, toasts: [], deletes: [] })
    await f.modals[1].success(modalCancelled)
    assert.deepEqual(f.deletes(), [])
    assert.deepEqual(ui.commentIds(), ['target'])
  })
}

for (const transition of ['隐藏返页', '卸载重开', '翻条', '切换会话再切回']) {
  test(`第167轮 评论删除旧确认不能写入或释放新确认 · ${transition}`, async t => {
    const f = await commentDeleteFixture(t)
    let { page } = f
    const ui = f.controls(page)
    ui.remove('target')
    const first = f.modals[0]
    let id = 'target'
    if (transition === '隐藏返页') {
      page.onHide()
      ui.remove(id)
      assert.equal(f.modals.length, 1)
      await page.onShow()
    } else if (transition === '卸载重开') {
      page.onUnload()
      page = f.mount()
      await page.onLoad({ id: 'first' })
    } else if (transition === '翻条') {
      await ui.next()
      id = 'neighbor'
    } else {
      f.setScope('author-b')
      f.setScope('author-a')
    }
    const currentUi = f.controls(page)
    const tapCurrent = boundEvent(page, currentUi.find(node =>
      node.attr?.bindtap === 'onCommentActions' && node.attr['data-id'] === id), 'tap')
    tapCurrent()
    first.fail?.(modalFailed)
    first.complete?.(modalFailed)
    await first.success(modalConfirmed)
    tapCurrent()
    assert.deepEqual({ attempts: f.modals.length, toasts: f.toasts, deletes: f.deletes(), visible: currentUi.commentIds() },
      { attempts: 2, toasts: [], deletes: [], visible: [id] })
    await f.modals[1].success(modalConfirmed)
    assert.deepEqual(f.deletes(), [id])
    assert.deepEqual(currentUi.commentIds(), [])
  })
}

for (const returning of [false, true]) {
  test(`第158轮旧键盘事件在 ${returning ? 'A→B→A' : 'A→B'} 后失效`, async t => {
    const f = fixture()
    const { page } = f
    const ui = commentControls(t, page)
    await page.onLoad({ id: 'first' })
    ui.input('A 的原草稿')()
    const staleInput = ui.input('A 的迟到输入')
    const staleConfirm = ui.confirm('A 的迟到确认')
    await ui.next()
    if (returning) await ui.prev()
    const target = returning ? 'first' : 'second'
    assert.equal(page.data.item.id, target)
    ui.input('当前回忆的新草稿\n第二行')()
    const currentDraft = ui.control('comment-compose__input').attr.value
    staleInput()
    const draftAfterStaleInput = ui.control('comment-compose__input').attr.value
    await staleConfirm()
    const stale = {
      posts: f.posts().map(call => [call.payload.momentId, call.payload.content]),
      writes: f.writes(),
      draftAfterInput: draftAfterStaleInput,
      draftAfterConfirm: ui.control('comment-compose__input').attr.value,
    }
    const start = f.posts().length
    await ui.confirm('当前确认的最终文本')()
    assert.deepEqual(f.posts().slice(start).map(call => [call.payload.momentId, call.payload.content]),
      [[target, '当前确认的最终文本']])
    assert.deepEqual(stale, { posts: [], writes: 0, draftAfterInput: currentDraft, draftAfterConfirm: currentDraft })
  })
}

test('第158轮重放键盘确认不会新增评论，重新输入同样的文字可以再发', async t => {
  const f = fixture()
  const { page } = f
  const ui = commentControls(t, page)
  const content = '可以主动再次发送的评论'
  await page.onLoad({ id: 'first' })
  ui.input(content)()
  const confirm = ui.confirm(content)
  await confirm()
  assert.equal(f.posts().length, 1)
  assert.equal(f.writes(), 1)
  await confirm()
  const afterReplay = { posts: f.posts().length, writes: f.writes() }
  const start = f.posts().length
  ui.input(content)()
  await ui.confirm(content)()
  assert.deepEqual(f.posts().slice(start).map(call => call.payload.content), [content])
  assert.notEqual(f.posts().at(-1).payload.requestId, f.posts()[0].payload.requestId)
  assert.deepEqual(afterReplay, { posts: 1, writes: 1 })
})

test('第158轮确认早于最后 input 时采用最终值，迟到的 input 不能恢复草稿', async t => {
  const f = fixture()
  const { page } = f
  const ui = commentControls(t, page)
  const content = '确认事件携带的最终文字'
  const receipt = deferred()
  await page.onLoad({ id: 'first' })
  f.mock.transport = async (event, send) => {
    if (event.action === once) await receipt.promise
    return send(event)
  }
  ui.input('尚未同步最终值')()
  const lastInput = ui.input(content)
  const send = ui.confirm(content)()
  t.after(async () => { receipt.resolve(); await send })
  lastInput()
  receipt.resolve()
  await send
  assert.deepEqual(f.posts().map(call => call.payload.content), [content])
  assert.equal(f.writes(), 1)
  assert.equal(ui.control('comment-compose__input').attr.value, '')
  lastInput()
  const staleDraft = ui.control('comment-compose__input').attr.value
  ui.input('新输入依然可以保存')()
  assert.equal(ui.control('comment-compose__input').attr.value, '新输入依然可以保存')
  assert.equal(staleDraft, '')
})

for (const sameText of [false, true]) {
  test(`第158轮旧原文按钮不能确认${sameText ? '相同文本的新请求' : '队列中的下一条'}`, async t => {
    const f = fixture()
    const { page } = f
    const ui = commentControls(t, page)
    const original = '结果待确认的原文'
    const nextText = sameText ? original : '下一条待确认原文'
    const draft = '当前另写的草稿'
    const goOffline = () => {
      f.mock.transport = (event, send) => {
        if (event.action === once) throw new Error('模拟请求未提交，结果未知')
        return send(event)
      }
    }
    const goOnline = () => { f.mock.transport = (event, send) => send(event) }
    await page.onLoad({ id: 'first' })
    goOffline()
    ui.input(original)()
    await ui.tap('comment-compose__send')()
    const originalId = f.posts()[0].payload.requestId
    const oldConfirm = ui.tap('comment-retry__action')
    let current = ui
    if (sameText) {
      const other = f.mount()
      await other.onLoad({ id: 'first' })
      current = commentControls(t, other)
      goOnline()
      await current.tap('comment-retry__action')()
      goOffline()
    }
    current.input(nextText)()
    await current.tap('comment-compose__send')()
    const nextId = f.posts().at(-1).payload.requestId
    assert.notEqual(nextId, originalId)
    current.input(draft)()
    goOnline()
    if (!sameText) {
      const start = f.posts().length
      await oldConfirm()
      assert.deepEqual(f.posts().slice(start).map(call => call.payload.requestId), [originalId])
    }
    assert.equal(current.control('comment-retry__text').children[0], nextText)
    const currentConfirm = current.tap('comment-retry__action')
    const start = f.posts().length
    const writes = f.writes()
    await oldConfirm()
    const afterReplay = {
      ids: f.posts().slice(start).map(call => call.payload.requestId),
      writes: f.writes() - writes,
      draft: current.control('comment-compose__input').attr.value,
      pending: current.control('comment-retry__text')?.children[0],
    }
    const currentStart = f.posts().length
    await currentConfirm()
    assert.deepEqual(afterReplay, { ids: [], writes: 0, draft, pending: nextText })
    assert.deepEqual(f.posts().slice(currentStart).map(call => call.payload.requestId), [nextId])
    assert.equal(current.control('comment-retry__action'), undefined)
    assert.equal(current.control('comment-compose__input').attr.value, draft)
  })
}

test('a long pending original stays rendered through a slow retry and another lost receipt', async t => {
  const render = compileTemplate(t, 'moment-detail')
  const f = fixture()
  const { page } = f
  await page.onLoad({ id: 'first' })
  const nodes = node => node?.tag ? [node, ...(node.children ?? []).flatMap(nodes)] : []
  const byClass = name => nodes(render(page.data)).find(node => node.attr?.class?.split(/\s+/).includes(name))
  const tap = name => boundEvent(page, byClass(name), 'tap')()
  const original = `${'合成长评论\n'.repeat(30)}原文末尾`
  const newDraft = '重试期间继续写的新评论'
  const receipt = deferred()
  f.mock.transport = async (event, send) => {
    const result = await send(event)
    if (event.action === once) {
      await receipt.promise
      throw new Error('response lost after commit')
    }
    return result
  }

  boundEvent(page, byClass('comment-compose__input'), 'input', { value: original })()
  const first = tap('comment-compose__send')
  assert.equal(byClass('comment-retry'), undefined, 'a fresh send is still awaiting its first result')
  receipt.resolve()
  await first
  tap('comment-retry__toggle')
  assert.equal(byClass('comment-retry__original')?.tag, 'wx-scroll-view')
  assert.equal(byClass('comment-retry__text').children[0], original)

  const retryReceipt = deferred()
  const transport = f.mock.transport
  f.mock.transport = async (event, send) => {
    if (event.action === once) await retryReceipt.promise
    return transport(event, send)
  }
  const retry = tap('comment-retry__action')
  t.after(async () => {
    retryReceipt.resolve()
    await retry
  })
  assert.equal(page.data.commentSubmitting, true)
  assert.equal(byClass('comment-retry__original')?.tag, 'wx-scroll-view', 'retry must keep the expanded scroll view rendered')
  assert.equal(byClass('comment-retry__text').children[0], original)
  assert.equal(byClass('comment-retry__toggle').attr.disabled, true)
  assert.equal(byClass('comment-retry__action').attr.disabled, true)
  assert.equal(byClass('comment-compose__send').children[0], '发送中…')
  boundEvent(page, byClass('comment-compose__input'), 'input', { value: newDraft })()
  retryReceipt.resolve()
  await retry
  assert.equal(byClass('comment-retry__original')?.tag, 'wx-scroll-view')
  assert.equal(byClass('comment-retry__text').children[0], original)
  assert.equal(byClass('comment-retry__action').attr.disabled, false)
  assert.equal(byClass('comment-compose__input').attr.value, newDraft)
  assert.equal(f.posts().length, 4)
  assert.ok(f.posts().every(post => post.payload.requestId === f.posts()[0].payload.requestId))
  assert.equal(f.writes(), 1)

  f.mock.transport = (event, send) => send(event)
  await tap('comment-retry__action')
  assert.deepEqual(f.posts().at(-1), f.posts()[0])
  assert.equal(f.writes(), 1)
  assert.equal(byClass('comment-retry'), undefined)
  assert.equal(byClass('comment-compose__input').attr.value, newDraft)
  assert.equal(byClass('comment__text').children[0], original)
  await tap('comment-compose__send')
  assert.notEqual(f.posts().at(-1).payload.requestId, f.posts()[0].payload.requestId)
  assert.equal(f.writes(), 2)
  assert.equal(byClass('comment-compose__input').attr.value, '')
})

for (const outcome of ['confirmed', 'lost after write', 'lost before write']) {
  test(`reopened WXML follows the original comment while typing a new draft (${outcome})`, async t => {
    const render = compileTemplate(t, 'moment-detail')
    const f = fixture()
    const field = (page, name) => renderNodes(render(page.data)).find(node => hasClass(node, name))
    const input = (page, value) => boundEvent(page, field(page, 'comment-compose__input'), 'input', { value })()
    const tap = (page, name) => {
      return boundEvent(page, field(page, name), 'tap')()
    }
    const started = deferred()
    const receipt = deferred()
    let online = true
    f.mock.transport = async (event, send) => {
      if (event.action === once && f.posts().length === 1) {
        started.resolve()
        await receipt.promise
        const result = outcome === 'lost before write' ? undefined : await send(event)
        if (outcome === 'confirmed') return result
      }
      if (!online) throw new Error('模拟网络已断开')
      return send(event)
    }

    const original = '回忆 A 的原评论'
    let newDraft = '回忆 A 的新草稿'
    const oldPage = f.page
    await oldPage.onLoad({ id: 'first' })
    input(oldPage, original)
    const sending = tap(oldPage, 'comment-compose__send')
    t.after(async () => {
      receipt.resolve()
      await sending
    })
    await started.promise
    oldPage.onUnload()
    const oldView = structuredClone(oldPage.data)
    const reopened = f.mount()
    await reopened.onLoad({ id: 'first' })
    assert.equal(field(reopened, 'comment__text'), undefined)
    assert.equal(field(reopened, 'comment-compose__send').children[0], '发送中…')
    assert.equal(field(reopened, 'comment-compose__send').attr.disabled, true)
    assert.equal(field(reopened, 'comment-retry__action'), undefined)
    input(reopened, newDraft)

    online = outcome === 'confirmed'
    receipt.resolve()
    await sending
    assert.deepEqual(structuredClone(oldPage.data), oldView)
    assert.deepEqual(f.toasts, [])
    assert.equal(field(reopened, 'comment-compose__input').attr.value, newDraft)
    assert.equal(field(reopened, 'comment-compose__send').children[0], '发送')
    assert.equal(f.writes(), Number(outcome !== 'lost before write'))

    let originalAttempts = 1
    if (outcome !== 'confirmed') {
      assert.equal(field(reopened, 'comment-retry').children[0].children[0], '有留言发送结果待确认')
      assert.equal(field(reopened, 'comment-retry__text').children[0], original)
      assert.equal(field(reopened, 'comment-retry__action').children[0], '用原文重试确认')
      const offlineRetry = tap(reopened, 'comment-retry__action')
      assert.equal(field(reopened, 'comment-compose__send').attr.disabled, true)
      newDraft += '\n断网时也继续写'
      input(reopened, newDraft)
      await offlineRetry
      assert.equal(f.toasts.at(-1), '模拟网络已断开')
      assert.equal(field(reopened, 'comment-retry__action').attr.disabled, false)
      assert.equal(f.writes(), Number(outcome === 'lost after write'))
      online = true
      await tap(reopened, 'comment-retry__action')
      originalAttempts = 5
    }
    assert.equal(field(reopened, 'comment-retry__action'), undefined)
    const renderedComments = renderNodes(render(reopened.data)).filter(node => hasClass(node, 'comment__text'))
    assert.deepEqual(renderedComments.map(node => node.children[0]), [original])
    assert.equal(f.writes(), 1)
    assert.equal(f.posts().length, originalAttempts)
    for (const post of f.posts()) assert.deepEqual(post, f.posts()[0])
    assert.equal(field(reopened, 'comment-compose__input').attr.value, newDraft)
    await tap(reopened, 'comment-compose__send')
    assert.equal(f.posts().at(-1).payload.content, newDraft)
    assert.notEqual(f.posts().at(-1).payload.requestId, f.posts()[0].payload.requestId)
    assert.equal(f.writes(), 2)
    reopened.onUnload()
  })
}

for (const departure of ['unload', 'hide', 'switch space']) {
  test(`comment receipt after a second departure (${departure})`, async t => {
    const render = compileTemplate(t, 'moment-detail')
    const f = fixture()
    const fields = (page, name) => renderNodes(render(page.data)).filter(node => hasClass(node, name))
    const field = (page, name) => fields(page, name)[0]
    const input = (page, value) => boundEvent(page, field(page, 'comment-compose__input'), 'input', { value })()
    const tap = (page, name) => {
      return boundEvent(page, field(page, name), 'tap')()
    }
    const started = deferred()
    const receipt = deferred()
    const original = '第一次发送的评论'
    const draft = '重开后继续写的新草稿\n第二行'
    let online = departure === 'unload'
    f.mock.transport = async (event, send) => {
      if (event.action !== once) return send(event)
      if (f.posts().length === 1) {
        started.resolve()
        await receipt.promise
        if (departure !== 'switch space') {
          // This request reached the server before the later session switch.
          const result = await f.main(event, 'author-a')
          if (online) return result
        }
      }
      if (!online) throw new Error('模拟评论回执丢失')
      return send(event)
    }

    const first = f.page
    await first.onLoad({ id: 'first' })
    input(first, original)
    const sending = tap(first, 'comment-compose__send')
    t.after(async () => {
      receipt.resolve()
      await sending
    })
    await started.promise
    first.onHide()
    first.onUnload()
    const firstView = structuredClone(first.data)

    const listeners = new Map()
    const second = f.mount({ channel: {
      on: (name, listener) => listeners.set(name, listener),
      off: (name, listener) => {
        assert.equal(listeners.get(name), listener)
        listeners.delete(name)
      },
      emit() {},
    } })
    await second.onLoad({ id: 'first' })
    assert.equal(field(second, 'comment-compose__send').children[0], '发送中…')
    assert.equal(field(second, 'comment-compose__send').attr.disabled, true)
    assert.equal(field(second, 'comment-retry__action'), undefined)
    input(second, draft)
    second.onHide()
    if (departure === 'unload') {
      second.onUnload()
      assert.equal(listeners.size, 0)
    }
    const secondView = structuredClone(second.data)

    let other, otherView
    if (departure === 'switch space') {
      f.setScope('author-a', 'other')
      other = f.mount()
      await other.onLoad({ id: 'outside' })
      input(other, '另一空间的新输入')
      otherView = structuredClone(other.data)
    }
    receipt.resolve()
    await sending
    assert.deepEqual(structuredClone(first.data), firstView, '原页面离开后不接收晚到回执')
    assert.deepEqual(structuredClone(second.data), secondView, '第二次离开后不再接收晚到回执')
    assert.deepEqual(f.toasts, [])
    if (other) {
      assert.deepEqual(structuredClone(other.data), otherView)
      assert.equal(field(other, 'comment-compose__input').attr.value, '另一空间的新输入')
      other.onHide()
      other.onUnload()
      f.setScope('author-a')
    }
    if (departure === 'switch space') {
      second.onUnload()
      assert.equal(listeners.size, 0)
    }

    const third = departure === 'hide' ? second : f.mount()
    if (third === second) await third.onShow()
    else await third.onLoad({ id: 'first' })
    assert.equal(field(third, 'comment-compose__input').attr.value, draft)
    assert.equal(field(third, 'comment-compose__send').children[0], '发送')
    assert.equal(f.writes(), Number(departure !== 'switch space'))
    if (departure !== 'unload') {
      assert.equal(field(third, 'comment-retry__text').children[0], original)
      assert.equal(field(third, 'comment-retry__action').children[0], '用原文重试确认')
      online = true
      const confirming = tap(third, 'comment-retry__action')
      assert.equal(field(third, 'comment-retry__action'), undefined)
      assert.equal(field(third, 'comment-compose__send').attr.disabled, true)
      await confirming
    }
    assert.equal(field(third, 'comment-retry__action'), undefined)
    assert.deepEqual(fields(third, 'comment__text').map(node => node.children[0]), [original])
    assert.equal(field(third, 'comment-compose__input').attr.value, draft)
    assert.equal(f.writes(), 1)
    assert.equal(f.posts().length, departure === 'unload' ? 1 : 3)
    assert.ok(f.posts().every(post => post.payload.requestId === f.posts()[0].payload.requestId))
    third.onUnload()
  })
}

async function verifyLateDetailReceipts(t, likeOutcome, commentOutcome) {
  const renderDetail = compileTemplate(t, 'moment-detail')
  const renderTimeline = compileTemplate(t, 'moments')
  const f = fixture()
  const prefetch = {
    feedCacheKey: JSON.stringify,
    invalidateMomentsFeedPrefetch() {},
    takePrefetchedFeed: async () => null,
  }
  const listState = {}
  vm.runInNewContext(loadTS('miniprogram/services/moments-list-state.ts'), {
    exports: listState, require: () => prefetch,
  })
  const receipt = deferred()
  const commentsStarted = deferred()
  const likes = new Map([
    ['first', { likedByA: false, likedByB: true, count: 1 }],
    ['second', { likedByA: false, likedByB: false, count: 0 }],
  ])
  let likeCommits = 0
  const feedReads = []
  const identity = { openid: 'author-a', role: 'A' }
  const timelineStore = {
    getIdentity: () => identity,
    getCouple: () => ({ id: 'space', startDate: '2020-01-01' }),
    getMomentsBriefStats: async () => ({ total: 2 }),
    getOnThisDayMoments: async () => [],
    getOldestRecapYear: async () => 2020,
    listMomentsPage: async () => {
      const items = Array.from(likes, ([id, summary]) => ({
        id, content: '测试回忆', layout: 'verse', likedByMe: summary.likedByA, likeCount: summary.count,
        commentCount: f.comments().filter(comment => comment.momentId === id).length,
      }))
      feedReads.push(items)
      return { items, total: items.length, hasMore: false, nextCursor: null }
    },
  }
  let timeline, activeDetail, detailLoading
  const navEvents = []
  const wx = {
    showToast: ({ title }) => f.toasts.push(title),
    navigateTo({ url, success, events }) {
      const id = new URL(url, 'https://fixture.invalid').searchParams.get('id')
      const listeners = new Map()
      const channel = {
        on: (name, listener) => listeners.set(name, listener),
        off: name => listeners.delete(name),
        emit(name, ...args) {
          navEvents.push([id, name, ...args])
          events[name]?.(...args)
        },
      }
      timeline.onHide()
      success({ eventChannel: channel })
      activeDetail = f.mount({ listState, channel, store: { getMomentLikes: async id => likes.get(id) } })
      detailLoading = activeDetail.onLoad({ id })
    },
  }
  const modules = {
    '../../services/store': timelineStore,
    '../../services/page-boot': { ensureCloudReadyState: async () => 'ready' },
    '../../services/session': { getSession: () => ({ status: 'ready' }) },
    '../../services/date': { todayKey: () => '2026-11-24' },
    '../../services/theme': { getThemeStyle: () => '', getThemeId: () => '', syncTheme() {} },
    '../../services/moments-list-state': listState,
    '../../services/moments-feed-cache': prefetch,
    '../../utils/tags': { MOMENT_TAG_FILTERS: [], tagLabel: () => '' },
    '../../utils/moments-timeline': {
      buildTimelineRows: items => items.map(scene => ({ key: scene.id, type: 'moment', scene })),
      scenesFromMoments: items => items,
    },
  }
  class FeedClock extends Date {
    static now() { return Date.parse('2026-11-24T12:00:00+08:00') }
  }
  vm.runInNewContext(loadTS('miniprogram/pages/moments/moments.ts'), {
    exports: {}, require: id => id === '../../utils/curated-sheet' ? loadCuratedSheet(wx) : modules[id], wx, Date: FeedClock, Page: page => { timeline = page },
    setTimeout: (callback, delay) => setTimeout(callback, delay).unref(), clearTimeout,
  })
  timeline.setData = (patch, done) => {
    for (const [key, value] of Object.entries(patch)) {
      const parts = key.replace(/\[(\d+)\]/g, '.$1').split('.')
      const field = parts.pop()
      const target = parts.reduce((object, part) => object[part], timeline.data)
      target[field] = value
    }
    done?.()
  }
  t.after(() => { receipt.resolve(); timeline.onUnload() })
  const text = node => typeof node === 'string' ? node : (node.children ?? []).map(text).join('')
  const scene = id => renderNodes(renderTimeline(timeline.data)).find(node =>
    node.attr?.bindtap === 'onTapScene' && node.attr['data-id'] === id)
  const pulseDisplay = node => [renderNodes(node).find(child => child.tag === 'wx-ui-icon')?.attr.name, text(node).trim()]
  const count = id => renderNodes(scene(id)).filter(node => hasClass(node, 'scene__pulse-item')).map(pulseDisplay)
  const open = async id => {
    const node = scene(id)
    timeline[node.attr.bindtap]({ currentTarget: { dataset: { id: node.attr['data-id'] } } })
    await detailLoading
    return activeDetail
  }
  const back = page => { page.onHide(); page.onUnload(); return timeline.onShow() }
  const field = (page, name) => renderNodes(renderDetail(page.data)).find(node => hasClass(node, name))
  const input = (page, value) => boundEvent(page, field(page, 'comment-compose__input'), 'input', { value })()
  const tap = (page, name) => boundEvent(page, field(page, name), 'tap')()
  f.mock.transport = async (event, send) => {
    if (event.action === 'setMomentLike') {
      await receipt.promise
      if (likeOutcome === 'rejected') return { ok: false, error: '点赞未写入' }
      const { momentId, liked } = event.payload
      const previous = likes.get(momentId)
      const summary = { ...previous, likedByA: liked, count: Number(liked) + Number(previous.likedByB) }
      if (previous.likedByA !== liked) likeCommits++
      likes.set(momentId, summary)
      if (likeOutcome === 'lost') throw new Error('点赞回执丢失')
      return { ok: true, data: summary }
    }
    if (event.action !== once) return send(event)
    commentsStarted.resolve()
    await receipt.promise
    if (commentOutcome === 'rejected') return { ok: false, commentRejected: true, error: '评论未写入' }
    const result = await send(event)
    if (commentOutcome === 'lost') throw new Error('评论回执丢失')
    return result
  }

  await timeline.onShow()
  const first = await open('first')
  const like = tap(first, 'like-btn')
  input(first, '回忆 A 已发送的原文')
  const comment = tap(first, 'comment-compose__send')
  await commentsStarted.promise
  input(first, '回忆 A 新草稿\n保留第二行')
  await back(first)
  assert.deepEqual(count('first'), [['heart', '1']])
  const second = await open('second')
  input(second, '回忆 B 的独立草稿')
  const secondBeforeReceipt = JSON.stringify(second.data)
  const firstAfterUnload = JSON.stringify(first.data)
  receipt.resolve()
  await Promise.all([like, comment])
  assert.equal(JSON.stringify(first.data), firstAfterUnload)
  assert.equal(JSON.stringify(second.data), secondBeforeReceipt)
  assert.deepEqual(f.toasts, [])
  const likeCalls = f.calls.filter(call => call.action === 'setMomentLike')
  assert.equal(likeCalls.length, likeOutcome === 'lost' ? 2 : 1)
  for (const call of likeCalls) assert.deepEqual(call.payload, { coupleId: 'space', momentId: 'first', liked: true })
  const liked = likeOutcome !== 'rejected'
  const commented = commentOutcome !== 'rejected'
  assert.equal(likeCommits, Number(liked))
  assert.equal(f.writes(), Number(commented))
  assert.deepEqual(navEvents.filter(event => event[1] === 'momentLikeChanged'),
    likeOutcome !== 'rejected' ? [['first', 'momentLikeChanged', 'first', true, 2]] : [])
  await back(second)
  const firstControls = [liked ? ['heart-fill', '2'] : ['heart', '1']]
  if (commented) firstControls.push(['comment', '1 条留言'])
  assert.deepEqual(count('first'), firstControls)
  assert.equal(feedReads.length, liked || commented ? 2 : 1)
  assert.deepEqual(count('second'), [['heart', '']])

  const reopened = await open('first')
  assert.deepEqual(pulseDisplay(field(reopened, 'like-btn')), liked ? ['heart-fill', '2'] : ['heart', '1'])
  assert.equal(field(reopened, 'comment__text')?.children[0], commented ? '回忆 A 已发送的原文' : undefined)
  if (commentOutcome === 'lost') {
    assert.equal(field(reopened, 'comment-retry__text').children[0], '回忆 A 已发送的原文')
    f.mock.transport = (event, send) => send(event)
    await tap(reopened, 'comment-retry__action')
    assert.equal(f.writes(), 1)
    assert.equal(f.posts().length, 3)
    assert.ok(f.posts().every(post => post.payload.requestId === f.posts()[0].payload.requestId))
  }
  assert.equal(field(reopened, 'comment-compose__input').attr.value, '回忆 A 新草稿\n保留第二行')
  assert.equal(field(reopened, 'comment-retry'), undefined)
  await back(reopened)
  const reopenedSecond = await open('second')
  assert.equal(field(reopenedSecond, 'comment-compose__input').attr.value, '回忆 B 的独立草稿')
  await back(reopenedSecond)
}

for (const [like, comment] of [['success', 'success'], ['rejected', 'lost'], ['lost', 'rejected'], ['rejected', 'rejected']]) {
  test(`delayed detail receipts reconcile after returning to the timeline (like ${like}, comment ${comment})`,
    t => verifyLateDetailReceipts(t, like, comment))
}

test('#71 a late receipt preserves a draft edited away and back in a newly opened page', async () => {
  const f = fixture()
  await f.page.onLoad({ id: 'first' })
  const received = deferred()
  const release = deferred()
  f.mock.transport = async (event, send) => {
    const result = await send(event)
    if (event.action === once) {
      received.resolve()
      await release.promise
    }
    return result
  }
  f.input('保留这段原文')
  const sending = f.send()
  await received.promise
  f.page.onUnload()
  const reopened = f.mount()
  await reopened.onLoad({ id: 'first' })
  assert.equal(reopened.data.commentUnconfirmed, true)
  reopened.onCommentInput({ detail: { value: '不同文字' } })
  reopened.onCommentInput({ detail: { value: '保留这段原文' } })
  // The original is still sending, even though the draft was edited back to the same text.
  assert.equal(reopened.data.commentSubmitting, true)
  await reopened.onSubmitComment()
  assert.equal(f.posts().length, 1)
  release.resolve()
  await sending
  assert.equal(reopened.data.commentSubmitting, false)
  await confirmOriginal(reopened)
  assert.equal(f.posts().length, 1)
  assert.equal(reopened.data.commentDraft, '保留这段原文')
  assert.equal(reopened.data.commentUnconfirmed, false)
})

test('#74 keeps the legacy all-items action and pages by timestamp and ID through a deleted boundary', async () => {
  const f = fixture()
  const ids = Array.from({ length: 43 }, (_, index) => `c${String(index).padStart(2, '0')}`)
  for (const id of ids) f.seedComment(id, id === 'c42' ? 2 : 1)
  f.seedComment('unrelated-moment', 1, 'second')
  f.seedComment('unrelated-space', 1, 'first', 'other')
  const read = cursor => f.main({ action: 'listCommentsPage', payload: { coupleId: 'space', momentId: 'first', cursor } })
  const legacy = await f.main({ action: 'listComments', payload: { coupleId: 'space', momentId: 'first' } })
  assert.deepEqual(legacy.data.map(c => c.id), ids)
  const first = await read(null)
  assert.deepEqual(first.data.items.map(c => c.id), ids.slice(0, 20))
  assert.deepEqual(first.data.nextCursor, { createdAt: 1, id: 'c19' })
  assert.equal((await f.main({ action: 'deleteComment', payload: { coupleId: 'space', commentId: 'c19' } })).ok, true)
  const second = await read(first.data.nextCursor)
  const third = await read(second.data.nextCursor)
  assert.deepEqual(second.data.items.map(c => c.id), ids.slice(20, 40))
  assert.deepEqual(third.data.items.map(c => c.id), ids.slice(40))
  assert.equal(third.data.nextCursor, null)
  assert.deepEqual(f.pageQueries.slice(1), Array.from({ length: 3 }, () => ({ order: ['createdAt', '_id'], limit: 21 })))
  assert.match((await read({ createdAt: '1', id: 'c19' })).error, /分页位置无效/)
})

for (const mode of ['current', 'retry', 'legacy']) {
  test(`T5:B1 一次直达第 61 条 · ${mode}`, async t => {
    const f = fixture()
    const ui = commentControls(t, f.page)
    const ids = Array.from({ length: 61 }, (_, index) => `c${String(index).padStart(2, '0')}`)
    for (const id of [...ids].reverse()) f.seedComment(id, id === 'c60' ? 2 : 1)
    f.seedComment('unrelated', 3, 'second')
    f.seedComment('other-space', 3, 'first', 'other')
    const latest = () => ui.find(node => node.attr?.['data-latest'] === true)
    const tapLatest = () => boundEvent(f.page, latest(), 'tap')()
    const requests = start => f.calls.slice(start).map(call => [call.action, call.payload.cursor?.id ?? null])
    const scrolls = []
    f.mock.pageScrollTo = ({ selector }) => scrolls.push(ui.find(node => `#${node.attr?.id}` === selector)?.attr['data-comment-id'])

    await f.page.onLoad({ id: 'first' })
    assert.deepEqual(requests(0), [['listCommentsPage', null]])
    assert.deepEqual(ui.commentIds(), ids.slice(0, 20))
    const draft = '未发送草稿\n保留换行'
    ui.input(draft)()
    let fail = mode === 'retry'
    f.mock.transport = async (event, send) => {
      if (event.action !== 'listLatestComments') return send(event)
      if (mode === 'legacy') return { ok: false, error: '未知 action: listLatestComments' }
      const reply = await send(event)
      return fail ? { ok: false, error: '模拟留言读取失败' } : reply
    }
    const descending = { order: ['createdAt', '_id'], directions: ['desc', 'desc'], limit: 21 }
    if (fail) {
      const start = f.calls.length, queryStart = f.pageQueries.length
      const stale = boundEvent(f.page, latest(), 'tap')
      await stale()
      assert.deepEqual(requests(start), [['listLatestComments', 'c19']])
      assert.deepEqual(f.pageQueries.slice(queryStart), [descending])
      assert.equal(commentNodeText(latest()), '最新留言未能加载，点此重试')
      assert.deepEqual(ui.commentIds(), ids.slice(0, 20))
      assert.equal(ui.control('comment-compose__input').attr.value, draft)
      assert.deepEqual(scrolls, [])
      await stale()
      assert.equal(f.calls.length, start + 1)
      fail = false
    }
    const start = f.calls.length, queryStart = f.pageQueries.length
    await tapLatest()
    const asc = { order: ['createdAt', '_id'], limit: 21 }
    if (mode === 'legacy') {
      assert.deepEqual(requests(start), [
        ['listLatestComments', 'c19'], ['listCommentsPage', 'c19'], ['listCommentsPage', 'c39'], ['listCommentsPage', 'c59'],
      ])
      assert.deepEqual(f.pageQueries.slice(queryStart), [asc, asc, asc])
      assert.deepEqual(ui.commentIds(), ids)
    } else {
      assert.deepEqual(requests(start), [['listLatestComments', 'c19']])
      assert.deepEqual(f.pageQueries.slice(queryStart), [descending])
      assert.deepEqual(ui.commentIds(), [...ids.slice(0, 20), ...ids.slice(41)])
      assert.equal(commentNodeText(ui.more()), '加载中间的留言')
    }
    assert.deepEqual(scrolls, ['c60'])
    t.diagnostic(`直达末页：云请求 ${f.calls.length - start}，留言查询 ${f.pageQueries.length - queryStart}，落点第 61 条`)
    assert.equal(ui.control('comment-compose__input').attr.value, draft)
    if (mode !== 'legacy') {
      const forward = f.calls.length
      await ui.loadMore()
      assert.deepEqual(ui.commentIds(), [...ids.slice(0, 40), ...ids.slice(41)])
      await ui.loadMore()
      assert.deepEqual(ui.commentIds(), ids)
      await ui.loadMore()
      assert.deepEqual(requests(forward), [['listCommentsPage', 'c19'], ['listCommentsPage', 'c39'], ['listCommentsPage', 'c59']])
    }
    assert.deepEqual(ui.commentIds(), ids)
    assert.equal(latest(), undefined)
    assert.equal(ui.more(), undefined)
    assert.equal(ui.control('comment-compose__input').attr.value, draft)
    assert.equal(f.writes(), 0)
  })
}

test('第435轮 从评论标题直达末页，失败后重试并保留草稿', async t => {
  const f = fixture()
  const ids = Array.from({ length: 61 }, (_, i) => `c${String(i).padStart(2, '0')}`)
  for (const id of ids) f.seedComment(id, 1)
  const ui = commentControls(t, f.page)
  await f.page.onLoad({ id: 'first' })
  ui.input('看完最新留言再发')()
  const shortcut = () => ui.control('comments__jump-latest-page')
  t.diagnostic(`评论标题直达控件=${Number(!!shortcut())}，现有首批留言=${ui.commentIds().length}`)
  assert.equal(ui.commentIds().length, 20)
  assert.equal(shortcut()?.tag, 'wx-button')

  const start = f.calls.length
  const pending = deferred()
  f.mock.transport = async () => {
    await pending.promise
    throw new Error('模拟读取失败')
  }
  const firstTap = boundEvent(f.page, shortcut(), 'tap')
  const firstRead = firstTap()
  try {
    assert.equal(ui.commentIds().length, 20)
    t.diagnostic(`评论标题就地等待提示=${Number(commentNodeText(shortcut()) === '正在读取最新留言…')}`)
    assert.equal(commentNodeText(shortcut()), '正在读取最新留言…')
    assert.equal(shortcut().attr.disabled, true)
    await firstTap()
    assert.equal(f.calls.length - start, 1)
    assert.equal(ui.control('comment-compose__input').attr.value, '看完最新留言再发')
  } finally {
    pending.resolve()
    await firstRead
  }
  assert.match(commentNodeText(shortcut()), /重试/)
  f.mock.transport = (event, send) => send(event)
  const retryTap = boundEvent(f.page, shortcut(), 'tap')
  await firstTap()
  assert.equal(f.calls.length - start, 1)
  await retryTap()
  assert.deepEqual(f.calls.slice(start).map(call => call.action), ['listLatestComments', 'listLatestComments'])
  assert.equal(ui.commentIds().at(-1), 'c60')
  assert.equal(shortcut(), undefined)
  assert.equal(ui.control('comment-compose__input').attr.value, '看完最新留言再发')
  assert.equal(f.writes(), 0)
  t.diagnostic('无需越过 20 条已加载留言，首击和重试各读一次末页，保留草稿且写入 0 次')
})

test('T5:B1 末页在途期间保留发送和删除回执，返页仅读原先前缀', async t => {
  const f = fixture()
  const ui = commentControls(t, f.page)
  const ids = Array.from({ length: 61 }, (_, i) => `c${String(i).padStart(2, '0')}`)
  for (const id of ids) f.seedComment(id, 1)
  await f.page.onLoad({ id: 'first' })
  const read = deferred(), resume = deferred()
  f.mock.transport = async (event, send) => {
    const result = await send(event)
    if (event.action === 'listLatestComments') {
      read.resolve(result.data.items)
      await resume.promise
    }
    return result
  }
  ui.input('读取末页期间发布')()
  const control = ui.find(node => node.attr?.['data-latest'] === true)
  const jump = boundEvent(f.page, control, 'tap')
  const loading = jump()
  t.after(async () => { resume.resolve(); await loading })
  const snapshot = await read.promise
  assert.equal(snapshot.at(-1).id, 'c60')
  await jump()
  await ui.tap('comment-compose__send')()
  const posted = f.comments().find(comment => comment.content === '读取末页期间发布')._id
  ui.input('新的草稿')()
  ui.remove('c00')
  await f.mock.confirmDelete()
  resume.resolve()
  await loading
  assert.equal(f.calls.filter(call => call.action === 'listLatestComments').length, 1)
  const visible = [...ids.slice(1, 20), ...ids.slice(41), posted]
  assert.deepEqual(ui.commentIds(), visible)
  assert.equal(ui.control('comment-compose__input').attr.value, '新的草稿')
  const start = f.calls.length
  f.page.onHide()
  await f.page.onShow()
  assert.deepEqual(f.calls.slice(start).map(({ action, payload }) => [action, payload.cursor]), [['listCommentsPage', null]])
  assert.equal(ui.commentIds().at(-1), posted)
  assert.equal(ui.commentIds().includes('c00'), false)
  assert.equal(ui.control('comment-compose__input').attr.value, '新的草稿')
})

test('T5:B1 末页传输异常即使包含未知动作字样也不触发旧云回退', async t => {
  const f = fixture()
  for (let i = 0; i < 25; i++) f.seedComment(`c${String(i).padStart(2, '0')}`, 1)
  const ui = commentControls(t, f.page)
  await f.page.onLoad({ id: 'first' })
  f.mock.transport = async () => { throw new Error('未知 action: listLatestComments') }
  const start = f.calls.length, queryStart = f.pageQueries.length
  const jump = () => boundEvent(f.page, ui.find(node => node.attr?.['data-latest'] === true), 'tap')()
  await jump()
  assert.deepEqual(f.calls.slice(start).map(call => call.action), ['listLatestComments'])
  assert.equal(f.pageQueries.length, queryStart)
  assert.equal(f.page.data.commentsMoreStatus, 'latest-error')
  f.mock.transport = (event, send) => send(event)
  await jump()
  assert.deepEqual(ui.commentIds(), Array.from({ length: 25 }, (_, i) => `c${String(i).padStart(2, '0')}`))
  assert.equal(ui.more(), undefined)
})

test('detail shows the full legacy comment list when the cloud lacks comment pagination', async t => {
  const f = fixture()
  const ui = commentControls(t, f.page)
  const ids = Array.from({ length: 61 }, (_, index) => `c${String(index).padStart(2, '0')}`)
  for (const id of ids) f.seedComment(id, 1)
  f.seedComment('other-moment', 1, 'second')
  f.mock.transport = (event, send) => event.action === 'listCommentsPage'
    ? { ok: false, error: '未知 action: listCommentsPage' }
    : send(event)

  await f.page.onLoad({ id: 'first' })
  assert.equal(f.page.data.commentsStatus, 'ready')
  assert.deepEqual(ui.commentIds(), ids)
  assert.equal(ui.more(), undefined)
  assert.equal(f.page.data.commentsHasMore, false)
  const scope = { coupleId: 'space', momentId: 'first' }
  assert.deepEqual(f.calls, [
    { action: 'listCommentsPage', payload: { ...scope, cursor: null } },
    { action: 'listComments', payload: scope },
  ])
})

test('comment pagination only falls back on the first page for the matching business error', async () => {
  const f = fixture()
  for (const [transport, attempts] of [
    [() => ({ ok: false, error: '无权访问' }), 1],
    [() => ({ ok: false, error: '未知 action: otherAction' }), 1],
    [() => { throw new Error('未知 action: listCommentsPage') }, 2],
  ]) {
    f.mock.transport = transport
    f.calls.length = 0
    await f.page.onLoad({ id: 'first' })
    assert.equal(f.page.data.commentsStatus, 'error')
    assert.deepEqual(f.calls.map(call => call.action), Array(attempts).fill('listCommentsPage'))
  }

  for (let index = 0; index < 21; index++) f.seedComment(`c${index}`, index)
  f.mock.transport = (event, send) => send(event)
  await f.page.onLoad({ id: 'first' })
  assert.equal(f.page.data.commentsHasMore, true)
  f.mock.transport = () => ({ ok: false, error: '未知 action: listCommentsPage' })
  f.calls.length = 0
  await f.page.onLoadMoreComments()
  assert.equal(f.page.data.commentsMoreStatus, 'error')
  assert.equal(f.page.data.comments.length, 20)
  assert.deepEqual(f.calls.map(call => call.action), ['listCommentsPage'])
})

for (const [label, committed, firstReadFails, rejectedRetry] of [
  ['回执丢失但删除已提交', true, false],
  ['删除已提交但回执和首次回查均丢失', true, true],
  ['删除未提交且首次回查失败', false, true],
  ['首次删除已提交，自动重试被拒后仍回查', true, false, true],
]) {
  test(label, async t => {
    const render = compileTemplate(t, 'moment-detail')
    const f = fixture()
    const { page } = f
    const ids = Array.from({ length: 22 }, (_, index) => `c${index.toString().padStart(2, '0')}`)
    for (const id of ids) f.seedComment(id, 1)
    const target = ids[20]
    const visible = () => Array.from(page.data.comments, comment => comment.id)
    const retryButton = () => renderNodes(render(page.data)).find(node => node.attr?.bindtap === 'onConfirmCommentDelete')
    await page.onLoad({ id: 'first' })
    await page.onLoadMoreComments()
    assert.deepEqual(visible(), ids)

    let offline = firstReadFails
    let deleteAttempts = 0
    f.mock.transport = async (event, send) => {
      if (event.action === 'deleteComment') {
        if (++deleteAttempts > 1 && rejectedRetry) return { ok: false, error: '本次重试被拒绝' }
        if (committed) assert.equal((await send(event)).ok, true)
        throw new Error('模拟删除响应丢失')
      }
      if (event.action === 'getCommentDeleteStatus' && offline) throw new Error('模拟回查失败')
      return send(event)
    }
    const start = f.calls.length
    page.onDeleteComment({ currentTarget: { dataset: { id: target } } })
    await f.mock.confirmDelete()
    assert.ok(f.calls.slice(start).some(call => call.action === 'getCommentDeleteStatus'))
    const writeAttempts = () => f.calls.slice(start).filter(call => call.action === 'deleteComment')
    const initialWrites = writeAttempts()
    assert.ok(initialWrites.length > 0)
    assert.ok(initialWrites.every(call => call.payload.commentId === target))
    assert.deepEqual(visible(), ids.filter(id => id !== target))
    if (firstReadFails) {
      const retry = retryButton()
      assert.equal(retry?.attr['data-id'], target)
      await boundEvent(page, retry, 'tap')()
      assert.equal(retryButton()?.attr['data-id'], target, '再次回查失败后仍可确认')
      offline = false
      await boundEvent(page, retryButton(), 'tap')()
    }
    assert.deepEqual(visible(), committed ? ids.filter(id => id !== target) : ids)
    assert.equal(retryButton(), undefined)
    assert.deepEqual(writeAttempts(), initialWrites, '手动确认只读，不重新删除')
    assert.ok(f.calls.slice(start).every(call => call.action !== 'listCommentsPage'), '跨越分页边界的目标直接点读')
  })
}

test('切后台使尚未确认的评论删除失效，回到前台可以重新确认', async () => {
  const f = fixture()
  const { page } = f
  f.seedComment('target', 1)
  await page.onLoad({ id: 'first' })
  const event = { currentTarget: { dataset: { id: 'target' } } }
  page.onDeleteComment(event)
  const oldConfirm = f.mock.confirmDelete
  page.onHide()
  await oldConfirm()
  assert.equal(f.calls.filter(call => call.action === 'deleteComment').length, 0)
  assert.deepEqual(f.comments().map(comment => comment._id), ['target'])

  await page.onShow()
  page.onDeleteComment(event)
  await f.mock.confirmDelete()
  assert.equal(f.calls.filter(call => call.action === 'deleteComment').length, 1)
  assert.deepEqual(f.comments(), [])
})

test('#129 reconciles a delayed deletion and a stale list when returning to the same moment', async () => {
  for (const receiptFirst of [false, true]) {
    const f = fixture()
    const { page } = f
    f.seedComment('target', 1)
    f.seedComment('neighbor', 1, 'second')
    await page.onLoad({ id: 'first' })
    const visible = () => Array.from(page.data.comments, comment => comment.id)
    const remove = () => page.onDeleteComment({ currentTarget: { dataset: { id: 'target' } } })
    remove()
    const confirm = f.mock.confirmDelete
    const sent = deferred()
    const commit = deferred()
    const committed = deferred()
    const receipt = deferred()
    const listed = deferred()
    const releaseList = deferred()
    f.mock.transport = async (event, send) => {
      if (event.action === 'deleteComment') {
        sent.resolve()
        await commit.promise
        const result = await send(event)
        committed.resolve(result)
        await receipt.promise
        return result
      }
      const result = await send(event)
      if (event.payload.momentId === 'first') {
        listed.resolve(result)
        await releaseList.promise
      }
      return result
    }
    const deleting = confirm()
    await sent.promise
    await page.goNeighbor('next')
    assert.deepEqual(visible(), ['neighbor'])
    const returning = page.goNeighbor('prev')
    const snapshot = await listed.promise
    assert.deepEqual(snapshot.data.items.map(comment => comment.id), ['target'])
    let pendingVisible
    if (!receiptFirst) {
      releaseList.resolve()
      await returning
      pendingVisible = visible()
    }
    commit.resolve()
    assert.equal((await committed.promise).ok, true)
    receipt.resolve()
    await deleting
    releaseList.resolve()
    await returning
    assert.deepEqual(f.comments().map(comment => comment._id), ['neighbor'])
    assert.deepEqual(visible(), [])
    if (!receiptFirst) assert.deepEqual(pendingVisible, [])
    assert.equal(page.data.commentsStatus, 'empty')
    assert.equal(f.calls.filter(call => call.action === 'deleteComment').length, 1)
  }
})

test('#129 restores only the latest snapshot on failure and rejects an expired modal', async () => {
  const f = fixture()
  const { page } = f
  f.seedComment('target', 1)
  await page.onLoad({ id: 'first' })
  const open = () => {
    page.onDeleteComment({ currentTarget: { dataset: { id: 'target' } } })
    return f.mock.confirmDelete
  }
  const expired = open()
  await page.goNeighbor('next')
  await page.goNeighbor('prev')
  await expired()
  assert.equal(f.calls.filter(call => call.action === 'deleteComment').length, 0)

  for (const latestContent of ['更新快照', null]) {
    const receipt = deferred()
    f.mock.transport = async (event, send) => {
      if (event.action === 'deleteComment') {
        await receipt.promise
        return { ok: false, error: '删除失败' }
      }
      const result = await send(event)
      if (event.payload.momentId === 'first') {
        if (latestContent === null) result.data.items = []
        else result.data.items[0].content = latestContent
      }
      return result
    }
    const deleting = open()()
    await page.goNeighbor('next')
    await page.goNeighbor('prev')
    assert.equal(page.data.comments.length, 0)
    receipt.resolve()
    await deleting
    assert.deepEqual(Array.from(page.data.comments, c => c.content), latestContent ? [latestContent] : [])
    assert.equal(page.data.commentsStatus, latestContent ? 'ready' : 'empty')
  }
  assert.deepEqual(f.toasts, ['删除失败', '删除失败'])
})

test('#129 a failed delete cannot restore an old space comment or show its error in the new space', async t => {
  const f = fixture()
  const { page } = f
  const ui = commentControls(t, page)
  f.seedComment('old-space', 1)
  f.seedComment('new-space', 1, 'first', 'other')
  await page.onLoad({ id: 'first' })
  const receipt = deferred()
  f.mock.transport = async (event, send) => {
    if (event.action !== 'deleteComment') return send(event)
    await receipt.promise
    return { ok: false, error: '删除失败' }
  }
  ui.remove('old-space')
  const deleting = f.mock.confirmDelete()
  page.onHide()
  f.setScope('author-a', 'other')
  await page.onShow()
  receipt.resolve()
  await deleting
  assert.deepEqual(Array.from(page.data.comments, c => c.id), ['new-space'])
  assert.equal(page.data.commentsStatus, 'ready')
  assert.deepEqual(f.toasts, [])
})

test('#69 and #74 keep chronological order with two deletion failures and a write during pagination', async () => {
  const f = fixture()
  const ids = Array.from({ length: 24 }, (_, index) => `c${String(index).padStart(2, '0')}`)
  for (const id of ids) f.seedComment(id, 1)
  await f.page.onLoad({ id: 'first' })
  const visible = () => Array.from(f.page.data.comments, c => c.id)
  assert.deepEqual(visible(), ids.slice(0, 20))
  assert.equal(f.page.data.commentsHasMore, true)

  const pageRead = deferred()
  const releasePage = deferred()
  const write = deferred()
  const releaseWrite = deferred()
  const deleteReplies = { c00: deferred(), c01: deferred() }
  f.mock.transport = async (event, send) => {
    if (event.action === 'deleteComment') {
      await deleteReplies[event.payload.commentId].promise
      return { ok: false, error: 'delete failed' }
    }
    const response = await send(event)
    if (event.action === once) {
      write.resolve(response.data.id)
      await releaseWrite.promise
    } else if (event.action === 'listCommentsPage' && event.payload.cursor) {
      pageRead.resolve(response.data)
      await releasePage.promise
    }
    return response
  }
  const remove = id => {
    f.page.onDeleteComment({ currentTarget: { dataset: { id } } })
    return f.mock.confirmDelete()
  }
  const firstDelete = remove('c00')
  const secondDelete = remove('c01')
  const duplicateDelete = remove('c00')
  assert.deepEqual(visible(), ids.slice(2, 20))
  f.input('翻页期间发出')
  const posting = f.send()
  const postedId = await write.promise
  const loading = f.page.onLoadMoreComments()
  const duplicatePage = f.page.onLoadMoreComments()
  const next = await pageRead.promise
  assert.equal(next.items.at(-1).id, postedId)

  deleteReplies.c00.resolve()
  await firstDelete
  releasePage.resolve()
  await loading
  assert.deepEqual(visible(), [ids[0], ...ids.slice(2), postedId])
  deleteReplies.c01.resolve()
  await secondDelete
  releaseWrite.resolve()
  await posting
  await Promise.all([duplicateDelete, duplicatePage])
  assert.deepEqual(visible(), [...ids, postedId])
  assert.equal(f.page.data.commentDraft, '')
  assert.equal(f.page.data.commentsHasMore, false)
  assert.deepEqual(f.calls.filter(call => call.action === 'deleteComment').map(call => call.payload.commentId), ['c00', 'c01'])
  assert.equal(f.calls.filter(call => call.action === 'listCommentsPage' && call.payload.cursor).length, 1)
  assert.equal(f.posts().length, 1)
  assert.equal(f.writes(), 1)
})

test('P2-C 留言纯追加仅发送新增下标和分页状态', async t => {
  const f = fixture()
  const ids = Array.from({ length: 27 }, (_, index) => `append-${index}`)
  ids.forEach((id, index) => f.seedComment(id, index + 1))
  await f.page.onLoad({ id: 'first' })
  t.after(() => f.page.onUnload())
  const patches = []
  const setData = f.page.setData
  f.page.setData = (patch, rendered) => {
    patches.push(patch)
    setData(patch, rendered)
  }
  await f.page.onLoadMoreComments()
  assert.deepEqual(Array.from(f.page.data.comments, row => row.id), ids)
  assert.equal(f.page.data.commentsHasMore, false)
  assert.ok(patches.every(patch => !Object.hasOwn(patch, 'comments')))
  assert.deepEqual(patches.flatMap(patch => Object.keys(patch).filter(key => key.startsWith('comments['))),
    ids.slice(20).map((_, index) => `comments[${index + 20}]`))
})

test('已发送评论显示在分页缺口之后，失败重试后只合并一次', async () => {
  const f = fixture()
  const ids = Array.from({ length: 45 }, (_, index) => `c${String(index).padStart(2, '0')}`)
  for (const id of ids) f.seedComment(id, 1)
  await f.page.onLoad({ id: 'first' })
  f.input('刚发送的评论')
  await f.send()
  const postedId = f.comments().find(comment => comment.content === '刚发送的评论')._id
  const visible = () => Array.from(f.page.data.comments, comment => comment.id)
  const afterGap = () => Array.from(f.page.data.commentsAfterGap, comment => comment.id)
  assert.deepEqual(visible(), ids.slice(0, 20))
  assert.deepEqual(afterGap(), [postedId])
  assert.equal(f.page.data.commentDraft, '')
  assert.equal(f.page.data.commentsHasMore, true)
  assert.match(source.template, /wx:for="{{comments}}"[\s\S]*bindtap="onLoadMoreComments"[\s\S]*加载中间的留言[\s\S]*wx:for="{{commentsAfterGap}}"/)

  f.mock.transport = (event, send) => event.action === 'listCommentsPage'
    ? { ok: false, error: 'comments unavailable' }
    : send(event)
  await f.page.onLoadMoreComments()
  assert.equal(f.page.data.commentsMoreStatus, 'error')
  assert.deepEqual(visible(), ids.slice(0, 20))
  assert.deepEqual(afterGap(), [postedId])

  f.mock.transport = (event, send) => send(event)
  await f.page.onLoadMoreComments()
  assert.deepEqual(visible(), ids.slice(0, 40))
  assert.deepEqual(afterGap(), [postedId])
  assert.equal(f.page.data.commentsHasMore, true)
  await f.page.onLoadMoreComments()
  assert.deepEqual(visible(), [...ids, postedId])
  assert.deepEqual(afterGap(), [])
  assert.equal(f.page.data.commentsHasMore, false)
  assert.equal(f.writes(), 1)
})

test('#33 看图返回保留 40 条、读取深度和评论位置，失败和期间删除可恢复', async () => {
  const f = fixture()
  const photo = 'https://example.test/image.jpg'
  const page = f.mount({ store: {
    getMoment: async id => ({ id, kind: 'post', images: [photo], authorRole: 'A', content: '' }),
  } })
  const ids = Array.from({ length: 45 }, (_, i) => `c${String(i).padStart(2, '0')}`)
  for (const id of ids) f.seedComment(id, 1)
  await page.onLoad({ id: 'first' })
  await page.onLoadMoreComments()
  const visible = () => Array.from(page.data.comments, comment => comment.id)
  assert.deepEqual(visible(), ids.slice(0, 40))
  const src = page.data.item.images[0]
  const event = { currentTarget: { dataset: src } }
  page.onImgLoad(event)
  let previews = 0
  f.mock.previewImage = options => { previews++; options.success?.(); page.onHide() }
  await page.onTapImage(event)
  assert.equal(previews, 1)

  f.mock.transport = (event, send) => event.action === 'listCommentsPage' && event.payload.cursor
    ? { ok: false, error: '第二页暂不可用' }
    : send(event)
  await page.onShow()
  page.onHide()
  await page.onShow()
  assert.equal(page.data.commentsStatus, 'error')
  assert.deepEqual(visible(), ids.slice(0, 40))

  let allowRead
  const hold = new Promise(resolve => { allowRead = resolve })
  const requested = deferred()
  f.mock.transport = async (event, send) => {
    const result = await send(event)
    if (event.action === 'listCommentsPage' && event.payload.cursor) { requested.resolve(); await hold }
    return result
  }
  const scrolls = []
  f.mock.pageScrollTo = options => scrolls.push(options.scrollTop)
  let measurements = 0
  page.measureComments = async () => {
    const top = measurements++ ? 34 : 10
    return { rows: [{ top, bottom: top + 55, dataset: { commentId: 'c30' } }], scrollTop: 1100 }
  }
  const reload = page.onRetryComments()
  await requested.promise
  assert.deepEqual(visible(), ids.slice(0, 40))
  page.onDeleteComment({ currentTarget: { dataset: { id: 'c24' } } })
  await f.mock.confirmDelete()
  allowRead()
  await reload
  assert.deepEqual(visible(), ids.slice(0, 40).filter(id => id !== 'c24'))
  assert.deepEqual(scrolls, [1124])
  await page.onLoadMoreComments()
  assert.deepEqual(visible(), ids.filter(id => id !== 'c24'))
})

test('#71 sending edited text keeps the original unresolved request available across pages', async t => {
  const f = fixture()
  const ui = commentControls(t, f.page)
  await f.page.onLoad({ id: 'first' })
  f.mock.transport = async (event, send) => {
    const response = await send(event)
    if (event.action === once && event.payload.content === '原请求') throw new Error('response lost')
    return response
  }
  f.input('原请求')
  await f.send()
  assert.equal(f.page.data.commentRetryDraft, true)
  await ui.confirm('另一条评论')()
  assert.equal(f.posts()[2].payload.content, '另一条评论')
  assert.notEqual(f.posts()[2].payload.requestId, f.posts()[0].payload.requestId)
  assert.equal(f.page.data.commentDraft, '')
  assert.equal(f.page.data.commentUnconfirmed, true)
  f.page.onUnload()

  const reopened = f.mount()
  await reopened.onLoad({ id: 'first' })
  assert.equal(reopened.data.commentDraft, '')
  assert.equal(reopened.data.commentUnconfirmed, true)
  assert.equal(reopened.data.commentUnconfirmedText, '原请求')
  f.mock.transport = (event, send) => send(event)
  await confirmOriginal(reopened)
  assert.deepEqual(f.posts()[3], f.posts()[0])
  assert.equal(f.writes(), 2)
  assert.equal(reopened.data.comments.length, 2)
  assert.equal(reopened.data.commentUnconfirmed, false)
})

test('第159轮 旧评论分页控件不会继续翻页或代替当前重试', async t => {
  const f = fixture()
  const { page } = f
  const ui = commentControls(t, page)
  const ids = Array.from({ length: 43 }, (_, index) => `c${String(index).padStart(2, '0')}`)
  for (const id of ids) f.seedComment(id, 1)
  await page.onLoad({ id: 'first' })

  const more = ui.more
  const tapMore = () => boundEvent(page, more(), 'tap')
  const cursors = () => f.calls.filter(call => call.action === 'listCommentsPage').map(call => call.payload.cursor?.id ?? null)
  assert.deepEqual(ui.commentIds(), ids.slice(0, 20))
  assert.equal(more().tag, 'wx-button')
  const firstMore = tapMore()
  await firstMore()
  assert.deepEqual(cursors(), [null, 'c19'])
  assert.deepEqual(ui.commentIds(), ids.slice(0, 40))

  await firstMore()
  assert.deepEqual({ extraCursors: cursors().slice(2), rows: ui.commentIds().length },
    { extraCursors: [], rows: 40 }, '上一页控件的迟到点击不应读取第三页')

  f.mock.transport = (event, send) => event.action === 'listCommentsPage' && event.payload.cursor?.id === 'c39'
    ? { ok: false, error: '第三页暂不可用' }
    : send(event)
  const nextMore = tapMore()
  await nextMore()
  assert.equal(more().tag, 'wx-button')
  assert.equal(more().children[0], '更多留言未能加载，点此重试')
  assert.deepEqual(ui.commentIds(), ids.slice(0, 40))
  const retry = tapMore()
  f.mock.transport = (event, send) => send(event)
  await nextMore()
  assert.deepEqual(cursors(), [null, 'c19', 'c39'])
  assert.equal(more().children[0], '更多留言未能加载，点此重试')

  await retry()
  assert.deepEqual(cursors(), [null, 'c19', 'c39', 'c39'])
  assert.deepEqual(ui.commentIds(), ids)
  assert.equal(more(), undefined)
})

test('第159轮 返页后迟到的旧删除核对不能恢复已删除的评论', async t => {
  const f = fixture()
  const { page } = f
  const ui = commentControls(t, page)
  f.seedComment('target', 1)
  f.seedComment('kept', 2)
  await page.onLoad({ id: 'first' })

  const deleteButton = () => ui.find(node => node.attr?.bindtap === 'onCommentActions' && node.attr['data-id'] === 'target')
  const checkButton = () => ui.find(node => node.attr?.bindtap === 'onConfirmCommentDelete')
  const deletes = () => f.calls.filter(call => call.action === 'deleteComment').map(call => call.payload.commentId)
  const reads = () => f.calls.filter(call => call.action === 'getCommentDeleteStatus')
  boundEvent(page, deleteButton(), 'tap')()
  await f.mock.confirmDelete(false)
  assert.deepEqual(deletes(), [])
  assert.deepEqual(ui.commentIds(), ['target', 'kept'])

  let commit
  f.mock.transport = async (event, send) => {
    if (event.action === 'deleteComment') {
      commit ??= () => send(event)
      throw new Error('删除回执丢失')
    }
    return { ok: false, error: '首次核对暂不可用' }
  }
  boundEvent(page, deleteButton(), 'tap')()
  await f.mock.confirmDelete()
  assert.deepEqual(deletes(), ['target', 'target'])
  assert.deepEqual(ui.commentIds(), ['kept'])
  assert.equal(checkButton()?.attr['data-id'], 'target')

  const checked = deferred()
  const release = deferred()
  t.after(() => release.resolve())
  let holdCheck = true
  f.mock.transport = async (event, send) => {
    const result = await send(event)
    if (event.action === 'getCommentDeleteStatus' && holdCheck) {
      holdCheck = false
      checked.resolve(result.data.comment?.id)
      await release.promise
    }
    return result
  }
  const checking = boundEvent(page, checkButton(), 'tap')()
  assert.equal(await checked.promise, 'target')
  page.onHide()
  assert.equal((await commit()).ok, true)
  await page.onShow()
  assert.deepEqual(f.comments().map(comment => comment._id), ['kept'])
  assert.deepEqual(ui.commentIds(), ['kept'])

  release.resolve()
  await checking
  assert.deepEqual(ui.commentIds(), ['kept'], '迟到的核对只读到了删除提交前的评论')
  assert.equal(checkButton()?.attr['data-id'], 'target')
  const readCount = reads().length
  await boundEvent(page, checkButton(), 'tap')()
  assert.equal(reads().length - readCount, 1)
  assert.deepEqual(deletes(), ['target', 'target'])
  assert.deepEqual(ui.commentIds(), ['kept'])
  assert.equal(checkButton(), undefined)
})

for (const deleted of [true, false]) {
  test(`第163轮 返页补齐后${deleted ? '清除另一端已删除的评论' : '保留另一端未删除的评论'}`, async t => {
    const f = fixture()
    const { page } = f
    const render = compileTemplate(t, 'moment-detail')
    const ui = commentControls(t, page, render)
    const ids = Array.from({ length: 45 }, (_, i) => `c${String(i).padStart(2, '0')}`)
    for (const id of ids) f.seedComment(id, 1)
    await page.onLoad({ id: 'first' })
    assert.deepEqual(ui.commentIds(), ids.slice(0, 20))
    ui.input('另一端可见的评论')()
    await ui.tap('comment-compose__send')()
    const postedId = f.comments().find(comment => comment.content === '另一端可见的评论')._id
    assert.deepEqual(ui.commentIds(), [...ids.slice(0, 20), postedId])
    page.onHide()

    const otherPage = f.mount()
    const otherUi = commentControls(t, otherPage, render)
    await otherPage.onLoad({ id: 'first' })
    await otherUi.loadMore()
    await otherUi.loadMore()
    assert.deepEqual(otherUi.commentIds(), [...ids, postedId])
    if (deleted) {
      otherUi.remove(postedId)
      await f.mock.confirmDelete()
      assert.deepEqual(otherUi.commentIds(), ids)
    }
    const expected = deleted ? ids : [...ids, postedId]

    const start = f.calls.length
    await page.onShow()
    assert.deepEqual(ui.commentIds(), [...ids.slice(0, 20), postedId])
    assert.equal(ui.more().children[0], '加载中间的留言')
    await ui.loadMore()
    assert.deepEqual(ui.commentIds(), [...ids.slice(0, 40), postedId])
    assert.equal(ui.more().children[0], '加载中间的留言')
    await ui.loadMore()
    assert.equal(ui.more(), undefined)
    const visible = ui.commentIds()
    assert.deepEqual(f.calls.slice(start).filter(call => call.action === 'listCommentsPage')
      .map(call => call.payload.cursor?.id ?? null), [null, 'c19', 'c39'])

    page.onUnload()
    const reopened = f.mount()
    const reopenedUi = commentControls(t, reopened, render)
    await reopened.onLoad({ id: 'first' })
    await reopenedUi.loadMore()
    await reopenedUi.loadMore()
    assert.deepEqual(reopenedUi.commentIds(), expected)
    assert.equal(reopenedUi.more(), undefined)
    assert.equal(visible.length, expected.length, '返页后补齐与重开全读的评论数一致')
    assert.deepEqual(visible, expected)
  })
}

for (const gapIsCovered of [true, false]) {
  test(`第163轮 同时间戳的已删评论${gapIsCovered ? '进入已读范围时清除' : '留到空末页确认后清除'}`, async t => {
    const f = fixture()
    const { page } = f
    const render = compileTemplate(t, 'moment-detail')
    const ui = commentControls(t, page, render)
    const ids = Array.from({ length: 39 }, (_, i) => `c${String(i).padStart(2, '0')}`)
    for (const id of ids) f.seedComment(id, 1)
    await page.onLoad({ id: 'first' })
    await ui.confirm('与分页边界同一时间的评论')()
    const posted = f.comments().find(comment => comment.content === '与分页边界同一时间的评论')
    // 真实回执使用 32 位十六进制 ID，游标可分别排在它前后。
    const boundary = gapIsCovered ? 'z' : '0'
    f.seedComment(boundary, posted.createdAt)
    f.seedComment('tail', posted.createdAt + 1)
    const expected = [...ids, boundary]

    const otherPage = f.mount()
    const otherUi = commentControls(t, otherPage, render)
    await otherPage.onLoad({ id: 'first' })
    await otherUi.loadMore()
    await otherUi.loadMore()
    assert.deepEqual(otherUi.commentIds().slice(39), gapIsCovered
      ? [posted._id, boundary, 'tail'] : [boundary, posted._id, 'tail'])
    otherUi.remove(posted._id)
    await f.mock.confirmDelete()

    await ui.loadMore()
    assert.deepEqual(page.commentState.nextCursor, { createdAt: posted.createdAt, id: boundary })
    assert.deepEqual(ui.commentIds(), gapIsCovered ? expected : [...expected, posted._id])
    assert.equal(ui.more().children[0], gapIsCovered ? '加载更多留言' : '加载中间的留言')

    otherUi.remove('tail')
    await f.mock.confirmDelete()
    assert.deepEqual(otherUi.commentIds(), expected)
    await ui.loadMore()
    assert.deepEqual(ui.commentIds(), expected)
    assert.equal(ui.more(), undefined)
  })
}

test('第163轮 末页在途时保留已显示的新评论，删除失败不恢复快照已排除的旧评论', async t => {
  const f = fixture()
  const { page } = f
  const render = compileTemplate(t, 'moment-detail')
  const ui = commentControls(t, page, render)
  const ids = Array.from({ length: 24 }, (_, i) => `c${String(i).padStart(2, '0')}`)
  for (const id of ids) f.seedComment(id, 1)
  await page.onLoad({ id: 'first' })
  await ui.confirm('后来被删除的评论')()
  const oldId = f.comments().find(comment => comment.content === '后来被删除的评论')._id

  const otherPage = f.mount()
  const otherUi = commentControls(t, otherPage, render)
  await otherPage.onLoad({ id: 'first' })
  await otherUi.loadMore()
  otherUi.remove(oldId)
  await f.mock.confirmDelete()
  assert.deepEqual(otherUi.commentIds(), ids)

  const read = deferred()
  const releasePage = deferred()
  const releaseDelete = deferred()
  t.after(() => {
    releasePage.resolve()
    releaseDelete.resolve()
  })
  f.mock.transport = async (event, send) => {
    if (event.action === 'deleteComment') {
      await releaseDelete.promise
      return { ok: false, error: '删除失败' }
    }
    const result = await send(event)
    if (event.action === 'listCommentsPage' && event.payload.cursor?.id === 'c19') {
      read.resolve(result.data)
      await releasePage.promise
    }
    return result
  }
  ui.remove(oldId)
  const deleting = f.mock.confirmDelete()
  const loading = ui.loadMore()
  const snapshot = await Promise.race([read.promise, loading.then(() => undefined)])
  assert.ok(snapshot)
  assert.equal(snapshot.nextCursor, null)
  assert.deepEqual(snapshot.items.map(comment => comment.id), ids.slice(20))

  await ui.confirm('末页在途时发送的评论')()
  const newId = f.comments().find(comment => comment.content === '末页在途时发送的评论')._id
  assert.deepEqual(ui.commentIds(), [...ids.slice(0, 20), newId])
  releasePage.resolve()
  await loading
  const expected = [...ids, newId]
  assert.deepEqual(ui.commentIds(), expected)
  assert.equal(ui.more(), undefined)

  releaseDelete.resolve()
  await deleting
  assert.deepEqual(f.toasts, ['删除失败'])
  assert.deepEqual(ui.commentIds(), expected)
})

for (const holdReceipt of [false, true]) {
  test(`第164轮 ${holdReceipt ? '返页失败重试' : '看图返页'}保留已确认的第 61 条评论，补页后只显示一次`, async t => {
    const f = fixture()
    const photo = 'https://example.test/image.jpg'
    const page = f.mount({ store: {
      getMoment: async id => ({ id, kind: 'post', images: [photo], authorRole: 'A', content: '' }),
    } })
    const ui = commentControls(t, page)
    const ids = Array.from({ length: 60 }, (_, i) => `c${String(i).padStart(2, '0')}`)
    for (const id of ids) f.seedComment(id, 1)
    const cursors = start => f.calls.slice(start).filter(call => call.action === 'listCommentsPage')
      .map(call => call.payload.cursor?.id ?? null)
    await page.onLoad({ id: 'first' })
    await ui.loadMore()
    await ui.loadMore()
    assert.deepEqual(cursors(0), [null, 'c19', 'c39'])
    assert.deepEqual(ui.commentIds(), ids)
    assert.equal(ui.more(), undefined)

    const committed = deferred()
    const receipt = deferred()
    let failSecondPage = holdReceipt
    f.mock.transport = async (event, send) => {
      if (failSecondPage && event.action === 'listCommentsPage' && event.payload.cursor?.id === 'c19') {
        return { ok: false, error: '第二页暂不可用' }
      }
      const result = await send(event)
      if (holdReceipt && event.action === once) {
        committed.resolve(result)
        await receipt.promise
      }
      return result
    }
    const content = '读到末尾后发送的评论'
    ui.input(content)()
    const posting = ui.tap('comment-compose__send')()
    t.after(async () => { receipt.resolve(); await posting })
    if (holdReceipt) {
      const result = await Promise.race([committed.promise, posting.then(() => undefined)])
      assert.equal(result?.ok, true)
    } else await posting
    const postedId = f.comments().find(comment => comment.content === content)._id
    const expected = [...ids, postedId]
    assert.deepEqual(ui.commentIds(), holdReceipt ? ids : expected)
    assert.equal(ui.more(), undefined)

    const previews = []
    f.mock.previewImage = options => { previews.push(options.current); options.success?.(); page.onHide() }
    boundEvent(page, ui.find(node => node.attr?.bindload === 'onImgLoad'), 'load')()
    await boundEvent(page, ui.find(node => node.attr?.bindtap === 'onTapImage'), 'tap')()
    assert.deepEqual(previews, [photo])

    let start = f.calls.length
    await page.onShow()
    page.onHide()
    await page.onShow()
    if (holdReceipt) {
      const retry = ui.find(node => node.attr?.bindtap === 'onRetryComments')
      assert.equal(page.data.commentsStatus, 'error')
      assert.deepEqual(cursors(start), [null, 'c19'])
      assert.deepEqual(ui.commentIds(), ids)

      receipt.resolve()
      await posting
      assert.deepEqual(ui.commentIds(), expected)
      assert.equal(page.data.commentSubmitting, false)
      failSecondPage = false
      start = f.calls.length
      await boundEvent(page, retry, 'tap')()
    }

    assert.equal(page.data.commentsStatus, 'ready')
    assert.deepEqual(cursors(start), [null, 'c19', 'c39'])
    const returned = {
      count: ui.commentIds().length,
      afterGap: Array.from(page.data.commentsAfterGap, comment => comment.id),
      prompt: ui.more()?.children[0],
    }
    await ui.loadMore()
    assert.deepEqual(cursors(start), [null, 'c19', 'c39', 'c59'])
    assert.deepEqual(ui.commentIds(), expected)
    assert.equal(ui.more(), undefined)
    assert.equal(f.writes(), 1)
    assert.deepEqual(returned, { count: 61, afterGap: [postedId], prompt: '加载中间的留言' })
  })
}

test('留言等待回包时只显示一个输入，没有重复跳转', async t => {
  const f = fixture()
  const { page } = f
  const ui = commentControls(t, page)
  const requested = deferred()
  const release = deferred()
  const scrolls = []
  f.mock.pageScrollTo = options => scrolls.push(options.selector)
  f.mock.transport = async (event, send) => {
    if (event.action === 'listCommentsPage') {
      requested.resolve()
      await release.promise
    }
    return send(event)
  }
  f.seedComment('first-comment', 1)
  const opening = page.onLoad({ id: 'first' })
  t.after(async () => { release.resolve(); await opening })
  await requested.promise

  const jump = ui.find(node => node.attr?.bindtap === 'onJumpToComments')
  const section = ui.control('comments')
  if (jump) boundEvent(page, jump, 'tap')()
  t.diagnostic(JSON.stringify({ visibleEntries: Number(!!jump), clicksBeforeReply: scrolls.length,
    commentReadsBeforeReply: f.calls.filter(call => call.action === 'listCommentsPage').length }))
  assert.equal(page.data.commentsStatus, 'loading')
  assert.equal(jump, undefined)
  assert.equal(section.attr.id, 'detail-comments')
  assert.equal(ui.control('comment-compose__input').tag, 'wx-textarea')
  assert.deepEqual(scrolls, [])
  release.resolve()
  await opening
  assert.deepEqual(ui.commentIds(), ['first-comment'])

  await page.onLoad({ id: 'system' })
  assert.equal(ui.find(node => node.attr?.bindtap === 'onJumpToComments'), undefined)
})

for (const action of ['保住原楼层', '测量回包前手动滚动', '分页回包前手动滚动', '测量回包前删除原楼层']) {
  test(`第171轮 取消分享后补齐中间评论 · ${action}`, async t => {
    const scrollBeforePage = action === '分页回包前手动滚动'
    const scrollBeforeMeasure = action === '测量回包前手动滚动'
    const deleteBeforeMeasure = action === '测量回包前删除原楼层'
    const shouldRestore = action === '保住原楼层'
    const f = fixture()
    const { page } = f
    const ui = commentControls(t, page)
    const ids = Array.from({ length: 24 }, (_, i) => `c${String(i).padStart(2, '0')}`)
    for (const id of ids) f.seedComment(id, 1)
    await page.onLoad({ id: 'first' })
    await ui.confirm('留在末尾的评论')()
    const postedId = f.comments().find(comment => comment.content === '留在末尾的评论')._id
    ui.input('取消分享后继续写')()
    boundEvent(page, ui.find(node => node.attr?.bindtap === 'onToggleMore'), 'tap')()
    const share = ui.find(node => node.attr?.openType === 'share')
    assert.equal(page.onShareAppMessage({ from: 'button', target: { dataset: { momentId: share.attr['data-moment-id'] } } }).path,
      '/pages/moment-detail/moment-detail?id=first')
    page.onHide()
    await page.onShow()
    assert.equal(page.data.commentDraft, '取消分享后继续写')
    assert.deepEqual(ui.commentIds(), [...ids.slice(0, 20), postedId])
    assert.equal(ui.more().children[0], '加载中间的留言')

    const read = deferred()
    const releaseRead = deferred()
    const measuringAfter = deferred()
    const releaseMeasure = deferred()
    t.after(() => { releaseRead.resolve(); releaseMeasure.resolve() })
    f.mock.transport = async (event, send) => {
      const result = await send(event)
      if (event.action === 'listCommentsPage' && event.payload.cursor?.id === 'c19') {
        read.resolve()
        await releaseRead.promise
      }
      return result
    }
    const scrolls = []
    let measurements = 0
    f.mock.pageScrollTo = options => scrolls.push(options.scrollTop)
    page.measureComments = async () => {
      const after = ++measurements === 2
      if (after && (scrollBeforeMeasure || deleteBeforeMeasure)) {
        measuringAfter.resolve()
        await releaseMeasure.promise
      }
      const top = after ? 290 : 90
      return { rows: [{ top, bottom: top + 50, dataset: { commentId: postedId } }], scrollTop: 1100 }
    }
    const start = f.calls.length
    const loading = ui.loadMore()
    await read.promise
    assert.equal(page.data.commentsMoreStatus, 'loading')
    assert.deepEqual(ui.commentIds(), [...ids.slice(0, 20), postedId])
    assert.deepEqual(scrolls, [])
    if (scrollBeforePage) page.onPageScroll({ scrollTop: 1150 })
    releaseRead.resolve()
    await loading
    if (scrollBeforeMeasure || deleteBeforeMeasure) {
      assert.equal(measurements, 2)
      await measuringAfter.promise
      if (scrollBeforeMeasure) page.onPageScroll({ scrollTop: 1150 })
      if (deleteBeforeMeasure) {
        ui.remove(postedId)
        await f.mock.confirmDelete()
        assert.deepEqual(ui.commentIds(), ids)
      }
      releaseMeasure.resolve()
      await new Promise(resolve => setImmediate(resolve))
    }
    const reads = f.calls.slice(start).filter(call => call.action === 'listCommentsPage').length
    t.diagnostic(JSON.stringify({ clicks: 1, reads, measurements, originalRowTop: 90, rowTopAfterInsert: 290,
      restoredRowTop: 290 - ((scrolls[0] ?? 1100) - 1100), scrolls, action }))
    assert.equal(reads, 1)
    if (shouldRestore) assert.equal(measurements, 2)
    assert.deepEqual(scrolls, shouldRestore ? [1300] : [])
    assert.deepEqual(ui.commentIds(), deleteBeforeMeasure ? ids : [...ids, postedId])
    assert.equal(page.data.commentDraft, '取消分享后继续写')
  })
}

test('第176轮 看图返回读到 TA 的留言后，保留并可发送自己的未发草稿', async t => {
  const f = fixture()
  const photo = 'https://example.test/image.jpg'
  const page = f.mount({ store: {
    getMoment: async id => ({ id, kind: 'post', images: [photo], authorRole: 'A', content: '' }),
  } })
  const ui = commentControls(t, page)
  const draft = '看完照片再接着写的留言'
  const jump = () => ui.control('comments__draft')
  for (let i = 0; i < 25; i++) f.seedComment(`previous-${i}`, i + 1)
  await page.onLoad({ id: 'first' })
  await ui.loadMore()
  assert.equal(jump(), undefined)

  const committed = deferred()
  const release = deferred()
  f.mock.transport = async (event, send) => {
    const result = await send(event)
    if (event.action === once && event.payload.content === '我先留一句') {
      committed.resolve(result)
      await release.promise
    }
    return result
  }
  ui.input('我先留一句')()
  const sending = ui.tap('comment-compose__send')()
  t.after(async () => { release.resolve(); await sending })
  const own = await committed.promise
  assert.equal(own.ok, true)
  ui.input(draft)()

  let previews = 0
  const scrolls = []
  f.mock.pageScrollTo = options => scrolls.push(options.selector)
  f.mock.previewImage = options => { previews++; options.success?.(); page.onHide() }
  const image = ui.find(node => node.attr?.bindload === 'onImgLoad')
  boundEvent(page, image, 'load')()
  await boundEvent(page, ui.find(node => node.attr?.bindtap === 'onTapImage'), 'tap')()
  assert.equal(previews, 1)
  assert.deepEqual(scrolls, [])

  const reply = await f.main({ action: once, payload: { ...payload, content: 'TA 看完也回了一句' } }, 'author-b')
  assert.equal(reply.ok, true)
  await page.onShow()
  page.onHide()
  await page.onShow()
  release.resolve()
  await sending
  assert.deepEqual(scrolls, [])
  assert.equal(ui.commentIds().length, 27)
  assert.equal(ui.commentIds().filter(id => id === own.data.id).length, 1)
  assert.equal(ui.commentIds().at(-1), reply.data.id)
  assert.equal(ui.control('comment-compose__input').attr.value, draft)
  assert.equal(page.data.commentSubmitting, false)

  assert.equal(jump(), undefined)
  assert.deepEqual(f.posts().map(call => call.payload.content), ['我先留一句'])

  await ui.tap('comment-compose__send')()
  assert.deepEqual(f.posts().map(call => call.payload.content), ['我先留一句', draft])
  assert.equal(ui.control('comment-compose__input').attr.value, '')
  assert.equal(jump(), undefined)
})

for (const returning of [false, true]) {
  test(`第182轮 ${returning ? 'A→B→A' : 'A→B'} 后迟到的发送按钮不能发送当前草稿`, async t => {
    const f = fixture()
    const { page } = f
    const ui = commentControls(t, page)
    await page.onLoad({ id: 'first' })
    ui.input('A 的草稿')()
    const staleSend = ui.tap('comment-compose__send')
    await ui.next()
    if (returning) await ui.prev()
    const draft = '当前回忆的草稿'
    ui.input(draft)()

    await staleSend()
    const result = { posts: f.posts().length, writes: f.writes(), draft: ui.control('comment-compose__input').attr.value }
    t.diagnostic(JSON.stringify(result))
    assert.deepEqual(result, { posts: 0, writes: 0, draft })
    await ui.tap('comment-compose__send')()
    assert.deepEqual(f.posts().map(call => [call.payload.momentId, call.payload.content]),
      [[returning ? 'first' : 'second', draft]])
  })
}

test('第182轮 切回同一条后，旧评论入口和旧翻页入口都失效', async t => {
  const f = fixture()
  const { page } = f
  const ui = commentControls(t, page)
  const scrolls = []
  f.mock.pageScrollTo = ({ selector }) => { if (selector) scrolls.push(selector) }
  seedAlternatingComments(f)
  await page.onLoad({ id: 'first' })
  const staleComments = ui.tap('comments__return-start')
  const staleNext = boundEvent(page, ui.optional('onTapNext'), 'tap')
  await ui.next()
  await ui.prev()
  await staleNext()
  staleComments()
  const result = { moment: page.data.item.id, scrolls: [...scrolls] }
  t.diagnostic(JSON.stringify(result))
  assert.deepEqual(result, { moment: 'first', scrolls: [] })
  ui.tap('comments__return-start')()
  assert.deepEqual(scrolls, ['#detail-comments'])
  await ui.next()
  assert.equal(page.data.item.id, 'second')
})

test('25 条留言分页后仍只有一个输入，并保留翻条返回后的草稿', async t => {
  const f = fixture()
  const { page } = f
  const ui = commentControls(t, page)
  for (let i = 0; i < 25; i++) f.seedComment(`comment-${i}`, i + 1)
  await page.onLoad({ id: 'first' })
  t.after(() => page.onUnload())
  await ui.loadMore()
  assert.equal(ui.commentIds().length, 25)
  for (const name of ['head__comments', 'interact__comment', 'comments__draft']) assert.equal(ui.control(name), undefined)
  assert.equal(ui.control('comment-compose__input').tag, 'wx-textarea')
  ui.input('继续写的草稿')()
  await ui.next()
  await ui.prev()
  assert.equal(ui.control('comment-compose__input').attr.value, '继续写的草稿')
})

const commentNodeText = node => typeof node === 'string' ? node : (node?.children ?? []).map(commentNodeText).join('')

function seedAlternatingComments(f) {
  return Array.from({ length: 26 }, (_, index) => {
    const id = `letter-${String(index + 1).padStart(2, '0')}`
    const role = index % 2 ? 'B' : 'A'
    Object.assign(f.seedComment(id, Date.UTC(2026, 0, 1, 0, index)), {
      authorRole: role, authorOpenid: `author-${role.toLowerCase()}`, content: '下次再一起去',
    })
    return { id, role }
  })
}

for (const withGap of [false, true]) {
  test(`第296轮 评论开头一步直达${withGap ? '缺口后已确认' : '完整列表中'}最新已加载留言`, async t => {
    const f = fixture()
    const letters = seedAlternatingComments(f)
    const { page } = f
    const ui = commentControls(t, page)
    const draft = '还没写完的合成草稿'
    let detailReads = 0
    f.mock.beforeGetMoment = () => { detailReads++ }
    for (let i = 1; i <= 9; i++) f.seedComment(`sparse-${i}`, i, 'second')
    await page.onLoad({ id: 'first' })
    const latestControl = () => ui.control('comments__jump-latest')
    const captureJump = () => {
      const control = latestControl()
      return control && boundEvent(page, control, 'tap')
    }
    const firstPageJump = captureJump()
    let latestId = letters.at(-1).id
    if (withGap) {
      const posted = '缺口后的已确认合成留言'
      ui.input(posted)()
      await ui.tap('comment-compose__send')()
      assert.equal(f.writes(), 1)
      latestId = f.comments().find(comment => comment.content === posted)._id
      assert.deepEqual(ui.commentIds(), [...letters.slice(0, 20).map(letter => letter.id), latestId])
      assert.equal(commentNodeText(ui.more()), '加载中间的留言')
    } else {
      await ui.loadMore()
      assert.deepEqual(ui.commentIds(), letters.map(letter => letter.id))
      assert.equal(ui.more(), undefined)
    }
    ui.input(draft)()
    const selectors = []
    f.mock.pageScrollTo = ({ selector }) => { if (selector) selectors.push(selector) }
    const reads = () => ({ detail: detailReads, cloud: f.calls.length, commentQueries: f.pageQueries.length })
    const before = reads()
    const inputBefore = ui.control('comment-compose__input').attr
    const header = ui.control('comments__header')
    const entries = renderNodes(header).filter(node => hasClass(node, 'comments__jump-latest'))
    const jump = captureJump()
    firstPageJump?.()
    const staleTargetScrolls = selectors.length
    jump?.()
    const landedRows = selectors.map(selector => ui.find(node => hasClass(node, 'comment') &&
      `#${node.attr?.id}` === selector)?.attr['data-comment-id'])
    const after = reads()
    const jumpRequests = after.detail - before.detail + after.cloud - before.cloud + after.commentQueries - before.commentQueries
    assert.deepEqual(after, before)
    assert.deepEqual(ui.control('comment-compose__input').attr, inputBefore)
    assert.equal(ui.control('comment-compose__input').tag, 'wx-textarea')
    assert.equal(ui.control('comments__draft'), undefined)

    await ui.next()
    const sparseEntries = Number(!!latestControl())
    assert.equal(ui.commentIds().length, 9)
    const beforeOldTap = selectors.length
    jump?.()
    const staleNeighborScrolls = selectors.length - beforeOldTap
    await ui.prev()
    if (ui.more()) await ui.loadMore()
    assert.equal(ui.commentIds().at(-1), latestId)
    const staleReturnBefore = selectors.length
    jump?.()
    const result = {
      entries: entries.length, landedRows, jumpRequests, staleTargetScrolls, sparseEntries,
      staleNeighborScrolls, staleReturnScrolls: selectors.length - staleReturnBefore,
      draft: ui.control('comment-compose__input').attr.value,
    }
    t.diagnostic(JSON.stringify({ latestId, ...result }))
    assert.deepEqual(result, {
      entries: 1, landedRows: [latestId], jumpRequests: 0, staleTargetScrolls: 0, sparseEntries: 0,
      staleNeighborScrolls: 0, staleReturnScrolls: 0, draft,
    })
    assert.equal(entries[0].tag, 'wx-button')
  })
}

test('第235轮 双方阅读密集留言时，作者和时间先于正文，可操作留言的入口位于行末', async t => {
  const f = fixture()
  const letters = seedAlternatingComments(f)
  const render = compileTemplate(t, 'moment-detail')
  const result = []
  for (const role of ['A', 'B']) {
    f.setScope(`author-${role.toLowerCase()}`)
    const page = f.mount()
    const ui = commentControls(t, page, render)
    await page.onLoad({ id: 'first' })
    await ui.loadMore()
    const rows = renderNodes(render(page.data)).filter(node => hasClass(node, 'comment'))
    assert.deepEqual(ui.commentIds(), letters.map(({ id }) => id))
    let identified = 0
    let isolatedActions = 0
    for (const [index, row] of rows.entries()) {
      const children = renderNodes(row)
      const find = name => children.find(node => hasClass(node, name))
      const own = letters[index].role === role
      const body = find('comment__text')
      const author = find('comment__who')
      const date = find('comment__date')
      const action = find('comment__actions')
      const avatar = find('comment__avatar-placeholder')
      assert.equal(commentNodeText(avatar), own ? '我' : 'TA')
      if (commentNodeText(author) === (own ? '我' : 'TA') &&
          commentNodeText(date) === `2026-01-01 08:${String(index).padStart(2, '0')}` &&
          children.indexOf(author) < children.indexOf(body) && children.indexOf(date) < children.indexOf(body)) identified++
      assert.equal(commentNodeText(body), '下次再一起去')
      assert.equal(action?.attr['data-id'], letters[index].id)
      assert.equal(action?.attr.bindtap, 'onCommentActions')
      assert.equal(row.attr.bindlongpress || '', 'onCommentActions')
      assert.equal(renderNodes(action).find(node => node.tag === 'wx-ui-icon')?.attr.name, 'more')
      if (row.children.at(-1) === action) isolatedActions++
    }
    result.push({ role, identified, isolatedActions })
  }
  t.diagnostic(JSON.stringify(result))
  assert.deepEqual(result, ['A', 'B'].map(role => ({ role, identified: 26, isolatedActions: 26 })))
})

test('第235轮 读完密集留言后回正文继续翻页，失败可原地重试且返页保留草稿', async t => {
  const f = fixture()
  seedAlternatingComments(f)
  const { page } = f
  const render = compileTemplate(t, 'moment-detail')
  const ui = commentControls(t, page, render)
  let detailReads = 0
  let rejectNext = false
  f.mock.beforeGetMoment = () => {
    detailReads++
    if (rejectNext) throw new Error('暂时无法读取')
  }
  await page.onLoad({ id: 'first' })
  const scrolls = []
  f.mock.pageScrollTo = ({ selector }) => { if (selector) scrolls.push(selector) }
  await ui.loadMore()
  assert.deepEqual(scrolls, [])
  ui.input('留到下次的草稿')()

  const nodes = renderNodes(render(page.data))
  const compose = nodes.find(node => node.attr?.id === 'detail-comment-compose')
  assert.equal(ui.control('comments-navigation'), undefined)
  const next = ui.find(node => node.attr?.bindtap === 'onTapNext')
  const comments = nodes.find(node => node.attr?.id === 'detail-comments')
  assert.ok(next && nodes.indexOf(next) < nodes.indexOf(comments), '翻页入口在正文后、评论前')
  const draft = { detailReads, cloudCalls: f.calls.length }
  const backToMemory = nodes.find(node => node.attr?.bindtap === 'onReturnFromComments')
  t.diagnostic(`第251轮：读完 ${ui.commentIds().length} 条评论时返回本条回忆的入口 ${Number(!!backToMemory)}`)
  assert.ok(backToMemory && nodes.indexOf(backToMemory) > nodes.indexOf(compose))
  const backToComments = nodes.find(node => hasClass(node, 'comments__return-start'))
  assert.ok(backToComments && nodes.indexOf(backToComments) > nodes.indexOf(compose))
  t.diagnostic(`第272轮：${ui.commentIds().length} 条已读评论，末尾直达评论开头的入口 1 个`)
  const returnToComments = boundEvent(page, backToComments, 'tap')
  const commentRows = ui.commentIds()
  returnToComments()
  assert.equal(scrolls.at(-1), '#detail-comments')
  assert.deepEqual(ui.commentIds(), commentRows)
  assert.equal(f.calls.length, draft.cloudCalls)
  assert.equal(ui.control('comment-compose__input').attr.value, '留到下次的草稿')
  const jumpBack = boundEvent(page, backToMemory, 'tap')
  jumpBack()
  const memory = nodes.find(node => hasClass(node, 'head'))
  assert.equal(scrolls.at(-1), `#${memory.attr.id}`)
  assert.equal(detailReads, draft.detailReads)
  assert.equal(f.calls.length, draft.cloudCalls)
  assert.equal(ui.control('comment-compose__input').attr.value, '留到下次的草稿')
  const tap = boundEvent(page, ui.optional('onTapNext'), 'tap')
  rejectNext = true
  await tap()
  assert.equal(page.data.item.id, 'first')
  assert.match(commentNodeText(ui.control('interaction-error')), /未能打开相邻回忆/)
  assert.equal(ui.control('comment-compose__input').attr.value, '留到下次的草稿')
  assert.equal(detailReads, draft.detailReads + 1)
  assert.equal(f.calls.length, draft.cloudCalls)

  rejectNext = false
  await tap()
  const readsAfterNext = detailReads
  assert.equal(readsAfterNext, draft.detailReads + 2)
  assert.equal(page.data.item.id, 'second')
  assert.equal(ui.control('comments-navigation'), undefined)
  assert.equal(ui.control('comments__return-memory'), undefined)
  assert.equal(ui.control('comments__return-start'), undefined)
  const afterNextScrolls = scrolls.length
  jumpBack()
  returnToComments()
  assert.equal(scrolls.length, afterNextScrolls, '旧回忆的返回按钮不能滚动下一条')
  await tap()
  assert.equal(detailReads, readsAfterNext)
  await ui.prev()
  assert.equal(page.data.item.id, 'first')
  assert.equal(ui.control('comment-compose__input').attr.value, '留到下次的草稿')
  await tap()
  assert.equal(page.data.item.id, 'first')
  assert.equal(detailReads, readsAfterNext + 1)
  assert.equal(f.posts().length, 0)
  t.diagnostic(JSON.stringify({ failureReads: 1, retryReads: 1, staleReads: 0, commentWrites: f.posts().length }))
})

test('第282轮 两页26条评论后从组尾返回回忆后点图，保留草稿并拒绝旧事件', async t => {
  const f = fixture()
  const letters = seedAlternatingComments(f)
  const photos = [1, 2, 3].map(n => `https://example.test/photo-${n}.jpg`)
  let detailReads = 0
  const page = f.mount({ store: {
    getMoment: async id => {
      detailReads++
      return { id, kind: 'post', authorRole: 'A', content: '一起去看海', images: photos }
    },
  } })
  const render = compileTemplate(t, 'moment-detail')
  const ui = commentControls(t, page, render)
  const scrolls = []
  const previews = []
  f.mock.pageScrollTo = ({ selector }) => { if (selector) scrolls.push(selector) }
  f.mock.previewImage = options => {
    previews.push({ current: options.current, urls: Array.from(options.urls) })
    options.success?.()
  }

  await page.onLoad({ id: 'first' })
  assert.ok(ui.more())
  await ui.loadMore()
  assert.equal(ui.more(), undefined)
  const ids = letters.map(letter => letter.id)
  assert.deepEqual(ui.commentIds(), ids)
  const draft = '下次再一起去看海的草稿'
  ui.input(draft)()

  const nodes = renderNodes(render(page.data))
  const choices = nodes.find(node => node.attr?.id === 'detail-photo-gallery')
  const compose = nodes.find(node => node.attr?.id === 'detail-comment-compose')
  const footer = nodes.find(node => hasClass(node, 'comments__return-actions'))
  const footerEntries = renderNodes(footer).filter(node => hasClass(node, 'comments__return-photos'))
  assert.ok(choices && nodes.indexOf(choices) < nodes.indexOf(compose))
  assert.ok(footer && nodes.indexOf(footer) > nodes.indexOf(compose))
  const reads = () => ({ detail: detailReads, cloud: f.calls.length, commentQueries: f.pageQueries.length })
  const before = reads()
  ui.tap('comments__return-start')()
  ui.tap('comments__return-memory')()
  assert.deepEqual(scrolls, ['#detail-comments', '#detail-memory-start'])
  assert.equal(footerEntries.length, 0)
  const returnToMoment = ui.tap('comments__return-memory')
  const scrollCount = scrolls.length
  returnToMoment()
  assert.deepEqual(scrolls.slice(scrollCount), ['#detail-memory-start'])
  const numbers = renderNodes(choices).filter(node => hasClass(node, 'widescreen'))
  assert.deepEqual(numbers.map(node => node.attr['data-photo-position']), [1, 2, 3])
  await boundEvent(page, numbers[2], 'tap')()
  assert.deepEqual(previews, [{ current: photos[2], urls: photos }])
  assert.deepEqual(ui.commentIds(), ids)
  assert.equal(ui.control('comment-compose__input').attr.value, draft)
  assert.deepEqual(reads(), before)
  assert.equal(f.posts().length, 0)

  await ui.next()
  assert.equal(page.data.item.id, 'second')
  assert.ok(ui.find(node => node.attr?.id === 'detail-photo-gallery'))
  assert.equal(ui.control('comments__return-photos'), undefined)
  const afterSwitch = reads()
  const switchScrollCount = scrolls.length
  returnToMoment()
  assert.equal(scrolls.length, switchScrollCount)
  assert.deepEqual(reads(), afterSwitch)
  await ui.prev()
  assert.equal(page.data.item.id, 'first')
  assert.equal(ui.control('comment-compose__input').attr.value, draft)
  const afterReturn = scrolls.length
  returnToMoment()
  assert.equal(scrolls.length, afterReturn)
  ui.tap('comments__return-memory')()
  assert.deepEqual(scrolls.slice(afterReturn), ['#detail-memory-start'])
  t.diagnostic('组尾返回回忆，从图库预览第 3 张（共 3 张）；额外读取及评论提交均为 0，A→B 和 A→B→A 的旧事件均滚动 0 次')
})

test('第474批 在长评论列表里读完伴侣的短留言后带上下文回应', async t => {
  const f = fixture()
  const page = f.mount({ store: { getMoment: async id => ({
    id, kind: 'post', images: [], authorRole: 'B', content: '我们走到河边时开始下雨。\n'.repeat(24),
  }) } })
  t.after(() => page.onUnload())
  for (let index = 0; index < 18; index++) f.seedComment(`own-${index}`, index + 1)
  const original = '下次还去看那座桥。'
  Object.assign(f.seedComment('partner-note', 4), { content: original, authorRole: 'B', authorOpenid: 'author-b' })
  const ui = commentControls(t, page)
  const scrolls = []
  let scrollTop = 1080
  let rowTop = 1120
  f.mock.pageScrollTo = options => {
    scrolls.push(options.selector ?? options.scrollTop)
    scrollTop = options.scrollTop ?? 2700
  }
  f.wx.createSelectorQuery = () => ({
    selectAll: () => ({ boundingClientRect() {} }),
    selectViewport: () => ({ scrollOffset() {} }),
    exec: callback => callback([[{ top: rowTop - scrollTop, dataset: { commentId: 'partner-note' } }], { scrollTop }]),
  })
  await page.onLoad({ id: 'first' })
  assert.ok(ui.find(node => node.attr?.id === 'detail-caption'))
  assert.ok(ui.commentIds().includes('partner-note'))
  assert.equal(ui.find(node => node.attr?.bindtap === 'onMoveBetweenCommentAndComposer'), undefined)
  assert.equal(ui.find(node => node.tag === 'wx-textarea')?.attr.bindinput, 'onCommentInput')
  const before = f.calls.length
  await ui.respond(f, 'partner-note')
  assert.equal(scrolls.at(-1), '#detail-comment-compose')
  assert.equal(commentNodeText(ui.control('comment-compose__origin-preview')), original)
  assert.equal(f.calls.length, before)
  ui.input('好，下次去看日落。')()
  await ui.tap('comment-compose__send')()
  assert.equal(f.writes(), 1)
  assert.equal(f.posts().at(-1).payload.momentId, 'first')
  rowTop += 96
  const afterSend = f.calls.length
  await boundEvent(page, ui.find(node => node.attr?.['data-response-revision'] !== undefined), 'tap')()
  await Promise.resolve()
  assert.equal(rowTop - scrollTop, 40)
  assert.equal(f.calls.length, afterSend)
  await ui.tap('comments__return-memory')()
  assert.equal(scrolls.at(-1), '#detail-memory-start')
  assert.equal(f.calls.length, afterSend)
  t.diagnostic('回应前后定位额外读取 0，原位偏移 40→40 px，发送写入 1 次，仍可回到原文')
})

test('第478批 回到原句后准确找回已发送的回应，即使已有更新的留言', async t => {
  const f = fixture()
  const page = f.page
  t.after(() => page.onUnload())
  for (let index = 0; index < 18; index++) f.seedComment(`own-${index}`, index + 1)
  Object.assign(f.seedComment('partner-note', 4), { content: '下次还去看那座桥。', authorRole: 'B', authorOpenid: 'author-b' })
  const ui = commentControls(t, page)
  const scrolls = []
  f.mock.pageScrollTo = ({ selector }) => scrolls.push(selector)
  await page.onLoad({ id: 'first' })
  await ui.respond(f, 'partner-note')
  ui.input('好，下次去看日落。')()
  await ui.tap('comment-compose__send')()
  assert.equal(f.writes(), 1)
  const sentId = page.data.comments.find(comment => comment.content === '好，下次去看日落。').id
  await boundEvent(page, ui.find(node => node.attr?.['data-response-revision'] !== undefined), 'tap')()
  assert.equal(scrolls.at(-1), `#detail-comment-loaded-${ui.commentIds().indexOf('partner-note')}`)

  Object.assign(f.seedComment('newer-note', Date.now() + 60000), { content: '明天见。', authorRole: 'B', authorOpenid: 'author-b' })
  const update = ui.optional('onUpdateComments')
  await boundEvent(page, update, 'tap')()
  assert.equal(ui.commentIds().at(-1), 'newer-note')
  await ui.tap('comments__jump-latest')()
  assert.equal(scrolls.at(-1), `#detail-comment-loaded-${ui.commentIds().indexOf('newer-note')}`)
  const openSent = ui.control('comment__view-response')
  t.diagnostic(`原留言直达精确回应入口 ${Number(!!openSent)}/1，通用最新入口落到另一条留言，发送写入 ${f.writes()} 次`)
  assert.ok(openSent)
  ui.input('保留的普通草稿')()
  const jump = boundEvent(page, openSent, 'tap')
  const before = f.calls.length
  jump()
  assert.equal(scrolls.at(-1), `#detail-comment-loaded-${ui.commentIds().indexOf(sentId)}`)
  ui.tap('comment__view-response-origin')()
  assert.equal(scrolls.at(-1), `#detail-comment-loaded-${ui.commentIds().indexOf('partner-note')}`)
  assert.equal(f.calls.length, before)
  assert.equal(page.data.commentDraft, '保留的普通草稿')
  await ui.next()
  const afterSwitch = scrolls.length
  jump()
  assert.equal(scrolls.length, afterSwitch)
  assert.equal(ui.control('comment__view-response'), undefined)
  t.diagnostic('原句和回应各一次点按，往返补读 0，保留普通草稿，切到相邻回忆后旧入口误滚动 0')
})

test('第478批 回执丢失时在确认后才显示对应的回应', async t => {
  const f = fixture()
  const page = f.page
  t.after(() => page.onUnload())
  Object.assign(f.seedComment('partner-note', 1), { content: '下次还去看那座桥。', authorRole: 'B', authorOpenid: 'author-b' })
  const ui = commentControls(t, page)
  await page.onLoad({ id: 'first' })
  await ui.respond(f, 'partner-note')
  ui.input('好，下次去看日落。')()
  f.mock.loseCommitAck = true
  await ui.tap('comment-compose__send')()
  assert.equal(f.writes(), 1)
  assert.equal(ui.control('comment__view-response'), undefined)
  const back = ui.find(node => node.attr?.['data-response-revision'] !== undefined)
  await boundEvent(page, back, 'tap')()
  await ui.tap('comment-retry__action')()
  assert.equal(f.writes(), 1)
  assert.deepEqual(f.posts()[0], f.posts()[1])
  assert.equal(ui.control('comment__view-response').attr['data-id'], 'partner-note')
  assert.ok(ui.control('comment__view-response-origin'))
})

test('T3 O9 另一端定位回复原留言，删除后保留回复但不引用原文', async t => {
  const f = fixture()
  const render = compileTemplate(t, 'moment-detail')
  const original = '删除后不应保留的合成原文，这里是超出摘要长度的后半句'
  f.seedComment('original', 1).content = original
  f.seedComment('old-version', 2)
  f.setScope('author-b')
  const sender = f.mount()
  t.after(() => sender.onUnload())
  const sendUi = commentControls(t, sender, render)
  await sender.onLoad({ id: 'first' })
  await sendUi.respond(f, 'original')
  sendUi.input('合成回复')()
  f.mock.loseCommitAck = true
  await sendUi.tap('comment-compose__send')()
  await sendUi.tap('comment-retry__action')()
  assert.deepEqual(f.posts()[0], f.posts()[1])
  assert.equal(f.writes(), 1)
  const reply = f.comments().find(row => row.content === '合成回复')
  assert.equal(reply.replyToCommentId, 'original')
  assert.equal(JSON.stringify(reply).includes(original), false)
  sender.onHide()
  f.setScope('author-a')
  const recipient = f.mount()
  t.after(() => recipient.onUnload())
  const receiveUi = commentControls(t, recipient, render)
  const scrolls = []
  f.mock.pageScrollTo = ({ selector }) => scrolls.push(selector)
  await recipient.onLoad({ id: 'first' })
  const control = () => receiveUi.find(node => node.attr?.['data-reply-to-comment-id'] === 'original')
  assert.equal(control()?.attr['data-id'], reply._id)
  assert.ok(hasClass(control(), 'comment__quote'))
  const originAuthor = recipient.data.commentAuthors.A.name || 'TA'
  assert.equal(commentNodeText(control()), `回复 ${originAuthor}：「${Array.from(original).slice(0, 17).join('')}…」`)
  const open = boundEvent(recipient, control(), 'tap')
  const before = f.calls.length
  await open()
  assert.deepEqual(scrolls, ['#detail-comment-loaded-0'])
  assert.equal(f.calls.length, before)
  assert.equal(receiveUi.find(node => node.attr?.['data-id'] === 'old-version' &&
    node.attr.bindtap === 'onJumpToLinkedComment'), undefined)
  assert.equal((await f.main({ action: 'deleteComment', payload: { coupleId: 'space', commentId: 'original' } }, 'author-a')).ok, true)
  for (let i = 1; i <= 50; i++) f.seedComment(`after-delete-${i}`, reply.createdAt + i)
  const update = () => boundEvent(recipient, receiveUi.optional('onUpdateComments'), 'tap')()
  f.mock.transport = (event, send) => event.action === 'listCommentsPage'
    ? { ok: false, error: '合成对账读取失败' } : send(event)
  await update()
  assert.ok(control(), '读取失败不能把原留言标记为已删')
  assert.ok(receiveUi.find(node => commentNodeText(node) === '更新留言失败，点此重试'))
  f.mock.transport = (event, send) => send(event)
  await update()
  assert.ok(receiveUi.more(), '显式对账后仍有续页')
  assert.equal(control(), undefined)
  assert.ok(receiveUi.find(node => commentNodeText(node) === '原留言已不可用'))
  assert.equal(receiveUi.find(node => commentNodeText(node) === original), undefined)
  assert.ok(receiveUi.commentIds().includes(reply._id))
  const afterUpdate = f.calls.length
  await open()
  assert.equal(f.calls.length, afterUpdate, '旧按钮不应读取续页')
  assert.deepEqual(scrolls, ['#detail-comment-loaded-0'])
  await receiveUi.loadMore()
  assert.ok(receiveUi.more())
  assert.equal(control(), undefined, '后续分页不能恢复已删除源的按钮')

  // Reuse the synthetic ID only after deletion, in another memory's unread middle page.
  for (let i = 1; i <= 60; i++) f.seedComment(`second-${i}`, i, 'second')
  f.seedComment('original', 29, 'second')
  f.seedComment('second-reply', 61, 'second').replyToCommentId = 'original'
  await receiveUi.next()
  await boundEvent(recipient, receiveUi.find(node => node.attr?.['data-latest'] === true), 'tap')()
  assert.equal(control()?.attr['data-id'], 'second-reply')
  const beforeJump = f.calls.length
  await open()
  assert.equal(f.calls.length, beforeJump, '不接收上条回忆的旧点击')
  await boundEvent(recipient, control(), 'tap')()
  assert.deepEqual(f.calls.slice(beforeJump).map(({ action }) => action), ['listCommentsPage'])
  assert.equal(scrolls.at(-1), `#detail-comment-loaded-${receiveUi.commentIds().indexOf('original')}`)
})

test('分页未读完时，本机删除原留言会隐藏跳转，失败后可恢复引用', async t => {
  const f = fixture()
  const { page } = f
  t.after(() => page.onUnload())
  f.seedComment('original', 1)
  f.seedComment('reply', 2).replyToCommentId = 'original'
  for (let i = 3; i <= 30; i++) f.seedComment(`older-${i}`, i)
  await page.onLoad({ id: 'first' })
  const ui = commentControls(t, page)
  assert.ok(ui.more())
  const quote = () => ui.find(node => node.attr?.['data-reply-to-comment-id'] === 'original')
  const remove = () => {
    page.onDeleteComment({ currentTarget: { dataset: { id: 'original' } } })
    return f.mock.confirmDelete()
  }
  const receipt = deferred()
  f.mock.transport = async (event, send) => {
    if (event.action !== 'deleteComment') return send(event)
    await receipt.promise
    return { ok: false, error: '删除失败' }
  }
  assert.ok(hasClass(quote(), 'comment__quote'))
  const deleting = remove()
  assert.equal(quote(), undefined)
  receipt.resolve()
  await deleting
  assert.ok(hasClass(quote(), 'comment__quote'))
  const staleTap = boundEvent(page, quote(), 'tap')
  f.mock.transport = (event, send) => send(event)
  await remove()
  assert.ok(ui.more())
  assert.equal(quote(), undefined)
  assert.ok(ui.find(node => commentNodeText(node) === '原留言已不可用'))
  const calls = f.calls.length
  await staleTap()
  assert.equal(f.calls.length, calls)
})

test('T3 O9 末页的回复可以补读中间页并定位原留言', async t => {
  const f = fixture()
  for (let i = 60; i >= 1; i--) f.seedComment(`old-${i}`, i)
  f.seedComment('reply', 61).replyToCommentId = 'old-29'
  const { page } = f
  t.after(() => page.onUnload())
  const ui = commentControls(t, page)
  const scrolls = []
  f.mock.pageScrollTo = ({ selector }) => scrolls.push(selector)
  await page.onLoad({ id: 'first' })
  await boundEvent(page, ui.find(node => node.attr?.['data-latest'] === true), 'tap')()
  assert.ok(ui.commentIds().includes('reply'))
  assert.ok(!ui.commentIds().includes('old-29'))
  const jump = () => boundEvent(page, ui.find(node => node.attr?.['data-reply-to-comment-id'] === 'old-29'), 'tap')()
  const beforeFailure = scrolls.slice()
  f.mock.transport = (event, send) => event.action === 'listCommentsPage'
    ? { ok: false, error: '合成中间页读取失败' } : send(event)
  await jump()
  assert.deepEqual(scrolls, beforeFailure)
  assert.ok(ui.find(node => commentNodeText(node) === '中间的留言未能加载，点此重试'))
  f.mock.transport = (event, send) => send(event)
  const start = f.calls.length
  await jump()
  assert.deepEqual(f.calls.slice(start).map(({ action }) => action), ['listCommentsPage'])
  assert.equal(ui.commentIds()[28], 'old-29')
  assert.equal(scrolls.at(-1), '#detail-comment-loaded-28')
})

for (const oldCloud of [false, true]) test(`T3 O9 ${oldCloud ? '固定旧云忽略引用字段' : '原留言先被删除'}时仍可发送普通评论`, {
  skip: oldCloud && !process.env.OURS_PREVIOUS_CLOUD_REF && '需要 OURS_PREVIOUS_CLOUD_REF',
}, async t => {
  const serverSource = oldCloud ? execFileSync('git', [
    'show', `${process.env.OURS_PREVIOUS_CLOUD_REF}:cloudfunctions/ours/index.js`,
  ], { cwd: path.join(__dirname, '..'), encoding: 'utf8' }) : undefined
  const f = fixture({ serverSource })
  f.seedComment('original', 1)
  f.setScope('author-b')
  const page = f.mount()
  t.after(() => page.onUnload())
  const ui = commentControls(t, page)
  await page.onLoad({ id: 'first' })
  await ui.respond(f, 'original')
  if (!oldCloud) assert.equal((await f.main({ action: 'deleteComment', payload: { coupleId: 'space', commentId: 'original' } }, 'author-a')).ok, true)
  ui.input('合成回复')()
  await ui.tap('comment-compose__send')()
  assert.equal(f.posts()[0].payload.replyToCommentId, 'original')
  assert.equal(f.writes(), 1)
  assert.equal(f.comments().find(row => row.content === '合成回复').replyToCommentId, undefined)
  assert.equal(page.data.commentDraft, '')
})

test('第478批 从同一留言框取消回应后发送普通留言', async t => {
  const f = fixture()
  const page = f.page
  t.after(() => page.onUnload())
  Object.assign(f.seedComment('partner-note', 1), { content: '下次还去看那座桥。', authorRole: 'B', authorOpenid: 'author-b' })
  const ui = commentControls(t, page)
  await page.onLoad({ id: 'first' })
  await ui.respond(f, 'partner-note')
  ui.input('已有草稿')()
  assert.ok(ui.control('comment-compose__origin-preview'))
  boundEvent(page, ui.find(node => node.attr?.bindtap === 'onCancelCommentResponse'), 'tap')()
  const leaking = Number(!!ui.control('comment-compose__origin-preview'))
  t.diagnostic(`普通评论仍显示先前原句 ${leaking} 次`)
  assert.equal(leaking, 0)
  assert.equal(page.data.commentDraft, '已有草稿')
  await ui.tap('comment-compose__send')()
  assert.equal(f.writes(), 1)
  assert.equal(ui.control('comment__view-response'), undefined)
})

test('第474批 翻相邻回忆期间迟到的输入不能覆盖原评论草稿', async t => {
  const f = fixture()
  const started = deferred(), neighbor = deferred()
  const page = f.mount({ store: { getMoment: async id => {
    if (id === 'second') {
      started.resolve()
      await neighbor.promise
      throw new Error('合成相邻读取失败')
    }
    return { id, kind: 'post', images: [], authorRole: 'A', content: '原文' }
  } } })
  t.after(() => page.onUnload())
  const ui = commentControls(t, page)
  await page.onLoad({ id: 'first' })
  ui.input('原回忆的草稿')()
  const lateInput = ui.input('转场中的旧输入')
  const switching = ui.next()
  await started.promise
  const disabled = ui.control('comment-compose__input').attr.disabled === true
  let mutations
  try {
    lateInput()
    mutations = Number(page.data.commentDraft !== '原回忆的草稿')
  } finally {
    neighbor.resolve()
    await switching
  }
  t.diagnostic(`转场迟到输入改写原草稿 ${mutations} 次，原生输入框禁用 ${disabled}`)
  assert.equal(mutations, 0)
  assert.equal(disabled, true)
  assert.equal(page.data.commentDraft, '原回忆的草稿')
  ui.input('失败后继续写在这里')()
  assert.equal(page.data.commentDraft, '失败后继续写在这里')
  assert.equal(f.writes(), 0)
})

test('第425轮 找到伴侣较早的长留言、回应并返回刚读到的位置', async t => {
  const f = fixture()
  const page = f.mount()
  for (let i = 0; i < 64; i++) f.seedComment(`row-${i}`, i + 1)
  const original = '那天我们绕了一圈才找到河边的长椅。\n'.repeat(30)
  Object.assign(f.seedComment('earlier-letter', 56), {
    content: original, authorRole: 'B', authorOpenid: 'author-b',
  })
  const ui = commentControls(t, page)
  const row = () => ui.find(node => node.attr?.['data-comment-id'] === 'earlier-letter')
  const rowTop = () => 1000 + ui.commentIds().indexOf('earlier-letter') * 72
  let scrollTop = 0
  const scrolls = []
  f.mock.pageScrollTo = options => {
    scrolls.push(options.scrollTop ?? options.selector)
    scrollTop = options.scrollTop ?? (options.selector === '#detail-comment-compose' ? rowTop() + 1680 : rowTop())
    page.onPageScroll({ scrollTop })
  }
  f.wx.createSelectorQuery = () => ({
    selectAll: () => ({ boundingClientRect() {} }),
    selectViewport: () => ({ scrollOffset() {} }),
    exec: callback => callback([row() ? [{
      top: rowTop() - scrollTop, bottom: rowTop() - scrollTop + 980, dataset: { commentId: 'earlier-letter' },
    }] : [], { scrollTop }]),
  })

  await page.onLoad({ id: 'first' })
  assert.equal(row(), undefined)
  await boundEvent(page, ui.find(node => node.attr?.['data-latest'] === true), 'tap')()
  assert.ok(row())
  assert.ok(page.data.commentsAfterGap.some(comment => comment.id === 'earlier-letter'))
  assert.equal(commentNodeText(renderNodes(row()).find(node => hasClass(node, 'comment__text'))), original)
  const readingOffset = 630
  const initialRowTop = rowTop()
  scrollTop = initialRowTop + readingOffset
  page.onPageScroll({ scrollTop })
  const readsBefore = f.calls.length
  await ui.respond(f, 'earlier-letter')
  assert.equal(scrolls.at(-1), '#detail-comment-compose')
  assert.equal(f.calls.length, readsBefore)

  for (let i = 0; i < 4 && page.data.commentsHasMore; i++) await ui.loadMore()
  assert.ok(page.data.comments.some(comment => comment.id === 'earlier-letter'))
  assert.notEqual(rowTop(), initialRowTop)
  ui.input('下次我们再走这条路')()
  await ui.tap('comment-compose__send')()
  assert.equal(f.writes(), 1)
  const back = boundEvent(page, ui.find(node => node.attr?.['data-response-revision'] !== undefined), 'tap')
  const readsAfterSend = f.calls.length
  await back()
  await Promise.resolve()
  t.diagnostic(`合成长留言原阅读偏移 ${readingOffset} px，回程偏移 ${scrollTop - rowTop()} px`)
  assert.equal(scrollTop - rowTop(), readingOffset)
  assert.equal(f.calls.length, readsAfterSend)
  assert.equal(ui.commentIds().filter(id => id === 'earlier-letter').length, 1)

  const createQuery = f.wx.createSelectorQuery
  let finishMeasurement
  f.wx.createSelectorQuery = () => ({
    ...createQuery(),
    exec(callback) { finishMeasurement = () => createQuery().exec(callback) },
  })
  const scrollsBeforeHide = scrolls.length
  const pending = ui.respond(f, 'earlier-letter')
  assert.ok(finishMeasurement)
  page.onHide()
  finishMeasurement()
  await pending
  assert.equal(scrolls.length, scrollsBeforeHide)
  assert.equal(ui.find(node => node.attr?.['data-response-revision'] !== undefined), undefined)
})

test('第417轮 从长留言写评论，补齐分页后返回同一条留言', async t => {
  const f = fixture()
  const page = f.mount({ store: { getMoment: async id => ({
    id, kind: 'post', authorRole: 'B', content: '雨后的散步', images: ['https://example.test/walk.jpg'],
  }) } })
  for (let i = 0; i < 60; i++) f.seedComment('c' + i, i + 1)
  const original = '还记得照片左边的那棵树。\n'.repeat(20)
  Object.assign(f.seedComment('partner', 61), { content: original, authorRole: 'B', authorOpenid: 'author-b' })
  Object.assign(f.seedComment('earlier', 2), { content: original + '早一些的留言', authorRole: 'B', authorOpenid: 'author-b' })
  Object.assign(f.seedComment('own', 3), { content: original })
  const ui = commentControls(t, page)
  const scrolls = []
  f.mock.pageScrollTo = ({ selector }) => {
    assert.ok(ui.find(node => '#' + node.attr?.id === selector), selector)
    scrolls.push(selector)
  }
  const back = () => ui.find(node => node.attr?.['data-response-revision'] !== undefined)
  await page.onLoad({ id: 'first' })
  await boundEvent(page, ui.find(node => node.attr?.['data-latest'] === true), 'tap')()
  assert.ok(page.data.commentsAfterGap.some(row => row.id === 'partner'))
  ui.input('未发草稿')()
  const before = f.calls.length
  await ui.respond(f, 'earlier')
  const oldBack = boundEvent(page, back(), 'tap')
  await ui.respond(f, 'partner')
  oldBack()
  assert.deepEqual(scrolls.slice(-2), ['#detail-comment-compose', '#detail-comment-compose'])
  assert.match(commentNodeText(ui.control('comment-compose__origin-preview')), /^还记得照片左边的那棵树。.*…$/)
  assert.equal(ui.control('comment-compose__input').attr.value, '未发草稿')
  assert.equal(f.calls.length, before)
  for (let pageNumber = 0; pageNumber < 4 && page.data.commentsHasMore; pageNumber++) {
    await ui.loadMore()
  }
  assert.equal(page.data.commentsHasMore, false)
  assert.equal(ui.commentIds().filter(id => id === 'partner').length, 1)
  assert.ok(page.data.comments.some(row => row.id === 'partner'))
  await ui.tap('comment-compose__send')()
  assert.equal(f.writes(), 1)
  assert.equal(f.posts()[0].payload.content, '未发草稿')
  assert.equal(Object.hasOwn(f.posts()[0].payload, 'parentId'), false)
  const returnToPartner = boundEvent(page, back(), 'tap')
  returnToPartner()
  const partnerRow = ui.find(node => hasClass(node, 'comment') && node.attr['data-comment-id'] === 'partner')
  assert.equal(scrolls.at(-1), '#' + partnerRow.attr.id)
  assert.equal(back(), undefined)
  const count = scrolls.length
  returnToPartner()
  assert.equal(scrolls.length, count)
})

test('第389轮 从长留言去对照正文或看图后一步回到阅读位置', async t => {
  const f = fixture()
  seedAlternatingComments(f)
  const photos = [1, 2, 3].map(n => `https://example.test/round389-${n}.jpg`)
  const page = f.mount({ store: { getMoment: async id => ({
    id, kind: 'post', authorRole: 'B', content: '同一条回忆的正文。\n'.repeat(42), images: photos,
  }) } })
  const ui = commentControls(t, page)
  const scrolls = []
  f.mock.pageScrollTo = options => scrolls.push(options.selector ?? options.scrollTop)
  const previews = []
  f.mock.previewImage = options => { previews.push(options.current); options.success?.() }
  await page.onLoad({ id: 'first' })
  await ui.loadMore()
  ui.input('继续写给对方的留言')()
  const reads = f.calls.length
  const findResume = () => ui.find(node => node.attr?.bindtap === 'onResumeCommentReading')
  const observations = []
  let oldResume
  assert.equal(ui.control('comments__return-caption'), undefined)
  assert.equal(ui.control('comments__return-photos'), undefined)
  for (const [kind, position] of [['caption', 1824], ['photos', 1950]]) {
    page.onPageScroll({ scrollTop: position })
    await ui.tap('comments__return-memory')()
    assert.equal(scrolls.at(-1), '#detail-memory-start')
    if (kind === 'photos') {
      await boundEvent(page, ui.find(node => hasClass(node, 'widescreen') && node.attr['data-photo-position'] === 3), 'tap')()
      assert.deepEqual(previews, [photos[2]])
    }
    const resume = findResume()
    const before = scrolls.length
    oldResume?.()
    assert.equal(scrolls.length, before)
    if (resume) {
      const tap = boundEvent(page, resume, 'tap')
      tap()
      oldResume = tap
    }
    observations.push([kind, scrolls.slice(before)])
  }
  assert.equal(ui.commentIds().length, 26)
  assert.equal(ui.control('comment-compose__input').attr.value, '继续写给对方的留言')
  assert.equal(f.calls.length, reads)
  assert.equal(f.posts().length, 0)
  t.diagnostic(JSON.stringify({ observations, previews: previews.length, extraReads: f.calls.length - reads }))
  assert.deepEqual(observations, [['caption', [1824]], ['photos', [1950]]])
  page.onPageScroll({ scrollTop: 2015 })
  await ui.tap('comments__return-memory')()
  const beforeHideResume = boundEvent(page, findResume(), 'tap')
  page.onHide()
  await page.onShow()
  page.onHide()
  await page.onShow()
  const afterShow = scrolls.length
  beforeHideResume()
  assert.equal(scrolls.length, afterShow)
  boundEvent(page, findResume(), 'tap')()
  assert.equal(scrolls.at(-1), 2015)
  assert.equal(ui.control('comment-compose__input').attr.value, '继续写给对方的留言')
  page.onPageScroll({ scrollTop: 1950 })
  await ui.tap('comments__return-memory')()
  const priorMomentResume = boundEvent(page, findResume(), 'tap')
  await ui.next()
  const before = scrolls.length
  assert.equal(findResume(), undefined)
  priorMomentResume()
  assert.equal(scrolls.length, before)
})

test('第452轮 同条回忆的长留言可往返照片和语音，保留草稿与阅读位置', async t => {
  const f = fixture()
  seedAlternatingComments(f)
  const photos = [1, 2, 3].map(n => `https://example.test/round452-${n}.jpg`)
  const voices = [1, 2].map(n => ({ fileID: `https://example.test/round452-${n}.mp3`, duration: 8 }))
  let detailReads = 0
  let hasVoices = true
  const resolvedVoices = []
  const page = f.mount({ store: {
    getMoment: async id => {
      detailReads++
      return { id, kind: 'post', authorRole: 'B', content: '',
        images: id === 'first' ? photos : [], voices: id === 'first' && hasVoices ? voices : [] }
    },
    resolveCloudUrl: async fileID => {
      resolvedVoices.push(fileID)
      return fileID
    },
  } })
  const ui = commentControls(t, page)
  const findResume = () => ui.find(node => node.attr?.bindtap === 'onResumeCommentReading')
  const scrolls = []
  f.mock.pageScrollTo = options => scrolls.push(options.selector ?? options.scrollTop)
  const previews = []
  f.mock.previewImage = options => { previews.push(options.current); options.success() }
  const played = []
  f.wx.createInnerAudioContext = () => {
    let onPlay
    return {
      onPlay: callback => { onPlay = callback }, onEnded() {}, onError() {}, destroy() {},
      play() { played.push(this.src); onPlay() },
    }
  }

  await page.onLoad({ id: 'first' })
  await ui.loadMore()
  const ids = ui.commentIds()
  assert.equal(ids.length, 26)
  const draft = '听完以后接着写'
  ui.input(draft)()
  const readsBefore = [detailReads, f.calls.length]

  page.onPageScroll({ scrollTop: 1950 })
  await ui.tap('comments__return-memory')()
  await boundEvent(page, ui.find(node => hasClass(node, 'widescreen') && node.attr['data-photo-position'] === 3), 'tap')()
  const oldPhotoResume = boundEvent(page, findResume(), 'tap')
  oldPhotoResume()
  assert.deepEqual(scrolls, ['#detail-memory-start', 1950])

  page.onPageScroll({ scrollTop: 2015 })
  assert.equal(ui.control('comments__return-voice'), undefined)
  await ui.tap('comments__return-memory')()
  assert.deepEqual(resolvedVoices, [])
  const secondVoice = ui.find(node => node.attr?.bindtap === 'onTapVoice' && node.attr['data-voice-index'] === 1)
  await boundEvent(page, secondVoice, 'tap')()
  assert.equal(page.data.item.voicePlaying, true)
  oldPhotoResume()
  assert.equal(scrolls.at(-1), '#detail-memory-start')
  const resumeVoice = boundEvent(page, findResume(), 'tap')
  resumeVoice()
  resumeVoice()
  assert.deepEqual(scrolls, ['#detail-memory-start', 1950, '#detail-memory-start', 2015])
  assert.deepEqual(previews, [photos[2]])
  assert.deepEqual(played, [voices[1].fileID])
  assert.deepEqual(resolvedVoices, played)
  assert.deepEqual(ui.commentIds(), ids)
  assert.equal(ui.control('comment-compose__input').attr.value, draft)
  assert.deepEqual([detailReads, f.calls.length], readsBefore)
  assert.equal(f.posts().length, 0)

  page.onPageScroll({ scrollTop: 2070 })
  await ui.tap('comments__return-memory')()
  page.onHide()
  await page.onShow()
  page.onHide()
  hasVoices = false
  await page.onShow()
  assert.equal(ui.control('comments__return-voice'), undefined)
  assert.equal(ui.find(node => node.attr?.id === 'detail-voice-player'), undefined)
  const fallbackResume = boundEvent(page, findResume(), 'tap')
  fallbackResume()
  assert.equal(scrolls.at(-1), 2070)
  assert.equal(ui.control('comment-compose__input').attr.value, draft)

  await ui.next()
  assert.equal(findResume(), undefined)
  const afterNext = scrolls.length
  resumeVoice()
  fallbackResume()
  assert.equal(scrolls.length, afterNext)
  t.diagnostic(JSON.stringify({ scrolls, photos: previews.length, voices: played.length, comments: ids.length, extraDetailOrCommentReadsDuringRoundTrip: 0 }))
})

test('第390轮 正文与原图布局变化后回到同条留言的视口位置', async t => {
  const f = fixture()
  seedAlternatingComments(f)
  const photos = [1, 2, 3].map(n => `https://example.test/round390-${n}.jpg`)
  let content = '两人一起写的合成回忆。\n'.repeat(42)
  let images = photos
  let failDetail = false
  let failPreview = true
  let previews = 0
  const page = f.mount({ store: { getMoment: async id => {
    if (failDetail) throw new Error('合成详情读取失败')
    return { id, kind: 'post', authorRole: 'B', content, images }
  } } })
  const ui = commentControls(t, page)
  const event = handler => boundEvent(page, ui.find(node => node.attr?.bindtap === handler), 'tap')
  const scrolls = []
  let scrollTop = 0
  let commentStart = 1380
  f.mock.pageScrollTo = options => {
    scrolls.push(options.selector ?? options.scrollTop)
    scrollTop = options.scrollTop ?? 250
    page.onPageScroll({ scrollTop })
  }
  f.wx.getWindowInfo = () => ({ windowHeight: 600 })
  f.wx.createSelectorQuery = () => ({
    selectAll(selector) {
      assert.equal(selector, '.comments .comment')
      return { boundingClientRect() {} }
    },
    selectViewport: () => ({ scrollOffset() {} }),
    exec: callback => callback([ui.commentIds().map((id, index) => {
      const top = commentStart + index * 64 - scrollTop
      return { top, bottom: top + 60, dataset: { commentId: id } }
    }), { scrollTop }]),
  })
  f.mock.previewImage = options => {
    previews++
    assert.equal(options.current, photos[2])
    if (failPreview) options.fail({ errMsg: 'previewImage:fail offline' })
    else { options.success?.(); page.onHide() }
  }
  await page.onLoad({ id: 'first' })
  await ui.loadMore()
  ui.input('布局改变也要保留留言草稿')()
  const observations = []
  const firstVisible = () => ui.commentIds().map((id, index) => ({ id, top: commentStart + index * 64 - scrollTop }))
    .find(row => row.top + 60 > 0 && row.top < 600)
  const departures = []
  const returns = []
  const jumpFrom = async origin => {
    scrollTop = origin
    page.onPageScroll({ scrollTop })
    departures.push(firstVisible())
    await ui.tap('comments__return-memory')()
  }
  const resume = async () => {
    const before = scrolls.length
    const reads = f.calls.length
    const button = ui.find(node => node.attr?.bindtap === 'onResumeCommentReading')
    if (button) await boundEvent(page, button, 'tap')()
    assert.equal(f.calls.length, reads)
    observations.push(scrolls.slice(before))
    returns.push(firstVisible())
  }
  await jumpFrom(1580)
  assert.equal(scrolls.at(-1), '#detail-memory-start')
  content += '补充两人回忆的合成正文。\n'.repeat(14)
  commentStart += 336
  page.onHide()
  failDetail = true
  await page.onShow()
  assert.ok(ui.find(node => node.attr?.bindtap === 'onRetry'))
  failDetail = false
  await event('onRetry')()
  await resume()

  await jumpFrom(1950)
  const tapPhoto = () => boundEvent(page, ui.find(node => hasClass(node, 'widescreen') &&
    node.attr['data-photo-position'] === 3), 'tap')()
  await tapPhoto()
  assert.ok(f.toasts.includes('图片预览失败，请重试'))
  failPreview = false
  await tapPhoto()
  images = photos.slice(0, 1)
  commentStart -= 288
  await page.onShow()
  await resume()
  assert.equal(previews, 2)
  assert.equal(ui.commentIds().length, 26)
  assert.equal(ui.control('comment-compose__input').attr.value, '布局改变也要保留留言草稿')
  assert.equal(f.posts().length, 0)
  t.diagnostic(JSON.stringify({ scrollsAfterResume: observations, departures, returns, previews }))
  assert.deepEqual(observations, [[1916], [1662]])
  assert.deepEqual(departures, [{ id: 'letter-04', top: -8 }, { id: 'letter-04', top: -42 }])
  assert.deepEqual(returns, departures)
})

test('第390轮 旧点赞重试不能清除同一条回忆的新失败提示', async t => {
  const f = fixture()
  let reads = 0
  let fail = true
  const page = f.mount({ store: { getMomentLikes: async () => {
    reads++
    if (fail) throw new Error('合成点赞读取失败')
    return { count: 1, likedByA: true }
  } } })
  const ui = commentControls(t, page)
  const retry = () => boundEvent(page, ui.find(node => node.attr?.bindtap === 'onRetryInteractions'), 'tap')
  await page.onLoad({ id: 'first' })
  const oldRetry = retry()
  await oldRetry()
  const currentRetry = retry()
  const before = reads
  fail = false
  await oldRetry()
  const staleReads = reads - before
  t.diagnostic(`同一回忆的旧点赞重试额外读取 ${staleReads} 次`)
  assert.equal(staleReads, 0)
  assert.ok(ui.find(node => node.attr?.bindtap === 'onRetryInteractions'))
  await currentRetry()
  assert.equal(reads - before, 1)
  assert.equal(page.data.liked, true)
  assert.equal(page.data.likeCount, 1)
})

test('第389轮 旧评论重试不消耗下一次失败的重试机会', async t => {
  const f = fixture()
  f.seedComment('target', 1)
  let fail = true
  f.mock.transport = (event, send) => fail && event.action === 'listCommentsPage'
    ? { ok: false, error: '网络暂不可用' } : send(event)
  const page = f.page
  const ui = commentControls(t, page)
  const retry = () => boundEvent(page, ui.find(node => node.attr?.bindtap === 'onRetryComments'), 'tap')
  await page.onLoad({ id: 'first' })
  const oldRetry = retry()
  await oldRetry()
  const currentRetry = retry()
  const before = f.calls.length
  fail = false
  await oldRetry()
  const staleReads = f.calls.length - before
  t.diagnostic(`旧重试额外读取 ${staleReads} 次`)
  assert.equal(staleReads, 0)
  await currentRetry()
  assert.equal(f.calls.length - before, 1)
  assert.deepEqual(ui.commentIds(), ['target'])
})

test('第376轮 双方读过相邻回忆的长评论后可一步返回各自回忆', async t => {
  const f = fixture()
  const letters = seedAlternatingComments(f)
  for (const { id, role } of letters) {
    const first = f.comments().find(comment => comment._id === id)
    Object.assign(f.seedComment(`${id}-second`, first.createdAt, 'second'), {
      authorRole: role, authorOpenid: first.authorOpenid, content: first.content,
    })
  }
  const photos = [1, 2, 3].map(n => `https://example.test/round376-${n}.jpg`)
  const contents = {
    first: '我们一起看海。\n'.repeat(42).trimEnd(),
    second: '我们一起散步。\n'.repeat(42).trimEnd(),
  }
  let detailReads = 0
  const page = f.mount({ store: {
    getMoment: async id => {
      detailReads++
      return { id, kind: 'post', authorRole: id === 'first' ? 'A' : 'B', content: contents[id], images: photos }
    },
  } })
  const render = compileTemplate(t, 'moment-detail')
  const ui = commentControls(t, page, render)
  const scrolls = []
  f.mock.pageScrollTo = ({ selector }) => { if (selector) scrolls.push(selector) }

  await page.onLoad({ id: 'first' })
  let firstJump
  const observations = []
  for (const id of ['first', 'second']) {
    assert.equal(page.data.item.id, id)
    await ui.loadMore()
    assert.equal(ui.commentIds().length, 26)
    const draft = `读完 ${id} 的留言再继续写`
    ui.input(draft)()
    const rendered = renderNodes(render(page.data))
    const caption = rendered.find(node => node.attr?.id === 'detail-caption')
    const compose = rendered.find(node => node.attr?.id === 'detail-comment-compose')
    const footer = rendered.find(node => hasClass(node, 'comments__return-actions'))
    const button = renderNodes(footer).find(node => hasClass(node, 'comments__return-memory'))
    const reads = [detailReads, f.calls.length, f.pageQueries.length]
    const scrollCount = scrolls.length
    firstJump?.()
    assert.equal(scrolls.length, scrollCount)
    if (button) {
      assert.equal(button.tag, 'wx-button')
      assert.equal(commentNodeText(button), '回到这条回忆 ↑')
      assert.equal(commentNodeText(caption), contents[id])
      assert.ok(rendered.indexOf(footer) > rendered.indexOf(compose))
      const jump = boundEvent(page, button, 'tap')
      jump()
      firstJump ??= jump
    }
    assert.equal(ui.control('comment-compose__input').attr.value, draft)
    assert.ok(ui.control('comments__return-memory'))
    assert.equal(ui.control('comments__return-photos'), undefined)
    assert.deepEqual([detailReads, f.calls.length, f.pageQueries.length], reads)
    observations.push([id, Number(!!button), scrolls.slice(scrollCount)])
    if (id === 'first') await ui.next()
  }
  t.diagnostic(JSON.stringify({ observations, addedReads: 0, commentWrites: f.posts().length }))
  assert.equal(f.posts().length, 0)
  assert.deepEqual(observations, [['first', 1, ['#detail-memory-start']], ['second', 1, ['#detail-memory-start']]])
  await ui.prev()
  const afterReturn = scrolls.length
  firstJump()
  assert.equal(scrolls.length, afterReturn)
  ui.tap('comments__return-memory')()
  assert.equal(scrolls.at(-1), '#detail-memory-start')
})

test('组尾没有重复照片入口，长短列表均适用', async t => {
  const render = compileTemplate(t, 'moment-detail')
  for (const { comments, photos, expected } of [
    { comments: 9, photos: 3, expected: 0 },
    { comments: 10, photos: 0, expected: 0 },
    { comments: 10, photos: 1, expected: 0 },
    { comments: 10, photos: 2, expected: 1 },
  ]) {
    const f = fixture()
    const images = Array.from({ length: photos }, (_, i) => `https://example.test/photo-${i}.jpg`)
    const page = f.mount({ store: {
      getMoment: async id => ({ id, kind: 'post', authorRole: 'A', content: '', images }),
    } })
    for (let i = 0; i < comments; i++) f.seedComment(`comment-${i}`, i + 1)
    await page.onLoad({ id: 'first' })
    const ui = commentControls(t, page, render)
    assert.equal(ui.commentIds().length, comments)
    assert.equal(ui.control('caption__photos-jump'), undefined)
    assert.equal(ui.control('comments__return-caption'), undefined)
    const entry = ui.control('comments__return-photos')
    t.diagnostic(`${comments} 条评论 · ${photos} 张照片 · 组尾照片入口 ${Number(!!entry)} 个`)
    assert.equal(entry, undefined)
  }
})

test('第192轮 确定未发送时返页可就地修改，保留对方留言和原草稿', async t => {
  const f = fixture()
  const { page } = f
  const ui = commentControls(t, page)
  const original = '看完你的留言，我先写这一句'
  const edited = '看完你的留言，我改成这一句'
  const entered = deferred()
  const reject = deferred()
  f.mock.moderate = async ({ content }) => {
    if (content !== original) return { result: { suggest: 'pass' } }
    entered.resolve()
    await reject.promise
    return { result: { suggest: 'risky' } }
  }
  await page.onLoad({ id: 'first' })
  ui.input(original)()
  const sending = ui.tap('comment-compose__send')()
  t.after(async () => { reject.resolve(); await sending })
  await entered.promise
  assert.equal(commentNodeText(ui.control('comment-compose__send')), '发送中…')
  page.onHide()
  const reply = await f.main({ action: once, payload: { ...payload, content: 'TA 的合成留言' } }, 'author-b')
  assert.equal(reply.ok, true)
  reject.resolve()
  await sending
  const beforeReturn = f.calls.length
  await page.onShow()
  const failure = {
    inline: commentNodeText(ui.control('comment-compose__error')),
    toasts: [...f.toasts],
    draft: ui.control('comment-compose__input').attr.value,
    send: commentNodeText(ui.control('comment-compose__send')),
    pendingCards: Number(!!ui.control('comment-retry')),
    replyVisible: ui.commentIds().filter(id => id === reply.data.id).length,
    sendTaps: 1, sendRequests: f.posts().length, ownWrites: f.writes() - 1,
    returnReads: f.calls.length - beforeReturn,
  }
  const beforeEdit = f.calls.length
  ui.input(edited)()
  const afterEdit = { inline: commentNodeText(ui.control('comment-compose__error')), requests: f.calls.length - beforeEdit }
  f.mock.moderate = async () => ({ result: { suggest: 'pass' } })
  await ui.tap('comment-compose__send')()
  const recovery = {
    sendTaps: 1, sendRequests: f.posts().length - failure.sendRequests, ownWrites: f.writes() - 1,
    newRequestId: f.posts()[0].payload.requestId !== f.posts()[1].payload.requestId,
    inline: commentNodeText(ui.control('comment-compose__error')),
    draft: ui.control('comment-compose__input').attr.value,
    visibleComments: ui.commentIds().length,
  }
  t.diagnostic(JSON.stringify({ failure, afterEdit, recovery }))
  assert.deepEqual(failure, {
    inline: '未发送：评论含有不合适的信息，请修改后重试', toasts: [], draft: original, send: '发送',
    pendingCards: 0, replyVisible: 1, sendTaps: 1, sendRequests: 1, ownWrites: 0, returnReads: 1,
  })
  assert.deepEqual(afterEdit, { inline: '', requests: 0 })
  assert.deepEqual(recovery, {
    sendTaps: 1, sendRequests: 1, ownWrites: 1, newRequestId: true, inline: '', draft: '', visibleComments: 2,
  })
  assert.deepEqual(f.posts().map(call => call.payload.content), [original, edited])
})

test('第192轮 回执前改过草稿，旧拒绝不标在当前输入上，提示不串回忆或账号', async t => {
  const f = fixture()
  const { page } = f
  const render = compileTemplate(t, 'moment-detail')
  const ui = commentControls(t, page, render)
  const original = '最初的合成评论'
  const edited = '新一版合成评论'
  const entered = deferred()
  const reject = deferred()
  f.mock.moderate = async () => {
    entered.resolve()
    await reject.promise
    return { result: { suggest: 'risky' } }
  }
  await page.onLoad({ id: 'first' })
  ui.input(original)()
  const sending = ui.tap('comment-compose__send')()
  t.after(async () => { reject.resolve(); await sending })
  await entered.promise
  ui.input(edited)()
  // 改回同样的字也是一次新编辑，不能只靠发送原文做归属判断。
  ui.input(original)()
  reject.resolve()
  await sending
  const afterLateFailure = {
    inline: commentNodeText(ui.control('comment-compose__error')),
    draft: ui.control('comment-compose__input').attr.value,
    toasts: [...f.toasts], posts: f.posts().length, writes: f.writes(),
  }

  await ui.tap('comment-compose__send')()
  const reopened = f.mount()
  await reopened.onLoad({ id: 'first' })
  const reopenedUI = commentControls(t, reopened, render)
  const ownHint = commentNodeText(reopenedUI.control('comment-compose__error'))
  await reopenedUI.next()
  const neighborHint = commentNodeText(reopenedUI.control('comment-compose__error'))
  await reopenedUI.prev()
  const restoredHint = commentNodeText(reopenedUI.control('comment-compose__error'))
  reopened.onHide()
  f.setScope('author-b')
  await reopened.onShow()
  const otherHint = commentNodeText(reopenedUI.control('comment-compose__error'))
  const hints = { ownHint, neighborHint, restoredHint, otherHint }
  t.diagnostic(JSON.stringify({ afterLateFailure, hints, posts: f.posts().length, writes: f.writes() }))
  assert.deepEqual(afterLateFailure, {
    inline: '', draft: original, toasts: ['上一条留言未发送，当前草稿已保留'], posts: 1, writes: 0,
  })
  assert.deepEqual(hints, {
    ownHint: '未发送：评论含有不合适的信息，请修改后重试', neighborHint: '',
    restoredHint: '未发送：评论含有不合适的信息，请修改后重试', otherHint: '',
  })
  assert.equal(f.posts().length, 2)
  assert.equal(f.writes(), 0)
})

for (const outcome of ['确定失败', '结果不明']) {
  test(`第192轮 ${outcome}后旧发送点击不能代替当前手动重试`, async t => {
    const f = fixture()
    const { page } = f
    const ui = commentControls(t, page)
    await page.onLoad({ id: 'first' })
    const original = '等确认后再重试的合成留言'
    if (outcome === '确定失败') f.mock.moderate = async () => ({ result: { suggest: 'risky' } })
    else f.mock.transport = async (event, send) => {
      if (event.action === once) throw new Error('模拟未收到发送回执')
      return send(event)
    }
    ui.input(original)()
    const oldTap = ui.tap('comment-compose__send')
    await oldTap()
    const beforeReplay = f.posts().length
    const action = commentNodeText(ui.control('comment-compose__send'))
    f.mock.moderate = async () => ({ result: { suggest: 'pass' } })
    f.mock.transport = async (event, send) => send(event)
    await oldTap()
    const replay = { posts: f.posts().length - beforeReplay, writes: f.writes(),
      draft: ui.control('comment-compose__input').attr.value }
    const beforeClick = f.posts().length
    if (!ui.control('comment-compose__send').attr.disabled) await ui.tap('comment-compose__send')()
    const recovery = { posts: f.posts().length - beforeClick, writes: f.writes(),
      sameRequestId: f.posts()[0].payload.requestId === f.posts().at(-1).payload.requestId,
      draft: ui.control('comment-compose__input').attr.value }
    t.diagnostic(JSON.stringify({ beforeReplay, action, replay, recovery }))
    assert.equal(beforeReplay, outcome === '确定失败' ? 1 : 2)
    assert.equal(action, outcome === '确定失败' ? '发送' : '重试确认')
    assert.deepEqual(replay, { posts: 0, writes: 0, draft: original })
    assert.deepEqual(recovery, { posts: 1, writes: 1, sameRequestId: outcome === '结果不明', draft: '' })
  })
}

test('第192轮 返回父详情等待子详情回执，旧发送点击失效且保留拒绝原因', async t => {
  const f = fixture()
  const { page: parent } = f
  const render = compileTemplate(t, 'moment-detail')
  const parentUI = commentControls(t, parent, render)
  const draft = '父子详情共用的合成草稿'
  await parent.onLoad({ id: 'first' })
  parentUI.input(draft)()
  const oldSend = parentUI.tap('comment-compose__send')
  parent.onHide()
  const child = f.mount()
  const childUI = commentControls(t, child, render)
  await child.onLoad({ id: 'first' })
  const entered = deferred()
  const reject = deferred()
  f.mock.moderate = async () => {
    entered.resolve()
    await reject.promise
    return { result: { suggest: 'risky' } }
  }
  const sending = childUI.tap('comment-compose__send')()
  t.after(async () => { reject.resolve(); await sending })
  await entered.promise
  child.onUnload()
  await parent.onShow()
  assert.equal(commentNodeText(parentUI.control('comment-compose__send')), '发送中…')
  reject.resolve()
  await sending
  f.mock.moderate = async () => ({ result: { suggest: 'pass' } })
  await oldSend()
  const afterReplay = {
    draft: parentUI.control('comment-compose__input').attr.value,
    inline: commentNodeText(parentUI.control('comment-compose__error')),
    posts: f.posts().length - 1, writes: f.writes(),
  }
  await parentUI.tap('comment-compose__send')()
  t.diagnostic(JSON.stringify({ afterReplay, manualPosts: f.posts().length - 1 - afterReplay.posts, writes: f.writes() }))
  assert.deepEqual(afterReplay, { draft, inline: '未发送：评论含有不合适的信息，请修改后重试', posts: 0, writes: 0 })
  assert.equal(f.posts().length, 2)
  assert.equal(f.writes(), 1)
})


for (const startEmpty of [false, true]) test(`record-comments 更新留言：${startEmpty ? '空列表' : '读完两页'}只读对账、失败重试保留草稿`, async t => {
  const f = fixture()
  if (!startEmpty) for (let i = 1; i <= 24; i++) f.seedComment(`row-${i}`, i)
  const { page } = f
  const ui = commentControls(t, page)
  const button = () => ui.optional('onUpdateComments')
  const tap = () => boundEvent(page, button(), 'tap')()
  await page.onLoad({ id: 'first' })
  if (!startEmpty) { assert.equal(button(), undefined); await ui.loadMore() }
  ui.input('继续输入，不要覆盖')()
  const before = ui.commentIds()
  const inputRevision = page.data.commentInputRevision
  const actions = f.calls.length
  f.seedComment('new-from-partner', 25)
  f.mock.transport = async (event, send) => event.action === 'listCommentsPage'
    ? { ok: false, error: '合成读取失败' } : send(event)
  await tap()
  assert.equal(commentNodeText(button()), '更新留言失败，点此重试')
  assert.deepEqual(ui.commentIds(), before)
  f.mock.transport = async (event, send) => send(event)
  await tap()
  assert.deepEqual(ui.commentIds(), [...before, 'new-from-partner'])
  assert.equal(page.data.commentInputRevision, inputRevision)
  assert.equal(ui.control('comment-compose__input').attr.value, '继续输入，不要覆盖')
  assert.deepEqual(f.calls.slice(actions).map(({ action, payload }) => [action, payload.cursor]),
    [['listCommentsPage', null], ['listCommentsPage', null],
      ...(startEmpty ? [] : [['listCommentsPage', { id: 'row-20', createdAt: 20 }]])])
  assert.equal(f.writes(), 0)
  await tap()
  assert.equal(ui.find(node => commentNodeText(node) === '暂无新留言'), undefined)
  assert.equal(f.calls.length - actions, startEmpty ? 3 : 5)
  page.onUnload()
})

for (const newCount of [0, 1, 30]) test(`T3 B2 对方删除已读留言，新增 ${newCount} 条`, async t => {
  const f = fixture()
  for (let i = 1; i <= 24; i++) f.seedComment(`old-${i}`, i)
  f.setScope('author-b')
  const page = f.mount()
  t.after(() => page.onUnload())
  const ui = commentControls(t, page)
  const scrolls = []
  f.mock.pageScrollTo = option => scrolls.push(option)
  await page.onLoad({ id: 'first' })
  await ui.loadMore()
  ui.input('合成草稿')()
  const inputRevision = page.data.commentInputRevision
  assert.equal((await f.main({ action: 'deleteComment', payload: { coupleId: 'space', commentId: 'old-8' } }, 'author-a')).ok, true)
  for (let i = 1; i <= newCount; i++) f.seedComment(`new-${i}`, 24 + i)
  const row = (id, top) => ({ top, bottom: top + 40, dataset: { commentId: id } })
  page.measureComments = async () => ({ scrollTop: 500, rows: ui.commentIds().includes('old-8')
    ? [row('old-8', 10), row('old-9', 50)] : [row('old-9', 10)] })
  const readStart = f.calls.length
  await boundEvent(page, ui.optional('onUpdateComments'), 'tap')()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(ui.commentIds().includes('old-8'), false)
  assert.equal(ui.commentIds().includes('new-1'), newCount > 0)
  assert.equal(ui.control('comment-compose__input').attr.value, '合成草稿')
  assert.equal(page.data.commentInputRevision, inputRevision)
  assert.deepEqual(scrolls.map(({ scrollTop }) => scrollTop), [460])
  assert.deepEqual(f.calls.slice(readStart).map(({ action, payload }) => [action, payload.cursor?.id ?? null]),
    [['listCommentsPage', null], ['listCommentsPage', 'old-21']])
  assert.equal(f.posts().length, 0)
  if (newCount === 30) {
    await ui.loadMore()
    assert.equal(ui.commentIds().length, 53)
    assert.equal(ui.commentIds().at(-1), 'new-30')
  } else assert.equal(ui.find(node => commentNodeText(node) === '留言已同步'), undefined)
})

for (const reader of ['author-a', 'author-b']) {
  test(`第454轮 ${reader} 与伴侣先后读到同一原文更新，留言游标异常可原位重试`, async t => {
    const f = fixture()
    const partner = reader === 'author-a' ? 'author-b' : 'author-a'
    const render = compileTemplate(t, 'moment-detail')
    let content = '合成原文初版'
    let failDetailRead = false
    const store = {
      getMoment: async id => {
        if (failDetailRead) throw new Error('合成原文读取失败')
        return { id, kind: 'post', content, authorRole: 'A', images: [] }
      },
    }
    const first = f.mount({ store })
    const second = f.mount({ store })
    const firstUi = commentControls(t, first, render)
    const secondUi = commentControls(t, second, render)
    const control = (ui, handler) => ui.find(node => node.attr?.bindtap === handler)
    const draft = '读到更新前保留这份草稿'
    f.seedComment('original-comment', 1)
    f.setScope(reader)
    await first.onLoad({ id: 'first' })
    assert.equal(first.data.item.content, content)
    firstUi.input(draft)()
    first.onHide()

    f.setScope(partner)
    await second.onLoad({ id: 'first' })
    assert.deepEqual(secondUi.commentIds(), ['original-comment'])
    secondUi.input('伴侣先留言')()
    await secondUi.tap('comment-compose__send')()
    const posted = f.comments().find(row => row.content === '伴侣先留言')
    const partnerComment = posted._id
    second.onHide()

    f.setScope(reader)
    await first.onShow()
    assert.deepEqual(firstUi.commentIds(), ['original-comment', partnerComment])
    const later = f.seedComment('partner-later', posted.createdAt + 1)
    later.authorOpenid = partner
    later.authorRole = partner === 'author-a' ? 'A' : 'B'
    const start = f.calls.length
    const oldUpdate = boundEvent(first, firstUi.optional('onUpdateComments'), 'tap')
    f.mock.transport = async () => ({ ok: true, data: { items: [] } })
    await oldUpdate()
    const current = firstUi.find(node => commentNodeText(node) === '暂无新留言')
    const assertRetry = () => {
      const retry = control(firstUi, 'onUpdateComments')
      assert.equal(commentNodeText(retry), '更新留言失败，点此重试')
      assert.deepEqual(firstUi.commentIds(), ['original-comment', partnerComment])
      assert.equal(firstUi.control('comment-compose__input').attr.value, draft)
      return boundEvent(first, retry, 'tap')
    }
    t.diagnostic(`缺失游标：误报暂无新留言 ${Number(Boolean(current))} 次`)
    assert.equal(current, undefined)
    const retryMissingCursor = assertRetry()
    f.mock.transport = async (event, send) => {
      const result = await send(event)
      return { ...result, data: { ...result.data, nextCursor: {} } }
    }
    await retryMissingCursor()
    const retryMalformedCursor = assertRetry()
    f.mock.transport = async (event, send) => send(event)
    await oldUpdate()
    await retryMissingCursor()
    await retryMalformedCursor()
    assert.deepEqual(firstUi.commentIds(), ['original-comment', partnerComment, 'partner-later'])
    assert.equal(firstUi.control('comment-compose__input').attr.value, draft)
    assert.deepEqual(f.calls.slice(start).map(({ action, payload }) => [action, payload.cursor]),
      Array.from({ length: 3 }, () => ['listCommentsPage', null]))
    assert.equal(f.writes(), 1)
    first.onHide()

    f.setScope(partner)
    content = '合成原文更新版'
    failDetailRead = true
    await second.onShow()
    assert.equal(second.data.item.content, '合成原文初版')
    assert.deepEqual(secondUi.commentIds(), ['original-comment', partnerComment])
    failDetailRead = false
    await boundEvent(second, control(secondUi, 'onRetry'), 'tap')()
    assert.equal(second.data.item.content, content)
    assert.deepEqual(secondUi.commentIds(), ['original-comment', partnerComment, 'partner-later'])
    assert.equal(f.writes(), 1)
    first.onUnload()
    second.onUnload()
  })
}

test('record-comments 在途更新与发送回执合并，不跳过回执以前的新留言', async t => {
  const f = fixture()
  f.seedComment('original', 1)
  const { page } = f
  const ui = commentControls(t, page)
  await page.onLoad({ id: 'first' })
  f.seedComment('partner', 2)
  const hold = deferred(), snapshot = deferred()
  f.mock.transport = async (event, send) => {
    const result = await send(event)
    if (event.action === 'listCommentsPage') { snapshot.resolve(); await hold.promise }
    return result
  }
  const button = ui.optional('onUpdateComments')
  const update = boundEvent(page, button, 'tap')
  const before = f.calls.length
  const pending = update()
  await snapshot.promise
  await update()
  assert.equal(f.calls.length - before, 1)
  ui.input('这条已送出')()
  await ui.tap('comment-compose__send')()
  const sent = f.comments().find(row => row.content === '这条已送出')._id
  ui.input('另一份正输入的草稿')()
  hold.resolve()
  await pending
  assert.deepEqual(ui.commentIds(), ['original', 'partner', sent])
  assert.equal(ui.control('comment-compose__input').attr.value, '另一份正输入的草稿')
  assert.deepEqual(f.calls.slice(before).map(call => call.action), ['listCommentsPage', once])
  page.onUnload()
})

test('第457轮 相邻回忆读取期间不更新旧留言，失败后仍可原位更新', async t => {
  const f = fixture()
  f.seedComment('original', 1)
  const started = deferred(), neighbor = deferred()
  const page = f.mount({ store: { getMoment: async id => {
    if (id === 'second') { started.resolve(); await neighbor.promise; throw new Error('合成相邻读取失败') }
    return { id, kind: 'post', images: [], authorRole: 'A', content: '' }
  } } })
  const ui = commentControls(t, page)
  const button = () => ui.optional('onUpdateComments')
  await page.onLoad({ id: 'first' })
  ui.input('保留留言草稿')()
  const oldUpdate = boundEvent(page, button(), 'tap')
  f.seedComment('partner-new', 2)
  const switching = ui.next()
  await started.promise
  const before = f.calls.length
  const disabled = button().attr.disabled === true
  try { await oldUpdate() } finally { neighbor.resolve(); await switching }
  const staleReads = f.calls.length - before
  t.diagnostic(`相邻读取期间旧留言请求 ${staleReads} 次，原生按钮禁用 ${disabled}`)
  assert.equal(staleReads, 0)
  assert.equal(disabled, true)
  assert.deepEqual(ui.commentIds(), ['original'])
  await boundEvent(page, button(), 'tap')()
  assert.deepEqual(ui.commentIds(), ['original', 'partner-new'])
  assert.deepEqual(f.calls.slice(before).map(call => call.action), ['listCommentsPage'])
  assert.equal(ui.control('comment-compose__input').attr.value, '保留留言草稿')
  assert.equal(f.writes(), 0)
  page.onUnload()
})

for (const latest of [false, true]) {
  test(`第462批 翻相邻回忆时暂停${latest ? '直达最新留言' : '加载更多留言'}，失败后可继续`, async t => {
    const f = fixture()
    const ids = Array.from({ length: 43 }, (_, index) => `c${String(index).padStart(2, '0')}`)
    for (const id of ids) f.seedComment(id, 1)
    const started = deferred(), neighbor = deferred()
    const page = f.mount({ store: { getMoment: async id => {
      if (id === 'second') { started.resolve(); await neighbor.promise; throw new Error('合成相邻读取失败') }
      return { id, kind: 'post', images: [], authorRole: 'A', content: '' }
    } } })
    t.after(() => page.onUnload())
    const ui = commentControls(t, page)
    const control = () => ui.find(node => node.attr?.bindtap === 'onLoadMoreComments' && Boolean(node.attr['data-latest']) === latest)
    await page.onLoad({ id: 'first' })
    ui.input('保留留言草稿')()
    const beforeIds = ui.commentIds()
    const staleTap = boundEvent(page, control(), 'tap')
    const switching = ui.next()
    await started.promise
    const before = f.calls.length
    const disabled = control().attr.disabled === true
    try { await staleTap() } finally { neighbor.resolve(); await switching }
    t.diagnostic(`翻条期间旧分页读取 ${f.calls.length - before} 次，按钮禁用 ${disabled}`)
    assert.equal(f.calls.length, before)
    assert.equal(disabled, true)
    assert.deepEqual(ui.commentIds(), beforeIds)
    await boundEvent(page, control(), 'tap')()
    assert.equal(f.calls.length, before + 1)
    assert.equal(ui.commentIds().at(-1), latest ? ids.at(-1) : ids[39])
    assert.equal(ui.control('comment-compose__input').attr.value, '保留留言草稿')
    assert.equal(f.writes(), 0)
  })
}

for (const [binding, type, value] of [
  ['onSubmitComment', 'tap'],
  ['onKeyboardSubmitComment', 'confirm', '键盘确认的最后一行'],
  ['onConfirmComment', 'tap'],
  ['onToggleCommentOriginal', 'tap'],
]) {
  test(`第463批 翻相邻回忆时暂停旧留言操作 ${binding}，失败后可继续`, async t => {
    const f = fixture()
    const started = deferred(), neighbor = deferred()
    const page = f.mount({ store: { getMoment: async id => {
      if (id === 'second') { started.resolve(); await neighbor.promise; throw new Error('合成相邻读取失败') }
      return { id, kind: 'post', images: [], authorRole: 'A', content: '' }
    } } })
    t.after(() => page.onUnload())
    const ui = commentControls(t, page)
    await page.onLoad({ id: 'first' })
    f.mock.transport = async (event, send) => {
      const result = await send(event)
      if (event.action === once) throw new Error('已提交但回执未到')
      return result
    }
    ui.input('待确认的原留言')()
    await ui.tap('comment-compose__send')()
    assert.equal(page.data.commentUnconfirmedText, '待确认的原留言')
    ui.input('另写一条留言草稿')()
    f.mock.transport = (event, send) => send(event)
    const control = () => ui.find(node => node.attr?.[`bind${type}`] === binding)
    const activate = () => boundEvent(page, control(), type, { value })
    const stale = activate()
    const callsBefore = f.posts().length
    const switching = ui.next()
    await started.promise
    const disabled = control().attr.disabled === true
    const expanded = () => Boolean(page.data.expandedCommentRequestId)
    let observed
    try {
      await stale()
      observed = { calls: f.posts().length - callsBefore, expanded: expanded(), draft: page.data.commentDraft }
    } finally {
      neighbor.resolve()
      await switching
    }
    t.diagnostic(`${binding} 转场期间 ${JSON.stringify(observed)}，按钮禁用 ${disabled}`)
    assert.deepEqual(observed, { calls: 0, expanded: false, draft: '另写一条留言草稿' })
    if (type === 'tap') assert.equal(disabled, true)
    await activate()()
    if (binding === 'onToggleCommentOriginal') {
      assert.equal(expanded(), true)
      assert.equal(f.posts().length, callsBefore)
      assert.equal(page.data.commentDraft, '另写一条留言草稿')
    } else {
      assert.equal(f.posts().length, callsBefore + 1)
      const { momentId, content } = f.posts().at(-1).payload
      assert.equal(momentId, 'first')
      assert.equal(content, binding === 'onConfirmComment' ? '待确认的原留言' : value || '另写一条留言草稿')
    }
    assert.equal(page.data.item.id, 'first')
  })
}

for (const pendingCheck of [false, true]) {
  test(`第464批 翻相邻回忆时暂停留言删除${pendingCheck ? '核对' : '确认'}，失败后可继续`, async t => {
    const f = fixture()
    f.seedComment('target', 1)
    f.seedComment('kept', 2)
    const started = deferred(), neighbor = deferred()
    const page = f.mount({ store: { getMoment: async id => {
      if (id === 'second') { started.resolve(); await neighbor.promise; throw new Error('合成相邻读取失败') }
      return { id, kind: 'post', images: [], authorRole: 'A', content: '' }
    } } })
    t.after(() => page.onUnload())
    const ui = commentControls(t, page)
    await page.onLoad({ id: 'first' })
    ui.input('留给原回忆的草稿')()
    const prepareDelete = () => boundEvent(page, ui.find(node => node.attr?.bindtap === 'onCommentActions' &&
      node.attr['data-id'] === 'target'), 'tap')()
    const checkButton = () => ui.find(node => node.attr?.bindtap === 'onConfirmCommentDelete')
    let apply
    prepareDelete()
    if (pendingCheck) {
      f.mock.transport = async (event, send) => {
        if (event.action !== 'deleteComment') return { ok: false, error: '合成核对失败' }
        await send(event)
        throw new Error('合成删除回执丢失')
      }
      await f.mock.confirmDelete()
      apply = boundEvent(page, checkButton(), 'tap')
      f.mock.transport = (event, send) => send(event)
    } else {
      apply = () => f.mock.confirmDelete()
    }
    const action = pendingCheck ? 'getCommentDeleteStatus' : 'deleteComment'
    const calls = () => f.calls.filter(call => call.action === action)
    const before = calls().length
    const switching = ui.next()
    await started.promise
    const disabled = checkButton()?.attr.disabled
    let attempted
    try {
      await apply()
      attempted = calls().length - before
    } finally {
      neighbor.resolve()
      await switching
    }
    t.diagnostic(`${action} 转场期间额外发出 ${attempted} 次，核对按钮禁用 ${disabled}`)
    assert.equal(attempted, 0)
    if (pendingCheck) {
      assert.equal(disabled, true)
      await boundEvent(page, checkButton(), 'tap')()
      assert.equal(checkButton(), undefined)
    } else {
      assert.deepEqual(ui.commentIds(), ['target', 'kept'])
      prepareDelete()
      await f.mock.confirmDelete()
    }
    assert.equal(calls().length - before, 1)
    assert.deepEqual(ui.commentIds(), ['kept'])
    assert.equal(ui.control('comment-compose__input').attr.value, '留给原回忆的草稿')
    assert.equal(page.data.item.id, 'first')
  })
}

test('第464批 相邻回忆加载时暂停旧留言定位和删除核对，失败后可恢复', async t => {
  const f = fixture()
  f.seedComment('target', 1)
  for (let i = 0; i < 10; i++) f.seedComment(`partner-${i}`, i + 2).authorRole = 'B'
  const started = deferred(), neighbor = deferred()
  const page = f.mount({ store: { getMoment: async id => {
    if (id === 'second') { started.resolve(); await neighbor.promise; throw new Error('合成相邻读取失败') }
    return { id, kind: 'post', images: [], authorRole: 'A', content: '' }
  } } })
  t.after(() => page.onUnload())
  const ui = commentControls(t, page)
  const scrolls = []
  f.mock.pageScrollTo = ({ selector }) => scrolls.push(selector)
  await page.onLoad({ id: 'first' })
  f.mock.transport = async () => { throw new Error('删除回执及首次核对均丢失') }
  ui.remove('target')
  await f.mock.confirmDelete()
  f.mock.transport = (event, send) => send(event)
  ui.input('保留留言草稿')()
  const buttons = ['comments__return-start', 'comments__return-memory']
    .map(name => () => ui.control(name))
  buttons.push(() => ui.find(node => node.attr?.bindtap === 'onConfirmCommentDelete'))
  const stale = buttons.map(button => boundEvent(page, button(), 'tap'))
  const switching = ui.next()
  await started.promise
  const disabled = buttons.map(button => button().attr.disabled === true)
  const before = f.calls.length
  const scrollStart = scrolls.length
  try { await Promise.all(stale.map(tap => tap())) } finally { neighbor.resolve(); await switching }
  const observed = { scrolls: scrolls.length - scrollStart, reads: f.calls.length - before }
  t.diagnostic(`转场期间 ${observed.scrolls} 次旧滚动、${observed.reads} 次删除核对，禁用 ${disabled.filter(Boolean).length}/${buttons.length}`)
  assert.deepEqual(observed, { scrolls: 0, reads: 0 })
  assert.ok(disabled.every(Boolean))
  assert.equal(page.data.item.id, 'first')
  for (const button of buttons) await boundEvent(page, button(), 'tap')()
  assert.deepEqual(scrolls.slice(scrollStart), ['#detail-comments', '#detail-memory-start'])
  assert.deepEqual(f.calls.slice(before).map(call => call.action), ['getCommentDeleteStatus'])
  assert.ok(ui.commentIds().includes('target'))
  assert.equal(ui.control('comment-compose__input').attr.value, '保留留言草稿')
  assert.equal(f.writes(), 0)
})

test('record-comments 切到相邻回忆后旧更新回包不拼接到新回忆', async t => {
  const f = fixture()
  f.seedComment('first-old', 1)
  f.seedComment('second-old', 1, 'second')
  const { page } = f
  const ui = commentControls(t, page)
  await page.onLoad({ id: 'first' })
  f.seedComment('first-new', 2)
  const snapshot = deferred(), hold = deferred()
  f.mock.transport = async (event, send) => {
    const result = await send(event)
    if (event.action === 'listCommentsPage' && event.payload.momentId === 'first') { snapshot.resolve(); await hold.promise }
    return result
  }
  const old = boundEvent(page, ui.optional('onUpdateComments'), 'tap')
  const pending = old()
  await snapshot.promise
  await ui.next()
  ui.input('第二条回忆的草稿')()
  hold.resolve()
  await pending
  await old()
  assert.deepEqual(ui.commentIds(), ['second-old'])
  assert.equal(ui.control('comment-compose__input').attr.value, '第二条回忆的草稿')
  assert.equal(f.writes(), 0)
  page.onUnload()
})


test('record-comments 新留言超过一页时保留已确认发送，补页去重只读', async t => {
  const f = fixture()
  f.seedComment('already-read', 1)
  const { page } = f
  const ui = commentControls(t, page)
  await page.onLoad({ id: 'first' })
  const added = Array.from({ length: 22 }, (_, index) => `added-${index + 2}`)
  added.forEach((id, index) => f.seedComment(id, index + 2))
  ui.input('已发送但应显示在更新分页之后')()
  await ui.tap('comment-compose__send')()
  const sent = f.comments().find(row => row.content === '已发送但应显示在更新分页之后')._id
  ui.input('新草稿不变')()
  const start = f.calls.length
  await boundEvent(page, ui.optional('onUpdateComments'), 'tap')()
  assert.deepEqual(ui.commentIds(), ['already-read', ...added.slice(0, 19), sent])
  assert.deepEqual([...page.data.commentsAfterGap.map(row => row.id)], [sent])
  assert.equal(ui.find(node => node.attr?.bindtap === 'onUpdateComments'), undefined)
  await ui.loadMore()
  assert.deepEqual(ui.commentIds(), ['already-read', ...added, sent])
  assert.equal(ui.control('comment-compose__input').attr.value, '新草稿不变')
  assert.deepEqual(f.calls.slice(start).map(({ action, payload }) => [action, payload.cursor?.id]),
    [['listCommentsPage', undefined], ['listCommentsPage', 'added-20']])
  assert.equal(f.writes(), 1)
  page.onUnload()
})

test('record-comments 旧云只读兼容过滤已读前缀，不重复或改写原草稿', async t => {
  const f = fixture()
  f.seedComment('old', 1)
  const { page } = f
  const ui = commentControls(t, page)
  f.mock.transport = async (event, send) => event.action === 'listCommentsPage'
    ? { ok: false, error: '未知 action: listCommentsPage' } : send(event)
  await page.onLoad({ id: 'first' })
  ui.input('保留旧云草稿')()
  f.seedComment('new', 2)
  const start = f.calls.length
  await boundEvent(page, ui.optional('onUpdateComments'), 'tap')()
  assert.deepEqual(ui.commentIds(), ['old', 'new'])
  assert.equal(ui.control('comment-compose__input').attr.value, '保留旧云草稿')
  assert.deepEqual(f.calls.slice(start).map(({ action }) => action), ['listCommentsPage', 'listComments'])
  assert.equal(f.writes(), 0)
  page.onUnload()
})

test('第345轮 补读长评论并确认发送时，旧的展开按钮不能打开下一条原文', async t => {
  const f = fixture()
  const { page } = f
  const ui = commentControls(t, page)
  const ids = Array.from({ length: 61 }, (_, i) => `row-${i + 1}`)
  ids.forEach((id, i) => f.seedComment(id, i + 1))
  const scrolls = []
  f.mock.pageScrollTo = ({ selector }) => scrolls.push(selector)
  await page.onLoad({ id: 'first' })
  await boundEvent(page, ui.find(node => node.attr?.['data-latest'] === true), 'tap')()
  assert.deepEqual(ui.commentIds(), [...ids.slice(0, 20), ...ids.slice(-20)])
  assert.deepEqual(scrolls, ['#detail-comment-after-gap-19'])

  const originals = ['第一条待确认留言\n原文结尾', '第二条待确认留言\n另一段结尾']
  const draft = '继续保留的第三份草稿'
  let loseReceipt = true
  let failGap = true
  f.mock.transport = async (event, send) => {
    if (event.action === 'listCommentsPage' && failGap) return { ok: false, error: '补页暂时失败' }
    const result = await send(event)
    if (event.action === once && loseReceipt) throw new Error('发送回执丢失')
    return result
  }
  ui.input(originals[0])()
  await ui.tap('comment-compose__send')()
  const oldExpand = ui.tap('comment-retry__toggle')
  const oldConfirm = ui.tap('comment-retry__action')
  ui.input(originals[1])()
  await ui.tap('comment-compose__send')()
  ui.input(draft)()
  await ui.loadMore()
  assert.equal(commentNodeText(ui.more()), '中间的留言未能加载，点此重试')
  assert.equal(ui.commentIds().length, 40)
  failGap = false
  await ui.loadMore()
  await ui.loadMore()
  await ui.loadMore()
  assert.equal(ui.more(), undefined)
  assert.deepEqual(ui.commentIds().slice(0, 61), ids)
  assert.equal(ui.commentIds().length, 63)

  oldExpand()
  assert.equal(ui.control('comment-retry__original').tag, 'wx-scroll-view')
  loseReceipt = false
  await oldConfirm()
  assert.equal(commentNodeText(ui.control('comment-retry__text')), originals[1])
  const beforeReplay = f.calls.length
  oldExpand()
  const replayExpanded = Number(!!ui.control('comment-retry__original'))
  if (replayExpanded) ui.tap('comment-retry__toggle')()
  assert.equal(f.calls.length, beforeReplay)
  ui.tap('comment-retry__toggle')()
  assert.equal(ui.control('comment-retry__original').tag, 'wx-scroll-view')
  await ui.tap('comment-retry__action')()
  assert.equal(ui.control('comment-retry__toggle'), undefined)
  const beforeReturn = f.calls.length
  ui.tap('comments__return-memory')()
  assert.equal(scrolls.at(-1), '#detail-memory-start')
  assert.equal(f.calls.length, beforeReturn)
  assert.equal(ui.control('comment-compose__input').attr.value, draft)
  const requestIds = f.posts().map(call => call.payload.requestId)
  assert.equal(requestIds.length, 6)
  assert.notEqual(requestIds[0], requestIds[2])
  assert.deepEqual(requestIds, [requestIds[0], requestIds[0], requestIds[2], requestIds[2], requestIds[0], requestIds[2]])
  assert.equal(f.writes(), 2)
  t.diagnostic(JSON.stringify({ initialLatestRows: 40, recoveredRows: ui.commentIds().length,
    staleExpand: replayExpanded, sendCalls: requestIds.length, commentWrites: f.writes(), returnReads: f.calls.length - beforeReturn }))
  assert.equal(replayExpanded, 0, '第一条的旧按钮不能展开第二条原文')
})

test('第353轮 重名按成员角色展示，双段及补页复用真实头像缓存', async t => {
  const render = compileTemplate(t, 'moment-detail')
  const samples = []
  for (const count of [1, 65]) {
    const f = fixture({ realAvatarCache: true })
    const { page } = f
    const ui = commentControls(t, page, render)
    const files = ['cloud://space/a.png', 'cloud://space/b.png']
    let profileReads = 0
    f.mock.getCouple = () => {
      profileReads++
      return { id: 'space', memberA: { nickname: '同名', avatarUrl: files[0] },
        memberB: { nickname: '同名', avatarUrl: files[1] } }
    }
    for (let i = 0; i < count; i++) {
      const role = i % 2 ? 'B' : 'A'
      Object.assign(f.seedComment(`c${i}`, Date.UTC(2026, 0, 1, 0, i)), {
        authorRole: role, authorOpenid: `author-${role.toLowerCase()}`, content: `正文 ${i}`,
      })
    }
    await page.onLoad({ id: 'first' })
    if (count > 20) {
      await boundEvent(page, ui.find(node => node.attr?.['data-latest'] === true), 'tap')()
      assert.equal(page.data.comments.length, 20)
      assert.equal(page.data.commentsAfterGap.length, 20)
    }
    const verifyRows = () => {
      const rows = renderNodes(render(page.data)).filter(node => hasClass(node, 'comment'))
      assert.equal(rows.length, page.data.comments.length + page.data.commentsAfterGap.length)
      for (const row of rows) {
        const find = name => renderNodes(row).find(node => hasClass(node, name))
        const index = Number(row.attr['data-comment-id'].slice(1))
        assert.equal(commentNodeText(find('comment__who')), '同名')
        assert.equal(commentNodeText(find('comment__text')), `正文 ${index}`)
        assert.equal(commentNodeText(find('comment__date')), new Date(Date.UTC(2026, 0, 1, 8, index)).toISOString().slice(0, 16).replace('T', ' '))
        assert.equal(find('comment__avatar-image').attr.src, `https://fixture.invalid/${files[index % 2].slice(8)}`)
        assert.equal(find('comment__actions')?.attr['data-id'], `c${index}`)
        assert.equal(row.attr.bindlongpress || '', 'onCommentActions')
      }
    }
    verifyRows()
    while (ui.more()) await ui.loadMore()
    verifyRows()
    assert.equal(ui.commentIds().length, count)
    assert.deepEqual(f.avatarSigning, [files])
    assert.ok(f.calls.every(call => ['listCommentsPage', 'listLatestComments'].includes(call.action)))
    samples.push({ count, profileReads, profileCloudCalls: 0, signingBatches: f.avatarSigning.length,
      signedFiles: f.avatarSigning.flat().length, commentReads: f.calls.length })

    const avatar = ui.control('comment__avatar-image')
    boundEvent(page, avatar, 'error')()
    assert.equal(commentNodeText(ui.control('comment__avatar-placeholder')), '同')
    await ui.next()
    await ui.prev()
    assert.deepEqual(f.avatarSigning, [files])
    verifyRows()
    page.onUnload()
  }
  assert.equal(samples[0].profileReads, samples[1].profileReads)
  t.diagnostic(JSON.stringify(samples))
})

test('第353轮 缺成员、空白昵称及旧资料头像均可显示', async t => {
  const f = fixture({ realAvatarCache: true })
  const { page } = f
  const ui = commentControls(t, page)
  f.mock.getCouple = () => ({ id: 'space', memberA: { nickname: '   ', avatarUrl: ' https://fixture.invalid/legacy.png ' } })
  f.seedComment('own', 1)
  Object.assign(f.seedComment('partner', 2), { authorRole: 'B', authorOpenid: 'author-b' })
  Object.assign(f.seedComment('historical-author', 3), { authorOpenid: 'different-account' })
  await page.onLoad({ id: 'first' })
  const row = id => ui.find(node => hasClass(node, 'comment') && node.attr['data-comment-id'] === id)
  const find = (id, name) => renderNodes(row(id)).find(node => hasClass(node, name))
  assert.equal(commentNodeText(find('own', 'comment__who')), '我')
  assert.equal(commentNodeText(find('partner', 'comment__who')), 'TA')
  assert.equal(find('own', 'comment__avatar-image').attr.src, 'https://fixture.invalid/legacy.png')
  assert.equal(commentNodeText(find('partner', 'comment__avatar-placeholder')), 'TA')
  assert.equal(find('historical-author', 'comment__actions').attr.ariaLabel, '评论操作：historical-author')
  const menus = []
  f.mock.showActionSheet = menu => menus.push(menu)
  boundEvent(page, row('historical-author'), 'longpress')()
  assert.deepEqual([...menus[0].itemList], ['复制留言'])
  assert.equal(f.writes(), 0)
  assert.deepEqual(f.avatarSigning, [])
})

test('第353轮 滚动、取消和对方评论零写，缺口后的长按和按钮共用确认', async t => {
  const f = fixture()
  const { page } = f
  const ui = commentControls(t, page)
  for (let i = 0; i < 61; i++) f.seedComment(`c${i}`, i + 1)
  Object.assign(f.seedComment('partner', 62), { authorRole: 'B', authorOpenid: 'author-b' })
  const menus = []
  const confirmations = []
  f.mock.showActionSheet = menu => menus.push(menu)
  f.mock.showModal = modal => confirmations.push(modal)
  const deletes = () => f.calls.filter(call => call.action === 'deleteComment').map(call => call.payload.commentId)
  await page.onLoad({ id: 'first' })
  await boundEvent(page, ui.find(node => node.attr?.['data-latest'] === true), 'tap')()
  ui.input('未发草稿')()
  const row = id => ui.find(node => hasClass(node, 'comment') && node.attr['data-comment-id'] === id)
  const button = id => renderNodes(row(id)).find(node => hasClass(node, 'comment__actions'))
  assert.ok(button('partner'))
  assert.equal(row('partner').attr.bindlongpress, 'onCommentActions')
  page.onPageScroll()
  assert.equal(menus.length, 0)
  boundEvent(page, row('partner'), 'longpress')()
  const partnerMenu = menus.pop()
  assert.deepEqual([...partnerMenu.itemList], ['复制留言', '回应这条留言'])
  partnerMenu.fail({ errMsg: 'showActionSheet:fail cancel' })
  assert.equal(confirmations.length, 0)
  assert.deepEqual(deletes(), [])

  const longPress = boundEvent(page, row('c60'), 'longpress')
  longPress()
  ui.remove('c60')
  assert.equal(menus.length, 1)
  assert.deepEqual([...menus[0].itemList], ['删除留言', '复制留言'])
  menus[0].fail({ errMsg: 'showActionSheet:fail cancel' })
  menus[0].complete({ errMsg: 'showActionSheet:fail cancel' })
  assert.equal(confirmations.length, 0)
  assert.deepEqual(deletes(), [])
  assert.deepEqual(f.toasts, [])

  assert.equal(button('c0').attr.ariaLabel, '评论操作：c0')
  assert.equal(button('c60').attr.ariaLabel, '评论操作：c60')
  ui.remove('c0')
  menus[1].success({ tapIndex: 0 })
  await confirmations[0].success(modalCancelled)
  assert.deepEqual(deletes(), [])
  longPress()
  menus[2].success({ tapIndex: 0 })
  menus[0].success({ tapIndex: 0 })
  assert.equal(confirmations.length, 2)
  await confirmations[1].success(modalConfirmed)
  assert.deepEqual(deletes(), ['c60'])
  assert.equal(row('c60'), undefined)
  assert.ok(row('c0'))
  assert.ok(row('partner'))
  assert.equal(ui.control('comment-compose__input').attr.value, '未发草稿')
  t.diagnostic(JSON.stringify({ menus: menus.length, confirmations: confirmations.length, cancelledAndScrollWrites: 0,
    deletes: deletes(), draftRetained: true }))
})

test('第363轮 从编译后的评论操作复制双方原文，保留草稿且零云调用', async t => {
  const f = fixture()
  const { page } = f
  const ui = commentControls(t, page)
  const menus = []
  const clipboard = []
  const modals = []
  f.mock.showActionSheet = menu => menus.push(menu)
  f.mock.setClipboardData = options => clipboard.push(options)
  f.mock.showModal = modal => modals.push(modal)
  const own = '自己的第一行\n\n 第二行  '
  const partner = '对方的第一行\n 对方的第二行'
  Object.assign(f.seedComment('own', 1), { content: own })
  for (let i = 2; i <= 61; i++) f.seedComment(`c${i}`, i)
  Object.assign(f.seedComment('partner', 62), { authorRole: 'B', authorOpenid: 'author-b', content: partner })
  await page.onLoad({ id: 'first' })
  await boundEvent(page, ui.find(node => node.attr?.['data-latest'] === true), 'tap')()
  assert.ok(page.data.commentsAfterGap.some(comment => comment.id === 'partner'))
  ui.input('未发草稿\n第二行')()
  const before = f.calls.length
  const signingBefore = f.avatarSigning.length
  for (const [id, content, options] of [
    ['own', own, ['删除留言', '复制留言']],
    ['partner', partner, ['复制留言', '回应这条留言']],
  ]) {
    const row = ui.find(node => hasClass(node, 'comment') && node.attr['data-comment-id'] === id)
    const body = renderNodes(row).find(node => hasClass(node, 'comment__text'))
    const button = renderNodes(row).find(node => hasClass(node, 'comment__actions'))
    assert.equal(commentNodeText(body), content)
    assert.equal(button?.tag, 'wx-button', id)
    assert.match(button.attr.ariaLabel, /^评论操作：/)
    boundEvent(page, button, 'tap')()
    const menu = menus.at(-1)
    assert.deepEqual([...menu.itemList], options)
    menu.success({ tapIndex: menu.itemList.indexOf('复制留言') })
    menu.complete({ errMsg: 'showActionSheet:ok' })
  }
  assert.deepEqual(clipboard.map(({ data }) => data), [own, partner])
  assert.equal(modals.length, 0)
  assert.equal(f.calls.length - before, 0)
  assert.equal(f.avatarSigning.length - signingBefore, 0)
  assert.equal(ui.control('comment-compose__input').attr.value, '未发草稿\n第二行')
  t.diagnostic(JSON.stringify({ copies: clipboard.length, reads: 0, writes: 0, draftRetained: true }))
})

test('第363轮 剪贴板失败可以重试，离开详情后不显示旧失败', async t => {
  const f = fixture()
  const { page } = f
  const ui = commentControls(t, page)
  f.seedComment('own', 1)
  f.mock.showActionSheet = menu => menu.success({ tapIndex: menu.itemList.indexOf('复制留言') })
  const clipboard = []
  f.mock.setClipboardData = options => {
    clipboard.push(options)
    if (clipboard.length === 2) throw new Error('clipboard unavailable')
  }
  await page.onLoad({ id: 'first' })
  ui.input('继续写的草稿')()
  const before = f.calls.length
  ui.remove('own')
  clipboard[0].fail({ errMsg: 'setClipboardData:fail unavailable' })
  ui.remove('own')
  ui.remove('own')
  assert.deepEqual(clipboard.map(({ data }) => data), ['own', 'own', 'own'])
  assert.deepEqual(f.toasts, ['未能复制留言，请重试', '未能复制留言，请重试'])
  assert.equal(f.calls.length, before)
  assert.equal(ui.control('comment-compose__input').attr.value, '继续写的草稿')
  page.onHide()
  clipboard[2].fail({ errMsg: 'setClipboardData:fail unavailable' })
  assert.equal(f.toasts.length, 2)
})

test('第404轮 评论复制处理仅 complete 失败和双回调，离页后忽略失败', async t => {
  const f = fixture()
  const { page } = f
  const ui = commentControls(t, page)
  const content = '合成评论\n 保留空格  '
  Object.assign(f.seedComment('own', 1), { content })
  const menus = []
  const clipboard = []
  f.mock.showActionSheet = menu => menus.push(menu)
  f.mock.setClipboardData = options => clipboard.push(options)
  const copy = () => {
    ui.remove('own')
    const menu = menus.at(-1)
    menu.success({ tapIndex: menu.itemList.indexOf('复制留言') })
    menu.complete({ errMsg: 'showActionSheet:ok' })
    assert.equal(clipboard.length, menus.length)
    assert.equal(clipboard.at(-1).data, content)
    return clipboard.at(-1)
  }
  const failure = { errMsg: 'setClipboardData:fail unavailable' }
  const failureTitle = '未能复制留言，请重试'
  await page.onLoad({ id: 'first' })
  ui.input('合成草稿')()
  const before = f.calls.length
  const signingBefore = f.avatarSigning.length

  const completeOnly = copy()
  completeOnly.complete?.(failure)
  assert.deepEqual(f.toasts, [failureTitle], '仅收到失败 complete 时应提示一次')

  const failFirst = copy()
  failFirst.fail(failure)
  failFirst.complete(failure)
  assert.deepEqual(f.toasts, [failureTitle, failureTitle])

  const completeFirst = copy()
  completeFirst.complete(failure)
  completeFirst.fail(failure)
  assert.deepEqual(f.toasts, [failureTitle, failureTitle, failureTitle])

  copy().complete({ errMsg: 'setClipboardData:ok' })
  assert.equal(f.toasts.length, 3)
  assert.equal(ui.control('comment-compose__input').attr.value, '合成草稿')

  const late = copy()
  page.onHide()
  late.complete(failure)
  late.fail(failure)
  assert.equal(f.toasts.length, 3)
  assert.equal(f.calls.length - before, 0)
  assert.equal(f.avatarSigning.length - signingBefore, 0)
  t.diagnostic(JSON.stringify({ copies: clipboard.length, toasts: f.toasts.length, cloudCalls: 0, avatarSigning: 0 }))
})

for (const change of ['评论已移除', '同条评论的可见正文变更', '空间已切换但页面尚未刷新']) {
  test(`第363轮 ${change}后拒绝旧菜单的复制回调`, async t => {
    const f = fixture()
    const { page } = f
    const ui = commentControls(t, page)
    const menus = []
    const clipboard = []
    f.mock.showActionSheet = menu => menus.push(menu)
    f.mock.setClipboardData = options => clipboard.push(options)
    f.seedComment('own', 1)
    await page.onLoad({ id: 'first' })
    ui.remove('own')
    if (change === '评论已移除') page.setData({ comments: [] })
    else if (change === '同条评论的可见正文变更') {
      page.setData({ comments: [{ ...page.data.comments[0], content: '更新后的可见正文' }] })
    } else f.setScope('author-a', 'other')
    const before = f.calls.length
    const menu = menus[0]
    menu.success({ tapIndex: menu.itemList.indexOf('复制留言') })
    menu.complete({ errMsg: 'showActionSheet:ok' })
    assert.deepEqual(clipboard, [])
    assert.deepEqual(f.toasts, [])
    assert.equal(f.calls.length, before)
  })
}

for (const transition of ['翻条', '翻条再返回', '切空间']) {
  test(`第353轮与第363轮 ${transition}后旧菜单忽略迟到回调并保留当前菜单`, async t => {
    const f = fixture()
    const { page } = f
    const ui = commentControls(t, page)
    const menus = []
    const confirmations = []
    const clipboard = []
    f.mock.showActionSheet = menu => menus.push(menu)
    f.mock.showModal = modal => confirmations.push(modal)
    f.mock.setClipboardData = options => clipboard.push(options.data)
    f.seedComment('old', 1)
    f.seedComment('neighbor', 1, 'second')
    f.seedComment('current-space', 1, 'outside', 'other')
    await page.onLoad({ id: 'first' })
    const oldRow = ui.find(node => node.attr?.['data-comment-id'] === 'old')
    const oldPress = boundEvent(page, oldRow, 'longpress')
    oldPress()
    if (transition === '切空间') {
      page.onHide()
      f.setScope('author-a', 'other')
      await page.onShow()
      await page.onLoad({ id: 'outside' })
    } else {
      await ui.next()
      if (transition === '翻条再返回') await ui.prev()
    }
    const id = { 翻条: 'neighbor', 翻条再返回: 'old', 切空间: 'current-space' }[transition]
    ui.input('当前草稿')()
    oldPress()
    ui.remove(id)
    assert.equal(menus.length, 2)
    menus[0].success({ tapIndex: menus[0].itemList.indexOf('复制留言') })
    menus[0].success({ tapIndex: 0 })
    menus[0].fail({ errMsg: 'showActionSheet:fail unavailable' })
    menus[0].complete({ errMsg: 'showActionSheet:ok' })
    ui.remove(id)
    assert.equal(menus.length, 2)
    assert.equal(confirmations.length, 0)
    assert.deepEqual(clipboard, [])
    assert.deepEqual(f.toasts, [])
    menus[1].success({ tapIndex: 0 })
    assert.equal(confirmations.length, 1)
    await confirmations[0].success(modalConfirmed)
    assert.deepEqual(f.calls.filter(call => call.action === 'deleteComment').map(call => call.payload.commentId), [id])
    assert.equal(f.comments().some(comment => comment._id === 'old'), id !== 'old')
    assert.equal(ui.control('comment-compose__input').attr.value, '当前草稿')
  })
}
