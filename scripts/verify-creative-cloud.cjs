const assert = require('node:assert/strict')
const { readFileSync } = require('node:fs')
const { createRequire } = require('node:module')
const path = require('node:path')
const test = require('node:test')
const vm = require('node:vm')

const index = path.resolve(__dirname, '../cloudfunctions/ours/index.js')
const source = readFileSync(index, 'utf8')
const loadCloud = createRequire(index)
const adminSource = readFileSync(path.resolve(__dirname, '../cloudfunctions/admin-api/index.js'), 'utf8')
const now = Date.parse('2026-12-11T07:00:00Z')
const bucket = 'cloud://test.bucket/'
const photo = (id, folder = 'picks', space = 'space') => `${bucket}moments/${space}/${folder}/${id}.jpg`

class ServerDate extends Date {
  constructor(...args) { super(...(args.length ? args : [now])) }
  static now() { return now }
}

function storageProbe(fileSizes, headFailures, probes) {
  return {
    request(url, { method, headers }, respond) {
      const id = decodeURIComponent(url.split('/').at(-1))
      probes.push({ id, method })
      return {
        once() { return this },
        end() {
          const bytes = fileSizes.has(id) ? fileSizes.get(id) : 100
          const failed = bytes === null || (method === 'HEAD' && headFailures.has(id))
          if (method === 'GET') assert.equal(headers.Range, 'bytes=0-0')
          respond({ statusCode: failed ? 503 : method === 'HEAD' ? 200 : 206,
            headers: failed ? {} : method === 'HEAD' ? { 'content-length': String(bytes) } :
              { 'content-length': '1', 'content-range': `bytes 0-0/${bytes}` }, destroy() {} })
        },
      }
    },
  }
}

function mount() {
  const couple = { _id: 'space', startDate: '2026-01-01', memberA: { openid: 'a', nickname: '甲' },
    memberB: { openid: 'b', nickname: '乙' } }
  const records = { couples: { space: couple }, moments: {}, anniversaries: {}, moment_comments: {}, moment_likes: {}, rants: {} }
  const signed = [], deleted = [], moderated = [], queries = [], probes = [], gateWrites = [], docReads = []
  const failedSigning = new Set(), headFailures = new Set(), fileSizes = new Map(), failedAggregations = new Set()
  let beforePickUpdate, beforeQuery, beforeModeration
  let transactions = 0
  let clock = now
  class FixtureDate extends Date {
    constructor(...args) { super(...(args.length ? args : [clock])) }
    static now() { return clock }
  }
  let writes = 0, lastId = 0, openid = 'a', tail = Promise.resolve()
  const op = (name, value) => ({ name, value })
  const val = (obj, key) => key.split('.').reduce((parent, part) => parent?.[part], obj)
  const matches = (row, where) => {
    if (where.name === 'and') return where.value.every(condition => matches(row, condition))
    if (where.name === 'or') return where.value.some(condition => matches(row, condition))
    return Object.entries(where).every(([key, rule]) => {
      const value = val(row, key)
      if (rule?.name === 'gt') return value > rule.value
      if (rule?.name === 'gte' || rule?.name === 'lte') {
        return (!rule.gte || (value !== undefined && value >= rule.gte)) &&
          (!rule.lte || (value !== undefined && value <= rule.lte))
      }
      if (rule?.name === 'exists') return (value !== undefined) === rule.value
      if (rule?.name === 'in') return [value].flat().some(item => rule.value.includes(item))
      return value === rule
    })
  }
  const project = (row, fields) => {
    if (!row || !fields) return structuredClone(row)
    const include = Object.values(fields).includes(true)
    return structuredClone(Object.fromEntries(Object.entries(row).filter(([key]) =>
      key === '_id' || (include ? fields[key] === true : fields[key] !== false))))
  }
  const replace = (row, key, value) => {
    const parts = key.split('.')
    const last = parts.pop()
    const target = parts.reduce((parent, part) => parent[part] ||= {}, row)
    if (value?.name === 'remove') delete target[last]
    else target[last] = structuredClone(value?.name === 'set' ? value.value : value)
  }
  function evaluate(expr, row) {
    if (typeof expr === 'string' && expr.startsWith('$')) return val(row, expr.slice(1))
    if (Array.isArray(expr)) return expr.map(item => evaluate(item, row))
    if (!expr || typeof expr !== 'object') return expr
    if (expr.name === 'literal') return expr.value
    if (expr.name === 'cond') {
      const [condition, yes, no] = expr.value
      return evaluate(evaluate(condition, row) ? yes : no, row)
    }
    const values = evaluate(expr.value, row)
    if (expr.name === 'eq') return values[0] === values[1]
    if (expr.name === 'gt') return values[0] !== null && values[0] > values[1]
    if (expr.name === 'in') return values[1].includes(values[0])
    if (expr.name === 'ifNull') return values[0] ?? values[1]
    if (expr.name === 'or') return values.some(Boolean)
    return Object.fromEntries(Object.entries(expr).map(([key, value]) => [key, evaluate(value, row)]))
  }
  const rangeOp = (name, value) => {
    const cond = op(name, value)
    if (name === 'gte') cond.gte = value
    if (name === 'lte') cond.lte = value
    cond.and = other => ({
      name: 'gte',
      gte: cond.gte ?? other.gte,
      lte: cond.lte ?? other.lte,
    })
    return cond
  }
  const db = {
    command: {
      ...Object.fromEntries(['and', 'or', 'gt', 'exists', 'in', 'set', 'remove'].map(name => [name, value => op(name, value)])),
      gte: value => rangeOp('gte', value),
      lte: value => rangeOp('lte', value),
      aggregate: Object.fromEntries(['sum', 'push', 'max', 'cond', 'eq', 'gt', 'in', 'ifNull', 'literal', 'or']
        .map(name => [name, value => op(name, value)])),
    },
    collection(name) {
      const rows = records[name]
      assert.ok(rows, `Unexpected collection ${name}`)
      return {
        aggregate() {
          const stages = [], matchesSeen = []
          return {
            match(filter) { matchesSeen.push(filter); stages.push(rows => rows.filter(row => matches(row, filter))); return this },
            addFields(fields) {
              stages.push(rows => rows.map(row => ({ ...row, ...evaluate(fields, row) })))
              return this
            },
            group({ _id, ...accumulators }) {
              stages.push(rows => {
                const groups = new Map()
                for (const row of rows) {
                  const id = evaluate(_id, row)
                  const key = JSON.stringify(id)
                  if (!groups.has(key)) groups.set(key, { _id: id })
                  const group = groups.get(key)
                  for (const [field, accumulator] of Object.entries(accumulators)) {
                    const value = evaluate(accumulator.value, row)
                    if (accumulator.name === 'sum') group[field] = (group[field] ?? 0) + value
                    else if (accumulator.name === 'push') (group[field] ||= []).push(value)
                    else if (accumulator.name === 'max') {
                      if (group[field] == null || (value !== null && value > group[field])) group[field] = value
                    } else assert.fail(`Unsupported accumulator ${accumulator.name}`)
                  }
                }
                return [...groups.values()]
              })
              return this
            },
            async end() {
              queries.push({ name, filter: structuredClone(matchesSeen[0]), aggregate: true })
              if (failedAggregations.has(name)) throw new Error('aggregate unavailable')
              return { list: stages.reduce((rows, stage) => stage(rows), Object.values(rows)) }
            },
          }
        },
        doc(id) {
          let fields
          return {
            field(selection) { fields = selection; return this },
            async get() {
              docReads.push({ name, id, fields })
              return { data: project(rows[id], fields) }
            },
            async set({ data }) { writes++; rows[id] = { ...structuredClone(data), _id: id } },
            async update({ data }) {
              if (name === 'couples' && data.picks) beforePickUpdate?.(data)
              if (name === 'couples' && data.spaceGate) gateWrites.push(structuredClone(data.spaceGate.value))
              writes++
              for (const [key, value] of Object.entries(data)) replace(rows[id], key, value)
              return { stats: { updated: 1 } }
            },
          }
        },
        async add({ data }) {
          const id = `inserted-${++lastId}`
          writes++
          rows[id] = { ...structuredClone(data), _id: id }
          return { _id: id }
        },
        where(filter) {
          let take = Infinity, fields
          const orders = []
          return {
            orderBy(key, direction) { orders.push([key, direction]); return this },
            limit(value) { take = value; return this },
            field(selection) { fields = selection; return this },
            async get() {
              queries.push({ name, filter, fields })
              await beforeQuery?.(name)
              const data = Object.values(rows).filter(row => matches(row, filter)).sort((a, b) => {
                for (const [key, direction] of orders) {
                  if (a[key] !== b[key]) return (a[key] < b[key] ? -1 : 1) * (direction === 'asc' ? 1 : -1)
                }
                return 0
              }).slice(0, take).map(row => project(row, fields))
              return { data }
            },
          }
        },
      }
    },
    runTransaction(callback) {
      transactions++
      const result = tail.then(() => callback(db))
      tail = result.catch(() => {})
      return result
    },
  }
  const sdk = {
    init() {}, database: () => db, getWXContext: () => ({ OPENID: openid, ENV: 'test' }),
    openapi: { security: { async msgSecCheck({ content }) {
      moderated.push(content)
      if (beforeModeration) await beforeModeration()
      return { result: { suggest: content === 'blocked' ? 'risky' : 'review' } }
    } } },
    async getTempFileURL({ fileList }) {
      signed.push([...fileList])
      return { fileList: fileList.filter(fileID => !failedSigning.has(fileID)).map(fileID => ({
        fileID, status: 0, tempFileURL: `https://signed.example/${encodeURIComponent(fileID)}`,
      })) }
    },
    async deleteFile({ fileList }) {
      deleted.push(...fileList)
      return { fileList: fileList.map(fileID => ({ fileID, status: 0 })) }
    },
  }
  const modules = new Map()
  const context = vm.createContext({ exports: {}, Date: FixtureDate, console, setTimeout, clearTimeout,
    process: { env: { OURS_UPLOAD_FILE_ID_PREFIX: bucket } }, require: requireInFixture })
  function requireInFixture(name) {
    if (name === 'wx-server-sdk') return sdk
    if (name === 'https') return storageProbe(fileSizes, headFailures, probes)
    if (!name.startsWith('./')) return loadCloud(name)
    const file = loadCloud.resolve(name)
    if (!modules.has(file)) {
      const module = { exports: {} }
      const load = vm.compileFunction(readFileSync(file, 'utf8'), ['require', 'module'], { filename: file, parsingContext: context })
      load(requireInFixture, module)
      modules.set(file, module.exports)
    }
    return modules.get(file)
  }
  vm.runInContext(source, context, { filename: index })
  const raw = async (action, payload, member = 'a') => {
    openid = member
    return structuredClone(await context.exports.main({ action, payload: { coupleId: 'space', ...payload } }))
  }
  function moment(id, fields = {}) { records.moments[id] = { _id: id, coupleId: 'space', kind: 'post', ...fields } }
  return { couple, records, signed, deleted, moderated, failedSigning, failedAggregations, queries, gateWrites,
    moment, raw, fileSizes, headFailures, probes, docReads, transactions: () => transactions,
    beforeQuery(hook) { beforeQuery = hook },
    beforeModeration(hook) { beforeModeration = hook },
    beforePickUpdate(hook) { beforePickUpdate = hook }, writes: () => writes,
    setClock(value) { clock = Date.parse(value) },
    async call(...args) {
      const response = await raw(...args)
      assert.equal(response.ok, true, response.error)
      return response.data
    },
    async reject(action, payload, pattern, member) {
      const response = await raw(action, payload, member)
      assert.equal(response.ok, false)
      assert.match(response.error, pattern)
      assert.equal(response.resultUncertain, undefined)
      return response
    },
  }
}

function mountAdmin(couple, rows = {}) {
  const records = { ...rows, couples: { space: couple } }
  const deleted = [], probes = [], scans = [], fileSizes = new Map(), failDelete = new Set()
  let onPause
  const db = {
    collection(name) {
      const bucket = Object.hasOwn(records, name) ? records[name] : (records[name] = {})
      return {
        where(filter) {
          let offset = 0, size = Infinity, ordered = false
          return {
            field() { return this },
            orderBy(key, direction) {
              assert.deepEqual([key, direction], ['_id', 'asc'])
              ordered = true
              return this
            },
            skip(value) { offset = value; return this },
            limit(value) { size = value; return this },
            async get() {
              scans.push(name)
              if (bucket === null) throw new Error('DATABASE_COLLECTION_NOT_EXIST')
              assert.equal(ordered, true, 'filtered admin pagination must order rows before skipping')
              const matches = Object.entries(bucket).filter(([, row]) =>
                Object.entries(filter).every(([key, value]) => row[key] === value))
              matches.sort(([a], [b]) => a.localeCompare(b))
              return { data: structuredClone(matches.slice(offset, offset + size).map(([, row]) => row)) }
            },
          }
        },
        doc(id) {
          return {
            async get() { return { data: bucket[id] ? [structuredClone(bucket[id])] : [] } },
            async update(patch) {
              if (patch.status === 'revoked') onPause?.(bucket[id])
              Object.assign(bucket[id], structuredClone(patch))
              return { updated: 1 }
            },
            async remove() { delete bucket[id]; return { deleted: 1 } },
          }
        },
      }
    },
    runTransaction(callback) { return callback(db) },
  }
  const app = { database: () => db,
    async deleteFile({ fileList }) {
      assert.equal(couple.status, 'revoked')
      assert.ok(fileList.every(id => couple.pendingDeleteFiles.includes(id)), 'manifest must be durable before cloud purge')
      const codes = fileList.map(fileID => ({ fileID, code: failDelete.has(fileID) ? 'DENIED' :
        deleted.includes(fileID) ? 'STORAGE_FILE_NONEXIST' : 'SUCCESS' }))
      deleted.push(...fileList)
      return { fileList: codes }
    },
    async getTempFileURL({ fileList }) {
      return { fileList: fileList.map(fileID => ({ fileID, tempFileURL: `https://signed.example/${encodeURIComponent(fileID)}` })) }
    },
  }
  const context = vm.createContext({ exports: {}, console, Date: ServerDate, process: { env: { OURS_UPLOAD_FILE_ID_PREFIX: bucket } },
    require(name) {
      if (name === '@cloudbase/node-sdk') return { init: () => app }
      if (name === 'https') return storageProbe(fileSizes, new Set(), probes)
      return require(name)
    },
  })
  vm.runInContext(`${adminSource}\nthis.actions = { deleteSpace, getSpaceDetail, hydrateSpaces }`, context)
  return { records, deleted, failDelete, fileSizes, probes, scans, afterReadBeforePause(hook) { onPause = hook },
    async purge() { return structuredClone(await context.actions.deleteSpace({ coupleId: 'space' })) },
    async detail() { return structuredClone(await context.actions.getSpaceDetail({ coupleId: 'space' })) },
    async list() { return structuredClone(await context.actions.hydrateSpaces([couple])) },
  }
}

const note = { noteId: 'milk', aboutRole: 'B', category: 'taste', label: ' 奶茶 ', value: '少糖去冰' }

test('偏爱手账版本、幂等、双人鉴权和安审 review 放行', async () => {
  const run = mount()
  assert.deepEqual(await run.call('listLoverNotes'), { items: [], version: 0 })
  const added = await run.call('addLoverNote', note)
  assert.deepEqual(added, { item: { id: 'milk', aboutRole: 'B', category: 'taste', label: '奶茶', value: '少糖去冰',
    pinned: false, updatedBy: 'A', createdAt: now, updatedAt: now }, version: 1 })
  assert.deepEqual(await run.call('addLoverNote', note), added)
  assert.deepEqual(run.moderated, ['奶茶', '少糖去冰'])
  await run.reject('updateLoverNote', { noteId: 'milk', pinned: true, version: 0 }, /版本冲突/)
  const edited = await run.call('updateLoverNote', { noteId: 'milk', pinned: true, version: 1 }, 'b')
  assert.equal(edited.item.pinned, true)
  assert.equal(edited.item.updatedBy, 'B')
  await run.reject('deleteLoverNote', { noteId: 'milk', version: 1 }, /版本冲突/)
  await run.reject('listLoverNotes', {}, /无权访问/, 'outsider')
  assert.deepEqual(await run.call('listLoverNotes', {}, 'b'), { items: [edited.item], version: 2 })
  assert.deepEqual(await run.call('deleteLoverNote', { noteId: 'milk', version: 2 }), { ok: true, version: 3 })
  assert.deepEqual(await run.call('listLoverNotes'), { items: [], version: 3 })
})

test('偏爱手账验证字段、Unicode 长度及 120 条上限', async () => {
  const run = mount()
  for (const [fields, pattern] of [[{ noteId: '../bad' }, /编号/], [{ aboutRole: 'C' }, /对象/],
    [{ category: 'food' }, /分类/], [{ label: ' ' }, /标签/], [{ label: '🍵'.repeat(25) }, /标签/],
    [{ value: '字'.repeat(141) }, /内容/], [{ value: 7 }, /内容/], [{ pinned: 'true' }, /置顶/], [{ value: 'blocked' }, /不合适/]]) {
    await run.reject('addLoverNote', { ...note, ...fields }, pattern)
  }
  run.couple.loverNotes = Array.from({ length: 119 }, (_, i) => ({ id: `old-${i}` }))
  await run.call('addLoverNote', { ...note, label: '🍵'.repeat(24) })
  await run.reject('addLoverNote', { ...note, noteId: 'overflow' }, /120/)
  assert.equal(run.couple.loverNotes.length, 120)
  run.couple.status = 'suspended'
  await run.reject('addLoverNote', note, /暂停|停用/)
})

test('签筒允许名、址、图各自独立并批量签名，拒绝空项和非法路径', async () => {
  const run = mount()
  for (const [pickId, fields] of [['name', { title: '剧场' }], ['address', { address: '海边路 8 号' }],
    ['picture', { photoFileId: photo('first') }], ['all', { title: '咖啡店', address: '桂花路', latitude: 0, longitude: 180, photoFileId: photo('all') }]]) {
    const result = await run.call('addPick', { category: pickId === 'all' ? 'food' : 'place', pickId, ...fields })
    assert.equal(result.item.id, pickId)
    assert.equal(result.item.pickedCount, 0)
    assert.equal(result.item.lastPickedAt, null)
    for (const [key, value] of Object.entries(fields)) assert.equal(result.item[key], value)
  }
  const retry = await run.call('addPick', { category: 'place', pickId: 'name', title: '剧场' })
  assert.equal(retry.version, 4)
  run.signed.length = 0
  run.failedSigning.add(photo('all'))
  const result = await run.call('listPicks')
  assert.deepEqual(result.counts, { food: 1, place: 3, movie: 0, total: 4 })
  assert.deepEqual(run.signed, [[photo('all'), photo('first')]])
  assert.match(result.items.find(item => item.id === 'picture').photoUrl, /^https:\/\/signed/)
  assert.equal(result.items.find(item => item.id === 'all').photoUrl, '')
  for (const [fields, pattern] of [[{ title: '  ', note: '备注' }, /至少/],
    [{ photoFileId: photo('wrong', 'images') }, /路径/], [{ photoFileId: photo('wrong', 'picks', 'other') }, /路径/],
    [{ photoFileId: photo('%2e%2e/outside') }, /路径/], [{ latitude: 91 }, /经纬度/],
    [{ longitude: '4' }, /经纬度/], [{ title: 'z'.repeat(51) }, /名称/], [{ note: 'z'.repeat(121) }, /备注/]]) {
    await run.reject('addPick', { category: 'food', ...fields }, pattern)
  }
  await run.reject('updatePick', { pickId: 'name', version: 4, title: '' }, /至少/)
  run.couple.picks = Array.from({ length: 120 }, (_, i) => ({ id: String(i) }))
  await run.reject('addPick', { category: 'food', title: '第 121 项' }, /120/)
})

test('纯文字签筒与共享票据并行，只有实际照片变更申请排他锁', async () => {
  const run = mount()
  const { couple } = run
  couple.spaceGate = { tickets: { parallel: now + 30_000 }, backup: null }
  const params = { pickId: 'text', category: 'movie', title: '电影', photoFileId: '' }
  await run.reject('addPick', { ...params, title: '', note: '无需送审' }, /至少/)
  assert.deepEqual(run.moderated, [])
  const added = await run.call('addPick', params)
  assert.deepEqual(await run.call('addPick', params), added)
  await run.reject('updatePick', { pickId: 'text', version: 1, title: '', note: '也无需送审' }, /至少/)
  assert.deepEqual(run.moderated, ['电影'])
  await run.call('updatePick', { pickId: 'text', version: 1, title: '展览' })
  await run.call('deletePick', { pickId: 'text', version: 2 })
  assert.deepEqual(run.gateWrites, [])
  assert.equal(couple.spaceGate.tickets.parallel, now + 30_000)
  await run.reject('addPick', { ...params, photoFileId: photo('photo') }, /正在备份或处理其他操作/)
  couple.spaceGate.backup = { token: 'backup', expiresAt: now + 30_000 }
  await run.reject('addPick', params, /正在备份或处理其他操作/)
  couple.spaceGate = { tickets: {}, backup: null }
  const picture = { ...params, photoFileId: photo('photo') }
  await run.call('addPick', picture)
  assert.ok(run.gateWrites[0].backup?.token)
  assert.equal(run.gateWrites[1].backup, null)
  couple.spaceGate.tickets.parallel = now + 30_000
  await run.call('updatePick', { pickId: 'text', version: 4, photoFileId: picture.photoFileId, title: '同一张照片' })
  await run.reject('deletePick', { pickId: 'text', version: 5 }, /正在备份或处理其他操作/)
  assert.equal(run.gateWrites.length, 2)
  couple.picks[0].pickedCount = NaN
  const drawn = await run.call('recordPickDraw', { pickId: 'text' })
  assert.equal(drawn.item.pickedCount, 1)
})

test('单文档写操作检查成员和备份，提前拒绝审核，过期门禁不阻塞写入', async () => {
  const run = mount()
  const { couple } = run
  couple.picks = [{ id: 'pick', pickedCount: 0 }]
  couple.spaceGate = { tickets: { shared: now + 1000 }, backup: { token: 'backup', expiresAt: now + 1000 } }
  const path = photo('1760000000000_photo')
  const actions = [
    ['registerUploadIntent', { cloudPaths: [path.slice(bucket.length)] }],
    ['cleanupUploadedFiles', { fileIDs: [path] }],
    ['updateProfile', { nickname: '改名' }], ['updateStartDate', { startDate: '2026-01-02' }],
    ['addWish', { title: '散步', wishId: 'walk', category: 'travel' }],
    ['updateWish', { wishId: 'walk', version: 1, title: '出门' }],
    ['fulfillWish', { wishId: 'walk', version: 1 }], ['deleteWish', { wishId: 'walk', version: 1 }],
    ['addLoverNote', note], ['updateLoverNote', { noteId: note.noteId, version: 1 }],
    ['deleteLoverNote', { noteId: note.noteId, version: 1 }],
    ['editCuratedBook', { bookId: 'book', op: 'create', title: '散步' }],
    ['recordPickDraw', { pickId: 'pick' }],
  ]
  const snapshot = structuredClone(couple)
  const reviewedActions = new Set(['addWish', 'updateWish', 'addLoverNote', 'editCuratedBook'])
  for (const [action, payload] of actions) {
    const previous = run.transactions()
    const readsBefore = run.docReads.length
    const result = await run.raw(action, payload)
    assert.equal(result.ok, false)
    assert.match(result.error, /正在备份/)
    assert.equal(result.resultUncertain, undefined)
    const preflight = reviewedActions.has(action)
    assert.equal(run.transactions() - previous, preflight ? 0 : 1, action)
    await run.reject(action, payload, /无权访问/, 'outsider')
    const reads = run.docReads.slice(readsBefore)
    assert.equal(reads.length, 2)
    assert.ok(reads.every(read => read.name === 'couples' && (preflight
      ? read.fields && !Object.hasOwn(read.fields, 'spaceGate') : read.fields === undefined)))
  }
  assert.deepEqual(couple, snapshot)
  assert.equal(run.writes(), 0)
  assert.deepEqual(run.moderated, [])
  assert.equal(run.docReads.length, actions.length * 2)

  couple.spaceGate.backup.expiresAt = now
  const previous = run.transactions()
  const draw = await run.call('recordPickDraw', { pickId: 'pick' }, 'b')
  assert.equal(draw.item.pickedCount, 1)
  assert.equal(run.transactions() - previous, 1)
  assert.deepEqual(run.gateWrites, [])
})

test('内容审核开始后空间进入备份，各写入在事务内重新确认门闩', async () => {
  const cases = [
    ['addWish', { title: '散步', wishId: 'walk', category: 'travel' }],
    ['addLoverNote', note],
    ['editCuratedBook', { bookId: 'book', op: 'create', title: '散步' }],
  ]
  for (const [action, payload] of cases) {
    const run = mount()
    run.beforeModeration(() => {
      assert.equal(run.transactions(), 0, action)
      run.couple.spaceGate = { backup: { token: 'backup', expiresAt: now + 1000 } }
    })
    await run.reject(action, payload, /正在备份/)
    assert.equal(run.transactions(), 1, action)
    assert.equal(run.writes(), 0)
    assert.ok(run.moderated.length)
  }
})

test('纯签筒照片免读胶囊，混合列表仍拦截锁定的动态照片', async () => {
  const run = mount()
  const pickPhoto = photo('pick-only')
  const lockedPhoto = photo('locked', 'images')
  run.couple.hasCapsules = true
  run.couple.picks = [{ id: 'pick', category: 'place', photoFileId: pickPhoto }]
  run.moment('sealed', { unlockDate: '2026-12-12', images: [lockedPhoto] })
  run.beforeQuery(name => { if (name === 'moments') throw new Error('capsule scan failed') })
  assert.ok((await run.call('listPicks')).items[0].photoUrl)
  assert.ok((await run.call('resolveMediaUrls', { fileIDs: [pickPhoto] }))[pickPhoto])
  assert.equal(run.queries.filter(query => query.name === 'moments').length, 0)
  await run.reject('resolveMediaUrls', { fileIDs: [pickPhoto, lockedPhoto] }, /capsule scan failed/)
  run.beforeQuery(undefined)
  assert.deepEqual(Object.keys(await run.call('resolveMediaUrls', { fileIDs: [pickPhoto, lockedPhoto] })), [pickPhoto])
  assert.ok(run.signed.flat().every(id => id === pickPhoto))
  await run.reject('addMoment', { requestId: 'no-pick-as-capsule', content: '签筒图片',
    unlockDate: '2026-12-12', images: [pickPhoto] }, /无效的媒体/)
})

test('签筒抽签事务、版本冲突与媒体清理真实入口', async () => {
  const run = mount()
  const original = photo('1760000000000_original')
  const replacement = photo('replacement')
  const payload = { pickId: 'main', category: 'food', title: '咖啡店', photoFileId: original }
  await run.call('registerUploadIntent', { cloudPath: original.slice(bucket.length) })
  await run.call('addPick', payload)
  const draws = await Promise.all(Array.from({ length: 4 }, () => run.call('recordPickDraw', { pickId: 'main', version: 0 })))
  assert.deepEqual(draws.map(result => result.item.pickedCount).sort(), [1, 2, 3, 4])
  assert.equal(draws[3].item.lastPickedAt, now)
  await run.reject('updatePick', { pickId: 'main', version: 1, title: '过期更新' }, /版本冲突/)
  await run.call('updatePick', { pickId: 'main', version: 5, photoFileId: replacement })
  assert.ok(Object.values(run.couple.mediaCleanup).some(task => task.fileIDs?.includes(original)))
  await run.call('addPick', { ...payload, pickId: 'shared', photoFileId: replacement })
  await run.reject('deletePick', { pickId: 'main', version: 6 }, /版本冲突/)
  await run.call('deletePick', { pickId: 'main', version: 7 })
  assert.ok(Object.values(run.couple.mediaCleanup).some(task => task.fileIDs?.includes(replacement)))
  await run.call('cleanupUploadedFiles', { fileIDs: [replacement] })
  for (const task of Object.values(run.couple.mediaCleanup)) task.readyAt = now
  await run.call('runMediaCleanup')
  assert.deepEqual(run.deleted, [original])
  await run.call('updatePick', { pickId: 'shared', version: 8, photoFileId: '' })
  assert.ok(Object.values(run.couple.mediaCleanup).some(task => task.fileIDs?.includes(replacement)))
  for (const task of Object.values(run.couple.mediaCleanup)) task.readyAt = now
  await run.call('runMediaCleanup')
  assert.deepEqual(run.deleted, [original, replacement])
  assert.ok((await run.call('resolveMediaUrls', { fileIDs: [replacement] }))[replacement])
})

test('签筒与动态共用媒体和字节额度，重试不重复计费，换图与删签回收用量', async () => {
  const run = mount()
  const legacy = photo('pre-metered'), momentPhoto = photo('moment', 'images')
  const incoming = photo('new'), oversized = photo('oversized'), smaller = photo('smaller')
  for (const [id, bytes] of [[legacy, 13], [momentPhoto, 20], [incoming, 17], [oversized, 30], [smaller, 6]]) {
    run.fileSizes.set(id, bytes)
  }
  const { couple } = run
  couple.usageVersion = 2
  couple.usage = { momentCount: 1, mediaItems: 1, storageBytes: 20 }
  couple.picks = [{ id: 'legacy', title: '老签', photoFileId: legacy }]
  couple.pickVersion = 1
  couple.quota = { maxMediaItems: 2, maxStorageBytes: 49 }
  run.moment('with-photo', { images: [momentPhoto], mediaBytes: 20 })
  const payload = { pickId: 'new', category: 'food', title: '新签', photoFileId: incoming, photoBytes: 0 }
  await run.reject('addPick', payload, /媒体数量额度/)
  const sameQuota = await run.raw('addMoment', { content: '发图', images: [momentPhoto], requestId: 'same-pick-quota' })
  assert.equal(sameQuota.ok, false)
  assert.match(sameQuota.error, /媒体数量额度/)
  couple.quota.maxMediaItems = 3
  await run.reject('addPick', payload, /存储空间额度/)
  couple.quota.maxStorageBytes = 50
  run.fileSizes.set(incoming, null)
  await run.reject('addPick', payload, /文件大小无法核验/)
  assert.equal(couple.pickVersion, 1)
  assert.equal(couple.usageVersion, 2)
  assert.equal(couple.mediaCleanup, undefined)

  run.fileSizes.set(incoming, 17)
  run.headFailures.add(incoming)
  const added = await run.call('addPick', payload)
  const probeCount = run.probes.length
  assert.equal(added.item.photoBytes, undefined)
  assert.equal(couple.picks[0].photoBytes, 17)
  assert.deepEqual(run.probes.filter(({ id }) => id === incoming).slice(-2).map(({ method }) => method), ['HEAD', 'GET'])
  assert.deepEqual(await run.call('addPick', payload), added)
  assert.equal(run.probes.length, probeCount)
  assert.deepEqual(couple.usage, { momentCount: 1, mediaItems: 3, storageBytes: 50 })
  await run.reject('updatePick', { pickId: 'new', version: 2, photoFileId: oversized }, /存储空间额度/)
  run.beforePickUpdate(() => { throw Error('cleanup registration unavailable') })
  await run.reject('updatePick', { pickId: 'new', version: 2, photoFileId: smaller }, /registration unavailable/)
  run.beforePickUpdate(null)
  assert.deepEqual(couple.usage, { momentCount: 1, mediaItems: 3, storageBytes: 50 })
  assert.equal(couple.picks[0].photoFileId, incoming)
  assert.equal(couple.mediaCleanup, undefined)

  // A known server charge still refunds if the old photo cannot be read.
  run.failedSigning.add(incoming)
  await run.call('updatePick', { pickId: 'new', version: 2, photoFileId: smaller })
  assert.deepEqual(couple.usage, { momentCount: 1, mediaItems: 3, storageBytes: 39 })
  // The legacy pick has no recorded bytes. Rebuild from the remaining files.
  run.failedSigning.add(legacy)
  await run.call('deletePick', { pickId: 'legacy', version: 3 })
  await run.reject('deletePick', { pickId: 'legacy', version: 3 }, /版本冲突/)
  assert.deepEqual(couple.usage, { momentCount: 1, mediaItems: 2, storageBytes: 26 })
  const removed = await run.call('updatePick', { pickId: 'new', version: 4, photoFileId: '' })
  assert.equal(removed.item.photoFileId, '')
  assert.deepEqual(couple.usage, { momentCount: 1, mediaItems: 1, storageBytes: 20 })
  assert.deepEqual(Object.values(couple.mediaCleanup).flatMap(task => task.fileIDs), [incoming, legacy, smaller])
})

test('管理员删空间在暂停后取最新签筒、待清理登记和旧清单，部分失败可重试', async () => {
  const late = photo('late'), replaced = photo('replaced'), pending = photo('pending'), child = photo('child', 'images')
  const couple = { _id: 'space', status: 'active', picks: [] }
  const admin = mountAdmin(couple, { moments: { child: { _id: 'child', coupleId: 'space', images: [child] } } })
  admin.afterReadBeforePause(space => {
    space.picks = [{ photoFileId: late }, { photoFileId: late }, { photoFileId: photo('foreign', 'picks', 'other') },
      { photoFileId: photo('%2e%2e/traversal') }, { photoFileId: 'https://example.invalid/foreign.jpg' }]
    space.mediaCleanup = { replacement: { fileIDs: [replaced] } }
    space.pendingDeleteFiles = [pending]
  })
  admin.failDelete.add(late)
  assert.deepEqual(await admin.purge(), { coupleId: 'space', deletedRecords: 1, deletedFiles: 3, failedFiles: 1, partial: true })
  assert.equal(admin.records.couples.space, couple)
  assert.deepEqual(couple.pendingDeleteFiles, [child, late, replaced, pending])
  assert.deepEqual(admin.deleted, [child, late, replaced, pending])
  assert.deepEqual(admin.records.moments, {})
  delete couple.picks
  delete couple.mediaCleanup
  admin.failDelete.clear()
  assert.deepEqual(await admin.purge(), { coupleId: 'space', deletedRecords: 0, deletedFiles: 4, failedFiles: 0 })
  assert.deepEqual(admin.deleted.slice(4), [child, late, replaced, pending])
  assert.equal(admin.records.couples.space, undefined)
})

test('管理端列表和详情与业务端重建同口径，保留读不到的已记账照片容量', async () => {
  const run = mount()
  const picture = photo('shared'), missing = photo('metered-but-missing'), original = photo('moment', 'images')
  run.couple.usageVersion = 2
  run.couple.usage = { momentCount: 1, mediaItems: 1, storageBytes: 20 }
  run.couple.picks = [{ id: 'a', photoFileId: picture }, { id: 'b', photoFileId: picture },
    { id: 'c', photoFileId: missing, photoBytes: 13 }, { id: 'foreign', photoFileId: photo('x', 'picks', 'other') }]
  run.couple.quota = { maxMediaItems: 4 }
  run.moment('photo', { images: [original], mediaBytes: 20 })
  run.fileSizes.set(picture, 17)
  run.failedSigning.add(missing)
  const admin = mountAdmin(structuredClone(run.couple), { moments: run.records.moments })
  admin.fileSizes.set(picture, 17)
  admin.fileSizes.set(missing, null)
  const before = await admin.detail()
  assert.deepEqual(before.space.usage, { momentCount: 1, mediaItems: 4, storageBytes: 67 })
  assert.deepEqual((await admin.list())[0].usage, before.space.usage)
  assert.doesNotMatch(JSON.stringify(before), /metered-but-missing|shared\.jpg/)
  await run.reject('addPick', { category: 'food', photoFileId: photo('over-limit') }, /媒体数量额度/)
  await run.call('addMoment', { content: '文字动态', requestId: 'migrate-pick-usage' })
  assert.deepEqual(run.couple.usage, { ...before.space.usage, momentCount: 2 })
  assert.equal(run.couple.usageVersion, 4)
  const currentAdmin = mountAdmin(run.couple)
  assert.deepEqual((await currentAdmin.detail()).space.usage, run.couple.usage)
  assert.deepEqual((await currentAdmin.list())[0].usage, run.couple.usage)
  assert.deepEqual(currentAdmin.probes, [])
  assert.deepEqual(currentAdmin.scans, [])
})

test('管理端缺动态集合时按实际文件计一次，版本 3 重算，版本 4 直接用有效账面', async () => {
  const picture = photo('charged')
  const couple = { _id: 'space', usageVersion: 2, usage: { momentCount: 0, mediaItems: 1, storageBytes: 17 },
    picks: [{ id: 'picture', photoFileId: picture }, { id: 'text' }], loverNotes: [{ id: 'note', value: '私人内容' }] }
  const admin = mountAdmin(couple, { moments: null })
  admin.fileSizes.set(picture, 17)
  const detail = await admin.detail()
  assert.equal(detail.loverNoteCount, 1)
  assert.deepEqual(detail.pickCounts, { total: 2, photoCount: 1 })
  assert.deepEqual(detail.space.usage, { momentCount: 0, mediaItems: 1, storageBytes: 17 })
  assert.deepEqual((await admin.list())[0].usage, detail.space.usage)
  assert.doesNotMatch(JSON.stringify(detail), /私人内容|charged\.jpg/)
  couple.usageVersion = 3
  couple.usage = { momentCount: 7, mediaItems: 8, storageBytes: 999 }
  admin.scans.length = 0
  assert.deepEqual(await admin.detail(), detail)
  assert.ok(admin.scans.includes('moments'))
  assert.ok(admin.scans.includes('rants'))
  assert.deepEqual((await admin.list())[0].usage, detail.space.usage)
  couple.usageVersion = 4
  couple.usage = { ...detail.space.usage }
  admin.scans.length = 0
  admin.probes.length = 0
  assert.deepEqual(await admin.detail(), detail)
  assert.deepEqual((await admin.list())[0].usage, detail.space.usage)
  assert.deepEqual(admin.scans, [])
  assert.deepEqual(admin.probes, [])
  couple.usage = { momentCount: 0, mediaItems: NaN, storageBytes: 17 }
  assert.deepEqual((await admin.detail()).space.usage, detail.space.usage)
  assert.ok(admin.scans.includes('moments'))
})

test('年度特刊聚合北京时间，锁定胶囊只贡献安全的年份和待解锁计数', async () => {
  const run = mount()
  const cover = id => photo(id, 'images')
  run.moment('first', { momentDate: '2026-01-07', createdAt: Date.parse('2026-01-07T14:00Z'), authorOpenid: 'a',
    content: '甲😊', location: { name: ' 海边 ', city: '青岛市' }, mood: 'cozy', images: [cover('good'), cover('second')],
    voices: [{ fileID: photo('voice', 'voices') }], likeCount: 2, commentCount: 1 })
  run.moment('unlocked', { momentDate: '2026-05-06', createdAt: Date.parse('2026-05-05T20:59Z'), authorRole: 'A',
    content: '开封', mood: 'cozy', location: { name: '海边', city: '青岛市' }, unlockDate: '2026-05-07',
    livePhotos: [{ cover: cover('live'), video: photo('motion', 'videos') }] })
  run.moment('latest', { momentDate: '2026-11-03', createdAt: Date.parse('2026-11-03T21:00Z'), authorRole: 'B',
    content: '早安', mood: 'sunny', videos: [photo('video', 'videos')], videoCover: cover('video-cover') })
  run.moment('legacy', { kind: undefined, time: Date.parse('2025-02-21T14:00Z'), authorRole: 'B', content: '旧' })
  run.moment('legacy-current', { kind: undefined, time: Date.parse('2026-08-21T14:00Z'), authorRole: 'B', content: '旧帖' })
  run.moment('hidden-first', { momentDate: '2026-01-01', unlockDate: '2027-01-01', content: 'secret-first',
    images: [cover('secret-first')], mood: 'rainy', location: { name: 'secret-place' }, likeCount: 2000 })
  run.moment('hidden-last', { momentDate: '2026-12-31', unlockDate: '2027-01-01', content: 'secret-last',
    images: [cover('secret-last')], commentCount: 2000 })
  run.moment('hidden-year', { momentDate: '2024-03-01', unlockDate: '2027-01-01', content: 'secret-year' })
  run.moment('archived', { momentDate: '2026-12-02', archivedAt: now, content: 'secret-archived' })
  run.moment('system', { momentDate: '2026-12-04', kind: 'system', content: 'secret-system' })
  run.moment('system-legacy', { momentDate: '2026-12-05', kind: undefined, systemKind: 'checkin', content: 'secret-checkin' })
  run.moment('outsider', { coupleId: 'other', momentDate: '2026-10-01', content: 'secret-other' })
  run.records.anniversaries.annual = { _id: 'annual', coupleId: 'space', date: '2025-03-10', yearly: true }
  run.records.anniversaries.once = { _id: 'once', coupleId: 'space', date: '2025-04-05', yearly: false }
  run.couple.wishes = [{ fulfilled: true, fulfilledDate: '2026-01-01' }, { fulfilled: true, fulfilledAt: Date.parse('2025-01-01T00:00Z') }]
  const result = await run.call('getAnnualZine')
  assert.equal(result.year, 2026)
  assert.deepEqual(result.availableYears, [2026, 2025, 2024])
  assert.deepEqual(result.couple, { startDate: '2026-01-01', daysTogether: 345, memberAName: '甲', memberBName: '乙' })
  assert.deepEqual(result.summary, { momentCount: 4, totalChars: 8, photoCount: 3, voiceCount: 1, videoCount: 1,
    activeDays: 4, activeMonths: 4, wishesFulfilled: 1, anniversaryCount: 1, unlockedCapsuleCount: 1, pendingCapsuleCount: 2 })
  assert.deepEqual(result.authorSplit, { aCount: 2, bCount: 2, aChars: 4, bChars: 4,
    lateNightChampion: { role: 'A', name: '甲', count: 2 } })
  assert.deepEqual(result.topMoods, [{ mood: 'cozy', count: 2 }, { mood: 'sunny', count: 1 }])
  assert.deepEqual(result.topPlaces, [{ name: '海边', count: 2 }])
  assert.deepEqual(result.topCity, { name: '青岛市', count: 2 })
  assert.equal(result.firstMoment.id, 'first')
  assert.equal(result.latestMoment.id, 'latest')
  assert.deepEqual(result.highlightMoments.map(item => item.id), ['first', 'unlocked'])
  assert.deepEqual(run.signed, [[cover('good'), cover('live')]])
  assert.doesNotMatch(JSON.stringify(result), /secret|2027-01-01|2026-12-31/)
  const all = await run.call('getAnnualZine', { year: 'all' })
  assert.equal(all.year, 'all')
  assert.equal(all.summary.momentCount, 5)
  assert.equal(all.summary.pendingCapsuleCount, 3)
  assert.equal(all.summary.wishesFulfilled, 2)
  assert.equal(all.summary.anniversaryCount, 2)
  assert.equal(all.firstMoment.id, 'legacy')
  const prior = await run.call('getAnnualZine', { year: 2025 })
  assert.equal(prior.summary.momentCount, 1)
  assert.equal(prior.summary.pendingCapsuleCount, 0)
  assert.deepEqual(prior.authorSplit.lateNightChampion, { role: 'B', name: '乙', count: 1 })
  const sealedYear = await run.call('getAnnualZine', { year: 2024 })
  assert.ok(sealedYear.availableYears.includes(2024))
  assert.equal(sealedYear.summary.momentCount, 0)
  assert.equal(sealedYear.summary.pendingCapsuleCount, 1)
  assert.equal(sealedYear.firstMoment, null)
  assert.equal(sealedYear.latestMoment, null)
  assert.deepEqual(sealedYear.highlightMoments, [])
  assert.doesNotMatch(JSON.stringify(sealedYear), /secret|2027-01-01|2024-03-01/)
  assert.equal(run.writes(), 0)
  await run.reject('getAnnualZine', { year: '2026' }, /年份/)
  await run.reject('getAnnualZine', {}, /无权访问/, 'outsider')
})

test('年度特刊在回忆和纪念日查询阻塞时已发出互动聚合', async () => {
  const run = mount()
  run.moment('story', { momentDate: '2026-02-02', createdAt: now, content: '回忆', images: [photo('cover', 'images')] })
  let release
  const blocked = new Promise(resolve => { release = resolve })
  run.beforeQuery(name => ['moments', 'anniversaries'].includes(name) ? blocked : undefined)
  const reading = run.call('getAnnualZine', { year: 2026 })
  try {
    await new Promise(resolve => setImmediate(resolve))
    assert.deepEqual(run.queries.map(query => query.name).sort(),
      ['anniversaries', 'moment_comments', 'moment_likes', 'moments', 'moments'])
  } finally {
    release()
    const result = await reading
    assert.equal(result.summary.momentCount, 1)
  }
})

test('年度特刊跨页覆盖、多月分布及有互动时优先选高光', async () => {
  const run = mount()
  const cover = id => photo(id, 'images')
  for (let month = 1; month <= 10; month++) {
    for (let n = 0; n < 120; n++) {
      const id = `${month}-${n}`
      run.moment(id, { momentDate: `2026-${String(month).padStart(2, '0')}-01`,
        images: n === 119 && month === 10 ? [cover(id), cover('extra')] : [cover(id)],
        likeCount: n === 0 ? 100 : 0, commentCount: n === 0 ? 100 : 0 })
      run.records.moment_comments[id] = { _id: id, coupleId: 'space', momentId: id }
      run.records.moment_likes[id] = { _id: id, coupleId: 'space', momentId: id, role: 'B', liked: false }
    }
    const id = `${month}-119`
    if (month % 2) run.records.moment_likes[id] = { _id: id, coupleId: 'space', momentId: id, openid: 'a', liked: true }
    else if (month !== 10) run.records.moment_comments[`extra-${id}`] = { _id: `extra-${id}`, coupleId: 'space', momentId: id }
  }
  run.records.moment_likes.old = { _id: 'old', coupleId: 'space', momentId: '1-0', role: 'A' }
  run.records.moment_likes.revoked = { _id: 'revoked', coupleId: 'space', momentId: '1-0', openid: 'a', liked: false }
  run.records.moment_comments.foreign = { _id: 'foreign', coupleId: 'other', momentId: '10-0' }
  run.moment('locked', { momentDate: '2026-01-01', unlockDate: '2027-02-09', images: [cover('locked')], content: '锁定正文' })
  run.moment('shares-locked-cover', { momentDate: '2026-03-01', images: [cover('locked')] })
  run.moment('text-only', { momentDate: '2026-03-01', content: '只有文字' })
  run.moment('other-year', { momentDate: '2025-01-01', images: [cover('other-year')] })
  const result = await run.call('getAnnualZine', { year: 2026 })
  assert.equal(result.summary.momentCount, 1202)
  assert.equal(result.summary.activeMonths, 10)
  assert.deepEqual(result.highlightMoments.map(item => item.id), ['1-119', '3-119', '5-119', '6-119', '8-119', '10-119'])
  assert.ok(run.queries.some(query => query.name === 'moments' && query.filter._id?.name === 'gt'))
  const interactionQueries = () => run.queries.filter(query => ['moment_comments', 'moment_likes'].includes(query.name))
  assert.deepEqual(interactionQueries(), ['moment_comments', 'moment_likes'].map(name => ({
    name, filter: { coupleId: 'space' }, aggregate: true,
  })))
  assert.ok(run.signed.flat().every(id => id !== cover('locked')))

  run.queries.length = 0
  run.signed.length = 0
  run.failedSigning.add(cover('1-119'))
  const warm = await run.call('getAnnualZine', { year: 2026 }, 'b')
  assert.deepEqual(warm.summary, result.summary)
  assert.equal(warm.highlightMoments[0].coverUrl, '')
  assert.deepEqual(run.signed, [result.highlightMoments.map(item => item.coverFileId)])
  assert.deepEqual(run.queries, [])
  await run.reject('getAnnualZine', { year: 2026 }, /无权访问/, 'outsider')
  assert.equal(run.signed.length, 1)

  for (const [field, version] of [['timelineVersion', 2], ['wishVersion', 3], ['anniversaryRevision', 'new']]) {
    run.queries.length = 0
    run.couple[field] = version
    await run.call('getAnnualZine', { year: 2026 })
    assert.equal(interactionQueries().length, 2, `${field} invalidates the cached summary`)
  }
  run.queries.length = 0
  run.couple.timelineVersion++
  run.failedAggregations.add('moment_likes')
  const degraded = await run.call('getAnnualZine', { year: 2026 })
  assert.deepEqual(degraded.summary, result.summary)
  assert.equal(degraded.highlightMoments.find(item => item.date === '2026-06-01').id, '6-119')
  assert.equal(interactionQueries().length, 2)
  assert.ok(interactionQueries().every(query => query.aggregate))
  run.failedAggregations.clear()
  assert.deepEqual((await run.call('getAnnualZine', { year: 2026 })).highlightMoments, warm.highlightMoments)
})

test('年度特刊年份保留有效纪念日及有记录的早年，忽略生日原始年份', async () => {
  const run = mount()
  run.couple.startDate = '2020-02-01'
  run.records.anniversaries.birthday = { _id: 'birthday', coupleId: 'space', date: '2000-08-15', yearly: true }
  run.records.anniversaries.since = { _id: 'since', coupleId: 'space', date: '2020-01-02', yearly: false }
  run.records.anniversaries.invalid = { _id: 'invalid', coupleId: 'space', date: '2024-02-31' }
  run.moment('old', { momentDate: '2018-03-01' })
  run.couple.wishes = [{ fulfilled: true, fulfilledDate: '2019-03-01' }, { fulfilled: false, fulfilledDate: '2001-03-01' }]
  const result = await run.call('getAnnualZine')
  assert.deepEqual(result.availableYears, [2026, 2020, 2019, 2018])
  assert.equal(result.summary.anniversaryCount, 1, 'birthday still recurs in the selected year')
  delete run.couple.startDate
  const legacy = await run.call('getAnnualZine')
  assert.deepEqual(legacy.availableYears, [2026, 2020, 2019, 2018, 2000])
})

test('年度特刊排除未来年份并纳入仅有拆封的历史年', async () => {
  const run = mount()
  run.couple.startDate = '2027-01-01'
  run.couple.wishes = [{ fulfilled: true, fulfilledDate: '2029-01-01' }]
  run.records.anniversaries.future = { _id: 'future', coupleId: 'space', date: '2028-02-01' }
  run.moment('old-capsule', { momentDate: '2022-10-14', unlockDate: '2023-10-14' })
  run.moment('future-unlock', { momentDate: '2026-12-01', unlockDate: '2030-10-14' })
  const result = await run.call('getAnnualZine', { year: 2023 })
  assert.deepEqual(result.availableYears, [2026, 2023, 2022])
  assert.equal(result.couple.daysTogether, 0)
  assert.equal(result.summary.momentCount, 0)
  assert.equal(result.summary.unlockedCapsuleCount, 1)

  const fileId = photo('midnight', 'images')
  run.moment('midnight', { momentDate: '2026-12-01', unlockDate: '2026-12-12', content: '跨日拆封', images: [fileId] })
  run.setClock('2026-12-11T15:59:59Z')
  const before = await run.call('getAnnualZine')
  assert.equal(before.summary.pendingCapsuleCount, 2)
  assert.deepEqual(run.signed, [])
  run.setClock('2026-12-11T16:00:00Z')
  const after = await run.call('getAnnualZine')
  assert.equal(after.summary.pendingCapsuleCount, 1)
  assert.equal(after.summary.unlockedCapsuleCount, 1)
  assert.equal(after.highlightMoments[0].id, 'midnight')
  assert.deepEqual(run.signed, [[fileId]])
})

test('年度深夜统计兼容 Date、旧毫秒、空态与同名成员', async () => {
  const run = mount()
  delete run.couple.memberB
  const empty = await run.call('getAnnualZine')
  assert.deepEqual(empty.authorSplit, { aCount: 0, bCount: 0, aChars: 0, bChars: 0,
    lateNightChampion: { role: null, name: '', count: 0 } })
  assert.equal(empty.couple.memberBName, '')
  run.couple.memberB = { nickname: '甲', openid: 'b' }
  run.moment('before-start', { kind: undefined, time: new Date('2026-08-02T13:59Z'), authorOpenid: 'a' })
  run.moment('start', { kind: undefined, time: new Date('2026-08-02T14:00Z'), authorOpenid: 'b' })
  run.moment('before-end', { kind: undefined, time: Date.parse('2026-08-02T20:59Z'), authorOpenid: 'b' })
  run.moment('end', { createdAt: new Date('2026-08-02T21:00Z'), time: Date.parse('2026-08-02T14:00Z'), authorOpenid: 'a' })
  run.moment('no-time', { momentDate: '2026-08-03', authorOpenid: 'a' })
  const { authorSplit } = await run.call('getAnnualZine')
  assert.deepEqual(authorSplit, { aCount: 3, bCount: 2, aChars: 0, bChars: 0,
    lateNightChampion: { role: 'B', name: '甲', count: 2 } })
})

test('P8: 年度特刊选定年份时仅拉轻量日期建年份列表，详情查询限定选中年份且保留锁定保护', async () => {
  const run = mount()
  const lockedFile = photo('locked-shared', 'images')
  run.moment('y2024', { momentDate: '2024-05-01', content: '2024旧正文', images: [photo('y2024', 'images')] })
  run.moment('y2025-locked', { momentDate: '2025-05-01', unlockDate: '2027-01-01', images: [lockedFile] })
  run.moment('y2026-main', { momentDate: '2026-06-01', content: '2026正文', images: [lockedFile, photo('y2026-ok', 'images')] })
  const res = await run.call('getAnnualZine', { year: 2026 })
  assert.deepEqual(res.availableYears, [2026, 2025, 2024])
  assert.equal(res.summary.momentCount, 1)
  assert.equal(res.highlightMoments[0].coverFileId, photo('y2026-ok', 'images'))
  const momentQueries = run.queries.filter(q => q.name === 'moments')
  const fullContentQueries = momentQueries.filter(q => q.fields?.content === true)
  assert.equal(fullContentQueries.length, 1)
  assert.equal(fullContentQueries[0].filter.momentDate.gte, '2026-01-01')
  assert.equal(fullContentQueries[0].filter.momentDate.lte, '2026-12-31')
  const yearScan = momentQueries.find(q => q.fields?.momentDate === true && !q.fields?.content)
  assert.ok(yearScan)
})

test('两种评论写入校验印章并透传四个读取入口，旧文本兼容', async () => {
  const run = mount()
  run.moment('post', { momentDate: '2026-11-01' })
  const payload = { momentId: 'post', content: '抱抱' }
  for (const action of ['addComment', 'addCommentOnce']) {
    const params = { ...payload, requestId: 'stamp-request' }
    for (const stampId of [null, '', 'bad', 42]) {
      assert.equal((await run.reject(action, { ...params, stampId }, /印章无效/)).commentRejected, true)
    }
    await run.reject(action, { ...params, stampId: 'hug', content: ' ' }, /评论内容/)
  }
  const legacy = await run.call('addComment', payload)
  const regular = await run.call('addComment', { ...payload, stampId: 'hug' })
  const oncePayload = { ...payload, requestId: 'stamp-request', stampId: 'cuddle' }
  const once = await run.call('addCommentOnce', oncePayload)
  assert.deepEqual(await run.call('addCommentOnce', oncePayload), once)
  await run.reject('addCommentOnce', { ...oncePayload, stampId: 'hug' }, /编号与原评论不匹配/)
  for (const comments of [await run.call('listComments', payload), (await run.call('listCommentsPage', payload)).items,
    (await run.call('listLatestComments', payload)).items,
    (await run.call('getMomentDetail', { ...payload, includeLikes: false })).comments.items]) {
    const byId = new Map(comments.map(item => [item.id, item]))
    assert.equal(byId.get(legacy.id).stampId, undefined)
    assert.equal(byId.get(regular.id).stampId, 'hug')
    assert.equal(byId.get(once.id).stampId, 'cuddle')
    assert.equal(byId.get(once.id).content, '抱抱')
  }
})
