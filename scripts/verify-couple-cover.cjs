const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const { EventEmitter } = require('node:events')
const { createCloudFixture } = require('./verify-core.cjs')

const bucket = 'cloud://test.bucket/'
const page = name => `${bucket}covers/space/${name}.jpg`
const image = name => `${bucket}moments/space/images/${name}.jpg`
const home = { x: 0, y: 1, scale: 1, fit: 'fill' }
const profile = { x: 1, y: 0, scale: 2.5, fit: 'contain' }
const fields = { schemaVersion: 1, fileID: page('one'), width: 1280, height: 1024, home, profile, source: 'album' }
const fromMoment = { source: 'moment', sourceMomentId: 'm1', sourceImageFileID: image('a') }
const plain = value => JSON.parse(JSON.stringify(value))
const usage = (storageBytes, mediaItems = 0, momentCount = 0) => ({ storageBytes, mediaItems, momentCount })

async function fixture() {
  const f = await createCloudFixture()
  f.cloudEnv.OURS_UPLOAD_FILE_ID_PREFIX = bucket
  const space = () => f.documents.couples.space
  Object.assign(space(), { status: 'active', startDate: '2020-01-01', pendingDeleteFiles: ['private'], inviteTokenHash: 'private' })
  space().memberA.nickname = space().memberB.nickname = '同名'
  const sizes = new Map(), probes = [], noHead = new Set()
  const temp = f.sdk.getTempFileURL
  f.sdk.getTempFileURL = async options => {
    const response = await temp(options)
    for (const item of response.fileList) if (item.status === 0) item.tempFileURL = `https://example.invalid/${encodeURIComponent(item.fileID)}`
    return response
  }
  f.fakeHttps.request = (url, options, callback) => {
    const id = decodeURIComponent(new URL(url).pathname.slice(1))
    const request = new EventEmitter()
    request.destroy = () => {}
    request.end = () => setImmediate(() => {
      probes.push([id, options.method])
      const size = sizes.has(id) ? sizes.get(id) : 100
      const range = options.method === 'GET'
      if (range) assert.equal(options.headers.Range, 'bytes=0-0')
      const failed = size === null || (!range && noHead.has(id))
      callback({ statusCode: failed ? 503 : range ? 206 : 200, destroy() {}, headers: range
        ? { 'content-range': `bytes 0-0/${size}`, 'content-length': '1' } : { 'content-length': String(size) } })
    })
    return request
  }
  const run = async (action, payload) => {
    const result = await f.invoke(action, payload)
    assert.equal(result.ok, true, `${action}: ${result.error}`)
    return plain(result.data)
  }
  let sequence = 0
  const request = (changes = {}) => ({ expectedVersion: space().coverVersion || 0, writeId: `write-${++sequence}`,
    mode: 'set', ...fields, ...changes })
  const change = extra => run('updateCoupleCover', request(extra))
  const reject = async (changes, message, { resultUncertain } = {}) => {
    const result = await f.invoke('updateCoupleCover', request(changes))
    assert.equal(result.ok, false, JSON.stringify(result))
    assert.match(result.error, message)
    assert.equal(result.resultUncertain, resultUncertain, result.error)
    return result
  }
  const queue = () => Object.values(space().mediaCleanup || {})
  const moment = () => f.documents.moments.m1
  function seed(extra = {}) {
    f.documents.moments.m1 = { _id: 'm1', coupleId: 'space', authorRole: 'A', kind: 'post',
      content: '<b>春天</b>\n13812345678 https://example.invalid 情书'.concat('🌸'.repeat(30)),
      createdAt: Date.parse('2025-10-02T16:01:00Z'), images: [image('a'), image('b')], mediaBytes: 200, mediaItems: 2, ...extra }
    space().usage = usage(moment().mediaBytes, moment().mediaItems, 1)
  }
  return { f, space, sizes, probes, noHead, run, request, change, reject, queue, seed, moment }
}

// Exercise admin-api's real list projection, usage calculation, revoke, manifest and retry paths on the same records.
function adminFixture(f) {
  const deletes = [], writes = []
  const db = {
    runTransaction: fn => fn(db),
    collection(name) {
      const table = f.db.collection(name)
      return { where: table.where, doc(id) {
        const ref = table.doc(id)
        return {
          get: ref.get,
          async update(data) { writes.push(plain(data)); await ref.update({ data }); return { updated: 1 } },
          async remove() { await ref.remove(); return { deleted: 1 } },
        }
      } }
    },
  }
  const app = { database: () => db, getTempFileURL: f.sdk.getTempFileURL,
    async deleteFile({ fileList }) {
      const doc = f.documents.couples.space
      assert.equal(doc.status, 'revoked')
      assert.deepEqual(doc.pendingDeleteFiles, plain(fileList))
      deletes.push(plain(fileList))
      return { fileList: fileList.map((fileID, i) => ({ fileID, code: deletes.length === 1 && !i ? 'RETRY' : 'SUCCESS' })) }
    } }
  const context = vm.createContext({ exports: {}, console, Date, process: { env: f.cloudEnv },
    require: id => id === '@cloudbase/node-sdk' ? { init: () => app } : id === 'https' ? f.fakeHttps : require(id) })
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../cloudfunctions/admin-api/index.js'), 'utf8') +
    '\nexports.api = { getSpaceDetail, deleteSpace, hydrateSpaces, SPACE_LIST_FIELDS, USAGE_VERSION }', context)
  return { ...context.exports.api, deletes, writes }
}

test('旧空间与未入组用户的 bootstrap 声明能力，空封面安全重放，内部字段不可见', async () => {
  const { f, run, space, change, reject } = await fixture()
  const { capabilities, couple } = await run('bootstrap')
  assert.deepEqual(capabilities, { coupleCover: true })
  assert.equal(couple.cover, null)
  assert.equal(couple.coverVersion, 0)
  assert.equal(couple.coverPhotoVersion, 0)
  assert.equal(couple.coverWriteId, '')
  assert.doesNotMatch(JSON.stringify(couple), /private|mediaCleanup|spaceGate|pendingDeleteFiles/)
  const before = plain(space())
  assert.equal((await change({ mode: 'clear' })).applied, false)
  await reject({ mode: 'frame' }, /先设置/)
  assert.deepEqual(space(), before)
  f.openid = 'stranger'
  assert.equal((await run('bootstrap')).capabilities.coupleCover, true)
  await reject({}, /无权/)
})

test('拒绝单人、自绑定、停用、未启用和过期空间，拒绝无效写入参数', async () => {
  const { reject, space, probes } = await fixture()
  for (const memberB of [null, {}, { openid: 'a' }]) {
    space().memberB = memberB
    await reject({}, /绑定/)
  }
  space().memberB = { openid: 'b' }
  for (const status of ['revoked', 'suspended', 'pending', undefined]) {
    space().status = status
    await reject({}, /暂停|未启用/)
  }
  space().status = 'active'
  space().expiresAt = 1
  await reject({}, /过期/)
  delete space().expiresAt
  for (const changes of [{ writeId: '' }, { mode: 'replace' }, { expectedVersion: '0' }, { expectedVersion: -1 }]) {
    await reject(changes, /无效/)
  }
  assert.deepEqual(probes, [])
})

test('设置、调构图、同图再设、换图、清空严格区分内容版本与照片版本', async () => {
  const { f, space, change, queue, probes, sizes, run } = await fixture()
  sizes.set(page('two'), 66)
  const initial = await change({ bytes: 999999, sourceExcerpt: 'private', secret: 'private', home: { ...home, secret: 'private' } })
  assert.equal(initial.applied, true)
  assert.deepEqual(initial.couple.cover, { ...fields, bytes: 100 })
  assert.deepEqual(space().usage, usage(100))
  assert.equal(initial.couple.coverUpdatedByRole, 'A')
  assert(initial.couple.coverUpdatedAt > 0)
  assert.doesNotMatch(JSON.stringify(initial), /spaceGate|mediaCleanup|private/)
  f.openid = 'b'
  const framed = await change({ mode: 'frame', home: profile, profile: home, fileID: page('ignored') })
  assert.deepEqual(framed.couple.cover, { ...fields, home: profile, profile: home, bytes: 100 })
  assert.deepEqual([framed.couple.coverVersion, framed.couple.coverPhotoVersion, framed.couple.coverUpdatedByRole], [2, 1, 'B'])
  assert.deepEqual(space().usage, usage(100))
  assert.equal(probes.length, 1)
  assert.deepEqual(queue(), [])
  const same = await change()
  assert.deepEqual([same.couple.coverVersion, same.couple.coverPhotoVersion], [3, 1])
  assert.deepEqual(queue(), [])
  const swapped = await change({ cover: { ...fields, fileID: page('two') } })
  assert.deepEqual([swapped.couple.coverVersion, swapped.couple.coverPhotoVersion], [4, 2])
  assert.deepEqual(space().usage, usage(66))
  assert.deepEqual(queue().flatMap(task => task.fileIDs), [page('one')])
  const cleared = await change({ mode: 'clear' })
  assert.deepEqual([cleared.couple.coverVersion, cleared.couple.coverPhotoVersion, cleared.couple.cover], [5, 2, null])
  assert.deepEqual(space().usage, usage(0))
  assert.deepEqual(queue().flatMap(task => task.fileIDs), [page('one'), page('two')])
  assert.equal((await change({ mode: 'clear' })).applied, false)
  assert.equal((await run('bootstrap')).couple.coverVersion, 5)
  assert.deepEqual(space().spaceGate, { tickets: {}, backup: null })
})

test('丢失回执后的重放、伴侣 CAS 冲突均不再探测、扣费或清理', async () => {
  const { f, space, run, request, probes } = await fixture()
  const payload = request()
  const first = await run('updateCoupleCover', payload)
  const committed = plain(space())
  const replay = await run('updateCoupleCover', { ...payload, fileID: page('wrong') })
  assert.deepEqual(replay, { ok: true, applied: false, couple: first.couple })
  f.openid = 'b'
  const conflict = await run('updateCoupleCover', request({ expectedVersion: 0, mode: 'clear' }))
  assert.deepEqual(conflict, { ok: false, conflict: true, couple: first.couple, message: 'TA 刚刚换了扉页，先看看新的吧' })
  assert.deepEqual(space(), committed)
  assert.equal(probes.length, 1)
})

test('扉页事务已提交但连接中断时标记结果不确定，同一写入编号重试不重复计费或清理', async () => {
  const { f, space, run, request, change, probes, queue } = await fixture()
  await change()
  const payload = request({ fileID: page('two') })
  const transact = f.db.runTransaction.bind(f.db)
  f.db.runTransaction = async callback => {
    const receipt = await transact(callback)
    if (receipt?.applied && receipt.couple.coverWriteId === payload.writeId) {
      throw Object.assign(new Error('lost commit response'), { code: 'ECONNRESET' })
    }
    return receipt
  }
  const lost = await f.invoke('updateCoupleCover', payload)
  assert.equal(lost.ok, false)
  assert.equal(lost.error, 'lost commit response')
  assert.equal(lost.resultUncertain, true)
  assert.equal(lost.transient, true)
  const committed = plain(space())
  assert.equal(committed.coverWriteId, payload.writeId)
  assert.equal(committed.coverVersion, 2)
  assert.equal(committed.cover.fileID, page('two'))
  assert.deepEqual(committed.usage, usage(100))
  assert.deepEqual(queue().flatMap(task => task.fileIDs), [page('one')])
  const replay = await run('updateCoupleCover', payload)
  assert.equal(replay.applied, false)
  assert.equal(replay.couple.coverWriteId, payload.writeId)
  assert.deepEqual(space(), committed)
  assert.equal(probes.length, 2)
})

test('两人同时写入仅一人提交，另一人读到刚提交的扉页', async () => {
  const { f, space, run, request, probes } = await fixture()
  const a = run('updateCoupleCover', request())
  f.openid = 'b'
  const b = run('updateCoupleCover', request({ fileID: page('two') }))
  const replies = await Promise.all([a, b])
  assert.equal(replies.filter(r => r.applied).length, 1)
  assert.equal(replies.filter(r => r.conflict).length, 1)
  assert.deepEqual(replies[0].couple, replies[1].couple)
  assert.deepEqual(space().usage, usage(100))
  assert.equal(space().coverVersion, 1)
  assert.equal(probes.length, 1)
})

test('跨桶、跨空间、编码穿越、非 JPG、像素超限与非法构图在探测前拦截', async () => {
  const { f, reject, probes } = await fixture()
  for (const fileID of [image('a'), `${bucket}avatars/space/self.jpg`, page('a').replace('space/', 'other/'),
    page('a').replace('test.', 'other.'), page('a').replace('.bucket/', '.wrong/'), page('../x'), page('%2e%2e/x'),
    page('x%2fy'), page('a\\b'), page('a?b'), page('a#b'), page('a b'), `${page('a')}.png`, 'https://example.invalid/a.jpg']) {
    await reject({ fileID }, /路径/)
  }
  for (const invalid of [{ width: 0 }, { width: 1441, height: 1 }, { height: 1.2 }, { height: 1025 },
    { schemaVersion: 2 }, { source: 'video' }, { profile: null }, { home: { ...home, y: -1 } },
    { profile: { ...profile, x: 1.01 } }, { home: { ...home, scale: 2.51 } }, { home: { ...home, scale: 0.99 } },
    { home: { ...home, fit: 'stretch' } }, { profile: { ...profile, x: '0' } }]) await reject(invalid, /无效/)
  delete f.cloudEnv.OURS_UPLOAD_FILE_ID_PREFIX
  await reject({}, /路径/)
  assert.deepEqual(probes, [])
})

test('实测 HEAD 与 Range，空文件、超额一字节、签名和两次探测失败均无副作用', async () => {
  const { f, space, probes, sizes, noHead, reject, change } = await fixture()
  const id = page('one')
  f.unreadableFiles.add(id)
  await reject({}, /无法读取/)
  f.unreadableFiles.clear()
  for (const size of [null, 0, 307201]) {
    sizes.set(id, size)
    await reject({ bytes: 1 }, /核验|为空|超过/)
    assert.equal(space().cover, undefined)
    assert.deepEqual(space().usage, usage(0))
  }
  noHead.add(id)
  sizes.set(id, 307200)
  const result = await change({ bytes: 1 })
  assert.equal(result.couple.cover.bytes, 307200)
  assert.deepEqual(probes.slice(-2), [[id, 'HEAD'], [id, 'GET']])
})

test('数量配额为零、字节刚好用尽时可等量或缩小，禁止扩大，队列写失败回滚', async () => {
  const { f, change, space, sizes, reject } = await fixture()
  space().quota = { maxMediaItems: 0, maxMoments: 0, maxStorageBytes: 100 }
  await change()
  await change({ fileID: page('same') })
  sizes.set(page('large'), 101)
  await reject({ fileID: page('large') }, /存储空间额度/)
  const before = plain(space())
  f.failRegistration = true
  await reject({ fileID: page('retry') }, /registration/, { resultUncertain: true })
  f.failRegistration = false
  assert.deepEqual(space(), before)
  sizes.set(page('small'), 70)
  await change({ fileID: page('small') })
  assert.deepEqual(space().usage, usage(70))
})

test('只采用云端回忆摘句和北京时间，切回相册彻底移除来源，禁止误删原图', async () => {
  const { f, seed, change, space, run } = await fixture()
  seed()
  const { couple } = await change({ ...fromMoment, sourceDate: '1999-02-28', sourceExcerpt: '伪造' })
  assert.equal(couple.cover.sourceDate, '2025-10-03')
  assert.equal(Array.from(couple.cover.sourceExcerpt).length, 28)
  assert.match(couple.cover.sourceExcerpt, /^春天/)
  assert.doesNotMatch(couple.cover.sourceExcerpt, /伪造|13812345678|https|[<>\n]/)
  assert.deepEqual(space().usage, usage(300, 2, 1))
  await change({ fileID: page('new') })
  assert.deepEqual(space().cover, { ...fields, fileID: page('new'), bytes: 100 })
  await run('runMediaCleanup')
  assert.deepEqual(f.removedFiles, [page('one')])
})

test('来源跨空间、已删、未解锁、视频、预览和不存在的照片都不可用，拒绝回执不泄密', async () => {
  const { f, seed, reject, space } = await fixture()
  for (const overrides of [{ coupleId: 'other' }, { kind: 'system' }, { unlockDate: '2099-12-31' },
    { images: [], videos: [image('a')] }, { images: [], videoCover: image('a') },
    { images: [], imagePreviews: [{ fileID: image('a') }] }, { images: [image('b')] },
    { images: [], livePhotos: [{ cover: image('a') }] }]) {
    seed(overrides)
    const rejected = await reject(fromMoment, /来源/)
    assert.doesNotMatch(JSON.stringify(rejected), /2099|春天|cloud:\/\//)
    assert.equal(space().cover, undefined)
  }
  delete f.documents.moments.m1
  await reject(fromMoment, /来源/)
  const video = `${bucket}moments/space/videos/movie.mp4`
  seed({ images: [video] })
  await reject({ ...fromMoment, sourceImageFileID: video }, /来源/)
})

test('探测和提交之间来源变锁或成员解绑，事务重读后拒绝写入', async () => {
  for (const invalidate of [r => { r.moment().unlockDate = '2099-12-31' }, r => { r.space().memberB = null }]) {
    const r = await fixture()
    r.seed()
    const signer = r.f.sdk.getTempFileURL
    r.f.sdk.getTempFileURL = options => { invalidate(r); return signer(options) }
    await r.reject(fromMoment, /来源|绑定/)
    assert.equal(r.space().cover, undefined)
    assert.deepEqual(r.space().usage, usage(200, 2, 1))
    assert.equal(r.space().spaceGate.backup, null)
  }
})

test('照片重排保留扉页，去图时同时扣除回忆和扉页，清理登记失败整体回滚', async () => {
  const { f, seed, change, run, space, moment, queue } = await fixture()
  seed({ momentDate: '2024-01-03' })
  const first = await change(fromMoment)
  assert.equal(first.couple.cover.sourceDate, '2024-01-03')
  const edit = images => ({ momentId: 'm1', images, baseline: { fields: { images: moment().images }, versions: moment().editVersions } })
  await run('compareAndUpdateMomentFields', edit([image('b'), image('a')]))
  assert.deepEqual(space().cover, first.couple.cover)
  assert.equal(space().coverVersion, 1)
  const removal = edit([image('b')])
  const before = plain(f.documents)
  f.failRegistration = true
  assert.match((await f.invoke('compareAndUpdateMomentFields', removal)).error, /registration/)
  f.failRegistration = false
  assert.deepEqual(f.documents, before)
  await run('compareAndUpdateMomentFields', removal)
  assert.equal(space().cover, null)
  assert.equal(space().coverVersion, 2)
  assert.equal(space().coverPhotoVersion, 1)
  assert.notEqual(space().coverWriteId, first.couple.coverWriteId)
  assert.deepEqual(space().usage, usage(100, 1, 1))
  assert.deepEqual(queue().flatMap(task => task.fileIDs).sort(), [page('one'), image('a')].sort())
  await run('compareAndUpdateMomentFields', removal)
  assert.equal(space().coverVersion, 2)
  assert.equal(queue().length, 2)
  await run('runMediaCleanup')
  assert.deepEqual(f.removedFiles.sort(), [page('one'), image('a')].sort())
})

test('旧编辑动作不接受未比较的删图，来源变锁后两种旧动作均清空扉页', async () => {
  for (const action of ['updateMoment', 'updateMomentFields']) {
    const { seed, change, run, space, moment } = await fixture()
    seed()
    await change(fromMoment)
    await run(action, { momentId: 'm1', content: '文字修改', images: [] })
    assert.equal(space().coverVersion, 2)
    assert.equal(space().coverPhotoVersion, 1)
    assert.equal(space().cover.sourceExcerpt, '文字修改')
    assert.deepEqual(moment().images, [image('a'), image('b')])
    moment().unlockDate = '2038-12-01'
    await run(action, { momentId: 'm1', content: '仍然锁定', unlockDate: '2038-12-02' })
    assert.equal(space().cover, null)
    assert.equal(space().coverVersion, 3)
    assert.deepEqual(space().usage, usage(200, 2, 1))
    assert.doesNotMatch(JSON.stringify(await run('bootstrap')), /2038|cloud:\/\/|仍然锁定/)
  }
})

test('实况只接受静态封面，移除附件后同时清空扉页并按第三版记录重算', async () => {
  const { seed, space, reject, change, run, moment } = await fixture()
  const video = `${bucket}moments/space/videos/live.mov`
  seed({ images: [], livePhotos: [{ cover: image('a'), video, duration: 1 }] })
  await reject({ ...fromMoment, sourceImageFileID: video }, /来源/)
  await change(fromMoment)
  space().usageVersion = 3
  space().usage = usage(888, 8, 8)
  await run('compareAndRemoveMomentAttachments', { momentId: 'm1', livePhotos: [], baseline: { fields: { livePhotos: moment().livePhotos } } })
  assert.equal(space().cover, null)
  assert.equal(space().coverVersion, 2)
  assert.equal(space().usageVersion, 4)
  assert.deepEqual(space().usage, usage(0, 0, 1))
})

test('删除来源、重复删除、共享照片和清理失败重试保持用量一致', async () => {
  const { f, seed, space, change, run, queue } = await fixture()
  seed()
  f.documents.moments.m2 = { _id: 'm2', coupleId: 'space', kind: 'post', images: [image('a')], mediaBytes: 100, mediaItems: 1 }
  space().usage = usage(300, 3, 2)
  await change(fromMoment)
  f.openid = 'b'
  for (let i = 0; i < 2; i++) await run('deleteMoment', { momentId: 'm1' })
  assert.equal(space().cover, null)
  assert.equal(space().coverUpdatedByRole, 'B')
  assert.equal(space().coverVersion, 2)
  assert.equal(space().coverPhotoVersion, 1)
  assert.deepEqual(space().usage, usage(100, 1, 1))
  f.failFiles = true
  await run('runMediaCleanup')
  const expected = [image('b'), page('one')].sort()
  assert.deepEqual(queue().flatMap(task => task.fileIDs).sort(), expected)
  f.failFiles = false
  for (const task of queue()) task.readyAt = 0
  await run('runMediaCleanup')
  assert.deepEqual(f.removedFiles.sort(), expected)
  assert.deepEqual(queue(), [])
})

test('签名仅限当前或正在上传的扉页，失败、过期、外桶、换下的文件不能再签名', async () => {
  const { f, run, change, queue } = await fixture()
  const id = page('one'), other = page('other'), failed = page('failed')
  const foreign = id.replace('test.bucket', 'test.wrong')
  const signed = action => run(action, { fileIDs: [id, other, failed, foreign, page('unknown'), id.replace('space/', 'else/')] })
  assert.deepEqual(await signed('getTempFileURLs'), {})
  assert.equal((await f.invoke('registerUploadIntent', { cloudPath: 'covers/other/bad.jpg' })).ok, false)
  await run('registerUploadIntent', { cloudPaths: [id, other, failed].map(item => item.slice(bucket.length)) })
  assert.deepEqual(Object.keys(await signed('resolveMediaUrls')), [id, other, failed])
  assert.deepEqual((await run('reportFailedUpload', { fileIDs: [failed, foreign] })).acceptedFileIDs, [failed])
  await run('reportFailedUpload', { fileID: failed })
  assert.equal(queue().length, 3)
  assert.equal(queue().filter(task => task.fileIDs?.includes(failed)).length, 1)
  queue().find(task => task.cloudPath === other.slice(bucket.length)).readyAt = 0
  await change()
  assert.deepEqual(Object.keys(await signed('getTempFileURLs')), [id])
  await change({ mode: 'clear' })
  assert.deepEqual(await signed('getTempFileURLs'), {})
  await run('runMediaCleanup')
  assert.deepEqual(f.removedFiles.sort(), [id, other].sort())
})

test('活动封面与头像的到期任务直接结束，快照保护只延期已换下的图', async () => {
  const { f, space, run, change, queue } = await fixture()
  const id = page('one'), avatar = `${bucket}avatars/space/a.jpg`
  space().memberA.avatarUrl = avatar
  await run('registerUploadIntent', { cloudPath: id.slice(bucket.length) })
  await change()
  assert.deepEqual(queue(), [])
  space().mediaCleanup.activeCover = { fileIDs: [id], readyAt: 0 }
  space().mediaCleanup.avatar = { fileIDs: [avatar], readyAt: 0 }
  space().backupCaptures = { ongoing: { expiresAt: Date.now() + 10000 } }
  assert.deepEqual(await run('runMediaCleanup'), { processed: 2, deferred: 0 })
  assert.deepEqual(queue(), [])
  assert.deepEqual(f.removedFiles, [])
  await change({ fileID: page('two') })
  assert.equal((await run('runMediaCleanup')).deferred, 1)
  delete space().backupCaptures
  queue()[0].readyAt = 0
  await run('runMediaCleanup')
  assert.deepEqual(f.removedFiles, [id])
  assert.deepEqual(queue(), [])
})

test('500 条上限处仅腾出需要的两格，来源和扉页清理一起登记，空间不足时完全回滚', async () => {
  const { f, seed, change, run, space, queue, moment } = await fixture()
  seed()
  await change(fromMoment)
  space().mediaCleanup = Object.fromEntries(Array.from({ length: 500 }, (_, i) => [`pending${i}`,
    { fileIDs: [page(`keep-${i}`)], readyAt: Date.now() + 86400000, completed: i === 0 }]))
  const target = { momentId: 'm1' }
  assert.match((await f.invoke('deleteMoment', target)).error, /队列已满/)
  assert(moment())
  assert.equal(queue().length, 500)
  assert.equal(space().coverVersion, 1)
  assert.deepEqual(space().usage, usage(300, 2, 1))
  space().mediaCleanup.pending1.completed = true
  await run('deleteMoment', target)
  assert.equal(queue().length, 500)
  assert.equal(queue().filter(task => task.completed).length, 0)
  assert.equal(queue().filter(task => task.momentId === 'm1' || task.fileIDs.includes(page('one'))).length, 2)
  assert.deepEqual(space().usage, usage(0))
})

test('事务重试不重复扣除重建后的扉页字节', async () => {
  const { f, seed, change, run, space } = await fixture()
  seed()
  await change(fromMoment)
  delete f.documents.moments.m1.mediaBytes
  f.unreadableFiles.add(image('a'))
  f.documents.moments.m2 = { _id: 'm2', coupleId: 'space', kind: 'post', images: [image('b')], mediaItems: 1, mediaBytes: 100 }
  const execute = f.db.runTransaction.bind(f.db)
  let retried = false
  f.db.runTransaction = async fn => {
    if (!retried && space().spaceGate?.backup && f.documents.moments.m1) {
      retried = true
      await assert.rejects(execute(async tx => { await fn(tx); throw new Error('retry') }), /retry/)
    }
    return execute(fn)
  }
  await run('deleteMoment', { momentId: 'm1' })
  assert.equal(retried, true)
  assert.deepEqual(space().usage, usage(100, 1, 1))
  assert.equal(space().coverVersion, 2)
})

test('损坏旧封面指向头像或原图时，清空不会把它加入清理队列', async () => {
  for (const fileID of [image('a'), `${bucket}avatars/space/me.jpg`, page('old').replace('space/', 'outside/')]) {
    const { f, change, run, space, queue } = await fixture()
    space().cover = { ...fields, fileID, bytes: 100 }
    space().usage = usage(30)
    await change({ mode: 'clear' })
    await run('runMediaCleanup')
    assert.deepEqual(space().usage, usage(0))
    assert.deepEqual(queue(), [])
    assert.deepEqual(f.removedFiles, [])
  }
})

test('管理端和业务端从 v3 按同一照片、扉页和签筒重建 v4，扉页只计字节', async () => {
  const { f, seed, space, change, sizes } = await fixture()
  seed()
  space().usageVersion = 3
  space().usage = usage(9999, 88, 66)
  space().cover = { ...fields, bytes: 77 }
  space().picks = [{ photoFileId: `${bucket}moments/space/picks/a.jpg`, photoBytes: 100 }]
  const admin = adminFixture(f)
  assert.equal(admin.USAGE_VERSION, 4)
  assert.equal(admin.SPACE_LIST_FIELDS.cover, true)
  const detail = async () => plain((await admin.getSpaceDetail({ coupleId: 'space' })).space)
  const projected = Object.fromEntries(Object.entries(space()).filter(([key]) => admin.SPACE_LIST_FIELDS[key]))
  const [listing] = await admin.hydrateSpaces([projected])
  const expected = usage(377, 3, 1)
  assert.deepEqual(plain(listing.usage), expected)
  assert.deepEqual((await detail()).usage, expected)
  assert.deepEqual((await detail()).cover, { fileID: page('one'), bytes: 77 })
  sizes.set(page('two'), 77)
  await change({ fileID: page('two') })
  assert.equal(space().usageVersion, 4)
  assert.deepEqual(space().usage, expected)
  assert.deepEqual((await detail()).usage, expected)
})

test('桶配置暂缺时拒绝签名，清空与管理员清理保留原记录，可恢复后重试', async () => {
  for (const pending of [false, true]) {
    const { f, change, run, reject, space } = await fixture()
    const admin = adminFixture(f)
    if (pending) await run('registerUploadIntent', { cloudPath: 'covers/space/one.jpg' })
    else await change()
    delete f.cloudEnv.OURS_UPLOAD_FILE_ID_PREFIX
    assert.deepEqual(await run('getTempFileURLs', { fileIDs: [page('one')] }), {})
    if (!pending) {
      await reject({ mode: 'clear' }, /存储桶/)
      assert.equal(space().cover.fileID, page('one'))
      assert.deepEqual(space().usage, usage(100))
    }
    await assert.rejects(admin.deleteSpace({ coupleId: 'space' }), /存储配置/)
    assert.equal(space().status, 'revoked')
    assert.deepEqual(admin.deletes, [])
    f.cloudEnv.OURS_UPLOAD_FILE_ID_PREFIX = bucket
    await admin.deleteSpace({ coupleId: 'space' })
    assert.deepEqual(admin.deletes[0], [page('one')])
    await admin.deleteSpace({ coupleId: 'space' })
    assert.equal(space(), undefined)
  }
})

test('管理端先撤销再保存清单，完整覆盖当前、待删和上传中的扉页，部分失败可安全重试', async () => {
  const { f, space, change, run } = await fixture()
  await change()
  await change({ fileID: page('two') })
  await run('registerUploadIntent', { cloudPath: 'covers/space/pending.jpg' })
  space().mediaCleanup.bad = { fileIDs: [page('one').replace('test.bucket', 'test.wrong'), page('../bad'), page('one').replace('space/', 'other/')] }
  const admin = adminFixture(f)
  const first = await admin.deleteSpace({ coupleId: 'space' })
  assert.equal(first.failedFiles, 1)
  assert.equal(first.partial, true)
  assert.equal(admin.writes[0].status, 'revoked')
  assert.deepEqual(admin.writes[1].pendingDeleteFiles.sort(), [page('one'), page('two'), page('pending')].sort())
  assert.equal(space().status, 'revoked')
  delete space().cover
  delete space().mediaCleanup
  const retry = await admin.deleteSpace({ coupleId: 'space' })
  assert.equal(retry.failedFiles, 0)
  assert.equal(retry.deletedFiles, 3)
  assert.deepEqual(admin.deletes[1], admin.deletes[0])
  assert.equal(space(), undefined)
})

test('B1: 封面写入立即结算 uploadIntent，预留清理缓冲并单批消化 50 条', async () => {
  const { f, seed, change, run, space, queue } = await fixture()
  seed()
  const pathOne = 'covers/space/one.jpg'
  await run('registerUploadIntent', { cloudPath: pathOne })
  assert.equal(queue().length, 1)
  await change(fromMoment)
  assert.deepEqual(queue(), [])

  space().mediaCleanup = Object.fromEntries(Array.from({ length: 450 }, (_, i) => [`intent-${i}`,
    { cloudPath: `moments/space/images/1760000000000_i${i}.jpg`, createdAt: Date.now(), readyAt: Date.now() + 86400000 }]))
  await assert.rejects(run('registerUploadIntent', { cloudPath: 'moments/space/images/1760000000000_over.jpg' }), /清理队列已满/)
  await run('deleteMoment', { momentId: 'm1' })
  assert.equal(queue().length, 452)

  // Verify addMoment, updateMomentFields, addRant, updateProfile and addPick immediately settle uploadIntents.
  const intentPaths = [
    `moments/space/images/1760000000001_m.jpg`,
    `moments/space/images/1760000000002_e.jpg`,
    `moments/space/images/1760000000003_r.jpg`,
    `moments/space/picks/1760000000004_p.jpg`,
  ]
  space().mediaCleanup = {}
  await run('registerUploadIntent', { cloudPaths: intentPaths })
  assert.equal(queue().length, 4)
  const createdMoment = await run('addMoment', {
    requestId: 'b1-settle-moment',
    content: '结算测试',
    images: [`${bucket}${intentPaths[0]}`],
  })
  assert.equal(queue().length, 3)
  await run('compareAndUpdateMomentFields', {
    momentId: createdMoment.id,
    images: [`${bucket}${intentPaths[0]}`, `${bucket}${intentPaths[1]}`],
    baseline: { fields: { images: [`${bucket}${intentPaths[0]}`] }, versions: {} },
  })
  assert.equal(queue().length, 2)
  await run('addRant', { content: '吐槽配图', images: [`${bucket}${intentPaths[2]}`] })
  assert.equal(queue().length, 1)
  await run('addPick', { pickId: 'b1-pick', category: 'food', title: '小馆', photoFileId: `${bucket}${intentPaths[3]}` })
  assert.deepEqual(queue(), [])
  const avatarId = `${bucket}avatars/space/a.jpg`
  const avatarIntentKey = require('node:crypto').createHash('sha256').update('upload-intent:avatars/space/a.jpg').digest('hex').slice(0, 32)
  space().mediaCleanup = { [avatarIntentKey]: { cloudPath: 'avatars/space/a.jpg', createdAt: Date.now(), readyAt: Date.now() + 86400000 } }
  await run('updateProfile', { avatarUrl: avatarId })
  assert.deepEqual(queue(), [])

  space().mediaCleanup = Object.fromEntries(Array.from({ length: 50 }, (_, i) => [`due-${i}`,
    { fileIDs: [page(`due-${i}`)], readyAt: 0 }]))
  const drained = await run('runMediaCleanup')
  assert.deepEqual(drained, { processed: 50, deferred: 0 })
  assert.deepEqual(queue(), [])
  assert.equal(f.removedFiles.length, 50)
})

test('B2: 来源回忆改正文或改日期时同步封面纸签元数据，仅升 coverVersion 不升照片版本', async () => {
  for (const action of ['updateMoment', 'updateMomentFields', 'compareAndUpdateMomentFields']) {
    const { f, seed, change, run, space, moment } = await fixture()
    seed({ momentDate: '2025-10-02', content: '初始正文' })
    await change(fromMoment)
    const beforeUsage = plain(space().usage)
    const basePayload = action === 'compareAndUpdateMomentFields'
      ? { baseline: { fields: { content: '初始正文', tag: '', location: null, momentDate: '2025-10-02' }, versions: {} } }
      : {}
    await run(action, { momentId: 'm1', content: '改写后正文', momentDate: '2025-10-03', ...basePayload })
    assert.equal(space().cover.sourceDate, '2025-10-03')
    assert.equal(space().cover.sourceExcerpt, '改写后正文')
    assert.equal(space().coverVersion, 2)
    assert.equal(space().coverPhotoVersion, 1)
    assert.equal(space().coverPhotoByRole, 'A')
    assert.deepEqual(space().usage, beforeUsage)
    const replayPayload = action === 'compareAndUpdateMomentFields'
      ? { baseline: { fields: { content: '改写后正文', tag: '', location: null, momentDate: '2025-10-03' }, versions: moment().editVersions } }
      : {}
    await run(action, { momentId: 'm1', content: '改写后正文', momentDate: '2025-10-03', ...replayPayload })
    assert.equal(space().coverVersion, 2)
  }
})

test('B3: usageVersion=4 但任一用量字段缺失或非法时，业务云与管理端均重建而不清零', async () => {
  for (const badUsage of [
    { momentCount: 1, mediaItems: 2, storageBytes: NaN },
    { momentCount: -1, mediaItems: 2, storageBytes: 200 },
    { momentCount: 1, mediaItems: undefined, storageBytes: 200 },
    { momentCount: 1, mediaItems: 2, storageBytes: 12.5 },
  ]) {
    const { f, seed, change, space } = await fixture()
    seed()
    space().usageVersion = 4
    space().usage = badUsage
    const admin = adminFixture(f)
    const detail = await admin.getSpaceDetail({ coupleId: 'space' })
    assert.deepEqual(plain(detail.space.usage), usage(200, 2, 1))
    await change()
    assert.equal(space().usageVersion, 4)
    assert.deepEqual(space().usage, usage(300, 2, 1))
  }
})

test('B5: coverPhotoByRole 仅在换图时更新，调构图与同图保持，清空重置，旧记录兼容回退', async () => {
  const { f, space, change, run } = await fixture()
  await change()
  assert.equal(space().coverPhotoByRole, 'A')
  f.openid = 'b'
  const framed = await change({ mode: 'frame', home: profile, profile: home })
  assert.equal(framed.couple.coverUpdatedByRole, 'B')
  assert.equal(framed.couple.coverPhotoByRole, 'A')
  const same = await change()
  assert.equal(same.couple.coverUpdatedByRole, 'B')
  assert.equal(same.couple.coverPhotoByRole, 'A')
  const swapped = await change({ fileID: page('two') })
  assert.equal(swapped.couple.coverUpdatedByRole, 'B')
  assert.equal(swapped.couple.coverPhotoByRole, 'B')
  const cleared = await change({ mode: 'clear' })
  assert.equal(cleared.couple.cover, null)
  assert.equal(cleared.couple.coverPhotoByRole, undefined)
  assert.equal(space().coverPhotoByRole, null)

  space().cover = { ...fields, bytes: 100 }
  space().coverUpdatedByRole = 'A'
  delete space().coverPhotoByRole
  const legacyBoot = await run('bootstrap')
  assert.equal(legacyBoot.couple.coverPhotoByRole, 'A')
  const legacyFrame = await change({ mode: 'frame', home, profile })
  assert.equal(legacyFrame.couple.coverUpdatedByRole, 'B')
  assert.equal(legacyFrame.couple.coverPhotoByRole, 'A')
})

test('B7: 存储前缀缺失或漂移至同环境另一桶时能力、公开视图、删回忆与管理端删空间协同一致', async () => {
  const { f, seed, change, run, space } = await fixture()
  seed()
  await change(fromMoment)
  delete f.cloudEnv.OURS_UPLOAD_FILE_ID_PREFIX
  const bootMissing = await run('bootstrap')
  assert.equal(bootMissing.capabilities.coupleCover, false)
  assert.equal(bootMissing.couple.cover.fileID, page('one'))
  await run('deleteMoment', { momentId: 'm1' })
  assert.equal(space().cover, null)
  assert.ok(Object.values(space().mediaCleanup).some(t => t.unverifiedCoverBucket && t.fileIDs.includes(page('one'))))

  const { f: f2, seed: seed2, change: change2, space: space2 } = await fixture()
  seed2()
  await change2(fromMoment)
  f2.cloudEnv.OURS_UPLOAD_FILE_ID_PREFIX = 'cloud://test.other-bucket/'
  const admin2 = adminFixture(f2)
  const listed = await admin2.hydrateSpaces([{ ...space2(), _id: 'space' }])
  assert.equal(listed[0].cover.fileID, page('one'))
  await assert.rejects(admin2.deleteSpace({ coupleId: 'space' }), /存储配置/)
  assert.ok(space2())

  f2.cloudEnv.OURS_UPLOAD_FILE_ID_PREFIX = bucket
  await admin2.deleteSpace({ coupleId: 'space' })
  await admin2.deleteSpace({ coupleId: 'space' })
  assert.equal(space2(), undefined)
})

test('B10: bootstrap 轻量透出 wishVersion、anniversaryVersion 与 timelineVersion', async () => {
  const { run, space } = await fixture()
  const initial = await run('bootstrap')
  assert.equal(initial.couple.wishVersion, 0)
  assert.equal(initial.couple.anniversaryVersion, 0)
  assert.equal(initial.couple.timelineVersion, 0)
  await run('addWish', { wishId: 'w1', title: '看海', category: 'travel' })
  await run('addAnniversary', { title: '纪念日', date: '2025-01-01', yearly: true })
  await run('addMoment', { content: '第一篇', requestId: 'b10-moment-1' })
  const updated = await run('bootstrap')
  assert.equal(updated.couple.wishVersion, 1)
  assert.equal(updated.couple.anniversaryVersion, 1)
  assert.equal(updated.couple.timelineVersion, 1)
  assert.equal(space().anniversaryVersion, 1)
})
