const assert = require('node:assert/strict')
const { readFileSync } = require('node:fs')
const { join } = require('node:path')
const test = require('node:test')
const { loadCloud, post } = require('./verify-map-boundaries.cjs')

const current = readFileSync(join(__dirname, '../cloudfunctions/ours/index.js'), 'utf8')
const before = process.env.OURS_T3_BEFORE && readFileSync(process.env.OURS_T3_BEFORE, 'utf8')
const day = '2024-10-12'
const timestamp = Date.parse(`${day}T08:15:00+08:00`)
const place = { latitude: 30, longitude: 121 }
const idFor = index => `old-${String(index).padStart(3, '0')}`

function fixture({ source = current, failRead } = {}) {
  const rows = Array.from({ length: 127 }, (_, index) => post(idFor(index), 30, 121, {
    content: 'history', momentDate: index % 2 ? day : '',
    createdAt: index % 3 ? new Date(timestamp) : '', time: timestamp, images: ['local-photo'],
  }))
  const foreign = post('foreign', 30, 121, { coupleId: 'other', momentDate: '', createdAt: '' })
  rows.push(foreign)
  const operations = []
  const instrumented = source.replace('const db = cloud.database()', `const db = cloud.database()
const migrationMetrics = db.command.aggregate
delete db.command.aggregate
const originalTransaction = db.runTransaction
db.runTransaction = function (callback) {
  const operations = migrationMetrics.begin()
  return originalTransaction.call(db, transaction => callback({
    collection(name) {
      const collection = transaction.collection(name)
      return { doc(id) {
        const document = collection.doc(id)
        return {
          get() { operations.push(['get', name, id]); return document.get() },
          update(args) { operations.push(['update', name, id]); return document.update(args) },
        }
      } }
    },
  }))
}`)
  assert.notEqual(instrumented, source)
  const cloud = loadCloud(rows, [], {
    sourceText: instrumented, momentOrderVersion: 2, momentTimeVersion: 0,
    aggregate: { operators: { begin() { const batch = []; operations.push(batch); return batch } } },
    failRead: (name, selected) => failRead?.(name, selected, rows, cloud),
  })
  cloud.setTimelineVersion(7)
  return { ...cloud, rows, foreign, operations }
}

const measure = cloud => ({
  transactions: cloud.operations.length,
  documentOperations: cloud.operations.flat().length,
  migrationReads: cloud.queries.filter(read => read.name === 'moments' && read.type === 'get' && read.limit === 100).length,
  largestTransaction: Math.max(...cloud.operations.map(batch => batch.length)),
})

const projected = response => response.items.map(({ id, momentDate }) => [id, momentDate])
const actions = cloud => Promise.all([
  cloud.call('listMoments', { cursor: null, locationKey: '30,121', limit: 12 }),
  cloud.call('searchMoments', { cursor: null, keyword: 'history', limit: 12 }),
  cloud.call('listMoments', { dayMemoryDate: day }),
  cloud.call('listMoments', { skip: 4, limit: 12, mediaFilter: 'image' }),
])

test('#65 concurrent old-space reads reduce migration transactions on the same 127 documents', async () => {
  const cloud = fixture()
  const result = await actions(cloud)
  assert.deepEqual(result.map(page => page.items.length), [12, 12, 40, 12])
  assert.equal(result[2].timelineVersion, 8)
  assert.deepEqual(projected(result[0]), projected(result[1]))
  assert.deepEqual(projected(result[0]), projected(result[2]).slice(0, 12))
  assert.deepEqual(projected(result[3]), projected(result[2]).slice(4, 16))
  assert.equal(result[3].total, 127)
  assert.ok(cloud.rows.slice(0, -1).every(row => row.momentDate === day &&
    [timestamp, null].includes(row.createdAt) && row.hasImage && row.locationKey === '30.0000,121.0000'))
  assert.equal(cloud.foreign.createdAt, '')
  assert.equal(cloud.foreign.locationKey, undefined)
  const after = measure(cloud)
  assert.ok(after.largestTransaction <= 20)
  assert.ok(after.transactions <= 28)
  assert.equal(after.migrationReads, 4)
  if (before) {
    const baseline = fixture({ source: before })
    await actions(baseline)
    const comparison = measure(baseline)
    assert.deepEqual((await actions(baseline)).map(projected), result.map(projected))
    assert.ok(after.transactions < comparison.transactions)
    assert.ok(after.migrationReads < comparison.migrationReads)
    console.log('  baseline → current', comparison, after)
  }
  const stale = await cloud.call('listMoments', {
    dayMemoryDate: day, dayMemoryCursor: result[2].nextCursor, expectedTimelineVersion: 7,
  })
  assert.equal(stale.timelineChanged, true)
  assert.equal(stale.timelineVersion, 8)
  const warm = await actions(cloud)
  assert.deepEqual(warm.map(projected), result.map(projected))
  assert.deepEqual(measure(cloud), after)
})

test('#65 fresh transaction reads preserve a later edit and do not overwrite its timeline version', async () => {
  let edited = false
  const cloud = fixture({ failRead(name, selected, rows, cloud) {
    if (edited || name !== 'moments') return
    edited = true
    const row = rows.find(record => record._id === idFor(1))
    Object.assign(row, { momentDate: '2024-09-03', sortAt: 123, createdAt: timestamp + 1,
      location: { ...place, latitude: 31 }, locationKey: '31.0000,121.0000', images: [], hasImage: false })
    cloud.setTimelineVersion(12)
  } })
  const [first, second] = await Promise.all(Array.from({ length: 2 }, () => cloud.call('listMoments', { dayMemoryDate: day })))
  assert.equal(first.timelineVersion, 13)
  assert.deepEqual(first, second)
  const row = cloud.rows.find(record => record._id === idFor(1))
  assert.deepEqual([row.momentDate, row.sortAt, row.createdAt, row.locationKey, row.hasImage],
    ['2024-09-03', 123, timestamp + 1, '31.0000,121.0000', false])
  const originalOffset = await cloud.call('listMoments', { skip: 0, mediaFilter: 'image' })
  assert.equal(originalOffset.total, 126)
  assert.equal(row.hasImage, false)
})

function dateOnlyRace(otherRows = []) {
  const old = post('old', 30, 121, { momentDate: '', createdAt: timestamp, content: 'history', authorRole: 'A' })
  const cloud = loadCloud([old, ...otherRows], [], {
    momentOrderVersion: 2, momentTimeVersion: 1,
    failRead(name, rows) {
      if (name === 'moments' && rows.includes(old) && !old.momentDate) cloud.setTimelineVersion(8)
    },
  })
  cloud.setTimelineVersion(7)
  return cloud
}

test('#65 a write during date-only migration invalidates first-page revalidation', async () => {
  for (const action of ['listMoments', 'searchMoments']) {
    const cloud = dateOnlyRace()
    const result = await cloud.call(action, { cursor: null, expectedTimelineVersion: 7, keyword: 'history' })
    assert.equal(result.timelineUnchanged, undefined, `${action} returned unchanged for stale version 7`)
    assert.equal(result.timelineVersion, 8)
    assert.deepEqual(projected(result), [['old', day]])
    const warm = await cloud.call(action, { cursor: null, expectedTimelineVersion: 8, keyword: 'history' })
    assert.equal(warm.timelineUnchanged, true)
  }
})

test('#65 date-only migration propagates the latest version to date, history, detail and recap reads', async () => {
  const cursor = { momentDate: day, createdAt: timestamp, id: 'old' }
  const datePage = await dateOnlyRace().call('listMoments', { dayMemoryDate: day })
  assert.equal(datePage.timelineVersion, 8)
  assert.deepEqual(projected(datePage), [['old', day]])
  const staleDay = await dateOnlyRace().call('listMoments', {
    dayMemoryDate: day, dayMemoryCursor: cursor, expectedTimelineVersion: 7,
  })
  assert.equal(staleDay.timelineChanged, true)
  assert.equal(staleDay.timelineVersion, 8)

  const today = new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 10)
  const staleHistory = await dateOnlyRace().call('getOnThisDay', {
    historyPreview: true, date: today, cursor, expectedTimelineVersion: 7,
  })
  assert.equal(staleHistory.changed, true)
  assert.equal(staleHistory.timelineVersion, 8)

  const newer = post('new', 30, 121, { momentDate: day, createdAt: timestamp + 1, authorRole: 'B' })
  const detail = dateOnlyRace([newer])
  const neighbors = await detail.call('getMomentNeighbors', {
    momentId: 'old', versioned: true,
    positionHint: { timelineVersion: 8, filterKey: JSON.stringify(['space', ...Array(7).fill(null)]),
      index: 1, total: 2, fromId: 'new', direction: 'next' },
  })
  assert.deepEqual([neighbors.timelineVersion, neighbors.index, neighbors.total, neighbors.prevId], [8, 2, 2, 'new'])
  assert.equal(detail.queries.filter(query => query.name === 'moments' && query.type === 'count').length, 0)

  const recap = dateOnlyRace([newer])
  const period = { year: 2024, month: 10 }
  const summary = await recap.call('getMomentsStats', { ...period, recapPrepareSameDay: true })
  assert.equal(summary.total, 2)
  assert.equal(summary.recapCandidates.version, 8)
  assert.deepEqual(JSON.parse(JSON.stringify(summary.recapCandidates.pairs)), [[day, 'old', 'new']])
  const sameDay = await recap.call('getMomentsStats', { ...period, recapSameDay: true, recapCandidates: summary.recapCandidates })
  assert.equal(sameDay.sameDayStatus, 'complete')
  assert.equal(sameDay.sameDay.length, 1)
})

test('#65 filtered pages use the latest snapshot after query-field migration', async () => {
  const rows = [post('old', 30, 121, { momentDate: day, images: ['local-photo'] })]
  const cloud = loadCloud(rows, [], {
    failRead(name, selected) {
      if (name === 'moments' && selected.includes(rows[0]) && rows[0].locationKey === undefined) cloud.setTimelineVersion(8)
    },
  })
  cloud.setTimelineVersion(7)
  const page = await cloud.call('listMoments', { cursor: null, mediaFilter: 'image', expectedTimelineVersion: 7 })
  assert.equal(page.timelineUnchanged, undefined)
  assert.equal(page.timelineVersion, 8)
  assert.deepEqual(projected(page), [['old', day]])
})

test('#65 a failed migration releases the space and resumes with only unfinished writes', async () => {
  let rejectPage = true
  const cloud = fixture({ failRead(name, selected) {
    if (rejectPage && name === 'moments' && selected[0]?._id === idFor(100)) throw new Error('synthetic second page failure')
  } })
  const payload = { cursor: null, limit: 3 }
  const failed = await Promise.all([cloud.invoke('listMoments', payload), cloud.invoke('listMoments', payload)])
  assert.ok(failed.every(response => !response.ok && /synthetic second page failure/.test(response.error)))
  assert.equal(cloud.operations.length, 10)
  rejectPage = false
  const resumed = await cloud.call('listMoments', payload)
  assert.equal(resumed.timelineVersion, 8)
  assert.equal(cloud.operations.length, 14)
  assert.ok(cloud.operations.slice(10).flat().filter(([, name]) => name === 'moments')
    .every(([, , id]) => id >= idFor(100)))
})
