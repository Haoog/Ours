const assert = require('node:assert/strict')
const { execFileSync } = require('node:child_process')
const { EventEmitter } = require('node:events')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const ts = require('typescript')
const { loadCuratedSheet } = require('./curated-sheet-fixture.cjs')
const { loadCloud, post } = require('./verify-map-boundaries.cjs')

const pagePath = path.join(__dirname, '../miniprogram/subpages/anniversaries/anniversaries')
const source = ts.transpileModule(fs.readFileSync(`${pagePath}.ts`, 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS },
}).outputText
const markup = fs.readFileSync(`${pagePath}.wxml`, 'utf8')
const devToolsCompiler = '/Applications/wechatwebdevtools.app/Contents/Resources/app.asar.unpacked/node_modules/wcc-exec/wcc'
const bundledCompiler = { darwin: 'mac/wcc', linux: 'linux/wcc', win32: 'windows/wcc.exe' }[process.platform]
let compiler = process.env.WXML_COMPILER
if (!compiler && process.platform === 'darwin' && fs.existsSync(devToolsCompiler)) compiler = devToolsCompiler
if (!compiler && bundledCompiler) {
  compiler = require.resolve(`miniprogram-compiler/bin/${bundledCompiler}`)
  if (process.platform !== 'win32') {
    const mode = fs.statSync(compiler).mode & 0o777
    if ((mode & 0o100) === 0) fs.chmodSync(compiler, mode | 0o100)
  }
}
assert.ok(compiler, 'Set WXML_COMPILER to the path of a WeChat WXML compiler')
function compileView(basePath) {
  const template = `./${path.basename(basePath)}.wxml`
  const view = vm.createContext({ window: {}, console })
  vm.runInContext(execFileSync(compiler, [template], { cwd: path.dirname(basePath), encoding: 'utf8' }), view)
  return view.$gwx(template)
}
const render = compileView(pagePath)
const nodes = node => node && typeof node === 'object' ? [node, ...(node.children ?? []).flatMap(nodes)] : []
const text = node => typeof node === 'string' ? node.trim() : (node?.children ?? []).map(text).join('')
const byClass = (node, name) => nodes(node).find(n => n.attr?.class?.split(/\s+/).includes(name))
const button = (node, label) => nodes(node).find(n => n.tag === 'wx-button' && text(n) === label)

function tap(page, control) {
  assert.ok(control, '需要渲染可点击的按钮')
  assert.ok(!control.attr.disabled, `按钮被禁用：${text(control)}`)
  assert.equal(typeof page[control.attr.bindtap], 'function', `按钮未绑定页面事件：${text(control)}`)
  const dataset = Object.fromEntries(Object.entries(control.attr)
    .filter(([key]) => key.startsWith('data-'))
    .map(([key, value]) => [key.slice(5).replace(/-([a-z])/g, (_, letter) => letter.toUpperCase()), value]))
  return page[control.attr.bindtap]({ currentTarget: { dataset } })
}

function cardMenuAction(page, id, action) {
  const opener = nodes(render(page.data)).find(node =>
    node.attr?.bindtap === 'onOpenCardMenu' && node.attr['data-id'] === id)
  if (!opener) return undefined
  tap(page, opener)
  return nodes(render(page.data)).find(node => node.attr?.bindtap === 'onCardMenuAction' &&
    node.attr['data-id'] === id && node.attr['data-action'] === action)
}

function memoryEntry(page, id, history = false) {
  const handler = history ? 'onShowHistoricalMemories' : 'onShowDayMemories'
  return nodes(render(page.data)).find(node => node.attr?.bindtap === handler && node.attr['data-id'] === id) ??
    cardMenuAction(page, id, history ? 'history' : 'day')
}

const isCard = node => node.attr?.class?.split(/\s+/).includes('item')
const countdownText = node => text(node).replace(/^(\d+)\s*天后$/, '$1 天后')

function mountDetail({ moments, navigateBack, getAnniversaryScope, eventChannel, beforeDetailRead, openid = 'account-a' }) {
  const detailPath = path.join(__dirname, '../miniprogram/pages/moment-detail/moment-detail')
  const renderDetail = compileView(detailPath)
  const detailSource = ts.transpileModule(fs.readFileSync(`${detailPath}.ts`, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText
  const routes = []
  const detailReads = []
  const neighborReads = []
  const placeReads = []
  let detail, modal
  const modules = {
    '../../services/store': {
      getIdentity: () => ({ openid, role: 'A' }),
      getCouple: () => ({ id: 'space' }),
      getAnniversaryScope,
      async getMoment(id) {
        detailReads.push(id)
        await beforeDetailRead?.(id)
        const row = moments.find(item => item._id === id)
        return row ? { ...row, id, images: [], authorRole: 'A' } : null
      },
      commentDraftKey: id => id,
      listCommentsPage: async id => ({
        items: id === 'editable' ? [{ id: 'comment', content: '当前回忆的评论', authorRole: 'B' }] : [],
        nextCursor: null,
      }),
      getMomentLikes: async () => ({ count: 0 }),
      async listMomentsPage({ locationKey }) {
        placeReads.push(locationKey)
        return { items: [], nextCursor: null, hasMore: false }
      },
      async getMomentNeighbors(id) {
        neighborReads.push(id)
        return id === 'editable'
          ? { nextId: 'same-month-day-other-year', index: 1, total: 2 }
          : { prevId: 'editable', index: 2, total: 2 }
      },
      async deleteMoment(id) {
        const index = moments.findIndex(row => row._id === id)
        assert.notEqual(index, -1)
        moments.splice(index, 1)
      },
    },
    '../../services/page-boot': { ensureCloudReadyState: async () => 'ready' },
    '../../services/session': {
      captureCoupleWriteSession() {
        const scope = getAnniversaryScope()
        return { getCurrent: () => !!scope && getAnniversaryScope() === scope }
      },
    },
    '../../services/format': { formatSlate: () => ({ md: '', dow: '' }) },
    '../../utils/moment-time': { momentDateOf: moment => moment.momentDate,
      momentDisplayAt: moment => moment.createdAt, isBackdatedMoment: () => false },
    '../../utils/tags': { tagLabel: () => '' },
    '../../services/moments-list-state': { markMomentsListStale() {}, followMomentEdits: () => () => {} },
    '../../utils/haptics': { lightHaptic() {} }, '../../utils/curated-sheet': loadCuratedSheet({}),
    '../../utils/partner-note-hints': { readPartnerNoteHints: async () => [] },
    '../../services/theme': { getThemeStyle: () => '', syncTheme() {} },
  }
  const back = async () => {
    detail.onUnload()
    await navigateBack()
  }
  modules['./detail-store'] = modules['../../services/store']
  vm.runInNewContext(detailSource, {
    Error, exports: {}, setTimeout: () => 1, clearTimeout() {},
    require: id => id === '../../utils/curated-sheet' ? loadCuratedSheet({}) : modules[id] ?? {},
    Page: definition => { detail = definition },
    wx: {
      getStorageSync() {},
      navigateTo: ({ url }) => routes.push(url),
      showModal: options => { modal = options },
      showToast: ({ title }) => assert.equal(title, '已删除'),
      navigateBack: back,
    },
  })
  detail.setData = (patch, done) => { Object.assign(detail.data, patch); done?.() }
  if (eventChannel) detail.getOpenerEventChannel = () => eventChannel
  const tree = () => renderDetail(detail.data)
  const control = handler => nodes(tree()).find(node => node.attr?.bindtap === handler)
  return { detail, tree, control, routes, detailReads, neighborReads, placeReads, back, confirm: () => modal.success({ confirm: true }) }
}

function verifyListError(page, hasRows) {
  const tree = render(page.data)
  const status = byClass(tree, 'refresh-status')
  assert.ok(status, '读失败后需要显示页级刷新状态')
  assert.match(text(status), /纪念日列表刷新失败/)
  assert.equal(text(status).includes('正在显示上次加载的纪念日'), hasRows)
  assert.equal(Boolean(byClass(tree, 'list')), hasRows)
  assert.equal(byClass(tree, 'empty-stage'), undefined, '读失败时不能显示空列表提示')
  assert.equal(button(tree, '重试获取当前值'), undefined)
  const retry = button(status, '重试刷新')
  assert.ok(retry && !retry.attr.disabled, '读失败后需要显示可用的页级重试按钮')
  return retry
}

async function verify(initialRows) {
  const saved = { id: 'new', title: '新纪念日', date: '2026-11-18', daysLeft: 0 }
  let serverRows = initialRows.slice()
  let offline = false
  let bootReady = true
  let reads = 0
  let writes = 0
  let holdRead = false
  let deletes = 0
  let modals = 0
  let modalContent
  let confirmDelete
  let deleteModal
  let finishOldRead
  let page
  const toasts = []
  const modules = {
    '../../services/store': {
      getAnniversaryScope: () => 'test-scope',
      isAnniversaryDate: date => /^\d{4}-\d{2}-\d{2}$/.test(date),
    },
    './anniversary-store': {
      readAnniversaryListCache: () => null,
      cacheAnniversaryList: () => Date.now(),
      readPendingAnniversaryAdd: () => null,
      persistPendingAnniversaryAdd: () => true,
      clearPendingAnniversaryAdd: () => true,
      readPendingAnniversaryEdit: () => null,
      replacePendingAnniversaryEdit: () => true,
      async listAnniversaries() {
        reads++
        if (offline) throw new Error('网络断开')
        const snapshot = serverRows
        if (holdRead) {
          holdRead = false
          await new Promise(resolve => { finishOldRead = resolve })
        }
        return snapshot
      },
      async updateAnniversaryOnce() {
        throw new Error('纪念日的名称已被修改，请刷新列表后重新编辑')
      },
      async deleteAnniversary(id) {
        deletes++
        serverRows = serverRows.filter(row => row.id !== id)
        offline = true
      },
      async addAnniversary(input) {
        writes++
        assert.equal(input.title, saved.title)
        assert.equal(input.date, saved.date)
        serverRows = [...serverRows, saved]
        offline = true
        return saved
      },
    },
    '../../services/session': { captureCoupleWriteSession: () => ({ getCurrent: () => true }) },
    '../../services/page-boot': { ensureCloudReady: async () => bootReady },
    '../../services/date': { todayKey: () => '2026-11-20' },
    '../../app': { getAppInstance: () => ({ waitBoot: async () => {} }) },
    '../../utils/haptics': { lightHaptic() {} }, '../../utils/curated-sheet': loadCuratedSheet({}),
    '../../utils/partner-note-hints': { readPartnerNoteHints: async () => [] },
    '../../services/theme': { getThemeStyle: () => '', syncTheme() {} },
  }
  vm.runInNewContext(source, {
    Error,
    exports: {},
    setTimeout: () => 1,
    clearTimeout() {},
    wx: {
      showToast: ({ title }) => toasts.push(title),
      showModal(options) {
        modals++
        modalContent = options.content
        confirmDelete = options.success
        deleteModal = options
      },
    },
    Page: value => { page = value },
    require: id => modules[id],
  })
  page.setData = data => Object.assign(page.data, data)
  const ids = () => Array.from(page.data.list, item => item.id)

  bootReady = false
  await page.onShow()
  assert.equal(page.data.loading, false)
  assert.equal(page.data.loadError, '暂时连不上，请重试')
  assert.equal(reads, 0)
  bootReady = true
  await tap(page, verifyListError(page, false))
  const originalIds = initialRows.map(item => item.id)
  assert.deepEqual(ids(), originalIds)
  const loaded = render(page.data)
  assert.equal(byClass(loaded, 'refresh-status'), undefined)
  assert.equal(byClass(loaded, 'anniversary-empty')?.attr.title === '还没有纪念日', initialRows.length === 0)
  holdRead = true
  const oldRefresh = page.refresh()
  assert.equal(typeof finishOldRead, 'function')
  page.onToggleAdd()
  page.onTitleInput({ detail: { value: saved.title } })
  page.onPickDate({ detail: { value: saved.date } })
  await page.onShow()
  assert.equal(page.data.dateDraft, saved.date, 'Returning to an unfinished form must retain its selected date')
  page.onToggleAdd()
  page.onTitleInput({ detail: { value: '迟到的输入事件' } })
  page.onPickDate({ detail: { value: '2026-11-21' } })
  page.onToggleAdd()
  assert.equal(page.data.titleDraft, saved.title)
  assert.equal(page.data.dateDraft, saved.date)
  const adding = page.onSubmitAdd()
  const duplicateAdd = page.onSubmitAdd()
  page.onToggleAdd()
  page.onPickDate({ detail: { value: '2026-11-21' } })
  assert.equal(page.data.showAdd, true)
  assert.equal(page.data.dateDraft, saved.date)
  await Promise.all([adding, duplicateAdd])
  assert.equal(writes, 1)
  assert.equal(reads, 4)
  assert.deepEqual(toasts, ['已添加'])
  assert.equal(page.data.showAdd, false)
  assert.equal(page.data.titleDraft, '')
  assert.equal(page.data.submitting, false)
  assert.equal(page.data.loading, false)
  assert.equal(page.data.loadError, '网络断开')
  assert.deepEqual(ids(), ['new', ...originalIds], 'The saved receipt remains visible if the refresh fails')
  assert.equal(page.pendingAdd, null)
  assert.equal(page.data.saveUnconfirmed, false)
  page.onToggleAdd()
  assert.equal(page.data.titleDraft, '')
  assert.equal(page.data.dateDraft, '2026-11-20')
  page.onToggleAdd()

  await tap(page, verifyListError(page, true))
  assert.equal(page.data.loadError, '网络断开')
  assert.deepEqual(ids(), ['new', ...originalIds])
  assert.equal(writes, 1)
  assert.equal(reads, 5)

  offline = false
  const retry = verifyListError(page, true)
  const recovery = tap(page, retry)
  const refreshing = byClass(render(page.data), 'refresh-status')
  assert.equal(button(refreshing, '刷新中…')?.attr.disabled, true)
  await Promise.all([recovery, tap(page, retry)])
  finishOldRead()
  await oldRefresh
  assert.equal(page.data.loadError, '')
  assert.equal(page.data.loading, false)
  assert.equal(page.data.empty, false)
  assert.deepEqual(ids(), ['new', ...originalIds])
  assert.equal(reads, 6)
  assert.equal(writes, 1)
  assert.equal(byClass(render(page.data), 'refresh-status'), undefined)

  const event = { currentTarget: { dataset: { id: saved.id } } }
  const deleteButton = () => cardMenuAction(page, saved.id, 'delete')
  const failure = { errMsg: 'showModal:fail synthetic unavailable' }
  for (const completeOnly of [true, false]) {
    const unavailable = tap(page, deleteButton())
    if (!completeOnly) deleteModal.fail(failure)
    deleteModal.complete(failure)
    await unavailable
    assert.equal(toasts.pop(), '未能打开删除确认，请重试')
    assert.deepEqual(toasts, ['已添加'])
  }
  const cancelled = tap(page, deleteButton())
  deleteModal.success({ confirm: false })
  deleteModal.complete({ errMsg: 'showModal:ok' })
  await cancelled
  assert.deepEqual(toasts, ['已添加'])
  assert.equal(deletes, 0)
  assert.ok(ids().includes(saved.id))
  modals = 0
  const deleting = tap(page, deleteButton())
  await page.onDelete(event)
  if (initialRows.length) await page.onDelete({ currentTarget: { dataset: { id: initialRows[0].id } } })
  assert.equal(modals, 1)
  assert.equal(modalContent, `${saved.title} · ${saved.date} · ${saved.yearly === false ? '一次性' : '每年'}`)
  confirmDelete({ confirm: true })
  await deleting
  assert.equal(page.data.loadError, '网络断开')
  assert.deepEqual(ids(), originalIds, 'A confirmed deletion stays removed even if the refresh fails')
  assert.equal(page.data.empty, initialRows.length === 0)
  verifyListError(page, initialRows.length > 0)
  await page.onDelete(event)
  assert.equal(deletes, 1)

  if (initialRows.length) {
    const item = initialRows[0]
    const editEvent = { currentTarget: { dataset: { id: item.id } } }
    const updated = { ...item, title: '对方更新后的名称' }
    serverRows = [updated]
    page.onEdit(editEvent)
    page.onTitleInput({ detail: { value: '我的编辑草稿' } })
    await page.onSubmitEdit()
    assert.equal(page.data.loadError, '网络断开')
    assert.equal(page.data.editCurrent, null)
    const conflict = render(page.data)
    assert.equal(byClass(conflict, 'refresh-status'), undefined)
    assert.match(text(byClass(conflict, 'list')), /无法获取当前值。网络断开/)
    assert.equal(button(conflict, '保存修改')?.attr.disabled, true)
    assert.equal(button(conflict, '保留我的修改，继续编辑'), undefined)
    const retryCurrent = button(byClass(conflict, 'list'), '重试获取当前值')

    offline = false
    const recovering = tap(page, retryCurrent)
    const loadingCurrent = render(page.data)
    assert.match(text(byClass(loadingCurrent, 'list')), /正在获取当前值/)
    assert.equal(button(loadingCurrent, '重试获取当前值'), undefined)
    assert.equal(button(loadingCurrent, '保存修改')?.attr.disabled, true)
    await recovering
    const recovered = render(page.data)
    assert.equal(page.data.loadError, '')
    assert.equal(byClass(recovered, 'refresh-status'), undefined)
    assert.equal(button(recovered, '重试获取当前值'), undefined)
    assert.match(text(byClass(recovered, 'list')), /当前名称：对方更新后的名称/)
    assert.equal(button(recovered, '保留我的修改，继续编辑')?.attr.bindtap, 'onContinueEdit')
    assert.equal(page.data.titleDraft, '我的编辑草稿')

    serverRows = []
    await page.onShow()
    assert.equal(page.data.editingMissing, true)
    offline = true
    await page.onShow()
    assert.equal(page.data.loadError, '网络断开')
    const retryMissing = verifyListError(page, false)
    assert.ok(button(render(page.data), '关闭编辑'))
    serverRows = [updated]
    offline = false
    await tap(page, retryMissing)
    assert.equal(page.data.editingMissing, false)
    assert.equal(page.data.loadError, '')
    assert.equal(byClass(render(page.data), 'refresh-status'), undefined)
    assert.equal(page.data.titleDraft, '我的编辑草稿')
    tap(page, button(render(page.data), '保留我的修改，继续编辑'))
    assert.equal(page.data.editConflict, '')
    assert.equal(page.data.titleDraft, '我的编辑草稿')
    page.onCancelEdit()

    const closing = page.onDelete(editEvent)
    assert.equal(modals, 2)
    offline = false
    holdRead = true
    const closingRefresh = page.onShow()
    while (holdRead) await Promise.resolve()
    page.onUnload()
    page.setData = () => assert.fail('Unloaded page was updated')
    confirmDelete({ confirm: true })
    finishOldRead()
    await Promise.all([closing, closingRefresh])
    assert.equal(deletes, 1)
    assert.deepEqual(toasts, ['已添加'])
  }
}

async function verifyDayMemories() {
  const date = '2024-02-29'
  const row = (id, momentDate, fields) => post(id, 30, 121, { momentDate, ...fields })
  const moments = [
    ...Array.from({ length: 45 }, (_, index) => row(`later-${index}`, '2024-03-01')),
    ...Array.from({ length: 45 }, (_, index) => row(`older-${index}`, '2024-02-28', { content: '前一天' })),
    row('same', date, { content: '第一次旅行', images: ['cloud://fixture/photo.jpg'] }),
    row('system', date, { kind: 'system', content: '签到' }),
    row('repeated', '2026-02-28', { content: '今年的庆祝' }),
    row('other-space', date, { coupleId: 'another-space', content: '其他空间' }),
  ]
  let signingCalls = 0
  let onMomentRead
  const { call, queries, setTimelineVersion } = loadCloud(moments, [], {
    momentOrderVersion: 3,
    failRead(name) {
      if (name === 'moments') onMomentRead?.()
    },
    sign: async () => {
      signingCalls++
      return { fileList: [] }
    },
  })
  const previousCloudRef = process.env.OURS_PREVIOUS_CLOUD_REF
  const previousCloud = previousCloudRef && loadCloud(moments, [], {
    sign: async () => ({ fileList: [] }),
    sourceText: execFileSync('git', ['show', `${previousCloudRef}:cloudfunctions/ours/index.js`], {
      cwd: path.join(__dirname, '..'), encoding: 'utf8',
    }),
  })
  const requestLog = []
  let lastResponse
  let legacyCloud = false
  let legacyExactCloud = false
  let exactCloudWithoutVoice = false
  let usePreviousCloud = false
  let requestFailure = false
  let pauseResponse
  let pauseListResponse
  let listFailure = false
  let today = '2026-02-28'
  let openid = 'account-a'
  let coupleId = 'space'
  let anniversaries = [{ id: 'a', title: '相遇', date, yearly: true }]
  const store = { exports: {} }
  const storePath = path.join(__dirname, '../miniprogram/services/store.ts')
  const compiledStore = ts.transpileModule(fs.readFileSync(storePath, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS },
  }).outputText
  vm.runInNewContext(compiledStore, {
    exports: store.exports,
    require: id => ({
      './session': {
        coupleId: () => coupleId,
        getSession: () => ({ status: 'ready', openid, coupleId }),
      },
      './cloud-api': { async callOurs(action, payload) {
        requestLog.push(structuredClone(payload))
        if (requestFailure) throw new Error('网络断开')
        if (payload.coupleId === 'another-space') {
          // The cloud harness has only one member space. This response drives the switched page.
          return { matchedDate: date, timelineVersion: 0, hasMore: false, items: [{ id: 'other-space', momentDate: date, content: '其他空间' }] }
        }
        const wait = pauseResponse
        pauseResponse = undefined
        const cloudPayload = { ...payload }
        if (legacyCloud) delete cloudPayload.dayMemoryDate
        if (legacyExactCloud) delete cloudPayload.dayMemoryCursor
        if (exactCloudWithoutVoice) delete cloudPayload.dayMemoryIncludeVoice
        const result = await (usePreviousCloud ? previousCloud.call : call)(action, cloudPayload)
        if (legacyExactCloud && result.matchedDate) {
          delete result.nextCursor
          delete result.timelineVersion
        }
        lastResponse = result
        if (wait) await wait
        return result
      } },
    })[id] ?? {},
  })

  let page
  let navigationSnapshot
  let holdNavigation = false
  const pendingNavigations = []
  const navigation = []
  const toasts = []
  const finishNavigation = ({ success, complete }, eventChannel) => {
    success?.({ eventChannel })
    complete?.()
  }
  // Detail tests attach their synthetic listeners after the navigation mock has settled.
  const deliverSnapshot = eventChannel => eventChannel.emit('anniversaryMemoryContext', navigationSnapshot)
  const memoryRoute = id => `/pages/moment-detail/moment-detail?id=${id}&fromAnniversary=1`
  const modules = {
    '../../services/session': {
      captureCoupleWriteSession() {
        const scope = store.exports.getAnniversaryScope()
        return { getCurrent: () => store.exports.getAnniversaryScope() === scope }
      },
    },
    '../../services/store': {
      listMomentsPage: store.exports.listMomentsPage,
      getAnniversaryScope: store.exports.getAnniversaryScope,
      isAnniversaryDate: store.exports.isAnniversaryDate,
    },
    './anniversary-store': {
      listAnniversaries: async () => {
        if (listFailure) throw new Error('网络断开')
        const records = anniversaries
        const wait = pauseListResponse
        pauseListResponse = undefined
        if (wait) await wait()
        return records
      },
      deleteAnniversary: async id => { anniversaries = anniversaries.filter(item => item.id !== id) },
      cacheAnniversaryList: () => Date.now(),
      readAnniversaryListCache: () => null,
      readPendingAnniversaryAdd: () => null,
      readPendingAnniversaryEdit: () => null,
    },
    '../../services/page-boot': { ensureCloudReady: async () => true },
    '../../app': { getAppInstance: () => ({ waitBoot: async () => {} }) },
    '../../services/date': { todayKey: () => today },
    '../../utils/haptics': { lightHaptic() {} }, '../../utils/curated-sheet': loadCuratedSheet({}),
    '../../utils/partner-note-hints': { readPartnerNoteHints: async () => [] },
    '../../services/theme': { getThemeStyle: () => '', syncTheme() {} },
  }
  vm.runInNewContext(source, {
    exports: {},
    setTimeout: () => 1,
    clearTimeout() {},
    wx: {
      navigateTo(options) {
        navigation.push(options.url)
        if (holdNavigation) {
          pendingNavigations.push(options)
          return
        }
        const eventChannel = new EventEmitter()
        eventChannel.once('anniversaryMemoryContext', snapshot => { navigationSnapshot = snapshot })
        finishNavigation(options, eventChannel)
      },
      showToast: options => toasts.push(options.title),
      showModal: options => options.success({ confirm: true }),
    },
    Page: definition => { page = definition },
    require: id => modules[id],
  })
  page.setData = patch => Object.assign(page.data, patch)
  page.syncScope()
  page.renderList([{ id: 'a', title: '相遇', date, yearly: true }])
  const ui = () => render(page.data)
  const memoryPanel = () => byClass(ui(), 'day-memories')
  const open = (id = 'a') => tap(page, nodes(ui()).find(node =>
    node.attr?.bindtap === 'onShowDayMemories' && node.attr['data-id'] === id && text(node) === '回看这一天'))
  const delayNextResult = () => {
    let release
    pauseResponse = new Promise(resolve => { release = resolve })
    return release
  }
  const close = () => tap(page, button(ui(), '收起回忆'))
  // Route-only checks use a failed native push so the panel stays open without a return refresh.
  const checkMemoryRoute = entry => {
    holdNavigation = true
    tap(page, entry)
    pendingNavigations.pop().fail()
    holdNavigation = false
  }
  assert.match(text(ui()), /2024-02-29 · 每年.*今天/)
  assert.equal(memoryPanel(), undefined)
  assert.equal(requestLog.length, 0)

  const pending = open()
  assert.match(text(memoryPanel()), /正在查找/)
  await pending
  assert.deepEqual(requestLog, [{
    dayMemoryDate: date, dayMemoryIncludeVoice: true, dayMemoryIncludeCover: true, coupleId: 'space', year: 2024, month: 2, limit: 20, skip: 0,
  }])
  assert.deepEqual(lastResponse, { matchedDate: date, timelineVersion: 0, hasMore: false, items: [{ id: 'same', momentDate: date, content: '第一次旅行', hasPhoto: true }] })
  const firstMoment = moments.find(row => row._id === 'same')
  assert.deepEqual(structuredClone(queries), [{
    name: 'moments', type: 'get', skip: 0, limit: 41, ids: ['same'],
    fields: { _id: true, momentDate: true, createdAt: true, content: true, authorRole: true, images: true, livePhotos: true,
      videos: true, 'voices.fileID': true, 'imagePreviews.image': true, 'imagePreviews.fileID': true, videoCover: true },
    bytes: Buffer.byteLength(JSON.stringify([{ _id: 'same', momentDate: date, createdAt: firstMoment.createdAt, content: '第一次旅行', images: firstMoment.images }])),
  }])
  assert.equal(signingCalls, 1)
  assert.match(text(memoryPanel()), /第一次旅行/)
  assert.doesNotMatch(text(memoryPanel()), /前一天|今年的庆祝|签到|其他空间|这一天还没有回忆|还有记录未查完/)
  tap(page, button(memoryPanel(), '照片第一次旅行'))
  assert.deepEqual(navigation, [memoryRoute('same')])
  page.onHide()
  await page.onShow()

  const memoryEntry = id => nodes(memoryPanel()).find(node => node.attr?.bindtap === 'onOpenDayMemory' && node.attr['data-id'] === id)
  holdNavigation = true
  const entry = memoryEntry('same')
  const beforeNavigation = navigation.length
  tap(page, entry)
  tap(page, entry)
  assert.equal(navigation.length - beforeNavigation, 1, '同一 WXML 行在导航回调前连点的请求数')
  const [failedNavigation] = pendingNavigations
  failedNavigation.fail()
  assert.deepEqual(toasts, ['未能打开回忆，请重试'])
  const beforeRetry = navigation.length
  tap(page, entry)
  failedNavigation.complete?.()
  tap(page, entry)
  assert.deepEqual(navigation.slice(beforeRetry), [memoryRoute('same')], '失败后重试只发起一次新请求')
  const retryChannel = new EventEmitter()
  let retrySnapshot
  retryChannel.once('anniversaryMemoryContext', snapshot => { retrySnapshot = structuredClone(snapshot) })
  finishNavigation(pendingNavigations[1], retryChannel)
  assert.deepEqual(retrySnapshot, { owner: '["account-a","space"]', date, ids: ['same'] })
  page.onHide()
  await page.onShow()

  tap(page, memoryEntry('same'))
  coupleId = 'another-space'
  await page.onShow()
  await open()
  const otherEntry = button(memoryPanel(), '其他空间')
  tap(page, otherEntry)
  const [,, oldNavigation, otherNavigation] = pendingNavigations
  const oldChannel = new EventEmitter()
  oldChannel.on('anniversaryMemoryContext', () => assert.fail('旧空间导航不能发送快照'))
  finishNavigation(oldNavigation, oldChannel)
  tap(page, otherEntry)
  assert.deepEqual(navigation.slice(beforeRetry), [memoryRoute('same'), memoryRoute('same'), memoryRoute('other-space')],
    '旧空间的迟到回调不能解除新空间的导航保护')
  const otherChannel = new EventEmitter()
  let otherSnapshot
  otherChannel.once('anniversaryMemoryContext', snapshot => { otherSnapshot = structuredClone(snapshot) })
  finishNavigation(otherNavigation, otherChannel)
  assert.deepEqual(otherSnapshot, { owner: '["account-a","another-space"]', date, ids: ['other-space'] })
  holdNavigation = false
  coupleId = 'space'
  await page.onShow()
  assert.equal(memoryPanel(), undefined)

  moments.splice(moments.findIndex(moment => moment._id === 'same'), 1)
  const photoOnly = (id, content) => row(id, date, { content, images: ['cloud://fixture/photo.jpg'] })
  const memoryButtons = () => nodes(memoryPanel()).filter(node => node.attr?.bindtap === 'onOpenDayMemory')
  const missingTimePhotos = [photoOnly('old-photo-a', ''), photoOnly('old-photo-b', '  ')]
  for (const photo of missingTimePhotos) delete photo.createdAt
  moments.push(...missingTimePhotos)
  const beforePhotoSigning = signingCalls
  await open()
  assert.deepEqual(lastResponse, {
    matchedDate: date, timelineVersion: 0, hasMore: false, items: [
      { id: 'old-photo-b', momentDate: date, content: '', hasPhoto: true },
      { id: 'old-photo-a', momentDate: date, content: '', hasPhoto: true },
    ],
  })
  assert.deepEqual(memoryButtons().map(text), ['照片第 1 条回忆', '照片第 2 条回忆'])
  for (const entry of memoryButtons()) checkMemoryRoute(entry)
  assert.deepEqual(navigation.slice(-2), [
    memoryRoute('old-photo-b'), memoryRoute('old-photo-a'),
  ])
  assert.equal(signingCalls, beforePhotoSigning + 1)

  close()
  const legacyPhotos = Array.from({ length: 39 }, (_, index) => photoOnly(`old-extra-${String(index).padStart(2, '0')}`, ''))
  for (const photo of legacyPhotos) delete photo.createdAt
  moments.push(...legacyPhotos)
  await open()
  assert.equal(memoryButtons().length, 40)
  await tap(page, button(memoryPanel(), '加载更多同日回忆'))
  const oldPhotos = [...missingTimePhotos, ...legacyPhotos]
  assert.deepEqual(memoryButtons().map(node => node.attr['data-id']), oldPhotos.map(photo => photo._id).sort().reverse())
  assert.equal(button(memoryPanel(), '加载更多同日回忆'), undefined)

  close()
  const undated = oldPhotos.pop()
  undated.createdAt = null
  for (const photo of oldPhotos) photo.createdAt = 1728720000000
  await open()
  assert.equal(memoryButtons().length, 40)
  await tap(page, button(memoryPanel(), '加载更多同日回忆'))
  assert.equal(memoryButtons().at(-1).attr['data-id'], undated._id)
  assert.equal(memoryButtons().length, 41)
  assert.equal(button(memoryPanel(), '加载更多同日回忆'), undefined)

  close()
  moments.splice(-(missingTimePhotos.length + legacyPhotos.length))
  await open()
  assert.deepEqual(lastResponse, { matchedDate: date, timelineVersion: 0, hasMore: false, items: [] })
  assert.match(text(memoryPanel()), /这一天还没有回忆/)

  close()
  requestFailure = true
  await open()
  assert.match(text(memoryPanel()), /回忆查找失败/)
  assert.doesNotMatch(text(memoryPanel()), /这一天还没有回忆/)
  requestFailure = false
  await tap(page, button(memoryPanel(), '重试查找'))
  assert.match(text(memoryPanel()), /这一天还没有回忆/)

  close()
  const longContent = '字'.repeat(47) + '🌿  后续文字'
  const voiceFile = 'cloud://fixture/anniversary-voice.mp3'
  const voice = { fileID: voiceFile, duration: 8 }
  const verifyVoiceDetail = async id => {
    assert.equal(navigation.at(-1), memoryRoute(id))
    const detail = mountDetail({ moments, getAnniversaryScope: store.exports.getAnniversaryScope })
    const query = new URLSearchParams(navigation.at(-1).split('?')[1])
    await detail.detail.onLoad(Object.fromEntries(query))
    assert.deepEqual(detail.detailReads, [id])
    const voiceControl = detail.control('onTapVoice')
    const wave = nodes(detail.tree()).find(node => node.tag === 'wx-voice-wave')
    assert.deepEqual([wave?.attr.label, wave?.attr.elapsed, wave?.attr.duration], ['语音', 0, 8])
    assert.match(voiceControl.attr.ariaLabel, /播放语音.*8 秒/)
    detail.detail.onUnload()
  }
  const matches = Array.from({ length: 41 }, (_, index) => {
    const id = `match-${String(index).padStart(2, '0')}`
    // These photos share a timestamp and straddle the old cloud's page boundary.
    if (index === 22 || index === 21) return photoOnly(id, '')
    return row(id, date, {
      createdAt: index === 0 ? 1728720000001 : 1728720000000,
      content: index === 0 ? longContent : index === 1 ? '' : `记录 ${index}`,
      ...(index === 1 || index === 40 ? { voices: [voice] } : {}),
      ...(index === 40 ? { images: ['cloud://fixture/photo.jpg'] } : {}),
    })
  })
  moments.push(...matches)
  // February 29 is the last day of its month. A busier month also exercises the upper cursor boundary.
  moments.push(...Array.from({ length: 45 }, (_, index) => row(`later-in-month-${index}`, '2024-02-28')))
  page.renderList([{ id: 'a', title: '相遇', date: '2024-02-27', yearly: false }])
  const previous = row('wanted', '2024-02-27', { content: '月内较早的一天' })
  moments.push(previous)
  queries.length = 0
  await open()
  assert.match(text(memoryPanel()), /月内较早的一天/)
  assert.deepEqual(queries.filter(({ name, type }) => name === 'moments' && type === 'get').map(query => query.ids), [['wanted']])

  close()
  page.renderList([{ id: 'a', title: '相遇', date, yearly: true }])
  const verifyPhotoButtons = () => {
    const entries = [button(memoryPanel(), '照片第 20 条回忆'), button(memoryPanel(), '照片第 21 条回忆')]
    for (const entry of entries) checkMemoryRoute(entry)
    assert.deepEqual(navigation.slice(-2), [
      memoryRoute('match-22'), memoryRoute('match-21'),
    ])
  }
  const expectedOrder = [matches[0], ...matches.slice(1).reverse()].map(moment => moment._id)
  const requestStart = requestLog.length
  const beforePagedSigning = signingCalls
  queries.length = 0
  await open()
  assert.equal(requestLog.length - requestStart, 1)
  assert.equal(requestLog.at(-1).dayMemoryIncludeVoice, true)
  assert.equal(lastResponse.matchedDate, date)
  assert.equal(lastResponse.hasMore, true)
  assert.deepEqual(lastResponse.items.find(item => item.id === 'match-40'), {
    id: 'match-40', momentDate: date, content: '记录 40', hasPhoto: true, hasVoice: true,
  })
  assert.equal(JSON.stringify(lastResponse).includes(voiceFile), false)
  checkMemoryRoute(button(memoryPanel(), '照片 · 语音记录 40'))
  await verifyVoiceDetail('match-40')
  assert.equal(requestLog.length - requestStart, 1, '打开混合媒体行不额外读取同日列表')
  assert.deepEqual(lastResponse.items.map(item => item.id), expectedOrder.slice(0, 40))
  assert.deepEqual(memoryButtons().map(node => node.attr['data-id']), expectedOrder.slice(0, 40))
  assert.equal(text(memoryButtons()[0]), '字'.repeat(47) + '🌿…')
  verifyPhotoButtons()
  assert.equal(signingCalls, beforePagedSigning + 1)
  assert.deepEqual(queries.map(({ name, type, limit, ids }) => ({ name, type, limit, ids })), [
    { name: 'moments', type: 'get', limit: 41, ids: expectedOrder },
  ])
  const boundary = lastResponse.nextCursor
  const boundaryIndex = moments.findIndex(moment => moment._id === boundary.id)
  const [boundaryRecord] = moments.splice(boundaryIndex, 1)
  const beforeMore = requestLog.length
  requestFailure = true
  await tap(page, button(memoryPanel(), '加载更多同日回忆'))
  assert.deepEqual(memoryButtons().map(node => node.attr['data-id']), expectedOrder.slice(0, 40))
  requestFailure = false
  await tap(page, button(memoryPanel(), '重试加载更多回忆'))
  assert.deepEqual(requestLog.at(-1).dayMemoryCursor, boundary)
  assert.equal(requestLog.at(-1).expectedTimelineVersion, 0)
  assert.deepEqual(requestLog.slice(beforeMore).map(request => request.dayMemoryIncludeVoice), [true, true])
  assert.deepEqual(lastResponse.items, [{ id: 'match-01', momentDate: date, content: '', hasVoice: true }])
  assert.equal(JSON.stringify(lastResponse).includes(voiceFile), false)
  assert.deepEqual(memoryButtons().map(node => node.attr['data-id']), expectedOrder)
  assert.equal(button(memoryPanel(), '加载更多同日回忆'), undefined)
  tap(page, button(memoryPanel(), '语音第 41 条回忆'))
  await verifyVoiceDetail('match-01')
  assert.deepEqual(Array.from(navigationSnapshot.ids), expectedOrder)
  assert.equal(requestLog.length - beforeMore, 2, '续页失败和重试各一次，打开纯语音行无需重读')
  assert.equal(signingCalls, beforePagedSigning + 1)
  moments.push(boundaryRecord)

  page.onHide()
  requestFailure = true
  await page.onShow()
  assert.match(text(memoryPanel()), /回忆查找失败.*显示上次加载的内容/)
  assert.equal(memoryButtons().length, expectedOrder.length)
  assert.ok(memoryButtons().every(node => node.attr.disabled))
  requestFailure = false
  await tap(page, button(memoryPanel(), '重试查找'))
  assert.deepEqual(memoryButtons().map(node => node.attr['data-id']), expectedOrder)

  close()
  exactCloudWithoutVoice = true
  const beforeMissingVoice = requestLog.length
  await open()
  assert.ok(button(memoryPanel(), '照片记录 40'))
  await tap(page, button(memoryPanel(), '加载更多同日回忆'))
  const unmarkedVoice = button(memoryPanel(), '第 41 条回忆')
  assert.equal(unmarkedVoice.attr['data-id'], 'match-01')
  assert.equal(Object.hasOwn(lastResponse.items[0], 'hasVoice'), false)
  assert.equal(JSON.stringify(lastResponse).includes(voiceFile), false)
  checkMemoryRoute(unmarkedVoice)
  assert.equal(navigation.at(-1), memoryRoute('match-01'))
  assert.equal(requestLog.length - beforeMissingVoice, 2, '缺少语音标识的精确日接口仍只读两页')
  exactCloudWithoutVoice = false

  for (const oldExact of [true, false]) {
    close()
    legacyExactCloud = oldExact
    legacyCloud = !oldExact
    await open()
    assert.deepEqual(memoryButtons().map(node => node.attr['data-id']), expectedOrder.slice(0, 40))
    await tap(page, button(memoryPanel(), '加载更多同日回忆'))
    assert.deepEqual(memoryButtons().map(node => node.attr['data-id']), expectedOrder)
    assert.equal(button(memoryPanel(), '加载更多同日回忆'), undefined)
    page.onHide()
    await page.onShow()
    assert.deepEqual(memoryButtons().map(node => node.attr['data-id']), expectedOrder)
  }
  legacyCloud = legacyExactCloud = false
  close()
  await open()
  const beforeVersionChange = memoryButtons().map(node => node.attr['data-id'])
  const changedRecord = matches[1]
  const replacement = row('same-day-replacement', date, { createdAt: changedRecord.createdAt + 1, content: '同日替换记录' })
  changedRecord.momentDate = '2024-02-28'
  moments.push(replacement)
  assert.equal(moments.filter(moment => moment.momentDate === date && moment.kind === 'post' && moment.coupleId === 'space').length, expectedOrder.length)
  setTimelineVersion(1)
  await tap(page, button(memoryPanel(), '加载更多同日回忆'))
  assert.equal(lastResponse.timelineChanged, true)
  assert.equal(requestLog.at(-1).expectedTimelineVersion, 0)
  assert.match(text(memoryPanel()), /回忆已有更新/)
  assert.deepEqual(memoryButtons().map(node => node.attr['data-id']), beforeVersionChange)
  assert.ok(memoryButtons().every(node => node.attr.disabled))
  await tap(page, button(memoryPanel(), '重新查找'))
  assert.equal(lastResponse.timelineVersion, 1)
  assert.equal(memoryButtons().some(node => node.attr['data-id'] === changedRecord._id), false)
  assert.ok(button(memoryPanel(), replacement.content))
  moments.splice(moments.indexOf(replacement), 1)
  changedRecord.momentDate = date
  setTimelineVersion(2)
  close()

  const extra = Array.from({ length: 42 }, (_, index) => row(`extra-${index}`, date, { createdAt: 1728720000002 + index }))
  moments.push(...extra)
  const allIds = [...extra].reverse().map(moment => moment._id).concat(expectedOrder)
  const memoryIds = () => memoryButtons().map(node => node.attr['data-id'])
  await open()
  assert.deepEqual(memoryIds(), allIds.slice(0, 40))
  await tap(page, button(memoryPanel(), '加载更多同日回忆'))
  assert.deepEqual(memoryIds(), allIds.slice(0, 80))
  onMomentRead = () => {
    onMomentRead = undefined
    setTimelineVersion(3)
  }
  await tap(page, button(memoryPanel(), '加载更多同日回忆'))
  assert.equal(requestLog.at(-1).expectedTimelineVersion, 2)
  assert.equal(lastResponse.timelineChanged, true)
  assert.deepEqual(memoryIds(), allIds.slice(0, 80))
  assert.ok(memoryButtons().every(node => node.attr.disabled))
  const beforeRebuild = requestLog.length
  await tap(page, button(memoryPanel(), '重新查找'))
  assert.equal(lastResponse.timelineVersion, 3)
  assert.deepEqual(requestLog.slice(beforeRebuild).map(request => request.expectedTimelineVersion), [undefined, 3])
  assert.deepEqual(memoryIds(), allIds.slice(0, 80))
  await tap(page, button(memoryPanel(), '加载更多同日回忆'))
  assert.deepEqual(memoryIds(), allIds)
  page.onHide()
  const releaseRefresh = delayNextResult()
  const interruptedRefresh = page.onShow()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(page.data.dayMemories.status, 'loading')
  page.onHide()
  releaseRefresh()
  await interruptedRefresh
  extra[0].momentDate = '2024-02-28'
  await page.onShow()
  assert.deepEqual(memoryIds(), allIds.filter(id => id !== extra[0]._id))
  assert.equal(button(memoryPanel(), '加载更多同日回忆'), undefined)
  moments.splice(-extra.length)
  close()
  const late = open()
  close()
  await late
  assert.equal(memoryPanel(), undefined, '收起后迟到的结果不能重新打开面板')

  const removeMoment = id => moments.splice(moments.findIndex(moment => moment._id === id), 1)
  removeMoment(matches[1]._id)
  const beforeExact40 = requestLog.length
  queries.length = 0
  await open()
  assert.equal(requestLog.length - beforeExact40, 1)
  assert.equal(lastResponse.matchedDate, date)
  assert.equal(lastResponse.hasMore, false)
  assert.equal(memoryButtons().length, 40)
  assert.doesNotMatch(text(memoryPanel()), /超过 40 条|还有记录未查完|前一天/)
  assert.deepEqual(queries.map(({ limit, ids }) => [limit, ids]), [[41, expectedOrder.slice(0, 40)]])
  close()

  legacyCloud = true
  const beforeLegacy = requestLog.length
  queries.length = 0
  await open()
  assert.equal(lastResponse.matchedDate, undefined)
  assert.equal(requestLog.length - beforeLegacy, 2)
  assert.equal(requestLog[beforeLegacy].dayMemoryDate, date)
  assert.equal(requestLog[beforeLegacy].dayMemoryIncludeVoice, true)
  assert.equal(requestLog.at(-1).dayMemoryDate, undefined)
  assert.equal(Object.hasOwn(requestLog.at(-1), 'dayMemoryIncludeVoice'), false)
  assert.equal(requestLog.at(-1).skip, 20)
  assert.equal(memoryButtons().length, 40)
  verifyPhotoButtons()
  tap(page, button(memoryPanel(), '照片第 21 条回忆'))
  let legacySnapshot
  const legacyChannel = new EventEmitter()
  legacyChannel.once('anniversaryMemoryContext', snapshot => { legacySnapshot = snapshot })
  deliverSnapshot(legacyChannel)
  assert.equal(legacySnapshot.date, date)
  assert.deepEqual(Array.from(legacySnapshot.ids), memoryButtons().map(node => node.attr['data-id']))
  assert.equal(requestLog.length - beforeLegacy, 2, '旧云只沿用面板已显示的两页')
  assert.match(text(memoryPanel()), /还有记录未查完/)
  assert.deepEqual(queries.filter(({ name, type }) => name === 'moments' && type === 'get').map(({ limit }) => limit), [20, 20])
  close()
  page.onHide()
  await page.onShow()

  // An earlier date in the last legacy slot proves that day is exhausted.
  removeMoment(matches[39]._id)
  const beforeTail = requestLog.length
  await open()
  assert.equal(requestLog.length - beforeTail, 2)
  assert.equal(memoryButtons().length, 39)
  assert.doesNotMatch(text(memoryPanel()), /还有记录未查完/)
  close()

  const second = { id: 'b', title: '旅行', date: '2024-02-27', yearly: false }
  anniversaries = [...anniversaries, second]
  await page.onShow()
  const releaseFirst = delayNextResult()
  const first = open()
  await open('b')
  const beforeStaleResult = requestLog.length
  releaseFirst()
  await first
  assert.equal(requestLog.length, beforeStaleResult, '切走后迟到的首页不能再请求下一页')
  assert.equal(page.data.dayMemories.id, 'b')
  assert.match(text(memoryPanel()), /还有记录未查完/)
  const beforeLegacyMore = requestLog.length
  await tap(page, button(memoryPanel(), '加载更多同日回忆'))
  assert.deepEqual(requestLog.slice(beforeLegacyMore).map(request => request.skip), [40, 60])
  assert.equal(memoryButtons().length, 0)
  assert.match(text(memoryPanel()), /还有记录未查完/)
  const beforeLegacyTail = requestLog.length
  await tap(page, button(memoryPanel(), '加载更多同日回忆'))
  assert.deepEqual(requestLog.slice(beforeLegacyTail).map(request => request.skip), [80, 100])
  assert.equal(memoryButtons().length, 0)
  assert.match(text(memoryPanel()), /还有记录未查完/)
  await tap(page, button(memoryPanel(), '加载更多同日回忆'))
  assert.equal(requestLog.at(-1).skip, 120)
  assert.match(text(memoryPanel()), /月内较早的一天/)
  legacyCloud = false

  const editable = row('editable', second.date, {
    content: '待编辑的旅行回忆', createdAt: previous.createdAt + 1,
    location: { latitude: 30, longitude: 121, name: '当前回忆的地点' },
  })
  moments.push(editable, row('same-month-day-other-year', '2023-02-27', { content: '另一年的同月同日' }))
  close()
  await open('b')
  const oldEntry = button(memoryPanel(), '月内较早的一天')
  const beforeReturn = requestLog.length
  const actionableEntries = () => memoryButtons().filter(node => !node.attr.disabled).length
  let returning, whileReturning, returningText
  const eventChannel = new EventEmitter()
  const getAnniversaryScope = store.exports.getAnniversaryScope
  let waitForNextDetail, waitForPrevDetail
  const { detail, tree, control, routes, detailReads, neighborReads, placeReads, back, confirm } = mountDetail({
    moments, eventChannel, getAnniversaryScope,
    beforeDetailRead: id => id === 'wanted' ? waitForNextDetail : waitForPrevDetail,
    navigateBack() {
      returning = page.onShow()
      whileReturning = actionableEntries()
      returningText = text(memoryPanel())
      return returning
    },
  })
  tap(page, button(memoryPanel(), editable.content))
  assert.equal(navigation.at(-1), memoryRoute('editable'))
  const openCount = navigation.length
  const route = new URL(navigation.at(-1), 'https://local.invalid')
  const options = Object.fromEntries(route.searchParams)
  const restoredChannel = new EventEmitter()
  const restored = mountDetail({ moments, getAnniversaryScope, eventChannel: restoredChannel })
  await restored.detail.onLoad(options)
  assert.match(text(restored.tree()), /待编辑的旅行回忆/)
  assert.equal(restored.control('onTapNext'), undefined, '没有来源事件时仍显示详情，但没有全时间线翻页')
  assert.deepEqual(restored.detailReads, ['editable'])
  assert.deepEqual(restored.neighborReads, [])
  deliverSnapshot(restoredChannel)
  previous.momentDate = '2023-02-27'
  await tap(restored.detail, restored.control('onTapNext'))
  assert.equal(restored.detail.data.item.id, 'editable', '已改到同月同日的别年回忆不能翻到')
  assert.equal(restored.control('onTapNext'), undefined)
  previous.momentDate = second.date
  openid = 'other-account'
  await restored.detail.onShow()
  assert.equal(restored.detail.data.item, null)
  assert.deepEqual(restored.detailReads, ['editable', 'wanted'], '跨会话返回不重读旧快照的回忆')
  openid = 'account-a'
  restored.detail.onUnload()

  page.onHide()
  await Promise.all([detail.onLoad(options), detail.onShow()])
  assert.equal(control('onTapNext'), undefined)
  eventChannel.emit('anniversaryMemoryContext', { owner: '["other-account","space"]', date: second.date, ids: ['editable', 'wanted'] })
  assert.equal(control('onTapNext'), undefined, '其他会话迟到的事件不能启用翻页')
  deliverSnapshot(eventChannel)
  assert.equal(text(byClass(tree(), 'nav-bar__pos')), '第 1 条 · 已载入 2 条')
  assert.deepEqual(detailReads, ['editable'], '收到来源时没有重读当前回忆或预取下一条')
  assert.deepEqual(neighborReads, [])
  assert.equal(requestLog.length, beforeReturn)
  tap(detail, control('onToggleMore'))
  tap(detail, control('onTapEdit'))
  assert.deepEqual(routes, ['/pages/compose/compose?id=editable'])
  detail.onHide()
  editable.content = '已编辑的旅行回忆' // Synthetic compose save, followed by the real detail return lifecycle.
  await detail.onShow()
  assert.equal(detail.data.item.content, editable.content)
  let releaseHiddenRead
  waitForNextDetail = new Promise(resolve => { releaseHiddenRead = resolve })
  const nextButton = control('onTapNext')
  const hiddenRead = tap(detail, nextButton)
  await tap(detail, nextButton) // Event queued before the WXML re-render.
  assert.equal(detailReads.filter(id => id === 'wanted').length, 1)
  const assertCurrentDetail = () => {
    assert.match(text(tree()), /已编辑的旅行回忆/)
    assert.match(text(tree()), /当前回忆的评论/)
    assert.match(text(tree()), /当前回忆的地点/)
    assert.ok(nodes(tree()).some(node => node.tag === 'wx-textarea' && node.attr.bindinput === 'onCommentInput'))
  }
  assertCurrentDetail()
  assert.equal(control('onTogglePlaceMemories'), undefined, '更多收起时不渲染地点操作')
  const waitingView = { message: text(tree()), disabled: control('onTapNext').attr.disabled }
  detail.onHide()
  await detail.onShow()
  let failNextRead
  waitForNextDetail = new Promise((_, reject) => { failNextRead = reject })
  const retryAfterShow = tap(detail, control('onTapNext'))
  assert.equal(detailReads.filter(id => id === 'wanted').length, 2,
    '返回详情后，下一条可以立即重试，无需等旧请求结束')
  assert.match(waitingView.message, /正在加载相邻回忆/)
  assert.ok(waitingView.disabled)
  assert.deepEqual(placeReads, [], '翻页等待不会预取同地点回忆')
  assert.equal(control('onTogglePlaceMemories'), undefined, '更多收起时不渲染地点操作')
  releaseHiddenRead()
  await hiddenRead
  assert.equal(detail.data.item.id, 'editable', '隐藏前的迟到结果不能替换当前回忆')
  assert.ok(control('onTapNext').attr.disabled, '迟到结果不能解除新请求的等待状态')
  assert.match(text(tree()), /正在加载相邻回忆/)
  failNextRead(new Error('网络断开'))
  await retryAfterShow
  assertCurrentDetail()
  assert.deepEqual(placeReads, [])
  tap(detail, control('onToggleMore'))
  await tap(detail, control('onTogglePlaceMemories'))
  assert.deepEqual(placeReads, ['30.0000,121.0000'])
  assert.match(text(tree()), /这里暂时没有其他回忆/)
  assert.match(text(tree()), /未能打开相邻回忆，可再次点翻页重试/)
  assert.doesNotMatch(text(tree()), /正在加载相邻回忆/)
  waitForNextDetail = undefined
  await tap(detail, control('onTapNext'))
  assert.equal(detail.data.item.id, 'wanted')
  assert.match(text(tree()), /月内较早的一天/)
  assert.doesNotMatch(text(tree()), /当前回忆的评论|当前回忆的地点|未能打开相邻回忆/)
  assert.equal(text(byClass(tree(), 'nav-bar__pos')), '第 2 条 · 已载入 2 条')
  assert.ok(control('onTapNext').attr.disabled)
  assert.deepEqual(detailReads, ['editable', 'editable', 'wanted', 'editable', 'wanted', 'wanted'])
  assert.deepEqual(neighborReads, [])
  assert.equal(navigation.length, openCount, '翻页复用同一个详情')
  assert.equal(requestLog.length, beforeReturn, '翻页不重新查纪念日面板')
  let releaseBeforeBack
  waitForPrevDetail = new Promise(resolve => { releaseBeforeBack = resolve })
  if (!detail.data.moreOpen) tap(detail, control('onToggleMore'))
  const remove = control('onTapDelete')
  const readBeforeBack = tap(detail, control('onTapPrev'))
  assert.match(text(tree()), /正在加载相邻回忆/)
  tap(detail, remove)
  listFailure = true
  await confirm()
  assert.ok(!moments.some(moment => moment._id === 'wanted'), '翻页等待期间仍可删除当前回忆')
  assert.equal(returning, undefined, '删除确认不能抢占正在进行的翻页')
  assert.match(text(tree()), /正在加载相邻回忆/)
  await back()
  detail.setData = () => assert.fail('返回面板后不能写入迟到的翻页结果')
  releaseBeforeBack()
  await readBeforeBack
  const retryAfterDelete = verifyListError(page, true)
  const navigationCount = navigation.length
  // A tap queued before the WXML re-render must also be rejected by the handler.
  tap(page, oldEntry)
  assert.deepEqual({ whileReturning, afterFailure: actionableEntries(), staleNavigations: navigation.length - navigationCount },
    { whileReturning: 0, afterFailure: 0, staleNavigations: 0 })
  assert.match(returningText, /正在核对这一天的回忆/)
  assert.match(text(memoryPanel()), /回忆尚未重新核对/)
  assert.equal(requestLog.length - beforeReturn, 0)
  listFailure = false
  await tap(page, retryAfterDelete)
  assert.equal(requestLog.length - beforeReturn, 1)
  assert.equal(requestLog.at(-1).dayMemoryDate, second.date)
  assert.equal(page.data.dayMemories.id, 'b')
  assert.equal(actionableEntries(), 1)
  const editedEntry = memoryEntry('editable')
  assert.equal(text(byClass(editedEntry, 'day-memories__title')), editable.content)
  assert.doesNotMatch(text(memoryPanel()), /月内较早的一天|待编辑的旅行回忆/)

  tap(page, editedEntry)
  const movedRoute = Object.fromEntries(new URL(navigation.at(-1), 'https://local.invalid').searchParams)
  const movedChannel = new EventEmitter()
  const moved = mountDetail({ moments, getAnniversaryScope, eventChannel: movedChannel })
  page.onHide()
  await moved.detail.onLoad(movedRoute)
  deliverSnapshot(movedChannel)
  editable.momentDate = '2024-02-26'
  const beforeMovedReturn = requestLog.length
  moved.detail.onUnload() // Native back from detail.
  await page.onShow()
  assert.equal(requestLog.length - beforeMovedReturn, 1)
  assert.equal(requestLog.at(-1).dayMemoryDate, second.date)
  assert.match(text(memoryPanel()), /这一天还没有回忆/)
  assert.equal(actionableEntries(), 0, '回忆改日后返回，旧日期面板不能再打开它')
  removeMoment('editable')

  // The list itself succeeds, but the original day's exact lookup fails after the last memory leaves.
  for (const action of ['delete', 'move']) {
    close()
    const last = row(`last-${action}`, second.date, { content: `当天最后一条回忆 ${action}` })
    moments.push(last)
    await open('b')
    assert.deepEqual(memoryButtons().map(text), [last.content])
    assert.equal(requestLog.at(-1).dayMemoryDate, second.date)
    const oldCard = memoryButtons()[0]
    tap(page, oldCard)
    const options = Object.fromEntries(new URL(navigation.at(-1), 'https://local.invalid').searchParams)
    const channel = new EventEmitter()
    let returningFromDelete
    const mounted = mountDetail({
      moments, getAnniversaryScope, eventChannel: channel,
      navigateBack: () => { returningFromDelete = page.onShow(); return returningFromDelete },
    })
    page.onHide()
    await mounted.detail.onLoad(options)
    deliverSnapshot(channel)
    assert.match(text(mounted.tree()), new RegExp(last.content))

    const beforeReturn = requestLog.length
    requestFailure = true
    if (action === 'delete') {
      if (!mounted.detail.data.moreOpen) tap(mounted.detail, mounted.control('onToggleMore'))
      tap(mounted.detail, mounted.control('onTapDelete'))
      await mounted.confirm()
      assert.ok(returningFromDelete, '详情删除后应返回纪念日页')
      await returningFromDelete
    } else {
      if (!mounted.detail.data.moreOpen) tap(mounted.detail, mounted.control('onToggleMore'))
      tap(mounted.detail, mounted.control('onTapEdit'))
      assert.deepEqual(mounted.routes, [`/pages/compose/compose?id=${last._id}`])
      mounted.detail.onHide()
      last.momentDate = '2023-02-27' // Synthetic save to the same month and day in a different year.
      await mounted.detail.onShow()
      mounted.detail.onUnload()
      await page.onShow()
    }
    assert.deepEqual(requestLog.slice(beforeReturn).map(query => query.dayMemoryDate), [second.date])
    assert.match(text(memoryPanel()), /原始日期 2024-02-27.*回忆查找失败，请重试/)
    assert.doesNotMatch(text(memoryPanel()), /这一天还没有回忆/)
    assert.match(text(memoryPanel()), /当天最后一条回忆/)
    assert.equal(byClass(ui(), 'refresh-status'), undefined)
    assert.equal(actionableEntries(), 0)
    const beforeOldCard = navigation.length
    tap(page, oldCard)
    assert.equal(navigation.length, beforeOldCard, '原日查询失败后，排队的旧回忆点击也不能重新打开详情')

    const retryOriginal = button(memoryPanel(), '重试查找')
    assert.ok(retryOriginal && !retryOriginal.attr.disabled)
    if (action === 'move') {
      await open('a') // The new date's lookup also fails, and its own retry remains available.
      const beforeLateRetry = requestLog.length
      await tap(page, retryOriginal)
      assert.deepEqual({ date: page.data.dayMemories.date, requests: requestLog.slice(beforeLateRetry).map(query => query.dayMemoryDate) },
        { date, requests: [] }, '切到另一日期后，排队的原日重试不能改变选中日期或发请求')
      assert.match(text(memoryPanel()), /原始日期 2024-02-29.*回忆查找失败/)
      requestFailure = false
      await tap(page, button(memoryPanel(), '重试查找'))
      assert.equal(requestLog.at(-1).dayMemoryDate, date)
      await open('b')
      assert.equal(requestLog.at(-1).dayMemoryDate, second.date)
      removeMoment(last._id)
    } else {
      requestFailure = false
      const releaseRetry = delayNextResult()
      const retrying = tap(page, retryOriginal)
      assert.match(text(memoryPanel()), /原始日期 2024-02-27.*正在查找/)
      await tap(page, retryOriginal)
      releaseRetry()
      await retrying
      assert.deepEqual(requestLog.slice(beforeReturn).map(query => query.dayMemoryDate), [second.date, second.date])
    }
    assert.match(text(memoryPanel()), /原始日期 2024-02-27.*这一天还没有回忆/)
    assert.equal(memoryButtons().length, 0)
  }

  page.onHide()
  moments.push(row('new-memory', second.date, { content: '另一端新增的回忆' }))
  listFailure = true
  await page.onShow()
  const retry = verifyListError(page, true)
  listFailure = false
  await tap(page, retry)
  assert.match(text(memoryPanel()), /另一端新增的回忆/)
  removeMoment('new-memory')

  const releaseBeforeHide = delayNextResult()
  const hidden = open()
  page.onHide()
  await page.onShow()
  releaseBeforeHide()
  await hidden
  assert.equal(memoryPanel(), undefined, '返回后不恢复离开时尚在加载的旧面板')

  const releaseBeforeEdit = delayNextResult()
  const beforeEdit = open()
  anniversaries = [{ ...anniversaries[0], date: '2024-02-26' }, second]
  await page.onShow()
  releaseBeforeEdit()
  await beforeEdit
  assert.equal(memoryPanel(), undefined, '列表读到另一端修改的日期后，不能显示旧日期回忆')
  await open()
  assert.equal(page.data.dayMemories.date, '2024-02-26')
  close()

  const releaseBeforeAccount = delayNextResult()
  const beforeAccount = open('b')
  openid = 'account-b'
  anniversaries = [{ ...second, title: '当前账号的纪念日' }]
  releaseBeforeAccount()
  await beforeAccount
  assert.equal(memoryPanel(), undefined, '旧账号回执不能留下加载面板')
  await page.onShow()
  assert.match(text(ui()), /当前账号的纪念日/)
  assert.doesNotMatch(text(ui()), /相遇/)
  await open('b')
  assert.match(text(memoryPanel()), /这一天还没有回忆/)
  close()

  // A foreground list read started yesterday can be superseded by deleting a different row.
  const oneOff = { id: 'once-leap', title: '闰日约定', date: '2028-02-29', yearly: false }
  anniversaries = [{ id: 'a', title: '相遇', date, yearly: true }, oneOff, second]
  today = '2028-02-29'
  moments.push(row('midnight-memory', date, { content: '闰日的原始回忆' }))
  await page.onShow()
  await open()
  assert.match(text(ui()), /2024-02-29 · 每年.*今天/)
  assert.match(text(ui()), /2028-02-29 · 一次性就是今天 ✦/)
  const beforeMidnightReturn = requestLog.length
  let markListRead, releaseList
  const listRead = new Promise(resolve => { markListRead = resolve })
  pauseListResponse = () => new Promise(resolve => { releaseList = resolve; markListRead() })
  const oldRefresh = page.refresh()
  await listRead
  page.onHide()
  today = '2028-03-01'
  let markReturnRead, releaseReturnList
  const returnRead = new Promise(resolve => { markReturnRead = resolve })
  pauseListResponse = () => new Promise(resolve => { releaseReturnList = resolve; markReturnRead() })
  const returningAfterMidnight = page.onShow()
  await returnRead
  assert.match(text(ui()), /2024-02-29 · 每年.*364\s*天后/)
  assert.match(text(ui()), /2028-02-29 · 一次性已过去 1 天/)
  assert.match(text(memoryPanel()), /正在核对这一天的回忆/)
  assert.equal(button(memoryPanel(), '重新查找'), undefined)
  const deleteOther = cardMenuAction(page, second.id, 'delete')
  await tap(page, deleteOther)
  releaseReturnList()
  releaseList()
  await Promise.all([returningAfterMidnight, oldRefresh])
  assert.doesNotMatch(text(ui()), new RegExp(second.title))
  assert.equal(requestLog.length, beforeMidnightReturn, '后台和删除刷新不会额外请求回忆')
  assert.ok(button(memoryPanel(), '闰日的原始回忆').attr.disabled)
  const retryMemory = button(memoryPanel(), '重新查找')
  assert.ok(retryMemory, '核对完成后，同一原始日期应有可点击的回忆重查入口')
  const retrying = tap(page, retryMemory)
  tap(page, retryMemory) // A second tap queued before WXML re-renders.
  await retrying
  assert.equal(requestLog.length, beforeMidnightReturn + 1)
  assert.equal(requestLog.at(-1).dayMemoryDate, date)
  assert.match(text(memoryPanel()), /原始日期 2024-02-29/)
  assert.equal(button(memoryPanel(), '闰日的原始回忆').attr.disabled, false)
  close()

  const historical = { id: 'historical', title: '旧日纪念', date: '1968-02-29', yearly: false }
  anniversaries.push(historical)
  const oldMemories = Array.from({ length: 43 }, (_, index) => row(`historic-${index}`, historical.date))
  for (const moment of oldMemories) delete moment.createdAt
  moments.push(...oldMemories)
  await page.onShow()
  await open(historical.id)
  assert.equal(memoryButtons().length, 40)
  await tap(page, button(memoryPanel(), '加载更多同日回忆'))
  assert.equal(memoryButtons().length, 43)
  assert.equal(page.data.dayMemories.status, 'ready')
  close()
  if (previousCloud) {
    usePreviousCloud = true
    await open(historical.id)
    assert.equal(page.data.dayMemories.status, 'partial')
    assert.match(text(memoryPanel()), /还有记录未查完/)
    for (let attempt = 0; attempt < 10 && page.data.dayMemories.continuation; attempt++) {
      await tap(page, button(memoryPanel(), '加载更多同日回忆'))
    }
    assert.equal(page.data.dayMemories.status, 'ready')
    assert.deepEqual(new Set(memoryButtons().map(node => node.attr['data-id'])), new Set(oldMemories.map(moment => moment._id)))
    usePreviousCloud = false
    close()
  }

  const releaseBeforeUnload = delayNextResult()
  const beforeUnload = open('once-leap')
  page.onUnload()
  page.setData = () => assert.fail('卸载后不能写入迟到的回忆结果')
  releaseBeforeUnload()
  await beforeUnload
}

async function verifyBackdatedRecapToAnniversary(round459 = false) {
  const date = '2024-06-12'
  const now = Date.parse('2026-06-12T04:00:00Z')
  const title = '补记的旧日散步'
  const otherTitle = '另一年同月同日的散步'
  const anniversary = { id: 'original', title: '第一次散步', date, yearly: true }
  const neighbor = { id: 'neighbor', title: '第二次散步', date: '2024-06-13', yearly: true }
  let anniversaries = round459 ? [anniversary, neighbor] : [anniversary]
  const moments = [post('other-year', 30, 121, { momentDate: '2025-06-12', content: otherTitle })]
  const { call } = loadCloud(moments)
  const requests = [], writes = [], toasts = [], stack = []
  const session = { status: 'ready', role: 'A', openid: 'owner', coupleId: 'space',
    ...(round459 ? { couple: { id: 'space', startDate: '2024-01-15' } } : {}) }
  const scrolls = []
  let failDay = false
  const stopPages = []
  let nextList, nextDay
  let navigation
  let openerChannel, memoryContext
  class Clock extends Date {
    constructor(...args) { super(...(args.length ? args : [now])) }
    static now() { return now }
  }
  const modules = {
    'app': { getAppInstance: () => ({ waitBoot: async () => {} }) },
    'services/session': { getSession: () => session, requireSession: () => session, coupleId: () => session.coupleId,
      syncSession: async () => session, captureCoupleWriteSession: () => ({ getCurrent: () => session }),
      captureSessionAccount() {
        const openid = session.openid
        return () => session.openid === openid
      } },
    'services/page-boot': { ensureCloudReady: async () => true, ensureCloudReadyState: async () => 'ready' },
    'services/cloud-api': { getHomeWriteRevision: () => 0, async callOurs(action, payload) {
      if (round459 && action === 'getOnThisDay') {
        const { date, historyMonthDay } = payload
        assert.equal(date, '2026-06-12')
        return { date, historyMonthDay, timelineVersion: 1,
          items: moments.filter(row => row.momentDate.slice(5) === (historyMonthDay ?? date.slice(5)))
            .map(row => ({ ...row, id: row._id })) }
      }
      if (payload.dayMemoryDate) {
        requests.push(payload.dayMemoryDate)
        if (failDay) throw new Error('网络断开')
        const wait = nextDay
        nextDay = undefined
        if (wait) await wait()
      }
      if (payload.dayMemoryDate && payload.coupleId === 'another-space') {
        return { matchedDate: '2025-06-12', timelineVersion: 0, hasMore: false, items: [
          { id: 'space-memory', momentDate: '2025-06-12', content: '另一空间的原日回忆' },
        ] }
      }
      return call(action, payload)
    } },
    'utils/haptics': { lightHaptic() {} },
    'services/theme': { getThemeStyle: () => '', getThemeId: () => 'default', syncTheme() {}, applyThemeChrome() {},
      THEME_OPTIONS: [{ id: 'default', label: '默认' }] },
    'services/moments-feed-cache': {
      feedCacheKey() {}, prefetchMomentsFeed() {}, invalidateMomentsFeedPrefetch() {}, takePrefetchedFeed: async () => null,
    },
    'services/compose-draft': {
      newPublishId: () => 'recap-write', listAdditionalComposeDrafts: () => [],
      observeComposeDraftSession: () => () => {},
      waitForComposeDraftSave: async () => {}, readComposeDraft() {}, clearComposeDraft() {},
      saveComposeDraft: async draft => ({ draft: structuredClone(draft), isCurrent: () => true }),
    },
    'pages/compose/compose-draft-writer': {
      newPublishId: () => 'recap-write',
      clearComposeDraft() {},
      saveComposeDraft: async draft => ({ draft: structuredClone(draft), isCurrent: () => true }),
      hasLegacyComposeDraft: () => false,
      hasUnavailableComposeDraftMedia: () => false,
      importLegacyComposeDraft: () => null,
      captureLateComposeVoice: () => {},
      protectComposePublishRequest: () => () => {},
      queueUnchangedComposeDraftRemoval: () => {},
      recoverComposeDraftPhoto: (_id, source) => source,
    },
  }
  const wx = {
    navigateTo(options) {
      navigation = options.url
      openerChannel = new EventEmitter()
      memoryContext = undefined
      openerChannel.once('anniversaryMemoryContext', context => { memoryContext = structuredClone(context) })
      options.success?.({ eventChannel: openerChannel })
      options.complete?.()
    },
    async navigateBack() {
      stack.pop().onUnload()
      await stack.at(-1)?.onShow()
    },
    stopPullDownRefresh() {
      stopPages.push(stack.at(-1)?.route)
    },
    showToast: ({ title }) => toasts.push(title),
    showShareMenu() {}, setNavigationBarTitle() {}, getStorageSync() {},
    pageScrollTo: options => scrolls.push(options),
    getSystemInfoSync: () => ({ platform: 'ios' }),
    getRecorderManager: () => ({ onStart() {}, onStop() {}, onError() {} }),
  }
  const mini = path.join(__dirname, '../miniprogram')
  function run(relativePath, Page) {
    const filename = path.join(mini, `${relativePath}.ts`)
    const exports = {}
    vm.runInNewContext(ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
    }).outputText, {
      Date: Clock, Error, Page, exports, wx, getCurrentPages: () => stack,
      require: id => {
        const key = path.relative(mini, path.resolve(path.dirname(filename), id))
        if (key === 'utils/curated-sheet') return loadCuratedSheet(wx)
        if (key === 'utils/partner-note-hints') return { readPartnerNoteHints: async () => [] }
        return modules[key] ?? {}
      },
      setTimeout(callback, delay) {
        if (delay === 0) setImmediate(callback)
        return 1
      },
      clearTimeout() {},
    }, { filename })
    return exports
  }
  for (const id of ['services/date', 'services/format', 'utils/tags', 'utils/moment-time',
    'utils/moments-timeline', 'services/moments-list-state', 'services/store']) modules[id] = run(id)
  Object.assign(modules['services/store'], {
    getIdentity: () => session, getCouple: () => ({ id: session.coupleId, startDate: '2024-01-15' }),
    getRelationshipMembers: () => ({ me: { nickname: '测试用户' } }),
    async listAnniversaries() {
      const rows = anniversaries
      const wait = nextList
      nextList = undefined
      if (wait) await wait()
      return rows
    },
    cacheAnniversaryList: () => now, readAnniversaryListCache: () => null,
    readPendingAnniversaryAdd: () => null, readPendingAnniversaryEdit: () => null,
    getOldestRecapYear: async () => 2025, getOnThisDayMoments: async () => [],
    getMomentsBriefStats: async () => ({ total: moments.length }),
    getMomentsStats: async (year, month) => {
      const total = moments.filter(row => row.momentDate.startsWith(`${year}-${String(month).padStart(2, '0')}-`)).length
      return { total, countA: total, countB: 0, placeCount: 0 }
    },
    async addMoment(input) {
      writes.push(structuredClone(input))
      moments.push(post('backdated', undefined, undefined, {
        location: null, momentDate: input.momentDate, createdAt: now, content: input.content, tag: input.tag,
      }))
      if (round459) return { id: 'backdated', momentDate: input.momentDate }
    },
    async getMoment(id) {
      const row = moments.find(row => row._id === id)
      return row ? { ...row, id, authorRole: 'A', images: [] } : null
    },
    getMomentLikes: async () => ({ count: 0 }),
  })
  const sharedStore = modules['services/store']
  const detailStore = modules['pages/moment-detail/detail-store'] = {
    ...run('pages/moment-detail/detail-store'),
    listCommentsPage: async () => ({ items: [], nextCursor: null }),
    async getMomentDetail(id, { includeNeighbors } = {}) {
      const moment = await sharedStore.getMoment(id)
      if (!moment) return { moment }
      return { moment, comments: await detailStore.listCommentsPage(), likes: await sharedStore.getMomentLikes(),
        ...(includeNeighbors && { neighbors: { index: 1, total: 1 } }) }
    },
  }
  modules['subpages/anniversaries/anniversary-store'] = {
    listAnniversaries: sharedStore.listAnniversaries, cacheAnniversaryList: sharedStore.cacheAnniversaryList,
    readAnniversaryListCache: sharedStore.readAnniversaryListCache,
    readPendingAnniversaryAdd: sharedStore.readPendingAnniversaryAdd,
    readPendingAnniversaryEdit: sharedStore.readPendingAnniversaryEdit,
  }
  modules['pages/compose/compose-store'] = { addMoment: sharedStore.addMoment }
  async function openPage(route, params = {}) {
    let page
    run(route, definition => { page = definition })
    page.route = route
    page.getOpenerEventChannel = () => openerChannel
    page.setData = (patch, done) => { Object.assign(page.data, patch); done?.() }
    stack.at(-1)?.onHide()
    stack.push(page)
    await Promise.all([page.onLoad?.(params), page.onShow?.()])
    const pageRender = route === 'subpages/anniversaries/anniversaries' ? render : compileView(path.join(mini, route))
    const tree = () => pageRender(page.data)
    return { page, tree, control: (binding, predicate = () => true) => nodes(tree()).find(node =>
      [node.attr?.bindtap, node.attr?.bindinput, node.attr?.bindchange].includes(binding) && predicate(node)) }
  }
  function input(page, control, event, value) {
    assert.ok(control && !control.attr.disabled, `需要可用的 ${event} 控件`)
    return page[control.attr[event]]({
      currentTarget: { dataset: { revision: control.attr['data-revision'] } },
      detail: { value },
    })
  }
  const anniversaryRoute = 'subpages/anniversaries/anniversaries'
  const profileRoute = 'pages/profile/profile'
  const tabs = JSON.parse(fs.readFileSync(path.join(mini, 'app.json'), 'utf8')).tabBar.list
  async function switchTab(route) {
    assert.ok(tabs.some(tab => tab.pagePath === route))
    stack.pop()?.onHide()
    return openPage(route)
  }
  function openDestination(expectedRoute) {
    const destination = new URL(navigation, 'https://local.invalid')
    assert.equal(destination.pathname, `/${expectedRoute}`)
    return openPage(expectedRoute, Object.fromEntries(destination.searchParams))
  }
  function openAnniversary(profile) {
    tap(profile.page, profile.control('onTapAnniversaries'))
    return openDestination(anniversaryRoute)
  }
  const openDay = (view, id = anniversary.id) => tap(view.page, view.control('onShowDayMemories',
    node => node.attr['data-id'] === id))
  const panel = view => byClass(view.tree(), 'day-memories')
  const entries = view => nodes(panel(view)).filter(node => node.attr?.bindtap === 'onOpenDayMemory')
    .map(node => text(byClass(node, 'day-memories__title')))
  const tick = () => new Promise(resolve => setImmediate(resolve))
  if (round459) {
    const view = await openPage(anniversaryRoute)
    tap(view.page, view.control('onToggleLookup'))
    input(view.page, view.control('onNameLookupInput'), 'bindinput', '散步')
    await tap(view.page, view.control('onOpenNameMatchMemories', node =>
      node.attr['data-id'] === anniversary.id && !node.attr['data-history']))
    await tap(view.page, view.control('onComposeDayMemory'))
    const form = await openDestination('pages/compose/compose')
    assert.equal(form.control('onPickMomentDate').attr.value, date)
    input(form.page, form.control('onContentInput'), 'bindinput', title)
    await tap(form.page, form.control('onSubmit'))
    assert.deepEqual(writes.map(({ content, momentDate }) => [content, momentDate]), [[title, date]])
    assert.equal(text(form.control('onReturnAfterSave')), '返回纪念日')
    await tap(form.page, form.control('onReturnAfterSave'))
    assert.deepEqual(entries(view), [title])
    assert.equal(view.control('onNameLookupInput').attr.value, '散步')
    await tap(view.page, view.control('onSwitchDayMemories'))
    assert.ok(entries(view).includes(otherTitle))
    await tap(view.page, view.control('onShowNeighborDayMemories', node => node.attr['data-id'] === neighbor.id))
    assert.match(text(panel(view)), /原始日期 2024-06-13/)
    const back = view.control('onReturnToNameMatches', node => node.attr['data-id'] === neighbor.id)
    console.log(`第459轮：已保存并读到 ${date}，已看往年并到达相邻纪念日；相邻卡片返回查找结果 ${Number(!!back)} 个`)
    const countBeforeReturn = requests.length
    tap(view.page, back)
    assert.equal(scrolls.at(-1).selector, '#anniversary-name-lookup')
    assert.equal(view.control('onNameLookupInput').attr.value, '散步')
    assert.equal(requests.length, countBeforeReturn)
    return
  }
  const first = await openAnniversary(await switchTab(profileRoute))
  await openDay(first)
  assert.match(text(panel(first)), /原始日期 2024-06-12.*这一天还没有回忆/)
  assert.deepEqual(entries(first), [])
  assert.equal(first.control('onTapRecapCompose'), undefined)
  await wx.navigateBack()

  // The native back and tab bar sit outside WXML. Everything inside the pages uses rendered bindings.
  const recap = await switchTab('pages/moments/moments')
  tap(recap.page, recap.control('onSwitchView', node => node.attr['data-mode'] === 'recap'))
  const monthPicker = recap.control('onPickRecapMonthTitle')
  assert.equal(monthPicker?.tag, 'wx-picker')
  assert.equal(monthPicker.attr.fields, 'month')
  assert.ok(monthPicker.attr.start <= '2024-06' && monthPicker.attr.end >= '2024-06')
  recap.page[monthPicker.attr.bindchange]({
    currentTarget: { dataset: { monthKey: monthPicker.attr['data-month-key'], revision: monthPicker.attr['data-revision'] } },
    detail: { value: '2024-06' },
  })
  await tick()
  tap(recap.page, recap.control('onTapRecapCompose'))
  assert.equal(navigation, '/pages/compose/compose?recapMonth=2024-06')
  const form = await openDestination('pages/compose/compose')
  const picker = form.control('onPickMomentDate')
  assert.ok(picker, `补记表单应展示日期：${text(form.tree())}`)
  assert.ok(picker.attr.start <= date && date <= picker.attr.end)
  assert.notEqual(picker.attr.value, date, '原日必须由用户主动选择')
  input(form.page, picker, 'bindchange', date)
  assert.match(text(form.tree()), /回忆日期 · 2024-06-12/)
  input(form.page, form.control('onContentInput'), 'bindinput', title)
  const save = form.control('onSubmit')
  assert.equal(text(save), '保存')
  assert.equal(byClass(save, 'is-disabled'), undefined)
  await tap(form.page, save)
  assert.deepEqual(writes.map(({ content, momentDate }) => [content, momentDate]), [[title, date]])
  assert.equal(text(byClass(form.tree(), 'compose-saved__title')), '回忆已保存')
  assert.deepEqual(toasts, [], '成功回执不叠加提示')
  assert.equal(stack.at(-1), form.page)
  const returnToRecap = form.control('onReturnAfterSave')
  assert.equal(text(returnToRecap), '返回月回顾')
  await tap(form.page, returnToRecap)
  assert.equal(stack.at(-1), recap.page)
  assert.match(text(recap.tree()), /补记的旧日散步/)

  const reopened = await openAnniversary(await switchTab(profileRoute))
  assert.match(text(reopened.tree()), /第一次散步2024-06-12 · 每年/)
  failDay = true
  await openDay(reopened)
  assert.match(text(panel(reopened)), /原始日期 2024-06-12.*回忆查找失败/)
  assert.doesNotMatch(text(panel(reopened)), /这一天还没有回忆/)
  failDay = false
  await tap(reopened.page, button(panel(reopened), '重试查找'))
  assert.deepEqual(requests, [date, date, date])
  assert.deepEqual(entries(reopened), [title])
  tap(reopened.page, button(panel(reopened), title))
  assert.equal(navigation, '/pages/moment-detail/moment-detail?id=backdated&fromAnniversary=1')
  assert.deepEqual(memoryContext, { owner: '["owner","space"]', date, ids: ['backdated'] })
  const detail = await openDestination('pages/moment-detail/moment-detail')
  openerChannel.emit('anniversaryMemoryContext', memoryContext)
  assert.equal(text(byClass(detail.tree(), 'caption')), title)
  assert.equal(text(byClass(detail.tree(), 'head__date')), '2024年6月12日 · 补记')
  await wx.navigateBack()

  const config = JSON.parse(fs.readFileSync(`${pagePath}.json`, 'utf8'))
  const pullDown = view => {
    assert.equal(config.enablePullDownRefresh, true, '纪念日必须开放原生下拉刷新')
    assert.equal(stack.at(-1), view.page, '下拉只发给当前页面')
    return view.page.onPullDownRefresh()
  }
  const beforePull = requests.length
  await pullDown(reopened)
  assert.equal(stopPages.length, 1)
  assert.deepEqual(requests.slice(beforePull), [date])
  assert.deepEqual(entries(reopened), [title])
  tap(reopened.page, button(reopened.tree(), '收起回忆'))
  await pullDown(reopened)
  assert.equal(stopPages.length, 2)
  assert.deepEqual(requests.slice(beforePull), [date], '面板收起时下拉只刷新列表')
  assert.equal(panel(reopened), undefined)
  await openDay(reopened)
  assert.deepEqual(requests.slice(beforePull), [date, date])
  assert.deepEqual(entries(reopened), [title])
  assert.match(text(panel(reopened)), /原始日期 2024-06-12/)
  await wx.navigateBack()
  const profile = await switchTab(profileRoute)
  const dayB = { ...anniversary, id: 'second', date: '2025-06-12', title: '第二个原日' }
  const profileSession = { ...session }
  const timingFailures = []
  function holdResponse(kind) {
    let started = false
    let resolve, reject
    const response = new Promise((done, fail) => { resolve = done; reject = fail })
    const wait = () => { started = true; return response }
    if (kind === '列表') nextList = wait
    else nextDay = wait
    return {
      async expectStarted() {
        await tick()
        assert.ok(started, `下拉应发起${kind}查询`)
      },
      finish: failed => failed ? reject(new Error('查询失败')) : resolve(),
    }
  }
  async function checkInterleaving(kind, action, failed) {
    anniversaries = [anniversary, dayB]
    const view = await openAnniversary(profile)
    await openDay(view)
    const start = requests.length
    const previousStops = stopPages.length
    const old = holdResponse(kind)
    const pull = pullDown(view)
    await old.expectStarted()
    assert.equal(stopPages.length, previousStops, '下拉仍在等自己的查询')
    assert.deepEqual(requests.slice(start), kind === '原日' ? [date] : [])
    let nextPull, nextListResponse
    const pickB = () => openDay(view, dayB.id)
    if (action === '选 B' || action === '进详情') await pickB()
    if (action === '收起') tap(view.page, button(view.tree(), '收起回忆'))
    if (action === '返回上页') {
      await wx.navigateBack()
      view.page.setData = () => assert.fail('纪念日卸载后仍发生页面更新')
    }
    if (action === '进详情') {
      tap(view.page, button(panel(view), otherTitle))
      await openDestination('pages/moment-detail/moment-detail')
    }
    const resumed = action === '换人' || action === '换空间'
    if (resumed) {
      // Resume the page in a changed session with the same anniversary ID but a different original date.
      view.page.onHide()
      Object.assign(session, action === '换人' ? { openid: 'partner', role: 'B' } : { coupleId: 'another-space' })
      anniversaries = [{ ...dayB, id: anniversary.id }]
      await view.page.onShow()
      assert.equal(panel(view), undefined)
      assert.doesNotMatch(text(view.tree()), /第一次散步/)
      await openDay(view)
      const spaceChanged = action === '换空间'
      tap(view.page, button(panel(view), spaceChanged ? '另一空间的原日回忆' : otherTitle))
      assert.deepEqual(memoryContext, {
        owner: JSON.stringify([session.openid, session.coupleId]), date: dayB.date,
        ids: [spaceChanged ? 'space-memory' : 'other-year'],
      })
      nextListResponse = holdResponse('列表')
      nextPull = pullDown(view)
      await nextListResponse.expectStarted()
    }
    const stopsAfterAction = stopPages.slice(previousStops)
    old.finish(failed)
    await pull
    const stopsAfterOld = stopPages.slice(previousStops)
    if (nextPull) {
      nextListResponse.finish(false)
      await nextPull
    }
    const stopsAfterNew = stopPages.slice(previousStops)
    const expectedStops = action === '返回上页' ? [] : [anniversaryRoute]
    const expectedActionStops = action === '进详情' || resumed ? expectedStops : []
    const expectedFinalStops = resumed ? [anniversaryRoute, anniversaryRoute] : expectedStops
    const caseName = `${kind}挂起 / ${action} / 旧请求${failed ? '失败' : '成功'}`
    if (process.argv.includes('--pull-down-trace')) {
      console.log(`${caseName} | 停止次数 ${stopsAfterAction.length}→${stopsAfterOld.length}→${stopsAfterNew.length} | 页面 ${stopsAfterNew.join(', ') || '无'}`)
    }
    if (JSON.stringify([stopsAfterAction, stopsAfterOld, stopsAfterNew]) !==
      JSON.stringify([expectedActionStops, expectedStops, expectedFinalStops])) timingFailures.push(caseName)
    const dates = kind === '原日' ? [date] : []
    if (action === '选 B' || action === '进详情' || resumed) dates.push(dayB.date)
    if (resumed) dates.push(dayB.date)
    assert.deepEqual(requests.slice(start), dates, caseName)
    if (action === '收起') assert.equal(panel(view), undefined)
    if (action === '选 B' || resumed) {
      assert.match(text(panel(view)), /原始日期 2025-06-12/)
      assert.deepEqual(entries(view), [action === '换空间' ? '另一空间的原日回忆' : otherTitle])
      assert.equal(Boolean(byClass(view.tree(), 'refresh-status')), action === '选 B' && kind === '列表' && failed)
    }
    if (action === '进详情') {
      assert.match(text(panel(view)), /原始日期 2025-06-12.*回忆尚未重新核对|原始日期 2025-06-12.*正在核对/)
      await wx.navigateBack()
      assert.deepEqual(entries(view), [otherTitle])
    }
    if (action !== '返回上页') await wx.navigateBack()
    Object.assign(session, profileSession)
  }
  for (const kind of ['列表', '原日']) {
    for (const action of ['选 B', '收起', '进详情', '返回上页', '换人', '换空间']) {
      for (const failed of [false, true]) await checkInterleaving(kind, action, failed)
    }
  }
  assert.deepEqual(timingFailures, [], '下拉应在离开可见页面时停止，旧任务不能结束新下拉')
}

async function verifyDayMemoryNavigation(round) {
  const date = '2024-02-29'
  const anotherDate = '2025-06-12'
  const rows = [
    { id: 'original', title: '相遇', date, yearly: true },
    { id: 'other', title: '散步', date: anotherDate, yearly: true },
  ]
  const sessionSource = ts.transpileModule(fs.readFileSync(path.join(__dirname, '../miniprogram/services/session.ts'), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS },
  }).outputText
  const route = '/pages/moment-detail/moment-detail?id=first&fromAnniversary=1'
  const originalContext = { owner: '["account-a","space"]', date, ids: ['first', 'second'] }

  async function mount() {
    const session = {}
    let identity
    vm.runInNewContext(sessionSource, {
      exports: session,
      require: () => ({ callOurs: async () => identity }),
      wx: { getStorageSync() {}, setStorageSync() {} },
    })
    const switchSession = async (openid, space) => {
      identity = { status: 'ready', openid, couple: { id: space } }
      await session.bootstrapSession()
    }
    await switchSession('account-a', 'space')
    const scope = () => JSON.stringify([session.getSession().openid, session.getSession().coupleId])
    const requests = []
    const toasts = []
    const contexts = []
    let shouldThrow = false
    let page
    const modules = {
      '../../services/session': session,
      '../../services/store': {
        listMomentsPage: async ({ dayMemoryDate }) => ({
          items: (dayMemoryDate === date ? ['first', 'second'] : ['other']).map(id => ({ id, content: id, momentDate: dayMemoryDate })),
          matchedDate: dayMemoryDate,
          timelineVersion: 1,
          hasMore: false,
        }),
        getAnniversaryScope: scope,
        isAnniversaryDate: () => true,
      },
      './anniversary-store': {
        listAnniversaries: async () => rows,
        cacheAnniversaryList: () => 1,
        readAnniversaryListCache: () => null,
        readPendingAnniversaryAdd: () => null,
        readPendingAnniversaryEdit: () => null,
      },
      '../../services/page-boot': { ensureCloudReady: async () => true },
      '../../app': { getAppInstance: () => ({ waitBoot: async () => {} }) },
      '../../services/date': { todayKey: () => '2026-02-28' },
      '../../utils/haptics': { lightHaptic() {} }, '../../utils/curated-sheet': loadCuratedSheet({}),
    '../../utils/partner-note-hints': { readPartnerNoteHints: async () => [] },
      '../../services/theme': { getThemeStyle: () => '', syncTheme() {} },
    }
    vm.runInNewContext(source, {
      exports: {},
      require: id => modules[id],
      Page: definition => { page = definition },
      setTimeout: () => 1,
      clearTimeout() {},
      wx: {
        navigateTo(options) {
          requests.push(options)
          if (shouldThrow) throw new Error('synthetic native failure')
        },
        showToast: ({ title }) => toasts.push(title),
      },
    })
    page.setData = patch => Object.assign(page.data, patch)
    const ui = () => render(page.data)
    const open = id => tap(page, nodes(ui()).find(node =>
      node.attr?.bindtap === 'onShowDayMemories' && node.attr['data-id'] === id && text(node) === '回看这一天'))
    const select = (id = 'first') => tap(page, button(byClass(ui(), 'day-memories'), id))
    const failure = { errMsg: 'navigateTo:fail page stack limit exceeded' }
    const completeFailure = (index = 0) => requests[index].complete?.(failure)
    const fail = (index = 0) => {
      requests[index].fail?.(failure)
      completeFailure(index)
    }
    const succeed = (index = 0) => {
      const eventChannel = new EventEmitter()
      eventChannel.on('anniversaryMemoryContext', context => contexts.push(structuredClone(context)))
      const receipt = { errMsg: 'navigateTo:ok', eventChannel }
      requests[index].success?.(receipt)
      requests[index].complete?.(receipt)
    }
    await page.onShow()
    await open('original')
    const completeWithoutResult = (index = 0) => requests[index].complete?.({})
    return { page, select, open, fail, completeFailure, completeWithoutResult, succeed, switchSession,
      throwOnNavigate: value => { shouldThrow = value },
      observe: () => ({ routes: requests.map(request => request.url), toasts: [...toasts], contexts: [...contexts] }) }
  }

  const toast = '未能打开回忆，请重试'
  const round9 = [
    ['隐藏后旧失败', async ({ page, select, fail }) => { select(); page.onHide(); fail() }, { routes: [route] }],
    ...[
      ['卸载', ({ page }) => page.onUnload()],
      ['换账号', ({ switchSession }) => switchSession('account-b', 'space')],
      ['换空间', ({ switchSession }) => switchSession('account-a', 'another-space')],
      ['换账号再切回', async ({ switchSession }) => {
        await switchSession('account-b', 'space')
        await switchSession('account-a', 'space')
      }],
    ].flatMap(([name, leave]) => [['旧成功', 'succeed'], ['旧失败', 'fail']].map(([label, complete]) =>
      [`${name}后${label}`, async fixture => {
        fixture.select()
        await leave(fixture)
        fixture[complete]()
      }, { routes: [route] }]
    )),
    ...[['旧成功', 'succeed'], ['旧失败', 'fail']].map(([label, complete]) => [
      `返回后旧回调前可重试，${label}不释放新请求`, async fixture => {
        const { page, select, observe } = fixture
        select()
        page.onHide()
        await page.onShow()
        select()
        const beforeOldCallbacks = observe().routes.length
        fixture[complete]()
        select()
        return { beforeOldCallbacks }
      }, { routes: [route, route], beforeOldCallbacks: 2 },
    ]),
    ['隐藏后交接点击时的原始日期、条目顺序和会话', async ({ page, open, select, succeed }) => {
      select()
      tap(page, button(render(page.data), '收起回忆'))
      await open('other')
      assert.equal(page.data.dayMemories.date, anotherDate)
      page.onHide()
      succeed()
    }, { routes: [route], contexts: [originalContext] }],
    ['成功和 complete 后到转场前仍去重', async ({ select, succeed }) => {
      select(); succeed(); select('second')
    }, { routes: [route], contexts: [originalContext] }],
    ['原生失败后立即重试', async ({ select, fail }) => {
      select(); fail(); select(); select()
    }, { routes: [route, route], toasts: [toast] }],
    ['原生同步抛错后立即重试', async ({ select, throwOnNavigate }) => {
      throwOnNavigate(true)
      let escaped = false
      try { select() } catch { escaped = true }
      throwOnNavigate(false)
      select()
      return { escaped }
    }, { routes: [route, route], toasts: [toast], escaped: false }],
  ]

  const round167 = [
    ['仅失败 complete 后重按可重试，只提示一次', async ({ select, completeFailure }) => {
      select(); completeFailure(); select(); select()
    }, { routes: [route, route], toasts: [toast] }],
    ['标准 fail 加 complete 后重按可重试', async ({ select, fail }) => {
      select(); fail(); select(); select()
    }, { routes: [route, route], toasts: [toast] }],
    ['失败 complete 先到，迟到的 fail 不释放新导航', async ({ select, completeFailure, fail, observe }) => {
      select(); completeFailure(); select()
      const beforeFail = observe().routes.length
      fail(); select()
      return { beforeFail }
    }, { routes: [route, route], toasts: [toast], beforeFail: 2 }],
    ['成功及迟到失败回执后仍防连点，只交接一次', async ({ select, succeed, fail }) => {
      select(); succeed(); select(); fail(); succeed(); select('second')
    }, { routes: [route], contexts: [originalContext] }],
    ['失败后重试，旧完整回执不能影响新请求', async ({ select, fail, succeed }) => {
      select(); fail(); select(); fail(); succeed(); select(); succeed(1)
    }, { routes: [route, route], toasts: [toast], contexts: [originalContext] }],
    ['返页后的新导航不受旧回执影响', async ({ page, select, completeFailure, fail, succeed }) => {
      select()
      page.onHide()
      await page.onShow()
      select(); completeFailure(); select(); fail(); succeed(); select(); succeed(1)
    }, { routes: [route, route], contexts: [originalContext] }],
  ]
  const round428 = [
    ['无结果的导航完成提示一次，仍可打开另一条原文', async ({ select, completeWithoutResult, fail, succeed, observe }) => {
      select()
      completeWithoutResult()
      const immediateToasts = observe().toasts
      select('second')
      const attemptsAfterRetry = observe().routes.length
      fail()
      completeWithoutResult()
      select()
      if (attemptsAfterRetry === 2) succeed(1)
      select()
      return { immediateToasts, attemptsAfterRetry }
    }, { routes: [route, '/pages/moment-detail/moment-detail?id=second&fromAnniversary=1'],
      toasts: [toast], contexts: [originalContext], immediateToasts: [toast], attemptsAfterRetry: 2 }],
    ['成功交接后无结果的完成回调仍防连点', async ({ select, succeed, completeWithoutResult }) => {
      select(); succeed(); completeWithoutResult(); select('second')
    }, { routes: [route], contexts: [originalContext] }],
  ]
  const cases = round === 428 ? round428 : round === 167 ? round167 : round9
  let failures = 0
  for (const [name, run, expected] of cases) {
    const fixture = await mount()
    let actual
    try {
      const extra = await run(fixture)
      actual = { ...fixture.observe(), ...extra }
      assert.deepEqual(actual, { toasts: [], contexts: [], ...expected })
      console.log(`第${round}轮 PASS ${name} ${JSON.stringify(actual)}`)
    } catch (error) {
      failures++
      console.error(`第${round}轮 FAIL ${name} ${JSON.stringify(actual ?? fixture.observe())}\n${error.message}`)
    }
  }
  console.log(`第${round}轮 ${cases.length - failures} 通过，${failures} 失败，0 跳过`)
  assert.equal(failures, 0, `第${round}轮导航回归`)
}

async function verifyAnniversaryHistory(round = 169, legacy = false) {
  const date = '2026-02-28'
  const original = '2022-02-28'
  const leapDate = '2024-02-29'
  const oldPhoto = post('old-photo', 30, 121, { momentDate: '2025-02-28', content: '',
    coverUrl: 'https://fixture.invalid/old.jpg', hasPhoto: true })
  const olderPhoto = post('older-photo', 30, 121, { momentDate: '2024-02-28', content: '', hasPhoto: true })
  const firstPhoto = post('original-photo', 30, 121, { momentDate: original, content: '纪念日原照' })
  const leapPhoto = post('leap-photo', 30, 121, { momentDate: leapDate, content: '闰日原照' })
  const todayPhoto = post('today-photo', 30, 121, { momentDate: date, content: '今年照片' })
  const system = post('check-in', 30, 121, { momentDate: '2025-02-28', kind: 'system', content: '签到' })
  const moments = [oldPhoto, olderPhoto, firstPhoto, todayPhoto, system]
  const cursor = { id: oldPhoto._id, momentDate: oldPhoto.momentDate, createdAt: oldPhoto.createdAt }
  const yearly = { id: 'annual', date: original, title: '相遇纪念日', yearly: true }
  const rows = [yearly, { id: 'later', date: '2024-03-01', title: '次日', yearly: true },
    { id: 'once', date, title: '一次性约定', yearly: false }]
  const preview = ({ _id, ...item }) => ({ ...item, id: _id })
  const read = (items, nextCursor = null, queryDate = date) => ({ date: queryDate,
    items: items.map(preview), nextCursor, timelineVersion: 4 })
  const tick = () => new Promise(resolve => setImmediate(resolve))
  async function mount(oldOriginalCloud, role = 'A', leap = false) {
    let page, today = leap ? '2025-02-28' : date
    const requests = [], routes = [], messages = [], replies = [], scrolls = []
    const originalResponses = []
    const channel = new EventEmitter()
    channel.on('onThisDayContext', context => messages.push(structuredClone(context)))
    const scope = () => '["account-a","space"]'
    const session = { openid: 'account-a', role, coupleId: 'space' }
    const cloudMoments = [...moments, ...(leap ? [leapPhoto] : [])]
    const signingRequests = []
    const cloud = loadCloud(cloudMoments, [], {
      sign: async ({ fileList }) => {
        signingRequests.push(fileList)
        return { fileList: fileList.map(fileID => ({ fileID, status: 0, tempFileURL:
          fileID === 'cloud://fixture/332-thumb.jpg' ? 'https://fixture.invalid/332-thumb.jpg' : 'invalid-signed-url',
        })) }
      },
    })
    let currentRows = leap ? [{ ...yearly, date: leapDate, title: '闰日相遇' }] : rows
    const store = { exports: {} }
    const api = { async callOurs(action, payload) {
      requests.push({ action, ...structuredClone(payload) })
      if (action === 'getOnThisDay') {
        if (leap) {
          const { historyMonthDay } = payload
          const monthDay = historyMonthDay ?? today.slice(5)
          const matching = cloudMoments.filter(row => row.kind === 'post' &&
            row.momentDate.slice(5) === monthDay && row.momentDate.slice(0, 4) < today.slice(0, 4))
          return { ...read(matching, null, today), historyMonthDay }
        }
        const reply = replies.shift()
        return reply ? reply() : payload.cursor ? read([olderPhoto]) : read([oldPhoto, todayPhoto, system, leapPhoto], cursor)
      }
      const cloudPayload = { ...payload }
      if (oldOriginalCloud === 'monthly') delete cloudPayload.dayMemoryDate
      if (oldOriginalCloud === 'noCover') delete cloudPayload.dayMemoryIncludeCover
      const response = await cloud.call(action, cloudPayload)
      if (action === 'listMoments' && payload.dayMemoryDate) {
        if (oldOriginalCloud === 'projected') {
          response.items = response.items.map(({ id, momentDate, content }) => ({ id, momentDate, content }))
        }
        originalResponses.push(response)
      }
      return response
    } }
    vm.runInNewContext(ts.transpileModule(fs.readFileSync(path.join(__dirname, '../miniprogram/services/store.ts'), 'utf8'), {
      compilerOptions: { module: ts.ModuleKind.CommonJS },
    }).outputText, { exports: store.exports, require: id => ({
      './session': { coupleId: () => session.coupleId, getSession: () => ({ ...session, status: 'ready' }) },
      './cloud-api': api,
    })[id] ?? {} })
    const modules = {
      '../../services/store': { ...store.exports,
      },
      './anniversary-store': { listAnniversaries: async () => currentRows,
        cacheAnniversaryList: () => 1, readAnniversaryListCache: () => null,
        readPendingAnniversaryAdd: () => null, readPendingAnniversaryEdit: () => null,
      },
      '../../services/session': { captureCoupleWriteSession: () => ({ coupleId: session.coupleId, getCurrent: () => session }) },
      '../../services/cloud-api': api,
      '../../services/page-boot': { ensureCloudReady: async () => true },
      '../../app': { getAppInstance: () => ({ waitBoot: async () => {} }) },
      '../../services/date': { todayKey: () => today },
      '../../utils/haptics': { lightHaptic() {} }, '../../utils/curated-sheet': loadCuratedSheet({}),
    '../../utils/partner-note-hints': { readPartnerNoteHints: async () => [] },
      '../../services/theme': { getThemeStyle: () => '', syncTheme() {} },
    }
    vm.runInNewContext(source, { exports: {}, Page: value => { page = value }, require: id => modules[id],
      setTimeout: () => 1, clearTimeout() {}, wx: { stopPullDownRefresh() {},
        pageScrollTo: options => scrolls.push(structuredClone(options)), navigateTo(options) {
          routes.push(options.url)
          options.success?.({ eventChannel: channel })
        } } })
    page.setData = (patch, done) => { Object.assign(page.data, patch); done?.() }
    await page.onShow()
    const ui = () => render(page.data)
    const panel = () => byClass(ui(), 'day-memories')
    const buttons = () => nodes(panel()).filter(node => node.attr?.bindtap === 'onOpenDayMemory')
    const open = label => tap(page, label === '往年今天'
      ? memoryEntry(page, page.data.list.find(item => item.yearly && item.daysLeft === 0).id, true) : button(ui(), label))
    const originalButton = () => memoryEntry(page, yearly.id)
    const openOriginal = () => tap(page, originalButton())
    const hold = () => {
      let resolve, reject
      replies.push(() => new Promise((done, fail) => { resolve = done; reject = fail }))
      return { resolve: value => resolve(value), reject: () => reject(new Error('合成断网')) }
    }
    const ids = () => buttons().map(node => node.attr['data-id'])
    return { page, ui, panel, buttons, open, openOriginal, originalButton, ids, hold, requests, replies, originalResponses, cloudReads: cloud.queries, routes, messages, channel, scope, scrolls,
      signingRequests,
      addMoments: items => cloudMoments.push(...items),
      changeDate: value => { currentRows = [{ ...yearly, date: value }, ...rows.slice(1)] },
      nextDay: () => { today = '2026-03-01'; page.updateForToday() } }
  }
  const round179 = [
    ['伴侣改期后，排队的旧原日按钮不能查询新日期', async f => {
      const oldOriginal = f.originalButton()
      const oldHistory = memoryEntry(f.page, f.page.data.list.find(item => item.yearly && item.daysLeft === 0).id, true)
      f.changeDate(date)
      await f.page.onPullDownRefresh()
      await tap(f.page, oldOriginal)
      await tap(f.page, oldHistory)
      const staleRead = { panel: f.page.data.dayMemories?.date ?? null, requests: f.requests.map(item => item.dayMemoryDate ?? item.date) }
      assert.deepEqual(staleRead, { panel: null, requests: [] }, '旧卡片事件新增回忆查询数应为 0')
      await f.openOriginal()
      assert.deepEqual(f.ids(), ['today-photo'])
      assert.deepEqual(f.requests.map(item => item.dayMemoryDate), [date])
      console.log('旧按钮 0 次查询，新按钮 1 次查询')
    }],
    ...[false, true].map(history => [`${history ? '往年今天' : '共同纪念日原日'}：从第 8 条后直接收起回忆`, async f => {
      const entries = Array.from({ length: 8 }, (_, i) => post(`long-${i}`, 30, 121, {
        momentDate: history ? '2025-02-28' : original, content: `合成回忆 ${i + 1}`,
      }))
      if (history) f.replies.push(() => read(entries))
      else f.addMoments(entries.slice(1))
      const open = history ? () => f.open('往年今天') : f.openOriginal
      await open()
      const tree = nodes(f.panel())
      const entryPositions = tree.flatMap((node, index) => node.attr?.bindtap === 'onOpenDayMemory' ? [index] : [])
      assert.equal(entryPositions.length, 8)
      const visibleActions = tree.slice(entryPositions.at(-1) + 1)
      const localClose = visibleActions.filter(node => node.attr?.bindtap === 'closeDayMemories')
      assert.equal(localClose.length, 1, '末条之后的直接收起按钮数')
      const requests = f.requests.length
      await tap(f.page, localClose[0])
      assert.equal(f.panel(), undefined)
      assert.equal(f.requests.length, requests, '收起没有额外查询')
      await open()
      await tap(f.page, localClose[0])
      assert.ok(f.panel(), '排队的旧末尾按钮不能收起重新打开的面板')
      assert.equal(f.requests.length, requests + 1)
      console.log('末条之后 1 次点击收起，0 次额外查询')
    }]),
  ]
  const round255 = [false, true].map(history => [
    `${history ? '往年今天' : '原始日期'}：读完八条回忆后直接续看下一组`, async f => {
      const momentDate = history ? '2025-02-28' : original
      const entries = Array.from({ length: 8 }, (_, i) => post(`memory-${i}`, 30, 121, {
        momentDate, content: `合成回忆 ${i + 1}`,
      }))
      const nextDate = date
      const open = history ? () => f.open('往年今天') : f.openOriginal
      if (history) f.replies.push(() => read(entries.slice(0, 3), cursor))
      await open()
      const tailControls = tree => {
        const controls = nodes(tree).filter(node => node.attr?.bindtap)
        const last = controls.findLastIndex(node => node.attr.bindtap === 'onOpenDayMemory')
        return controls.slice(last + 1).filter(node => node.attr.bindtap === 'onShowNeighborDayMemories')
      }
      assert.deepEqual(tailControls(f.panel()), [], '短组或还有更多的组无需重复邻项入口')
      if (history) {
        f.replies.push(() => read(entries.slice(3)))
        await f.open('加载更多同日回忆')
      } else {
        await f.open('收起回忆')
        f.addMoments(entries.slice(1))
        await open()
      }
      assert.equal(f.buttons().length, 8)
      assert.equal(f.page.data.dayMemories.status, 'ready')
      const controls = tailControls(f.panel())
      console.log(`第255轮 ${history ? '往年' : '原日'}八条已读完，组尾相邻入口 ${controls.length}`)
      assert.equal(controls.length, 1)
      const next = controls[0]
      assert.equal(next.attr['data-id'], 'once')
      assert.equal(next.attr['data-date'], nextDate)
      assert.equal(next.attr.disabled, false)
      const requests = f.requests.length
      await tap(f.page, next)
      assert.equal(f.page.data.dayMemories.id, 'once')
      assert.equal(f.page.data.dayMemories.history, false)
      assert.deepEqual(f.scrolls, [{ selector: '#anniversary-day-memories', duration: 0 }])
      assert.deepEqual(f.requests.slice(requests).map(request => request.dayMemoryDate), [nextDate])
      assert.deepEqual(f.ids(), ['today-photo'])
      assert.deepEqual(tailControls(f.panel()), [])
      await tap(f.page, next)
      assert.equal(f.requests.length, requests + 1, '已经切换后旧按钮不再发起读取')
      await tap(f.page, f.buttons()[0])
      assert.deepEqual(f.routes, ['/pages/moment-detail/moment-detail?id=today-photo&fromAnniversary=1'])
    },
  ])
  const switchControls = f => nodes(f.panel()).filter(node => node.attr?.bindtap === 'onSwitchDayMemories')
  const round281Entries = (momentDate, prefix) => Array.from({ length: 8 }, (_, i) => post(`${prefix}-${i}`, 30, 121, {
    momentDate, content: `合成回忆 ${i + 1}`,
  }))
  const round374 = [false, true].map(history => [
    `第374轮 隐藏后旧${history ? '往年今天' : '原日回忆'}按钮不能换卡`, async f => {
      const old = history ? memoryEntry(f.page, f.page.data.list.find(item => item.yearly && item.daysLeft === 0).id, true) : f.originalButton()
      const other = rows[1]
      const otherControl = nodes(f.ui()).find(node => node.attr?.bindtap === 'onShowDayMemories' && node.attr['data-id'] === other.id)
      await tap(f.page, otherControl)
      assert.equal(f.page.data.dayMemories.id, other.id)
      f.page.onHide()
      const before = f.requests.length
      const hiddenPanel = f.page.data.dayMemories
      if (history) f.replies.push(() => read([oldPhoto]))
      await tap(f.page, old)
      console.log(`  隐藏期旧按钮读 ${f.requests.length - before} 次；面板 ${hiddenPanel.id} → ${f.page.data.dayMemories.id}`)
      assert.equal(f.requests.length - before, 0, '隐藏后的旧卡按钮不得启动另一张卡的查询')
      assert.equal(f.page.data.dayMemories, hiddenPanel)
      await f.page.onShow()
      assert.equal(f.page.data.dayMemories.id, other.id)
      const foreground = f.requests.length
      if (history) await f.open('往年今天')
      else await f.openOriginal()
      assert.equal(f.requests.length - foreground, 1)
      assert.equal(f.page.data.dayMemories.id, yearly.id)
      assert.equal(f.page.data.dayMemories.history, history)
    },
  ])
  const round281 = [
    ...[false, true].map(history => [
      `${history ? '往年今天 → 这一天的回忆' : '这一天的回忆 → 往年今天'}：组尾一次点击切换并定位标题`, async f => {
        const originalEntries = round281Entries(original, 'original')
        const historyEntries = round281Entries('2025-02-28', 'history')
        f.addMoments(originalEntries.slice(1))
        if (history) {
          f.replies.push(() => read(historyEntries.slice(0, 5), cursor))
          await f.open('往年今天')
          assert.equal(f.buttons().length, 5)
          assert.equal(f.page.data.dayMemories.status, 'partial')
          assert.equal(switchControls(f).length, 0, '仍有下一页的长组没有切换入口')
          f.replies.push(() => read(historyEntries.slice(5)))
          await f.open('加载更多同日回忆')
        } else {
          await f.openOriginal()
          f.replies.push(() => read(historyEntries))
        }
        assert.equal(f.buttons().length, 8)
        assert.equal(f.page.data.dayMemories.status, 'ready')
        const tree = nodes(f.panel())
        const controls = tree.filter(node => node.attr?.bindtap === 'onSwitchDayMemories')
        assert.equal(controls.length, 1, '读完长组后应有一个同卡切换入口')
        const control = controls[0]
        assert.ok(tree.indexOf(control) > tree.findLastIndex(node => node.attr?.bindtap === 'onOpenDayMemory'))
        assert.equal(text(control), history ? '切换到这一天的回忆' : '切换到往年今天')
        assert.equal(control.attr['data-revision'], f.page.data.dayMemories.revision)
        const before = f.requests.length
        const pending = tap(f.page, control)
        assert.equal(f.page.data.dayMemories.status, 'loading')
        assert.equal(switchControls(f).length, 0, '正在查询的面板没有组尾切换入口')
        await tap(f.page, control)
        await pending
        assert.deepEqual(f.requests.slice(before).map(request => [request.action, request.dayMemoryDate ?? request.date]),
          [[history ? 'listMoments' : 'getOnThisDay', history ? original : date]])
        assert.equal(f.page.data.dayMemories.id, yearly.id)
        assert.equal(f.page.data.dayMemories.history, !history)
        assert.equal(f.buttons().length, 8)
        assert.ok(f.ids().includes(history ? 'original-photo' : 'history-0'))
        assert.equal(text(byClass(f.panel(), 'day-memories__date')), history ? `原始日期 ${original}` : '往年今天 · 2 月 28 日')
        assert.deepEqual(f.scrolls, [{ selector: `#${f.panel().attr.id}`, duration: 0 }])
        await tap(f.page, control)
        assert.equal(f.requests.length, before + 1, '切换完成后的旧面板事件新增查询数应为 0')
        assert.equal(f.scrolls.length, 1)
      },
    ]),
    ['短组与一次性纪念日没有组尾切换，年度纪念日可在到期前切换', async f => {
      await f.openOriginal()
      assert.equal(f.buttons().length, 1)
      assert.equal(switchControls(f).length, 0)
      f.replies.push(() => read([oldPhoto]))
      await f.open('往年今天')
      assert.equal(f.buttons().length, 1)
      assert.equal(switchControls(f).length, 0)
      for (const row of rows.slice(1)) {
        f.addMoments(round281Entries(row.date, row.id))
        const control = nodes(f.ui()).find(node => node.attr?.bindtap === 'onShowDayMemories' && node.attr['data-id'] === row.id)
        await tap(f.page, control)
        assert.ok(f.buttons().length >= 8)
        assert.equal(f.page.data.dayMemories.status, 'ready')
        assert.deepEqual(switchControls(f).map(text), row.yearly ? ['切换到往年同日'] : [])
      }
    }],
  ]
  const round332 = [undefined, 'noCover'].map(oldCloud => [
    oldCloud ? '旧版原日投影保留文字和详情' : '原生原日入口显示一张签名封面，坏签和坏图保留详情', async f => {
      const thumb = 'cloud://fixture/332-thumb.jpg'
      const bad = 'cloud://fixture/332-bad.jpg'
      const photos = ['cloud://fixture/332-first.jpg', 'cloud://fixture/332-second.jpg']
      const records = [
        post('cover-good', 30, 121, { momentDate: original, createdAt: 1728720003000, content: '一起看海',
          images: photos, imagePreviews: [{ image: photos[0], fileID: thumb }] }),
        post('cover-bad', 30, 121, { momentDate: original, createdAt: 1728720002000, content: '海边散步', images: [bad] }),
      ]
      f.addMoments(records)
      assert.equal(f.requests.length, 0)
      await f.openOriginal()
      assert.deepEqual(f.requests.map(({ action, dayMemoryDate, dayMemoryIncludeCover }) =>
        [action, dayMemoryDate, dayMemoryIncludeCover]), [['listMoments', original, true]])
      assert.deepEqual(f.cloudReads.map(({ name, type, limit }) => [name, type, limit]), [['moments', 'get', 41]])
      assert.deepEqual(f.signingRequests.map(batch => Array.from(batch)), oldCloud ? [] : [[thumb, bad]])
      const entry = id => f.buttons().find(node => node.attr['data-id'] === id)
      const covers = id => nodes(entry(id)).filter(node => node.tag === 'wx-image')
      assert.deepEqual(covers('cover-good').map(node => node.attr.src), oldCloud ? [] : ['https://fixture.invalid/332-thumb.jpg'])
      assert.equal(covers('cover-bad').length, 0)
      if (!oldCloud) {
        const [image] = covers('cover-good')
        assert.equal(image.attr.binderror, 'onDayMemoryCoverError')
        f.page[image.attr.binderror]({ currentTarget: { dataset: {
          id: image.attr['data-id'], revision: image.attr['data-revision'], cover: image.attr['data-cover'],
        } } })
        assert.equal(covers('cover-good').length, 0)
      }
      assert.match(text(entry('cover-good')), /一起看海/)
      assert.match(text(entry('cover-bad')), /海边散步/)
      const detail = mountDetail({ moments: records, getAnniversaryScope: f.scope, eventChannel: f.channel })
      tap(f.page, entry('cover-good'))
      assert.deepEqual(f.routes, ['/pages/moment-detail/moment-detail?id=cover-good&fromAnniversary=1'])
      await detail.detail.onLoad(Object.fromEntries(new URL(f.routes[0], 'https://fixture.invalid').searchParams))
      assert.deepEqual(detail.detailReads, ['cover-good'])
      assert.equal(detail.detail.data.item?.id, 'cover-good')
      assert.equal(f.requests.length, 1, '坏图回退和打开详情不增加列表云调用')
      detail.detail.onUnload()
    }, oldCloud,
  ])
  const round331 = [
    ['旧版原日回包只有媒体标记，同文照片保留位置区分', async f => {
      f.addMoments(['first', 'second'].map((id, index) => post(id, 30, 121, {
        momentDate: original, createdAt: 1728720003000 - index * 1000,
        content: '一起看海', images: [`https://fixture.invalid/${id}.jpg`],
      })))
      await f.openOriginal()
      assert.deepEqual(f.requests, [{ action: 'listMoments', coupleId: 'space', year: 2024, month: 2,
        limit: 20, skip: 0, dayMemoryDate: original, dayMemoryIncludeVoice: true, dayMemoryIncludeCover: true }])
      assert.deepEqual(structuredClone(f.originalResponses[0].items.filter(item => item.content === '一起看海')),
        ['first', 'second'].map(id => ({ id, momentDate: original, content: '一起看海', hasPhoto: true })))
      const duplicates = f.buttons().filter(row => text(byClass(row, 'day-memories__title')) === '一起看海')
      assert.deepEqual(duplicates.map(row => text(byClass(row, 'day-memories__media'))), ['照片', '照片'])
      assert.deepEqual(duplicates.map(row => row.attr['data-id']), ['first', 'second'])
      assert.ok(duplicates.every(row => !byClass(row, 'day-memories__position')))
      assert.ok(duplicates.every(row => !byClass(row, 'day-memories__cover')))
      assert.deepEqual(f.signingRequests, [])
      console.log('旧版原日投影 1 次 listMoments，0 次签名，同文照片 0 个可展示 URL，2 个可区分入口')
    }, 'noCover'],
    ...[false, true].map(history => [
      `${history ? '往年' : '旧云原日'}复用已返回封面，坏图和迟到事件保留打开与回程`, async f => {
        const moments = ['first', 'second', 'missing'].map((id, index) => {
          const url = `https://fixture.invalid/${id}.jpg`
          return post(id, 30, 121, {
            momentDate: history ? '2025-02-28' : original,
            createdAt: 1728720003000 - index * 1000, content: '一起看海',
            ...(id === 'missing' ? {} : { images: [url], ...(history ? { coverUrl: url, hasPhoto: true } : {}) }),
          })
        })
        const row = id => f.buttons().find(node => node.attr['data-id'] === id)
        const cover = id => byClass(row(id), 'day-memories__cover')
        const loadHistory = () => f.replies.push(() => read(moments))
        if (history) { loadHistory(); await f.open('往年今天') }
        else { f.addMoments(moments); await f.openOriginal() }
        const first = cover('first')
        const second = cover('second')
        assert.deepEqual([first?.attr.src, second?.attr.src, cover('missing')?.attr.src],
          ['https://fixture.invalid/first.jpg', 'https://fixture.invalid/second.jpg', undefined])
        assert.equal(f.requests.length, 1)
        assert.deepEqual(f.signingRequests, [])
        if (!history) assert.equal(f.originalResponses[0].items.find(item => item.id === 'first').coverUrl, first.attr.src)
        const errorEvent = image => ({ currentTarget: { dataset: {
          id: image.attr['data-id'], revision: image.attr['data-revision'], cover: image.attr['data-cover'],
        } } })
        assert.equal(first.attr.binderror, 'onDayMemoryCoverError')
        const deliverError = image => f.page[image.attr.binderror](errorEvent(image))
        deliverError(first)
        const failed = f.page.data.failedDayMemoryCovers
        deliverError(first)
        assert.equal(f.page.data.failedDayMemoryCovers, failed, '同一坏图重复事件不写状态')
        assert.equal(f.requests.length, 1, '坏图和重复事件不读取云端')
        assert.deepEqual(f.signingRequests, [])
        assert.equal(cover('first'), undefined)
        assert.equal(cover('second').attr.src, second.attr.src)
        assert.equal(text(byClass(row('first'), 'day-memories__title')), '一起看海')
        assert.equal(text(byClass(row('first'), 'day-memories__media')), '照片')
        const detail = mountDetail({ moments, getAnniversaryScope: f.scope, eventChannel: f.channel,
          navigateBack: () => f.page.onShow() })
        tap(f.page, row('first'))
        const origin = history ? 'fromOnThisDay' : 'fromAnniversary'
        assert.deepEqual(f.routes, [`/pages/moment-detail/moment-detail?id=first&${origin}=1`])
        f.page.onHide()
        await detail.detail.onLoad(Object.fromEntries(new URL(f.routes[0], 'https://fixture.invalid').searchParams))
        assert.deepEqual(detail.detailReads, ['first'])
        assert.equal(detail.detail.data.item?.id, 'first')
        if (history) loadHistory()
        await detail.back()
        assert.equal(f.page.data.dayMemories.selectedId, 'first')
        assert.equal(cover('first'), undefined, '相同坏 URL 回程后仍回退到文字')
        const beforeLate = f.requests.length
        const afterReturn = f.page.data.failedDayMemoryCovers
        deliverError(second)
        assert.equal(f.page.data.failedDayMemoryCovers, afterReturn, '返页前的旧代次事件不写状态')
        assert.equal(cover('second').attr.src, second.attr.src)
        assert.equal(f.requests.length, beforeLate)
        assert.deepEqual(f.signingRequests, [])
        console.log(`${history ? '往年' : '旧云原日'} 2 个封面，坏图后 1 个封面，打开及回程保留入口，0 次签名`)
      }, history ? undefined : 'monthly',
    ]),
  ]
  const round225 = [false, true].map(history => [
    `${history ? '往年今天' : '原始日期'}：同一天同一正文预览可区分，旧记录继续显示`, async f => {
      const momentDate = history ? '2025-02-28' : original
      const records = [
        post('matching-first', 30, 121, { momentDate, createdAt: 1728720002000, content: '一起看海',
          images: ['cloud://fixture/first.jpg'], ...(history ? { coverUrl: 'https://fixture.invalid/first.jpg' } : {}) }),
        post('matching-second', 30, 121, { momentDate, createdAt: 1728720001000, content: '一起看海',
          images: ['cloud://fixture/second.jpg'], ...(history ? { coverUrl: 'https://fixture.invalid/second.jpg' } : {}) }),
        { _id: 'legacy-no-fields', coupleId: 'space', kind: 'post', momentDate },
      ]
      const expectedIds = ['matching-first', 'matching-second', 'legacy-no-fields']
      if (history) {
        records.push({ _id: 'other-year', momentDate: '2024-02-28', content: '一起看海' })
        expectedIds.push('other-year')
        f.replies.push(() => read(records))
        await f.open('往年今天')
      } else {
        f.addMoments(records)
        await f.openOriginal()
        expectedIds.splice(2, 0, 'original-photo')
      }
      assert.deepEqual(f.ids(), expectedIds)
      const rows = f.buttons()
      const titles = rows.map(row => text(byClass(row, 'day-memories__title')))
      const positions = rows.map(row => text(byClass(row, 'day-memories__position')))
      const covers = rows.map(row => nodes(row).find(node => node.tag === 'wx-image')?.attr.src)
      assert.deepEqual(titles, history
        ? ['一起看海', '一起看海', '无文字的回忆', '一起看海'] : ['一起看海', '一起看海', firstPhoto.content, '第 4 条回忆'])
      assert.deepEqual(covers, history ? [...records.slice(0, 2).map(row => row.coverUrl), undefined, undefined] :
        [undefined, undefined, undefined, undefined])
      assert.equal(f.requests.length, 1, '列表打开只执行原有查询')
      assert.equal(f.requests[0].action, history ? 'getOnThisDay' : 'listMoments')
      console.log(`同文区分 ${positions.slice(0, 2).filter(Boolean).length}/2，封面 ${covers.filter(Boolean).length}，列表请求 ${f.requests.length}`)
      assert.deepEqual(positions, ['', '', '', ''])
    },
  ])
  // 第235轮实测，2026-12-02 北京时间。命令：TZ=Asia/Shanghai node scripts/verify-anniversaries-page.cjs --case=round235
  // 02:07:33 核对工作树和第221、225、230、231轮布局。02:08:36 改前 1 通过、1 失败、0 跳过。
  // 02:09:18 同一输入改后 2 通过、0 失败、0 跳过。往年行完整日期 0/6 → 6/6，媒体文字 0/5 → 4/5。
  // 两张相同封面的同文记录中，按「照片」一次命中 photo。往年面板 9 个原按钮，位置提示 5/5，两个入口各读 1 次。
  // 原日使用本地云函数精简投影，往年模拟现行分页回包。精简回包缺作者和时刻，原日另缺媒体字段。
  // 此定向核对原生编译后的 WXML、事件与路由。未做整套重验、真机排版或线上检查。
  const round235 = [
    ['往年今天：同文照片、视频和无照片的回忆可在打开前区分', async f => {
      const momentDate = '2025-02-28'
      const cover = 'https://fixture.invalid/cover.jpg'
      const records = [
        { _id: 'video', momentDate, content: '一起看海', coverUrl: cover, hasPhoto: false, hasLive: false, hasVideo: true, hasVideoCover: true },
        { _id: 'photo', momentDate, content: '一起看海', coverUrl: cover, hasPhoto: true, hasLive: false, hasVideo: false },
        { _id: 'no-photo', momentDate, content: '一起看海', coverUrl: '', hasPhoto: false, hasLive: false, hasVideo: false },
        { _id: 'live', momentDate, content: '一起看海', coverUrl: '', hasPhoto: false, hasLive: true, hasVideo: false },
        { _id: 'fieldless', momentDate, content: '一起看海', coverUrl: cover },
        { _id: 'untitled-photo', momentDate, content: '', coverUrl: '', hasPhoto: true, hasLive: false, hasVideo: false },
      ]
      f.replies.push(() => read(records))
      await f.open('往年今天')
      const rows = f.buttons()
      const visibleDates = rows.map(row => text(byClass(row, 'day-memories__date-label') ?? byClass(row, 'day-memories__year')))
      const visibleMedia = rows.map(row => text(byClass(row, 'day-memories__media')))
      const captions = rows.map(row => text(byClass(row, 'day-memories__title')))
      const hasPosition = rows.map(row => Boolean(byClass(row, 'day-memories__position')))
      const identifyPhoto = visibleMedia.indexOf('照片')
      const controls = nodes(f.panel()).filter(node => node.tag === 'wx-button').map(node => node.attr.bindtap)
      assert.deepEqual(f.ids(), records.map(row => row._id))
      assert.deepEqual(controls, ['onCopyMemoryDate', 'closeDayMemories', 'onShowDayMemories', 'onShowHistoricalMemories',
        'onShowNeighborDayMemories', ...rows.map(() => 'onOpenDayMemory'),
        'onShowNeighborDayMemories', 'onSwitchDayMemories', 'closeDayMemories'])
      assert.equal(f.requests.length, 1)
      assert.equal(f.routes.length, 0)
      if (identifyPhoto !== -1) tap(f.page, rows[identifyPhoto])
      console.log(`往年今天｜完整日期 ${visibleDates.filter(value => value === '2025 年 2 月 28 日').length}/6；含正文的媒体提示 ${visibleMedia.filter(Boolean).length}/5；面板按钮 ${controls.length}；回忆查询 ${f.requests.length}；照片目标 ${f.routes[0] ?? '无法凭媒体文字选出'}；第225轮位置 ${hasPosition.filter(Boolean).length}/5`)
      assert.deepEqual(visibleDates, rows.map(() => '2025 年 2 月 28 日'))
      assert.deepEqual(visibleMedia, ['视频', '照片', '无照片', '实况照片', '', ''])
      assert.deepEqual(captions, ['一起看海', '一起看海', '一起看海', '一起看海', '一起看海', '照片'])
      assert.deepEqual(hasPosition, [false, false, false, false, false, false])
      assert.deepEqual(f.routes, ['/pages/moment-detail/moment-detail?id=photo&fromOnThisDay=1'])
      assert.equal(f.requests.length, 1)
    }],
    ['原日：精简回包只为已知媒体显示分类，保留面板回看日期', async f => {
      f.addMoments([post('original-with-photo', 30, 121, { momentDate: original, content: '一起看海',
        authorRole: 'B', images: ['cloud://fixture/original.jpg'] })])
      await f.openOriginal()
      const rows = f.buttons()
      const dateText = text(byClass(f.panel(), 'day-memories__date'))
      const metadata = rows.filter(row => byClass(row, 'day-memories__metadata'))
      const photo = rows.find(row => row.attr['data-id'] === 'original-with-photo')
      assert.equal(dateText, `原始日期 ${original}`)
      assert.deepEqual(metadata, [photo])
      assert.equal(text(byClass(photo, 'day-memories__media')), '照片')
      assert.ok(rows.every(row => !byClass(row, 'day-memories__date-label')))
      assert.equal(f.requests.length, 1)
      assert.deepEqual(f.routes, [])
    }],
  ]
  const round244 = [false, true].map(history => [
    `${history ? '往年今天' : '原始日期'}：匹配回忆行明确提示可打开详情`, async f => {
      await (history ? f.open('往年今天') : f.openOriginal())
      const [row] = f.buttons()
      const id = history ? 'old-photo' : 'original-photo'
      assert.deepEqual(f.ids(), [id])
      const cue = byClass(row, 'day-memories__open-cue')
      assert.equal(row.attr.disabled, false)
      await tap(f.page, row)
      assert.match(f.routes[0], new RegExp(`/moment-detail\\?id=${id}(?:&|$)`))
      assert.equal(f.routes.length, 1)
      assert.equal(f.requests.length, 1)
      console.log(`详情提示 ${Number(!!cue)}/1，1 次点击打开 ${id}，回忆查询 ${f.requests.length} 次`)
      assert.ok(cue, '匹配回忆行应显示详情导航箭头')
      assert.equal(cue.attr.bindtap, undefined, '整行仍是唯一的点击目标')
      for (const status of ['partial', 'loading', 'error', 'stale']) {
        const tree = render({ ...f.page.data, dayMemories: { ...f.page.data.dayMemories, status } })
        const retained = byClass(tree, 'day-memories__entry')
        assert.equal(retained.attr.disabled, status !== 'partial')
        assert.equal(Boolean(byClass(retained, 'day-memories__open-cue')), status === 'partial')
      }
    },
  ])
  function addRound286Records(f) {
    f.addMoments([
      post('original-video', 30, 121, { momentDate: original, createdAt: 1728720004000, content: '一起看海', videos: ['cloud://fixture/video.mp4'] }),
      post('original-photo-286', 30, 121, { momentDate: original, createdAt: 1728720003000, content: '一起看海', images: ['cloud://fixture/photo.jpg'] }),
      post('original-live', 30, 121, { momentDate: original, createdAt: 1728720002000, content: '一起看海', livePhotos: [{ cover: 'cloud://fixture/live.jpg', video: 'cloud://fixture/live.mp4' }] }),
      post('original-text', 30, 121, { momentDate: original, createdAt: 1728720001000, content: '一起看海', images: [], livePhotos: [], videos: [] }),
      post('original-legacy', 30, 121, { momentDate: original, createdAt: 1728720000001, content: '一起看海' }),
    ])
  }
  const rowMedia = row => text(byClass(row, 'day-memories__media'))
  const round286 = [
    ['原日真实云查询：同标题记录可按媒体类别打开', async f => {
      addRound286Records(f)
      await f.openOriginal()
      assert.deepEqual(f.ids(), ['original-video', 'original-photo-286', 'original-live', 'original-text', 'original-legacy', 'original-photo'])
      const matching = f.buttons().slice(0, 5)
      assert.deepEqual(matching.map(rowMedia), ['视频', '照片', '实况照片', '', ''])
      assert.deepEqual(matching.map(row => text(byClass(row, 'day-memories__title'))), matching.map(() => '一起看海'))
      assert.ok(matching.every(row => !byClass(row, 'day-memories__position')))
      assert.ok(f.buttons().every(row => !byClass(row, 'day-memories__date-label') && !nodes(row).some(node => node.tag === 'wx-image')))
      const assertReads = count => {
        assert.equal(f.cloudReads.length, count)
        assert.ok(f.cloudReads.every(read => read.name === 'moments'))
        assert.deepEqual(f.requests.map(({ action, dayMemoryDate }) => [action, dayMemoryDate]),
          Array.from({ length: count }, () => ['listMoments', original]))
      }
      assertReads(1)
      const items = f.originalResponses[0].items
      assert.deepEqual(items.slice(0, 3).map(({ id, momentDate, content, ...media }) => media),
        [{ hasVideo: true }, { hasPhoto: true }, { hasLive: true }])
      assert.ok(items.slice(3).every(item => Object.keys(item).sort().join(',') === 'content,id,momentDate'))
      tap(f.page, f.buttons().find(row => rowMedia(row) === '照片'))
      tap(f.page, f.buttons().find(row => rowMedia(row) === '视频'))
      assert.equal(f.routes.length, 1, '返回前导航锁仍有效')
      f.page.onHide()
      await f.page.onShow()
      tap(f.page, f.buttons().find(row => rowMedia(row) === '视频'))
      assert.deepEqual(f.routes, ['original-photo-286', 'original-video'].map(id =>
        `/pages/moment-detail/moment-detail?id=${id}&fromAnniversary=1`))
      assertReads(2)
      assert.deepEqual(f.signingRequests.map(batch => Array.from(batch)), [
        ['cloud://fixture/photo.jpg', 'cloud://fixture/live.jpg'],
        ['cloud://fixture/photo.jpg', 'cloud://fixture/live.jpg'],
      ], '每次列表读取只签一批照片或实况封面，签链无结果仍可打开详情')
    }],
  ]
  const round286Legacy = [
    ['旧云精简回包：缺少媒体字段仍可展示并打开原日记录', async f => {
      addRound286Records(f)
      await f.openOriginal()
      assert.deepEqual(f.ids(), ['original-video', 'original-photo-286', 'original-live', 'original-text', 'original-legacy', 'original-photo'])
      assert.deepEqual(f.buttons().map(rowMedia), ['', '', '', '', '', ''])
      assert.equal(f.requests.length, 1)
      tap(f.page, f.buttons()[0])
      assert.deepEqual(f.routes, ['/pages/moment-detail/moment-detail?id=original-video&fromAnniversary=1'])
    }, 'projected'],
    ['旧云按月回包：媒体数组仍可分类，其他日期仍被过滤', async f => {
      addRound286Records(f)
      await f.openOriginal()
      assert.deepEqual(f.ids(), ['original-video', 'original-photo-286', 'original-live', 'original-text', 'original-legacy', 'original-photo'])
      assert.deepEqual(f.buttons().map(rowMedia), ['视频', '照片', '实况照片', '', '', ''])
      assert.equal(f.originalResponses[0].matchedDate, undefined)
      assert.equal(f.requests.length, 1)
      tap(f.page, f.buttons().find(row => rowMedia(row) === '照片'))
      assert.deepEqual(f.routes, ['/pages/moment-detail/moment-detail?id=original-photo-286&fromAnniversary=1'])
    }, 'monthly'],
  ]
  const round293 = ['A', 'B'].map(role => [`原日同标题照片可按作者辨认 ${role}`, async f => {
    const rows = ['A', 'B', null].map((authorRole, index) => post(`author-${index}`, 30, 121, {
      authorRole, momentDate: original, createdAt: 1728720009000 - index,
      content: '一起看海', images: ['cloud://fixture/photo.jpg'],
    }))
    f.addMoments(rows)
    await f.openOriginal()
    const matches = f.buttons().slice(0, 3)
    const authors = matches.map(row => text(byClass(row, 'day-memories__author')))
    console.log(`第293轮 ${role}：同标题照片可辨作者 ${authors.filter(Boolean).length}/2`)
    assert.deepEqual(authors, role === 'A' ? ['我', 'TA', ''] : ['TA', '我', ''])
    assert.deepEqual(matches.map(rowMedia), ['照片', '照片', '照片'])
    assert.equal(f.requests.length, 1)
    assert.deepEqual(f.signingRequests.map(batch => Array.from(batch)), [['cloud://fixture/photo.jpg']],
      '三条回忆共用同一封面时只签一次')
    tap(f.page, matches.find(row => text(byClass(row, 'day-memories__author')) === 'TA'))
    assert.match(f.routes[0], new RegExp(`id=author-${role === 'A' ? 1 : 0}\\b`))
  }, undefined, role])
  const cases = round === 374 ? round374 : round === 332 ? round332 : round === 331 ? round331 : round === 293 ? round293 : round === 286 ? legacy ? round286Legacy : round286 : round === 281 ? round281 : round === 255 ? round255 : round === 244 ? round244 : round === 235 ? round235 : round === 225 ? round225 : round === 179 ? round179 : [
    ['闰日的原日入口仍查 2 月 29 日，且不预读照片', async f => {
      assert.equal(f.requests.length, 0)
      await f.openOriginal()
      assert.deepEqual(f.ids(), ['leap-photo'])
      assert.equal(f.requests.at(-1).dayMemoryDate, leapDate)
    }, undefined, 'A', true],
    ['平年 2 月 28 日区分闰日原始月日与本次月日', async f => {
      const [item] = f.page.data.list
      assert.equal(item.daysLeft, 0)
      assert.equal(item.hasDistinctOccurrenceDay, true)
      assert.equal(item.occurrenceDate, '2025-02-28')
      await tap(f.page, cardMenuAction(f.page, item.id, 'history'))
      assert.equal(f.requests.at(-1).date, '2025-02-28')
      assert.equal(f.requests.at(-1).historyMonthDay, '02-29')
      assert.deepEqual(f.ids(), ['leap-photo'])
      assert.equal(text(byClass(f.panel(), 'day-memories__date')), '往年同日 · 2 月 29 日')
      assert.equal(button(f.panel(), '往年同日').attr['data-id'], item.id)
      const occurrence = cardMenuAction(f.page, item.id, 'occurrence')
      assert.equal(text(occurrence), '看本次同日回忆')
      await tap(f.page, occurrence)
      assert.equal(f.requests.at(-1).historyMonthDay, '02-28')
      assert.equal(text(byClass(f.panel(), 'day-memories__date')), '本次同日 · 2 月 28 日')
    }, undefined, 'A', true],
    ['今天到期的年度卡从菜单打开往年照片', async f => {
      assert.equal(nodes(f.ui()).some(node => node.attr?.['data-action'] === 'history'), false)
      const history = cardMenuAction(f.page, yearly.id, 'history')
      assert.equal(text(history), '查看往年同日')
      await tap(f.page, history)
      assert.equal(button(f.panel(), '往年今天').attr['data-id'], yearly.id)
      assert.deepEqual(f.requests, [{ action: 'getOnThisDay', coupleId: 'space', historyPreview: true, date }])
      assert.deepEqual(f.ids(), ['old-photo'])
      assert.match(text(f.panel()), /往年今天.*2 月 28 日.*2025 年.*照片/)
      assert.equal(nodes(f.panel()).find(node => node.tag === 'wx-image')?.attr.src, oldPhoto.coverUrl)
      assert.equal(button(f.ui(), '重试查找'), undefined)
    }],
    ['旧照片分页与实际详情上下条，返回保留筛选与已加载深度', async f => {
      await f.open('往年今天')
      await f.open('加载更多同日回忆')
      assert.deepEqual(f.ids(), ['old-photo', 'older-photo'])
      assert.deepEqual(f.requests.at(-1), { action: 'getOnThisDay', coupleId: 'space', historyPreview: true,
        date, cursor, expectedTimelineVersion: 4 })
      tap(f.page, f.buttons()[0])
      assert.deepEqual(f.messages, [{ owner: '["account-a","A","space"]', date, ids: ['old-photo', 'older-photo'] }])
      assert.equal(f.routes[0], '/pages/moment-detail/moment-detail?id=old-photo&fromOnThisDay=1')
      f.page.onHide()
      const mounted = mountDetail({ moments, getAnniversaryScope: f.scope, eventChannel: f.channel,
        navigateBack: () => f.page.onShow() })
      await mounted.detail.onLoad(Object.fromEntries(new URL(f.routes[0], 'https://fixture.invalid').searchParams))
      f.channel.emit('onThisDayContext', f.messages[0])
      await tap(mounted.detail, mounted.control('onTapNext'))
      assert.deepEqual(mounted.detailReads, ['old-photo', 'older-photo'])
      assert.deepEqual(mounted.neighborReads, [])
      const held = f.hold()
      const returning = mounted.back()
      await tick()
      assert.deepEqual(f.ids(), ['old-photo', 'older-photo'])
      assert.ok(f.buttons().every(node => node.attr.disabled), '复查前不得重新打开旧照片')
      held.resolve(read([oldPhoto], cursor))
      await returning
      assert.deepEqual(f.ids(), ['old-photo', 'older-photo'])
      assert.ok(f.buttons().every(node => !node.attr.disabled))
    }],
    ...[false, true].map(failed => [`切回原始日期后，旧往年查找${failed ? '失败' : '成功'}不覆盖`, async f => {
      const held = f.hold()
      const pending = f.open('往年今天')
      await tick()
      await f.openOriginal()
      if (failed) held.reject()
      else held.resolve(read([oldPhoto]))
      await pending
      assert.deepEqual(f.ids(), ['original-photo'])
      assert.equal(text(byClass(f.panel(), 'day-memories__date')), `原始日期 ${original}`)
    }]),
    ['跨北京时间午夜换到次日卡时，旧照片回包不重开旧面板', async f => {
      const held = f.hold()
      const pending = f.open('往年今天')
      const oldHistory = button(f.ui(), '收起回忆')
      await tick()
      f.nextDay()
      assert.equal(f.panel(), undefined)
      assert.equal(memoryEntry(f.page, f.page.data.list.find(item => item.yearly && item.daysLeft === 0).id, true).attr['data-id'], 'later')
      f.replies.push(() => read([], null, '2026-03-01'))
      await f.open('往年今天')
      tap(f.page, oldHistory)
      held.resolve(read([oldPhoto]))
      await pending
      assert.match(text(f.panel()), /3 月 1 日.*往年今天还没有回忆/)
      assert.deepEqual(f.ids(), [])
    }],
    ['旧云数组过滤今年和邻日，本地翻页且返页保留查看深度', async f => {
      const extra = Array.from({ length: 8 }, (_, i) => post(`earlier-${i}`, 30, 121, {
        momentDate: `${2023 - i}-02-28`, images: ['fixture.jpg'],
      }))
      const legacy = () => [olderPhoto, ...extra, todayPhoto, leapPhoto, system, oldPhoto].map(preview)
      const ids = [oldPhoto, olderPhoto, ...extra].map(({ _id }) => _id)
      f.replies.push(legacy)
      await f.open('往年今天')
      assert.deepEqual(f.ids(), ids.slice(0, 8))
      assert.match(text(f.panel()), /2025 年.*2024 年/)
      await f.open('加载更多同日回忆')
      assert.deepEqual(f.ids(), ids)
      assert.equal(f.requests.length, 1, '旧云数组仅在本地续页')
      f.replies.push(legacy)
      f.page.onHide()
      await f.page.onShow()
      assert.deepEqual(f.ids(), ids)
      assert.equal(f.requests.length, 2)
    }],
  ]
  let failures = 0
  for (const [name, verifyCase, oldOriginalCloud, role, leap] of cases) {
    const f = await mount(oldOriginalCloud, role, leap)
    try {
      await verifyCase(f)
      console.log(`第${round}轮 PASS ${name}`)
    } catch (error) {
      failures++
      console.error(`第${round}轮 FAIL ${name}\n${error.stack}`)
    } finally { f.page.onUnload() }
  }
  console.log(`第${round}轮 ${cases.length - failures} 通过，${failures} 失败，0 跳过`)
  assert.equal(failures, 0)
}

async function verifyMemoryDetailReturn(round = 171, baseline = false) {
  const today = '2026-11-20'
  const original = '2024-11-20'
  const anniversary = { id: 'shared', date: original, title: '共同纪念日', yearly: true }
  const prefix = { id: 'before', date: original, title: '新排在前面的纪念日', yearly: true }
  const searchReturn = round === 344
  const other = searchReturn
    ? { ...anniversary, id: 'other', date: '2023-11-20' }
    : { id: 'other', date: '2024-11-21', title: '另一个纪念日', yearly: true }
  const third = { id: 'third', date: '2024-11-22', title: '第三个纪念日', yearly: true }
  const tests = []

  async function mount(history, empty = false, short = false) {
    const date = history ? today : original
    const opened = post('opened', 30, 121, { momentDate: original, content: '一起去海边' })
    const older = post('older', 30, 121, { momentDate: history ? '2023-11-20' : original, content: '一起看日落' })
    const inserted = post('inserted', 30, 121, { momentDate: history ? '2025-11-20' : original, content: '伴侣新补了一条' })
    const channel = new EventEmitter()
    const eventName = history ? 'onThisDayContext' : 'anniversaryMemoryContext'
    let context, route, page, scrollTop = 0, listError = false, memoryError = false, clipboardError = false, readGate, memoryGate
    let firstMemoryGate, modal, holdRenderCallbacks = false, timelineVersion = 3
    const renderCallbacks = []
    const scrolls = [], reads = [], listReads = [], clipboard = [], toasts = [], jumps = [], deletes = [], queries = [], routes = []
    const otherMemory = post('other-memory', 30, 121, { momentDate: other.date, content: '另一天的回忆' })
    const pageSize = round === 308 ? 8 : round === 199 ? (history ? 8 : 40) : 1
    const earlierInList = Array.from({ length: short ? 1 : pageSize - 1 }, (_, index) =>
      post(`same-day-${index}`, 30, 121, { momentDate: original, content: `共同回忆 ${index + 1}` }))
    let rows = round === 194 ? [third, anniversary, other] : [184, 308, 344].includes(round) ? [anniversary, other] : [anniversary]
    const initialPage = [...earlierInList, opened]
    let moments = empty ? [] : round === 176 || round === 184 || round === 199 ? [...initialPage, older] : initialPage
    const scope = () => '["account-a","space"]'
    const session = { openid: 'account-a', role: 'A', coupleId: 'space' }
    const ui = () => render(page.data)
    const panel = () => byClass(ui(), 'day-memories')
    const entries = () => nodes(panel()).filter(node => node.attr?.bindtap === 'onOpenDayMemory')
    // Deterministic layout of compiled WXML flow: a banner or sibling card above the anchor moves its top.
    // The fake native scroll offset is retained across navigateBack, independently of rendered row geometry.
    function layout() {
      let top = 180
      const result = []
      for (const node of nodes(ui())) {
        const classes = (node.attr?.class ?? '').split(/\s+/)
        if (classes.includes('refresh-status')) top += 120
        if (classes.includes('item')) top += 190
        if (classes.includes('day-memories__status') && text(node)) top += 72
        if (!classes.includes('day-memories__entry')) continue
        result.push({ dataset: { id: node.attr['data-id'] }, top: top - scrollTop, bottom: top + 64 - scrollTop })
        top += 64
      }
      return result
    }
    const rowTop = () => layout().find(row => row.dataset.id === opened._id)?.top
    const onScroll = value => {
      scrollTop = value
      page.onPageScroll?.({ scrollTop })
    }
    const payload = (cursor, historyRoute, expectedVersion) => {
      if (round !== 308) assert.equal(historyRoute, history, '入口应使用相应的查询')
      const date = historyRoute ? today : original
      reads.push({ date, cursor: cursor?.id })
      if (memoryError) throw new Error('合成回忆读失败')
      if (cursor && expectedVersion !== timelineVersion) return history ? { date, changed: true } : { matchedDate: date, timelineChanged: true }
      const offset = cursor ? moments.findIndex(item => item._id === cursor.id) + 1 : 0
      const slice = moments.slice(offset, offset + pageSize)
      const items = slice.map(item => ({ id: item._id, momentDate: item.momentDate, content: item.content,
        ...(history ? { coverUrl: `https://fixture.invalid/${item._id}.jpg` } : {}) }))
      const last = slice.at(-1)
      const nextCursor = last && offset + slice.length < moments.length ? { id: last._id, momentDate: last.momentDate, createdAt: last.createdAt } : null
      return historyRoute ? { date, items, nextCursor, timelineVersion } :
        { matchedDate: date, items, nextCursor, timelineVersion, hasMore: !!nextCursor }
    }
    const modules = {
      '../../services/store': {
        getAnniversaryScope: scope, isAnniversaryDate: value => /^\d{4}-\d{2}-\d{2}$/.test(value),
        async listMomentsPage(query) {
          queries.push(query)
          if (query.dayMemoryCursor) await memoryGate?.()
          const wait = firstMemoryGate
          firstMemoryGate = undefined
          await wait
          if ([184, 194, 308, 344].includes(round) && (query.dayMemoryDate === other.date || query.dayMemoryDate === third.date)) {
            const { dayMemoryDate: date, dayMemoryCursor: cursor } = query
            reads.push({ date, cursor: cursor?.id })
            const items = date === other.date ? [{ ...otherMemory, id: otherMemory._id }] : []
            return { matchedDate: date, items, timelineVersion: 3, hasMore: false }
          }
          if (round === 194 || round === 308) assert.equal(query.dayMemoryDate, original)
          else assert.equal(query.dayMemoryDate, date)
          return payload(query.dayMemoryCursor, false, query.expectedTimelineVersion)
        },
      },
      './anniversary-store': {
        async listAnniversaries() {
          listReads.push(rows.map(({ id }) => id))
          await readGate
          if (listError) throw new Error('合成列表读失败')
          return rows
        },
        cacheAnniversaryList: () => 1, readAnniversaryListCache: () => null,
        readPendingAnniversaryAdd: () => null, readPendingAnniversaryEdit: () => null,
        async deleteAnniversary(id) {
          deletes.push(id)
          rows = rows.filter(row => row.id !== id)
        },
      },
      '../../services/cloud-api': { async callOurs(action, query) {
        assert.equal(action, 'getOnThisDay')
        assert.equal(query.date, round === 308 ? today : date)
        if (query.cursor) await memoryGate?.()
        const wait = firstMemoryGate
        firstMemoryGate = undefined
        await wait
        return payload(query.cursor, true, query.expectedTimelineVersion)
      } },
      '../../services/session': { captureCoupleWriteSession: () => ({ coupleId: session.coupleId, getCurrent: () => session }) },
      '../../services/page-boot': { ensureCloudReady: async () => true },
      '../../app': { getAppInstance: () => ({ waitBoot: async () => {} }) },
      '../../services/date': { todayKey: () => today },
      '../../utils/haptics': { lightHaptic() {} }, '../../utils/curated-sheet': loadCuratedSheet({}),
    '../../utils/partner-note-hints': { readPartnerNoteHints: async () => [] },
      '../../services/theme': { getThemeStyle: () => '', syncTheme() {} },
    }
    for (const name of new Set([eventName, 'anniversaryMemoryContext'])) {
      channel.on(name, value => { context = value })
    }
    vm.runInNewContext(source, { Error, exports: {}, Page: value => { page = value }, require: id => modules[id],
      setTimeout: () => 1, clearTimeout() {}, wx: {
        navigateTo(options) {
          route = options.url
          routes.push(route)
          page.onHide()
          options.success?.({ eventChannel: channel })
        },
        stopPullDownRefresh() {},
        showModal(options) { modal = options },
        setClipboardData({ data, fail }) {
          clipboard.push(data)
          if (clipboardError) fail?.({ errMsg: 'setClipboardData:fail synthetic' })
        },
        showToast({ title }) { toasts.push(title) },
        pageScrollTo({ scrollTop: value, duration, selector }) {
          assert.equal(duration, 0, '返页对齐不应播放滚动动画')
          if (selector) {
            jumps.push({ selector, exists: nodes(ui()).some(node => `#${node.attr?.id}` === selector) })
            return
          }
          scrolls.push(value)
          onScroll(value)
        },
        createSelectorQuery() {
          const selections = []
          const query = {
            selectAll(selector) { assert.equal(selector, '.day-memories__entry'); return query },
            fields() { selections.push(layout); return query },
            selectViewport() { return query },
            scrollOffset() { selections.push(() => ({ scrollTop })); return query },
            exec(callback) {
              const values = selections.map(read => read())
              queueMicrotask(() => callback(values))
            },
          }
          return query
        },
      } })
    page.setData = (patch, done) => {
      Object.assign(page.data, patch)
      if (done && holdRenderCallbacks) renderCallbacks.push(done)
      else done?.()
    }
    await page.onShow()
    const press = (label, tree = ui()) => tap(page, label === '往年今天' || label === '这一天的回忆'
      ? memoryEntry(page, anniversary.id, label === '往年今天') : button(tree, label))
    const lookup = value => {
      if (!byClass(ui(), 'name-lookup__input')) tap(page, byClass(ui(), 'head__icon'))
      const input = byClass(ui(), 'name-lookup__input')
      page[input.attr.bindinput]({ detail: { value } })
    }
    const openSearchMatch = id => tap(page, nodes(ui()).find(node =>
      node.attr?.bindtap === 'onOpenNameMatchMemories' && node.attr['data-id'] === id && text(node) === '看当天回忆'))
    if (!searchReturn) {
      await press(history ? '往年今天' : '这一天的回忆')
      assert.deepEqual(entries().map(node => node.attr['data-id']), empty ? [] : initialPage.map(row => row._id))
    }
    const marks = () => entries().filter(node => text(byClass(node, 'day-memories__last-opened')) === '上次打开')
    assert.equal(marks().length, 0, '第一次查看列表时没有上次打开标记')
    const openDetail = async (id, control = entries().find(node => node.attr['data-id'] === id)) => {
      tap(page, control)
      const fromHistory = id !== otherMemory._id && history
      assert.equal(route, `/pages/moment-detail/moment-detail?id=${id}&${fromHistory ? 'fromOnThisDay' : 'fromAnniversary'}=1`)
      const detail = mountDetail({ moments: [...earlierInList, opened, older, inserted, otherMemory], eventChannel: channel,
        getAnniversaryScope: scope, navigateBack: page.onShow.bind(page) })
      await detail.detail.onLoad(Object.fromEntries(new URL(route, 'https://fixture.invalid').searchParams))
      channel.emit(fromHistory ? 'onThisDayContext' : 'anniversaryMemoryContext', context)
      assert.deepEqual(detail.detailReads, [id])
      assert.equal(detail.detail.data.item?.id, id)
      return detail
    }
    let detail
    if (![184, 189, 194, 199, 308, 344].includes(round)) {
      onScroll(rowTop() - 42)
      detail = await openDetail(opened._id)
    }
    const tick = () => new Promise(resolve => setImmediate(resolve))
    const returnFromDetail = async (current = detail) => { await current.back(); await tick() }
    const checkSelected = () => {
      assert.equal(rowTop(), 42, '保留当前条目相对视口的偏移')
      assert.deepEqual(marks().map(node => node.attr['data-id']), ['opened'], '返回后只标记打开的那条回忆')
      if (history) assert.match(text(marks()[0]), /2024 年.*上次打开/)
    }
    return { page, tick, ui, panel, entries, press, openDetail, returnFromDetail, reads, listReads, clipboard, toasts,
      deletes, jumps, queries, routes, lookup, openSearchMatch,
      partnerChangeDate() { rows = [{ ...anniversary, date: '2024-11-23' }, other] },
      removeOpened() { moments = moments.filter(item => item._id !== opened._id) },
      holdRenders() {
        holdRenderCallbacks = true
        return () => { holdRenderCallbacks = false; renderCallbacks.splice(0).forEach(done => done()) }
      },
      holdFirstMemory() {
        let release
        firstMemoryGate = new Promise(resolve => { release = resolve })
        return release
      },
      async removeAnniversary(id) {
        const pending = tap(page, cardMenuAction(page, id, 'delete'))
        modal.success({ confirm: true })
        await pending
      },
      insertMemory() { moments = [inserted, ...moments] },
      insertTwoMemories() { moments = [inserted, older] },
      get route() { return route },
      scrolls, rowTop, marks, checkSelected, failClipboard() { clipboardError = true },
      openOther: () => tap(page, nodes(ui()).find(node => node.attr?.bindtap === 'onShowDayMemories' && node.attr['data-id'] === other.id)),
      prepend() { rows = [prefix, anniversary]; moments = [inserted, opened] },
      partnerInsert() { moments = [inserted, ...moments]; timelineVersion++ },
      remove() { moments = [] },
      failList(value) { listError = value }, failMemory(value) { memoryError = value },
      scrollBy(value) { onScroll(scrollTop + value) },
      holdList() { let release; readGate = new Promise(resolve => { release = resolve }); return release },
      holdMemoryPage() {
        let release
        const pending = new Promise(resolve => { release = resolve })
        memoryGate = () => { memoryGate = undefined; return pending }
        return release
      },
    }
  }

  if (searchReturn) {
    const cases = [
      { label: '伴侣补记，失败重试后继续同一条再换另一条', query: anniversary.title, retry: true },
      { label: '名称查找，伴侣改期后返回结果', query: anniversary.title, changeDate: true },
      { label: '月日查找，伴侣改期且返页失败，重试后返回剩余结果', query: '11月20日', changeDate: true, retry: true },
      { label: '等待返页期间主动滚动，改期后不抢位置', query: '11月20日', changeDate: true, act: f => f.scrollBy(85) },
      { label: '等待返页期间更换查询，改期后不跳回旧查询', query: '11月20日', changeDate: true, act: f => f.lookup('11月23日') },
    ]
    const resultRows = f => nodes(f.ui()).filter(node => node.attr?.bindtap === 'onJumpToNameMatch')
    const resultIds = f => resultRows(f).map(node => node.attr['data-id']).sort()
    const lookupJumps = f => f.jumps.filter(jump => jump.selector === '#anniversary-name-lookup')
    let passed = 0
    for (const { label, query, changeDate, retry, act } of cases) {
      const f = await mount(false)
      try {
        f.lookup(query)
        assert.deepEqual(resultIds(f), ['other', 'shared'])
        assert.match(text(resultRows(f)[0]), /原始日期 202[34]-11-20/)
        assert.notEqual(text(resultRows(f)[0]), text(resultRows(f)[1]))
        assert.equal(f.reads.length, 0)
        await f.openSearchMatch(anniversary.id)
        assert.match(text(f.panel()), /原始日期 2024-11-20/)
        const detail = await f.openDetail('opened')
        assert.match(text(detail.tree()), /一起去海边/)
        if (changeDate) f.partnerChangeDate()
        else f.partnerInsert()
        f.failList(retry === true)
        const release = act && f.holdList()
        const returning = tap(detail.detail, detail.control('onReturnToDayMemoryList'))
        if (act) {
          await f.tick()
          act(f)
          release()
        }
        await returning
        if (retry) {
          assert.equal(f.reads.length, 1, '列表刷新失败时不重读旧日期')
          assert.equal(lookupJumps(f).length, 0, '失败时保留原面板供重试')
          f.failList(false)
          await f.press('重试刷新纪念日', f.panel())
        }
        assert.equal(f.listReads.length, retry ? 3 : 2)
        if (changeDate) {
          assert.equal(f.panel(), undefined)
          assert.deepEqual(f.reads.map(read => read.date), [original], '改期后不重读旧日期')
          const currentQuery = byClass(f.ui(), 'name-lookup__input').attr.value
          assert.equal(currentQuery, label.includes('更换查询') ? '11月23日' : query)
          assert.deepEqual(resultIds(f), currentQuery === '11月23日' ? ['shared'] : query === '11月20日' ? ['other'] : ['other', 'shared'])
          const jumps = lookupJumps(f)
          console.log(`第344轮 ${label}：返回查找定位 ${jumps.length} 次，纪念日读取 ${f.listReads.length} 次，回忆读取 ${f.reads.length} 次`)
          assert.deepEqual(jumps, act ? [] : [{ selector: '#anniversary-name-lookup', exists: true }])
        } else {
          assert.deepEqual(f.marks().map(node => node.attr['data-id']), ['opened'])
          assert.match(text(f.panel()), /伴侣新补了一条/)
          await f.press('返回查找结果（2 条）')
          const reads = f.reads.length
          await f.openSearchMatch(anniversary.id)
          assert.equal(f.reads.length, reads, '继续同一结果只定位现有面板')
          assert.deepEqual(f.reads.map(read => read.date), [original, original, original])
          await f.press('返回查找结果（2 条）')
        }
        if (!act) {
          const reads = f.reads.length
          await f.openSearchMatch(other.id)
          assert.match(text(f.panel()), /原始日期 2023-11-20/)
          const next = await f.openDetail('other-memory')
          assert.match(text(next.tree()), /另一天的回忆/)
          assert.deepEqual(f.reads.slice(reads).map(read => read.date), [other.date])
          assert.equal(f.routes.length, 2)
        }
        passed++
        console.log(`第344轮 PASS ${label}`)
      } catch (error) {
        console.error(`第344轮 FAIL ${label}\n${error.stack}`)
      } finally { f.page.onUnload() }
    }
    console.log(`第344轮 ${passed} 通过，${cases.length - passed} 失败，0 跳过，0 取消`)
    assert.equal(passed, cases.length)
    return
  }

  if (round === 308) {
    const shortcut = f => button(f.panel(), '再次打开上次查看的回忆')
    const readCounts = f => [f.listReads.length, f.reads.length]
    let passed = 0
    for (const history of [false, true]) {
      const label = history ? '往年今天' : '纪念日原日'
      const f = await mount(history)
      try {
        assert.equal(f.entries().length, 8)
        assert.equal(shortcut(f), undefined, '首次浏览没有入口')
        const oldDetail = await f.openDetail('opened')
        await f.returnFromDetail(oldDetail)
        assert.equal(f.marks()[0]?.attr['data-id'], 'opened')
        const top = shortcut(f)
        if (baseline) {
          assert.equal(top, undefined)
          console.log(`第308轮基线 ${label}｜8 条，末条标记上次打开，页头入口 0`)
          passed++
          continue
        }
        assert.ok(top)
        assert.equal(top.attr['data-panel-id'], 'shared')
        const panelNodes = nodes(f.panel())
        assert.ok(panelNodes.findIndex(node => node.attr?.bindtap === top.attr.bindtap) <
          panelNodes.findIndex(node => node.attr?.bindtap === 'onOpenDayMemory'), '入口在回忆列表之前')
        const before = readCounts(f)
        const reopened = await f.openDetail('opened', top)
        tap(f.page, top)
        assert.deepEqual(readCounts(f).map((count, index) => count - before[index]), [0, 0])
        assert.deepEqual(f.routes, Array(2).fill(`/pages/moment-detail/moment-detail?id=opened&${history ? 'fromOnThisDay' : 'fromAnniversary'}=1`))
        await f.returnFromDetail(reopened)
        tap(f.page, top)
        assert.equal(f.routes.length, 2, '返页后重放旧按钮事件不导航')
        const current = shortcut(f)
        assert.ok(current)
        f.page.onOpenLastDayMemory({ currentTarget: { dataset: {
          id: 'opened', revision: current.attr['data-revision'], panelId: 'other',
        } } })
        assert.equal(f.routes.length, 2, '代次相同但面板 ID 不符时不导航')

        const releaseList = f.holdList()
        const releaseMemory = f.holdFirstMemory()
        const refreshing = f.page.onPullDownRefresh()
        await f.tick()
        assert.equal(shortcut(f), undefined, '纪念日待刷新时隐藏入口')
        tap(f.page, current)
        releaseList()
        await f.tick()
        assert.equal(shortcut(f), undefined, '回忆待刷新时隐藏入口')
        tap(f.page, current)
        releaseMemory()
        await refreshing
        assert.equal(f.routes.length, 2)
        assert.ok(shortcut(f), '核对仍存在后恢复入口')

        const beforeSwitch = shortcut(f)
        await f.press(history ? '切换到这一天的回忆' : '切换到往年今天', f.panel())
        assert.ok(f.entries().some(node => node.attr['data-id'] === 'opened'), '两个模式可以含同一条回忆')
        assert.equal(shortcut(f), undefined, '切换到同一纪念日的另一面板不继承入口')
        tap(f.page, beforeSwitch)
        await f.press(history ? '切换到往年今天' : '切换到这一天的回忆', f.panel())
        tap(f.page, beforeSwitch)
        assert.equal(f.routes.length, 2, '切出再切回后旧事件不导航')

        const first = await f.openDetail('same-day-0')
        await f.returnFromDetail(first)
        assert.equal(shortcut(f), undefined, '长列表首条保持原样')
        const toRemove = await f.openDetail('opened')
        await f.returnFromDetail(toRemove)
        const beforeDelete = shortcut(f)
        assert.ok(beforeDelete)
        f.removeOpened()
        await f.page.onPullDownRefresh()
        assert.equal(f.entries().length, 7)
        assert.equal(shortcut(f), undefined, '已删条目不保留页头入口')
        tap(f.page, beforeDelete)
        assert.equal(f.routes.length, 4)
        console.log(`第308轮 PASS ${label}｜8 条，页头一键打开末条，新增纪念日/回忆读取 0/0，刷新、切换和删除后的旧事件拦截`)
        passed++
      } finally { f.page.onUnload() }

      if (!baseline) {
        const short = await mount(history, false, true)
        try {
          assert.equal(short.entries().length, 2)
          const detail = await short.openDetail('opened')
          await short.returnFromDetail(detail)
          assert.equal(short.marks()[0]?.attr['data-id'], 'opened')
          assert.equal(shortcut(short), undefined, '两个条目的短列表保留原动线')
          console.log(`第308轮 PASS ${label}｜短列表末条保留标记`)
          passed++
        } finally { short.page.onUnload() }
      }
    }
    console.log(`第308轮${baseline ? '基线' : ''} ${passed} 通过，0 失败，0 跳过`)
    return
  }

  for (const history of [false, true]) {
    const entry = history ? '往年今天' : '共同纪念日原日'
    tests.push([history, `${entry}：对方新增和卡片重排后，回到原条目和原位置`, async f => {
      f.prepend()
      await f.returnFromDetail()
      assert.deepEqual(Array.from(f.page.data.list, item => item.id), ['before', 'shared'])
      assert.deepEqual(f.entries().map(node => node.attr['data-id']), ['inserted', 'opened'], '旧条数已满也要补读刚打开的条目')
      f.checkSelected()
      assert.equal(f.reads.length, 3, '初读一页，返页补读两页')
    }])
    tests.push([history, `${entry}：列表和回忆连续失败，原处重试且不打开未核对的缓存`, async f => {
      f.failList(true)
      await f.returnFromDetail()
      verifyListError(f.page, true)
      assert.equal(f.reads.length, 1, '列表失败时不查回忆')
      assert.ok(f.entries().every(node => node.attr.disabled))
      assert.ok(button(f.panel(), '重试刷新纪念日'), `应在当前回忆旁重试列表；当时条目视口偏移 ${f.rowTop()}px`)
      f.checkSelected()
      f.failList(false)
      f.failMemory(true)
      await f.press('重试刷新纪念日', f.panel())
      await f.tick()
      assert.ok(f.entries().every(node => node.attr.disabled))
      assert.ok(button(f.panel(), '重试查找'))
      f.checkSelected()
      f.failMemory(false)
      await f.press('重试查找', f.panel())
      await f.tick()
      assert.equal(f.reads.length, 3)
      assert.ok(f.entries().every(node => !node.attr.disabled))
      f.checkSelected()
    }])
  }
  tests.push([true, '所选往年条目已删除，不展示旧年份标记或回跳', async f => {
    f.remove()
    await f.returnFromDetail()
    assert.deepEqual(f.entries(), [])
    assert.equal(f.marks().length, 0)
    assert.deepEqual(f.scrolls, [])
    assert.match(text(f.panel()), /往年今天还没有回忆/)
  }], [true, '返页等列表时用户已滚动，回包不得拉回打开的那一年', async f => {
    f.prepend()
    const release = f.holdList()
    const pending = f.returnFromDetail()
    await f.tick()
    f.scrollBy(85)
    release()
    await pending
    assert.deepEqual(f.scrolls, [])
    assert.deepEqual(f.marks().map(node => node.attr['data-id']), ['opened'])
  }])

  const paginationCases = [false, true].map(history => [history,
    `${history ? '往年照片' : '共同纪念日原日'}：详情返回显示已载条数，一次点击读完下一页`, async f => {
      await f.returnFromDetail()
      assert.equal(f.reads.length, 2, '首开和返页各一页')
      assert.equal(f.entries().length, 1)
      if (history) assert.equal(nodes(f.panel()).find(node => node.tag === 'wx-image')?.attr.src,
        'https://fixture.invalid/opened.jpg')
      const before = text(f.panel())
      await f.press('加载更多同日回忆', f.panel())
      assert.deepEqual(f.entries().map(node => node.attr['data-id']), ['opened', 'older'])
      assert.equal(f.reads.length, 3, '继续回看只多读一页')
      assert.equal(button(f.panel(), '加载更多同日回忆'), undefined)
      assert.match(before, /已显示 1 条回忆/)
      assert.doesNotMatch(before, /还有记录未查完/)
      assert.match(text(f.panel()), /已显示 2 条回忆/)
    }])
  const switchingCases = [false, true].flatMap(history => {
    const name = history ? '往年今天' : '共同纪念日原日'
    const openLabel = history ? '往年今天' : '这一天的回忆'
    return [
      [history, `${name}：切换后分页连续失败，只有当前的重试可续页`, async f => {
        const discardedEntry = f.entries()[0]
        await f.openOther()
        assert.deepEqual(f.entries().map(node => node.attr['data-id']), ['other-memory'])
        await f.press(openLabel)
        assert.deepEqual(f.entries().map(node => node.attr['data-id']), ['opened'])
        f.failMemory(true)
        await f.press('加载更多同日回忆', f.panel())
        const oldRetry = button(f.panel(), '重试加载更多回忆')
        await tap(f.page, oldRetry)
        const currentRetry = button(f.panel(), '重试加载更多回忆')
        const before = f.reads.length
        f.failMemory(false)
        await tap(f.page, oldRetry)
        assert.equal(f.reads.length - before, 0, '上次分页失败的按钮不可发起查询')
        assert.deepEqual(f.entries().map(node => node.attr['data-id']), ['opened'])
        await tap(f.page, currentRetry)
        assert.equal(f.reads.length - before, 1, '当前重试只续读一页')
        assert.deepEqual(f.entries().map(node => node.attr['data-id']), ['opened', 'older'])
        tap(f.page, discardedEntry)
        const detail = await f.openDetail('older')
        await f.returnFromDetail(detail)
        assert.deepEqual(f.entries().map(node => node.attr['data-id']), ['opened', 'older'])
        assert.deepEqual(f.marks().map(node => node.attr['data-id']), ['older'])
      }],
      [history, `${name}：返页列表刷新失败后切换，旧按钮不能刷新新面板`, async f => {
        const detail = await f.openDetail('opened')
        f.failList(true)
        await f.returnFromDetail(detail)
        const oldRetry = button(f.panel(), '重试刷新纪念日')
        assert.ok(oldRetry)
        assert.ok(f.entries().every(node => node.attr.disabled))
        await f.openOther()
        const otherDetail = await f.openDetail('other-memory')
        await f.returnFromDetail(otherDetail)
        const firstOtherRetry = button(f.panel(), '重试刷新纪念日')
        assert.ok(firstOtherRetry)
        const before = { lists: f.listReads.length, memories: f.reads.length }
        f.failList(false)
        await tap(f.page, oldRetry)
        assert.deepEqual({ lists: f.listReads.length - before.lists, memories: f.reads.length - before.memories },
          { lists: 0, memories: 0 }, '旧面板的按钮不可重查纪念日或回忆')
        f.failList(true)
        await tap(f.page, firstOtherRetry)
        assert.equal(f.listReads.length - before.lists, 1)
        const currentRetry = button(f.panel(), '重试刷新纪念日')
        f.failList(false)
        await tap(f.page, firstOtherRetry)
        assert.equal(f.listReads.length - before.lists, 1, '同一面板再次失败后也须点当前按钮')
        await tap(f.page, currentRetry)
        assert.equal(f.listReads.length - before.lists, 2)
        assert.deepEqual(f.reads.slice(before.memories), [{ date: other.date, cursor: undefined }])
        assert.deepEqual(f.marks().map(node => node.attr['data-id']), ['other-memory'])
        assert.ok(f.entries().every(node => !node.attr.disabled))
      }],
      [history, `${name}：等待续页时仍可打开已有回忆，返页不接收旧分页回包`, async f => {
        await f.openOther()
        await f.press(openLabel)
        const visibleEntry = f.entries()[0]
        const release = f.holdMemoryPage()
        const pending = f.press('加载更多同日回忆', f.panel())
        try {
          assert.ok(button(f.panel(), '正在加载更多回忆…').attr.disabled)
          assert.ok(f.entries().every(node => !node.attr.disabled))
          const detail = await f.openDetail('opened', visibleEntry)
          await f.returnFromDetail(detail)
          assert.deepEqual(f.entries().map(node => node.attr['data-id']), ['opened'])
          assert.deepEqual(f.marks().map(node => node.attr['data-id']), ['opened'])
        } finally {
          release()
          await pending
        }
        assert.deepEqual(f.entries().map(node => node.attr['data-id']), ['opened'])
        assert.ok(button(f.panel(), '加载更多同日回忆'))
        await f.press('加载更多同日回忆', f.panel())
        assert.deepEqual(f.entries().map(node => node.attr['data-id']), ['opened', 'older'])
      }],
      [history, `${name}：一键复制可发给伴侣的日期，切换后旧按钮不写剪贴板`, async f => {
        const initial = nodes(f.panel()).filter(node => node.attr?.bindtap === 'onCopyMemoryDate')
        assert.equal(initial.length, 1, '当前回看面板内应有一个复制日期按钮')
        const before = { lists: f.listReads.length, memories: f.reads.length }
        await tap(f.page, initial[0])
        const copy = history ? '往年今天 · 11 月 20 日' : `原始日期 ${original}`
        assert.deepEqual(f.clipboard, [copy])
        assert.equal(f.listReads.length, before.lists)
        assert.equal(f.reads.length, before.memories)
        await f.openOther()
        await tap(f.page, initial[0])
        assert.deepEqual(f.clipboard, [copy])
        f.failClipboard()
        await f.press('复制回看日期', f.panel())
        assert.deepEqual(f.clipboard, [copy, `原始日期 ${other.date}`])
        assert.deepEqual(f.toasts, ['未能复制日期，请重试'])
        assert.equal(f.listReads.length, before.lists)
        assert.equal(f.reads.length, before.memories + 1, '只有切换纪念日发起一次读取')
      }],
    ]
  })
  const resumeCases = [false, true].map(history => [history,
    `${history ? '往年今天' : '共同纪念日原日'}：重新进入小程序后，可在未打开过详情的回忆旁恢复`, async f => {
      const visibleEntry = f.entries()[0]
      const before = { list: f.listReads.length, memories: f.reads.length }
      f.page.onHide()
      f.failList(true)
      await f.page.onShow()
      assert.equal(f.listReads.length - before.list, 1)
      assert.equal(f.reads.length - before.memories, 0)
      assert.equal(f.marks().length, 0)
      assert.equal(f.entries()[0].attr.disabled, true)
      tap(f.page, visibleEntry)
      assert.equal(f.route, undefined)
      assert.ok(button(f.ui(), '重试刷新'), '顶部仍提供列表重试')
      const retry = nodes(f.panel()).filter(node => node.attr?.bindtap === 'onRetryMemoryAnniversaryList')
      assert.equal(retry.length, 1, '回忆面板内应有一个重试入口，无需回到页面顶部')
      const release = f.holdList()
      f.failList(false)
      const pending = tap(f.page, retry[0])
      let duplicate
      try {
        assert.equal(button(f.panel(), '重试刷新纪念日'), undefined)
        assert.equal(f.reads.length - before.memories, 0, '列表确认前无需查询回忆')
        duplicate = tap(f.page, retry[0])
      } finally {
        release()
        await Promise.all([pending, duplicate])
      }
      assert.equal(f.listReads.length - before.list, 2, '点击一次只重查一次列表')
      assert.equal(f.reads.length - before.memories, 1, '列表核对后只重查一次回忆')
      assert.equal(f.entries()[0].attr.disabled, false)
      assert.equal(f.marks().length, 0)
      const detail = await f.openDetail('opened')
      await f.returnFromDetail(detail)
      assert.deepEqual(f.marks().map(node => node.attr['data-id']), ['opened'])
    }])
  const neighborButton = (f, step) => nodes(f.panel()).find(node =>
    node.attr?.bindtap === 'onShowNeighborDayMemories' && node.attr['data-step'] === step)
  const round194Cases = [false, true].flatMap(history => {
    const name = history ? '往年今天' : '共同纪念日原日'
    return [
      [history, `${name}：确认空回顾后原地找回刚补记的原文`, async f => {
        const date = history ? today : original
        assert.equal(f.page.data.dayMemories.status, 'ready')
        assert.match(text(f.panel()), history ? /往年今天还没有回忆/ : /这一天还没有回忆/)
        f.insertMemory()
        const refresh = button(f.panel(), '重新查找这一天')
        const before = { lists: f.listReads.length, memories: f.reads.length }
        const release = f.holdFirstMemory()
        const actions = []
        const press = label => { actions.push(label); return f.press(label) }
        let pending
        try {
          if (refresh) {
            pending = press('重新查找这一天')
            assert.match(text(f.panel()), /正在查找/)
            assert.equal(button(f.panel(), '重新查找这一天'), undefined)
            await tap(f.page, refresh) // Already queued before the empty state was replaced.
          } else {
            await press('收起回忆')
            pending = press(history ? '往年今天' : '这一天的回忆')
          }
        } finally {
          release()
          await pending
        }
        assert.deepEqual(f.reads.slice(before.memories), [{ date, cursor: undefined }])
        assert.equal(f.listReads.length - before.lists, 0)
        assert.equal(f.page.data.dayMemories.id, anniversary.id)
        assert.equal(f.page.data.dayMemories.history, history)
        assert.deepEqual(f.entries().map(node => node.attr['data-id']), ['inserted'])
        const detail = await f.openDetail('inserted')
        await f.returnFromDetail(detail)
        assert.deepEqual(f.marks().map(node => node.attr['data-id']), ['inserted'])
        await f.openOther()
        const afterSwitch = f.reads.length
        if (refresh) await tap(f.page, refresh)
        assert.equal(f.reads.length - afterSwitch, 0)
        assert.equal(f.page.data.dayMemories.id, other.id)
        console.log(`${name}空态｜${actions.length} 步（${actions.join(' → ')}），列表/回忆读数 0/1，${date} 显示 1 条、原文及返页标记均为 inserted`)
        assert.equal(actions.length, 1, '确认空态后应在面板内原地重查')
        if (!history) assert.equal(f.queries[before.memories].fresh, true)
      }, true],
      [history, `${name}：本机删除最后一条原文并确认空态后，不再追读已删除条目`, async f => {
        const date = history ? today : original
        const detail = await f.openDetail('opened')
        tap(detail.detail, detail.control('onToggleMore'))
        tap(detail.detail, detail.control('onTapDelete'))
        f.remove() // The synthetic list now sees the local delete before detail returns.
        await detail.confirm()
        await f.tick()
        assert.equal(f.page.data.dayMemories.status, 'ready')
        assert.deepEqual(f.entries(), [])
        assert.equal(f.marks().length, 0)
        f.insertTwoMemories()
        const before = f.reads.length
        await f.press('重新查找这一天', f.panel())
        console.log(`${name}删除返页后重查｜读 ${f.reads.length - before} 页，首屏 ${f.entries().length} 条，旧原文标记 ${f.marks().length}`)
        assert.deepEqual(f.reads.slice(before), [{ date, cursor: undefined }], '已确认删除的原文不应触发额外续读')
        assert.deepEqual(f.entries().map(node => node.attr['data-id']), ['inserted'])
        assert.ok(button(f.panel(), '加载更多同日回忆'))
        const reopened = await f.openDetail('inserted')
        await f.returnFromDetail(reopened)
        assert.deepEqual(f.marks().map(node => node.attr['data-id']), ['inserted'])
      }],
      [history, `${name}：就地切到相邻纪念日，打开原文后仍返回该纪念日`, async f => {
        const next = neighborButton(f, 1)
        const before = { lists: f.listReads.length, memories: f.reads.length }
        assert.deepEqual(Array.from(f.page.data.list, row => row.id), ['shared', 'other', 'third'])
        assert.equal(neighborButton(f, -1), undefined, '第一个有日期的卡片不向前环绕')
        if (next) await tap(f.page, next)
        else await f.openOther() // Original flow: find the neighboring card, then tap its original-day action.
        assert.deepEqual(f.reads.slice(before.memories), [{ date: other.date, cursor: undefined }])
        assert.equal(f.listReads.length - before.lists, 0)
        assert.equal(f.page.data.dayMemories.id, other.id)
        assert.match(text(f.panel()), /原始日期 2024-11-21/)
        const detail = await f.openDetail('other-memory')
        await f.returnFromDetail(detail)
        assert.deepEqual(f.marks().map(node => node.attr['data-id']), ['other-memory'])
        console.log(`${name}切邻项｜1 次点击（${next ? '当前面板内' : '先找邻卡'}）、${f.jumps.length} 次面板定位、列表/回忆读数 0/1；原文和返页标记均为 other-memory`)
        assert.ok(next, '应在当前面板内提供切换，无需滚动寻找邻卡')
        assert.equal(text(next), '下一个纪念日：另一个纪念日')
        assert.equal(next.attr.ariaLabel, '下一个纪念日：另一个纪念日，查看 2024-11-21 的回忆')
        assert.equal(f.jumps.length, 1)
        assert.equal(f.jumps[0].exists, true, '应定位已渲染的新面板')
        await tap(f.page, neighborButton(f, -1))
        assert.equal(f.page.data.dayMemories.id, anniversary.id)
        assert.equal(f.page.data.dayMemories.history, false, '邻项入口的目标始终是卡片原日')
      }],
    ]
  })
  for (const history of [false, true]) {
    const copy = history ? '往年今天 · 11 月 20 日' : `原始日期 ${original}`
    round194Cases.push([history, `第209轮 ${history ? '往年今天' : '纪念日原日'}空态可复制日期`, async f => {
      assert.equal(f.page.data.dayMemories.status, 'ready')
      assert.equal(f.entries().length, 0)
      const actions = nodes(f.panel()).filter(node => node.attr?.bindtap === 'onCopyMemoryDate')
      assert.equal(actions.length, 1, '已确认日期时应可直接复制，即使没有回忆')
      assert.equal(actions[0].tag, 'wx-button')
      const before = { lists: f.listReads.length, memories: f.reads.length }
      await tap(f.page, actions[0])
      assert.deepEqual(f.clipboard, [copy])
      assert.equal(f.listReads.length, before.lists)
      assert.equal(f.reads.length, before.memories)
      await f.openOther()
      await tap(f.page, actions[0])
      assert.deepEqual(f.clipboard, [copy], '切换纪念日后不能复制旧日期')
    }, true])
  }
  round194Cases.push([false, '本机删除邻项后，旧按钮不查询，也不代选新的邻项', async f => {
    const old = neighborButton(f, 1)
    await f.removeAnniversary(other.id)
    assert.deepEqual(f.deletes, [other.id])
    assert.deepEqual(Array.from(f.page.data.list, row => row.id), [anniversary.id, third.id])
    const before = f.reads.length
    if (old) await tap(f.page, old)
    assert.equal(f.reads.length - before, 0)
    assert.equal(f.page.data.dayMemories.id, anniversary.id)
    const current = neighborButton(f, 1)
    assert.ok(current, '本机删除后应展示新的邻项入口')
    assert.equal(current.attr['data-id'], third.id)
    await tap(f.page, current)
    assert.deepEqual(f.reads.slice(before), [{ date: third.date, cursor: undefined }])
    assert.match(text(f.panel()), /原始日期 2024-11-22.*这一天还没有回忆/)
    assert.equal(neighborButton(f, 1), undefined, '末项不向后环绕')
  }])
  for (const action of ['手动滚动', '离页', '继续切换']) {
    round194Cases.push([false, `等待邻项渲染期间${action}，不再定位过期面板`, async f => {
      const next = neighborButton(f, 1)
      assert.ok(next, '需有当前面板内的邻项入口')
      const render = f.holdRenders()
      try {
        await tap(f.page, next)
        assert.equal(f.page.data.dayMemories.id, other.id)
        if (action === '手动滚动') f.scrollBy(80)
        else if (action === '离页') f.page.onHide()
        else await tap(f.page, neighborButton(f, 1))
      } finally {
        render()
      }
      assert.equal(f.jumps.length, action === '继续切换' ? 1 : 0)
      assert.equal(f.page.data.dayMemories.id, action === '继续切换' ? third.id : other.id)
      if (action === '继续切换') assert.equal(f.jumps[0].exists, true)
    }])
  }
  // Inspect the rendered controls below the last entry, not merely anywhere in the panel.
  const footer = f => {
    const content = nodes(f.panel())
    return content.slice(content.findLastIndex(node => node.attr?.bindtap === 'onOpenDayMemory') + 1)
  }
  const localRetry = (f, label) => footer(f).find(node => node.tag === 'wx-button' && text(node) === label)
  const round199Cases = [false, true].flatMap(history => {
    const name = history ? '往年今天' : '共同纪念日原日'
    const date = history ? today : original
    const measure = f => ({ list: f.listReads.length, memory: f.reads.length })
    const hasFooterStatus = (f, label) => footer(f).some(node => node.tag === 'wx-text' && text(node).includes(label))
    const openAtEnd = async f => {
      f.scrollBy(f.rowTop() - 42)
      const detail = await f.openDetail('opened')
      await tap(detail.detail, detail.control('onTapPrev'))
      await tap(detail.detail, detail.control('onTapNext'))
      assert.deepEqual(detail.detailReads, ['opened', `same-day-${f.entries().length - 2}`, 'opened'])
      assert.equal(detail.detail.data.item.id, 'opened')
      return detail
    }
    return [
      [history, `${name}：读多条原文后返页，末条旁可连续恢复列表和回忆读取`, async f => {
        const oldEntry = f.entries()[0]
        const detail = await openAtEnd(f)
        const before = measure(f)
        const releaseList = f.holdList()
        f.failList(true)
        const returning = f.returnFromDetail(detail)
        await f.tick()
        const checking = hasFooterStatus(f, '正在核对这一天的回忆')
        releaseList()
        await returning
        assert.equal(f.entries().every(node => node.attr.disabled), true, '列表未核对前不能打开留存快照')
        const route = f.route
        await tap(f.page, oldEntry)
        assert.equal(f.route, route)
        const listRetry = localRetry(f, '重试刷新纪念日')
        const listButton = listRetry ?? button(f.panel(), '重试刷新纪念日')
        f.failList(false)
        f.failMemory(true)
        const releaseMemory = f.holdFirstMemory()
        const retryingList = tap(f.page, listButton)
        await tap(f.page, listButton)
        await f.tick()
        const searching = hasFooterStatus(f, '正在查找这一天的回忆')
        releaseMemory()
        await retryingList
        assert.ok(f.entries().every(node => node.attr.disabled))
        const memoryRetry = localRetry(f, '重试查找')
        const memoryButton = memoryRetry ?? button(f.panel(), '重试查找')
        f.failMemory(false)
        const retryingMemory = tap(f.page, memoryButton)
        await tap(f.page, memoryButton)
        await retryingMemory
        await f.tick()
        const retries = Number(!!listRetry) + Number(!!memoryRetry)
        console.log(`${name}返页｜末条旁等待 ${Number(checking) + Number(searching)}/2，重试 ${retries}/2；手动点 2 次，需回滚 ${2 - retries} 次，列表/回忆读数 ${f.listReads.length - before.list}/${f.reads.length - before.memory}，原文 ${f.rowTop()} px`)
        assert.equal(f.listReads.length - before.list, 2, '返页一次、手动列表重试一次')
        assert.deepEqual(f.reads.slice(before.memory), [{ date, cursor: undefined }, { date, cursor: undefined }])
        f.checkSelected()
        assert.equal(f.entries().every(node => !node.attr.disabled), true)
        assert.deepEqual([checking, searching, !!listRetry, !!memoryRetry], [true, true, true, true])
      }],
      [history, `${name}：续页失败后伴侣补记，末条旁可重新核对而不是回到列表开头`, async f => {
        f.scrollBy(f.rowTop() - 42)
        const before = measure(f)
        f.failMemory(true)
        await f.press('加载更多同日回忆', f.panel())
        const retryMore = localRetry(f, '重试加载更多回忆')
        const oldEntry = f.entries()[0]
        f.partnerInsert()
        f.failMemory(false)
        await tap(f.page, retryMore)
        assert.equal(localRetry(f, '重试加载更多回忆'), undefined)
        assert.ok(f.entries().every(node => node.attr.disabled))
        await tap(f.page, oldEntry)
        assert.equal(f.route, undefined)
        const changed = hasFooterStatus(f, '回忆已有更新')
        const refresh = localRetry(f, '重新查找')
        const refreshButton = refresh ?? button(f.panel(), '重新查找')
        const rechecking = tap(f.page, refreshButton)
        await tap(f.page, retryMore)
        await tap(f.page, refreshButton)
        await rechecking
        assert.equal(f.entries()[0].attr['data-id'], 'inserted')
        await f.press('加载更多同日回忆', f.panel())
        assert.deepEqual(f.entries().slice(-2).map(node => node.attr['data-id']), ['opened', 'older'])
        const detail = await f.openDetail('older')
        assert.equal(detail.detail.data.item.id, 'older')
        console.log(`${name}版本更新｜末条旁更新提示 ${Number(changed)}/1、重查 ${Number(!!refresh)}/1；续页失败后需回滚 ${Number(!refresh)} 次，至原文列表/回忆读数 ${f.listReads.length - before.list}/${f.reads.length - before.memory}`)
        assert.equal(f.listReads.length - before.list, 0)
        assert.deepEqual(f.reads.slice(before.memory), [
          { date, cursor: 'opened' }, { date, cursor: 'opened' }, { date, cursor: undefined },
          { date, cursor: f.entries().at(-3).attr['data-id'] },
        ])
        assert.deepEqual([changed, !!refresh], [true, true])
      }],
      [history, `${name}：返页等待时主动滚动，更新不拉回旧原文`, async f => {
        const detail = await openAtEnd(f)
        f.partnerInsert()
        const release = f.holdFirstMemory()
        const pending = f.returnFromDetail(detail)
        await f.tick()
        f.scrollBy(85)
        release()
        await pending
        assert.deepEqual(f.scrolls, [])
        assert.equal(f.rowTop(), 21, '新增一条的 64 px 和主动滚动的 85 px 都保留')
        assert.deepEqual(f.marks().map(node => node.attr['data-id']), ['opened'])
      }],
    ]
  })
  const cases = round === 199 ? round199Cases : round === 194 ? round194Cases : round === 189 ? resumeCases :
    round === 184 ? switchingCases : round === 176 ? paginationCases : tests
  let failures = 0
  for (const [history, name, run, empty] of cases) {
    const fixture = await mount(history, empty)
    try {
      await run(fixture)
      console.log(`第${round}轮 PASS ${name}`)
    } catch (error) {
      failures++
      console.error(`第${round}轮 FAIL ${name}\n${error.stack}`)
    } finally { fixture.page.onUnload() }
  }
  console.log(`第${round}轮 ${cases.length - failures} 通过，${failures} 失败，0 跳过`)
  assert.equal(failures, 0)
}

async function verifyDayMemoryDateBackfill() {
  const date = '2024-02-29'
  const oldPost = post('undated', 30, 121, {
    momentDate: '', createdAt: Date.parse(`${date}T04:00:00Z`), content: '旧回忆',
  })
  const cloud = loadCloud([oldPost], [], { momentOrderVersion: 1 })
  assert.deepEqual(await cloud.call('listMoments', { dayMemoryDate: date }), {
    matchedDate: date, timelineVersion: 0, hasMore: false, items: [{ id: 'undated', momentDate: date, content: '旧回忆' }],
  })
  assert.equal(oldPost.momentDate, date)
}

function verifyAnniversaryBrowseGroups() {
  let page
  vm.runInNewContext(source, {
    exports: {}, Page: options => { page = options },
    require: id => ({
      '../../services/store': { isAnniversaryDate: date => /^\d{4}-\d{2}-\d{2}$/.test(date) },
      '../../utils/haptics': { lightHaptic() {} }, '../../utils/curated-sheet': loadCuratedSheet({}),
    '../../utils/partner-note-hints': { readPartnerNoteHints: async () => [] },
      '../../services/theme': { getThemeStyle: () => '' },
    })[id] ?? {},
  })
  page.setData = data => Object.assign(page.data, data)
  const entries = [
    { id: 'missing', title: '旧记录' },
    { id: 'past', title: '去年的旅行', date: '2025-08-01', yearly: false },
    { id: 'soon', title: '庆祝晚餐', date: '2026-11-22', yearly: false },
    { id: 'today', title: '相遇周年', date: '2020-11-20', yearly: true },
  ]
  for (const [date, rows, expected] of [
    ['2026-11-20', entries, ['即将到来', '相遇周年', '庆祝晚餐', '已经过去', '去年的旅行', '日期待确认', '旧记录']],
    ['2026-11-23', entries.slice(0, 3), ['已经过去', '庆祝晚餐', '去年的旅行', '日期待确认', '旧记录']],
    ['2026-11-20', [], []],
  ]) {
    page.renderList(rows, date)
    const tree = render(page.data)
    const rendered = nodes(tree).filter(node => /^(item__title|list__heading)$/.test(node.attr?.class || '')).map(text)
    assert.deepEqual(rendered, expected)
    const memoryButtons = nodes(tree).filter(node => node.attr?.bindtap === 'onShowDayMemories')
    assert.deepEqual(memoryButtons.map(node => node.attr['data-id']), [...page.data.list].filter(item => item.date).map(item => item.id))
    if (date === '2026-11-23') {
      assert.deepEqual(memoryButtons.map(node => node.attr['data-id']), ['soon', 'past'])
      const neighborIds = page.data.list.slice(0, 2).map(item => item.memoryNeighbors.map(({ step, id }) => [step, id]))
      assert.equal(JSON.stringify(neighborIds), JSON.stringify([[[1, 'past']], [[-1, 'soon']]]))
    }
  }
  console.log('第218轮 纪念日按状态分组 3/3，原日回忆入口保持')
}

function verifyAnniversaryGroupJumps() {
  let page
  let scope = 'first-space'
  const scrolls = []
  vm.runInNewContext(source, {
    exports: {}, Page: options => { page = options },
    require: id => ({
      '../../services/store': {
        isAnniversaryDate: date => /^\d{4}-\d{2}-\d{2}$/.test(date),
        getAnniversaryScope: () => scope,
      },
      '../../utils/haptics': { lightHaptic() {} }, '../../utils/curated-sheet': loadCuratedSheet({}),
    '../../utils/partner-note-hints': { readPartnerNoteHints: async () => [] },
      '../../services/theme': { getThemeStyle: () => '' },
    })[id] ?? {},
    wx: { pageScrollTo: options => scrolls.push(options) },
  })
  page.setData = patch => Object.assign(page.data, patch)
  const entries = [
    ...Array.from({ length: 7 }, (_, index) => ({
      id: `upcoming-${index}`, title: `即将到来 ${index}`, date: `2026-11-${20 + index}`, yearly: false,
    })),
    { id: 'past-older', title: '去年的旅行', date: '2025-08-01', yearly: false },
    { id: 'past-recent', title: '昨晚的庆祝', date: '2026-11-19', yearly: false },
    { id: 'undated', title: '旧记录' },
  ]
  page.scope = scope
  const tree = () => render(page.data)
  const shortcuts = () => nodes(byClass(tree(), 'list__shortcuts')).filter(node => node.tag === 'wx-button')
  page.renderList(entries, '2026-11-20')
  const controls = shortcuts()
  const rows = nodes(tree())
  const pastTitle = rows.findIndex(node => node.attr?.class === 'list__heading' && text(node) === '已经过去')
  const precedingCards = rows.slice(0, pastTitle).filter(isCard).length
  console.log(`第231轮基线对照：过去分组前 ${precedingCards} 张卡，列表开头 ${controls.length} 个分组入口`)
  assert.equal(precedingCards, 7)
  assert.deepEqual(controls.map(text), ['即将到来 7', '已经过去 2', '日期待确认 1'])
  const precedingRevision = page.scrollRevision
  for (const [index, label] of ['即将到来', '已经过去', '日期待确认'].entries()) {
    const target = rows.find(node => node.attr?.class === 'list__heading' && text(node) === label)
    assert.ok(target?.attr.id, `分组缺少跳转目标：${label}`)
    tap(page, controls[index])
    assert.deepEqual({ ...scrolls.at(-1) }, { selector: `#${target.attr.id}`, duration: 0 })
  }
  assert.equal(scrolls.length, 3)
  assert.equal(page.scrollRevision, precedingRevision + 3)
  assert.equal(text(rows[pastTitle + 1]).includes('昨晚的庆祝'), true)
  assert.equal(rows.slice(pastTitle + 1).find(node => node.attr?.bindtap === 'onShowDayMemories').attr['data-id'], 'past-recent')
  page.renderList(entries, '2026-11-27')
  assert.deepEqual(shortcuts().map(text), ['已经过去 9', '日期待确认 1'])
  tap(page, controls[0])
  assert.equal(scrolls.length, 3, '已经消失的分组不能再跳转')
  for (const shortOrSingleGroup of [entries.slice(6), entries.slice(0, 7), []]) {
    page.renderList(shortOrSingleGroup, '2026-11-20')
    assert.deepEqual(shortcuts(), [])
    tap(page, controls[1])
    assert.equal(scrolls.length, 3, '入口已隐藏时不响应旧事件')
  }
  console.log('第231轮 1/1：过去分组前 7 张卡可一键跳过，三个目标、跨日统计及短列表均通过')

  page.renderList(entries, '2026-11-20')
  const oldPast = shortcuts()[1]
  scope = 'second-space'
  const before = scrolls.length
  tap(page, oldPast)
  const stale = scrolls.length - before
  page.scope = scope
  page.renderList(entries.map(entry => ({ ...entry, id: `second-${entry.id}` })), '2026-11-20')
  const afterSwitch = scrolls.length
  tap(page, shortcuts()[1])
  const current = scrolls.length - afterSwitch
  console.log(`第356轮 纪念日换空间后旧分组点击滚动=${stale}，当前点击滚动=${current}`)
  assert.equal(stale, 0)
  assert.equal(current, 1)
}

async function verifyAnniversaryGroupReturn(baseline = false) {
  const day = '2026-11-20'
  const scope = '["fixture-user","fixture-space"]'
  const entries = [
    ...Array.from({ length: 7 }, (_, index) => ({
      id: `upcoming-${index}`, title: `即将到来 ${index}`, date: `2026-11-${20 + index}`, yearly: false,
    })),
    { id: 'past', title: '去年的旅行', date: '2025-08-01', yearly: false },
    { id: 'undated', title: '旧记录' },
  ]
  let page
  let currentScope = scope
  let scrollTop = 0
  const reads = []
  const scrolls = []
  const tree = () => render(page.data)
  const returnControls = () => nodes(tree()).filter(node => node.tag === 'wx-button' && text(node) === '返回分组导航')
  const position = selector => {
    if (selector === '#anniversary-add-form') {
      assert.ok(nodes(tree()).some(node => `#${node.attr?.id}` === selector))
      return 80
    }
    // Fixed fixture heights for the compiled list flow, independent of native device metrics.
    let top = 180
    for (const node of nodes(byClass(tree(), 'list'))) {
      if (`#${node.attr?.id}` === selector || node.attr?.bindtap === selector) return top
      if (isCard(node)) top += 190
      if (/^(list__shortcuts|list__heading|name-lookup)$/.test(node.attr?.class ?? '')) top += 60
    }
    assert.fail(`编译模板中没有滚动目标 ${selector}`)
  }
  vm.runInNewContext(source, {
    exports: {}, Page: options => { page = options }, setTimeout: () => 1, clearTimeout() {},
    require: id => ({
      '../../services/store': {
        getAnniversaryScope: () => currentScope,
        isAnniversaryDate: value => /^\d{4}-\d{2}-\d{2}$/.test(value),
        async listMomentsPage() { reads.push('memories'); assert.fail('分组导航不应读取回忆') },
      },
      './anniversary-store': {
        readAnniversaryListCache: () => null, cacheAnniversaryList: () => 1,
        readPendingAnniversaryAdd: () => null, readPendingAnniversaryEdit: () => null,
        async listAnniversaries() { reads.push('list'); return entries },
      },
      '../../services/session': { captureCoupleWriteSession: () => ({ getCurrent: () => currentScope === scope }) },
      '../../services/cloud-api': { async callOurs(action) { reads.push(action); assert.fail(`意外云调用 ${action}`) } },
      '../../services/page-boot': { ensureCloudReady: async () => true },
      '../../services/date': { todayKey: () => day },
      '../../app': { getAppInstance: () => ({ waitBoot: async () => {} }) },
      '../../utils/haptics': { lightHaptic() {} }, '../../utils/curated-sheet': loadCuratedSheet({}),
    '../../utils/partner-note-hints': { readPartnerNoteHints: async () => [] },
      '../../services/theme': { getThemeStyle: () => '', syncTheme() {} },
    })[id] ?? {},
    wx: { pageScrollTo({ selector, duration }) {
      assert.equal(duration, 0)
      scrolls.push(selector)
      scrollTop = position(selector)
      page.onPageScroll({ scrollTop })
    } },
  })
  page.setData = (patch, callback) => { Object.assign(page.data, patch); callback?.() }
  try {
    await page.onShow()
    assert.deepEqual(reads, ['list'])
    const [control] = returnControls()
    const footerAdds = nodes(byClass(tree(), 'list')).filter(node => node.attr?.bindtap === 'onOpenAddFromList')
    assert.deepEqual(footerAdds.map(text), ['添加纪念日'])
    const [footerAdd] = footerAdds
    assert.equal(returnControls().length, baseline ? 0 : 1)
    if (baseline) {
      console.log('第306轮 修前：编译模板页尾返回分组导航 0，页尾添加 1')
      return
    }

    const navigation = byClass(tree(), 'list__shortcuts')
    assert.equal(navigation?.attr.id, 'anniversary-group-shortcuts')
    const navSelector = `#${navigation.attr.id}`
    const navTop = position(navSelector)
    const footerTop = position(control.attr.bindtap)
    const footerRows = nodes(byClass(tree(), 'list'))
    const returnIndex = footerRows.findIndex(node => node.attr?.bindtap === control.attr.bindtap)
    assert.ok(returnIndex > footerRows.findLastIndex(isCard))
    assert.ok(returnIndex < footerRows.findIndex(node => node.attr?.bindtap === 'onOpenAddFromList'))
    scrollTop = footerTop
    page.onPageScroll({ scrollTop })
    const revision = page.scrollRevision
    page.programmaticScrollTop = navTop
    tap(page, control)
    assert.deepEqual(scrolls, [navSelector])
    assert.equal(scrollTop, navTop)
    assert.ok(scrollTop < footerTop, '页尾返回应向上移动到分组导航')
    assert.equal(page.scrollRevision, revision + 2, '点击和实际滚动均沿用滚动修订逻辑')
    assert.equal(page.programmaticScrollTop, null)
    tap(page, button(byClass(tree(), 'list__shortcuts'), '已经过去 1'))
    const groupSelector = '#anniversary-group-past'
    assert.deepEqual(scrolls, [navSelector, groupSelector])
    assert.equal(scrollTop, position(groupSelector))
    assert.ok(scrollTop > navTop)
    assert.deepEqual(reads, ['list'], '返回分组导航及后续分组跳转新增读取为 0')
    console.log(`第306轮 修后：编译模板页尾返回分组导航 1，合成滚动 ${footerTop}→${navTop}px，随后跳到过去分组 ${scrollTop}px，新增读取 0`)

    tap(page, footerAdd)
    assert.deepEqual(scrolls, [navSelector, groupSelector, '#anniversary-add-form'])
    assert.equal(page.data.showAdd, true)
    assert.equal(returnControls().length, 0)
    tap(page, control)
    page.setData({ showAdd: false, editingId: entries[0].id })
    assert.equal(returnControls().length, 0)
    tap(page, control)
    page.setData({ editingId: '' })
    for (const rows of [entries.slice(-4), entries.slice(0, 7), []]) {
      page.renderList(rows, day)
      assert.equal(returnControls().length, 0)
      tap(page, control)
    }
    page.renderList(entries, day)
    page.setData({ groupShortcuts: [] })
    assert.equal(returnControls().length, 0)
    tap(page, control)
    page.renderList(entries.slice(-5), day)
    assert.equal(returnControls().length, 1, '沿用现有分组导航的五条门槛')
    currentScope = 'another-scope'
    tap(page, control)
    currentScope = scope
    page.onUnload()
    tap(page, control)
    assert.equal(scrolls.length, 3, '隐藏入口、旧作用域及卸载后的事件不应再滚动')
    assert.deepEqual(reads, ['list'])
    console.log('第306轮 1/1：短列表、单组、空列表、无导航、编辑及添加态隐藏；旧事件防护与页尾添加通过')
  } finally {
    page.onUnload()
  }
}

async function verifyAnniversaryNameLookup(round = 0) {
  let page
  const scrolls = []
  const memoryReads = []
  const historyReads = []
  let failHistory = false
  let originalCount = 1
  let today = '2027-02-27'
  let scope = 'test-scope'
  const store = {}
  const storePath = path.join(__dirname, '../miniprogram/services/store.ts')
  const compiledStore = ts.transpileModule(fs.readFileSync(storePath, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS },
  }).outputText
  vm.runInNewContext(compiledStore, { exports: store, require: () => ({}) })
  vm.runInNewContext(source, {
    exports: {}, Page: options => { page = options },
    require: id => ({
      '../../services/store': {
        getAnniversaryScope: () => scope,
        isAnniversaryDate: store.isAnniversaryDate,
        listMomentsPage: ({ dayMemoryDate }) => {
          memoryReads.push(dayMemoryDate)
          return {
            matchedDate: dayMemoryDate, timelineVersion: 1, hasMore: false,
            items: Array.from({ length: originalCount }, (_, index) => ({
              id: index ? `memory-${index}` : 'memory',
              momentDate: dayMemoryDate,
              content: `当天的合成回忆 ${dayMemoryDate}`,
            })),
          }
        },
      },
      './anniversary-store': {
        listAnniversaries: () => assert.fail('查找不应读取纪念日'),
      },
      '../../services/cloud-api': { async callOurs(action, payload, options) {
        historyReads.push(structuredClone({ action, payload, options }))
        if (failHistory) throw new Error('合成首读失败')
        const { date, historyMonthDay } = payload
        const monthDay = historyMonthDay ?? date.slice(5)
        return { date, historyMonthDay, timelineVersion: 1, items: [
          { id: monthDay, momentDate: `2024-${monthDay}`, content: `往年合成回忆 ${monthDay}` },
        ] }
      } },
      '../../services/date': { todayKey: () => today },
      '../../services/session': { captureCoupleWriteSession: () => ({ coupleId: 'synthetic-couple', getCurrent: () => true }) },
      '../../utils/haptics': { lightHaptic() {} }, '../../utils/curated-sheet': loadCuratedSheet({}),
    '../../utils/partner-note-hints': { readPartnerNoteHints: async () => [] },
      '../../services/theme': { getThemeStyle: () => '' },
    })[id] ?? {},
    wx: { pageScrollTo: options => scrolls.push({ ...options }) },
  })
  page.scope = scope
  page.setData = (patch, done) => { Object.assign(page.data, patch); done?.() }
  const days = Array.from({ length: 40 }, (_, index) => ({
    id: `past-${index}`,
    title: `周末散步 ${index + 1}`,
    date: new Date(Date.UTC(2026, 10, 19 - index)).toISOString().slice(0, 10),
    yearly: false,
  }))
  const target = { id: 'trip:北海', title: '北海 Cafe 之旅', date: '2025-08-01', yearly: false }
  const duplicate = { ...target, id: 'trip-older', date: '2024-08-01' }
  const next = { id: 'soon', title: '下周见面', date: '2026-11-25' }
  const entries = [target, duplicate, ...days, next]
  const tree = () => render(page.data)
  const cards = () => nodes(tree()).filter(isCard)
  page.renderList(entries, '2026-11-20')
  assert.equal(byClass(tree(), 'name-lookup__input'), undefined)
  tap(page, button(tree(), '已经过去 42'))
  assert.equal(scrolls.pop().selector, '#anniversary-group-past')
  const intervening = cards().slice(1).findIndex(card => text(card).includes(target.title))
  assert.equal(intervening, 40)
  if (process.argv.includes('--baseline')) {
    assert.ok(!nodes(tree()).some(node => node.tag === 'wx-input'))
    console.log(`修前：43 张卡，跳到过去分组后仍需越过 ${intervening} 张卡，页面没有名称输入入口`)
    return
  }
  const lookup = value => {
    if (!byClass(tree(), 'name-lookup__input')) tap(page, byClass(tree(), 'head__icon'))
    const field = byClass(tree(), 'name-lookup__input')
    assert.equal(field.tag, 'wx-input')
    page[field.attr.bindinput]({ detail: { value } })
  }
  const matches = () => nodes(tree()).filter(node => node.attr?.bindtap === 'onJumpToNameMatch')
  const matchIds = () => matches().map(node => node.attr['data-id'])
  const quickMemory = id => nodes(tree()).find(node => node.attr?.bindtap === 'onOpenNameMatchMemories' && node.attr['data-id'] === id)
  if (round === 354) {
    lookup('北海')
    const stale = matches().find(node => node.attr['data-id'] === target.id)
    assert.ok(stale)
    lookup('8月1日')
    assert.deepEqual(matchIds(), [target.id, duplicate.id])
    tap(page, stale)
    const staleScrolls = scrolls.splice(0)
    const staleSelection = page.data.nameMatchId
    tap(page, matches().find(node => node.attr['data-id'] === duplicate.id))
    const currentScrolls = scrolls.splice(0)
    assert.equal(page.data.nameMatchId, duplicate.id)
    assert.equal(currentScrolls.length, 1)
    assert.deepEqual(memoryReads, [])
    console.log(`第354轮纪念日旧点击滚动=${staleScrolls.length}，当前点击滚动=${currentScrolls.length}`)
    assert.deepEqual(staleScrolls, [])
    assert.equal(staleSelection, '')
    return
  }
  if (round === 351) {
    // 模拟逻辑层已更新数据，视图层随后才回执。
    const rendered = []
    page.setData = (patch, done) => {
      Object.assign(page.data, patch)
      if (done) rendered.push(done)
    }
    const transitions = [
      ['换词', () => lookup(next.title), [next.id]],
      ['清空', () => tap(page, button(tree(), '清空')), []],
    ]
    const observed = []
    for (const [label, changeLookup, expectedMatches] of transitions) {
      const start = scrolls.length
      lookup(target.title)
      const first = tap(page, quickMemory(target.id))
      assert.equal(rendered.length, 1, `${label}前应有一个待执行的面板回调`)
      assert.equal(byClass(tree(), 'day-memories').attr.id, 'anniversary-day-memories')
      assert.equal(page.data.dayMemories.id, target.id)
      assert.equal(scrolls.length, start)
      changeLookup()
      assert.deepEqual(matchIds(), expectedMatches)
      assert.equal(page.data.nameMatchId, '')
      rendered.shift()()
      await first
      const stale = scrolls.slice(start)
      assert.match(text(byClass(tree(), 'day-memories')), new RegExp(`当天的合成回忆 ${target.date}`))

      const currentStart = scrolls.length
      if (!expectedMatches.length) lookup(next.title)
      await tap(page, quickMemory(next.id))
      assert.equal(rendered.length, 1, `${label}后应有一个新的面板回调`)
      assert.equal(scrolls.length, currentStart)
      rendered.shift()()
      const current = scrolls.slice(currentStart)
      assert.equal(page.data.nameMatchId, next.id)
      assert.match(text(byClass(tree(), 'day-memories')), new RegExp(`当天的合成回忆 ${next.date}`))
      observed.push({ label, stale, current })
    }
    assert.deepEqual(memoryReads, [target.date, next.date, target.date, next.date])
    console.log(`第351轮实测滚动 ${JSON.stringify(observed)}`)
    assert.deepEqual(observed, transitions.map(([label]) => ({
      label, stale: [], current: [{ selector: '#anniversary-day-memories', duration: 0 }],
    })))
    console.log('第351轮纪念日查找面板延迟回调专项通过（2/2）')
    return
  }
  const panel = { id: days[0].id, date: days[0].date, anniversaryDate: days[0].date, status: 'ready', entries: [] }
  page.setData({ editingId: days[1].id, titleDraft: '草稿保留', dateDraft: days[1].date, dayMemories: panel })
  const cardIds = cards().map(card => card.attr.id)
  assert.equal(new Set(cardIds).size, entries.length)
  lookup('2025-08-01')
  assert.deepEqual(matchIds(), [target.id])
  lookup('8月1日')
  assert.deepEqual(matchIds(), [target.id, duplicate.id])
  lookup('找不到的名称')
  assert.deepEqual(matches(), [])
  assert.match(text(byClass(tree(), 'name-lookup')), /没有匹配的纪念日/)
  tap(page, button(tree(), '清空'))
  assert.equal(byClass(tree(), 'name-lookup__input').attr.value, '')
  lookup('  北海 cAFE  ')
  assert.deepEqual(matchIds(), [target.id, duplicate.id])
  assert.deepEqual(cards().map(card => card.attr.id), cardIds)
  tap(page, matches()[0])
  assert.deepEqual(scrolls, [{ selector: `#${cardIds[41]}`, duration: 0 }])
  assert.match(cardIds[41], /^[A-Za-z][\w-]*$/)
  assert.match(text(cards()[41]), /北海 Cafe 之旅/)
  assert.equal(page.data.editingId, days[1].id)
  assert.equal(page.data.titleDraft, '草稿保留')
  assert.equal(page.data.dayMemories, panel)
  assert.ok(nodes(tree()).some(node => node.attr?.id === 'anniversary-day-memories'))
  assert.equal(byClass(tree(), 'name-lookup__input').attr.value, '  北海 cAFE  ')
  assert.equal(matches().length, 2)
  assert.deepEqual(matches().filter(node => node.attr.ariaSelected).map(node => node.attr['data-id']), [target.id])
  assert.match(text(matches()[0]), /刚查看/)
  const back = button(cards()[41], '返回查找结果（2 条）')
  page.setData({ editingId: '' })
  const memoryButton = id => nodes(tree()).find(node => node.attr?.bindtap === 'onShowDayMemories' && node.attr['data-id'] === id)
  await tap(page, memoryButton(target.id))
  const firstPanel = page.data.dayMemories
  assert.equal(firstPanel.status, 'ready')
  assert.equal(firstPanel.id, target.id)
  const lookupView = byClass(tree(), 'name-lookup')
  tap(page, back)
  assert.equal(scrolls.at(-1).selector, `#${lookupView.attr.id}`)
  assert.equal(page.data.dayMemories, firstPanel)
  tap(page, matches()[1])
  assert.equal(scrolls.at(-1).selector, `#${cardIds[42]}`)
  assert.deepEqual(matches().filter(node => node.attr.ariaSelected).map(node => node.attr['data-id']), [duplicate.id])
  assert.deepEqual(memoryReads, [target.date], '返回和切换没有额外读取')
  await tap(page, memoryButton(duplicate.id))
  assert.equal(page.data.dayMemories.id, duplicate.id)
  assert.deepEqual(memoryReads, [target.date, duplicate.date])
  tap(page, back)
  assert.equal(scrolls.length, 3, '旧卡片的返回事件不应滚动')
  tap(page, matches()[0])
  page.renderList(entries.filter(item => item.id !== target.id), '2026-11-20')
  assert.equal(page.data.nameMatchId, '')
  tap(page, back)
  assert.equal(scrolls.length, 4, '刷新移除选中条目后，旧返回事件不应滚动')
  assert.deepEqual(matchIds(), [duplicate.id])
  page.setData({ addedAnniversaryId: duplicate.id })
  tap(page, matches()[0])
  assert.equal(scrolls.at(-1).selector, '#anniversary-just-added')
  assert.ok(cards().some(card => card.attr.id === 'anniversary-just-added' && text(card).includes(duplicate.date)))
  const sameDate = { id: 'same-date', title: '海边晚餐', date: target.date, yearly: false }
  const leapDay = { id: 'leap-day', title: '闰日约定', date: '2024-02-29', yearly: true }
  const dateInTitle = { id: 'date-title', title: '记得 2025-08-01 和 8月1日', date: '2025-09-01', yearly: false }
  const invalidDates = [
    { id: 'invalid-leap', title: '日期待核对', date: '2025-02-29' },
    { id: 'invalid-month', title: '月份待核对', date: '2025-13-01' },
  ]
  assert.equal(nodes(tree()).filter(node => node.attr?.bindinput === 'onNameLookupInput').length, 1)
  lookup('2025-08-01')
  page.renderList([...entries, sameDate, leapDay, dateInTitle, ...invalidDates], '2026-11-20')
  const sortedMatchIds = () => matchIds().sort()
  assert.deepEqual(sortedMatchIds(), [target.id, sameDate.id, dateInTitle.id].sort())
  for (const id of [target.id, sameDate.id]) {
    lookup('2025-08-01')
    tap(page, matches().find(node => node.attr['data-id'] === id))
    assert.equal(scrolls.at(-1).selector, `#${page.data.list.find(item => item.id === id).cardId}`)
  }
  for (const query of ['2025/8/1', '2025年8月1日', ' 2025/08/01 ']) {
    lookup(query)
    assert.deepEqual(sortedMatchIds(), [target.id, sameDate.id].sort(), query)
  }
  lookup('8月1日')
  assert.deepEqual(sortedMatchIds(), [target.id, duplicate.id, sameDate.id, dateInTitle.id].sort())
  lookup(' 08月01日 ')
  assert.deepEqual(sortedMatchIds(), [target.id, duplicate.id, sameDate.id].sort())
  lookup('2月29日')
  assert.deepEqual(matchIds(), [leapDay.id])
  assert.ok(cards().some(card => text(card).includes('本次 2027-02-28')))
  for (const query of ['2024-02-29', '2027-02-28', '2月28日', '2027年2月28日']) {
    lookup(query)
    assert.deepEqual(matchIds(), [leapDay.id], query)
    assert.match(text(matches()[0]), /原始日期 2024-02-29.*本次 2027-02-28/, query)
  }
  for (const query of ['2025-02-29', '2025-13-01', '13月1日', '4月31日', '2025-8-1',
    '2025/2/29', '2025年4月31日', '2025/8-1']) {
    lookup(query)
    assert.deepEqual(matches(), [], query)
  }
  page.renderList([leapDay], '2028-02-01')
  lookup('2028-02-29')
  assert.deepEqual(matchIds(), [leapDay.id])
  lookup('2月28日')
  assert.deepEqual(matches(), [])
  page.renderList([...entries, sameDate, leapDay, dateInTitle, ...invalidDates], '2026-11-20')
  lookup('8月1日')
  tap(page, matches()[0])
  const currentBack = button(tree(), '返回查找结果（4 条）')
  const beforeStale = scrolls.length
  scope = 'another-scope'
  tap(page, currentBack)
  assert.equal(scrolls.length, beforeStale, '切空间后的旧返回事件不应滚动')
  scope = 'test-scope'
  tap(page, button(tree(), '清空'))
  tap(page, currentBack)
  assert.equal(scrolls.length, beforeStale, '清空查询后的旧返回事件不应滚动')
  console.log('第270轮通过：43 张纪念日卡中保留两条查找命中，查看第一张卡的回忆后两次点击定位第二张，无重输或额外读取，保留日期及名称查找验证')

  lookup('8月1日')
  if (process.argv.includes('--round288-baseline')) {
    assert.equal(quickMemory(target.id), undefined)
    const before = memoryReads.length
    tap(page, matches().find(node => node.attr['data-id'] === target.id))
    await tap(page, memoryButton(target.id))
    assert.equal(page.data.dayMemories.id, target.id)
    assert.deepEqual(memoryReads.slice(before), [target.date])
    console.log('第288轮修前：43 张卡中按月日找到同名两条，定位卡片再打开原日回忆，2 次点击、1 次读取')
    return
  }
  const shortcut = quickMemory(target.id)
  assert.ok(shortcut, '搜索结果应可直接打开该日回忆')
  const before = memoryReads.length
  await tap(page, shortcut)
  assert.equal(page.data.dayMemories.id, target.id)
  assert.equal(page.data.dayMemories.status, 'ready')
  assert.match(text(byClass(tree(), 'day-memories')), /当天的合成回忆 2025-08-01/)
  assert.equal(scrolls.at(-1).selector, '#anniversary-day-memories')
  assert.deepEqual(memoryReads.slice(before), [target.date])
  tap(page, button(tree(), '返回查找结果（4 条）'))
  await tap(page, quickMemory(target.id))
  assert.equal(scrolls.at(-1).selector, '#anniversary-day-memories')
  assert.deepEqual(memoryReads.slice(before), [target.date], '已打开的面板只定位，无需重读')
  await tap(page, quickMemory(duplicate.id))
  assert.equal(page.data.dayMemories.id, duplicate.id)
  assert.match(text(byClass(tree(), 'day-memories')), /当天的合成回忆 2024-08-01/)
  lookup('下周见面')
  await tap(page, shortcut)
  assert.deepEqual(memoryReads.slice(before), [target.date, duplicate.date], '换查询后的旧入口不读取')
  console.log('第288轮通过：同一组合成数据从查找结果 1 次点击打开正确日期，读取 1 次，重返已开面板读取 0 次，同名异日及旧入口通过')

  const searchReturn = () => nodes(tree()).find(node => node.attr?.bindtap === 'onReturnToNameMatches')
  lookup('北海')
  await tap(page, quickMemory(target.id))
  const oldReturn = searchReturn()
  lookup('2025-08-01')
  await tap(page, quickMemory(target.id))
  const beforeOldReturn = scrolls.length
  const readsBeforeReturn = memoryReads.length
  tap(page, oldReturn)
  console.log(`第454轮旧查找回程额外滚动 ${scrolls.length - beforeOldReturn} 次`)
  assert.equal(scrolls.length, beforeOldReturn, '旧查找词的回程按钮不能滚动当前查找结果')
  tap(page, searchReturn())
  assert.equal(scrolls.at(-1).selector, '#anniversary-name-lookup')
  assert.equal(scrolls.length, beforeOldReturn + 1)
  assert.equal(byClass(tree(), 'name-lookup__input').attr.value, '2025-08-01')
  assert.deepEqual(matchIds(), ['date-title', 'same-date', target.id])
  assert.equal(memoryReads.length, readsBeforeReturn)

  const annual = { id: 'round297-yearly', title: '一起去海边', date: '2024-02-29', yearly: true }
  const once = { ...annual, id: 'round297-once', yearly: false }
  const legacy = { id: 'round297-legacy', title: '一起去海边的旧记录' }
  const beforeLookup = { reads: memoryReads.length, scrolls: scrolls.length }
  page.renderList([once, legacy, annual], '2027-02-27')
  lookup('一起去海边')
  const resultLines = matches().map(match => Array.from(match.children).filter(node => node.tag === 'wx-text').map(text))
  assert.deepEqual(matches().map(node => node.attr['data-id']), [annual.id, once.id, legacy.id])
  assert.equal(scrolls.length, beforeLookup.scrolls, '辨认结果前未打开卡片')
  assert.equal(memoryReads.length, beforeLookup.reads, '搜索不读取回忆')
  if (process.argv.includes('--round297-baseline')) {
    assert.deepEqual(resultLines, [[annual.title, annual.date], [once.title, once.date], [legacy.title, '日期未设置']])
    console.log(`第297轮修前：${JSON.stringify(resultLines)}；两条同名同日结果完全相同，0 次查询`)
    return
  }
  assert.deepEqual(resultLines, [
    [annual.title, '原始日期 2024-02-29', '每年重复 · 就是明天', '本次 2027-02-28 · 周日 · 即将第 3 周年'],
    [once.title, '原始日期 2024-02-29', '一次性 · 已过去 1094 天'],
    [legacy.title, '日期未设置'],
  ])
  assert.equal(quickMemory(legacy.id), undefined)
  assert.equal(quickMemory(once.id).attr['data-date'], once.date)
  await tap(page, quickMemory(annual.id))
  assert.equal(page.data.dayMemories.id, annual.id)
  assert.equal(page.data.dayMemories.status, 'ready')
  assert.match(text(byClass(tree(), 'day-memories')), /原始日期 2024-02-29.*当天的合成回忆 2024-02-29/)
  assert.deepEqual(memoryReads.slice(beforeLookup.reads), [annual.date])
  assert.deepEqual(scrolls.slice(beforeLookup.scrolls).map(({ selector }) => selector), ['#anniversary-day-memories'])
  tap(page, button(tree(), '返回查找结果（3 条）'))
  assert.equal(scrolls.at(-1).selector, '#anniversary-name-lookup')
  assert.equal(byClass(tree(), 'name-lookup__input').attr.value, '一起去海边')
  assert.deepEqual(memoryReads.slice(beforeLookup.reads), [annual.date])
  console.log(`第297轮修后：${JSON.stringify(resultLines)}；0 次卡片跳转即可辨认、0 次搜索查询；原日回忆 1 次点击、1 次查询，返结果 0 次查询`)

  const oldClear = button(tree(), '清空')
  lookup('旧记录')
  tap(page, oldClear)
  assert.deepEqual(matches().map(node => node.attr['data-id']), [legacy.id], '旧清空事件保留新查询的命中')
  assert.equal(byClass(tree(), 'name-lookup__input').attr.value, '旧记录')
  tap(page, button(tree(), '清空'))
  assert.equal(byClass(tree(), 'name-lookup__input').attr.value, '')
  assert.deepEqual(memoryReads.slice(beforeLookup.reads), [annual.date])
  console.log('第382轮：旧清空事件保留 1 条新结果，当前按钮可清空，无额外查询')

  const baseline = process.argv.includes('--round382-baseline')
  const lookupQuery = '  一起去海边  '
  lookup(lookupQuery)
  const resultFor = id => nodes(tree()).find(node => node.attr?.class === 'name-lookup__result' &&
    nodes(node).some(control => control.attr?.bindtap === 'onJumpToNameMatch' && control.attr['data-id'] === id))
  const occurrenceLabel = '看本次同日回忆'
  const openOccurrence = () => button(resultFor(annual.id), occurrenceLabel)
  const panelView = () => byClass(tree(), 'day-memories')
  const expected = { action: 'getOnThisDay', payload: {
    coupleId: 'synthetic-couple', date: today, historyPreview: true, historyMonthDay: '02-28',
  }, options: { fresh: true } }
  assert.equal(button(resultFor(once.id), occurrenceLabel), undefined)
  assert.equal(button(resultFor(legacy.id), occurrenceLabel), undefined)
  assert.deepEqual(historyReads, [])
  let clicks = 0
  const press = control => {
    assert.ok(control)
    clicks++
    return tap(page, control)
  }
  if (baseline) {
    assert.equal(openOccurrence(), undefined)
    press(matches().find(node => node.attr['data-id'] === annual.id))
    assert.equal(scrolls.at(-1).selector, `#${page.data.list.find(item => item.id === annual.id).cardId}`)
  }
  const open = baseline
    ? cardMenuAction(page, annual.id, 'occurrence')
    : openOccurrence()
  const scrollBeforeOpen = scrolls.length
  failHistory = true
  await press(open)
  assert.equal(clicks, baseline ? 2 : 1)
  assert.deepEqual(historyReads, [expected])
  assert.match(text(panelView()), /本次同日 · 2 月 28 日.*回忆查找失败/)
  if (!baseline) assert.deepEqual(scrolls.slice(scrollBeforeOpen), [{ selector: '#anniversary-day-memories', duration: 0 }])

  failHistory = false
  const retry = button(panelView(), '重试查找')
  const beforeRetry = clicks
  await press(retry)
  assert.equal(clicks - beforeRetry, 1)
  assert.equal(page.data.dayMemories.status, 'ready')
  assert.match(text(panelView()), /本次同日 · 2 月 28 日.*往年合成回忆 02-28/)
  assert.deepEqual(historyReads, [expected, expected])
  await tap(page, retry)
  assert.deepEqual(historyReads, [expected, expected], '旧重试按钮不应追加请求')

  const beforeReturn = clicks
  press(button(tree(), '返回查找结果（3 条）'))
  assert.equal(clicks - beforeReturn, 1)
  assert.equal(scrolls.at(-1).selector, '#anniversary-name-lookup')
  assert.equal(byClass(tree(), 'name-lookup__input').attr.value, lookupQuery)
  assert.deepEqual(matchIds(), [annual.id, once.id, legacy.id])
  assert.deepEqual(historyReads, [expected, expected])
  assert.deepEqual(memoryReads.slice(beforeLookup.reads), [annual.date])
  console.log(`第382轮${baseline ? '修前' : '修后'}：从名称结果打开本次同日 ${beforeRetry} 次操作、1 次读取（02-28），重试 1 次操作、1 次同月日读取，返回 1 次操作、0 次读取，保留原查询和 3 条命中`)
  if (baseline) return

  await tap(page, openOccurrence())
  assert.equal(scrolls.at(-1).selector, '#anniversary-day-memories')
  assert.deepEqual(historyReads, [expected, expected], '重开当前面板不应读取')
  const historyShortcut = button(resultFor(annual.id), '往年同日')
  await tap(page, historyShortcut)
  assert.match(text(panelView()), /往年同日 · 2 月 29 日.*往年合成回忆 02-29/)
  assert.deepEqual(historyReads, [expected, expected, {
    ...expected, payload: { ...expected.payload, historyMonthDay: '02-29' },
  }])
  const count = historyReads.length
  const scrollCount = scrolls.length
  lookup('旧记录')
  await tap(page, open)
  assert.equal(scrolls.length, scrollCount)
  assert.equal(page.data.nameMatchId, '')
  lookup(lookupQuery)
  scope = 'another-scope'
  await tap(page, openOccurrence())
  scope = 'test-scope'
  page.renderList([once, legacy, annual], today)
  await tap(page, open)
  today = '2027-02-28'
  await tap(page, openOccurrence())
  assert.equal(scrolls.length, scrollCount)
  assert.equal(historyReads.length, count, '换词、换空间、重渲染和跨日的旧按钮均不应读取')
  console.log('第382轮：重开同面板 0 次读取，原始往年同日仍查 02-29，换词、换空间、重渲染与跨日旧按钮均不滚动、不读取')

  today = '2027-02-27'
  page.renderList([once, legacy, annual], today)
  const switchButton = () => nodes(panelView()).find(node => node.attr?.bindtap === 'onSwitchDayMemories')
  const longPanel = process.argv.includes('--round450-midnight-baseline')
  if (!process.argv.includes('--round450-short-baseline')) {
    originalCount = 4
    await tap(page, quickMemory(annual.id))
    const oldSwitch = switchButton()
    assert.equal(text(oldSwitch), '切换到往年同日')
    const beforeMidnight = historyReads.length
    const beforeScroll = scrolls.length
    today = '2027-02-28'
    await tap(page, oldSwitch)
    console.log(`第450轮跨日旧按钮额外读取 ${historyReads.length - beforeMidnight} 次`)
    assert.equal(historyReads.length, beforeMidnight, '昨天标明往年同日的按钮不应改查今天')
    assert.equal(scrolls.length, beforeScroll)
    page.renderList([once, legacy, annual], today)
    const currentSwitch = switchButton()
    assert.equal(text(currentSwitch), '切换到往年同日')
    await tap(page, currentSwitch)
    assert.equal(historyReads.length, beforeMidnight + 1)
    assert.equal(historyReads.at(-1).payload.historyMonthDay, '02-29')
    assert.match(text(panelView()), /往年同日 · 2 月 29 日/)
    if (longPanel) return
  }

  today = '2027-02-27'
  page.renderList([once, legacy, annual], today)
  originalCount = 1
  await tap(page, quickMemory(annual.id))
  assert.equal(page.data.dayMemories.entries.length, 1)
  const readBeforeSwitch = historyReads.length
  const shortSwitch = switchButton()
  console.log(`第450轮单条面板直达切换按钮 ${Number(!!shortSwitch)} 个`)
  assert.ok(shortSwitch, '从查找进入的短组应能在面板内切往年同日')
  failHistory = true
  await tap(page, shortSwitch)
  assert.match(text(panelView()), /往年同日 · 2 月 29 日.*回忆查找失败/)
  assert.equal(historyReads.length, readBeforeSwitch + 1)
  await tap(page, shortSwitch)
  assert.equal(historyReads.length, readBeforeSwitch + 1, '转场中的旧切换不重复读取')
  failHistory = false
  await tap(page, button(panelView(), '重试查找'))
  assert.equal(historyReads.length, readBeforeSwitch + 2)
  assert.deepEqual(historyReads.slice(-2).map(read => read.payload.historyMonthDay), ['02-29', '02-29'])
  assert.match(text(panelView()), /往年合成回忆 02-29/)
  const backToOriginal = switchButton()
  assert.equal(text(backToOriginal), '切换到这一天的回忆')
  const beforeOriginal = memoryReads.length
  await tap(page, backToOriginal)
  assert.deepEqual(memoryReads.slice(beforeOriginal), [annual.date])
  assert.equal(page.data.dayMemories.history, false)
  tap(page, button(tree(), '返回查找结果（3 条）'))
  assert.equal(scrolls.at(-1).selector, '#anniversary-name-lookup')
  assert.equal(byClass(tree(), 'name-lookup__input').attr.value, lookupQuery)
  await tap(page, quickMemory(once.id))
  assert.equal(page.data.dayMemories.id, once.id)
  assert.equal(switchButton(), undefined, '同名一次性纪念日不出现往年切换')
}

async function verifyNameMatchHistory() {
  let page
  let now = new Date('2026-11-19T16:05:00Z')
  const day = '2026-11-20'
  const original = '2022-11-20'
  const title = '合成初见'
  const yearly = { id: 'first-meeting', title, date: original, yearly: true }
  const tomorrow = { ...yearly, id: 'tomorrow', date: '2022-11-21' }
  const once = { ...yearly, id: 'once', date: day, yearly: false }
  const history = { date: day, timelineVersion: 1, nextCursor: null, items: [
    { id: 'memory-2025', momentDate: '2025-11-20', content: '合成回忆：一起看海' },
    { id: 'memory-2024', momentDate: '2024-11-20', content: '合成回忆：一起散步' },
    { id: 'memory-2023', momentDate: '2023-11-20', content: '合成回忆：一起爬山' },
    { id: 'memory-2022', momentDate: '2022-11-20', content: '合成回忆：一起看展' },
  ] }
  const historyReads = [], originalReads = [], scrolls = []
  let hold
  const dates = {}
  const dateSource = fs.readFileSync(path.join(__dirname, '../miniprogram/services/date.ts'), 'utf8')
  vm.runInNewContext(ts.transpileModule(dateSource, { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText,
    { exports: dates })
  const today = () => dates.todayKey(now)
  assert.equal(today(), day)
  assert.equal(now.toISOString().slice(0, 10), '2026-11-19')
  const session = { coupleId: 'synthetic-couple' }
  vm.runInNewContext(source, {
    exports: {}, Page: options => { page = options },
    require: id => ({
      '../../services/store': {
        getAnniversaryScope: () => 'synthetic-scope',
        isAnniversaryDate: date => /^\d{4}-\d{2}-\d{2}$/.test(date),
        listMomentsPage: ({ dayMemoryDate }) => {
          originalReads.push(dayMemoryDate)
          return { matchedDate: dayMemoryDate, timelineVersion: 1, items: [
            { id: 'original', momentDate: dayMemoryDate, content: '合成回忆：初见原日' },
          ] }
        },
      },
      '../../services/cloud-api': { callOurs(action, payload, options) {
        historyReads.push(structuredClone({ action, payload, options }))
        return hold ?? history
      } },
      '../../services/date': { todayKey: today },
      '../../services/session': { captureCoupleWriteSession: () => ({ ...session, getCurrent: () => session }) },
      '../../utils/haptics': { lightHaptic() {} }, '../../utils/curated-sheet': loadCuratedSheet({}),
    '../../utils/partner-note-hints': { readPartnerNoteHints: async () => [] },
      '../../services/theme': { getThemeStyle: () => '' },
    })[id] ?? {},
    wx: { pageScrollTo: options => scrolls.push({ ...options }) },
  })
  page.scope = 'synthetic-scope'
  page.setData = (patch, done) => { Object.assign(page.data, patch); done?.() }
  page.renderList([yearly, tomorrow, once])
  const ui = () => render(page.data)
  const panel = () => byClass(ui(), 'day-memories')
  const lookup = value => {
    if (!byClass(ui(), 'name-lookup__input')) tap(page, byClass(ui(), 'head__icon'))
      const input = byClass(ui(), 'name-lookup__input')
    page[input.attr.bindinput]({ detail: { value } })
  }
  const result = id => nodes(ui()).find(node => node.attr?.class === 'name-lookup__result' &&
    nodes(node).some(control => control.attr?.bindtap === 'onJumpToNameMatch' && control.attr['data-id'] === id))
  const action = (handler, id = yearly.id) => nodes(ui()).find(node =>
    node.attr?.bindtap === handler && node.attr['data-id'] === id)
  const panelSnapshot = () => {
    assert.equal(panel().attr.id, 'anniversary-day-memories')
    assert.equal(page.data.dayMemories.history, true)
    assert.equal(page.data.dayMemories.status, 'ready')
    const ids = nodes(panel()).filter(node => node.attr?.bindtap === 'onOpenDayMemory').map(node => node.attr['data-id'])
    assert.deepEqual(ids, ['memory-2025', 'memory-2024', 'memory-2023', 'memory-2022'])
    assert.match(text(panel()), /往年今天 · 11 月 20 日.*一起看海.*一起散步/)
    return panel().children.filter(node => node.attr?.bindtap !== 'onReturnToNameMatches').map(text).join('')
  }

  lookup(title)
  assert.deepEqual(historyReads, [])
  assert.equal(text(cardMenuAction(page, tomorrow.id, 'history')), '查看往年同日')
  assert.equal(cardMenuAction(page, once.id, 'history'), undefined)
  const cardHistory = cardMenuAction(page, yearly.id, 'history')
  assert.ok(cardHistory)
  tap(page, action('onJumpToNameMatch'))
  assert.equal(scrolls.at(-1).selector, '#anniversary-card-first-meeting')
  await tap(page, cardHistory)
  const oldPanel = panelSnapshot()
  const expected = { action: 'getOnThisDay', payload: { coupleId: session.coupleId, date: day, historyPreview: true },
    options: { fresh: true } }
  assert.deepEqual(historyReads, [expected])
  console.log('第303轮旧路径通过：合成初见 → 定位卡片 → 往年今天，搜索后 2 次点击、1 次查询、4 条回忆')
  tap(page, button(panel(), '收起回忆') ?? button(ui(), '收起回忆'))

  const shortcut = button(result(yearly.id), '往年今天')
  assert.ok(shortcut, '第303轮新路径失败：当天到期的年度纪念日搜索结果缺少「往年今天」')
  assert.ok(button(result(tomorrow.id), '往年同日'))
  assert.equal(button(result(once.id), '往年今天'), undefined)
  for (const row of [yearly, tomorrow, once]) assert.ok(button(result(row.id), '看当天回忆'))
  page.setData({ editingId: tomorrow.id })
  assert.ok(button(result(yearly.id), '往年今天').attr.disabled)
  page.setData({ editingId: '' })
  const before = scrolls.length
  await tap(page, shortcut)
  assert.equal(panelSnapshot(), oldPanel)
  assert.deepEqual(historyReads, [expected, expected])
  assert.deepEqual(scrolls.slice(before), [{ selector: '#anniversary-day-memories', duration: 0 }])
  console.log('第303轮新路径通过：搜索后 1 次点击、同面板、同一查询、4 条回忆；年度可提前查同日，一次性保留原日入口')
  await tap(page, shortcut)
  assert.equal(historyReads.length, 2, '重复点击已打开的面板不增加查询')
  const expandedPanel = panel()
  const returnFromEnd = button(expandedPanel, '返回查找结果（3 条）')
  assert.ok(returnFromEnd, '第334轮：读完 4 条回忆后，面板末尾应能直接返回查找结果')
  const endNodes = nodes(expandedPanel)
  assert.ok(endNodes.indexOf(returnFromEnd) > endNodes.findIndex(node => node.attr?.['data-id'] === 'memory-2022'))
  tap(page, returnFromEnd)
  assert.equal(scrolls.at(-1).selector, '#anniversary-name-lookup')
  assert.equal(byClass(ui(), 'name-lookup__input').attr.value, title)
  assert.ok(result(once.id))
  assert.equal(historyReads.length, 2)
  assert.equal(panelSnapshot(), oldPanel, '返回后保留这组回忆')
  tap(page, action('onJumpToNameMatch', once.id))
  assert.equal(scrolls.at(-1).selector, '#anniversary-card-once')
  const afterSecondMatch = scrolls.length
  tap(page, returnFromEnd)
  assert.equal(scrolls.length, afterSecondMatch, '定位另一张卡后忽略上一组的旧返回按钮')
  console.log('第334轮：读完 4 条纪念日回忆后，从面板末尾一次点击返回 3 条结果，可接着定位另一条，额外读取 0 次')
  tap(page, button(ui(), '收起回忆'))
  let release
  hold = new Promise(resolve => { release = resolve })
  const pending = tap(page, shortcut)
  assert.equal(page.data.dayMemories.status, 'loading')
  await tap(page, shortcut)
  assert.equal(historyReads.length, 3, '加载中重复点击不增加查询')
  await tap(page, button(result(yearly.id), '看当天回忆'))
  assert.deepEqual(originalReads, [original])
  assert.match(text(panel()), /初见原日/)
  release(history)
  await pending
  assert.equal(page.data.dayMemories.history, false)
  assert.match(text(panel()), /初见原日/)
  lookup('其他名称')
  await tap(page, shortcut)
  assert.equal(historyReads.length, 3, '换查询后派发的旧按钮不增加查询')
  lookup(title)
  const beforeMidnight = button(result(yearly.id), '往年今天')
  now = new Date('2026-11-20T16:00:00Z')
  await tap(page, beforeMidnight)
  assert.equal(historyReads.length, 3, '北京时间跨日后，旧按钮不查询')
  page.renderList([yearly, tomorrow, once])
  assert.equal(button(result(yearly.id), '往年今天'), undefined)
  assert.ok(button(result(tomorrow.id), '往年今天'))
  console.log('第303轮边界通过：加载中及已打开时连点 0 次额外查询，迟到历史回包未覆盖原日，旧查询及跨日旧按钮 0 次查询')
}

function verifyUpcomingWeekSummary() {
  let page
  vm.runInNewContext(source, {
    exports: {}, Page: options => { page = options },
    require: id => ({
      '../../services/store': { isAnniversaryDate: date => /^\d{4}-\d{2}-\d{2}$/.test(date) },
      '../../utils/haptics': { lightHaptic() {} }, '../../utils/curated-sheet': loadCuratedSheet({}),
    '../../utils/partner-note-hints': { readPartnerNoteHints: async () => [] },
      '../../services/theme': { getThemeStyle: () => '' },
    })[id] ?? {},
  })
  page.setData = patch => Object.assign(page.data, patch)
  const entries = [
    { id: 'today', title: '今年的约定', date: '2026-12-30', yearly: false },
    { id: 'annual', title: '相遇周年', date: '2020-01-02', yearly: true },
    { id: 'last-in', title: '交换礼物', date: '2027-01-05', yearly: false },
    { id: 'first-out', title: '旅行出发', date: '2027-01-06', yearly: false },
    { id: 'later', title: '一起看展', date: '2027-05-01', yearly: false },
    { id: 'past', title: '去年旅行', date: '2025-09-01', yearly: false },
    { id: 'undated', title: '日期待定' },
  ]
  const expected = [
    ['2026-12-30', '从今天起 7 天内有 3 个纪念日', 0, 3],
    ['2026-12-31', '从今天起 7 天内有 3 个纪念日', 0, 3],
    ['2027-01-07', '', 1, 0],
    ['2026-12-30', '', 0, 0],
  ]
  const actual = expected.map(([day], index) => {
    page.renderList(index === 3 ? entries.slice(-2) : entries, day)
    const rows = nodes(render(page.data))
    const firstCard = rows.findIndex(isCard)
    const summary = rows.find(node => node.attr?.class?.split(/\s+/).includes('list__upcoming-summary'))
    if (summary) assert.ok(rows.indexOf(summary) < firstCard, '近期汇总应在第一张卡之前')
    const upcoming = rows.filter(node => node.attr?.class === 'item__countdown accent').map(countdownText)
      .filter(label => label === '今天' || label === '就是今天 ✦' || /^(?:还有 \d+ 天|\d+ 天后)$/.test(label))
    const firstOutsideWeek = upcoming.findIndex(label => Number(label.match(/\d+/)?.[0]) >= 7)
    const cardsToCheck = summary ? 0 : firstOutsideWeek < 0 ? upcoming.length : firstOutsideWeek + 1
    return [day, summary ? text(summary) : '', cardsToCheck, page.data.upcomingWeekCount]
  })
  console.log(`第239轮 纪念日未来一周：${JSON.stringify(actual)}（日期、首卡前汇总、识别近期数量需查看的卡片数、近期数量）`)
  assert.deepEqual(actual, expected)

  page.renderList([entries[1]], '2026-12-31')
  const hero = nodes(render(page.data)).find(isCard)
  assert.equal(text(byClass(hero, 'item__month')), '2027 · 01', '首卡月份章使用即将到来的跨年日期')
}

async function verifyAnniversaryOccurrenceDates() {
  let today = '2026-12-31'
  let page
  const memoryDates = []
  const io = []
  const clipboard = []
  const toasts = []
  let generation = 0
  const entries = [
    { id: 'annual', title: '相遇周年', date: '2020-01-02' },
    { id: 'leap', title: '闰日约定', date: '2024-02-29', yearly: true },
    { id: 'first', title: '第一次旅行', date: '2027-05-01', yearly: true },
    { id: 'once', title: '演出', date: '2027-01-07', yearly: false },
    { id: 'past', title: '去年旅行', date: '2026-11-22', yearly: false },
    { id: 'undated', title: '旧记录' },
    { id: 'today-first', title: '今天开始', date: '2026-12-31', yearly: true },
    { id: 'invalid', title: '无效闰日', date: '2025-02-29', yearly: true },
    { id: 'same-name', title: '相遇周年', date: '2020-01-06', yearly: true },
  ]
  const track = (name, result) => () => { io.push(name); return result }
  vm.runInNewContext(source, {
    exports: {}, Page: value => { page = value }, setTimeout: () => 1, clearTimeout() {},
    wx: { setClipboardData: args => clipboard.push(args), showToast: args => toasts.push(args.title),
      getStorageSync: track('wx storage read'), setStorageSync: track('wx storage write') },
    require: id => ({
      '../../services/store': {
        getAnniversaryScope: () => 'test-scope',
        isAnniversaryDate: date => /^[1-9]\d{3}-\d{2}-\d{2}$/.test(date) &&
          new Date(Date.parse(date) || 0).toISOString().slice(0, 10) === date,
        listMomentsPage: async ({ dayMemoryDate }) => {
          io.push('memory read')
          memoryDates.push(dayMemoryDate)
          return { matchedDate: dayMemoryDate, timelineVersion: 1, items: [] }
        },
      },
      './anniversary-store': { readAnniversaryListCache: track('cache read', null),
        readPendingAnniversaryAdd: track('add read', null), readPendingAnniversaryEdit: track('edit read', null),
        cacheAnniversaryList: track('cache write', 1),
        listAnniversaries: track('list read', entries),
      },
      '../../services/session': { captureCoupleWriteSession: () => {
        const captured = generation
        return { getCurrent: () => captured === generation }
      } },
      '../../services/page-boot': { ensureCloudReady: async () => true },
      '../../services/date': { todayKey: () => today },
      '../../app': { getAppInstance: () => ({ waitBoot: async () => {} }) },
      '../../utils/haptics': { lightHaptic() {} }, '../../utils/curated-sheet': loadCuratedSheet({}),
    '../../utils/partner-note-hints': { readPartnerNoteHints: async () => [] },
      '../../services/theme': { getThemeStyle: () => '', syncTheme() {} },
    })[id] ?? {},
  })
  page.setData = patch => Object.assign(page.data, patch)
  const cardById = id => nodes(render(page.data)).find(node => node.attr?.id === `anniversary-card-${id}`)
  const card = title => cardById(entries.find(entry => entry.title === title).id)
  const occurrence = title => text(byClass(card(title), 'item__occurrence'))
  const copy = id => cardMenuAction(page, id, 'copy')
  const copiedDates = () => clipboard.map(({ data }) => data)
  const failure = { errMsg: 'setClipboardData:fail synthetic' }
  const failureToast = '未能复制日期，请重试'
  const actual = []
  try {
    await page.onShow()
    assert.equal(text(byClass(card('相遇周年'), 'item__date')), '2020-01-02 · 每年')
    assert.equal(countdownText(byClass(card('相遇周年'), 'item__countdown')), '还有 2 天')
    actual.push(occurrence('相遇周年'), occurrence('闰日约定'))
    for (const { id, title } of entries.slice(2, -1)) {
      assert.equal(occurrence(title), '', title)
      assert.equal(copy(id), undefined, title)
    }
    const oldCopy = copy('annual')
    const beforeCopy = io.length
    assert.ok(oldCopy, '普通卡渲染复制本次日期入口')
    tap(page, oldCopy)
    clipboard.at(-1).complete?.(failure)
    assert.deepEqual(toasts, [failureToast], '本次日期仅收到失败 complete 时提示一次')
    tap(page, copy('annual'))
    const retry = clipboard.at(-1)
    retry.fail(failure)
    retry.complete?.(failure)
    assert.deepEqual(toasts, [failureToast, failureToast], '本次日期可重试，fail 后的失败 complete 不重复提示')
    tap(page, copy('same-name'))
    const lateReceipt = clipboard.at(-1)
    tap(page, copy('leap'))
    lateReceipt.complete?.(failure)
    lateReceipt.fail(failure)
    assert.deepEqual(copiedDates(), ['2027-01-02', '2027-01-02', '2027-01-06', '2027-02-28'])
    assert.equal(toasts.length, 2, '被新请求替换的旧失败回执无提示')
    generation++
    copy('annual')
    tap(page, oldCopy)
    clipboard.at(-1).complete?.(failure)
    assert.equal(clipboard.length, 4)
    assert.equal(toasts.length, 2, '旧会话的失败回执无提示')
    assert.deepEqual(io.slice(beforeCopy), [], '普通卡复制、重试和旧回执均不读写存储或云端')
    await tap(page, memoryEntry(page, 'annual'))
    assert.deepEqual(memoryDates, ['2020-01-02'])
    assert.equal(text(byClass(card('相遇周年'), 'day-memories__date')), '原始日期 2020-01-02')
    const beforeOriginalCopy = io.length
    const copyMemory = button(card('相遇周年'), '复制回看日期')
    tap(page, copyMemory)
    clipboard.at(-1).complete?.(failure)
    assert.deepEqual(toasts.slice(2), [failureToast], '原日回看仅收到失败 complete 时提示一次')
    tap(page, copyMemory)
    const memoryRetry = clipboard.at(-1)
    memoryRetry.complete?.(failure)
    memoryRetry.fail(failure)
    assert.deepEqual(toasts.slice(2), [failureToast, failureToast], '原日回看可重试，失败 complete 后的 fail 不重复提示')
    assert.deepEqual(copiedDates().slice(-2), ['原始日期 2020-01-02', '原始日期 2020-01-02'])
    tap(page, copyMemory)
    const hiddenMemory = clipboard.at(-1)
    tap(page, copy('annual'))
    const hiddenOccurrence = clipboard.at(-1)
    page.onHide()
    hiddenMemory.complete?.(failure)
    hiddenOccurrence.complete?.(failure)
    assert.equal(toasts.length, 4, '离页后的两条旧回执均无提示')
    assert.deepEqual(io.slice(beforeOriginalCopy), [], '复制原日、重试及离页回执均无额外存储或云端读写')
    tap(page, button(card('相遇周年'), '收起回忆'))

    for (const [day, countdown] of [['2027-01-02', '就是今天 ✦'], ['2027-01-03', '还有 364 天']]) {
      page.onHide()
      today = day
      await page.onShow()
      assert.equal(countdownText(byClass(card('相遇周年'), 'item__countdown')), countdown)
      const before = [clipboard.length, toasts.length, io.length]
      copy('annual') // Open the current menu so the old list revision reaches the copy guard.
      tap(page, oldCopy)
      lateReceipt.fail()
      assert.deepEqual([clipboard.length, toasts.length, io.length], before)
      tap(page, copy('annual'))
      assert.equal(clipboard.at(-1).data, day === '2027-01-02' ? '2027-01-02' : '2028-01-02')
      assert.equal(io.length, before[2])
      actual.push(occurrence('相遇周年'))
    }
    page.onHide()
    today = '2028-02-28'
    await page.onShow()
    assert.equal(countdownText(byClass(card('闰日约定'), 'item__countdown')), '就是明天 ✦')
    assert.equal(text(byClass(card('闰日约定'), 'item__countdown-today')), '就是明天 ✦')
    actual.push(occurrence('闰日约定'))
    const beforeLeapCopy = io.length
    tap(page, copy('leap'))
    assert.deepEqual(io.slice(beforeLeapCopy), [])
    assert.equal(clipboard.at(-1).data, '2028-02-29')
    assert.deepEqual(memoryDates, ['2020-01-02'])
    console.log(`第373轮 本次/原日剪贴板 ${JSON.stringify(copiedDates())}；复制额外云端/存储读写 0；旧事件及旧失败回执无副作用`)

    await tap(page, memoryEntry(page, 'annual'))
    const copyOriginal = button(card('相遇周年'), '复制回看日期')
    const copyOccurrence = () => copy('annual')
    const beforeOverlappingCopies = io.length
    const pairs = [
      [copyOriginal, copyOriginal],
      [copyOriginal, copyOccurrence],
      [copyOccurrence, copyOriginal],
    ]
    const lateToasts = pairs.map(([first, second]) => {
      const before = toasts.length
      tap(page, first === copyOccurrence ? first() : first)
      const oldRequest = clipboard.at(-1)
      tap(page, second === copyOccurrence ? second() : second)
      const newRequest = clipboard.at(-1)
      assert.notEqual(newRequest, oldRequest)
      assert.equal(newRequest.data, second === copyOriginal ? '原始日期 2020-01-02' : '2029-01-02')
      newRequest.complete({ errMsg: 'setClipboardData:ok' })
      oldRequest.fail(failure)
      oldRequest.complete(failure)
      return toasts.length - before
    })
    console.log(`第421轮 回看→回看、回看→本次、本次→回看：新复制成功后旧失败提示数 ${lateToasts.join('/')}`)
    assert.deepEqual(lateToasts, [0, 0, 0])
    const beforeCurrentFailure = toasts.length
    tap(page, copyOriginal)
    const currentRequest = clipboard.at(-1)
    currentRequest.complete(failure)
    currentRequest.fail(failure)
    assert.deepEqual(toasts.slice(beforeCurrentFailure), [failureToast])
    assert.deepEqual(io.slice(beforeOverlappingCopies), [], '连续复制和回执处理不额外读写存储或云端')

    today = '2026-12-31'
    await page.onShow()
    page.onNameLookupInput({ detail: { value: '相遇周年' } })
    const lookupRows = () => nodes(render(page.data)).filter(node => node.attr?.class === 'name-lookup__result')
    const lookupCopies = () => lookupRows().map(row => button(row, '复制本次日期'))
    const beforeLookup = io.length
    const beforeClipboard = clipboard.length
    const [annualCopy, secondCopy] = lookupCopies()
    console.log(`第441轮纪念日同名结果直接复制入口 ${lookupCopies().filter(Boolean).length}/2`)
    assert.ok(annualCopy && secondCopy, '两条同名结果均可在查找处一步复制本次日期')
    tap(page, secondCopy)
    clipboard.at(-1).fail(failure)
    assert.equal(toasts.at(-1), failureToast)
    tap(page, secondCopy)
    clipboard.at(-1).success?.({ errMsg: 'setClipboardData:ok' })
    tap(page, annualCopy)
    assert.deepEqual(copiedDates().slice(beforeClipboard), ['2027-01-06', '2027-01-06', '2027-01-02'])
    assert.equal(page.data.nameQuery, '相遇周年')
    assert.equal(page.data.nameMatchId, '')
    page.onNameLookupInput({ detail: { value: '闰日约定' } })
    tap(page, secondCopy)
    assert.equal(clipboard.length, beforeClipboard + 3, '换关键词后忽略旧结果按钮')
    tap(page, lookupCopies()[0])
    assert.equal(clipboard.at(-1).data, '2027-02-28')
    assert.deepEqual(io.slice(beforeLookup), [], '查找复制、失败重试和换词无额外读写')
    console.log('第441轮纪念日查找复制专项通过（1/1）：同名两条各一次点按，重试成功，查找保留，额外读写 0')
  } finally {
    page.onUnload()
  }
  console.log(`纪念日公历日期 ${actual.filter(Boolean).length}/${actual.length}，周年数 ${actual.filter(label => label.includes('周年')).length}/${actual.length}，原日回看查询 ${JSON.stringify(memoryDates)}`)
  assert.deepEqual(actual, [
    '本次 2027-01-02 · 周六 · 即将第 7 周年', '本次 2027-02-28 · 周日 · 即将第 3 周年', '本次 2027-01-02 · 周六 · 7 周年',
    '本次 2028-01-02 · 周日 · 即将第 8 周年', '本次 2028-02-29 · 周二 · 即将第 4 周年',
  ])
}

async function verifyOccurrenceHistory() {
  let today = '2026-12-31'
  let page
  let fail = true
  const reads = []
  const routes = []
  const contexts = []
  let failNavigation = false
  let historyItems
  let historyPageSize
  const scrolls = []
  const toasts = []
  const session = { openid: 'owner', coupleId: 'space', role: 'A' }
  const rows = [
    { id: 'leap', title: '闰日约定', date: '2024-02-29', yearly: true },
    { id: 'ordinary', title: '普通周年', date: '2024-02-28', yearly: true },
  ]
  vm.runInNewContext(source, {
    exports: {}, Page: value => { page = value }, setTimeout: () => 1, clearTimeout() {},
    wx: { pageScrollTo: options => scrolls.push(options), showToast: ({ title }) => toasts.push(title), navigateTo(options) {
      routes.push(options.url)
      if (failNavigation) {
        options.fail({ errMsg: 'navigateTo:fail fixture' })
        return
      }
      options.success({ eventChannel: { on() {}, emit(_name, value) { contexts.push(value) } } })
    } },
    require: id => ({
      '../../services/store': {
        getAnniversaryScope: () => 'test-scope',
        getCouple: () => ({ memberA: { nickname: ' 小琴 ' }, memberB: { nickname: ' ' } }),
        isAnniversaryDate: date => /^\d{4}-\d{2}-\d{2}$/.test(date) &&
          new Date(Date.parse(date) || 0).toISOString().slice(0, 10) === date,
      },
      './anniversary-store': { readAnniversaryListCache: () => null,
        readPendingAnniversaryAdd: () => null, readPendingAnniversaryEdit: () => null,
        listAnniversaries: async () => rows, cacheAnniversaryList: () => 1,
      },
      '../../services/cloud-api': { async callOurs(action, payload) {
        assert.equal(action, 'getOnThisDay')
        reads.push(payload.historyMonthDay)
        if (fail) throw new Error('合成首读失败')
        const monthDay = payload.historyMonthDay
        const items = historyItems ?? ['A', 'B', undefined].map((authorRole, index) => ({
          id: `${monthDay}-${index}`, momentDate: `2024-${monthDay}`, content: '一起看海', authorRole,
        }))
        if (!historyPageSize) return { date: today, historyMonthDay: monthDay, timelineVersion: 1, items }
        const offset = payload.cursor ? items.findIndex(item => item.id === payload.cursor.id) + 1 : 0
        const slice = items.slice(offset, offset + historyPageSize)
        const last = slice.at(-1)
        const nextCursor = last && offset + slice.length < items.length
          ? { id: last.id, momentDate: last.momentDate, createdAt: offset + slice.length } : null
        if (payload.cursor) assert.equal(payload.expectedTimelineVersion, 1)
        return { date: today, historyMonthDay: monthDay, timelineVersion: 1, items: slice, nextCursor }
      } },
      '../../services/session': { captureCoupleWriteSession: () => ({ ...session, getCurrent: () => session }) },
      '../../services/page-boot': { ensureCloudReady: async () => true },
      '../../services/date': { todayKey: () => today },
      '../../app': { getAppInstance: () => ({ waitBoot: async () => {} }) },
      '../../utils/haptics': { lightHaptic() {} }, '../../utils/curated-sheet': loadCuratedSheet({}),
    '../../utils/partner-note-hints': { readPartnerNoteHints: async () => [] },
      '../../services/theme': { getThemeStyle: () => '', syncTheme() {} },
    })[id] ?? {},
  })
  page.setData = (patch, done) => { Object.assign(page.data, patch); done?.() }
  const card = id => nodes(render(page.data)).find(node => node.attr?.id === `anniversary-card-${id}`)
  const find = label => label === '看本次同日回忆' ? cardMenuAction(page, 'leap', 'occurrence')
    : label === '往年同日' ? memoryEntry(page, 'leap', true) : button(card('leap'), label)
  const entries = () => nodes(card('leap')).filter(node => node.attr?.bindtap === 'onOpenDayMemory')
  const labels = () => entries().map(node => text(byClass(node, 'day-memories__author')))
  const partner = () => entries().find(node => text(byClass(node, 'day-memories__author')) === 'TA')
  try {
    await page.onShow()
    const occurrence = find('看本次同日回忆')
    assert.match(text(byClass(card('leap'), 'item__occurrence')), /2027-02-28/)
    assert.ok(find('往年同日'))
    console.log(`平年本次月日直达 ${Number(Boolean(occurrence))}/1`)
    assert.ok(occurrence)
    assert.equal(cardMenuAction(page, 'ordinary', 'occurrence'), undefined)
    await tap(page, find('看本次同日回忆'))
    assert.equal(page.data.dayMemories.status, 'error')
    fail = false
    const retry = nodes(card('leap')).find(node => node.attr?.bindtap === 'onRetryDayMemories')
    await tap(page, retry)
    assert.match(text(byClass(card('leap'), 'day-memories__date')), /本次同日 · 2 月 28 日/)
    const observed = []
    const verifyAuthorRoundTrip = async monthDay => {
      const before = labels()
      const target = partner()
      observed.push([monthDay, before])
      if (!target) return
      failNavigation = true
      await tap(page, target)
      assert.equal(toasts.at(-1), '未能打开回忆，请重试')
      assert.deepEqual(labels(), before)
      failNavigation = false
      await tap(page, partner())
      assert.deepEqual(routes.slice(-2), Array(2).fill(`/pages/moment-detail/moment-detail?id=${monthDay}-1&fromOnThisDay=1`))
      assert.equal(contexts.at(-1).historyMonthDay, monthDay)
      page.onHide()
      await page.onShow()
      assert.equal(page.data.dayMemories.selectedId, `${monthDay}-1`)
      assert.deepEqual(labels(), before)
      assert.match(text(partner()), /上次打开/)
    }
    await verifyAuthorRoundTrip('02-28')
    await tap(page, find('看本次同日回忆'))
    await tap(page, find('往年同日'))
    await verifyAuthorRoundTrip('02-29')
    console.log(`第431轮 本次同日／往年同日 ${JSON.stringify(observed)}，按 TA 命中的原文 ${contexts.length}/2`)
    assert.deepEqual(observed, [['02-28', ['小琴', 'TA', '']], ['02-29', ['小琴', 'TA', '']]])
    assert.deepEqual(reads, ['02-28', '02-28', '02-28', '02-29', '02-29'])
    page.onHide()
    today = '2028-02-28'
    await page.onShow()
    assert.equal(find('看本次同日回忆'), undefined)
    await tap(page, occurrence)
    assert.equal(reads.length, 5)
    console.log(`第378轮本次同日、失败重试、原文返页及原始同日 ${reads.join(' → ')}；仅使用历史读取`)

    const memory = (id, year, authorRole, monthDay = '02-29') => ({
      id, momentDate: `${year}-${monthDay}`, content: '一起看海', authorRole,
    })
    for (const removed of ['rescheduled', 'deleted']) {
      historyItems = [memory('self', 2024, 'A'), memory('partner', 2024, 'B')]
      const start = reads.length
      await tap(page, find('往年同日'))
      await tap(page, partner())
      const oldPartner = partner()
      page.onHide()
      historyItems = removed === 'rescheduled'
        ? [memory('self', 2024, 'A'), memory('partner', 2024, 'B', '03-01')]
        : [memory('self', 2024, 'A')]
      fail = removed === 'deleted'
      await page.onShow()
      const failedStatus = page.data.dayMemories.status
      const staleRoutes = routes.length
      await tap(page, oldPartner)
      assert.equal(routes.length, staleRoutes)
      if (fail) {
        assert.equal(failedStatus, 'error')
        assert.ok(partner()?.attr.disabled)
        fail = false
        await tap(page, nodes(card('leap')).find(node => node.attr?.bindtap === 'onRetryDayMemories'))
      }
      assert.deepEqual(labels(), ['小琴'])
      await tap(page, entries()[0])
      assert.match(routes.at(-1), /id=self&fromOnThisDay=1$/)
      console.log(`第432轮候选 ${removed} 回程=${failedStatus}，旧行可打开=${routes.length - staleRoutes - 1}，另一作者可打开=1，读=${reads.length - start}`)
      page.onHide()
      await page.onShow()
      await tap(page, find('收起回忆'))
    }

    historyItems = [memory('new-a', 2024, 'A'), memory('new-b', 2024, 'B'),
      memory('middle-a', 2020, 'A'), memory('middle-b', 2020, 'B'),
      memory('older-a', 2016, 'A'), memory('older-b', 2016, 'B')]
    const normalStart = reads.length
    await tap(page, find('往年同日'))
    const yearPicker = () => nodes(card('leap')).find(node => node.attr?.bindchange === 'onSelectMemoryYear')
    const pick = (control, index) => page[control.attr.bindchange]({
      currentTarget: { dataset: { revision: control.attr['data-revision'] } }, detail: { value: String(index) },
    })
    const picker = yearPicker()
    console.log(`第432轮产品 6 条／3 年，年份直达入口 ${Number(Boolean(picker))}/1`)
    if (process.argv.includes('--round432-baseline')) {
      assert.equal(picker, undefined)
      assert.equal(entries().findIndex(node => node.attr['data-id'] === 'older-b'), 5)
      return
    }
    assert.ok(picker)
    assert.equal(picker.tag, 'wx-picker')
    assert.equal(text(picker), '按年份跳转')
    assert.deepEqual(Array.from(page.data.dayMemories.years), [2024, 2020, 2016])
    const beforeJump = reads.length
    pick(picker, 2)
    assert.equal(scrolls.at(-1).selector, '#anniversary-memory-year-2016')
    assert.equal(nodes(card('leap')).find(node => node.attr?.id === 'anniversary-memory-year-2016').attr['data-id'], 'older-a')
    assert.equal(reads.length, beforeJump)
    const olderPartner = entries().find(node => node.attr['data-id'] === 'older-b')
    failNavigation = true
    await tap(page, olderPartner)
    assert.equal(toasts.at(-1), '未能打开回忆，请重试')
    failNavigation = false
    await tap(page, olderPartner)
    assert.match(routes.at(-1), /id=older-b&fromOnThisDay=1$/)
    page.onHide()
    await page.onShow()
    assert.match(text(entries().find(node => node.attr['data-id'] === 'older-b')), /上次打开/)
    const afterReturn = scrolls.length
    pick(picker, 1)
    assert.equal(scrolls.length, afterReturn, 'a previous picker revision cannot move the current panel')
    pick(yearPicker(), 1)
    assert.equal(scrolls.at(-1).selector, '#anniversary-memory-year-2020')
    await tap(page, entries().find(node => node.attr['data-id'] === 'middle-a'))
    assert.match(routes.at(-1), /id=middle-a&fromOnThisDay=1$/)
    assert.equal(reads.length - normalStart, 2, 'initial entry and return each read once, year jumps do not read')
    console.log('第432轮产品 2016→原文失败重试→返页→2020 原文，年份定位 2/2，额外读 0')
    page.onHide()
    await page.onShow()
    await tap(page, find('收起回忆'))
    historyPageSize = 3
    await tap(page, find('往年同日'))
    assert.equal(page.data.dayMemories.status, 'partial')
    assert.deepEqual(Array.from(page.data.dayMemories.years), [2024, 2020])
    const firstPagePicker = yearPicker()
    const beforeContinuation = reads.length
    await tap(page, find('加载更多同日回忆'))
    assert.deepEqual(Array.from(page.data.dayMemories.years), [2024, 2020, 2016])
    pick(firstPagePicker, 1)
    assert.equal(scrolls.at(-1).selector, '#anniversary-memory-year-2020')
    pick(yearPicker(), 2)
    assert.equal(scrolls.at(-1).selector, '#anniversary-memory-year-2016')
    assert.equal(reads.length - beforeContinuation, 1)
    console.log('第432轮分页只读一次，年份从 2 扩为 3，既有索引保持有效')
  } finally {
    page.onUnload()
  }
}

async function verifyAnniversaryEntryFocus(onlyRefreshRetry = false) {
  const day = '2026-02-20'
  const scope = '["fixture-user","fixture-space"]'
  const target = { id: 'focus/北海?&%#', title: '合成纪念日', date: '2020-02-20', yearly: true }
  const decoy = { ...target, id: 'decoy' }
  const rows = [decoy, target]
  const focus = { id: target.id, scope, day, occurrenceDate: day }
  const encode = (fields = {}) => encodeURIComponent(JSON.stringify({ ...focus, ...fields }))

  function mount({ query = encode(), cached = null, added = false } = {}) {
    let page
    const reads = []
    const scrolls = []
    const rendered = []
    const state = { scope, day, session: Symbol() }
    vm.runInNewContext(source, {
      exports: {}, Page: options => { page = options }, Error, setTimeout: () => 1, clearTimeout() {},
      require: id => ({
        '../../services/store': {
          getAnniversaryScope: () => state.scope,
          isAnniversaryDate: value => /^\d{4}-\d{2}-\d{2}$/.test(value),
          listMomentsPage: () => assert.fail('入口定位不应读取回忆'),
        },
        './anniversary-store': {
          readAnniversaryListCache: () => cached && { list: cached, updatedAt: 1 },
          readPendingAnniversaryAdd: () => null, readPendingAnniversaryEdit: () => null,
          cacheAnniversaryList: () => 2,
          listAnniversaries: () => new Promise((resolve, reject) => reads.push({ resolve, reject })),
        },
        '../../services/session': { captureCoupleWriteSession: () => {
          const session = state.session
          return { getCurrent: () => session === state.session }
        } },
        '../../services/page-boot': { ensureCloudReady: async () => true },
        '../../services/date': { todayKey: () => state.day },
        '../../app': { getAppInstance: () => ({ waitBoot: async () => {} }) },
        '../../utils/haptics': { lightHaptic() {} }, '../../utils/curated-sheet': loadCuratedSheet({}),
    '../../utils/partner-note-hints': { readPartnerNoteHints: async () => [] },
    '../../services/theme': { getThemeStyle: () => '', syncTheme() {} },
      })[id] ?? {},
      wx: { pageScrollTo: options => scrolls.push({ ...options }), stopPullDownRefresh() {} },
    })
    page.setData = (patch, callback) => {
      Object.assign(page.data, patch)
      if (callback) rendered.push(callback)
    }
    const tree = () => render(page.data)
    const cardId = id => nodes(tree()).find(node => isCard(node) &&
      nodes(node).some(child => child.attr?.bindtap === 'onShowDayMemories' && child.attr['data-id'] === id))?.attr.id
    page.onLoad(typeof query === 'object' ? query : query ? { focus: query } : {})
    const show = async () => {
      const pending = page.onShow()
      await new Promise(resolve => setImmediate(resolve))
      if (added) page.setData({ addedAnniversaryId: target.id })
      return { pending }
    }
    const flush = () => rendered.splice(0).forEach(callback => callback())
    return { page, reads, scrolls, flush, show, state, tree, cardId }
  }

  async function verifyRefreshRetry() {
    const run = mount({ query: '', cached: rows })
    const { page, reads, tree } = run
    const retry = () => button(tree(), '重试刷新')
    try {
      const { pending } = await run.show()
      reads[0].reject(new Error('合成首次刷新失败'))
      await pending
      const old = retry()
      const recovery = tap(page, old)
      await new Promise(resolve => setImmediate(resolve))
      reads[1].resolve(rows)
      await recovery
      assert.equal(retry(), undefined)
      const refresh = page.onPullDownRefresh()
      await new Promise(resolve => setImmediate(resolve))
      reads[2].reject(new Error('合成第二次刷新失败'))
      await refresh
      assert.equal(page.data.loadError, '合成第二次刷新失败')
      const current = retry()
      const unexpected = tap(page, old)
      await new Promise(resolve => setImmediate(resolve))
      const extraReads = reads.length - 3
      if (extraReads) reads[3].reject(new Error('合成旧事件触发的读取'))
      await unexpected
      const retrying = tap(page, retry())
      await new Promise(resolve => setImmediate(resolve))
      reads.at(-1).resolve(rows)
      await retrying
      assert.equal(page.data.loadError, '')
      assert.ok(run.cardId(target.id))
      console.log(`第388轮纪念日旧重试额外读取 ${extraReads}，当前重试读取 ${reads.length - 3 - extraReads}，成功后恢复列表`)
      assert.equal(extraReads, 0)
      assert.ok(current)
    } finally {
      page.onUnload()
    }
  }

  if (onlyRefreshRetry) return verifyRefreshRetry()
  const checks = [
    ['未来纪念日按年轮日期和标题定位、高亮，首页 focus 同样适用', async () => {
      const css = fs.readFileSync(path.join(__dirname, '../miniprogram/subpages/anniversaries/anniversaries.wxss'), 'utf8')
      assert.match(css, /\.head__title[^}]*font-size: 50rpx/)
      const date = '2026-02-23'
      for (const query of [{ date, title: encodeURIComponent(target.title) }, encode({ occurrenceDate: date })]) {
        const run = mount({ query })
        const { pending } = await run.show()
        run.reads[0].resolve([decoy, { ...target, date, yearly: false }])
        await pending
        run.flush()
        assert.equal(run.page.data.focusedCard, target.id)
        assert.deepEqual(run.scrolls, [{ selector: '#' + run.cardId(target.id), duration: 320 }])
        assert.ok(nodes(run.tree()).some(node => node.attr?.class?.includes('item--focused')))
        run.page.onHide()
        assert.equal(run.page.data.focusedCard, '')
        run.page.onUnload()
      }
    }],
    ['旧刷新按钮不能重试后续失败', verifyRefreshRetry],
    ['仅在新列表渲染后定位一次，返页和下拉不重放', async () => {
      const run = mount({ query: JSON.stringify(focus), cached: rows, added: true })
      const { pending } = await run.show()
      assert.equal(run.cardId(target.id), 'anniversary-just-added')
      assert.deepEqual(run.scrolls, [], '缓存已有目标也等正常列表读取')
      assert.equal(run.reads.length, 1)
      run.reads[0].resolve(rows)
      await pending
      assert.deepEqual(run.scrolls, [], '等渲染回调再滚动')
      run.flush()
      assert.deepEqual(run.scrolls, [{ selector: `#${run.cardId(target.id)}`, duration: 0 }])
      assert.equal(run.page.data.nameQuery, '')
      assert.equal(run.page.data.nameMatchId, '')
      run.page.onHide()
      const returned = await run.show()
      run.reads[1].resolve(rows)
      await returned.pending
      const pulled = run.page.onPullDownRefresh()
      await new Promise(resolve => setImmediate(resolve))
      run.reads[2].resolve(rows)
      await pulled
      run.flush()
      assert.equal(run.scrolls.length, 1)
      assert.equal(run.reads.length, 3)
      run.page.onUnload()
    }],
    ['下拉接手在途及待渲染的刷新', async () => {
      for (const oldResponseReady of [false, true]) {
        const run = mount()
        const first = await run.show()
        if (oldResponseReady) {
          run.reads[0].resolve(rows)
          await first.pending
        }
        const second = run.page.onPullDownRefresh()
        await new Promise(resolve => setImmediate(resolve))
        if (!oldResponseReady) run.reads[0].resolve([])
        await first.pending
        run.flush()
        assert.deepEqual(run.scrolls, [])
        run.reads[1].resolve(rows)
        await second
        run.flush()
        assert.deepEqual(run.scrolls, [{ selector: `#${run.cardId(target.id)}`, duration: 0 }])
        assert.equal(run.reads.length, 2)
        run.page.onUnload()
      }
    }],
    ...[
      ['普通入口', { query: '' }],
      ['损坏参数', { query: '%ZZ' }],
      ['错空间同 ID', { query: encode({ scope: 'other' }) }],
      ['空列表', {}, [], null],
      ['目标已删除', { cached: rows }, [decoy]],
      ['同日改期', {}, [decoy, { ...target, date: '2020-02-24' }]],
      ['跨日回包', {}, rows, run => { run.state.day = '2026-02-21' }],
      ['跨日渲染', {}, rows, null, run => { run.state.day = '2026-02-21' }],
      ['回包前换空间', {}, rows, run => { run.state.scope = 'other'; run.state.session = Symbol() }],
      ['渲染前同空间切出再切回', {}, rows, null, run => { run.state.session = Symbol() }],
      ['读取失败仍显示缓存', { cached: rows }, new Error('合成列表失败')],
      ['等渲染时用户已经滚动', {}, rows, null, run => run.page.onPageScroll({ scrollTop: 30 })],
      ['等渲染时页面隐藏', {}, rows, null, run => run.page.onHide()],
    ].map(([label, options, response = rows, beforeRead, beforeRender]) => [label, async () => {
      const run = mount(options)
      const { pending } = await run.show()
      beforeRead?.(run)
      if (response instanceof Error) run.reads[0].reject(response)
      else run.reads[0].resolve(response)
      await pending
      beforeRender?.(run)
      run.flush()
      assert.deepEqual(run.scrolls, [])
      if (label === '空列表') assert.equal(byClass(run.tree(), 'anniversary-empty')?.attr.title, '还没有纪念日')
      if (response instanceof Error) {
        assert.ok(run.cardId(target.id))
        assert.ok(button(run.tree(), '重试刷新'))
      }
      run.state.day = day
      run.state.scope = scope
      const refreshed = response instanceof Error ? tap(run.page, button(run.tree(), '重试刷新')) : run.page.onShow()
      await new Promise(resolve => setImmediate(resolve))
      run.reads[1].resolve(rows)
      await refreshed
      run.flush()
      assert.deepEqual(run.scrolls, [], '后续成功刷新保持普通列表')
      assert.ok(run.cardId(target.id))
      assert.equal(run.reads.length, 2)
      run.page.onUnload()
    }]),
  ]
  for (const [label, check] of checks) {
    await check()
    console.log(`PASS #round271 ${label}`)
  }
  console.log(`第271轮纪念日入口定位 ${checks.length}/${checks.length} 通过`)
}

async function verifyUpcomingAnniversaryHistory() {
  const businessDay = new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 10)
  const year = Number(businessDay.slice(0, 4))
  const monthDay = businessDay.slice(5) < '12-31' ? '12-31' : '01-02'
  const original = `${year - 10}-${monthDay}`
  const anniversary = { id: 'annual', date: original, title: '年度纪念日', yearly: true }
  const voice = { fileID: 'cloud://fixture/history-voice.mp3', duration: 3 }
  const rows = [
    ...Array.from({ length: 9 }, (_, index) => post(`history-${index}`, 30, 121, {
      momentDate: `${year - 1 - index}-${monthDay}`, content: index === 0 ? '' : `往年回忆 ${index}`,
      ...(index < 2 ? { voices: [voice] } : index === 2 ? { voices: [{ fileID: '  ' }] } : {}),
      ...(index === 1 ? { videos: ['cloud://fixture/history-video.mp4'] } : {}),
    })),
    post('original', 30, 121, { momentDate: original, content: '原始日期原文' }),
    post('this-year', 30, 121, { momentDate: `${year}-${monthDay}` }),
    post('wrong-day', 30, 121, { momentDate: `${year - 1}-${businessDay.slice(5)}` }),
    post('foreign', 30, 121, { momentDate: original, coupleId: 'other' }),
    post('system', 30, 121, { momentDate: original, kind: 'system' }),
  ]
  const aggregate = {
    operators: new Proxy({}, { get: () => () => undefined }),
    create(_name, source, queries, matches) {
      let selected = source
      return {
        match(where) { selected = selected.filter(row => matches(row, where)); return this },
        sort() { selected.sort((a, b) => b.momentDate.localeCompare(a.momentDate)); return this },
        limit(size) { selected = selected.slice(0, size); return this },
        project(spec) {
          selected = selected.map(({ _id, momentDate, createdAt, content, videos }) => ({
            _id, momentDate, createdAt, content, live: false, video: Boolean(videos?.length),
            ...(Object.hasOwn(spec, 'hasVoice') && ['history-0', 'history-1'].includes(_id) ? { hasVoice: true } : {}),
          }))
          return this
        },
        async end() { return { list: selected } },
      }
    },
  }
  for (const previous of process.env.OURS_PREVIOUS_CLOUD_REF ? [false, true] : [false]) {
    const sourceText = previous ? execFileSync('git', ['show',
      `${process.env.OURS_PREVIOUS_CLOUD_REF}:cloudfunctions/ours/index.js`], { cwd: path.join(__dirname, '..'), encoding: 'utf8' }) : undefined
    const cloud = loadCloud(rows, [], { sourceText, aggregate, momentQueryVersion: 1 })
    const session = { openid: 'owner', coupleId: 'space', role: 'A' }
    const reads = [], navigation = [], events = []
    const api = { async callOurs(action, payload) {
      reads.push({ action, ...structuredClone(payload) })
      return cloud.call(action, payload)
    } }
    const store = {}
    vm.runInNewContext(ts.transpileModule(fs.readFileSync(path.join(__dirname, '../miniprogram/services/store.ts'), 'utf8'), {
      compilerOptions: { module: ts.ModuleKind.CommonJS },
    }).outputText, { exports: store, require: id => ({
      './session': { coupleId: () => 'space', getSession: () => session }, './cloud-api': api, './date': { todayKey: () => businessDay },
    })[id] ?? {} })
    let page
    const scope = () => '["owner","space"]'
    const channel = new EventEmitter()
    channel.on('onThisDayContext', value => events.push(structuredClone(value)))
    vm.runInNewContext(source, { exports: {}, Page: value => { page = value }, require: id => ({
      '../../services/store': { ...store, getAnniversaryScope: scope,
      },
      './anniversary-store': { listAnniversaries: async () => [anniversary],
        cacheAnniversaryList: () => 1, readAnniversaryListCache: () => null, readPendingAnniversaryAdd: () => null,
        readPendingAnniversaryEdit: () => null,
      },
      '../../services/session': { captureCoupleWriteSession: () => ({ coupleId: 'space', getCurrent: () => session }) },
      '../../services/cloud-api': api, '../../services/date': { todayKey: () => businessDay },
      '../../services/page-boot': { ensureCloudReady: async () => true },
      '../../app': { getAppInstance: () => ({ waitBoot: async () => {} }) },
      '../../utils/haptics': { lightHaptic() {} }, '../../utils/curated-sheet': loadCuratedSheet({}),
    '../../utils/partner-note-hints': { readPartnerNoteHints: async () => [] },
      '../../services/theme': { getThemeStyle: () => '', syncTheme() {} },
    })[id], setTimeout: () => 1, clearTimeout() {}, wx: { navigateTo(options) {
      navigation.push(options.url)
      options.success({ eventChannel: channel })
    } } })
    page.setData = (patch, done) => { Object.assign(page.data, patch); done?.() }
    await page.onShow()
    const tree = () => render(page.data)
    const entries = () => nodes(tree()).filter(node => node.attr?.bindtap === 'onOpenDayMemory')
    assert.ok(page.data.list[0].daysLeft > 0)
    assert.deepEqual(reads, [])
    await tap(page, memoryEntry(page, anniversary.id, true))
    assert.equal(reads[0].historyMonthDay, monthDay)
    assert.equal(reads[0].date, businessDay)
    assert.deepEqual(entries().map(node => node.attr['data-id']), Array.from({ length: 8 }, (_, i) => `history-${i}`))
    assert.match(text(entries()[0]), /语音/)
    assert.match(text(entries()[1]), /视频 · 语音.*往年回忆 1/)
    assert.doesNotMatch(text(entries()[2]), /语音/)
    assert.doesNotMatch(JSON.stringify(page.data.dayMemories.entries), /history-voice[.]mp3/)
    await tap(page, button(tree(), '加载更多同日回忆'))
    assert.deepEqual(entries().map(node => node.attr['data-id']), [...Array.from({ length: 9 }, (_, i) => `history-${i}`), 'original'])
    assert.equal(reads.filter(read => read.action === 'getOnThisDay').length, previous ? 1 : 2)
    assert.equal(reads.some(read => read.action === 'listMoments'), previous)
    tap(page, entries()[0])
    assert.match(navigation.at(-1), /id=history-0&fromOnThisDay=1$/)
    assert.equal(events[0].historyMonthDay, monthDay)
    const detail = mountDetail({ moments: rows, getAnniversaryScope: scope, eventChannel: channel, openid: session.openid })
    await detail.detail.onLoad({ id: 'history-0', fromOnThisDay: '1' })
    channel.emit('onThisDayContext', events[0])
    assert.equal(detail.detail.data.navTotal, 10)
    await tap(detail.detail, detail.control('onTapNext'))
    assert.equal(detail.detail.data.item.id, 'history-1')
    detail.detail.onUnload()
    page.onHide()
    await page.onShow()
    await tap(page, memoryEntry(page, anniversary.id))
    assert.match(text(byClass(tree(), 'day-memories')), new RegExp(`原始日期 ${original}.*原始日期原文`))
    tap(page, entries()[0])
    assert.match(navigation.at(-1), /id=original&fromAnniversary=1$/)
    console.log(`T5:B1 年度纪念日前查、续页、原始日期入口通过 · ${previous ? '旧云' : '当前云'}`)
  }
}

async function verifyRomanticMilestone() {
  const datePath = path.join(__dirname, '../miniprogram/services/date.ts')
  const dateModule = { exports: {} }
  const dateSource = ts.transpileModule(fs.readFileSync(datePath, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS },
  }).outputText
  vm.runInNewContext(dateSource, dateModule, { filename: datePath })
  const { daysBetween, todayKey } = dateModule.exports
  let now = new Date('2026-04-09T15:59:59Z')
  let startDate = '2026-01-01'
  const scope = '["owner","space"]'
  const toasts = []
  let page
  let writes = 0
  let lazyError, timerId = 0, resumeGift
  const timers = new Map(), loading = []
  const wx = { showToast: toast => toasts.push(toast.title),
    onLazyLoadError: callback => { lazyError = callback }, offLazyLoadError: () => { lazyError = undefined },
    showLoading: () => loading.push('show'), hideLoading: () => loading.push('hide'),
  }
  const sheet = loadCuratedSheet(wx, {
    setTimeout(callback, delay) { timers.set(++timerId, { callback, delay }); return timerId },
    clearTimeout: key => timers.delete(key),
  })
  const unexpectedWrite = () => { writes++; throw new Error('预填不应写入数据') }
  const modules = {
    '../../services/store': {
      getCouple: () => ({ startDate }), getAnniversaryScope: () => scope,
      isAnniversaryDate: value => typeof value === 'string' && daysBetween(value, '2026-01-01') > 0,
    },
    './anniversary-store': { addAnniversary: unexpectedWrite, persistPendingAnniversaryAdd: unexpectedWrite },
    '../../services/date': { daysBetween, todayKey: () => todayKey(now) },
    '../../services/theme': { getThemeStyle: () => '' },
    '../../services/session': { captureCoupleWriteSession: () => ({ getCurrent: () => ({}) }) },
    '../../utils/haptics': { lightHaptic() {} }, '../../utils/curated-sheet': loadCuratedSheet({}),
    '../../utils/partner-note-hints': { readPartnerNoteHints: () => new Promise(resolve => { resumeGift = resolve }) },
  }
  modules['../../utils/curated-sheet'] = sheet
  const context = vm.createContext({
    exports: {}, require: id => modules[id] ?? {}, Page: value => { page = value },
    wx: { ...wx, setStorageSync: unexpectedWrite },
  })
  vm.runInContext(source, context, { filename: `${pagePath}.ts` })
  Object.assign(page, { scope, setData(patch) { Object.assign(this.data, patch) } })
  page.data.loading = false
  const relationshipDayDate = context.relationshipDayDate
  assert.equal(relationshipDayDate(startDate, 1), startDate)
  assert.equal(daysBetween(startDate, relationshipDayDate(startDate, 1)), 1)
  assert.equal(relationshipDayDate(startDate, 100), '2026-04-10')
  assert.equal(daysBetween(startDate, '2026-04-10'), 100)
  assert.equal(relationshipDayDate('2024-01-01', 100), '2024-04-09')
  assert.equal(daysBetween('2024-01-01', '2024-04-09'), 100)
  assert.equal(relationshipDayDate('2024-12-31', 100), '2025-04-09')
  assert.equal(daysBetween('2024-12-31', '2025-04-09'), 100)
  const next = context.nextRomanticMilestone
  assert.equal(next(startDate, relationshipDayDate(startDate, 3650), []).day, 3650)
  assert.equal(next(startDate, relationshipDayDate(startDate, 3651), []).day, 4000)
  assert.equal(next(startDate, relationshipDayDate(startDate, 4000), []).daysLeft, 0)
  assert.equal(next(startDate, relationshipDayDate(startDate, 4001), []).day, 4500)
  assert.equal(next('2026-04-20', '2026-04-09', []).daysLeft, 110)

  const view = () => render(page.data)
  const label = () => text(byClass(view(), 'romantic-milestone__label'))
  page.renderList([])
  assert.equal(label(), '距离在一起第 100 天还有 1 天 · 2026.04.10')
  now = new Date('2026-04-09T16:00:00Z')
  page.renderList([])
  assert.equal(label(), '今天是在一起第 100 天 ✦')
  const record = { id: 'already', title: '同一天已有活动', date: '2026-04-10', yearly: true }
  page.renderList([record])
  assert.equal(byClass(view(), 'romantic-milestone__saved'), undefined, '同日其他事项不能冒充里程碑')
  assert.ok(button(view(), '收入纪念日'))
  page.renderList([{ ...record, title: '携手满 100 天' }])
  assert.equal(text(byClass(view(), 'romantic-milestone__saved')), '已收入纪念日 ✓')
  assert.equal(button(view(), '收入纪念日'), undefined)
  page.onAddRomanticMilestone({ currentTarget: { dataset: { date: record.date } } })
  assert.equal(page.data.showAdd, false)

  page.renderList([{ ...record, date: '2025-04-10' }])
  tap(page, button(view(), '收入纪念日'))
  assert.equal(page.data.showAdd, true)
  assert.equal(page.data.milestoneDrawerOpen, true)
  assert.equal(page.data.titleDraft, '在一起第 100 天')
  assert.equal(page.data.dateDraft, '2026-04-10')
  assert.equal(page.data.addDateFixed, true)
  assert.equal(page.data.yearlyDraft, false)
  assert.ok(nodes(view()).some(node => node.tag === 'wx-bottom-sheet' && node.attr?.title === '添加纪念日'))
  assert.equal(button(view(), '保存').attr.bindtap, 'onSubmitAdd')
  page.onCloseMilestoneDrawer()
  assert.equal(page.data.showAdd, false)
  assert.deepEqual([page.data.titleDraft, page.data.dateDraft, page.data.addDateFixed, page.data.yearlyDraft], ['', '', false, true])
  tap(page, button(view(), '收入纪念日'))
  page.data.titleDraft = '手改后的纪念日'
  page.onCloseMilestoneDrawer()
  assert.equal(page.data.titleDraft, '手改后的纪念日')
  page.onToggleAdd()
  tap(page, button(view(), '舍弃草稿'))
  assert.deepEqual([page.data.titleDraft, page.data.dateDraft, page.data.addDateFixed, page.data.yearlyDraft], ['', '', false, true])
  page.data.titleDraft = '保留现有草稿'
  tap(page, button(view(), '收入纪念日'))
  assert.equal(page.data.titleDraft, '保留现有草稿')
  assert.equal(page.data.showAdd, false)
  assert.deepEqual(toasts, ['先完成当前的纪念日草稿'])
  assert.equal(writes, 0)

  const cardConfig = JSON.parse(fs.readFileSync(path.join(__dirname, '../miniprogram/subpages/anniversaries/anniversaries.json'), 'utf8'))
  assert.equal(cardConfig.componentPlaceholder['postcard-sheet'], 'view')
  const cardButtons = () => nodes(view()).filter(node => node.attr?.bindtap === 'openAnniversaryCard')
  tap(page, cardButtons()[0])
  const first = page.data.anniversaryCardAttempt
  assert.equal(page.data.anniversaryCard.title, '在一起第 100 天')
  lazyError({ type: 'subpackage', subpackage: ['curated'] })
  assert.equal(page.data.anniversaryCard, null)
  tap(page, cardButtons()[0])
  const second = page.data.anniversaryCardAttempt
  page.onAnniversaryCardReady({ detail: { attempt: first } })
  for (const delay of [250, 8000]) [...timers.values()].find(timer => timer.delay === delay).callback()
  assert.ok(second > first)
  assert.deepEqual(loading, ['show', 'hide'])
  assert.equal(page.data.anniversaryCard, null)
  page.renderList([{ ...record, date: '2026-04-24', yearly: false }])
  resumeGift(['戒圈 11 号'])
  await Promise.resolve()
  assert.match(text(view()), /关于 TA 的小抄.*戒圈 11 号/)
  tap(page, cardButtons().find(node => node.attr['data-id'] === record.id))
  const third = page.data.anniversaryCardAttempt
  assert.equal(page.data.anniversaryCard.date, '2026-04-24')
  page.onAnniversaryCardReady({ detail: { attempt: third } })
  assert.equal(timers.size, 0)
  page.closeAnniversaryCard()
  page.renderList([{ ...record, date: '2026-04-25', yearly: false }])
  assert.deepEqual(Array.from(page.data.giftHints), [])

  now = new Date('2026-04-10T16:00:00Z')
  page.renderList([])
  assert.equal(page.data.romanticMilestone.day, 200)
  for (startDate of ['', '2026-02-30']) {
    page.renderList([])
    assert.equal(byClass(view(), 'romantic-milestone'), undefined)
  }
  console.log('PASS: 里程碑按首页口径计算，覆盖闰年、跨年、当天命中、同日去重和零写入预填')
}

async function main() {
  await verifyRomanticMilestone()
  await verifyUpcomingAnniversaryHistory()
  await verifyAnniversaryEntryFocus()
  verifyAnniversaryBrowseGroups()
  verifyAnniversaryGroupJumps()
  await verifyAnniversaryGroupReturn()
  await verifyAnniversaryNameLookup()
  await verifyAnniversaryNameLookup(351)
  await verifyAnniversaryNameLookup(354)
  await verifyNameMatchHistory()
  verifyUpcomingWeekSummary()
  await verifyAnniversaryOccurrenceDates()
  await verifyOccurrenceHistory()
  assert.ok(markup.indexOf('bindtap="onToggleAdd"') < markup.indexOf('class="list"'))
  assert.match(markup, /<bottom-sheet visible="{{true}}" title="{{activeMenuItem.title}}"/)
  assert.match(markup, /data-action="edit"[\s\S]*?disabled="{{editDisabled}}" bindtap="onCardMenuAction"/)
  assert.match(markup, /aria-label="纪念日名称"/)
  assert.doesNotMatch(markup, /当前不发送微信到期通知/)
  assert.match(markup, /wx:if="{{editingMissing}}"[\s\S]*?user-select="{{true}}"[\s\S]*?bindtap="onCancelEdit"/)
  await verify([])
  await verify([{ id: 'old', title: '旧纪念日', date: '2026-11-19', daysLeft: 1 }])
  await verifyDayMemoryNavigation(9)
  await verifyDayMemoryNavigation(167)
  await verifyDayMemoryNavigation(428)
  await verifyDayMemories()
  await verifyBackdatedRecapToAnniversary()
  await verifyBackdatedRecapToAnniversary(true)
  await verifyDayMemoryDateBackfill()
  await verifyAnniversaryHistory()
  await verifyMemoryDetailReturn()
  await verifyMemoryDetailReturn(176)
  await verifyAnniversaryHistory(179)
  await verifyAnniversaryHistory(225)
  await verifyAnniversaryHistory(235)
  await verifyAnniversaryHistory(255)
  await verifyAnniversaryHistory(281)
  await verifyAnniversaryHistory(374)
  await verifyAnniversaryHistory(286)
  await verifyAnniversaryHistory(286, true)
  await verifyAnniversaryHistory(293)
  await verifyMemoryDetailReturn(184)
  await verifyMemoryDetailReturn(189)
  await verifyMemoryDetailReturn(194)
  await verifyMemoryDetailReturn(199)
  await verifyMemoryDetailReturn(308)
  await verifyMemoryDetailReturn(344)
  console.log('纪念日页面回归通过（编译 WXML：月回顾补记原日与下拉回访、24 个下拉交错、原始日期快照、跨午夜重查、弱网翻页和改日返回、旧云兼容、日期回填、删除名称）')
}

// Run `node scripts/verify-anniversaries-page.cjs --name-lookup-layout-fixture | ego-browser nodejs` locally.
// Use --edit-layout-fixture for editing, an existing TaskSpace ID to repeat, or --measure-only for raw results.
// The fixture uses compiled page markup and styles with classic WebView button defaults.
function printLayoutFixture(lookupLayout) {
  const root = path.resolve(__dirname, '../miniprogram')
  const styleCompiler = process.env.WXSS_COMPILER || path.join(path.dirname(compiler),
    process.platform === 'win32' ? 'wcsc.exe' : 'wcsc')
  const css = ['app.wxss', 'subpages/anniversaries/anniversaries.wxss'].map(file =>
    execFileSync(styleCompiler, ['-lc', file], { cwd: root, encoding: 'utf8' }),
  ).join('\n').replaceAll('%%HERESUFFIX%%', '')
  const escape = value => String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('"', '&quot;')
  const html = node => {
    if (typeof node === 'string') return escape(node)
    const attr = node.attr ?? {}
    const tag = node.tag === 'wx-page' ? 'main' : node.tag
    return `<${tag} class="${escape(attr.class || '')}" data-tap="${escape(attr.bindtap || '')}"` +
      `${attr.disabled ? ' disabled' : ''}>${escape(tag === 'wx-textarea' ? attr.value || '' : '')}` +
      `${(node.children ?? []).map(html).join('')}</${tag}>`
  }
  const cases = [
    ['列表更多操作', {}, ['onOpenCardMenu']],
    ['普通编辑', { editingId: 'test' }, ['onSubmitEdit', 'onCancelEdit']],
    ['待确认', { editingId: 'test', editPending: 'once' }, ['onConfirmEdit', 'onRestartEdit', 'onCancelEdit']],
    ['刷新重编', { editingId: 'test', editRestart: true }, ['onRestartEdit', 'onCancelEdit']],
    ['草稿重试', { editingId: 'test', editPending: 'once', editStorageRetry: true }, ['onRetryEditStorage', 'onCancelEdit']],
    ['普通编辑草稿重试', { editingId: 'test', editStorageRetry: true }, ['onRetryEditStorage', 'onSubmitEdit', 'onCancelEdit']],
    ['对方已更新', { editingId: 'test', editConflict: '对方更新了这条纪念日。' }, ['onContinueEdit', 'onCancelEdit']],
    ['当前值读取失败', { editingId: 'test', editConflict: '对方更新了这条纪念日。', editCurrent: null, loadError: '网络断开' }, ['onRetryRefresh', 'onCancelEdit']],
    ['列表刷新失败', { editingId: 'test', loadError: '网络断开' }, ['onRetryRefresh', 'onSubmitEdit', 'onCancelEdit']],
    ['对方已删除', { editingId: 'test', empty: true, editingMissing: true, editPending: 'once' }, ['onConfirmEdit', 'onCancelEdit']],
    ['关闭已删除草稿', { editingId: 'test', empty: true, editingMissing: true }, ['onCancelEdit']],
  ]
  const fixtures = []
  const styles = {}
  for (const width of [320, 375]) {
    for (const scale of [1, 1.5, 2]) {
      const size = rpx => Math.max(1, Math.floor(Number(rpx) * width / 750))
      styles[`${width}/${scale}`] = css.replace(/(font-size|--fs-body):\s*%%\?(\d+)rpx\?%%/g,
        (_, property, rpx) => `${property}: ${size(rpx) * scale}px`)
        .replace(/%%\?(\d+)rpx\?%%/g, (_, rpx) => `${size(rpx)}px`)
    }
  }
  const examples = [['普通', '相遇'], ['长中文', '我们一起看过的日出和走过的每一条小路'.repeat(5)],
    ['无空格', 'AnniversaryWithoutSpaces0123456789'.repeat(4)]]
  for (const [name, title] of examples) {
    const item = { id: 'test', title, date: '2026-11-20', yearly: true }
    const lookupCases = [['同名查找', {
      nameQuery: title,
      nameMatches: [{ ...item, canOpenMemories: true, label: '还有 1 天', occurrenceLabel: '本次 2027-11-20 · 周六 · 1 周年' }],
    }, ['onJumpToNameMatch', 'onOpenNameMatchMemories']]]
    for (const [state, overrides, expected] of lookupLayout ? lookupCases : cases) {
      const tree = render({ list: [item], dateDraft: item.date, yearlyDraft: true, titleDraft: title,
        repeatOptions: ['每年', '一次性'], editCurrent: { ...item, title: title + '更新' }, ...overrides })
      const handlers = nodes(tree).filter(node => node.tag === 'wx-button' && !node.attr.disabled)
        .map(node => node.attr.bindtap)
      for (const handler of expected) assert.ok(handlers.includes(handler), `${state}: missing ${handler}`)
      fixtures.push({ name, state, expected, html: html(tree) })
    }
  }
  const id = process.argv.slice(3).find(arg => /^\d+$/.test(arg))
  const space = id ? Number(id) : lookupLayout ? 'Ours 纪念日查找小屏' : 'Ours 纪念日编辑 CSS 几何'
  console.log(`const task = await taskSpace(${JSON.stringify(space)});
const page = task.page('p1');
await page.goto('about:blank');
const rows = await page.evaluate(${measureEditLayout}, ${JSON.stringify({ fixtures, styles })});
${process.argv.includes('--measure-only') ? 'console.log(JSON.stringify({ spaceId: task.spaceId, rows }));' : `
const failures = rows.filter(([, , , , overflow, clippedNames, controls]) => overflow || clippedNames ||
  controls.some(([, , width, height, , clipped, hit]) => width < 44 || height < 44 || clipped || !hit));
console.log(JSON.stringify({ spaceId: task.spaceId, cases: rows.length, controls: rows.reduce((n, row) => n + row[6].length, 0), failures }));
if (failures.length) throw new Error('纪念日编辑布局存在溢出、裁切或点击区域不足');`}`)
}

async function measureEditLayout({ fixtures, styles }) {
  const results = []
  const combinations = Object.entries(styles).flatMap(([size, style]) =>
    fixtures.map(fixture => ({ ...fixture, size, style })))
  for (const fixture of combinations) {
    const [width, scale] = fixture.size.split('/').map(Number)
    const frame = document.createElement('iframe')
    frame.style.cssText = `width:${width}px;height:568px;border:0;display:block`
    // The native auto-height textarea is represented by a wrapping block. The fixture measures the rendered buttons.
    const defaults = `html,body{margin:0;scrollbar-width:none}main,wx-view,wx-picker,wx-textarea{display:block}
      wx-textarea{overflow-wrap:anywhere;white-space:pre-wrap}
      wx-button{display:block;box-sizing:border-box;overflow:hidden;line-height:2.55555556;
        margin-left:auto;margin-right:auto;padding:0 14px;position:relative;text-align:center}`
    frame.srcdoc = `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><style>${defaults}${fixture.style}</style>${fixture.html}`
    const loaded = new Promise(resolve => { frame.onload = resolve })
    document.body.append(frame)
    await loaded
    const { document: doc } = frame.contentWindow
    const overflow = doc.documentElement.scrollWidth - doc.documentElement.clientWidth
    const clippedNames = [...doc.querySelectorAll('.item__title')].filter(node => node.scrollWidth > node.clientWidth).length
    const controls = fixture.expected.map(handler => {
      const node = doc.querySelector(`wx-button[data-tap="${handler}"]:not([disabled])`)
      node.scrollIntoView({ block: 'center', inline: 'nearest' })
      const box = node.getBoundingClientRect()
      const range = doc.createRange()
      range.selectNodeContents(node)
      const lines = [...range.getClientRects()]
      const clipped = lines.some(line => line.left < box.left - 1 || line.right > box.right + 1 ||
        line.top < box.top - 1 || line.bottom > box.bottom + 1)
      const hit = node.contains(doc.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2))
      const round = value => Math.round(value * 10) / 10
      return [handler, round(box.left), round(box.width), round(box.height), lines.length, clipped, hit,
        round(box.top + frame.contentWindow.scrollY)]
    })
    results.push([width, scale, fixture.name, fixture.state, overflow, clippedNames, controls])
    frame.remove()
  }
  return results
}

module.exports = { render, nodes, text, button, tap, cardMenuAction, memoryEntry }

if (require.main === module) {
  const lookupLayout = process.argv.includes('--name-lookup-layout-fixture')
  if (lookupLayout || process.argv.includes('--edit-layout-fixture')) printLayoutFixture(lookupLayout)
  else {
    const round = [428, 167, 9].find(value => process.argv.includes(`--case=round${value}`))
    const run = process.argv.includes('--case=round459') ? verifyBackdatedRecapToAnniversary(true) :
      process.argv.includes('--case=round388') ? verifyAnniversaryEntryFocus(true) :
      process.argv.includes('--case=round354') ? verifyAnniversaryNameLookup(354) :
      process.argv.includes('--case=round351') ? verifyAnniversaryNameLookup(351) :
      process.argv.includes('--case=round344') ? verifyMemoryDetailReturn(344) :
      process.argv.includes('--case=round332') ? verifyAnniversaryHistory(332) :
      process.argv.includes('--case=round331') ? verifyAnniversaryHistory(331) :
      process.argv.includes('--case=round308') ? verifyMemoryDetailReturn(308, process.argv.includes('--round308-baseline')) :
      process.argv.includes('--case=round306') ? verifyAnniversaryGroupReturn(process.argv.includes('--round306-baseline')) :
      process.argv.includes('--case=round303') ? verifyNameMatchHistory() :
      process.argv.includes('--case=round374') ? verifyAnniversaryHistory(374) :
      process.argv.includes('--case=round281') ? verifyAnniversaryHistory(281) :
      process.argv.includes('--case=round271') ? verifyAnniversaryEntryFocus() :
      process.argv.includes('--case=occurrence-history') ? verifyOccurrenceHistory() :
      process.argv.includes('--case=occurrence-dates') ? verifyAnniversaryOccurrenceDates() :
      process.argv.includes('--case=round322') ? verifyUpcomingAnniversaryHistory() :
      process.argv.includes('--case=round321') ? verifyDayMemories().then(verifyUpcomingAnniversaryHistory)
        .then(() => console.log('第321轮纪念日原日回忆及往年同日兼容专项通过')) :
      process.argv.includes('--case=round293') ? verifyAnniversaryHistory(293) :
      process.argv.includes('--case=round286') ? verifyAnniversaryHistory(286) :
      process.argv.includes('--case=round286-legacy') ? verifyAnniversaryHistory(286, true) :
      process.argv.includes('--case=round255') ? verifyAnniversaryHistory(255) :
      process.argv.includes('--case=round244') ? verifyAnniversaryHistory(244) :
      process.argv.includes('--case=round239') ? Promise.resolve().then(verifyUpcomingWeekSummary) :
      process.argv.includes('--case=round235') ? verifyAnniversaryHistory(235) :
      process.argv.includes('--case=round231') ? Promise.resolve().then(verifyAnniversaryGroupJumps) :
      process.argv.includes('--case=name-lookup') ? Promise.resolve().then(verifyAnniversaryNameLookup) :
      process.argv.includes('--case=round225') ? verifyAnniversaryHistory(225) :
      process.argv.includes('--case=round218') ? Promise.resolve().then(verifyAnniversaryBrowseGroups) :
      process.argv.includes('--case=round199') ? verifyMemoryDetailReturn(199) :
      process.argv.includes('--case=round194') ? verifyMemoryDetailReturn(194) :
      process.argv.includes('--case=round184') ? verifyMemoryDetailReturn(184) :
      process.argv.includes('--case=round179') ? verifyAnniversaryHistory(179) :
      process.argv.includes('--case=round176') ? verifyMemoryDetailReturn(176) :
      process.argv.includes('--case=round171') ? verifyMemoryDetailReturn() :
      process.argv.includes('--case=round169') ? verifyAnniversaryHistory() :
      round ? verifyDayMemoryNavigation(round) : main()
    run.catch(error => {
      console.error(error)
      process.exitCode = 1
    })
  }
}
