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

function fixture({ bound = true, initial = [], conflict = '', concurrent, holdNavigation = false, remote } = {}) {
  const session = { status: 'ready', openid: 'reader', role: 'A', coupleId: 'space', couple: { memberB: bound ? {} : null } }
  const calls = [], routes = [], toasts = [], modals = [], haptics = []
  let version = 2
  let items = structuredClone(initial)
  let page
  function callOurs(action, payload, options) {
    calls.push({ action, payload, options })
    assert.equal(payload.coupleId, 'space')
    if (remote) return remote(action, payload)
    if (action === 'listWishes') {
      const done = items.filter(item => item.fulfilled).length
      return { items: structuredClone(items), version, counts: { total: items.length, done, open: items.length - done } }
    }
    if (action === conflict) {
      conflict = ''
      if (concurrent) Object.assign(items[0], concurrent)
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
      if (item.fulfilled) Object.assign(item, { fulfilledDate: '2026-12-12', fulfilledAt: 12, fulfilledByRole: 'A' })
      else delete item.momentId
      return { version: ++version, item: structuredClone(item), applied: true }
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
    'utils/haptics': { lightHaptic: () => haptics.push('light'), mediumHaptic: () => haptics.push('medium') },
    'utils/cloud-url-cache': {}, 'services/upload-cleanup': {},
  }
  const modules = new Map()
  const storage = new Map()
  const wx = {
    getStorageSync: key => storage.get(key), setStorageSync: (key, value) => storage.set(key, value),
    navigateTo(options) { routes.push(options); if (!holdNavigation) options.complete() },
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
      Page(config) { page = { ...config, data: structuredClone(config.data), setData(patch, done) {
        for (const [key, value] of Object.entries(patch)) {
          const parts = key.split('.')
          if (parts.length === 1) this.data[key] = structuredClone(value)
          else this.data[parts[0]][parts[1]] = value
        }
        done?.()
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
  return { page, session, storage, today: load('services/date').todayKey(), store: load('services/store'), draft: load('services/moments-list-state'), calls, routes, toasts, modals, haptics, tree, button, tap }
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

test('直接赴约只给当前卡盖日期圆戳，响应成功后触感一次，隐藏时清理动效', async () => {
  const run = fixture({ initial: [wish('散步'), wish('电影', { fulfilled: true, fulfilledDate: '2026-12-08' }),
    wish('旧约', { fulfilled: true, fulfilledAt: new Date('2026-12-09T10:00:00+08:00').getTime() })] })
  const stamps = () => run.tree().filter(node => node.attr?.class?.split(' ').includes('wish-stamp'))
  await run.page.onShow()
  assert.deepEqual(stamps().map(node => text(node).replace(/\s/g, '')), ['已赴约2026.12.08', '已赴约2026.12.09'])
  assert.deepEqual(run.haptics, [])
  run.tap('filterState', 'open')
  run.tap('openMenu', '散步')
  await run.tap('markFulfilled')
  const landing = stamps().filter(node => node.attr.class.includes('wish-stamp--landing'))
  assert.equal(landing.length, 1)
  assert.equal(run.page.data.state, 'open')
  assert.deepEqual(ids(run.page), ['散步'])
  assert.ok(run.button('undoRecent') && run.button('writeMoment', '散步'))
  assert.equal(text(landing[0]).replace(/\s/g, ''), '已赴约2026.12.12')
  assert.deepEqual(run.haptics, ['medium'])
  assert.equal(run.button('openPicks'), undefined)
  const css = fs.readFileSync(path.join(dir, 'wishes.wxss'), 'utf8')
  assert.match(css, /\.wish-stamp__date[^}]*20rpx[^}]*tabular-nums/)
  assert.match(css, /rotate\(-6deg\)/)
  assert.match(css, /\.wish-stamp--landing\s*\{ animation: [^;]+ 0\.4s /)
  assert.match(css, /prefers-reduced-motion: reduce[\s\S]*?wish-stamp--landing\s*\{ animation: none;/)
  run.page.onHide()
  assert.equal(run.page.data.stampId, '')
  await run.page.onShow()
  assert.ok(stamps().every(node => !node.attr.class.includes('wish-stamp--landing')))
  assert.deepEqual(run.haptics, ['medium'])
})

test('签筒轻入口只在有未完成心愿时显示，连点合并且失败后可重试', async () => {
  const run = fixture({ initial: [wish('散步')], holdNavigation: true })
  await run.page.onShow()
  assert.equal(text(run.button('openPicks')).trim(), '摇一个今天就去')
  run.tap('openPicks')
  run.tap('openPicks')
  assert.deepEqual(run.routes.map(route => route.url), ['/subpages/picks/picks?mode=wishes'])
  run.routes[0].fail({})
  run.routes[0].complete()
  assert.deepEqual(run.toasts, ['未能打开，请重试'])
  run.tap('openPicks')
  assert.equal(run.routes.length, 2)
  run.routes[1].success()
  run.routes[1].complete()
  run.tap('openPicks')
  assert.equal(run.routes.length, 2)
  assert.deepEqual(run.calls.map(({ action }) => action), ['listWishes'])
  run.page.onHide()
  await run.page.onShow()
  run.tap('openPicks')
  assert.equal(run.routes.length, 3)
  run.routes[1].complete()
  run.tap('openPicks')
  assert.equal(run.routes.length, 3)
  const empty = fixture()
  await empty.page.onShow()
  assert.equal(empty.button('openPicks'), undefined)
})

test('心愿编辑表单的标题和备注都为软键盘预留 36px', async () => {
  const run = fixture()
  await run.page.onShow()
  run.tap('newWish')
  const fields = run.tree().filter(node => ['titleInput', 'noteInput'].includes(node.attr?.bindinput))
  assert.deepEqual(fields.map(node => [node.tag, node.attr.cursorSpacing]), [['wx-input', '36'], ['wx-textarea', '36']])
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

test('云端关联心愿时拦截锁定胶囊，拆封后可用原版本重试', async () => {
  const { wishesService } = require('../cloudfunctions/ours/wishes')
  const couple = { wishes: [wish('trip')], wishVersion: 2 }
  const capsule = { _id: 'capsule', coupleId: 'space', kind: 'post', unlockDate: '2026-12-12', content: '暂不展示' }
  let today = '2026-12-11'
  let writes = 0, momentReads = 0, transactions = 0
  const db = {
    command: { set: value => value },
    collection(name) {
      return { doc: id => ({
        get: async () => {
          if (name === 'moments') momentReads++
          return { data: name === 'couples' && id === 'space' ? couple : id === capsule._id ? capsule : null }
        },
        update: async ({ data }) => { writes++; Object.assign(couple, data) },
      }) }
    },
    runTransaction: fn => { transactions++; return fn(db) },
  }
  const service = wishesService({ db, requireMember: async () => assert.fail('write must authorize inside the transaction'),
    optionalDoc: async (collection, id) => (await collection.doc(id).get()).data,
    assertSpaceWriteMember(openid, row) {
      assert.equal(openid, 'a')
      assert.equal(row, couple)
      if (row.spaceGate?.backup?.expiresAt > Date.now()) throw new Error('正在备份')
      return 'A'
    },
    assertReadSucceeded() {}, todayKey: () => today,
    isLockedCapsule: (row, day) => row.unlockDate > day,
  })
  const payload = { coupleId: 'space', wishId: 'trip', version: 2, fulfilled: true, momentId: capsule._id }
  const fulfill = () => service.write('a', payload, 'fulfillWish')
  await assert.rejects(fulfill, { message: '关联回忆不可用或不属于当前空间' })
  assert.equal(couple.wishes[0].fulfilled, false)
  assert.equal(couple.wishVersion, 2)
  assert.equal(writes, 0)
  today = capsule.unlockDate
  couple.spaceGate = { backup: { expiresAt: Date.now() + 60_000 } }
  await assert.rejects(fulfill, /正在备份/)
  assert.equal(momentReads, 1)
  assert.equal(writes, 0)
  couple.spaceGate.backup.expiresAt = 0
  const receipt = await fulfill()
  assert.equal(receipt.item.momentId, capsule._id)
  assert.equal(receipt.version, 3)
  assert.equal(receipt.applied, true)
  assert.deepEqual(await fulfill(), { ...receipt, applied: false })
  assert.equal(writes, 1)
  assert.equal(transactions, 4)
})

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

test('未赴约原位落印，收起后保留筛选，撤销恢复原位，遮罩暂存', async () => {
  const run = fixture({ initial: [wish('甲'), wish('乙'), wish('丙')] })
  await run.page.onShow()
  run.tap('filterState', 'open')
  await run.tap('markFulfilled', '乙')
  assert.deepEqual(ids(run.page), ['甲', '乙', '丙'])
  assert.equal(run.page.data.cards[1].fulfilled, true)
  await new Promise(resolve => setTimeout(resolve, 760))
  assert.deepEqual(ids(run.page), ['甲', '丙'])
  assert.equal(run.page.data.state, 'open')
  await run.tap('undoRecent')
  assert.deepEqual(ids(run.page), ['甲', '乙', '丙'])
  run.tap('newWish')
  run.page.titleInput({ detail: { value: '夜游' } })
  run.page.stashEditor()
  run.tap('newWish')
  assert.equal(run.page.data.form.title, '夜游')
  run.tap('closeEditor')
  run.page.onUnload()
})

for (const change of [{ momentId: 'new' }, { fulfilledAt: 99 }, { fulfilledByRole: 'B' }, { fulfilledDate: '2026-02-02' }, { fulfilled: false }]) {
  test('恢复时并发变动不重放 ' + Object.keys(change)[0], async () => {
    const run = fixture({ initial: [wish('甲', { fulfilled: true })], conflict: 'fulfillWish', concurrent: change })
    await run.page.onShow()
    run.tap('openMenu', '甲')
    await run.tap('restoreWish')
    assert.deepEqual(run.calls.map(row => row.action), ['listWishes', 'fulfillWish', 'listWishes'])
    assert.equal(run.page.model.version, 3)
    assert.equal(run.page.data.cards[0][Object.keys(change)[0]], Object.values(change)[0])
    assert.equal(run.page.data.menuId, '')
    if (change.momentId) assert.equal(run.toasts.at(-1), 'TA 刚刚补记了这次赴约，已为你更新')
  })
}

function sharedWish() {
  const { wishesService } = require('../cloudfunctions/ours/wishes')
  const couple = { wishes: [wish('trip')], wishVersion: 0 }
  let transactions = Promise.resolve(), writes = 0
  const db = {
    command: { set: items => items },
    collection: () => ({ doc: () => ({ update({ data }) { writes++; Object.assign(couple, data) } }) }),
    runTransaction(fn) {
      const next = transactions.then(() => fn(db))
      transactions = next.catch(() => {})
      return next
    },
  }
  const service = wishesService({ db, requireMember: () => ({ couple }), optionalDoc: () => structuredClone(couple),
    assertSpaceWriteMember: role => role, assertReadSucceeded() {}, todayKey: () => '2026-12-12', resolveFileUrls: async () => ({}) })
  const remote = (action, payload) => action === 'listWishes' ? service.listWishes('A', payload) : service.write('A', payload, action)
  const partner = fulfilled => service.write('B', { coupleId: 'space', wishId: 'trip', version: couple.wishVersion, fulfilled }, 'fulfillWish')
  return { remote, partner, couple, writes: () => writes }
}

test('A/B 同版本同时完成，B 先写入，A 幂等命中不盖章也不能快捷撤销', async () => {
  const server = sharedWish()
  const run = fixture({ remote: server.remote })
  await run.page.onShow()
  const [b] = await Promise.all([server.partner(true), run.tap('markFulfilled', 'trip')])
  assert.equal(b.applied, true)
  assert.deepEqual([server.writes(), server.couple.wishVersion], [1, 1])
  assert.deepEqual(run.calls.filter(c => c.action === 'fulfillWish').map(c => c.payload.version), [0])
  assert.equal(run.page.findWish('trip').fulfilledByRole, 'B')
  assert.equal(run.page.data.stampId, '')
  assert.equal(run.button('undoRecent'), undefined)
  assert.deepEqual(run.haptics, [])
  await run.page.undoRecent()
  assert.equal(server.writes(), 1)
  run.page.onUnload()
})

for (const stage of ['刷新', '点击', '冲突重试']) {
  test('六秒撤销按原始快照拦截 TA 恢复再完成 · ' + stage, async () => {
    const server = sharedWish()
    const run = fixture({ remote: server.remote })
    await run.page.onShow()
    const redo = async () => { await server.partner(false); await server.partner(true) }
    if (stage === '刷新') {
      const list = run.store.listWishes
      run.store.listWishes = async options => {
        assert.ok(Object.isFrozen(run.page.recent))
        await redo()
        return list(options)
      }
    }
    await run.tap('markFulfilled', 'trip')
    if (stage !== '刷新') {
      assert.ok(run.button('undoRecent'))
      assert.ok(Object.isFrozen(run.page.recent))
      await redo()
      if (stage === '点击') Object.assign(run.page.findWish('trip'), server.couple.wishes[0])
    }
    await run.page.undoRecent()
    assert.equal(run.button('undoRecent'), undefined)
    assert.equal(run.page.data.stampId, '')
    assert.equal(run.page.recentTimer, undefined)
    assert.equal(run.page.findWish('trip').fulfilledByRole, 'B')
    assert.deepEqual([server.writes(), server.couple.wishVersion, server.couple.wishes[0].fulfilled], [3, 3, true])
    const attempts = run.calls.filter(c => c.payload.fulfilled === false)
    assert.deepEqual(attempts.map(c => c.payload.version), stage === '冲突重试' ? [1] : [])
    run.page.onUnload()
  })
}

test('完成后刷新断网，幂等、旧云和跳版回执不能把旧清单推进到新版本', async () => {
  for (const receipt of [{ applied: false, version: 11 }, { version: 11 }, { applied: true, version: 12 }, { applied: true, version: 11 }]) {
    const server = sharedWish()
    server.couple.wishVersion = 10
    server.couple.wishes.push(wish('other'))
    const run = fixture({ remote: async (action, payload) => {
      if (action !== 'fulfillWish') return server.remote(action, payload)
      const result = await server.remote(action, payload)
      server.couple.wishes[1].title = 'TA 的修改'
      server.couple.wishVersion = 12
      return { item: result.item, ...receipt }
    } })
    await run.page.onShow()
    const list = run.store.listWishes
    run.store.listWishes = async () => { throw new Error('offline') }
    await run.tap('markFulfilled', 'trip')
    const merge = receipt.applied === true && receipt.version === 11
    assert.equal(run.page.model.version, merge ? 11 : 10)
    assert.equal(run.page.model.counts.done, Number(merge))
    assert.equal(run.page.findWish('trip').fulfilled, merge)
    assert.equal(run.page.findWish('other').title, 'other')
    run.store.listWishes = list
    await run.page.refresh()
    assert.equal(run.page.model.version, 12)
    assert.equal(run.page.findWish('other').title, 'TA 的修改')
    assert.equal(server.writes(), 1)
    run.page.onUnload()
  }
})

test('旧云无 applied 或已关联时不落印，菜单仍能恢复', async () => {
  for (const linked of [false, true]) {
    const server = sharedWish()
    const run = fixture({ remote: async (action, payload) => {
      const result = await server.remote(action, payload)
      if (action === 'fulfillWish' && result.item.fulfilled) {
        if (linked) result.item.momentId = 'moment'
        else delete result.applied
      }
      return result
    } })
    await run.page.onShow()
    await run.tap('markFulfilled', 'trip')
    assert.equal(run.button('undoRecent'), undefined)
    assert.deepEqual(run.haptics, [])
    run.tap('openMenu', 'trip')
    await run.tap('restoreWish')
    assert.equal(server.couple.wishes[0].fulfilled, false)
    run.page.onUnload()
  }
})

test('清理 JSON 旧票根只影响匹配空间，拒绝冲突归属', async () => {
  const run = fixture()
  const key = 'ours_picked_ticket_v1'
  const ticket = { day: run.today, mode: 'wishes', id: 'trip', pickedAt: '21' }
  const conflict = JSON.stringify({ space: { ...ticket, coupleId: 'other' } })
  run.storage.set(key, conflict)
  await run.page.onShow()
  assert.equal(run.storage.get(key), conflict)
  run.storage.set(key, JSON.stringify({ space: ticket, other: ticket }))
  await run.page.refresh()
  assert.deepEqual(structuredClone(run.storage.get(key)), { other: ticket })
  run.page.onUnload()
})

test('旧云兼容空清单保留今日票根，权威版本零空清单才清理', async () => {
  let supported = false
  const run = fixture({ remote() {
    if (!supported) throw Error('未知 action: listWishes')
    return { version: 0, items: [], counts: { total: 0, open: 0, done: 0 } }
  } })
  const key = 'ours_picked_ticket_v1'
  const ticket = { day: run.today, mode: 'wishes', id: 'trip', pickedAt: 2 }
  run.storage.set(key, { space: ticket })
  await run.page.onShow()
  assert.equal(run.page.model.supported, false)
  assert.deepEqual(run.storage.get(key).space, ticket)
  supported = true
  await run.page.refresh()
  assert.equal(run.page.model.supported, true)
  assert.equal(run.page.model.version, 0)
  assert.equal(run.storage.get(key).space, undefined)
  run.page.onUnload()
})

test('慢刷新失败仍有完整六秒的撤销入口，盖章先启动', async () => {
  const run = fixture({ initial: [wish('甲')] })
  const { page, store } = run
  await page.onShow()
  let fail
  const original = store.listWishes
  store.listWishes = () => new Promise((_, reject) => { fail = reject })
  const pending = run.tap('markFulfilled', '甲')
  await turn()
  assert.equal(page.data.stampId, '甲')
  assert.equal(page.stampTimer._idleTimeout, 720)
  assert.equal(page.data.busy, true)
  assert.equal(page.recentTimer, undefined)
  fail(new Error('offline'))
  await pending
  assert.ok(page.data.error)
  assert.equal(page.data.cards[0].fulfilled, true)
  assert.equal(page.recentTimer._idleTimeout, 6000)
  assert.ok(!run.button('undoRecent').attr.disabled)
  store.listWishes = original
  await run.tap('undoRecent')
  assert.equal(page.data.cards[0].fulfilled, false)
  page.onUnload()
})

test('仅编辑当天同一次赴约票根，纯空白禁止提交', async () => {
  const run = fixture({ initial: [wish('甲')] })
  const key = 'ours_picked_ticket_v1'
  run.storage.set(key, { space: { day: run.today, mode: 'wishes', id: '甲', title: '旧', pickedAt: 9 } })
  await run.page.onShow()
  run.tap('openMenu', '甲')
  run.tap('editWish')
  run.page.titleInput({ detail: { value: '   ' } })
  assert.equal(run.button('saveWish').attr.disabled, true)
  await run.page.saveWish()
  assert.equal(run.calls.length, 1)
  run.page.titleInput({ detail: { value: ' 看海 ' } })
  run.page.noteInput({ detail: { value: '傍晚' } })
  await run.tap('saveWish')
  const ticket = run.storage.get(key).space
  assert.deepEqual([ticket.title, ticket.note, ticket.pickedAt], ['看海', '傍晚', 9])
})

test('坏封面有占位，原回忆仍可打开。邀请前复查会话', async () => {
  const run = fixture({ initial: [wish('甲', { fulfilled: true, momentId: 'm', coverUrl: 'broken' })] })
  await run.page.onShow()
  const cover = run.tree().find(node => node.attr?.binderror === 'onCoverError')
  assert.equal(cover.attr.src, 'broken')
  run.page.onCoverError({ currentTarget: { dataset: { id: '甲', src: 'broken' } } })
  assert.ok(!run.tree().some(node => node.attr?.src === 'broken'))
  run.tap('openMoment', '甲')
  assert.match(run.routes[0].url, /moment-detail\?id=m/)
  const solo = fixture({ bound: false })
  await solo.page.onShow()
  solo.session.couple.memberB = {}
  await solo.page.invitePartner()
  assert.equal(solo.routes.length, 0)
  solo.session.couple.memberB = null
  await solo.page.refresh()
  solo.page.invitePartner()
  assert.equal(solo.routes[0].url, '/pages/bind/bind')
})

test('编辑和刷新迟到时不覆盖新抽出的同名票根，也不删除新票根', async () => {
  const run = fixture({ initial: [wish('甲')] })
  const key = 'ours_picked_ticket_v1'
  const draw = (id, pickedAt) => run.storage.set(key, { space: { day: run.today, mode: 'wishes', id, title: '新票', pickedAt } })
  draw('甲', 7)
  await run.page.onShow()
  run.tap('openMenu', '甲')
  run.tap('editWish')
  run.page.titleInput({ detail: { value: '改名' } })
  const editing = run.tap('saveWish')
  draw('甲', 8)
  await editing
  assert.equal(run.storage.get(key).space.title, '新票')
  let release
  const list = run.store.listWishes
  run.store.listWishes = () => new Promise(resolve => { release = () => resolve(list({ fresh: true })) })
  const reading = run.page.refresh()
  await turn()
  draw('乙', 9)
  release()
  await reading
  assert.equal(run.storage.get(key).space.id, '乙')
  run.page.onUnload()
})

test('P7: 云端 listWishes openOnly=true 仅返回未完成心愿且不查回忆或不签封面', async () => {
  const { wishesService } = require('../cloudfunctions/ours/wishes')
  const couple = {
    wishes: [
      wish('open-1'),
      wish('done-1', { fulfilled: true, momentId: 'm1' }),
      wish('open-2'),
    ],
    wishVersion: 5,
  }
  let momentQueries = 0
  let signCalls = 0
  const db = {
    command: { in: v => v },
    collection(name) {
      if (name === 'moments') momentQueries++
      return {
        where: () => ({ field: () => ({ limit: () => ({ get: async () => ({ data: [{ _id: 'm1', coupleId: 'space', kind: 'post', images: ['cloud://b/moments/space/a.jpg'] }] }) }) }) }),
      }
    },
  }
  const service = wishesService({
    db,
    requireMember: async () => ({ couple }),
    assertReadSucceeded() {},
    todayKey: () => '2026-12-12',
    isLockedCapsule: () => false,
    pickCoverFileID: row => row.images[0],
    cloudFileInPath: () => true,
    resolveFileUrls: async ids => { signCalls += ids.length; return Object.fromEntries(ids.map(id => [id, `https://signed/${id}`])) },
  })
  const openRes = await service.listWishes('a', { coupleId: 'space', openOnly: true })
  assert.deepEqual(openRes.items.map(i => i.id), ['open-1', 'open-2'])
  assert.deepEqual(openRes.counts, { total: 3, open: 2, done: 1 })
  assert.equal(openRes.version, 5)
  assert.equal(momentQueries, 0)
  assert.equal(signCalls, 0)

  const fullRes = await service.listWishes('a', { coupleId: 'space' })
  assert.equal(fullRes.items.length, 3)
  assert.equal(momentQueries, 1)
  assert.equal(signCalls, 1)
  assert.match(fullRes.items.find(i => i.id === 'done-1').coverUrl, /^https:\/\/signed/)
})
