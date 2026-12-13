const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const test = require('node:test')
const vm = require('node:vm')
const ts = require('typescript')
const { render, nodes, text, button, tap, cardMenuAction, memoryEntry } = require('./verify-anniversaries-page.cjs')
const { loadCuratedSheet } = require('./curated-sheet-fixture.cjs')
const { loadCloud, post } = require('./verify-map-boundaries.cjs')

const read = file => fs.readFileSync(path.join(__dirname, '..', file), 'utf8')
const compile = file => ts.transpileModule(read(file), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText
const sources = {
  server: read('cloudfunctions/ours/index.js'),
  page: compile('miniprogram/subpages/anniversaries/anniversaries.ts'),
  store: compile('miniprogram/services/store.ts'),
  anniversaryStore: compile('miniprogram/subpages/anniversaries/anniversary-store.ts'),
  truncateText: compile('miniprogram/utils/truncate-text.ts'),
  api: compile('miniprogram/services/cloud-api.ts'),
  session: compile('miniprogram/services/session.ts'),
  boot: compile('miniprogram/services/page-boot.ts'),
  date: compile('miniprogram/services/date.ts'),
}
const once = 'addAnniversaryOnce'
const legacy = 'addAnniversary'
const editOnce = 'updateAnniversaryOnce'
const payload = { coupleId: 'space', title: '相遇', date: '2026-11-20', requestId: 'request_123' }

function fixture({ oldCloud = false, oldEditCloud = false, start = '2026-11-20T04:00:00Z' } = {}) {
  let rows = {
    couples: {
      space: { memberA: { openid: 'member-a' }, memberB: { openid: 'member-b' } },
      other: { memberA: { openid: 'member-a' } },
      suspended: { memberA: { openid: 'member-a' }, status: 'suspended' },
      expired: { memberA: { openid: 'member-a' }, expiresAt: 1 },
    },
    anniversaries: {},
  }
  let openid
  let legacyId = 0
  let seedRevision = 0
  let writes = 0
  let editWrites = 0
  let coupleWrites = 0
  let transactions = Promise.resolve()
  let clock = Date.parse(start)
  let identity = { status: 'ready', openid: 'member-a', coupleId: 'space' }
  let sessionVersion = 0
  const deviceStorage = new Map()
  const calls = []
  const anniversaryReads = []
  const toasts = []
  const greaterThan = Symbol('gt')
  const mock = {
    transport: (event, send) => send(event),
    moderate: async () => ({ result: { suggest: 'pass' } }),
  }

  function collection(tables, name, transactional = false, countUpdate) {
    const table = tables[name]
    if (!table && name === 'anniversaries') {
      const missing = () => { throw new Error('DATABASE_COLLECTION_NOT_EXIST: anniversaries') }
      return { doc: () => ({ get: missing, set: missing }), where: missing, add: missing }
    }
    assert.ok(table, `Unexpected collection: ${name}`)
    return {
      doc: id => ({
        async get() {
          if (!Object.hasOwn(table, id)) throw new Error('DOCUMENT_NOT_EXIST')
          return { data: structuredClone(table[id]) }
        },
        async update({ data }) {
          assert.ok(transactional && (name === 'couples' || name === 'anniversaries'))
          Object.assign(table[id], structuredClone(data))
          countUpdate()
          mock.afterUpdate?.(name, data)
        },
        async remove() { delete table[id] },
        async set({ data }) {
          assert.ok(transactional && name === 'anniversaries')
          writes++
          table[id] = { ...structuredClone(data), _id: id }
        },
      }),
      async add({ data }) {
        assert.ok(!transactional && name === 'anniversaries')
        const _id = `legacy-${++legacyId}`
        table[_id] = { ...structuredClone(data), _id }
        writes++
        return { _id }
      },
      where(filter) {
        let projection
        return {
          orderBy(field, direction) {
            assert.equal(field, '_id')
            assert.equal(direction, 'asc')
            return this
          },
          field(fields) {
            projection = structuredClone(fields)
            return this
          },
          limit: limit => ({
            async get() {
              const matches = row => Object.entries(filter).every(([key, value]) => (
                value?.[greaterThan] === undefined ? row[key] === value : row[key].localeCompare(value[greaterThan]) > 0
              ))
              const page = Object.values(table).filter(matches).sort((a, b) => a._id.localeCompare(b._id)).slice(0, limit)
              const data = projection ? page.map(row => Object.fromEntries(
                Object.entries(row).filter(([field]) => projection[field] === true),
              )) : page
              if (name === 'anniversaries') {
                anniversaryReads.push({ projection, coupleId: filter.coupleId, after: filter._id?.[greaterThan] ?? null,
                  limit, ids: data.map(row => row._id), bytes: Buffer.byteLength(JSON.stringify(data)) })
              }
              return { data: structuredClone(data) }
            },
          }),
        }
      },
    }
  }

  const db = {
    command: { set: value => value, gt: value => ({ [greaterThan]: value }) },
    collection: name => collection(rows, name),
    runTransaction(run) {
      const result = transactions.then(async () => {
        const staged = structuredClone(rows)
        const updates = { anniversaries: 0, couples: 0 }
        const value = await run({ collection(name) {
          return collection(staged, name, true, () => { updates[name]++ })
        } })
        rows = staged
        editWrites += updates.anniversaries
        coupleWrites += updates.couples
        return value
      })
      transactions = result.catch(() => {})
      return result
    },
  }
  const cloud = {
    init() {}, database: () => db, getWXContext: () => ({ OPENID: openid }),
    openapi: { security: { msgSecCheck: input => mock.moderate(input) } },
  }

  function evaluate(code, modules, globals) {
    const exports = {}
    vm.runInNewContext(code, {
      exports, Error, console, clearTimeout,
      setTimeout: (fn, ms) => setTimeout(fn, ms === 400 ? 0 : ms),
      Date: class extends Date {
        constructor(...args) { super(...(args.length ? args : [clock])) }
        static now() { return ++clock }
      },
      require: id => {
        assert.ok(Object.hasOwn(modules, id), `Unexpected module: ${id}`)
        return modules[id]
      },
      ...globals,
    })
    return exports
  }

  // Simulate a deployed switch that predates the new action, using the real default handler.
  const onceRoute = /^      case 'addAnniversaryOnce':\r?\n        data = await addAnniversary\(openid, payload, true\)\r?\n        break\r?\n/m
  const editRoute = /^      case 'updateAnniversary':\r?\n        data = await updateAnniversary\(openid, payload\)\r?\n        break\r?\n/m
  const editOnceRoute = /^      case 'updateAnniversaryOnce':\r?\n        data = await updateAnniversary\(openid, payload, true\)\r?\n        break\r?\n/m
  let serverCode = sources.server
  if (oldCloud || oldEditCloud) serverCode = serverCode.replace(editOnceRoute, '')
  if (oldEditCloud) {
    // Before the new action, a patch compared each field with its baseline even when it already matched the target.
    const sameTarget = 'if (current[key] === updates[key]) delete updates[key]\n      else '
    assert.ok(serverCode.includes(sameTarget))
    serverCode = serverCode.replace(sameTarget, '')
  }
  if (oldCloud) serverCode = serverCode.replace(onceRoute, '').replace(editRoute, '')
  const server = evaluate(serverCode, {
    'wx-server-sdk': cloud, crypto: require('node:crypto'), https: {}, util: require('node:util'),
    'node:perf_hooks': require('node:perf_hooks'), 'node:url': require('node:url'),
  }, { process: { env: {} } })
  const main = async (event, author = identity.openid) => {
    openid = author
    return structuredClone(await server.main(event))
  }
  function openPage(getIdentity = () => identity) {
    const wx = {
      cloud: { async callFunction({ name, data }) {
        assert.equal(name, 'ours')
        const author = getIdentity().openid
        calls.push(structuredClone(data))
        return { result: await mock.transport(data, event => main(event, author), author) }
      } },
      getStorageSync(key) {
        mock.beforeStorageRead?.(key)
        return structuredClone(deviceStorage.get(key))
      },
      setStorageSync(key, value) {
        mock.beforeStorageWrite?.(key, value)
        deviceStorage.set(key, structuredClone(value))
      },
      removeStorageSync(key) {
        mock.beforeStorageRemove?.(key)
        deviceStorage.delete(key)
      },
      showToast: ({ title }) => toasts.push(title),
      showModal: options => mock.confirmDelete ? mock.confirmDelete(options) : options.success({ confirm: true }),
    }
    const date = evaluate(sources.date, {})
    const api = evaluate(sources.api, {}, { wx })
    const store = evaluate(sources.store, {
      './cloud-api': api, './session': { coupleId: () => getIdentity().coupleId, getSession: getIdentity }, './date': {},
      './upload-cleanup': {}, './media-upload': {}, '../utils/cloud-url-cache': {}, '../utils/async-pool': {},
      '../utils/truncate-text': evaluate(sources.truncateText, {}),
    }, { wx })
    const anniversaryStore = evaluate(sources.anniversaryStore, {
      '../../services/cloud-api': api, '../../services/session': { coupleId: () => getIdentity().coupleId },
    }, { wx })
    let page
    evaluate(sources.page, {
      '../../services/store': store, './anniversary-store': anniversaryStore,
      '../../services/session': {
        getSession: getIdentity,
        captureCoupleWriteSession() {
          const { openid, coupleId } = getIdentity()
          const version = sessionVersion
          return { getCurrent: () => {
            const current = getIdentity()
            return version === sessionVersion && current.status === 'ready' &&
              current.openid === openid && current.coupleId === coupleId ? current : null
          } }
        },
      },
      '../../services/page-boot': { ensureCloudReady: async () => getIdentity().status === 'ready' },
      '../../app': { getAppInstance: () => ({ waitBoot: async () => {} }) },
      '../../services/date': date,
      '../../services/theme': { getThemeStyle: () => '', syncTheme() {} },
      '../../utils/haptics': { lightHaptic() {} }, '../../utils/curated-sheet': loadCuratedSheet(wx),
      '../../utils/partner-note-hints': { readPartnerNoteHints: async () => [] },
      '../../services/moments-list-state': {},
    }, { wx, Page: definition => { page = definition }, setTimeout: () => 1, clearTimeout() {} })
    const definition = page
    const reopen = () => {
      const instance = { ...definition, data: structuredClone(definition.data) }
      instance.setData = patch => Object.assign(instance.data, patch)
      return instance
    }
    return { page: reopen(), api, store, reopen }
  }
  const { page, api, reopen } = openPage()
  const title = value => page.onTitleInput({ detail: { value } })
  const date = value => page.onPickDate({ detail: { value } })
  const fill = () => { page.onToggleAdd(); title(` ${payload.title} `); date(payload.date) }
  return {
    page, mock, main, api, toasts, fill, title, date, openPage, reopen, calls, deviceStorage, anniversaryReads,
    setIdentity(next = {}) {
      const session = { status: 'ready', openid: 'member-a', coupleId: 'space', ...next }
      if (session.status !== identity.status || session.openid !== identity.openid || session.coupleId !== identity.coupleId) {
        sessionVersion++
      }
      identity = session
    },
    advance: ms => { clock += ms },
    seed: record => {
      const seeded = { coupleId: 'space', ...record }
      rows.anniversaries[record._id] = seeded
      rows.couples[seeded.coupleId].anniversaryRevision = `seed-${++seedRevision}`
    },
    dropCollection: () => { delete rows.anniversaries },
    saves: () => calls.filter(call => call.action === once || call.action === legacy),
    records: () => Object.values(rows.anniversaries),
    writes: () => writes,
    editWrites: () => editWrites,
    coupleWrites: () => coupleWrites,
    receipts: () => structuredClone(rows.couples.space.anniversaryEditReceipts || {}),
    seedReceipts: receipts => { rows.couples.space.anniversaryEditReceipts = receipts },
    now: () => clock,
    openPartner: () => openPage(() => ({ status: 'ready', openid: 'member-b', coupleId: 'space' })).page,
  }
}

for (const source of ['确认上次修改', '保存修改', '旧版保存修改']) {
  test(`第47轮：${source}成功后本机清理失败只重试清理`, async t => {
    const f = fixture({ oldEditCloud: source === '旧版保存修改' })
    f.seed({ _id: 'target', title: '原名称', date: payload.date, yearly: true })
    const view = () => render(f.page.data)
    const click = label => tap(f.page, control(f.page, label))
    await f.page.onShow()
    await click('编辑')
    f.title('已经保存的修改')
    if (source === '确认上次修改') {
      f.mock.transport = async (event, send) => {
        const result = await send(event)
        if (event.action === editOnce) throw new Error('模拟回执丢失')
        return result
      }
      await click('保存修改')
      f.mock.transport = (event, send) => send(event)
    }
    f.mock.beforeStorageRemove = () => { throw new Error('模拟本机删除失败') }
    await click(source === '确认上次修改' ? source : '保存修改')
    const saved = structuredClone(f.page.editRecord)
    const writes = f.editWrites()
    const requests = f.calls.filter(call => call.action === editOnce || call.action === 'updateAnniversary')
    assert.equal(writes, 1)
    assert.equal(f.records()[0].version, 1)
    assert.ok(saved.requestId)
    const onceRequests = requests.filter(call => call.action === editOnce)
    assert.ok(onceRequests.every(call => call.payload.requestId === saved.requestId))
    t.diagnostic(`提示=${f.page.data.saveError}；待确认=${f.page.data.editPending}；列表=${f.page.data.list[0].title}；写入=${writes}`)
    assert.match(text(view()), /修改已保存，无法在本机清除草稿，请重试/)
    assert.doesNotMatch(text(view()), /上次修改结果待确认|当前云端无法确认上次修改/)
    assert.equal(button(view(), '刷新后重新编辑'), undefined)
    assert.equal(f.page.data.list[0].title, '已经保存的修改')
    await click('重试清除草稿')
    assert.deepEqual(structuredClone(f.page.editRecord), saved)
    assert.ok([...f.deviceStorage.values()].some(value => value.requestId === saved.requestId))
    f.mock.beforeStorageRemove = undefined
    await click('重试清除草稿')
    assert.equal(f.page.data.editingId, '')
    assert.equal(f.page.editRecord, null)
    assert.equal(f.records()[0].version, 1)
    assert.equal(f.editWrites(), writes)
    assert.deepEqual(f.calls.filter(call => call.action === editOnce || call.action === 'updateAnniversary'), requests)
  })
}

test('第47轮：新增成功后本机清理失败保留原编号并禁止重复添加', async t => {
  const f = fixture()
  const view = () => render(f.page.data)
  const click = label => tap(f.page, control(f.page, label))
  await f.page.onShow()
  await click('添加纪念日')
  f.title('已经添加的纪念日')
  f.mock.beforeStorageRemove = () => { throw new Error('模拟本机删除失败') }
  await click('保存')
  const requests = f.saves()
  const requestId = requests[0].payload.requestId
  assert.ok([...f.deviceStorage.values()].some(value => value.requestId === requestId))
  assert.equal(f.records().length, 1)
  t.diagnostic(`表单展开=${f.page.data.showAdd}；提示=${f.page.data.saveError}；本机原编号仍在；新增写入=${f.writes()}`)
  assert.match(text(view()), /纪念日已添加，无法在本机清除草稿，请重试/)
  assert.ok(nodes(view()).find(node => node.tag === 'wx-textarea').attr.disabled)
  assert.equal(button(view(), '保存'), undefined)
  assert.equal(f.page.data.list[0].title, '已经添加的纪念日')
  await click('重试清除草稿')
  assert.ok([...f.deviceStorage.values()].some(value => value.requestId === requestId))
  f.mock.beforeStorageRemove = undefined
  await click('重试清除草稿')
  assert.equal(f.page.data.showAdd, false)
  assert.ok(![...f.deviceStorage.values()].some(value => value.requestId === requestId))
  assert.equal(f.writes(), 1)
  assert.deepEqual(f.saves(), requests)
})

test('第47轮：重开页面仍可用原编号确认，列表刷新失败时尊重伙伴新版本', async () => {
  const f = fixture()
  f.seed({ _id: 'target', title: '原名称', date: payload.date, yearly: true })
  await f.page.onShow()
  await tap(f.page, control(f.page, '编辑'))
  f.title('我的草稿')
  f.mock.beforeStorageRemove = () => { throw new Error('模拟本机删除失败') }
  await tap(f.page, button(render(f.page.data), '保存修改'))
  const request = f.calls.find(call => call.action === editOnce)
  const partner = f.openPartner()
  await partner.onShow()
  await tap(partner, control(partner, '编辑'))
  partner.onTitleInput({ detail: { value: '伙伴的新名称' } })
  f.mock.beforeStorageRemove = undefined
  await tap(partner, button(render(partner.data), '保存修改'))
  f.page.onUnload()
  const { page } = f.openPage()
  await page.onShow()
  assert.equal(page.data.list[0].title, '伙伴的新名称')
  f.mock.transport = (event, send) => event.action === 'listAnniversaries'
    ? { ok: false, error: '模拟刷新失败' } : send(event)
  await tap(page, button(render(page.data), '确认上次修改'))
  assert.equal(page.data.list[0].title, '伙伴的新名称')
  assert.match(text(render(page.data)), /纪念日列表刷新失败/)
  assert.deepEqual(f.calls.filter(call => call.action === editOnce).at(-1), request)
  assert.equal(f.records()[0].version, 2)
  assert.equal(f.editWrites(), 2)
  assert.equal(page.data.editingId, '')
})

for (const outcome of ['已删除', '仍存在', '回查失败', '业务拒绝']) {
  test(`删除纪念日后核对列表：${outcome}`, async () => {
    const f = fixture()
    f.seed({ _id: 'target', title: '相遇', date: '2024-02-29', yearly: true })
    await f.page.onShow()
    const view = () => render(f.page.data)
    const deleting = () => cardMenuAction(f.page, 'target', 'delete')
    let listOffline = outcome === '回查失败'
    let startRead, finishRead
    const reading = new Promise(resolve => { startRead = resolve })
    const releaseRead = new Promise(resolve => { finishRead = resolve })
    f.mock.transport = async (event, send) => {
      if (event.action === 'deleteAnniversary') {
        if (outcome === '业务拒绝') return { ok: false, error: '无权删除纪念日' }
        if (outcome !== '仍存在') assert.equal((await send(event)).ok, true)
        throw new Error('删除回包丢失')
      }
      if (event.action === 'listAnniversaries' && listOffline) {
        startRead()
        await releaseRead
        throw new Error('列表暂时不可用')
      }
      return send(event)
    }

    const deletion = tap(f.page, deleting())
    if (listOffline) {
      await reading
      assert.equal(deleting().attr.disabled, true)
      await f.page.onDelete({ currentTarget: { dataset: { id: 'target' } } })
      finishRead()
    }
    await deletion
    const actions = () => f.calls.map(call => call.action)
    const attempts = outcome === '业务拒绝' ? 1 : 2 // The shared transport retries idempotent deletion once.
    assert.equal(actions().filter(action => action === 'deleteAnniversary').length, attempts)
    assert.equal(actions().filter(action => action === 'listAnniversaries').length,
      outcome === '业务拒绝' ? 1 : outcome === '回查失败' ? 3 : 2)

    if (outcome === '回查失败') {
      assert.equal(f.records().length, 0)
      assert.match(text(view()), /删除结果待确认/)
      assert.equal(deleting().attr.disabled, true)
      await f.page.onDelete({ currentTarget: { dataset: { id: 'target' } } })
      listOffline = false
      await tap(f.page, button(view(), '重试刷新'))
      assert.doesNotMatch(text(view()), /删除结果待确认/)
      assert.equal(actions().filter(action => action === 'deleteAnniversary').length, attempts)
    }
    const remains = outcome === '仍存在' || outcome === '业务拒绝'
    assert.equal(Boolean(deleting()), remains)
    assert.equal(f.records().length, remains ? 1 : 0)
    assert.deepEqual(f.toasts, outcome === '业务拒绝' ? ['无权删除纪念日'] :
      outcome === '仍存在' ? ['纪念日仍在列表，可重试删除'] : [])
  })
}

for (const leave of ['切换账户', '卸载页面']) {
  test(`删除回查途中${leave}，忽略旧结果`, async () => {
    const f = fixture()
    f.seed({ _id: 'target', title: '待删除的纪念日', date: '2024-02-29' })
    await f.page.onShow()
    let startRead, finishRead
    const reading = new Promise(resolve => { startRead = resolve })
    const releaseRead = new Promise(resolve => { finishRead = resolve })
    f.mock.transport = async (event, send, author) => {
      const result = await send(event)
      if (event.action === 'deleteAnniversary') throw new Error('删除回包丢失')
      if (event.action === 'listAnniversaries' && author === 'member-a') {
        startRead()
        await releaseRead
      }
      return result
    }
    const deletion = tap(f.page, control(f.page, '删除'))
    await reading
    if (leave === '切换账户') {
      f.seed({ _id: 'other', title: '切换后读到的纪念日', date: '2024-03-01' })
      f.setIdentity({ openid: 'member-b' })
      await f.page.onShow()
    } else {
      f.page.onUnload()
      f.page.setData = () => assert.fail('离页后更新了页面')
    }
    finishRead()
    await deletion
    if (leave === '切换账户') {
      assert.deepEqual(Array.from(f.page.data.list, item => item.id), ['other'])
      assert.equal(f.page.data.deleteUnconfirmed, false)
    }
    assert.deepEqual(f.toasts, [])
  })
}

test('标题未失焦时，重新打开新增表单和复制已删除的编辑项都显示最新标题', async () => {
  const f = fixture()
  f.seed({ _id: 'deleted', title: '原名称', date: '2024-02-29', yearly: true })
  const view = { ...f.page.data }
  const setData = f.page.setData
  f.page.setData = patch => {
    Object.assign(view, patch)
    setData(patch)
  }
  await f.page.onShow()

  f.page.onToggleAdd()
  f.title('新的纪念日')
  assert.equal(view.titleDraft, '')
  f.page.onToggleAdd()
  f.page.onToggleAdd()
  assert.equal(view.showAdd, true)
  assert.equal(view.titleDraft, '新的纪念日')
  f.page.onToggleAdd()

  f.page.onEdit({ currentTarget: { dataset: { id: 'deleted' } } })
  f.title('修改后的标题')
  assert.equal(view.titleDraft, '原名称')
  const removed = await f.main({ action: 'deleteAnniversary', payload: { coupleId: 'space', anniversaryId: 'deleted' } }, 'member-b')
  assert.equal(removed.ok, true)
  await f.page.refresh()
  assert.equal(view.editingMissing, true)
  assert.equal(view.titleDraft, '修改后的标题')
})

test('伴侣删除正在编辑的纪念日后，保存立即刷新并保留草稿供复制', async () => {
  const f = fixture()
  f.seed({ _id: 'deleted', title: '相遇', date: '2024-02-29', yearly: true })
  await f.page.onShow()
  const event = { currentTarget: { dataset: { id: 'deleted' } } }
  f.page.onEdit(event)
  f.title('未保存的纪念日名称')
  const removed = await f.main({ action: 'deleteAnniversary', payload: { coupleId: 'space', anniversaryId: 'deleted' } }, 'member-b')
  assert.equal(removed.ok, true)
  await f.page.onSubmitEdit()
  assert.deepEqual(f.calls.map(call => call.action), ['listAnniversaries', editOnce, 'listAnniversaries'])
  assert.equal(f.page.data.editingMissing, true)
  assert.equal(f.page.data.titleDraft, '未保存的纪念日名称')
  assert.equal(f.page.data.list.length, 0)
  f.page.onCancelEdit()
  assert.equal(f.page.data.editingId, '')
})

test('写入成功后丢失回执，自动重试只保留一条，确认后可主动保存同名同日', async () => {
  const f = fixture()
  let receipt
  f.mock.transport = async (event, send) => {
    const response = await send(event)
    if (event.action !== once && event.action !== legacy) return response
    if (!receipt) {
      receipt = response
      throw new Error('写入成功后回执丢失')
    }
    if (f.saves().length === 2) assert.deepEqual(response, receipt)
    return response
  }
  f.fill()
  await Promise.all([f.page.onSubmitAdd(), f.page.onSubmitAdd()])
  const [first, retry] = f.saves()
  assert.equal(f.writes(), 1)
  assert.equal(f.page.data.showAdd, false, '保存应收到重试回执并关闭表单')
  assert.equal(first.action, once)
  assert.deepEqual(retry, first)
  assert.equal(f.page.data.list[0].id, receipt.data.id)
  assert.deepEqual(f.toasts, ['已添加'])

  f.fill()
  await f.page.onSubmitAdd()
  assert.notEqual(f.saves()[2].payload.requestId, first.payload.requestId)
  assert.equal(f.writes(), 2)
  assert.deepEqual(f.records().map(({ title, date }) => ({ title, date })), [
    { title: payload.title, date: payload.date }, { title: payload.title, date: payload.date },
  ])
  assert.equal(new Set(Array.from(f.page.data.list, item => item.id)).size, 2)
})

test('页面关闭后收到成功回执，不更新已关闭页面或留下待确认保存', async () => {
  const f = fixture()
  let releaseReceipt, notifyWrite
  const written = new Promise(resolve => { notifyWrite = resolve })
  const holdReceipt = new Promise(resolve => { releaseReceipt = resolve })
  f.mock.transport = async (event, send) => {
    const response = await send(event)
    if (event.action === once) {
      notifyWrite()
      await holdReceipt
    }
    return response
  }
  f.fill()
  const adding = f.page.onSubmitAdd()
  await written
  f.page.onUnload()
  f.page.setData = () => assert.fail('Unloaded page was updated')
  releaseReceipt()
  await adding
  assert.equal(f.writes(), 1)
  assert.equal(f.saves().length, 1)
  assert.equal(f.page.pendingAdd, null)
  assert.deepEqual(f.toasts, [])
})

test('自动重试也无回执时，收起、刷新及改回原值后仍可用原请求号确认', async () => {
  const f = fixture()
  f.mock.transport = async (event, send) => {
    const response = await send(event)
    if (event.action === once || event.action === legacy) throw new Error('回执丢失')
    return response
  }
  f.fill()
  await f.page.onSubmitAdd()
  const unconfirmed = f.page.data.saveUnconfirmed
  const attempts = f.saves().length
  assert.equal(f.writes(), 1)
  f.mock.transport = (event, send) => send(event)
  f.page.onToggleAdd()
  await f.page.onShow()
  assert.equal(f.page.data.list.length, 1)
  f.page.onToggleAdd()
  const reopened = { title: f.page.data.titleDraft.trim(), date: f.page.data.dateDraft }
  f.title('临时修改')
  f.date('2026-11-21')
  f.title(payload.title)
  f.date(payload.date)
  await f.page.onSubmitAdd()
  assert.equal(f.writes(), 1, '再次提交原内容不应重复写入')
  assert.equal(unconfirmed, true)
  assert.equal(attempts, 2)
  assert.deepEqual(reopened, { title: payload.title, date: payload.date })
  assert.equal(f.saves().length, 3)
  for (const call of f.saves()) assert.deepEqual(call, f.saves()[0])
  assert.equal(f.page.data.list.length, 1)
  assert.equal(f.page.data.saveUnconfirmed, false)
  assert.equal(f.toasts.at(-1), '已添加')
})

test('缺少有效回执时保留表单，提交不同日期使用新请求号', async () => {
  const f = fixture()
  f.mock.transport = async (event, send) => {
    const response = await send(event)
    if (event.action === once && f.saves().length === 1) return { ok: true }
    return response
  }
  f.fill()
  await f.page.onSubmitAdd()
  assert.equal(f.page.data.saveUnconfirmed, true)
  assert.equal(f.page.data.showAdd, true)
  assert.equal(f.writes(), 1)
  assert.match(f.toasts.at(-1), /结果未确认/)
  f.date('2026-11-21')
  await f.page.onSubmitAdd()
  assert.notEqual(f.saves()[1].payload.requestId, f.saves()[0].payload.requestId)
  assert.equal(f.writes(), 2)
  assert.deepEqual(f.records().map(row => row.date), [payload.date, '2026-11-21'])
})

test('#1 对方删除已落库的纪念日后，同编号自动或手动确认均退出待确认', async t => {
  for (const manual of [false, true]) await t.test(manual ? '手动确认' : '自动重试', async () => {
    const f = fixture()
    await f.page.onShow()
    let committed
    f.mock.transport = async (event, send) => {
      if (event.action !== once) return send(event)
      if (!committed) {
        committed = (await send(event)).data
        assert.equal((await f.main({ action: 'deleteAnniversary', payload: {
          coupleId: 'space', anniversaryId: committed.id,
        } }, 'member-b')).ok, true)
        throw new Error('回执丢失')
      }
      if (manual) throw new Error('重试仍无回执')
      return send(event)
    }
    f.fill()
    await f.page.onSubmitAdd()
    if (manual) {
      assert.equal(f.page.data.saveUnconfirmed, true)
      f.mock.transport = (event, send) => send(event)
      await f.page.onSubmitAdd()
    }
    assert.equal(f.page.data.saveUnconfirmed, false)
    assert.equal(f.page.pendingAdd, null)
    assert.match(f.toasts.at(-1), /已添加.*被删除/)
    assert.equal(f.page.data.list.length, 0)
    assert.equal(new Set(f.saves().map(event => event.payload.requestId)).size, 1)
    assert.equal(f.deviceStorage.has('OURS_ANNIVERSARY_ADD_V1:["member-a","space"]'), false)
    assert.equal(f.records().filter(row => row.coupleId === 'space').length, 0)
  })
})

test('#38 弹窗按打开时的名称、日期及重复方式确认，对方修改后须刷新再确认', async () => {
  const f = fixture()
  const saved = (await f.main({ action: once, payload })).data
  await f.page.onShow()
  let confirm
  f.mock.confirmDelete = modal => {
    assert.match(modal.content, /2026-11-20/)
    confirm = () => modal.success({ confirm: true })
  }
  const deletion = { currentTarget: { dataset: { id: saved.id } } }
  const deleting = f.page.onDelete(deletion)
  const edited = await f.main({ action: 'updateAnniversary', payload: {
    coupleId: 'space', anniversaryId: saved.id,
    baseline: { title: payload.title, date: payload.date, yearly: true }, changes: { date: '2026-11-21' },
  } }, 'member-b')
  assert.equal(edited.ok, true, edited.error)
  await f.page.refresh()
  f.mock.transport = (event, send) => {
    if (event.action === 'listAnniversaries') throw new Error('刷新暂时失败')
    return send(event)
  }
  confirm()
  await deleting
  const sent = f.calls.find(call => call.action === 'deleteAnniversary')
  assert.deepEqual(sent.payload.expected, { title: payload.title, date: payload.date, yearly: true, remind: true, version: 1 })
  assert.match(f.toasts.at(-1), /已被修改.*重新确认删除/)
  assert.equal(f.page.data.deleteUnconfirmed, false)
  assert.equal(f.page.data.deleteNeedsRefresh, true)
  delete f.mock.confirmDelete
  await f.page.onDelete(deletion)
  assert.equal(f.calls.filter(call => call.action === 'deleteAnniversary').length, 1)
  f.mock.transport = (event, send) => send(event)
  await f.page.refresh()
  assert.equal(f.page.data.list[0].date, '2026-11-21')
  assert.equal(f.page.data.deleteNeedsRefresh, false)
  await f.page.onDelete(deletion)
  assert.equal(f.page.data.list.length, 0)
})

test('#38 日期 A→B→A 后，旧弹窗仍需重新确认删除', async t => {
  for (const cached of [false, true]) await t.test(cached ? '旧缓存缺版本' : '云端新增记录', async () => {
    const f = fixture()
    const original = { title: payload.title, date: payload.date, yearly: true, remind: true }
    let id = 'historical'
    if (cached) {
      f.seed({ _id: id, ...original })
      f.deviceStorage.set('OURS_ANNIVERSARY_LIST_V1:["member-a","space"]', {
        list: [{ id, ...original }], updatedAt: f.now(),
      })
      f.mock.transport = () => { throw new Error('首次刷新暂时失败') }
    } else {
      id = (await f.main({ action: once, payload })).data.id
    }
    await f.page.onShow()
    let confirm
    f.mock.confirmDelete = modal => { confirm = () => modal.success({ confirm: true }) }
    const deleting = f.page.onDelete(eventFor(id))
    assert.ok(confirm)
    f.mock.transport = (event, send) => send(event)

    const initialVersion = cached ? 0 : 1
    let baseline = original
    let version = initialVersion
    for (const date of ['2026-11-21', original.date]) {
      const edited = await f.main({ action: 'updateAnniversary', payload: {
        coupleId: 'space', anniversaryId: id, baseline, changes: { date },
      } }, 'member-b')
      assert.equal(edited.ok, true, edited.error)
      version++
      assert.equal(edited.data.version, version)
      baseline = { ...baseline, date }
    }
    await f.page.refresh()
    const { title, date, yearly, remind, version: refreshedVersion } = f.page.data.list[0]
    assert.deepEqual({ title, date, yearly, remind }, original)
    assert.equal(refreshedVersion, version)
    confirm()
    await deleting
    assert.match(f.toasts.at(-1) || '', /已被修改.*重新确认删除/)
    assert.deepEqual(listIds(f.page), [id])
    assert.equal(f.records()[0].version, version)
    assert.equal(f.page.data.deleteNeedsRefresh, false)

    delete f.mock.confirmDelete
    await f.page.onDelete(eventFor(id))
    assert.deepEqual(listIds(f.page), [])
    assert.deepEqual(f.calls.filter(call => call.action === 'deleteAnniversary').map(call => call.payload.expected), [
      { ...original, version: initialVersion }, { ...original, version },
    ])
  })
})

test('旧删除调用方仍可只传展示字段或不传快照', async () => {
  const f = fixture()
  const row = { title: payload.title, date: payload.date, yearly: true, remind: true, version: 3 }
  f.seed({ _id: 'target', ...row })
  const remove = expected => f.main({ action: 'deleteAnniversary', payload: {
    coupleId: 'space', anniversaryId: 'target', ...(expected && { expected }),
  } })
  const expected = { title: row.title, date: row.date, yearly: row.yearly, remind: row.remind }
  assert.equal((await remove({ ...expected, date: '2026-11-21' })).anniversaryDeleteConflict, true)
  assert.match((await remove({ ...expected, version: -1 })).error, /删除确认无效/)
  assert.equal((await remove(expected)).ok, true)
  assert.deepEqual(f.records(), [])
  f.seed({ _id: 'target', ...row })
  assert.equal((await remove()).ok, true)
  assert.deepEqual(f.records(), [])
})

test('列表和新增、编辑回包缺少版本时仍能显示记录', async () => {
  const f = fixture()
  let listOffline = false
  f.mock.transport = async (event, send) => {
    if (event.action === 'listAnniversaries' && listOffline) throw new Error('列表暂时不可用')
    const reply = await send(event)
    if (event.action === once && reply.data) delete reply.data.version
    if (event.action === editOnce && reply.data?.saved) delete reply.data.saved.version
    if (event.action === 'listAnniversaries') for (const item of reply.data) delete item.version
    return reply
  }
  await f.page.onShow()
  listOffline = true
  f.fill()
  await f.page.onSubmitAdd()
  const [item] = f.page.data.list
  assert.equal(item.title, payload.title)
  assert.equal(item.version, 0)
  f.page.onEdit(eventFor(item.id))
  f.title('更新后的名称')
  await f.page.onSubmitEdit()
  assert.equal(f.page.data.list[0].title, '更新后的名称')
  assert.equal(f.page.data.list[0].version, 0)
  listOffline = false
  const refreshed = await f.page.refresh()
  assert.equal(refreshed[0].version, undefined)
  assert.equal(f.page.data.list[0].version, 0)
})

test('#39 明确审核拒绝使新增与编辑立即可修改，曾有不明回执时仍保留原编号', async () => {
  const f = fixture()
  await f.page.onShow()
  f.fill()
  f.mock.moderate = async () => ({ result: { suggest: 'risky' } })
  await f.page.onSubmitAdd()
  assert.equal(f.page.data.saveUnconfirmed, false)
  assert.equal(f.page.pendingAdd, null)
  assert.equal(f.page.data.titleDraft.trim(), payload.title)
  assert.match(f.page.data.saveError, /名称含有不合适/)
  f.mock.transport = async (event, send) => {
    if (event.action === once) throw new Error('不明回执')
    return send(event)
  }
  await f.page.onSubmitAdd()
  const original = f.page.pendingAdd.requestId
  f.mock.transport = (event, send) => send(event)
  await f.page.onSubmitAdd()
  assert.equal(f.page.data.saveUnconfirmed, true)
  assert.equal(f.page.pendingAdd.requestId, original)

  const editing = fixture()
  editing.seed({ _id: 'existing', title: '原名', date: payload.date, yearly: true })
  await editing.page.onShow()
  editing.page.onEdit({ currentTarget: { dataset: { id: 'existing' } } })
  editing.title('待审核名称')
  editing.mock.moderate = async () => ({ result: { suggest: 'risky' } })
  await editing.page.onSubmitEdit()
  assert.equal(editing.page.data.editPending, '')
  assert.equal(editing.page.data.titleDraft, '待审核名称')
  assert.match(editing.page.data.saveError, /名称含有不合适/)
  assert.equal(editing.page.editRecord.mode, 'draft')
})

test('并发请求只写一次，原回执可重放，请求号按成员隔离', { timeout: 3000 }, async () => {
  const f = fixture()
  let reached = 0
  let release
  const bothReachedModeration = new Promise(resolve => { release = resolve })
  f.mock.moderate = async () => {
    if (++reached === 2) release()
    await bothReachedModeration
    return { result: { suggest: 'pass' } }
  }
  const event = { action: once, payload }
  const [a, b] = await Promise.all([f.main(event), f.main(event)])
  assert.equal(a.ok, true)
  assert.deepEqual(b, a)
  assert.equal(f.writes(), 1)
  f.mock.moderate = async () => { throw new Error('重放不应再审核') }
  assert.deepEqual(await f.main(event), a)
  for (const change of [{ title: '其他名称' }, { date: '2026-11-21' }, { yearly: false }, { remind: false }]) {
    const conflict = await f.main({ action: once, payload: { ...payload, ...change } })
    assert.equal(conflict.ok, false)
    assert.match(conflict.error, /请求编号.*不匹配/)
  }
  assert.equal(f.writes(), 1)
  f.mock.moderate = async () => ({ result: { suggest: 'pass' } })
  const partner = await f.main(event, 'member-b')
  assert.equal(partner.ok, true)
  assert.notEqual(partner.data.id, a.data.id)
  assert.equal(f.writes(), 2)
})

test('旧 action 保留独立新增，两个 action 都检查空间权限，新 action 检查编号和内容', async () => {
  const f = fixture()
  const { requestId, ...input } = payload
  const supplied = await f.main({ action: legacy, payload })
  const oldClient = await f.main({ action: legacy, payload: input })
  assert.equal(supplied.ok, true)
  assert.equal(oldClient.ok, true)
  assert.notEqual(supplied.data.id, oldClient.data.id)
  assert.equal(oldClient.data.version, 1)
  assert.equal(oldClient.data.yearly, true)
  assert.equal(oldClient.data.remind, true)
  for (const action of [legacy, once]) {
    for (const [author, coupleId, message] of [
      ['', 'space', /openid/], ['outsider', 'space', /无权访问/],
      ['member-a', 'suspended', /暂停/], ['member-a', 'expired', /过期/],
    ]) {
      const denied = await f.main({ action, payload: { ...payload, coupleId } }, author)
      assert.equal(denied.ok, false)
      assert.match(denied.error, message)
    }
  }
  for (const [patch, message] of [
    [{ requestId: undefined }, /请求编号/], [{ requestId: 'bad!' }, /请求编号/],
    [{ title: ' ' }, /名称/], [{ date: '2026-02-30' }, /日期/],
  ]) {
    const invalid = await f.main({ action: once, payload: { ...payload, ...patch } })
    assert.equal(invalid.ok, false)
    assert.match(invalid.error, message)
  }
  f.mock.moderate = async () => ({ result: { suggest: 'risky' } })
  const moderated = await f.main({ action: once, payload })
  assert.equal(moderated.ok, false)
  assert.match(moderated.error, /含有不合适的信息/)
  assert.equal(f.writes(), 2)

  f.mock.moderate = async () => ({ result: { suggest: 'pass' } })
  f.mock.transport = async (event, send) => {
    await send(event)
    throw new Error('旧 action 回执丢失')
  }
  await assert.rejects(f.api.callOurs(legacy, input), /旧 action 回执丢失/)
  assert.equal(f.saves().length, 1)
  assert.equal(f.writes(), 3)
})

test('新前端遇旧云函数显示错误并保留草稿，重试始终只发新 action', async () => {
  const f = fixture({ oldCloud: true })
  f.fill()
  await f.page.onSubmitAdd()
  assert.equal(f.writes(), 0)
  assert.equal(f.page.data.showAdd, true)
  assert.equal(f.page.data.titleDraft.trim(), payload.title)
  assert.match(f.toasts.at(-1), /云端暂不支持/)
  await f.page.onSubmitAdd()
  assert.equal(f.writes(), 0)
  assert.equal(f.saves().length, 2)
  assert.equal(f.saves()[0].action, once)
  assert.deepEqual(f.saves()[1], f.saves()[0])
})

const eventFor = id => ({ currentTarget: { dataset: { id } } })
const listIds = page => Array.from(page.data.list, item => item.id)
const anniversaryMarkup = read('miniprogram/subpages/anniversaries/anniversaries.wxml')

test('#87 离线重开显示最近成功列表及时间，按账号和空间隔离', async () => {
  const f = fixture()
  f.seed({ _id: 'recent', title: '最近列表', date: payload.date })
  await f.page.onShow()
  assert.deepEqual(listIds(f.page), ['recent'])
  f.page.onUnload()
  f.mock.transport = () => { throw new Error('断网') }
  const { page } = f.openPage()
  const opening = page.onShow()
  assert.deepEqual(listIds(page), ['recent'], '云端回包前应已恢复快照')
  await opening
  assert.match(page.data.loadError, /断网/)
  assert.equal(page.data.listUpdatedAt, '2026-11-20 12:00')
  assert.match(anniversaryMarkup, /上次更新 {{listUpdatedAt}}/)
  f.setIdentity({ openid: 'member-b' })
  await page.onShow()
  assert.deepEqual(listIds(page), [])
  assert.equal(page.data.listUpdatedAt, '')
  f.setIdentity({ coupleId: 'other' })
  await page.onShow()
  assert.deepEqual(listIds(page), [])
  f.setIdentity({ status: 'revoked' })
  await page.onShow()
  assert.deepEqual(listIds(page), [])
  f.setIdentity()
  await page.onShow()
  assert.deepEqual(listIds(page), ['recent'])
})

test('#87 旧身份的迟到列表不能显示或写入另一身份的缓存', async () => {
  const f = fixture()
  f.seed({ _id: 'owner-row', title: '只在原空间', date: payload.date })
  let arrived, release
  const started = new Promise(resolve => { arrived = resolve })
  const hold = new Promise(resolve => { release = resolve })
  f.mock.transport = async (event, send) => {
    const result = await send(event)
    if (event.action === 'listAnniversaries' && event.payload.coupleId === 'space') {
      arrived()
      await hold
    }
    return result
  }
  const opening = f.page.onShow()
  await started
  f.setIdentity({ coupleId: 'other' })
  await f.page.onShow()
  release()
  await opening
  assert.deepEqual(listIds(f.page), [])
  assert.equal(f.deviceStorage.size, 1)
  assert.deepEqual(Array.from(f.deviceStorage.values())[0].list, [])
})

const homeAnniversary = { action: 'getNextAnniversary', payload: { coupleId: 'space' } }

for (const count of [12, 100, 101, 205]) {
  test(`第157轮：首页纪念日投影保留 ${count} 条记录的分页和结果`, async t => {
    const f = fixture()
    const rows = Array.from({ length: count }, (_, i) => ({
      _id: `ann-${String(i).padStart(3, '0')}`,
      title: `纪念日${i}`,
      date: i === count - 1 ? '2026-11-21' : '2026-12-01',
      yearly: i % 2 === 0,
      remind: true,
      createdAt: Date.parse('2026-11-20T04:00:00Z') + i,
      version: 1,
      ...(i % 3 === 0 ? { addRequestFingerprint: 'a'.repeat(64) } : {}),
    }))
    for (const row of [...rows].reverse()) f.seed(row)
    f.seed({ _id: 'other-space', coupleId: 'other', title: '另一空间的今天', date: '2026-11-20' })

    const result = await f.main(homeAnniversary)
    const { _id: id, title, date } = rows.at(-1)
    assert.deepEqual(result, { ok: true, data: { id, title, date, daysLeft: 1, label: '还有 1 天' } })
    const expectedReads = []
    for (let offset = 0; offset <= count; offset += 100) {
      expectedReads.push({ coupleId: 'space', after: rows[offset - 1]?._id ?? null, limit: 100,
        ids: rows.slice(offset, offset + 100).map(row => row._id) })
    }
    assert.deepEqual(f.anniversaryReads.map(({ coupleId, after, limit, ids }) => ({ coupleId, after, limit, ids })), expectedReads)
    const pageSizes = f.anniversaryReads.map(read => read.ids.length)
    const pageBytes = f.anniversaryReads.map(read => read.bytes)
    t.diagnostic(`查询 ${pageSizes.length} 次，分页 ${pageSizes.join('/')} 条，JSON ${pageBytes.join('+')} = ${pageBytes.reduce((sum, bytes) => sum + bytes, 0)} B，结果 ${id}`)
    for (const read of f.anniversaryReads) {
      assert.deepEqual(read.projection, { title: true, date: true, yearly: true, _id: true })
    }
  })
}

test('第157轮：首页纪念日兼容旧记录、同天排序和北京时间闰日午夜', async () => {
  const f = fixture({ start: '2028-02-29T23:59:59+08:00' })
  const midnight = Date.parse('2028-03-01T00:00:00+08:00')
  f.advance(midnight - f.now() - 1)
  f.seed({ _id: 'a-invalid', title: '无效日期', date: '2027-02-29' })
  f.seed({ _id: 'b-missing', title: '缺日期' })
  f.seed({ _id: 'c-past', title: '一次性闰日', date: '2012-02-29', yearly: false })
  assert.deepEqual(await f.main(homeAnniversary), { ok: true, data: null })

  f.seed({ _id: 'd-later-date', title: '较晚的原始日期', date: '2024-02-29', yearly: true })
  f.seed({ _id: 'f-same-date', title: '同原始日期', date: '2016-02-29', yearly: true })
  f.seed({ _id: 'e-legacy', title: '旧闰日记录', date: '2016-02-29' })
  const expected = { id: 'e-legacy', title: '旧闰日记录', date: '2016-02-29' }
  assert.deepEqual(await f.main(homeAnniversary), { ok: true, data: { ...expected, daysLeft: 0, label: '就是今天' } })
  f.advance(1)
  assert.deepEqual(await f.main(homeAnniversary), { ok: true, data: { ...expected, daysLeft: 364, label: '还有 364 天' } })
})

test('#88 坏日期在真实列表页标记，云端首页入口只选有效候选', async () => {
  const f = fixture()
  for (const [id, date] of [['bad-day', '2026-02-29'], ['bad-shape', '2026-1-02'], ['bad-tail', '2026-11-20\n']]) {
    f.seed({ _id: id, title: id, date })
  }
  const event = action => ({ action, payload: { coupleId: 'space' } })
  assert.deepEqual(await f.main(event('getNextAnniversary')), { ok: true, data: null })
  f.seed({ _id: 'valid', title: '明天', date: '2026-11-21', yearly: false })
  const next = await f.main(event('getNextAnniversary'))
  assert.equal(next.data.id, 'valid')
  assert.equal(next.data.daysLeft, 1)
  const listed = await f.main(event('listAnniversaries'))
  assert.ok(listed.data.filter(row => row.id.startsWith('bad')).every(row => row.daysLeft === null))
  await f.page.onShow()
  assert.equal(f.page.data.list[0].id, 'valid')
  assert.equal(f.page.data.list.filter(row => row.label === '日期无效').length, 3)
  assert.ok(f.page.data.list.every(row => row.label !== '就是今天'))
  const { store } = f.openPage()
  f.mock.transport = () => ({ ok: true, data: { id: 'old-cloud-invalid', date: '2026-02-29', daysLeft: 0 } })
  assert.equal(await store.getNextAnniversary(), null, '旧云端错误倒计时不得进入首页')
})

test('#89 缺集合的列表和首页为空，写入口都明确反馈，其他读错误照常返回', async () => {
  const f = fixture()
  f.dropCollection()
  assert.deepEqual(await f.main({ action: 'listAnniversaries', payload }), { ok: true, data: [] })
  assert.deepEqual(await f.main({ action: 'getNextAnniversary', payload }), { ok: true, data: null })
  for (const action of [once, legacy, 'updateAnniversary', 'deleteAnniversary']) {
    const result = await f.main({ action, payload: { ...payload, anniversaryId: 'existing', yearly: true } })
    assert.equal(result.ok, false, action)
    assert.match(result.error, /创建 anniversaries 集合/, action)
  }
  await f.page.onShow()
  assert.equal(f.page.data.empty, true)
  assert.equal(f.page.data.loadError, '')
  f.fill()
  await f.page.onSubmitAdd()
  assert.match(f.page.data.saveError, /创建 anniversaries 集合/)
  assert.equal(f.page.data.saveUnconfirmed, false)
  assert.equal(f.page.data.showAdd, true)
  assert.equal(Array.from(f.deviceStorage.keys()).some(key => key.includes('_ADD_')), false)
  const denied = await f.main({ action: 'listAnniversaries', payload }, 'outsider')
  assert.equal(denied.ok, false)
  assert.match(denied.error, /无权访问/)
})

test('#90 弱网失去回执后冷重开，原账号空间恢复原文及请求号并只写一次', async () => {
  const f = fixture()
  f.mock.transport = async (event, send) => {
    const result = await send(event)
    if (event.action === once) throw new Error('回执丢失')
    return result
  }
  f.fill()
  f.page.onPickRepeat({ detail: { value: '1' } })
  await f.page.onSubmitAdd()
  assert.equal(f.writes(), 1)
  assert.equal(f.saves().length, 2)
  f.page.onUnload()
  f.mock.transport = () => { throw new Error('断网') }
  const { page } = f.openPage()
  for (const identity of [{ openid: 'member-b' }, { coupleId: 'other' }]) {
    f.setIdentity(identity)
    await page.onShow()
    assert.equal(page.data.titleDraft, '')
    assert.equal(page.data.saveUnconfirmed, false)
  }
  f.setIdentity()
  await page.onShow()
  assert.equal(page.data.titleDraft, ` ${payload.title} `)
  assert.equal(page.data.dateDraft, payload.date)
  assert.equal(page.data.yearlyDraft, false)
  assert.equal(page.data.showAdd, true)
  assert.equal(page.data.saveUnconfirmed, true)
  f.mock.transport = (event, send) => send(event)
  await page.onSubmitAdd()
  assert.deepEqual(f.saves()[2], f.saves()[0])
  assert.equal(f.writes(), 1)
  assert.equal(page.data.saveUnconfirmed, false)
  assert.equal(Array.from(f.deviceStorage.keys()).some(key => key.includes('_ADD_')), false)
})

test('#91 原地编辑保留旧 ID 和提醒，切换重复方式后首页重新计算，旧请求仍可重放', async () => {
  const f = fixture()
  f.seed({ _id: 'legacy', title: '旧记录', date: '2020-11-20', remind: true, createdAt: 123, extra: '原值' })
  await f.page.onShow()
  assert.match(anniversaryMarkup, /editingId === item.id/)
  assert.match(anniversaryMarkup, /bindtap="onSubmitEdit"/)
  assert.match(anniversaryMarkup, /bindchange="onPickRepeat"/)
  f.page.onEdit(eventFor('legacy'))
  assert.equal(f.page.data.yearlyDraft, true)
  f.title(' 修改后 ')
  f.date('2020-11-21')
  f.page.onPickRepeat({ detail: { value: '1' } })
  await f.page.onSubmitEdit()
  assert.deepEqual(listIds(f.page), ['legacy'])
  assert.equal(f.page.data.list[0].yearly, false)
  assert.match(f.page.data.list[0].label, /已过去/)
  assert.deepEqual(f.records()[0], {
    _id: 'legacy', coupleId: 'space', title: '修改后', date: '2020-11-21', remind: true, createdAt: 123, extra: '原值', yearly: false, version: 1,
  })
  assert.equal((await f.main({ action: 'getNextAnniversary', payload })).data, null)
  f.page.onEdit(eventFor('legacy'))
  f.page.onPickRepeat({ detail: { value: '0' } })
  await f.page.onSubmitEdit()
  assert.equal((await f.main({ action: 'getNextAnniversary', payload })).data.id, 'legacy')
  const created = await f.main({ action: once, payload })
  assert.equal(created.data.version, 1)
  const edit = { action: 'updateAnniversary', payload: { ...payload, anniversaryId: created.data.id, title: '后来修改', yearly: false } }
  const edited = await f.main(edit, 'member-b')
  assert.equal(edited.ok, true)
  assert.equal(edited.data.id, created.data.id)
  assert.equal(edited.data.createdAt, created.data.createdAt)
  assert.equal(edited.data.version, 2)
  const writes = f.editWrites()
  assert.deepEqual(await f.main(edit, 'member-b'), edited)
  assert.equal(f.editWrites(), writes)
  const replay = await f.main({ action: once, payload })
  assert.equal(replay.data.title, '后来修改')
  assert.equal(replay.data.version, 2)
  assert.equal(f.writes(), 1)
  const other = await f.main({ ...edit, payload: { ...edit.payload, coupleId: 'other' } })
  assert.match(other.error, /纪念日不存在/)
})

test('纪念日事务合并不相交字段，同字段冲突可原地查看当前值并继续保存', async () => {
  const f = fixture()
  f.seed({ _id: 'legacy', title: '旧名称', date: '坏日期', remind: true })
  await f.page.onShow()
  f.page.onEdit(eventFor('legacy'))
  const baseline = { title: '旧名称', date: '坏日期', yearly: true }
  const edit = changes => f.main({
    action: 'updateAnniversary', payload: { coupleId: 'space', anniversaryId: 'legacy', baseline, changes },
  }, 'member-b')
  assert.equal((await edit({ date: '2020-11-21', yearly: false })).ok, true)
  f.title('我的名称')
  await f.page.onSubmitEdit()
  const request = f.calls.find(call => call.action === editOnce)
  assert.match(request.payload.requestId, /^\d{13}_/)
  const { requestId, ...patch } = request.payload
  assert.deepEqual(patch, { coupleId: 'space', anniversaryId: 'legacy', baseline, changes: { title: '我的名称' } })
  assert.deepEqual(f.records()[0], {
    _id: 'legacy', coupleId: 'space', title: '我的名称', date: '2020-11-21', yearly: false, remind: true, version: 2,
  })

  f.page.onEdit(eventFor('legacy'))
  f.title(' 另一个草稿 ')
  const latest = { title: '我的名称', date: '2020-11-21', yearly: false }
  const partnerChanges = { title: '对方的名称', date: '2020-11-22' }
  const partnerEdit = (baseline, changes) => f.main({ action: 'updateAnniversary', payload: {
    coupleId: 'space', anniversaryId: 'legacy', baseline, changes,
  } }, 'member-b')
  assert.equal((await partnerEdit(latest, partnerChanges)).ok, true)
  f.page.onPickRepeat({ detail: { value: '0' } })
  await f.page.onSubmitEdit()
  assert.match(f.page.data.editConflict, /名称已被修改/)
  assert.equal(f.page.data.editingId, 'legacy')
  assert.equal(f.page.data.titleDraft, ' 另一个草稿 ')
  assert.equal(f.page.data.dateDraft, latest.date)
  assert.equal(f.page.data.yearlyDraft, true)
  assert.deepEqual(structuredClone(f.page.data.editCurrent), { ...latest, ...partnerChanges })
  assert.equal(f.records()[0].title, partnerChanges.title)
  assert.equal(f.records()[0].yearly, false, '冲突时整次修改保持原状')
  assert.match(anniversaryMarkup, /{{editCurrent\.title\s*\|\|/)
  assert.match(anniversaryMarkup, /{{editCurrent\.date\s*\|\|/)
  assert.match(anniversaryMarkup, /{{editCurrent\.yearly\s*\?/)
  const continueEdit = anniversaryMarkup.match(/bindtap="(\w+)"[^>]*>保留我的修改，继续编辑<\/button>/)?.[1]
  assert.ok(continueEdit)
  assert.match(anniversaryMarkup, /disabled="{{submitting \|\| !!editConflict}}" bindtap="onSubmitEdit"/)

  const callCount = f.calls.length
  await f.page.onSubmitEdit()
  f.page[continueEdit]()
  assert.equal(f.calls.length, callCount, '确认继续只更新当前表单')
  assert.equal(f.page.data.titleDraft, ' 另一个草稿 ')
  assert.equal(f.page.data.dateDraft, partnerChanges.date)
  assert.equal(f.page.data.yearlyDraft, true)
  assert.equal(f.page.data.editConflict, '')

  const reviewed = { ...latest, ...partnerChanges }
  assert.equal((await partnerEdit(reviewed, { title: '对方再次修改' })).ok, true)
  const send = f.mock.transport
  f.mock.transport = (event, forward) => {
    if (event.action === 'listAnniversaries') throw new Error('模拟断网')
    return send(event, forward)
  }
  await f.page.onSubmitEdit()
  assert.match(f.page.data.editConflict, /名称已被修改/)
  assert.match(f.page.data.loadError, /模拟断网/)
  assert.equal(f.page.data.editCurrent, null, '读取失败不能把旧列表当作当前值')
  f.page.onContinueEdit()
  assert.match(f.page.data.editConflict, /名称已被修改/)
  assert.equal(f.page.data.titleDraft, ' 另一个草稿 ')
  f.mock.transport = send
  const retryCurrent = anniversaryMarkup.match(/bindtap="(\w+)"[^>]*>重试获取当前值<\/button>/)?.[1]
  assert.ok(retryCurrent)
  await f.page[retryCurrent]()
  assert.equal(f.page.data.editCurrent.title, '对方再次修改')
  assert.equal(f.records()[0].yearly, false)
  f.page.onContinueEdit()
  await f.page.onSubmitEdit()
  const resumed = f.calls.filter(call => call.action === editOnce).at(-1)
  assert.deepEqual(resumed.payload.baseline, { ...reviewed, title: '对方再次修改' })
  assert.deepEqual(resumed.payload.changes, { title: '另一个草稿', yearly: true })
  assert.equal(f.page.data.editingId, '')
  assert.deepEqual(f.records()[0], {
    _id: 'legacy', coupleId: 'space', title: '另一个草稿', date: partnerChanges.date, yearly: true, remind: true, version: 5,
  })
  assert.equal((await edit({ remind: false })).ok, false, '补丁不能写入提醒字段')
})

test('冲突恢复跨午夜：前台新列表保留伴侣字段，迟到的编辑回执和旧列表不回退草稿或缓存', { timeout: 3000 }, async () => {
  const f = fixture({ start: '2026-11-20T15:59:58Z' })
  const id = 'first'
  const original = { title: '原名称', date: payload.date, yearly: true }
  const partnerEdit = (baseline, changes) => f.main({
    action: 'updateAnniversary', payload: { coupleId: 'space', anniversaryId: id, baseline, changes },
  }, 'member-b')
  f.seed({ _id: id, ...original, remind: true })
  f.seed({ _id: 'second', title: '另一条', date: payload.date, yearly: false })
  await f.page.onShow()
  f.page.onToggleAdd()
  f.title('未提交的新增')
  f.page.onEdit(eventFor(id))
  f.title('我的名称')
  const reviewed = { ...original, title: '伴侣名称', date: '2026-11-21' }
  assert.equal((await partnerEdit(original, { title: reviewed.title, date: reviewed.date })).ok, true)
  await f.page.onSubmitEdit()
  assert.deepEqual(structuredClone(f.page.data.editCurrent), reviewed)
  f.page.onContinueEdit()
  assert.equal(f.page.data.dateDraft, reviewed.date)

  let markSaved, releaseSave, markRead, releaseRead
  const saved = new Promise(resolve => { markSaved = resolve })
  const oldRead = new Promise(resolve => { markRead = resolve })
  let holdRead = true
  let offline = false
  f.mock.transport = async (event, send) => {
    if (offline && event.action === 'listAnniversaries') throw new Error('模拟断网')
    const reply = await send(event)
    if (event.action === editOnce) {
      await new Promise(resolve => { releaseSave = resolve; markSaved(reply) })
    } else if (event.action === 'listAnniversaries' && holdRead) {
      holdRead = false
      await new Promise(resolve => { releaseRead = resolve; markRead(reply) })
    }
    return reply
  }
  const saving = f.page.onSubmitEdit()
  const receipt = await saved
  assert.equal(receipt.ok, true)
  assert.deepEqual(f.calls.filter(call => call.action === editOnce).at(-1).payload.changes, { title: '我的名称' })
  const staleRefresh = f.page.refresh()
  assert.equal((await oldRead).data.find(row => row.id === id).date, reviewed.date)
  const partnerFields = { date: '2026-11-22', yearly: false }
  assert.equal((await partnerEdit(receipt.data.saved, partnerFields)).ok, true)
  f.page.onHide()
  f.advance(2000)
  await f.page.onShow()
  const assertCurrent = page => {
    const row = page.data.list.find(item => item.id === id)
    assert.equal(row.title, '我的名称')
    assert.equal(row.date, partnerFields.date)
    assert.equal(row.yearly, partnerFields.yearly)
    assert.equal(row.label, '就是明天')
  }
  assertCurrent(f.page)
  offline = true
  releaseSave()
  await saving
  assert.equal(f.page.data.showAdd, true)
  assert.equal(f.page.data.titleDraft, '未提交的新增')
  assert.equal(f.page.data.dateDraft, '2026-11-21')
  f.page.onEdit(eventFor('second'))
  f.title('下一条的草稿')
  releaseRead()
  await staleRefresh
  assert.equal(f.page.data.editingId, 'second')
  assert.equal(f.page.data.titleDraft, '下一条的草稿')
  assert.match(f.page.data.loadError, /模拟断网/)
  assertCurrent(f.page)
  assert.deepEqual(f.records().find(row => row._id === id), {
    _id: id, coupleId: 'space', title: '我的名称', ...partnerFields, remind: true, version: 3,
  })
  const reopened = f.openPage().page
  await reopened.onShow()
  assertCurrent(reopened)
})

test('跨设备编辑断线后重试，保存即退出仍可恢复列表并新增', { timeout: 3000 }, async () => {
  const f = fixture()
  const id = 'first'
  const original = { title: '原名称', date: payload.date, yearly: true }
  const partnerFields = { date: '2026-11-22', yearly: false }
  f.seed({ _id: id, ...original, remind: true })
  await f.page.onShow()
  f.page.onEdit(eventFor(id))
  f.title('我的名称')

  let offline = true
  let holdPostSaveRead = false
  let releaseRead
  let markReadStarted
  const readStarted = new Promise(resolve => { markReadStarted = resolve })
  f.mock.transport = async (event, send) => {
    if (offline) throw new Error('模拟断网')
    const reply = await send(event)
    if (event.action === 'listAnniversaries' && holdPostSaveRead) {
      holdPostSaveRead = false
      await new Promise(resolve => { releaseRead = resolve; markReadStarted() })
    }
    return reply
  }

  const partnerEdit = await f.main({ action: 'updateAnniversary', payload: {
    coupleId: 'space', anniversaryId: id, baseline: original, changes: partnerFields,
  } }, 'member-b')
  assert.equal(partnerEdit.ok, true)
  await f.page.onSubmitEdit()
  assert.match(f.page.data.saveError, /模拟断网/)
  assert.equal(f.page.data.submitting, false)
  assert.equal(f.page.data.editingId, id)
  assert.equal(f.page.data.titleDraft, '我的名称')
  assert.equal(f.records()[0].title, original.title)

  offline = false
  holdPostSaveRead = true
  const saving = f.page.onConfirmEdit()
  await readStarted
  assert.deepEqual(f.toasts, ['已更新'])
  assert.equal(f.page.data.editingId, '')
  const expected = { title: '我的名称', ...partnerFields }
  const checkEditedRow = page => {
    const { title, date, yearly } = page.data.list.find(row => row.id === id)
    assert.deepEqual({ title, date, yearly }, expected)
  }
  checkEditedRow(f.page)
  f.page.onUnload()
  f.page.setData = () => assert.fail('旧页面退出后仍被更新')

  offline = true
  const reopened = f.openPage().page
  await reopened.onShow()
  assert.match(reopened.data.loadError, /模拟断网/)
  checkEditedRow(reopened)
  reopened.onToggleAdd()
  assert.equal(reopened.data.titleDraft, '')
  assert.equal(reopened.data.yearlyDraft, true)
  assert.equal(reopened.data.saveUnconfirmed, false)
  reopened.onTitleInput({ detail: { value: '下一条纪念日' } })

  offline = false
  await reopened.onRetryRefresh()
  assert.equal(reopened.data.loadError, '')
  assert.equal(reopened.data.titleDraft, '下一条纪念日')
  await reopened.onSubmitAdd()
  releaseRead()
  await saving
  assert.deepEqual(f.toasts, ['已更新', '已添加'])
  assert.equal(f.saves().length, 1)
  assert.equal(reopened.data.showAdd, false)
  checkEditedRow(reopened)
  assert.deepEqual(Array.from(reopened.data.list, row => row.title).sort(), ['下一条纪念日', '我的名称'])

  // The old read captured its list before the new record was created.
  offline = true
  const cached = f.openPage().page
  await cached.onShow()
  checkEditedRow(cached)
  assert.deepEqual(Array.from(cached.data.list, row => row.title).sort(), ['下一条纪念日', '我的名称'])
})

test('迟到的新增回执保留前台刷新已看到的伴侣编辑', { timeout: 3000 }, async () => {
  const f = fixture()
  let markSaved, releaseSave
  const saved = new Promise(resolve => { markSaved = resolve })
  let offline = false
  f.mock.transport = async (event, send) => {
    if (offline && event.action === 'listAnniversaries') throw new Error('模拟断网')
    const reply = await send(event)
    if (event.action === once) await new Promise(resolve => { releaseSave = resolve; markSaved(reply) })
    return reply
  }
  await f.page.onShow()
  f.fill()
  const adding = f.page.onSubmitAdd()
  const receipt = await saved
  assert.equal(receipt.ok, true)
  const changes = { date: '2026-11-22', yearly: false }
  const updated = await f.main({ action: 'updateAnniversary', payload: {
    coupleId: 'space', anniversaryId: receipt.data.id, baseline: receipt.data, changes,
  } }, 'member-b')
  assert.equal(updated.ok, true)
  f.page.onHide()
  await f.page.onShow()
  assert.equal(f.page.data.list[0].date, changes.date)
  offline = true
  releaseSave()
  await adding
  assert.equal(f.page.data.showAdd, false)
  assert.equal(f.page.data.submitting, false)
  assert.equal(f.page.data.list[0].date, changes.date)
  assert.equal(f.page.data.list[0].yearly, false)
  assert.equal(f.writes(), 1)
})

test('#91 旧云函数没有编辑 action 时保留输入，不转旧接口删建', async () => {
  const f = fixture({ oldCloud: true })
  f.seed({ _id: 'legacy', title: '旧记录', date: payload.date })
  await f.page.onShow()
  f.page.onEdit(eventFor('legacy'))
  f.title('修改中')
  await f.page.onSubmitEdit()
  assert.equal(f.page.data.editingId, 'legacy')
  assert.equal(f.page.data.titleDraft, '修改中')
  assert.match(f.page.data.saveError, /云端暂不支持编辑/)
  assert.equal(f.records()[0].title, '旧记录')
  assert.deepEqual(f.calls.map(call => call.action), ['listAnniversaries', editOnce, 'updateAnniversary'])
})

const updateActions = new Set(['updateAnniversary', editOnce])
const control = (page, label) => {
  const action = { 编辑: 'edit', 删除: 'delete' }[label]
  if (action) return cardMenuAction(page, page.data.list[0]?.id, action)
  if (label === '这一天的回忆') return memoryEntry(page, page.data.list[0]?.id)
  if (label === '添加纪念日') return nodes(render(page.data)).find(node => node.attr?.bindtap === 'onToggleAdd')
  return button(render(page.data), label)
}
const click = (page, label) => tap(page, control(page, label))
function changeField(page, event, value) {
  const binding = event === 'onTitleInput' ? 'bindinput' : 'bindchange'
  const input = nodes(render(page.data)).find(node => node.attr?.[binding] === event)
  assert.ok(input && !input.attr.disabled, `需要可编辑的 WXML 字段 ${event}`)
  page[input.attr[binding]]({ detail: { value } })
}

for (const snapshot of ['旧版本', '已读取相同版本', '伙伴的更高版本', '已移除条目', '账号切出切回']) {
  test(`第156轮：编辑回执与在途列表重试合并（${snapshot}）`, { timeout: 3000 }, async t => {
    const f = fixture()
    const { page } = f
    const cacheKey = 'OURS_ANNIVERSARY_LIST_V1:["member-a","space"]'
    const before = { date: payload.date, yearly: true, version: 1 }
    const edited = { date: '2026-11-24', yearly: false, version: 2 }
    const partner = { date: '2026-12-01', yearly: true, version: 3 }
    f.seed({ _id: 'target', title: '待编辑的纪念日', ...before })
    await page.onShow()
    let listOffline = true
    let startSave, releaseSave
    const started = new Promise(resolve => { startSave = resolve })
    const held = new Promise(resolve => { releaseSave = resolve })
    f.mock.transport = async (event, send) => {
      if (event.action === 'listAnniversaries' && listOffline) return { ok: false, error: '模拟列表不可用' }
      if (event.action === editOnce && snapshot === '旧版本') {
        startSave()
        await held
        return send(event)
      }
      const result = await send(event)
      if (event.action === editOnce) {
        startSave(result)
        await held
      }
      return result
    }
    await page.onShow()
    await click(page, '编辑')
    changeField(page, 'onPickDate', edited.date)
    changeField(page, 'onPickRepeat', '1')
    const saving = click(page, '保存修改')
    const receipt = await started
    if (snapshot !== '旧版本') assert.equal(receipt.data.saved.version, 2)
    if (snapshot === '伙伴的更高版本') {
      const result = await f.main({ action: 'updateAnniversary', payload: {
        coupleId: 'space', anniversaryId: 'target', baseline: receipt.data.saved,
        changes: { date: partner.date, yearly: partner.yearly },
      } }, 'member-b')
      assert.equal(result.ok, true, result.error)
      assert.equal(result.data.version, 3)
    } else if (snapshot === '已移除条目') {
      assert.equal((await f.main({ action: 'deleteAnniversary', payload: {
        coupleId: 'space', anniversaryId: 'target',
      } }, 'member-b')).ok, true)
    } else if (snapshot === '账号切出切回') {
      f.setIdentity({ openid: 'member-b' })
      f.setIdentity()
    }
    listOffline = snapshot === '账号切出切回'
    if (!listOffline) await click(page, '重试刷新')
    const observed = page.data.list[0]?.version ?? '缺项'
    const readsBeforeReceipt = f.calls.filter(call => call.action === 'listAnniversaries').length
    listOffline = true
    releaseSave()
    await saving
    const cache = f.deviceStorage.get(cacheKey)
    const edits = f.calls.filter(call => call.action === editOnce)
    t.diagnostic(`重试看到=${observed}；回执后页面=${page.data.list[0]?.version ?? '缺项'}；缓存=${cache.list[0]?.version ?? '缺项'}；提示=${f.toasts.at(-1) ?? '无'}；编辑请求=${edits.length}`)
    assert.equal(edits.length, 1)
    assert.deepEqual(edits[0].payload.changes, { date: edited.date, yearly: false })
    assert.equal(f.editWrites(), snapshot === '伙伴的更高版本' ? 2 : 1)
    const observedVersions = { 伙伴的更高版本: 3, 已移除条目: '缺项', 已读取相同版本: 2 }
    assert.equal(observed, observedVersions[snapshot] ?? 1)
    if (snapshot === '账号切出切回') {
      assert.equal(f.calls.filter(call => call.action === 'listAnniversaries').length, readsBeforeReceipt)
      assert.ok(f.deviceStorage.has('OURS_ANNIVERSARY_EDIT_V1:["member-a","space"]'))
      assert.equal(f.toasts.includes('已更新'), false)
    } else {
      assert.equal(f.calls.filter(call => call.action === 'listAnniversaries').length, readsBeforeReceipt + 1)
      assert.equal(f.toasts.at(-1), '已更新')
      assert.match(text(render(page.data)), /纪念日列表刷新失败/)
    }
    if (snapshot === '已移除条目') {
      assert.equal(page.data.list.length, 0)
      assert.deepEqual(cache.list, [])
      assert.equal(control(page, '编辑'), undefined)
      return
    }
    const expected = snapshot === '伙伴的更高版本' ? partner : snapshot === '账号切出切回' ? before : edited
    for (const row of [page.data.list[0], cache.list[0]]) {
      assert.deepEqual({ date: row.date, yearly: row.yearly, version: row.version }, expected)
    }
    if (snapshot === '账号切出切回') return
    assert.match(text(render(page.data)), new RegExp(`${expected.date} · ${expected.yearly ? '每年' : '一次性'}`))
    await click(page, '编辑')
    const fields = nodes(render(page.data))
    assert.equal(fields.find(node => node.attr?.bindchange === 'onPickDate').attr.value, expected.date)
    assert.equal(Number(fields.find(node => node.attr?.bindchange === 'onPickRepeat').attr.value), expected.yearly ? 0 : 1)
  })
}

for (const recovery of ['持续拒绝清除', '恢复清除', '本机恢复时保留较新草稿', '完全重启且删除回执已写入',
  '完全重启且本机持续拒写', '已清除时的旧页面保存', '较新草稿存在时的旧页面保存']) {
  test(`第156轮：已删除的新增草稿只重试本机清理（${recovery}）`, { timeout: 3000 }, async t => {
    const f = fixture()
    const { page } = f
    const draftKey = 'OURS_ANNIVERSARY_ADD_V1:["member-a","space"]'
    await page.onShow()
    let committed
    let loseReceipt = true
    f.mock.transport = async (event, send) => {
      const result = await send(event)
      if (event.action !== once) return result
      if (!loseReceipt) {
        assert.equal(result.creationDeleted, true)
        if (recovery !== '完全重启且删除回执已写入') {
          f.mock.beforeStorageWrite = key => { if (key === draftKey) throw new Error('模拟拒绝写入') }
        }
        return result
      }
      if (!committed) {
        committed = result.data
        assert.ok(committed.id)
        assert.equal((await f.main({ action: 'deleteAnniversary', payload: {
          coupleId: 'space', anniversaryId: committed.id,
        } }, 'member-b')).ok, true)
      }
      throw new Error('模拟新增回执丢失')
    }
    await click(page, '添加纪念日')
    changeField(page, 'onTitleInput', '  已被伙伴删除  ')
    changeField(page, 'onPickDate', '2026-11-25')
    changeField(page, 'onPickRepeat', '1')
    await click(page, '保存')
    assert.match(text(render(page.data)), /上次保存结果待确认/)
    const draft = structuredClone(f.deviceStorage.get(draftKey))
    const stalePage = recovery.endsWith('旧页面保存') ? f.reopen() : null
    if (stalePage) {
      await stalePage.onShow()
      assert.ok(control(stalePage, '保存'))
    }
    if (recovery !== '已清除时的旧页面保存') {
      f.mock.beforeStorageRemove = key => { if (key === draftKey) throw new Error('模拟拒绝清除') }
    }
    loseReceipt = false
    await click(page, '保存')
    assert.match(f.toasts.at(-1), /已添加.*被删除/)
    const requests = f.saves()
    assert.equal(requests.length, 3)
    assert.ok(requests.every(call => call.payload.requestId === draft.requestId))
    if (stalePage) {
      f.mock.beforeStorageWrite = undefined
      f.mock.beforeStorageRemove = undefined
      if (recovery === '较新草稿存在时的旧页面保存') {
        f.deviceStorage.set(draftKey, { ...draft, titleDraft: '替换后的新增草稿' })
      }
      const current = structuredClone(f.deviceStorage.get(draftKey))
      await click(stalePage, '保存')
      t.diagnostic(`旧页面额外新增请求=${f.saves().length - requests.length}；保留较新草稿=${f.deviceStorage.get(draftKey)?.titleDraft === current?.titleDraft}`)
      assert.deepEqual(f.saves(), requests)
      assert.deepEqual(f.deviceStorage.get(draftKey), current)
      assert.match(text(render(stalePage.data)), /本机纪念日草稿已更新或清除，请重新打开页面/)
      assert.equal(f.writes(), 2)
      assert.equal(f.records().filter(row => row.date).length, 0)
      if (recovery === '已清除时的旧页面保存') {
        assert.equal(control(page, '保存'), undefined)
        assert.ok(control(page, '添加纪念日'))
      }
      return
    }
    page.onUnload()
    if (recovery === '恢复清除') {
      const fields = { title: '另一份本机编辑草稿', date: payload.date, yearly: true }
      f.deviceStorage.set('OURS_ANNIVERSARY_EDIT_V1:["member-a","space"]', {
        mode: 'draft', anniversaryId: 'missing', requestId: 'edit-draft', baseline: fields, draft: fields,
      })
    }
    const reopened = recovery.startsWith('完全重启') ? f.openPage().page : f.reopen()
    await reopened.onShow()
    if (recovery === '恢复清除') await click(reopened, '关闭编辑')
    const cleanup = control(reopened, '重试清除草稿')
    const save = control(reopened, '保存')
    if (recovery === '完全重启且本机持续拒写') {
      assert.equal(cleanup, undefined)
      assert.ok(save)
      assert.match(text(render(reopened.data)), /上次保存结果待确认/)
      await click(reopened, '保存')
      assert.deepEqual(f.saves(), requests)
      assert.deepEqual(f.deviceStorage.get(draftKey), draft)
    } else {
      if (recovery !== '持续拒绝清除') {
        f.mock.beforeStorageWrite = undefined
        f.mock.beforeStorageRemove = undefined
      }
      if (recovery === '本机恢复时保留较新草稿') {
        const newer = { ...draft, titleDraft: '  同编号的较新草稿  ' }
        f.deviceStorage.set(draftKey, newer)
        await click(reopened, cleanup ? '重试清除草稿' : '保存')
        const kept = f.deviceStorage.get(draftKey)?.titleDraft === newer.titleDraft
        t.diagnostic(`保留较新草稿=${kept}；额外新增请求=${f.saves().length - requests.length}`)
        assert.deepEqual(f.deviceStorage.get(draftKey), newer)
        const latest = f.reopen()
        await latest.onShow()
        assert.equal(nodes(render(latest.data)).find(node => node.attr?.bindinput === 'onTitleInput').attr.value, newer.titleDraft)
      } else {
        // 比较相同入口在修前退化为“保存”时实际产生的请求数。
        await click(reopened, cleanup ? '重试清除草稿' : '保存')
      }
      const extra = f.saves().length - requests.length
      t.diagnostic(`重开入口=${cleanup ? '重试清除草稿' : '保存'}；额外新增请求=${extra}；新增写入=${f.writes()}；当前条目=${f.records().filter(row => row.date).length}`)
      assert.equal(extra, 0)
      assert.equal(save, undefined)
      assert.ok(cleanup)
      if (recovery === '持续拒绝清除') {
        assert.deepEqual(f.deviceStorage.get(draftKey), draft)
        assert.match(text(render(reopened.data)), /后来被删除.*无法在本机清除草稿/)
        assert.ok(nodes(render(reopened.data)).find(node => node.attr?.bindinput === 'onTitleInput').attr.disabled)
        assert.ok(control(reopened, '重试清除草稿'))
      } else if (recovery !== '本机恢复时保留较新草稿') {
        assert.equal(f.deviceStorage.has(draftKey), false)
        assert.equal(control(reopened, '重试清除草稿'), undefined)
        assert.equal(reopened.data.showAdd, false)
      }
    }
    assert.equal(f.writes(), 2) // The original add and its deletion marker.
    assert.equal(f.records().filter(row => row.date).length, 0)
  })
}

test('第156轮：新增与编辑草稿共存，退出编辑后仍可清除已删除的新增草稿', async () => {
  const f = fixture()
  const add = { title: '已删除原稿', date: '2026-11-25', yearly: false, requestId: 'draft_known_deleted' }
  const addKey = 'OURS_ANNIVERSARY_ADD_V1:["member-a","space"]'
  const editKey = 'OURS_ANNIVERSARY_EDIT_V1:["member-a","space"]'
  const saved = await f.main({ action: once, payload: { ...add, coupleId: 'space', remind: false } })
  assert.equal(saved.ok, true)
  const deleted = await f.main({ action: 'deleteAnniversary', payload: {
    coupleId: 'space', anniversaryId: saved.data.id,
  } }, 'member-b')
  assert.equal(deleted.ok, true)
  const baseline = { title: '另一条纪念日', date: '2026-11-29', yearly: true }
  f.seed({ _id: 'editing', ...baseline, version: 1, remind: false })
  const pendingAdd = { ...add, titleDraft: add.title, creationDeleted: true }
  f.deviceStorage.set(addKey, pendingAdd)
  f.deviceStorage.set(editKey, { mode: 'draft', anniversaryId: 'editing', requestId: 'edit_request',
    baseline, draft: { ...baseline, title: '编辑中的草稿' } })

  const page = f.reopen()
  await page.onShow()
  await click(page, '取消')
  assert.equal(f.deviceStorage.has(editKey), false)
  assert.deepEqual(f.deviceStorage.get(addKey), pendingAdd)
  assert.equal(control(page, '保存'), undefined)
  assert.ok(control(page, '重试清除草稿'))
  await click(page, '重试清除草稿')
  assert.deepEqual(f.saves(), [])
  assert.equal(f.deviceStorage.has(addKey), false)
  assert.deepEqual(f.records().filter(row => row.date).map(row => row._id), ['editing'])
})

function pendingSignal() {
  let resolve
  const promise = new Promise(done => { resolve = done })
  return { promise, resolve }
}

for (const recovery of ['回执已清除草稿', '原草稿仍在', '本机读取失败', '保留另外输入的名称']) {
  test(`第160轮：退出重开后取消编辑（${recovery}）`, { timeout: 3000 }, async t => {
    const f = fixture()
    const original = f.page
    const addKey = 'OURS_ANNIVERSARY_ADD_V1:["member-a","space"]'
    const originalTitle = '已提交的新增'
    const nextTitle = '还未提交的新名称'
    const date = '2026-11-29'
    f.seed({ _id: 'existing', title: '原有纪念日', date: payload.date, yearly: true })
    const committed = pendingSignal()
    const receipt = pendingSignal()
    f.mock.transport = async (event, send) => {
      const reply = await send(event)
      if (event.action === once) {
        assert.equal(reply.ok, true)
        committed.resolve()
        await receipt.promise
      }
      return reply
    }
    await original.onShow()
    click(original, '添加纪念日')
    changeField(original, 'onTitleInput', originalTitle)
    changeField(original, 'onPickDate', date)
    changeField(original, 'onPickRepeat', '1')
    const saving = click(original, '保存')
    await committed.promise
    original.onHide()
    original.onUnload()

    const page = f.reopen()
    let result, errorAfterSave
    try {
      await page.onShow()
      const stored = f.deviceStorage.get(addKey)
      assert.ok(stored?.requestId)
      assert.match(text(render(page.data)), /上次保存结果待确认/)
      if (recovery === '保留另外输入的名称') changeField(page, 'onTitleInput', nextTitle)
      const edit = cardMenuAction(page, 'existing', 'edit')
      tap(page, edit)
      changeField(page, 'onTitleInput', '准备取消的编辑')

      if (recovery === '本机读取失败') {
        f.mock.beforeStorageRead = key => { if (key === addKey) throw new Error('模拟本机读取失败') }
      } else if (recovery !== '原草稿仍在') {
        receipt.resolve()
        await saving
        assert.equal(f.deviceStorage.has(addKey), false)
      }
      click(page, '取消')
      const view = render(page.data)
      const save = button(view, '保存')
      const field = handler => nodes(view).find(node => node.attr?.bindinput === handler || node.attr?.bindchange === handler)
      result = {
        stored: f.deviceStorage.has(addKey), title: field('onTitleInput')?.attr.value ?? null,
        date: field('onPickDate')?.attr.value ?? null, repeat: field('onPickRepeat')?.attr.value ?? null,
        unconfirmed: /上次保存结果待确认/.test(text(view)), saveEnabled: !!save && !save.attr.disabled,
      }
      assert.equal(button(view, '取消'), undefined)
      if (recovery === '回执已清除草稿' && result.saveEnabled) {
        await tap(page, save)
        errorAfterSave = page.data.saveError
      }
      t.diagnostic(`${JSON.stringify(result)}；再次保存提示=${errorAfterSave ?? ''}；新增请求=${f.saves().length}`)
    } finally {
      f.mock.beforeStorageRead = undefined
      receipt.resolve()
      await saving
      page.onUnload()
    }
    assert.equal(f.saves().length, 1)
    assert.equal(f.records().length, 2)
    if (recovery === '回执已清除草稿') {
      assert.deepEqual(result, { stored: false, title: null, date: null, repeat: null, unconfirmed: false, saveEnabled: false })
    } else if (recovery === '保留另外输入的名称') {
      assert.deepEqual(result, { stored: false, title: nextTitle, date, repeat: 1, unconfirmed: false, saveEnabled: true })
    } else {
      assert.deepEqual(result, { stored: true, title: originalTitle, date, repeat: 1, unconfirmed: true, saveEnabled: true })
    }
  })
}

for (const switchSession of [false, true]) {
  test(`第160轮：返页已读到删除结果时显示等待（${switchSession ? '旧回执跨会话' : '同一会话'}）`, { timeout: 3000 }, async t => {
    const f = fixture()
    const page = f.page
    f.seed({ _id: 'first', title: '第一条', date: '2026-11-21', yearly: true })
    f.seed({ _id: 'second', title: '第二条', date: '2026-11-22', yearly: true })
    const modals = []
    f.mock.confirmDelete = options => modals.push(options)
    const firstCommitted = pendingSignal()
    const firstReceipt = pendingSignal()
    const secondSent = pendingSignal()
    const secondReceipt = pendingSignal()
    f.mock.transport = async (event, send) => {
      if (event.action !== 'deleteAnniversary') return send(event)
      if (event.payload.anniversaryId === 'second') {
        secondSent.resolve()
        await secondReceipt.promise
        return send(event)
      }
      const reply = await send(event)
      assert.equal(reply.ok, true)
      firstCommitted.resolve()
      await firstReceipt.promise
      return reply
    }
    const rowButton = (handler, id) => cardMenuAction(page, id, handler === 'onDelete' ? 'delete' : 'edit')
    const add = () => control(page, '添加纪念日')
    const targets = () => f.calls.filter(call => call.action === 'deleteAnniversary').map(call => call.payload.anniversaryId)
    const waiting = () => /正在等待删除结果/.test(text(render(page.data)))
    await page.onShow()
    const first = tap(page, rowButton('onDelete', 'first'))
    modals[0].success({ confirm: true })
    await firstCommitted.promise
    let second, before
    try {
      page.onHide()
      await page.onShow()
      assert.equal(page.data.listVerified, true)
      assert.equal(rowButton('onDelete', 'first'), undefined)
      assert.deepEqual(f.deviceStorage.get('OURS_ANNIVERSARY_LIST_V1:["member-a","space"]').list.map(row => row.id), ['second'])
      const controls = [rowButton('onDelete', 'second'), rowButton('onEdit', 'second'), add()]
      assert.ok(controls.every(Boolean))
      before = { waiting: waiting(), disabled: controls.filter(node => node.attr.disabled).length }
      if (!controls[0].attr.disabled) await tap(page, controls[0])
      if (!controls[1].attr.disabled) tap(page, controls[1])
      if (!controls[2].attr.disabled) tap(page, controls[2])
      t.diagnostic(`${JSON.stringify(before)}；确认框=${modals.length}；编辑=${page.data.editingId || '关闭'}；新增表单=${page.data.showAdd}`)
      assert.equal(modals.length, 1)
      assert.equal(page.data.editingId, '')
      assert.equal(page.data.showAdd, false)
      assert.deepEqual(targets(), ['first'])

      if (switchSession) {
        page.onHide()
        f.setIdentity({ openid: 'member-b' })
        await page.onShow()
      } else {
        firstReceipt.resolve()
        await first
      }
      assert.equal(waiting(), false)
      assert.ok([rowButton('onDelete', 'second'), rowButton('onEdit', 'second'), add()].every(node => node && !node.attr.disabled))
      second = tap(page, rowButton('onDelete', 'second'))
      assert.equal(modals.length, 2)
      assert.match(modals[1].content, /第二条/)
      modals[1].success({ confirm: true })
      await secondSent.promise
      if (switchSession) {
        const lockBeforeOldReceipt = { waiting: waiting(), disabled: !!rowButton('onDelete', 'second').attr.disabled }
        const callsBeforeOldReceipt = f.calls.length
        firstReceipt.resolve()
        await first
        const lockAfterOldReceipt = { waiting: waiting(), disabled: !!rowButton('onDelete', 'second').attr.disabled }
        assert.deepEqual(lockAfterOldReceipt, lockBeforeOldReceipt)
        assert.equal(f.calls.length, callsBeforeOldReceipt)
        assert.deepEqual(f.toasts, [])
        t.diagnostic(`旧回执到达后第二条的等待状态=${JSON.stringify(lockAfterOldReceipt)}`)
      }
    } finally {
      firstReceipt.resolve()
      secondReceipt.resolve()
      await Promise.all([first, second])
      page.onUnload()
    }
    assert.deepEqual(targets(), ['first', 'second'])
    assert.equal(f.records().length, 0)
    assert.equal(waiting(), false)
    assert.deepEqual(before, { waiting: true, disabled: 3 })
  })
}

const memoryDate = '2024-02-29'
const memoryAnniversary = { id: 'ann-1', title: '合成闰日', date: memoryDate, yearly: true }
const memoryEpoch = Date.parse('2026-02-28T08:00:00+08:00')
const memoryRow = (id, offset, fields = {}) => post(id, 30, 121, {
  momentDate: memoryDate, createdAt: memoryEpoch + offset, content: id, ...fields,
})
const memoryOk = data => ({ ok: true, data })
const memoryFailure = { ok: false, error: '合成读取失败' }
const memoryReply = ids => memoryOk({
  matchedDate: memoryDate, timelineVersion: 0, hasMore: false,
  items: ids.map(id => ({ id, momentDate: memoryDate, content: id })),
})
const nextTurn = () => new Promise(resolve => setImmediate(resolve))

async function dayMemoryFixture(t, moments = []) {
  const owner = 'owner'
  const partner = 'synthetic-partner'
  const cloud = loadCloud(moments, [], { memberB: { openid: partner } })
  const requests = [], replies = new Map(), storage = new Map()
  let identity = { openid: owner, coupleId: 'space', role: 'A' }
  let page
  let timer = 0
  let stoppedPullDowns = 0
  const app = { getAppInstance: () => ({ waitBoot: async () => {}, redirectToSetup: () => assert.fail('unexpected setup redirect') }) }
  const wx = {
    getStorageSync: key => structuredClone(storage.get(key)),
    setStorageSync: (key, value) => storage.set(key, structuredClone(value)),
    removeStorageSync: key => storage.delete(key),
    showToast() {},
    stopPullDownRefresh() { stoppedPullDowns++ },
    cloud: { async callFunction({ data: { action, payload } }) {
      const { openid, coupleId, role } = identity
      requests.push({ action, payload: structuredClone(payload) })
      const reply = replies.get(action)?.shift()
      if (reply) return { result: await reply }
      if (action === 'bootstrap') return { result: memoryOk({ status: 'ready', openid, role, couple: { id: coupleId } }) }
      if (action === 'listAnniversaries') {
        const row = coupleId === 'space' ? memoryAnniversary : { ...memoryAnniversary, title: '合成 B 纪念日' }
        return { result: memoryOk([row]) }
      }
      assert.equal(action, 'listMoments')
      return { result: await cloud.invokeAs(openid, action, payload) }
    } },
  }
  function evaluate(source, modules, globals = {}) {
    const exports = {}
    vm.runInNewContext(source, {
      exports, wx, Error, require: id => modules[id] ?? {},
      Date: class extends Date {
        constructor(...args) { super(...(args.length ? args : [memoryEpoch])) }
        static now() { return memoryEpoch }
      },
      setTimeout: () => ++timer, clearTimeout() {}, ...globals,
    })
    return exports
  }
  const api = evaluate(sources.api, {}, { getCurrentPages: () => page ? [page] : [] })
  const session = evaluate(sources.session, { './cloud-api': api })
  const date = evaluate(sources.date, {})
  const store = evaluate(sources.store, { './cloud-api': api, './session': session, './date': date })
  const anniversaryStore = evaluate(sources.anniversaryStore, {
    '../../services/cloud-api': api, '../../services/session': session,
  })
  const boot = evaluate(sources.boot, { '../app': app, './session': session })
  evaluate(sources.page, {
    '../../services/store': store, './anniversary-store': anniversaryStore, '../../services/session': session, '../../services/page-boot': boot,
    '../../services/date': date, '../../app': app, '../../services/theme': { getThemeStyle: () => '', syncTheme() {} },
    '../../utils/haptics': { lightHaptic() {} }, '../../utils/curated-sheet': loadCuratedSheet(wx),
      '../../utils/partner-note-hints': { readPartnerNoteHints: async () => [] },
  }, { Page: definition => { page = definition } })
  page.setData = patch => Object.assign(page.data, patch)
  t.after(() => page.onUnload())
  await page.onShow()
  assert.equal(page.data.listVerified, true)
  const hold = action => {
    if (!replies.has(action)) replies.set(action, [])
    const { promise, resolve } = pendingSignal()
    replies.get(action).push(promise)
    return resolve
  }
  return {
    page, cloud, owner, partner, hold, failNext: action => hold(action)(memoryFailure),
    get stoppedPullDowns() { return stoppedPullDowns },
    reads: action => requests.filter(request => request.action === action),
    ids: () => Array.from(page.data.dayMemories?.entries ?? [], entry => entry.id),
    open: () => click(page, '这一天的回忆'), retry: () => click(page, '重试查找'),
    async switchTo(openid, coupleId = 'space') {
      identity = { openid, coupleId, role: openid === owner ? 'A' : 'B' }
      await session.bootstrapSession()
    },
  }
}

test('第162轮：已确认空面板复查在途时两次返页，恢复原日新增回忆', async t => {
  const moments = []
  const f = await dayMemoryFixture(t, moments)
  await f.open()
  assert.match(text(render(f.page.data)), /这一天还没有回忆/)
  f.page.onHide()
  const release = f.hold('listMoments')
  const firstReturn = f.page.onShow()
  await nextTurn()
  assert.equal(f.page.data.dayMemories.status, 'loading')
  f.page.onHide()
  release(memoryReply([]))
  await firstReturn
  moments.push(memoryRow('added-while-away', 1))
  f.cloud.setTimelineVersion(1)
  const before = f.reads('listMoments').length
  await f.page.onShow()
  const rereads = f.reads('listMoments').slice(before)
  assert.deepEqual(rereads.map(read => read.payload.dayMemoryDate), [memoryDate])
  assert.deepEqual(f.ids(), ['added-while-away'])
  assert.equal(f.page.data.dayMemories.status, 'ready')
})

test('第162轮：同会话返页重新读原日，隐藏前的重试快照不覆盖新结果', async t => {
  const moments = [memoryRow('obsolete-before-hide', 1)]
  const f = await dayMemoryFixture(t, moments)
  await f.open()
  f.page.onHide()
  f.failNext('listMoments')
  await f.page.onShow()
  const release = f.hold('listMoments')
  const old = f.retry()
  await nextTurn()
  f.page.onHide()
  moments.splice(0, 1, memoryRow('current-after-return', 2))
  f.cloud.setTimelineVersion(1)
  const before = f.reads('listMoments').length
  const returning = f.page.onShow()
  await nextTurn()
  const rereads = f.reads('listMoments').slice(before)
  release(memoryReply(['obsolete-before-hide']))
  await Promise.all([old, returning])
  assert.deepEqual(rereads.map(read => read.payload.dayMemoryDate), [memoryDate])
  assert.deepEqual(f.ids(), ['current-after-return'])
  assert.equal(f.page.data.dayMemories.status, 'ready')
})

test('第162轮：换空间使返页列表失效后，当前重试加载新空间', async t => {
  const f = await dayMemoryFixture(t, [memoryRow('old-space-memory', 1)])
  await f.open()
  f.page.onHide()
  const release = f.hold('listAnniversaries')
  const returning = f.page.onShow()
  await nextTurn()
  assert.equal(f.reads('listAnniversaries').at(-1).payload.coupleId, 'space')
  await f.switchTo(f.partner, 'other')
  release(memoryOk([{ ...memoryAnniversary, title: '过期 A 回执' }]))
  await returning
  const ui = text(render(f.page.data))
  assert.doesNotMatch(ui, /还没有纪念日|过期 A 回执|old-space-memory/)
  assert.equal(f.page.data.dayMemories, null)
  const before = f.reads('listAnniversaries').length
  await click(f.page, '重试刷新')
  assert.deepEqual(f.reads('listAnniversaries').slice(before).map(read => read.payload.coupleId), ['other'])
  assert.deepEqual(Array.from(f.page.data.list, row => row.title), ['合成 B 纪念日'])
  assert.equal(f.page.data.listVerified, true)
})

test('第162轮：旧重试事件不能消费当前失败，同会话及 A→B→A 共用归属校验', async t => {
  const outcomes = []
  for (const switchAway of [false, true]) {
    const f = await dayMemoryFixture(t, [memoryRow('current-memory', 1)])
    f.failNext('listMoments')
    await f.open()
    const obsoleteButton = control(f.page, '重试查找')
    assert.ok(obsoleteButton && !obsoleteButton.attr.disabled)
    if (switchAway) {
      f.page.onHide()
      await f.switchTo(f.partner)
      await f.switchTo(f.owner)
      await f.page.onShow()
      assert.equal(f.page.data.dayMemories, null)
      f.failNext('listMoments')
      await f.open()
    } else {
      f.failNext('listMoments')
      await f.retry()
    }
    const before = f.reads('listMoments').length
    const release = f.hold('listMoments')
    const old = tap(f.page, obsoleteButton)
    const staleReads = f.reads('listMoments').length - before
    release(staleReads ? memoryFailure : memoryReply(['current-memory']))
    await old
    const beforeCurrent = f.reads('listMoments').length
    await f.retry()
    outcomes.push({ session: switchAway ? 'A→B→A' : '同会话', staleReads,
      currentReads: f.reads('listMoments').length - beforeCurrent, ids: f.ids() })
  }
  assert.deepEqual(outcomes, [
    { session: '同会话', staleReads: 0, currentReads: 1, ids: ['current-memory'] },
    { session: 'A→B→A', staleReads: 0, currentReads: 1, ids: ['current-memory'] },
  ])
})

test('第162轮对照：跨会话换代后的当前同日查询忽略迟到旧回执', async t => {
  const f = await dayMemoryFixture(t)
  const releaseOld = f.hold('listMoments')
  const old = f.open()
  f.page.onHide()
  assert.equal(f.page.data.dayMemories, null, '首次展开未完成时离开应收起面板')
  await f.switchTo(f.partner)
  await f.switchTo(f.owner)
  await f.page.onShow()
  const releaseCurrent = f.hold('listMoments')
  const current = f.open()
  releaseOld(memoryReply(['old']))
  await old
  assert.equal(f.page.data.dayMemories.status, 'loading')
  assert.deepEqual(f.ids(), [])
  releaseCurrent(memoryReply(['current']))
  await current
  assert.deepEqual(f.ids(), ['current'])
  assert.equal(f.reads('listMoments').length, 2)
})

test('第162轮对照：稳定返页保留原日排序和分页读量', async t => {
  for (const count of [0, 40, 41, 121]) {
    const expected = Array.from({ length: count }, (_, i) => `synthetic-${String(count - i).padStart(3, '0')}`)
    const moments = expected.map((id, i) => memoryRow(id, count - i))
    moments.push(memoryRow('another-year', count + 1, { momentDate: '2026-02-28' }))
    const f = await dayMemoryFixture(t, moments)
    await f.open()
    while (control(f.page, '加载更多同日回忆')) await click(f.page, '加载更多同日回忆')
    for (let i = 0; i < 2; i++) {
      f.page.onHide()
      const before = f.reads('listMoments').length
      await f.page.onShow()
      const rereads = f.reads('listMoments').slice(before)
      assert.deepEqual(rereads.map(read => read.payload.dayMemoryDate), Array(Math.max(1, Math.ceil(count / 40))).fill(memoryDate))
      const entries = nodes(render(f.page.data)).filter(node => node.attr?.bindtap === 'onOpenDayMemory')
      assert.deepEqual(entries.map(node => node.attr['data-id']), expected)
      assert.ok(entries.every(node => !node.attr.disabled))
    }
  }
})

for (const oldFirst of [false, true]) {
  test(`第164轮：首次同日查询在途时下拉复查，旧空回包${oldFirst ? '先于' : '晚于'}本次查询返回`, async t => {
    const moments = []
    const f = await dayMemoryFixture(t, moments)
    const releaseOld = f.hold('listMoments')
    const old = f.open()
    let pull, releaseList, releaseCurrent
    try {
      await nextTurn()
      const [first] = f.reads('listMoments')
      assert.equal(first.payload.dayMemoryDate, memoryDate)
      const oldReply = await f.cloud.invokeAs(f.owner, 'listMoments', first.payload)
      assert.equal(oldReply.data.timelineVersion, 0)
      assert.equal(oldReply.data.items.length, 0)
      moments.push(memoryRow('added-during-query', 1))
      f.cloud.setTimelineVersion(1)

      releaseList = f.hold('listAnniversaries')
      pull = f.page.onPullDownRefresh()
      await nextTurn()
      assert.equal(f.reads('listAnniversaries').length, 2)
      assert.equal(f.stoppedPullDowns, 0)
      releaseCurrent = f.hold('listMoments')
      releaseList(memoryOk([memoryAnniversary]))
      await nextTurn()
      assert.equal(f.page.data.listVerified, true)
      const reads = f.reads('listMoments')
      let waiting
      if (oldFirst) {
        releaseOld(oldReply)
        await old
        waiting = { status: f.page.data.dayMemories.status, ids: f.ids(), stops: f.stoppedPullDowns }
      }
      const currentReply = await f.cloud.invokeAs(f.owner, 'listMoments', reads.at(-1).payload)
      assert.equal(currentReply.data.timelineVersion, 1)
      releaseCurrent(currentReply)
      await pull
      releaseOld(oldReply)
      await old

      t.diagnostic(`同日查询 ${reads.length} 次，最终面板=${JSON.stringify(f.ids())}，旧回包先到时=${JSON.stringify(waiting)}`)
      assert.deepEqual(reads.map(read => read.payload.dayMemoryDate), [memoryDate, memoryDate])
      if (oldFirst) assert.deepEqual(waiting, { status: 'loading', ids: [], stops: 0 })
      assert.equal(f.stoppedPullDowns, 1)
      assert.deepEqual(f.ids(), ['added-during-query'])
      const currentEntry = control(f.page, 'added-during-query')
      assert.ok(currentEntry && !currentEntry.attr.disabled)
      assert.doesNotMatch(text(render(f.page.data)), /这一天还没有回忆/)
    } finally {
      releaseOld(memoryReply([]))
      releaseList?.(memoryFailure)
      releaseCurrent?.(memoryFailure)
      await Promise.all([old, pull])
    }
  })
}

test('第164轮对照：下拉等待列表时收起同日面板，本次刷新保持收起', async t => {
  const f = await dayMemoryFixture(t)
  const releaseOld = f.hold('listMoments')
  const old = f.open()
  const releaseList = f.hold('listAnniversaries')
  const pull = f.page.onPullDownRefresh()
  try {
    await nextTurn()
    assert.equal(f.reads('listAnniversaries').length, 2)
    click(f.page, '收起回忆')
    releaseList(memoryOk([memoryAnniversary]))
    await pull
    releaseOld(memoryReply(['obsolete']))
    await old
    assert.equal(f.reads('listMoments').length, 1)
    assert.equal(f.page.data.dayMemories, null)
    assert.equal(f.stoppedPullDowns, 1)
    assert.ok(control(f.page, '这一天的回忆'))
  } finally {
    releaseList(memoryFailure)
    releaseOld(memoryReply([]))
    await Promise.all([pull, old])
  }
})

test('编译 WXML 双人 P1：甲回执丢失，乙读到甲更新后恢复原值，甲重试零次更新', async () => {
  const f = fixture()
  f.seed({ _id: 'ann', title: '原名称', date: payload.date, yearly: true })
  const a = f.page
  const b = f.openPartner()
  await a.onShow()
  click(a, '编辑')
  changeField(a, 'onTitleInput', '甲的新名称')
  let loseReceipt = true
  f.mock.transport = async (event, send, author) => {
    const result = await send(event)
    if (loseReceipt && author === 'member-a' && updateActions.has(event.action)) {
      assert.equal(result.ok, true)
      loseReceipt = false
      throw new Error('模拟回执丢失')
    }
    return result
  }
  await click(a, '保存修改')
  assert.equal(f.records()[0].title, '甲的新名称')
  assert.equal(a.data.titleDraft, '甲的新名称')
  await b.onShow()
  assert.match(text(render(b.data)), /甲的新名称/)
  click(b, '编辑')
  changeField(b, 'onTitleInput', '原名称')
  await click(b, '保存修改')
  assert.equal(f.records()[0].title, '原名称')
  const beforeRetry = f.editWrites()
  const beforeSpaceWrites = f.coupleWrites()
  await click(a, control(a, '确认上次修改') ? '确认上次修改' : '保存修改')
  const extraWrites = f.editWrites() - beforeRetry
  console.log(`编译 WXML 双人 P1：甲重试额外更新 ${extraWrites}，最终名称 ${f.records()[0].title}`)
  assert.equal(extraWrites, 0)
  assert.equal(f.coupleWrites(), beforeSpaceWrites, '已存回执的确认也不更新空间文档')
  assert.equal(f.records()[0].title, '原名称')
  assert.equal(f.records()[0].version, 2)
  assert.equal(a.data.editingId, '')
  assert.match(text(render(a.data)), /原名称/)
  const requests = f.calls.filter(call => updateActions.has(call.action))
  assert.deepEqual(requests[0], requests[2])
  assert.notEqual(requests[0].payload.requestId, requests[1].payload.requestId)
})

function openPairedEdit(f, row) {
  f.seed(row)
  const a = f.page
  const b = f.openPartner()
  return { a, b, async load() { await Promise.all([a.onShow(), b.onShow()]); click(a, '编辑'); click(b, '编辑') } }
}

test('编译 WXML 双人 P2：同目标零次更新，混合补丁只更新剩余字段', async () => {
  for (const oldEditCloud of [true, false]) {
    for (const mixed of [false, true]) {
      const f = fixture({ oldEditCloud })
      const { a, b, load } = openPairedEdit(f, { _id: 'old-row', title: '原名称', date: payload.date, remind: true })
      await load()
      changeField(a, 'onTitleInput', '共同名称')
      changeField(b, 'onTitleInput', '共同名称')
      if (mixed) changeField(a, 'onPickRepeat', '1')
      await click(b, '保存修改')
      const before = f.editWrites()
      const patches = []
      f.mock.afterUpdate = (name, patch) => { if (name === 'anniversaries') patches.push(structuredClone(patch)) }
      await click(a, '保存修改')
      const extra = f.editWrites() - before
      console.log(`编译 WXML 双人 P2 ${oldEditCloud ? '旧逻辑' : '新逻辑'}：${mixed ? '混合修改' : '同目标'}额外更新 ${extra}${a.data.editConflict ? '，误报冲突' : ''}`)
      assert.equal(extra, !oldEditCloud && mixed ? 1 : 0)
      assert.deepEqual(patches, !oldEditCloud && mixed ? [{ yearly: false, version: 2 }] : [])
      assert.equal(f.records()[0].version, !oldEditCloud && mixed ? 2 : 1)
      assert.equal(f.records()[0].title, '共同名称')
      assert.equal(f.records()[0].remind, true)
      if (oldEditCloud) {
        assert.match(a.data.editConflict, /名称已被修改/)
      } else {
        assert.equal(a.data.editingId, '')
        assert.equal(a.data.editConflict, '')
        assert.equal(Object.keys(f.receipts()).length, 2, '即使目标已达到，也要能确认本次请求')
      }
    }
  }
})

test('编译 WXML：已提交后对方删除仍可确认，提交前删除仍保留草稿', async () => {
  for (const committed of [true, false]) {
    const f = fixture()
    f.seed({ _id: 'ann', title: '原名称', date: payload.date, yearly: true })
    const a = f.page
    const b = f.openPartner()
    await a.onShow()
    click(a, '编辑')
    changeField(a, 'onTitleInput', '甲的草稿')
    if (committed) {
      f.mock.transport = async (event, send) => {
        const reply = await send(event)
        if (event.action === editOnce) throw new Error('模拟回执丢失')
        return reply
      }
      await click(a, '保存修改')
      assert.equal(f.records()[0].title, '甲的草稿')
      f.mock.transport = (event, send) => send(event)
    }
    await b.onShow()
    await click(b, '删除')
    assert.equal(f.records().length, 0)
    const writes = f.editWrites()
    if (committed) {
      await a.onShow()
      assert.equal(a.data.editingMissing, true)
      await click(a, '确认上次修改')
      assert.equal(a.data.editingId, '')
    } else {
      await click(a, '保存修改')
      assert.match(text(render(a.data)), /甲的草稿/)
      assert.ok(control(a, '关闭编辑'))
    }
    assert.equal(f.records().length, 0)
    assert.equal(f.editWrites(), writes)
  }
})

for (const outcome of ['已保存后删除', '保存前删除', '旧云回执丢失后删除']) {
  test(`纪念日冷启动：${outcome}，列表缺项保留原草稿和确认语义`, async t => {
    const legacyEdit = outcome === '旧云回执丢失后删除'
    const rejected = outcome === '保存前删除'
    const f = fixture({ oldEditCloud: legacyEdit })
    const key = editOwnerKey()
    const a = f.page
    const b = f.openPartner()
    f.seed({ _id: 'ann', title: '原名称', date: payload.date, yearly: true })
    f.seed({ _id: 'other', title: '另一条纪念日', date: '2026-11-22' })
    await a.onShow()
    click(a, '编辑')
    changeField(a, 'onTitleInput', '  甲的草稿  ')
    if (rejected) {
      await b.onShow()
      await click(b, '删除')
      f.mock.beforeStorageWrite = (storageKey, value) => {
        if (storageKey === key && value.mode === 'draft') throw new Error('模拟本机写入失败')
      }
    } else {
      f.mock.transport = async (event, send) => {
        const reply = await send(event)
        if (event.action === (legacyEdit ? 'updateAnniversary' : editOnce)) {
          assert.equal(reply.ok, true)
          throw new Error('模拟回执丢失')
        }
        return reply
      }
    }
    await click(a, '保存修改')
    if (rejected) assert.ok(control(a, '重试保存草稿'))
    const pending = structuredClone(f.deviceStorage.get(key))
    assert.equal(pending.mode, legacyEdit ? 'legacy' : 'once')
    f.mock.beforeStorageWrite = undefined
    f.mock.transport = (event, send) => send(event)
    if (!rejected) {
      await b.onShow()
      await click(b, '删除')
    }
    a.onUnload()
    f.deviceStorage.delete(key.replace('_EDIT_', '_LIST_'))
    const writes = writesFor(f)
    const receipts = f.receipts()
    const requests = editCalls(f)
    f.mock.transport = (event, send) => event.action === 'listAnniversaries'
      ? { ok: false, error: '模拟列表读取失败' } : send(event)
    const reopened = f.openPage().page
    await reopened.onShow()
    const offline = text(render(reopened.data))
    assert.equal(!!control(reopened, '确认上次修改'), !legacyEdit)
    f.mock.transport = (event, send) => send(event)
    await click(reopened, '重试刷新')
    const refreshed = text(render(reopened.data))
    t.diagnostic(`离线误报缺项=${offline.includes('已不在当前列表中')}；成功回查提示结果独立=${refreshed.includes('列表无法确认上次修改是否已保存')}；额外编辑请求=${editCalls(f).length - requests.length}`)
    assert.deepEqual(editCalls(f), requests)
    assert.deepEqual(writesFor(f), writes)
    assert.deepEqual(f.deviceStorage.get(key), pending)
    assert.deepEqual(Array.from(reopened.data.list, row => row.id), ['other'])
    assert.ok(nodes(render(reopened.data)).some(node => node.attr?.userSelect && text(node) === pending.draft.title.trim()))
    assert.match(offline, /尚未从云端确认这条纪念日是否仍在列表中/)
    assert.match(refreshed, /这条纪念日未出现在最新列表中/)
    if (legacyEdit) {
      assert.match(refreshed, /当前云端无法确认上次修改/)
      assert.equal(control(reopened, '确认上次修改'), undefined)
      assert.ok(control(reopened, '放弃草稿'))
    } else {
      assert.match(refreshed, /列表无法确认上次修改是否已保存/)
      await click(reopened, '确认上次修改')
      assert.deepEqual(editCalls(f).slice(requests.length), [requests[0]])
      if (rejected) {
        assert.equal(f.deviceStorage.get(key).mode, 'draft')
        assert.deepEqual(f.deviceStorage.get(key).draft, pending.draft)
        assert.ok(control(reopened, '关闭编辑'))
      } else {
        assert.equal(reopened.data.editingId, '')
        assert.equal(f.deviceStorage.has(key), false)
        assert.equal(f.toasts.at(-1), '已更新')
      }
    }
    assert.deepEqual(f.records().map(row => row._id), ['other'])
    // The missing-row rejection can acquire and release a space lease.
    assert.deepEqual(writesFor(f).slice(0, 2), writes.slice(0, 2))
    if (!rejected) assert.equal(f.coupleWrites(), writes[2])
    assert.deepEqual(f.receipts(), receipts)
  })
}

test('纪念日冷启动：与删除回执同名的传输异常仍保留原确认请求', async t => {
  const f = fixture()
  f.seed({ _id: 'ann', title: '原名称', date: payload.date, yearly: true })
  await f.page.onShow()
  click(f.page, '编辑')
  changeField(f.page, 'onTitleInput', '甲的草稿')
  f.mock.transport = async (event, send) => {
    const reply = await send(event)
    if (event.action === editOnce) throw new Error('模拟回执丢失')
    return reply
  }
  await click(f.page, '保存修改')
  const key = editOwnerKey()
  const pending = structuredClone(f.deviceStorage.get(key))
  const writes = writesFor(f)
  const receipts = f.receipts()
  f.page.onUnload()
  const reopened = f.openPage().page
  await reopened.onShow()
  f.mock.transport = (event, send) => {
    if (event.action === editOnce) throw new Error('纪念日不存在')
    return send(event)
  }
  await click(reopened, '确认上次修改')
  t.diagnostic(`传输异常后本机模式=${f.deviceStorage.get(key)?.mode}；仍可确认=${!!control(reopened, '确认上次修改')}`)
  assert.deepEqual(f.deviceStorage.get(key), pending)
  assert.match(text(render(reopened.data)), /修改结果未确认，请重试/)
  assert.ok(control(reopened, '确认上次修改'))
  assert.deepEqual(Array.from(reopened.data.list, row => row.id), ['ann'])
  f.mock.transport = (event, send) => send(event)
  await click(reopened, '确认上次修改')
  assert.equal(reopened.data.editingId, '')
  const attempts = editCalls(f)
  assert.deepEqual(attempts, Array(3).fill(attempts[0]))
  assert.deepEqual(writesFor(f), writes)
  assert.deepEqual(f.receipts(), receipts)
})

test('编译 WXML：真正冲突保持整次原状，按当前值继续时使用新编号', async () => {
  const f = fixture()
  const { a, b, load } = openPairedEdit(f, { _id: 'ann', title: '原名称', date: payload.date, yearly: true })
  await load()
  changeField(a, 'onTitleInput', '甲的草稿')
  changeField(a, 'onPickRepeat', '1')
  changeField(b, 'onTitleInput', '乙的名称')
  changeField(b, 'onPickDate', '2026-11-22')
  await click(b, '保存修改')
  const writes = f.editWrites()
  await click(a, '保存修改')
  assert.equal(f.editWrites(), writes)
  assert.equal(f.records()[0].yearly, true)
  assert.ok(control(a, '保存修改').attr.disabled)
  assert.match(text(render(a.data)), /名称已被修改.*当前名称：乙的名称/)
  click(a, '保留我的修改，继续编辑')
  assert.equal(a.data.titleDraft, '甲的草稿')
  assert.equal(a.data.yearlyDraft, false)
  assert.equal(a.data.dateDraft, '2026-11-22')
  await click(a, '保存修改')
  const [, rejected, accepted] = f.calls.filter(call => call.action === editOnce)
  assert.notEqual(rejected.payload.requestId, accepted.payload.requestId)
  assert.equal(f.editWrites(), writes + 1)
  assert.equal(f.records()[0].title, '甲的草稿')
  assert.equal(f.records()[0].date, '2026-11-22')
  assert.equal(f.records()[0].yearly, false)
})

test('编译 WXML：旧云可首次编辑，回执丢失后冷重开保留草稿且不重放旧写入', async () => {
  const f = fixture({ oldEditCloud: true })
  const { a, b, load } = openPairedEdit(f, { _id: 'ann', title: '原名称', date: payload.date, yearly: true })
  await load()
  changeField(a, 'onTitleInput', '甲的草稿')
  let lose = true
  f.mock.transport = async (event, send) => {
    const reply = await send(event)
    if (lose && event.action === 'updateAnniversary') {
      lose = false
      assert.equal(reply.ok, true)
      throw new Error('模拟旧云回执丢失')
    }
    return reply
  }
  await click(a, '保存修改')
  assert.equal(f.records()[0].title, '甲的草稿')
  assert.deepEqual(f.calls.filter(call => updateActions.has(call.action)).map(call => call.action), [editOnce, 'updateAnniversary'])
  assert.equal(Object.keys(f.receipts()).length, 0)
  await f.main({ action: 'updateAnniversary', payload: {
    coupleId: 'space', anniversaryId: 'ann', title: '乙的名称', date: payload.date, yearly: true,
  } }, 'member-b')
  a.onUnload()
  const reopened = f.openPage().page
  await reopened.onShow()
  assert.equal(reopened.data.titleDraft, '甲的草稿')
  assert.match(text(render(reopened.data)), /当前云端无法确认上次修改/)
  assert.equal(control(reopened, '确认上次修改'), undefined)
  const writes = f.editWrites()
  await reopened.onConfirmEdit()
  await click(reopened, '刷新后重新编辑')
  assert.equal(f.editWrites(), writes)
  assert.equal(f.records()[0].title, '乙的名称')
  assert.equal(reopened.data.titleDraft, '甲的草稿')
  await click(reopened, '保存修改')
  const attempts = f.calls.filter(call => call.action === editOnce)
  assert.notEqual(attempts[0].payload.requestId, attempts[1].payload.requestId)
  assert.equal(f.editWrites(), writes + 1)
  assert.equal(f.records()[0].title, '甲的草稿')
  assert.ok(b.data.editingId, '乙使用独立的页面会话')
})

for (const partnerChange of ['改名和改日期', '只改日期', '删除', '回执晚于卸载']) {
  test(`第48轮：旧版编辑已保存但清理失败，重开后保留已保存状态（${partnerChange}）`, async t => {
    const f = fixture({ oldEditCloud: true })
    const a = f.page
    f.seed({ _id: 'ann', title: '原名称', date: payload.date, yearly: true })
    await a.onShow()
    await click(a, '编辑')
    changeField(a, 'onTitleInput', '甲已保存的名称')
    f.mock.beforeStorageRemove = key => {
      if (key === editOwnerKey()) throw new Error('模拟本机删除失败')
    }
    if (partnerChange === '回执晚于卸载') {
      f.mock.transport = async (event, send) => {
        const reply = await send(event)
        if (event.action === 'updateAnniversary') a.onUnload()
        return reply
      }
    }
    await click(a, '保存修改')
    const pending = f.deviceStorage.get(editOwnerKey())
    assert.ok(pending?.requestId)
    assert.equal(f.records()[0].title, '甲已保存的名称')
    assert.equal(f.editWrites(), 1)
    if (!a.unloaded) a.onUnload()
    if (partnerChange === '删除') {
      const partner = f.openPartner()
      await partner.onShow()
      await click(partner, '删除')
    } else {
      const reply = await f.main({ action: 'updateAnniversary', payload: {
        coupleId: 'space', anniversaryId: 'ann',
        title: partnerChange === '只改日期' ? '甲已保存的名称' : '乙的名称', date: '2026-11-22', yearly: false,
      } }, 'member-b')
      assert.equal(reply.ok, true)
    }
    const requests = f.calls.filter(call => updateActions.has(call.action))
    const records = structuredClone(f.records())
    const writes = f.editWrites()
    const reopened = f.openPage().page
    await reopened.onShow()
    const output = text(render(reopened.data))
    const restart = control(reopened, '刷新后重新编辑')
    if (restart) await tap(reopened, restart)
    t.diagnostic(`重开提示=${output}；显示重编=${!!restart}；表单=${reopened.data.titleDraft}/${reopened.data.dateDraft}/${reopened.data.yearlyDraft}；写入=${f.editWrites()}`)
    assert.match(output, /修改已保存，无法在本机清除草稿，请重试/)
    assert.doesNotMatch(output, /当前云端无法确认上次修改/)
    assert.equal(restart, undefined)
    assert.equal(control(reopened, '保存修改'), undefined)
    await click(reopened, '重试清除草稿')
    assert.deepEqual(f.deviceStorage.get(editOwnerKey()), pending)
    f.mock.beforeStorageRemove = undefined
    await click(reopened, '重试清除草稿')
    assert.equal(reopened.data.editingId, '')
    assert.equal(f.deviceStorage.has(editOwnerKey()), false)
    assert.deepEqual(Array.from(reopened.data.list, ({ title, date, yearly }) => ({ title, date, yearly })),
      records.map(({ title, date, yearly }) => ({ title, date, yearly })))
    assert.deepEqual(f.records(), records)
    assert.equal(f.editWrites(), writes)
    assert.deepEqual(f.calls.filter(call => updateActions.has(call.action)), requests)
  })
}

test('第48轮：旧版编辑未收到成功回执，刷新失败保留草稿，重编采用伙伴更新的未改字段', async () => {
  const f = fixture({ oldEditCloud: true })
  const a = f.page
  f.seed({ _id: 'ann', title: '原名称', date: payload.date, yearly: true })
  await a.onShow()
  await click(a, '编辑')
  changeField(a, 'onTitleInput', '甲的待确认名称')
  f.mock.transport = async (event, send) => {
    const reply = await send(event)
    if (event.action === 'updateAnniversary') throw new Error('模拟旧版回执丢失')
    return reply
  }
  await click(a, '保存修改')
  const pending = f.deviceStorage.get(editOwnerKey())
  assert.equal(pending.mode, 'legacy')
  a.onUnload()
  const reply = await f.main({ action: 'updateAnniversary', payload: {
    coupleId: 'space', anniversaryId: 'ann', title: '乙的名称', date: '2026-11-22', yearly: false,
  } }, 'member-b')
  assert.equal(reply.ok, true)
  const reopened = f.openPage().page
  let failRefresh = false
  f.mock.transport = (event, send) => failRefresh && event.action === 'listAnniversaries'
    ? { ok: false, error: '模拟列表刷新失败' } : send(event)
  await reopened.onShow()
  assert.match(text(render(reopened.data)), /当前云端无法确认上次修改/)
  const requests = f.calls.filter(call => updateActions.has(call.action))
  const writes = f.editWrites()
  failRefresh = true
  await click(reopened, '刷新后重新编辑')
  assert.match(text(render(reopened.data)), /纪念日列表刷新失败/)
  assert.deepEqual(f.deviceStorage.get(editOwnerKey()), pending)
  failRefresh = false
  await click(reopened, '刷新后重新编辑')
  const rebased = f.deviceStorage.get(editOwnerKey())
  assert.notEqual(rebased.requestId, pending.requestId)
  assert.deepEqual(rebased.baseline, { title: '乙的名称', date: '2026-11-22', yearly: false })
  assert.deepEqual(rebased.draft, { title: '甲的待确认名称', date: '2026-11-22', yearly: false })
  assert.equal(f.editWrites(), writes)
  assert.deepEqual(f.calls.filter(call => updateActions.has(call.action)), requests)
  await click(reopened, '保存修改')
  assert.deepEqual(f.calls.filter(call => call.action === 'updateAnniversary').at(-1).payload.changes, { title: '甲的待确认名称' })
  assert.equal(f.editWrites(), writes + 1)
})

for (const entry of ['刷新后重新编辑', '刷新期间收到成功回执', '确认上次修改', '放弃草稿']) {
  test(`第49轮：已打开的第二页识别旧版保存结果（${entry}）`, async t => {
    const f = fixture({ oldEditCloud: true })
    const a = f.page
    f.seed({ _id: 'ann', title: '原名称', date: payload.date, yearly: true })
    await a.onShow()
    click(a, '编辑')
    changeField(a, 'onTitleInput', '甲已保存的名称')
    const initialAction = entry === '确认上次修改' ? editOnce : 'updateAnniversary'
    let initialReached
    let releaseInitial
    const initialStarted = new Promise(resolve => { initialReached = resolve })
    const initialGate = new Promise(resolve => { releaseInitial = resolve })
    let legacyReached
    let releaseLegacy
    const legacyStarted = new Promise(resolve => { legacyReached = resolve })
    const legacyGate = new Promise(resolve => { releaseLegacy = resolve })
    f.mock.transport = async (event, send) => {
      const reply = await send(event)
      if (event.action === initialAction) {
        initialReached()
        await initialGate
      }
      if (event.action === 'updateAnniversary') {
        assert.equal(reply.ok, true)
        legacyReached()
        await legacyGate
      }
      return reply
    }
    f.mock.beforeStorageRemove = key => {
      if (key === editOwnerKey()) throw new Error('模拟本机删除失败')
    }
    const submit = click(a, '保存修改')
    await initialStarted
    const reopened = f.openPage().page
    await reopened.onShow()
    const label = entry === '刷新期间收到成功回执' ? '刷新后重新编辑' : entry
    assert.ok(control(reopened, label))
    assert.equal(f.deviceStorage.get(editOwnerKey()).mode, initialAction === editOnce ? 'once' : 'legacy')
    releaseInitial()
    await legacyStarted
    a.onUnload()
    const partner = f.openPartner()
    await partner.onShow()
    click(partner, '编辑')
    changeField(partner, 'onTitleInput', '乙的新名称')
    changeField(partner, 'onPickDate', '2026-11-22')
    f.mock.transport = (event, send) => send(event)
    await click(partner, '保存修改')
    assert.equal(f.records()[0].title, '乙的新名称')
    const requests = editCalls(f)
    const writes = writesFor(f)
    const records = structuredClone(f.records())
    let refreshing
    let releaseRefresh
    if (entry === '刷新期间收到成功回执') {
      let refreshReached
      const refreshStarted = new Promise(resolve => { refreshReached = resolve })
      const refreshGate = new Promise(resolve => { releaseRefresh = resolve })
      f.mock.transport = async (event, send) => {
        const reply = await send(event)
        if (event.action === 'listAnniversaries') {
          refreshReached()
          await refreshGate
        }
        return reply
      }
      refreshing = click(reopened, label)
      await refreshStarted
    }
    releaseLegacy()
    await submit
    const saved = structuredClone(f.deviceStorage.get(editOwnerKey()))
    assert.equal(saved.mode, 'saved')
    if (refreshing) {
      releaseRefresh()
      await refreshing
    } else await click(reopened, label)
    const output = text(render(reopened.data))
    const save = control(reopened, '保存修改')
    t.diagnostic(`显示重编=${!!control(reopened, '刷新后重新编辑')}；显示确认=${!!control(reopened, '确认上次修改')}；显示可提交表单=${!!save && !save.attr.disabled}；额外更新请求=${editCalls(f).length - requests.length}；额外数据库写入=${f.editWrites() - writes[1]}；提示=${reopened.data.saveError}`)
    assert.deepEqual(f.deviceStorage.get(editOwnerKey()), saved)
    assert.deepEqual(editCalls(f), requests)
    assert.deepEqual(writesFor(f), writes)
    assert.equal(save, undefined)
    assert.match(output, /修改已保存，无法在本机清除草稿，请重试/)
    for (const staleLabel of ['确认上次修改', '刷新后重新编辑', '放弃草稿']) {
      assert.equal(control(reopened, staleLabel), undefined)
    }
    await click(reopened, '重试清除草稿')
    assert.deepEqual(f.deviceStorage.get(editOwnerKey()), saved)
    f.mock.beforeStorageRemove = undefined
    await click(reopened, '重试清除草稿')
    assert.equal(reopened.data.editingId, '')
    assert.equal(f.deviceStorage.has(editOwnerKey()), false)
    assert.deepEqual(f.records(), records)
    assert.deepEqual(editCalls(f), requests)
    assert.deepEqual(writesFor(f), writes)
  })
}

for (const entry of ['返回页面', '重试列表刷新', '手动清除', '已删除条目', '较新编辑草稿']) {
  test(`第50轮：两个纪念日编辑清理面板（${entry}）`, async t => {
    const f = fixture({ oldEditCloud: true })
    const a = f.page
    const key = editOwnerKey()
    f.seed({ _id: 'ann', title: '原名称', date: payload.date, yearly: true })
    await a.onShow()
    click(a, '添加纪念日')
    changeField(a, 'onTitleInput', '未提交的新增表单')
    changeField(a, 'onPickDate', '2026-11-21')
    changeField(a, 'onPickRepeat', '1')
    click(a, '编辑')
    changeField(a, 'onTitleInput', '已保存的名称')
    let removes = 0
    f.mock.beforeStorageRemove = removedKey => {
      if (removedKey !== key) return
      removes++
      throw new Error('模拟本机删除失败')
    }
    await click(a, '保存修改')
    const saved = f.deviceStorage.get(key)
    assert.equal(saved.mode, 'saved')
    a.onHide()
    const b = f.openPage().page
    await b.onShow()
    for (const page of [a, b]) {
      assert.ok(control(page, '重试清除草稿'))
      assert.equal(control(page, '保存修改'), undefined)
    }
    if (entry === '已删除条目') {
      const partner = f.openPartner()
      await partner.onShow()
      await click(partner, '删除')
      await a.onShow()
      assert.equal(a.data.editingMissing, true)
      assert.ok(control(a, '重试清除草稿'))
    } else {
      const reply = await f.main({ action: 'updateAnniversary', payload: {
        coupleId: 'space', anniversaryId: 'ann', title: '伙伴的新名称', date: '2026-11-22', yearly: false,
      } }, 'member-b')
      assert.equal(reply.ok, true)
    }
    if (entry === '重试列表刷新') await a.onShow() // 先加载伙伴的新值，再模拟列表刷新失败。
    let failList = entry === '重试列表刷新'
    let failEdit = false
    f.mock.transport = (event, send) => {
      if (failList && event.action === 'listAnniversaries') return { ok: false, error: '模拟列表读取失败' }
      if (failEdit && event.action === editOnce) throw new Error('模拟更新请求未送达')
      return send(event)
    }
    await a.onShow()
    assert.ok(control(a, '重试清除草稿'), '同一草稿仍存在时保留清理面板')
    assert.equal(removes, 1, '页面刷新不主动删除仍存在的草稿')
    f.mock.beforeStorageRemove = removedKey => { if (removedKey === key) removes++ }
    await click(b, '重试清除草稿')
    assert.equal(f.deviceStorage.has(key), false)
    assert.equal(b.data.editingId, '')
    assert.equal(removes, 2)
    if (entry === '较新编辑草稿') {
      await b.onShow()
      click(b, '编辑')
      changeField(b, 'onTitleInput', '另一页的较新草稿')
      failEdit = true
      await click(b, '保存修改')
      assert.notEqual(f.deviceStorage.get(key)?.requestId, saved.requestId)
    }
    const current = f.deviceStorage.get(key)
    const writes = writesFor(f)
    const requests = editCalls(f)
    const records = structuredClone(f.records())
    const toastCount = f.toasts.length
    if (entry === '手动清除') {
      await click(a, '重试清除草稿')
    } else if (entry === '重试列表刷新') {
      f.mock.beforeStorageRead = readKey => { if (readKey === key) throw new Error('模拟本机读取失败') }
      await click(a, '重试刷新')
      assert.ok(control(a, '重试清除草稿'), '本机读取失败时不能视为已清除')
      f.mock.beforeStorageRead = undefined
      failList = false
      await click(a, '重试刷新')
    } else {
      await a.onShow()
    }
    const retry = control(a, '重试清除草稿')
    t.diagnostic(`旧页仍显示清理=${!!retry}；编辑面板=${a.data.editingId || '已关闭'}；额外更新请求=${editCalls(f).length - requests.length}；额外数据库写入=${f.editWrites() - writes[1]}；本机删除次数=${removes}`)
    if (entry === '较新编辑草稿') {
      await tap(a, retry)
      assert.match(text(render(a.data)), /本机已有更新的纪念日草稿，请重新打开页面/)
      assert.equal(control(a, '保存修改'), undefined)
      const reopened = f.openPage().page
      await reopened.onShow()
      assert.equal(reopened.data.titleDraft, '另一页的较新草稿')
      assert.ok(control(reopened, '确认上次修改'))
    } else {
      assert.equal(retry, undefined)
      assert.equal(a.data.editingId, '')
      assert.equal(a.data.editingMissing, false)
      assert.equal(a.data.saveError, '')
      assert.ok(control(a, '保存'), '恢复先前的新增表单')
      assert.deepEqual([a.data.titleDraft, a.data.dateDraft, a.data.yearlyDraft], ['未提交的新增表单', '2026-11-21', false])
      if (entry !== '手动清除') assert.equal(f.toasts.length, toastCount)
      if (entry !== '已删除条目') {
        click(a, '编辑')
        assert.deepEqual([a.data.titleDraft, a.data.dateDraft, a.data.yearlyDraft], ['伙伴的新名称', '2026-11-22', false])
        assert.ok(control(a, '保存修改'))
        click(a, '取消')
        assert.ok(control(a, '保存'))
      }
    }
    assert.equal(removes, 2)
    assert.deepEqual(f.deviceStorage.get(key), current)
    assert.deepEqual(f.records(), records)
    assert.deepEqual(writesFor(f), writes)
    assert.deepEqual(editCalls(f), requests)
  })
}

test('第52轮：条目删除已确认，草稿写入失败时仍能复制并单独重试', async t => {
  const f = fixture()
  const a = f.page
  const key = editOwnerKey()
  f.seed({ _id: 'ann', title: '原名称', date: payload.date, yearly: true })
  f.seed({ _id: 'other', title: '另一个纪念日', date: payload.date, yearly: true })
  await a.onShow()
  click(a, '编辑')
  changeField(a, 'onTitleInput', '甲的草稿')
  changeField(a, 'onPickDate', '2026-11-25')
  const partner = f.openPartner()
  await partner.onShow()
  await click(partner, '删除')
  assert.deepEqual(f.records().map(row => row._id), ['other'])

  f.mock.transport = (event, send, author) => {
    if (author === 'member-a' && event.action === 'listAnniversaries') {
      return { ok: false, error: '模拟列表读取失败' }
    }
    return send(event)
  }
  let cannotWrite = true
  f.mock.beforeStorageWrite = (storageKey, value) => {
    if (cannotWrite && storageKey === key && value.mode === 'draft') throw new Error('模拟本机写入失败')
  }
  const before = writesFor(f)
  const records = structuredClone(f.records())
  const receipts = f.receipts()
  const attempts = editCalls(f).length
  await click(a, '保存修改')
  const pending = structuredClone(f.deviceStorage.get(key))
  assert.equal(pending.mode, 'once')
  const [request] = editCalls(f).slice(attempts)
  assert.equal(request.action, editOnce)
  assert.equal(request.payload.anniversaryId, 'ann')
  assert.equal(request.payload.requestId, pending.requestId)
  assert.deepEqual(request.payload.baseline, { title: '原名称', date: payload.date, yearly: true })
  assert.deepEqual(request.payload.changes, { title: '甲的草稿', date: '2026-11-25' })
  const afterReceipt = writesFor(f)
  assert.deepEqual(afterReceipt.slice(0, 2), before.slice(0, 2))
  await click(a, '重试保存草稿')
  const failedView = render(a.data)
  t.diagnostic(`本机草稿=${pending.mode}；列表条目=${a.data.list.length}；草稿可复制=${nodes(failedView).some(node => node.attr?.userSelect && text(node) === '甲的草稿')}`)
  assert.deepEqual(a.data.list.map(row => row.id), ['other'])
  assert.match(text(failedView), /无法在本机保存纪念日草稿/)
  assert.ok(nodes(failedView).some(node => node.attr?.userSelect && text(node) === '甲的草稿'))
  assert.equal(control(a, '确认上次修改'), undefined)
  assert.deepEqual(f.deviceStorage.get(key), pending)
  assert.deepEqual(writesFor(f), afterReceipt)
  assert.equal(editCalls(f).length, attempts + 1)

  cannotWrite = false
  await click(a, '重试保存草稿')
  const stored = f.deviceStorage.get(key)
  assert.equal(stored.mode, 'draft')
  assert.deepEqual(stored.draft, { title: '甲的草稿', date: '2026-11-25', yearly: true })
  assert.notEqual(stored.requestId, pending.requestId)
  for (const page of [a, f.openPage().page]) {
    if (page !== a) await page.onShow()
    const view = render(page.data)
    assert.deepEqual(page.data.list.map(row => row.id), ['other'])
    assert.match(text(view), /已不在列表中，无法保存修改/)
    assert.ok(nodes(view).some(node => node.attr?.userSelect && text(node) === '甲的草稿'))
    assert.ok(control(page, '关闭编辑'))
    assert.equal(control(page, '重试保存草稿'), undefined)
    assert.equal(control(page, '重试获取当前值'), undefined)
  }
  assert.deepEqual(writesFor(f), afterReceipt)
  assert.deepEqual(f.records(), records)
  assert.deepEqual(f.receipts(), receipts)
  assert.equal(editCalls(f).length, attempts + 1)
})

async function deletedEditWithFailedDraftWrite() {
  const f = fixture()
  const key = editOwnerKey()
  f.seed({ _id: 'ann', title: '原名称', date: payload.date, yearly: true })
  await f.page.onShow()
  click(f.page, '编辑')
  f.title('未保存的名称')
  const partner = f.openPartner()
  await partner.onShow()
  await click(partner, '删除')
  const failures = []
  f.mock.transport = async (event, send) => {
    if (event.action === 'listAnniversaries') return { ok: false, error: '模拟列表读取失败' }
    const result = await send(event)
    if (event.action === editOnce) failures.push(result.error)
    return result
  }
  f.mock.beforeStorageWrite = (storageKey, value) => {
    if (storageKey === key && value.mode === 'draft') throw new Error('模拟本机写入失败')
  }
  await click(f.page, '保存修改')
  assert.deepEqual(failures, ['纪念日不存在'])
  assert.ok(control(f.page, '重试保存草稿'))
  const pending = structuredClone(f.deviceStorage.get(key))
  assert.equal(pending.mode, 'once')
  return { f, key, pending }
}

for (const recover of [false, true]) {
  test(`第53轮：卸载重开后只重试本机保存（${recover ? '写入恢复' : '持续失败'}）`, async t => {
    const { f, key, pending } = await deletedEditWithFailedDraftWrite()
    const writes = writesFor(f)
    const requests = editCalls(f).length
    const receipts = f.receipts()
    f.page.onUnload()
    const reopened = f.reopen()
    await reopened.onShow()
    const confirms = !!control(reopened, '确认上次修改')
    if (confirms) await click(reopened, '确认上次修改')
    t.diagnostic(`重开显示确认=${confirms}；额外编辑请求=${editCalls(f).length - requests}`)
    assert.equal(editCalls(f).length - requests, 0)
    assert.equal(confirms, false)
    assert.match(text(render(reopened.data)), /纪念日列表刷新失败/)
    assert.ok(nodes(render(reopened.data)).some(node => node.attr?.userSelect && text(node) === pending.draft.title))
    if (recover) f.mock.beforeStorageWrite = undefined
    await click(reopened, '重试保存草稿')
    const stored = f.deviceStorage.get(key)
    if (recover) {
      assert.equal(stored.mode, 'draft')
      assert.notEqual(stored.requestId, pending.requestId)
      assert.deepEqual(stored.draft, pending.draft)
      assert.ok(control(reopened, '关闭编辑'))
      assert.equal(control(reopened, '重试保存草稿'), undefined)
    } else {
      assert.deepEqual(stored, pending)
      assert.match(text(render(reopened.data)), /无法在本机保存纪念日草稿/)
      assert.ok(control(reopened, '重试保存草稿'))
    }
    reopened.onUnload()
    const freshProcess = f.openPage().page
    await freshProcess.onShow()
    assert.equal(!!control(freshProcess, '确认上次修改'), !recover)
    assert.equal(!!control(freshProcess, '关闭编辑'), recover)
    assert.deepEqual(writesFor(f), writes)
    assert.deepEqual(f.receipts(), receipts)
    assert.equal(editCalls(f).length, requests)
  })
}

test('第53轮：换账号或本机待确认内容已改变时不复用删除回执', async () => {
  const { f, key, pending } = await deletedEditWithFailedDraftWrite()
  const requests = editCalls(f).length
  const writes = writesFor(f)
  f.setIdentity({ coupleId: 'other' })
  const other = f.reopen()
  await other.onShow()
  assert.equal(control(other, '重试保存草稿'), undefined)
  assert.equal(other.data.titleDraft, '')

  f.setIdentity()
  const reopened = f.reopen()
  await reopened.onShow()
  assert.ok(control(reopened, '重试保存草稿'))
  const newer = { ...pending, draft: { ...pending.draft, title: '较新的内容' }, changes: { title: '较新的内容' } }
  f.deviceStorage.set(key, newer)
  f.mock.beforeStorageWrite = undefined
  await click(reopened, '重试保存草稿')
  assert.match(text(render(reopened.data)), /本机已有更新的纪念日草稿/)
  const latest = f.reopen()
  await latest.onShow()
  assert.ok(control(latest, '确认上次修改'))
  assert.equal(latest.data.titleDraft, newer.draft.title)
  assert.deepEqual(f.deviceStorage.get(key), newer)
  assert.equal(editCalls(f).length, requests)
  assert.deepEqual(writesFor(f), writes)
})

for (const outcome of ['伙伴已删除', '日期冲突', '改期后仅改名称']) {
  test(`第51轮：清理面板关闭后从缓存编辑（${outcome}）`, async t => {
    const f = fixture()
    const a = f.page
    const key = editOwnerKey()
    f.seed({ _id: 'ann', title: '原名称', date: payload.date, yearly: true })
    await a.onShow()
    click(a, '编辑')
    changeField(a, 'onTitleInput', '已保存的名称')
    f.mock.beforeStorageRemove = removedKey => {
      if (removedKey === key) throw new Error('模拟本机清除失败')
    }
    await click(a, '保存修改')
    assert.ok(control(a, '重试清除草稿'))
    a.onHide()
    const otherPage = f.openPage().page
    await otherPage.onShow()
    f.mock.beforeStorageRemove = undefined
    await click(otherPage, '确认上次修改')
    assert.equal(f.deviceStorage.has(key), false)

    const partner = f.openPartner()
    await partner.onShow()
    if (outcome === '伙伴已删除') {
      await click(partner, '删除')
      assert.equal(f.records().length, 0)
    } else {
      click(partner, '编辑')
      changeField(partner, 'onPickDate', '2026-11-24')
      changeField(partner, 'onPickRepeat', '1')
      await click(partner, '保存修改')
      assert.equal(f.records()[0].date, '2026-11-24')
    }
    let failList = true
    f.mock.transport = (event, send, author) => {
      if (failList && author === 'member-a' && event.action === 'listAnniversaries') {
        return { ok: false, error: '模拟列表读取失败' }
      }
      return send(event)
    }
    await a.onShow()
    assert.equal(control(a, '重试清除草稿'), undefined)
    assert.match(text(render(a.data)), /正在显示上次加载的纪念日/)
    click(a, '编辑')
    assert.deepEqual([a.data.titleDraft, a.data.dateDraft, a.data.yearlyDraft], ['已保存的名称', payload.date, true])
    changeField(a, 'onTitleInput', ' 甲的草稿 ')
    if (outcome !== '改期后仅改名称') changeField(a, 'onPickDate', '2026-11-25')
    const records = structuredClone(f.records())
    const receipts = f.receipts()
    const writes = writesFor(f).slice(0, 2)
    const attempts = editCalls(f).length
    await click(a, '保存修改')
    const view = render(a.data)
    const stored = f.deviceStorage.get(key)
    const extraWrites = f.editWrites() - writes[1]
    t.diagnostic(`提交请求=${editCalls(f).length - attempts}；条目更新=${extraWrites}；草稿=${stored?.mode ?? '已清除'}；关闭编辑=${!!control(a, '关闭编辑')}；重试获取当前值=${!!control(a, '重试获取当前值')}；日期冲突提示=${text(view).includes('日期已被修改')}`)
    const [request] = editCalls(f).slice(attempts)
    assert.equal(editCalls(f).length, attempts + 1)
    assert.equal(request.action, editOnce)
    assert.deepEqual(request.payload.baseline, { title: '已保存的名称', date: payload.date, yearly: true })
    if (outcome === '改期后仅改名称') {
      assert.deepEqual(request.payload.changes, { title: '甲的草稿' })
      assert.equal(extraWrites, 1)
      assert.equal(stored, undefined)
      assert.equal(a.data.editingId, '')
      assert.deepEqual([f.records()[0].title, f.records()[0].date, f.records()[0].yearly], ['甲的草稿', '2026-11-24', false])
      assert.match(text(view), /2026-11-24 · 一次性/)
      return
    }
    assert.deepEqual(f.records(), records)
    assert.deepEqual(f.receipts(), receipts)
    assert.equal(stored.mode, 'draft')
    assert.deepEqual(stored.draft, { title: ' 甲的草稿 ', date: '2026-11-25', yearly: true })
    assert.equal(control(a, '确认上次修改'), undefined)
    if (outcome === '伙伴已删除') {
      for (const page of [a, f.openPage().page]) {
        if (page !== a) await page.onShow()
        const missingView = render(page.data)
        assert.match(text(missingView), /已不在列表中，无法保存修改/)
        assert.match(text(missingView), /日期：2026-11-25 · 每年/)
        assert.ok(nodes(missingView).some(node => node.attr?.userSelect && text(node) === '甲的草稿'))
        assert.ok(control(page, '关闭编辑'))
        assert.ok(control(page, '重试刷新'))
        assert.equal(control(page, '重试获取当前值'), undefined)
        assert.equal(control(page, '保存修改'), undefined)
      }
      await click(a, '关闭编辑')
      assert.equal(f.deviceStorage.has(key), false)
      assert.equal(control(a, '编辑'), undefined)
    } else {
      assert.match(text(view), /日期已被修改。你的草稿已保留/)
      assert.match(text(view), /无法获取当前值/)
      assert.equal(control(a, '保留我的修改，继续编辑'), undefined)
      assert.ok(control(a, '保存修改').attr.disabled)
      failList = false
      await click(a, '重试获取当前值')
      assert.match(text(render(a.data)), /当前日期：2026-11-24 · 当前重复：一次性/)
      click(a, '保留我的修改，继续编辑')
      assert.deepEqual([a.data.titleDraft, a.data.dateDraft, a.data.yearlyDraft], [' 甲的草稿 ', '2026-11-25', false])
      assert.deepEqual(f.deviceStorage.get(key).baseline, { title: '已保存的名称', date: '2026-11-24', yearly: false })
      assert.ok(!control(a, '保存修改').attr.disabled)
    }
    assert.equal(editCalls(f).length, attempts + 1)
    assert.deepEqual(writesFor(f).slice(0, 2), writes)
    assert.deepEqual(f.receipts(), receipts)
  })
}

for (const entry of ['返回后可进入编辑', '保留较新新增草稿']) {
  test(`第50轮：两个纪念日新增清理面板（${entry}）`, async t => {
    const f = fixture()
    const a = f.page
    await a.onShow()
    click(a, '添加纪念日')
    changeField(a, 'onTitleInput', '已添加的名称')
    let removes = 0
    let failRemove = true
    f.mock.beforeStorageRemove = () => {
      removes++
      if (failRemove) throw new Error('模拟本机删除失败')
    }
    await click(a, '保存')
    a.onHide()
    const b = f.openPage().page
    await b.onShow()
    await click(b, '保存')
    assert.ok(control(a, '重试清除草稿'))
    assert.ok(control(b, '重试清除草稿'))
    assert.equal(f.saves().length, 2)
    assert.deepEqual(f.saves()[0], f.saves()[1])
    const key = [...f.deviceStorage.keys()].find(key => key.startsWith('OURS_ANNIVERSARY_ADD_V1:'))
    failRemove = false
    await click(b, '重试清除草稿')
    assert.equal(f.deviceStorage.has(key), false)
    if (entry === '保留较新新增草稿') {
      click(b, '添加纪念日')
      changeField(b, 'onTitleInput', '另一页的较新新增')
      f.mock.transport = (event, send) => {
        if (event.action === once) throw new Error('模拟新增请求未送达')
        return send(event)
      }
      await click(b, '保存')
      const newer = f.deviceStorage.get(key)
      assert.ok(newer && newer.requestId !== f.saves()[0].payload.requestId)
    }
    const current = f.deviceStorage.get(key)
    const requests = f.saves()
    const toastCount = f.toasts.length
    await a.onShow()
    const retry = control(a, '重试清除草稿')
    t.diagnostic(`旧页仍显示清理=${!!retry}；新增面板=${a.data.showAdd}；额外新增请求=${f.saves().length - requests.length}；数据库新增写入=${f.writes()}；本机删除次数=${removes}`)
    if (current) {
      await tap(a, retry)
      assert.match(text(render(a.data)), /本机已有更新的纪念日草稿，请重新打开页面/)
      const reopened = f.openPage().page
      await reopened.onShow()
      assert.equal(reopened.data.titleDraft, '另一页的较新新增')
      assert.ok(control(reopened, '保存'))
    } else {
      assert.equal(retry, undefined)
      assert.equal(a.data.showAdd, false)
      assert.equal(f.toasts.length, toastCount)
      click(a, '编辑')
      assert.equal(a.data.titleDraft, '已添加的名称')
      assert.ok(control(a, '保存修改'))
    }
    assert.deepEqual(f.deviceStorage.get(key), current)
    assert.deepEqual(f.saves(), requests)
    assert.equal(f.writes(), 1)
    assert.equal(f.editWrites(), 0)
    assert.equal(removes, 3)
  })
}

test('编译 WXML：新版确认跨冷重开和降级，降级期间无旧写入', async () => {
  const f = fixture()
  const a = f.page
  f.seed({ _id: 'ann', title: '原名称', date: payload.date, yearly: true })
  await a.onShow()
  click(a, '编辑')
  changeField(a, 'onTitleInput', '  甲的草稿  ')
  f.mock.transport = async (event, send) => {
    const reply = await send(event)
    if (event.action === editOnce) throw new Error('模拟回执丢失')
    return reply
  }
  await click(a, '保存修改')
  a.onUnload()
  const reopened = f.openPage().page
  for (const identity of [{ openid: 'member-b' }, { coupleId: 'other' }]) {
    f.setIdentity(identity)
    await reopened.onShow()
    assert.equal(reopened.data.editingId, '', '其他账号或空间不能读到待确认的编辑')
    assert.equal(control(reopened, '确认上次修改'), undefined)
  }
  f.setIdentity()
  const oldCloud = fixture({ oldEditCloud: true })
  f.mock.transport = (event, send, author) => event.action === editOnce ? oldCloud.main(event, author) : send(event)
  await reopened.onShow()
  assert.equal(reopened.data.titleDraft, '  甲的草稿  ')
  assert.ok(control(reopened, '确认上次修改'))
  await click(reopened, '确认上次修改')
  assert.match(reopened.data.saveError, /当前云端无法确认/)
  assert.equal(f.calls.some(call => call.action === 'updateAnniversary'), false)
  f.mock.transport = (event, send) => send(event)
  await click(reopened, '确认上次修改')
  assert.equal(reopened.data.editingId, '')
  assert.equal(f.editWrites(), 1)
  const edits = f.calls.filter(call => call.action === editOnce)
  assert.deepEqual(edits, Array(3).fill(edits[0]))
})

test('历史备份形状与旧客户端兼容，云端对同编号的并发提交只接受一次', async () => {
  const f = fixture()
  const historical = { anniversaries: [{ _id: 'old-row', title: '历史名称', date: payload.date, remind: true }] }
  f.seed(JSON.parse(JSON.stringify(historical)).anniversaries[0])
  const legacyUpdate = title => f.main({ action: 'updateAnniversary', payload: {
    coupleId: 'space', anniversaryId: 'old-row', title, date: payload.date, yearly: true,
  } }, 'member-b')
  const beforeEdit = await f.main({ action: 'listAnniversaries', payload: { coupleId: 'space' } })
  assert.equal(beforeEdit.data[0].version, 0)
  const unchanged = await legacyUpdate('历史名称')
  assert.equal(unchanged.ok, true)
  assert.equal(unchanged.data.version, 0)
  assert.equal(f.editWrites(), 0)
  assert.equal(f.records()[0].version, undefined)
  const legacyEdit = await legacyUpdate('旧客户端修改')
  assert.equal(legacyEdit.ok, true)
  assert.equal(legacyEdit.data.id, 'old-row')
  assert.equal(legacyEdit.data.version, 1)
  assert.equal(legacyEdit.data.remind, true)
  assert.equal(legacyEdit.data.requestId, undefined)
  const event = { action: editOnce, payload: {
    coupleId: 'space', anniversaryId: 'old-row', requestId: `${f.now()}_sameeditid`,
    baseline: { title: legacyEdit.data.title, date: payload.date, yearly: true }, changes: { yearly: false },
  } }
  const before = f.editWrites()
  const results = await Promise.all([f.main(event, 'member-a'), f.main(event, 'member-a')])
  assert.ok(results.every(result => result.ok && result.data.requestId === event.payload.requestId))
  assert.deepEqual(results.flatMap(result => result.data.saved ? [result.data.saved.version] : []), [2])
  assert.equal(f.editWrites() - before, 1)
  const altered = { ...event, payload: { ...event.payload, changes: { title: '另一个提交' } } }
  assert.match((await f.main(altered, 'member-a')).error, /编号与提交内容不匹配/)
  assert.equal((await f.main(altered, 'member-b')).ok, true, '同编号按成员隔离')
  const list = await f.main({ action: 'listAnniversaries', payload: { coupleId: 'space' } })
  assert.equal(list.data[0].remind, true)
  assert.equal(list.data[0].title, '另一个提交')
  assert.equal(list.data[0].yearly, false)
  assert.equal('anniversaryEditReceipts' in list.data[0], false)
  assert.equal('anniversaryEditReceipts' in f.records()[0], false)
})

test('回执和业务更新同事务，达到上限保留旧回执，过期编号不会重新写入', async () => {
  const f = fixture()
  const original = { title: '原名称', date: payload.date, yearly: true }
  f.seed({ _id: 'ann', ...original })
  const event = { action: editOnce, payload: {
    coupleId: 'space', anniversaryId: 'ann', requestId: `${f.now()}_rollbackid`, baseline: original, changes: { title: '甲的新名称' },
  } }
  f.mock.afterUpdate = name => { if (name === 'anniversaries') throw new Error('模拟行写入失败') }
  assert.match((await f.main(event)).error, /模拟行写入失败/)
  assert.deepEqual(f.receipts(), {})
  assert.equal(f.editWrites(), 0)
  assert.equal(f.records()[0].title, original.title)
  delete f.mock.afterUpdate
  const day = 24 * 60 * 60 * 1000
  f.seedReceipts(Object.fromEntries(Array.from({ length: 255 }, (_, index) => [
    `existing${index}`, { fingerprint: String(index), expiresAt: f.now() + day },
  ])))
  assert.equal((await f.main(event)).ok, true)
  assert.equal(Object.keys(f.receipts()).length, 256)
  const second = { ...event, payload: { ...event.payload, requestId: `${f.now()}_neweditid1`, changes: { yearly: false } } }
  assert.match((await f.main(second)).error, /修改确认较多/)
  assert.equal((await f.main(event)).data.saved, undefined, '到上限后仍可确认已有成功记录')
  await f.main({ action: 'updateAnniversary', payload: { ...original, coupleId: 'space', anniversaryId: 'ann' } })
  f.advance(day)
  assert.match((await f.main(event)).error, /超出有效时间/)
  assert.equal(f.records()[0].title, original.title)
  second.payload.requestId = `${f.now()}_neweditid2`
  assert.equal((await f.main(second)).ok, true)
  assert.equal(Object.keys(f.receipts()).length, 1)
})

const editOwnerKey = (openid = 'member-a', coupleId = 'space') =>
  `OURS_ANNIVERSARY_EDIT_V1:${JSON.stringify([openid, coupleId])}`
const editCalls = fixture => fixture.calls.filter(call => updateActions.has(call.action))
const writesFor = f => [f.writes(), f.editWrites(), f.coupleWrites()]

async function assertReadOnlyReopen(f, page) {
  const before = writesFor(f)
  const attempts = editCalls(f).length
  await page.onShow()
  const home = await f.main({ action: 'getNextAnniversary', payload: { coupleId: 'space' } })
  assert.equal(home.ok, true)
  assert.deepEqual(writesFor(f), before, '重开页面和首页倒计时只读')
  assert.equal(editCalls(f).length, attempts, '重开不发出编辑请求')
  return home.data
}

function holdConflict(f) {
  let release
  let reachedCloud
  const reached = new Promise(resolve => { reachedCloud = resolve })
  const replyGate = new Promise(resolve => { release = resolve })
  f.mock.transport = async (event, send, author) => {
    const reply = await send(event)
    if (event.action === editOnce && author === 'member-a' && !reply.ok) {
      assert.match(reply.error, /名称已被修改/)
      reachedCloud()
      await replyGate
    }
    return reply
  }
  return { reached, release }
}

for (const departure of ['切空间', '离页']) {
  test(`编译 WXML：乙先保存，甲冲突响应晚于${departure}仍恢复输入`, async () => {
    const f = fixture()
    const { a, b, load } = openPairedEdit(f, { _id: 'ann', title: '原名称', date: payload.date, yearly: true, remind: true })
    await load()
    changeField(a, 'onTitleInput', ' 甲提交时的名称 ')
    changeField(a, 'onPickRepeat', '1')
    changeField(b, 'onTitleInput', '乙的名称')
    changeField(b, 'onPickDate', '2026-11-24')
    await click(b, '保存修改')
    const beforeRejection = f.editWrites()
    const receipts = f.receipts()
    const { reached, release } = holdConflict(f)
    const submitting = click(a, '保存修改')
    await reached
    const pending = structuredClone(f.deviceStorage.get(editOwnerKey()))
    if (departure === '切空间') {
      f.setIdentity({ coupleId: 'other' })
      await a.onShow()
    } else a.onUnload()
    release()
    await submitting
    assert.equal(f.editWrites(), beforeRejection)
    assert.deepEqual(f.receipts(), receipts)
    const before = writesFor(f)
    const rejected = f.deviceStorage.get(editOwnerKey())
    assert.equal(rejected.mode, 'draft')
    assert.deepEqual(rejected.baseline, pending.baseline)
    assert.deepEqual(rejected.draft, pending.draft)
    assert.equal(f.deviceStorage.has(editOwnerKey('member-a', 'other')), false)
    if (departure === '切空间') assert.equal(a.data.editingId, '')
    f.setIdentity()
    const restored = departure === '切空间' ? a : f.openPage().page
    const home = await assertReadOnlyReopen(f, restored)
    assert.equal(home.title, '乙的名称')
    assert.match(text(render(restored.data)), /名称已被修改.*乙的名称/)
    assert.equal(restored.data.titleDraft, ' 甲提交时的名称 ')
    assert.equal(restored.data.yearlyDraft, false)
    assert.equal(control(restored, '确认上次修改'), undefined)
    changeField(restored, 'onTitleInput', ' 甲冲突后继续输入 ')
    restored.onUnload()
    const reopened = f.openPage().page
    await assertReadOnlyReopen(f, reopened)
    assert.equal(reopened.data.titleDraft, ' 甲冲突后继续输入 ')
    click(reopened, '保留我的修改，继续编辑')
    assert.equal(reopened.data.dateDraft, '2026-11-24')
    assert.deepEqual(writesFor(f), before)
    const attempts = editCalls(f).length
    await click(reopened, '保存修改')
    const newEdits = editCalls(f).slice(attempts)
    assert.equal(newEdits.length, 1)
    assert.notEqual(newEdits[0].payload.requestId, pending.requestId)
    assert.deepEqual(newEdits[0].payload.changes, { title: '甲冲突后继续输入', yearly: false })
    assert.equal(f.editWrites(), before[1] + 1)
    assert.deepEqual(f.records()[0], {
      _id: 'ann', coupleId: 'space', title: '甲冲突后继续输入', date: '2026-11-24', yearly: false, remind: true, version: 2,
    })
  })
}

for (const reason of ['满额', '过期']) {
  test(`编译 WXML：${reason}后刷新重编，冷重开恢复最新三个字段，新一轮只提交一次`, async () => {
    const f = fixture()
    const { a, b, load } = openPairedEdit(f, { _id: 'ann', title: '原名称', date: payload.date, yearly: true, remind: true })
    await load()
    const day = 24 * 60 * 60 * 1000
    const expiresAt = f.now() + day
    changeField(b, 'onPickDate', '2026-11-24')
    await click(b, '保存修改')
    changeField(a, 'onTitleInput', '最初名称草稿')
    changeField(a, 'onPickRepeat', '1')
    if (reason === '满额') {
      f.seedReceipts({ ...f.receipts(), ...Object.fromEntries(Array.from({ length: 255 }, (_, i) => [
        `receipt${i}`, { fingerprint: String(i), expiresAt },
      ])) })
      assert.equal(Object.keys(f.receipts()).length, 256)
    } else {
      f.mock.transport = async (event, send, author) => {
        if (event.action === editOnce && author === 'member-a') throw new Error('模拟编辑请求未送达')
        return send(event)
      }
    }
    const beforeRejection = f.editWrites()
    const receipts = f.receipts()
    await click(a, '保存修改')
    const original = editCalls(f).at(-1).payload
    if (reason === '过期') {
      f.advance(day + 100)
      f.mock.transport = (event, send) => send(event)
      await click(a, '确认上次修改')
      assert.deepEqual(editCalls(f).at(-1).payload, original)
      assert.match(text(render(a.data)), /有效期已过，无法确认上次是否保存/)
    } else assert.match(text(render(a.data)), /本次修改未保存.*重试/)
    assert.equal(control(a, '确认上次修改'), undefined)
    assert.equal(f.editWrites(), beforeRejection)
    assert.deepEqual(f.receipts(), receipts)
    const before = writesFor(f)
    a.onUnload()
    const rejected = f.openPage().page
    await assertReadOnlyReopen(f, rejected)
    assert.ok(control(rejected, '刷新后重新编辑'))
    if (reason === '满额') assert.match(text(render(rejected.data)), /本次修改未保存.*重试/)
    await click(rejected, '刷新后重新编辑')
    assert.deepEqual(writesFor(f), before)
    assert.equal(rejected.data.dateDraft, '2026-11-24')
    assert.equal(rejected.data.yearlyDraft, false)
    changeField(rejected, 'onTitleInput', ' 新一轮未提交的名称 ')
    changeField(rejected, 'onPickRepeat', '0')
    rejected.onUnload()
    const reopened = f.openPage().page
    const home = await assertReadOnlyReopen(f, reopened)
    assert.deepEqual([home.title, home.date], ['原名称', '2026-11-24'])
    assert.deepEqual([reopened.data.titleDraft, reopened.data.dateDraft, reopened.data.yearlyDraft],
      [' 新一轮未提交的名称 ', '2026-11-24', true])
    if (reason === '满额') f.advance(day + 100)
    const attempts = editCalls(f).length
    await click(reopened, '保存修改')
    const newEdits = editCalls(f).slice(attempts)
    assert.equal(newEdits.length, 1)
    assert.notEqual(newEdits[0].payload.requestId, original.requestId)
    assert.deepEqual(newEdits[0].payload.changes, { title: '新一轮未提交的名称' })
    assert.equal(f.editWrites(), before[1] + 1)
    assert.deepEqual(f.records()[0], {
      _id: 'ann', coupleId: 'space', title: '新一轮未提交的名称', date: '2026-11-24', yearly: true, remind: true, version: 2,
    })
  })
}

test('编译 WXML：晚到的冲突不会覆盖同 owner 已重新编辑的快照', async () => {
  const f = fixture()
  const { a, b, load } = openPairedEdit(f, { _id: 'ann', title: '原名称', date: payload.date, yearly: true })
  await load()
  changeField(a, 'onTitleInput', '旧草稿')
  changeField(b, 'onTitleInput', '乙的名称')
  await click(b, '保存修改')
  const { reached, release } = holdConflict(f)
  const submit = click(a, '保存修改')
  await reached
  a.onUnload()
  const newer = f.openPage().page
  await assertReadOnlyReopen(f, newer)
  await click(newer, '刷新后重新编辑')
  changeField(newer, 'onTitleInput', '更新的草稿')
  changeField(newer, 'onPickDate', '2026-11-26')
  const snapshot = structuredClone(f.deviceStorage.get(editOwnerKey()))
  release()
  await submit
  assert.deepEqual(f.deviceStorage.get(editOwnerKey()), snapshot)
  const reopened = f.openPage().page
  await assertReadOnlyReopen(f, reopened)
  assert.equal(reopened.data.titleDraft, '更新的草稿')
  assert.equal(reopened.data.dateDraft, '2026-11-26')
  assert.equal(reopened.data.editConflict, '')
})

test('编译 WXML：冲突转草稿、更新基线和后续输入的存储失败均可在当前状态重试', async () => {
  const f = fixture()
  const { a, b, load } = openPairedEdit(f, { _id: 'ann', title: '原名称', date: payload.date, yearly: true })
  await load()
  const patches = []
  const setData = a.setData
  a.setData = patch => { patches.push(structuredClone(patch)); setData(patch) }
  changeField(a, 'onTitleInput', '甲的草稿')
  assert.deepEqual(patches, [])
  const input = nodes(render(a.data)).find(node => node.attr?.bindinput === 'onTitleInput')
  a[input.attr.bindblur]()
  assert.deepEqual(patches, [{ titleDraft: '甲的草稿' }])
  changeField(b, 'onTitleInput', '乙的名称')
  changeField(b, 'onPickDate', '2026-11-24')
  await click(b, '保存修改')
  let fail = true
  f.mock.beforeStorageWrite = (key, value) => {
    if (fail && key === editOwnerKey() && value.mode === 'draft') throw new Error('模拟磁盘满')
  }
  await click(a, '保存修改')
  const before = writesFor(f)
  const pending = structuredClone(f.deviceStorage.get(editOwnerKey()))
  assert.equal(pending.mode, 'once')
  assert.equal(a.data.titleDraft, '甲的草稿')
  assert.match(text(render(a.data)), /无法在本机保存纪念日草稿/)
  assert.equal(control(a, '确认上次修改'), undefined)
  await click(a, '重试保存草稿')
  assert.deepEqual(f.deviceStorage.get(editOwnerKey()), pending)
  const attempts = editCalls(f).length
  fail = false
  await click(a, '重试保存草稿')
  assert.ok(control(a, '保留我的修改，继续编辑'))
  const conflictDraft = structuredClone(f.deviceStorage.get(editOwnerKey()))
  fail = true
  click(a, '保留我的修改，继续编辑')
  assert.deepEqual(f.deviceStorage.get(editOwnerKey()), conflictDraft)
  assert.equal(a.data.dateDraft, payload.date)
  assert.equal(control(a, '保存修改').attr.disabled, true)
  fail = false
  click(a, '保留我的修改，继续编辑')
  assert.equal(a.data.dateDraft, '2026-11-24')
  patches.length = 0
  changeField(a, 'onTitleInput', '同步保存的甲草稿')
  assert.equal(f.deviceStorage.get(editOwnerKey()).draft.title, '同步保存的甲草稿')
  assert.deepEqual(patches, [])
  const rebased = structuredClone(f.deviceStorage.get(editOwnerKey()))
  fail = true
  changeField(a, 'onTitleInput', '更新的甲草')
  assert.deepEqual(patches, [{ saveError: '无法在本机保存纪念日草稿，请重试', editStorageRetry: true }])
  changeField(a, 'onTitleInput', '更新的甲草稿')
  assert.equal(patches.length, 1, '重复的存储错误不应再次下发')
  assert.equal(a.data.titleDraft, '更新的甲草稿')
  assert.deepEqual(f.deviceStorage.get(editOwnerKey()), rebased)
  fail = false
  await click(a, '重试保存草稿')
  assert.equal(f.deviceStorage.get(editOwnerKey()).draft.title, '更新的甲草稿')
  assert.deepEqual(writesFor(f), before)
  assert.equal(editCalls(f).length, attempts)
  a.onUnload()
  const reopened = f.openPage().page
  await assertReadOnlyReopen(f, reopened)
  assert.equal(reopened.data.titleDraft, '更新的甲草稿')
})

test('编译 WXML：满额刷新写草稿失败仍停在拒绝状态，重新刷新只写本机', async () => {
  const f = fixture()
  const a = f.page
  f.seed({ _id: 'ann', title: '原名称', date: payload.date, yearly: true })
  f.seedReceipts(Object.fromEntries(Array.from({ length: 256 }, (_, i) => [
    `receipt${i}`, { fingerprint: String(i), expiresAt: f.now() + 60000 },
  ])))
  await a.onShow()
  click(a, '编辑')
  changeField(a, 'onTitleInput', '我的草稿')
  await click(a, '保存修改')
  const rejected = structuredClone(f.deviceStorage.get(editOwnerKey()))
  const before = writesFor(f)
  let fail = true
  f.mock.beforeStorageWrite = key => {
    if (fail && key === editOwnerKey()) throw new Error('模拟磁盘满')
  }
  await click(a, '刷新后重新编辑')
  assert.deepEqual(f.deviceStorage.get(editOwnerKey()), rejected)
  assert.match(text(render(a.data)), /本次修改未保存.*重试/)
  assert.equal(control(a, '保存修改'), undefined)
  assert.match(a.data.saveError, /无法在本机保存纪念日草稿/)
  fail = false
  await click(a, '刷新后重新编辑')
  assert.ok(control(a, '保存修改'))
  assert.equal(a.data.titleDraft, '我的草稿')
  assert.deepEqual(writesFor(f), before)
  assert.equal(editCalls(f).length, 1)
})

test('编译 WXML：旧云回包晚于切空间时不会借新会话走旧写入', async () => {
  const f = fixture({ oldEditCloud: true })
  const a = f.page
  f.seed({ _id: 'ann', title: '旧云原名称', date: payload.date, yearly: true })
  await a.onShow()
  click(a, '编辑')
  changeField(a, 'onTitleInput', '旧云草稿')
  let arrived
  let release
  const started = new Promise(resolve => { arrived = resolve })
  const gate = new Promise(resolve => { release = resolve })
  f.mock.transport = async (event, send) => {
    const reply = await send(event)
    if (event.action === editOnce) {
      assert.match(reply.error, /未知 action/)
      arrived()
      await gate
    }
    return reply
  }
  const submit = click(a, '保存修改')
  await started
  f.setIdentity({ coupleId: 'other' })
  await a.onShow()
  f.setIdentity()
  await a.onShow()
  release()
  await submit
  assert.equal(f.deviceStorage.has(editOwnerKey('member-a', 'other')), false)
  assert.equal(a.data.titleDraft, '旧云草稿')
  assert.deepEqual(editCalls(f).map(call => call.action), [editOnce])
  assert.equal(f.editWrites(), 0)
  await click(a, '刷新后重新编辑')
  changeField(a, 'onTitleInput', '从旧云恢复的最新草稿')
  a.onUnload()
  const reopened = f.openPage().page
  await assertReadOnlyReopen(f, reopened)
  assert.equal(reopened.data.titleDraft, '从旧云恢复的最新草稿')
  await click(reopened, '保存修改')
  assert.deepEqual(editCalls(f).map(call => call.action), [editOnce, editOnce, 'updateAnniversary'])
  assert.equal(f.editWrites(), 1)
})
