const assert = require('node:assert/strict')
const { execFileSync } = require('node:child_process')
const fs = require('node:fs')
const path = require('node:path')
const test = require('node:test')
const vm = require('node:vm')
const ts = require('typescript')

const mini = path.join(__dirname, '../miniprogram')
const pageId = 'subpages/lover-notes/lover-notes'
const compiler = '/Applications/wechatwebdevtools.app/Contents/Resources/app.asar.unpacked/node_modules/wcc-exec/wcc'
const bundled = { darwin: 'mac/wcc', linux: 'linux/wcc', win32: 'windows/wcc.exe' }
const wcc = process.env.WXML_COMPILER || (fs.existsSync(compiler) ? compiler : require.resolve(`miniprogram-compiler/bin/${bundled[process.platform]}`))
const context = vm.createContext({ window: {}, console })
vm.runInContext(execFileSync(wcc, [`./${pageId}.wxml`], { cwd: mini, encoding: 'utf8' }), context)
const render = context.$gwx(`./${pageId}.wxml`)
const nodes = node => node && typeof node === 'object' ? [node, ...(node.children || []).flatMap(nodes)] : []
const text = node => typeof node === 'string' ? node : (node.children || []).map(text).join('')
const ids = page => Array.from(page.data.cards, item => item.id)
function assertMutation(payload, expected) {
  const { requestId, ...fields } = payload
  assert.equal(typeof requestId, 'string')
  assert.ok(requestId.length > 0 && requestId.length <= 64)
  assert.deepEqual(fields, expected)
  return requestId
}
const note = (id, fields = {}) => ({ id, aboutRole: 'B', category: 'taste', label: id, value: '三分糖', pinned: false, updatedBy: 'A', createdAt: 1, updatedAt: 1, ...fields })

function fixture({ initial = [], role = 'A', bound = true, theme = 'peach', sameName = false, nativeCloud } = {}) {
  let session = {
    status: 'ready', openid: `reader-${role}`, role, coupleId: 'space',
    couple: { id: 'space', memberA: { nickname: '小琴' }, memberB: bound ? { nickname: sameName ? '小琴' : '阿浩' } : null },
  }
  let items = structuredClone(initial)
  let version = 1
  let readError
  let addError
  let page
  const calls = [], vibration = [], copied = [], modals = []
  const wx = {
    getStorageSync: () => theme,
    vibrateShort: ({ type }) => vibration.push(type),
    setClipboardData: ({ data, success }) => { copied.push(data); success?.() },
    showToast() {},
    showModal: options => modals.push(options),
  }
  const stubs = {
    app: { getAppInstance: () => ({ waitBoot: async () => {} }) },
    'services/session': {
      getVerifiedReadySession: () => session,
      syncSession: async () => session,
      captureCoupleWriteSession() {
        const owner = session
        return { coupleId: owner.coupleId, getCurrent: () => session === owner ? owner : null }
      },
      StaleSessionError: class extends Error {},
    },
    'services/store': { getCouple: () => session?.couple },
    'services/cloud-api': {
      async callOurs(action, payload, options) {
        calls.push({ action, payload: structuredClone(payload), options })
        assert.equal(payload.coupleId, session?.coupleId)
        const { noteId, version: expected, coupleId, requestId, ...fields } = payload
        if (action === 'listLoverNotes') {
          if (readError) { const error = readError; readError = undefined; throw error }
          return { items: structuredClone(items), version }
        }
        assert.ok(options.canRetry())
        const current = items.find(item => item.id === noteId)
        switch (action) {
          case 'addLoverNote': {
            if (current) return { item: structuredClone(current), version }
            const item = note(noteId, { ...fields, updatedBy: session.role })
            items.unshift(item)
            version++
            if (addError) { const error = addError; addError = undefined; throw error }
            return { item: structuredClone(item), version }
          }
          case 'updateLoverNote':
          case 'deleteLoverNote':
            assert.equal(typeof requestId, 'string')
            if (expected !== version) throw new Error('偏爱手账版本冲突，请刷新后再试')
            assert.ok(current)
            if (action === 'deleteLoverNote') {
              items = items.filter(item => item.id !== noteId)
              return { ok: true, version: ++version }
            }
            Object.assign(current, fields, { updatedBy: session.role, updatedAt: version + 1 })
            return { item: structuredClone(current), version: ++version }
          default: assert.fail(`意外的云端动作 ${action}`)
        }
      },
    },
  }
  if (nativeCloud) {
    wx.cloud = { callFunction: nativeCloud }
    delete stubs['services/cloud-api']
  }
  const modules = new Map()
  function load(id) {
    if (stubs[id]) return stubs[id]
    if (modules.has(id)) return modules.get(id)
    const file = path.join(mini, `${id}.ts`)
    const source = ts.transpileModule(fs.readFileSync(file, 'utf8'), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
    }).outputText
    const exports = {}
    modules.set(id, exports)
    vm.runInNewContext(source, {
      exports, wx, Error, setTimeout, clearTimeout,
      require(request) { return load(path.posix.normalize(path.posix.join(path.posix.dirname(id), request))) },
      Page(config) {
        page = { ...config, data: structuredClone(config.data), setData(patch) {
          for (const [key, value] of Object.entries(structuredClone(patch))) {
            const [group, field] = key.split('.')
            if (field === undefined) this.data[group] = value
            else this.data[group][field] = value
          }
        } }
      },
    }, { filename: file })
    return exports
  }
  load(pageId)
  const tree = () => nodes(render(page.data))
  function dispatch(handler, { by = {}, binding = 'bindtap', detail = {} } = {}) {
    const target = tree().find(node => node.attr?.[binding] === handler &&
      Object.entries(by).every(([key, value]) => String(node.attr[`data-${key}`]) === String(value)))
    assert.ok(target && !target.attr.disabled, `${handler} 应可操作`)
    const dataset = Object.fromEntries(Object.entries(target.attr).filter(([key]) => key.startsWith('data-'))
      .map(([key, value]) => [key.slice(5), value]))
    return page[handler]({ currentTarget: { dataset }, detail })
  }
  return {
    page, wx, calls, copied, modals, vibration, tree, dispatch, theme: load('services/theme'), store: load(`${pageId}-store`),
    input: (handler, value) => dispatch(handler, { binding: 'bindinput', detail: { value } }),
    actions: () => calls.map(call => call.action),
    serverWrite(nextItems) { items = structuredClone(nextItems); version++ },
    failNextRead() { readError = new Error('网络中断') },
    loseAddReceipt() { addError = new Error('网络中断') },
    signOut() { session = null },
    changeTheme(next) { theme = next },
  }
}

const turn = () => new Promise(resolve => setImmediate(resolve))

test('默认关于对方，按真实昵称切换，两边分类计数独立，搜索同时匹配标题和内容', async () => {
  const run = fixture({ initial: [
    note('鞋子尺码', { category: 'size', pinned: true }), note('奶茶习惯', { value: 'Oolong 去冰', updatedAt: 9 }),
    note('奶茶店', { category: 'wishlist', updatedAt: 8 }), note('我自己的口味', { aboutRole: 'A', updatedBy: 'B' }),
  ] })
  await run.page.onShow()
  const subjectButtons = run.tree().filter(node => node.attr?.bindtap === 'chooseSubject')
  assert.deepEqual(subjectButtons.map(node => text(node).trim()), ['关于 TA（阿浩）', '关于我（小琴）'])
  assert.equal(subjectButtons[0].attr.ariaPressed, true)
  assert.equal(subjectButtons[1].attr.ariaPressed, false)
  assert.deepEqual(ids(run.page), ['鞋子尺码', '奶茶习惯', '奶茶店'])
  assert.ok(run.tree().some(node => node.attr?.class === 'lover-card__pin'))
  assert.ok(run.tree().some(node => text(node).trim() === '小琴 记下'))
  assert.deepEqual(run.page.data.tabs.map(item => item.count), [3, 1, 1, 1, 0])
  run.dispatch('chooseCategory', { by: { id: 'taste' } })
  assert.deepEqual(ids(run.page), ['奶茶习惯'])
  run.input('search', '  OOLONG ')
  assert.deepEqual(ids(run.page), ['奶茶习惯'])
  assert.deepEqual(run.page.data.tabs.map(item => item.count), [1, 1, 0, 0, 0])
  run.input('search', '奶茶')
  assert.deepEqual(ids(run.page), ['奶茶习惯'])
  assert.deepEqual(run.page.data.tabs.map(item => item.count), [2, 1, 0, 1, 0])
  assert.deepEqual(run.tree().filter(node => node.attr?.bindtap === 'chooseCategory').map(node => node.attr.ariaLabel),
    ['全部，2 条', '口味偏好，1 条', '尺码数字，0 条', '悄悄记下，1 条', '习惯暗号，0 条'])
  run.dispatch('chooseSubject', { by: { role: 'A' } })
  assert.deepEqual(ids(run.page), [])
  assert.deepEqual(run.page.data.tabs.map(item => item.count), [0, 0, 0, 0, 0])
  run.dispatch('clearSearch')
  assert.deepEqual(run.page.data.tabs.map(item => item.count), [1, 1, 0, 0, 0])
  assert.deepEqual(ids(run.page), ['我自己的口味'])
  assert.ok(run.tree().some(node => text(node).trim() === '阿浩 记下'))
  assert.deepEqual(run.actions(), ['listLoverNotes'])
  assert.deepEqual(run.vibration, ['light', 'light', 'light'])
})

test('B 登录默认看 A；单人可写关于自己，并从空态灵感预填', async () => {
  const memberB = fixture({ role: 'B' })
  await memberB.page.onShow()
  assert.deepEqual(memberB.page.data.subjects.map(item => item.name), ['小琴', '阿浩'])
  assert.equal(memberB.page.data.aboutRole, 'A')

  const run = fixture({ bound: false })
  await run.page.onShow()
  assert.deepEqual(run.page.data.subjects, [{ role: 'A', name: '小琴', subjectLabel: '关于我（小琴）' }])
  assert.equal(run.tree().filter(node => node.attr?.bindtap === 'useInspiration').length, 4)
  run.dispatch('useInspiration', { by: { index: 1 } })
  assert.deepEqual(run.page.data.form, { aboutRole: 'A', category: 'size', label: '鞋码/戒圈', value: '', pinned: false })
  assert.deepEqual(run.actions(), ['listLoverNotes'])
  await run.dispatch('saveNote')
  assert.match(run.page.data.sheetError, /1–140/)
  run.input('labelInput', '👟'.repeat(25))
  assert.equal(run.page.data.labelCount, 24)
  run.input('valueInput', '尺'.repeat(141))
  assert.equal(run.page.data.valueCount, 140)
  run.input('labelInput', '  鞋子尺码  ')
  run.input('valueInput', '  38  ')
  run.dispatch('toggleFormPin')
  await run.dispatch('saveNote')
  const { noteId, ...payload } = run.calls[1].payload
  assert.match(noteId, /^lover-[\w-]+$/)
  assert.deepEqual(payload, { coupleId: 'space', aboutRole: 'A', category: 'size', label: '鞋子尺码', value: '38', pinned: true })
  assert.deepEqual(ids(run.page), [noteId])
  assert.deepEqual(run.actions(), ['listLoverNotes', 'addLoverNote', 'listLoverNotes'])
  assert.equal(run.vibration.at(-1), 'medium')
})

test('原生表单给键盘预留间距，中文候选输入只在超限或禁用时回写', async () => {
  const run = fixture()
  await run.page.onShow()
  run.dispatch('newNote')
  const fields = run.tree().filter(node => ['labelInput', 'valueInput'].includes(node.attr?.bindinput))
  assert.deepEqual(fields.map(node => [node.tag, node.attr.cursorSpacing]), [['wx-input', '36'], ['wx-textarea', '36']])
  const form = run.tree().find(node => node.attr?.class === 'lover-form')
  assert.ok(form && nodes(form).some(node => node.attr?.bindtap === 'saveNote'))
  assert.ok(!run.tree().some(node => node.tag === 'wx-scroll-view' && node.attr.scrollY))
  const css = fs.readFileSync(path.join(mini, pageId + '.wxss'), 'utf8')
  assert.doesNotMatch(css, /lover-form-scroll|56vh/)
  const sheet = fs.readFileSync(path.join(mini, 'components/bottom-sheet/bottom-sheet.wxss'), 'utf8')
  assert.match(sheet, /\.sheet-content\s*\{[^}]*overflow-y:\s*auto/)
  for (const [field, handler, limit] of [['label', 'labelInput', 24], ['value', 'valueInput', 140]]) {
    for (const input of ['n', 'ni', '你好', '👟'.repeat(limit)]) {
      assert.equal(run.input(handler, input), undefined)
      assert.equal(run.page.data.form[field], input)
      assert.equal(run.page.data[field + 'Count'], Array.from(input).length)
    }
    const truncated = '👟'.repeat(limit)
    assert.equal(run.input(handler, truncated + '超'), truncated)
    for (const disabled of ['busy', 'unresolvedFields']) {
      run.page.setData({ [disabled]: true })
      assert.equal(run.page[handler]({ detail: { value: '新输入' } }), truncated)
      assert.equal(run.page.data.form[field], truncated)
      assert.equal(run.page.data[field + 'Count'], limit)
      run.page.setData({ [disabled]: false })
    }
  }
})

test('真实客户端网络层丢回执后，同一操作重试只写入一次', async () => {
  const { loverNotesService } = require('../cloudfunctions/ours/lover-notes.js')
  const couple = { loverNotes: [note('first')], loverNoteVersion: 1 }
  let writes = 0
  const spaces = { doc: () => ({ update({ data }) { writes++; Object.assign(couple, data); return { stats: { updated: 1 } } } }) }
  const service = loverNotesService({ db: { command: { set: value => value },
    runTransaction: work => work({ collection: () => spaces }),
  }, requireMember: async () => ({ couple }), optionalDoc: async () => couple,
  assertSpaceWriteMember: () => 'A', assertTextSafe: async () => {}, assertReadSucceeded: () => {} })
  const transport = []
  const results = new Map()
  const { store } = fixture({ nativeCloud: async ({ data: { action, payload } }) => {
    transport.push({ action, payload: structuredClone(payload) })
    const data = await service.write('reader-A', payload, action)
    if (!results.has(action)) {
      results.set(action, structuredClone(data))
      throw new Error('模拟写入后回执丢失')
    }
    assert.deepEqual(data, results.get(action))
    return { result: { ok: true, data } }
  } })
  const updated = await store.updateLoverNote({ noteId: 'first', version: 1, value: '去冰' })
  const deleted = await store.deleteLoverNote('first', 2)
  assert.deepEqual([updated.item.id, updated.item.value, updated.version, deleted.version, writes], ['first', '去冰', 2, 3, 2])
  assert.deepEqual(transport[0], transport[1])
  assert.deepEqual(transport[2], transport[3])
  assert.notEqual(transport[0].payload.requestId, transport[2].payload.requestId)
  assert.deepEqual(couple.loverNotes, [])
})

test('打开卡片可置顶、编辑、复制和确认删除，写入传递当前版本', async () => {
  const run = fixture({ initial: [note('first'), note('second', { updatedAt: 10 })] })
  await run.page.onShow()
  assert.deepEqual(ids(run.page), ['second', 'first'])
  run.dispatch('openMenu', { by: { id: 'first' } })
  run.dispatch('copyNote')
  assert.deepEqual(run.copied, ['三分糖'])
  assert.equal(run.page.data.menuId, '')
  run.dispatch('openMenu', { by: { id: 'first' } })
  await run.dispatch('togglePin')
  assertMutation(run.calls[1].payload, { noteId: 'first', version: 1, pinned: true, coupleId: 'space' })
  assert.deepEqual(ids(run.page), ['first', 'second'])
  run.dispatch('openMenu', { by: { id: 'first' } })
  run.dispatch('editNote')
  run.dispatch('formSubject', { by: { role: 'A' } })
  run.dispatch('formCategory', { by: { id: 'habit' } })
  run.input('valueInput', '晚饭后散步')
  await run.dispatch('saveNote')
  assertMutation(run.calls[3].payload, { noteId: 'first', version: 2, aboutRole: 'A', category: 'habit', value: '晚饭后散步', coupleId: 'space' })
  assert.deepEqual(ids(run.page), ['first'])
  run.dispatch('openMenu', { by: { id: 'first' } })
  run.dispatch('confirmDelete')
  run.modals[0].success({ confirm: false })
  assert.equal(run.calls.length, 5)
  run.dispatch('confirmDelete')
  run.modals[1].success({ confirm: true })
  await turn()
  assertMutation(run.calls[5].payload, { noteId: 'first', version: 3, coupleId: 'space' })
  assert.deepEqual(ids(run.page), [])
  assert.deepEqual(run.actions(), ['listLoverNotes', 'updateLoverNote', 'listLoverNotes', 'updateLoverNote', 'listLoverNotes', 'deleteLoverNote', 'listLoverNotes'])
})

test('冲突读回最新版本并保留草稿，明确确认后只写用户改动的字段', async () => {
  const run = fixture({ initial: [note('milk')] })
  await run.page.onShow()
  run.dispatch('openMenu', { by: { id: 'milk' } })
  run.dispatch('editNote')
  run.input('valueInput', '我的草稿')
  run.input('labelInput', '我的标题')
  run.serverWrite([note('milk', { label: '新标题', value: '最新内容', pinned: true })])
  run.failNextRead()
  await run.dispatch('saveNote')
  assert.equal(run.page.data.form.value, '我的草稿')
  assert.match(run.page.data.sheetError, /暂时读不到最新记录/)
  assert.deepEqual(run.actions(), ['listLoverNotes', 'updateLoverNote', 'listLoverNotes'])
  await run.dispatch('retryConflict')
  assert.equal(run.page.data.latestCard.value, '最新内容')
  const choices = run.tree().filter(node => node.attr?.bindtap === 'chooseConflictField')
  assert.deepEqual(choices.map(node => text(node).trim()), ['我改的我的标题', '对方最新的新标题', '我改的我的草稿', '对方最新的最新内容'])
  assert.equal(run.tree().find(node => node.attr?.bindtap === 'saveNote').attr.disabled, true)
  assert.equal(run.page.data.form.pinned, true)
  await run.page.saveNote()
  assert.equal(run.actions().filter(action => action === 'updateLoverNote').length, 1)
  run.dispatch('chooseConflictField', { by: { key: 'label', choice: 'latest' } })
  assert.equal(run.tree().find(node => node.attr?.bindtap === 'saveNote').attr.disabled, true)
  run.dispatch('chooseConflictField', { by: { key: 'value', choice: 'latest' } })
  run.dispatch('chooseConflictField', { by: { key: 'value', choice: 'mine' } })
  assert.equal(run.tree().find(node => node.attr?.bindtap === 'saveNote').attr.disabled, false)
  await run.dispatch('saveNote')
  assertMutation(run.calls[4].payload, { noteId: 'milk', version: 2, value: '我的草稿', coupleId: 'space' })
  assert.equal(run.page.data.cards[0].label, '新标题')
  assert.equal(run.page.data.cards[0].pinned, true)
  assert.equal(run.page.data.cards[0].value, '我的草稿')
})

test('双方改了不同字段时合并最新值并保留本地修改，不要求冲突选择', async () => {
  const run = fixture({ initial: [note('milk')] })
  await run.page.onShow()
  run.dispatch('openMenu', { by: { id: 'milk' } })
  run.dispatch('editNote')
  run.input('valueInput', '我的改动')
  run.serverWrite([note('milk', { label: '新标题', category: 'habit' })])
  await run.dispatch('saveNote')
  assert.deepEqual(run.page.data.fieldConflicts, [])
  assert.equal(run.page.data.form.label, '新标题')
  assert.equal(run.page.data.form.category, 'habit')
  assert.equal(run.page.data.form.value, '我的改动')
  await run.dispatch('saveNote')
  assertMutation(run.calls[3].payload, { noteId: 'milk', version: 2, value: '我的改动', coupleId: 'space' })
})

test('并发删除过的条目不会用旧草稿重新创建或二次删除', async () => {
  const run = fixture({ initial: [note('milk')] })
  await run.page.onShow()
  run.dispatch('openMenu', { by: { id: 'milk' } })
  run.dispatch('confirmDelete')
  run.serverWrite([])
  run.modals[0].success({ confirm: true })
  await turn()
  assert.deepEqual(run.actions(), ['listLoverNotes', 'deleteLoverNote', 'listLoverNotes'])
  assert.equal(run.page.data.menuCard, null)
  assert.match(run.page.data.sheetError, /已被删除/)
  assert.ok(!run.tree().some(node => node.attr?.bindtap === 'confirmDelete'))
})

test('只为已验证空间保留内存缓存，强制读取绕过缓存，写入使其失效', async () => {
  const run = fixture()
  assert.equal(run.store.peekLoverNotes(), undefined)
  const first = await run.store.listLoverNotes()
  assert.equal(await run.store.listLoverNotes(), first)
  await run.store.listLoverNotes({ fresh: true })
  assert.deepEqual(run.actions(), ['listLoverNotes', 'listLoverNotes'])
  assert.ok(run.calls.every(call => call.options.fresh))
  await assert.rejects(run.store.deleteLoverNote('id', 0), run.store.LoverNotesConflictError)
  assert.equal(run.store.peekLoverNotes(), undefined)
  await run.store.listLoverNotes()
  run.signOut()
  assert.equal(run.store.peekLoverNotes(), undefined)
  await assert.rejects(run.store.listLoverNotes(), /请重新进入手账/)
  assert.deepEqual(run.actions(), ['listLoverNotes', 'listLoverNotes', 'deleteLoverNote', 'listLoverNotes'])
})

test('新增回执丢失后沿用草稿编号重试，避免重复记录', async () => {
  const run = fixture()
  await run.page.onShow()
  run.dispatch('useInspiration', { by: { index: 0 } })
  run.input('valueInput', '少糖')
  run.loseAddReceipt()
  await run.dispatch('saveNote')
  assert.equal(run.page.data.form.value, '少糖')
  assert.equal(run.page.data.editing, true)
  await run.dispatch('saveNote')
  const adds = run.calls.filter(call => call.action === 'addLoverNote')
  assert.equal(adds[0].payload.noteId, adds[1].payload.noteId)
  assert.deepEqual(ids(run.page), [adds[0].payload.noteId])
})

test('双方昵称相同时，卡耳和表单仍以我与 TA 明示角色', async () => {
  const run = fixture({ sameName: true })
  await run.page.onShow()
  run.dispatch('newNote')
  const buttons = handler => run.tree().filter(node => node.attr?.bindtap === handler)
  for (const handler of ['chooseSubject', 'formSubject']) {
    assert.deepEqual(buttons(handler).map(node => text(node).trim()), ['关于 TA（小琴）', '关于我（小琴）'])
    assert.deepEqual(buttons(handler).map(node => node.attr.ariaLabel), ['关于 TA（小琴）', '关于我（小琴）'])
  }
  run.dispatch('formSubject', { by: { role: 'A' } })
  assert.equal(run.page.data.form.aboutRole, 'A')
})

for (const [field, change, expected] of [
  ['aboutRole', run => run.dispatch('formSubject', { by: { role: 'A' } }), 'A'],
  ['category', run => run.dispatch('formCategory', { by: { id: 'habit' } }), 'habit'],
  ['label', run => run.input('labelInput', ' 新标题 '), '新标题'],
  ['value', run => run.input('valueInput', ' 最新草稿 '), '最新草稿'],
  ['pinned', run => run.dispatch('toggleFormPin'), true],
]) {
  test('首次落库丢回执后，仅改 ' + field + ' 仍保留改稿并以回执版本更新', async () => {
    const run = fixture()
    await run.page.onShow()
    run.dispatch('useInspiration', { by: { index: 0 } })
    run.input('valueInput', '少糖')
    run.loseAddReceipt()
    await run.dispatch('saveNote')
    const first = run.calls[1].payload
    change(run)
    run.serverWrite([note(first.noteId, first)])
    await run.dispatch('saveNote')
    assert.equal(run.calls[2].payload.noteId, first.noteId)
    assert.equal(run.page.data.editing, true)
    assert.equal(run.page.data.editId, first.noteId)
    assert.equal(run.page.data.sheetError, '原条目已保存，请确认以最新版本更新修改')
    assert.ok(run.tree().some(node => text(node).trim() === '原条目已保存，请确认以最新版本更新修改'))
    await run.dispatch('saveNote')
    assert.equal(run.calls[3].action, 'updateLoverNote')
    assertMutation(run.calls[3].payload, { noteId: first.noteId, version: 3, coupleId: 'space', [field]: expected })
    assert.deepEqual(ids(run.page), [first.noteId])
    assert.equal(run.page.data.cards[0][field], expected)
  })
}

function luminance(hex) {
  const rgb = [1, 3, 5].map(offset => parseInt(hex.slice(offset, offset + 2), 16) / 255)
    .map(channel => channel <= .04045 ? channel / 12.92 : ((channel + .055) / 1.055) ** 2.4)
  return .2126 * rgb[0] + .7152 * rgb[1] + .0722 * rgb[2]
}

test('原生模板结构、按钮最小触控区和五套主题的文本对比度', async () => {
  const run = fixture()
  const config = JSON.parse(fs.readFileSync(path.join(mini, `${pageId}.json`), 'utf8'))
  assert.equal(config.navigationStyle, 'custom')
  assert.deepEqual(Object.keys(config.usingComponents), ['nav-bar', 'bottom-sheet', 'empty-state', 'ui-icon'])
  const css = fs.readFileSync(path.join(mini, `${pageId}.wxss`), 'utf8')
  assert.match(css, /button\.lover-button\s*\{[^}]*width: auto;[^}]*min-width: 44px;[^}]*min-height: 44px;/)
  assert.match(css, /button\.lover-icon-button\s*\{[^}]*width: 44px;[^}]*height: 44px;/)
  assert.match(css, /button\.lover-sheet-button\s*\{\s*width: 100%;/)
  assert.match(css, /\.lover-card__binding\s*\{[^}]*border-right: 1rpx solid var\(--c-divider\);/)
  assert.match(css, /\.lover-card__pin\s*\{[^}]*border-top-color: var\(--c-accent\);[^}]*border-right-color: var\(--c-accent\);/)
  const template = fs.readFileSync(path.join(mini, pageId + '.wxml'), 'utf8')
  assert.match(template, /<bottom-sheet[^>]+max-height="88vh"/)
  assert.doesNotMatch(template, /maxHeight=/)
  assert.match(css, /\.lover-card__value\s*\{[^}]*font-size: 37rpx;/)
  await run.page.onShow()
  run.changeTheme('darkroom')
  await run.page.onShow()
  assert.match(run.page.data.themeStyle, /--c-bg:#171514/)
  assert.equal(run.tree().find(node => node.attr?.name === 'plus').attr.color, '#FFFFFF')
  assert.deepEqual(run.actions(), ['listLoverNotes'])
  assert.equal(run.theme.THEME_OPTIONS.length, 5)
  for (const { id } of run.theme.THEME_OPTIONS) {
    for (const [foreground, background] of [
      ['--c-text', '--c-bg'], ['--c-text', '--c-surface'], ['--c-text', '--c-surface-soft'],
      ['--c-muted', '--c-bg'], ['--c-muted', '--c-surface'], ['--c-muted', '--c-surface-soft'],
      ['--c-accent-deep', '--c-surface'], ['--c-accent-deep', '--c-surface-soft'],
    ]) {
      const [a, b] = [foreground, background].map(token => luminance(run.theme.getThemeColor(token, id)))
      assert.ok((Math.max(a, b) + .05) / (Math.min(a, b) + .05) >= 4.5, `${id} ${foreground} / ${background}`)
    }
  }
})

test('滚动取消长按，复制原值后不触发菜单，下一次单击仍可用', async () => {
  const run = fixture({ initial: [note('奶茶')] })
  const { page, dispatch } = run
  await page.onShow()
  const press = () => dispatch('longCopy', { binding: 'bindlongpress' })
  const start = () => page.startCard({ touches: [{ clientX: 0, clientY: 0 }] })
  start()
  page.moveCard({ touches: [{ clientX: 0, clientY: 30 }] })
  press()
  assert.deepEqual(run.copied, [])
  start()
  press()
  assert.deepEqual(run.copied, ['三分糖'])
  assert.equal(page.data.copiedId, '奶茶')
  dispatch('openMenu')
  assert.equal(page.data.menuId, '')
  start()
  dispatch('openMenu')
  assert.equal(page.data.menuId, '奶茶')
  page.onHide()
  assert.equal(page.data.copiedId, '')
})

test('跨分类有结果先看全部，无结果带对象、分类和标题新建，误关恢复', async () => {
  const run = fixture({ initial: [note('奶茶')] })
  await run.page.onShow()
  run.dispatch('chooseCategory', { by: { id: 'size' } })
  run.input('search', '奶茶')
  assert.ok(run.tree().some(node => text(node) === '在全部分类中查看'))
  assert.ok(!run.tree().some(node => node.attr?.bindtap === 'createFromSearch'))
  run.input('search', ' 鞋码 ')
  run.dispatch('createFromSearch')
  assert.deepEqual(run.page.data.form, { aboutRole: 'B', category: 'size', label: '鞋码', value: '', pinned: false })
  run.input('valueInput', '38')
  run.page.stashEditor()
  run.dispatch('createFromSearch')
  assert.equal(run.page.data.form.value, '38')
  run.dispatch('closeEditor')
})

test('迟到的复制成功不关闭新菜单，包括重新打开同一条', async () => {
  const run = fixture({ initial: [note('a'), note('b')] })
  await run.page.onShow()
  let finish
  run.wx.setClipboardData = options => { finish = options.success }
  for (const id of ['a', 'b']) {
    run.dispatch('openMenu', { by: { id: 'a' } })
    run.dispatch('copyNote')
    run.page.closeMenu()
    run.dispatch('openMenu', { by: { id } })
    finish()
    assert.equal(run.page.data.menuId, id)
    run.page.closeMenu()
  }
})
