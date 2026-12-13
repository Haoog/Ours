const assert = require('node:assert/strict')
const { execFileSync } = require('node:child_process')
const vm = require('node:vm')
const fs = require('node:fs')
const path = require('node:path')
const { test } = require('node:test')
const ts = require('typescript')

const root = path.join(__dirname, '../miniprogram')
const picks = 'subpages/picks/'
const read = file => fs.readFileSync(path.join(root, file), 'utf8')
const installed = '/Applications/wechatwebdevtools.app/Contents/Resources/app.asar.unpacked/node_modules/wcc-exec/wcc'
const bundled = { darwin: 'mac/wcc', linux: 'linux/wcc', win32: 'windows/wcc.exe' }
const wcc = process.env.WXML_COMPILER || (fs.existsSync(installed) ? installed : require.resolve('miniprogram-compiler/bin/' + bundled[process.platform]))
const template = './' + picks + 'picks.wxml'
const compilerContext = { window: {}, console }
vm.runInNewContext(execFileSync(wcc, [template], { cwd: root, encoding: 'utf8' }), compilerContext)
const render = compilerContext.$gwx(template)
const nodes = node => node && typeof node === 'object' ? [node, ...(node.children || []).flatMap(nodes)] : []
const text = node => typeof node === 'string' ? node : (node.children || []).map(text).join('')
const turn = () => new Promise(resolve => setImmediate(resolve))
const compiled = new Map()
function load(file, dependencies, globals = {}) {
  if (!compiled.has(file)) compiled.set(file, ts.transpileModule(read(file), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText)
  const exports = {}
  const requireFixture = name => {
    assert.ok(Object.hasOwn(dependencies, name), `缺少测试依赖 ${name}`)
    return dependencies[name]
  }
  new Function('exports', 'require', ...Object.keys(globals), compiled.get(file))(exports, requireFixture, ...Object.values(globals))
  return exports
}

const event = dataset => ({ currentTarget: { dataset } })
const input = (field, value) => ({ ...event({ field }), detail: { value } })
const photoId = 'cloud://test/moments/space/picks/test.jpg'
const fields = { title: '', address: '', latitude: null, longitude: null, photoFileId: '', note: '' }
const item = (id, values = {}) => ({ ...fields, id, photoUrl: '', category: 'food', pickedCount: 0, ...values })
function fixture({ items = [], wishes = [], extraWx = {}, handoff } = {}) {
  const state = { items: items.map(row => ({ ...row })), version: 0, ownerValid: true, failWrite: false, failNav: false }
  const log = { cloud: [], native: [], haptics: [], drafts: [], wishReads: [], wishDrafts: [], toasts: [] }
  const storage = new Map()
  const session = { status: 'ready', role: 'A', openid: 'reader', coupleId: 'space', couple: { memberB: {} } }
  const owner = { coupleId: 'space', getCurrent: () => state.ownerValid && session }
  const computedList = () => ({ items: state.items.map(row => ({ ...row })), version: state.version,
    counts: { food: 0, place: 0, movie: 0, total: state.items.length } })
  const callOurs = async (action, payload, options) => {
    log.cloud.push({ action, payload, options })
    if (action === 'listPicks') {
      if (state.pickRead) await state.pickRead
      return computedList()
    }
    if (action === 'registerUploadIntent') return { cloudPath: payload.cloudPath }
    if (action === 'runMediaCleanup') return { ok: true }
    if (action === 'cleanupUploadedFiles') {
      if (state.cleanupWait) await state.cleanupWait
      return { queued: payload.fileIDs.length, acceptedFileIDs: payload.fileIDs }
    }
    if (state.failWrite) throw new Error('模拟写入失败')
    const { pickId, coupleId, version, ...newFields } = payload
    assert.equal(coupleId, 'space')
    const current = state.items.find(row => row.id === pickId)
    if (action === 'updatePick' || action === 'deletePick') {
      if (version !== state.version) throw new Error('签筒版本冲突，请刷新后再试')
    }
    if (action === 'deletePick') {
      state.items = state.items.filter(row => row.id !== pickId)
      return { ok: true, version: ++state.version }
    }
    if (action === 'addPick' && current) return { item: current, version: state.version }
    const saved = action === 'recordPickDraw' ? { ...current, pickedCount: current.pickedCount + 1 } :
      { ...(current || item(pickId)), ...newFields, photoUrl: newFields.photoFileId ? 'https://example.test/photo.jpg' : '' }
    state.items = current ? state.items.map(row => row.id === pickId ? saved : row) : [saved, ...state.items]
    const nextVersion = ++state.version
    if (state.loseReceipt && action === 'addPick') throw new Error('保存回执超时')
    return { item: saved, version: nextVersion }
  }
  const wx = {
    getStorageSync: key => storage.get(key), setStorageSync: (key, value) => storage.set(key, value),
    cloud: { uploadFile(options) { log.native.push(['uploadFile', options]); options.success({ fileID: photoId }) } },
    showToast({ title }) { log.toasts.push(title) },
    stopPullDownRefresh() { log.native.push(['stopPullDownRefresh']) },
    showModal(options) { log.native.push(['showModal', options]); options.success({ confirm: true }) },
    chooseLocation(options) { log.native.push(['chooseLocation', options]); options.success({ name: '河边咖啡', address: '东街 8 号', latitude: 0, longitude: 113 }) },
    chooseMedia(options) { log.native.push(['chooseMedia', options]); options.success({ tempFiles: [{ tempFilePath: '/temp/a.jpg' }] }) },
    previewImage(options) {
      log.native.push(['previewImage', options])
      if (state.previewError) options.fail({ errMsg: state.previewError })
      else options.success?.()
    },
    downloadFile(options) { log.native.push(['downloadFile', options]); options.success({ statusCode: 200, tempFilePath: '/temp/fetched.jpg' }) },
    openLocation(options) { log.native.push(['openLocation', options]); if (state.mapError) options.fail({ errMsg: state.mapError }) },
    setClipboardData(options) { log.native.push(['setClipboardData', options]) },
    navigateTo(options) {
      log.native.push(['navigateTo', options]); if (state.failNav) options.fail({}); else options.success?.()
    },
    ...extraWx,
  }
  const media = load('services/media-upload.ts', {}, { wx })
  const cleanup = load('services/upload-cleanup.ts', { './cloud-api': { callOurs },
    './session': { getSession: () => state.ownerValid && session, getVerifiedReadySession: () => state.ownerValid && session },
  }, { wx })
  const store = load(picks + 'picks-store.ts', { '../../services/cloud-api': { callOurs }, '../../services/media-upload': media,
    '../../services/upload-cleanup': cleanup, '../../services/store': { async listWishes(options) {
      log.wishReads.push(options)
      if (state.wishRead) await state.wishRead
      return state.wishResponse || { items: wishes, version: 7, counts: { total: wishes.length } }
    } } })
  const timers = new Map()
  const intervals = []
  let timerId = 0
  let page
  load(`${picks}picks.ts`, {
    './picks-store': store,
    '../../utils/picked-ticket': load('utils/picked-ticket.ts', {}, { wx }),
    '../../utils/partner-note-hints': load('utils/partner-note-hints.ts', {
      '../services/session': { getVerifiedReadySession: () => session, captureCoupleWriteSession: () => owner },
      '../services/cloud-api': { callOurs: async (action, payload) => {
        assert.equal(action, 'listLoverNotes')
        assert.equal(payload.coupleId, owner.coupleId)
        return state.readNotes ? state.readNotes() : { items: [], version: 0 }
      } },
      './truncate-text': load('utils/truncate-text.ts', {}),
    }),
    '../../app': { getAppInstance: () => ({ waitBoot: async () => {} }) },
    '../../services/session': { captureCoupleWriteSession: () => owner, getVerifiedReadySession: () => session },
    '../../services/date': { todayKey: () => '2026-12-11' },
    '../../services/theme': { getThemeStyle: () => '', isDarkTheme: () => false, syncTheme() {} },
    '../../utils/cloud-url-cache': { resolveCloudUrl(id) {
      log.native.push(['resolveCloudUrl', id])
      return state.resolvePhoto?.(id) ?? Promise.resolve('')
    } },
    '../../utils/haptics': { lightHaptic: () => log.haptics.push('light'), mediumHaptic: () => log.haptics.push('medium') },
    '../../services/moments-list-state': { prepareCollectionTagDraft(draft) {
      log.drafts.push(draft)
      return handoff?.prepareCollectionTagDraft(draft) ?? { token: 'pick-token', cancel: () => log.drafts.push('cancelled') }
    }, prepareWishFulfillDraft(draft) {
      log.wishDrafts.push(draft)
      return { token: 'wish-token', cancel: () => log.wishDrafts.push('cancelled') }
    } },
  }, {
    Page: definition => { page = { ...definition, data: { ...definition.data }, setData(data) { Object.assign(this.data, data) } } },
    wx, Math: Object.assign(Object.create(Math), { random: () => 0.001 }),
    Date: class extends Date { static now() { return state.now ?? Date.now() } },
    setTimeout(callback, delay) { intervals.push(delay); timers.set(++timerId, callback); return timerId },
    clearTimeout(id) { timers.delete(id) },
  })
  const nextTick = () => {
    const [id, callback] = timers.entries().next().value
    timers.delete(id)
    callback()
  }
  const finishDraw = () => { while (timers.size) nextTick() }
  const tree = () => nodes(render(page.data))
  return { page, log, state, storage, intervals, timers, nextTick, finishDraw, tree, wx, session, owner }
}

test('餐签便签只显示对方口味，迟回、模式切换和失败都不阻断摇签', async () => {
  const { page, state, tree, storage } = fixture({ items: [item('one', { title: '晚餐' })] })
  const makeNote = (label, fields = {}) => ({ label, value: '', aboutRole: 'B', category: 'taste', updatedAt: 10, ...fields })
  let resolveNotes
  state.readNotes = () => new Promise(resolve => { resolveNotes = resolve })
  storage.set('ours_picked_ticket_v1', '{broken')
  await page.onShow()
  assert.equal(page.canDraw(), true)
  page.switchMode(event({ id: 'movie' }))
  resolveNotes({ items: [makeNote('不能露脸的旧回执')] })
  await new Promise(setImmediate)
  assert.deepEqual([...page.data.tasteHints], [])
  state.readNotes = async () => ({ items: [makeNote('自己的记录', { aboutRole: 'A' }), makeNote('戒圈', { category: 'size', pinned: true }),
    makeNote('少辣'), makeNote('三分糖', { pinned: true }), makeNote('去冰'), makeNote('第五条', { updatedAt: 0 })] })
  page.switchMode(event({ id: 'food' }))
  await new Promise(setImmediate)
  assert.deepEqual([...page.data.tasteHints], ['三分糖', '少辣', '去冰'])
  assert.ok(tree().some(node => node.attr?.bindtap === 'openTasteNotes'))
  state.readNotes = async () => { throw new Error('offline') }
  page.onHide()
  await page.onShow()
  await new Promise(setImmediate)
  assert.deepEqual([...page.data.tasteHints], [])
  assert.equal(page.canDraw(), true)
  page.onUnload()
})

for (const [title, address, photo] of [
  [true, false, false], [false, true, false], [false, false, true], [true, true, false],
  [true, false, true], [false, true, true], [true, true, true], [false, false, false],
]) {
  test(`录入 名称=${title} 地址=${address} 照片=${photo}`, async () => {
    const { page, log } = fixture()
    await page.onShow()
    page.openEditor(event({}))
    page.editText(input('title', title ? ' 晚餐 ' : '  '))
    page.editText(input('address', address ? ' 东街  ' : '  '))
    if (photo) await page.choosePhoto()
    page.editText(input('note', '招牌很好吃'))
    assert.equal(page.data.canSave, title || address || photo)
    assert.equal(log.native.some(([name]) => name === 'uploadFile'), false)
    await page.savePick()
    const writes = log.cloud.filter(({ action }) => action === 'addPick')
    if (!title && !address && !photo) {
      assert.equal(writes.length, 0)
      assert.equal(page.data.editing, true)
      return
    }
    assert.equal(writes.length, 1)
    assert.equal(page.data.editing, false)
    const { payload } = writes[0]
    assert.equal(payload.title, title ? '晚餐' : '')
    assert.equal(payload.address, address ? '东街' : '')
    assert.equal(payload.note, '招牌很好吃')
    assert.equal(payload.photoFileId, photo ? photoId : '')
    assert.equal(payload.category, 'food')
    if (photo) {
      const [intent] = log.cloud.filter(({ action }) => action === 'registerUploadIntent')
      assert.ok(log.cloud.indexOf(intent) < log.cloud.indexOf(writes[0]))
      assert.match(intent.payload.cloudPath, /^moments\/space\/picks\/\d{13}_[a-z0-9]{12}\.jpg$/)
      assert.equal(log.native.find(([name]) => name === 'uploadFile')[1].cloudPath, intent.payload.cloudPath)
    }
  })
}

test('取消选图和放弃未提交的照片均不上传', async () => {
  let attempt = 0
  const { page, log } = fixture({ extraWx: { chooseMedia(options) {
    if (!attempt++) options.fail({ errMsg: 'chooseMedia:fail cancel' })
    else options.success({ tempFiles: [{ tempFilePath: 'selected.png' }] })
  } } })
  await page.onShow()
  page.openEditor(event({}))
  await page.choosePhoto()
  assert.equal(page.data.form.localPhoto, '')
  assert.deepEqual(log.toasts, [])
  await page.choosePhoto()
  assert.equal(page.data.canSave, true)
  page.closeEditor()
  assert.deepEqual(log.cloud.map(({ action }) => action), ['listPicks'])
})

test('提交失败保持表单及登记过的照片，原稿重试复用文件和编号', async () => {
  const { page, log, state } = fixture()
  await page.onShow()
  page.openEditor(event({}))
  await page.choosePhoto()
  state.failWrite = true
  await page.savePick()
  assert.equal(page.data.editing, true)
  assert.equal(page.data.canSave, true)
  assert.equal(page.data.busy, false)
  state.failWrite = false
  await page.savePick()
  const writes = log.cloud.filter(({ action }) => action === 'addPick')
  assert.equal(writes.length, 2)
  assert.equal(writes[0].payload.pickId, writes[1].payload.pickId)
  assert.equal(log.cloud.filter(({ action }) => action === 'registerUploadIntent').length, 1)
  assert.equal(log.native.filter(([name]) => name === 'uploadFile').length, 1)
  assert.equal(page.data.pool[0].photoFileId, photoId)
})

for (const end of ['取消', '关闭抽屉', '移除照片', '替换照片', '卸载']) {
  test('保存失败后' + end + '立即交互并异步登记且只清理废弃上传', async () => {
    const original = 'cloud://test/moments/space/picks/old.jpg'
    const { page, tree, log, state, storage } = fixture({ items: [item('a', { title: '晚餐', photoFileId: original })] })
    await page.onShow()
    page.openEditor(event({ id: 'a' }))
    await page.choosePhoto()
    state.failWrite = true
    await page.savePick()
    assert.equal(page.pendingPhoto.id, photoId)
    assert.equal(state.items[0].photoFileId, original)
    assert.ok(!log.cloud.some(({ action }) => action === 'cleanupUploadedFiles'))
    let acknowledge
    state.cleanupWait = new Promise(resolve => { acknowledge = resolve })
    if (end === '取消') {
      const cancel = tree().find(node => node.attr?.bindtap === 'closeEditor')
      assert.equal(text(cancel), '取消')
      page[cancel.attr.bindtap]()
    } else if (end === '关闭抽屉') {
      const drawer = tree().find(node => node.attr?.bindclose === 'stashEditor')
      assert.ok(drawer)
      page[drawer.attr.bindclose]()
      await turn()
      assert.ok(!log.cloud.some(({ action }) => action === 'cleanupUploadedFiles'))
      page.openEditor(event({ id: 'a' }))
      assert.equal(page.pendingPhoto.id, photoId)
      assert.equal(page.data.form.localPhoto, '/temp/a.jpg')
      page.closeEditor()
    } else if (end === '移除照片') page.removePhoto()
    else if (end === '替换照片') await page.choosePhoto()
    else page.onUnload()
    assert.equal(page.pendingPhoto, undefined)
    if (end === '取消' || end === '关闭抽屉') assert.equal(page.data.editing, false)
    if (end === '移除照片') assert.equal(page.data.form.photoFileId, '')
    if (end === '替换照片') assert.equal(page.data.form.localPhoto, '/temp/a.jpg')
    await turn()
    assert.deepEqual(log.cloud.filter(({ action }) => action === 'cleanupUploadedFiles').map(({ payload }) => payload),
      [{ coupleId: 'space', fileIDs: [photoId] }])
    assert.deepEqual(storage.get('OURS_UPLOAD_CLEANUP_V1').map(entry => entry.fileID), [photoId])
    acknowledge()
    await turn()
    assert.deepEqual(storage.get('OURS_UPLOAD_CLEANUP_V1'), [])
  })
}

test('新增纯照片签保存失败后，移除照片会登记清理并让空表单无法保存', async () => {
  const { page, log, state } = fixture()
  await page.onShow()
  page.openEditor(event({}))
  await page.choosePhoto()
  state.failWrite = true
  await page.savePick()
  page.removePhoto()
  assert.equal(page.data.canSave, false)
  assert.equal(page.data.form.localPhoto, '')
  await turn()
  assert.deepEqual(log.cloud.find(({ action }) => action === 'cleanupUploadedFiles').payload.fileIDs, [photoId])
})

test('保存回执超时后重试收到原照片，已落库文件退出时不提交清理', async () => {
  const { page, log, state } = fixture()
  await page.onShow()
  page.openEditor(event({}))
  await page.choosePhoto()
  state.loseReceipt = true
  await page.savePick()
  assert.equal(state.items[0].photoFileId, photoId)
  assert.equal(page.data.editing, true)
  page.editText(input('title', '新标题'))
  await page.savePick()
  assert.equal(page.data.editId, state.items[0].id)
  assert.equal(page.data.form.photoFileId, photoId)
  page.closeEditor()
  await turn()
  assert.ok(!log.cloud.some(({ action }) => action === 'cleanupUploadedFiles'))
})

test('地图回填、手改地址和主动清坐标', async () => {
  const { page, state, tree } = fixture()
  await page.onShow()
  page.openEditor(event({}))
  await page.chooseLocation()
  assert.equal(page.data.form.title, '河边咖啡')
  assert.equal(page.data.form.address, '东街 8 号')
  assert.equal(page.data.form.latitude, 0)
  page.editText(input('title', '保留自填名称'))
  page.clearCoordinates()
  assert.equal(page.data.form.latitude, null)
  assert.equal(page.data.form.address, '东街 8 号')
  await page.chooseLocation()
  assert.equal(page.data.form.title, '保留自填名称')
  page.editText(input('address', '新地址'))
  assert.match(tree().map(text).join(''), /地图定位仍在原位置/)
  await page.savePick()
  assert.equal(state.items[0].address, '新地址')
  assert.equal(state.items[0].latitude, 0)
  assert.equal(state.items[0].longitude, 113)
  page.openEditor(event({ id: state.items[0].id }))
  page.editText(input('address', '   '))
  assert.equal(page.data.form.latitude, null)
  assert.equal(page.data.form.longitude, null)
})

test('跨类别票根读取失败后，按钮、传感器、收下和写回忆均禁止使用旧签池', async () => {
  let shake
  const { page, state, storage, log, tree } = fixture({ items: [item('a', { title: '咖啡' })], extraWx: {
    onAccelerometerChange(fn) { shake = fn }, startAccelerometer() {}, offAccelerometerChange() {}, stopAccelerometer() {},
  } })
  const ticket = { id: 'b', mode: 'wishes', day: '2026-12-11', title: '看海', pickedAt: 51 }
  storage.set('ours_picked_ticket_v1', { space: ticket })
  page.onLoad({ mode: 'food' })
  state.wishRead = Promise.resolve()
  await page.onShow()
  assert.equal(page.canDraw(), true)
  const old = page.data.pool[0]
  storage.set('ours_picked_ticket_v1', { space: ticket })
  page.setData({ ticket })
  let reject
  state.wishRead = new Promise((_, fail) => { reject = fail })
  const request = page.reopenTicket()
  assert.equal(page.canDraw(), false)
  await turn()
  reject(new Error('offline'))
  await request
  assert.equal(page.data.mode.id, 'wishes')
  assert.ok(page.data.error)
  page.setData({ pool: [old] })
  shake({ x: 0, y: 0, z: 0 })
  shake({ x: 4, y: 0, z: 0 })
  assert.equal(page.data.result, null)
  page.setData({ result: old })
  page.shake()
  page.takeResult()
  await page.writeMemory()
  assert.equal(log.haptics.length + log.drafts.length + log.wishDrafts.length, 0)
  assert.deepEqual(storage.get('ours_picked_ticket_v1').space, ticket)
  assert.ok(tree().filter(n => ['shake', 'takeResult', 'writeMemory'].includes(n.attr?.bindtap)).every(n => n.attr.disabled))
  page.setData({ error: '' })
  assert.equal(page.canDraw(), false)
  page.onUnload()
})

test('同一票根编辑和新读取对齐内容，旧版本和换空间不能抽签', async () => {
  const { page, state, storage, session } = fixture({ items: [item('a', { title: '咖啡', photoFileId: photoId })] })
  await page.onShow()
  page.shake()
  page.takeResult()
  await page.drawWrites
  const ticket = () => storage.get('ours_picked_ticket_v1').space
  const at = ticket().pickedAt
  page.openEditor(event({ id: 'a' }))
  await page.chooseLocation()
  page.editText(input('title', '新店'))
  page.editText(input('note', '靠窗'))
  page.removePhoto()
  await page.savePick()
  assert.deepEqual([ticket().title, ticket().address, ticket().note, ticket().latitude, ticket().longitude,
    ticket().photoFileId, ticket().photoUrl, ticket().pickedAt], ['新店', '东街 8 号', '靠窗', 0, 113, '', '', at])
  state.items[0].title = '另一半改的'
  await page.refresh()
  assert.equal(ticket().title, '另一半改的')
  assert.equal(page.canDraw(), true)
  session.coupleId = 'other'
  assert.equal(page.canDraw(), false)
  session.coupleId = 'space'
  page.readRevision++
  assert.equal(page.canDraw(), false)
})

test('只有确认单人空间才能邀请，连接异常可恢复', async () => {
  const { page, session, tree, log } = fixture()
  session.status = 'pending'
  await page.onShow()
  assert.ok(tree().some(node => node.attr?.bindtap === 'refresh' && text(node).includes('恢复连接')))
  session.status = 'ready'
  session.couple.memberB = null
  await page.refresh()
  assert.ok(tree().some(node => node.attr?.bindtap === 'invitePartner'))
  page.invitePartner()
  assert.equal(log.native.at(-1)[1].url, '/pages/bind/bind')
})

test('替换照片、移除照片和取出签，提交时使用当前版本', async () => {
  const { page, log, state } = fixture({ items: [item('a', { title: '晚餐', photoFileId: 'cloud://test/old.jpg', photoUrl: 'https://example.test/old.jpg' })] })
  await page.onShow()
  page.openEditor(event({ id: 'a' }))
  await page.choosePhoto()
  await page.savePick()
  page.openEditor(event({ id: 'a' }))
  page.removePhoto()
  await page.savePick()
  await page.removePick(event({ id: 'a' }))
  const actions = log.cloud.filter(({ action }) => action === 'updatePick' || action === 'deletePick')
  assert.deepEqual(actions.map(({ action, payload }) => [action, payload.version, payload.photoFileId]), [
    ['updatePick', 0, photoId], ['updatePick', 1, ''], ['deletePick', 2, undefined],
  ])
  assert.equal(state.items.length, 0)
  assert.equal(page.data.pool.length, 0)
})

test('版本冲突保留草稿，另一端编辑过的签须重新打开才可更新', async () => {
  const { page, log, state } = fixture({ items: [item('a', { title: '原选项' })] })
  await page.onShow()
  page.openEditor(event({ id: 'a' }))
  page.editText(input('title', '本地输入'))
  state.items[0] = { ...state.items[0], title: '另一端输入' }
  state.version++
  await page.savePick()
  await page.savePick()
  assert.equal(page.data.editing, true)
  assert.equal(page.data.form.title, '本地输入')
  assert.equal(state.items[0].title, '另一端输入')
  assert.equal(log.cloud.filter(({ action }) => action === 'updatePick').length, 1)
})

test('摇签间隔逐步加长、落定振动一次、再摇避开上一项', async () => {
  const { page, log, intervals, finishDraw } = fixture({ items: [item('a', { title: '甲' }), item('b', { title: '乙' })] })
  await page.onShow()
  page.shake()
  page.shake()
  assert.equal(page.data.result, null)
  finishDraw()
  await page.drawWrites
  assert.equal(page.data.result.id, 'a')
  assert.deepEqual(intervals, [70, 95, 125, 165, 220, 280])
  assert.equal(intervals.reduce((sum, ms) => sum + ms, 0), 955)
  assert.deepEqual(log.haptics, ['light', 'medium'])
  page.shake()
  finishDraw()
  await page.drawWrites
  assert.equal(page.data.result.id, 'b')
  assert.deepEqual(log.cloud.filter(({ action }) => action === 'recordPickDraw').map(({ payload }) => payload.pickId), ['a', 'b'])
  assert.deepEqual(page.data.pool.map(row => row.pickedCount), [1, 1])
})

test('隐藏、卸载和切换分类分别取消定时器和未完成的摇签', async () => {
  for (const stop of ['onHide', 'onUnload', 'switchMode']) {
    const { page, log, timers, nextTick, finishDraw } = fixture({ items: [item('a'), item('b')] })
    await page.onShow()
    page.shake()
    nextTick()
    assert.equal(timers.size, 1)
    await page[stop](event({ id: 'place' }))
    assert.equal(timers.size, 0)
    finishDraw()
    assert.equal(page.data.result, null)
    assert.ok(!log.haptics.includes('medium'))
    assert.ok(!log.cloud.some(({ action }) => action === 'recordPickDraw'))
  }
})

test('计数请求失败时仍可收下结果，只有一支签也能再摇', async () => {
  const { page, log, state, finishDraw } = fixture({ items: [item('a', { title: '唯一候选' })] })
  await page.onShow()
  state.failWrite = true
  for (let i = 0; i < 2; i++) {
    page.shake()
    finishDraw()
    await page.drawWrites
    assert.equal(page.data.result.id, 'a')
  }
  page.takeResult()
  assert.equal(page.data.result, null)
  assert.deepEqual(log.toasts, [])
})

test('两支纯照片签滚屏渲染专属签号和各自缩略图，照片独占时阻止移除', async () => {
  const urls = ['https://example.test/a.jpg', 'https://example.test/b.jpg']
  const { page, tree, log, nextTick, finishDraw } = fixture({ items: [item('a', { photoFileId: photoId, photoUrl: urls[0] }),
    item('b', { photoFileId: photoId.replace('test.jpg', 'second.jpg'), photoUrl: urls[1] })] })
  await page.onShow()
  page.shake()
  for (const index of [1, 0]) {
    const frame = tree().find(node => node.attr?.class === 'picks-roll-entry')
    assert.equal(text(frame), '照片签 #' + (index + 1))
    assert.equal(nodes(frame).find(node => node.tag === 'wx-image').attr.src, urls[index])
    nextTick()
  }
  finishDraw()
  await page.drawWrites
  page.openEditor(event({ id: 'a' }))
  page.removePhoto()
  assert.equal(page.data.form.photoFileId, photoId)
  assert.equal(page.data.canSave, true)
  assert.equal(log.toasts.at(-1), '请先填写名称或地址后再移除照片')
  page.editText(input('address', ' 东街 '))
  page.removePhoto()
  assert.equal(page.data.form.photoFileId, '')
  assert.equal(page.data.canSave, true)
})

test('列表和结果券失效照片显示重试占位，重取签链且忽略旧的错误事件', async () => {
  const oldUrl = 'https://example.test/old.jpg'
  const newUrl = 'https://example.test/refreshed.jpg'
  const { page, tree, state, log, finishDraw } = fixture({ items: [item('a', { photoFileId: photoId, photoUrl: oldUrl })] })
  await page.onShow()
  page.shake()
  finishDraw()
  await page.drawWrites
  const images = () => tree().filter(node => node.attr?.binderror === 'onPhotoError')
  assert.equal(images().length, 2)
  const error = image => event({ id: image.attr['data-id'], src: image.attr['data-src'], attempt: image.attr['data-attempt'] })
  const stale = error(images()[0])
  page.onPhotoError(stale)
  assert.equal(images().length, 0)
  const retries = tree().filter(node => node.attr?.bindtap === 'openPickPhoto')
  assert.deepEqual(retries.map(node => node.attr.ariaLabel), ['重试加载 照片签 #1', '重试加载签面照片'])
  state.items[0].photoUrl = newUrl
  await page.openPickPhoto(event({ id: retries[1].attr['data-id'] }))
  assert.deepEqual(images().map(node => node.attr.src), [newUrl, newUrl])
  page.onPhotoError(stale)
  assert.equal(images().length, 2)
  await page.openPickPhoto(event({ id: 'a' }))
  assert.equal(log.native.at(-1)[1].current, newUrl)
})

for (const photo of [{ photoFileId: photoId }, { photoUrl: 'https://example.test/legacy.jpg' }]) {
  test('纯照片签使用临时交接入口且未落盘 ' + (photo.photoFileId ? '云文件' : '旧链接'), async () => {
    const { page, log, finishDraw, storage } = fixture({ items: [item('a', photo)] })
    await page.onShow()
    page.shake()
    finishDraw()
    await page.writeMemory()
    assert.equal(log.drafts[0].tag, 'food')
    assert.equal(log.native.at(-1)[1].url, '/pages/compose/compose?collectionTagDraft=pick-token')
    assert.equal(storage.size, 0)
    assert.equal(page.data.result, null)
  })
}

test('未赴之约按需加载、只摇未实现心愿、交接标题与版本', async () => {
  const { page, log, finishDraw } = fixture({ wishes: [
    { id: 'w1', title: '一起去海边', fulfilled: false, note: '看日落' }, { id: 'w2', title: '去公园', fulfilled: true },
  ] })
  await page.onShow()
  assert.deepEqual(log.cloud.map(({ action }) => action), ['listPicks'])
  await page.switchMode(event({ id: 'wishes' }))
  assert.deepEqual(page.data.pool.map(({ id }) => id), ['w1'])
  assert.equal(log.wishReads.length, 1)
  assert.equal(log.wishReads[0].fresh, true)
  assert.equal(log.wishReads[0].openOnly, true)
  page.openEditor(event({}))
  assert.equal(page.data.editing, false)
  page.shake()
  finishDraw()
  assert.equal(page.data.result.note, '看日落')
  await page.writeMemory()
  assert.deepEqual(log.wishDrafts, [{ coupleId: 'space', wishId: 'w1', title: '一起去海边', version: 7 }])
  assert.equal(log.native[0][1].url, '/pages/compose/compose?wishFulfill=wish-token')
  assert.ok(!log.cloud.some(({ action }) => action === 'recordPickDraw'))
})

test('结果照片预览、有效零坐标导航、导航失败复制地址', async () => {
  const { page, log, state, finishDraw } = fixture({ items: [item('a', {
    title: '电影院', address: '西街', latitude: 0, longitude: 120, photoFileId: photoId, photoUrl: 'https://example.test/a.jpg',
  })] })
  await page.onShow()
  page.shake()
  finishDraw()
  await page.openPickPhoto(event({ id: page.data.result.id }))
  page.openAddress()
  state.mapError = 'openLocation:fail denied'
  page.openAddress()
  state.mapError = 'openLocation:fail cancel'
  page.openAddress()
  assert.deepEqual(log.native.map(([name]) => name), ['previewImage', 'openLocation', 'openLocation', 'setClipboardData', 'openLocation'])
  assert.equal(log.native[0][1].current, 'https://example.test/a.jpg')
  assert.equal(log.native[1][1].latitude, 0)
  assert.equal(log.native[1][1].name, '电影院')
  assert.equal(log.native[3][1].data, '西街')
})

test('列表、结果券和编辑器先换取 HTTPS 链接再预览，已选本地照片直接预览', async () => {
  const { page, state, log, finishDraw } = fixture({ items: [item('a', { photoFileId: photoId, address: '东街' })] })
  await page.onShow()
  let resolveLink
  state.resolvePhoto = () => new Promise(resolve => { resolveLink = resolve })
  const previewUrl = 'https://example.test/signed.jpg'
  const checkPreview = async open => {
    const pending = open()
    assert.deepEqual(log.native.at(-1), ['resolveCloudUrl', photoId])
    resolveLink(previewUrl)
    await pending
    const [name, { current, urls }] = log.native.at(-1)
    assert.equal(name, 'previewImage')
    assert.equal(current, previewUrl)
    assert.deepEqual(urls, [previewUrl])
  }
  await checkPreview(() => page.openPickPhoto(event({ id: 'a' })))
  page.shake()
  finishDraw()
  await checkPreview(() => page.openPickPhoto(event({ id: 'a' })))
  page.closeResult()
  page.openEditor(event({ id: 'a' }))
  assert.equal(page.data.form.photoUrl, photoId)
  await checkPreview(() => page.previewPhoto(event({ url: photoId })))
  await page.choosePhoto()
  await page.previewPhoto(event({ url: page.data.form.photoUrl }))
  assert.deepEqual(log.native.slice(-2).map(([name]) => name), ['chooseMedia', 'previewImage'])
  assert.equal(log.native.at(-1)[1].current, '/temp/a.jpg')
})

test('空链接、不安全链接和换链失败均提示重试，返回后忽略旧预览回执', async () => {
  const { page, state, log } = fixture({ items: [item('a', { photoFileId: photoId })] })
  await page.onShow()
  const open = () => page.openPickPhoto(event({ id: 'a' }))
  for (const resolvePhoto of [async () => '', async () => 'http://example.test/photo.jpg', async () => { throw new Error('断网') }]) {
    state.resolvePhoto = resolvePhoto
    await open()
  }
  assert.equal(log.native.filter(([name]) => name === 'previewImage').length, 0)
  assert.deepEqual(log.toasts, Array(3).fill('暂时打不开这张照片，请重试'))
  let resolveLink
  state.resolvePhoto = () => new Promise(resolve => { resolveLink = resolve })
  const stale = open()
  page.onHide()
  await page.onShow()
  resolveLink('https://example.test/old.jpg')
  await stale
  assert.equal(log.native.filter(([name]) => name === 'previewImage').length, 0)
  state.resolvePhoto = async () => 'https://example.test/new.jpg'
  await open()
  assert.equal(log.native.at(-1)[1].current, 'https://example.test/new.jpg')
  state.previewError = 'previewImage:fail download failed'
  await open()
  assert.equal(log.toasts.length, 4)
  assert.equal(log.toasts.at(-1), '暂时打不开这张照片，请重试')
  state.previewError = 'previewImage:fail cancel'
  await open()
  assert.equal(log.toasts.length, 4)
})

test('仅址结果直接复制，普通签交接失败后取消内存令牌并可重试', async () => {
  const { page, log, state, finishDraw, storage } = fixture({ items: [item('a', { address: '北街' })] })
  await page.onShow()
  page.shake()
  finishDraw()
  page.openAddress()
  assert.deepEqual(log.native.map(([name]) => name), ['setClipboardData'])
  state.failNav = true
  await page.writeMemory()
  assert.equal(log.drafts[0].tag, 'food')
  assert.equal(log.drafts[1], 'cancelled')
  assert.equal(storage.size, 0)
  assert.equal(page.data.result.id, 'a')
  state.failNav = false
  await page.writeMemory()
  assert.equal(log.native.at(-1)[1].url, '/pages/compose/compose?collectionTagDraft=pick-token')
  assert.equal(storage.size, 0)
  assert.equal(page.data.result, null)
})

test('普通签从结果券进入真实合成页，完整预填，退出无草稿且令牌不可重放', async () => {
  const handoff = load('services/moments-list-state.ts', { './moments-feed-cache': {} })
  const date = load('services/date.ts', {})
  for (const scenario of [
    { category: 'food', tag: 'food', latitude: null, longitude: null },
    { category: 'place', tag: 'date', latitude: 0, longitude: 113 },
  ]) {
    const { category, tag, latitude, longitude } = scenario
    const title = '河边咖啡', note = '想试手冲', address = '东街 8 号'
    const run = fixture({ handoff, items: [item('a', { category, title, note, address, latitude, longitude, photoFileId: photoId,
      photoUrl: 'https://example.test/temporary.jpg' })] })
    const { page, session, owner, storage, log, finishDraw } = run
    await page.onShow()
    if (category !== 'food') await page.switchMode(event({ id: category }))
    page.shake()
    finishDraw()
    await page.writeMemory()
    assert.equal(storage.size, 0, '跳转前没有写草稿')
    const url = new URL(log.native.find(([name]) => name === 'navigateTo')[1].url, 'https://test.invalid')
    const options = Object.fromEntries(url.searchParams)
    assert.deepEqual(Object.keys(options), ['collectionTagDraft'])

    let compose, back = 0
    const wx = { ...run.wx, getStorageInfoSync: () => ({ keys: [...storage.keys()] }), getSystemInfoSync: () => ({}),
      navigateBack: ({ success }) => { back++; success() } }
    const sessions = { captureCoupleWriteSession: () => owner, getVerifiedReadySession: () => session,
      getSession: () => session, requireSession: () => session }
    const drafts = load('services/compose-draft.ts', { './session': sessions, './date': date }, { wx })
    const open = async () => {
      load('pages/compose/compose.ts', {
        '../../utils/picked-ticket': load('utils/picked-ticket.ts', {}, { wx }),
        '../../services/compose-draft': drafts, '../../services/moments-list-state': handoff,
        '../../services/date': date, '../../services/session': sessions,
        '../../services/page-boot': { ensureCloudReadyState: async () => 'ready' },
        '../../services/store': { getIdentity: () => session, getCouple: () => session.couple },
        '../../services/moments-feed-cache': {}, '../../utils/cloud-url-cache': {}, '../../utils/haptics': {},
        '../../services/theme': { getThemeStyle: () => '', syncTheme() {} },
        '../../utils/moment-time': load('utils/moment-time.ts', { '../services/date': date }),
        '../../utils/tags': load('utils/tags.ts', {}), './compose-store': {}, './live-photo-util': {},
        './compose-draft-writer': load('pages/compose/compose-draft-writer.ts', { '../../services/date': date, '../../services/compose-draft': drafts }, { wx }),
      }, { wx, Page: definition => { compose = { ...definition, setData(patch) { Object.assign(this.data, patch) } } },
        setTimeout() {}, clearTimeout() {} })
      await compose.onLoad(options)
    }
    await open()
    assert.equal(compose.data.editError, '')
    assert.equal(compose.data.content, [title, note, address].join('\n'))
    assert.equal(compose.data.tagSelected, tag)
    assert.deepEqual(compose.data.images, [photoId])
    assert.deepEqual(compose.data.locationFull, latitude === null ? null : { name: title, address, latitude, longitude })
    assert.equal(compose.data.canPost, true)
    await compose.onCancel()
    assert.equal(back, 1)
    compose.onHide()
    compose.onUnload()
    await drafts.waitForComposeDraftSave('', compose.draftId)
    assert.equal(storage.size, 0, '退出后主草稿和独立草稿均未落盘')
    assert.deepEqual(drafts.listAdditionalComposeDrafts(), [])
    await open()
    assert.match(compose.data.editError, /入口已失效/)
    assert.equal(compose.data.content, '')
    assert.deepEqual(compose.data.images, [])
    compose.onUnload()
  }
})

test('快速切过三类时复用首次慢读和已加载列表，下拉刷新读取新数据', async () => {
  const { page, log, state, finishDraw } = fixture({ items: [item('f'), item('p', { category: 'place' }), item('m', { category: 'movie' })] })
  let loaded
  state.pickRead = new Promise(resolve => { loaded = resolve })
  const first = page.onShow()
  page.switchMode(event({ id: 'place' }))
  page.switchMode(event({ id: 'movie' }))
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(log.cloud.map(entry => entry.action), ['listPicks'])
  loaded()
  await first
  assert.deepEqual(page.data.pool.map(row => row.id), ['m'])
  for (const [category, id] of [['food', 'f'], ['place', 'p'], ['movie', 'm']]) {
    page.switchMode(event({ id: category }))
    assert.equal(page.data.loading, false)
    assert.deepEqual(page.data.pool.map(row => row.id), [id])
  }
  assert.equal(log.cloud.length, 1)
  page.shake()
  finishDraw()
  await page.writeMemory()
  assert.equal(log.drafts[0].tag, 'date')
  state.items = state.items.filter(row => row.id !== 'm')
  await page.onPullDownRefresh()
  assert.equal(log.cloud.filter(entry => entry.action === 'listPicks').length, 2)
  assert.equal(page.data.pool.length, 0)
  assert.equal(log.native.at(-1)[0], 'stopPullDownRefresh')
})

test('摇一摇使用三轴增量，拦截小幅移动、抽屉、进行中与 1.5 秒冷却内的动作', async () => {
  let listen
  const { page, state, log, tree, finishDraw } = fixture({ items: [item('first', { title: '晚餐', pickedCount: 3 }), item('second')], extraWx: {
    onAccelerometerChange(callback) { listen = callback }, offAccelerometerChange() {},
    startAccelerometer() {}, stopAccelerometer() {},
  } })
  state.now = 2000
  await page.onShow()
  assert.ok(tree().some(node => text(node).trim() === '点按钮，或轻晃手机摇一签'))
  const sample = (x, y = x, z = x) => listen({ x, y, z })
  sample(0)
  sample(.2)
  assert.equal(page.data.drawing, false)
  page.openEditor(event({}))
  sample(-1)
  assert.equal(page.data.drawing, false)
  page.closeEditor()
  sample(0)
  assert.equal(page.data.drawing, true)
  state.now += 1900
  sample(-1)
  assert.deepEqual(log.haptics, ['light'])
  finishDraw()
  await page.drawWrites
  assert.equal(page.data.result.pickedCount, 4)
  assert.ok(tree().some(node => node.attr?.class === 'picks-ticket-serial' && text(node).trim() === 'NO. 0001'))
  assert.ok(tree().some(node => node.attr?.class === 'picks-stamp' && text(node).trim() === '第 4 次摇中'))
  sample(0)
  assert.equal(page.data.drawing, false)
  page.closeResult()
  page.shake()
  finishDraw()
  page.closeResult()
  state.now += 1500
  sample(-1)
  assert.equal(page.data.drawing, false)
  state.now++
  sample(0)
  assert.equal(page.data.drawing, true)
  page.onHide()
})

test('传感器在隐藏和卸载时注销并停止，重入只装一次且忽略旧回调', async () => {
  const registered = [], removed = [], started = []
  let stops = 0
  const { page } = fixture({ items: [item('a', { title: '晚餐' })], extraWx: {
    startAccelerometer(options) { started.push(options) },
    onAccelerometerChange(callback) { registered.push(callback) },
    offAccelerometerChange(callback) { removed.push(callback) },
    stopAccelerometer() { stops++ },
  } })
  await page.onShow()
  await page.onShow()
  assert.equal(registered.length, 1)
  assert.equal(started[0].interval, 'ui')
  page.onHide()
  assert.deepEqual(removed, [registered[0]])
  assert.equal(stops, 1)
  await page.onShow()
  assert.equal(registered.length, 2)
  started[0].fail()
  for (const x of [0, 2]) registered[0]({ x, y: 0, z: 0 })
  assert.equal(page.data.drawing, false)
  assert.equal(stops, 1)
  page.onUnload()
  assert.deepEqual(removed, registered)
  assert.equal(stops, 2)
  for (const x of [0, 2]) registered[1]({ x, y: 0, z: 0 })
  assert.equal(page.data.drawing, false)
})

test('带 mode 参数直达四类签筒，未知值回退且心愿签只读未赴约', async () => {
  for (const mode of ['wishes', 'food', 'place', 'movie', 'unknown']) {
    const { page, log, finishDraw } = fixture({ items: [item('meal'), item('trip', { category: 'place' }), item('film', { category: 'movie' })],
      wishes: [{ id: 'open', title: '散步', fulfilled: false }, { id: 'done', title: '已完成', fulfilled: true }] })
    page.onLoad({ mode })
    await page.onShow()
    assert.equal(page.data.mode.id, mode === 'unknown' ? 'food' : mode)
    if (mode === 'wishes') {
      assert.equal(log.cloud.length, 0)
      assert.equal(log.wishReads.length, 1)
      assert.deepEqual(page.data.pool.map(row => row.id), ['open'])
      for (const count of [1, 2]) {
        page.shake()
        finishDraw()
        assert.equal(page.data.result.pickedCount, count)
      }
    } else {
      assert.equal(log.wishReads.length, 0)
      assert.equal(page.data.pool.length, 1)
    }
  }
})

test('原生页面结构包含四类签、票券、独立录入和必要交互', () => {
  const wxml = read(`${picks}picks.wxml`)
  const wxss = read(`${picks}picks.wxss`)
  const config = JSON.parse(read(`${picks}picks.json`))
  assert.equal(config.navigationStyle, 'custom')
  assert.equal(config.enablePullDownRefresh, true)
  assert.deepEqual(Array.from(wxml.matchAll(/<bottom-sheet[^>]+max-height="([^"]+)"/g), match => match[1]), ['86vh', '88vh'])
  assert.ok(config.usingComponents['bottom-sheet'])
  assert.equal((wxml.match(/<bottom-sheet\b/g) || []).length, 2)
  assert.doesNotMatch(wxml, /name="map-pin"/)
  assert.equal((wxml.match(/<ui-icon\b[^>]*name="pin"/g) || []).length, 2)
  const fields = nodes(render({ editing: true, form: {} })).filter(node => node.attr?.bindinput === 'editText')
  assert.deepEqual(fields.map(node => [node.attr['data-field'], node.attr.cursorSpacing]),
    [['title', '36'], ['address', '36'], ['note', '36']])
  assert.doesNotMatch(wxml, /open-type\s*=\s*["']share|转发|分享/)
  for (const binding of ['shake', 'takeResult', 'writeMemory', 'openAddress', 'previewPhoto', 'chooseLocation',
    'choosePhoto', 'clearCoordinates', 'removePhoto', 'openEditor', 'removePick', 'savePick', 'openWishes', 'switchMode']) {
    assert.ok(wxml.includes(`bindtap="${binding}"`), binding)
  }
  for (const token of ['picks-perforation', 'picks-stamp', 'picks-ticket-serial', 'picks-photo-frame', 'picks-count-badge']) {
    assert.ok(wxml.includes(token) && wxss.includes(`.${token}`), token)
  }
  assert.match(wxml, /disabled="{{!canSave \|\| busy \|\| picking}}"/)
  assert.match(wxss, /\.picks-stage::before\s*{[^}]+border:/)
  assert.match(wxss, /\.picks-perforation\s*{[^}]+dashed/)
  assert.match(wxss, /button\.picks-button\s*{[^}]+width:\s*auto;[^}]+min-height:\s*44px/)
  assert.match(wxss, /button\.picks-shake\s*{[^}]+width:\s*100%/)
  assert.match(wxml, /class="picks-tabs seg-strip"/)
  assert.match(wxss, /button\.picks-tab\s*{[^}]+flex:\s*1 1 0/)
  assert.match(wxss, /\.picks-perforation::before[^\n]+border-radius: 0 16rpx 16rpx 0/)
  assert.match(wxss, /\.picks-perforation::after[^\n]+border-radius: 16rpx 0 0 16rpx/)
})

function contrast(a, b) {
  const linear = hex => {
    const rgb = hex.slice(1).match(/../g).map(channel => parseInt(channel, 16) / 255)
    return rgb.map(x => x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4)
      .reduce((sum, channel, i) => sum + channel * [0.2126, 0.7152, 0.0722][i], 0)
  }
  const [lighter, darker] = [linear(a), linear(b)].sort((x, y) => y - x)
  return (lighter + 0.05) / (darker + 0.05)
}

test('实际五套主题纸面文字与主题主按钮两端达到 4.5:1', () => {
  const theme = load('services/theme.ts', {}, { wx: { getStorageSync: () => '' } })
  const css = read(`${picks}picks.wxss`)
  const primary = css.match(/button\.picks-primary\s*{[^}]+background:\s*var\(--c-accent-gradient\);\s*color:\s*(#[\da-f]{6})/i)
  assert.ok(primary)
  assert.equal(theme.THEME_OPTIONS.length, 5)
  assert.ok(css.includes('var(--c-paper)') && css.includes('var(--c-paper-edge)'))
  for (const { id } of theme.THEME_OPTIONS) {
    const surfaces = ['--c-bg', '--c-surface', '--c-surface-soft', '--c-paper'].map(token => theme.getThemeColor(token, id))
    for (const surface of surfaces) for (const ink of ['--c-text', '--c-muted', '--c-accent-deep']) {
      assert.ok(contrast(theme.getThemeColor(ink, id), surface) >= 4.5, `${id} ${ink} ${surface}`)
    }
    const tints = theme.getThemeColor('--c-accent-gradient', id).match(/#[\da-f]{6}/gi)
    assert.equal(tints.length, 2)
    for (const tint of tints) assert.ok(contrast(tint, primary[1]) >= 4.5, id + ' ' + tint)
  }
})

test('旧单张和 JSON 票根可重开，无归属票根不跨账号，异空间票根不改写', async () => {
  const key = 'ours_picked_ticket_v1'
  const ticket = { id: ' a ', day: '2026-12-11', mode: 'food', title: '晚餐', pickedAt: '73' }
  for (const raw of [ticket, JSON.stringify(ticket), JSON.stringify({ space: ticket, other: { id: 'kept' } })]) {
    const { page, session, storage } = fixture({ items: [item('a', { title: '晚餐' })] })
    storage.set(key, raw)
    page.onLoad({ ticket: '1' })
    await page.onShow()
    assert.equal(page.data.result?.id, 'a')
    assert.equal(page.data.ticket.pickedAt, 73)
    page.closeResult()
    if (storage.get(key)?.space) assert.equal(storage.get(key).other.id, 'kept')
    else {
      assert.equal(storage.get(key), raw)
      session.openid = 'another'
      await page.reopenTicket()
      assert.equal(page.data.ticket, null)
      assert.equal(page.data.result, null)
    }
    const foreign = JSON.stringify({ space: { ...ticket, spaceId: 'other' } })
    storage.set(key, foreign)
    await page.refresh()
    assert.equal(page.data.ticket, null)
    assert.equal(storage.get(key), foreign)
    page.onUnload()
  }
})

test('单签直出，两拍收下，首页重开不计次，删除或赴约后只清当前空间', async () => {
  for (const mode of ['place', 'wishes']) {
    const key = 'ours_picked_ticket_v1'
    const wishes = [{ id: 'wish', title: '日出', fulfilled: false }]
    const { page, storage, state, log, intervals } = fixture({ items: [item('place', { title: '日出', category: 'place' })], wishes })
    storage.set(key, { other: { id: 'kept' } })
    page.onLoad({ mode })
    await page.onShow()
    page.shake()
    assert.equal(page.data.result.title, '日出')
    assert.deepEqual(intervals, [])
    assert.deepEqual(log.haptics, ['light', 'medium'])
    page.takeResult()
    await page.drawWrites
    const ticket = storage.get(key).space
    assert.equal(ticket.day, '2026-12-11')
    assert.equal(ticket.wishId, mode === 'wishes' ? 'wish' : '')
    assert.equal(ticket.mode, mode)
    page.onLoad({ ticket: '1' })
    await page.onShow()
    assert.equal(page.data.result.id, ticket.id)
    page.closeResult()
    state.items = []
    wishes[0].fulfilled = true
    await page.reopenTicket()
    assert.equal(page.data.ticket, null)
    assert.deepEqual(storage.get(key), { other: { id: 'kept' } })
    assert.equal(log.cloud.filter(row => row.action === 'recordPickDraw').length, mode === 'wishes' ? 0 : 1)
  }
})

test('同分类与跨分类核验赴约票根时，旧云不清票，权威空清单版本零清票', async () => {
  for (const mode of ['wishes', 'food']) {
    const { page, storage, state, log } = fixture()
    const key = 'ours_picked_ticket_v1'
    const ticket = { mode: 'wishes', id: 'wish', day: '2026-12-11', pickedAt: 123, title: '日出' }
    storage.set(key, { space: ticket, other: { id: 'kept' } })
    state.wishResponse = { items: [], version: 0, supported: false }
    page.onLoad({ mode })
    await page.onShow()
    assert.equal(log.wishReads.length, 1)
    assert.equal(page.data.mode.id, mode)
    assert.equal(page.data.ticket.id, ticket.id)
    assert.equal(page.data.result, null)
    assert.deepEqual(storage.get(key).space, ticket)
    state.wishResponse.supported = true
    await page.refresh()
    assert.equal(log.wishReads.length, 2)
    assert.equal(page.data.ticket, null)
    assert.deepEqual(storage.get(key), { other: { id: 'kept' } })
    page.onUnload()
  }
})

test('过日票根不弹出，照片签有首页可显示的标题，弱网不误清票根', async () => {
  const { page, storage, state } = fixture({ items: [item('a', { photoFileId: photoId })] })
  const key = 'ours_picked_ticket_v1'
  storage.set(key, { space: { day: '2026-12-10', id: 'a', mode: 'food' } })
  page.onLoad({ ticket: '1' })
  await page.onShow()
  assert.equal(page.data.result, null)
  assert.deepEqual(storage.get(key), {})
  page.shake()
  page.takeResult()
  await page.drawWrites
  assert.equal(storage.get(key).space.title, '照片签 #1')
  state.pickRead = Promise.reject(new Error('offline'))
  await page.reopenTicket()
  assert.equal(storage.get(key).space.id, 'a')
  assert.equal(page.data.result, null)
})

function renderCompose(data) {
  const path = './pages/compose/compose.wxml'
  if (!renderCompose.template) {
    const context = { window: {}, console }
    vm.runInNewContext(execFileSync(wcc, [path], { cwd: root, encoding: 'utf8' }), context)
    renderCompose.template = context.$gwx(path)
  }
  return nodes(renderCompose.template(data))
}

function composeFixture(realDrafts = false) {
  const { session, owner, storage, wx: base } = fixture()
  const files = new Set()
  const fs = {
    mkdirSync() {},
    accessSync(file) { if (!files.has(file)) throw new Error('file not found') },
    copyFile({ srcPath, destPath, success, fail }) {
      if (!files.has(srcPath)) return fail()
      files.add(destPath)
      success()
    },
    readdirSync(dir) { return [...files].filter(path => path.startsWith(dir + '/')).map(path => path.slice(dir.length + 1)) },
    unlinkSync(file) { files.delete(file) },
  }
  session.couple.startDate = '2023-02-01'
  const timers = new Map(), writes = [], linked = [], published = []
  const wx = { ...base, env: { USER_DATA_PATH: 'wxfile://usr' }, getFileSystemManager: () => fs, getSystemInfoSync: () => ({}), getStorageInfoSync: () => ({ keys: [...storage.keys()] }) }
  const date = load('services/date.ts', {})
  const sessions = { captureCoupleWriteSession: () => owner, getSession: () => session, getVerifiedReadySession: () => session, requireSession: () => session }
  const drafts = load('services/compose-draft.ts', { './session': sessions, './date': date }, { wx })
  const handoff = load('services/moments-list-state.ts', { './moments-feed-cache': {}, './session': sessions })
  const state = { row: { id: 'one', fulfilled: false } }
  const services = {
    getCouple: () => session.couple, getIdentity: () => session, getNextAnniversary: async () => ({ daysLeft: 4 }),
    listWishes: async ({ fresh }) => { assert.equal(fresh, true); return { items: [state.row], version: 10 } },
    fulfillWish(input) {
      linked.push(input)
      if (linked.length === 1) return new Promise(() => {})
      return Promise.resolve({ item: { ...state.row, fulfilled: true, momentId: input.momentId } })
    },
  }
  const saveComposeDraftSpy = async draft => {
    writes.push(structuredClone(draft))
    return { draft, isCurrent: () => true }
  }
  const writer = load('pages/compose/compose-draft-writer.ts', {
    '../../services/date': date,
    '../../services/compose-draft': drafts,
  }, { wx })
  let page
  load('pages/compose/compose.ts', {
    '../../utils/picked-ticket': load('utils/picked-ticket.ts', {}, { wx }),
    '../../services/compose-draft': realDrafts ? drafts : { ...drafts, saveComposeDraft: saveComposeDraftSpy },
    './live-photo-util': {}, './compose-draft-writer': realDrafts ? writer : { ...writer, saveComposeDraft: saveComposeDraftSpy },
    '../../services/moments-list-state': { ...handoff, markMomentsListStale() {} },
    '../../services/date': date, '../../services/session': sessions,
    '../../services/page-boot': { ensureCloudReadyState: async () => 'ready' },
    '../../services/store': services, '../../services/moments-feed-cache': { prefetchMomentsFeed() {}, feedCacheKey() {} },
    '../../utils/cloud-url-cache': {}, '../../utils/haptics': {}, '../../utils/tags': load('utils/tags.ts', {}),
    '../../services/theme': { getThemeStyle: () => '', syncTheme() {} },
    '../../utils/moment-time': load('utils/moment-time.ts', { '../services/date': date }),
    './compose-store': { async addMoment(input) {
      published.push(input)
      return { ...input, id: 'saved-once' }
    } },
  }, { wx, Page: definition => { page = { ...definition, setData(patch) { Object.assign(this.data, patch) } } },
    setTimeout(fn, ms) { timers.set(fn, ms); return fn }, clearTimeout(fn) { timers.delete(fn) } })
  const fire = ms => {
    const timer = [...timers].find(([, delay]) => delay === ms)
    assert.ok(timer, '缺少定时器 ' + ms)
    timers.delete(timer[0])
    timer[0]()
  }
  return { page, session, writes, linked, published, fire, handoff, state, storage, files }
}

test('实际草稿存储在撤销期内保留封面副本，超时后只清已移除的文件', async () => {
  const { page, fire, files } = composeFixture(true)
  await page.onLoad({ newDraft: '1' })
  files.add('a.jpg')
  files.add('b.jpg')
  page.setData({ images: ['a.jpg', 'b.jpg'], canPost: true })
  const saved = await page.saveDraft(true)
  const [cover, second] = saved.draft.images
  assert.match(cover, /^wxfile:\/\/usr\/ours-draft-/)
  files.delete('a.jpg')
  files.delete('b.jpg')
  page.setData({ images: [cover, second] })
  const remove = () => page.onRemoveImage(event({ index: 0, src: cover }))
  remove()
  fire(600)
  await page.draftSaveQueue
  assert.ok(files.has(cover))
  page.undoRemoval(event({ revision: page.data.undoRevision }))
  await page.draftSaveQueue
  assert.deepEqual(page.data.images, [cover, second])
  remove()
  fire(600)
  fire(6000)
  await page.draftSaveQueue
  assert.deepEqual([...files], [second])
})

test('记录页补记入口、三枚合法日期与重开、图章、六秒撤销原封面/实况/语音及上限', async () => {
  const { page, session, writes, fire } = composeFixture()
  await page.onLoad({ newDraft: '1', openDatePicker: '1' })
  assert.equal(page.data.contextShortcutsOpen, true)
  page.onToggleCapsule()
  await turn()
  const choices = page.data.capsuleChoices
  assert.equal(new Set(choices.map(row => row.date)).size, 3)
  assert.ok(choices.every(row => row.date >= page.data.tomorrowKey && row.date <= page.data.maxCapsuleDate))
  assert.equal(choices[0].label, '下个纪念日')
  assert.equal(renderCompose(page.data).filter(node => node.attr?.bindtap === 'onQuickCapsuleDate').length, 3)
  page.onQuickCapsuleDate(event({ date: choices[1].date }))
  page.onToggleCapsule()
  assert.equal(page.data.unlockDate, '')
  page.onToggleCapsule()
  assert.equal(page.data.unlockDate, choices[1].date)
  page.onPickMood(event({ key: 'heart' }))
  assert.equal(page.data.moodLanding, true)
  const live = { id: 'live', cover: 'cover', video: 'clip', duration: 3 }
  const voice = { path: 'recording', duration: 12 }
  page.setData({ images: ['a', 'b'], livePhotos: [live], voice })
  const undo = () => page.undoRemoval(event({ revision: page.data.undoRevision }))
  page.onRemoveImage(event({ index: 0, src: 'a' }))
  fire(600)
  assert.equal(writes.length, 0, '不能提前触发草稿文件清理')
  assert.deepEqual(page.data.images, ['b'])
  undo()
  assert.deepEqual(page.data.images, ['a', 'b'])
  page.onRemoveLivePhoto(event({ id: 'live' }))
  session.couple.quota = { maxMediaPerMoment: 4 }
  undo()
  assert.equal(page.data.livePhotos.length, 0)
  session.couple.quota.maxMediaPerMoment = 5
  undo()
  assert.deepEqual(page.data.livePhotos, [live])
  page.onRemoveVoice(event({ path: voice.path }))
  assert.match(page.data.undoLabel, /12 秒录音/)
  assert.ok(renderCompose(page.data).some(node => node.attr?.bindtap === 'undoRemoval' && !node.attr.disabled))
  undo()
  assert.deepEqual(page.data.voice, voice)
  page.onRemoveVoice(event({ path: voice.path }))
  fire(6000)
  undo()
  assert.equal(page.data.voice, null)
  assert.equal(writes.at(-1).voice, null)
  assert.equal(page.data.undoLabel, '')
  await page.draftSaveQueue
})

test('赴约发布超时仍保留回忆，重读后不抢占其他关联，重试仅使用原 ID', async () => {
  for (const alreadyLinked of [false, true]) {
    const { page, handoff, published, linked, fire, state, storage } = composeFixture()
    const draft = handoff.prepareWishFulfillDraft({ coupleId: 'space', wishId: 'one', title: '看海', version: 3 })
    storage.set('ours_picked_ticket_v1', { space: { mode: 'wishes', id: 'one', pickedAt: 123, day: '2026-12-11', title: '看海' } })
    await page.onLoad({ wishFulfill: draft.token })
    const sending = page.onSubmit()
    await turn()
    fire(3000)
    await sending
    assert.equal(page.data.savedPublishId, 'saved-once', page.data.uploadFailure)
    assert.equal(page.data.wishReceipt, true)
    assert.equal(page.data.wishSyncFailed, true)
    const buttons = renderCompose(page.data).filter(node => node.attr?.bindtap && !node.attr.disabled)
    for (const [handler, label] of [['retryWishLink', '重新关联'], ['onViewSavedPublish', '查看这条回忆'], ['onReturnAfterSave', '回到心愿清单']]) {
      assert.ok(buttons.some(node => node.attr.bindtap === handler && text(node).trim() === label), label)
    }
    state.row = { id: 'one', fulfilled: true, momentId: 'other' }
    await page.retryWishLink()
    assert.equal(page.data.wishSyncFailed, true)
    assert.equal(linked.length, 1)
    state.row.momentId = alreadyLinked ? 'saved-once' : ''
    await Promise.all([page.retryWishLink(), page.retryWishLink(), page.onSubmit()])
    assert.equal(page.data.wishSyncFailed, false)
    assert.ok(renderCompose(page.data).some(node => text(node).trim() === '终于一起做到了'))
    assert.ok(!renderCompose(page.data).some(node => node.attr?.bindtap === 'retryWishLink'))
    assert.equal(linked.length, alreadyLinked ? 1 : 2)
    assert.equal(linked.at(-1).momentId, 'saved-once')
    if (!alreadyLinked) assert.equal(linked.at(-1).version, 10)
    assert.equal(published.length, 1)
    assert.deepEqual(storage.get('ours_picked_ticket_v1'), {})
  }
})

test('传感器启动失败仍可按钮摇签', async () => {
  const { page, tree } = fixture({ items: [item('a')], extraWx: { onAccelerometerChange() {}, offAccelerometerChange() {}, stopAccelerometer() {}, startAccelerometer({ fail }) { fail() } } })
  await page.onShow()
  assert.ok(tree().some(node => text(node) === '点按钮摇一签'))
  page.shake()
  assert.equal(page.data.result.id, 'a')
})
