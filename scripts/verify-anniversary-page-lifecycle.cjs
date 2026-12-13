const assert = require('node:assert/strict')
const { execFileSync } = require('node:child_process')
const fs = require('node:fs')
const path = require('node:path')
const test = require('node:test')
const vm = require('node:vm')
const { loadCuratedSheet } = require('./curated-sheet-fixture.cjs')
const ts = require('typescript')

const pagePath = path.join(__dirname, '../miniprogram/subpages/anniversaries/anniversaries')
const source = ts.transpileModule(fs.readFileSync(`${pagePath}.ts`, 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText
const serviceSource = name => ts.transpileModule(fs.readFileSync(path.join(__dirname, `../miniprogram/services/${name}.ts`), 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText
const sessionSource = serviceSource('session')
const cloudSource = serviceSource('cloud-api')
const storeSource = serviceSource('store')
const anniversaryStoreSource = serviceSource('../subpages/anniversaries/anniversary-store')
const rows = [
  { id: 'first', title: '相遇', date: '2026-11-20', daysLeft: 0 },
  { id: 'second', title: '纪念日', date: '2026-11-21', daysLeft: 1 },
]
const event = id => ({ currentTarget: { dataset: { id } } })
const input = (page, title) => page.onTitleInput({ detail: { value: title } })
const tick = () => new Promise(resolve => setImmediate(resolve))

function compilePage() {
  const devTools = '/Applications/wechatwebdevtools.app/Contents/Resources/app.asar.unpacked/node_modules/wcc-exec/wcc'
  const bundled = { darwin: 'mac/wcc', linux: 'linux/wcc', win32: 'windows/wcc.exe' }[process.platform]
  const compiler = process.env.WXML_COMPILER ||
    (process.platform === 'darwin' && fs.existsSync(devTools) ? devTools :
      require.resolve(`miniprogram-compiler/bin/${bundled}`))
  if (process.platform !== 'win32' && !(fs.statSync(compiler).mode & 0o100)) {
    fs.chmodSync(compiler, (fs.statSync(compiler).mode & 0o777) | 0o100)
  }
  const template = `./${path.basename(pagePath)}.wxml`
  const view = vm.createContext({ window: {}, console })
  vm.runInContext(execFileSync(compiler, [template], { cwd: path.dirname(pagePath), encoding: 'utf8' }), view)
  return view.$gwx(template)
}

const nodes = node => node && typeof node === 'object' ? [node, ...(node.children ?? []).flatMap(nodes)] : []

function compiledButtons(render, page, handler, id) {
  return nodes(render(page.data)).filter(({ tag, attr }) =>
    tag === 'wx-button' && attr.bindtap === handler && attr['data-id'] === id)
}

function tapButton(render, page, handler, id) {
  let buttons = compiledButtons(render, page, handler, id)
  const menuAction = { onShowHistoricalMemories: 'history', onEdit: 'edit', onDelete: 'delete' }[handler]
  if (!buttons.length && menuAction) {
    tapButton(render, page, 'onOpenCardMenu', id)
    buttons = compiledButtons(render, page, 'onCardMenuAction', id).filter(node => node.attr['data-action'] === menuAction)
  }
  assert.equal(buttons.length, 1, `${handler}(${id ?? ''}) has one compiled button`)
  const [{ attr }] = buttons
  assert.ok(!attr.disabled, `${handler}(${id ?? ''}) is enabled`)
  return dispatch(page, buttons[0])
}

function dispatch(page, { attr }) {
  return page[attr.bindtap]({ currentTarget: { dataset: {
    id: attr['data-id'], date: attr['data-date'], today: attr['data-today'], revision: attr['data-revision'],
    refreshRevision: attr['data-refresh-revision'], editId: attr['data-edit-id'], action: attr['data-action'],
  } } })
}

function fixture({ initialRows = rows, cachedRows = null, start = '2026-11-20T15:59:58Z', showModal, readDayMemories, readHistory, readList, updateEdit, createAnniversary, pageScrollTo } = {}) {
  let definition, currentPage
  const session = {}, cloud = {}, memoryStore = {}
  const useCloud = readDayMemories || readHistory || readList || createAnniversary
  const storage = new Map()
  let failStorageRemove = false
  const identity = (openid, space) => ({ status: 'ready', openid, role: openid === 'account-a' ? 'A' : 'B', couple: { id: space } })
  let current = identity('account-a', 'space-a')
  const switchSession = (openid, space) => {
    current = identity(openid, space)
    return session.bootstrapSession()
  }
  const getScope = () => {
    const { openid, coupleId } = session.getSession()
    return JSON.stringify([openid, coupleId])
  }
  const saved = new Map([['space-a', [...initialRows]], ['space-b', [
    { ...rows[0], id: 'other', title: '另一空间的纪念日' },
  ]]])
  let now = Date.parse(start)
  let nextTimer = 0
  const timers = new Map()
  const todayKey = (date = new Date(now)) => new Date(date.getTime() + 8 * 3600000).toISOString().slice(0, 10)
  const clock = {
    timers,
    advance(ms) {
      now += ms
      for (const [id, timer] of timers) {
        if (timer.at > now) continue
        timers.delete(id)
        timer.run()
      }
    },
  }
  const deleted = [], modals = [], toasts = [], submissions = []
  const timersAPI = {
    setTimeout(run, delay) {
      const id = ++nextTimer
      timers.set(id, { at: now + delay, run })
      return id
    },
    clearTimeout: id => timers.delete(id),
  }
  if (useCloud) {
    vm.runInNewContext(cloudSource, {
      Error, exports: cloud, ...timersAPI,
      getCurrentPages: () => currentPage ? [currentPage] : [],
      wx: {
        showToast: ({ title }) => toasts.push(title),
        cloud: { async callFunction({ data: { action, payload } }) {
          if (action === 'bootstrap') return { result: { ok: true, data: current } }
          if (action === 'listAnniversaries' && readList) return { result: await readList(payload, current.openid) }
          if ((action === 'updateAnniversaryOnce' || action === 'updateAnniversary') && updateEdit) {
            return { result: await updateEdit(payload, action) }
          }
          if (action === 'addAnniversaryOnce' && createAnniversary) {
            return { result: await createAnniversary(payload, current.openid) }
          }
          if (action === 'getOnThisDay' && readHistory) return { result: await readHistory(payload, current.openid) }
          assert.equal(action, 'listMoments')
          return { result: await readDayMemories(payload, current.openid) }
        } },
      },
    })
  }
  vm.runInNewContext(sessionSource, {
    exports: session,
    require: id => {
      assert.equal(id, './cloud-api')
      return useCloud ? cloud : { callOurs: async action => { assert.equal(action, 'bootstrap'); return current } }
    },
    wx: {
      getStorageSync: () => ({ ...current, coupleId: current.couple.id }),
      setStorageSync() {},
    },
  })
  if (useCloud) {
    const globals = {
      Error,
      require: id => ({
        './cloud-api': cloud, './session': session, './date': { todayKey },
        '../../services/cloud-api': cloud, '../../services/session': session,
      })[id] ?? {},
      wx: {
        getStorageSync: key => storage.get(key),
        setStorageSync: (key, value) => storage.set(key, structuredClone(value)),
        removeStorageSync(key) {
          if (failStorageRemove) throw new Error('模拟本机删除失败')
          storage.delete(key)
        },
      },
    }
    vm.runInNewContext(storeSource, { ...globals, exports: memoryStore })
    vm.runInNewContext(anniversaryStoreSource, { ...globals, exports: memoryStore })
  }
  let reads = 0
  const store = {
    async listAnniversaries() { reads++; return saved.get(session.coupleId()) },
    async deleteAnniversary(id) {
      const space = session.coupleId()
      deleted.push(id)
      saved.set(space, saved.get(space).filter(row => row.id !== id))
    },
    async addAnniversary(input) {
      const space = session.coupleId()
      submissions.push(input)
      const record = { ...input, id: `new-${submissions.length}`, daysLeft: 0 }
      saved.set(space, [...saved.get(space), record])
      return record
    },
  }
  const modules = {
    '../../services/store': {
      getAnniversaryScope: memoryStore.getAnniversaryScope ?? getScope,
      listMomentsPage: memoryStore.listMomentsPage,
      isAnniversaryDate: date => /^\d{4}-\d{2}-\d{2}$/.test(date),
    },
    './anniversary-store': {
      readAnniversaryListCache: readList ? memoryStore.readAnniversaryListCache : () => {
        const space = session.coupleId()
        const list = space === 'space-a' ? cachedRows : saved.get(space)
        return list ? { list, updatedAt: Date.parse(start) } : null
      },
      cacheAnniversaryList: readList
        ? (scope, list, updatedAt = now) => memoryStore.cacheAnniversaryList(scope, list, updatedAt)
        : () => now,
      readPendingAnniversaryAdd: memoryStore.readPendingAnniversaryAdd ?? (() => null),
      persistPendingAnniversaryAdd: memoryStore.persistPendingAnniversaryAdd ?? (() => true),
      clearPendingAnniversaryAdd: memoryStore.clearPendingAnniversaryAdd ?? (() => true),
      isAnniversaryDraftMissing: memoryStore.isAnniversaryDraftMissing ?? (() => true),
      readPendingAnniversaryEdit: updateEdit ? memoryStore.readPendingAnniversaryEdit : () => null,
      readDeletedAnniversaryEdit: updateEdit ? memoryStore.readDeletedAnniversaryEdit : () => undefined,
      replacePendingAnniversaryEdit: updateEdit ? memoryStore.replacePendingAnniversaryEdit : () => true,
      listAnniversaries: readList ? memoryStore.listAnniversaries : (...args) => store.listAnniversaries(...args),
      deleteAnniversary: (...args) => store.deleteAnniversary(...args),
      addAnniversary: createAnniversary ? memoryStore.addAnniversary : (...args) => store.addAnniversary(...args),
      updateAnniversaryOnce: updateEdit ? memoryStore.updateAnniversaryOnce : (...args) => store.updateAnniversaryOnce(...args),
      updateAnniversary: memoryStore.updateAnniversary,
    },
    '../../services/session': session,
    '../../services/cloud-api': cloud,
    '../../services/page-boot': { ensureCloudReady: async () => true },
    '../../app': { getAppInstance: () => ({ waitBoot: async () => {} }) },
    '../../services/date': { todayKey },
    '../../services/types': {},
    '../../utils/haptics': { lightHaptic() {} }, '../../utils/curated-sheet': loadCuratedSheet({}),
    '../../utils/partner-note-hints': { readPartnerNoteHints: async () => [] },
    '../../services/theme': { getThemeStyle: () => '', syncTheme() {} },
    '../../services/moments-list-state': {},
  }
  vm.runInNewContext(source, {
    Error, exports: {}, require: id => { assert.ok(modules[id], id); return modules[id] },
    Date: class extends Date {
      constructor(...args) { super(...(args.length ? args : [now])) }
      static now() { return now }
    },
    ...timersAPI,
    Page: value => { definition = value },
    wx: {
      showModal: options => { modals.push(options); showModal?.(options) },
      showToast: ({ title }) => toasts.push(title),
      stopPullDownRefresh() {},
      pageScrollTo,
    },
  })
  const createPage = () => {
    const page = { ...definition, data: structuredClone(definition.data) }
    page.setData = patch => Object.assign(page.data, patch)
    currentPage = page
    return page
  }
  return {
    createPage, deleted, modals, toasts, submissions, store, clock, switchSession, reads: () => reads,
    readListCache: () => memoryStore.readAnniversaryListCache(memoryStore.getAnniversaryScope()),
    readStoredAdd: (scope = memoryStore.getAnniversaryScope()) => structuredClone(memoryStore.readPendingAnniversaryAdd(scope)),
    readStoredEdit: () => structuredClone(memoryStore.readPendingAnniversaryEdit(memoryStore.getAnniversaryScope())),
    setStorageRemoveFailure: fail => { failStorageRemove = fail },
  }
}

async function anniversaryListFixture({ verifySession = true, updateEdit, createAnniversary } = {}) {
  const render = compilePage()
  const replies = [], requests = []
  const initial = { ok: true, data: rows }
  const f = fixture({ updateEdit, createAnniversary, readList(payload, account) {
    requests.push({ account, coupleId: payload.coupleId })
    const reply = replies.shift()
    return reply ? reply() : initial
  } })
  const page = f.createPage()
  if (verifySession) await f.switchSession('account-a', 'space-a')
  await page.onShow()
  const tap = (handler, id) => tapButton(render, page, handler, id)
  const retry = () => tap('onRetryRefresh')
  const retryButton = () => compiledButtons(render, page, 'onRetryRefresh')[0]
  const failNext = message => replies.push(() => ({ ok: false, error: message }))
  const hold = () => {
    let release
    replies.push(() => new Promise(resolve => { release = resolve }))
    return reply => release(reply)
  }
  const listIds = () => Array.from(page.data.list, row => row.id)
  const switchBack = async () => {
    await f.switchSession('account-b', 'space-a')
    await f.switchSession('account-a', 'space-a')
  }
  return { ...f, page, requests, tap, retry, retryButton, failNext, hold, listIds, switchBack, render }
}

const staleList = { ok: true, data: [{ ...rows[0], id: 'stale', title: '旧请求结果' }] }
const freshList = { ok: true, data: [{ ...rows[0], id: 'fresh', title: '当前请求结果' }] }
const listFailure = { ok: false, error: '旧请求失败' }

for (const [entry, verifySession] of [['重试刷新', true], ['重试刷新', false], ['onShow', true]]) {
  for (const [outcome, reply] of [['成功', staleList], ['失败', listFailure]]) {
    test(`纪念日列表：${entry}同空间 A→B→A 迟到${outcome}（${verifySession ? '已核实' : '起始未核实'}）`, async () => {
      const f = await anniversaryListFixture({ verifySession })
      try {
        const priorError = entry === '重试刷新' ? '首次刷新失败' : ''
        if (priorError) {
          f.failNext(priorError)
          await f.page.onShow()
          assert.equal(f.page.data.loadError, priorError)
        }
        const originalCache = f.readListCache()
        f.clock.advance(120000)
        const release = f.hold()
        const pending = priorError ? f.retry() : f.page.onShow()
        await tick()
        const originalIds = f.listIds()
        const count = priorError ? 3 : 2
        assert.deepEqual(f.requests, Array.from({ length: count }, () => ({ account: 'account-a', coupleId: 'space-a' })))
        if (priorError) assert.equal(f.retryButton().attr.disabled, true)
        await f.switchBack()
        release(reply)
        await pending
        assert.deepEqual({ ids: f.listIds(), error: f.page.data.loadError, loading: f.page.data.loading, cache: f.readListCache() }, {
          ids: originalIds, error: priorError, loading: false, cache: originalCache,
        })
        if (priorError) assert.ok(!f.retryButton().attr.disabled, '旧请求结束后仍可点击重试')
        const finish = f.hold()
        const next = priorError ? f.retry() : f.page.onShow()
        await tick()
        assert.equal(f.requests.length, count + 1)
        finish(freshList)
        await next
        assert.deepEqual(f.listIds(), ['fresh'])
        assert.deepEqual(f.readListCache().list, freshList.data)
        assert.equal(f.page.data.loadError, '')
        assert.equal(f.retryButton(), undefined)
      } finally {
        f.page.onUnload()
      }
    })
  }
}

test('纪念日列表：同一会话点击重试，失败保留缓存，成功后更新缓存并收起提示', async () => {
  const f = await anniversaryListFixture()
  try {
    const originalCache = f.readListCache()
    f.failNext('首次刷新失败')
    await f.page.onShow()
    f.failNext('当前会话重试失败')
    await f.retry()
    assert.equal(f.page.data.loadError, '当前会话重试失败')
    assert.deepEqual(f.listIds(), ['first', 'second'])
    assert.deepEqual(f.readListCache(), originalCache)
    assert.ok(!f.retryButton().attr.disabled)
    const finish = f.hold()
    const pending = f.retry()
    await tick()
    finish(freshList)
    await pending
    assert.deepEqual(f.listIds(), ['fresh'])
    assert.deepEqual(f.readListCache().list, freshList.data)
    assert.equal(f.page.data.loadError, '')
    assert.equal(f.retryButton(), undefined)
  } finally {
    f.page.onUnload()
  }
})

test('纪念日列表：A→B→A 后 onShow 覆盖旧重试，旧回执期间保持新请求加载状态', async () => {
  const f = await anniversaryListFixture()
  try {
    f.failNext('首次刷新失败')
    await f.page.onShow()
    const originalCache = f.readListCache()
    const finishOld = f.hold()
    const old = f.retry()
    await tick()
    await f.switchBack()
    const finishNew = f.hold()
    const next = f.page.onShow()
    await tick()
    assert.equal(f.requests.length, 4, '切回后的请求独立发出')
    finishOld(staleList)
    await old
    assert.equal(f.page.data.loading, true)
    assert.equal(f.page.data.loadError, '首次刷新失败')
    assert.equal(f.retryButton().attr.disabled, true)
    assert.deepEqual(f.listIds(), ['first', 'second'])
    assert.deepEqual(f.readListCache(), originalCache)
    finishNew(freshList)
    await next
    assert.equal(f.page.data.loading, false)
    assert.equal(f.page.data.loadError, '')
    assert.deepEqual(f.listIds(), ['fresh'])
    assert.deepEqual(f.readListCache().list, freshList.data)
    assert.equal(f.retryButton(), undefined)
  } finally {
    f.page.onUnload()
  }
})

test('纪念日列表：刷新后重新编辑只接受本次刷新结果', async () => {
  const f = await anniversaryListFixture()
  try {
    await f.tap('onEdit', 'first')
    const edit = {
      anniversaryId: 'first', requestId: 'synthetic-edit', mode: 'draft', restart: true,
      baseline: f.page.editBaseline, draft: { ...f.page.editBaseline, title: '我的草稿' },
    }
    assert.equal(f.page.writeEditRecord(f.page.scope, edit), true)
    f.page.setData({ ...f.page.editDraftStatus(edit), titleDraft: edit.draft.title })
    const finishOld = f.hold()
    const pending = f.tap('onRestartEdit')
    await tick()
    await f.switchBack()
    finishOld(listFailure)
    await pending
    assert.equal(f.page.data.submitting, false)
    assert.equal(f.page.editRecord, edit, '已丢弃的刷新不能用缓存重新编辑')
    assert.equal(f.page.data.editRestart, true)
    const finishNew = f.hold()
    const next = f.tap('onRestartEdit')
    await tick()
    finishNew({ ok: true, data: [{ ...rows[0], date: rows[1].date }] })
    await next
    assert.equal(f.page.data.editRestart, false)
    assert.equal(f.page.data.titleDraft, '我的草稿')
    assert.equal(f.page.data.dateDraft, rows[1].date)
    assert.equal(f.page.data.yearlyDraft, true, '旧记录缺少重复标记时沿用每年重复')
  } finally {
    f.page.onUnload()
  }
})

const priorConflictValue = { ...rows[0], title: '对方第一次修改', date: '2026-11-22', yearly: false }
const currentConflictValue = { ...rows[0], title: '对方第二次修改', date: '2026-11-24', yearly: true }

async function anniversaryConflictFixture({ verifySession } = {}) {
  const updates = []
  const f = await anniversaryListFixture({ verifySession, updateEdit(payload) {
    updates.push(structuredClone(payload))
    if (updates.length === 1) return { ok: false, error: '纪念日的名称已被修改，请刷新列表后重新编辑' }
    return { ok: true, data: { requestId: payload.requestId } }
  } })
  await f.tap('onEdit', 'first')
  input(f.page, '我的冲突草稿')
  const finishConflict = f.hold()
  const saving = f.tap('onSubmitEdit')
  await tick()
  finishConflict({ ok: true, data: [priorConflictValue, rows[1]] })
  await saving
  const stored = f.readStoredEdit()
  assert.equal(stored.mode, 'draft')
  assert.equal(stored.conflict, '纪念日的名称已被修改。')
  assert.deepEqual(stored.draft, { title: '我的冲突草稿', date: rows[0].date, yearly: true })
  assert.equal(f.page.data.editCurrent.title, priorConflictValue.title)
  return { ...f, updates, stored }
}

for (const verifySession of [true, false]) {
  test(`纪念日冲突继续编辑：A→B→A 后拒绝旧值并保留草稿（${verifySession ? '已核实' : '起始未核实'}）`, async () => {
    const f = await anniversaryConflictFixture({ verifySession })
    try {
      const reads = f.requests.length
      await f.switchBack()
      await f.tap('onContinueEdit')
      const render = compilePage()
      const fields = () => ({ title: f.page.data.titleDraft, date: f.page.data.dateDraft, yearly: f.page.data.yearlyDraft })
      assert.deepEqual({
        stored: f.readStoredEdit(), fields: fields(), conflict: f.page.data.editConflict,
        current: f.page.data.editCurrent, retry: compiledButtons(render, f.page, 'onRetryRefresh').length,
        canContinue: compiledButtons(render, f.page, 'onContinueEdit').length,
        saveDisabled: compiledButtons(render, f.page, 'onSubmitEdit')[0].attr.disabled,
        reads: f.requests.length, updates: f.updates.length,
      }, {
        stored: f.stored, fields: f.stored.draft, conflict: f.stored.conflict,
        current: null, retry: 1, canContinue: 0, saveDisabled: true, reads, updates: 1,
      })

      f.failNext('当前值刷新失败')
      await f.tap('onRetryRefresh')
      assert.equal(f.page.data.loadError, '当前值刷新失败')
      assert.deepEqual(f.readStoredEdit(), f.stored)
      assert.deepEqual(fields(), f.stored.draft)
      const finishCurrent = f.hold()
      const refreshing = f.tap('onRetryRefresh')
      await tick()
      finishCurrent({ ok: true, data: [currentConflictValue, rows[1]] })
      await refreshing
      assert.equal(f.page.data.editCurrent.title, currentConflictValue.title)
      await f.tap('onContinueEdit')
      const rebased = f.readStoredEdit()
      assert.deepEqual(rebased.baseline, { title: currentConflictValue.title, date: currentConflictValue.date, yearly: true })
      assert.deepEqual(rebased.draft, { title: '我的冲突草稿', date: currentConflictValue.date, yearly: true })
      assert.equal(f.page.data.editConflict, '')
      assert.equal(f.updates.length, 1, '继续编辑只更新本机草稿')
      await f.tap('onSubmitEdit')
      assert.deepEqual(f.updates[1].baseline, rebased.baseline)
      assert.deepEqual(f.updates[1].changes, { title: '我的冲突草稿' })
      assert.equal(f.readStoredEdit(), null)
    } finally {
      f.page.onUnload()
    }
  })
}

test('纪念日冲突继续编辑：同一账号重新核实后仍可采用该会话的当前值', async () => {
  const f = await anniversaryConflictFixture()
  try {
    await f.switchSession('account-a', 'space-a')
    await f.tap('onContinueEdit')
    const rebased = f.readStoredEdit()
    assert.deepEqual(rebased.baseline, { title: priorConflictValue.title, date: priorConflictValue.date, yearly: false })
    assert.deepEqual(rebased.draft, { title: '我的冲突草稿', date: priorConflictValue.date, yearly: false })
    assert.equal(f.page.data.editConflict, '')
    assert.equal(f.updates.length, 1)
  } finally {
    f.page.onUnload()
  }
})

async function anniversaryAddFixture({ updateEdit } = {}) {
  const sends = [], replies = []
  const saved = { ...rows[0], id: 'added', title: '待确认的纪念日', date: '2026-11-19', yearly: false }
  const f = await anniversaryListFixture({ updateEdit, createAnniversary(payload, account) {
    sends.push({ payload: structuredClone(payload), account })
    const reply = replies.shift()
    return reply ? reply() : { ok: true, data: saved }
  } })
  const holdSave = () => {
    let resolve, reject
    replies.push(() => new Promise((success, failure) => { resolve = success; reject = failure }))
    return {
      success: (record = saved) => resolve({ ok: true, data: record }),
      rejected: () => resolve({ ok: false, error: '名称未通过检查', anniversaryRejected: true }),
      deleted: () => resolve({ ok: false, error: '这个纪念日已添加，后来被删除', creationDeleted: true }),
      transport: () => reject(new Error('模拟新增回执丢失')),
    }
  }
  const save = (page = f.page) => tapButton(f.render, page, 'onSubmitAdd')
  const start = () => {
    f.tap('onToggleAdd')
    input(f.page, ` ${saved.title} `)
    f.page.onPickDate({ detail: { value: saved.date } })
    f.page.onPickRepeat({ detail: { value: '1' } })
    return save()
  }
  const snapshot = (page = f.page) => {
    const [button] = compiledButtons(f.render, page, 'onSubmitAdd')
    const { submitting, showAdd, editingId, titleDraft, dateDraft, yearlyDraft, addDateFixed, saveUnconfirmed, saveError } = page.data
    return {
      submitting, showAdd, editingId, titleDraft, dateDraft, yearlyDraft, addDateFixed, saveUnconfirmed, saveError,
      save: button ? (button.attr.disabled ? 'disabled' : 'enabled') : 'absent',
      stored: f.readStoredAdd(), cache: f.readListCache(), list: structuredClone(page.data.list),
      toasts: [...f.toasts], reads: f.requests.length,
    }
  }
  return { ...f, sends, holdSave, save, start, snapshot }
}

for (const outcome of ['success', 'rejected', 'deleted', 'transport']) {
  test(`纪念日新增保存：A→B→A 未返页时隔离旧 ${outcome}，保留原编号`, async () => {
    const f = await anniversaryAddFixture()
    try {
      const old = f.holdSave()
      const saving = f.start()
      const before = f.snapshot()
      assert.equal(before.save, 'disabled')
      assert.equal(before.stored.requestId, f.sends[0].payload.requestId)
      await f.switchBack()
      old[outcome]()
      await tick()
      f.clock.advance(400)
      await saving
      assert.deepEqual({ state: f.snapshot(), sends: f.sends.length }, {
        state: { ...before, save: 'enabled', submitting: false, saveUnconfirmed: true }, sends: 1,
      })
      await f.save()
      assert.deepEqual(f.sends, [f.sends[0], f.sends[0]])
      assert.equal(f.readStoredAdd(), null)
      assert.equal(f.page.data.showAdd, false)
      assert.deepEqual(f.toasts, ['已添加'])
    } finally {
      f.page.onUnload()
    }
  })
}

for (const via of ['同页返回', '同页下拉刷新', '同页先显示 B 再回到 A', '旧会话卸载后重新打开', '同一会话卸载后重新打开']) {
  test(`纪念日新增保存：${via}接手同编号后，旧成功保留当前锁和草稿`, async () => {
    const f = await anniversaryAddFixture()
    let page = f.page
    try {
      const old = f.holdSave()
      const saving = f.start()
      const stored = f.readStoredAdd()
      if (via === '同页先显示 B 再回到 A') {
        await f.switchSession('account-b', 'space-a')
        await page.onShow()
        assert.equal(f.readStoredAdd(), null)
        assert.equal(f.snapshot().save, 'absent')
        await f.switchSession('account-a', 'space-a')
      } else if (via !== '同一会话卸载后重新打开') await f.switchBack()
      if (via.endsWith('卸载后重新打开')) {
        page.onUnload()
        page = f.createPage()
      }
      if (via === '同页下拉刷新') await page.onPullDownRefresh()
      else await page.onShow()
      assert.deepEqual(f.snapshot(page).stored, stored)
      assert.equal(f.snapshot(page).saveUnconfirmed, true)
      const current = f.holdSave()
      const retrying = f.save(page)
      assert.deepEqual(f.sends, [f.sends[0], f.sends[0]])
      const before = f.snapshot(page)
      old.success()
      await saving
      assert.deepEqual(f.snapshot(page), before)
      assert.equal(before.save, 'disabled')
      current.success()
      await retrying
      assert.equal(f.readStoredAdd(), null)
      assert.equal(page.data.showAdd, false)
      assert.deepEqual(f.toasts, ['已添加'])
    } finally {
      page.onUnload()
    }
  })
}

for (const failBeforeSwitch of [false, true]) {
  test(`纪念日新增保存：传输失败${failBeforeSwitch ? '早于' : '晚于'}切账号，不由 B 自动补发`, async () => {
    const f = await anniversaryAddFixture()
    try {
      const old = f.holdSave()
      const saving = f.start()
      const stored = f.readStoredAdd()
      if (failBeforeSwitch) {
        old.transport()
        await tick()
      }
      await f.switchSession('account-b', 'space-a')
      await f.page.onShow()
      assert.equal(f.readStoredAdd(), null)
      const before = f.snapshot()
      if (!failBeforeSwitch) {
        old.transport()
        await tick()
      }
      f.clock.advance(400)
      await saving
      assert.deepEqual({ state: f.snapshot(), accounts: f.sends.map(({ account }) => account) }, {
        state: before, accounts: ['account-a'],
      })
      await f.switchSession('account-a', 'space-a')
      await f.page.onShow()
      assert.deepEqual(f.readStoredAdd(), stored)
      await f.save()
      assert.deepEqual(f.sends, [f.sends[0], f.sends[0]])
    } finally {
      f.page.onUnload()
    }
  })
}

test('纪念日新增保存：离开作用域后旧成功仍可结算原草稿，当前编辑和删除照常', async () => {
  const f = await anniversaryAddFixture()
  try {
    const old = f.holdSave()
    const saving = f.start()
    await f.switchSession('account-b', 'space-a')
    await f.page.onShow()
    await f.tap('onEdit', 'first')
    input(f.page, 'B 的编辑草稿')
    const before = f.snapshot()
    old.success()
    await saving
    assert.deepEqual(f.snapshot(), before)
    assert.equal(f.readStoredAdd(JSON.stringify(['account-a', 'space-a'])), null)
    await f.tap('onCancelEdit')
    const deleting = f.tap('onDelete', 'first')
    assert.equal(f.modals.length, 1)
    f.modals[0].success({ confirm: false })
    await deleting
    assert.deepEqual(f.deleted, [])
  } finally {
    f.page.onUnload()
  }
})

test('纪念日新增保存：同一身份重新核实仍接收待确认回执', async () => {
  const f = await anniversaryAddFixture()
  try {
    const old = f.holdSave()
    const saving = f.start()
    await f.switchSession('account-a', 'space-a')
    await f.page.onShow()
    assert.equal(f.snapshot().save, 'disabled')
    old.success()
    await saving
    assert.equal(f.readStoredAdd(), null)
    assert.equal(f.page.data.showAdd, false)
    assert.deepEqual(f.toasts, ['已添加'])
  } finally {
    f.page.onUnload()
  }
})

async function anniversaryConfirmationFixture() {
  const render = compilePage()
  const edits = [], actions = [], replies = []
  const saved = { ...rows[0], title: '我的待确认修改' }
  const f = await anniversaryListFixture({ updateEdit(payload, action) {
    edits.push(structuredClone(payload))
    actions.push(action)
    const reply = replies.shift()
    return reply ? reply(payload, action) : { ok: true, data: saved }
  } })
  const holdEdit = () => {
    let release, reject, receipt
    replies.push((payload, action) => new Promise((resolve, fail) => {
      release = resolve
      reject = fail
      receipt = action === 'updateAnniversary' ? saved : { requestId: payload.requestId, saved }
    }))
    return {
      success: () => release({ ok: true, data: receipt }),
      conflict: () => release({ ok: false, error: '纪念日的名称已被修改，请刷新列表后重新编辑' }),
      transport: () => reject(new Error('模拟回执丢失')),
      unsupported: () => release({ ok: false, error: '未知 action: updateAnniversaryOnce' }),
    }
  }
  const submit = async () => {
    await f.tap('onEdit', 'first')
    input(f.page, '我的待确认修改')
    return { sending: f.tap('onSubmitEdit') }
  }
  const snapshot = () => {
    const { submitting, editingId, editPending, editConflict, saveError, titleDraft } = f.page.data
    const [button] = compiledButtons(render, f.page, 'onConfirmEdit')
    return {
      submitting, editingId, editPending, editConflict, saveError, titleDraft,
      confirm: button ? (button.attr.disabled ? 'disabled' : 'enabled') : 'absent',
      stored: f.readStoredEdit(), listCache: f.readListCache(), toasts: [...f.toasts], reads: f.requests.length,
    }
  }
  return { ...f, edits, actions, holdEdit, submit, snapshot, render }
}

const confirmationOutcomes = ['success', 'conflict', 'transport']

for (const outcome of confirmationOutcomes) {
  test(`确认上次修改：A→B→A 同作用域忽略旧 ${outcome} 并释放按钮`, async () => {
    const f = await anniversaryConfirmationFixture()
    try {
      const first = f.holdEdit()
      const { sending } = await f.submit()
      first.transport()
      await sending
      const pending = f.readStoredEdit()
      const old = f.holdEdit()
      const confirming = f.tap('onConfirmEdit')
      const before = f.snapshot()
      await f.switchBack()
      old[outcome]()
      await confirming
      assert.deepEqual(f.snapshot(), { ...before, submitting: false, confirm: 'enabled' })
      assert.deepEqual(f.readStoredEdit(), pending)
      const current = f.holdEdit()
      const retrying = f.tap('onConfirmEdit')
      assert.deepEqual(f.edits, [f.edits[0], f.edits[0], f.edits[0]])
      current.success()
      await retrying
      assert.equal(f.readStoredEdit(), null)
      assert.equal(f.page.data.editingId, '')
      assert.deepEqual(f.toasts, ['已更新'])
    } finally {
      f.page.onUnload()
    }
  })

  test(`确认上次修改：新确认在途时旧 ${outcome} 不消费同编号`, async () => {
    const f = await anniversaryConfirmationFixture()
    try {
      const first = f.holdEdit()
      const { sending } = await f.submit()
      first.transport()
      await sending
      const old = f.holdEdit()
      const confirming = f.tap('onConfirmEdit')
      await f.switchSession('account-b', 'space-a')
      await f.page.onShow()
      assert.equal(f.snapshot().stored, null)
      await f.switchSession('account-a', 'space-a')
      await f.page.onShow()
      const current = f.holdEdit()
      const retrying = f.tap('onConfirmEdit')
      const before = f.snapshot()
      assert.equal(before.confirm, 'disabled')
      assert.deepEqual(f.edits, [f.edits[0], f.edits[0], f.edits[0]])
      old[outcome]()
      await confirming
      assert.deepEqual(f.snapshot(), before)
      current.transport()
      await retrying
      assert.deepEqual(f.snapshot(), { ...before, submitting: false, saveError: '模拟回执丢失', confirm: 'enabled' })
      const replay = f.holdEdit()
      const replaying = f.tap('onConfirmEdit')
      assert.deepEqual(f.edits, Array(4).fill(f.edits[0]))
      replay.success()
      await replaying
      assert.equal(f.readStoredEdit(), null)
      assert.deepEqual(f.toasts, ['已更新'])
    } finally {
      f.page.onUnload()
    }
  })
}

test('确认上次修改：同一账号重新核实仍接收在途回执', async () => {
  const f = await anniversaryConfirmationFixture()
  try {
    const first = f.holdEdit()
    const { sending } = await f.submit()
    first.transport()
    await sending
    const current = f.holdEdit()
    const confirming = f.tap('onConfirmEdit')
    const before = f.snapshot()
    await f.switchSession('account-a', 'space-a')
    assert.deepEqual(f.snapshot(), before)
    current.success()
    await confirming
    assert.deepEqual(f.edits, [f.edits[0], f.edits[0]])
    assert.equal(f.readStoredEdit(), null)
    assert.equal(f.page.data.editingId, '')
    assert.deepEqual(f.toasts, ['已更新'])
  } finally {
    f.page.onUnload()
  }
})

for (const outcome of [...confirmationOutcomes, 'unsupported']) {
  test(`保存修改：未返页的旧代次 ${outcome} 保留待确认编号`, async () => {
    const f = await anniversaryConfirmationFixture()
    try {
      const old = f.holdEdit()
      const { sending } = await f.submit()
      const before = f.snapshot()
      await f.switchBack()
      old[outcome]()
      await sending
      assert.deepEqual(f.snapshot(), { ...before, submitting: false, confirm: 'enabled' })
      assert.equal(f.edits.length, 1)
    } finally {
      f.page.onUnload()
    }
  })
}

test('确认上次修改：返页先释放旧锁，迟到回执保留新确认', async () => {
  const f = await anniversaryConfirmationFixture()
  try {
    const first = f.holdEdit()
    const { sending } = await f.submit()
    first.transport()
    await sending
    const old = f.holdEdit()
    const confirming = f.tap('onConfirmEdit')
    await f.switchBack()
    await f.page.onShow()
    assert.equal(f.snapshot().confirm, 'enabled')
    const current = f.holdEdit()
    const retrying = f.tap('onConfirmEdit')
    const before = f.snapshot()
    old.success()
    await confirming
    assert.deepEqual(f.snapshot(), before)
    assert.deepEqual(f.edits, [f.edits[0], f.edits[0], f.edits[0]])
    current.success()
    await retrying
    assert.equal(f.readStoredEdit(), null)
    assert.deepEqual(f.toasts, ['已更新'])
  } finally {
    f.page.onUnload()
  }
})

test('刷新后重新编辑：同一会话的 onShow 共享列表请求，草稿等待下一次重编', async () => {
  const f = await anniversaryConfirmationFixture()
  try {
    const first = f.holdEdit()
    const { sending } = await f.submit()
    first.transport()
    await sending
    const pending = f.readStoredEdit()
    const finish = f.hold()
    const restarting = f.tap('onRestartEdit')
    await tick()
    const reads = f.requests.length
    const showing = f.page.onShow()
    await tick()
    assert.equal(f.requests.length, reads, '同一会话的页面读取复用在途列表')
    assert.equal(f.snapshot().confirm, 'disabled')
    const current = { ...rows[0], date: '2026-11-24' }
    finish({ ok: true, data: [current] })
    await Promise.all([restarting, showing])
    assert.deepEqual(f.readListCache().list, [current])
    assert.deepEqual(f.readStoredEdit(), pending)
    assert.equal(f.snapshot().confirm, 'enabled')
    const [restartButton] = compiledButtons(f.render, f.page, 'onRestartEdit')
    assert.equal(!!restartButton.attr.disabled, false)

    const finishNext = f.hold()
    const next = f.tap('onRestartEdit')
    await tick()
    assert.equal(f.requests.length, reads + 1)
    const latest = { ...current, date: '2026-11-26' }
    finishNext({ ok: true, data: [latest] })
    await next
    assert.equal(f.readStoredEdit().baseline.date, latest.date)
    assert.equal(f.readStoredEdit().draft.title, pending.draft.title)
  } finally {
    f.page.onUnload()
  }
})

const restartHandoffs = [
  ['A→B→A', 'onRestartEdit'],
  ['A→B→A', 'onConfirmEdit'],
  ['页面切换作用域再切回', 'onConfirmEdit'],
]

for (const [departure, nextAction] of restartHandoffs) {
  test(`刷新后重新编辑：${departure}后新列表先返回，旧回执不影响 ${nextAction}`, async () => {
    const f = await anniversaryConfirmationFixture()
    try {
      const first = f.holdEdit()
      const { sending } = await f.submit()
      first.transport()
      await sending
      const pending = f.readStoredEdit()
      const finishOld = f.hold()
      const restarting = f.tap('onRestartEdit')
      await tick()
      assert.equal(f.snapshot().confirm, 'disabled')
      if (departure === 'A→B→A') await f.switchBack()
      if (departure === '页面切换作用域再切回') {
        await f.switchSession('account-b', 'space-b')
        await f.page.onShow()
        assert.equal(f.page.data.editingId, '')
        assert.equal(f.readStoredEdit(), null)
        await f.switchSession('account-a', 'space-a')
      }

      const finishOnShow = f.hold()
      const showing = f.page.onShow()
      await tick()
      const current = { ...rows[0], title: '对方更新的名称', date: '2026-11-24', yearly: false }
      finishOnShow({ ok: true, data: [current] })
      await showing
      assert.deepEqual(f.readListCache().list, [current])
      assert.deepEqual(f.readStoredEdit(), pending)
      const [restartButton] = compiledButtons(f.render, f.page, 'onRestartEdit')
      assert.deepEqual({ restartDisabled: !!restartButton.attr.disabled, confirm: f.snapshot().confirm },
        { restartDisabled: false, confirm: 'enabled' }, '新列表返回后两个按钮都应可点，旧列表仍在途')

      const finishRestart = nextAction === 'onRestartEdit' ? f.hold() : null
      const confirmation = nextAction === 'onConfirmEdit' ? f.holdEdit() : null
      const next = f.tap(nextAction)
      await tick()
      const before = f.snapshot()
      assert.equal(before.confirm, 'disabled')
      finishOld({ ok: true, data: [{ ...rows[0], title: '旧列表名称', date: '2026-11-25' }] })
      await restarting
      assert.deepEqual(f.snapshot(), before, '旧回执不能解除新操作的锁或修改缓存、草稿')
      const [busyRestart] = compiledButtons(f.render, f.page, 'onRestartEdit')
      assert.equal(busyRestart.attr.disabled, true)

      if (finishRestart) {
        const latest = { ...current, date: '2026-11-26' }
        finishRestart({ ok: true, data: [latest] })
        await next
        const baseline = { title: latest.title, date: latest.date, yearly: latest.yearly }
        const draft = { ...baseline, title: pending.draft.title }
        const rebased = f.readStoredEdit()
        assert.equal(rebased.mode, 'draft')
        assert.notEqual(rebased.requestId, pending.requestId)
        assert.deepEqual(rebased.baseline, baseline)
        assert.deepEqual(rebased.draft, draft)
        assert.equal(f.edits.length, 1, '重编只更新本机草稿')
        await f.tap('onSubmitEdit')
        assert.deepEqual(f.edits[1].baseline, baseline)
        assert.deepEqual(f.edits[1].changes, { title: draft.title })
      } else {
        assert.deepEqual(f.edits, [f.edits[0], f.edits[0]])
        confirmation.success()
        await next
        assert.equal(f.readStoredEdit(), null)
        assert.deepEqual(f.toasts, ['已更新'])
      }
    } finally {
      f.page.onUnload()
    }
  })
}

for (const [departure, outcome] of [['卸载', 'success'], ['换账号', 'conflict']]) {
  test(`保存修改：${departure}后旧 ${outcome} 仍结算原账号记录`, async () => {
    const f = await anniversaryConfirmationFixture()
    try {
      const old = f.holdEdit()
      const { sending } = await f.submit()
      const pending = f.readStoredEdit()
      if (departure === '卸载') f.page.onUnload()
      else {
        await f.switchSession('account-b', 'space-a')
        await f.page.onShow()
      }
      const before = f.snapshot()
      old[outcome]()
      await sending
      assert.deepEqual(f.snapshot(), { ...before, stored: null })
      if (departure === '换账号') {
        await f.switchSession('account-a', 'space-a')
        const draft = f.readStoredEdit()
        assert.deepEqual(draft.draft, pending.draft)
        assert.deepEqual(draft.baseline, pending.baseline)
        assert.equal(draft.mode, 'draft')
        assert.notEqual(draft.requestId, pending.requestId)
      }
    } finally {
      f.page.onUnload()
    }
  })
}

test('确认上次修改：新页接手同编号后换账号，旧回执仍不能消费', async () => {
  const f = await anniversaryConfirmationFixture()
  const old = f.holdEdit()
  const { sending } = await f.submit()
  const pending = f.readStoredEdit()
  f.page.onUnload()
  await f.switchBack()
  const reopened = f.createPage()
  try {
    await reopened.onShow()
    const current = f.holdEdit()
    const confirming = tapButton(f.render, reopened, 'onConfirmEdit')
    assert.deepEqual(f.edits, [f.edits[0], f.edits[0]])
    await f.switchSession('account-b', 'space-a')
    await reopened.onShow()
    current.transport()
    await confirming
    old.success()
    await sending
    assert.equal(f.readStoredEdit(), null)
    await f.switchSession('account-a', 'space-a')
    await reopened.onShow()
    assert.deepEqual(f.readStoredEdit(), pending)
    const retry = f.holdEdit()
    const retrying = tapButton(f.render, reopened, 'onConfirmEdit')
    assert.deepEqual(f.edits, Array(3).fill(f.edits[0]))
    retry.success()
    await retrying
    assert.equal(f.readStoredEdit(), null)
    assert.deepEqual(f.toasts, ['已更新'])
  } finally {
    reopened.onUnload()
  }
})

test('保存修改：已经发出的旧版编辑在同作用域换代后保留重编入口', async () => {
  const f = await anniversaryConfirmationFixture()
  try {
    const probe = f.holdEdit()
    const legacy = f.holdEdit()
    const { sending } = await f.submit()
    probe.unsupported()
    await tick()
    assert.deepEqual(f.actions, ['updateAnniversaryOnce', 'updateAnniversary'])
    const before = f.snapshot()
    assert.equal(before.stored.mode, 'legacy')
    await f.switchBack()
    legacy.success()
    await sending
    assert.deepEqual(f.snapshot(), { ...before, submitting: false })
    await f.tap('onRestartEdit')
    assert.equal(f.readStoredEdit().mode, 'draft')
    assert.equal(f.snapshot().titleDraft, before.titleDraft)
    assert.equal(f.actions.length, 2)
  } finally {
    f.page.onUnload()
  }
})

for (const outcome of ['success', 'rejected', 'deleted', 'transport']) {
  test(`第45轮：待确认新增 ${outcome} 不改写切回后开始的新条目`, async () => {
    const f = await anniversaryAddFixture({ updateEdit: () => ({ ok: false, error: '修改结果待确认' }) })
    try {
      const old = f.holdSave()
      const saving = f.start()
      const original = f.readStoredAdd()
      await f.switchBack()
      await f.page.onShow()
      assert.equal(f.snapshot().saveUnconfirmed, true)
      assert.equal(compiledButtons(f.render, f.page, 'onCancelEdit').length, 0, '待确认新增没有放弃草稿按钮')
      await f.tap('onEdit', 'first')
      input(f.page, '准备放弃的编辑草稿')
      await f.tap('onSubmitEdit')
      const [discard] = compiledButtons(f.render, f.page, 'onCancelEdit')
      assert.equal(discard.children.join(''), '放弃草稿')
      assert.equal(f.page.data.saveError, '修改结果待确认')
      await f.tap('onCancelEdit')
      assert.equal(f.readStoredEdit(), null)
      assert.deepEqual(f.readStoredAdd(), original)
      assert.equal(f.snapshot().saveError, '')
      assert.equal(f.snapshot().saveUnconfirmed, true)
      await f.tap('onToggleAdd')
      await f.tap('onToggleAdd')
      input(f.page, '切回后填写的新条目')
      f.page.onPickDate({ detail: { value: '2026-11-25' } })
      const current = f.holdSave()
      const savingNew = f.save()
      const before = f.snapshot()
      assert.equal(before.save, 'disabled')
      assert.equal(before.stored.title, '切回后填写的新条目')
      assert.equal(before.stored.date, '2026-11-25')
      assert.notEqual(before.stored.requestId, original.requestId)
      old[outcome]()
      await tick()
      f.clock.advance(400)
      await saving
      assert.deepEqual(f.snapshot(), before)
      assert.deepEqual(f.sends.map(({ account, payload }) => [account, payload.requestId]), [
        ['account-a', original.requestId], ['account-a', before.stored.requestId],
      ])
      const newRecord = { id: 'new-entry', title: before.stored.title, date: before.stored.date, yearly: before.stored.yearly }
      const finishList = f.hold()
      current.success(newRecord)
      await tick()
      finishList({ ok: true, data: [...rows, newRecord] })
      await savingNew
      assert.equal(f.readStoredAdd(), null)
      assert.equal(f.snapshot().save, 'absent')
      assert.deepEqual(f.listIds().sort(), ['first', 'new-entry', 'second'])
      assert.deepEqual(f.toasts, ['已添加'])
    } finally {
      f.page.onUnload()
    }
  })
}

for (const legacy of [false, true]) {
  test(`第45轮：放弃草稿后旧${legacy ? '版' : '幂等'}编辑回执不改写新增表单`, async () => {
    const f = await anniversaryConfirmationFixture()
    try {
      const probe = f.holdEdit()
      const legacyReply = legacy ? f.holdEdit() : null
      const { sending } = await f.submit()
      if (legacyReply) {
        probe.unsupported()
        await tick()
      }
      const beforeSwitch = f.readStoredEdit()
      assert.equal(beforeSwitch.mode, legacy ? 'legacy' : 'once')
      const [busy] = compiledButtons(f.render, f.page, 'onCancelEdit')
      assert.equal(busy.children.join(''), '放弃草稿')
      assert.equal(busy.attr.disabled, true)
      await f.switchBack()
      await f.page.onShow()
      assert.deepEqual(f.readStoredEdit(), beforeSwitch)
      await f.tap('onCancelEdit')
      assert.equal(f.readStoredEdit(), null)
      assert.equal(f.page.data.editingId, '')
      await f.tap('onToggleAdd')
      input(f.page, '放弃编辑后填写的新纪念日')
      const snapshot = () => ({ form: structuredClone(f.page.data), cache: f.readListCache(), reads: f.requests.length })
      const before = snapshot()
      const oldReply = legacyReply ?? probe
      oldReply.success()
      await sending
      assert.deepEqual(snapshot(), before)
      assert.equal(f.readStoredEdit(), null)
      assert.deepEqual(f.toasts, [])
      await f.tap('onSubmitAdd')
      assert.equal(f.submissions[0].title, before.form.titleDraft)
      assert.deepEqual(f.toasts, ['已添加'])
    } finally {
      f.page.onUnload()
    }
  })
}

test('第45轮：放弃待确认编辑后清除其错误；相邻取消和关闭编辑恢复原新增表单', async () => {
  const f = await anniversaryConfirmationFixture()
  try {
    await f.tap('onToggleAdd')
    input(f.page, '原新增表单')
    const first = f.holdEdit()
    const { sending } = await f.submit()
    first.transport()
    await sending
    assert.equal(f.snapshot().saveError, '模拟回执丢失')
    await f.tap('onCancelEdit')
    assert.equal(f.readStoredEdit(), null)
    assert.equal(f.page.data.saveError, '')
    assert.equal(f.page.data.titleDraft, '原新增表单')
    for (const label of ['取消', '关闭编辑']) {
      await f.tap('onEdit', 'first')
      input(f.page, '准备取消的修改')
      if (label === '关闭编辑') {
        const finish = f.hold()
        const refreshing = f.page.onPullDownRefresh()
        await tick()
        finish({ ok: true, data: [rows[1]] })
        await refreshing
      }
      const [close] = compiledButtons(f.render, f.page, 'onCancelEdit')
      assert.equal(close.children.join(''), label)
      await f.tap('onCancelEdit')
      assert.equal(f.page.data.editingId, '')
      assert.equal(f.page.data.titleDraft, '原新增表单')
      assert.equal(f.page.data.saveError, '')
    }
  } finally {
    f.page.onUnload()
  }
})

function editFormView(render, page) {
  const [button] = compiledButtons(render, page, 'onCancelEdit')
  return {
    action: button.children.join(''), enabled: !button.attr.disabled,
    title: page.data.titleDraft, date: page.data.dateDraft, yearly: page.data.yearlyDraft,
  }
}

function renderedText(render, page, text) {
  return nodes(render(page.data)).some(node => node.tag === 'wx-text' && node.children.join('') === text)
}

for (const [label, missing, restart] of [
  ['放弃草稿', false, false], ['放弃草稿', true, false],
  ['取消', false, true], ['关闭编辑', true, true],
]) {
  test(`第46轮：${label}本机删除失败可见且可重试（${missing ? '条目缺失' : '条目存在'}）`, async () => {
    const f = await anniversaryConfirmationFixture()
    try {
      await f.tap('onToggleAdd')
      input(f.page, '放弃失败时应保留的新增表单')
      f.page.onPickDate({ detail: { value: '2026-10-09' } })
      f.page.onPickRepeat({ detail: { value: '1' } })
      const first = f.holdEdit()
      const { sending } = await f.submit()
      first.transport()
      await sending
      if (restart) await f.tap('onRestartEdit')
      if (missing) {
        const finish = f.hold()
        const refreshing = f.page.onPullDownRefresh()
        await tick()
        finish({ ok: true, data: [rows[1]] })
        await refreshing
      }
      const stored = f.readStoredEdit()
      assert.ok(stored?.requestId)
      const before = editFormView(f.render, f.page)
      assert.equal(before.action, label)
      f.setStorageRemoveFailure(true)
      await f.tap('onCancelEdit')
      assert.deepEqual(editFormView(f.render, f.page), before)
      assert.deepEqual(f.readStoredEdit(), stored)
      assert.equal(compiledButtons(f.render, f.page, 'onSubmitAdd').length, 0)
      assert.equal(f.edits.length, 1)
      assert.deepEqual(f.toasts, [])
      assert.ok(renderedText(f.render, f.page, '无法在本机放弃纪念日草稿，请重试'), `实际提示：${f.page.data.saveError}`)
      f.setStorageRemoveFailure(false)
      await f.tap('onCancelEdit')
      assert.equal(f.readStoredEdit(), null)
      assert.equal(compiledButtons(f.render, f.page, 'onCancelEdit').length, 0)
      assert.equal(compiledButtons(f.render, f.page, 'onSubmitAdd').length, 1)
      assert.deepEqual([f.page.data.titleDraft, f.page.data.dateDraft, f.page.data.yearlyDraft, f.page.data.saveError],
        ['放弃失败时应保留的新增表单', '2026-10-09', false, ''])
      assert.equal(f.edits.length, 1)
      assert.deepEqual(f.toasts, [])
    } finally {
      f.page.onUnload()
    }
  })
}

for (const outcome of ['清除', '替换']) {
  test(`第46轮：另一页面已${outcome}本机草稿时旧按钮安全处理`, async () => {
    const f = await anniversaryConfirmationFixture()
    const other = f.createPage()
    let reopened
    try {
      await f.tap('onToggleAdd')
      input(f.page, '原页面的新增表单')
      const first = f.holdEdit()
      const { sending } = await f.submit()
      first.transport()
      await sending
      const before = editFormView(f.render, f.page)
      const previous = f.readStoredEdit()
      await other.onShow()
      if (outcome === '清除') {
        await tapButton(f.render, other, 'onCancelEdit')
        assert.equal(f.readStoredEdit(), null)
        f.setStorageRemoveFailure(true)
        await f.tap('onCancelEdit')
        assert.equal(compiledButtons(f.render, f.page, 'onCancelEdit').length, 0)
        assert.equal(f.page.data.titleDraft, '原页面的新增表单')
        assert.equal(f.page.data.saveError, '')
      } else {
        await tapButton(f.render, other, 'onRestartEdit')
        input(other, '另一页面修改的草稿')
        const replacement = f.readStoredEdit()
        assert.notEqual(replacement.requestId, previous.requestId)
        assert.equal(replacement.draft.title, '另一页面修改的草稿')
        for (let attempt = 0; attempt < 2; attempt++) {
          await f.tap('onCancelEdit')
          assert.deepEqual(editFormView(f.render, f.page), before)
          assert.deepEqual(f.readStoredEdit(), replacement)
          assert.ok(renderedText(f.render, f.page, '本机已有更新的纪念日草稿，请重新打开页面'))
        }
        await f.tap('onRestartEdit')
        assert.deepEqual(editFormView(f.render, f.page), before)
        assert.deepEqual(f.readStoredEdit(), replacement)
        assert.ok(renderedText(f.render, f.page, '本机已有更新的纪念日草稿，请重新打开页面'))
        f.page.onUnload()
        reopened = f.createPage()
        await reopened.onShow()
        assert.equal(reopened.data.titleDraft, replacement.draft.title)
        assert.equal(reopened.data.saveError, '')
        assert.deepEqual(f.readStoredEdit(), replacement)
        await tapButton(f.render, reopened, 'onCancelEdit')
        assert.equal(f.readStoredEdit(), null)
      }
      assert.equal(f.edits.length, 1)
      assert.deepEqual(f.toasts, [])
    } finally {
      f.page.onUnload()
      other.onUnload()
      reopened?.onUnload()
    }
  })
}

for (const outcome of ['清除', '替换']) {
  test(`第47轮：确认回执到达前另一页面${outcome}原草稿`, async () => {
    const f = await anniversaryConfirmationFixture()
    const other = f.createPage()
    try {
      const first = f.holdEdit()
      const { sending } = await f.submit()
      first.transport()
      await sending
      const pending = f.readStoredEdit()
      const receipt = f.holdEdit()
      const confirming = f.tap('onConfirmEdit')
      await other.onShow()
      if (outcome === '清除') {
        await tapButton(f.render, other, 'onCancelEdit')
      } else {
        await tapButton(f.render, other, 'onRestartEdit')
        input(other, '另一页面新草稿')
      }
      const current = f.readStoredEdit()
      assert.notEqual(current?.requestId, pending.requestId)
      f.setStorageRemoveFailure(true)
      receipt.success()
      await confirming
      assert.deepEqual(f.readStoredEdit(), current)
      if (outcome === '清除') {
        assert.equal(f.page.data.editingId, '')
        assert.deepEqual(f.toasts, ['已更新'])
      } else {
        assert.ok(renderedText(f.render, f.page, '修改已保存。本机已有更新的纪念日草稿，请重新打开页面'))
        assert.equal(compiledButtons(f.render, f.page, 'onRestartEdit').length, 0)
        await f.tap('onRetrySavedDraftCleanup')
        assert.deepEqual(f.readStoredEdit(), current)
        assert.equal(f.page.data.titleDraft, pending.draft.title)
      }
      assert.deepEqual(f.edits, [f.edits[0], f.edits[0]])
    } finally {
      f.page.onUnload()
      other.onUnload()
    }
  })
}

for (const draftKind of ['add', 'edit']) {
  test(`第45轮：切回后 onShow 前点击旧「添加纪念日」保留当前 ${draftKind} 草稿`, async () => {
    const f = await anniversaryListFixture({
      createAnniversary: () => ({ ok: false, error: '新增结果待确认' }),
      updateEdit: () => ({ ok: false, error: '修改结果待确认' }),
    })
    try {
      if (draftKind === 'add') {
        await f.tap('onToggleAdd')
        input(f.page, 'A 的待确认新增')
        await f.tap('onSubmitAdd')
      } else {
        await f.tap('onEdit', 'first')
        input(f.page, 'A 的待确认修改')
        await f.tap('onSubmitEdit')
      }
      const stored = draftKind === 'add' ? f.readStoredAdd() : f.readStoredEdit()
      assert.ok(stored?.requestId)
      f.page.onHide()
      await f.switchSession('account-b', 'space-a')
      await f.page.onShow()
      const [oldButton] = compiledButtons(f.render, f.page, 'onToggleAdd')
      assert.equal(oldButton.children.at(-1).children.join(''), '添加')
      assert.ok(!oldButton.attr.disabled)
      f.page.onHide()
      await f.switchSession('account-a', 'space-a')
      await f.tap('onToggleAdd')
      const isAdd = draftKind === 'add'
      assert.deepEqual({
        addButtons: compiledButtons(f.render, f.page, 'onSubmitAdd').length,
        discardButtons: compiledButtons(f.render, f.page, 'onCancelEdit').length,
        title: f.page.data.titleDraft,
        stored: isAdd ? f.readStoredAdd() : f.readStoredEdit(),
      }, {
        addButtons: isAdd ? 1 : 0,
        discardButtons: isAdd ? 0 : 1,
        title: isAdd ? stored.titleDraft : stored.draft.title,
        stored,
      })
      await f.page.onShow()
      if (isAdd) {
        await f.tap('onToggleAdd')
        assert.equal(compiledButtons(f.render, f.page, 'onSubmitAdd').length, 0)
        await f.tap('onToggleAdd')
        assert.equal(f.page.data.titleDraft, stored.titleDraft)
      } else {
        await f.tap('onCancelEdit')
        assert.equal(f.readStoredEdit(), null)
        await f.tap('onToggleAdd')
        assert.equal(compiledButtons(f.render, f.page, 'onSubmitAdd').length, 1)
      }
    } finally {
      f.page.onUnload()
    }
  })
}

async function dayMemoryFixture({ verifySession = true } = {}) {
  const render = compilePage()
  const date = rows[0].date
  const cursor = { createdAt: 123, id: 'first-entry' }
  const requests = []
  const replies = []
  const ok = (ids, nextCursor = null) => ({
    ok: true,
    data: {
      items: ids.map(id => ({ id, content: id, momentDate: date })),
      matchedDate: date, timelineVersion: 7, hasMore: !!nextCursor, nextCursor,
    },
  })
  const f = fixture({ readDayMemories(payload, account) {
    requests.push({ payload: structuredClone(payload), account })
    const reply = replies.shift()
    return reply ? reply() : payload.dayMemoryCursor ? ok(['next-entry']) : ok(['first-entry'], cursor)
  } })
  const page = f.createPage()
  if (verifySession) await f.switchSession('account-a', 'space-a')
  await page.onShow()
  const tap = (handler, id) => tapButton(render, page, handler, id)
  const open = () => tap('onShowDayMemories', 'first')
  const more = () => tap('onLoadMoreDayMemories', 'first')
  const panel = () => structuredClone(page.data.dayMemories)
  const moreButton = () => compiledButtons(render, page, 'onLoadMoreDayMemories', 'first')[0]
  const hold = () => {
    let release
    replies.push(() => new Promise(resolve => { release = resolve }))
    return value => release(value)
  }
  const assertPageQuery = (index, account, expectedCursor) => {
    const { account: sender, payload } = requests[index]
    assert.equal(sender, account)
    assert.equal(payload.coupleId, 'space-a')
    assert.equal(payload.dayMemoryDate, date)
    assert.deepEqual(payload.dayMemoryCursor, expectedCursor)
    assert.equal(payload.expectedTimelineVersion, expectedCursor ? 7 : undefined)
  }
  return { ...f, page, tap, open, more, panel, moreButton, requests, replies, ok, cursor, hold, assertPageQuery }
}

for (const returnsToA of [false, true]) {
  for (const outcome of ['成功', '失败', '不返回']) {
    test(`同日回忆分页：同空间 ${returnsToA ? 'A→B→A' : 'A→B'} 后旧分页${outcome}`, async () => {
      const f = await dayMemoryFixture()
      await f.open()
      assert.deepEqual(f.panel().continuation, { cursor: f.cursor, version: 7 })
      const release = f.hold()
      const pending = f.more()
      assert.equal(f.moreButton().attr.disabled, true)
      f.assertPageQuery(1, 'account-a', f.cursor)
      await f.switchSession('account-b', 'space-a')
      if (returnsToA) await f.switchSession('account-a', 'space-a')
      if (outcome === '不返回') f.clock.advance(5000)
      else release(outcome === '成功' ? f.ok(['obsolete']) : { ok: false, error: '旧请求失败' })
      await pending
      assert.equal(f.requests.length, 2, '已失效的云读没有发送补读')
      assert.deepEqual(f.toasts, [])
      assert.equal(f.panel(), null, '旧账号条目、游标和错误须随面板一起清空')
      await f.page.onShow()
      await f.open()
      await f.more()
      const currentAccount = returnsToA ? 'account-a' : 'account-b'
      f.assertPageQuery(2, currentAccount, undefined)
      f.assertPageQuery(3, currentAccount, f.cursor)
      assert.deepEqual(f.panel().entries.map(({ id }) => id), ['first-entry', 'next-entry'])
      assert.equal(f.panel().status, 'ready')
      assert.equal(f.panel().continuation, null)
      assert.equal(f.requests.length, 4)
    })
  }
}

test('同日回忆分页：未确认缓存会话发出的旧成功也失效', async () => {
  const f = await dayMemoryFixture({ verifySession: false })
  await f.open()
  const release = f.hold()
  const pending = f.more()
  await f.switchSession('account-b', 'space-a')
  await f.switchSession('account-a', 'space-a')
  release(f.ok(['obsolete']))
  await pending
  assert.equal(f.requests.length, 2)
  assert.equal(f.panel(), null, '无已核实云读作用域时仍须丢弃旧成功')
})

test('同日回忆分页：旧分页未返回时刷新同页可重新展开，迟到回执不影响新分页', async () => {
  const f = await dayMemoryFixture()
  await f.open()
  const releaseOld = f.hold()
  const old = f.more()
  await f.switchSession('account-b', 'space-a')
  await f.switchSession('account-a', 'space-a')
  await f.page.onPullDownRefresh()
  assert.equal(f.panel(), null)
  assert.equal(f.requests.length, 2, '刷新列表不会沿用旧面板')
  await f.open()
  const releaseCurrent = f.hold()
  const pending = f.more()
  const before = f.panel()
  releaseOld(f.ok(['obsolete']))
  await old
  assert.deepEqual(f.panel(), before)
  assert.equal(f.moreButton().attr.disabled, true)
  releaseCurrent(f.ok(['current']))
  await pending
  assert.deepEqual(f.panel().entries.map(({ id }) => id), ['first-entry', 'current'])
  assert.equal(f.requests.length, 4)
})

test('同日回忆分页：账号往返后点仍显示的更多按钮，不使用旧游标', async () => {
  const f = await dayMemoryFixture()
  await f.open()
  await f.switchSession('account-b', 'space-a')
  await f.switchSession('account-a', 'space-a')
  await f.more()
  assert.equal(f.requests.length, 1)
  assert.equal(f.panel(), null)
  await f.open()
  await f.more()
  assert.deepEqual(f.panel().entries.map(({ id }) => id), ['first-entry', 'next-entry'])
})

for (const outcome of ['业务失败', '两次都超时']) {
  test(`同日回忆分页：当前会话${outcome}后原地重试`, async () => {
    const f = await dayMemoryFixture()
    await f.open()
    const initial = f.panel()
    if (outcome === '两次都超时') {
      f.hold()
      f.hold()
    } else {
      f.replies.push(() => ({ ok: false, error: '暂时无法读取' }))
    }
    const pending = f.more()
    if (outcome === '两次都超时') {
      f.clock.advance(5000)
      assert.deepEqual(f.toasts, ['网络较慢，正在加载'])
      f.clock.advance(400)
      f.clock.advance(5000)
    }
    await pending
    const { moreRevision, ...failedPanel } = f.panel()
    const { moreRevision: initialMoreRevision, ...initialPanel } = initial
    assert.ok(moreRevision > initialMoreRevision)
    assert.deepEqual(failedPanel, { ...initialPanel, loadingMore: false, moreError: true })
    assert.equal(f.moreButton().attr.disabled, false)
    assert.ok(f.moreButton().children.includes('重试加载更多回忆'))
    await f.more()
    const expected = outcome === '两次都超时' ? 4 : 3
    assert.equal(f.requests.length, expected)
    for (let index = 1; index < expected; index++) f.assertPageQuery(index, 'account-a', f.cursor)
    assert.equal(f.panel().status, 'ready')
    assert.deepEqual(f.panel().entries.map(({ id }) => id), ['first-entry', 'next-entry'])
  })
}

test('同日回忆分页：同一账号重新核对不失效，时间线版本变化后重新查找', async () => {
  const f = await dayMemoryFixture()
  await f.open()
  const release = f.hold()
  const pending = f.more()
  await f.switchSession('account-a', 'space-a')
  release({ ok: true, data: { matchedDate: rows[0].date, timelineVersion: 8, timelineChanged: true } })
  await pending
  assert.equal(f.panel().status, 'stale')
  assert.deepEqual(f.panel().entries.map(({ id }) => id), ['first-entry'])
  assert.equal(f.moreButton(), undefined)
  await f.tap('onRetryStaleDayMemories', 'first')
  f.assertPageQuery(2, 'account-a', undefined)
  assert.equal(f.panel().status, 'partial')
})

test('同日回忆分页：首次展开失败可重试，拉取列表刷新会替换在途分页，收起后忽略迟到结果', async () => {
  const f = await dayMemoryFixture()
  f.replies.push(() => ({ ok: false, error: '首读失败' }))
  await f.open()
  assert.equal(f.panel().status, 'error')
  await f.tap('onRetryDayMemories', 'first')
  assert.equal(f.panel().status, 'partial')
  const release = f.hold()
  const pending = f.more()
  f.replies.push(() => f.ok(['refreshed'], f.cursor))
  await f.page.onPullDownRefresh()
  f.assertPageQuery(3, 'account-a', undefined)
  assert.deepEqual(f.panel().entries.map(({ id }) => id), ['refreshed'])
  f.tap('closeDayMemories')
  release(f.ok(['obsolete']))
  await pending
  assert.equal(f.panel(), null)
  assert.equal(f.requests.length, 4)
  await f.open()
  assert.equal(f.panel().status, 'partial')
})

for (const oldReadFails of [false, true]) {
  test(`第169轮 日期筛选：换卡后排队的旧收起不关闭新面板（旧查找${oldReadFails ? '失败' : '成功'}）`, async () => {
    let settle, hold = false
    const f = fixture({ readDayMemories({ dayMemoryDate }) {
      if (hold) {
        hold = false
        return new Promise(resolve => { settle = resolve })
      }
      return { ok: true, data: { items: [{ id: dayMemoryDate, momentDate: dayMemoryDate, content: '当前回忆' }],
        matchedDate: dayMemoryDate, timelineVersion: 1, hasMore: false } }
    } })
    const render = compilePage()
    const page = f.createPage()
    try {
      await page.onShow()
      hold = true
      const oldRead = tapButton(render, page, 'onShowDayMemories', 'first')
      const oldClose = nodes(render(page.data)).find(node => node.attr?.bindtap === 'closeDayMemories')
      assert.ok(oldClose)
      await tapButton(render, page, 'onShowDayMemories', 'second')
      assert.equal(compiledButtons(render, page, 'onOpenDayMemory', rows[1].date).length, 1)
      await dispatch(page, oldClose)
      settle(oldReadFails ? { ok: false, error: '旧查找失败' } : { ok: true, data: {
        items: [], matchedDate: rows[0].date, timelineVersion: 1, hasMore: false,
      } })
      await oldRead
      assert.deepEqual(Array.from(page.data.dayMemories?.entries ?? [], entry => entry.id), [rows[1].date])
      const close = nodes(render(page.data)).find(node => node.attr?.bindtap === 'closeDayMemories')
      await dispatch(page, close)
      assert.equal(page.data.dayMemories, null)
    } finally { page.onUnload() }
  })
}

for (const interrupted of [false, true]) {
  test(`第169轮 详情返页：旧云按月扫描深处的回忆不消失（${interrupted ? '旧复查迟到' : '正常返回'}）`, async () => {
    const date = '2026-11-02'
    const newer = Array.from({ length: 85 }, (_, i) => ({ id: `newer-${i}`, momentDate: '2026-11-03' }))
    const memory = { id: 'deep-memory', momentDate: date, content: '深处的回忆' }
    const tail = Array.from({ length: 55 }, (_, i) => ({ id: `tail-${i}`, momentDate: '2026-11-01' }))
    const items = [...newer, memory, ...tail]
    const offsets = []
    let hold = false, settle
    const f = fixture({ initialRows: [{ ...rows[0], date }], readDayMemories({ skip }) {
      offsets.push(skip)
      const result = { ok: true, data: { items: items.slice(skip, skip + 20), total: items.length, hasMore: skip + 20 < items.length } }
      if (hold) {
        hold = false
        return new Promise(resolve => { settle = () => resolve(result) })
      }
      return result
    } })
    const render = compilePage()
    const page = f.createPage()
    const ids = () => Array.from(page.data.dayMemories?.entries ?? [], entry => entry.id)
    try {
      await page.onShow()
      await tapButton(render, page, 'onShowDayMemories', 'first')
      for (let i = 0; i < 2; i++) await tapButton(render, page, 'onLoadMoreDayMemories', 'first')
      assert.deepEqual(ids(), [memory.id])
      offsets.length = 0
      page.onHide()
      if (interrupted) {
        hold = true
        const old = page.onShow()
        await tick()
        assert.equal(page.data.dayMemories.status, 'loading')
        page.onHide()
        await page.onShow()
        settle()
        await old
      } else await page.onShow()
      assert.deepEqual({ ids: ids(), requests: offsets }, {
        ids: [memory.id], requests: interrupted ? [0, 0, 20, 40, 60, 80] : [0, 20, 40, 60, 80],
      })
      assert.equal(page.data.dayMemories.status, 'ready')
    } finally { page.onUnload() }
  })
}

test('第169轮 详情返页：旧云重查补到旧深度后，删除仍以最新结果为准', async () => {
  const date = '2026-11-02'
  let items = [
    ...Array.from({ length: 85 }, (_, i) => ({ id: `newer-${i}`, momentDate: '2026-11-03' })),
    { id: 'deep-memory', momentDate: date }, { id: 'older', momentDate: '2026-11-01' },
  ]
  const f = fixture({ initialRows: [{ ...rows[0], date }], readDayMemories({ skip }) {
    return { ok: true, data: { items: items.slice(skip, skip + 20), total: items.length, hasMore: skip + 20 < items.length } }
  } })
  const render = compilePage()
  const page = f.createPage()
  await page.onShow()
  await tapButton(render, page, 'onShowDayMemories', 'first')
  for (let i = 0; i < 2; i++) await tapButton(render, page, 'onLoadMoreDayMemories', 'first')
  assert.equal(compiledButtons(render, page, 'onOpenDayMemory', 'deep-memory').length, 1)
  page.onHide()
  items = items.filter(item => item.id !== 'deep-memory')
  await page.onShow()
  assert.deepEqual({ status: page.data.dayMemories.status, entries: Array.from(page.data.dayMemories.entries) },
    { status: 'ready', entries: [] })
  page.onUnload()
})

test('第169轮 往年今天：收起重开同一日期，不复用已放弃的查找', async () => {
  const requests = []
  const date = rows[0].date
  const reply = id => ({ ok: true, data: { date, timelineVersion: 7, nextCursor: null,
    items: [{ id, momentDate: '2025-11-20', content: id }] } })
  const f = fixture({ readHistory: () => new Promise(resolve => requests.push(resolve)) })
  const render = compilePage()
  const page = f.createPage()
  try {
    await f.switchSession('account-a', 'space-a')
    await page.onShow()
    const old = tapButton(render, page, 'onShowHistoricalMemories', 'first')
    tapButton(render, page, 'closeDayMemories')
    const current = tapButton(render, page, 'onShowHistoricalMemories', 'first')
    requests[1]?.(reply('current'))
    requests[0](reply('obsolete'))
    await Promise.all([old, current])
    assert.deepEqual({ count: requests.length, ids: Array.from(page.data.dayMemories.entries, row => row.id) },
      { count: 2, ids: ['current'] })
  } finally { page.onUnload() }
})

for (const fails of [false, true]) {
  test(`第169轮 往年今天：下拉中的旧查询${fails ? '失败' : '成功'}不阻挡返页后的新查询`, async () => {
    const pending = []
    const requests = []
    const date = rows[0].date
    const reply = id => ({ ok: true, data: { date, timelineVersion: 7, nextCursor: null,
      items: [{ id, momentDate: '2025-11-20', content: id }] } })
    const f = fixture({ readHistory(payload) {
      requests.push(payload.date)
      if (requests.length === 1) return reply('initial')
      return new Promise(resolve => pending.push(resolve))
    } })
    const render = compilePage()
    const page = f.createPage()
    try {
      await f.switchSession('account-a', 'space-a')
      await page.onShow()
      await tapButton(render, page, 'onShowHistoricalMemories', 'first')
      const preHide = page.onPullDownRefresh()
      await tick()
      assert.equal(requests.length, 2)
      page.onHide()
      const returning = page.onShow()
      await tick()
      const old = pending.shift()
      const fresh = pending.shift()
      fresh?.(reply('current'))
      old(fails ? { ok: false, error: '旧复查失败' } : reply('obsolete'))
      await Promise.all([preHide, returning])
      assert.deepEqual({ count: requests.length, ids: Array.from(page.data.dayMemories.entries, row => row.id) },
        { count: 3, ids: ['current'] })
    } finally { page.onUnload() }
  })
}

test('北京时间午夜：停留时倒计时和顺序自动更新，无须重新加载', async () => {
  const longName = 'LongAnniversaryName'.repeat(24)
  const f = fixture({ initialRows: [
    { ...rows[0], yearly: false },
    { ...rows[1], title: longName, yearly: false },
    { id: 'annual', title: '每年重逢', date: '2024-11-20', yearly: true, daysLeft: 0 },
    { id: 'future-annual', title: '尚未到首次', date: '2027-11-21', yearly: true, daysLeft: 366 },
    { id: 'invalid', title: '旧数据', date: '未知', daysLeft: 1 },
  ] })
  const page = f.createPage()
  const labels = () => Array.from(page.data.list, row => [row.id, row.label])
  await page.onShow()
  const updatedAt = page.data.listUpdatedAt
  f.clock.advance(1999)
  assert.deepEqual(labels(), [
    ['annual', '就是今天'], ['first', '就是今天'], ['second', '就是明天'],
    ['future-annual', '还有 366 天'], ['invalid', '日期无效'],
  ])
  f.clock.advance(1)
  assert.deepEqual(labels(), [
    ['second', '就是今天'], ['annual', '还有 364 天'], ['future-annual', '还有 365 天'],
    ['first', '已过去 1 天'], ['invalid', '日期无效'],
  ])
  assert.equal(page.data.list[0].title, longName)
  assert.equal(page.data.listUpdatedAt, updatedAt)
  assert.equal(f.reads(), 1)
  page.onUnload()
  assert.equal(f.clock.timers.size, 0)
})

test('北京时间午夜：后台回来及冷启动离线时立刻修正旧列表', async () => {
  const cachedRows = [{ ...rows[0], yearly: false }, { ...rows[1], yearly: false }]
  const f = fixture({ initialRows: cachedRows, cachedRows })
  const page = f.createPage()
  await page.onShow()
  page.onHide?.()
  assert.equal(f.clock.timers.size, 0)
  f.clock.advance(2000)
  assert.equal(page.data.list[0].id, 'first', '隐藏时不更新页面')
  f.store.listAnniversaries = async () => { throw new Error('网络断开') }
  const resumed = page.onShow()
  assert.equal(page.data.list[0].id, 'second', '在网络结果返回之前就重排')
  await resumed
  assert.equal(page.data.loadError, '网络断开')
  assert.equal(page.data.list[0].label, '就是今天')
  assert.equal(page.data.listUpdatedAt, '2026-11-20 23:59')
  page.onUnload()
  const reopened = f.createPage()
  await reopened.onShow()
  assert.equal(reopened.data.list[0].id, 'second')
  assert.equal(reopened.data.list[0].label, '就是今天')
})

test('北京时间午夜：未选择的新增日期跟随今天，选过的日期保持原值', async () => {
  const f = fixture()
  const page = f.createPage()
  await page.onShow()
  page.onToggleAdd()
  input(page, '今天新增')
  assert.equal(page.data.dateDraft, '2026-11-20')
  f.clock.advance(2000)
  assert.equal(page.data.dateDraft, '2026-11-21')
  assert.equal(page.data.titleDraft, '今天新增')
  await page.onSubmitAdd()
  assert.equal(f.submissions[0].date, '2026-11-21')
  page.onToggleAdd()
  input(page, '保留昨天')
  page.onPickDate({ detail: { value: '2026-11-20' } })
  page.onPickRepeat({ detail: { value: '1' } })
  page.onToggleAdd()
  page.onHide?.()
  f.clock.advance(86400000)
  await page.onShow()
  page.onToggleAdd()
  assert.equal(page.data.titleDraft, '保留昨天')
  assert.equal(page.data.dateDraft, '2026-11-20')
  await page.onSubmitAdd()
  assert.equal(f.submissions[1].date, '2026-11-20')
  assert.equal(f.submissions[1].yearly, false)
})

test('北京时间午夜：未确认的新增保留原日期和请求编号', async () => {
  const f = fixture()
  const page = f.createPage()
  await page.onShow()
  const save = f.store.addAnniversary
  f.store.addAnniversary = async input => {
    await save(input)
    throw new Error('回执丢失')
  }
  page.onToggleAdd()
  input(page, '待确认')
  await page.onSubmitAdd()
  assert.equal(page.data.saveUnconfirmed, true)
  f.clock.advance(2000)
  assert.equal(page.data.dateDraft, '2026-11-20')
  await page.onSubmitAdd()
  assert.deepEqual(f.submissions[1], f.submissions[0])
})

test('北京时间午夜：闰日年度纪念日按月末规则更新', async () => {
  const f = fixture({ start: '2027-02-27T15:59:59Z', initialRows: [
    { id: 'leap', title: '闰日', date: '2024-02-29', yearly: true, daysLeft: 1 },
  ] })
  const page = f.createPage()
  await page.onShow()
  assert.equal(page.data.list[0].label, '就是明天')
  f.clock.advance(1000)
  assert.equal(page.data.list[0].label, '就是今天')
  f.clock.advance(86400000)
  assert.equal(page.data.list[0].label, '还有 365 天')
})

test('离开纪念日页会撤销尚未确认的删除，迟到的原生确认不执行', async () => {
  const f = fixture()
  const page = f.createPage()
  await page.onShow()
  const removing = page.onDelete(event('first'))
  assert.equal(f.modals.length, 1)
  page.onUnload?.()
  const settled = await Promise.race([removing.then(() => true), tick().then(() => false)])
  f.modals[0].success({ confirm: true })
  await removing
  assert.deepEqual(f.deleted, [])
  assert.equal(settled, true)
})

for (const confirmBeforeHide of [false, true]) {
  test(`切后台使未发出的删除失效，可重新确认（确认回调${confirmBeforeHide ? '先于' : '晚于'} onHide）`, async () => {
    const f = fixture()
    const page = f.createPage()
    await page.onShow()
    const removing = page.onDelete(event('first'))
    const oldModal = f.modals[0]
    if (confirmBeforeHide) oldModal.success({ confirm: true })
    page.onHide()
    await removing
    await page.onShow()
    assert.deepEqual(f.deleted, [])
    assert.ok(page.data.list.some(item => item.id === 'first'))

    const retry = page.onDelete(event('first'))
    assert.equal(f.modals.length, 2)
    oldModal.success({ confirm: true })
    await tick()
    assert.deepEqual(f.deleted, [])
    f.modals[1].success({ confirm: true })
    await retry
    assert.deepEqual(f.deleted, ['first'])
    assert.ok(!page.data.list.some(item => item.id === 'first'))
  })
}

test('切后台前已发出的删除在回执丢失后通过列表回查确认', async () => {
  const f = fixture()
  const page = f.createPage()
  const deleteAnniversary = f.store.deleteAnniversary
  let loseReceipt
  const receipt = new Promise((_, reject) => { loseReceipt = reject })
  f.store.deleteAnniversary = async id => {
    await deleteAnniversary(id)
    return receipt
  }
  await page.onShow()
  const removing = page.onDelete(event('first'))
  f.modals[0].success({ confirm: true })
  await tick()
  assert.deepEqual(f.deleted, ['first'])
  page.onHide()
  await page.onShow()
  loseReceipt(new Error('模拟删除回执丢失'))
  await removing
  assert.deepEqual(f.deleted, ['first'])
  assert.ok(!page.data.list.some(item => item.id === 'first'))
  assert.equal(page.data.deleteUnconfirmed, false)
})

test('编译后的纪念日按钮：仅收到 complete 时释放删除锁，迟到的旧确认不会删除', async () => {
  const render = compilePage()
  const f = fixture()
  const page = f.createPage()
  const tap = (handler, id) => tapButton(render, page, handler, id)
  await page.onShow()
  try {
    const removing = tap('onDelete', 'first')
    const [oldModal] = f.modals
    assert.ok(oldModal)
    oldModal.complete?.({ errMsg: 'showModal:ok' })
    const settled = await Promise.race([removing.then(() => true), tick().then(() => false)])
    const deletedBeforeRetry = [...f.deleted]
    tap('onToggleAdd')
    const openedAdd = page.data.showAdd
    if (openedAdd) tap('onToggleAdd')
    tap('onEdit', 'second')
    const editingId = page.data.editingId
    if (editingId) page.onCancelEdit()
    const retry = tap('onDelete', 'second')
    assert.deepEqual({ settled, deletedBeforeRetry, openedAdd, editingId, modals: f.modals.length }, {
      settled: true, deletedBeforeRetry: [], openedAdd: true, editingId: 'second', modals: 2,
    })
    const nextModal = f.modals[1]
    oldModal.success({ confirm: true })
    await tick()
    assert.deepEqual(f.deleted, [])
    assert.deepEqual(Array.from(page.data.list, row => row.id), ['first', 'second'])
    nextModal.success({ confirm: true })
    nextModal.complete?.({ errMsg: 'showModal:ok' })
    await retry
    assert.deepEqual(f.deleted, ['second'])
    assert.deepEqual(Array.from(page.data.list, row => row.id), ['first'])
  } finally {
    page.onUnload()
  }
})

test('编译后的删除按钮：success 的结果优先于随后同轮调用的 complete', async () => {
  const render = compilePage()
  for (const confirm of [false, true]) {
    const f = fixture({ showModal: options => {
      options.success({ confirm, cancel: !confirm })
      options.complete?.({ errMsg: 'showModal:ok' })
    } })
    const page = f.createPage()
    await page.onShow()
    await tapButton(render, page, 'onDelete', 'first')
    assert.deepEqual(f.deleted, confirm ? ['first'] : [])
    if (!confirm) assert.deepEqual(f.toasts, [])
    assert.deepEqual(Array.from(page.data.list, row => row.id), confirm ? ['second'] : ['first', 'second'])
    page.onUnload()
  }
})

test('编译后的删除按钮：showModal 同步抛错提示一次，同页可重试', async () => {
  const render = compilePage()
  let attempts = 0
  const f = fixture({ showModal: () => {
    if (++attempts === 1) throw new Error('模拟原生弹窗同步异常')
  } })
  const page = f.createPage()
  await page.onShow()
  try {
    const error = await tapButton(render, page, 'onDelete', 'first').catch(error => error.message)
    assert.deepEqual(f.deleted, [])
    assert.deepEqual(f.toasts, ['未能打开删除确认，请重试'])
    const retry = tapButton(render, page, 'onDelete', 'first')
    assert.equal(f.modals.length, 2)
    f.modals[1].success({ confirm: true })
    await retry
    assert.deepEqual(f.deleted, ['first'])
    assert.equal(error, undefined, '同步弹窗异常不应使点击处理器拒绝')
  } finally {
    page.onUnload()
  }
})

for (const immediately of [false, true]) {
  test(`会话切换删除：切到另一空间后首次点击（${immediately ? '缓存列表刚显示' : '列表已刷新'}）`, async () => {
    const render = compilePage()
    const f = fixture()
    const page = f.createPage()
    const tap = id => tapButton(render, page, 'onDelete', id)
    await page.onShow()
    try {
      const old = tap('first')
      await f.switchSession('account-a', 'space-b')
      const showing = page.onShow()
      if (!immediately) await showing
      const next = tap('other')
      assert.equal(f.modals.length, 2, '新空间第一次点击打开确认框')
      await Promise.all([showing, old])
      const [oldModal, nextModal] = f.modals
      oldModal.success({ confirm: true })
      oldModal.fail()
      oldModal.complete()
      await tap('other')
      assert.equal(f.modals.length, 2, '旧确认和回调不能解除新确认的防连点')
      assert.deepEqual(f.deleted, [])
      nextModal.success({ confirm: true })
      await next
      assert.deepEqual(f.deleted, ['other'])
      await f.switchSession('account-a', 'space-a')
      await page.onShow()
      assert.deepEqual(Array.from(page.data.list, row => row.id), ['first', 'second'])
    } finally {
      page.onUnload()
    }
  })
}

for (const [label, account, space] of [
  ['空间', 'account-a', 'space-b'],
  ['同空间账号', 'account-b', 'space-a'],
]) {
  test(`会话切换删除：${label}切出再切回，未刷新页面时旧确认也失效`, async () => {
    const render = compilePage()
    const f = fixture()
    const page = f.createPage()
    await page.onShow()
    try {
      const old = tapButton(render, page, 'onDelete', 'first')
      await f.switchSession(account, space)
      await f.switchSession('account-a', 'space-a')
      f.modals[0].success({ confirm: true })
      await old
      assert.deepEqual(f.deleted, [], '切回相同列表作用域也不得发送旧删除')
      const next = tapButton(render, page, 'onDelete', 'second')
      assert.equal(f.modals.length, 2)
      f.modals[1].success({ confirm: true })
      await next
      assert.deepEqual(f.deleted, ['second'])
    } finally {
      page.onUnload()
    }
  })
}

test('会话切换删除：同空间账号切回后首击无需等待旧确认回调', async () => {
  const render = compilePage()
  const f = fixture()
  const page = f.createPage()
  const tap = id => tapButton(render, page, 'onDelete', id)
  await page.onShow()
  try {
    const old = tap('first')
    await f.switchSession('account-b', 'space-a')
    await f.switchSession('account-a', 'space-a')
    const next = tap('second')
    assert.equal(f.modals.length, 2, '同一列表仍可立即发起新的确认')
    await old
    f.modals[0].success({ confirm: true })
    f.modals[0].complete()
    await tap('second')
    assert.equal(f.modals.length, 2)
    assert.deepEqual(f.deleted, [])
    f.modals[1].success({ confirm: true })
    await next
    assert.deepEqual(f.deleted, ['second'])
  } finally {
    page.onUnload()
  }
})

for (const loseReceipt of [false, true]) {
  test(`会话切换删除：已发请求${loseReceipt ? '丢失回执' : '成功回执'}后不干扰新空间确认`, async () => {
    const render = compilePage()
    const f = fixture()
    const page = f.createPage()
    const send = f.store.deleteAnniversary
    let finish
    const receipt = new Promise((resolve, reject) => { finish = loseReceipt ? () => reject(new Error('模拟回执丢失')) : resolve })
    f.store.deleteAnniversary = async (id, expected) => {
      await send(id, expected)
      if (id === 'first') await receipt
    }
    await page.onShow()
    try {
      const old = tapButton(render, page, 'onDelete', 'first')
      f.modals[0].success({ confirm: true })
      await tick()
      assert.deepEqual(f.deleted, ['first'], '请求已在原空间执行，回执暂扣')
      await f.switchSession('account-a', 'space-b')
      await page.onShow()
      const tapOther = () => tapButton(render, page, 'onDelete', 'other')
      const next = tapOther()
      const opened = f.modals.length
      const beforeReceipt = structuredClone(page.data)
      const reads = f.reads()
      finish()
      await old
      assert.equal(opened, 2, '旧请求待回执期间，新空间首次点击即可打开确认框')
      assert.deepEqual(structuredClone(page.data), beforeReceipt)
      assert.deepEqual(f.toasts, [])
      assert.equal(f.reads(), reads)
      await tapOther()
      assert.equal(f.modals.length, 2, '旧回执不会释放新空间的确认锁')
      f.modals[1].success({ confirm: true })
      await next
      assert.deepEqual(f.deleted, ['first', 'other'])
      await f.switchSession('account-a', 'space-a')
      await page.onShow()
      assert.deepEqual(Array.from(page.data.list, row => row.id), ['second'], '原空间已发出的删除仍然生效')
    } finally {
      page.onUnload()
    }
  })
}

test('一个删除确认打开时，连点同条和另一条只弹出一次确认', async () => {
  const f = fixture()
  const page = f.createPage()
  await page.onShow()
  const first = page.onDelete(event('first'))
  const duplicate = page.onDelete(event('first'))
  const other = page.onDelete(event('second'))
  const modalCount = f.modals.length
  f.modals[0].success({ confirm: true })
  for (const modal of f.modals.slice(1)) modal.success({ confirm: false })
  await Promise.all([first, duplicate, other])
  assert.equal(modalCount, 1)
  assert.deepEqual(f.deleted, ['first'])
  const next = page.onDelete(event('second'))
  f.modals.at(-1).success({ confirm: false })
  await next
  assert.equal(f.modals.length, 2)
})

test('保存回执晚于退出时不干扰其他页面，重开后列表和新表单正常', async () => {
  const f = fixture()
  const page = f.createPage()
  await page.onShow()
  const save = f.store.addAnniversary
  let sendReceipt
  f.store.addAnniversary = async input => {
    const saved = await save(input)
    await new Promise(resolve => { sendReceipt = resolve })
    return saved
  }
  page.onToggleAdd()
  input(page, '新条目')
  const saving = page.onSubmitAdd()
  await tick()
  page.onUnload?.()
  const reads = f.reads(), snapshot = structuredClone(page.data)
  sendReceipt()
  await saving
  assert.deepEqual(f.toasts, [])
  assert.equal(f.reads(), reads)
  assert.deepEqual(structuredClone(page.data), snapshot)

  const reopened = f.createPage()
  await reopened.onShow()
  assert.ok(reopened.data.list.some(row => row.id === 'new-1'))
  reopened.onToggleAdd()
  assert.equal(reopened.data.titleDraft, '')
  assert.equal(reopened.data.saveUnconfirmed, false)
})

test('收起未提交的表单保留名称和日期，隐藏时收到的输入回调不覆盖草稿', async () => {
  const f = fixture()
  const page = f.createPage()
  await page.onShow()
  const render = compilePage()
  const addLabel = () => compiledButtons(render, page, 'onToggleAdd')[0].children.at(-1).children.join('')
  assert.equal(addLabel(), '添加')
  tapButton(render, page, 'onToggleAdd')
  input(page, '还没保存')
  page.onPickDate({ detail: { value: rows[1].date } })
  tapButton(render, page, 'onToggleAdd')
  assert.equal(addLabel(), '继续添加')
  input(page, '迟到的输入')
  page.onPickDate({ detail: { value: rows[0].date } })
  await page.onSubmitAdd()
  assert.equal(f.submissions.length, 0)
  tapButton(render, page, 'onToggleAdd')
  assert.equal(page.data.titleDraft, '还没保存')
  assert.equal(page.data.dateDraft, rows[1].date)
  await page.onSubmitAdd()
  assert.equal(f.submissions[0].date, rows[1].date)
  assert.equal(addLabel(), '添加')
  tapButton(render, page, 'onToggleAdd')
  assert.equal(page.data.titleDraft, '')
  assert.equal(page.data.dateDraft, rows[0].date)
})

test('第246轮 纪念日长列表末尾可直接新增或续写', async () => {
  const initialRows = Array.from({ length: 6 }, (_, index) => ({
    id: `event-${index}`, title: `纪念日 ${index + 1}`,
    date: `2026-11-${20 + index}`, yearly: false,
  }))
  const scrolls = []
  const f = fixture({ initialRows, pageScrollTo: ({ selector }) => scrolls.push(selector) })
  const page = f.createPage()
  const afterRender = []
  page.setData = (patch, done) => {
    Object.assign(page.data, patch)
    if (done) afterRender.push(done)
  }
  await page.onShow()

  // Check the footer binding directly so this case can run without a native compiler.
  const markup = fs.readFileSync(`${pagePath}.wxml`, 'utf8')
  const footer = markup.match(/<button\b[^<]*\bbindtap="onOpenAddFromList">[^<]+<\/button>/g) ?? []
  assert.equal(footer.length, 1, '列表末尾的新增入口数量')
  const [control] = footer
  const listStart = markup.indexOf('<view class="list"')
  const rowEnd = markup.lastIndexOf('</block>', markup.indexOf(control))
  assert.ok(listStart >= 0 && rowEnd > listStart, '新增入口位于卡片循环之后')
  assert.match(markup, /class="add-panel anniversary-form card-soft"[^>]*id="anniversary-add-form"|id="anniversary-add-form"[^>]*class="add-panel anniversary-form card-soft"/)
  const evaluate = expression => vm.runInNewContext(expression, page.data)
  const condition = name => evaluate(control.match(new RegExp(`${name}="{{(.*?)}}"`))[1])
  const label = () => evaluate(control.match(/>{{(.*?)}}<\/button>/)[1])
  const tapFooter = () => {
    assert.ok(condition('wx:if') && !condition('disabled'))
    page[control.match(/bindtap="([^"]+)"/)[1]]()
  }

  assert.equal(label(), '添加纪念日')
  tapFooter()
  assert.equal(page.data.showAdd, true)
  assert.equal(condition('wx:if'), false, '表单打开时隐藏页尾打开动作')
  page.onOpenAddFromList()
  assert.equal(page.data.showAdd, true, '延迟的重复点击不能收起表单')
  assert.deepEqual(scrolls, [])
  assert.equal(afterRender.length, 1)
  afterRender.shift()()
  assert.deepEqual(scrolls, ['#anniversary-add-form'])

  input(page, '周末散步')
  page.onPickDate({ detail: { value: '2026-11-25' } })
  page.onPickRepeat({ detail: { value: '1' } })
  page.onToggleAdd()
  assert.equal(label(), '继续添加纪念日')
  page.onEdit(event('event-0'))
  assert.equal(condition('wx:if'), false, '编辑时隐藏页尾打开动作')
  page.onOpenAddFromList()
  assert.equal(page.data.editingId, 'event-0')
  page.onCancelEdit()
  tapFooter()
  assert.equal(afterRender.length, 1)
  afterRender.shift()()
  assert.deepEqual(scrolls, ['#anniversary-add-form', '#anniversary-add-form'])
  assert.equal(f.reads(), 1)
  assert.equal(f.submissions.length, 0)
  await page.onSubmitAdd()
  assert.equal(f.submissions.length, 1)
  assert.equal(f.submissions[0].title, '周末散步')
  assert.equal(f.submissions[0].date, '2026-11-25')
  assert.equal(f.submissions[0].yearly, false)
  assert.equal(label(), '添加纪念日')

  page.onOpenAddFromList()
  assert.equal(afterRender.length, 1)
  page.onHide()
  afterRender.shift()()
  assert.equal(scrolls.length, 2, '离开后的回调不能滚动页面')
  page.onUnload()

  const shortList = fixture({ initialRows: initialRows.slice(0, 4) }).createPage()
  await shortList.onShow()
  assert.equal(vm.runInNewContext(control.match(/wx:if="{{(.*?)}}"/)[1], shortList.data), false)
  shortList.onUnload()
})

test('第258轮 保存后可直接查看刚添加的纪念日', async () => {
  const initialRows = Array.from({ length: 7 }, (_, index) => ({
    id: `event-${index}`, title: `纪念日 ${index + 1}`,
    date: `2026-11-${20 + index}`, yearly: false,
  }))
  const scrolls = []
  const f = fixture({ initialRows, pageScrollTo: options => scrolls.push(options) })
  const page = f.createPage()
  const render = compilePage()
  const viewNodes = () => nodes(render(page.data))
  const open = () => tapButton(render, page, 'onToggleAdd')
  const changeField = (attribute, handler, value) => {
    const field = viewNodes().find(node => node.attr?.[attribute] === handler)
    assert.ok(field, `编译表单包含 ${handler}`)
    page[field.attr[attribute]]({ detail: { value } })
  }
  const jumpButton = () => compiledButtons(render, page, 'onViewAddedAnniversary', 'new-1')[0]
  await page.onShow()
  assert.equal(jumpButton(), undefined)
  open()
  changeField('bindinput', 'onTitleInput', '新年旅行')
  changeField('bindchange', 'onPickDate', '2027-01-01')
  changeField('bindchange', 'onPickRepeat', '1')
  const save = tapButton(render, page, 'onSubmitAdd')
  assert.equal(jumpButton(), undefined, '保存未确认时不提供跳转')
  await save
  assert.equal(f.submissions.length, 1)
  assert.equal(page.data.list.findIndex(row => row.id === 'new-1'), 7, '新条目前有 7 张卡片')
  assert.equal(scrolls.length, 0, '保存本身不滚动页面')
  const jump = jumpButton()
  assert.ok(jump, '保存后有编译出的查看按钮，可以跳过前面 7 张卡片')
  const reads = f.reads()
  await tapButton(render, page, 'onViewAddedAnniversary', 'new-1')
  assert.equal(scrolls.length, 1)
  const targets = viewNodes().filter(node => `#${node.attr?.id}` === scrolls[0].selector)
  assert.equal(targets.length, 1, '定位选择器指向唯一的编译后卡片')
  assert.ok(nodes(targets[0]).some(node =>
    node.attr?.bindtap === 'onShowDayMemories' && node.attr['data-id'] === 'new-1'), '落点是刚添加的纪念日')
  assert.equal(f.reads(), reads, '查看不增加列表请求')
  assert.equal(f.submissions.length, 1, '查看只定位，不再次保存')
  await f.store.deleteAnniversary('new-1')
  await page.refresh()
  assert.equal(jumpButton(), undefined, '最新列表已移除条目时隐藏入口')
  dispatch(page, jump)
  assert.equal(scrolls.length, 1, '旧事件不滚动到其他卡片')
  page.onUnload()
})

for (const scenario of ['回查直接成功', '回查失败后手动重试', '新条目已被伴侣删除']) {
  test(`第358轮：新增保存期间先刷新到旧列表，${scenario}`, async t => {
    const scrolls = []
    const f = fixture({ pageScrollTo: options => scrolls.push(options) })
    const page = f.createPage()
    t.after(() => page.onUnload())
    const render = compilePage()
    const jumpButton = () => compiledButtons(render, page, 'onViewAddedAnniversary', 'new-1')[0]
    const newRow = () => page.data.list.find(row => row.id === 'new-1')
    const save = f.store.addAnniversary
    const list = f.store.listAnniversaries
    const deleted = scenario === '新条目已被伴侣删除'
    const retry = scenario === '回查失败后手动重试'
    let commit, reads = 0
    f.store.addAnniversary = async input => {
      await new Promise(resolve => { commit = resolve })
      const saved = await save(input)
      if (deleted) await f.store.deleteAnniversary(saved.id)
      return saved
    }
    f.store.listAnniversaries = async () => {
      if (++reads === 3 && retry) throw new Error('合成回查失败')
      return list()
    }

    await page.onShow()
    tapButton(render, page, 'onToggleAdd')
    for (const [binding, handler, value] of [
      ['bindinput', 'onTitleInput', '合成海边纪念日'],
      ['bindchange', 'onPickDate', '2027-01-01'],
    ]) {
      const field = nodes(render(page.data)).find(node => node.attr?.[binding] === handler)
      assert.ok(field && !field.attr.disabled)
      page[field.attr[binding]]({ detail: { value } })
    }
    const saving = tapButton(render, page, 'onSubmitAdd')
    await page.onPullDownRefresh()
    assert.equal(reads, 2)
    assert.equal(newRow(), undefined, '下拉回包早于新增落库')
    assert.equal(jumpButton(), undefined)
    commit()
    await saving

    assert.equal(f.submissions.length, 1)
    assert.equal(reads, 3, '保存后完成一次列表回查')
    assert.deepEqual(f.toasts, ['已添加'])
    if (retry) {
      assert.equal(newRow(), undefined)
      assert.equal(jumpButton(), undefined)
      await tapButton(render, page, 'onRetryRefresh')
      assert.equal(page.data.loadError, '')
    }
    t.diagnostic(`新卡片=${Number(!!newRow())}，查看按钮=${Number(!!jumpButton())}，列表读取=${reads}，新增=${f.submissions.length}`)
    if (deleted) {
      assert.equal(newRow(), undefined)
      assert.equal(jumpButton(), undefined)
      assert.deepEqual(scrolls, [])
      return
    }
    assert.equal(newRow()?.title, '合成海边纪念日')
    assert.equal(newRow()?.date, '2027-01-01')
    assert.ok(jumpButton(), '列表读到新条目后显示查看按钮')
    tapButton(render, page, 'onViewAddedAnniversary', 'new-1')
    assert.equal(scrolls.length, 1)
    const target = nodes(render(page.data)).find(node => `#${node.attr?.id}` === scrolls[0].selector)
    assert.ok(nodes(target).some(node => node.attr?.bindtap === 'onShowDayMemories' && node.attr['data-id'] === 'new-1'))
    assert.equal(reads, retry ? 4 : 3, '定位不额外读列表')
    assert.equal(f.submissions.length, 1)
  })
}

test('切到已有条目的编辑表单再取消，仍可继续添加原来选好的日期和重复方式', async () => {
  const f = fixture()
  const page = f.createPage()
  await page.onShow()
  page.onToggleAdd()
  input(page, '待添加')
  page.onPickDate({ detail: { value: rows[1].date } })
  page.onPickRepeat({ detail: { value: '1' } })
  page.onToggleAdd()
  page.onEdit(event('first'))
  input(page, '只在编辑表单中的名称')
  page.onPickDate({ detail: { value: rows[0].date } })
  page.onCancelEdit()
  page.onToggleAdd()
  assert.equal(page.data.titleDraft, '待添加')
  assert.equal(page.data.dateDraft, rows[1].date)
  assert.equal(page.data.yearlyDraft, false)
  page.onEdit(event('second'))
  page.onCancelEdit()
  assert.equal(page.data.showAdd, true, '取消编辑返回之前打开的添加表单')
  await page.onSubmitAdd()
  assert.equal(f.submissions[0].title, '待添加')
  assert.equal(f.submissions[0].date, rows[1].date)
  assert.equal(f.submissions[0].yearly, false)
})

test('弱网重试成功后清除待确认状态，下一次相同输入可以主动另存', async () => {
  const f = fixture()
  const page = f.createPage()
  await page.onShow()
  const save = f.store.addAnniversary
  let committed
  f.store.addAnniversary = async input => {
    if (!committed) {
      committed = await save(input)
      throw new Error('回执丢失')
    }
    if (input.requestId !== f.submissions[0].requestId) return save(input)
    f.submissions.push(input)
    return committed
  }
  page.onToggleAdd()
  input(page, ' 原名称 ')
  await page.onSubmitAdd()
  assert.equal(page.data.saveUnconfirmed, true)
  page.onToggleAdd()
  await page.onShow()
  assert.ok(page.data.list.some(item => item.id === committed.id))
  page.onToggleAdd()
  assert.equal(page.data.titleDraft, ' 原名称 ')
  f.store.listAnniversaries = async () => { throw new Error('列表暂时不可用') }
  await page.onSubmitAdd()
  assert.deepEqual(f.submissions[1], f.submissions[0])
  assert.equal(page.data.saveUnconfirmed, false)
  assert.equal(page.data.showAdd, false)
  assert.equal(page.data.list.filter(item => item.id === committed.id).length, 1)
  assert.equal(page.data.loadError, '列表暂时不可用')
  page.onToggleAdd()
  assert.equal(page.data.titleDraft, '')
  input(page, '原名称')
  await page.onSubmitAdd()
  assert.notEqual(f.submissions[2].requestId, f.submissions[0].requestId)
  assert.equal(page.data.list.filter(item => item.title === '原名称').length, 2)
})


test('超过 140 字的纪念日名称可以完整新增、编辑和显示', async () => {
  const field = fs.readFileSync(`${pagePath}.wxml`, 'utf8').match(/<(?:input|textarea)\b[^>]*bindinput="onTitleInput"[^>]*>/)?.[0]
  assert.ok(field, '纪念日表单需要绑定名称输入')
  // Emulate the WeChat field limit in the local page fixture.
  const maxLength = Number(field.match(/\bmaxlength="(-?\d+)"/)?.[1] ?? 140)
  const enter = (page, value) => input(page, maxLength === -1 ? value : value.slice(0, maxLength))
  const name = '旅行纪念日'.repeat(36)
  const revised = `${name}（补记）`
  const f = fixture()
  const page = f.createPage()
  await page.onShow()
  page.onToggleAdd()
  enter(page, name)
  await page.onSubmitAdd()
  assert.equal(f.submissions[0].title.length, name.length)
  assert.equal(page.data.list.find(row => row.id === 'new-1').title, name)

  const read = f.store.listAnniversaries
  let updated
  f.store.listAnniversaries = async () => (await read()).map(row => row.id === updated?.id ? updated : row)
  f.store.updateAnniversaryOnce = async (id, { baseline, changes }) => {
    assert.equal(baseline.title, name)
    assert.equal(changes.title, revised)
    updated = { ...rows[0], ...baseline, ...changes, id }
    return { saved: updated }
  }
  page.onEdit(event('new-1'))
  assert.equal(page.data.titleDraft, name)
  enter(page, revised)
  await page.onShow()
  assert.equal(page.data.titleDraft, revised)
  await page.onSubmitEdit()
  assert.equal(page.data.list.find(row => row.id === 'new-1').title, revised)
  assert.match(field, /^<textarea\b[^>]*\bauto-height\b/)
  assert.match(fs.readFileSync(`${pagePath}.wxss`, 'utf8'), /\.item__title\s*\{[^}]*overflow-wrap:\s*anywhere/)
})

test('编辑时点另一项、添加或删除都不会丢弃当前输入', async () => {
  const f = fixture()
  const page = f.createPage()
  await page.onShow()
  page.onEdit(event('first'))
  input(page, '正在编辑')
  page.onPickRepeat({ detail: { value: '1' } })
  page.onEdit(event('second'))
  page.onToggleAdd()
  await page.onDelete(event('second'))
  assert.equal(page.data.editingId, 'first')
  assert.equal(page.data.titleDraft, '正在编辑')
  assert.equal(page.data.yearlyDraft, false)
  assert.equal(f.modals.length, 0)
  page.onCancelEdit()
  page.onEdit(event('second'))
  assert.equal(page.data.titleDraft, rows[1].title)
})

test('刷新发现编辑目标已删除时，保留输入供复制并允许关闭表单', async () => {
  const f = fixture()
  const page = f.createPage()
  await page.onShow()
  page.onEdit(event('first'))
  input(page, '需要取回的名称')
  page.onPickDate({ detail: { value: '2026-11-22' } })
  f.store.listAnniversaries = async () => [rows[1]]
  await page.onShow()
  assert.equal(page.data.editingMissing, true)
  assert.equal(page.data.titleDraft, '需要取回的名称')
  assert.equal(page.data.dateDraft, '2026-11-22')
  await page.onSubmitEdit()
  assert.equal(page.data.editingId, 'first')
  assert.equal(page.data.saveError, '')
  page.onCancelEdit()
  assert.equal(page.data.editingMissing, false)
  page.onEdit(event('second'))
  assert.equal(page.data.editingId, 'second')
})
