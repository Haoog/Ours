const assert = require('node:assert/strict')
const { readFileSync } = require('node:fs')
const path = require('node:path')
const test = require('node:test')
const vm = require('node:vm')

const source = readFileSync(path.join(__dirname, '../cloudfunctions/ours/index.js'), 'utf8')
const payload = { coupleId: 'space', momentId: 'post' }
const summary = (likedByA, likedByB) => ({ likedByA, likedByB, count: Number(likedByA) + Number(likedByB) })

function mount() {
  const couple = { _id: 'space', memberA: { openid: 'a' }, memberB: { openid: 'b' } }
  const moment = { id: 'post', ...payload, kind: 'post', createdAt: Date.UTC(2026, 10, 20) }
  const likes = new Map()
  const records = {
    couples: new Map([['space', couple]]),
    moments: new Map([['post', moment]]),
    moment_likes: likes,
    moment_comments: new Map(),
  }
  let tail = Promise.resolve()
  let likeQueries = 0
  let failRead = () => false
  const doc = (name, id) => ({
    async get() { return { data: records[name].get(id) } },
    async set({ data }) { records[name].set(id, { ...data, _id: id }) },
  })
  const db = {
    command: { in: values => ({ values }), gt: value => ({ gt: value }) },
    collection(name) {
      return { doc: id => doc(name, id), where(filter) {
        let size = 100
        let fields
        return {
          orderBy(field, direction) {
            assert.deepEqual([field, direction], ['_id', 'asc'])
            return this
          },
          field(selection) { fields = selection; return this },
          limit(value) { size = value; return this },
          async get() {
            if (name === 'moment_likes') {
              likeQueries++
              if (failRead(filter)) throw new Error('likes query unavailable')
            }
            const data = [...records[name].keys()].sort().map(id => records[name].get(id)).filter(row =>
              Object.entries(filter).every(([key, value]) => {
                if (value?.values) return value.values.includes(row[key])
                if (value?.gt) return row[key] > value.gt
                return row[key] === value
              })
            ).slice(0, size).map(row => fields ? Object.fromEntries(Object.keys(fields).map(key => [key, row[key]])) : row)
            return { data }
          },
        }
      } }
    },
    async runTransaction(callback) {
      const previous = tail
      let release
      tail = new Promise(resolve => { release = resolve })
      await previous
      try {
        await callback({ collection: name => ({ doc: id => doc(name, id) }) })
      } finally {
        release()
      }
    },
  }
  const context = vm.createContext({
    exports: {},
    console: { warn() {} },
    require: name => name === 'wx-server-sdk' ? { init() {}, database: () => db } : require(name),
  })
  vm.runInContext(source + `
    globalThis.actions = { getMomentLikes, setMomentLike, toggleMomentLike, enrichMomentsList };
  `, context)
  const call = async (action, ...args) => JSON.parse(JSON.stringify(await context.actions[action](...args)))
  return {
    likes,
    list: (items = [moment], role = 'A') => call('enrichMomentsList', items, 'space', role, couple),
    get: (openid = 'a') => call('getMomentLikes', openid, payload),
    set: (openid, liked) => call('setMomentLike', openid, { ...payload, liked }),
    toggle: openid => call('toggleMomentLike', openid, payload),
    addLegacy: (id, openid, role) => likes.set(id, { ...payload, openid, role, _id: id }),
    failReadWhen: predicate => { failRead = predicate },
    likeQueries: () => likeQueries,
    moment,
  }
}

test('列表点赞按批次保留未知与已确认的零，正常批次只读一次', async () => {
  const cloud = mount()
  cloud.addLegacy('like-a', 'a', 'A')
  cloud.failReadWhen(filter => filter.momentId.values?.includes('bad-0'))
  const failed = Array.from({ length: 20 }, (_, index) => ({ ...cloud.moment, id: `bad-${index}` }))
  const all = await cloud.list([...failed, cloud.moment, { ...cloud.moment, id: 'zero' }])
  for (const item of all.slice(0, 20)) {
    assert.equal(item.likesUnknown, true)
    assert.equal(Object.hasOwn(item, 'likedByMe'), false)
    assert.equal(Object.hasOwn(item, 'likeCount'), false)
  }
  assert.deepEqual(all.slice(20).map(item => [item.likedByMe, item.likeCount]), [[true, 1], [false, 0]])
  assert.equal(cloud.likeQueries(), 2)
})

test('写入完成后统计算失败仍确认当前成员，正常回执保留原字段', async () => {
  const cloud = mount()
  assert.deepEqual(await cloud.set('a', true), summary(true, false))
  assert.equal(cloud.likeQueries(), 1)
  cloud.failReadWhen(() => true)
  assert.deepEqual(await cloud.set('b', true), { ...summary(false, true), summaryUnavailable: true })
  assert.deepEqual(await cloud.toggle('a'), { ...summary(false, false), summaryUnavailable: true })
  await assert.rejects(cloud.get(), /likes query unavailable/)
  cloud.failReadWhen(() => false)
  assert.deepEqual(await cloud.get(), summary(false, true))
})

test('系统动态的点赞是写前确定拒绝，不返回结果不确定标记', async () => {
  const cloud = mount()
  cloud.moment.kind = 'system'
  await assert.rejects(cloud.set('a', true), error => {
    assert.equal(error.message, '系统动态不能点赞')
    assert.equal(error.definiteLikeRejection, true)
    assert.equal(Object.hasOwn(error, 'resultUncertain'), false)
    return true
  })
  assert.equal(cloud.likes.size, 0)
})

test('重复历史点赞跨页去重，取消覆盖残留，旧版切换和并发仍尊重 A/B', async () => {
  const cloud = mount()
  for (let i = 0; i < 110; i++) cloud.addLegacy(`old-a-${i}`, 'a', 'A')
  cloud.addLegacy('old-b', 'b', 'B')
  cloud.addLegacy('departed', 'former-member', 'A')
  assert.deepEqual(await cloud.get('b'), summary(true, true))
  assert.deepEqual(await cloud.toggle('a'), summary(false, true))
  cloud.addLegacy('old-a-late', 'a', 'A')
  assert.deepEqual(await cloud.get('b'), summary(false, true))
  const [asA] = await cloud.list()
  const [asB] = await cloud.list(undefined, 'B')
  assert.deepEqual([asA.likedByMe, asB.likedByMe, asA.likeCount, asB.likeCount], [false, true, 1, 1])
  await Promise.all([cloud.set('a', true), cloud.set('b', false), cloud.set('a', true)])
  assert.deepEqual(await cloud.get(), summary(true, false))
  await Promise.all([cloud.toggle('a'), cloud.toggle('a')])
  assert.deepEqual(await cloud.get(), summary(true, false))
  await assert.rejects(cloud.set('outsider', true), /无权访问/)
})
