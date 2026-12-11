const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const test = require('node:test')
const vm = require('node:vm')
const ts = require('typescript')
const { loadCloud, post } = require('./verify-map-boundaries.cjs')

const record = (id, day, tag, data = {}) => post(id, 30, 121, { tag, momentDate: `2026-11-${day}`, ...data })

test('合辑用本组最近照片、旧实况或真实原文作封面，兼容只读摘要和版本命中', async () => {
  const cloud = loadCloud([
    record('photo', '02', 'travel', { images: ['original'], imagePreviews: [{ image: 'original', fileID: 'thumb' }], content: '老街' }),
    record('recent', '22', 'travel', { hasImage: false, content: '新日记' }),
    record('paper', '08', 'daily', { hasImage: false, content: '  搬进来那天，\n我们在纸箱上吃饭。' }),
    record('voice', '19', 'daily', { hasImage: false, voices: [{ fileID: 'voice' }], content: '   ' }),
    record('live', '03', 'date', { livePhotos: [{ cover: 'live-cover' }] }),
    record('foreign', '29', 'travel', { coupleId: 'other', images: ['private'] }),
    record('system', '26', 'daily', { kind: 'system', content: '系统记录' }),
  ])
  const legacy = await cloud.call('listMomentCollections', {})
  assert.equal(legacy.tags.find(t => t.key === 'travel').coverId, undefined)
  const result = await cloud.call('listMomentCollections', { versioned: true, coverSources: true })
  assert.deepEqual(result.tags.map(t => [t.key, t.coverId, t.latestDate, t.coverHasPhoto]).sort(), [
    ['daily', 'paper', '2026-11-19', false], ['date', 'live', '2026-11-03', true], ['travel', 'photo', '2026-11-22', true],
  ])
  assert.equal(result.places[0].coverId, 'live')
  assert.ok(cloud.queries.every(q => !q.fields?.content && !q.fields?.images))
  const count = cloud.queries.length
  assert.deepEqual(await cloud.call('listMomentCollections', { versioned: true, coverSources: true, expectedTimelineVersion: result.timelineVersion }),
    { timelineVersion: result.timelineVersion, timelineUnchanged: true })
  assert.equal(cloud.queries.length, count)
  assert.deepEqual(await cloud.call('listMomentCollections', { versioned: true, coverSources: true }), result)
  assert.equal(cloud.queries.length, count, '同版本摘要命中缓存')
  const covers = await cloud.call('getCollectionCovers', { ids: ['paper', 'photo', 'live', 'foreign', 'system', 'gone'] })
  assert.deepEqual(covers.map(c => c.id).sort(), ['live', 'paper', 'photo'])
  assert.deepEqual(covers.find(c => c.id === 'photo'), { id: 'photo', excerpt: '老街', src: 'thumb', original: 'original' })
  assert.equal(covers.find(c => c.id === 'paper').excerpt, '搬进来那天， 我们在纸箱上吃饭。')
  assert.equal(covers.find(c => c.id === 'live').src, 'live-cover')
  assert.equal(cloud.queries.length, count + 1)
  assert.equal((await cloud.invokeAs('stranger', 'getCollectionCovers', { ids: ['photo'] })).ok, false)
  assert.equal((await cloud.invoke('getCollectionCovers', { ids: Array(21).fill('photo') })).ok, false)
})

test('新旧合辑入口读取历史日期，迁移后改用标准字段且跳过旧缓存', async () => {
  const cloud = loadCloud([
    post('legacy', 30, 121, { tag: 'daily', momentDate: null, createdAt: null, time: 1728720000000, hasImage: false, hasText: false }),
  ], [], { momentOrderVersion: 0 })
  const options = { versioned: true, coverSources: true }
  const legacy = await cloud.call('listMomentCollections', { coverSources: true })
  assert.equal(legacy.tags[0].latestDate, '2024-10-12')
  assert.equal(cloud.queries.at(-1).fields.sortAt, true)
  assert.equal(cloud.queries.at(-1).fields.time, true)
  const before = await cloud.call('listMomentCollections', options)
  assert.equal(before.tags[0].latestDate, '2024-10-12')
  assert.equal(cloud.queries.at(-1).fields.sortAt, true)
  assert.equal(cloud.queries.at(-1).fields.time, true)
  const map = await cloud.call('listMapPlaces', { month: '2024-10', deferCoverUrls: true, versioned: true })
  assert.equal(map.timelineVersion, before.timelineVersion)
  const beforeRead = cloud.queries.length
  const after = await cloud.call('listMomentCollections', options)
  assert.equal(after.timelineVersion, before.timelineVersion)
  assert.equal(after.tags[0].latestDate, '2024-10-12')
  assert.equal(cloud.queries.length, beforeRead + 1)
  assert.equal(cloud.queries.at(-1).fields.sortAt, undefined)
  assert.equal(cloud.queries.at(-1).fields.time, undefined)
})

test('合辑按 100 条读取旧文档 ID，已带文字标记的文档跳过正则', async () => {
  const rows = Array.from({ length: 101 }, (_, index) => record(`legacy-${index}`, '02', 'daily', {
    hasImage: false, content: index === 100 ? '旧文字' : ' ', location: null,
  }))
  rows.push(record('empty', '22', 'daily', { authorRole: 'A', hasImage: false, hasText: false, content: ' ', location: null }))
  rows.push(record('written', '03', 'travel', { hasImage: false, hasText: true, content: '新文字', location: null }))
  rows.push(record('photo', '04', 'travel', { images: ['cloud://cover'], content: ' ', location: null }))
  const cloud = loadCloud(rows)
  const { tags } = await cloud.call('listMomentCollections', { versioned: true, coverSources: true })
  assert.deepEqual(tags.map(({ key, coverId }) => [key, coverId]), [['daily', 'legacy-100'], ['travel', 'photo']])
  const idReads = cloud.queries.filter(query => Object.keys(query.fields ?? {}).join() === '_id')
  assert.deepEqual(idReads.map(query => query.limit).sort((a, b) => a - b), [1, 1, 100])
  assert.deepEqual(idReads.flatMap(query => query.ids).sort(), ['legacy-100', 'photo'])
  assert.ok(cloud.queries.every(query => !query.fields?.content && !query.fields?.images))
  const updated = await cloud.call('updateMoment', { momentId: 'empty', content: '最新日记' })
  assert.equal(updated.hasText, true)
  const fresh = await cloud.call('listMomentCollections', { versioned: true, coverSources: true })
  assert.equal(fresh.tags.find(tag => tag.key === 'daily').coverId, 'empty')
})

function coverClient() {
  const calls = [], timers = [], signatures = [], seeded = []
  let active = { status: 'ready', openid: 'me', coupleId: 'ours', role: 'A' }
  let read = async ids => ids.map(id => ({ id, excerpt: id, src: `cloud://thumb/${id}`, original: `cloud://original/${id}` }))
  const context = { exports: {}, setTimeout(fn) { timers.push(fn) }, require(id) {
    if (id === './session') return { getSession: () => active, captureCoupleWriteSession() {
      const owner = active
      return { coupleId: owner.coupleId, getCurrent: () => active === owner && owner }
    } }
    if (id === './cloud-api') return { async callOurs(action, payload) {
      assert.equal(action, 'getCollectionCovers'); assert.equal(payload.signUrls, true); calls.push(Array.from(payload.ids)); return read(payload.ids)
    } }
    return { seedCachedUrls(entries) { seeded.push(...entries.map(({ fileID, url }) => ({ fileID, url }))) }, resolveCloudUrls(ids) { signatures.push(Array.from(ids)); return Object.fromEntries(ids.map(id => [id, `signed-${id}`])) } }
  } }
  const source = fs.readFileSync(path.join(__dirname, '../miniprogram/services/collection-covers.ts'), 'utf8')
  vm.runInNewContext(ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.CommonJS } }).outputText, context)
  return { get: context.exports.readCollectionCover, calls, timers, signatures, seeded,
    replaceRead(next) { read = next }, switchSpace() { active = { ...active, coupleId: 'other' } },
    renewSession() { active = { ...active } } }
}

test('共编选择器走真实云入口，翻页区分纯语音与无文字照片并排除其他空间', async () => {
  const cloud = loadCloud([record('first', '23', 'daily', { voices: [{ fileID: 'voice' }], authorRole: 'B' }),
    record('second', '12', 'travel', { images: ['photo'], authorRole: 'A' }),
    record('other', '24', 'daily', { coupleId: 'elsewhere' })])
  const first = await cloud.call('listMoments', { curatedPreview: true, limit: 1, cursor: null })
  assert.deepEqual(first.items.map(i => [i.id, i.mediaLabel, i.authorRole]), [['first', '语音', 'B']])
  const second = await cloud.call('listMoments', { curatedPreview: true, limit: 1, cursor: first.nextCursor })
  assert.deepEqual(second.items.map(i => [i.id, i.hasPhoto, i.authorRole]), [['second', true, 'A']])
  assert.equal(second.nextCursor, null)
})

test('可见卡片在一批中去重、分批签名；已返回和仍在途的封面共用读取', async () => {
  const c = coverClient()
  const ids = Array.from({ length: 23 }, (_, i) => `post-${i}`)
  const reads = [...ids, ids[3]].map(id => c.get(id, 5))
  assert.equal(c.timers.length, 1)
  const loading = c.timers.shift()()
  const overlap = c.get(ids[2], 5)
  await loading
  const results = await Promise.all(reads)
  assert.deepEqual(c.calls.map(batch => batch.length), [20, 3])
  assert.deepEqual(c.signatures.map(batch => batch.length), [20, 3])
  assert.equal(results[2], await overlap)
  assert.equal(results[3], await c.get(ids[3], 5))
  assert.equal(results[3].src, 'signed-cloud://thumb/post-3')
  assert.equal(c.timers.length, 0)
})

test('直签封面复用 HTTPS 并回填原 ID，旧云封面只签缺失项', async () => {
  const c = coverClient()
  const fileID = 'cloud://thumb/direct'
  const url = 'https://cdn.example.test/direct.jpg?sign=abc'
  const original = 'cloud://original/direct'
  c.replaceRead(async () => [
    { id: 'direct', excerpt: 'new', src: url, fileID, original },
    { id: 'legacy', excerpt: 'old', src: 'cloud://original/legacy' },
  ])
  const direct = c.get('direct', 1)
  const legacy = c.get('legacy', 1)
  await c.timers.shift()()
  assert.deepEqual({ ...await direct }, { src: url, excerpt: 'new', stored: true, original })
  assert.deepEqual({ ...await legacy }, { src: 'signed-cloud://original/legacy', excerpt: 'old', stored: false, original: '' })
  assert.deepEqual(c.seeded, [{ fileID, url }])
  assert.deepEqual(c.signatures, [['cloud://original/legacy']])
})

test('不同版本的合辑并发读封面，各自命中缓存，同一来源在批内只查询一次', async () => {
  const c = coverClient()
  const first = c.get('first', 2)
  const firstOnNewVersion = c.get('first', 3)
  let finish
  c.replaceRead(() => new Promise(resolve => { finish = resolve }))
  assert.equal(c.timers.length, 1)
  const firstBatch = c.timers.shift()()
  const second = c.get('second', 7)
  const firstOverlap = c.get('first', 2)
  c.replaceRead(async ids => ids.map(id => ({ id, excerpt: id, src: 'second-photo' })))
  await c.timers.shift()()
  finish([{ id: 'first', excerpt: 'first', src: 'first-photo' }])
  await firstBatch

  assert.deepEqual(c.calls, [['first'], ['second']])
  assert.equal((await first).src, 'first-photo')
  assert.equal((await second).src, 'second-photo')
  assert.equal(await firstOverlap, await first)
  assert.equal(await c.get('first', 2), await first)
  assert.equal(await c.get('first', 3), await firstOnNewVersion)
  assert.equal((await firstOnNewVersion).src, 'first-photo')
  assert.equal(await c.get('second', 7), await second)
  assert.equal(c.timers.length, 0)
})

test('同身份新会话独立读取封面，旧缓存和待发送、在途批次均失效', async () => {
  const c = coverClient()
  const cached = c.get('cached', 1)
  await c.timers.shift()()
  assert.equal((await cached).excerpt, 'cached')

  let finishOld
  c.replaceRead(() => new Promise(resolve => { finishOld = resolve }))
  const oldInFlight = c.get('in-flight', 1)
  const oldBatch = c.timers.shift()()
  const oldQueued = c.get('queued', 1)
  const oldTimer = c.timers.shift()

  c.renewSession()
  c.replaceRead(async ids => ids.map(id => ({ id, excerpt: '新会话', src: '' })))
  const fresh = ['in-flight', 'queued', 'cached'].map(id => c.get(id, 1))
  assert.equal(c.timers.length, 1)
  await c.timers.shift()()
  await oldTimer()
  finishOld([{ id: 'in-flight', excerpt: '旧会话', src: 'cloud://old', original: 'original' }])
  await oldBatch

  assert.deepEqual(c.calls, [['cached'], ['in-flight'], ['in-flight', 'queued', 'cached']])
  assert.deepEqual(c.signatures, [['cloud://thumb/cached']])
  assert.equal(await oldInFlight, null)
  assert.equal(await oldQueued, null)
  for (const result of await Promise.all(fresh)) assert.equal(result.excerpt, '新会话')
  assert.equal((await c.get('in-flight', 1)).excerpt, '新会话')
})

test('换空间后迟到封面不能显示或签名；失败请求下一次可重试', async () => {
  const c = coverClient()
  let finish
  c.replaceRead(() => new Promise(resolve => { finish = resolve }))
  const old = c.get('p', 1)
  const started = c.timers.shift()()
  c.switchSpace()
  c.replaceRead(async () => { throw Error('离线') })
  const failed = c.get('p', 1)
  await c.timers.shift()()
  finish([{ id: 'p', src: 'cloud://old', original: 'original', excerpt: '旧' }])
  await started
  assert.equal(await old, null)
  assert.equal(await failed, null)
  assert.equal(c.signatures.length, 0)
  c.replaceRead(async () => [{ id: 'p', excerpt: '新空间原文', src: '' }])
  const retry = c.get('p', 1)
  await c.timers.shift()()
  assert.equal((await retry).excerpt, '新空间原文')
})
