const assert = require('node:assert/strict')
const { readFileSync } = require('node:fs')
const path = require('node:path')
const { test } = require('node:test')
const vm = require('node:vm')
const ts = require('typescript')

const root = path.join(__dirname, '../miniprogram')
const compiled = new Map()
const flush = () => new Promise(resolve => setImmediate(resolve))
const me = { openid: 'a', coupleId: 'space', role: 'A' }
const frame = { x: .5, y: .5, scale: 1, fit: 'fill' }
const cover = {
  schemaVersion: 1, fileID: 'cloud://env.bucket/covers/space/photo.jpg', width: 900, height: 1200, bytes: 600,
  home: { ...frame, fit: 'contain' }, profile: { ...frame, y: .8, scale: 2 }, source: 'album',
}
const couple = {
  id: 'space', startDate: '2026-01-01', memberA: { openid: 'a', nickname: '同名', avatarUrl: '' },
  memberB: { openid: 'b', nickname: '同名', avatarUrl: '' }, streakDays: 0, lastStreakDate: null, createdAt: 1,
  cover, coverVersion: 4, coverPhotoVersion: 2, coverUpdatedByRole: 'B', coverUpdatedAt: 11, coverWriteId: 'old',
}
const ready = { status: 'ready', openid: 'a', role: 'A', couple, capabilities: { coupleCover: true } }

// 每次创建独立模块实例。只模拟微信接口，实际执行会话、版本、签名缓存及扉页代码。
function mount(disk = new Map()) {
  const calls = [], timers = new Map(), modules = new Map()
  const wx = {
    getStorageSync: k => structuredClone(disk.get(k)),
    setStorageSync: (k, v) => disk.set(k, structuredClone(v)),
    getStorageInfoSync: () => ({ keys: [...disk.keys()] }),
    removeStorageSync: k => disk.delete(k),
    cloud: {
      callFunction: ({ data }) => new Promise((resolve, reject) => calls.push({
        ...data, ok: value => resolve({ result: { ok: true, data: structuredClone(value) } }),
        fail: flags => resolve({ result: { ok: false, error: '拒绝写入', ...flags } }), reject,
      })),
    },
  }
  const context = vm.createContext({
    wx, Error, console,
    setTimeout(fn, ms) { const id = Symbol(); timers.set(id, { fn, ms }); return id },
    clearTimeout: id => timers.delete(id),
  })
  function load(id) {
    if (modules.has(id)) return modules.get(id)
    if (!compiled.has(id)) {
      const filename = path.join(root, `${id}.ts`)
      const { outputText } = ts.transpileModule(readFileSync(filename, 'utf8'), {
        compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
      })
      compiled.set(id, new vm.Script(`(function(exports, require) {\n${outputText}\n})`, { filename }))
    }
    const exports = {}
    modules.set(id, exports)
    compiled.get(id).runInContext(context)(exports, dep => load(path.posix.join(path.posix.dirname(id), dep)))
    return exports
  }
  const api = load('services/cloud-api'), session = load('services/session')
  async function boot(data = ready) {
    const pending = session.bootstrapSession()
    assert.equal(calls.at(-1).action, 'bootstrap')
    calls.at(-1).ok(data)
    return pending
  }
  return { disk, wx, calls, timers, api, session, boot, load, utils: load('utils/couple-cover') }
}

test('竖图阈值、局部缺省、非法参数和两个画幅各用各的样式', () => {
  const { defaultCoverFrame, normalizeCoverFrame, computeCoverImageLayout, buildCoverRenderStyle } = mount().utils
  assert.deepEqual({ ...defaultCoverFrame(100, 105) }, frame)
  assert.deepEqual({ ...defaultCoverFrame(100, 106) }, cover.home)
  assert.deepEqual({ ...normalizeCoverFrame(null) }, frame)
  assert.deepEqual({ ...normalizeCoverFrame({ x: -1, y: 7, scale: 15, fit: 'broken' }, cover.home) },
    { x: 0, y: 1, scale: 2.5, fit: 'contain' })
  assert.deepEqual({ ...normalizeCoverFrame({ x: NaN, y: Infinity, scale: 0 }, cover.profile) }, { ...cover.profile, scale: 1 })
  assert.deepEqual({ ...normalizeCoverFrame(null, { x: NaN, y: Infinity, scale: NaN, fit: 'bad' }) }, frame)
  assert.equal(computeCoverImageLayout(frame, 0, NaN, 100, 100).style, '')
  assert.equal(buildCoverRenderStyle(null, 'home', 720, 240), '')
  assert.equal(buildCoverRenderStyle({ ...cover, width: 0 }, 'home', 720, 240), '')
  assert.equal(buildCoverRenderStyle(cover, 'home', 720, 240),
    'width:180rpx;height:240rpx;transform:translate3d(270rpx,0rpx,0);transform-origin:0 0;')
  assert.equal(buildCoverRenderStyle(cover, 'profile', 450, 180, 'px'),
    'width:900px;height:1200px;transform:translate3d(-225px,-870px,0);transform-origin:0 0;')
  assert.equal(buildCoverRenderStyle(cover, 'profile', 450, 180), computeCoverImageLayout(cover.profile, 900, 1200, 450, 180).style)
})

test('双画幅 15,750 组比例、焦点与缩放，fill 零露底，contain 零裁切', () => {
  const { computeCoverImageLayout } = mount().utils
  const images = [[1, 1], [1, 40], [40, 1], [4000, 3000], [3000, 4000], [1280, 720], [720, 1280], [4031, 3023], [3011, 3191]]
  const boxes = [[750, 312], [686, 410], [320, 144], [640, 214], [343, 211], [1, 1], [375, 667]]
  const points = [0, .01, .5, .99, 1]
  const near = (actual, expected) => assert.ok(Math.abs(actual - expected) < 1e-8, `${actual} != ${expected}`)
  let count = 0
  for (const [iw, ih] of images) for (const [bw, bh] of boxes) {
    for (const x of points) for (const y of points) for (const scale of [.5, 1, 1.675, 2.5, 3]) {
      for (const fit of ['fill', 'contain']) {
        const layout = computeCoverImageLayout({ x, y, scale, fit }, iw, ih, bw, bh)
        const { width, height, left, top } = layout
        assert.equal(layout.fit, fit)
        near(width / iw, height / ih)
        if (fit === 'contain') {
          assert.ok(left >= 0 && top >= 0 && left + width <= bw && top + height <= bh)
          near(Math.max(width / bw, height / bh), 1)
          near(2 * left + width, bw)
          near(2 * top + height, bh)
        } else {
          assert.ok(left <= 0 && top <= 0 && left + width >= bw && top + height >= bh)
          near(Math.min(width / bw, height / bh), Math.max(1, Math.min(2.5, scale)))
          near(-left, Math.max(0, Math.min(width - bw, x * width - bw / 2)))
          near(-top, Math.max(0, Math.min(height - bh, y * height - bh / 2)))
        }
        assert.equal(layout.style, `width:${width}rpx;height:${height}rpx;transform:translate3d(${left}rpx,${top}rpx,0);transform-origin:0 0;`)
        count++
      }
    }
  }
  assert.equal(count, 15750)
})

test('五套主题取当前背景和表面原色，只有暗房压光 12%', () => {
  const theme = mount().load('services/theme')
  for (const id of ['lavender', 'peach', 'mint', 'sky', 'darkroom']) {
    const style = Object.fromEntries(theme.getThemeStyle(id).split(';').map(row => row.split(':')))
    for (const token of ['--c-bg', '--c-surface']) {
      const hex = theme.getThemeColor(token, id)
      assert.equal(style[token], hex)
      assert.equal(style[token + '-rgb'], Buffer.from(hex.slice(1), 'hex').join(','))
    }
    assert.equal(style['--c-cover-dim'], id === 'darkroom' ? '0.12' : '0')
  }
})

test('只在展示后按照片版本去重，重启、账号、空间和角色互相隔离', () => {
  const { disk, utils: u } = mount()
  const show = u.shouldShowPartnerCoverNotice
  for (const invalid of [null, {}, { ...couple, cover: null }, { ...couple, cover: { fileID: '' } },
    { ...couple, coverPhotoVersion: 0 }, { ...couple, coverUpdatedByRole: undefined }, { ...couple, coverUpdatedByRole: 'A' }]) {
    assert.equal(show(me, invalid), false)
  }
  assert.equal(show({ ...me, openid: '' }, couple), false)
  assert.equal(show(me, couple), true)
  assert.equal(show(me, couple), true)
  assert.equal(disk.size, 0)
  u.markPartnerCoverNoticeSeen(me, couple)
  assert.equal(show(me, { ...couple, coverVersion: 5 }), false)
  assert.equal(show(me, { ...couple, coverPhotoVersion: 3 }), true)
  assert.equal(mount(disk).utils.shouldShowPartnerCoverNotice(me, couple), false)
  const other = { ...me, openid: 'other' }, space = { ...me, coupleId: 'space2' }
  assert.equal(show(other, couple), true)
  assert.equal(show(space, couple), false)
  assert.equal(show(space, { ...couple, id: space.coupleId }), true)
  assert.equal(show({ ...me, role: 'B' }, { ...couple, coverUpdatedByRole: 'A' }), true)
  assert.equal(show(me, { ...couple, coverPhotoVersion: 4, coverPhotoByRole: 'A', coverUpdatedByRole: 'B' }), false)
  assert.equal(show(me, { ...couple, coverPhotoVersion: 4, coverPhotoByRole: 'B', coverUpdatedByRole: 'A' }), true)
  assert.equal(show({ ...me, role: 'B' }, { ...couple, coverPhotoVersion: 4, coverPhotoByRole: 'A', coverUpdatedByRole: 'B' }), true)
})

test('读写存储均失败时，本次运行内仍能按身份和照片版本去重', () => {
  const { wx, utils: u } = mount()
  wx.setStorageSync = wx.getStorageSync = wx.removeStorageSync = () => { throw Error('quota') }
  const other = { ...me, openid: 'other' }
  u.markPartnerCoverNoticeSeen(me, couple)
  assert.equal(u.shouldShowPartnerCoverNotice(me, couple), false)
  assert.equal(u.shouldShowPartnerCoverNotice(other, couple), true)
  u.markPartnerCoverNoticeSeen(other, couple)
  assert.equal(u.shouldShowPartnerCoverNotice(other, couple), false)
  assert.equal(u.shouldShowPartnerCoverNotice(me, { ...couple, coverPhotoVersion: 3 }), true)
})

test('旧云和旧会话默认关闭能力，严格读取布尔值，冷启动未验证时不能合并写入', async () => {
  const legacy = { ...ready, capabilities: undefined, couple: { id: 'space', memberA: couple.memberA, memberB: null } }
  const h = mount(new Map([['OURS_SESSION_V1', { ...legacy, coupleId: 'space' }]]))
  const store = h.load('services/store')
  assert.equal(h.session.getSession().coupleCoverSupported, false)
  assert.equal((await h.boot(legacy)).coupleCoverSupported, false)
  await h.boot({ ...ready, capabilities: { coupleCover: 1 }, coupleCoverSupported: true })
  assert.equal(store.isCoupleCoverSupported(), false)
  await h.boot()
  assert.equal(store.isCoupleCoverSupported(), true)
  const cold = mount(h.disk)
  assert.equal(cold.session.getSession().coupleCoverSupported, true)
  assert.equal(cold.session.applyCoupleCoverUpdate(couple), false)
  await h.boot(legacy)
  assert.equal(store.isCoupleCoverSupported(), false)
  assert.equal(store.getCouple().cover, undefined)
})

test('保存使旧查询失效，保留并行资料，拒绝回退、错号、错角色和跨空间写入', async () => {
  const { session: s, calls, boot, disk, load } = mount()
  const store = load('services/store')
  await boot()
  const owner = s.captureCoupleWriteSession()
  const stale = s.syncSession(true)
  const previous = calls.at(-1)
  const removed = { ...couple, cover: null, coverVersion: 5, coverWriteId: 'removed', coverUpdatedByRole: 'A',
    memberA: { ...couple.memberA, nickname: '旧昵称' }, startDate: '2020-01-01', usage: { storageBytes: 0, mediaItems: 0, momentCount: 0 } }
  for (const invalid of [{ ...removed, id: 'wrong' }, { ...removed, memberA: couple.memberB },
    { ...removed, cover: undefined }, { ...removed, coverVersion: NaN }, { ...removed, coverVersion: 3 }]) {
    assert.equal(s.applyCoupleCoverUpdate(invalid), false)
  }
  assert.equal(s.applyCoupleCoverUpdate(removed, owner), true)
  assert.equal(s.applyCoupleCoverUpdate(removed), true)
  previous.ok(ready)
  assert.equal((await stale).couple.cover, null)
  assert.equal(s.applyCoupleCoverUpdate(couple), false)
  assert.equal(store.getCouple().memberA.nickname, '同名')
  assert.equal(store.getCouple().startDate, couple.startDate)
  assert.equal(store.getCouple().usage.storageBytes, 0)
  assert.equal(disk.get('OURS_SESSION_V1').couple.coverVersion, 5)
  await boot(ready)
  assert.equal(store.getCouple().cover, null)
  await boot({ ...ready, openid: 'b', role: 'B' })
  assert.equal(s.applyCoupleCoverUpdate(removed, owner), false)
  assert.equal(s.applyCoupleCoverUpdate({ ...removed, memberB: null }), false)
  assert.equal(store.getCouple().coverVersion, 4)
})

test('封面写在途独立计数，回执丢失和并发冲突均不重放，首页抽卡版本不变', async () => {
  const { api, calls, timers, boot } = mount()
  await boot()
  const start = api.getCoupleCoverWriteRevision(), home = api.getHomeWriteRevision()
  const write = () => api.callOurs('updateCoupleCover', { coupleId: 'space', writeId: 'id', writeBase: {}, requestId: 'id' })
  const one = write(), two = write()
  assert.equal(api.getCoupleCoverWriteRevision(), undefined)
  assert.equal(api.getHomeWriteRevision(), home)
  calls[1].ok(couple)
  assert.equal((await one).coverVersion, 4)
  assert.equal(api.getCoupleCoverWriteRevision(), undefined)
  calls[2].fail({})
  await assert.rejects(two, e => e.business && !e.resultUncertain)
  assert.equal(api.getCoupleCoverWriteRevision(), start + 2)
  for (const mode of ['network', 'transient', 'uncertain', 'timeout']) {
    const pending = write()
    const request = calls.at(-1)
    if (mode === 'network') request.reject(new Error('offline'))
    if (mode === 'transient') request.fail({ transient: true })
    if (mode === 'uncertain') request.fail({ resultUncertain: true })
    if (mode === 'timeout') [...timers.values()].find(timer => timer.ms === 20000).fn()
    await assert.rejects(pending, e => e.resultUncertain === true && !!e.business === (mode === 'uncertain'))
    assert.equal(timers.size, 0)
    if (mode === 'timeout') {
      const revision = api.getCoupleCoverWriteRevision()
      request.ok(couple)
      await flush()
      assert.equal(api.getCoupleCoverWriteRevision(), revision + 1)
    }
  }
  assert.equal(calls.filter(c => c.action === 'updateCoupleCover').length, 6)
  assert.equal(api.getHomeWriteRevision(), home)
})

test('超时后先查到旧值，迟到的成功也必须使该读取失效，无需等 15 秒', async () => {
  const { api, session, boot, calls, timers } = mount()
  await boot()
  const pending = api.callOurs('updateCoupleCover', { coupleId: 'space', mode: 'clear', expectedVersion: 4, writeId: 'writer:5' })
  const request = calls.at(-1)
  const cleared = { ...couple, cover: null, coverVersion: 5, coverWriteId: 'writer:5' }
  const home = api.getHomeWriteRevision()
  ;[...timers.values()].find(timer => timer.ms === 20000).fn()
  await assert.rejects(pending, e => e.resultUncertain)
  assert.equal(session.isReadySessionFresh(), false)
  await boot()
  assert.equal(session.isReadySessionFresh(), true)
  request.ok({ ok: true, applied: true, couple: cleared })
  await flush()
  assert.equal(session.isReadySessionFresh(), false)
  const refresh = session.syncSession()
  assert.equal(calls.length, 4)
  assert.equal(calls.at(-1).action, 'bootstrap')
  calls.at(-1).ok({ ...ready, couple: cleared })
  assert.equal((await refresh).couple.cover, null)
  assert.equal(api.getHomeWriteRevision(), home)
})

test('保留 P1 的首次保存、同写入号命中和冲突回执，重复确认不能累加用量或覆盖新封面', async () => {
  const { boot, api, calls, session } = mount()
  await boot()
  const payload = { coupleId: couple.id, writeId: 'writer:5', expectedVersion: 4, mode: 'set', cover }
  const saved = { ...couple, coverVersion: 5, coverWriteId: payload.writeId, coverUpdatedByRole: 'A',
    usage: { storageBytes: 600, momentCount: 0, mediaItems: 0 } }
  const submit = async (body, receipt) => {
    const pending = api.callOurs('updateCoupleCover', body)
    const request = calls.at(-1)
    assert.deepEqual(request.payload, body)
    request.ok(receipt)
    const response = await pending
    assert.deepEqual(response, receipt)
    return response.couple
  }
  for (const applied of [true, false]) {
    const result = await submit(payload, { ok: true, applied, couple: saved })
    assert.equal(session.applyCoupleCoverUpdate(result), true)
    assert.equal(session.getSession().couple.usage.storageBytes, 600)
    assert.equal(session.getSession().couple.coverVersion, 5)
  }
  const other = { ...saved, coverVersion: 6, coverWriteId: 'partner:6', coverUpdatedByRole: 'B', cover: null,
    usage: { ...saved.usage, storageBytes: 0 } }
  const current = await submit({ ...payload, writeId: 'writer:6', expectedVersion: 5 },
    { ok: false, conflict: true, couple: other, message: 'TA 刚刚换了扉页，先看看新的吧' })
  assert.equal(session.applyCoupleCoverUpdate(current), true)
  assert.equal(session.applyCoupleCoverUpdate(saved), false)
  assert.equal(session.getSession().couple.cover, null)
  assert.equal(session.getSession().couple.usage.storageBytes, 0)
  assert.equal(calls.length, 4, '一次启动加三次显式提交')
})

test('同一空间切换成员后，旧成员发出的封面请求不能向新会话交付', async () => {
  const { boot, api, calls } = mount()
  await boot()
  await assert.rejects(api.callOurs('updateCoupleCover', { coupleId: 'wrong' }), /空间已变化/)
  assert.equal(calls.length, 1)
  const pending = api.callOurs('updateCoupleCover', { coupleId: 'space' })
  const old = calls.at(-1)
  await boot({ ...ready, openid: 'b', role: 'B' })
  old.ok(couple)
  await assert.rejects(pending, /空间已变化/)
})

test('只有当前封面关联的回忆变更才使会话过期，旧读取不能恢复已删除的封面', async () => {
  for (const action of ['updateMomentFields', 'deleteMoment']) {
    const { boot, api, session, calls } = mount()
    const source = { ...ready, couple: { ...couple, cover: { ...cover, source: 'moment', sourceMomentId: 'm' } } }
    await boot(source)
    const revision = api.getCoupleCoverWriteRevision()
    const change = async (coupleId, momentId) => {
      const pending = api.callOurs(action, { coupleId, momentId })
      calls.at(-1).ok({})
      await pending
    }
    await change('space', 'other')
    await change('other', 'm')
    assert.equal(session.isReadySessionFresh(), true)
    assert.equal(api.getCoupleCoverWriteRevision(), revision)
    const stale = session.syncSession(true), old = calls.at(-1)
    await change('space', 'm')
    assert.equal(api.getCoupleCoverWriteRevision(), revision + 1)
    assert.equal(session.isReadySessionFresh(), false)
    const next = session.syncSession()
    assert.equal(calls.at(-1).action, 'bootstrap')
    calls.at(-1).ok({ ...ready, couple: { ...couple, cover: null, coverVersion: 5 } })
    await next
    old.ok(source)
    assert.equal((await stale).couple.cover, null)
    assert.equal(session.getSession().couple.cover, null)
  }
})

test('封面 URL 复用签名缓存，失效重签、过期回包、切账号互不污染', async () => {
  const { boot, wx, utils: u } = mount()
  await boot()
  const signs = []
  wx.cloud.getTempFileURL = ({ fileList }) => new Promise(resolve => signs.push(url =>
    resolve({ fileList: fileList.map(fileID => ({ fileID, status: 0, tempFileURL: url })) })))
  assert.equal(await u.resolveCoupleCoverUrl(null), '')
  assert.equal(u.peekCoupleCoverUrl(cover), '')
  const first = u.resolveCoupleCoverUrl(cover), second = u.resolveCoupleCoverUrl(cover)
  assert.equal(signs.length, 1)
  signs[0]('https://example.invalid/first')
  assert.equal(await first, await second)
  assert.equal(u.peekCoupleCoverUrl(cover), 'https://example.invalid/first')
  assert.equal(await u.resolveCoupleCoverUrl(cover), 'https://example.invalid/first')
  const stale = u.resolveCoupleCoverUrl(cover, true)
  u.invalidateCoupleCoverUrl(cover.fileID)
  const fresh = u.resolveCoupleCoverUrl(cover)
  assert.equal(await stale, '')
  signs[2]('https://example.invalid/new')
  assert.equal(await fresh, 'https://example.invalid/new')
  signs[1]('https://example.invalid/late')
  await flush()
  assert.equal(u.peekCoupleCoverUrl(cover), 'https://example.invalid/new')
  await boot({ ...ready, openid: 'b', role: 'B' })
  assert.equal(u.peekCoupleCoverUrl(cover), '')
})

test('B4 删除封面来源回忆立即清空内存、磁盘与 URL 缓存，并透出跨端版本与持久化去重', async () => {
  const h = mount()
  const momentCover = { ...cover, source: 'moment', sourceMomentId: 'm-cover' }
  const versioned = {
    ...ready,
    wishVersion: 7,
    anniversaryVersion: 3,
    timelineVersion: 12,
    couple: { ...couple, cover: momentCover },
  }
  await h.boot(versioned)
  assert.equal(h.session.getSession().wishVersion, 7)
  assert.equal(h.session.getSession().anniversaryVersion, 3)
  assert.equal(h.session.getSession().timelineVersion, 12)
  assert.equal(h.disk.get('OURS_SESSION_V1').wishVersion, 7)

  let setCalls = 0
  const origSet = h.wx.setStorageSync
  h.wx.setStorageSync = (k, v) => { if (k === 'OURS_SESSION_V1') setCalls++; return origSet(k, v) }
  h.session.persistSession()
  assert.equal(setCalls, 0, '会话内容未变化时跳过冗余 setStorageSync')

  h.wx.cloud.getTempFileURL = ({ fileList }) => Promise.resolve({
    fileList: fileList.map(fileID => ({ fileID, status: 0, tempFileURL: 'https://example.invalid/moment-cover' })),
  })
  assert.equal(await h.utils.resolveCoupleCoverUrl(momentCover), 'https://example.invalid/moment-cover')
  assert.equal(h.utils.peekCoupleCoverUrl(momentCover), 'https://example.invalid/moment-cover')

  const prevRev = h.api.getCoupleCoverWriteRevision()
  assert.equal(h.session.clearDetachedCoverLocally('space', 'other'), false)
  assert.equal(h.session.clearDetachedCoverLocally('space', 'm-cover'), true)
  assert.equal(h.session.getSession().couple.cover, null)
  assert.equal(h.disk.get('OURS_SESSION_V1').couple.cover, null)
  assert.equal(h.utils.peekCoupleCoverUrl(momentCover), '')
  assert.equal(h.api.getCoupleCoverWriteRevision(), prevRev + 1)
  assert.equal(h.session.isReadySessionFresh(), false)

  // 断网冷启动只读磁盘缓存，绝不回显已删封面
  const offlineCold = mount(h.disk)
  assert.equal(offlineCold.session.getSession().couple.cover, null)
  assert.equal(offlineCold.session.getSession().wishVersion, 7)
})
