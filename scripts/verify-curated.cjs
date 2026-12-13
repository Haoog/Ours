const assert = require('node:assert/strict')
const test = require('node:test')
const fs = require('node:fs')
const vm = require('node:vm')
const ts = require('typescript')
const { curatedService } = require('../cloudfunctions/ours/curated')
const { loadCloud, post } = require('./verify-map-boundaries.cjs')

test('合辑候选过滤锁定胶囊和系统记录，保留旧普通回忆及下一页游标', async () => {
  const cursor = { id: 'locked' }
  const calls = []
  const exports = {}
  const source = fs.readFileSync(require.resolve('../miniprogram/subpages/curated/curated-service.ts'), 'utf8')
  vm.runInNewContext(ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText, {
    exports,
    require: name => name.endsWith('/cloud-api') ? { callOurs(action, payload, options) {
      calls.push([action, payload, options])
      return { nextCursor: cursor, items: [
        { id: 'locked', capsuleLocked: true, unlockDate: '2099-04-01', images: ['cloud://hidden/photo'] },
        { id: 'system', systemKind: 'checkin' }, { id: 'legacy', content: '旧回忆', images: [] },
        { id: 'opened', capsuleUnlocked: true, hasPhoto: true, mediaLabel: '照片' },
      ] }
    } } : {},
  })
  const result = await exports.listCandidates('home', null)
  assert.deepEqual(Array.from(result.items, item => item.id), ['legacy', 'opened'])
  assert.equal(result.nextCursor, cursor)
  assert.doesNotMatch(JSON.stringify(result.items), /locked|2099-04-01|cloud:\/\/hidden/)
  assert.equal(calls[0][1].curatedPreview, true)
  assert.equal(calls[0][2].fresh, true)
})

test('合辑条目与书架封面响应编辑，即刻换缓存键并拒绝旧封面回执', async () => {
  let page, component, onEdit, onVisible
  const listState = { followMomentEdits(listener) { onEdit = listener; return () => { onEdit = undefined } } }
  const session = { status: 'ready', openid: 'reader', coupleId: 'home', role: 'B' }
  const media = new Map()
  const calls = []
  const modules = {
    'moments-list-state': listState, theme: { getThemeStyle: () => '', syncTheme() {} },
    session: { getSession: () => session },
    'collection-covers': { readCollectionCover(id, version) {
      calls.push([id, version])
      return new Promise(resolve => media.set(version, resolve))
    } },
  }
  for (const name of ['subpages/curated/curated', 'components/collection-cover/collection-cover']) {
    const source = fs.readFileSync(require.resolve(`../miniprogram/${name}.ts`), 'utf8')
    vm.runInNewContext(ts.transpileModule(source, {
      compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.CommonJS },
    }).outputText, {
      exports: {}, require: id => modules[id.split('/').pop()], Page: def => { page = def },
      Component: def => { component = def }, wx: {},
    })
  }
  page.setData = patch => Object.assign(page.data, patch)
  page.onLoad({})
  page.reader = JSON.stringify(['reader', 'home', 'B'])
  page.data.books = [{ id: 'book', coverId: 'shelf-photo', version: 2 }]
  page.data.book = { id: 'book', version: 2, items: [{ id: 'entry-photo' }] }
  const jacket = {
    properties: { sourceId: 'entry-photo', version: 2, refreshKey: 0 }, data: { ...component.data },
    setData(patch) { Object.assign(this.data, patch) },
    createIntersectionObserver() {
      return { relativeToViewport() { return this }, observe(_, listener) { onVisible = listener }, disconnect() {} }
    },
    ...component.methods,
  }
  component.lifetimes.ready.call(jacket)
  onVisible({ intersectionRatio: 1 })
  assert.deepEqual(calls, [['entry-photo', 2]])
  page.onHide()
  onEdit('unrelated')
  assert.equal(Object.keys(page.data.coverRefreshKeys).length, 0)
  onEdit('shelf-photo')
  assert.ok(page.data.coverRefreshKeys['shelf-photo'] < 0)
  onEdit('entry-photo')
  jacket.properties.refreshKey = page.data.coverRefreshKeys['entry-photo']
  assert.ok(jacket.properties.refreshKey < page.data.coverRefreshKeys['shelf-photo'])
  component.observers['sourceId, version, refreshKey'].call(jacket)
  assert.deepEqual(calls.at(-1), ['entry-photo', jacket.properties.refreshKey])
  const newCover = { src: 'https://example.test/new.jpg' }
  media.get(jacket.properties.refreshKey)(newCover)
  await Promise.resolve()
  media.get(2)({ src: 'https://example.test/old.jpg' })
  await Promise.resolve()
  assert.equal(jacket.data.cover, newCover)
  const template = fs.readFileSync(require.resolve('../miniprogram/subpages/curated/curated.wxml'), 'utf8')
  assert.match(template, /refresh-key="\{\{coverRefreshKeys\[item\.coverId\] \|\| 0\}\}"/)
  assert.match(template, /refresh-key="\{\{coverRefreshKeys\[item\.id\] \|\| 0\}\}"/)
  component.lifetimes.detached.call(jacket)
  page.onUnload()
  assert.equal(onEdit, undefined)
})

function fixture() {
  const spaces = { home: { members: ['A', 'B'] } }
  const moments = Object.fromEntries(['a', 'b', 'foreign', 'system'].map((id, i) => [id, {
    _id: id, coupleId: i === 2 ? 'away' : 'home', kind: i === 3 ? 'system' : 'post',
    authorRole: i ? 'B' : 'A', content: id, momentDate: `2026-01-0${i + 1}`, images: ['private-image'],
  }]))
  const reads = []
  const projections = []
  const moderated = []
  const collection = name => ({
    doc: id => ({ read: () => structuredClone((name === 'moments' ? moments : spaces)[id]),
      update: ({ data }) => { assert.equal(name, 'couples'); Object.assign(spaces[id], structuredClone(data)) } }),
    where: ({ coupleId, _id }) => ({ field: fields => ({ limit: limit => ({ get: () => {
      projections.push(fields)
      reads.push(limit)
      return { data: Object.values(moments).filter(row => row.coupleId === coupleId && _id.includes(row._id)).slice(0, limit) }
    } }) }) }),
  })
  let queue = Promise.resolve()
  const db = { collection, command: { in: ids => ids }, runTransaction(fn) {
    const result = queue.then(() => fn({ collection }))
    queue = result.catch(() => {})
    return result
  } }
  const service = curatedService({ db, optionalDoc: (ref, id) => ref.doc(id).read(), roleOf: (user, space) => space.members.includes(user),
    requireMember: (user, id) => { if (!spaces[id]?.members.includes(user)) throw Error('无权'); return { couple: spaces[id] } },
    assertSpaceWriteMember(user, space) {
      if (!space?.members.includes(user)) throw new Error('无权')
    },
    assertReadSucceeded(result, name) {
      assert.equal(name, 'couples')
      assert.equal(result?.errCode || 0, 0)
    },
    assertTextSafe(user, title, label) {
      moderated.push({ user, title, label })
      if (title === '审核拒绝') throw Error('审核未通过')
    },
    momentTextPreview: row => ({ id: row._id, content: row.content, momentDate: row.momentDate }),
  })
  const write = (user, change) => service.write(user, { coupleId: 'home', bookId: 'book', ...change })
  const read = (bookId, user = 'A') => service.read(user, { coupleId: 'home', bookId })
  return { moments, spaces, reads, projections, moderated, read, write }
}

test('旧空间由任一成员新建，重试保留一本；跨空间和系统记录不可选', async () => {
  const f = fixture()
  assert.deepEqual(await f.read(), [])
  const create = { op: 'create', title: '  共编  ' }
  await f.write('B', create)
  const [created] = await f.read()
  assert.ok(created.updatedAt > 0)
  await f.write('B', create)
  assert.deepEqual(await f.read(), [{ id: 'book', title: '共编', count: 0, version: 1, updatedAt: created.updatedAt, coverId: '', coverHasPhoto: false }])
  await assert.rejects(f.read('book', 'guest'), /无权/)
  for (const momentId of ['foreign', 'system', 'gone']) await assert.rejects(f.write('A', { op: 'add', momentId, version: 1 }), /不可用/)
  await assert.rejects(f.write('guest', { op: 'add', momentId: 'a', version: 1 }), /无权/)
})

test('争用同一版本只接受一个操作，重读后可继续；重放移动不会重复执行', async () => {
  const f = fixture()
  await f.write('A', { op: 'create', title: '两天' })
  const add = (momentId, version) => ({ op: 'add', momentId, version })
  const results = await Promise.allSettled([f.write('A', add('b', 1)), f.write('B', add('a', 1))])
  assert.deepEqual(results.map(r => r.status), ['fulfilled', 'rejected'])
  await f.write('B', add('a', 2))
  const move = { op: 'up', momentId: 'a', version: 3 }
  await f.write('B', move); await f.write('B', move)
  const book = await f.read('book')
  assert.equal(book.version, 4)
  assert.deepEqual(book.items.map(i => i.authorRole), ['A', 'B'])
  assert.ok(!JSON.stringify(f.spaces).includes('private-image'))
  f.moments.a.content = '改过的原文'
  assert.equal((await f.read('book')).items[0].content, '改过的原文')
  delete f.moments.a
  assert.deepEqual((await f.read('book')).items[0], { id: 'a', unavailable: true })
  await f.write('A', { op: 'remove', momentId: 'a', version: 4 })
  assert.deepEqual((await f.read('book')).items.map(i => i.id), ['b'])
  assert.ok(f.moments.b)
})

test('删除空合辑可安全重试；伙伴刚选入旧编号回忆时拒绝删除', async () => {
  const f = fixture()
  const id = '十月.旧回忆'
  f.moments[id] = { ...f.moments.a, _id: id, content: '', voices: [{ fileID: 'voice' }] }
  await f.write('A', { op: 'create', title: '旧事' })
  await f.write('B', { op: 'add', momentId: id, version: 1 })
  const item = (await f.read('book')).items[0]
  assert.equal(item.hasPhoto, true)
  assert.equal(item.mediaLabel, '照片 · 语音')
  await assert.rejects(f.write('A', { op: 'removeEmpty', version: 1 }), /已有更新/)
  await f.write('A', { op: 'remove', momentId: id, version: 2 })
  await f.write('B', { op: 'removeEmpty', version: 3 })
  await f.write('B', { op: 'removeEmpty', version: 3 })
  assert.deepEqual(await f.read(), [])
  assert.ok(f.moments[id])
})

test('书架兼容旧合辑，图片封面随排序更新', async () => {
  const f = fixture()
  f.spaces.home.curatedBooks = [
    { id: 'book', title: '旧合辑', ids: ['a'], version: 1 },
    { id: 'legacy', title: '旧空合辑', ids: [] },
  ]
  assert.deepEqual(await f.read(), [
    { id: 'book', title: '旧合辑', count: 1, version: 1, updatedAt: 0, coverId: 'a', coverHasPhoto: true },
    { id: 'legacy', title: '旧空合辑', count: 0, version: 1, updatedAt: 0, coverId: '', coverHasPhoto: false },
  ])
  for (const [op, momentId, version, coverId, count] of [
    ['add', 'b', 1, 'a', 2], ['up', 'b', 2, 'b', 2], ['down', 'b', 3, 'a', 2], ['remove', 'a', 4, 'b', 1],
  ]) {
    f.spaces.home.curatedBooks[0].updatedAt = 0
    await f.write('A', { op, momentId, version })
    const [book] = await f.read()
    assert.ok(book.updatedAt > 0)
    assert.deepEqual(book, { id: 'book', title: '旧合辑', count, version: version + 1, updatedAt: book.updatedAt, coverId, coverHasPhoto: true })
  }
  assert.deepEqual(f.reads, [1, 2, 2, 2, 1])
})

test('书架优先选文字之后的照片或视频封面，并合并查询重复引用', async () => {
  const f = fixture()
  f.moments.a.images = []
  f.moments.voice = { ...f.moments.a, _id: 'voice', voices: [{ fileID: 'voice-file' }] }
  f.moments.video = { ...f.moments.a, _id: 'video', videos: ['video-file'], videoCover: 'video-cover' }
  f.moments.clip = { ...f.moments.video, _id: 'clip', videoCover: '' }
  f.spaces.home.curatedBooks = [
    { id: 'photos', title: '照片', ids: ['a', 'b', 'video'] },
    { id: 'videos', title: '视频', ids: ['voice', 'clip', 'foreign', 'system', 'video', 'b'] },
    { id: 'text', title: '原文', ids: ['a', 'voice'] },
  ]
  assert.deepEqual((await f.read()).map(({ coverId, coverHasPhoto }) => [coverId, coverHasPhoto]), [
    ['b', true], ['video', true], ['a', false],
  ])
  assert.deepEqual(f.reads, [7])

  const { videoCover, videos } = f.moments.video
  const cloud = loadCloud([post('video', 30, 121, { content: '视频', videoCover, videos })])
  assert.deepEqual(await cloud.call('getCollectionCovers', { ids: ['video'] }), [{ id: 'video', excerpt: '视频', src: videoCover }])
})

test('文字合辑只用仍可读的回忆作封面，与封面接口共用历史条目口径', async () => {
  const f = fixture()
  const invalid = ['deleted', 'foreign', 'system', 'checkin', 'unknown-kind']
  const legacy = { _id: 'legacy', coupleId: 'home', content: '旧日原文' }
  f.moments.legacy = legacy
  f.moments.checkin = { ...legacy, _id: 'checkin', systemKind: 'checkin', images: ['private-image'] }
  f.moments['unknown-kind'] = { ...legacy, _id: 'unknown-kind', kind: 'other' }
  f.spaces.home.curatedBooks = [
    { id: 'text', title: '旧日', ids: [...invalid, 'legacy'] },
    { id: 'gone', title: '失效', ids: invalid },
  ]
  assert.deepEqual((await f.read()).map(({ coverId, coverHasPhoto }) => [coverId, coverHasPhoto]), [
    ['legacy', false], ['', false],
  ])
  const cloud = loadCloud([post('legacy', 30, 121, { kind: undefined, content: legacy.content }),
    post('checkin', 30, 121, { systemKind: 'checkin' }), post('unknown-kind', 30, 121, { kind: 'other' })])
  assert.deepEqual(await cloud.call('getCollectionCovers', { ids: [...invalid, 'legacy'] }), [
    { id: 'legacy', excerpt: legacy.content, src: '' },
  ])
})

test('改名校验标题和版本，同一请求重试只写一次', async () => {
  const f = fixture()
  const rename = { op: 'rename', title: '  新名字  ', version: 1 }
  await assert.rejects(f.write('A', rename), /合辑不存在/)
  f.spaces.home.curatedBooks = [{ id: 'book', title: '旧合辑', ids: ['a'], version: 1 }]
  for (const title of ['  ', '字'.repeat(33), 123]) {
    await assert.rejects(f.write('B', { ...rename, title }), /1 至 32/)
  }
  await assert.rejects(f.write('B', { ...rename, title: ' 审核拒绝 ' }), /审核未通过/)
  await assert.rejects(f.write('guest', rename), /无权/)
  assert.equal(await f.write('B', rename), 'book')
  assert.deepEqual(f.moderated.at(-1), { user: 'B', title: '新名字', label: '合辑名称' })
  const [updated] = await f.read()
  assert.ok(updated.updatedAt > 0)
  assert.deepEqual(updated, { id: 'book', title: '新名字', count: 1, version: 2, updatedAt: updated.updatedAt, coverId: 'a', coverHasPhoto: true })
  assert.equal(await f.write('B', rename), 'book')
  await assert.rejects(f.write('B', { ...rename, title: '不同请求' }), /合辑已有更新，请刷新后再试/)
  await assert.rejects(f.write('A', rename), /合辑已有更新，请刷新后再试/)
  assert.deepEqual(await f.read(), [updated])
})

test('删除非空合辑保留回忆，旧版本拒绝删除，成功后可重试', async () => {
  const f = fixture()
  await f.write('A', { op: 'create', title: '共编' })
  await f.write('A', { op: 'create', bookId: 'keep', title: '另一本' })
  await f.write('B', { op: 'add', momentId: 'a', version: 1 })
  const remove = { op: 'removeBook', version: 2 }
  await assert.rejects(f.write('guest', remove), /无权/)
  await assert.rejects(f.write('A', { ...remove, version: 1 }), /合辑已有更新，请刷新后再试/)
  await assert.rejects(f.write('A', { ...remove, op: 'removeEmpty' }), /只有空合辑可以删除/)
  assert.deepEqual((await f.read('book')).items.map(item => item.id), ['a'])
  assert.equal(await f.write('A', remove), 'book')
  assert.equal(await f.write('A', remove), 'book')
  assert.deepEqual((await f.read()).map(book => book.id), ['keep'])
  assert.ok(f.moments.a)
})

test('满 80 条的合辑只查一次并保留顺序，残留的外空间引用隐藏内容', async () => {
  const f = fixture()
  const ids = Array.from({ length: 79 }, (_, i) => `id${i}`)
  for (const id of ids) f.moments[id] = { ...f.moments.a, _id: id }
  f.spaces.home.curatedBooks = [{ id: 'book', title: '旧相册', version: 1, ids: [...ids.reverse(), 'foreign'] }]
  const book = await f.read('book')
  assert.deepEqual(f.reads, [80])
  assert.deepEqual(book.items.map(item => item.id), [...ids, 'foreign'])
  assert.deepEqual(book.items.at(-1), { id: 'foreign', unavailable: true })
})

function reelUtils() {
  return Object.fromEntries(['moods', 'async-pool'].map(name => {
    const exports = {}
    const source = fs.readFileSync(require.resolve(`../miniprogram/utils/${name}.ts`), 'utf8')
    vm.runInNewContext(ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.CommonJS } }).outputText,
      { exports })
    return [name, exports]
  }))
}

test('80 条单本投影放映零补读，久置或写版本变化只重读一次，拒绝缓存中的已删与重锁回忆', async () => {
  const f = fixture()
  const ids = Array.from({ length: 80 }, (_, i) => 'photo' + i)
  f.spaces.home.curatedBooks = [{ id: 'book', title: '相册', version: 1, ids }]
  for (const id of ids) f.moments[id] = { ...f.moments.a, _id: id }
  Object.assign(f.moments.photo0, { mood: 'sunset', location: { name: '桥', address: '河畔', latitude: 32 },
    voices: [{ fileID: 'voice', duration: 7, extra: 'secret' }, { fileID: 'other', duration: 9 }] })
  for (const [i, duration] of [undefined, -1, NaN, Infinity, '4'].entries()) f.moments[ids[i + 1]].voices = [{ fileID: 'bad', duration }]
  const { mediaFields, mediaSummary } = require('../cloudfunctions/ours/curated')
  assert.deepEqual(mediaSummary(f.moments.photo0), { hasPhoto: true, mediaLabel: '照片 · 语音' })
  let page, reads = 0, details = 0, revision = 1, fail = false
  const covers = []
  const session = { status: 'ready', openid: 'reader', coupleId: 'home', role: 'A' }
  const modules = {
    ...reelUtils(), session: { getSession: () => session }, theme: { getThemeStyle: () => '' }, haptics: { lightHaptic() {} },
    'cloud-api': { getHomeWriteRevision: () => revision },
    'curated-service': { async readBook(space, id) {
      reads++
      assert.equal(space, 'home')
      if (fail) throw Error('offline')
      return f.read(id)
    } },
    store: { async getMoment() { details++; return {} } },
    'cloud-url-cache': { resolveCloudUrls: async () => ({ voice: 'https://media.test/voice' }) },
    'collection-covers': { async readCollectionCover(id, key) {
      covers.push([id, key])
      return { src: 'https://media.test/' + id }
    } },
  }
  const source = fs.readFileSync(require.resolve('../miniprogram/subpages/curated/curated.ts'), 'utf8')
  vm.runInNewContext(ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.CommonJS } }).outputText,
    { exports: {}, require: name => modules[name.split('/').pop()], Page: def => { page = def }, wx: { showToast() {} } })
  page.setData = patch => Object.assign(page.data, patch)
  page.space = 'home'
  page.reader = JSON.stringify(['reader', 'home', 'A'])
  page.data.book = await page.loadBook('book', page.epoch)
  for (const field of ['mood', 'voices.duration', 'location.name', 'location.address']) {
    assert.equal(f.projections[0][field], true)
    assert.equal(mediaFields[field], undefined)
  }
  const items = page.data.book.items
  assert.deepEqual(items[0].voices, [{ fileID: 'voice', duration: 7 }])
  assert.deepEqual(items[0].location, { name: '桥', address: '河畔' })
  assert.ok(items.slice(1, 6).every(item => item.voices[0].duration === 0))
  assert.ok(items.slice(6).every(item => item.mood === '' && item.voices.length === 0))
  await page.openReel()
  assert.deepEqual([page.data.reelSlides.length, reads, details], [80, 1, 0])
  const first = page.data.reelSlides[0]
  assert.deepEqual([first.moodLabel, first.voiceDuration, first.location], ['晚霞', 7, '桥'])
  page.closeMedia()
  covers.length = 0
  page.bookSnapshot.at -= 30_000
  delete f.moments.photo1
  f.moments.photo0.unlockDate = '2099-01-01'
  await page.openReel()
  assert.deepEqual([page.data.reelSlides.length, reads, details], [78, 2, 0])
  assert.deepEqual(page.data.book.items[0], { id: 'photo0', unavailable: true })
  assert.deepEqual(covers.map(([id]) => id), ids.slice(2))
  assert.ok(covers.every(([, key]) => key < 0))
  page.closeMedia()
  revision++
  delete f.moments.photo2
  f.spaces.home.curatedBooks[0].version++
  await page.openReel()
  assert.deepEqual([page.data.reelSlides.length, reads, details, page.data.book.version], [77, 3, 0, 2])
  page.closeMedia()
  revision++
  fail = true
  covers.length = 0
  await page.openReel()
  assert.deepEqual([reads, details, covers.length, page.data.reelSlides.length, page.data.reelLoading], [4, 0, 0, 0, false])
  fail = false
  const cancelled = page.openReel()
  page.closeMedia()
  await cancelled
  assert.equal(page.bookSnapshot, null, '取消的单本回执不能给旧书续期')
  assert.deepEqual([reads, covers.length, page.data.reelSlides.length], [5, 0, 0])
  page.data.bookmark = { source: 'book', id: 'photo3' }
  delete f.moments.photo3
  await page.resumeReel()
  assert.equal(page.data.bookmark, null)
  assert.deepEqual([reads, details, covers.length, page.data.reelSlides.length], [6, 0, 0, 0])
  await page.openReel()
  assert.deepEqual([reads, details, page.data.reelSlides.length], [6, 0, 76])
})

test('合辑放映只收有效照片，明信片和异步请求随离页清理', async () => {
  let page, release, failSigning
  const calls = []
  const session = { status: 'ready', openid: 'reader', coupleId: 'home', role: 'B' }
  const modules = {
    session: { getSession: () => session }, theme: { getThemeStyle: () => '', syncTheme() {} }, haptics: { lightHaptic() {} },
    'cloud-api': { getHomeWriteRevision: () => 0 },
    store: { getMoment: async id => {
      assert.equal(id, 'picture')
      return { mood: 'sunset', voices: [{ fileID: 'cloud://voice', duration: 8 }] }
    } },
    'cloud-url-cache': { resolveCloudUrls: async ids => {
      assert.deepEqual([...ids], ['cloud://voice'])
      if (failSigning) throw new Error('voice unavailable')
      return { 'cloud://voice': 'https://media.test/voice.mp3' }
    } },
    ...reelUtils(),
    'collection-covers': { readCollectionCover: async (id, version) => {
      calls.push([id, version])
      if (id === 'locked') return null
      if (id === 'bad') return { src: 'cloud://unsigned' }
      return new Promise(resolve => { release = resolve })
    } },
  }
  const source = fs.readFileSync(require.resolve('../miniprogram/subpages/curated/curated.ts'), 'utf8')
  vm.runInNewContext(ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.CommonJS } }).outputText,
    { exports: {}, require: name => modules[name.split('/').pop()], Page: def => { page = def }, wx: {} })
  page.setData = patch => Object.assign(page.data, patch)
  page.reader = JSON.stringify(['reader', 'home', 'B'])
  page.data.book = { id: 'book', title: '合辑', version: 2, items: [
    { id: 'locked', hasPhoto: true }, { id: 'unavailable', hasPhoto: true, unavailable: true },
    { id: 'explicitly-locked', hasPhoto: true, capsuleLocked: true, voices: [{ fileID: 'cloud://locked', duration: 8 }] },
    { id: 'picture', hasPhoto: true, momentDate: '2025-04-02', location: { name: '公园' } }, { id: 'bad', hasPhoto: true },
  ] }
  page.bookSnapshot = { id: 'book', version: 2, at: Date.now(), revision: 0 }
  const open = page.openReel()
  release({ src: 'https://media.test/picture.jpg', original: 'https://media.test/full.jpg', fileID: 'cloud://original', excerpt: '去公园散步' })
  await open
  assert.deepEqual(calls, [['locked', 2], ['picture', 2], ['bad', 2]])
  const [slide] = page.data.reelSlides
  assert.equal(page.data.reelSlides.length, 1)
  assert.deepEqual({ ...slide }, { id: 'picture', momentId: 'picture', src: 'https://media.test/picture.jpg', printSource: 'https://media.test/full.jpg', fileID: 'cloud://original',
    dateLabel: '2025-04-02', location: '公园', excerpt: '去公园散步', moodLabel: '晚霞',
    voiceUrl: 'https://media.test/voice.mp3', voiceDuration: 8 })
  page.openReelPostcard({ detail: { slide } })
  assert.equal(page.data.postcardFrame, slide)
  assert.equal(page.data.reelSlides.length, 0)
  const wxml = fs.readFileSync(require.resolve('../miniprogram/subpages/curated/curated.wxml'), 'utf8')
  assert.match(wxml, /mood-label="{{postcardFrame.moodLabel}}"[^>]+bind:previewstart="onPostcardPreviewStart" bind:previewcancel="onPostcardPreviewCancel"/)
  page.onPostcardPreviewStart()
  page.onHide()
  page.onPostcardPreviewCancel()
  assert.equal(page.data.postcardFrame, slide)
  const refresh = page.refresh
  page.refresh = () => {}
  page.onShow()
  page.refresh = refresh
  assert.equal(page.postcardPreviewing, '')
  assert.equal(page.data.postcardFrame, slide)
  page.onPostcardPreviewStart()
  page.onPostcardPreviewCancel()
  page.onHide()
  assert.equal(page.data.postcardFrame, null)
  failSigning = true
  page.data.book.items.find(item => item.id === 'picture').content = ''
  const silent = page.openReel()
  release({ src: 'https://media.test/picture.jpg', excerpt: '已删旧配文' })
  await silent
  assert.equal(page.data.reelSlides[0].excerpt, '')
  assert.equal(page.data.reelSlides[0].voiceUrl, '')
  assert.equal(page.data.reelSlides[0].moodLabel, '晚霞')
  assert.match(wxml, /initial-index=[^>]+initial-pace=[^>]+initial-ambient=/)
  assert.match(wxml, /mode="moment" edition-label=[^>]+postcardFrame.fileID/)
  assert.match(wxml, /继续放映 ·/)
  const frame = { ...slide, fileID: 'cloud://original' }
  page.data.book.items.push({ id: 'first', hasPhoto: true })
  page.data.reelSlides = [{ id: 'first' }, frame]
  page.openReelPostcard({ detail: { slide: frame, pace: 'brisk', ambient: 'rain' } })
  assert.equal(page.data.postcardFrame.fileID, frame.fileID)
  page.closeReelCard()
  assert.equal(page.data.reelStart.index, 1)
  assert.equal(page.data.reelStart.paused, true)
  assert.equal(page.data.reelStart.pace, 'brisk')
  assert.match(wxml, /<memory-reel[^>]+initial-paused="{{reelStart.paused \|\| false}}"/)
  assert.match(wxml, /<input[^>]+disabled="{{busy}}"[^>]+bindinput="inputTitle"/)
  page.openMoment = id => assert.equal(id, 'picture')
  page.openReelMoment({ detail: { slide: frame } })
  assert.equal(page.data.bookmark.index, 1)
  assert.equal(page.data.bookmark.total, 2)
  page.data.book.items.pop()
  const resume = page.resumeReel()
  release({ src: 'https://media.test/fresh.jpg', fileID: 'cloud://original' })
  await resume
  assert.equal(page.data.reelStart.index, 0)
  assert.equal(page.data.reelSlides[0].src, 'https://media.test/fresh.jpg')
  assert.equal(page.data.reelSlides[0].printSource, 'cloud://original')
  assert.match(wxml, /image-url="{{postcardFrame.printSource[^>]+expect-photo="{{true}}"/)
  assert.equal(page.data.bookmark, null)
  page.selectComponent = id => {
    assert.equal(id, '#story-reel')
    return { bookmarkFrame: () => ({ slide: page.data.reelSlides[0], pace: 'brisk', ambient: 'vinyl', paused: true }) }
  }
  page.onHide()
  assert.equal(page.data.bookmark.id, 'picture')
  assert.equal(page.data.bookmark.paused, true)
  assert.equal(page.data.bookmark.ambient, 'vinyl')
  assert.equal(page.data.reelSlides.length, 0)
  page.refresh = async () => { page.data.ready = true }
  page.onShow()
  await new Promise(setImmediate)
  release({ src: 'https://media.test/resumed.jpg' })
  await new Promise(setImmediate)
  assert.equal(page.data.reelStart.id, 'picture')
  assert.equal(page.data.reelStart.paused, true)
  assert.equal(page.data.reelStart.ambient, 'vinyl')
  page.refresh = refresh
  const late = page.openReel()
  page.onUnload()
  release({ src: 'https://media.test/picture.jpg' })
  await late
  assert.equal(page.data.reelSlides.length, 0)
  assert.equal(page.data.reelLoading, false)
})

test('专页跨页选入、返回、打开原文及离页过期响应', async () => {
  let page, opened, bookEvent, added = false, finish
  const navigation = [], toasts = []
  let session = { status: 'ready', openid: 'reader', coupleId: 'home', role: 'B' }
  const calls = []
  const service = { listBooks: async () => [{ id: 'book', title: '合辑', count: 0 }],
    readBook: async () => ({ id: 'book', title: '合辑', version: added ? 2 : 1,
      items: added ? [{ id: 'removed', unavailable: true }, { id: 'older' }] : [] }),
    editBook: async (space, book, change) => { assert.equal(space, 'home'); assert.equal(change.momentId, 'older'); added = true },
    listCandidates: async (_, cursor) => { calls.push(cursor); return cursor ? { items: [{ id: 'older' }] } : { items: [{ id: 'newer' }], nextCursor: { id: 'newer' } } },
  }
  const modules = { 'cloud-api': { getHomeWriteRevision: () => 0 }, 'curated-service': service, session: { getSession: () => session },
    store: { getCouple: () => ({ id: 'home', memberA: { nickname: '甲' }, memberB: { nickname: '乙' } }) },
    'page-boot': { ensureCloudReadyState: async () => 'ready' }, theme: { getThemeStyle: () => 'dark', syncTheme() {} }, haptics: { lightHaptic() {} } }
  const source = fs.readFileSync(require.resolve('../miniprogram/subpages/curated/curated.ts'), 'utf8')
  vm.runInNewContext(ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.CommonJS } }).outputText,
    { Error, exports: {}, require: name => modules[name.split('/').pop()], Page: def => { page = def }, wx: { navigateTo: opts => {
      opened = opts.url
      navigation.push(opts)
    }, showToast: opts => toasts.push(opts.title) } })
  const patches = []
  page.setData = data => {
    patches.push(data)
    for (const [key, value] of Object.entries(data)) {
      const row = /^visibleRows\[(\d+)\]$/.exec(key)
      if (row) page.data.visibleRows[Number(row[1])] = value
      else page.data[key] = value
    }
  }
  const tap = (id, op) => ({ currentTarget: { dataset: { id, op } } })
  const tick = () => new Promise(resolve => setImmediate(resolve))
  await page.refresh()
  const books = page.data.books
  const listBooks = service.listBooks
  service.listBooks = async () => { throw new Error('暂时连不上，请重试') }
  page.onHide(); await page.refresh()
  assert.equal(page.data.ready, true)
  assert.equal(page.data.books, books)
  assert.equal(page.data.error, '暂时连不上，请重试')
  service.listBooks = listBooks
  await page.refresh()
  assert.equal(page.data.nameA, '甲')
  assert.equal(page.data.nameB, '乙')
  page.inputTitle({ detail: { value: '  ' } })
  assert.equal(page.data.canCreate, false)
  page.inputTitle({ detail: { value: ' 两个人的回忆 ' } })
  assert.equal(page.data.canCreate, true)
  assert.equal(page.data.titleSeed, '')
  page.enter(tap('book')); await tick()
  const template = fs.readFileSync(require.resolve('../miniprogram/subpages/curated/curated.wxml'), 'utf8')
  assert.ok(template.includes('wx:if="{{picking && (hasCandidates || query)}}" class="form candidate-search"'))
  assert.ok(template.includes('wx:elif="{{picking && !hasCandidates && !cursor}}" illustration="book" title="还没有可以选入的回忆"'))
  await page.candidates(false)
  assert.equal(page.data.hasCandidates, true)
  assert.deepEqual(Array.from(page.data.visibleRows, row => row.id), ['newer'])
  const beforeAppend = patches.length
  await page.candidates(true)
  const appendPatches = patches.slice(beforeAppend)
  assert.ok(appendPatches.every(patch => !('rows' in patch) && !('visibleRows' in patch)))
  assert.deepEqual(appendPatches.flatMap(patch => Object.keys(patch).filter(key => key.startsWith('visibleRows['))), ['visibleRows[1]'])
  assert.deepEqual(Array.from(page.data.visibleRows, row => row.id), ['newer', 'older'])
  assert.deepEqual(calls, [null, { id: 'newer' }])
  assert.equal(page.data.cursor, null)
  assert.equal(page.data.hasCandidates, true)
  assert.equal('rows' in page.data, false)
  page.onHide(); await page.refresh()
  assert.equal(page.data.picking, true)
  assert.equal(page.candidateRows.length, 2)
  page.change(tap('older', 'add')); await tick(); page.back()
  assert.equal(page.data.hasCandidates, false)
  assert.equal(page.candidateRows.length, 0)
  page.open(tap('removed'))
  assert.equal(opened, undefined)
  page.open(tap('older'))
  assert.equal(opened, '/pages/moment-detail/moment-detail?id=older&fromCurated=1')
  page.open(tap('older'))
  assert.equal(navigation.length, 1)
  navigation[0].fail()
  assert.deepEqual(toasts, ['暂时无法打开回忆'])
  page.open(tap('older'))
  assert.equal(navigation.length, 2)
  navigation[1].complete({ errMsg: 'navigateTo:fail' })
  page.open(tap('older'))
  assert.equal(navigation.length, 3)
  navigation[2].success({ eventChannel: { emit: (event, data) => { bookEvent = [event, data] } } })
  navigation[2].complete({ errMsg: 'navigateTo:ok' })
  page.open(tap('older'))
  assert.equal(navigation.length, 3)
  page.onShow(); await tick()
  assert.equal(page.navigating, null)
  assert.deepEqual(structuredClone(bookEvent), ['curatedBook', { bookTitle: '合辑', ids: ['older'], owner: ['reader', 'B', 'home'] }])
  service.listCandidates = () => new Promise(resolve => { finish = resolve })
  const pending = page.candidates(false); page.onHide(); finish({ items: [] }); await pending
  assert.equal(page.data.picking, false)

  const displayedBook = page.data.book
  service.readBook = () => new Promise(resolve => { finish = resolve })
  const returnRead = page.refresh()
  await tick()
  assert.equal(page.data.ready, true)
  assert.equal(page.data.refreshingBook, true)
  assert.equal(page.data.book, displayedBook)
  opened = ''
  page.open(tap('older'))
  assert.equal(opened, '')
  finish({ ...displayedBook, title: '更新后的合辑' })
  await returnRead
  assert.equal(page.data.book.title, '更新后的合辑')
  assert.equal(page.data.refreshingBook, false)
  assert.equal(page.data.ready, true)

  const oldReader = page.refresh()
  await tick()
  session = { ...session, openid: 'other-reader' }
  finish(displayedBook)
  await oldReader
  assert.equal(page.data.ready, false)
  await page.refresh()
  assert.equal(page.data.book, null)
  assert.equal(page.data.ready, true)
})

test('新建先保留书架，收录失败可重试，收录成功但返回失败则打开合辑', async () => {
  let page, book, attempts = 0
  const notices = []
  const session = { status: 'ready', openid: 'reader', coupleId: 'home', role: 'A' }
  const modules = {
    'cloud-api': { getHomeWriteRevision: () => 0 },
    'curated-service': {
      listBooks: async () => [],
      editBook: async (_, id, { title }) => { book = { id, title, version: 1, items: [] }; return id },
      readBook: async () => book,
      addToCuratedBook: async (_, version, id) => {
        assert.equal(version, 1)
        if (++attempts === 1) throw new Error('暂时连不上，请重试')
        book = { ...book, version: 2, items: [{ id }] }
      },
    },
    session: { getSession: () => session }, store: { getCouple: () => null },
    'page-boot': { ensureCloudReadyState: async () => 'ready' },
    theme: { getThemeStyle: () => 'dark', syncTheme() {} }, haptics: { lightHaptic() {} },
    'moments-list-state': { followMomentEdits: () => () => {} },
  }
  const source = fs.readFileSync(require.resolve('../miniprogram/subpages/curated/curated.ts'), 'utf8')
  vm.runInNewContext(ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.CommonJS } }).outputText,
    { Error, exports: {}, require: name => modules[name.split('/').pop()], Page: def => { page = def }, wx: {
      setNavigationBarTitle() {},
      showToast: ({ title }) => notices.push(title),
      navigateBack: async () => { notices.push('navigateBack'); throw { errMsg: 'navigateBack:fail' } },
    } })
  page.setData = data => Object.assign(page.data, data)
  const tick = () => new Promise(resolve => setImmediate(resolve))
  page.onLoad({ addMomentId: 'memory' })
  await page.refresh()
  page.toggleCreate()
  page.inputTitle({ detail: { value: '新合辑' } })
  page.create()
  assert.equal(page.data.busy, true)
  page.inputTitle({ detail: { value: '' } })
  assert.equal(page.titleDraft, '新合辑')
  assert.equal(page.data.canCreate, true)
  await tick()
  assert.equal(page.pendingId, '')
  assert.equal(page.titleDraft, '')
  assert.equal(page.data.creating, false)
  assert.equal(page.data.books[0].id, book.id)
  assert.equal(page.data.book, null)
  assert.equal(page.data.error, '暂时连不上，请重试')
  assert.deepEqual(notices, [])
  page.enter({ currentTarget: { dataset: { id: book.id } } }); await tick()
  assert.deepEqual(notices, ['已收录到《新合辑》', 'navigateBack'])
  assert.equal(page.data.error, '')
  assert.equal(page.data.addingFromDetail, false)
  assert.equal(page.data.book.items[0].id, 'memory')
})

test('改名或删除遇旧版本后回读书名、版本与条目，第二次操作成功', async () => {
  const stale = { id: 'book', title: '合辑', version: 1, items: [] }
  const updated = { ...stale, title: '伴侣改过的书名', version: 2, items: [{ id: 'added' }] }
  const session = { status: 'ready', openid: 'reader', coupleId: 'home', role: 'A' }
  const source = fs.readFileSync(require.resolve('../miniprogram/subpages/curated/curated.ts'), 'utf8')
  const script = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.CommonJS } }).outputText
  const conflict = '合辑已有更新，请刷新后再试'
  for (const action of ['rename', 'removeBook']) {
    let page, serverBook = stale
    const calls = []
    const service = {
      listBooks: async () => serverBook ? [serverBook] : [],
      readBook: async (space, id) => { assert.deepEqual([space, id], ['home', stale.id]); return serverBook },
      renameCuratedBook: async (id, version, title) => {
        calls.push(['rename', id, version])
        if (version !== serverBook.version) throw new Error(conflict)
        serverBook = { ...serverBook, title, version: version + 1 }
      },
      removeEmptyCuratedBook: async (id, version) => {
        calls.push(['empty', id, version])
        throw new Error(conflict)
      },
      deleteCuratedBook: async (id, version) => {
        calls.push(['delete', id, version])
        assert.equal(version, serverBook.version)
        serverBook = null
      },
    }
    const modules = { 'cloud-api': { getHomeWriteRevision: () => 0 }, 'curated-service': service, session: { getSession: () => session }, store: { getCouple: () => null },
      'page-boot': { ensureCloudReadyState: async () => 'ready' }, theme: { getThemeStyle: () => 'dark' } }
    const dialogs = []
    vm.runInNewContext(script, { Error, exports: {}, require: name => modules[name.split('/').pop()],
      Page: def => { page = def }, wx: { showModal: async options => {
        dialogs.push(options)
        return { confirm: true, content: '新书名' }
      } } })
    page.setData = data => Object.assign(page.data, data)
    await page.refresh()
    page.setData({ book: stale, organizing: true })
    serverBook = updated

    await page[action]()
    assert.deepEqual(page.data.book, updated)
    assert.equal(page.data.organizing, true)
    assert.equal(page.data.busy, false)
    assert.equal(page.data.error, conflict)

    await page[action]()
    assert.equal(page.data.error, '')
    assert.equal(page.data.busy, false)
    if (action === 'rename') {
      assert.deepEqual(calls, [['rename', stale.id, 1], ['rename', stale.id, 2]])
      assert.equal(dialogs[1].content, updated.title)
      assert.deepEqual(page.data.book, { ...updated, title: '新书名', version: 3 })
    } else {
      assert.deepEqual(calls, [['empty', stale.id, 1], ['delete', stale.id, 2]])
      assert.deepEqual(dialogs.map(dialog => dialog.title), ['删除空合辑？', '删除合辑？'])
      assert.equal(page.data.book, null)
      assert.equal(page.data.books.length, 0)
    }
  }
})

test('改名、删除或刷新遇到合辑已删时返回书架并清空筛选', async () => {
  const book = { id: 'book', title: '合辑', version: 1, items: [] }
  const session = { status: 'ready', openid: 'reader', coupleId: 'home', role: 'A' }
  const toasts = []
  const source = fs.readFileSync(require.resolve('../miniprogram/subpages/curated/curated.ts'), 'utf8')
  const script = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.CommonJS } }).outputText
  for (const deletedDuring of ['rename', 'readAfterRename', 'removeBook', 'readAfterRemove', 'refresh']) {
    let page, reads = 0, lists = 0
    const service = {
      listBooks: async () => { lists++; return lists === 1 ? [book] : [] },
      readBook: async () => { if (++reads > 1) throw new Error('合辑不存在'); return book },
      renameCuratedBook: async () => { if (deletedDuring === 'rename') throw new Error('合辑不存在') },
      removeEmptyCuratedBook: async () => {
        throw new Error(deletedDuring === 'removeBook' ? '合辑不存在' : '合辑已有更新，请刷新后再试')
      },
    }
    const modules = { 'cloud-api': { getHomeWriteRevision: () => 0 }, 'curated-service': service, session: { getSession: () => session }, store: { getCouple: () => null },
      'page-boot': { ensureCloudReadyState: async () => 'ready' }, theme: { getThemeStyle: () => 'dark' } }
    vm.runInNewContext(script, { Error, exports: {}, require: name => modules[name.split('/').pop()],
      Page: def => { page = def }, wx: {
        showModal: async () => ({ confirm: true, content: '新书名' }),
        showToast: ({ title }) => toasts.push(title),
      } })
    page.setData = data => Object.assign(page.data, data)
    await page.refresh()
    page.candidateRows = [{ id: 'row' }]
    page.setData({ book: await service.readBook(), organizing: true, hasCandidates: true,
      visibleRows: [{ id: 'row' }], cursor: { id: 'row' }, query: '之前的筛选' })
    if (deletedDuring === 'refresh') await page.refresh()
    else if (deletedDuring === 'removeBook' || deletedDuring === 'readAfterRemove') await page.removeBook()
    else await page.rename()
    assert.equal(page.data.book, null, deletedDuring)
    assert.equal(page.data.organizing, false)
    assert.equal(page.candidateRows.length, 0)
    assert.equal(page.data.hasCandidates, false)
    assert.equal(page.data.visibleRows.length, 0)
    assert.equal(page.data.cursor, null)
    assert.equal(page.data.query, '')
    assert.equal(page.data.books.length, 0)
    assert.equal(page.data.ready, true)
    assert.equal(page.data.busy, false)
    assert.equal(lists, 2)
  }
  assert.deepEqual(toasts, Array(4).fill('这本合辑已被删除'))
})

test('合辑冲印按候选携带发生日期和地点，换组不锁定首张日期', async () => {
  let page
  const modules = {
    session: { getSession: () => ({ status: 'ready', openid: 'reader', coupleId: 'home', role: 'B' }) },
    theme: { getThemeStyle: () => '' },
    'collection-covers': { readCollectionCover: async id => ({ src: 'https://preview/' + id, original: 'cloud://full/' + id, excerpt: '旧配文' }) },
  }
  const source = fs.readFileSync(require.resolve('../miniprogram/subpages/curated/curated.ts'), 'utf8')
  vm.runInNewContext(ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.CommonJS } }).outputText,
    { exports: {}, require: name => modules[name.split('/').pop()], Page: def => { page = def }, wx: {}, setTimeout, clearTimeout })
  page.setData = patch => Object.assign(page.data, patch)
  page.reader = JSON.stringify(['reader', 'home', 'B'])
  page.data.book = { id: 'b', title: '跨年', version: 1, items: [
    { id: 'one', content: '', momentDate: '2025-12-31', location: { name: ' 杭州 ' }, hasPhoto: true },
    { id: 'two', momentDate: '2026-01-01', location: { address: '上海' }, hasPhoto: true },
  ] }
  await page.openFilm()
  try {
    assert.deepEqual(Array.from(page.data.filmDraft.photos, p => p.caption), ['', '旧配文'])
    assert.deepEqual(Array.from(page.data.filmDraft.photos, p => [p.date, p.location, p.url]), [
      ['2025-12-31', '杭州', 'cloud://full/one'], ['2026-01-01', '上海', 'cloud://full/two'],
    ])
    const template = fs.readFileSync(require.resolve('../miniprogram/subpages/curated/curated.wxml'), 'utf8')
    assert.doesNotMatch(template, /fixed-date="{{true}}"|▶/)
  } finally { page.closeFilm() }
})
