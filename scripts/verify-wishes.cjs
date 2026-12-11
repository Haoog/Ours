const assert = require('node:assert/strict')
const { execFileSync } = require('node:child_process')
const fs = require('node:fs')
const path = require('node:path')
const test = require('node:test')
const vm = require('node:vm')
const ts = require('typescript')

const mini = path.join(__dirname, '../miniprogram')
const dir = path.join(mini, 'subpages/wishes')
const devToolsCompiler = '/Applications/wechatwebdevtools.app/Contents/Resources/app.asar.unpacked/node_modules/wcc-exec/wcc'
const bundled = { darwin: 'mac/wcc', linux: 'linux/wcc', win32: 'windows/wcc.exe' }
function resolveCompiler() {
  if (process.env.WXML_COMPILER) return process.env.WXML_COMPILER
  if (fs.existsSync(devToolsCompiler)) return devToolsCompiler
  const file = require.resolve(`miniprogram-compiler/bin/${bundled[process.platform]}`)
  if (process.platform !== 'win32') {
    const mode = fs.statSync(file).mode & 0o777
    if ((mode & 0o100) === 0) fs.chmodSync(file, mode | 0o100)
  }
  return file
}
const view = vm.createContext({ window: {}, console })
const template = './wishes.wxml'
vm.runInContext(execFileSync(resolveCompiler(),
  [template], { cwd: dir, encoding: 'utf8' }), view)
const render = view.$gwx(template)
const nodes = node => node && typeof node === 'object' ? [node, ...(node.children ?? []).flatMap(nodes)] : []
const text = node => typeof node === 'string' ? node : (node.children ?? []).map(text).join('')
const wish = (id, fields = {}) => ({ id, title: id, category: 'travel', createdAt: 1, createdByRole: 'A', fulfilled: false, ...fields })

function fixture({ bound = true, initial = [], conflict = '' } = {}) {
  const session = { status: 'ready', openid: 'reader', role: 'A', coupleId: 'space', couple: { memberB: bound ? {} : null } }
  const calls = [], routes = [], toasts = [], modals = []
  let version = 2
  let items = structuredClone(initial)
  let page
  function callOurs(action, payload, options) {
    calls.push({ action, payload, options })
    assert.equal(payload.coupleId, 'space')
    if (action === 'listWishes') {
      const done = items.filter(item => item.fulfilled).length
      return { items: structuredClone(items), version, counts: { total: items.length, done, open: items.length - done } }
    }
    if (action === conflict) {
      conflict = ''
      version++
      throw new Error('心愿清单版本冲突，请刷新后再试')
    }
    const { wishId, version: expected, coupleId, ...fields } = payload
    if (action !== 'addWish') assert.equal(expected, version)
    const item = items.find(row => row.id === wishId)
    if (action === 'addWish') items.unshift(wish(wishId, fields))
    else if (action === 'deleteWish') items = items.filter(row => row.id !== wishId)
    else if (action === 'updateWish') Object.assign(item, fields)
    else if (action === 'fulfillWish') {
      item.fulfilled = fields.fulfilled ?? true
      if (!item.fulfilled) delete item.momentId
    } else assert.fail(`Unexpected cloud action ${action}`)
    return { version: ++version, item }
  }
  const stubs = {
    'app': { getAppInstance: () => ({ waitBoot: async () => {} }) },
    'services/session': {
      coupleId: () => session.coupleId, getSession: () => session,
      getVerifiedReadySession: () => session, syncSession: async () => session,
      captureCoupleWriteSession: () => ({ coupleId: 'space', getCurrent: () => session }),
    },
    'services/cloud-api': { callOurs: async (...args) => callOurs(...args) },
    'services/theme': { getThemeStyle: () => '', syncTheme() {} },
    'utils/haptics': { lightHaptic() {} },
    'utils/cloud-url-cache': {}, 'services/upload-cleanup': {},
  }
  const modules = new Map()
  const wx = {
    navigateTo(options) { routes.push(options); options.complete() },
    showModal(options) { modals.push(options) },
    showToast(options) { toasts.push(options.title) },
  }
  function load(id) {
    if (stubs[id]) return stubs[id]
    if (modules.has(id)) return modules.get(id)
    const file = path.join(mini, `${id}.ts`)
    const source = ts.transpileModule(fs.readFileSync(file, 'utf8'), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
    }).outputText
    const exports = {}
    modules.set(id, exports)
    vm.runInNewContext(source, { exports, wx, Date, Error, console, setTimeout, clearTimeout,
      require(request) { return load(path.posix.normalize(path.posix.join(path.posix.dirname(id), request))) },
      Page(config) { page = { ...config, data: structuredClone(config.data), setData(patch) {
        for (const [key, value] of Object.entries(patch)) {
          const parts = key.split('.')
          if (parts.length === 1) this.data[key] = structuredClone(value)
          else this.data[parts[0]][parts[1]] = value
        }
      } } },
    }, { filename: file })
    return exports
  }
  load('subpages/wishes/wishes')
  const tree = () => nodes(render(page.data))
  function button(handler, id) {
    return tree().find(node => node.attr?.bindtap === handler && (id === undefined || node.attr['data-id'] === id))
  }
  function tap(handler, id) {
    const target = button(handler, id)
    assert.ok(target && !target.attr.disabled, `${handler} ${id ?? ''} must be tappable`)
    return page[handler]({ currentTarget: { dataset: { id: target.attr['data-id'] } } })
  }
  return { page, store: load('services/store'), draft: load('services/moments-list-state'), calls, routes, toasts, modals, tree, button, tap }
}

const turn = () => new Promise(resolve => setImmediate(resolve))
const ids = page => Array.from(page.data.cards, card => card.id)

test('已绑定列表、状态与分类组合筛选，以及本地计数读取', async () => {
  const run = fixture({ initial: [wish('散步'), wish('蛋糕', { category: 'food', fulfilled: true }), wish('相册', { fulfilled: true })] })
  assert.equal(run.store.peekWishCounts(), undefined)
  await run.page.onShow()
  assert.deepEqual(ids(run.page), ['散步', '蛋糕', '相册'])
  assert.deepEqual(structuredClone(run.store.peekWishCounts()), { total: 3, open: 1, done: 2 })
  run.tap('filterState', 'done')
  assert.deepEqual(ids(run.page), ['蛋糕', '相册'])
  run.tap('filterCategory', 'food')
  assert.deepEqual(ids(run.page), ['蛋糕'])
  run.tap('filterState', 'open')
  assert.ok(run.tree().some(node => node.attr?.title === '这一栏还空着'))
  assert.deepEqual(run.calls.map(call => call.action), ['listWishes'])
})

test('赴约写入失败时保留计数缓存，成功后清空并重新读取', async () => {
  const run = fixture({ initial: [wish('散步')], conflict: 'fulfillWish' })
  const initial = await run.store.listWishes()
  await assert.rejects(run.store.fulfillWish({ wishId: '散步', version: initial.version }), /版本冲突/)
  assert.equal(run.store.peekWishCounts(), initial.counts)
  await run.store.fulfillWish({ wishId: '散步', version: initial.version + 1 })
  assert.equal(run.store.peekWishCounts(), undefined)
  await run.store.listWishes({ fresh: true })
  assert.deepEqual(structuredClone(run.store.peekWishCounts()), { total: 1, open: 0, done: 1 })
})

test('未绑定空态无需读心愿，完成卡只在已关联时打开原文', async () => {
  const unbound = fixture({ bound: false })
  await unbound.page.onShow()
  assert.ok(unbound.tree().some(node => node.attr?.title === '等 TA 一起翻开这一页'))
  assert.equal(unbound.calls.length, 0)
  const run = fixture({ initial: [wish('有原文', { fulfilled: true, momentId: '照片/1' }), wish('待补记', { fulfilled: true })] })
  await run.page.onShow()
  assert.equal(run.button('openMoment', '待补记'), undefined)
  run.tap('openMoment', '有原文')
  assert.equal(run.routes[0].url, '/pages/moment-detail/moment-detail?id=%E7%85%A7%E7%89%87%2F1')
  run.tap('openMenu', '有原文')
  assert.equal(run.button('writeMoment'), undefined)
  assert.equal(text(run.button('restoreWish')).trim(), '恢复为未赴约')
})

test('新增、编辑、直接标记已赴约，以及保留原文的删除确认', async () => {
  const run = fixture({ initial: [wish('归档', { fulfilled: true, momentId: 'kept' })] })
  const { page, tap, calls } = run
  await page.onShow()
  tap('newWish')
  page.titleInput({ detail: { value: '  咖啡  ' } })
  tap('chooseCategory', 'food')
  page.noteInput({ detail: { value: ' 周日 ' } })
  await tap('saveWish')
  const id = page.data.cards[0].id
  assert.equal(page.data.cards[0].title, '咖啡')
  assert.equal(page.data.cards[0].category, 'food')
  tap('openMenu', id)
  tap('editWish')
  assert.equal(page.data.form.note, '周日')
  page.titleInput({ detail: { value: '咖啡店' } })
  await tap('saveWish')
  assert.equal(page.data.cards[0].title, '咖啡店')
  tap('openMenu', id)
  await tap('markFulfilled')
  assert.equal(page.data.cards[0].fulfilled, true)
  tap('openMenu', '归档')
  tap('confirmDelete')
  assert.match(run.modals[0].content, /保留/)
  run.modals[0].success({ confirm: false })
  assert.ok(ids(page).includes('归档'))
  run.modals[0].success({ confirm: true })
  await turn()
  assert.ok(!ids(page).includes('归档'))
  const deletion = calls.find(call => call.action === 'deleteWish')
  assert.deepEqual(Object.keys(deletion.payload).sort(), ['coupleId', 'version', 'wishId'])
  assert.deepEqual(run.toasts, [])
})

for (const [action, handler] of [['updateWish', 'editWish'], ['fulfillWish', 'restoreWish'], ['deleteWish', 'confirmDelete']]) {
  test(`${action} 版本冲突后重新读取并按新版本重试`, async () => {
    const run = fixture({ initial: [wish('目标', { fulfilled: true, momentId: 'original' })], conflict: action })
    const { page, tap, calls } = run
    await page.onShow()
    tap('openMenu', '目标')
    await tap(handler)
    if (action === 'deleteWish') {
      run.modals[0].success({ confirm: true })
      await turn()
      assert.deepEqual(ids(page), [])
    } else if (action === 'updateWish') {
      page.titleInput({ detail: { value: '改名' } })
      await tap('saveWish')
      assert.equal(page.data.cards[0].title, '改名')
      assert.equal(page.data.cards[0].momentId, 'original')
    } else {
      assert.equal(page.data.cards[0].fulfilled, false)
      assert.equal(page.data.cards[0].momentId, undefined)
      assert.equal(calls.at(-2).payload.fulfilled, false)
    }
    assert.deepEqual(calls.map(call => call.action), ['listWishes', action, 'listWishes', action, 'listWishes'])
    assert.deepEqual(calls.filter(call => call.action === action).map(call => call.payload.version), [2, 3])
    assert.ok(calls.filter(call => call.action === 'listWishes').every(call => call.options.fresh))
    assert.deepEqual(run.toasts, [])
  })
}

test('未赴约写回忆与已赴约补记使用真实草稿交接，导航失败取消令牌', async () => {
  const run = fixture({ initial: [wish('待赴约'), wish('待补记', { fulfilled: true })] })
  await run.page.onShow()
  run.tap('writeMoment', '待赴约')
  const first = new URL(run.routes[0].url, 'https://fixture.test').searchParams.get('wishFulfill')
  assert.match(run.routes[0].url, /^\/pages\/compose\/compose\?/)
  assert.deepEqual(structuredClone(run.draft.consumeWishFulfillDraft(first)), { coupleId: 'space', wishId: '待赴约', title: '待赴约', version: 2 })
  run.tap('openMenu', '待补记')
  assert.equal(text(run.button('writeMoment', '待补记')).trim(), '补记这一刻')
  run.tap('writeMoment', '待补记')
  assert.equal(run.page.data.menuId, '')
  const second = new URL(run.routes[1].url, 'https://fixture.test').searchParams.get('wishFulfill')
  assert.equal(run.draft.peekWishFulfillDraft(second)?.wishId, '待补记')
  run.routes[1].fail()
  assert.equal(run.draft.peekWishFulfillDraft(second), undefined)
})
