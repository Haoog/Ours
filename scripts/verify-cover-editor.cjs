const assert = require('node:assert/strict')
const test = require('node:test')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const { execFileSync } = require('node:child_process')
const { EventEmitter } = require('node:events')
const ts = require('typescript')

const root = path.join(__dirname, '../miniprogram')
const editor = 'subpages/cover/cover'
const detail = 'pages/moment-detail/moment-detail'
const read = name => fs.readFileSync(path.join(root, name), 'utf8')
const flush = () => new Promise(resolve => setImmediate(resolve))
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done }); return { promise, resolve } }
const compiled = new Map()
const plain = value => structuredClone(value)
const frame = { fit: 'fill', scale: 1, x: .5, y: .5 }
const file = name => `cloud://env.bucket/moments/pair/${name}`
const photo = file('images/abc.jpg'), live = file('images/live.jpg'), clip = file('videos/movie.mp4')
const small = file('previews/abc.jpg')
const old = { schemaVersion: 1, width: 900, height: 450, bytes: 120, source: 'album',
  home: frame, profile: frame, fileID: 'cloud://env.bucket/covers/pair/old.jpg' }
const couple = { id: 'pair', memberA: { openid: 'a', nickname: '同名', avatarUrl: 'https://img.test/a.jpg' },
  memberB: { openid: 'b', nickname: '同名', avatarUrl: 'https://img.test/b.jpg' }, startDate: '2025-01-01', status: 'active',
  cover: old, coverVersion: 3, coverPhotoVersion: 2, coverWriteId: 'old', usage: { storageBytes: 1000 } }
const origin = { mode: 'pick-moment', imageFileID: photo, momentId: 'm1', date: '2025-10-03', excerpt: '海边', previewUrl: 'https://img.test/preview.jpg' }
const moment = { id: 'm1', momentDate: origin.date, images: [photo], imagePreviews: [{ image: photo, fileID: small }],
  content: '海边', livePhotos: [{ cover: live, video: clip }], authorRole: 'A', createdAt: 1 }
const change = { mode: 'set', home: frame, profile: { ...frame, scale: 2 }, origin,
  image: { path: 'out.jpg', width: 900, height: 450, bytes: 240 } }
const key = 'OURS_UPLOAD_CLEANUP_V1'
const ok = data => ({ result: { ok: true, data: plain(data) } })
const fail = (error, attrs) => ({ result: { ok: false, error, ...attrs } })
const tap = dataset => ({ currentTarget: { dataset } })

// 真实执行小程序页面、会话合并、上传队列、云调用包装和布局。仅替代网络、设备和绘图接口。
function mount() {
  const calls = [], timers = new Map(), disk = new Map(), modules = new Map(), pages = [], uploads = [], signs = []
  const env = { status: 'ready', role: 'A', openid: 'a', couple: plain(couple), capabilities: { coupleCover: true } }
  const handlers = {}, events = [], navs = [], modals = [], toasts = []
  const wx = {
    getStorageSync: k => plain(disk.get(k)),
    setStorageSync(k, value) { if (k === key) events.push(value.length ? 'hold' : 'release'); disk.set(k, plain(value)) },
    removeStorageSync: k => disk.delete(k), getStorageInfoSync: () => ({ keys: [...disk.keys()] }),
    getWindowInfo: () => ({ windowWidth: 320, pixelRatio: 3 }), showToast: o => toasts.push(o.title),
    navigateTo: o => navs.push(o), navigateBack: () => events.push('back'), vibrateShort: () => events.push('tap'),
    showModal: o => modals.push(o), getImageInfo: o => o.success({ ...change.image, type: 'jpeg', orientation: 'up' }),
    getFileSystemManager: () => ({ getFileInfo: o => o.success({ size: change.image.bytes }) }),
    cloud: {
      async callFunction({ data: { action, payload } }) {
        events.push(action)
        calls.push({ action, payload: plain(payload) })
        if (handlers[action]) return handlers[action](payload)
        if (action === 'bootstrap') return ok(env)
        if (action === 'registerUploadIntent') return ok({ cloudPath: payload.cloudPath })
        if (action === 'cleanupUploadedFiles') return ok({ acceptedFileIDs: payload.fileIDs })
        if (action === 'runMediaCleanup') return ok({})
        if (action === 'getMoment') return ok(moment)
        return fail(`unexpected ${action}`)
      },
      uploadFile(options) {
        events.push('upload')
        uploads.push(options)
        if (handlers.upload) return handlers.upload(options)
        options.success({ fileID: `cloud://env.bucket/${options.cloudPath}` })
      },
      async getTempFileURL({ fileList }) {
        signs.push(...fileList)
        return { fileList: fileList.map(fileID => ({ fileID, status: 0, tempFileURL: `https://env.tcb.qcloud.la/${fileID.slice(19)}?x=2` })) }
      },
    },
  }
  const context = vm.createContext({ wx, Error, console, Page: page => pages.push(page), getCurrentPages: () => pages,
    setTimeout(fn, ms) { const id = Symbol(); timers.set(id, { fn, ms }); return id }, clearTimeout: id => timers.delete(id) })
  const ignored = ['services/page-boot', 'utils/curated-sheet', 'services/moments-list-state']
  function load(id) {
    if (ignored.includes(id)) return {}
    if (modules.has(id)) return modules.get(id)
    if (!compiled.has(id)) {
      const { outputText } = ts.transpileModule(read(`${id}.ts`), {
        compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
      })
      compiled.set(id, new vm.Script(`(function(exports, require) {\n${outputText}\n})`, { filename: id }))
    }
    const exports = {}
    modules.set(id, exports)
    compiled.get(id).runInContext(context)(exports, dep => load(path.posix.join(path.posix.dirname(id), dep)))
    return exports
  }
  function page(name, channel = new EventEmitter()) {
    load(name)
    const instance = pages.at(-1)
    instance.getOpenerEventChannel = () => channel
    const setDataLogs = []
    instance.setDataLogs = setDataLogs
    instance.setData = (data, done) => {
      setDataLogs.push(plain(data))
      for (const [k, v] of Object.entries(data)) {
        const parts = k.replace(/\[(\d+)\]/g, '.$1').split('.')
        const leaf = parts.pop()
        let cur = instance.data
        for (const p of parts) {
          if (cur[p] === undefined) cur[p] = {}
          cur = cur[p]
        }
        cur[leaf] = v
      }
      done?.()
    }
    return instance
  }
  const api = load(editor + '-store'), session = load('services/session')
  async function open() {
    const { store } = await api.refreshCover()
    calls.length = events.length = 0
    return store
  }
  function commit(payload) {
    const base = env.couple
    if (payload.writeId === base.coverWriteId) return ok({ ok: true, applied: false, couple: base })
    if (payload.expectedVersion !== base.coverVersion) return ok({ ok: false, conflict: true, couple: base, message: '已更新' })
    const next = payload.mode === 'clear' ? null : payload.mode === 'frame' ? { ...base.cover, ...payload.cover } : payload.cover
    env.couple = { ...base, cover: next, coverVersion: base.coverVersion + 1, coverWriteId: payload.writeId,
      usage: { storageBytes: base.usage.storageBytes + (next?.bytes || 0) - (base.cover?.bytes || 0) } }
    return ok({ ok: true, applied: true, couple: env.couple })
  }
  handlers.updateCoupleCover = commit
  const writes = () => calls.filter(c => c.action === 'updateCoupleCover').map(c => c.payload)
  return { env, wx, api, open, session, handlers, events, navs, modals, toasts, pages, page, commit, timers, writes, calls, disk, uploads, signs, load }
}

function drawing(f, input = {}, decoded = {}, sizes = [100]) {
  const log = [], exports = [], source = { path: 'source', width: 4032, height: 3024, type: 'jpeg', orientation: 'up', ...input }
  const ctx = { save() {}, restore() {}, fillRect(...args) { log.push(['paper', this.fillStyle, ...args]) },
    drawImage(_, ...args) { log.push(['image', ...args]) }, transform(...args) { log.push(['transform', ...args]) } }
  const canvas = {
    getContext: type => type === '2d' && ctx,
    createImage: () => ({ width: source.width, height: source.height, ...decoded,
      set src(src) { log.push(['decode', src]); this.onload() } }),
  }
  const output = { orientation: 'up', type: 'jpeg' }
  f.wx.getImageInfo = o => o.success(o.src === 'out.jpg' ? { path: o.src, width: canvas.width, height: canvas.height, ...output } : source)
  f.wx.canvasToTempFilePath = o => {
    exports.push(o)
    o.success({ tempFilePath: 'out.jpg' })
  }
  f.wx.getFileSystemManager = () => ({ getFileInfo(o) { o.success({ size: sizes[Math.min(exports.length - 1, sizes.length - 1)] }) } })
  f.wx.createSelectorQuery = () => ({ in() { return this }, select() { return this }, node(done) { done({ node: canvas }); return this }, exec() {} })
  const job = { current: () => true }
  const image = f.load(editor + '-image')
  return { canvas, source, output, log, exports, job, run: () => image.prepareCoverImage(canvas, 'source', job) }
}

test('原比例 JPEG 按目标物理像素绘制，使用文件字节阶梯降质，恰好 300 KiB 可用', async () => {
  const d = drawing(mount(), { type: 'png' }, {}, [500000, 307201, 307200])
  const image = await d.run()
  assert.deepEqual(d.exports.map(o => o.quality), [.80, .72, .64])
  assert.equal(image.bytes, 307200)
  assert.ok(image.width * image.height <= 1310720 && image.width <= 1440 && image.height <= 1440)
  assert.ok(Math.abs(image.height - image.width * .75) <= 1)
  assert.deepEqual(d.log.slice(1), [['paper', '#F6F2EC', 0, 0, image.width, image.height], ['image', 0, 0, image.width, image.height]])
  for (const o of d.exports) {
    assert.equal(o.fileType, 'jpg')
    assert.equal(o.destWidth, o.canvas.width)
    assert.equal(o.destHeight, o.canvas.height)
  }
})

test('EXIF 6 的原始解码只转一次，已转正解码不重复旋转，异常尺寸拒绝', async () => {
  const f = mount(), input = { width: 3200, height: 1200, orientation: 'right' }
  const raw = drawing(f, input)
  const image = await raw.run()
  assert.deepEqual([image.width, image.height], [540, 1440])
  assert.deepEqual(raw.log[2], ['transform', 0, 1, -1, 0, 540, 0])
  assert.deepEqual(raw.log.at(-1), ['image', 0, 0, 1440, 540])
  const turned = drawing(f, input, { width: 1200, height: 3200 })
  assert.deepEqual(await turned.run(), image)
  assert.deepEqual(turned.log.at(-1), ['image', 0, 0, 540, 1440])
  assert.equal(turned.log.some(row => row[0] === 'transform'), false)
  await assert.rejects(drawing(f, input, { width: 17 }).run())
})

test('镜像、倒置和左旋的四角仍落在正确的输出边界，小照片不放大', async () => {
  for (const orientation of ['up', 'up-mirrored', 'down', 'down-mirrored', 'left', 'left-mirrored', 'right', 'right-mirrored']) {
    const d = drawing(mount(), { width: 200, height: 100, orientation })
    const { width, height } = await d.run()
    const [, a, b, c, e, tx, ty] = d.log.find(row => row[0] === 'transform') || ['', 1, 0, 0, 1, 0, 0]
    const corners = [0, 200].flatMap(x => [0, 100].map(y => [a*x+c*y+tx, b*x+e*y+ty]))
    assert.deepEqual(corners.sort(), [[0, 0], [width, 0], [0, height], [width, height]].sort())
    assert.equal(a * e - b * c, orientation.includes('mirrored') ? -1 : 1)
  }
})

test('三项硬限制逐个复验，伪 JPEG、异常方向、空文件和始终超限均阻断', async () => {
  const f = mount()
  for (const bad of [{ width: 1441 }, { height: 2000 }, { width: 1 }, { orientation: 'left' }, { type: 'png' }]) {
    const d = drawing(f)
    Object.assign(d.output, bad)
    await assert.rejects(d.run())
  }
  for (const size of [0, NaN, 307201]) await assert.rejects(drawing(f, {}, {}, [size]).run())
  for (const input of [{ width: 0 }, { height: -8 }, { orientation: 'sideways' }]) await assert.rejects(drawing(f, input).run())
  const timeout = drawing(f)
  f.wx.getImageInfo = () => {}
  const request = timeout.run()
  timeout.job.cancel()
  await assert.rejects(request)
  assert.equal(f.timers.size, 0)
  assert.equal(f.uploads.length, 0)
})

test('写入前重新探测尺寸、文件字节与登记回执，拦截不可信的衍生图', async () => {
  for (const fault of ['probe', 'size', 'pixels', 'intent']) {
    const f = mount(), store = await f.open()
    const image = { ...change.image }
    if (fault === 'probe') f.wx.getFileSystemManager = () => ({ getFileInfo: o => o.fail() })
    if (fault === 'size') f.wx.getFileSystemManager = () => ({ getFileInfo: o => o.success({ size: 307201 }) })
    if (fault === 'pixels') {
      image.width = image.height = 1200
      f.wx.getImageInfo = o => o.success({ ...image, type: 'jpeg' })
    }
    if (fault === 'intent') f.handlers.registerUploadIntent = () => ok({ cloudPath: 'covers/other/wrong.jpg' })
    await assert.rejects(store.save({ ...change, image }, 3))
    assert.equal(f.uploads.length, 0)
    assert.equal(f.writes().length, 0)
    assert.equal(store.state, 'idle')
  }
})

test('登记、上传、持有、CAS、会话合并和释放依次执行，替换只计差额，重复点击无第二次请求', async () => {
  const f = mount(), store = await f.open()
  const saving = store.save(change, 3)
  await assert.rejects(store.save(change, 3))
  assert.equal(await saving, 'done')
  assert.deepEqual(f.events, ['bootstrap', 'registerUploadIntent', 'upload', 'hold', 'updateCoupleCover', 'release'])
  const payload = f.writes()[0], upload = f.uploads[0]
  assert.match(upload.cloudPath, /^covers\/pair\/\d{13}_[a-z0-9]+\.jpg$/)
  assert.equal(upload.cloudPath, f.calls[1].payload.cloudPath)
  assert.equal(payload.cover.fileID, `cloud://env.bucket/${upload.cloudPath}`)
  assert.equal(payload.cover.sourceImageFileID, photo)
  assert.equal(payload.cover.sourceMomentId, moment.id)
  assert.equal(payload.cover.source, 'moment')
  assert.deepEqual(payload.cover.profile, change.profile)
  assert.doesNotMatch(JSON.stringify(payload), /previewUrl|https:|excerpt|out.jpg/)
  assert.equal(store.current().coverVersion, 4)
  assert.equal(store.current().coverWriteId, payload.writeId)
  assert.equal(store.current().usage.storageBytes, 1120)
  assert.deepEqual(f.disk.get(key), [])
})

test('并发换图先接收 TA 的版本，明确覆盖才重发；覆盖后超时回查沿用同一个写入 ID 与持有', async () => {
  const f = mount(), store = await f.open()
  f.handlers.updateCoupleCover = payload => {
    f.env.couple = { ...f.env.couple, coverVersion: 4, coverWriteId: 'partner', cover: { ...old, fileID: old.fileID.replace('old', 'new') } }
    return f.commit(payload)
  }
  assert.equal(await store.save(change, 3), 'conflict')
  assert.equal(store.current().coverWriteId, 'partner')
  assert.equal(store.canOverwrite, true)
  const first = f.writes()[0]
  assert.equal(first.expectedVersion, 3)
  assert.equal(f.disk.get(key)[0].fileID, first.cover.fileID)
  f.handlers.updateCoupleCover = () => fail('网络超时', { resultUncertain: true })
  assert.equal(await store.resume(), 'uncertain')
  const second = f.writes()[1]
  assert.notEqual(second.writeId, first.writeId)
  assert.equal(second.expectedVersion, 4)
  assert.deepEqual(second.cover, first.cover)
  await assert.rejects(store.resume())
  await f.load('services/upload-cleanup').scheduleCleanup()
  assert.equal(f.events.includes('cleanupUploadedFiles'), false)
  const fresh = await f.api.refreshCover(store)
  assert.equal(store.reconcile(fresh.couple), 'retry')
  f.handlers.updateCoupleCover = f.commit
  assert.equal(await store.resume(), 'done')
  assert.deepEqual(f.writes()[2], second)
  assert.equal(f.uploads.length, 1)
  assert.equal(f.events.filter(x => x === 'registerUploadIntent').length, 1)
  assert.equal(store.current().usage.storageBytes, 1120)
  assert.equal(store.current().coverVersion, 5)
  assert.deepEqual(f.disk.get(key), [])
})

test('已提交后丢响应，bootstrap 失败不松持有；回查版本与 writeId 同时匹配才收口', async () => {
  const f = mount(), store = await f.open()
  f.handlers.updateCoupleCover = payload => { f.commit(payload); throw new Error('connection lost') }
  assert.equal(await store.save(change, 3), 'uncertain')
  f.handlers.bootstrap = () => fail('连线失败')
  await assert.rejects(f.api.refreshCover(store))
  assert.equal(store.state, 'uncertain')
  assert.equal(f.disk.get(key).length, 1)
  delete f.handlers.bootstrap
  assert.equal(store.reconcile((await f.api.refreshCover(store)).couple), 'done')
  assert.equal(f.writes().length, 1)
  assert.equal(store.current().coverVersion, 4)
  assert.equal(store.current().usage.storageBytes, 1120)
  assert.deepEqual(f.disk.get(key), [])
})

test('相同版本重试前迟到的成功已可见，二次核对直接收口；不同人的更高版本必须再确认', async () => {
  for (const partner of [false, true]) {
    const f = mount(), store = await f.open()
    f.handlers.updateCoupleCover = () => fail('写入暂时不可用', { resultUncertain: true })
    await store.save(change, 3)
    assert.equal(store.reconcile((await f.api.refreshCover(store)).couple), 'retry')
    f.commit(partner ? { ...f.writes()[0], writeId: 'partner', cover: old } : f.writes()[0])
    assert.equal(await store.resume(), partner ? 'conflict' : 'done')
    assert.equal(f.writes().length, 1)
    if (partner) store.discard()
    await flush()
    assert.deepEqual(f.disk.get(key), [])
    assert.equal(f.events.includes('cleanupUploadedFiles'), partner)
  }
})

test('额度已满与来源回忆失效均只延迟清理新文件，未被服务端接收的清理项保留', async () => {
  for (const partial of [true, false]) {
    const f = mount(), store = await f.open()
    f.handlers.updateCoupleCover = () => fail(partial ? '已达到存储空间额度' : '来源回忆或照片不可用')
    if (partial) f.handlers.cleanupUploadedFiles = () => ok({ queued: 0, acceptedFileIDs: [] })
    await assert.rejects(store.save(change, 3))
    await flush()
    assert.equal(store.state, 'idle')
    assert.equal(store.current().cover.fileID, old.fileID)
    assert.equal(store.current().usage.storageBytes, 1000)
    const id = f.writes()[0].cover.fileID
    assert.deepEqual(f.calls.find(c => c.action === 'cleanupUploadedFiles').payload, { coupleId: 'pair', fileIDs: [id] })
    assert.deepEqual(f.disk.get(key).map(e => e.fileID), partial ? [id] : [])
    assert.equal(f.events.includes('runMediaCleanup'), true)
  }
})

test('构图与恢复纸面不登记也不上传，版本冲突不能将旧构图套给另一张图', async () => {
  const f = mount(), store = await f.open()
  const edit = { mode: 'frame', fileID: old.fileID, home: frame, profile: change.profile }
  assert.equal(await store.save(edit, 3), 'done')
  assert.deepEqual(f.writes()[0].cover, { home: frame, profile: change.profile })
  assert.equal(store.current().usage.storageBytes, 1000)
  const next = new f.api.CoverStore()
  f.env.couple = { ...f.env.couple, coverVersion: 5, cover: { ...old, fileID: 'cloud://env.bucket/covers/pair/new.jpg' } }
  assert.equal(await next.save(edit, 4), 'conflict')
  assert.equal(next.canOverwrite, false)
  await assert.rejects(next.resume())
  next.discard()
  assert.equal(await next.save({ mode: 'clear' }, 5), 'done')
  assert.equal(next.current().cover, null)
  assert.equal(next.current().usage.storageBytes, 880)
  assert.equal(f.writes()[1].cover, undefined)
  assert.equal(f.uploads.length, 0)
  assert.equal(f.events.includes('registerUploadIntent'), false)
})

test('过时客户端、单人、错误成员、未绑定和账号切换都在登记前拦截', async () => {
  for (const mutate of [e => delete e.capabilities, e => { e.couple.memberB = null }, e => { e.couple.memberA.openid = 'b' },
    e => { e.status = 'expired' }, e => { e.openid = 'b'; e.role = 'B' }, e => delete e.couple.coverVersion]) {
    const f = mount(), store = await f.open()
    mutate(f.env)
    await assert.rejects(store.save(change, 3), String(mutate))
    assert.equal(f.uploads.length, 0)
    assert.equal(f.events.includes('registerUploadIntent'), false)
  }
})

test('取消上传即终止任务，迟到成功只交旧身份的清理队列，切换账号不写入也不跨号清理', async () => {
  for (const switched of [true, false]) {
    const f = mount(), store = await f.open()
    let aborts = 0
    f.handlers.upload = () => ({ abort() { aborts++ } })
    const save = store.save(change, 3)
    await flush()
    const upload = f.uploads[0]
    assert.ok(upload)
    if (switched) { f.env.openid = 'b'; f.env.role = 'B'; await f.session.bootstrapSession() }
    store.pause()
    await assert.rejects(save)
    upload.success({ fileID: `cloud://env.bucket/${upload.cloudPath}` })
    await flush()
    assert.equal(aborts, 1)
    assert.equal(f.writes().length, 0)
    assert.equal(f.events.includes('cleanupUploadedFiles'), !switched)
    if (switched) assert.equal(f.disk.get(key)[0].openid, 'a')
  }
})

test('回忆网格按游标翻页，过滤锁定、未到期、系统、跨空间及音视频，仅签缩略图或请求缩放图', async () => {
  const f = mount(), store = await f.open()
  const cursor = { id: 'm1', createdAt: 1, momentDate: moment.momentDate }
  f.handlers.listMoments = () => ok({ timelineVersion: 1, items: [moment,
    { ...moment, id: 'locked', capsuleLocked: true }, { ...moment, id: 'future', unlockDate: '9999-01-01' },
    { ...moment, id: 'system', kind: 'system' }, { id: 'video', videos: [clip], videoCover: photo },
    { id: 'bad', images: ['', 'cloud://env.bucket/moments/other/images/a.png', file('voices/a.mp3'), file('%2e%2e/a.jpg'), file('images%2fa.jpg'), small, clip, 'https://bad'] },
  ], total: 7, nextCursor: cursor, hasMore: true })
  const first = await f.api.loadPhotoPage(store, () => true)
  const payload = f.calls.at(-1).payload
  assert.equal(payload.mediaFilter, 'image')
  assert.equal(payload.photoAlbum, true)
  assert.equal(payload.cursor, null)
  assert.deepEqual(f.signs, [small, live])
  assert.deepEqual(plain(first.photos.map(p => p.imageFileID)), [photo, live])
  assert.match(first.photos[1].previewUrl, /imageMogr2\/thumbnail\/360x360/)
  assert.equal(f.calls.some(c => c.action === 'getMoment'), false)
  f.handlers.listMoments = () => ok({ timelineVersion: 1, items: [moment], hasMore: false, total: 7, nextCursor: null })
  const next = await f.api.loadPhotoPage(store, () => true, first)
  assert.deepEqual(f.calls.at(-1).payload.cursor, cursor)
  assert.equal(f.calls.at(-1).payload.expectedTimelineVersion, 1)
  assert.equal(next.photos.length, 2)
  const picked = await f.api.readOriginal(store, first.photos[0], () => true)
  assert.equal(f.signs.at(-1), photo)
  assert.doesNotMatch(picked.src, /imageMogr2/)
  assert.equal(picked.origin.imageFileID, photo)
})

test('列表版本变化只重读一次，已删、重新上锁和照片撤回后不再请求原图', async () => {
  const f = mount(), store = await f.open()
  f.handlers.listMoments = payload => payload.cursor ? ok({ timelineChanged: true }) : ok({ items: [], total: 0, hasMore: false })
  const result = await f.api.loadPhotoPage(store, () => true, { cursor: { id: 'prev' }, photos: [origin], version: 8, skip: 1 })
  assert.equal(f.calls.length, 2)
  assert.equal(result.photos.length, 0)
  for (const value of [null, { ...moment, id: 'other' }, { ...moment, images: [] }, { ...moment, capsuleLocked: true },
    { ...moment, unlockDate: '9999-01-01' }]) {
    f.handlers.getMoment = () => ok(value)
    await assert.rejects(f.api.readOriginal(store, origin, () => true))
  }
  assert.equal(f.signs.length, 0)
})

const templates = new Map()
function render(name, page) {
  if (!templates.has(name)) {
    const native = '/Applications/wechatwebdevtools.app/Contents/Resources/app.asar.unpacked/node_modules/wcc-exec/wcc'
    const binary = { darwin: 'mac/wcc', linux: 'linux/wcc', win32: 'windows/wcc.exe' }[process.platform]
    const compiler = process.env.WXML_COMPILER || (process.platform === 'darwin' && fs.existsSync(native)
      ? native : require.resolve(`miniprogram-compiler/bin/${binary}`))
    const context = { window: {}, console }
    const file = name + '.wxml'
    vm.runInNewContext(execFileSync(compiler, ['-d', '-cc', '0', file], { cwd: root, encoding: 'utf8' }), context)
    templates.set(name, context.$gwx(file))
  }
  return templates.get(name)(page.data)
}
const nodes = tree => tree && typeof tree === 'object' ? [tree, ...(tree.children || []).flatMap(nodes)] : []
const button = (tree, handler) => nodes(tree).find(node => node.attr?.bindtap === handler)
const text = tree => typeof tree === 'string' ? tree : (tree.children || []).map(text).join('')
async function enter(f, channel) {
  const page = f.page(editor, channel)
  f.wx.switchTab = () => f.events.push('back')
  page.onLoad({})
  page.onReady()
  await page.onShow()
  await flush()
  return page
}
async function showDetail(f, channel = new EventEmitter(), route = { id: 'm1' }) {
  const page = f.page(detail, channel)
  page.loadPage = () => {}
  await page.onLoad(route)
  const fileState = fileID => ({ fileID, src: `https://img.test/temporary`, failed: false, key: 1 })
  Object.assign(page, { bootState: 'ready', visitSession: f.session.captureCoupleWriteSession(), loadRevision: 12,
    coverMomentDate: moment.momentDate,
    commentState: { momentId: 'm1', role: 'A', draftKey: f.load('pages/moment-detail/detail-store').commentDraftKey('m1') },
    mediaState: { revision: 12, images: [fileState(photo)], video: fileState(clip), livePhotos: [{ cover: fileState(live), video: clip }] } })
  page.setData({ item: { id: 'm1', content: '海边', images: [], photoSlots: [{ position: 1 }, { position: 2 }],
    voices: [], videos: [], livePhotos: [], photoCount: 2, filmPhotoCount: 2 }, found: true, loading: false,
    neighborMomentRevision: 12, galleryIndex: 1, canInteract: true })
  return page
}
const more = tap({ momentId: 'm1', momentRevision: 12, galleryIndex: 1 })

test('编译后的更多菜单对当前静态图和实况封面开放，锁定、无图、纯视频和旧云不显示且拒绝旧点击', async () => {
  const f = mount()
  await f.open()
  const page = await showDetail(f)
  const open = () => { page.setData({ moreOpen: false }); page.onToggleMore(more); return render(detail, page) }
  const tree = open(), labels = text(tree)
  assert.ok(button(tree, 'onSetCoupleCover'))
  assert.match(labels, /存为相纸明信片.*暗房冲印.*把这张放上扉页.*保存当前原图/)
  assert.equal(page.coverChoice().imageFileID, live)
  page.setData({ galleryIndex: 0 })
  assert.equal(page.coverChoice().imageFileID, photo)
  page.onSetCoupleCover(more)
  assert.equal(f.navs.length, 0)
  page.setData({ galleryIndex: 1 })
  const session = f.session.getSession()
  for (const [object, field, value] of [[session, 'coupleCoverSupported', false], [session.couple, 'memberB', null],
    [page.data.item, 'capsuleLocked', true], [page.data, 'capsuleCover', true], [page, 'coverUnlockDate', '9999-01-01'],
    [page.data, 'canInteract', false], [page.data, 'loadError', '失效'], [page.data, 'momentDeletionStatus', 'pending'],
    [page.mediaState.livePhotos[0].cover, 'failed', true], [page.mediaState.livePhotos[0].cover, 'fileID', clip],
    [page.mediaState.livePhotos[0].cover, 'fileID', 'https://expired'], [page.mediaState, 'livePhotos', []]]) {
    const saved = object[field]
    object[field] = value
    assert.equal(button(open(), 'onSetCoupleCover'), undefined, field)
    page.onSetCoupleCover(more)
    assert.equal(f.navs.length, 0)
    object[field] = saved
  }
  page.mediaState.images = page.mediaState.livePhotos = []
  page.setData({ galleryIndex: 0 })
  assert.equal(page.coverChoice(), undefined)
})

test('详情分包导航失败可重试，EventChannel 只交选中原图，直接编辑，分享路径无照片地址', async () => {
  const f = mount()
  await f.open()
  const page = await showDetail(f)
  const channel = new EventEmitter()
  page.onToggleMore(more)
  page.onSetCoupleCover(more)
  page.onSetCoupleCover(more)
  assert.equal(f.navs.length, 1)
  f.navs[0].fail()
  assert.equal(page.childNavigation, null)
  page.onToggleMore(more)
  page.onSetCoupleCover(more)
  assert.equal(f.navs[1].url, '/subpages/cover/cover')
  const share = page.onShareAppMessage({ from: 'button', target: { dataset: { momentId: 'm1' } } })
  assert.equal(share.path, '/pages/moment-detail/moment-detail?id=m1')
  assert.doesNotMatch(JSON.stringify(share), /cloud:|https:|temporary|live.jpg/)
  const next = f.page(editor, channel)
  let picked
  channel.on('pickMoment', value => { picked = plain(value) })
  next.onLoad()
  const d = drawing(f, { width: 400, height: 800 })
  f.navs[1].success({ eventChannel: channel })
  assert.deepEqual(picked, { ...origin, imageFileID: live, previewUrl: 'https://img.test/temporary' })
  next.onReady()
  await next.onShow()
  await flush()
  assert.equal(next.data.screen, 'edit')
  assert.equal(next.draft.origin.imageFileID, live)
  assert.equal(next.data.fit, 'contain')
  assert.equal(d.exports.length, 1)
  assert.match(text(render(editor, next)), /首页刊头.*我们页双人名片.*设为我们的扉页/)
  next.onUnload()
  assert.equal(channel.listenerCount('pickMoment'), 1)
})

test('纸签首次轻抽、编辑隐藏，按真实的三参数协议定位重排后的实况原图，来源删除后失效', async () => {
  const f = mount()
  f.env.couple.cover = { ...old, source: 'moment', sourceMomentId: 'm1', sourceImageFileID: live,
    sourceDate: origin.date, sourceExcerpt: '我们去海边的那天' }
  const page = await enter(f)
  const ticket = button(render(editor, page), 'onTicket')
  assert.match(text(ticket), /2025\.10\.03 · 我们去海边的那天/)
  assert.match(ticket.attr.class, /ticket--first/)
  page.onAdjust()
  assert.equal(button(render(editor, page), 'onTicket'), undefined)
  page.onBack()
  assert.doesNotMatch(button(render(editor, page), 'onTicket').attr.class, /ticket--first/)
  page.onTicket(); page.onTicket()
  assert.equal(f.navs.length, 1)
  const open = f.navs[0]
  assert.equal(open.url, '/pages/moment-detail/moment-detail?id=m1&fromAlbumPhoto=1')
  page.onHide()
  const channel = new EventEmitter()
  const next = await showDetail(f, channel, Object.fromEntries(new URLSearchParams(open.url.split('?')[1])))
  next.setData({ galleryIndex: 0 })
  open.success({ eventChannel: channel })
  assert.equal(next.data.albumOriginalPhotoPosition, 2)
  assert.equal(next.data.galleryIndex, 1)
  assert.equal(next.albumOriginalPhoto.isCurrent(), true)
  f.env.couple.cover = null
  f.env.couple.coverVersion++
  await page.onShow()
  assert.equal(next.albumOriginalPhoto.isCurrent(), false)
  assert.equal(page.data.hasCover, false)
  assert.equal(button(render(editor, page), 'onTicket'), undefined)
  assert.equal(f.api.sourceTicket({ ...old, sourceMomentId: 'm1', sourceDate: '2022-01-01' }), '')
  assert.equal(f.api.sourceTicket({ ...old, source: 'moment', sourceMomentId: '../m1' }), '')
})

test('五套主题沿用真实变量，预览暗房不改设置，同名时按角色显示真实头像与天数', async () => {
  const f = mount()
  f.env.openid = 'b'
  f.env.role = 'B'
  const page = await enter(f)
  const theme = f.load('services/theme')
  assert.equal(page.data.days, f.load('services/date').daysBetween(couple.startDate))
  assert.deepEqual(plain(page.data.people.map(p => p.src)), [couple.memberB.avatarUrl, couple.memberA.avatarUrl])
  page.onAdjust()
  for (const id of ['lavender', 'peach', 'sky', 'mint', 'darkroom']) {
    theme.setTheme(id)
    const before = f.disk.get('OURS_THEME_ID')
    assert.equal(page.data.themeStyle, theme.getThemeStyle(id))
    assert.match(text(render(editor, page)), id === 'darkroom' ? /预览暖纸效果/ : /预览暗房效果/)
    page.onDark()
    assert.equal(page.data.darkStyle, theme.getThemeStyle(id === 'darkroom' ? 'lavender' : 'darkroom'))
    assert.match(text(render(editor, page)), /返回当前主题/)
    assert.equal(f.disk.get('OURS_THEME_ID'), before)
    page.onDark()
    assert.equal(page.data.darkStyle, '')
    const view = render(editor, page)
    assert.equal(nodes(view).filter(n => n.attr?.binderror === 'onAvatarError').length, 4)
    assert.match(text(view), /首页刊头.*在一起.*天.*我们页双人名片.*保存构图/)
  }
  page.onUnload()
})

test('双画幅预览的照片宽高和位移与首页、我们页实际渲染一致', async () => {
  const f = mount(), page = await enter(f)
  const { buildCoverRenderStyle } = f.load('utils/couple-cover')
  const css = read(editor + '.wxss')
  assert.match(css, /\.frontispiece\s*\{[^}]*width:\s*676rpx;[^}]*height:\s*280rpx;/)
  assert.match(css, /\.preview\s*\{[^}]*padding:[^;]*var\(--space-edge\)/)
  for (const [width, height] of [[900, 450], [450, 900], [1200, 320]]) {
    page.beginEdit('out.jpg', { width, height, image: change.image, version: 3 })
    for (const fit of ['fill', 'contain']) {
      page.changeFrame({ fit, x: .2, y: .8, scale: 1.5 })
      assert.equal(page.data.fit, fit)
      const cover = { fileID: photo, width, height, ...page.draft.frames }
      const tree = nodes(render(editor, page))
      assert.ok(tree.some(n => n.attr?.class?.split(/\s+/).includes('card-soft')))
      for (const [slot, w, h] of [['home', 434, 200], ['profile', 676, 280]]) {
        const box = tree.find(n => n.attr?.['data-slot'] === slot)
        const image = box.children.find(n => n.tag === 'wx-image')
        assert.equal(image.attr.style, buildCoverRenderStyle(cover, slot, w, h, 'rpx'))
        assert.equal(image.attr.mode, 'scaleToFill')
      }
    }
  }
  page.onUnload()
})

test('320px 窄屏拖动不露底，联动、独立缩放、完整显示、切回及重置保持构图语义', async () => {
  const f = mount(), page = await enter(f)
  page.beginEdit('out.jpg', { width: 420, height: 300, image: change.image, version: 3 })
  page.onZoom({ detail: { value: 500 } })
  assert.equal(page.data.zoom, 250)
  assert.equal(page.data.soft, true)
  const down = { ...tap({ slot: 'home' }), touches: [{ clientX: 32, clientY: 12 }] }
  for (const delta of [-700, 700]) {
    page.onDragStart(down)
    page.onDrag({ touches: [{ clientX: delta, clientY: -delta }] })
    const { home, profile } = page.draft.frames
    assert.equal(home.x, delta < 0 ? 1 : 0)
    assert.equal(home.y, delta < 0 ? 0 : 1)
    assert.deepEqual(home, profile)
    for (const [style, w, h] of [[page.data.homeStyle, 434, 200], [page.data.profileStyle, 676, 280]]) {
      const [width, height, left, top] = [...style.matchAll(/(-?[\d.]+)rpx/g)].map(m => Number(m[1]))
      assert.ok(left <= 0 && top <= 0 && left + width >= w - 1e-6 && top + height >= h - 1e-6)
    }
    page.onDragEnd()
  }
  const before = page.data.homeStyle
  page.onFit()
  assert.equal(page.data.fit, 'contain')
  assert.equal(page.data.soft, false)
  page.onFit()
  assert.equal(page.data.homeStyle, before)
  page.onTarget(tap({ target: 'profile' }))
  page.onZoom({ detail: { value: -100 } })
  assert.equal(page.data.zoom, 100)
  page.onReset()
  assert.deepEqual(plain(page.draft.frames.profile), frame)
  assert.equal(page.data.homeStyle, before)
  page.onTarget(tap({ target: 'both' }))
  page.onReset()
  assert.deepEqual(plain(page.draft.frames.home), frame)
  page.onUnload()
})

test('相册返回前后两种回调时序都只处理一张竖图，清除需明确确认且迟到确认无效', async () => {
  for (const early of [true, false]) {
    const f = mount(), page = await enter(f)
    const d = drawing(f, { width: 600, height: 1200 })
    let options
    f.wx.chooseMedia = o => { options = o }
    const phone = page.onPhone()
    assert.equal(options.count, 1)
    assert.deepEqual(plain(options.sourceType), ['album'])
    assert.deepEqual(plain(options.mediaType), ['image'])
    page.onHide()
    const picked = () => options.success({ tempFiles: [{ tempFilePath: 'fresh.png', fileType: 'image' }] })
    if (early) { picked(); await flush() }
    await page.onShow()
    if (!early) picked()
    await phone
    await flush()
    assert.equal(page.data.screen, 'edit')
    assert.equal(page.data.fit, 'contain')
    assert.equal(d.exports.length, 1)
    assert.equal(page.draft.origin, undefined)
    page.onBack()
    const cancelled = page.onClear()
    assert.match(f.modals[0].content, /会同时恢复两个人的纸面，不会删除原回忆/)
    f.modals[0].success({ confirm: false })
    await cancelled
    const outdated = page.onClear()
    page.onHide()
    await page.onShow()
    f.modals[1].success({ confirm: true })
    await outdated
    assert.equal(f.writes().length, 0)
    page.onClear()
    f.modals[2].success({ confirm: true })
    await flush()
    assert.equal(f.writes().length, 1)
    assert.equal(f.writes()[0].mode, 'clear')
    assert.equal(f.uploads.length, 0)
    assert.deepEqual(f.events.slice(-2), ['tap', 'back'])
    page.onUnload()
  }
})

test('首次连接失败可重试，慢相册响应不覆盖重入后的空态，换号清空编辑器与选图结果', async () => {
  const f = mount()
  f.handlers.bootstrap = () => fail('暂时无法连接')
  const page = await enter(f)
  assert.equal(page.data.loading, false)
  assert.ok(button(render(editor, page), 'refresh'))
  delete f.handlers.bootstrap
  await page.refresh()
  const late = deferred()
  f.handlers.listMoments = () => late.promise
  const reading = page.onPhotos()
  page.onHide()
  f.handlers.listMoments = () => ok({ items: [], total: 0, hasMore: false })
  await page.onShow()
  late.resolve(ok({ items: [moment], total: 1, hasMore: false }))
  await reading
  assert.equal(page.data.tiles.length, 0)
  assert.equal(page.data.busy, '')
  assert.match(text(render(editor, page)), /还没有可以放上扉页的照片/)
  page.onBack()
  page.onAdjust()
  page.onHide()
  f.env.openid = 'b'
  f.env.role = 'B'
  await page.onShow()
  assert.equal(page.data.ready, false)
  assert.equal(page.data.src, '')
  assert.equal(page.data.coverSrc, '')
  assert.equal(page.draft, undefined)
  page.onUnload()
})

test('冲突保留我的编辑预览，查看最新再回切只覆盖明确选择的版本', async () => {
  const f = mount(), page = await enter(f)
  page.beginEdit('out.jpg', { ...change.image, image: change.image, version: 3 })
  f.env.couple = { ...f.env.couple, coverVersion: 4, coverWriteId: 'theirs', cover: { ...old, fileID: old.fileID.replace('old', 'theirs') } }
  await page.onSave()
  assert.equal(page.data.state, 'conflict')
  const tree = render(editor, page)
  assert.match(text(tree), /TA 刚刚换了扉页，先看看新的吧.*看看新的.*仍用我这张覆盖/)
  const draft = page.draft
  page.onLatest()
  assert.equal(page.data.latest, true)
  assert.equal(button(render(editor, page), 'onTicket'), undefined)
  assert.equal(f.writes().length, 0)
  page.onLatest()
  assert.equal(page.draft, draft)
  await page.onResume()
  assert.equal(f.writes()[0].expectedVersion, 4)
  assert.equal(f.writes()[0].cover.source, 'album')
  assert.equal(f.writes()[0].cover.sourceImageFileID, undefined)
  assert.equal(page.data.state, 'done')
})

test('切后台时已发出的写入仍持有，新会话回查已生效后只返回一次，迟到回调不改页', async () => {
  const f = mount(), page = await enter(f)
  page.beginEdit('out.jpg', { ...change.image, image: change.image, version: 3 })
  const late = deferred()
  f.handlers.updateCoupleCover = () => late.promise
  const saving = page.onSave()
  await flush()
  const result = f.commit(f.writes()[0])
  page.onHide()
  assert.equal(f.disk.get(key).length, 1)
  await page.onShow()
  assert.equal(page.data.state, 'done')
  assert.deepEqual(f.disk.get(key), [])
  late.resolve(result)
  await saving
  assert.equal(f.events.filter(x => x === 'back').length, 1)
  assert.equal(f.events.filter(x => x === 'tap').length, 1)
  assert.equal(f.writes().length, 1)
  page.onUnload()
})

test('EXIF 同轴镜像先归一化 JPEG 内存副本，来源文件保持只读，输出不重复翻转', async () => {
  const f = mount(), d = drawing(f, { width: 320, height: 240, orientation: 'up-mirrored' })
  const input = Buffer.from('ffd8ffe1002245786966000049492a0008000000010012010300010000000200000000000000ffd9', 'hex')
  let decoded
  const fs = f.wx.getFileSystemManager()
  fs.readFile = ({ success }) => success({ data: Uint8Array.from(input).buffer })
  f.wx.getFileSystemManager = () => fs
  f.wx.arrayBufferToBase64 = data => { decoded = Buffer.from(data); return decoded.toString('base64') }
  await d.run()
  assert.equal(input.readUInt16LE(30), 2)
  assert.equal(decoded.readUInt16LE(30), 1)
  assert.match(d.log[0][1], /^data:image\/jpeg;base64,/)
  assert.deepEqual(d.log[2], ['transform', -1, 0, 0, 1, 320, 0])
})

test('签名失效后重新取缩略图，坏图、过期链接与过时点击不发起上传', async () => {
  const f = mount(), page = await enter(f)
  f.handlers.listMoments = () => ok({ items: [moment], hasMore: false, total: 1 })
  await page.onPhotos()
  const tile = page.data.tiles[0]
  const logsBeforeError = page.setDataLogs.length
  page.onTileError(tap(tile))
  const errorPatch = page.setDataLogs[logsBeforeError]
  assert.equal(errorPatch.tiles, undefined)
  assert.equal(errorPatch['tiles[0].failed'], true)
  assert.equal(errorPatch['tiles[0].src'], '')
  assert.equal(page.data.tiles.length, 2)
  assert.equal(page.data.tiles[0].failed, true)
  assert.equal(page.data.missed, true)
  await page.onTile(tap(tile))
  assert.equal(f.calls.filter(c => c.action === 'getMoment').length, 0)
  await page.onPhotos()
  assert.equal(f.signs.filter(id => id === small).length, 2)
  assert.equal(page.data.tiles.length, 2)
  drawing(f)
  f.wx.getImageInfo = o => o.fail()
  await page.onTile(tap(page.data.tiles[0]))
  assert.equal(page.data.busy, '')
  assert.equal(page.data.screen, 'photos')
  assert.equal(page.draft, undefined)
  assert.equal(f.uploads.length, 0)
  page.onUnload()
})

test('切入空相册后从手机选择，回调先于 onShow 也能继续编辑', async () => {
  const f = mount(), page = await enter(f)
  f.handlers.listMoments = () => ok({ items: [], total: 0, hasMore: false })
  await page.onPhotos()
  drawing(f)
  let picker
  f.wx.chooseMedia = o => { picker = o }
  const picking = page.onPhone()
  page.onHide()
  picker.success({ tempFiles: [{ tempFilePath: 'from-phone.png', fileType: 'image' }] })
  await picking
  await page.onShow()
  await flush()
  assert.equal(page.data.screen, 'edit')
  assert.equal(page.data.busy, '')
  page.onUnload()
})

test('原生云调用超时后保留持有，服务器返回 applied=false 的同一写入只结算一次', async () => {
  const f = mount(), store = await f.open(), lost = deferred()
  f.handlers.updateCoupleCover = () => lost.promise
  const writing = store.save(change, 3)
  await flush()
  const timer = [...f.timers.values()].find(timer => timer.ms === 20000)
  assert.ok(timer)
  timer.fn()
  assert.equal(await writing, 'uncertain')
  assert.equal(store.reconcile((await f.api.refreshCover(store)).couple), 'retry')
  f.handlers.updateCoupleCover = payload => {
    lost.resolve(f.commit(f.writes()[0]))
    return f.commit(payload)
  }
  assert.equal(await store.resume(), 'done')
  assert.deepEqual(f.writes()[1], f.writes()[0])
  assert.equal(f.uploads.length, 1)
  assert.equal(f.env.couple.coverVersion, 4)
  assert.equal(f.env.couple.usage.storageBytes, 1120)
  assert.equal(f.disk.get(key).length, 0)
})

test('进行中切换身份终止上传、隐藏旧照片，迟到的成功不会触发写入或导航', async () => {
  const f = mount(), page = await enter(f)
  page.beginEdit('out.jpg', { ...change.image, image: change.image, version: 3 })
  f.handlers.upload = () => ({ abort: () => f.events.push('abort') })
  const writing = page.onSave()
  await flush()
  assert.ok(button(render(editor, page), 'onCancel'))
  f.env.openid = 'b'
  f.env.role = 'B'
  await f.session.bootstrapSession()
  page.onSessionRecovered()
  await writing
  assert.equal(page.data.ready, false)
  assert.equal(page.data.src, '')
  assert.equal(f.events.filter(x => x === 'abort').length, 1)
  const task = f.uploads[0]
  task.success({ fileID: `cloud://env.bucket/${task.cloudPath}` })
  assert.equal(f.disk.get(key)[0].openid, 'a')
  assert.equal(f.writes().length, 0)
  assert.equal(f.events.includes('back'), false)
  page.onUnload()
})

test('两个入口都在分包，主包不静态引入编辑器，纸签减弱动效及触控几何保留', () => {
  const app = JSON.parse(read('app.json'))
  for (const name of [detail, editor]) {
    assert.ok(!app.pages.includes(name))
    assert.ok(app.subpackages.some(group => group.pages.some(p => `${group.root}/${p}` === name)))
  }
  const css = read(editor + '.wxss')
  assert.match(css, /220ms cubic-bezier\(0\.22, 1, 0\.36, 1\)/)
  assert.match(css, /translateY\(-8rpx\)/)
  assert.match(css, /prefers-reduced-motion: reduce[\s\S]*ticket--first\s*\{ animation: none/)
  assert.match(css, /button\.control[^{]*\{[^}]*min-height: 44px/)
  for (const name of ['app', ...app.pages]) assert.doesNotMatch(read(name + '.ts'), /(?:from\s*|require\()['"][^'"]*subpages\/cover/)
})

test('P1 回忆选图分页增量更新不重发整表、传递 knownTotal 且窗口控制挂载上限', async () => {
  const f = mount(), page = await enter(f)
  const makePage = (p, hasMore) => Array.from({ length: 12 }, (_, i) => {
    const idx = p * 12 + i
    const img = file(`images/p_${idx}.jpg`)
    return { id: `m_${idx}`, momentDate: '2025-10-03', images: [img], imagePreviews: [{ image: img, fileID: file(`previews/p_${idx}.jpg`) }], content: '', authorRole: 'A', createdAt: idx + 1 }
  })
  let pageNo = 0
  f.handlers.listMoments = payload => {
    const p = pageNo++
    return ok({
      timelineVersion: 7,
      items: makePage(p),
      ...(payload.includeTotal === false ? {} : { total: 60 }),
      hasMore: p < 4,
      nextCursor: p < 4 ? { id: `m_${p * 12 + 11}`, createdAt: p * 12 + 12, momentDate: '2025-10-03' } : null,
    })
  }
  await page.onPhotos()
  assert.equal(page.data.tiles.length, 12)
  assert.equal(f.calls.at(-1).payload.includeTotal, undefined)
  for (const step of [1, 2, 3]) {
    const beforeLogs = page.setDataLogs.length
    await page.onMore()
    const appendLogs = page.setDataLogs.slice(beforeLogs)
    assert.equal(f.calls.at(-1).payload.includeTotal, false)
    assert.equal(appendLogs.some(l => 'tiles' in l), false, `page ${step} must not resend full tiles array`)
    const pathPatch = appendLogs.find(l => `tiles[${step * 12}]` in l)
    assert.ok(pathPatch)
    assert.equal(pathPatch[`tiles[${step * 12 - 1}]`], undefined)
    assert.equal(page.data.tiles.length, (step + 1) * 12)
  }
  // 第 5 页超出 48 窗口，切换窗口且保持同时挂载数量 <= 48
  await page.onMore()
  assert.equal(page.album.photos.length, 60)
  assert.equal(page.data.tiles.length, 12)
  assert.equal(page.data.prevWindow, true)
  const callsBeforePrev = f.calls.length
  page.onPrevWindow()
  assert.equal(f.calls.length, callsBeforePrev)
  assert.equal(page.data.tiles.length, 48)
  assert.equal(page.data.prevWindow, false)
  assert.equal(page.data.more, true)
  page.onMore()
  assert.equal(f.calls.length, callsBeforePrev)
  assert.equal(page.data.tiles.length, 12)
  assert.equal(page.data.prevWindow, true)
  page.onUnload()
})

test('U9 无独立预览图的旧回忆、非标域名与 GIF 保留纸面占位卡片，点击可按需拉取原图编辑', async () => {
  const f = mount(), page = await enter(f)
  const gif = file('images/old.gif'), ext = file('images/legacy.jpg')
  const legacyMoment = { id: 'm_legacy', momentDate: '2024-05-20', images: [gif, ext], content: '旧回忆', authorRole: 'A', createdAt: 2 }
  f.wx.cloud.getTempFileURL = async ({ fileList }) => {
    f.signs.push(...fileList)
    return {
      fileList: fileList.map(fileID => ({
        fileID, status: 0,
        tempFileURL: fileID === ext ? 'https://custom-cdn.example.com/legacy.jpg' : `https://env.tcb.qcloud.la/${fileID.slice(19)}?x=2`,
      })),
    }
  }
  f.handlers.listMoments = () => ok({ timelineVersion: 2, items: [legacyMoment], total: 2, hasMore: false })
  f.handlers.getMoment = () => ok(legacyMoment)
  await page.onPhotos()
  assert.equal(page.data.missed, false)
  assert.equal(page.data.tiles.length, 2)
  assert.deepEqual(plain(page.data.tiles.map(t => t.src)), ['', ''])
  const tree = render(editor, page)
  assert.equal(nodes(tree).filter(n => n.attr?.class === 'tile-placeholder').length, 2)
  assert.equal(nodes(tree).filter(n => n.tag === 'wx-image').length, 0)
  drawing(f, { width: 800, height: 600 })
  await page.onTile(tap(page.data.tiles[1]))
  assert.equal(f.signs.at(-1), ext)
  assert.equal(page.data.screen, 'edit')
  assert.equal(page.draft.origin.imageFileID, ext)
  page.onUnload()
})

test('U7 双指捏合缩放与松开单指无缝衔接单指拖动；完整显示及未选中画幅不挂载 catchtouchmove', async () => {
  const f = mount(), page = await enter(f)
  // 竖图默认 contain，不挂载任何 catchtouchmove
  page.beginEdit('out.jpg', { width: 600, height: 1200, image: change.image, version: 3 })
  assert.equal(page.data.fit, 'contain')
  assert.equal(nodes(render(editor, page)).some(n => n.attr?.catchtouchmove), false)
  // 切到填满模式并仅选中首页，我们页绝不拦截滑动
  page.onTarget(tap({ target: 'home' }))
  page.onFit()
  let tree = render(editor, page)
  const homeBox = () => nodes(tree).find(n => n.attr?.['data-slot'] === 'home' && n.attr?.catchtouchmove)
  const profileBox = () => nodes(tree).find(n => n.attr?.['data-slot'] === 'profile' && n.attr?.catchtouchmove)
  assert.ok(homeBox())
  assert.equal(profileBox(), undefined)
  // 双指捏合缩放：距离 100 -> 180，缩放 1 -> 1.8
  page.onDragStart({ ...tap({ slot: 'home' }), touches: [{ clientX: 50, clientY: 100 }, { clientX: 150, clientY: 100 }] })
  page.onDrag({ touches: [{ clientX: 10, clientY: 100 }, { clientX: 190, clientY: 100 }] })
  assert.equal(page.data.zoom, 180)
  // 松开左指，只剩右指 (190, 100)，衔接为单指拖动且此刻焦点不跳飞
  const xBefore = page.draft.frames.home.x
  page.onDragEnd({ type: 'touchend', touches: [{ clientX: 190, clientY: 100 }] })
  assert.equal(page.draft.frames.home.x, xBefore)
  // 同坐标 move 不跳变，再向左拖 40px 并松手结算后焦点向右平移
  page.onDrag({ touches: [{ clientX: 190, clientY: 100 }] })
  assert.equal(page.draft.frames.home.x, xBefore)
  page.onDrag({ touches: [{ clientX: 150, clientY: 100 }] })
  page.onDragEnd({ type: 'touchend', touches: [] })
  assert.ok(page.draft.frames.home.x > xBefore)
  page.onUnload()
})

test('U8 切回联动同步两画幅模式与缩放，边界空拖和同值滑杆发出 0 次多余 setData，松手必结算', async () => {
  const f = mount(), page = await enter(f)
  page.beginEdit('out.jpg', { width: 420, height: 300, image: change.image, version: 3 })
  page.onTarget(tap({ target: 'profile' }))
  page.onFit()
  assert.equal(page.draft.frames.profile.fit, 'contain')
  assert.equal(page.draft.frames.home.fit, 'fill')
  // 从 profile(contain) 切回联动，两画幅立即同步为 contain
  page.onTarget(tap({ target: 'both' }))
  assert.equal(page.draft.frames.home.fit, 'contain')
  assert.equal(page.draft.frames.profile.fit, 'contain')
  // 切回 fill 并移到边界，再空拖不应发出多余 setData
  page.onFit()
  page.onZoom({ type: 'changing', detail: { value: 160 } })
  const countAfterChanging = page.setDataLogs.length
  page.onZoom({ type: 'change', detail: { value: 160 } })
  assert.equal(page.setDataLogs.length, countAfterChanging)
  page.onDragStart({ ...tap({ slot: 'home' }), touches: [{ clientX: 20, clientY: 20 }] })
  page.onDrag({ touches: [{ clientX: -600, clientY: 600 }] })
  page.onDragEnd({ type: 'touchend', touches: [] })
  const atBoundary = page.setDataLogs.length
  page.onDragStart({ ...tap({ slot: 'home' }), touches: [{ clientX: 20, clientY: 20 }] })
  page.onDrag({ touches: [{ clientX: -200, clientY: 200 }] })
  page.onDragEnd({ type: 'touchend', touches: [] })
  assert.equal(page.setDataLogs.length, atBoundary)
  // 同帧多次快速拖动节流，松手 touchend 必结算最后触点
  page.onReset()
  page.onZoom({ type: 'change', detail: { value: 200 } })
  page.onDragStart({ ...tap({ slot: 'home' }), touches: [{ clientX: 100, clientY: 100 }] })
  const startLogs = page.setDataLogs.length
  page.onDrag({ touches: [{ clientX: 90, clientY: 100 }] })
  page.onDrag({ touches: [{ clientX: 80, clientY: 100 }] })
  page.onDrag({ touches: [{ clientX: 60, clientY: 100 }] })
  assert.equal(page.setDataLogs.length, startLogs + 1)
  page.onDragEnd({ type: 'touchend', touches: [] })
  assert.equal(page.setDataLogs.length, startLogs + 2)
  assert.ok(page.draft.frames.home.x > 0.58)
  page.onUnload()
})

test('U10 双画幅编辑预览与首页、我们页样式和结构像素级对齐', async () => {
  const f = mount()
  f.env.couple.startDate = '1990-01-01'
  const page = await enter(f)
  page.beginEdit('out.jpg', { width: 900, height: 450, image: change.image, version: 3 })
  const css = read(editor + '.wxss')
  assert.match(css, /\.days\s+\.display-num\s*\{[^}]*font-size:\s*90rpx;/)
  assert.doesNotMatch(css, /\.days\s+\.smaller/)
  assert.match(css, /\.pair--small\s+\.partner\s*\{[^}]*margin-left:\s*-16rpx;/)
  assert.match(css, /\.front\s+\.feather\s*\{[^}]*box-shadow:\s*inset 0 0 12rpx 10rpx var\(--c-bg\);/)
  assert.match(css, /\.portrait\s*\{[^}]*width:\s*146rpx;[^}]*height:\s*146rpx;/)
  assert.match(css, /\.link\s*\{[^}]*height:\s*146rpx;/)
  const tree = render(editor, page)
  const daysNode = nodes(tree).find(n => n.attr?.class === 'days')
  assert.ok(daysNode)
  assert.ok(nodes(daysNode).some(n => n.tag?.endsWith('ui-icon') && n.attr?.name === 'chevron-down'))
  assert.doesNotMatch(nodes(daysNode).find(n => n.tag === 'wx-text')?.attr?.class || '', /smaller/)
  page.onUnload()
})

test('B8 冲突覆盖时若前次上传已失效或被服务端报不可读，自动重新登记并重传后提交', async () => {
  for (const mode of ['probe', 'server']) {
    const f = mount(), store = await f.open()
    f.handlers.updateCoupleCover = payload => {
      f.env.couple = { ...f.env.couple, coverVersion: 4, coverWriteId: 'partner', cover: { ...old, fileID: old.fileID.replace('old', 'new') } }
      return f.commit(payload)
    }
    assert.equal(await store.save(change, 3), 'conflict')
    const first = f.writes()[0]
    if (mode === 'probe') {
      f.wx.cloud.getTempFileURL = async ({ fileList }) => ({ fileList: fileList.map(fileID => ({ fileID, status: -1, tempFileURL: '' })) })
      f.handlers.updateCoupleCover = f.commit
    } else {
      let rejected = false
      f.handlers.updateCoupleCover = payload => {
        if (!rejected) { rejected = true; return fail('媒体文件无法读取，请重新选择后重试') }
        return f.commit(payload)
      }
    }
    assert.equal(await store.resume(), 'done')
    assert.equal(f.uploads.length, 2)
    assert.equal(f.events.filter(x => x === 'registerUploadIntent').length, 2)
    const finalWrite = f.writes().at(-1)
    assert.equal(finalWrite.expectedVersion, 4)
    assert.notEqual(finalWrite.writeId, first.writeId)
    assert.notEqual(finalWrite.cover.fileID, first.cover.fileID)
    assert.equal(store.current().coverVersion, 5)
    assert.equal(f.disk.get(key).length, 0)
  }
})

test('S4 大图先受控预降采样再解码，失败安全回退；9 点采样拦截全黑/纯铺底异常图且缺省降级', async () => {
  const f = mount()
  const compressCalls = []
  f.wx.compressImage = o => {
    compressCalls.push(o)
    o.success({ tempFilePath: 'compressed.jpg' })
  }
  const d = drawing(f, { width: 4000, height: 3000 }, { width: 1440, height: 1080 })
  f.wx.getImageInfo = o => {
    if (o.src === 'out.jpg') return o.success({ path: o.src, width: d.canvas.width, height: d.canvas.height, orientation: 'up', type: 'jpeg' })
    if (o.src === 'compressed.jpg') return o.success({ path: 'compressed.jpg', width: 1440, height: 1080, orientation: 'up', type: 'jpeg' })
    return o.success({ path: 'source', width: 4000, height: 3000, orientation: 'up', type: 'jpeg' })
  }
  const res = await d.run()
  assert.equal(compressCalls.length, 1)
  assert.equal(compressCalls[0].compressedWidth, 1440)
  assert.equal(d.log[0][1], 'compressed.jpg')
  assert.ok(res.width <= 1440)

  // compressImage 失败时回退原图路径
  const f2 = mount()
  f2.wx.compressImage = o => o.fail()
  const d2 = drawing(f2, { width: 4000, height: 3000 })
  const res2 = await d2.run()
  assert.equal(d2.log[0][1], 'source')
  assert.ok(res2.width <= 1440)

  // getImageData 返回全黑或全铺底色拦截，正常彩色放行，抛错安全降级
  for (const pixel of [[0, 0, 0, 255], [246, 242, 236, 255]]) {
    const fBad = mount(), dBad = drawing(fBad, { width: 800, height: 600 })
    dBad.canvas.getContext = () => ({
      save() {}, restore() {}, fillRect() {}, drawImage() {}, transform() {},
      getImageData: () => ({ data: new Uint8ClampedArray(pixel) }),
    })
    await assert.rejects(dBad.run(), /照片画面异常/)
    assert.equal(dBad.exports.length, 0)
  }
  const fOk = mount(), dOk = drawing(fOk, { width: 800, height: 600 })
  dOk.canvas.getContext = () => ({
    save() {}, restore() {}, fillRect() {}, drawImage() {}, transform() {},
    getImageData: () => { throw new Error('unsupported') },
  })
  assert.ok(await dOk.run())
})

test('U11 详情跳封面锁定选图快照、swiper 切换尊重导航锁且极端缺失回调超时自动解锁', async () => {
  const f = mount()
  await f.open()
  const page = await showDetail(f)
  const channel = new EventEmitter()
  let emitted
  channel.on('pickMoment', val => { emitted = plain(val) })
  page.onToggleMore(more)
  page.onSetCoupleCover(more)
  // 导航期间触发 touch 切图必须被 childNavigation 锁拒绝
  page.onGalleryChange({ detail: { current: 0, source: 'touch' }, currentTarget: { dataset: { momentRevision: 12 } } })
  assert.equal(page.data.galleryIndex, 1)
  // 即使等待分包期间原照片标记失效，success 仍必须按锁定快照发出 pickMoment
  page.mediaState.livePhotos[0].cover.failed = true
  f.navs[0].success({ eventChannel: channel })
  assert.equal(emitted.imageFileID, live)
  // 若 onHide 未触发导致锁滞留，5s 解锁定时器会释放 childNavigation
  const unlockTimer = [...f.timers.values()].find(t => t.ms === 5000)
  assert.ok(unlockTimer)
  unlockTimer.fn()
  assert.equal(page.childNavigation, null)

  // 极端情况下 navigateTo 永远不触发回调，8s 超时兜底释放 childNavigation 防止锁死
  page.mediaState.livePhotos[0].cover.failed = false
  page.onToggleMore(more)
  page.onSetCoupleCover(more)
  assert.ok(page.childNavigation)
  const navTimer = [...f.timers.values()].find(t => t.ms === 8000)
  assert.ok(navTimer)
  navTimer.fn()
  assert.equal(page.childNavigation, null)
})

test('编辑页保存失败或取消上传回到 idle 时，必须恢复画幅手势交互标记', async () => {
  const f = mount(), page = await enter(f)
  page.beginEdit('out.jpg', { ...change.image, image: change.image, version: 3 })
  assert.equal(page.data.homeInteractive, true)
  assert.equal(page.data.profileInteractive, true)
  f.handlers.updateCoupleCover = () => fail('已达到存储空间额度')
  await page.onSave()
  assert.equal(page.data.state, 'idle')
  assert.equal(page.data.homeInteractive, true)
  assert.equal(page.data.profileInteractive, true)
  f.handlers.upload = () => ({ abort: () => f.events.push('abort') })
  const saving = page.onSave()
  await flush()
  assert.equal(page.data.homeInteractive, false)
  page.onCancel()
  await saving
  assert.equal(page.data.state, 'idle')
  assert.equal(page.data.homeInteractive, true)
  assert.equal(page.data.profileInteractive, true)
  page.onUnload()
})
