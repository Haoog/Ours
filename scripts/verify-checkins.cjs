const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const { AsyncLocalStorage } = require('node:async_hooks')

const [cloudSource] = process.argv.slice(2).filter(arg => !arg.startsWith('--'))
const source = fs.readFileSync(cloudSource || path.join(__dirname, '../cloudfunctions/ours/index.js'), 'utf8')
const date = '2026-01-01'
const previousDay = '2025-12-31'
const startOfDay = Date.parse('2025-12-31T16:00:00Z')

function setup(streak = {}) {
  const state = {
    time: startOfDay,
    conflicts: 0,
    couples: { space: {
      _id: 'space', memberA: { openid: 'a' }, memberB: { openid: 'b' },
      streakDays: 0, ...streak,
      backgroundFileID: 'cloud://synthetic/background.jpg', mediaCleanup: { queued: { readyAt: 1 } },
    } },
    checkins: {}, moments: {},
  }
  const actor = new AsyncLocalStorage()
  const versions = new Map()
  const names = ['couples', 'checkins', 'moments']
  const copy = value => JSON.parse(JSON.stringify(value))
  const apply = (collection, id, row) => {
    state[collection][id] = row
    const key = `${collection}/${id}`
    versions.set(key, (versions.get(key) || 0) + 1)
  }
  const collection = (name, rows, write) => {
    function query(filter, limit = 100) {
      return {
        limit: size => query(filter, size),
        orderBy: () => query(filter, limit),
        async get() {
          const data = Object.values(rows).filter(row => Object.entries(filter).every(([key, value]) => {
            if (value?.gt !== undefined) return row[key] > value.gt
            if (value?.gte !== undefined) return row[key] >= value.gte && row[key] <= value.lte
            return row[key] === value
          })).sort((a, b) => a._id.localeCompare(b._id)).slice(0, limit)
          return { data: copy(data) }
        },
      }
    }
    return {
      where: query,
      doc: id => ({
        async get() {
          if (name === 'checkins') await state.onCheckinRead?.()
          if (!rows[id]) throw new Error('DOCUMENT_NOT_EXIST')
          return { data: copy(rows[id]) }
        },
        async set({ data }) {
          if (name === 'moments' && state.fail === 'card') throw new Error('temporary failure writing card')
          write(id, { ...copy(data), _id: id })
        },
        async update({ data }) {
          if (data.lastStreakDate && state.fail === 'streak') throw new Error('temporary failure updating streak')
          assert.ok(rows[id])
          write(id, { ...rows[id], ...copy(data) })
        },
      }),
    }
  }
  const db = {
    command: {
      set: value => value,
      gt: gt => ({ gt }),
      gte: gte => ({ and: ({ lte }) => ({ gte, lte }) }),
      lte: lte => ({ lte }),
    },
    collection: name => collection(name, state[name], (id, row) => apply(name, id, row)),
    async runTransaction(fn) {
      for (let attempt = 0; attempt < 10; attempt++) {
        const original = new Map(versions)
        const snapshot = Object.fromEntries(names.map(name => [name, copy(state[name])]))
        const writes = []
        const transaction = { collection: name => collection(name, snapshot[name], (id, row) => {
          snapshot[name][id] = row
          writes.push([name, id, row])
        }) }
        const result = await fn(transaction)
        if (writes.some(([name, id]) => versions.get(`${name}/${id}`) !== original.get(`${name}/${id}`))) {
          state.conflicts++
          continue
        }
        for (const [name, id, row] of writes) apply(name, id, row)
        if (state.loseResponse && writes.some(([name]) => name === 'checkins')) {
          state.loseResponse = false
          throw new Error('ETIMEDOUT after commit')
        }
        return result
      }
      throw new Error('synthetic transaction conflicts exhausted')
    },
  }
  const cloud = {
    init() {}, database: () => db, getWXContext: () => ({ OPENID: actor.getStore() }),
    openapi: { security: { msgSecCheck: async () => {
      await state.onModeration?.()
      return { result: { suggest: 'pass' } }
    } } },
  }
  class Clock extends Date {
    constructor(...args) { super(...(args.length ? args : [state.time])) }
    static now() { return state.time }
  }
  const context = vm.createContext({ exports: {}, Date: Clock, console, process,
    require: name => name === 'wx-server-sdk' ? cloud : require(name) })
  vm.runInContext(source, context)
  const call = (openid, action, payload = {}) => actor.run(openid, () => context.exports.main({
    action, payload: { coupleId: 'space', ...payload },
  }))
  return { state, call }
}

const checkin = (state, id, role, day = date, coupleId = 'space') => {
  state.checkins[id] = { _id: id, coupleId, date: day, openid: role.toLowerCase(), role, note: '旧记录' }
}
const savedCard = (state, id, day, streakDays) => {
  state.moments[id] = { _id: id, coupleId: 'space', kind: 'system', systemKind: 'checkin', checkinDate: day,
    meta: { date: day, streakDays } }
}
const cards = (state, day = date) => Object.values(state.moments).filter(card => card.checkinDate === day)
const rows = (state, day = date) => Object.values(state.checkins).filter(row => row.date === day)
const ok = async promise => {
  const result = await promise
  assert.equal(result.ok, true, result.error)
  return result.data
}

async function verifyDelayedDatedWrite() {
  const { state, call } = setup()
  const first = await ok(call('b', 'addCheckin', { expectedDate: date }))
  assert.equal(first.checkin.date, date)
  // The client sent this on the previous Beijing day. The server first sees it after midnight.
  const delayed = await call('a', 'addCheckin', { expectedDate: previousDay })
  const status = await ok(call('a', 'getCheckinState', { date }))
  console.log(`日期边界：旧日请求成功=${delayed.ok}，今天本人已签=${status.hasCheckedIn}，当日系统卡=${cards(state).length}`)
  assert.equal(delayed.ok, false, '过期日期请求不应写入次日')
  assert.match(delayed.error, /签到日期已变更/)
  assert.equal(status.hasCheckedIn, false)
  assert.equal(status.bothChecked, false)
  assert.equal(rows(state).length, 1)
  assert.equal(cards(state).length, 0)
  console.log('PASS: a dated request arriving after midnight does not sign in or create a system card for the new day')
}

async function main() {
  if (process.argv.includes('--probe-delayed-day')) return verifyDelayedDatedWrite()
  await verifyDelayedDatedWrite()
  {
    const { state, call } = setup({ lastStreakDate: '2025-12-30', streakDays: 7 })
    const initial = JSON.stringify(state.couples.space)
    assert.equal((await ok(call('a', 'getCheckinState'))).streakDays, 0)
    assert.equal(JSON.stringify(state.couples.space), initial, 'reading a missed day does not mutate the space')
    assert.equal((await ok(call('a', 'addCheckin'))).streakDays, 0)
    assert.equal((await ok(call('b', 'addCheckin'))).streakDays, 1)
    assert.equal(state.couples.space.lastStreakDate, date)
    console.log('PASS: empty-day gap reads zero and the next pair restarts at one')
  }
  {
    const { state, call } = setup({ lastStreakDate: date, streakDays: 5 })
    checkin(state, 'old-a', 'A')
    checkin(state, 'old-b', 'B')
    checkin(state, 'prior-a', 'A', previousDay)
    savedCard(state, 'old-system-card', date, 5)
    const retry = await ok(call('b', 'addCheckin', { note: '不覆盖原签到' }))
    assert.equal(retry.checkin.id, 'old-b')
    assert.equal(retry.checkin._id, 'old-b')
    assert.equal(retry.checkin.note, '旧记录')
    assert.equal(retry.streakDays, 5)
    assert.equal(cards(state).length, 1)
    assert.equal(cards(state)[0]._id, 'old-system-card')
    const history = await ok(call('a', 'getCheckinState', { date: previousDay }))
    assert.equal(history.bothChecked, false)
    assert.equal(history.hasCheckedIn, true)
    assert.equal(history.streakDays, 5)
    checkin(state, 'other', 'A', date, 'other-space')
    const monthly = await ok(call('a', 'listCheckins', { year: 2026, month: 1 }))
    assert.deepEqual(Array.from(monthly, row => row.id), ['old-a', 'old-b'])
    assert.equal((await call('stranger', 'getCheckinState')).ok, false)
    assert.equal((await call('stranger', 'listCheckins', { year: 2026, month: 1 })).ok, false)
    console.log('PASS: old IDs and monthly history survive, while yesterday’s single row leaves today’s completed streak intact')
  }
  for (const failure of ['card', 'streak']) {
    const { state, call } = setup({ lastStreakDate: previousDay, streakDays: 7 })
    assert.equal((await ok(call('a', 'addCheckin'))).streakDays, 7)
    state.fail = failure
    assert.equal((await call('b', 'addCheckin')).ok, false)
    assert.equal(rows(state).length, 1)
    assert.equal(cards(state).length, 0)
    assert.equal(state.couples.space.streakDays, 7)
    assert.equal(state.couples.space.lastStreakDate, previousDay)
    state.fail = null
    assert.equal((await ok(call('b', 'addCheckin'))).streakDays, 8)
    assert.equal(cards(state)[0].meta.streakDays, 8)
    assert.equal(rows(state).length, 2)
    console.log(`PASS: ${failure} failure rolls back a new second check-in and replay completes it`)
  }
  for (const failure of ['card', 'streak']) {
    const hasStreak = failure === 'card'
    const { state, call } = setup({ lastStreakDate: hasStreak ? date : previousDay, streakDays: hasStreak ? 8 : 7 })
    checkin(state, 'old-a', 'A')
    checkin(state, 'old-b', 'B')
    state.onModeration = () => assert.fail('a legacy replay must not resubmit a note for moderation')
    state.fail = failure
    assert.equal((await call('b', 'addCheckin', { note: '原签到已通过审核' })).ok, false)
    assert.equal(rows(state).length, 2)
    assert.equal(cards(state).length, 0)
    assert.equal(state.couples.space.streakDays, hasStreak ? 8 : 7)
    state.fail = null
    const retry = await ok(call('b', 'addCheckin', { note: '原签到已通过审核' }))
    assert.equal(retry.checkin.id, 'old-b')
    assert.equal(retry.streakDays, 8)
    assert.equal(cards(state).length, 1)
    assert.equal(cards(state)[0].meta.streakDays, 8)
    assert.equal((await ok(call('a', 'addCheckin'))).streakDays, 8)
    assert.equal(cards(state).length, 1)
    console.log(`PASS: ${failure} failure on two legacy rows can be repaired without new check-ins`)
  }
  {
    const { state, call } = setup({ lastStreakDate: previousDay, streakDays: 3 })
    checkin(state, 'old-a', 'A')
    savedCard(state, 'old-system-card', date, 4)
    const result = await ok(call('b', 'addCheckin'))
    assert.equal(result.bothChecked, true)
    assert.equal(result.streakDays, 4)
    assert.equal(state.couples.space.lastStreakDate, date)
    assert.deepEqual(rows(state).map(row => row.role).sort(), ['A', 'B'])
    assert.deepEqual(cards(state).map(card => card._id), ['old-system-card'])
    console.log('PASS: a new row pairs with a legacy row and reuses an existing legacy card')
  }
  {
    const { state, call } = setup()
    let arrivals = 0
    let release
    const barrier = new Promise(resolve => { release = resolve })
    state.onCheckinRead = () => {
      if (++arrivals === 3) release()
      return barrier
    }
    const responses = await Promise.all(['a', 'a', 'b'].map(user => ok(call(user, 'addCheckin'))))
    assert.equal(responses[0].checkin.id, responses[1].checkin.id)
    assert.deepEqual(rows(state).map(row => row.role).sort(), ['A', 'B'])
    assert.equal(cards(state).length, 1)
    assert.equal(state.couples.space.streakDays, 1)
    assert.ok(state.conflicts > 0)
    assert.equal(state.couples.space.backgroundFileID, 'cloud://synthetic/background.jpg')
    assert.deepEqual(state.couples.space.mediaCleanup, { queued: { readyAt: 1 } })
    assert.deepEqual(state.couples.space.spaceGate, { tickets: {}, backup: null })
    console.log('PASS: forced concurrent A+A+B produces two rows, one card and one streak increment')
  }
  {
    const { state, call } = setup()
    await ok(call('a', 'addCheckin'))
    state.loseResponse = true
    assert.equal((await call('b', 'addCheckin')).transient, true)
    const retry = await ok(call('b', 'addCheckin'))
    assert.equal(retry.streakDays, 1)
    assert.equal(cards(state).length, 1)
    assert.equal(rows(state).length, 2)
    console.log('PASS: retry after a committed response timeout returns the existing check-in')
  }
  {
    const { state, call } = setup()
    state.couples.space.spaceGate = { tickets: {}, backup: { token: 'backup', expiresAt: state.time + 1000 } }
    assert.equal((await call('a', 'addCheckin')).ok, false)
    assert.equal((await ok(call('a', 'getCheckinState'))).streakDays, 0)
    assert.equal(state.couples.space.spaceGate.backup.token, 'backup')
    assert.equal(rows(state).length, 0)
    state.time += 2000
    state.onModeration = async () => {
      const payload = { background: true }
      assert.match((await call('b', 'runMediaCleanup', payload)).error, /正在备份或处理其他操作/)
      assert.match((await call('b', 'startBackup')).error, /正在备份或处理其他操作/)
      assert.deepEqual(state.couples.space.mediaCleanup, { queued: { readyAt: 1 } })
      state.time += 16 * 60 * 1000
    }
    assert.match((await call('a', 'addCheckin', { note: 'expire lease' })).error, /操作窗口已结束/)
    assert.equal(rows(state).length, 0)
    console.log('PASS: signup, exclusive backup and background cleanup respect the space gate and lease expiry')
  }
  {
    const { state, call } = setup()
    state.time = startOfDay - 2
    const legacy = await ok(call('a', 'addCheckin', { date }))
    assert.equal(legacy.checkin.date, previousDay, 'legacy date is still ignored')
    state.time++
    state.onModeration = () => { state.time++ }
    assert.match((await call('b', 'addCheckin', { expectedDate: previousDay, note: 'cross midnight' })).error, /签到日期已变更/)
    assert.equal(rows(state, previousDay).length, 1)
    assert.equal(cards(state, previousDay).length, 0)
    assert.equal(rows(state).length, 0)
    assert.equal((await ok(call('b', 'addCheckin'))).bothChecked, false)
    const completed = await ok(call('a', 'addCheckin'))
    assert.equal(completed.streakDays, 1)
    assert.equal(completed.checkin.date, date)
    assert.equal(cards(state)[0].createdAt, startOfDay)
    assert.equal(cards(state)[0].sortAt, startOfDay)
    console.log('PASS: UTC+8 year rollover separates days and rejects a request that crosses midnight before writing')
  }
}

main().catch(error => { console.error(error); process.exitCode = 1 })
