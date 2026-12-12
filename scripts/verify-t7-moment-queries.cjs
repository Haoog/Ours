const assert = require('node:assert/strict')
const { execFileSync } = require('node:child_process')
const { readFileSync } = require('node:fs')
const { createHash } = require('node:crypto')
const path = require('node:path')
const { performance } = require('node:perf_hooks')
const { setTimeout: delay } = require('node:timers/promises')
const test = require('node:test')
const vm = require('node:vm')
const { loadCloud: loadCloudFixture, post } = require('./verify-map-boundaries.cjs')
const loadCloud = (rows, comments, options) => loadCloudFixture(rows, comments, {
  momentOrderVersion: options?.sourceText && [baseline, previousSource].includes(options.sourceText) ? 2 : 3, ...options,
})

const bytes = value => Buffer.byteLength(JSON.stringify(value))
const baseline = process.env.OURS_T7_BASELINE && readFileSync(process.env.OURS_T7_BASELINE, 'utf8')
const previousRef = process.env.OURS_PREVIOUS_CLOUD_REF
const previousSource = previousRef && execFileSync('git',
  ['show', `${previousRef}:cloudfunctions/ours/index.js`], { cwd: path.join(__dirname, '..'), encoding: 'utf8' })
const file = id => `cloud://fixture/${id}.jpg`
const signed = id => `https://media.test/${encodeURIComponent(id)}`
const field = (object, path) => path.split('.').reduce((value, key) => value?.[key], object)

function evaluate(expression, row, variables = {}) {
  if (typeof expression === 'string' && expression.startsWith('$$')) return field(variables, expression.slice(2))
  if (typeof expression === 'string' && expression.startsWith('$')) return field(row, expression.slice(1))
  if (Array.isArray(expression)) return expression.map(value => evaluate(value, row, variables))
  if (!expression || typeof expression !== 'object') return expression
  const resolve = value => evaluate(value, row, variables)
  const [[operator, args]] = Object.entries(expression)
  switch (operator) {
    case '$cond': return resolve(args[resolve(args[0]) ? 1 : 2])
    case '$ifNull': return resolve(args[0]) ?? resolve(args[1])
    case '$eq': return resolve(args[0]) === resolve(args[1])
    case '$ne': return resolve(args[0]) !== resolve(args[1])
    case '$in': return resolve(args[1]).includes(resolve(args[0]))
    case '$gt': return resolve(args[0]) > resolve(args[1])
    case '$isArray': return Array.isArray(resolve(args))
    case '$type': return Array.isArray(resolve(args)) ? 'array' : typeof resolve(args)
    case '$trim': return resolve(args.input).trim()
    case '$size': return resolve(args).length
    case '$arrayElemAt': return resolve(args[0])[resolve(args[1])]
    case '$substrCP': return Array.from(resolve(args[0])).slice(args[1], args[1] + args[2]).join('')
    case '$literal': return args
    case '$let': return evaluate(args.in, row, { ...variables, ...resolve(args.vars) })
    case '$filter': return resolve(args.input).filter(value => evaluate(args.cond, row, { ...variables, [args.as]: value }))
    default:
      assert.ok(!operator?.startsWith('$'), `Unexpected expression ${operator}`)
      return Object.fromEntries(Object.entries(expression).map(([key, value]) => [key, resolve(value)]))
  }
}

function aggregate(fail = [], inspectRows) {
  const operators = Object.fromEntries([
    'cond', 'ifNull', 'eq', 'neq', 'in', 'gt', 'isArray', 'size', 'arrayElemAt',
    'substrCP', 'literal', 'let', 'filter', 'max', 'sum', 'push',
  ].map(name => [name, args => ({ [`$${name === 'neq' ? 'ne' : name}`]: args })]))
  return { operators, create(name, source, queries, matches) {
    let rows = [...source]
    const pipeline = {
      match(where) { rows = rows.filter(row => matches(row, where)); return this },
      limit(limit) { rows = rows.slice(0, limit); return this },
      sort(order) {
        rows.sort((a, b) => {
          for (const [key, direction] of Object.entries(order)) {
            const left = a[key] instanceof Date ? a[key].getTime() : a[key]
            const right = b[key] instanceof Date ? b[key].getTime() : b[key]
            if (left !== right) return direction * (left < right ? -1 : 1)
          }
          return 0
        })
        return this
      },
      addFields(spec) { rows = rows.map(row => ({ ...row, ...evaluate(spec, row) })); return this },
      project(spec) {
        rows = rows.map(row => Object.fromEntries(Object.entries(spec).map(([key, value]) => [
          key, value === 1 ? row[key] : evaluate(value, row),
        ])))
        return this
      },
      group({ _id, ...spec }) {
        const groups = new Map()
        for (const row of rows) {
          const id = evaluate(_id, row)
          const key = JSON.stringify(id)
          if (!groups.has(key)) groups.set(key, { _id: id })
          const group = groups.get(key)
          for (const [field, expression] of Object.entries(spec)) {
            const [[operation, argument]] = Object.entries(expression)
            const value = evaluate(argument, row)
            if (operation === '$sum') group[field] = (group[field] || 0) + value
            else if (operation === '$push') (group[field] ??= []).push(value)
            else {
              assert.equal(operation, '$max')
              if (group[field] === undefined || value > group[field]) group[field] = value
            }
          }
        }
        rows = [...groups.values()]
        return this
      },
      async end() {
        if (fail.includes(name)) {
          queries.push({ name, type: 'aggregateError' })
          throw new Error('offline fixture: aggregation unavailable')
        }
        assert.ok(rows.length <= 100, 'pipeline should fit in the first aggregate response')
        inspectRows?.(rows)
        queries.push({ name, type: 'aggregate', count: rows.length, bytes: bytes(rows) })
        return { list: structuredClone(rows) }
      },
    }
    return pipeline
  } }
}

function samplePost(id, extra = {}) {
  return post(id, 30, 121, {
    content: '周末去公园。🌳'.repeat(24), authorRole: 'A', authorOpenid: 'owner', tag: 'travel',
    images: Array.from({ length: 9 }, (_, i) => file(`${id}-photo-${i}`)),
    videos: [file(`${id}-video`)], videoCover: file(`${id}-video-cover`),
    livePhotos: [{ cover: file(`${id}-live-cover`), video: file(`${id}-live-video`), duration: 3 }],
    voices: [{ fileID: file(`${id}-voice`), duration: 8 }],
    mediaMeta: { diagnostic: 'x'.repeat(384) },
    ...extra,
  })
}

function signing(calls, missing) {
  return async ({ fileList }) => {
    calls.push(...fileList)
    return { fileList: fileList.filter(id => id !== missing)
      .map(fileID => ({ fileID, status: 0, tempFileURL: signed(fileID) })) }
  }
}

function measure(queries, select) {
  const reads = queries.filter(select)
  return {
    documents: reads.reduce((total, read) => total + (read.count ?? read.ids?.length ?? 0), 0),
    bytes: reads.reduce((total, read) => total + (read.bytes ?? 0), 0),
    calls: reads.length,
  }
}

function report(before, after) {
  console.log(`  ${before.documents} → ${after.documents} docs, ${before.bytes} → ${after.bytes} bytes, ${before.calls} → ${after.calls} calls`)
}

test('B3-1 搜索正文、地点名和详细地址，并与空间、筛选及分页取交集', async () => {
  const date = '2024-10-12'
  const location = { name: '公交站', address: '滨江路' }
  const saved = (id, fields) => post(id, 30, 121, {
    momentDate: date, tag: 'daily', content: '日常', location, locationKey: '30.0000,121.0000',
    authorOpenid: 'partner', authorRole: 'B', voices: [{ fileID: 'voice' }], ...fields,
  })
  const rows = [
    saved('3-content', { content: '散步到 A+B' }),
    saved('2-name', { location: { ...location, name: 'a+b 车站' }, authorOpenid: undefined }),
    saved('1-address', { location: { ...location, address: '滨江路 A+B 号' } }),
    saved('wrong-date', { content: 'A+B', momentDate: '2024-10-11' }),
    saved('wrong-space', { content: 'A+B', coupleId: 'other-space' }),
    saved('wrong-kind', { content: 'A+B', kind: 'system' }),
    saved('wrong-tag', { content: 'A+B', tag: 'travel' }),
    saved('wrong-location', { content: 'A+B', locationKey: '30.0000,122.0000' }),
    saved('wrong-author', { content: 'A+B', authorOpenid: 'owner', authorRole: 'A' }),
    saved('wrong-media', { content: 'A+B', voices: [] }),
    saved('regex-lookalike', { location: { ...location, address: '滨江路 AAAB 号' } }),
  ]
  const cloud = loadCloud(rows, [], { memberB: { openid: 'partner' }, momentQueryVersion: 1 })
  const filters = {
    keyword: 'a+b', momentDate: date, tag: 'daily', locationKey: '30.0000,121.0000',
    authorFilter: 'partner', mediaFilter: 'voice',
  }
  const first = await cloud.call('searchMoments', { ...filters, cursor: null, limit: 2 })
  assert.equal(first.total, 3)
  assert.deepEqual(first.items.map(item => item.id), ['3-content', '2-name'])
  assert.ok(first.nextCursor)
  const next = await cloud.call('searchMoments', { ...filters, cursor: first.nextCursor, limit: 2 })
  assert.deepEqual(next.items.map(item => item.id), ['1-address'])
  assert.equal(next.hasMore, false)
  const offset = await cloud.call('searchMoments', { ...filters, skip: 2, limit: 2 })
  assert.equal(offset.total, 3)
  assert.deepEqual(offset.items.map(item => item.id), ['1-address'])
  assert.deepEqual(await cloud.call('getMomentNeighbors', { ...filters, momentId: '2-name' }),
    { prevId: '3-content', nextId: '1-address', index: 2, total: 3 })
})

test('T4:B1 作者按查看者解析，旧客户端保留 offset 和标签邻条契约', async () => {
  const date = '2024-10-12'
  const timestamp = Date.parse(`${date}T00:10:00+08:00`)
  const voice = [{ fileID: 'voice', duration: 2 }]
  const saved = (id, fields) => post(id, 30, 121, {
    momentDate: date, createdAt: timestamp, tag: 'daily', content: '同日同文', images: [], ...fields,
  })
  const rows = [
    saved('a', { authorOpenid: 'owner', authorRole: 'A', voices: voice }),
    saved('b', { authorOpenid: 'partner', authorRole: 'B', voices: voice, images: ['photo'] }),
    saved('legacy-b', { authorRole: 'B', momentDate: '', createdAt: undefined, time: timestamp, voices: voice }),
    saved('other-day', { momentDate: '2024-10-11', authorOpenid: 'partner', authorRole: 'B', voices: voice }),
    saved('other-account', { authorOpenid: 'other', authorRole: 'B', voices: voice }),
  ]
  const memberB = { openid: 'partner' }
  const current = loadCloud(structuredClone(rows), [], { memberB, momentOrderVersion: 2 })
  const scope = { keyword: '同日同文', momentDate: date, mediaFilter: 'voice', cursor: null }
  for (const [openid, authorFilter, expected] of [
    ['owner', 'me', ['a']], ['owner', 'partner', ['b', 'legacy-b']],
    ['partner', 'me', ['b', 'legacy-b']], ['partner', 'partner', ['a']],
  ]) {
    const result = await current.invokeAs(openid, 'searchMoments', { ...scope, authorFilter })
    assert.equal(result.ok, true, result.error)
    assert.deepEqual(Array.from(result.data.items, item => item.id), expected)
  }
  const position = await current.call('getMomentNeighbors', { ...scope, authorFilter: 'partner', momentId: 'legacy-b' })
  assert.deepEqual(position, { prevId: 'b', nextId: null, index: 2, total: 2 })
  for (const fields of [{ momentDate: '2023-02-29' }, { authorFilter: 'A' }]) {
    assert.equal((await current.invoke('searchMoments', { ...scope, ...fields })).ok, false)
  }
  for (const partner of [undefined, { openid: 'owner' }]) {
    const single = loadCloud(structuredClone(rows), [], { memberB: partner, momentOrderVersion: 2 })
    const filters = { ...scope, authorFilter: 'partner' }
    assert.equal((await single.call('searchMoments', filters)).total, 0)
    assert.deepEqual(await single.call('getMomentNeighbors', { ...filters, momentId: 'b' }),
      { prevId: null, nextId: null, index: 0, total: 0 })
  }

  const actions = [
    ['listMoments', { year: 2024, month: 10, limit: 2, skip: 2 }],
    ['searchMoments', { year: 2024, month: 10, keyword: '同日同文', mediaFilter: 'voice', limit: 2, skip: 2 }],
    ['getMomentNeighbors', { tag: 'daily', momentId: 'b' }],
  ]
  const normalized = structuredClone(rows).map(row => ({ ...row, momentDate: row.momentDate || date,
    createdAt: row.createdAt ?? timestamp }))
  const modern = loadCloud(normalized, [], { memberB })
  const frozen = previousSource && loadCloud(structuredClone(normalized), [], { sourceText: previousSource, memberB })
  for (const [action, payload] of actions) {
    const result = await modern.call(action, payload)
    const shape = page => page.items ? { ids: page.items.map(item => item.id), total: page.total, hasMore: page.hasMore }
      : page
    if (frozen) assert.deepEqual(shape(result), shape(await frozen.call(action, payload)))
    if (result.items) {
      assert.equal(result.total, 5)
      assert.equal(result.items.length, 2)
      assert.equal(result.hasMore, true)
      assert.equal(Object.hasOwn(result, 'nextCursor'), false)
    } else assert.deepEqual(result, { prevId: 'legacy-b', nextId: 'a', index: 3, total: 5 })
  }
})

test('recap finds the earliest post year with at most two projected documents', async () => {
  const recent = Array.from({ length: 120 }, (_, i) => samplePost(`new-${i}`, { momentDate: '2026-11-20' }))
  const earlier = samplePost('earlier', { momentDate: '2021-04-30' })
  const system = samplePost('system', { kind: 'system', momentDate: '1999-01-01' })
  const foreign = samplePost('foreign', { coupleId: 'other-space', momentDate: '1999-01-01' })
  const rows = [...recent, earlier, system, foreign]
  const current = loadCloud(rows)
  const filters = { recapOldestYear: true }
  assert.deepEqual(await current.call('getMomentsStats', filters), { oldestYear: 2021 })
  const reads = current.queries.filter(query => query.name === 'moments')
  assert.deepEqual(reads.map(({ limit, ids }) => [limit, ids]), [[1, ['earlier']]])
  assert.ok(reads[0].bytes < 50)

  for (const momentDate of [undefined, '', null, false, 0]) {
    const undated = samplePost('undated', { momentDate, createdAt: Date.parse('2018-12-31T16:30:00Z') })
    const legacy = loadCloud([...rows, undated], [], { momentOrderVersion: 1 })
    assert.deepEqual(await legacy.call('getMomentsStats', filters), { oldestYear: 2019 },
      `oldest year for legacy momentDate ${JSON.stringify(momentDate)}`)
    assert.deepEqual(legacy.queries.filter(query => query.name === 'moments').map(({ limit, ids }) => [limit, ids]),
      [[100, ['undated']], [1, ['undated']]])
    assert.equal(undated.momentDate, '2019-01-01')
  }
  assert.deepEqual(await loadCloud([]).call('getMomentsStats', filters), { oldestYear: null })
  assert.equal((await current.invoke('getMomentsStats', { ...filters, coupleId: 'other-space' })).ok, false)
})

test('#26 timeline, search and location use the same legacy cursor boundaries', async () => {
  const timestamp = Date.parse('2021-12-31T16:30:00Z')
  for (const createdAt of [undefined, null, 'mixed']) {
    const location = { name: 'Park', latitude: 31.2, longitude: 121.5 }
    const unknownTime = createdAt === 'mixed' ? null : createdAt
    const rows = [
      samplePost('modern', { momentDate: '2022-01-01', content: 'match', location }),
      ...['c', 'b', 'a'].map((id, index) => samplePost(id, { momentDate: '2022-01-01',
        createdAt: createdAt === 'mixed' ? [undefined, null, undefined][index] : createdAt, content: 'match', location })),
      samplePost('from-sort', { momentDate: undefined, createdAt: unknownTime, sortAt: timestamp, content: 'match', location }),
      samplePost('from-time', { momentDate: '', createdAt: unknownTime, time: timestamp - 86400000, content: 'match', location }),
      samplePost('unknown-z', { momentDate: undefined, createdAt: unknownTime, content: 'match', location }),
      samplePost('unknown-a', { momentDate: null, createdAt: unknownTime, content: 'match', location }),
      samplePost('unrelated', { coupleId: 'another-space', content: 'match', location }),
    ]
    // The space had already been marked migrated by the legacy implementation.
    const cloud = loadCloud(rows, [], { momentOrderVersion: 2 })
    const expected = ['modern', 'from-sort', 'c', 'b', 'a', 'from-time', 'unknown-z', 'unknown-a']
    for (const [action, filters] of [
      ['listMoments', {}], ['searchMoments', { keyword: 'match' }],
      ['listMoments', { locationKey: '31.2000,121.5000', locationPreview: true }],
    ]) {
      let cursor = null
      const visited = []
      for (let page = 0; page < 4; page++) {
        const result = await cloud.call(action, { ...filters, cursor, limit: 2 })
        const ids = result.items.map(item => item.id)
        assert.deepEqual([ids.at(0), ids.at(-1)], expected.slice(page * 2, page * 2 + 2))
        visited.push(...ids)
        assert.equal(result.hasMore, page < 3)
        cursor = result.nextCursor
        if (cursor) assert.equal(cursor.createdAt, Number.MIN_SAFE_INTEGER)
      }
      assert.deepEqual(visited, expected)
    }
    const first = await cloud.call('listMoments', { cursor: null, limit: 1 })
    assert.equal(first.items[0].id, 'modern')
    assert.notEqual(first.nextCursor.createdAt, Number.MIN_SAFE_INTEGER)
    const next = await cloud.call('listMoments', { cursor: first.nextCursor, limit: 1 })
    assert.equal(next.items[0].id, 'from-sort')
    assert.equal(next.nextCursor.createdAt, Number.MIN_SAFE_INTEGER)
    const neighbors = await cloud.call('getMomentNeighbors', { momentId: 'b' })
    assert.deepEqual(neighbors, { prevId: 'c', nextId: 'a', index: 4, total: 8 })
    assert.equal(rows.find(row => row._id === 'from-sort').momentDate, '2022-01-01')
    assert.equal(rows.find(row => row._id === 'from-time').momentDate, '2021-12-31')
    assert.equal(rows.find(row => row._id === 'unknown-z').momentDate, '0000-00-00')
    assert.equal((await cloud.call('getMomentsStats', { recapOldestYear: true })).oldestYear, 2021)
    assert.equal((await cloud.call('getMomentsStats', { year: 2022, month: 1 })).total, 5)
  }
})

test('#26 exact anniversary day keeps the numeric missing-time sentinel on continuation', async () => {
  const day = '2024-10-12'
  const rows = Array.from({ length: 42 }, (_, index) => samplePost(`legacy-${String(index).padStart(2, '0')}`, { createdAt: null }))
  rows.push(samplePost('different-day', { momentDate: '2024-10-13', createdAt: null }))
  const cloud = loadCloud(rows)
  const first = await cloud.call('listMoments', { dayMemoryDate: day })
  assert.deepEqual([first.items[0].id, first.items.at(-1).id], ['legacy-41', 'legacy-02'])
  assert.equal(first.nextCursor.createdAt, Number.MIN_SAFE_INTEGER)
  const last = await cloud.call('listMoments', { dayMemoryDate: day, dayMemoryCursor: first.nextCursor })
  assert.deepEqual(last.items.map(item => item.id), ['legacy-01', 'legacy-00'])
  assert.equal(last.hasMore, false)
})

test('第320轮 月回顾同日原文只回传语音存在提示', async () => {
  const day = '2024-10-12'
  const rows = [
    samplePost('voice', { momentDate: day, content: '语音原文', voices: [{ fileID: 'cloud://synthetic/voice.mp3', duration: 8 }] }),
    samplePost('text', { momentDate: day, content: '文字原文', images: [], livePhotos: [], videos: [], voices: [{ duration: 8 }] }),
  ]
  const signedFiles = []
  const cloud = loadCloud(rows, [], { sign: signing(signedFiles) })
  const legacyFields = { _id: true, momentDate: true, createdAt: true, content: true, authorRole: true, images: true, livePhotos: true, videos: true }
  const legacyResponse = { matchedDate: day, timelineVersion: 0, hasMore: false, items: [
    { id: 'voice', momentDate: day, content: '语音原文', authorRole: 'A', hasPhoto: true, hasLive: true, hasVideo: true },
    { id: 'text', momentDate: day, content: '文字原文', authorRole: 'A' },
  ] }
  for (const optIn of [{}, { dayMemoryIncludeVoice: false }, { dayMemoryIncludeVoice: 'true' }, { dayMemoryIncludeVoice: true }]) {
    const includeVoice = optIn.dayMemoryIncludeVoice === true
    const before = cloud.queries.length
    const response = await cloud.call('listMoments', { dayMemoryDate: day, ...optIn })
    const reads = cloud.queries.slice(before).filter(read => read.name === 'moments')
    assert.deepEqual(reads.map(read => structuredClone(read.fields)), [
      { ...legacyFields, ...(includeVoice ? { 'voices.fileID': true } : {}) },
    ])
    assert.deepEqual(response, includeVoice ? { ...legacyResponse, items: [
      { ...legacyResponse.items[0], hasVoice: true }, legacyResponse.items[1],
    ] } : legacyResponse)
  }
  assert.deepEqual(signedFiles, [])
})

test('第332轮 原日封面每页至多批签 40 个文件，探测行与其他媒体不签', async () => {
  const day = '2024-10-12'
  const photos = Array.from({ length: 42 }, (_, index) => {
    const id = `cover-${String(index).padStart(2, '0')}`
    return samplePost(id, { imagePreviews: [
      { image: file(`${id}-photo-1`), fileID: file(`${id}-second`), bytes: 22 },
      { image: file(`${id}-photo-0`), fileID: file(`${id}-first`), bytes: 24 },
    ] })
  })
  const batches = []
  const cloud = loadCloud(photos, [], { sign: async ({ fileList }) => {
    batches.push(Array.from(fileList))
    return { fileList: fileList.map(fileID => ({ fileID, status: 0, tempFileURL: signed(fileID) })) }
  } })
  const plain = await cloud.call('listMoments', { dayMemoryDate: day, dayMemoryIncludeCover: 'true' })
  assert.deepEqual(batches, [])
  assert.ok(plain.items.every(item => !Object.hasOwn(item, 'coverUrl')))
  const first = await cloud.call('listMoments', { dayMemoryDate: day, dayMemoryIncludeCover: true })
  assert.deepEqual(first.nextCursor, plain.nextCursor)
  assert.equal(first.items.length, 40)
  assert.equal(first.hasMore, true)
  assert.deepEqual(batches, [first.items.map(item => file(`${item.id}-first`))])
  assert.deepEqual(first.items, plain.items.map(item => ({ ...item, coverUrl: signed(file(`${item.id}-first`)) })))
  const last = await cloud.call('listMoments', { dayMemoryDate: day, dayMemoryIncludeCover: true,
    dayMemoryCursor: first.nextCursor, expectedTimelineVersion: first.timelineVersion })
  assert.equal(last.hasMore, false)
  assert.deepEqual(last.items.map(item => item.id), ['cover-01', 'cover-00'])
  assert.deepEqual(batches[1], ['cover-01', 'cover-00'].map(id => file(`${id}-first`)))
  assert.deepEqual(cloud.queries.map(({ name, type, limit }) => [name, type, limit]), Array(3).fill(['moments', 'get', 41]))
  const minimalFields = structuredClone(cloud.queries[0].fields)
  assert.deepEqual(structuredClone(cloud.queries[1].fields), { ...minimalFields,
    'imagePreviews.image': true, 'imagePreviews.fileID': true, videoCover: true })
})

test('第332轮 原日封面兼容旧媒体，坏签保留原文与媒体提示', async () => {
  const day = '2024-10-12'
  const rows = [
    samplePost('original', { images: [file('original')], imagePreviews: [] }),
    samplePost('live', { images: [], livePhotos: [{ cover: file('live') }] }),
    samplePost('video', { images: [], livePhotos: [], videoCover: file('video') }),
    samplePost('https', { images: ['https://media.test/existing.jpg'] }),
    samplePost('bad', { images: [file('bad')] }),
    samplePost('missing', { images: [file('missing')] }),
    samplePost('text', { images: [], livePhotos: [], videos: [], videoCover: '' }),
  ]
  const batches = []
  const cloud = loadCloud(rows, [], { sign: async ({ fileList }) => {
    batches.push(Array.from(fileList))
    return { fileList: fileList.filter(id => id !== file('missing')).map(fileID => ({ fileID, status: 0,
      tempFileURL: fileID === file('bad') ? 'cloud://fixture/invalid-signature.jpg' : signed(fileID) })) }
  } })
  const payload = { dayMemoryDate: day, dayMemoryIncludeVoice: true }
  const plain = await cloud.call('listMoments', payload)
  const covered = await cloud.call('listMoments', { ...payload, dayMemoryIncludeCover: true })
  const expected = { original: signed(file('original')), live: signed(file('live')), video: signed(file('video')),
    https: 'https://media.test/existing.jpg' }
  assert.deepEqual(covered, { ...plain, items: plain.items.map(item => expected[item.id]
    ? { ...item, coverUrl: expected[item.id] } : item) })
  assert.deepEqual(batches, [['video', 'original', 'missing', 'live', 'bad'].map(file)])
  const unavailable = loadCloud(rows, [], { sign: async () => { throw new Error('合成签名服务不可用') } })
  const fallback = await unavailable.call('listMoments', { ...payload, dayMemoryIncludeCover: true })
  assert.deepEqual(fallback.items, plain.items.map(item => item.id === 'https' ? { ...item, coverUrl: expected.https } : item))
})

test('第332轮 签链期间版本变化丢弃封面与原文，旧游标不会重新签名', async () => {
  const rows = Array.from({ length: 41 }, (_, index) => samplePost(`version-${index}`))
  let signCount = 0
  let changeDuringSigning = false
  const sign = signing([])
  const cloud = loadCloud(rows, [], { sign: async options => {
    signCount++
    if (changeDuringSigning) cloud.setTimelineVersion(8)
    return sign(options)
  } })
  cloud.setTimelineVersion(7)
  const payload = { dayMemoryDate: '2024-10-12', dayMemoryIncludeCover: true }
  const first = await cloud.call('listMoments', payload)
  const paging = { ...payload, dayMemoryCursor: first.nextCursor, expectedTimelineVersion: 7 }
  changeDuringSigning = true
  const stale = await cloud.call('listMoments', paging)
  assert.deepEqual(stale, { matchedDate: payload.dayMemoryDate, timelineVersion: 7, timelineChanged: true, items: [], hasMore: false })
  assert.equal(signCount, 2)
  assert.deepEqual(await cloud.call('listMoments', paging), { ...stale, timelineVersion: 8 })
  assert.equal(signCount, 2)
  assert.equal(cloud.queries.length, 2)
})

test('FB-2 mixed publication times survive JSON pagination in timeline, search, location and exact day', async () => {
  const day = '2024-10-12'
  const timestamp = Date.parse(`${day}T12:30:00+08:00`)
  const modern = Array.from({ length: 119 }, (_, index) => samplePost(`modern-${String(index).padStart(3, '0')}`, {
    createdAt: timestamp + 1,
  }))
  const rows = [
    ...modern,
    samplePost('legacy-date', { createdAt: new Date(timestamp) }),
    samplePost('legacy-date-tie', { createdAt: new Date(timestamp) }),
    samplePost('legacy-number-tie', { createdAt: timestamp }),
    samplePost('legacy-empty', { createdAt: '' }),
    samplePost('legacy-missing', { createdAt: undefined }),
    samplePost('legacy-null', { createdAt: null }),
    samplePost('legacy-invalid', { createdAt: 'not a timestamp' }),
    samplePost('older-day', { momentDate: '2024-10-11', createdAt: timestamp + 2 }),
    samplePost('foreign', { coupleId: 'another-space', createdAt: '' }),
  ]
  const expected = [
    ...modern.map(row => row._id).reverse(),
    'legacy-number-tie', 'legacy-date-tie', 'legacy-date',
    'legacy-null', 'legacy-missing', 'legacy-invalid', 'legacy-empty',
  ]
  const cases = [
    ['listMoments', {}, 'cursor', 1],
    ['searchMoments', { keyword: '周末' }, 'cursor', 3],
    ['listMoments', { locationKey: '30,121', locationPreview: true }, 'cursor', 1],
    ['listMoments', { dayMemoryDate: day }, 'dayMemoryCursor', 40],
  ]
  const roundTrip = value => JSON.parse(JSON.stringify(value))
  for (const [action, filters, cursorKey, limit] of cases) {
    const exactDay = cursorKey === 'dayMemoryCursor'
    const data = structuredClone(rows)
    // Isolate the timestamp migration from location-key backfill.
    for (const row of data) row.locationKey = '30.0000,121.0000'
    // Put a Date on the same-day boundary. Ordinary pages also cross the unknown bucket.
    if (exactDay) data.find(row => row._id === 'legacy-number-tie').createdAt = new Date(timestamp)
    // This numeric-looking string is unknown and sorts in the second migration batch.
    data.find(row => row._id === 'older-day').createdAt = String(timestamp)
    const docReads = []
    const cloud = loadCloud(data, [], { momentTimeVersion: 0, sign: signing([]), onMomentDocRead: id => docReads.push(id) })
    cloud.setTimelineVersion(7)
    const detail = roundTrip(await cloud.call('getMoment', { momentId: 'legacy-date' }))
    assert.equal(detail.createdAt, timestamp)
    assert.equal((await cloud.call('getMoment', { momentId: 'legacy-empty' })).createdAt, 0)
    let cursor = exactDay ? undefined : null
    let version = exactDay ? undefined : 7
    const visited = []
    const expectedIds = exactDay ? expected : [...expected, 'older-day']
    for (let page = 0; ; page++) {
      assert.ok(page < expectedIds.length, `${action} ${cursorKey} must finish`)
      const readStart = cloud.queries.length
      const docReadStart = docReads.length
      const result = roundTrip(await cloud.call(action, roundTrip({
        ...filters, limit, [cursorKey]: cursor, expectedTimelineVersion: version,
      })))
      assert.equal(result.timelineChanged, undefined)
      assert.equal(result.timelineUnchanged, undefined)
      if (!filters.locationPreview) assert.equal(result.timelineVersion, 8)
      version = result.timelineVersion
      const ids = result.items.map(item => item.id)
      assert.deepEqual(ids, expectedIds.slice(page * limit, (page + 1) * limit))
      visited.push(...ids)
      if (page > 0) {
        const pageReads = cloud.queries.slice(readStart).filter(read => read.name === 'moments' && read.type === 'get')
        assert.deepEqual(pageReads.map(read => read.limit), [limit + 1])
        assert.equal(docReads.length, docReadStart, 'resume without a boundary document read')
      }
      if (!result.hasMore) break
      cursor = result.nextCursor
      assert.ok(Number.isFinite(cursor.createdAt))
      assert.equal(cursor.id, ids.at(-1))
    }
    assert.deepEqual(visited, expectedIds)
    assert.equal(new Set(visited).size, expectedIds.length)
    assert.equal(data.find(row => row._id === 'legacy-date').createdAt, timestamp)
    assert.equal(data.find(row => row._id === 'legacy-empty').createdAt, null)
    assert.equal(data.find(row => row._id === 'legacy-missing').createdAt, null)
    assert.equal(data.find(row => row._id === 'older-day').createdAt, null)
    assert.equal(data.find(row => row._id === 'foreign').createdAt, '')
    assert.deepEqual(cloud.queries.filter(read => read.name === 'moments' && read.limit === 100 && read.ids?.length)
      .map(read => read.ids.length), [100, 27])
    assert.deepEqual([...new Set(docReads)].sort(), [
      'legacy-date', 'legacy-date-tie', 'legacy-empty', 'legacy-invalid', 'legacy-missing',
      ...(exactDay ? ['legacy-number-tie'] : []), 'older-day',
    ])
    if (exactDay) {
      const stale = await cloud.call(action, { ...filters, dayMemoryCursor: cursor, expectedTimelineVersion: 7 })
      assert.equal(stale.timelineChanged, true)
      assert.equal(stale.timelineVersion, 8)
    }
  }
})

test('#28 list signs derivatives only and retains the corresponding first original as cover', async () => {
  const originals = ['first', 'second', 'third'].map(file)
  const derivatives = ['small-first', 'small-second', 'small-third'].map(file)
  const calls = []
  const cloud = loadCloud([samplePost('photo', {
    images: originals, imagePreviews: originals.map((image, index) => ({ image, fileID: derivatives[index] })),
  })], [], { sign: async ({ fileList }) => {
    calls.push(Array.from(fileList))
    return { fileList: fileList.slice(1).map(fileID => ({ fileID, status: 0, tempFileURL: signed(fileID) })) }
  } })
  const [item] = (await cloud.call('listMoments', { cursor: null })).items
  assert.deepEqual(calls, [derivatives])
  assert.equal(item.coverUrl, originals[0])
  assert.deepEqual(item.previewImages, [originals[0], ...derivatives.slice(1).map(signed)])
  assert.deepEqual(item.storedPreviewURLs, derivatives.slice(1).map(signed))
  assert.deepEqual(item.previewOriginals, Object.fromEntries(item.previewImages.map((src, index) => [src, originals[index]])))
})

test('#27 cloud read flags an SDK timeout and keeps invalid filters definitive', async () => {
  const cloud = loadCloud([samplePost('read')], [], { failRead(name) {
    if (name === 'moments') throw Object.assign(new Error('database socket stalled'), { code: 'ETIMEDOUT' })
  } })
  const unavailable = await cloud.invoke('listMoments', { cursor: null })
  assert.equal(unavailable.ok, false)
  assert.equal(unavailable.transient, true)
  const invalid = await cloud.invoke('listMoments', { cursor: null, mediaFilter: 'invalid' })
  assert.equal(invalid.ok, false)
  assert.match(invalid.error, /媒体筛选类型无效/)
  assert.equal(invalid.transient, undefined)
})

test('recent previews backfill only undated records before cross-date search', async () => {
  const dated = Array.from({ length: 121 }, (_, index) => samplePost(`dated-${index}`, {
    content: '节日', momentDate: '2024-12-31',
  }))
  const undated = [undefined, null, ''].map((momentDate, index) => post(`legacy-${index}`, 30, 121, {
    content: '过节', momentDate, createdAt: Date.parse(`2024-12-31T16:0${index}:00Z`),
  }))
  delete undated[0].momentDate
  const cloud = loadCloud([...dated, ...undated], [], {
    momentOrderVersion: 1, aggregate: aggregate(), sign: signing([]),
  })
  const recent = await cloud.call('listMoments', { limit: 5, recentPreview: true })
  const expectedLegacy = ['legacy-2', 'legacy-1', 'legacy-0']
  assert.deepEqual(recent.items.slice(0, 3).map(item => [item.id, item.momentDate, item.imageCount, item.hasVoice]),
    expectedLegacy.map(id => [id, '2025-01-01', 0, false]))
  const search = await cloud.call('searchMoments', { keyword: '节', limit: 5, cursor: null })
  assert.deepEqual(search.items.map(item => item.id), recent.items.map(item => item.id))
  assert.equal(search.total, 124)
  assert.equal(search.items[3].momentDate, '2024-12-31')
  const reads = cloud.queries.filter(read => read.name === 'moments' && read.type === 'get')
  assert.equal(reads.slice(0, -1).flatMap(read => read.ids).length, 3, 'date migration rows read')
  assert.deepEqual(reads.slice(0, -1).flatMap(read => read.ids), [...expectedLegacy].reverse())

  const oldPosts = Array.from({ length: 101 }, (_, index) => post(String(index).padStart(3, '0'), 30, 121, {
    momentDate: undefined,
  }))
  const otherSpace = post('foreign', 30, 121, { coupleId: 'other-space', momentDate: undefined })
  const paged = loadCloud([...oldPosts, otherSpace], [], { momentOrderVersion: 1, aggregate: aggregate() })
  const preview = await paged.call('listMoments', { limit: 3, recentPreview: true })
  assert.deepEqual(paged.queries.filter(read => read.type === 'get').map(read => read.ids),
    [oldPosts.slice(0, 100).map(row => row._id), ['100']])
  assert.deepEqual(preview.items.map(item => item.id), ['100', '099', '098'])
  assert.equal(otherSpace.momentDate, undefined)
})

test('parallel monthly recap keeps legacy responses while reading only the required location fields', async () => {
  const period = { year: 2025, month: 1 }
  const january = Array.from({ length: 122 }, (_, index) => samplePost(`jan-${index}`, {
    momentDate: '2025-01-16', authorRole: index % 2 ? 'B' : 'A',
    location: {
      ...(index % 2 ? { latitude: 'invalid', name: ' 公园 ' } : { latitude: '30.001', longitude: 121 }),
      address: '地点地址', addressComponent: { district: '西湖区', extra: 'x'.repeat(256) },
    },
  }))
  january[0].location = null
  january[2].location = { address: '只有地址', latitude: 100, longitude: 121 }
  const legacy = [
    samplePost('old-a', { momentDate: undefined, createdAt: Date.parse('2024-12-31T16:01:00Z') }),
    samplePost('old-b', { momentDate: '', createdAt: Date.parse('2024-12-31T16:02:00Z') }),
    samplePost('old-feb', { momentDate: false, createdAt: Date.parse('2025-01-31T16:00:00Z') }),
    samplePost('old-system', { kind: 'system', momentDate: null, createdAt: Date.parse('2024-12-31T16:00:00Z') }),
  ]
  delete legacy[0].momentDate
  const foreign = samplePost('other-space', { coupleId: 'other-space', momentDate: 0 })
  const fixture = [...january, ...legacy, foreign,
    samplePost('outside-month', { momentDate: '2025-02-01' }),
    samplePost('outside-year', { momentDate: '2024-01-16' })]

  async function run(sourceText) {
    const rows = structuredClone(fixture)
    const options = { sourceText, momentOrderVersion: 1, sign: signing([]) }
    // Separate VM contexts model requests routed to separate instances against the same records.
    const stats = loadCloud(rows, [], options)
    const previews = loadCloud(rows, [], options)
    const [statsResult, page] = await Promise.all([
      stats.call('getMomentsStats', period),
      previews.call('listMoments', { ...period, limit: 6, skip: 0 }),
    ])
    const { recordedDays, ...summary } = statsResult
    if (!sourceText) assert.deepEqual(recordedDays, [{ date: '2025-01-16', count: 122 }, { date: '2025-01-01', count: 2 }])
    assert.deepEqual(summary, { ...period, total: 124, countA: 63, countB: 61, placeCount: 3, topTag: 'travel' })
    assert.deepEqual([page.items.length, page.total, page.hasMore], [6, 124, true])
    assert.ok(page.items.every(item => item.location.addressComponent.extra.length === 256))
    assert.deepEqual(rows.slice(122, 126).map(row => [row.momentDate, Number.isFinite(row.sortAt)]), [
      ['2025-01-01', true], ['2025-01-01', true], ['2025-02-01', true], ['2025-01-01', true],
    ])
    assert.equal(rows.find(row => row._id === foreign._id).momentDate, 0)
    const statsReads = stats.queries.filter(read => read.name === 'moments')
    const previewReads = previews.queries.filter(read => read.name === 'moments')
    const migrationReads = [statsReads[0], previewReads[0]]
    assert.deepEqual(migrationReads.map(read => read.ids), [legacy.map(row => row._id), legacy.map(row => row._id)])
    assert.deepEqual(statsReads.slice(1).map(read => read.ids.length), [100, 24])
    assert.deepEqual(previewReads.slice(1).map(read => [read.type, read.ids?.length]), [['count', undefined], ['get', 6]])
    stats.queries.length = 0
    assert.deepEqual(await stats.call('getMomentsStats', period), statsResult)
    assert.deepEqual(stats.queries.filter(read => read.name === 'moments').map(read => read.ids.length), [100, 24])
    const year = await stats.call('getMomentsStats', { year: period.year })
    assert.equal(year.total, 126)
    return {
      response: { summary, page, year },
      migration: measure(migrationReads, () => true),
      stats: measure(statsReads.slice(1), () => true),
      preview: measure(previewReads.slice(1), () => true),
      month: measure([...statsReads, ...previewReads], () => true),
    }
  }

  const current = await run()
  assert.ok(current.stats.bytes < bytes(january.map(row => row.location)))
  console.log(`  parallel date backfill: ${current.migration.calls} queries, ${current.migration.documents} projected IDs`)
  const previousPath = process.env.OURS_R199_BASELINE
  if (previousPath) {
    const previous = await run(readFileSync(previousPath, 'utf8'))
    assert.deepEqual(current.response, previous.response)
    assert.deepEqual(current.migration, previous.migration)
    assert.deepEqual(current.preview, previous.preview)
    assert.equal(current.stats.calls, previous.stats.calls)
    assert.equal(current.stats.documents, previous.stats.documents)
    assert.ok(current.stats.bytes < previous.stats.bytes)
    console.log('  month stats')
    report(previous.stats, current.stats)
    console.log('  parallel month requests (moments collection queries)')
    report(previous.month, current.month)
  }
})

test('#62 bounds first-page reads and signing, and pages through one anniversary year without gaps', async () => {
  const today = new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 10)
  const year = Number(today.slice(0, 4)) - (today.endsWith('-02-29') ? 4 : 1)
  const date = `${year}${today.slice(4)}`
  const rows = Array.from({ length: 500 }, (_, i) => samplePost(`history-${String(i).padStart(3, '0')}`, {
    momentDate: date, createdAt: 1, authorRole: 'A',
    ...(i === 499 ? { imagePreviews: [{ image: file('history-499-photo-0'), fileID: file('stored-499') }] } : {}),
  }))
  const request = { historyPreview: true, date: today }
  const previousSigned = [], currentSigned = []
  const sourceText = previousSource || baseline
  const previous = loadCloud(structuredClone(rows), [], { ...(sourceText ? { sourceText } : {}), sign: signing(previousSigned) })
  const current = loadCloud(rows, [], { aggregate: aggregate(), sign: signing(currentSigned) })
  const legacy = await previous.call('getOnThisDay', previousSource ? request : {})
  assert.equal(legacy.length, 500)
  assert.equal(previousSigned.length, 4500)
  const first = await current.call('getOnThisDay', request)
  assert.equal(first.items.length, 8)
  assert.ok(first.nextCursor)
  assert.equal(first.items[0].momentDate, date)
  assert.equal(first.items[0].coverUrl, signed(file('stored-499')))
  assert.equal(first.items[0].coverOriginal, file('history-499-photo-0'))
  assert.equal(first.items[0].images, undefined)
  assert.equal(first.items[0].likeCount, undefined)
  assert.equal(currentSigned.length, 8)
  assert.ok(current.queries.every(read => read.name === 'moments'))
  const before = measure(previous.queries, read => read.name === 'moments')
  const after = measure(current.queries, read => read.name === 'moments')
  assert.equal(before.documents, 500)
  assert.equal(after.documents, 9)
  assert.ok(after.bytes < before.bytes / 50)
  assert.ok(bytes(first) < bytes(legacy) / 50)
  report(before, after)
  console.log(`  signatures ${previousSigned.length} → ${currentSigned.length}, response bytes ${bytes(legacy)} → ${bytes(first)}`)

  const ids = first.items.map(item => item.id)
  let page = first
  while (page.nextCursor) {
    page = await current.call('getOnThisDay', { ...request, cursor: page.nextCursor, expectedTimelineVersion: first.timelineVersion })
    ids.push(...page.items.map(item => item.id))
  }
  assert.deepEqual(ids, rows.map(row => row._id).reverse())
  assert.equal(currentSigned.length, 500)
  assert.equal((await current.call('getOnThisDay', { ...request, date })).changed, true)
  current.setTimelineVersion(first.timelineVersion + 1)
  const changed = await current.call('getOnThisDay', { ...request, cursor: first.nextCursor, expectedTimelineVersion: first.timelineVersion })
  assert.equal(changed.changed, true)
  assert.deepEqual(changed.items, [])
  assert.equal((await current.call('getOnThisDay', {})).length, 500, 'installed apps retain the original array contract')
})

test('第322轮 跨年分页仅投影和返回有效语音的布尔标识，签名仍只用封面', async () => {
  const today = new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 10)
  const year = Number(today.slice(0, 4)) - (today.endsWith('-02-29') ? 4 : 1)
  const date = `${year}${today.slice(4)}`
  const voice = 'cloud://fixture/history-voice.mp3'
  const cover = file('history-cover')
  const cases = [
    ['pure', { authorRole: 'A', voices: [{ fileID: voice, duration: 3 }] }],
    ['mixed', { authorRole: 'B', images: [cover], voices: [null, { fileID: voice, duration: 4 }] }],
    ['missing', { authorRole: undefined, voices: undefined }],
    ['empty', { voices: [] }],
    ['blank', { voices: [{ fileID: '' }, { fileID: ' \t\n' }] }],
    ['invalid', { voices: [null, {}, { fileID: 1 }, { fileID: [voice] }] }],
    ['not-array', { voices: { fileID: voice } }],
    ['text', { voices: [], content: '文字' }],
    ['continued', { authorRole: 'B', voices: [{ fileID: voice }] }],
  ]
  const rows = cases.map(([id, extra], index) => samplePost(id, {
    images: [], livePhotos: [], videos: [], videoCover: '', imagePreviews: [], content: '',
    momentDate: date, createdAt: cases.length - index, ...extra,
  }))
  const signedFiles = [], projected = []
  const cloud = loadCloud(rows, [], { aggregate: aggregate([], rows => projected.push(...rows)), sign: signing(signedFiles) })
  const request = { historyPreview: true, date: today }
  const first = await cloud.call('getOnThisDay', request)
  const last = await cloud.call('getOnThisDay', { ...request, cursor: first.nextCursor, expectedTimelineVersion: first.timelineVersion })
  assert.deepEqual([...first.items, ...last.items].map(item => [item.id, Object.hasOwn(item, 'hasVoice') ? item.hasVoice : 'absent']), [
    ['pure', true], ['mixed', true], ['missing', 'absent'], ['empty', 'absent'], ['blank', 'absent'],
    ['invalid', 'absent'], ['not-array', 'absent'], ['text', 'absent'], ['continued', true],
  ])
  const authors = [first.items[0], first.items[1], first.items[2], last.items[0]].map(item => item.authorRole ?? null)
  console.log(`第431轮 历史首屏及续页作者 ${JSON.stringify(authors)}`)
  assert.deepEqual(authors, ['A', 'B', null, 'B'])
  assert.deepEqual(first.items.slice(0, 2).map(({ coverUrl, hasPhoto, hasLive, hasVideo }) => [coverUrl, hasPhoto, hasLive, hasVideo]),
    [['', false, false, false], [signed(cover), true, false, false]])
  assert.deepEqual(signedFiles, [cover])
  assert.deepEqual(cloud.queries.map(read => [read.name, read.type, read.count]),
    [['moments', 'aggregate', 9], ['moments', 'aggregate', 1]])
  assert.doesNotMatch(JSON.stringify([projected, first, last]), /"(?:voices|duration)"|history-voice\.mp3/)
})

test('#64 reuses the warm version and reads body text for only the selected pair', async () => {
  const period = { year: 2025, month: 1 }
  const rows = [
    ...Array.from({ length: 498 }, (_, i) => samplePost(`solo-${String(i).padStart(3, '0')}`, { momentDate: '2025-01-04' })),
    samplePost('pair-a', { momentDate: '2025-01-19', authorRole: 'A', content: 'A 的原文' }),
    samplePost('pair-b', { momentDate: '2025-01-19', authorRole: 'B', content: 'B 的原文' }),
  ]
  const cloud = loadCloud(rows)
  const pair = { ...period, recapSameDay: true }
  const oldSummary = await cloud.call('getMomentsStats', period)
  if (previousSource) {
    const legacy = loadCloud(rows, [], { sourceText: previousSource })
    const { recordedDays, ...compatibleSummary } = oldSummary
    assert.deepEqual(await legacy.call('getMomentsStats', { ...period, recapPrepareSameDay: true }), compatibleSummary)
    assert.deepEqual(recordedDays, [{ date: '2025-01-19', count: 2 }, { date: '2025-01-04', count: 498 }])
  }
  cloud.queries.length = 0
  const oldPair = await cloud.call('getMomentsStats', pair)
  const before = measure(cloud.queries, read => read.name === 'moments')
  cloud.queries.length = 0
  const { recapCandidates, ...summary } = await cloud.call('getMomentsStats', { ...period, recapPrepareSameDay: true })
  assert.deepEqual(summary, oldSummary)
  assert.deepEqual(recapCandidates.pairs, [['2025-01-19', 'pair-a', 'pair-b']])
  assert.ok(cloud.queries.every(read => !read.fields.content))
  cloud.queries.length = 0
  const prepared = { ...pair, recapCandidates }
  const result = await cloud.call('getMomentsStats', prepared)
  const after = measure(cloud.queries, read => read.name === 'moments')
  assert.equal(result.sameDayStatus, 'complete')
  assert.deepEqual(result.sameDay, oldPair.sameDay)
  assert.equal(before.documents, 502)
  assert.equal(after.documents, 2)
  assert.deepEqual(cloud.queries.map(read => read.ids.sort()), [['pair-a', 'pair-b']])
  report(before, after)

  cloud.queries.length = 0
  assert.equal((await cloud.call('getMomentsStats', { ...prepared, month: 2 })).recapCandidatesChanged, true)
  cloud.setTimelineVersion(recapCandidates.version + 1)
  assert.equal((await cloud.call('getMomentsStats', prepared)).recapCandidatesChanged, true)
  assert.equal(cloud.queries.length, 0)

  let racing
  racing = loadCloud(rows, [], { failRead(name, docs) {
    if (name === 'moments' && docs.some(doc => doc._id === 'pair-b') && docs.length === 2) racing.setTimelineVersion(1)
  } })
  const warm = await racing.call('getMomentsStats', { ...period, recapPrepareSameDay: true })
  const changed = await racing.call('getMomentsStats', { ...pair, recapCandidates: warm.recapCandidates })
  assert.equal(changed.recapCandidatesChanged, true)
  assert.equal(changed.sameDay, undefined)
})

// 第350轮修前定向：回包缺少发生日，查询已有 2 页（100 + 3 条）。修后用同一输入断言读取相同。
test('第350轮 月回顾发生日统计合并已有读取，覆盖单方和多人同日', async () => {
  const period = { year: 2025, month: 1 }
  const rows = [
    ...Array.from({ length: 100 }, (_, index) => samplePost(`multiple-${index}`, {
      momentDate: '2025-01-20', authorRole: index % 2 ? 'A' : 'B',
    })),
    samplePost('a-only', { momentDate: '2025-01-19', authorRole: 'A', createdAt: Date.UTC(2025, 2, 1) }),
    samplePost('b-only', { momentDate: '2025-01-18', authorRole: 'B' }),
    samplePost('extra-on-20', { momentDate: '2025-01-20', authorRole: 'A' }),
    samplePost('system', { momentDate: '2025-01-18', authorRole: 'A', kind: 'system' }),
    samplePost('other-space', { momentDate: '2025-01-18', authorRole: 'A', coupleId: 'other-space' }),
    samplePost('outside', { momentDate: '2024-12-31', authorRole: 'B' }),
  ]
  const cloud = loadCloud(rows)
  const summary = await cloud.call('getMomentsStats', { ...period, recapPrepareSameDay: true })
  const statsReads = cloud.queries.map(({ name, ids }) => [name, ids.length])
  console.log(`第350轮统计对照 ${JSON.stringify({ dates: summary.recordedDays ?? null, statsReads })}`)
  assert.deepEqual(statsReads, [['moments', 100], ['moments', 3]])
  assert.deepEqual(summary.recordedDays, [
    { date: '2025-01-20', count: 101 }, { date: '2025-01-19', count: 1 }, { date: '2025-01-18', count: 1 },
  ])
  assert.equal(summary.recordedDays.reduce((sum, { count }) => sum + count, 0), summary.total)
  const pairs = await cloud.call('getMomentsStats', { ...period, recapSameDay: true, recapCandidates: summary.recapCandidates })
  assert.deepEqual(Object.keys(pairs).sort(), ['month', 'sameDay', 'sameDayStatus', 'year'])
  assert.deepEqual(pairs.sameDay.map(({ date }) => date), ['2025-01-20'])
  assert.deepEqual((await cloud.call('getMomentsStats', { ...period, month: 2 })).recordedDays, [])
  assert.equal((await cloud.call('getMomentsStats', { year: period.year })).recordedDays, undefined)
})

test('same-day recap pairs only real local dates across all pages of the selected month', async () => {
  const period = { year: 2025, month: 1 }
  const rows = [
    ...Array.from({ length: 100 }, (_, index) => samplePost(`cover-${String(index).padStart(3, '0')}`, {
      momentDate: '2025-01-20', authorRole: 'A',
    })),
    samplePost('000-a', { momentDate: '2025-01-01', authorRole: 'A', createdAt: 1 }),
    samplePost('001-a', { momentDate: '2025-01-01', authorRole: 'A', createdAt: 2, content: `  ${'🌙'.repeat(55)}  ` }),
    samplePost('zzz-b', { momentDate: '', authorRole: 'B', createdAt: Date.parse('2024-12-31T16:01:00Z'), content: '  两人\n  各写一条  ' }),
    samplePost('one-sided', { momentDate: '2025-01-05', authorRole: 'A' }),
    samplePost('different-year', { momentDate: '2024-01-05', authorRole: 'B' }),
    samplePost('different-month', { momentDate: '2024-12-31', authorRole: 'B' }),
    samplePost('system', { momentDate: '2025-01-05', authorRole: 'B', kind: 'system' }),
    samplePost('other-space', { momentDate: '2025-01-05', authorRole: 'B', coupleId: 'other-space' }),
    samplePost('invalid-a', { momentDate: '2025-01-32', authorRole: 'A' }),
    samplePost('invalid-b', { momentDate: '2025-01-32', authorRole: 'B' }),
  ]
  const cloud = loadCloud(rows, [], { momentOrderVersion: 1, sign: signing([]) })
  const legacy = await cloud.call('getMomentsStats', period)
  assert.equal(legacy.sameDay, undefined)
  assert.equal(legacy.sameDayStatus, undefined)
  const readCount = cloud.queries.filter(read => read.name === 'moments' && read.ids.includes('000-a')).length
  const preview = await cloud.call('listMoments', { ...period, limit: 6 })
  assert.ok(preview.items.every(item => item.momentDate !== '2025-01-01'))
  cloud.queries.length = 0
  const { sameDay, sameDayStatus, ...summary } = await cloud.call('getMomentsStats', { ...period, recapSameDay: true })
  assert.deepEqual(summary, legacy)
  assert.equal(sameDayStatus, 'complete')
  assert.deepEqual(sameDay.map(({ date, a, b }) => [date, a.id, a.content, b.id, b.content]), [
    ['2025-01-01', '001-a', '🌙'.repeat(49), 'zzz-b', '两人 各写一条'],
  ])
  const reads = cloud.queries.filter(read => read.name === 'moments')
  assert.equal(readCount, 1)
  assert.deepEqual(reads.map(read => read.ids.length), [100, 6, 2])
  assert.ok(reads[0].ids.includes('001-a') && reads[1].ids.includes('zzz-b'))
  assert.deepEqual(reads[2].ids.sort(), ['001-a', 'zzz-b'])
  assert.equal((await cloud.call('getMomentsStats', { year: period.year, recapSameDay: true })).sameDay, undefined)
})

test('same-day text queries are bounded and distinguish errors, short reads and a complete empty result', async () => {
  const period = { year: 2025, month: 1 }
  const request = { ...period, recapSameDay: true }
  const pairs = days => Array.from({ length: days }, (_, index) => {
    const momentDate = `2025-01-${String(index + 1).padStart(2, '0')}`
    return ['A', 'B'].map(authorRole => samplePost(`${momentDate}-${authorRole}`, { momentDate, authorRole }))
  }).flat()

  const full = loadCloud(pairs(31), [], { momentOrderVersion: 3 })
  const fullResult = await full.call('getMomentsStats', request)
  assert.equal(fullResult.sameDayStatus, 'complete')
  assert.equal(fullResult.sameDay.length, 31)
  assert.equal(fullResult.sameDay[0].date, '2025-01-31')
  assert.equal(fullResult.sameDay.at(-1).date, '2025-01-01')
  assert.deepEqual(full.queries.filter(read => read.name === 'moments').map(read => read.limit), [100, 20, 20, 20, 2])

  for (const failure of ['throw', 'one missing']) {
    const rows = pairs(11)
    const cloud = loadCloud(rows, [], { momentOrderVersion: 3, failRead(name, data) {
      if (name !== 'moments') return
      if (data.length === 22 && failure === 'one missing') rows.shift()
      if (data.length === 2 && failure === 'throw') throw new Error('synthetic same-day text failure')
    } })
    const result = await cloud.call('getMomentsStats', request)
    const reads = cloud.queries.filter(read => read.name === 'moments')
    assert.deepEqual(reads.map(read => read.ids.length), [22, 20, failure === 'throw' ? 2 : 1])
    assert.equal(result.sameDayStatus, 'incomplete', failure)
    assert.equal(result.sameDay, undefined, failure)
    assert.equal(result.total, 22)
    assert.equal(result.countA, 11)
    assert.equal(result.countB, 11)
  }

  const single = loadCloud(pairs(1).slice(0, 1), [], { momentOrderVersion: 3 })
  const empty = await single.call('getMomentsStats', request)
  assert.equal(empty.sameDayStatus, 'complete')
  assert.deepEqual(empty.sameDay, [])
  assert.equal(empty.total, 1)
  assert.equal(single.queries.filter(read => read.name === 'moments').length, 1)
})

test('monthly recap retries an interrupted date backfill before reading month rows', async () => {
  const rows = Array.from({ length: 101 }, (_, index) => samplePost(`old-${String(index).padStart(3, '0')}`, {
    momentDate: null, createdAt: Date.parse('2024-12-31T16:00:00Z'),
  }))
  const lastId = rows.at(-1)._id
  let interrupt = true
  const cloud = loadCloud(rows, [], { momentOrderVersion: 1, sign: signing([]),
    failRead(name, data) {
      if (interrupt && name === 'moments' && data[0]?._id === lastId && !data[0].momentDate) {
        interrupt = false
        throw new Error('offline fixture: interrupted date backfill')
      }
    },
  })
  const period = { year: 2025, month: 1 }
  assert.equal((await cloud.invoke('getMomentsStats', period)).ok, false)
  assert.ok(rows.slice(0, 100).every(row => row.momentDate === '2025-01-01'))
  assert.equal(rows.at(-1).momentDate, null)
  assert.deepEqual(cloud.queries.map(read => read.ids.length), [100, 1])
  cloud.queries.length = 0
  const summary = await cloud.call('getMomentsStats', period)
  assert.equal(summary.total, 101)
  assert.deepEqual(cloud.queries.map(read => read.ids.length), [1, 100, 1])
  assert.deepEqual(cloud.queries[0].ids, [lastId])
  assert.equal(rows.at(-1).momentDate, '2025-01-01')
})

test('#101 map and collections return the same results with smaller payloads', async () => {
  const rows = Array.from({ length: 126 }, (_, index) => {
    const row = samplePost(String(index).padStart(3, '0'))
    const location = { ...row.location, addressComponent: { city: '杭州市', unused: 'x'.repeat(100) } }
    if (index % 3 === 0) { delete location.latitude; delete location.longitude }
    if (index % 5 === 0) row.kind = 'system'
    if (index % 11 === 0) row.momentDate = undefined
    return { ...row, location }
  })
  for (const action of ['listMapPlaces', 'listMomentCollections']) {
    const cloud = loadCloud(rows)
    const data = await cloud.call(action, { deferCoverUrls: true })
    const select = read => read.name === 'moments' && read.type === 'get'
    const after = measure(cloud.queries, select)
    const oldPages = [rows.slice(0, 100), rows.slice(100)]
    let before = { documents: rows.length, bytes: oldPages.reduce((total, page) => total + bytes(page), 0), calls: oldPages.length }
    if (baseline) {
      const legacy = loadCloud(rows, [], { sourceText: baseline })
      assert.deepEqual(data, await legacy.call(action, { deferCoverUrls: true }))
      before = measure(legacy.queries, select)
    }
    assert.equal(after.documents, rows.filter(row => row.kind === 'post' &&
      (action === 'listMomentCollections' || row.location.latitude !== undefined)).length)
    assert.ok(after.bytes < before.bytes)
    console.log(`  ${action}`)
    report(before, after)
  }
})

test('#102 database groups collapse historical rows and preserve their exact counts and precedence', async () => {
  const a = samplePost('a')
  const b = samplePost('b')
  const rows = [a, b, samplePost('zero')]
  const comments = Array.from({ length: 253 }, (_, index) => ({
    _id: `comment-${index}`, coupleId: 'space', momentId: index < 247 ? a._id : b._id,
  }))
  comments.push({ _id: 'other-space', coupleId: 'other', momentId: a._id })
  const like = (_id, momentId, extra) => ({ _id, coupleId: 'space', momentId, ...extra })
  const likes = Array.from({ length: 136 }, (_, index) => like(`legacy-${index}`, a._id, { openid: 'owner', role: 'B' }))
  likes.push(
    like('state-1', a._id, { openid: 'owner', liked: true }),
    like('state-2', a._id, { openid: 'owner', liked: false }),
    like('state-3', a._id, { role: 'A', liked: false }),
    like('state-4', a._id, { role: 'B', liked: 'legacy' }),
    like('state-5', a._id, { role: 'B', openid: 'former-member', liked: false }),
    like('state-6', b._id, { role: 'B', openid: '', liked: false }),
    like('state-7', b._id, { openid: 'partner', role: 'A', liked: true }),
    like('state-8', b._id, { openid: null, role: 'A' }),
  )
  const options = { likes, memberB: { openid: 'partner' }, sign: signing([]) }
  const cloud = loadCloud(rows, comments, { ...options, aggregate: aggregate() })
  const legacy = loadCloud(rows, comments, { ...options, sourceText: baseline || undefined })
  const after = await cloud.call('listMoments')
  assert.deepEqual(after, await legacy.call('listMoments'))
  assert.deepEqual(after.items.map(({ id, commentCount, likeCount, likedByMe }) => [id, commentCount, likeCount, likedByMe]), [
    ['zero', 0, 0, false], ['b', 6, 2, true], ['a', 247, 1, false],
  ])
  const select = read => read.name === 'moment_comments' || read.name === 'moment_likes'
  assert.ok(cloud.queries.filter(select).every(read => read.type === 'aggregate'))
  const beforeRead = measure(legacy.queries, select)
  const afterRead = measure(cloud.queries, select)
  assert.equal(afterRead.documents, 4)
  assert.ok(afterRead.documents < beforeRead.documents)
  assert.ok(afterRead.bytes < beforeRead.bytes)
  report(beforeRead, afterRead)

  const fallback = loadCloud(rows, comments, { ...options, aggregate: aggregate(['moment_comments', 'moment_likes']) })
  assert.deepEqual(await fallback.call('listMoments'), after)
  assert.equal(fallback.queries.filter(read => read.type === 'aggregateError').length, 2)
  assert.equal(measure(fallback.queries, select).documents, beforeRead.documents)

  const unavailable = loadCloud(rows, comments, {
    ...options, aggregate: aggregate(['moment_likes']),
    failRead: name => { if (name === 'moment_likes') throw new Error('offline fixture: detail read unavailable') },
  })
  const [item] = (await unavailable.call('listMoments')).items
  assert.equal(item.likesUnknown, true)
  assert.equal(Object.hasOwn(item, 'likeCount'), false)
})

const singleLikeMoment = post('m', 30, 121)
const singleLikeRow = (_id, fields) => ({ _id, coupleId: 'space', momentId: 'm', ...fields })
const unrelatedLikes = [
  singleLikeRow('state-ignored-space', { coupleId: 'other', role: 'B', liked: false }),
  singleLikeRow('state-ignored-moment', { momentId: 'other', role: 'B', liked: false }),
]
const historicalLikes = [
  ...Array.from({ length: 200 }, (_, index) => singleLikeRow(`legacy-${String(index).padStart(3, '0')}`, {
    role: 'B', ...(index % 2 === 0 ? { openid: 'owner' } : {}), createdAt: 1728720000000 + index,
  })),
  singleLikeRow('state-a9', { openid: 'owner', role: 'B', liked: false, createdAt: 2 }),
  singleLikeRow('state-a1', { openid: 'owner', role: 'B', liked: true, createdAt: 9 }),
  singleLikeRow('state-b1', { openid: '', role: 'B', liked: true, createdAt: 3 }),
  singleLikeRow('state-b9', { openid: 'former-member', role: 'B', liked: false, createdAt: 4 }),
  singleLikeRow('state-b4', { role: 'B', liked: 'legacy', createdAt: 5 }),
]

for (const { label, likes, data, before, after, fallback, pages } of [
  {
    label: 'no matching rows', likes: unrelatedLikes, data: { likedByA: false, likedByB: false, count: 0 },
    before: { calls: 1, documents: 0, bytes: 2 }, after: { calls: 1, documents: 0, bytes: 2 },
    fallback: { calls: 2, documents: 0, bytes: 2 }, pages: [0],
  },
  {
    label: 'two canonical rows',
    likes: [singleLikeRow('1', { openid: 'owner', liked: true, createdAt: 1 }),
      singleLikeRow('2', { openid: 'partner', liked: false, createdAt: 2 })],
    data: { likedByA: true, likedByB: false, count: 1 },
    before: { calls: 1, documents: 2, bytes: 184 }, after: { calls: 1, documents: 1, bytes: 107 },
    fallback: { calls: 2, documents: 2, bytes: 118 }, pages: [2],
  },
  {
    label: '205 historical rows', likes: [...historicalLikes, ...unrelatedLikes],
    data: { likedByA: false, likedByB: true, count: 1 },
    before: { calls: 3, documents: 205, bytes: 20635 }, after: { calls: 1, documents: 1, bytes: 230 },
    fallback: { calls: 4, documents: 205, bytes: 11470 }, pages: [100, 100, 5],
  },
]) {
  test(`round 158 getMomentLikes: ${label}`, async () => {
    const options = { likes, memberB: { openid: 'partner' } }
    const select = read => read.name === 'moment_likes'
    const cloud = loadCloud([singleLikeMoment], [], { ...options, aggregate: aggregate() })
    const degraded = loadCloud([singleLikeMoment], [], { ...options, aggregate: aggregate(['moment_likes']) })
    for (const fixture of [cloud, degraded]) {
      const result = await fixture.invoke('getMomentLikes', { momentId: singleLikeMoment._id })
      assert.deepEqual(structuredClone(result), { ok: true, data })
    }
    // The before figures were measured through the same entry point on the pre-change working tree.
    const currentReads = measure(cloud.queries, select)
    const fallbackReads = measure(degraded.queries, select)
    console.log(`  getMomentLikes ${label}: aggregate available`)
    report(before, currentReads)
    console.log('  aggregate unavailable (failed request included)')
    report(before, fallbackReads)
    assert.deepEqual(currentReads, after)
    assert.deepEqual(fallbackReads, fallback)
    assert.deepEqual(cloud.queries.filter(select).map(read => read.type), ['aggregate'])
    const [failedAggregate, ...detailPages] = degraded.queries.filter(select)
    assert.equal(failedAggregate.type, 'aggregateError')
    assert.deepEqual(detailPages.map(read => read.ids.length), pages)
    for (const page of detailPages) {
      assert.equal(page.type, 'get')
      assert.deepEqual(structuredClone(page.fields), { _id: true, momentId: true, openid: true, role: true, liked: true })
    }
  })
}

test('round 158 getMomentLikes: aggregate and fallback failure preserve the API error', async () => {
  const cloud = loadCloud([singleLikeMoment], [], {
    likes: historicalLikes, aggregate: aggregate(['moment_likes']),
    failRead(name) { if (name === 'moment_likes') throw new Error('offline fixture: likes unavailable') },
  })
  const result = await cloud.invoke('getMomentLikes', { momentId: singleLikeMoment._id })
  assert.deepEqual(structuredClone(result), { ok: false, error: 'offline fixture: likes unavailable' })
  assert.deepEqual(cloud.queries.map(read => read.type), ['aggregateError', 'get'])
})

test('#32 failed aggregate and scan return an unknown count through both cloud actions', async () => {
  const moments = [post('counted', 30, 121), post('empty', 30, 121)]
  const comments = [{ _id: 'c1', momentId: 'counted', coupleId: 'space' }]
  let failScan = true
  const cloud = loadCloud(moments, comments, {
    aggregate: aggregate(['moment_comments']),
    failRead(name) { if (failScan && name === 'moment_comments') throw new Error('scan unavailable') },
  })
  const options = { ids: ['counted', 'empty'] }
  const unknown = await cloud.call('getMomentInteractions', options)
  assert.deepEqual(unknown.map(item => item.commentCount), [null, null])
  assert.ok(unknown.every(item => item.likeCount === 0 && item.likedByMe === false))
  const { items } = await cloud.call('listMoments', { cursor: null })
  assert.ok(items.every(item => item.commentCount === null))
  assert.equal(cloud.queries.filter(q => q.name === 'moment_comments' && q.type === 'aggregateError').length, 2)
  assert.equal(cloud.queries.filter(q => q.name === 'moment_comments' && q.type === 'get').length, 2)
  failScan = false
  const known = await cloud.call('getMomentInteractions', options)
  assert.deepEqual(known.map(item => item.commentCount), [1, 0])
})

test('#103 old and opted-in cursor paths have identical boundaries and 3 versus 1 page counts', async () => {
  const rows = Array.from({ length: 45 }, (_, index) => samplePost(String(index).padStart(2, '0'), { images: [] }))
  const traverse = async (cloud, optedIn) => {
    const ids = []
    const totals = []
    let cursor = null
    do {
      const page = await cloud.call('listMoments', { limit: 20, cursor, ...(optedIn && cursor ? { includeTotal: false } : {}) })
      ids.push(...page.items.map(item => item.id))
      totals.push(page.total)
      assert.equal(page.hasMore, Boolean(page.nextCursor))
      cursor = page.nextCursor
    } while (cursor)
    return { ids, totals, count: cloud.queries.filter(read => read.name === 'moments' && read.type === 'count').length }
  }
  const options = { sign: signing([]), aggregate: aggregate() }
  const before = await traverse(loadCloud(rows, [], { ...options, sourceText: baseline || undefined }), false)
  const after = await traverse(loadCloud(rows, [], options), true)
  assert.deepEqual(after.ids, before.ids)
  assert.deepEqual(before.totals, [45, 45, 45])
  assert.deepEqual(after.totals, [45, undefined, undefined])
  assert.deepEqual([before.count, after.count], [3, 1])
  console.log(`  list count calls ${before.count} → ${after.count}`)
})

const timelineSigningBaseline = process.env.OURS_T167_BASELINE && readFileSync(process.env.OURS_T167_BASELINE, 'utf8')

function signedTimelineFiles(fileList, maxAge = 600) {
  return fileList.map(fileID => ({ fileID, status: 0, tempFileURL: signed(fileID), maxAge }))
}

test('第167轮：500 条时间线变版后仅重签替换图片，分页响应一致', async t => {
  let now = 0
  t.mock.method(performance, 'now', () => now)
  async function run(sourceText) {
    now = 0
    const rows = Array.from({ length: 500 }, (_, i) => post(`timeline-${i}`, 30, 121, {
      createdAt: 1728720000000 + i, images: [file(i)],
    }))
    const batches = []
    const cloud = loadCloud(rows, [], { sourceText, aggregate: aggregate(), async sign({ fileList }) {
      batches.push(Array.from(fileList))
      return { fileList: signedTimelineFiles(fileList) }
    } })
    async function traverse(limit, expectedTimelineVersion) {
      const pages = []
      let cursor = null
      do {
        const page = await cloud.call('listMoments', {
          cursor, limit, expectedTimelineVersion, ...(cursor ? { includeTotal: false } : {}),
        })
        assert.equal(page.hasMore, Boolean(page.nextCursor))
        assert.equal(page.total, cursor ? undefined : 500)
        pages.push(page)
        cursor = page.nextCursor
        expectedTimelineVersion = page.timelineVersion
      } while (cursor)
      assert.equal(pages.length, Math.ceil(500 / limit))
      assert.deepEqual(pages.flatMap(page => page.items.map(item => item.id)), rows.map(row => row._id).reverse())
      return pages
    }
    const coldPages = await traverse(20)
    const cold = batches.splice(0)
    const beforeConditional = cloud.queries.length
    const unchanged = await cloud.call('listMoments', { cursor: null, limit: 40, expectedTimelineVersion: 0 })
    assert.deepEqual(unchanged, { items: [], hasMore: false, timelineVersion: 0, timelineUnchanged: true })
    assert.equal(cloud.queries.length, beforeConditional)
    const sameVersion = batches.splice(0)
    now = 20_000
    const replacement = file('replacement')
    const replaced = rows[250]
    replaced.images = [replacement]
    cloud.setTimelineVersion(1)
    const changedPages = await traverse(40, 0)
    const changed = batches.splice(0)
    const items = changedPages.flatMap(page => page.items)
    assert.deepEqual(items.map(item => item.previewImages), rows.map(row => row.images.map(signed)).reverse())
    assert.deepEqual(items.find(item => item.id === replaced._id).images, [replacement])
    assert.ok(changedPages.every(page => page.timelineVersion === 1))
    return { pages: [coldPages, unchanged, changedPages], batches: [cold, sameVersion, changed] }
  }
  const before = timelineSigningBaseline && await run(timelineSigningBaseline)
  const after = await run()
  const counts = ({ batches }) => batches.map(stage => [stage.length, stage.flat().length])
  assert.deepEqual(counts(after), [[25, 500], [0, 0], [1, 1]])
  assert.deepEqual(after.batches[2], [[file('replacement')]])
  if (before) {
    assert.deepEqual(counts(before), [[25, 500], [0, 0], [13, 500]])
    assert.deepEqual(after.pages, before.pages)
  }
  const summary = result => counts(result).map(([batches, ids]) => `${batches} 批/${ids} ID`).join('、')
  console.log(`  冷读、同版、20 秒变版 ${before ? `${summary(before)} → ` : ''}${summary(after)}`)
})

test('第167轮：强刷读当前记录与互动，旧偏移协议、各空间和撤销仍独立', async () => {
  // Use the shared fixture's DB to change authorization in the same cloud instance.
  const sourceText = readFileSync(path.join(__dirname, '../cloudfunctions/ours/index.js'), 'utf8') + `
const timelineFixtureMain = exports.main
exports.main = event => {
  if (event.action !== 'fixtureWriteSpace') return timelineFixtureMain(event)
  const { id, method, data } = event.payload
  return db.collection('couples').doc(id)[method]({ data })
}`
  const shared = file('shared-preview')
  const original = file('original')
  const removed = file('removed')
  const rows = [
    post('kept', 30, 121, { content: 'before', images: [original], imagePreviews: [{ image: original, fileID: shared }] }),
    post('removed', 30, 121, { images: [removed] }),
    post('foreign', 30, 121, { coupleId: 'other-space', images: [shared] }),
  ]
  const comments = []
  const batches = []
  const cloud = loadCloud(rows, comments, { sourceText, aggregate: aggregate(), async sign({ fileList }) {
    batches.push(Array.from(fileList))
    return { fileList: signedTimelineFiles(fileList).map(item => ({
      ...item, tempFileURL: `${item.tempFileURL}?batch=${batches.length}`,
    })) }
  } })
  const first = await cloud.call('listMoments', { cursor: null })
  const kept = first.items.find(item => item.id === 'kept')
  assert.deepEqual(kept.images, [original])
  assert.deepEqual(kept.previewImages, [`${signed(shared)}?batch=1`])
  assert.deepEqual(kept.storedPreviewURLs, kept.previewImages)
  assert.deepEqual(kept.previewOriginals, { [kept.coverUrl]: original })
  assert.deepEqual(batches, [[removed, shared]])

  rows[0].content = 'after'
  rows.splice(1, 1)
  comments.push({ _id: 'new-comment', coupleId: 'space', momentId: 'kept' })
  cloud.setTimelineVersion(1)
  assert.deepEqual(await cloud.call('listMoments', { cursor: null }), {
    items: [{ ...kept, content: 'after', commentCount: 1 }], total: 1, hasMore: false, nextCursor: null, timelineVersion: 1,
  })
  assert.deepEqual(batches, [[removed, shared]])

  await cloud.invoke('fixtureWriteSpace', { id: 'other-space', method: 'set',
    data: { memberA: { openid: 'other-owner' }, momentOrderVersion: 3, momentTimeVersion: 1 } })
  const otherPage = { coupleId: 'other-space', cursor: null }
  assert.equal((await cloud.invoke('listMoments', otherPage)).ok, false)
  const other = await cloud.invokeAs('other-owner', 'listMoments', otherPage)
  assert.equal(other.ok, true, other.error)
  assert.equal(other.data.items[0].coverUrl, `${signed(shared)}?batch=2`)
  await cloud.invoke('fixtureWriteSpace', { id: 'other-space', method: 'update', data: { status: 'revoked' } })
  const revoked = await cloud.invokeAs('other-owner', 'listMoments', { ...otherPage, expectedTimelineVersion: 0 })
  assert.equal(revoked.ok, false)
  assert.match(revoked.error, /空间已被暂停使用/)
  assert.deepEqual(batches, [[removed, shared], [shared]])

  // Older clients still get fresh signatures and the offset response shape.
  const old = await cloud.call('listMoments', { skip: 0, limit: 20 })
  assert.deepEqual(Object.keys(old).sort(), ['hasMore', 'items', 'total'])
  assert.equal(old.items[0].coverUrl, `${signed(shared)}?batch=3`)
  assert.deepEqual(old.items[0].previewOriginals, { [old.items[0].coverUrl]: original })
  assert.deepEqual(batches, [[removed, shared], [shared], [shared]])
})

test('第167轮：本地期限不续期，SDK 短有效期缩短复用窗口', async t => {
  let now = 0
  t.mock.method(performance, 'now', () => now)
  const ids = [file('long'), file('short')]
  const batches = []
  const cloud = loadCloud([post('images', 30, 121, { images: ids })], [], { async sign({ fileList }) {
    batches.push(Array.from(fileList))
    return { fileList: signedTimelineFiles(fileList).map(item => ({
      ...item, maxAge: item.fileID === ids[1] ? 32 : item.maxAge,
    })) }
  } })
  const payload = { cursor: null }
  const first = await cloud.call('listMoments', payload)
  for (now of [1999, 2000, 29999, 30000]) assert.deepEqual(await cloud.call('listMoments', payload), first)
  assert.deepEqual(batches, [ids, [ids[1]], [ids[1]], [ids[0]]])
})

test('第167轮：缓存最多保留 1024 个签名', async t => {
  t.mock.method(performance, 'now', () => 0)
  const files = Array.from({ length: 1025 }, (_, i) => file(`bounded-${i}`))
  const rows = Array.from({ length: 114 }, (_, i) => post(`bounded-${i}`, 30, 121, {
    createdAt: 1728720000000 - i, images: files.slice(i * 9, i * 9 + 9),
  }))
  const batches = []
  const cloud = loadCloud(rows, [], { aggregate: aggregate(), async sign({ fileList }) {
    batches.push(Array.from(fileList))
    return { fileList: signedTimelineFiles(fileList) }
  } })
  let cursor = null
  do {
    const page = await cloud.call('listMoments', { cursor, limit: 50 })
    cursor = page.nextCursor
  } while (cursor)
  assert.deepEqual(batches.splice(0).flat(), files)
  const page = await cloud.call('listMoments', { cursor: null, limit: 1 })
  assert.deepEqual(page.items[0].previewImages, files.slice(0, 9).map(signed))
  assert.deepEqual(batches, [[files[0]]])
})

test('第167轮：并发签名乱序返回时保留后发请求的签名', async t => {
  let now = 0
  t.mock.method(performance, 'now', () => now)
  const id = file('concurrent')
  const pending = []
  const cloud = loadCloud([post('concurrent', 30, 121, { images: [id] })], [], {
    sign: ({ fileList }) => new Promise(resolve => pending.push(token => resolve({
      fileList: signedTimelineFiles(fileList).map(item => ({ ...item, tempFileURL: `${item.tempFileURL}?token=${token}` })),
    }))),
  })
  const payload = { cursor: null }
  const first = cloud.call('listMoments', payload)
  await delay(0)
  assert.equal(pending.length, 1)
  now = 1
  const second = cloud.call('listMoments', payload)
  await delay(0)
  assert.equal(pending.length, 2)
  pending[1]('second')
  assert.equal((await second).items[0].coverUrl, `${signed(id)}?token=second`)
  pending[0]('first')
  assert.equal((await first).items[0].coverUrl, `${signed(id)}?token=first`)
  assert.equal((await cloud.call('listMoments', payload)).items[0].coverUrl, `${signed(id)}?token=second`)
})

test('第167轮：失败、无效及超时后返回的签名均不复用', async t => {
  const preview = file('preview')
  const original = file('fallback')
  const row = post('preview', 30, 121, { images: [original], imagePreviews: [{ image: original, fileID: preview }] })
  let finishLate
  const attempts = [
    () => { throw new Error('offline fixture: signing unavailable') },
    () => ({ fileList: [{ ...signedTimelineFiles([preview])[0], status: -1 }, ...signedTimelineFiles([original])] }),
    () => ({ fileList: [{ ...signedTimelineFiles([preview])[0], tempFileURL: 'invalid URL' }] }),
    () => ({ fileList: [{ ...signedTimelineFiles([preview])[0], maxAge: undefined }] }),
    () => new Promise(resolve => { finishLate = resolve }),
    () => ({ fileList: signedTimelineFiles([preview]) }),
  ]
  let now = 0
  t.mock.method(performance, 'now', () => now)
  const cloud = loadCloud([row], [], { async sign({ fileList }) {
    assert.deepEqual(Array.from(fileList), [preview])
    assert.ok(attempts.length, 'a valid signature should now be reused')
    return attempts.shift()()
  } })
  const payload = { cursor: null }
  async function assertFallback(page) {
    const [item] = (await page).items
    assert.deepEqual(item.previewImages, [original])
    assert.deepEqual(item.previewOriginals, { [original]: original })
    assert.equal(item.storedPreviewURLs, undefined)
  }
  await assertFallback(cloud.call('listMoments', payload))
  await assertFallback(cloud.call('listMoments', payload))
  assert.equal((await cloud.call('listMoments', payload)).items[0].coverUrl, 'invalid URL')
  assert.equal((await cloud.call('listMoments', payload)).items[0].coverUrl, signed(preview))
  const pending = cloud.call('listMoments', payload)
  await delay(0)
  assert.equal(typeof finishLate, 'function')
  now = 3000
  await assertFallback(pending)
  finishLate({ fileList: signedTimelineFiles([preview]) })
  await delay(0)
  const signedPage = await cloud.call('listMoments', payload)
  assert.equal(attempts.length, 0)
  assert.equal(signedPage.items[0].coverUrl, signed(preview))
  assert.deepEqual(await cloud.call('listMoments', payload), signedPage)
})

test('a 40-item timeline refresh overlaps the two interaction batches', async () => {
  const rows = Array.from({ length: 45 }, (_, index) => samplePost(String(index).padStart(2, '0')))
  const comments = rows.map(({ _id }) => ({ _id: `comment-${_id}`, coupleId: 'space', momentId: _id }))
  const likes = rows.map(({ _id }) => ({ _id: `like-${_id}`, coupleId: 'space', momentId: _id, role: 'A' }))
  const latencyMs = 40
  const delayedAggregate = aggregate()
  const create = delayedAggregate.create
  let activeReads = 0
  let peakReads = 0
  delayedAggregate.create = (name, ...args) => {
    const pipeline = create(name, ...args)
    const end = pipeline.end.bind(pipeline)
    pipeline.end = async () => {
      activeReads++
      peakReads = Math.max(peakReads, activeReads)
      try {
        await delay(latencyMs)
        return await end()
      } finally {
        activeReads--
      }
    }
    return pipeline
  }
  const options = { sign: signing([]), likes, aggregate: delayedAggregate }
  const elapsed = []
  let reads
  let page
  const payload = { limit: 40, cursor: null }
  for (let run = 0; run < 5; run++) {
    const cloud = loadCloud(rows, comments, options)
    const start = performance.now()
    page = await cloud.call('listMoments', payload)
    elapsed.push(performance.now() - start)
    reads = measure(cloud.queries, read => read.name !== 'couples')
  }
  const expected = await loadCloud(rows, comments, { ...options, aggregate: aggregate() }).call('listMoments', payload)
  assert.deepEqual(page, expected)
  assert.equal(page.total, 45)
  assert.deepEqual(page.nextCursor, { momentDate: rows[5].momentDate, createdAt: rows[5].createdAt, id: '05' })
  assert.deepEqual(page.items.map(item => [item.id, item.commentCount, item.likeCount, item.likedByMe]),
    rows.slice(5).reverse().map(({ _id }) => [_id, 1, 1, true]))
  const responseHash = createHash('sha256').update(JSON.stringify(page)).digest('hex')
  elapsed.sort((a, b) => a - b)
  console.log(`  40-item refresh: ${reads.calls} calls, ${reads.documents} rows, ${reads.bytes} bytes, ` +
    `${peakReads} concurrent interaction reads, median ${elapsed[2].toFixed(1)} ms, response SHA-256 ${responseHash}`)
  assert.equal(reads.calls, 6)
  assert.equal(reads.documents, 121)
  assert.equal(peakReads, 4)

  peakReads = 0
  const largest = loadCloud(rows, comments, options)
  const fullPage = await largest.call('listMoments', { ...payload, limit: 50 })
  assert.deepEqual(fullPage.items.slice(0, 40), page.items)
  assert.deepEqual(fullPage.items.slice(40).map(item => item.id), ['04', '03', '02', '01', '00'])
  assert.equal(fullPage.nextCursor, null)
  assert.equal(measure(largest.queries, read => read.name !== 'couples').calls, 8)
  assert.equal(peakReads, 4)

  const unavailable = loadCloud(rows, comments, {
    ...options, aggregate: aggregate(['moment_likes']),
    failRead: (name, matching) => {
      if (name === 'moment_likes' && matching.some(row => row.momentId === '44')) throw new Error('fixture: first batch unavailable')
    },
  })
  const degraded = await unavailable.call('listMoments', payload)
  assert.deepEqual(degraded, {
    ...page,
    items: page.items.map((item, index) => {
      if (index >= 20) return item
      const { likeCount, likedByMe, ...remaining } = item
      return { ...remaining, likesUnknown: true }
    }),
  })
})

test('cross-date search keeps 40-item page order and independent interaction fallbacks', async () => {
  const rows = Array.from({ length: 45 }, (_, index) => post(String(index).padStart(2, '0'), 30, 121, {
    content: '节日', momentDate: index < 23 ? '2024-12-31' : '2025-01-01',
  }))
  const comments = rows.map(({ _id }) => ({ _id: `comment-${_id}`, coupleId: 'space', momentId: _id }))
  const likes = rows.flatMap(({ _id }) => ['first', 'duplicate'].map(prefix => ({
    _id: `${prefix}-${_id}`, coupleId: 'space', momentId: _id, role: 'A',
  })))
  const payload = { keyword: '节日', limit: 40, cursor: null }
  const cloud = loadCloud(rows, comments, { likes, aggregate: aggregate() })
  const first = await cloud.call('searchMoments', payload)
  const next = await cloud.call('searchMoments', { ...payload, cursor: first.nextCursor })
  assert.equal(first.items.length, 40)
  assert.equal(first.total, 45)
  assert.equal(first.items[21].momentDate, '2025-01-01')
  assert.equal(first.items[22].momentDate, '2024-12-31')
  assert.deepEqual([...first.items, ...next.items].map(item => [item.id, item.commentCount, item.likeCount]),
    [...rows].reverse().map(({ _id }) => [_id, 1, 1]))
  assert.equal(next.hasMore, false)

  for (const collection of ['moment_comments', 'moment_likes']) {
    const fallback = loadCloud(rows, comments, { likes, aggregate: aggregate([collection]) })
    assert.deepEqual(await fallback.call('searchMoments', payload), first)
    const reads = fallback.queries.filter(read => read.name.startsWith('moment_'))
    assert.equal(reads.filter(read => read.name === collection && read.type === 'get').length, 2)
    assert.ok(reads.filter(read => read.name !== collection).every(read => read.type === 'aggregate'))
  }
})

function loadSearchClient(callFunction) {
  const ts = require('typescript')
  const root = path.join(__dirname, '../miniprogram')
  const context = vm.createContext({ wx: { cloud: { callFunction } }, setTimeout, clearTimeout })
  const modules = new Map(Object.entries({
    'services/session': { coupleId: () => 'space' },
    'services/upload-cleanup': {},
    'utils/cloud-url-cache': {},
  }))
  function load(name) {
    if (modules.has(name)) return modules.get(name)
    const { outputText } = ts.transpileModule(readFileSync(path.join(root, `${name}.ts`), 'utf8'), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
    })
    const exports = {}
    modules.set(name, exports)
    const evaluate = vm.runInContext(`(function(require, exports) {${outputText}\n})`, context, { filename: name })
    evaluate(id => load(path.posix.join(path.posix.dirname(name), id)), exports)
    return exports
  }
  return {
    listMomentsPage: load('services/store').listMomentsPage,
    buildTimelineRows: load('utils/moments-timeline').buildTimelineRows,
  }
}

test('第164轮：搜索三页回包投影保留游标、媒体和旧协议', async () => {
  const keyword = '周末 [A]'
  const missingPreview = file('24-small-0')
  const time = Date.parse('2024-12-08T13:20:00+08:00')
  const rows = Array.from({ length: 45 }, (_, index) => {
    const id = String(index).padStart(2, '0')
    const media = index % 6
    const images = media < 3 ? Array.from({ length: 9 }, (_, i) => file(`${id}-image-${i}`)) : []
    const momentDate = index >= 30 ? '2024-12-08' : '2024-11-24'
    return post(id, 30, 121, {
      content: `${keyword} ${'到河边散步，沿路拍了树和晚霞。🌳'.repeat(2)} ${id}`,
      momentDate, createdAt: index ? time + Math.floor(index / 3) * 1000 : null,
      ...(index === 0 ? { time, sortAt: Date.parse(`${momentDate}T13:20:00+08:00`) } : {}),
      tag: 'travel', authorRole: index % 2 ? 'B' : 'A', authorOpenid: index % 2 ? 'partner' : 'owner',
      images,
      ...(images.length ? { imagePreviews: images.slice(0, media === 2 ? 3 : 9)
        .map((image, i) => ({ image, fileID: file(`${id}-small-${i}`) })) } : {}),
      livePhotos: media === 3 ? [{ cover: file(`${id}-live-cover`), video: file(`${id}-live`), duration: 3 }] : [],
      videos: media === 4 ? [file(`${id}-video`)] : [],
      videoCover: media === 4 ? file(`${id}-video-cover`) : '',
      voices: media === 5 ? [{ fileID: file(`${id}-voice`), duration: 8 }] : [],
      systemKind: null, locationKey: '30.0000,121.0000', hasImage: media <= 3,
      hasLivePhoto: media === 3, hasVoice: media === 5,
      mediaItems: images.length || 1, mediaBytes: 524288 * (images.length || 1),
      editVersions: { content: time, images: time, location: time, videos: time, voices: time, livePhotos: time },
    })
  })
  const expectedIds = [...rows].reverse().map(row => row._id)
  const projection = Object.fromEntries(('_id kind momentDate createdAt time sortAt content authorRole tag location ' +
    'images imagePreviews livePhotos videoCover videos voices').split(' ').map(key => [key, true]))
  const replyFields = new Set([...Object.keys(projection), 'id', 'commentCount', 'likeCount', 'likedByMe',
    'coverUrl', 'previewImages', 'storedPreviewURLs', 'previewOriginals'])
  replyFields.delete('_id')
  replyFields.delete('imagePreviews')
  const projectedPage = page => ({ ...page, items: page.items.map(item =>
    Object.fromEntries(Object.entries(item).filter(([key]) => replyFields.has(key)))) })

  async function traverse({ sourceText, legacyClient = false } = {}) {
    const signedFiles = []
    const cloud = loadCloudFixture(structuredClone(rows), [{ _id: 'comment', coupleId: 'space', momentId: '42' }], {
      sourceText, aggregate: aggregate(), momentQueryVersion: 1, sign: signing(signedFiles, missingPreview),
      likes: [{ _id: 'like', coupleId: 'space', momentId: '42', role: 'A' }],
      onMomentDocRead: id => assert.fail(`unexpected moment document read: ${id}`),
    })
    cloud.setTimelineVersion(7)
    const requests = []
    const { listMomentsPage, buildTimelineRows } = loadSearchClient(async ({ name, data: { action, payload } }) => {
      assert.equal(name, 'ours')
      const request = structuredClone(payload)
      if (legacyClient) delete request.searchListProjection
      const reply = structuredClone(await cloud.invoke(action, request))
      assert.equal(reply.ok, true, reply.error)
      requests.push({ action, request, reply })
      return { result: reply }
    })
    let skip = 0
    let previousMonth = ''
    let page
    const milestoneDates = new Set()
    const pages = []
    for (const size of [20, 20, 5]) {
      const before = cloud.queries.length
      page = await listMomentsPage({ keyword: ` ${keyword} `, limit: 20, skip, cursor: page?.nextCursor ?? null,
        knownTotal: page?.total, expectedTimelineVersion: page?.timelineVersion })
      const { action, request, reply } = requests.at(-1)
      const reads = cloud.queries.slice(before)
      const momentReads = reads.filter(read => read.name === 'moments' && read.type === 'get')
      assert.equal(momentReads.length, 1)
      assert.equal(action, 'searchMoments')
      assert.equal(request.keyword, keyword)
      assert.equal(page.total, rows.length)
      assert.deepEqual(page.items.map(item => item.id), expectedIds.slice(skip, skip + size))
      assert.equal(page.hasMore, skip + size < rows.length)
      const last = rows.find(row => row._id === page.items.at(-1).id)
      assert.deepEqual(page.nextCursor, page.hasMore ? { momentDate: last.momentDate, createdAt: last.createdAt, id: last._id } : null)
      pages.push({ request, reply, momentRead: momentReads[0], reads: reads.map(({ name, type }) => `${name}.${type}`).sort(),
        rendered: structuredClone(buildTimelineRows(page.items, null, skip, 'A', '2020-01-01', previousMonth, milestoneDates)) })
      const [year, month] = last.momentDate.split('-')
      previousMonth = `${year}-${Number(month)}`
      skip += size
    }
    return { pages, signedFiles, cloud, listMomentsPage, requests }
  }

  const legacy = await traverse({ legacyClient: true })
  const current = await traverse()
  const oldCloud = baseline && await traverse({ sourceText: baseline })
  const metrics = ({ pages }) => [pages.reduce((sum, page) => sum + page.momentRead.bytes, 0),
    pages.reduce((sum, page) => sum + bytes(page.reply), 0), pages.reduce((sum, page) => sum + page.reads.length, 0)]
  const [oldRows, oldReply, oldReads] = metrics(legacy)
  const [newRows, newReply, newReads] = metrics(current)
  for (const [index, page] of current.pages.entries()) {
    const before = legacy.pages[index]
    console.log(`  搜索第 ${index + 1} 页：moments.get ${before.momentRead.bytes} → ${page.momentRead.bytes} B，` +
      `云回包 ${bytes(before.reply)} → ${bytes(page.reply)} B，查询 ${before.reads.length} → ${page.reads.length} 次`)
    assert.deepEqual(page.momentRead.ids, before.momentRead.ids)
    assert.deepEqual(page.reads, before.reads)
    assert.deepEqual(page.rendered, before.rendered)
    assert.deepEqual(page.reply.data.nextCursor, before.reply.data.nextCursor)
    if (oldCloud) assert.deepEqual(oldCloud.pages[index].reply, before.reply)
  }
  console.log(`  搜索三页合计：moments.get ${oldRows} → ${newRows} B，云回包 ${oldReply} → ${newReply} B，查询 ${oldReads} → ${newReads} 次`)
  assert.ok(newRows < oldRows && newReply < oldReply, 'search projection should reduce database rows and cloud reply bytes')
  assert.deepEqual(current.signedFiles, legacy.signedFiles)
  assert.equal(newReads, 10)
  for (const [index, { request, reply, momentRead }] of current.pages.entries()) {
    const before = legacy.pages[index]
    assert.equal(request.searchListProjection, true)
    if (oldCloud) assert.equal(oldCloud.pages[index].request.searchListProjection, true)
    assert.equal(request.includeTotal, index ? false : undefined)
    assert.deepEqual(structuredClone(momentRead.fields), projection)
    assert.ok(momentRead.bytes < before.momentRead.bytes)
    assert.ok(bytes(reply) < bytes(before.reply))
    assert.deepEqual(reply.data, projectedPage(before.reply.data))
  }

  const scenes = new Map(current.pages.flatMap(page => page.rendered)
    .filter(row => row.type === 'moment').map(row => [row.key, row.scene]))
  const nine = scenes.get('42')
  assert.deepEqual(nine.previewImages, rows[42].imagePreviews.map(({ fileID }) => signed(fileID)))
  assert.equal(nine.layout, 'reel')
  assert.deepEqual([nine.commentCount, nine.likeCount, nine.likedByMe], [1, 1, true])
  assert.equal(scenes.get('44').previewImages[3], signed(rows[44].images[3]))
  const fallback = scenes.get('24')
  const original = rows[24].images[0]
  const secondThumb = signed(rows[24].imagePreviews[1].fileID)
  assert.deepEqual(fallback.previewImages.slice(0, 2), [original, secondThumb])
  assert.equal(fallback.coverUrl, original)
  assert.equal(fallback.previewOriginals[original], original)
  assert.equal(fallback.previewOriginals[secondThumb], rows[24].images[1])
  assert.equal(fallback.storedPreviews[original], undefined)
  assert.equal(fallback.storedPreviews[secondThumb], true)
  assert.equal(scenes.get('39').hasLive, true)
  assert.equal(scenes.get('39').coverUrl, signed(rows[39].livePhotos[0].cover))
  assert.equal(scenes.get('40').hasVideoCover, true)
  assert.equal(scenes.get('40').coverUrl, signed(rows[40].videoCover))
  assert.deepEqual([scenes.get('41').hasVoice, scenes.get('41').voiceDuration], [true, 8])

  const offset = await current.listMomentsPage({ keyword, mediaFilter: 'live', limit: 3, skip: 2 })
  const { request: offsetRequest } = current.requests.at(-1)
  const unprojected = await current.cloud.call('searchMoments', { ...offsetRequest, searchListProjection: 'true' })
  assert.equal(offsetRequest.searchListProjection, true)
  assert.equal(Object.hasOwn(offset, 'nextCursor'), false)
  assert.deepEqual(offset.items.map(item => item.id), ['27', '21', '15'])
  assert.deepEqual(structuredClone(offset), projectedPage(unprojected))
  const ordinary = await current.listMomentsPage({ cursor: null, limit: 1 })
  const { action, request } = current.requests.at(-1)
  assert.equal(action, 'listMoments')
  assert.equal(Object.hasOwn(request, 'searchListProjection'), false)
  assert.ok(ordinary.items[0].imagePreviews.length > 0)
  const { cachedDate, ...ordinaryWireFields } = structuredClone(ordinary)
  assert.match(cachedDate, /^\d{4}-\d{2}-\d{2}$/)
  assert.deepEqual(await current.cloud.call(action, { ...request, searchListProjection: true }), ordinaryWireFields)
})

function recapPosts(month, count, firstSixTextOnly = false) {
  return Array.from({ length: count }, (_, index) => {
    const id = `m${month}-${String(index).padStart(3, '0')}`
    const day = 18 - Math.floor(index / 3)
    const momentDate = `2026-${month}-${String(day).padStart(2, '0')}`
    const media = (key, ext = 'jpg') => `cloud://fixture/${id}-${key}.${ext}`
    const images = index % 3 === 0 && (!firstSixTextOnly || index >= 6)
      ? [0, 1, 2].map(i => media(`img-${i}`)) : []
    const livePhotos = !firstSixTextOnly && index % 3 === 1
      ? [{ cover: media('live-0'), video: media('live-0', 'mp4'), duration: 3 }] : []
    const videos = !firstSixTextOnly && index % 3 === 2 ? [media('video-0', 'mp4')] : []
    return samplePost(id, {
      momentDate, createdAt: Date.parse(`${momentDate}T12:00:00+08:00`) - index,
      content: `第${index + 1}段回忆。${'去公园散步，然后一起回家。🌳'.repeat(10)}`,
      authorRole: index % 2 === 0 ? 'A' : 'B', authorOpenid: index % 2 === 0 ? 'owner' : 'partner',
      images, imagePreviews: images.map((image, i) => ({ image, fileID: media(`small-${i}-0`) })),
      livePhotos, videos, videoCover: videos.length ? media('video-cover-0') : '',
      voices: !firstSixTextOnly && index % 4 === 0 ? [{ fileID: media('voice-0', 'aac'), duration: 12 }] : [],
      hasImage: Boolean(images.length || livePhotos.length), hasLivePhoto: Boolean(livePhotos.length),
      hasVoice: !firstSixTextOnly && index % 4 === 0,
      locationKey: '30.0000,121.0000', tag: index % 3 ? 'daily' : 'travel',
    })
  })
}

function recapCloudFixture({ firstSixTextOnly = false, failInteractions = false } = {}) {
  const rows = [...recapPosts(10, 8), ...recapPosts(11, 24, firstSixTextOnly)]
  const comments = rows.flatMap(({ _id: momentId }) => [0, 1].map(index => ({
    _id: `${momentId}-comment-${index}`, momentId, coupleId: 'space', content: '留言',
  })))
  const likes = rows.flatMap(({ _id: momentId }) => ['owner', 'partner'].map(openid => ({
    _id: `${momentId}-${openid}`, momentId, coupleId: 'space', openid, liked: true,
  })))
  const signedFiles = []
  const cloud = loadCloud(rows, comments, {
    likes, memberB: { openid: 'partner' }, momentQueryVersion: 1,
    aggregate: aggregate(failInteractions ? ['moment_comments', 'moment_likes'] : []),
    async sign({ fileList }) {
      signedFiles.push(...fileList)
      return { fileList: fileList.map(fileID => ({ fileID, status: 0,
        tempFileURL: `${signed(fileID)}?token=${'x'.repeat(64)}` })) }
    },
  })
  cloud.setTimelineVersion(7)
  return { ...cloud, signedFiles }
}

test('T2:B1 photo album keeps original references and cursor without batch signing', async () => {
  const cloud = recapCloudFixture()
  const request = { year: 2026, month: 11, tag: 'travel', mediaFilter: 'image', photoAlbum: true, limit: 2 }
  const first = await cloud.invoke('listMoments', { ...request, cursor: null })
  assert.equal(first.ok, true, first.error)
  assert.equal(first.data.total, 8)
  assert.equal(first.data.hasMore, true)
  assert.equal(first.data.timelineVersion, 7)
  assert.deepEqual(first.data.items.map(item => item.images.length), [3, 3])
  assert.ok(first.data.items[0].imagePreviews[2].fileID.startsWith('cloud://'))
  const second = await cloud.invoke('listMoments', {
    ...request, cursor: first.data.nextCursor, expectedTimelineVersion: 7, includeTotal: false,
  })
  assert.equal(second.ok, true, second.error)
  assert.equal(second.data.items.length, 2)
  assert.ok(!('total' in second.data))
  assert.ok(second.data.items.every(item => !first.data.items.some(previous => previous.id === item.id)))
  const place = await cloud.invoke('listMoments', { ...request, tag: '', locationKey: '30.0000,121.0000', cursor: null })
  assert.equal(place.ok, true, place.error)
  assert.equal(place.data.total, 16)
  assert.equal(place.data.items[1].livePhotos.length, 1)
  assert.equal(place.data.items.some(item => item.videoCover), false)
  assert.deepEqual(cloud.signedFiles, [])
})

const recapNovember = { year: 2026, month: 11, limit: 6, cursor: null }
function withoutInteractions(page) {
  return { ...page, items: page.items.map(({ commentCount, likeCount, likedByMe, ...item }) => item) }
}

async function readRecapMonth(cloud, month, recapPreview, firstScreen = false) {
  const payload = { ...recapNovember, month }
  if (recapPreview) payload.recapPreview = true
  const stats = cloud.invoke('getMomentsStats', {
    year: payload.year, month, recapPrepareSameDay: true, ...(firstScreen ? { recapSameDay: true } : {}),
  })
  const page = cloud.invoke('listMoments', payload)
  return Promise.all([stats, page])
}

test('第160轮：常规回顾与相邻月预热省去互动读取，原有回忆数据和签名一致', async () => {
  async function run(recapPreview) {
    const fixture = recapCloudFixture()
    const { queries, signedFiles } = fixture
    const result = (responses, start, signedStart) => {
      for (const response of responses) assert.equal(response.ok, true, response.error)
      const reads = queries.slice(start)
      return { responses: structuredClone(responses), reads: measure(reads, () => true),
        interactions: measure(reads, read => read.name === 'moment_comments' || read.name === 'moment_likes'),
        responseBytes: responses.reduce((sum, response) => sum + bytes(response), 0), signedFiles: signedFiles.slice(signedStart) }
    }
    const [years, month] = await Promise.all([
      fixture.invoke('getMomentsStats', { recapOldestYear: true }), readRecapMonth(fixture, 11, recapPreview, true),
    ])
    const first = result([years, ...month], 0, 0)
    const readStart = queries.length
    const signedStart = signedFiles.length
    const neighbors = result((await Promise.all([10, 12].map(month => readRecapMonth(fixture, month, recapPreview)))).flat(),
      readStart, signedStart)
    const timeline = await fixture.call('listMoments', { ...recapNovember, limit: 20 })
    assert.equal(timeline.total, 24)
    assert.equal(timeline.items.length, 20)
    assert.ok(timeline.items.every(item => item.commentCount === 2 && item.likeCount === 2 && item.likedByMe))
    return { first, neighbors, timeline }
  }
  const before = await run(false)
  const after = await run(true)
  assert.deepEqual(after.timeline, before.timeline)
  for (const [stage, calls, reads] of [['first', 3, 7], ['neighbors', 4, 8]]) {
    const normal = before[stage]
    const recap = after[stage]
    assert.equal(normal.responses.length, calls)
    assert.deepEqual(recap.responses, normal.responses.map(response => response.data.items ? {
      ...response, data: withoutInteractions(response.data),
    } : response))
    assert.deepEqual(recap.signedFiles, normal.signedFiles)
    assert.equal(normal.reads.calls, reads)
    assert.deepEqual(normal.interactions, { calls: 2, documents: 12, bytes: 908 })
    assert.deepEqual(recap.interactions, { calls: 0, documents: 0, bytes: 0 })
    assert.deepEqual(recap.reads, { calls: reads - 2, documents: normal.reads.documents - 12, bytes: normal.reads.bytes - 908 })
    assert.equal(normal.responseBytes - recap.responseBytes, 288)
    console.log(`  ${stage}: ${calls} cloud calls, ${reads} → ${recap.reads.calls} database queries excluding space reads, ` +
      `${normal.responseBytes} → ${recap.responseBytes} response bytes`)
  }
})

test('第160轮：回顾空月与照片补读保持版本和封面，互动聚合失败也无需回退', async () => {
  const normal = recapCloudFixture({ firstSixTextOnly: true, failInteractions: true })
  const recap = recapCloudFixture({ firstSixTextOnly: true, failInteractions: true })
  for (const payload of [recapNovember, { ...recapNovember, limit: 1, mediaFilter: 'image' }, { ...recapNovember, month: 12 }]) {
    const listed = await normal.call('listMoments', payload)
    const preview = await recap.call('listMoments', { ...payload, recapPreview: true })
    assert.deepEqual(preview, withoutInteractions(listed))
    assert.equal(preview.timelineVersion, 7)
    if (payload.mediaFilter) assert.equal(preview.items[0].id, 'm11-006')
    if (payload.month === 12) assert.deepEqual([preview.total, preview.items.length], [0, 0])
  }
  assert.deepEqual(recap.signedFiles, normal.signedFiles)
  assert.equal(normal.queries.filter(read => read.type === 'aggregateError').length, 4)
  assert.ok(recap.queries.every(read => read.name === 'moments'))
})

test('第160轮：普通、旧客户端、后续页和搜索仍读取互动', async () => {
  const cloud = recapCloudFixture()
  const ordinary = await cloud.call('listMoments', recapNovember)
  const cases = [
    ['listMoments', { ...recapNovember, recapPreview: false }],
    ['listMoments', { ...recapNovember, recapPreview: 'true' }],
    ['listMoments', { ...recapNovember, cursor: undefined }],
    ['listMoments', { ...recapNovember, cursor: ordinary.nextCursor, recapPreview: true }],
    ['listMoments', { ...recapNovember, month: undefined, recapPreview: true }],
    ['searchMoments', { ...recapNovember, keyword: '回忆', recapPreview: true }],
  ]
  for (const [action, payload] of cases) {
    const before = cloud.queries.length
    const page = await cloud.call(action, payload)
    assert.ok(page.items.length > 0)
    assert.ok(page.items.every(item => item.commentCount === 2 && item.likeCount === 2 && item.likedByMe))
    assert.deepEqual(cloud.queries.slice(before).filter(read => read.type === 'aggregate').map(read => read.name).sort(),
      ['moment_comments', 'moment_likes'])
  }
  if (previousSource) {
    const row = samplePost('old-cloud')
    const legacy = loadCloud([row], [{ _id: 'comment', momentId: row._id, coupleId: 'space' }], {
      sourceText: previousSource, sign: signing([]),
      likes: [{ _id: 'like', momentId: row._id, coupleId: 'space', role: 'A' }],
    })
    const payload = { year: 2024, month: 10, cursor: null, limit: 6 }
    const ordinary = await legacy.call('listMoments', payload)
    assert.equal(ordinary.items[0].commentCount, 1)
    assert.equal(ordinary.items[0].likeCount, 1)
    assert.deepEqual(await legacy.call('listMoments', { ...payload, recapPreview: true }), ordinary)
  }
})

test('#104 five nine-image memories sign five covers, and the old timeline still gets all 45 previews', async () => {
  const content = '家庭👩‍👩‍👧‍👦公园🌳'.repeat(24)
  const rows = Array.from({ length: 7 }, (_, index) => samplePost(`m${index}`, { content }))
  const previewSigning = []
  const timelineSigning = []
  const oldCloud = loadCloud(rows, [], { sign: signing(timelineSigning), sourceText: previousSource || baseline || undefined })
  const newCloud = loadCloud(rows, [], { sign: signing(previewSigning), aggregate: aggregate() })
  const timeline = await oldCloud.call('listMoments', { limit: 5 })
  const recent = await newCloud.call('listMoments', { limit: 5, recentPreview: true })
  assert.deepEqual(recent.items.map(item => item.id), timeline.items.map(item => item.id))
  assert.deepEqual(recent.items.map(item => item.coverSource), timeline.items.map(item => item.coverUrl))
  for (const item of recent.items) {
    assert.equal(item.content, '家庭👩‍👩‍👧‍👦公园🌳'.repeat(6) + '家庭👩‍👩‍👧‍👦公') // 40 graphemes
    assert.deepEqual([item.imageCount, item.livePhotoCount, item.hasVoice, item.hasVideo], [9, 1, true, true])
    assert.equal(Object.hasOwn(item, 'previewImages'), false)
  }
  assert.deepEqual([timelineSigning.length, previewSigning.length], [45, 5])
  assert.ok(newCloud.queries.every(read => read.name === 'moments' && read.type === 'aggregate'))
  const currentTimelineSigning = []
  const currentTimeline = loadCloud(rows, [], { sign: signing(currentTimelineSigning), aggregate: aggregate() })
  assert.deepEqual(await currentTimeline.call('listMoments', { limit: 5 }), timeline)
  assert.equal(currentTimelineSigning.length, 45)
  const select = read => read.name === 'moments' && read.bytes !== undefined
  console.log(`  signed files ${timelineSigning.length} → ${previewSigning.length}, response JSON ${bytes(timeline)} → ${bytes(recent)} bytes`)
  report(measure(oldCloud.queries, select), measure(newCloud.queries, select))

  const mixed = [samplePost('voice', { images: [], livePhotos: [], videos: [], videoCover: '' }),
    samplePost('video', { images: [], livePhotos: [], videoCover: file('missing') }),
    samplePost('live', { images: [], livePhotos: [{ cover: file('live'), video: 'live-video' }] })]
  const options = { sign: signing([], file('missing')) }
  const mixedRecent = await loadCloud(mixed, [], { ...options, aggregate: aggregate() }).call('listMoments', { recentPreview: true })
  const fallback = await loadCloud(mixed, [], { ...options, aggregate: aggregate(['moments']) }).call('listMoments', { recentPreview: true })
  assert.deepEqual(fallback, mixedRecent)
  assert.deepEqual(mixedRecent.items.map(item => item.coverSource), ['', file('missing'), signed(file('live'))])
  assert.deepEqual(mixedRecent.items.map(item => item.coverFileID), [undefined, file('missing'), file('live')])
})

const homePublication = { limit: 5, recentPreview: true, recentPreviewOrder: 'published' }
const publicationFixtureTime = Date.parse('2026-12-01T01:00:00Z')
const publicationFixture = () => [
  ...Array.from({ length: 5 }, (_, i) => samplePost(`nov-${i + 1}`, {
    momentDate: `2026-11-2${i + 1}`, createdAt: publicationFixtureTime - (5 - i) * 1000,
  })),
  samplePost('backdated', { momentDate: '2021-05-03', createdAt: publicationFixtureTime }),
  samplePost('date-a', { momentDate: '2021-05-01', createdAt: new Date(publicationFixtureTime) }),
  samplePost('date-b', { momentDate: '2021-05-02', createdAt: new Date(publicationFixtureTime) }),
  samplePost('missing-time', { momentDate: '2026-11-30', createdAt: undefined, time: publicationFixtureTime + 1 }),
  samplePost('string-time', { momentDate: '2021-05-04', createdAt: String(publicationFixtureTime + 1) }),
  samplePost('checkin', { kind: 'checkin', createdAt: publicationFixtureTime + 1 }),
  samplePost('other-space', { coupleId: 'other', createdAt: publicationFixtureTime + 1 }),
]

test('第470批 首页主题使用原有摘要读取，覆盖聚合、投影回退、未知标签与旧云', async () => {
  const rows = ['travel', 'daily', 'rant', 'unknown', undefined].map((tag, i) => samplePost(`topic-${i}`, {
    tag, createdAt: publicationFixtureTime - i, momentDate: '2026-11-29',
  }))
  for (const fallback of [false, true]) {
    const cloud = loadCloud(rows, [], { aggregate: aggregate(fallback ? ['moments'] : []), sign: signing([]) })
    const recent = await cloud.call('listMoments', homePublication)
    assert.deepEqual(recent.items.map(row => row.tag), ['travel', 'daily', 'rant', undefined, undefined])
    const queryTypes = cloud.queries.filter(query => query.name === 'moments').map(query => query.type)
    assert.deepEqual(queryTypes, fallback ? ['aggregateError', 'get', 'get'] : ['aggregate', 'get'])
    const plain = await cloud.call('listMoments', { limit: 5, recentPreview: true })
    assert.ok(plain.items.every(row => !Object.hasOwn(row, 'tag')))
  }
  if (previousSource) {
    const old = await loadCloud(rows, [], { aggregate: aggregate(), sourceText: previousSource, sign: signing([]) }).call('listMoments', homePublication)
    assert.equal(old.recentPreviewOrder, undefined)
    assert.deepEqual(old.items.map(row => row.tag), ['travel', 'daily', 'rant', 'unknown', undefined])
    assert.ok(old.items.every(row => !Object.hasOwn(row, 'coverSource')), '固定旧版返回完整记录')
  }
})

test('第357轮及第375轮 首页地点投影提供精准站点，聚合和回退使用原有读取和签链', async () => {
  const cover = file('shared-place-cover')
  const coordinates = { address: '合成地址', latitude: 30, longitude: 121 }
  const rows = [
    ['a-pier', { name: '  合成码头  ', ...coordinates }],
    ['b-same-name', { name: '合成码头', ...coordinates, latitude: -0.00001 }],
    ['c-address-only', coordinates],
    ['d-blank', { name: '   ', ...coordinates }],
    ['e-name-only', { name: '合成码头', latitude: 91, longitude: 121 }],
  ].map(([id, location]) => samplePost(id, {
    location, images: [cover], momentDate: '2026-11-29', createdAt: publicationFixtureTime,
  }))
  const expectedNames = { 'a-pier': '合成码头', 'b-same-name': '合成码头', 'e-name-only': '合成码头' }
  const expectedKeys = { 'a-pier': '30.0000,121.0000', 'b-same-name': '-0.0000,121.0000' }
  const cloudWithoutNames = rows.map(row => ({ ...row, location: undefined }))
  for (const mode of ['aggregate', 'projection', 'missing-index']) {
    async function read(source) {
      const signedFiles = []
      let reads = 0
      const cloud = loadCloud(source, [], {
        momentTimeVersion: mode === 'missing-index' ? 0 : 1,
        aggregate: aggregate(mode === 'aggregate' ? [] : ['moments'], projected => {
          assert.ok(projected.every(row => !Object.hasOwn(row, 'location')))
        }),
        sign: signing(signedFiles),
        failRead(name) {
          if (mode === 'missing-index' && name === 'moments' && ++reads === 1) throw new Error('index not found')
        },
      })
      const reply = await cloud.call('listMoments', homePublication)
      return { reply, signedFiles, moments: cloud.queries.filter(query => query.name === 'moments') }
    }
    const current = await read(rows)
    const baseline = await read(cloudWithoutNames)
    assert.equal(current.reply.recentPreviewOrder, mode === 'missing-index' ? 'occurred' : 'published')
    assert.deepEqual(current.reply.items.map(({ locationName, locationKey, ...item }) => item), baseline.reply.items)
    assert.deepEqual(Object.fromEntries(current.reply.items.filter(item => Object.hasOwn(item, 'locationName'))
      .map(item => [item.id, item.locationName])), expectedNames)
    assert.deepEqual(Object.fromEntries(current.reply.items.filter(item => Object.hasOwn(item, 'locationKey'))
      .map(item => [item.id, item.locationKey])), expectedKeys)
    assert.ok(current.reply.items.every(item => !['address', 'latitude', 'longitude'].some(key => Object.hasOwn(item, key))))
    for (const { fields } of current.moments.filter(query => query.type === 'get' && query.limit === homePublication.limit)) {
      assert.deepEqual(Object.keys(fields).filter(key => key.startsWith('location')), ['location.name', 'location.latitude', 'location.longitude'])
    }
    const queryShapes = result => structuredClone(result.moments.map(({ bytes, ...query }) => query))
    assert.deepEqual(queryShapes(current), queryShapes(baseline))
    assert.deepEqual(current.signedFiles, baseline.signedFiles)
    assert.deepEqual(current.signedFiles, [cover])
    console.log(`  ${mode} 显示地名 3/5，精准站点 2/5，新增读取 0 / 签链 0`)
  }
  const queryCloud = loadCloud(structuredClone(rows), [], { sign: signing([]) })
  for (const [id, locationKey] of Object.entries(expectedKeys)) {
    const result = await queryCloud.call('listMoments', { limit: 5, cursor: null, locationKey })
    const stationMembers = id === 'a-pier' ? ['a-pier', 'c-address-only', 'd-blank'] : [id]
    assert.deepEqual(result.items.map(item => item.id).sort(), stationMembers)
  }
  console.log('  两个同名站各自返回本站记录，同坐标无名回忆保留，坐标无效记录不混入')
})

test('第318轮 首页补记取数据库原始日期，发布与缺索引降级的投影语义一致', async () => {
  const afterMidnight = Date.parse('2026-11-30T16:00:00Z')
  const beforeMidnight = afterMidnight - 1
  const rows = [
    samplePost('explicit', { momentDate: '2021-05-03', createdAt: afterMidnight }),
    samplePost('midnight', { momentDate: '2026-11-30', createdAt: new Date(afterMidnight) }),
    samplePost('same-day', { momentDate: '2026-11-30', createdAt: beforeMidnight }),
    samplePost('from-sortAt', { momentDate: undefined, sortAt: beforeMidnight, createdAt: afterMidnight }),
    samplePost('invalid-day', { momentDate: '2026-02-30', createdAt: afterMidnight }),
    samplePost('unknown-day', { momentDate: '0000-00-00', createdAt: afterMidnight }),
    ...[undefined, 0, String(afterMidnight), new Date(NaN), Date.UTC(10000, 0, 1) - 8 * 3600000].map((createdAt, i) =>
      samplePost(`from-time-${i}`, { momentDate: '2026-11-30', createdAt, time: afterMidnight })),
  ]
  const payload = { ...homePublication, limit: rows.length }
  const badge = 'homeBackfill'
  const expected = [['explicit', true], ['midnight', true], ['same-day', false]].sort()
  const flags = reply => reply.items.filter(item => Object.hasOwn(item, badge)).map(item => [item.id, item[badge]]).sort()
  const check = (reply, order, count) => {
    assert.equal(reply.recentPreviewOrder, order)
    assert.equal(reply.items.length, count)
    const inferred = reply.items.find(item => item.id === 'from-sortAt')
    assert.equal(inferred.momentDate, '2026-11-30')
    assert.equal(inferred.createdAt, afterMidnight)
    console.log(`  ${order} ${count} 条，补记字段 ${JSON.stringify(flags(reply))}；旧 sortAt 日期 ${inferred.momentDate}`)
    assert.deepEqual(flags(reply), expected)
  }
  const options = { momentOrderVersion: 0, momentTimeVersion: 0, sign: signing([]) }
  const published = await loadCloud(rows, [], { ...options, aggregate: aggregate() }).call('listMoments', payload)
  check(published, 'published', 6)
  const projected = await loadCloud(rows, [], { ...options, aggregate: aggregate(['moments']) }).call('listMoments', payload)
  assert.deepEqual(projected, published)

  const fallbackAggregate = aggregate(['moments'])
  const readAggregate = aggregate()
  const degraded = []
  for (const occurrenceAggregate of [readAggregate, fallbackAggregate]) {
    let reads = 0
    let aggregateReads = 0
    const cloud = loadCloud(rows, [], {
      ...options,
      aggregate: { operators: readAggregate.operators, create(...args) {
        return (++aggregateReads === 1 ? fallbackAggregate : occurrenceAggregate).create(...args)
      } },
      failRead(name) { if (name === 'moments' && ++reads === 1) throw new Error('index not found') },
    })
    const reply = await cloud.call('listMoments', payload)
    assert.equal(reads, occurrenceAggregate === readAggregate ? 1 : 2)
    check(reply, 'occurred', rows.length)
    for (const item of reply.items.filter(item => item.id.startsWith('from-time-'))) {
      assert.equal(item.momentDate, '2026-11-30')
      assert.equal(item.createdAt, afterMidnight)
    }
    degraded.push(reply)
  }
  // The fixture's aggregation and query sorts rank mixed legacy field types differently.
  const byId = reply => Object.fromEntries(reply.items.map(item => [item.id, item]))
  assert.deepEqual(byId(degraded[0]), byId(degraded[1]))
  const { recentPreviewOrder, ...legacyPayload } = payload
  const legacy = await loadCloud(rows, [], { aggregate: aggregate(), sign: signing([]) }).call('listMoments', legacyPayload)
  assert.deepEqual(Object.keys(legacy), ['items'])
  assert.deepEqual(flags(legacy), [])
  assert.deepEqual(Object.keys(legacy.items.find(item => item.id === 'explicit')).sort(), [
    'authorRole', 'content', 'coverFileID', 'coverSource', 'createdAt', 'hasVideo', 'hasVoice',
    'id', 'imageCount', 'livePhotoCount', 'locationName', 'momentDate',
  ])
})

test('第314轮 首页发布五条补记时返回发生日首条投影', async () => {
  const backfills = Array.from({ length: 5 }, (_, i) => samplePost(`backfill-${i}`, {
    momentDate: `2021-05-0${5 - i}`, createdAt: publicationFixtureTime + (5 - i) * 1000,
  }))
  const tomorrow = new Date(Date.now() + 32 * 3600000).toISOString().slice(0, 10)
  const rows = [...backfills, ...publicationFixture(),
    samplePost('future', { momentDate: tomorrow }),
    samplePost('checkin-newer-occurrence', { kind: 'checkin', momentDate: '2026-12-01' }),
    samplePost('other-newer-occurrence', { coupleId: 'other', momentDate: '2026-12-01' }),
    samplePost('unknown-occurrence', { momentDate: '0000-00-00' }),
  ]
  const signedFiles = []
  const cloud = loadCloud(rows, [], { aggregate: aggregate(), sign: signing(signedFiles),
    momentOrderVersion: 0, momentTimeVersion: 0 })
  const reply = await cloud.call('listMoments', homePublication)
  assert.deepEqual(reply.items.map(item => item.id), backfills.map(row => row._id))
  assert.equal(reply.recentPreviewOrder, 'published')
  assert.equal(signedFiles.length, 5)
  assert.deepEqual(reply.latestOccurrence, { id: 'missing-time', momentDate: '2026-11-30' })
  const reads = cloud.queries.filter(query => query.name === 'moments')
  assert.deepEqual(reads.map(query => query.type), ['aggregate', 'aggregate', 'get'])
  assert.deepEqual(structuredClone(reads[2]), { name: 'moments', type: 'get', skip: 0, limit: 1,
    fields: { _id: true, momentDate: true }, ids: ['missing-time'], bytes: bytes([{ _id: 'missing-time', momentDate: '2026-11-30' }]) })
})

test('第314轮 首页发生日投影失败或无有效首条时照常返回发布列表', async () => {
  const rows = publicationFixture()
  const signingCalls = []
  const options = { momentTimeVersion: 0, aggregate: aggregate() }
  const expected = await loadCloud(rows, [], { ...options, sign: signing([]) }).call('listMoments', homePublication)
  assert.ok(expected.latestOccurrence)
  delete expected.latestOccurrence
  for (const message of ['query requires an index: index not found', 'database connection timed out']) {
    const cloud = loadCloud(rows, [], { ...options, sign: signing(signingCalls), failRead(name) {
      if (name === 'moments') throw new Error(message)
    } })
    assert.deepEqual(await cloud.call('listMoments', homePublication), expected)
    assert.deepEqual(cloud.queries.filter(query => query.name === 'moments').map(query => query.type),
      ['aggregate', 'aggregate', 'get'])
  }
  assert.equal(signingCalls.length, 10)

  const first = rows.find(row => row._id === 'missing-time')
  const invalid = loadCloud([...rows, { ...first, _id: 'invalid-head', momentDate: '2026-11-29x' },
    { ...first, _id: 'invalid-calendar-day', momentDate: '2026-11-31' }], [], { ...options, sign: signing([]) })
  assert.deepEqual(await invalid.call('listMoments', homePublication), expected)
  assert.deepEqual(invalid.queries.filter(query => query.name === 'moments' && query.type === 'get').map(query => query.ids),
    [['invalid-calendar-day']])

  const undated = loadCloud(rows.map(row => ({ ...row, momentDate: undefined })), [], { ...options, sign: signing([]) })
  const reply = await undated.call('listMoments', homePublication)
  assert.equal(Object.hasOwn(reply, 'latestOccurrence'), false)
  assert.equal(reply.recentPreviewOrder, 'published')
  assert.deepEqual(reply.items.map(row => row.id), expected.items.map(row => row.id))
})

test('第313轮 首页按发布顺序：同一数据对照旧预览和时间线，并验证两种投影', async () => {
  const oldIds = ['missing-time', 'nov-5', 'nov-4', 'nov-3', 'nov-2']
  const newIds = ['date-b', 'date-a', 'backdated', 'nov-5', 'nov-4']
  const ids = reply => reply.items.map(item => item.id)
  const oldCloud = loadCloud(publicationFixture(), [], { aggregate: aggregate() })
  const old = await oldCloud.call('listMoments', { limit: 5, recentPreview: true })
  assert.deepEqual(ids(old), oldIds)
  assert.equal(old.recentPreviewOrder, undefined)
  for (const payload of [{ limit: 5 }, { limit: 5, cursor: null, ...homePublication },
    { ...homePublication, tag: 'travel' }]) {
    const timeline = await oldCloud.call('listMoments', payload)
    assert.deepEqual(ids(timeline), oldIds)
    assert.equal(timeline.recentPreviewOrder, undefined)
  }
  const first = await oldCloud.call('listMoments', { cursor: null, limit: 5 })
  const second = await oldCloud.call('listMoments', { cursor: first.nextCursor, limit: 5 })
  assert.deepEqual(ids(second), ['nov-1', 'string-time', 'backdated', 'date-b', 'date-a'])

  const signedFiles = []
  const cloud = loadCloud(publicationFixture(), [], { aggregate: aggregate(), sign: signing(signedFiles),
    momentOrderVersion: 0, momentTimeVersion: 0 })
  const published = await cloud.call('listMoments', homePublication)
  assert.deepEqual(ids(published), newIds)
  assert.equal(published.items.find(item => item.id === 'backdated').momentDate, '2021-05-03')
  assert.equal(published.recentPreviewOrder, 'published')
  assert.equal(signedFiles.length, 5)
  assert.deepEqual(cloud.queries.filter(query => query.name === 'moments').map(query => [query.type, query.count ?? query.limit]),
    [['aggregate', 2], ['aggregate', 5], ['get', 1]], 'home adds only the one-record occurrence projection')

  const projection = loadCloud(publicationFixture(), [], { momentTimeVersion: 0, aggregate: aggregate(['moments']), sign: signing([]) })
  assert.deepEqual(await projection.call('listMoments', homePublication), published)
  assert.deepEqual(projection.queries.filter(query => query.name === 'moments' && query.type === 'get')
    .map(query => [query.limit, query.ids]), [
      [5, ['date-b', 'date-a']], [1, ['missing-time']], [5, ['backdated', 'nov-5', 'nov-4', 'nov-3', 'nov-2']],
    ])
  console.log(`  补记旧预览 0/5 → 发布预览 1/5；两类候选 2 + 5，最终签名 ${signedFiles.length} 个`)
})

test('已迁移首页跳过 BSON Date 查询，发布时间与发生日首条同时发出', async () => {
  const aggregates = aggregate()
  let releasePublication
  const blocked = new Promise(resolve => { releasePublication = resolve })
  const rows = [samplePost('published', { createdAt: publicationFixtureTime, momentDate: '2021-05-03' }),
    samplePost('occurred', { createdAt: publicationFixtureTime - 1000, momentDate: '2026-11-30' }),
    samplePost('legacy-sentinel', { createdAt: new Date(publicationFixtureTime + 1000), momentDate: '2021-05-01' })]
  const cloud = loadCloud(rows, [], { aggregate: { operators: aggregates.operators, create(...args) {
    const pipeline = aggregates.create(...args)
    const end = pipeline.end
    pipeline.end = async () => {
      const result = await end()
      await blocked
      return result
    }
    return pipeline
  } } })
  const reading = cloud.call('listMoments', homePublication)
  try {
    await delay(0)
    assert.deepEqual(cloud.queries.filter(query => query.name === 'moments').map(query => query.type), ['aggregate', 'get'])
  } finally {
    releasePublication()
    const result = await reading
    assert.deepEqual(result.items.map(item => item.id), ['published', 'occurred'])
    assert.deepEqual(result.latestOccurrence, { id: 'occurred', momentDate: '2026-11-30' })
  }
})

test('第313轮 首页按发布顺序：缺索引降级，其他错误透出，未知时间不冒充发布时间', async () => {
  const rows = publicationFixture()
  let reads = 0
  const missingIndex = loadCloud(rows, [], { momentTimeVersion: 0, aggregate: aggregate(['moments']), async failRead(name) {
    if (name === 'moments' && ++reads === 1) throw new Error('query requires an index: index not found')
  } })
  const degraded = await missingIndex.call('listMoments', homePublication)
  assert.equal(degraded.recentPreviewOrder, 'occurred')
  assert.deepEqual(degraded.items.map(item => item.id), ['missing-time', 'nov-5', 'nov-4', 'nov-3', 'nov-2'])
  assert.equal(reads, 2)

  const timeout = loadCloud(rows, [], { momentTimeVersion: 0, aggregate: aggregate(['moments']), async failRead(name) {
    if (name === 'moments') throw new Error('database connection timed out')
  } })
  const failed = await timeout.invoke('listMoments', homePublication)
  assert.equal(failed.ok, false)
  assert.match(failed.error, /timed out/)
  assert.equal(timeout.queries.filter(query => query.name === 'moments' && query.type === 'get').length, 1)

  const unknown = loadCloud([
    samplePost('invalid-date', { createdAt: new Date(NaN) }), samplePost('zero', { createdAt: 0 }),
    samplePost('future-overflow', { createdAt: Date.UTC(10000, 0, 1) }), samplePost('no-time', { createdAt: null }),
  ], [], { aggregate: aggregate() })
  const unknownReply = await unknown.call('listMoments', homePublication)
  assert.equal(unknownReply.recentPreviewOrder, 'occurred')
  assert.equal(unknownReply.items.length, 4)
  assert.deepEqual(await loadCloud([], [], { aggregate: aggregate() }).call('listMoments', homePublication),
    { items: [], recentPreviewOrder: 'occurred' })
})
