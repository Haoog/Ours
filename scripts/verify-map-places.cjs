const assert = require('node:assert/strict')
const test = require('node:test')
const { execFileSync } = require('node:child_process')
const { loadCloud, post } = require('./verify-map-boundaries.cjs')

function memory(id, latitude, longitude, location, fields = {}) {
  return post(id, latitude, longitude, { ...fields, location: { ...location, latitude, longitude } })
}

test('#46 同名异地各自开合辑，同坐标换名仍同组，历史无坐标按名称回退', async () => {
  const rows = [
    memory('same-name-a', 30, 121, { name: '万达广场', address: '上海市' }),
    memory('same-name-b', 31, 121, { name: '万达广场', address: '苏州市吴中区' }),
    memory('new-name-z', '30.00002', '121', { name: '城市广场', address: '上海市' }, { momentDate: '2024-10-13' }),
    memory('legacy-a', undefined, undefined, { name: '万达广场' }),
    memory('legacy-z', null, null, { name: ' 万达广场 ' }),
    memory('other-month', 32, 121, { name: '万达广场' }, { momentDate: '2024-09-12' }),
  ]
  const { call } = loadCloud(rows)
  const { places: map } = await call('listMapPlaces', { deferCoverUrls: true })
  const { places } = await call('listMomentCollections')
  assert.deepEqual(new Map(places.map(({ key, count }) => [key, count])), new Map([
    ['30.0000,121.0000', 2], ['31.0000,121.0000', 1], ['32.0000,121.0000', 1], ['name:万达广场', 2],
  ]))
  assert.ok(map.every(({ id, momentCount }) => places.some(({ key, count }) => id === key && count === momentCount)))
  assert.equal(places.find(place => place.key === '30.0000,121.0000').name, '城市广场')
  for (const [locationKey, expected] of [
    ['30.0000,121.0000', ['new-name-z', 'same-name-a']],
    ['31.0000,121.0000', ['same-name-b']],
    ['name:万达广场', ['legacy-z', 'legacy-a']],
  ]) {
    const page = await call('listMoments', { locationKey, cursor: null })
    assert.deepEqual(page.items.map(item => item.id), expected)
  }
  const recap = await call('getMomentsStats', { year: 2024, month: 10 })
  assert.equal(recap.placeCount, 3)
})

test('旧空间首次按月查足迹使用迁移后的版本和日期', async () => {
  const cloud = loadCloud([
    post('legacy-october', 30, 121, { momentDate: null, createdAt: null, time: 1728720000000 }),
    post('legacy-september', 31, 121, { momentDate: null, createdAt: null, time: 1726142400000 }),
  ], [], { momentOrderVersion: 0, momentTimeVersion: 0 })
  const options = { month: '2024-10', deferCoverUrls: true, versioned: true, mapProtocol: 2 }
  assert.deepEqual(await cloud.call('listMapPlaces', { ...options, expectedTimelineVersion: 0, expectedMapProtocol: 2 }),
    { timelineVersion: 0, unchanged: true, month: '2024-10', mapProtocol: 2 })
  assert.equal(cloud.queries.filter(query => query.name === 'moments').length, 0)
  const result = await cloud.call('listMapPlaces', options)
  assert.equal(result.timelineVersion, 1)
  assert.deepEqual(result.places.map(place => [place.latestMomentId, place.latestMomentDate]), [['legacy-october', '2024-10-12']])
  const reads = cloud.queries.filter(query => query.name === 'moments').length
  assert.deepEqual(await cloud.call('listMapPlaces', options), result)
  assert.equal(cloud.queries.filter(query => query.name === 'moments').length, reads)
})

test('城市优先采用结构化字段或行政地址，未知单列且仍保留足迹', async () => {
  const rows = [
    memory('structured', 30, 121, { name: '同一站', city: '杭州市', address: '上海市黄浦区' }),
    memory('structured-nested', 30, 121, { name: '老站名', address_component: { city: '杭州市' } }),
    memory('address-province', 31, 121, { name: '饭店甲', address: '江苏省南京市玄武区中山路' }),
    memory('address-municipality', 32, 121, { name: '饭店乙', address: '中国上海市' }),
    memory('address-district', 33, 121, { name: '饭店丙', address: '成都市武侯区人民南路' }),
    memory('street-only', 34, 121, { name: '饭店丁', address: '中山路24号' }),
    memory('district-only', 35, 121, { name: '饭店戊', city: '市辖区', address: '朝阳区' }),
    memory('shop-in-address', 36, 121, { name: '新怡超市', address: '新怡超市朝阳区店' }),
    memory('market-in-address', 37, 121, { name: '大市场', address: '三元里市场荔湾区店' }),
    memory('nested-city', 38, 121, { name: '夜景', city: '未知城市', addressComponent: { city: ' 西安市 ' } }),
    memory('autonomous-region', 39, 121, { name: '公园', address: '新疆维吾尔自治区伊犁哈萨克自治州伊宁市' }),
    memory('street-admin', 40, 121, { name: '小馆', address: '东莞市东城街道东城路' }),
    memory('hk', 41, 121, { name: '展馆', address: '香港特別行政區九龍尖沙咀' }),
    memory('macau', 42, 121, { name: '展馆', address: '澳門氹仔' }),
  ]
  const { places, cities, unknownCityMomentCount } = await loadCloud(rows).call('listMapPlaces', { deferCoverUrls: true })
  assert.equal(places.length, 13)
  assert.deepEqual(new Map(cities.map(({ name, count }) => [name, count])), new Map([
    ['杭州市', 2], ['南京市', 1], ['上海市', 1], ['成都市', 1], ['西安市', 1],
    ['伊犁哈萨克自治州', 1], ['东莞市', 1], ['香港', 1], ['澳门', 1],
  ]))
  assert.equal(unknownCityMomentCount, 4)
  assert.equal(cities.reduce((sum, city) => sum + city.count, unknownCityMomentCount), rows.length)
})

test('整改 T2 云端站点旧名、正文交集与月内首尾', async () => {
  const west = { name: '新站名', address: '同一条街' }
  const east = { name: '新站名', address: '同一条街' }
  const token = '摘要边界后的专有词'
  const content = `${'前'.repeat(56)}${token}`
  const rows = [
    memory('month-last', 30, 121, west, { content, authorRole: 'A', momentDate: '2024-10-28' }),
    memory('month-old-name', 30, 121, { ...west, name: '旧站名' }, { content, authorRole: 'B', momentDate: '2024-10-01' }),
    memory('all-first', 30, 121, west, { content, authorRole: 'A', momentDate: '2024-09-16' }),
    memory('other-station', 31, 121, east, { content, authorRole: 'A', momentDate: '2024-10-28' }),
    memory('historical', null, null, { name: '新站名' }, { content, authorRole: 'A', momentDate: '2024-10-28' }),
  ]
  const { call } = loadCloud(rows)
  const { places } = await call('listMomentCollections', { placeAliases: true })
  const station = places.find(place => place.aliases?.includes('旧站名'))
  assert.equal(station.key, '30.0000,121.0000')
  const month = await call('getMomentsStats', { year: 2024, month: 10, recapPlaces: true })
  assert.deepEqual([month.placeCount, month.mappedPlaceCount, month.historicalPlaces],
    [3, 2, [{ key: 'name:新站名', name: '新站名', count: 1 }]])
  const { places: map } = await call('listMapPlaces', { month: '2024-10', deferCoverUrls: true, mapProtocol: 2 })
  assert.equal(map.find(place => place.id === station.key).latestMomentContent, `${'前'.repeat(56)}…`)
  const match = await call('searchMoments', { locationKey: station.key, authorFilter: 'me',
    momentDate: '2024-10-28', keyword: token, cursor: null, searchListProjection: true })
  assert.deepEqual(match.items.map(item => item.id), ['month-last'])
  assert.ok(match.items[0].content.includes(token))
  const visits = scope => call('listMapPlaceVisits', { placeId: station.key, expectedTimelineVersion: 0, ...scope })
  const monthly = await visits({ month: '2024-10' })
  const history = await visits({})
  assert.deepEqual([monthly.first.id, monthly.recent[0].id, monthly.total], ['month-old-name', 'month-last', 2])
  assert.deepEqual([history.first.id, history.recent[0].id, history.total], ['all-first', 'month-last', 3])
  console.log(`T2 摘要正文 56 字，全文命中=${match.items[0].id}；月首尾=${monthly.first.id}/${monthly.recent[0].id}，全历史首条=${history.first.id}`)
})

test('整改 T2 V3 同一大样本的首批足迹与按日三页', async () => {
  const date = '2024-10-12'
  const records = Array.from({ length: 1600 }, (_, index) => {
    const station = index % 64
    return memory(`memory-${String(index).padStart(4, '0')}`, 30 + station / 100, 121, { name: `站 ${station}` }, {
      momentDate: index < 93 ? date : `2024-09-${String(index % 28 + 1).padStart(2, '0')}`,
      createdAt: 1728720000000 + index, authorRole: index % 2 ? 'A' : 'B',
      content: `${'合成正文'.repeat(200)} ${index}`,
      images: [`https://fixture.invalid/${index}.jpg`], voice: null,
    })
  })
  const previous = process.env.OURS_PREVIOUS_CLOUD_REF || '9f75610f19b627ec5d4e0c8bf7389169ce7fd813'
  const oldSource = execFileSync('git', ['show', `${previous}:cloudfunctions/ours/index.js`], { encoding: 'utf8' })
  const old = loadCloud(structuredClone(records), [], { sourceText: oldSource })
  const current = loadCloud(structuredClone(records))
  const measure = async (cloud, action, payload) => {
    const start = cloud.queries.length
    const data = await cloud.call(action, payload)
    const queries = cloud.queries.slice(start)
    return { data, queries: queries.length, docs: queries.reduce((sum, query) => sum + (query.ids?.length ?? 0), 0),
      dbBytes: queries.reduce((sum, query) => sum + (query.bytes ?? 0), 0), bytes: Buffer.byteLength(JSON.stringify(data)) }
  }
  const mapOptions = { deferCoverUrls: true, versioned: true, mapProtocol: 2 }
  const mapBefore = await measure(old, 'listMapPlaces', mapOptions)
  const mapAfter = await measure(current, 'listMapPlaces', mapOptions)
  assert.deepEqual(mapAfter.data.places.map(place => place.id).sort(), mapBefore.data.places.map(place => place.id).sort())
  assert.equal(mapAfter.data.places.length, 64)
  assert.ok(mapAfter.data.places[0].latestMomentId && mapAfter.data.places[0].latestMomentContent)
  assert.ok(mapAfter.bytes < mapBefore.bytes && mapAfter.dbBytes < mapBefore.dbBytes / 5)
  assert.equal(mapAfter.docs - records.length, 64, 'only the latest body and media per station are fetched')
  assert.equal(mapAfter.queries, mapBefore.queries + 1)
  const note = (label, value) => `${label} ${value.queries} 查询 / ${value.docs} 文档 / DB ${value.dbBytes} B / 回包 ${value.bytes} B`
  console.log(`T2 V3 ${records.length} 条、64 站，${note('足迹旧云', mapBefore)} → ${note('当前', mapAfter)}`)
  const expected = records.slice(0, 93).reverse().map(row => row._id)
  const ids = await (async () => {
    const result = []
    let cursor
    for (const offset of [0, 40, 80]) {
      const oldDay = await measure(old, 'listMoments', { year: 2024, month: 10, skip: offset, limit: 40 })
      const day = await measure(current, 'listMoments', { dayMemoryDate: date, dayMemoryIncludeVoice: true,
        ...(cursor ? { dayMemoryCursor: cursor, expectedTimelineVersion: 0 } : {}) })
      const pageIds = day.data.items.map(item => item.id)
      assert.deepEqual(pageIds, oldDay.data.items.filter(item => item.momentDate === date).map(item => item.id))
      assert.equal(day.data.hasMore, offset < 80)
      assert.equal(day.queries, 1)
      assert.equal(day.data.items.length, Math.min(40, expected.length - offset))
      result.push(...pageIds)
      cursor = day.data.nextCursor
      console.log(`T2 V3 日期第 ${offset / 40 + 1} 页 ${pageIds.length} 条，${note('旧云整月页', oldDay)} → ${note('当前按日', day)}`)
    }
    return result
  })()
  assert.deepEqual(ids, expected)
})

test('500 条足迹、100 站只接受连续的正文变更记录', async () => {
  const records = Array.from({ length: 500 }, (_, index) => {
    const station = index % 100
    return post(`place-${index}`, 30 + station / 100, 121, {
      createdAt: 1728720000000 + index, authorRole: 'A', content: `原文 ${index}`,
    })
  })
  records.push(post('unlocated', undefined, undefined, { location: null, authorRole: 'A' }))
  const cloud = loadCloud(records)
  const options = { deferCoverUrls: true, versioned: true, mapProtocol: 2 }
  const initial = await cloud.call('listMapPlaces', options)
  assert.equal(initial.places.length, 100)
  const measured = async payload => {
    const offset = cloud.queries.length
    const response = await cloud.call('listMapPlaces', { ...options, expectedMapProtocol: 2, ...payload })
    const reads = cloud.queries.slice(offset).filter(query => query.name === 'moments')
    return { response, calls: reads.length, rows: reads.reduce((n, query) => n + (query.ids?.length ?? 0), 0) }
  }
  assert.deepEqual(await measured({ expectedTimelineVersion: 0, acceptContentEdits: true }), {
    response: { timelineVersion: 0, unchanged: true, mapProtocol: 2 }, calls: 0, rows: 0,
  })
  assert.deepEqual(await measured({}), { response: initial, calls: 0, rows: 0 })
  const projections = cloud.queries.filter(query => query.fields?.['location.latitude'])
  assert.ok(projections.length > 0 && projections.every(query => !query.fields.sortAt && !query.fields.time))
  await cloud.call('updateMoment', { momentId: 'unlocated', content: '无地点改文' })
  const before = await measured({ expectedTimelineVersion: 0 })
  assert.deepEqual([before.calls, before.rows], [7, 600])
  const readEdits = version => measured({ expectedTimelineVersion: version, acceptContentEdits: true })
  const noLocation = await readEdits(0)
  assert.deepEqual(noLocation, { response: { timelineVersion: 1, mapProtocol: 2, contentEdits: [] }, calls: 0, rows: 0 })
  await cloud.call('updateMoment', { momentId: 'place-0', content: '历史回忆改文' })
  const historical = await readEdits(1)
  assert.deepEqual(historical.response.contentEdits, [{ id: 'place-0', content: '历史回忆改文' }])
  assert.ok(!initial.places.some(place => place.latestMomentId === 'place-0'))
  assert.deepEqual([historical.calls, historical.rows], [0, 0])
  await cloud.call('updateMoment', { momentId: 'place-400', content: '最近回忆改文' })
  const latest = await readEdits(2)
  assert.deepEqual(latest.response.contentEdits, [{ id: 'place-400', content: '最近回忆改文' }])
  assert.ok(initial.places.some(place => place.latestMomentId === 'place-400'))
  assert.deepEqual([latest.calls, latest.rows], [0, 0])
  cloud.setTimelineVersion(4) // A writer without content-edit records.
  await cloud.call('updateMoment', { momentId: 'unlocated', content: '兼容空缺版本' })
  const gap = await readEdits(3)
  assert.deepEqual([gap.calls, gap.rows], [7, 600])
  assert.equal(gap.response.places.find(place => place.latestMomentId === 'place-400').latestMomentContent, '最近回忆改文')
  await cloud.call('updateMoment', { momentId: 'place-400', momentDate: '2024-10-01' })
  const moved = await readEdits(5)
  assert.deepEqual([moved.calls, moved.rows], [7, 600])
  assert.ok(!moved.response.places.some(place => place.latestMomentId === 'place-400'))
  console.log(`足迹 500 条/100 站，普通版本变化 ${before.calls} 批/${before.rows} 条 → 无地点、历史和最新正文分别 ${noLocation.calls}/${historical.calls}/${latest.calls} 批，缺标记与改日保守重读 ${gap.calls}/${moved.calls} 批`)
})
