const assert = require('node:assert/strict')
const crypto = require('node:crypto')
const { createHash } = crypto
const { EventEmitter } = require('node:events')
const { AsyncLocalStorage } = require('node:async_hooks')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const vm = require('node:vm')
const { execFileSync } = require('node:child_process')
const ts = require('typescript')
const { loadCuratedSheet } = require('./curated-sheet-fixture.cjs')

const root = path.resolve(__dirname, '..')
const clone = value => JSON.parse(JSON.stringify(value))

function loadTS(file, imports = {}, globals = {}) {
  const context = vm.createContext({
    exports: {}, console, Date, Error, setTimeout, clearTimeout,
    require: id => id === '../../utils/curated-sheet' ? loadCuratedSheet(globals.wx) : imports[id] || {}, ...globals,
  })
  vm.runInContext(ts.transpileModule(fs.readFileSync(path.join(root, file), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText, context)
  return context
}

function loadComposeStore(imports, globals) {
  const mediaUpload = loadTS('miniprogram/services/media-upload.ts', {}, globals).exports
  const store = loadTS('miniprogram/services/store.ts', {
    './cloud-api': imports['../../services/cloud-api'], './session': imports['../../services/session'],
    './media-upload': mediaUpload, './date': loadTS('miniprogram/services/date.ts', {}, globals).exports,
  }, globals).exports
  const compose = loadTS('miniprogram/pages/compose/compose-store.ts', {
    ...imports, '../../services/media-upload': mediaUpload, '../../services/store': store,
  }, globals).exports
  return { exports: { ...store, ...compose } }
}

function verifyGateSerializer() {
  const realSdk = require(path.join(root, 'cloudfunctions/ours/node_modules/wx-server-sdk'))
  realSdk.init({ env: 'offline-test' })
  const realCommand = realSdk.database().command
  const { UpdateSerializer } = require(path.join(root, 'cloudfunctions/ours/node_modules/@cloudbase/database/dist/commonjs/serializer/update'))
  const replacement = { tickets: {}, backup: null }
  const serialized = UpdateSerializer.encode({ spaceGate: realCommand.set(replacement) })
  assert.deepEqual(serialized, { $set: { spaceGate: replacement } })
  assert.deepEqual(UpdateSerializer.encode({ spaceGate: replacement }), { $set: { 'spaceGate.backup': null } })
  const existing = { spaceGate: { tickets: { old: 123 }, backup: null } }
  Object.assign(existing, serialized.$set)
  assert.deepEqual(existing.spaceGate.tickets, {})
  console.log('PASS: real SDK atomically replaces gate including empty tickets')
}

async function verifyServer(securityOnly = false, fixtureOnly = false) {
  if (!fixtureOnly) verifyGateSerializer()
  let documents = { couples: {
    space: {
      _id: 'space', memberA: { openid: 'a' }, memberB: { openid: 'b' },
      startDate: '2026-01-01', usageVersion: 4,
      usage: { momentCount: 0, mediaItems: 0, storageBytes: 0 },
    },
  }, moments: {}, moment_likes: {}, moment_comments: {}, rants: {} }
  const removedFiles = []
  const deleteBatches = []
  const cloudEnv = {}
  let failFiles = false
  let omitDeleteResults = false
  let failTransaction = false
  let failRegistration = false
  let afterQuery = null
  let currentOpenid = 'a'
  let uploadHook = null
  let zipHook = null
  let measureHook = null
  let syntheticFileBytes = 100
  let transactionTail = Promise.resolve()
  const transactionScope = new AsyncLocalStorage()
  let failMomentRead = false
  let documentReads, beforeDocumentRead
  const snapshotContents = new Map()
  const unreadableFiles = new Set()
  let signMediaFiles
  let drawOldMomentOffset = crypto.randomInt
  let nextResponse = { statusCode: 200, headers: { 'content-length': '300' } }
  const fakeHttps = {
    request(url, options, callback) {
      const request = new EventEmitter()
      request.destroy = () => {}
      request.end = () => setImmediate(() => callback({ ...nextResponse, destroy() {} }))
      return request
    },
  }
  const matches = (row, filter) => {
    if (filter.or) return filter.or.some(part => matches(row, part))
    if (filter.and) return filter.and.every(part => matches(row, part))
    return Object.entries(filter).every(([key, expected]) => {
      const actual = key.split('.').reduce((value, part) => value?.[part], row)
      if (expected?.exists !== undefined) return (actual !== undefined) === expected.exists
      if (expected?.gt !== undefined) {
        if (typeof actual !== typeof expected.gt || (actual instanceof Date) !== (expected.gt instanceof Date)) return false
        return actual > expected.gt && (expected.lt === undefined || actual < expected.lt)
      }
      if (expected?.lt !== undefined) return actual < expected.lt && (expected.gte === undefined || actual >= expected.gte)
      if (expected?.neq !== undefined) return actual !== expected.neq
      if (expected?.nin) return !expected.nin.includes(actual)
      if (expected?.gte !== undefined) return actual >= expected.gte && (expected.lte === undefined || actual <= expected.lte)
      if (expected?.lte !== undefined) return actual <= expected.lte
      if (expected instanceof RegExp) return typeof actual === 'string' && expected.test(actual)
      if (expected?.in) {
        const values = key.split('.').reduce((items, part) => items.flatMap(item => item?.[part] ?? []), [row])
        return values.some(value => expected.in.includes(value))
      }
      return actual === expected
    })
  }
  const db = {
    RegExp: ({ regexp, options }) => new RegExp(regexp, options),
    command: {
      remove: () => ({ remove: true }),
      set: value => ({ __set: value }),
      or: or => ({ or }),
      and: and => ({ and }),
      exists: exists => ({ exists }),
      gt: gt => ({ gt, and: upper => ({ gt, ...upper }) }),
      gte: gte => ({ gte, and: upper => ({ gte, ...upper }) }),
      lte: lte => ({ lte }),
      lt: lt => ({ lt }),
      neq: neq => ({ neq }),
      in: values => ({ in: values }),
      nin: values => ({ nin: values }),
    },
    collection(name) {
      documents[name] ||= {}
      const query = (filter, offset = 0, size = 100, order = []) => ({
        skip(value) { return query(filter, value, size, order) },
        limit(value) { return query(filter, offset, value, order) },
        orderBy(field, direction) { return query(filter, offset, size, [...order, [field, direction]]) },
        field() { return this },
        async count() { return { total: Object.values(documents[name]).filter(row => matches(row, filter)).length } },
        async get() {
          const rows = Object.values(documents[name]).filter(row => matches(row, filter))
          rows.sort((a, b) => {
            for (const [key, direction] of order) {
              if (a[key] === b[key]) continue
              return (a[key] > b[key] ? 1 : -1) * (direction === 'asc' ? 1 : -1)
            }
            return 0
          })
          const result = { data: rows.slice(offset, offset + size).map(clone) }
          if (afterQuery) await afterQuery(name, result, { filter, size, order, offset })
          return result
        },
        async remove() {
          for (const row of (await this.get()).data) delete documents[name][row._id]
        },
      })
      return {
        where: query,
        doc(id) {
          const read = async fields => {
            documentReads?.push({ name, id, fields })
            if (beforeDocumentRead) await beforeDocumentRead(name, id)
            if (failMomentRead && name === 'moments') throw new Error('database read unavailable')
            const data = documents[name][id] ? clone(documents[name][id]) : null
            if (!data || !fields) return { data }
            const inclusive = Object.values(fields).includes(true)
            return { data: Object.fromEntries(Object.entries(data).filter(([key]) => inclusive
              ? key === '_id' || fields[key] === true : fields[key] !== false)) }
          }
          return {
            get: () => read(),
            field: fields => ({ get: () => read(fields) }),
            async set({ data }) { documents[name][id] = { ...clone(data), _id: id } },
            async remove() { delete documents[name][id] },
            async update({ data }) {
              const doc = documents[name][id]
              assert(doc)
              if (failRegistration && Object.keys(data).some(key => key.startsWith('mediaCleanup.'))) throw new Error('registration unavailable')
              const apply = (key, value) => {
                if (value && typeof value === 'object' && !Array.isArray(value) && !value.remove && !Object.hasOwn(value, '__set')) {
                  for (const [child, item] of Object.entries(value)) apply(`${key}.${child}`, item)
                  return
                }
                const keys = key.split('.')
                let object = doc
                for (const part of keys.slice(0, -1)) object = object[part] ||= {}
                if (value?.remove) delete object[keys.at(-1)]
                else object[keys.at(-1)] = clone(value && Object.hasOwn(value, '__set') ? value.__set : value)
              }
              for (const [key, value] of Object.entries(data)) apply(key, value)
            },
          }
        },
      }
    },
    async runTransaction(run) {
      if (failTransaction) throw new Error('transaction unavailable')
      let unlock
      const previous = transactionTail
      transactionTail = new Promise(resolve => { unlock = resolve })
      await previous
      const before = clone(documents)
      const transaction = { collection: name => ({
        doc: db.collection(name).doc,
        async add({ data }) {
          documents[name] ||= {}
          const id = `added-${Object.keys(documents[name]).length + 1}`
          documents[name][id] = { ...clone(data), _id: id }
          return { _id: id }
        },
      }) }
      try { return await transactionScope.run(true, () => run(transaction)) }
      catch (error) { documents = before; throw error } finally { unlock() }
    },
  }
  const reviewRequests = []
  const sdk = {
    openapi: { security: { async msgSecCheck(request) {
      assert.equal(transactionScope.getStore(), undefined, 'external text moderation must run outside the calling transaction')
      reviewRequests.push(request)
      return { result: { suggest: 'review' } }
    } } },
    init() {}, database: () => db, getWXContext: () => ({ OPENID: currentOpenid, ENV: 'test' }),
    async uploadFile({ cloudPath, fileContent }) {
      const fileID = `cloud://test.bucket/${cloudPath}`
      snapshotContents.set(fileID, JSON.parse(fileContent.toString('utf8')))
      if (uploadHook) await uploadHook(fileID)
      return { fileID }
    },
    async getTempFileURL({ fileList }) {
      if (signMediaFiles) return signMediaFiles(fileList)
      return { fileList: fileList.map(fileID => unreadableFiles.has(fileID)
        ? { fileID, status: -503003 }
        : { fileID, tempFileURL: 'https://example.invalid/media', status: 0 }) }
    },
    async downloadFile({ fileID }) {
      if (!snapshotContents.has(fileID)) throw new Error('download unavailable')
      return { fileContent: Buffer.from(JSON.stringify(snapshotContents.get(fileID))) }
    },
    async deleteFile({ fileList }) {
      deleteBatches.push([...fileList])
      assert(fileList.length <= 50)
      if (!failFiles) removedFiles.push(...fileList)
      if (omitDeleteResults) return { fileList: [] }
      return { fileList: fileList.map(fileID => ({ fileID, status: failFiles ? -503001 : 0 })) }
    },
  }
  const context = vm.createContext({
    exports: {}, console, Date, Buffer, URL, performance, setTimeout, clearTimeout, process: { env: cloudEnv },
    require: id => id === 'wx-server-sdk' ? sdk : id === 'https' ? fakeHttps : id === 'crypto'
      ? { ...crypto, randomInt: max => drawOldMomentOffset(max) } : id === './backup' ? {
      ...require('../cloudfunctions/ours/backup'),
      planFiles: async (_cloud, files) => ({ groups: [files.map(file => ({ ...file, size: 100 }))] }),
      zipBackupPart: (...args) => zipHook(...args),
    } : id === './curated' ? require('../cloudfunctions/ours/curated')
      : id === './picks' ? require('../cloudfunctions/ours/picks')
      : id === './wishes' ? require('../cloudfunctions/ours/wishes')
      : id === './lover-notes' ? require('../cloudfunctions/ours/lover-notes') : require(id),
    readRecords: name => Object.values(documents[name] || {}).map(clone),
    onMeasure: async () => { if (measureHook) await measureHook() },
    getSyntheticFileBytes: () => syntheticFileBytes,
  })
  vm.runInContext(fs.readFileSync(path.join(root, 'cloudfunctions/ours/index.js'), 'utf8') + `
    const originalMeasurements = [measureCloudFileSizes, measureCloudFileBytes];
    globalThis.restoreMediaMeasurements = () => {
      [measureCloudFileSizes, measureCloudFileBytes] = originalMeasurements;
    };
    measureCloudFileSizes = async ids => { await onMeasure(); return new Map(ids.map(id => [id, getSyntheticFileBytes()])); };
    measureCloudFileBytes = async ids => { await onMeasure(); return ids.length * 100; };
    globalThis.api = { addMoment, deleteMoment: (openid, payload) => deleteRecord(openid, payload, 'moments', payload.momentId, deleteMoment),
      cleanupUploadedFiles, drainMediaCleanup: coupleId => runMediaCleanup('a', coupleId), updateMoment, setMomentLike, compareMomentOrder,
      createPartnerInvite, joinPartnerInvite, getAllByWhere, redeemAccessCode, seedDemoData, queryMomentsPage, getMomentNeighbors, deleteCloudFiles, cloudFileInPath,
      prevDayKey, daysUntilAnniversary, dateKeyEpoch, rebuildUsage, listComments, listAnniversaries, deleteComment, deleteAnniversary,
      addComment, addAnniversary, updateStartDate, requestContentLength, listMapPlaces, listMomentCollections };
  `, context)
  const invoke = (action, payload = {}) => context.exports.main({ action, payload: { coupleId: 'space', ...payload } })
  if (fixtureOnly) {
    context.restoreMediaMeasurements()
    return {
      invoke, db, sdk, fakeHttps, cloudEnv, removedFiles, unreadableFiles, snapshotContents,
      get documents() { return documents },
      set openid(value) { currentOpenid = value },
      set failRegistration(value) { failRegistration = value },
      set failFiles(value) { failFiles = value },
    }
  }
  failTransaction = true
  documentReads = []
  for (const action of ['__proto__', 'toString', 'unregisteredWrite', '', null, ['addMoment']]) {
    const reply = await invoke(action)
    assert.equal(reply.ok, false)
    assert.match(reply.error, /^未知 action/)
  }
  assert.deepEqual(documentReads, [])
  documentReads = undefined
  failTransaction = false
  if (securityOnly) {
    const couple = () => documents.couples.space
    const ownedAvatar = 'cloud://test.bucket/avatars/space/owner.jpg'
    const otherAvatar = 'cloud://test.bucket/avatars/elsewhere/sample.jpg'
    const ownedImage = 'cloud://test.bucket/moments/space/images/record.jpg'
    const ownedVoice = 'cloud://test.bucket/moments/space/voices/record.mp3'
    const fingerprint = value => createHash('sha256').update(value).digest('hex')
    const publish = (extra = {}) => invoke('addMoment', { requestId: 'security-record-0001', content: '样例回忆', ...extra })
    const profile = payload => invoke('updateProfile', payload)
    for (const [input, message] of [
      [{ nickname: '琴'.repeat(33) }, /昵称无效.*32/],
      [{ nickname: '  ' }, /请输入昵称/],
      [{ nickname: { text: '非法类型' } }, /昵称无效/],
      [{ avatarUrl: otherAvatar }, /头像地址无效/],
    ]) {
      const result = await profile({ writeId: 'profiletest:1', writeBase: {}, ...input })
      assert.equal(result.ok, false)
      assert.match(result.error, message)
      assert.equal(Object.hasOwn(result, 'resultUncertain'), false)
      assert.equal(couple().spaceGate, undefined)
      assert.equal(couple().profileWriteVersions, undefined)
    }
    console.log('PASS: invalid profile values are definite rejections without a lease')
    assert.equal((await profile({ nickname: '  阿甲  ', avatarUrl: ownedAvatar })).ok, true)
    assert.equal(couple().memberA.nickname, '阿甲')
    assert.equal((await profile({ avatarUrl: 'https://example.invalid/avatar.png' })).ok, true)
    assert(Object.values(couple().mediaCleanup).some(task => task.fileIDs?.includes(ownedAvatar)))
    assert.equal(reviewRequests.length, 0)
    assert.match((await publish({ voices: [{ fileID: { id: ownedImage } }] })).error, /无效的媒体/)
    const published = await publish({ images: [ownedImage], voices: [{ fileID: ownedVoice, duration: 3 }],
      location: { name: ' 公园 ', address: '湖边', city: '苏州', latitude: 31, longitude: 120, extra: '忽略' } })
    assert.equal(published.ok, true, published.error)
    assert.deepEqual(clone(published.data.location), { name: '公园', address: '湖边', city: '苏州', latitude: 31, longitude: 120 })
    assert.match((await invoke('updateMoment', { momentId: published.data.id, location: { address: 123 } })).error, /地点文字无效/)
    assert.equal((await invoke('updateMoment', { momentId: published.data.id, location: { address: '新地址' } })).ok, true)
    assert.deepEqual(reviewRequests.map(row => row.content), ['样例回忆', '样例回忆'])

    couple().status = 'suspended'
    assert.match((await invoke('runMediaCleanup')).error, /已被暂停/)
    assert.equal(couple().spaceGate.backup, null)
    assert.match((await invoke('createCouple')).error, /已被暂停/)
    couple().status = 'active'
    const expiredPath = 'moments/space/images/1000000000000_old.jpg'
    couple().mediaCleanup.expiredIntent = { cloudPath: expiredPath, readyAt: Date.now() - 1 }
    assert.equal((await invoke('runMediaCleanup')).ok, true)
    assert(!couple().mediaCleanup.expiredIntent)
    assert(removedFiles.includes(ownedAvatar))
    const task = { readyAt: Date.now() + 60000, fileIDs: [ownedImage] }
    const normalQueue = couple().mediaCleanup
    couple().mediaCleanup = Object.fromEntries(Array.from({ length: 500 }, (_, index) => ['queued-' + index, task]))
    couple().mediaCleanup['queued-0'] = { cloudPath: expiredPath, readyAt: Date.now() - 1 }
    const register = cloudPath => invoke('registerUploadIntent', { cloudPath })
    assert.equal((await register('moments/space/images/1796740000000_cap.jpg')).ok, true)
    assert.equal(Object.keys(couple().mediaCleanup).length, 500)
    assert(!couple().mediaCleanup['queued-0'])
    assert.match((await register('moments/space/images/1796740000000_over.jpg')).error, /清理队列已满/)
    couple().mediaCleanup = normalQueue
    assert.match((await invoke('resolveMediaUrls', { fileIDs: Array(101).fill(ownedImage) })).error, /100/)
    assert.match((await invoke('getMomentsStats', { year: 2026, month: 1.5 })).error, /有效年月/)
    documents.moments.system = { _id: 'system', coupleId: 'space', kind: 'system' }
    const systemLike = await invoke('setMomentLike', { momentId: 'system', liked: true })
    assert.deepEqual({ ...systemLike }, { ok: false, error: '系统动态不能点赞' })
    for (const action of ['addComment', 'addCommentOnce']) {
      const comment = await invoke(action, { momentId: published.data.id, content: '🎹'.repeat(501) })
      assert.deepEqual({ ...comment }, { ok: false, error: '留言最多 500 个字哦', commentRejected: true })
    }

    couple().curatedBooks = [{ id: 'book', title: '合辑', version: 3, ids: [published.data.id] }]
    assert.equal((await invoke('deleteMoment', { momentId: published.data.id })).ok, true)
    assert.deepEqual(couple().curatedBooks, [{ id: 'book', title: '合辑', version: 4, ids: [] }])
    couple().memberB = null
    const invitation = await invoke('createPartnerInvite')
    assert.equal(invitation.ok, true, invitation.error)
    currentOpenid = 'c'
    const join = details => invoke('joinCouple', { inviteToken: invitation.data.token || invitation.data.inviteToken, ...details })
    assert.match((await join({ avatarUrl: otherAvatar })).error, /头像地址无效/)
    assert.equal((await join({ nickname: '伙伴' })).ok, true)
    currentOpenid = 'd'
    const code = 'SECURE2026'
    documents.access_codes = { [code]: { _id: code, codeHash: fingerprint(code), status: 'unused' } }
    const redeem = details => invoke('redeemAccessCode', { code, startDate: '2026-01-01', ...details })
    assert.match((await redeem({ avatarUrl: otherAvatar })).error, /头像地址无效/)
    assert.equal((await redeem({ nickname: '两人日常' })).ok, true)
    assert.deepEqual(reviewRequests.map(row => row.content), ['样例回忆', '样例回忆'])
    console.log('PASS B2-1: avatar ownership and cleanup, private fields, queue limits, inactive cleanup and curated deletion')
    return
  }
  if (process.argv.includes('--record-attachments-only')) {
    const path = (folder, name) => `cloud://test/moments/space/${folder}/${name}`
    const retainedCover = path('images', 'same-moment.jpg')
    const referencedVideo = path('videos', 'other-moment.mp4')
    const orphan = path('voices', 'remove-me.mp3')
    const harmless = path('voices', 'still-here.mp3')
    const live = [{ cover: retainedCover, video: referencedVideo, duration: 2 }]
    const voices = [{ fileID: orphan, duration: 2 }, { fileID: harmless, duration: 3, legacy: 'retain' }]
    documents = { couples: { space: { _id: 'space', memberA: { openid: 'a' }, usageVersion: 4,
      usage: { momentCount: 2, mediaItems: 6, storageBytes: 500 } } }, moments: {
      target: { _id: 'target', coupleId: 'space', authorRole: 'A', kind: 'post', content: 'Keep', images: [retainedCover],
        livePhotos: live, voices, mediaBytes: 400, editVersions: { livePhotos: 'a', voices: 'b' } },
      other: { _id: 'other', coupleId: 'space', authorRole: 'A', kind: 'post', videos: [referencedVideo], mediaBytes: 100 },
    }, moment_comments: {}, rants: {} }
    const edit = () => invoke('compareAndRemoveMomentAttachments', { momentId: 'target', livePhotos: [], voices: [{ fileID: harmless, duration: 3 }],
      baseline: { fields: { livePhotos: live, voices }, versions: { livePhotos: 'a', voices: 'b' } } })
    const original = clone(documents.moments.target)
    assert.match((await invoke('compareAndRemoveMomentAttachments', { momentId: 'target', livePhotos: [],
      baseline: { fields: { livePhotos: live }, versions: { livePhotos: 'expired' } } })).error, /同一字段已在别处修改/)
    assert.deepEqual(documents.moments.target, original)
    failRegistration = true
    const rolledBack = await edit()
    failRegistration = false
    assert.match(rolledBack.error, /registration unavailable/)
    assert.deepEqual(documents.moments.target, original)
    assert.deepEqual(removedFiles, [])
    const saved = await edit()
    assert.equal(saved.ok, true, saved.error)
    assert.deepEqual(clone(saved.data.voices), [voices[1]])
    assert.deepEqual(clone(saved.data.images), [retainedCover])
    assert.deepEqual(Object.values(documents.couples.space.mediaCleanup).flatMap(task => task.fileIDs).sort(), [referencedVideo, orphan].sort())
    assert.deepEqual(removedFiles, [])
    const version = clone(documents.moments.target.editVersions)
    assert.equal((await edit()).ok, true)
    assert.deepEqual(documents.moments.target.editVersions, version)
    assert.equal((await invoke('runMediaCleanup')).ok, true)
    assert.deepEqual(removedFiles, [orphan])
    assert.deepEqual(documents.moments.other.videos, [referencedVideo])
    console.log('PASS: record attachment compare, rollback, replay and reference-aware cleanup')
    return
  }
  if (process.argv.includes('--legacy-media-cleanup-only')) {
    context.restoreMediaMeasurements()
    await verifyLegacyMediaEdit()
    await verifyLargeCleanup()
    return
  }
  if (process.argv.includes('--activation-recovery-only')) {
    const { runtime } = require('./verify-page-entry-recovery.cjs')
    const turn = () => new Promise(resolve => setImmediate(resolve))
    const main = (action, payload) => context.exports.main({ action, payload })
    const failedRead = { ok: false, error: 'fixture read unavailable' }
    const redeemCount = run => run.requests.filter(({ action }) => action === 'redeemAccessCode').length
    documents.access_codes = {}
    function prepareCode(code) {
      documents.access_codes[code] = {
        _id: code, codeHash: createHash('sha256').update(code).digest('hex'), status: 'unused',
      }
    }
    async function openSetup(run, code) {
      const setup = run.page('setup')
      await setup.onLoad()
      setup.dispatch('onCodeInput', { detail: { value: code } })
      return setup
    }

    const code = 'ABCD1234'
    currentOpenid = 'activation-owner'
    prepareCode(code)
    let createdId
    let readResult
    const run = runtime(null, async (action, payload) => {
      if (action === 'bootstrap' && readResult) return readResult
      const result = await main(action, payload)
      if (action === 'redeemAccessCode') {
        assert.equal(result.ok, true, result.error)
        createdId = result.data.id
        readResult = failedRead
        return new Promise(() => {})
      }
      return result
    })
    const app = run.launch({})
    const setup = await openSetup(run, code)
    const submission = setup.dispatch('onSubmit')
    await turn()
    assert.ok(createdId)
    assert.equal(documents.access_codes[code].coupleId, createdId)
    assert.equal(setup.data.submitting, true)
    await setup.dispatch('onSubmit')
    assert.equal(redeemCount(run), 1)
    await submission
    assert.equal(setup.data.submissionError?.message, '暂时无法连接，请稍后重试')
    assert.equal(setup.data.submitting, false)
    assert.equal(setup.loadingVisible, false)
    await Promise.all([setup.dispatch('onSubmit'), setup.dispatch('onSubmit')])
    assert.equal(redeemCount(run), 1)
    assert.equal(setup.data.activated, false)

    let finishRead
    readResult = new Promise(resolve => { finishRead = resolve })
    run.reconnect()
    setup.onHide()
    app.onShow({})
    setup.onShow()
    readResult = null
    finishRead(failedRead)
    await turn()
    assert.equal(setup.data.activated, true)
    assert.equal(setup.data.submissionError, null)
    assert.equal(run.session().getSession().coupleId, createdId)
    assert.equal(run.native.tab.length, 1)
    assert.equal(redeemCount(run), 1)
    assert.deepEqual(run.native.modal, [])
    console.log('PASS: timed-out activation stays read-only until foreground confirmation')

    for (const [account, nextCode, omittedField] of [
      ['old-cloud-owner', 'EFGH5678', 'viewer'],
      ['partial-receipt-owner', 'JKLM9012', 'id'],
    ]) {
      currentOpenid = account
      prepareCode(nextCode)
      let partialRead = false
      const next = runtime(null, async (action, payload) => {
        const result = await main(action, payload)
        if (action === 'redeemAccessCode' && result.ok) {
          delete result.data[omittedField]
          partialRead = omittedField === 'id'
        } else if (action === 'bootstrap' && partialRead) {
          delete result.data.couple.id
        }
        return result
      })
      next.launch({})
      const page = await openSetup(next, nextCode)
      await page.dispatch('onSubmit')
      if (omittedField === 'id') {
        assert.equal(page.data.activated, false)
        assert.equal(page.data.submissionError?.message, '无法确认空间身份，请重试')
        assert.equal(page.data.submitting, false)
        assert.deepEqual(next.native.tab, [])
        partialRead = false
        next.reconnect()
        await turn()
      }
      const session = next.session().getSession()
      assert.equal(session.openid, account)
      assert.equal(session.coupleId, documents.access_codes[nextCode].coupleId)
      assert.ok(session.coupleId)
      assert.notEqual(session.coupleId, createdId)
      assert.equal(page.data.activated, true)
      assert.equal(page.data.submitting, false)
      assert.equal(page.data.submissionError, null)
      assert.equal(redeemCount(next), 1)
    }
    console.log('PASS: independent accounts activate with legacy and partial receipts')
    return
  }
  const api = context.api
  assert.equal(api.prevDayKey('2024-03-01'), '2024-02-29')
  assert.equal(api.prevDayKey('2026-01-01'), '2025-12-31')
  assert(Number.isNaN(api.dateKeyEpoch('2026-02-29')))
  const anniversaryNow = new Date('2026-11-19T16:00:00Z') // 2026-11-20 in Beijing
  assert.equal(api.daysUntilAnniversary('2027-12-01', true, anniversaryNow), 376)
  assert.equal(api.daysUntilAnniversary('2020-11-19', true, anniversaryNow), 364)
  assert.equal(api.daysUntilAnniversary('2026-11-20', true, anniversaryNow), 0)
  assert.equal(api.daysUntilAnniversary('2020-11-20', true, anniversaryNow), 0)
  const nonLeapFeb28 = new Date('2025-02-27T16:00:00Z')
  assert.equal(api.daysUntilAnniversary('2028-02-29', true, nonLeapFeb28), 1096)
  assert.equal(api.daysUntilAnniversary('2020-02-29', true, nonLeapFeb28), 0)
  assert.equal(api.daysUntilAnniversary('2020-02-29', true, new Date('2025-02-28T16:00:00Z')), 364)

  documents.anniversaries = {
    future: { _id: 'future', coupleId: 'space', title: '未来纪念日', date: '2027-12-01', yearly: true },
    legacy: { _id: 'legacy', coupleId: 'space', title: '历史纪念日', date: '2020-12-10' },
    past: { _id: 'past', coupleId: 'space', title: '一次性纪念日', date: '2026-11-19', yearly: false },
  }
  let nextAnniversaryTime = anniversaryNow.getTime()
  context.Date = class extends Date {
    constructor(...args) { super(...(args.length ? args : [nextAnniversaryTime])) }
    static now() { return nextAnniversaryTime }
  }
  try {
    const payload = { coupleId: 'space' }
    const call = async (action, data = {}) => {
      const result = await context.exports.main({ action, payload: { ...payload, ...data } })
      assert.equal(result.ok, true, result.error)
      return clone(result.data)
    }
    const list = await call('listAnniversaries')
    assert.deepEqual(list.map(({ id, daysLeft }) => [id, daysLeft]), [['legacy', 20], ['past', -1], ['future', 376]])
    for (let i = 0; i < 205; i++) {
      const id = `paging-${String(i).padStart(3, '0')}`
      documents.anniversaries[id] = { _id: id, coupleId: 'space', title: '分页记录', date: '2028-01-01', yearly: false }
    }
    let scans = 0
    afterQuery = name => { if (name === 'anniversaries') scans++ }
    const next = () => call('getNextAnniversary')
    const original = await next()
    assert.deepEqual(original, { id: 'legacy', title: '历史纪念日', date: '2020-12-10', daysLeft: 20, label: '还有 20 天' })
    assert.equal(scans, 3)
    currentOpenid = 'b'
    assert.deepEqual(await next(), original)
    currentOpenid = 'a'
    assert.equal(scans, 3, 'same-day reads from either partner reuse the scan')

    const fields = { title: '今天新增', date: '2026-11-20', yearly: false }
    const addRequest = { ...fields, requestId: 'anniversary-cache-fixture' }
    const added = await call('addAnniversaryOnce', addRequest)
    assert.equal((await next()).label, '就是今天')
    assert.equal(scans, 6)
    await call('addAnniversaryOnce', addRequest)
    await next()
    assert.equal(scans, 6, 'idempotent retry preserves the cache')

    const editRequest = {
      anniversaryId: added.id, requestId: `${nextAnniversaryTime}_cachefixture01`,
      baseline: fields, changes: { title: '改过的纪念日' },
    }
    await call('updateAnniversaryOnce', editRequest)
    const reviewCount = reviewRequests.length
    const previousGate = documents.couples.space.spaceGate
    const occupiedGate = { tickets: {}, backup: { token: 'occupied', expiresAt: nextAnniversaryTime + 60000 } }
    documents.couples.space.spaceGate = clone(occupiedGate)
    try {
      assert.deepEqual(await call('updateAnniversaryOnce', editRequest), { requestId: editRequest.requestId })
      assert.equal(reviewRequests.length, reviewCount, 'a confirmed edit skips moderation on retry')
      assert.deepEqual(documents.couples.space.spaceGate, occupiedGate, 'a confirmed edit needs no lease')
    } finally {
      documents.couples.space.spaceGate = previousGate
    }
    assert.equal((await next()).title, '改过的纪念日')
    await call('deleteAnniversary', { anniversaryId: added.id })
    assert.deepEqual(await next(), original)
    assert.equal(scans, 12)
    nextAnniversaryTime += 86400000
    assert.equal((await next()).daysLeft, 19, 'refreshes at midnight in Beijing')
    assert.equal(scans, 15)
    await next()
    assert.equal(scans, 15)
    console.log('PASS: 208 anniversaries use 3 queries on first read, 0 on the same day; writes and Beijing midnight invalidate the result')

    nextAnniversaryTime += 86400000
    let partnerWroteDuringScan = false
    afterQuery = async name => {
      if (name !== 'anniversaries') return
      scans++
      if (partnerWroteDuringScan) return
      partnerWroteDuringScan = true
      currentOpenid = 'b'
      try {
        await call('updateAnniversary', { anniversaryId: 'legacy', title: '伴侣的新标题', date: '2020-12-10', yearly: true })
      } finally { currentOpenid = 'a' }
    }
    const updated = await next()
    assert.equal(updated.title, '伴侣的新标题')
    assert.equal(scans, 21, 'a change during the scan retries against the new revision')
    assert.deepEqual(await next(), updated)
    assert.equal(scans, 21)
    nextAnniversaryTime += 5 * 60 * 1000
    assert.deepEqual(await next(), updated)
    assert.equal(scans, 24, 'warm cache expires on the same day')
    console.log('PASS: an in-flight anniversary scan cannot replace a partner update with stale data')
  } finally {
    context.Date = Date
    currentOpenid = 'a'
    afterQuery = null
    delete documents.anniversaries
    delete documents.couples.space.anniversaryRevision
  }
  assert.equal(await api.requestContentLength('https://example.invalid/file'), 300)
  nextResponse = { statusCode: 206, headers: { 'content-length': '1', 'content-range': 'bytes 0-0/300' } }
  assert.equal(await api.requestContentLength('https://example.invalid/file', 'GET'), 300)
  nextResponse = { statusCode: 206, headers: { 'content-length': '1' } }
  assert.equal(await api.requestContentLength('https://example.invalid/file', 'GET'), null)
  nextResponse = { statusCode: 404, headers: { 'content-length': '100' } }
  assert.equal(await api.requestContentLength('https://example.invalid/file'), null)
  const image = 'cloud://test.bucket/moments/space/images/image.jpg'
  assert(api.cloudFileInPath(image, 'moments/space/'))
  assert(!api.cloudFileInPath('cloud://test.bucket/moments/other/moments/space/file.jpg', 'moments/space/'))
  assert(!api.cloudFileInPath('cloud://test.bucket/moments/space/../other/file.jpg', 'moments/space/'))
  omitDeleteResults = true
  assert.equal((await api.deleteCloudFiles([image])).length, 1)
  omitDeleteResults = false
  removedFiles.length = 0
  await assert.rejects(() => api.addMoment('a', { coupleId: 'space', requestId: 'empty_request', momentDate: '2026-10-13' }), /请填写/)
  await assert.rejects(() => api.updateStartDate('a', { coupleId: 'space', startDate: '2026-02-29' }), /日期格式/)
  await assert.rejects(() => api.addAnniversary('a', { coupleId: 'space', title: '生日', date: '2026-02-29' }), /日期格式/)
  const payload = { coupleId: 'space', requestId: 'request_123456', content: 'first', momentDate: '2026-10-13', images: [image] }
  documentReads = []
  const first = await api.addMoment('a', payload)
  assert.equal(documentReads.filter(read => read.name === 'couples' && read.fields).length, 1)
  documentReads = undefined
  const repeat = await api.addMoment('a', payload)
  assert.equal(first.id, repeat.id)
  assert.equal(documents.couples.space.timelineVersion, 1, 'A publish replay preserves the timeline version')
  assert.equal(Object.keys(documents.moments).length, 1)
  assert.equal(documents.couples.space.usage.momentCount, 1)
  await api.cleanupUploadedFiles('a', { coupleId: 'space', fileIDs: [image] })
  for (const task of Object.values(documents.couples.space.mediaCleanup)) task.readyAt = 0
  await api.drainMediaCleanup('space')
  assert.equal(removedFiles.length, 0, 'Published media must never be cleaned as failed uploads')
  await assert.rejects(() => api.updateMoment('b', { coupleId: 'space', momentId: first.id, content: 'wrong owner', momentDate: '2026-10-13' }), /只能编辑/)
  await api.updateMoment('a', { coupleId: 'space', momentId: first.id, content: 'edited', momentDate: '2026-10-12' })
  assert.equal(documents.moments[first.id].content, 'edited')
  assert.equal(documents.couples.space.timelineVersion, 2)
  const previousStartDate = documents.couples.space.startDate
  documents.couples.space.startDate = '2026-10-13'
  const original = clone(documents.moments[first.id])
  await api.updateMoment('a', { coupleId: 'space', momentId: first.id, content: 'edited with legacy date', momentDate: original.momentDate })
  const partial = await context.exports.main({
    action: 'updateMomentFields', payload: { coupleId: 'space', momentId: first.id, content: 'body only' },
  })
  assert.equal(partial.ok, true, partial.error)
  const updated = documents.moments[first.id]
  assert.equal(updated.content, 'body only')
  assert.equal(updated.momentDate, original.momentDate)
  assert.equal(updated.sortAt, original.sortAt)
  assert.deepEqual(updated.location, original.location)
  assert.equal(updated.tag, original.tag)
  const editTarget = { coupleId: 'space', momentId: first.id }
  const editFields = { content: updated.content, tag: updated.tag || '' }
  const baseline = { fields: editFields, versions: clone(updated.editVersions) }
  const compareEdit = payload => context.exports.main({ action: 'compareAndUpdateMomentFields', payload: { ...editTarget, ...payload } })
  const firstEdit = { content: 'first editor', baseline }
  assert.equal((await compareEdit(firstEdit)).ok, true)
  assert.equal((await compareEdit({ tag: 'travel', baseline })).ok, true, 'disjoint edits can use the same original baseline')
  const beforeReplay = clone(documents.moments[first.id])
  const versionBeforeReplay = documents.couples.space.timelineVersion
  assert.equal((await compareEdit(firstEdit)).ok, true, 'replaying a lost response confirms the applied edit')
  assert.deepEqual(documents.moments[first.id], beforeReplay, 'confirmation does not rewrite the edit or any unrelated field')
  const conflict = await compareEdit({ content: 'second editor', location: { name: 'Elsewhere' }, baseline })
  assert.equal(conflict.ok, false)
  assert.match(conflict.error, /同一字段已在别处修改/)
  assert.deepEqual(documents.moments[first.id], beforeReplay, 'a conflicting patch is rejected atomically')
  assert.equal(documents.couples.space.timelineVersion, versionBeforeReplay)
  await api.updateMoment('a', { ...editTarget, content: editFields.content })
  const staleReplay = await compareEdit(firstEdit)
  assert.equal(staleReplay.ok, false, 'a legacy write back to the original value still invalidates the stale baseline')
  assert.equal(documents.moments[first.id].content, editFields.content)
  assert.equal(documents.moments[first.id].tag, 'travel')
  assert.equal((await compareEdit({ content: 'unconditional write' })).ok, false)
  await assert.rejects(() => api.updateMoment('a', { coupleId: 'space', momentId: first.id, momentDate: '2026-10-11' }), /开始日/)
  await assert.rejects(() => api.updateMoment('a', { coupleId: 'space', momentId: first.id, momentDate: '2026-02-29' }), /日期格式/)
  await assert.rejects(() => api.addMoment('a', { ...payload, requestId: 'date_regression', momentDate: original.momentDate }), /开始日/)
  documents.couples.space.startDate = previousStartDate
  assert.equal(documents.couples.space.usage.momentCount, 1)
  await api.setMomentLike('b', { coupleId: 'space', momentId: first.id, liked: true })
  await api.setMomentLike('b', { coupleId: 'space', momentId: first.id, liked: true })
  assert.equal(Object.keys(documents.moment_likes).length, 1)
  failTransaction = true
  await assert.rejects(() => api.deleteMoment('a', { coupleId: 'space', momentId: first.id }), /transaction unavailable/)
  assert(documents.moments[first.id])
  assert.equal(removedFiles.length, 0, 'No file deletion before the transaction commits')
  failTransaction = false
  failFiles = true
  const beforeDelete = deleteBatches.length
  const versionBeforeDelete = documents.couples.space.timelineVersion
  documentReads = []
  await api.deleteMoment('b', { coupleId: 'space', momentId: first.id })
  assert.equal(documentReads.filter(read => read.name === 'moments' && read.id === first.id).length, 2,
    'Only lease acquisition and the deletion transaction read the record')
  assert.equal(documentReads.filter(read => read.name === 'couples' && read.fields).length, 0,
    'The deletion uses the couple snapshot from the lease transaction')
  documentReads = undefined
  assert.equal(documents.couples.space.timelineVersion, versionBeforeDelete + 1)
  assert.deepEqual(Object.keys(documents.moments[first.id]).sort(), ['_id', 'deletedRequestScope'])
  for (const action of ['getPublishedMoment', 'addMoment']) {
    const deleted = await context.exports.main({ action, payload })
    assert.equal(deleted.ok, false)
    assert.equal(deleted.creationDeleted, true)
    assert.match(deleted.error, /已发布.*被删除/)
  }
  const unknown = await context.exports.main({ action: 'getPublishedMoment', payload: { ...payload, requestId: 'never_submitted' } })
  assert.equal(unknown.ok, true)
  assert.equal(unknown.data, null)
  failMomentRead = true
  try {
    const failedReplay = await context.exports.main({ action: 'addMoment', payload })
    assert.equal(failedReplay.ok, false)
    assert.equal(failedReplay.resultUncertain, true)
    assert.equal(failedReplay.creationDeleted, undefined)
    assert.equal((await context.exports.main({ action: 'getPublishedMoment', payload })).ok, false)
  } finally {
    failMomentRead = false
  }
  assert.equal(documents.couples.space.usage.momentCount, 0)
  assert.equal(Object.keys(documents.couples.space.mediaCleanup).length, 1)
  assert.equal(deleteBatches.length, beforeDelete, '#94 returns before touching storage')
  assert.equal(Object.keys(documents.moment_likes).length, 1)
  await api.drainMediaCleanup('space')
  assert.deepEqual(Object.values(documents.couples.space.mediaCleanup)[0].fileIDs, [image])
  assert.equal(Object.keys(documents.moment_likes).length, 0)
  failFiles = false
  for (const task of Object.values(documents.couples.space.mediaCleanup)) task.readyAt = 0
  await api.drainMediaCleanup('space')
  assert(removedFiles.includes(image))
  assert.equal(Object.keys(documents.couples.space.mediaCleanup).length, 0)
  await api.deleteMoment('a', { coupleId: 'space', momentId: first.id })
  assert.equal(documents.couples.space.timelineVersion, versionBeforeDelete + 1, 'A delete replay preserves the timeline version')
  assert(api.compareMomentOrder(
    { momentDate: '2026-10-13', createdAt: new Date('2026-10-13T18:00:10+08:00').getTime() },
    { momentDate: '2026-10-13', createdAt: new Date('2026-10-13T10:00:50+08:00').getTime() },
  ) < 0)
  console.log('PASS: publish deduplication, protected media, transaction rollback, cleanup retry, edit ownership, stable likes, chronological order')

  const mediaPath = (folder, file) => `cloud://test.bucket/moments/space/${folder}/${file}`
  const secondPhoto = mediaPath('images', 'second.jpg')
  const thirdPhoto = mediaPath('images', 'third.jpg')
  const oldVideo = mediaPath('videos', 'old.mp4')
  const newVideo = mediaPath('videos', 'replacement.mp4')
  const newCover = mediaPath('images', 'replacement-cover.jpg')
  const media = await api.addMoment('a', { ...payload, requestId: 'edit_media_123456',
    images: [image, secondPhoto, thirdPhoto], videos: [oldVideo] })
  const mediaTarget = { coupleId: 'space', momentId: media.id }
  const mediaEdit = async changes => clone(await context.exports.main({
    action: 'compareAndUpdateMomentFields', payload: { ...mediaTarget, ...changes },
  }))
  const mediaBaseline = { fields: { images: media.images, videoMedia: { videos: media.videos, videoCover: '' } } }
  await api.setMomentLike('b', { ...mediaTarget, liked: true })
  documents.moment_comments = { note: { coupleId: 'space', momentId: media.id, content: 'shared note' } }
  const beforeMediaEdit = clone(documents.couples.space.usage)
  const nextMedia = { images: [thirdPhoto, image], videoMedia: { videos: [newVideo], videoCover: newCover }, baseline: mediaBaseline }
  const beforeMediaDeletion = removedFiles.length
  const changedMedia = await mediaEdit(nextMedia)
  assert.equal(changedMedia.ok, true, changedMedia.error)
  assert.deepEqual(changedMedia.data.images, [thirdPhoto, image])
  assert.deepEqual(changedMedia.data.videos, [newVideo])
  assert.equal(changedMedia.data.videoCover, newCover)
  assert.equal(changedMedia.data.id, media.id)
  assert.equal(changedMedia.data.createdAt, media.createdAt)
  assert.deepEqual(documents.couples.space.usage, beforeMediaEdit, 'the new cover replaces the deleted photo in quota')
  assert.equal(removedFiles.length, beforeMediaDeletion)
  const tasks = clone(documents.couples.space.mediaCleanup)
  assert.deepEqual(Object.values(tasks).flatMap(task => task.fileIDs).sort(), [secondPhoto, oldVideo].sort())
  const mediaVersion = documents.couples.space.timelineVersion
  const replay = await mediaEdit(nextMedia)
  assert.equal(replay.ok, true, replay.error)
  assert.equal(documents.couples.space.timelineVersion, mediaVersion)
  assert.deepEqual(documents.couples.space.mediaCleanup, tasks)
  const staleMedia = await mediaEdit({ ...nextMedia, images: [secondPhoto], content: 'stale write' })
  assert.match(staleMedia.error, /同一字段/)
  await api.updateMoment('a', { ...mediaTarget, content: 'legacy text', images: [] })
  assert.deepEqual(documents.moments[media.id].images, [thirdPhoto, image])
  await api.drainMediaCleanup('space')
  assert.equal(Object.values(documents.moment_likes).some(row => row.momentId === media.id), true)
  assert.equal(documents.moment_comments.note.momentId, media.id)
  assert.deepEqual(removedFiles.slice(beforeMediaDeletion).sort(), [secondPhoto, oldVideo].sort())
  const committedMedia = clone(documents.moments[media.id])
  const committedBaseline = { fields: { images: committedMedia.images,
    videoMedia: { videos: committedMedia.videos, videoCover: committedMedia.videoCover } }, versions: committedMedia.editVersions }
  documents.couples.space.quota = { maxStorageBytes: beforeMediaEdit.storageBytes }
  syntheticFileBytes = 400
  const overQuota = await mediaEdit({ videoMedia: { videos: [oldVideo], videoCover: newCover }, baseline: committedBaseline })
  assert.match(overQuota.error, /存储空间额度/)
  assert.deepEqual(documents.moments[media.id], committedMedia)
  assert.deepEqual(documents.couples.space.usage, beforeMediaEdit)
  assert.deepEqual(documents.couples.space.mediaCleanup, {})
  delete documents.couples.space.quota
  syntheticFileBytes = 100
  const noPhotos = await mediaEdit({ images: [], baseline: committedBaseline })
  assert.equal(noPhotos.ok, true, noPhotos.error)
  assert.equal(documents.moments[media.id].hasImage, false, 'edited photos update media filters')
  assert.equal(documents.couples.space.usage.mediaItems, 2)
  assert.equal(documents.couples.space.usage.storageBytes, 200)
  await api.deleteMoment('a', mediaTarget)
  await api.drainMediaCleanup('space')
  removedFiles.length = 0
  console.log('PASS A4: media edits atomically preserve interactions, rebalance quota, enqueue only removed files, and replay without writes')
  {
    const beforeQ1 = clone(documents)
    const legacyVideos = [1, 2, 3, 4].map(n => mediaPath('videos', `q1-${n}.mp4`))
    const legacyCover = mediaPath('images', 'q1-cover.jpg')
    const legacy = await api.addMoment('a', { ...payload, requestId: 'legacy_q1_123456', images: [],
      videos: [legacyVideos[0]], videoCover: legacyCover })
    const shared = await api.addMoment('a', { ...payload, requestId: 'shared_q1_123456', images: [], videos: [legacyVideos[1]] })
    Object.assign(documents.moments[legacy.id], { videos: legacyVideos, mediaItems: 5, mediaBytes: 500 })
    documents.couples.space.usage.mediaItems += 3
    documents.couples.space.usage.storageBytes += 300
    const legacyBaseline = { fields: { videoMedia: { videos: legacyVideos, videoCover: legacyCover } } }
    const compareVideo = async (momentId, videos, videoCover, baseline = legacyBaseline) => clone(await context.exports.main({
      action: 'compareAndUpdateMomentFields', payload: { coupleId: 'space', momentId, videoMedia: { videos, videoCover }, baseline },
    }))
    for (const [videos, cover] of [
      [[legacyVideos[0], newVideo], legacyCover], [[legacyVideos[3], legacyVideos[2]], ''],
      [[legacyVideos[1], legacyVideos[1]], ''], [[newVideo], ''],
      [legacyVideos.slice(1), legacyCover], [legacyVideos.slice(0, 2), newCover],
    ]) assert.match((await compareVideo(legacy.id, videos, cover)).error, /仅可按原顺序/)
    const sharedBaseline = { fields: { videoMedia: { videos: [legacyVideos[1]], videoCover: '' } } }
    assert.match((await compareVideo(shared.id, legacyVideos.slice(1), '', sharedBaseline)).error, /仅可按原顺序/)
    assert.deepEqual(documents.moments[legacy.id].videos, legacyVideos)
    assert.deepEqual(documents.couples.space.mediaCleanup, {})
    const remainingLegacy = legacyVideos.slice(2)
    const editedLegacy = await compareVideo(legacy.id, remainingLegacy, '')
    assert.equal(editedLegacy.ok, true, editedLegacy.error)
    assert.deepEqual(editedLegacy.data.videos, remainingLegacy)
    assert.equal(editedLegacy.data.videoCover, '')
    assert.deepEqual(Object.values(documents.couples.space.mediaCleanup).flatMap(task => task.fileIDs),
      [legacyVideos[0], legacyVideos[1], legacyCover])
    const versionAfterQ1 = documents.couples.space.timelineVersion
    assert.equal((await compareVideo(legacy.id, remainingLegacy, '')).ok, true)
    assert.equal(documents.couples.space.timelineVersion, versionAfterQ1)
    await api.drainMediaCleanup('space')
    assert.deepEqual(removedFiles, [legacyVideos[0], legacyCover], 'cleanup preserves files referenced by the retained array or another record')
    assert.deepEqual(documents.couples.space.mediaCleanup, {})
    documents = beforeQ1
    removedFiles.length = 0
    console.log('PASS Q1: legacy video comparison rejects additions and reordering, protects shared files, and clears the removed first clip cover')
  }

  {
    const previousMoments = documents.moments
    const previousOrderVersion = documents.couples.space.momentOrderVersion
    const today = new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 10)
    const cover = 'cloud://test.bucket/moments/space/images/old.jpg'
    const records = Array.from({ length: 12 }, (_, i) => ({
      _id: `old-${i + 1}`, coupleId: 'space', kind: 'post',
      momentDate: `2020-01-${String(i + 1).padStart(2, '0')}`, createdAt: i + 1,
      content: `旧回忆 ${i + 1}`, ...(i === 0 ? { images: [cover] } : {}),
    }))
    const extra = [
      { _id: 'today', coupleId: 'space', kind: 'post', momentDate: today },
      { _id: 'unknown-date', coupleId: 'space', kind: 'post', momentDate: '0000-00-00' },
      { _id: 'system', coupleId: 'space', kind: 'system', momentDate: '2019-01-01' },
      { _id: 'foreign', coupleId: 'another-space', kind: 'post', momentDate: '2018-01-01' },
    ]
    documents.moments = Object.fromEntries([...records, ...extra].map(row => [row._id, row]))
    documents.couples.space.momentOrderVersion = 3
    const draw = async (options, remaining) => {
      const result = await invoke('listMoments', { randomOldPreview: true, ...options })
      assert.equal(result.ok, true, result.error)
      assert.equal(result.data.total, records.length)
      assert.equal(result.data.remaining, remaining)
      return clone(result.data.items)
    }
    drawOldMomentOffset = max => max - 1
    try {
      const items = await draw({ today }, 9)
      assert.deepEqual(items.map(item => item.id), ['old-1', 'old-2', 'old-3'])
      assert.equal(items[0].coverFileID, cover)
      assert.equal(items[0].coverSource, 'https://example.invalid/media')
      assert.deepEqual((await draw({ today: '2026-02-30', limit: 99, excludeIds: ['old-1', 'old-1'] }, 5)).map(item => item.id),
        ['old-2', 'old-3', 'old-4', 'old-5', 'old-6', 'old-7'])
      assert.deepEqual((await draw({ today, limit: 6, excludeIds: records.slice(1).map(row => row._id) }, 0)).map(item => item.id), ['old-1'])
      assert.deepEqual(await draw({ today, excludeIds: records.map(row => row._id) }, 0), [])
      const fullExclusion = Array.from({ length: 100 }, (_, i) => `unused-${i}`)
      assert.deepEqual((await draw({ today, limit: 1, excludeIds: [...fullExclusion, 'old-1'] }, 11)).map(item => item.id), ['old-1'])

      documents.moments.legacy = { _id: 'legacy', coupleId: 'space', content: '旧回忆', momentDate: '2020-01-01' }
      documents.moments.checkin = { _id: 'checkin', coupleId: 'space', kind: 'post', systemKind: 'checkin' }
      const covers = await invoke('getCollectionCovers', { ids: ['legacy', 'checkin', 'system', 'foreign', 'missing'] })
      assert.equal(covers.ok, true, covers.error)
      assert.deepEqual(clone(covers.data), [{ id: 'legacy', excerpt: '旧回忆', src: '' }])
    } finally {
      documents.moments = previousMoments
      documents.couples.space.momentOrderVersion = previousOrderVersion
      drawOldMomentOffset = crypto.randomInt
    }
    console.log('PASS: old moment draws reach beyond the newest eight, stay in scope, and sign the preview cover')
  }

  {
    const beforeDetail = clone(documents)
    const coupleId = 'detail-space'
    const base = { coupleId, kind: 'post', momentDate: '2024-06-15', authorRole: 'A' }
    const media = ['photo.jpg', 'clip.mp4', 'live-cover.jpg', 'live.mp4', 'voice.mp3']
      .map(file => 'cloud://test.bucket/moments/' + coupleId + '/' + file)
    const signedMedia = []
    documents.couples[coupleId] = { _id: coupleId, memberA: { openid: 'a' }, memberB: { openid: 'b' },
      momentOrderVersion: 3, momentTimeVersion: 1, momentQueryVersion: 2, timelineVersion: 7,
      curatedBooks: [], backupJobs: {}, mediaCleanup: {}, spaceGate: {} }
    documents.moments = {
      newer: { ...base, _id: 'newer', createdAt: 3, hasVideo: true },
      detail: { ...base, _id: 'detail', createdAt: 2, hasVideo: true,
        images: [media[0], 'cloud://test.bucket/moments/foreign/private.jpg'], videos: [media[1]],
        livePhotos: [{ cover: media[2], video: media[3] }], voices: [{ fileID: media[4] }] },
      older: { ...base, _id: 'older', createdAt: 1, hasVideo: true },
      noVideo: { ...base, _id: 'noVideo', createdAt: 1, hasVideo: false },
      system: { ...base, _id: 'system', kind: 'system', createdAt: 4 },
      foreign: { ...base, _id: 'foreign', coupleId: 'foreign', createdAt: 2 },
    }
    documents.moment_comments = Object.fromEntries([1, 2].map(createdAt => [String(createdAt), {
      _id: String(createdAt), coupleId, momentId: 'detail', content: '留言', createdAt,
    }]))
    documents.moment_likes = { b: { _id: 'b', coupleId, momentId: 'detail', openid: 'b', liked: true } }
    signMediaFiles = ids => {
      signedMedia.push(...ids)
      return { fileList: ids.map(fileID => ({ fileID, status: 0, maxAge: 3600, tempFileURL: 'https://example.invalid/signed' })) }
    }
    const detail = payload => invoke('getMomentDetail', { coupleId, ...payload })
    for (const action of ['getMoment', 'getMomentDetail']) {
      let release
      const blocked = new Promise(resolve => { release = resolve })
      beforeDocumentRead = name => name === 'couples' ? blocked : undefined
      documentReads = []
      const reading = invoke(action, { coupleId, momentId: 'foreign' })
      try {
        assert.deepEqual(documentReads.map(({ name }) => name), ['couples', 'moments'])
      } finally {
        beforeDocumentRead = undefined
        release()
        const response = await reading
        assert.deepEqual(clone(response), { ok: true, data: action === 'getMoment' ? null : { moment: null } })
      }
    }
    let momentQueries = 0
    afterQuery = name => { if (name === 'moments') momentQueries++ }
    documentReads = []
    try {
      const result = await detail({ momentId: 'detail', includeNeighbors: true, commentLimit: 1,
        filters: { mediaFilter: 'video' } })
      assert.equal(result.ok, true, result.error)
      assert.deepEqual(documentReads.map(({ name, id }) => [name, id]),
        [['couples', coupleId], ['moments', 'detail'], ['couples', coupleId]])
      assert.deepEqual(clone(documentReads[2].fields), { timelineVersion: true })
      assert.deepEqual(Object.keys(documentReads[0].fields).sort(), ['anniversaryEditReceipts', 'backupCaptures',
        'backupJobs', 'curatedBooks', 'loverNoteReceipts', 'loverNoteVersion', 'loverNotes', 'mapContentEdits', 'mediaCleanup',
        'pickVersion', 'picks', 'spaceGate', 'wishVersion', 'wishes'])
      assert.ok(Object.values(documentReads[0].fields).every(value => value === false))
      assert.equal(momentQueries, 2)
      assert.equal(result.data.moment.id, 'detail')
      assert.deepEqual(clone(result.data.comments.nextCursor), { createdAt: 1, id: '1' })
      assert.equal(result.data.comments.items.length, 1)
      assert.deepEqual(clone(result.data.likes), { likedByA: false, likedByB: true, count: 1 })
      const { filterKey, ...neighbors } = clone(result.data.neighbors)
      assert.deepEqual(neighbors, { prevId: 'newer', nextId: 'older', index: 2, total: 3, timelineVersion: 7 })
      assert.ok(filterKey)
      assert.deepEqual(Object.keys(result.data.signedMediaUrls).sort(), [...media].sort())
      assert.deepEqual([...signedMedia].sort(), [...media].sort())
      for (const momentId of ['missing', 'foreign']) assert.deepEqual(clone((await detail({ momentId })).data), { moment: null })
      assert.deepEqual(Object.keys((await detail({ momentId: 'system' })).data).sort(), ['moment', 'signedMediaUrls'])
      assert.deepEqual(Object.keys((await detail({ momentId: 'detail', commentLimit: 0, includeLikes: false })).data).sort(),
        ['moment', 'signedMediaUrls'])
      const covers = await invoke('getCollectionCovers', { coupleId, ids: ['detail'], signUrls: true })
      assert.equal(covers.ok, true, covers.error)
      assert.equal(covers.data[0].src, 'https://example.invalid/signed')
      assert.equal(covers.data[0].fileID, media[0])
      assert.equal(signedMedia.length, media.length, '签名缓存供详情和合辑封面复用')

      const space = documents.couples[coupleId]
      delete space.momentQueryVersion
      const location = { name: '旧地点' }
      for (const id of ['newer', 'detail', 'older', 'foreign', 'system']) {
        Object.assign(documents.moments[id], { location, livePhotos: [{ cover: media[2] }],
          voices: [{ fileID: media[4] }], videos: [media[1]] })
      }
      documents.moments.noVideo.location = { name: '其他地点' }
      const neighborDetail = filters => detail({ momentId: 'detail', includeNeighbors: true,
        commentLimit: 0, includeLikes: false, filters })
      const beforeLegacy = structuredClone(documents)
      for (const filters of [{ locationKey: 'name: 旧地点' }, { mediaFilter: 'image' }, { mediaFilter: 'live' },
        { mediaFilter: 'voice' }, { mediaFilter: 'video' }, { locationKey: 'name:旧地点', mediaFilter: 'voice' }]) {
        const result = await neighborDetail(filters)
        assert.equal(result.ok, true, result.error)
        const { filterKey, ...position } = clone(result.data.neighbors)
        assert.ok(filterKey)
        assert.deepEqual(position, { prevId: 'newer', nextId: 'older', index: 2, total: 3, timelineVersion: 7 })
      }
      assert.deepEqual(documents, beforeLegacy, 'legacy detail filters must stay read-only')

      afterQuery = name => { if (name === 'moments') space.timelineVersion = 8 }
      const versionConflict = await neighborDetail({ locationKey: 'name:旧地点' })
      assert.equal(versionConflict.data.moment.id, 'detail')
      assert.equal(versionConflict.data.neighbors, null, 'timeline changes invalidate the neighbor snapshot')
      delete space.memberB
      afterQuery = name => { if (name === 'moments') space.memberB = { openid: 'b' } }
      const authorConflict = await neighborDetail({ locationKey: 'name:旧地点', authorFilter: 'partner' })
      assert.equal(authorConflict.data.moment.id, 'detail')
      assert.equal(authorConflict.data.neighbors, null, 'a partner joining invalidates the filter key at the same timeline version')
      assert.equal(space.timelineVersion, 8)

      const voicePage = () => invoke('listMoments', { coupleId, mediaFilter: 'voice', cursor: null, limit: 10 })
      afterQuery = null
      const firstVoicePage = await voicePage()
      assert.equal(firstVoicePage.ok, true, firstVoicePage.error)
      assert.deepEqual(clone(firstVoicePage.data.items.map(item => item.id)), ['newer', 'detail', 'older'])
      assert.equal(space.momentQueryVersion, 2)
      assert.equal(documents.moments.detail.hasVoice, true)
      const voiceFilters = []
      afterQuery = (name, _result, { filter }) => { if (name === 'moments') voiceFilters.push(filter) }
      const secondVoicePage = await voicePage()
      assert.equal(secondVoicePage.ok, true, secondVoicePage.error)
      assert.deepEqual(clone(secondVoicePage.data.items.map(item => item.id)), ['newer', 'detail', 'older'])
      assert.ok(voiceFilters.some(filter => filter.hasVoice === true), 'a migrated voice page uses hasVoice')
    } finally {
      documentReads = undefined
      afterQuery = null
      signMediaFiles = undefined
      documents = beforeDetail
    }
    console.log('PASS: aggregate detail validates its snapshot, filters legacy rows without writes, and voice pages migrate to hasVoice')
  }

  const beforeE2 = clone(documents)
  const beforeSnapshots = new Set(snapshotContents.keys())
  const storage = new Map()
  const signed = [], uploads = [], intents = [], released = [], unlinked = []
  const previewURL = id => `https://example.invalid/${id.split('/').slice(-2).join('/')}`
  signMediaFiles = fileList => {
    signed.push(...fileList)
    return { fileList: fileList.map(fileID => ({ fileID, tempFileURL: previewURL(fileID), status: 0 })) }
  }
  const runE2 = async (action, payload = {}) => {
    const result = await context.exports.main({ action, payload: { coupleId: 'space', ...payload } })
    if (!result.ok) throw Object.assign(new Error(result.error), {
      business: true, creationDeleted: result.creationDeleted, resultUncertain: result.resultUncertain,
    })
    return result.data
  }
  let loseReply = true
  const session = { status: 'ready', coupleId: 'space', openid: 'a' }
  const client = loadComposeStore({
    '../../services/session': { coupleId: () => 'space', requireSession: () => session, getSession: () => session },
    '../../utils/async-pool': loadTS('miniprogram/utils/async-pool.ts').exports,
    '../../services/upload-cleanup': {
      holdUpload() {},
      releaseUploads(_owner, ids, published) { released.push({ ids: [...ids], published: [...published] }) },
      async retryUploadCleanup() {},
    },
    '../../services/cloud-api': { async callOurs(action, body) {
      const saved = await runE2(action, body)
      if (action === 'registerUploadIntent') intents.push(...(saved.cloudPaths ?? [saved.cloudPath]))
      if (action === 'addMoment' && loseReply) { loseReply = false; throw new Error('lost response') }
      return saved
    } },
  }, { wx: {
    getImageInfo({ src, success }) {
      success(src.includes('/tmp/') ? { width: 640, height: 480 } : { width: 2400, height: 1800 })
    },
    compressImage({ src, quality, compressedWidth, success, fail }) {
      assert.equal(quality, 72)
      assert.equal(compressedWidth, 640)
      if (src === '/bad.jpg') fail(new Error('compression failing'))
      else success({ tempFilePath: `/tmp${src}` })
    },
    getFileSystemManager: () => ({
      getFileInfo({ success }) { success({ size: 100 }) },
      unlink({ filePath }) { unlinked.push(filePath) },
    }),
    cloud: { uploadFile({ cloudPath, filePath, success }) {
      assert(intents.includes(cloudPath), 'upload follows its registered intent')
      const fileID = `cloud://test.bucket/${cloudPath}`
      uploads.push(fileID)
      storage.set(fileID, filePath)
      queueMicrotask(() => success({ fileID }))
      return { abort() {} }
    } },
  } }).exports
  const draft = { requestId: 'e2-test-request-123', images: ['/a.jpg', '/b.jpg', '/c.jpg'], content: 'E2 test', location: null, momentDate: '2026-10-14' }
  const receipts = []
  const publish = () => client.addMoment(draft, undefined, (state, receipt) => { if (state === 'sending') receipts.push(receipt) }, receipts)
  await assert.rejects(publish, /lost response/)
  const fresh = await publish()
  assert.equal(uploads.length, 6, 'one publication retry uploads neither originals nor previews again')
  assert.equal(unlinked.length, 3)
  assert.equal(fresh.imagePreviews.length, 3)
  assert.equal(fresh.mediaItems, 3)
  assert.equal(fresh.mediaBytes, 600)
  const originals = clone(fresh.images)
  const previews = clone(fresh.imagePreviews.map(entry => entry.fileID))
  assert.deepEqual(clone(fresh.imagePreviews.map(entry => entry.image)), originals)
  for (const [index, id] of previews.entries()) assert.equal(storage.get(id), `/tmp${draft.images[index]}`)
  const usage = documents.couples.space.usage
  assert.equal(usage.momentCount - beforeE2.couples.space.usage.momentCount, 1)
  assert.equal(usage.storageBytes - beforeE2.couples.space.usage.storageBytes, 600)
  signed.length = 0
  const home = await client.listMomentsRecent(1)
  assert.equal(home[0].coverFileID, previews[0])
  assert.equal(home[0].coverSource, previewURL(previews[0]))
  assert.deepEqual(signed, [previews[0]])
  for (const filters of [{ cursor: null }, { cursor: null, year: 2026, month: 10 }]) {
    signed.length = 0
    const page = await client.listMomentsPage({ ...filters, limit: 1 })
    assert.deepEqual(clone(page.items[0].previewImages), previews.map(previewURL))
    assert.deepEqual(clone(page.items[0].storedPreviewURLs), previews.map(previewURL))
    assert.deepEqual(signed, previews, 'list signing requests contain no original IDs')
  }
  const detail = await client.getMoment(fresh.id)
  assert.deepEqual(clone(detail.images), originals)
  const e2Backup = await runE2('startBackup')
  const captured = snapshotContents.get(e2Backup.snapshotFileID)
  const archived = captured.records.moments.find(row => row._id === fresh.id)
  assert.deepEqual(clone(archived.images), originals)
  assert.equal(archived.imagePreviews, undefined)
  assert.equal(archived.mediaBytes, undefined)
  assert.equal(archived.mediaItems, originals.length)
  for (const id of originals) assert(captured.files.some(file => file.fileID === id))
  for (const id of previews) {
    assert(!captured.files.some(file => file.fileID === id))
    assert(!captured.groups.some(group => group.some(file => file.fileID === id)))
  }
  const reorderedMoment = await client.updateMoment(fresh.id, { images: [originals[2], originals[0], originals[1]] },
    { fields: { images: originals }, versions: detail.editVersions })
  const reordered = await client.listMomentsRecent(1)
  assert.equal(reordered[0].coverFileID, previews[2])
  await client.updateMoment(fresh.id, { images: [originals[2], originals[0]] },
    { fields: { images: reorderedMoment.images }, versions: reorderedMoment.editVersions })
  const edited = await client.getMoment(fresh.id)
  assert.deepEqual(clone(edited.images), [originals[2], originals[0]])
  assert.deepEqual(clone(edited.imagePreviews.map(entry => entry.fileID)).sort(), [previews[0], previews[2]].sort())
  assert.equal(edited.mediaBytes, 400)
  await runE2('deleteMoment', { momentId: fresh.id })
  const replayStates = []
  await assert.rejects(() => client.addMoment(draft, undefined, state => replayStates.push(state)), {
    creationDeleted: true,
    message: /已发布.*被删除/,
  })
  assert.deepEqual(replayStates, ['correctable'])
  assert.equal(uploads.length, 6, 'deleted receipt stops before another upload')
  const cleanup = documents.couples.space.mediaCleanup
  for (const task of Object.values(cleanup)) {
    if (!task.snapshotFileID) task.readyAt = 0
  }
  await api.drainMediaCleanup('space')
  for (const id of originals) assert(!removedFiles.includes(id), 'the active snapshot protects deleted originals')
  for (const id of previews) assert(removedFiles.includes(id), 'the active snapshot does not pin deleted previews')
  captured.records.exportedAt = Date.now() - 2 * 86400000
  for (const task of Object.values(documents.couples.space.mediaCleanup)) {
    task.readyAt = 0
    if (task.snapshotFileID) task.retainUntil = 0
  }
  await api.drainMediaCleanup('space')
  for (const id of [...originals, ...previews]) assert(removedFiles.includes(id), 'expired archive releases deleted original and preview')
  assert.deepEqual(documents.couples.space.usage, beforeE2.couples.space.usage)
  const fallback = await client.addMoment({ ...draft, requestId: 'e2-test-fallback-123', images: ['/bad.jpg'] })
  assert.equal(fallback.images.length, 1)
  assert.equal(fallback.imagePreviews, undefined)
  const fallbackHome = await client.listMomentsRecent(1)
  assert.equal(fallbackHome[0].coverFileID, fallback.images[0])
  documents.couples.space.quota = { maxStorageBytes: documents.couples.space.usage.storageBytes + 100 }
  const atQuota = await client.addMoment({ ...draft, requestId: 'e2-test-quota-123', images: ['/quota.jpg'] })
  assert.equal(atQuota.mediaBytes, 100)
  assert.equal(atQuota.imagePreviews, undefined, 'an optional preview cannot block originals at the storage boundary')
  assert.equal(released.at(-1).ids.length, 2)
  assert.equal(released.at(-1).published.length, 1)
  const orphanPreview = released.at(-1).ids.find(id => !released.at(-1).published.includes(id))
  await runE2('cleanupUploadedFiles', { fileIDs: [orphanPreview] })
  for (const task of Object.values(documents.couples.space.mediaCleanup)) task.readyAt = 0
  await api.drainMediaCleanup('space')
  assert(removedFiles.includes(orphanPreview))
  assert(!removedFiles.includes(atQuota.images[0]))
  delete documents.couples.space.quota
  const old = await runE2('addMoment', { ...payload, requestId: 'e2-legacy-writer-123' })
  const includingLegacy = await client.listMomentsPage({ cursor: null, limit: 20 })
  const legacy = includingLegacy.items.find(item => item.id === old.id)
  assert.equal(legacy.storedPreviewURLs, undefined)
  assert.deepEqual(clone(legacy.previewImages), [previewURL(image)])
  console.log('PASS E2: real client store through synthetic cloud function, 3 originals + 3 previews, zero reuploads, list requests only previews, reorder/delete/archive protection and expiry, failure and quota fallback')
  documents = beforeE2
  removedFiles.length = 0
  for (const id of snapshotContents.keys()) if (!beforeSnapshots.has(id)) snapshotContents.delete(id)
  signMediaFiles = undefined
  if (process.argv.includes('--compose-media-only')) return

  documents.paging = Object.fromEntries(['a', 'b', 'c', 'd', 'e'].map(id => [id, { _id: id, coupleId: 'space' }]))
  afterQuery = async name => {
    if (name === 'paging') { delete documents.paging.a; afterQuery = null }
  }
  const paged = await api.getAllByWhere('paging', { coupleId: 'space' }, { batchSize: 2 })
  assert.deepEqual(Array.from(paged, row => row._id), ['a', 'b', 'c', 'd', 'e'])

  documents.paging = {
    a: { _id: 'a', coupleId: 'space', momentDate: '2020-01-01', createdAt: 1 },
    b: { _id: 'b', coupleId: 'space', momentDate: '2024-01-01', createdAt: 1 },
    c: { _id: 'c', coupleId: 'space', momentDate: '2024-01-01', createdAt: 2 },
  }
  const sorted = await api.getAllByWhere('paging', { coupleId: 'space' }, { batchSize: 2, orderBy: [['momentDate', 'desc'], ['createdAt', 'desc']] })
  assert.deepEqual(Array.from(sorted, row => row._id), ['c', 'b', 'a'])

  const snapshotID = 'cloud://test.bucket/backups/space/test/snapshot.json'
  const snapshot = { coupleId: 'space', records: { exportedAt: Date.now() }, files: [{ fileID: image }] }
  snapshotContents.set(snapshotID, snapshot)
  documents.couples.space.mediaCleanup = {
    snapshot: { fileIDs: [snapshotID], readyAt: Date.now() + 86400000 },
    media: { fileIDs: [image], readyAt: 0 },
  }
  removedFiles.length = 0
  await api.drainMediaCleanup('space')
  assert(!removedFiles.includes(image))
  assert.deepEqual(documents.couples.space.mediaCleanup.media.fileIDs, [image])
  const expiredZip = 'cloud://test.bucket/backups/space/test/expired.zip'
  documents.couples.space.mediaCleanup.zip = { fileIDs: [expiredZip], readyAt: 0 }
  documents.couples.space.mediaCleanup.snapshot.readyAt = 0
  documents.couples.space.mediaCleanup.media.readyAt = 0
  snapshotContents.set(snapshotID, 'corrupt legacy snapshot')
  await api.drainMediaCleanup('space')
  assert(removedFiles.includes(expiredZip), '#82 corrupt due snapshot cannot block expired ZIP')
  assert(!removedFiles.includes(image))
  assert(documents.couples.space.mediaCleanup.media)
  assert(documents.couples.space.mediaCleanup.snapshot)
  snapshot.records.exportedAt = Date.now() - 86400000 - 15 * 60 * 1000 - 1
  snapshotContents.set(snapshotID, snapshot)
  documents.couples.space.mediaCleanup.media.readyAt = 0
  await api.drainMediaCleanup('space')
  assert(removedFiles.includes(image), 'Expired snapshot media can be cleaned')
  delete documents.couples.space.mediaCleanup.snapshot
  console.log('PASS: ordered pagination, registered snapshot media retention, download failure and expiry')

  // Exercise the actual entry point while requests are paused inside their work.
  let resumeQuery, queryEntered
  const queryStarted = new Promise(resolve => { queryEntered = resolve })
  const queryRelease = new Promise(resolve => { resumeQuery = resolve })
  afterQuery = async name => {
    if (name === 'moments') { afterQuery = null; queryEntered(); await queryRelease }
  }
  const reading = invoke('listMoments')
  await queryStarted
  const alongsideRead = await invoke('startBackup')
  assert.equal(alongsideRead.ok, true, alongsideRead.error)
  resumeQuery()
  assert.equal((await reading).ok, true)
  assert.equal(Object.keys(documents.couples.space.spaceGate.tickets).length, 0)
  const raceImage = 'cloud://test.bucket/moments/space/images/race.jpg'
  documents.couples.space.mediaCleanup = { race: { fileIDs: [raceImage], readyAt: 0 } }
  let resumeScan, scanEntered
  const scanStarted = new Promise(resolve => { scanEntered = resolve })
  const scanRelease = new Promise(resolve => { resumeScan = resolve })
  afterQuery = async name => {
    if (name === 'moments') { afterQuery = null; scanEntered(); await scanRelease }
  }
  const maintenance = invoke('runMediaCleanup')
  await scanStarted
  const racingPublish = await invoke('addMoment', { requestId: 'race_request_123', content: 'race', momentDate: '2026-10-13', images: [raceImage] })
  assert.equal(racingPublish.ok, false)
  assert.match(racingPublish.error, /备份或处理/)
  const bootDuringMaintenance = await invoke('bootstrap')
  assert.equal(bootDuringMaintenance.ok, true, bootDuringMaintenance.error)
  assert(documents.couples.space.mediaCleanup.race)
  resumeScan()
  assert.equal((await maintenance).ok, true)
  assert(removedFiles.includes(raceImage))
  const publishedImage = 'cloud://test.bucket/moments/space/images/publish-race.jpg'
  documents.couples.space.mediaCleanup = { publishRace: { fileIDs: [publishedImage], readyAt: 0 } }
  let resumeMeasure, measureEntered
  const measureStarted = new Promise(resolve => { measureEntered = resolve })
  const measureRelease = new Promise(resolve => { resumeMeasure = resolve })
  measureHook = async () => { measureHook = null; measureEntered(); await measureRelease }
  const publishing = invoke('addMoment', { requestId: 'publish_race_123', content: 'published', momentDate: '2026-10-13', images: [publishedImage] })
  await measureStarted
  const blockedMaintenance = await invoke('runMediaCleanup')
  assert.equal(blockedMaintenance.ok, false)
  const busyBoot = await invoke('bootstrap')
  assert.equal(busyBoot.ok, true, busyBoot.error)
  assert(documents.couples.space.mediaCleanup.publishRace)
  resumeMeasure()
  const published = await publishing
  assert.equal(published.ok, true)
  assert.equal((await invoke('runMediaCleanup')).ok, true)
  assert(!removedFiles.includes(publishedImage), 'Published media survives subsequent maintenance')
  const startDateBeforePublish = documents.couples.space.startDate
  const publishedInput = { requestId: 'publish_race_123', content: 'published', momentDate: '2026-10-13', images: [publishedImage] }
  const countBeforeDateRace = documents.couples.space.usage.momentCount
  const dateRace = { ...publishedInput, requestId: 'publish_date_race' }
  measureHook = async () => {
    measureHook = null
    documents.couples.space.startDate = '2026-10-14'
  }
  const refused = await invoke('addMoment', dateRace)
  assert.equal(refused.ok, false)
  assert.match(refused.error, /早于.*开始日/)
  assert.equal(documents.couples.space.usage.momentCount, countBeforeDateRace)
  assert.equal((await invoke('getPublishedMoment', dateRace)).data, null)
  assert.equal((await invoke('addMoment', publishedInput)).data.id, published.data.id)
  documents.couples.space.startDate = startDateBeforePublish
  const concurrentInput = { ...publishedInput, requestId: 'publish_date_duplicate' }
  let duplicateEntered, resumeDuplicate
  const duplicateStarted = new Promise(resolve => { duplicateEntered = resolve })
  const duplicateRelease = new Promise(resolve => { resumeDuplicate = resolve })
  measureHook = async () => { measureHook = null; duplicateEntered(); await duplicateRelease }
  const delayedDuplicate = invoke('addMoment', concurrentInput)
  await duplicateStarted
  let concurrentPublish
  try {
    concurrentPublish = await invoke('addMoment', concurrentInput)
    assert.equal(concurrentPublish.ok, true, concurrentPublish.error)
    documents.couples.space.startDate = '2026-10-14'
  } finally {
    resumeDuplicate()
  }
  assert.equal((await delayedDuplicate).data.id, concurrentPublish.data.id)
  assert.equal(documents.couples.space.usage.momentCount, countBeforeDateRace + 1)
  documents.couples.space.startDate = startDateBeforePublish
  assert.equal((await invoke('deleteMoment', { momentId: concurrentPublish.data.id })).ok, true)
  assert.equal((await invoke('deleteMoment', { momentId: published.data.id })).ok, true)
  console.log('PASS #10: a new publish rechecks the current start date and a racing receipt takes precedence')
  const invalidWrite = await invoke('updateStartDate', { startDate: 'invalid' })
  assert.equal(invalidWrite.ok, false)
  // A failed action must release its ticket.
  assert.equal(Object.keys(documents.couples.space.spaceGate.tickets).length, 0)

  currentOpenid = 'stranger'
  const denied = await invoke('startBackup')
  assert.equal(denied.ok, false)
  assert.equal(Object.keys(documents.couples.space.spaceGate.tickets).length, 0)
  assert.equal(documents.couples.space.spaceGate.backup, null)
  currentOpenid = 'a'

  const protectedImage = 'cloud://test.bucket/moments/space/images/protected.jpg'
  documents.moments.concurrent = { _id: 'concurrent', coupleId: 'space', images: [protectedImage], authorRole: 'A', createdAt: Date.now(), momentDate: '2026-01-01' }
  let releaseUpload, uploadEntered
  const uploadStarted = new Promise(resolve => { uploadEntered = resolve })
  const uploadRelease = new Promise(resolve => { releaseUpload = resolve })
  uploadHook = async () => { uploadEntered(); await uploadRelease }
  const creating = invoke('startBackup')
  await uploadStarted
  assert.equal(documents.couples.space.spaceGate.backup, null, '#106 snapshot upload is outside the exclusive lease')
  assert.equal((await invoke('listMoments')).ok, true)
  const deleted = await invoke('deleteMoment', { momentId: 'concurrent' })
  assert.equal(deleted.ok, true, deleted.error)
  assert(!documents.moments.concurrent)
  assert.equal((await invoke('runMediaCleanup')).ok, true)
  assert(!removedFiles.includes(protectedImage), 'Capture marker protects deleted media before snapshot registration')
  const boot = await context.exports.main({ action: 'bootstrap', payload: {} })
  assert.equal(boot.ok, true, boot.error)
  releaseUpload()
  const created = await creating
  uploadHook = null
  assert.equal(created.ok, true, created.error)
  assert.equal(Object.keys(documents.couples.space.backupCaptures).length, 0)
  assert(snapshotContents.get(created.data.snapshotFileID).records.moments.some(row => row._id === 'concurrent'))
  for (const task of Object.values(documents.couples.space.mediaCleanup)) if (task.fileIDs.includes(protectedImage)) task.readyAt = 0
  assert.equal((await invoke('runMediaCleanup')).ok, true)
  assert(!removedFiles.includes(protectedImage), 'Registered snapshot protects deleted media')
  failRegistration = true
  let failedSnapshot
  uploadHook = async fileID => { failedSnapshot = fileID }
  const failedBackup = await invoke('startBackup')
  assert.equal(failedBackup.ok, false)
  assert(removedFiles.includes(failedSnapshot), 'Unregistered snapshot is deleted')
  uploadHook = null
  const failedZip = 'cloud://test.bucket/backups/space/test/part-1.zip'
  zipHook = async () => ({ fileID: failedZip, missing: 0 })
  const failedExport = await invoke('exportBackupPart', { snapshotFileID: created.data.snapshotFileID, part: 0 })
  assert.equal(failedExport.ok, false)
  assert(removedFiles.includes(failedZip), 'Unregistered ZIP is deleted')
  zipHook = null
  failRegistration = false
  const registered = snapshotContents.get(created.data.snapshotFileID)
  registered.records.exportedAt = Date.now() - 86400000 - 1
  for (const task of Object.values(documents.couples.space.mediaCleanup)) {
    if (task.fileIDs.includes(created.data.snapshotFileID)) {
      task.readyAt = 0
      delete task.snapshotFileID
      delete task.retainUntil
    }
  }
  for (const task of Object.values(documents.couples.space.mediaCleanup)) {
    if (task.fileIDs.includes(protectedImage)) task.readyAt = 0
  }
  await api.drainMediaCleanup('space')
  assert(!removedFiles.includes(protectedImage), 'Grace protects an export started before expiry')
  assert(!removedFiles.includes(created.data.snapshotFileID), 'Grace protects older snapshot registrations')
  registered.records.exportedAt -= 15 * 60 * 1000
  for (const task of Object.values(documents.couples.space.mediaCleanup)) {
    if (task.fileIDs.includes(protectedImage) || task.fileIDs.includes(created.data.snapshotFileID)) task.readyAt = 0
  }
  await api.drainMediaCleanup('space')
  assert(removedFiles.includes(protectedImage), 'Expired protection eventually releases media')
  documents.couples.space.spaceGate = { tickets: { stale: Date.now() - 1 }, backup: { token: 'stale', expiresAt: Date.now() - 1 } }
  const recovered = await invoke('startBackup')
  assert.equal(recovered.ok, true, recovered.error)
  assert.equal(documents.couples.space.spaceGate.backup, null)
  assert.equal(Object.keys(documents.couples.space.spaceGate.tickets).length, 0)
  console.log('PASS: entry point leases, authorization, snapshot registration, grace and recovery')

  const hash = value => createHash('sha256').update(value).digest('hex')
  documents.couples.latest = { _id: 'latest', memberA: { openid: 'latest-owner' }, memberB: null }
  documents.space_invites = { legacy: { _id: 'legacy', coupleId: 'latest', tokenHash: hash('old'), status: 'active' } }
  const firstInvite = await api.createPartnerInvite('latest-owner', { coupleId: 'latest' })
  failTransaction = true
  await assert.rejects(() => api.createPartnerInvite('latest-owner', { coupleId: 'latest' }), /transaction unavailable/)
  failTransaction = false
  assert.equal(documents.couples.latest.inviteTokenHash, hash(firstInvite.token))
  const secondInvite = await api.createPartnerInvite('latest-owner', { coupleId: 'latest' })
  await assert.rejects(() => api.joinPartnerInvite('guest', { inviteToken: 'old' }), /失效/)
  await assert.rejects(() => api.joinPartnerInvite('guest', { inviteToken: firstInvite.token }), /失效/)
  await api.joinPartnerInvite('guest', { inviteToken: secondInvite.token })
  assert.equal(documents.couples.latest.memberB.openid, 'guest')
  documents.couples.invited = { _id: 'invited', memberA: { openid: 'owner' }, memberB: null }
  documents.space_invites = {
    invite: { _id: 'invite', coupleId: 'invited', tokenHash: hash('token'), status: 'active' },
  }
  await assert.rejects(() => api.joinPartnerInvite('owner', { inviteToken: 'token' }), /不能加入自己/)
  await assert.rejects(() => api.joinPartnerInvite('a', { inviteToken: 'token' }), /已加入/)
  assert.equal(documents.space_invites.invite.status, 'active')
  await api.joinPartnerInvite('partner', { inviteToken: 'token' })
  await api.joinPartnerInvite('partner', { inviteToken: 'token' })
  assert.equal(documents.couples.invited.memberB.openid, 'partner')
  assert.equal(documents.space_memberships[hash('partner').slice(0, 32)].coupleId, 'invited')

  documents.access_codes = { code: { _id: 'code', codeHash: hash('ABCD1234'), status: 'unused' } }
  const activated = await api.redeemAccessCode('new-owner', { code: 'ABCD1234', startDate: '2026-01-01' })
  assert.equal(documents.access_codes.code.coupleId, activated.id)
  assert.equal(documents.space_memberships[hash('new-owner').slice(0, 32)].coupleId, activated.id)
  assert.equal(documents.couples[activated.id].momentOrderVersion, 3)
  assert.equal(documents.couples[activated.id].momentQueryVersion, 2)
  await assert.rejects(() => api.seedDemoData('a', { coupleId: 'space', envVersion: 'trial' }), /未启用/)

  for (let i = 0; i < 102; i++) {
    const _id = String(i).padStart(3, '0')
    documents.moments[_id] = {
      _id, coupleId: 'space', kind: 'post', momentDate: '2026-10-13', createdAt: 1,
      images: i <= 1 ? [image] : [],
    }
  }
  const pageOptions = { coupleId: 'space', mediaFilter: 'image', limit: 1 }
  const pageOne = await api.queryMomentsPage('a', pageOptions, false)
  const pageTwo = await api.queryMomentsPage('a', { ...pageOptions, skip: 1 }, false)
  assert.equal((await api.rebuildUsage('space')).storageBytes, 200, 'Shared files are charged per record during legacy usage rebuild')
  assert.equal(pageOne.items[0].id, '001')
  assert.equal(pageOne.total, 2)
  assert.equal(pageOne.hasMore, true)
  assert.equal(pageTwo.items[0].id, '000')
  assert.equal(pageTwo.hasMore, false)
  const neighbors = await api.getMomentNeighbors('a', { coupleId: 'space', momentId: '100' })
  assert.deepEqual(clone(neighbors), { prevId: '101', nextId: '099', index: 2, total: 102 })
  for (let i = 0; i < 205; i++) {
    const _id = `comment-${String(i).padStart(3, '0')}`
    documents.moment_comments[_id] = { _id, coupleId: 'space', momentId: '001', authorRole: 'a', createdAt: 205 - i }
  }
  const comments = await api.listComments('a', { coupleId: 'space', momentId: '001' })
  assert.equal(comments.length, 205)
  assert.equal(comments[0].id, 'comment-204')
  const enriched = await api.queryMomentsPage('a', pageOptions, false)
  assert.equal(enriched.items[0].commentCount, 205)
  await assert.rejects(() => api.addComment('a', { coupleId: 'space', momentId: '001', content: ' ' }), /填写/)
  await api.deleteComment('a', { coupleId: 'space', commentId: 'already-deleted' })
  await api.deleteAnniversary('a', { coupleId: 'space', anniversaryId: 'already-deleted' })
  documents.moments['001'].location = { name: '__proto__', address: 'Shanghai', latitude: '31.1234', longitude: '121.1234' }
  documents.moments['002'].location = { name: 'bad', latitude: 31 }
  const places = await api.listMapPlaces('a', { coupleId: 'space' })
  assert.equal(places.places.length, 1)
  assert.equal(places.places[0].latitude, 31.1234)
  const collections = await api.listMomentCollections('a', { coupleId: 'space' })
  assert.equal(collections.places.find(place => place.name === '__proto__').count, 1)
  console.log('PASS: invite ownership, activation, server-only demo gate, filtered pages and tied neighbor order')
  console.log('PASS: calendar boundaries, media ownership, cleanup failures, empty input, comment pagination and idempotent deletion')

  nextResponse = { statusCode: 200, headers: { 'content-length': '300' } }
  context.restoreMediaMeasurements()
  for (const [caseName, usageVersion, targetBytes] of [
    ['current-usage', 4, undefined],
    ['pre-cover-usage', 3, undefined],
    ['pre-pick-usage', 2, undefined],
    ['legacy-usage', undefined, undefined],
    ['legacy-usage-with-target-bytes', undefined, 600],
  ]) {
    const coupleId = `delete-${caseName}`
    const targetId = `${coupleId}-target`
    const remainingId = `${coupleId}-remaining`
    const missing = `cloud://test.bucket/moments/${coupleId}/images/missing.jpg`
    const shared = `cloud://test.bucket/moments/${coupleId}/images/shared.jpg`
    const initialUsage = { momentCount: 2, mediaItems: 5, storageBytes: 999 }
    documents.couples[coupleId] = { _id: coupleId, memberA: { openid: 'a' }, usageVersion, usage: clone(initialUsage) }
    documents.moments[targetId] = {
      _id: targetId, coupleId, images: [missing, shared],
      ...(targetBytes === undefined ? {} : { mediaBytes: targetBytes }),
    }
    documents.moments[remainingId] = { _id: remainingId, coupleId, images: [shared] }
    documents.rants[coupleId] = { _id: coupleId, coupleId, images: [shared] }
    unreadableFiles.add(missing)
    const removeTarget = () => invoke('deleteMoment', { coupleId, momentId: targetId })

    unreadableFiles.add(shared)
    const blocked = await removeTarget()
    assert.equal(blocked.ok, false)
    assert.match(blocked.error, /媒体文件无法读取/)
    assert(documents.moments[targetId])
    assert.deepEqual(documents.couples[coupleId].usage, initialUsage)
    assert.equal(documents.couples[coupleId].mediaCleanup, undefined)
    unreadableFiles.delete(shared)

    failRegistration = true
    const rolledBack = await removeTarget()
    failRegistration = false
    assert.equal(rolledBack.ok, false)
    assert.match(rolledBack.error, /registration unavailable/, caseName)
    assert(documents.moments[targetId])
    assert.deepEqual(documents.couples[coupleId].usage, initialUsage)
    assert.equal(documents.couples[coupleId].mediaCleanup, undefined)
    assert(!removedFiles.includes(missing))

    failFiles = true
    const deleted = await removeTarget()
    failFiles = false
    assert.equal(deleted.ok, true, deleted.error)
    assert(!documents.moments[targetId])
    assert(documents.moments[remainingId])
    const expected = { momentCount: 1, mediaItems: 2, storageBytes: 600 }
    assert.deepEqual(documents.couples[coupleId].usage, expected)
    assert.equal(documents.couples[coupleId].usageVersion, 4)
    const [queued] = Object.values(documents.couples[coupleId].mediaCleanup)
    assert.equal(queued.momentId, targetId)
    assert.deepEqual(queued.fileIDs, [missing, shared])
    queued.readyAt = 0
    assert.equal((await removeTarget()).ok, true)
    assert.equal(Object.keys(documents.couples[coupleId].mediaCleanup).length, 1)
    assert.equal((await invoke('runMediaCleanup', { coupleId })).ok, true)
    assert.deepEqual(documents.couples[coupleId].usage, expected)
    assert.equal(Object.keys(documents.couples[coupleId].mediaCleanup).length, 0)
    assert(!removedFiles.includes(shared))
  }
  console.log('PASS: legacy media deletion rebuilds remaining usage, rolls back with cleanup registration, and safely retries')

  const rantSpace = 'legacy-rant-delete'
  const badRantFile = `cloud://test.bucket/moments/${rantSpace}/rants/missing.jpg`
  const sharedRantFile = `cloud://test.bucket/moments/${rantSpace}/images/shared.jpg`
  documents.couples[rantSpace] = { _id: rantSpace, memberA: { openid: 'a' }, usageVersion: 4,
    usage: { momentCount: 1, mediaItems: 3, storageBytes: 900 } }
  documents.moments[rantSpace] = { _id: rantSpace, coupleId: rantSpace, kind: 'post', images: [sharedRantFile] }
  documents.rants[rantSpace] = { _id: rantSpace, coupleId: rantSpace, images: [badRantFile, sharedRantFile] }
  unreadableFiles.add(badRantFile)
  failFiles = true
  const rantDeletion = await invoke('deleteRant', { coupleId: rantSpace, rantId: rantSpace })
  failFiles = false
  assert.equal(rantDeletion.ok, true, rantDeletion.error)
  assert.equal(documents.rants[rantSpace], undefined)
  assert.deepEqual(documents.couples[rantSpace].usage, { momentCount: 1, mediaItems: 1, storageBytes: 300 })
  const [rantCleanup] = Object.values(documents.couples[rantSpace].mediaCleanup)
  assert.deepEqual(rantCleanup.fileIDs, [badRantFile, sharedRantFile])
  rantCleanup.readyAt = 0
  assert.equal((await invoke('deleteRant', { coupleId: rantSpace, rantId: rantSpace })).ok, true)
  assert.equal((await invoke('runMediaCleanup', { coupleId: rantSpace })).ok, true)
  assert(removedFiles.includes(badRantFile))
  assert(!removedFiles.includes(sharedRantFile))
  unreadableFiles.delete(badRantFile)
  console.log('PASS: unreadable legacy rant deletes with exact remaining usage, shared media protection and cleanup retry')

  for (const action of ['updateMoment', 'updateMomentFields']) {
    const coverSpace = 'legacy-cover-' + action
    const retained = `cloud://test.bucket/moments/${coverSpace}/images/retained.jpg`
    const oldCover = `cloud://test.bucket/covers/${coverSpace}/first.jpg`
    documents.couples[coverSpace] = { _id: coverSpace, memberA: { openid: 'a' },
      cover: { source: 'moment', sourceMomentId: coverSpace, fileID: oldCover, bytes: 41,
        sourceImageFileID: `cloud://test.bucket/moments/${coverSpace}/images/removed.jpg` } }
    documents.moments[coverSpace] = { _id: coverSpace, coupleId: coverSpace, kind: 'post', authorRole: 'A',
      images: [retained], mediaBytes: 76, content: '旧正文' }
    const edited = await invoke(action, { coupleId: coverSpace, momentId: coverSpace, content: '新正文' })
    assert.equal(edited.ok, true, edited.error)
    assert.equal(documents.moments[coverSpace].content, '新正文')
    assert.equal(documents.couples[coverSpace].cover, null)
    assert.equal(documents.couples[coverSpace].spaceGate.backup, null)
    assert.deepEqual(documents.couples[coverSpace].usage, { momentCount: 1, mediaItems: 1, storageBytes: 76 })
  }
  console.log('PASS: both legacy moment edit entry points rebuild after a stale cover without dropping the retained memory from quota')

  await verifyLegacyMediaEdit()

  async function verifyLegacyMediaEdit() {
    for (const usageVersion of [undefined, 2, 3, 4]) {
      const coupleId = `legacy-edit-${usageVersion ?? 'unmetered'}`
      const target = `${coupleId}-target`
      const other = `${coupleId}-other`
      const file = name => `cloud://test.bucket/moments/${coupleId}/images/${name}.jpg`
      const bad = file('bad'), good = file('good'), otherBad = file('other-bad')
      documents.couples[coupleId] = {
        _id: coupleId, memberA: { openid: 'a' }, memberB: { openid: 'b' },
        ...(usageVersion === undefined ? {} : { usageVersion, usage: { momentCount: 2, mediaItems: 4, storageBytes: 2000 } }),
      }
      const original = documents.moments[target] = {
        _id: target, coupleId, kind: 'post', authorRole: 'B', images: [bad, good],
        ...(usageVersion === undefined ? {} : { mediaBytes: 0 }),
      }
      documents.moments[other] = { _id: other, coupleId, authorRole: 'A', images: [otherBad], mediaBytes: 700 }
      documents.rants[other] = { _id: other, coupleId, images: [good] }
      unreadableFiles.add(bad)
      unreadableFiles.add(otherBad)
      const edit = () => invoke('compareAndUpdateMomentFields', {
        coupleId, momentId: target, images: [good], baseline: { fields: { images: [bad, good] } },
      })
      assert.match((await edit()).error, /只能编辑自己发布/)
      currentOpenid = 'b'
      unreadableFiles.add(good)
      assert.match((await edit()).error, /媒体文件无法读取/)
      assert.deepEqual(documents.moments[target], original)
      unreadableFiles.delete(good)

      const priorUsage = clone(documents.couples[coupleId]).usage
      afterQuery = async name => { if (name === 'rants') throw Error('ResourceNotFound: ambiguous historical usage error') }
      assert.match((await edit()).error, /ambiguous historical usage error/)
      afterQuery = null
      assert.deepEqual(documents.moments[target], original)
      assert.deepEqual(documents.couples[coupleId].usage, priorUsage)
      failRegistration = true
      const rolledBack = await edit()
      failRegistration = false
      assert.match(rolledBack.error, /registration unavailable/)
      assert.deepEqual(documents.moments[target], original)
      assert.deepEqual(documents.couples[coupleId].usage, priorUsage)
      assert.equal(documents.couples[coupleId].mediaCleanup, undefined)
      afterQuery = async name => {
        if (name !== 'moments') return
        afterQuery = null
        const concurrent = await invoke('addMoment', { coupleId, content: 'concurrent edit', requestId: 'legacy-edit-race-1' })
        assert.match(concurrent.error, /备份或处理/)
      }
      const saved = await edit()
      assert.equal(saved.ok, true, saved.error)
      assert.equal(afterQuery, null, 'reconstruction read actually ran under the exclusive lease')
      assert.deepEqual(clone(saved.data.images), [good])
      assert.equal(documents.moments[target].mediaBytes, 300)
      assert.equal(documents.moments[other].mediaBytes, 700)
      assert.deepEqual(documents.couples[coupleId].usage, { momentCount: 2, mediaItems: 3, storageBytes: 1300 })
      assert.equal(documents.couples[coupleId].usageVersion, 4)
      assert.equal(documents.couples[coupleId].spaceGate.backup, null)
      assert.deepEqual(Object.values(documents.couples[coupleId].mediaCleanup).flatMap(task => task.fileIDs), [bad])
      assert.equal((await invoke('runMediaCleanup', { coupleId })).ok, true)
      assert(removedFiles.includes(bad))
      assert(!removedFiles.includes(good) && !removedFiles.includes(otherBad))
      unreadableFiles.delete(bad)
      unreadableFiles.delete(otherBad)
      currentOpenid = 'a'
    }
    console.log('PASS: legacy media edits preserve second-member ownership, other charges, rollback and lease exclusion')
  }

  const migrationId = 'legacy-dates'
  const legacyMomentId = 'moment-without-date'
  documents.couples[migrationId] = { _id: migrationId, memberA: { openid: 'a' }, startDate: '2020-01-01' }
  documents.moments[legacyMomentId] = {
    _id: legacyMomentId, coupleId: migrationId, kind: 'post', authorRole: 'A', content: 'Existing entry',
    createdAt: new Date('2024-10-08T12:30:00+08:00').getTime(),
  }
  afterQuery = async name => {
    if (name !== 'moments') return
    afterQuery = null
    const result = await invoke('updateMomentFields', { coupleId: migrationId, momentId: legacyMomentId, momentDate: '2024-10-01' })
    assert.equal(result.ok, true, result.error)
  }
  const migrated = await invoke('listMoments', { coupleId: migrationId, limit: 1 })
  assert.equal(migrated.ok, true, migrated.error)
  assert.equal(migrated.data.items[0].momentDate, '2024-10-01')
  assert.equal(documents.moments[legacyMomentId].momentDate, '2024-10-01')
  assert.equal(documents.moments[legacyMomentId].sortAt, new Date('2024-10-01T12:30:00+08:00').getTime())
  assert.equal(documents.couples[migrationId].momentOrderVersion, 3)
  console.log('PASS: legacy date migration preserves a date edited after the initial scan')

  const usageId = 'legacy-usage-unreadable'
  const lostFile = `cloud://test.bucket/moments/${usageId}/images/unreadable.jpg`
  const oldMomentId = 'old-moment-with-unreadable-media'
  documents.couples[usageId] = {
    _id: usageId, memberA: { openid: 'a' }, startDate: '2020-01-01',
    usage: { momentCount: 1, mediaItems: 1, storageBytes: 900 },
  }
  documents.moments[oldMomentId] = {
    _id: oldMomentId, coupleId: usageId, kind: 'post', images: [lostFile],
  }
  unreadableFiles.add(lostFile)
  const text = { coupleId: usageId, content: 'Text remains publishable', requestId: 'read-loss-text-1', momentDate: '2024-10-01' }
  assert.equal((await invoke('validateMoment', text)).ok, true)
  assert.equal((await invoke('validateMoment', { ...text, mediaItems: 1 })).ok, false)
  const photo = await invoke('addMoment', { ...text, requestId: 'read-loss-image-1', images: [lostFile] })
  assert.equal(photo.ok, false)
  const plain = await invoke('addMoment', text)
  assert.equal(plain.ok, true, plain.error)
  assert.equal((await invoke('addMoment', text)).data.id, plain.data.id)
  assert.deepEqual(documents.couples[usageId].usage, { momentCount: 2, mediaItems: 1, storageBytes: 900 })
  assert.equal(documents.couples[usageId].usageVersion, undefined)

  const stalePayload = { ...text, requestId: 'read-loss-text-stale' }
  afterQuery = async name => {
    if (name !== 'moments') return
    afterQuery = null
    const newer = await invoke('addMoment', { ...text, requestId: 'read-loss-text-newer' })
    assert.equal(newer.ok, true, newer.error)
  }
  const stale = await invoke('addMoment', stalePayload)
  assert.equal(stale.ok, false)
  assert.match(stale.error, /用量已更新/)
  assert.equal((await invoke('addMoment', stalePayload)).ok, true)
  assert.deepEqual(documents.couples[usageId].usage, { momentCount: 4, mediaItems: 1, storageBytes: 900 })

  documents.moments[oldMomentId].mediaBytes = 300
  const repaired = await invoke('addMoment', { ...text, requestId: 'read-loss-text-2' })
  assert.equal(repaired.ok, true, repaired.error)
  assert.deepEqual(documents.couples[usageId].usage, { momentCount: 5, mediaItems: 1, storageBytes: 300 })
  assert.equal(documents.couples[usageId].usageVersion, 4)
  unreadableFiles.delete(lostFile)
  console.log('PASS: unreadable legacy media permits text without zeroing unknown storage and reuses recorded bytes')

  const cleanupSpace = 'zz-upload-intent'
  const plannedPath = `moments/${cleanupSpace}/images/${Date.now()}_testing.jpg`
  const unacknowledgedFile = `cloud://test.bucket/${plannedPath}`
  documents.couples[cleanupSpace] = { _id: cleanupSpace, memberA: { openid: 'a' } }
  const registeredIntent = await invoke('registerUploadIntent', { coupleId: cleanupSpace, cloudPath: plannedPath })
  assert.equal(registeredIntent.ok, true, registeredIntent.error)
  assert.equal(registeredIntent.data.cloudPath, plannedPath)
  const [intentTask] = Object.values(documents.couples[cleanupSpace].mediaCleanup)
  assert.equal(intentTask.cloudPath, plannedPath)
  assert.equal(intentTask.fileIDs, undefined)
  intentTask.readyAt = 0
  assert.equal((await invoke('runMediaCleanup', { coupleId: cleanupSpace })).ok, true)
  assert(!removedFiles.includes(unacknowledgedFile), 'An unknown bucket leaves the upload intent available for retry')
  Object.values(documents.couples[cleanupSpace].mediaCleanup)[0].readyAt = 0
  cloudEnv.OURS_UPLOAD_FILE_ID_PREFIX = 'cloud://test.bucket/'
  currentOpenid = ''
  const runTimer = () => context.exports.main({ Type: 'Timer', TriggerName: 'oursMediaCleanup' })
  assert.equal((await runTimer()).ok, false)
  cloudEnv.OURS_ENABLE_MEDIA_CLEANUP_TIMER = '1'
  documents.maintenance_state = { oursMediaCleanup: { _id: 'oursMediaCleanup', after: 'zz-' } }
  const scheduled = await runTimer()
  assert.equal(scheduled.ok, true, scheduled.error)
  assert.deepEqual(clone(scheduled.data), { spaces: 1, processed: 1 })
  assert(removedFiles.includes(unacknowledgedFile))
  assert.equal(Object.keys(documents.couples[cleanupSpace].mediaCleanup).length, 0)
  assert.equal(documents.maintenance_state.oursMediaCleanup.after, '')
  console.log('PASS: scheduled cleanup removes an expired upload with no returned file ID after verifying the storage prefix')

  currentOpenid = 'a'
  const extraPaths = [plannedPath, plannedPath.replace('/images/', '/picks/'), plannedPath.replace('/images/', '/voices/')]
  const registerBatch = cloudPaths => invoke('registerUploadIntent', { coupleId: cleanupSpace, cloudPaths })
  const beforeBatch = clone(documents.couples[cleanupSpace].mediaCleanup)
  failRegistration = true
  assert.match((await registerBatch(extraPaths)).error, /registration unavailable/)
  failRegistration = false
  assert.deepEqual(documents.couples[cleanupSpace].mediaCleanup, beforeBatch)
  assert.match((await registerBatch([...extraPaths, 'moments/other/images/1796740000000_injected.jpg'])).error, /上传路径无效/)
  assert.match((await registerBatch(Array(25).fill(plannedPath))).error, /24/)
  assert.deepEqual(documents.couples[cleanupSpace].mediaCleanup, beforeBatch)
  documentReads = []
  const batch = await registerBatch([...extraPaths, plannedPath])
  assert.deepEqual(clone(batch), { ok: true, data: { cloudPaths: extraPaths } })
  assert.deepEqual(documentReads.map(read => [read.name, read.id, read.fields]), [['couples', cleanupSpace, undefined]])
  documentReads = undefined
  const queue = clone(documents.couples[cleanupSpace].mediaCleanup)
  assert.deepEqual(clone(await registerBatch(extraPaths)), clone(batch))
  assert.deepEqual(documents.couples[cleanupSpace].mediaCleanup, queue)
  assert.deepEqual(Object.values(queue).map(task => task.cloudPath).sort(), [...extraPaths].sort())
  console.log('PASS: upload intent batch uses one document read, validates atomically, and retries without adding queue entries')
  await verifyLargeCleanup()

  async function verifyLargeCleanup() {
    for (const collection of ['moments', 'rants']) {
      for (const count of [2500, 2501]) {
        const coupleId = `cleanup-${collection}-${count}`
        const file = name => `cloud://test.bucket/moments/${coupleId}/images/${name}.jpg`
        const orphan = file('orphan'), backup = file('backup')
        const live = ['image', 'video', 'cover', 'preview', 'live-cover', 'live-video', 'voice'].map(file)
        const snapshot = `cloud://test.bucket/backups/${coupleId}/test/snapshot.json`
        const exportedAt = Date.now()
        snapshotContents.set(snapshot, { coupleId, records: { exportedAt }, files: [{ fileID: backup }] })
        const space = documents.couples[coupleId] = { _id: coupleId, memberA: { openid: 'a' } }
        const drain = () => invoke('runMediaCleanup', { coupleId, background: true })
        const enqueue = () => {
          space.mediaCleanup = {
            task: { fileIDs: [orphan, ...live, backup], readyAt: 0 },
            snapshot: { fileIDs: [snapshot], readyAt: exportedAt + 86400000 },
          }
        }
        const rows = documents[collection]
        const id = index => `${coupleId}-${String(index).padStart(4, '0')}`
        for (let i = 0; i < count; i++) rows[id(i)] = { _id: id(i), coupleId }
        Object.assign(rows[id(count - 1)], {
          images: [live[0]], videos: [live[1]], videoCover: live[2],
          imagePreviews: [{ image: live[0], fileID: live[3] }],
          livePhotos: [{ cover: live[4], video: live[5] }], voices: [{ fileID: live[6] }],
        })
        rows[id('foreign')] = { _id: id('foreign'), coupleId: 'other-space', images: [orphan] }
        enqueue()
        currentOpenid = 'outsider'
        assert.match((await drain()).error, /无权访问/)
        currentOpenid = 'a'
        space.status = 'suspended'
        assert.match((await drain()).error, /暂停/)
        delete space.status

        afterQuery = async name => { if (name === collection) throw Error('ResourceNotFound: unclear query error') }
        assert.equal((await drain()).data.deferred, 1)
        assert(!removedFiles.includes(orphan), 'ambiguous SDK failure is not a missing collection')
        afterQuery = null
        enqueue()
        rows[id(0)].images = [{ fileID: orphan }]
        assert.equal((await drain()).data.deferred, 1)
        assert(!removedFiles.includes(orphan), 'a malformed matching record cannot prove absence')
        delete rows[id(0)].images
        enqueue()
        const lookups = []
        afterQuery = async (name, result, { filter, size }) => { lookups.push({ name, filter, size, rows: result.data.length }) }
        const cleaned = await drain()
        afterQuery = null
        assert.equal(cleaned.ok, true, cleaned.error)
        assert.equal(cleaned.data.deferred, 1, 'only the backup-only file stays queued')
        assert(removedFiles.includes(orphan), `${collection}/${count}: the orphan is removed during this drain`)
        assert(live.every(fileID => !removedFiles.includes(fileID)), 'all seven references in the final row are retained')
        assert(!removedFiles.includes(backup))
        assert.deepEqual(space.mediaCleanup.task.fileIDs, [backup])
        assert.equal(lookups.length, 3)
        assert.equal(lookups.reduce((sum, lookup) => sum + lookup.rows, 0), 1)
        assert(lookups.every(({ filter, size }) => filter.and?.[0]?.coupleId === coupleId && size === 1))
        snapshotContents.get(snapshot).records.exportedAt = exportedAt - 86400000 - 15 * 60 * 1000 - 1
        space.mediaCleanup.task.readyAt = 0
        assert.equal((await drain()).data.deferred, 0)
        assert(removedFiles.includes(backup), 'backup-only file becomes eligible after expiry')
      }
    }
    console.log('PASS: four cleanup boundary cases, three candidate lookups each, with tail, backup and query-failure retention')

    const coupleId = 'cleanup-candidate-continuation'
    const files = Array.from({ length: 51 }, (_, i) => `cloud://test.bucket/moments/${coupleId}/images/${i}.jpg`)
    const space = documents.couples[coupleId] = {
      _id: coupleId, memberA: { openid: 'a' }, mediaCleanup: { task: { fileIDs: files, readyAt: 0 } },
    }
    const lookups = []
    afterQuery = async (_name, _result, { filter }) => { lookups.push(filter.and[1].or[0].images.in.length) }
    assert.equal((await invoke('runMediaCleanup', { coupleId })).data.deferred, 1)
    assert.deepEqual(lookups, [20, 20, 10, 20, 20, 10])
    assert.deepEqual(removedFiles.filter(id => files.includes(id)), files.slice(0, 50))
    assert.deepEqual(space.mediaCleanup.task.fileIDs, files.slice(50))
    space.mediaCleanup.task.readyAt = 0
    assert.equal((await invoke('runMediaCleanup', { coupleId })).data.deferred, 0)
    afterQuery = null
    assert.deepEqual(lookups.slice(6), [1, 1])
    assert.deepEqual(removedFiles.filter(id => files.includes(id)), files)
    console.log('PASS: 51 cleanup candidates advance safely in two drains (50 + 1)')
  }

  const priorDocuments = documents
  const capsuleImage = 'cloud://test.bucket/moments/space/images/capsule.jpg'
  const wishImage = 'cloud://test.bucket/moments/space/images/wish.jpg'
  const timedMedia = []
  let now = Date.parse('2024-03-01T15:59:59Z')
  context.Date = class extends Date {
    constructor(...args) { super(...(args.length ? args : [now])) }
    static now() { return now }
  }
  const data = async (action, payload) => {
    const reply = await invoke(action, payload)
    assert.equal(reply.ok, true, `${action}: ${reply.error}`)
    return clone(reply.data)
  }
  const reject = async (action, payload, message) => {
    const reply = await invoke(action, payload)
    assert.equal(reply.ok, false, action)
    assert.match(reply.error, message)
  }
  const coupleRow = { _id: 'space', memberA: { openid: 'a', nickname: '小琴' }, memberB: { openid: 'b', nickname: '小记' },
    startDate: '2020-01-01', momentOrderVersion: 3, momentTimeVersion: 1, usageVersion: 4,
    usage: { momentCount: 0, mediaItems: 0, storageBytes: 0 } }
  documents = { couples: { space: coupleRow }, moments: {}, moment_likes: {}, moment_comments: {}, rants: {}, notes: {}, anniversaries: {} }
  currentOpenid = 'a'
  signMediaFiles = files => {
    timedMedia.push(...files)
    return { fileList: files.map(fileID => ({ fileID, status: 0, tempFileURL: `https://example.invalid/${fileID.split('/').at(-1)}` })) }
  }
  try {
    const ordinary = await data('addMoment', { requestId: 'wish-record', content: '远行', momentDate: '2024-02-29', images: [wishImage] })
    documents.moments.foreign = { ...documents.moments[ordinary.id], _id: 'foreign', coupleId: 'other' }
    const added = await data('addWish', { wishId: 'trip', title: ' 去远行 ', category: 'travel', note: '一起去' })
    assert.equal(added.item.title, '去远行')
    assert.equal(added.version, 1)
    assert.deepEqual(await data('addWish', { wishId: 'trip', title: '去远行', category: 'travel' }), added)
    const bootstrap = await data('bootstrap')
    assert(!Object.hasOwn(bootstrap.couple, 'wishes'))
    documentReads = []
    await data('getMoment', { momentId: ordinary.id })
    const projectedCouple = documentReads.find(read => read.name === 'couples').fields
    assert.equal(projectedCouple.wishes, false)
    assert.equal(projectedCouple.wishVersion, false)
    documentReads = undefined
    await reject('addWish', { title: '心愿', category: 'unknown' }, /分类/)
    const changed = await data('updateWish', { wishId: 'trip', title: '再去远行', version: 1 })
    assert.equal(changed.version, 2)
    await reject('updateWish', { wishId: 'trip', note: '冲突', version: 1 }, /版本冲突/)
    await reject('fulfillWish', { wishId: 'trip', version: 2, momentId: 'foreign' }, /不属于当前空间/)
    currentOpenid = 'b'
    const fulfilledPayload = { wishId: 'trip', version: 2, momentId: ordinary.id, fulfilledDate: '2024-02-29' }
    const done = await data('fulfillWish', fulfilledPayload)
    assert.equal(done.item.momentId, ordinary.id)
    assert.equal(done.item.fulfilledByRole, 'B')
    assert.equal(done.item.fulfilledDate, '2024-02-29')
    assert.equal(done.version, 3)
    async function assertFulfillReplay(payload, receipt) {
      assert.equal(receipt.applied, true)
      const savedWishes = clone(documents.couples.space.wishes)
      assert.deepEqual(await data('fulfillWish', payload), { ...receipt, applied: false })
      assert.equal(documents.couples.space.wishVersion, receipt.version)
      assert.deepEqual(documents.couples.space.wishes, savedWishes)
    }
    await assertFulfillReplay(fulfilledPayload, done)
    const wishes = await data('listWishes')
    assert.deepEqual(wishes.counts, { total: 1, open: 0, done: 1 })
    assert.equal(wishes.items[0].coverUrl, 'https://example.invalid/wish.jpg')
    documents.moments[ordinary.id].archivedAt = now
    const archivedWish = (await data('listWishes')).items[0]
    assert.equal(archivedWish.coverUrl, undefined)
    assert.equal(archivedWish.momentId, ordinary.id)
    delete documents.moments[ordinary.id].archivedAt
    await reject('deleteWish', { wishId: 'trip', version: 2 }, /版本冲突/)
    assert.deepEqual(await data('deleteWish', { wishId: 'trip', version: 3 }), { ok: true, version: 4 })
    assert.deepEqual(await data('deleteWish', { wishId: 'trip', version: 3 }), { ok: true, version: 4 })
    assert(documents.moments[ordinary.id])
    assert.deepEqual((await data('listWishes')).counts, { total: 0, open: 0, done: 0 })
    documents.couples.space.wishes = Array.from({ length: 120 }, (_, i) => ({ id: String(i) }))
    await reject('addWish', { title: '超出容量', category: 'home' }, /最多可添加 120/)
    documents.couples.space.wishes = []
    console.log('PASS: wishes lifecycle, cover signing, optimistic versions, replay, private projection and link retention')

    const beforeWishAndLoverNoteRegression = clone(documents)
    currentOpenid = 'a'
    const secondWish = await data('addWish', { wishId: 'second', title: '再赴约', category: 'home' })
    const secondDone = await data('fulfillWish', { wishId: 'second', version: secondWish.version, momentId: ordinary.id, fulfilledDate: '2024-02-29' })
    const missing = { ...secondDone.item, id: 'missing', momentId: 'already-deleted' }
    const marker = { ...secondDone.item, id: 'marker', momentId: 'tombstone' }
    const locked = { ...secondDone.item, id: 'locked', momentId: 'locked-wish', coverUrl: 'https://secret.invalid/locked.jpg' }
    documents.moments.tombstone = { _id: 'tombstone', deletedRequestScope: createHash('sha256').update('space').digest('hex') }
    documents.moments['locked-wish'] = { _id: 'locked-wish', coupleId: 'space', unlockDate: '2099-01-01', images: [wishImage] }
    documents.couples.space.wishes.push(missing, marker, locked)
    const listed = (await data('listWishes')).items
    assert.deepEqual(listed.map(item => item.momentId), [ordinary.id, '', '', 'locked-wish'])
    assert.doesNotMatch(JSON.stringify(listed), /secret\.invalid|2099-01-01/)
    assert.deepEqual(documents.couples.space.wishes.slice(1), [missing, marker, locked], 'listing does not mutate legacy records')
    afterQuery = name => { if (name === 'moments') throw new Error('temporary wish lookup failure') }
    await reject('listWishes', undefined, /temporary wish lookup failure/)
    afterQuery = null
    assert.equal((await data('listWishes')).items[0].momentId, ordinary.id)
    delete documents.moments['locked-wish']
    delete documents.moments.tombstone
    documents.couples.space.wishes = documents.couples.space.wishes.slice(0, 1)
    assert.deepEqual(await data('deleteMoment', { momentId: ordinary.id }), { ok: true })
    const unlinked = (await data('listWishes')).items[0]
    assert.equal(unlinked.fulfilled, true)
    assert.equal(unlinked.fulfilledDate, secondDone.item.fulfilledDate)
    assert.equal(Object.hasOwn(documents.couples.space.wishes[0], 'momentId'), false)
    assert.equal(documents.couples.space.wishVersion, secondDone.version + 1)
    await data('deleteMoment', { momentId: ordinary.id })
    assert.equal(documents.couples.space.wishVersion, secondDone.version + 1)
    documents.couples.space.wishes = []
    console.log('PASS: deleting a memory atomically unlinks wishes, legacy missing links recover and locked links stay private')

    {
      const note = await data('addLoverNote', { noteId: 'note', aboutRole: 'A', category: 'taste', label: '口味', value: '喜欢橙子' })
      const requests = [
        { noteId: 'note', version: note.version, value: '喜欢柚子', requestId: 'shared-note-edit' },
        { noteId: 'note', version: note.version, value: '西瓜', requestId: 'different-edit' },
      ]
      const contenders = await Promise.all(requests.map(input => invoke('updateLoverNote', input)))
      assert.equal(contenders.filter(result => result.ok).length, 1)
      const wonIndex = contenders.findIndex(result => result.ok)
      const noteEdit = requests[wonIndex]
      const won = contenders[wonIndex], lost = contenders[1 - wonIndex]
      assert.match(lost.error, /版本冲突/)
      const edited = clone(won.data)
      assert.equal(edited.version, note.version + 1)
      currentOpenid = 'b'
      await reject('updateLoverNote', noteEdit, /版本冲突/)
      const later = await data('updateLoverNote', { ...noteEdit, version: edited.version, requestId: 'partner-update', value: '也喜欢葡萄' })
      currentOpenid = 'a'
      const reviewBeforeReplay = reviewRequests.length
      assert.deepEqual(await data('updateLoverNote', noteEdit), edited)
      assert.equal(reviewRequests.length, reviewBeforeReplay)
      assert.deepEqual(await data('listLoverNotes'), { items: [later.item], version: later.version })
      for (const requestId of ['', ' ', 'X'.repeat(65), 10]) {
        await reject('updateLoverNote', { ...noteEdit, version: later.version, requestId }, /操作编号无效/)
      }
      const deleteNote = { noteId: 'note', version: later.version, requestId: 'delete-note' }
      const deletedNote = await data('deleteLoverNote', deleteNote)
      assert.deepEqual(deletedNote, { ok: true, version: later.version + 1 })
      assert.deepEqual(await data('deleteLoverNote', deleteNote), deletedNote)
      assert.deepEqual(await data('deleteLoverNote', { noteId: 'note', version: later.version }), deletedNote)
      await reject('deleteLoverNote', { ...deleteNote, requestId: 'other-delete' }, /版本冲突/)
      const revived = await data('addLoverNote', { noteId: 'note', aboutRole: 'B', category: 'taste', label: '另一个口味', value: '热茶' })
      assert.deepEqual(await data('deleteLoverNote', deleteNote), deletedNote)
      assert.deepEqual(await data('listLoverNotes'), { items: [revived.item], version: revived.version })
      assert.equal(Object.hasOwn((await data('bootstrap')).couple, 'loverNoteReceipts'), false)
      for (let index = 0; index < 17; index++) {
        await data('updateLoverNote', { noteId: 'note', version: revived.version + index, pinned: true, requestId: 'bounded-receipt-' + index })
      }
      assert.equal(documents.couples.space.loverNoteReceipts.length, 16)
      const addedBook = await data('editCuratedBook', { bookId: 'book-review', op: 'create', title: '一起读' })
      const renamedBook = await data('editCuratedBook', { bookId: 'book-review', op: 'rename', title: '再读一次', version: 1 })
      assert.deepEqual(renamedBook, addedBook)
      console.log('PASS: lover-note replay survives competing edits/deletion, private receipts are bounded, and review passes outside transactions')
    }

    documents = beforeWishAndLoverNoteRegression
    currentOpenid = 'a'
    const secret = '封存正文测试'
    const capsuleInput = { requestId: 'capsule-record', content: secret, momentDate: '2023-03-01', mood: 'cozy',
      unlockDate: '2024-03-02', images: [capsuleImage], location: { name: '封存地址', latitude: 30, longitude: 120 } }
    const capsule = await data('addMoment', capsuleInput)
    const { id: momentId } = capsule
    assert.equal(documents.moments[momentId].mood, 'cozy')
    assert.equal(documents.moments[momentId].unlockDate, '2024-03-02')
    assert.equal((await data('updateMoment', { momentId, mood: 'heart' })).mood, 'heart')
    assert.equal(documents.moments[momentId].mood, 'heart')
    await reject('addMoment', { ...capsuleInput, requestId: 'wrong-mood', mood: 'storm' }, /心情印章/)
    await reject('updateMoment', { momentId, mood: null }, /心情印章/)
    for (const unlockDate of ['2024-03-01', '2025-02-29', '2044-03-02']) {
      await reject('addMoment', { ...capsuleInput, requestId: 'wrong-unlock', unlockDate }, /解锁日期/)
    }
    assert.equal((await data('updateMoment', { momentId, unlockDate: '2024-03-03' })).capsuleDaysLeft, 2)
    await data('updateMoment', { momentId, unlockDate: '2024-03-02' })
    await reject('updateMoment', { momentId: ordinary.id, unlockDate: '2024-03-02' }, /尚未解锁/)
    const cancelled = await data('addMoment', { ...capsuleInput, requestId: 'capsule-cancel', images: [], location: null })
    const released = await data('updateMoment', { momentId: cancelled.id, unlockDate: '', mood: '' })
    assert.equal(released.content, secret)
    assert.equal(documents.moments[cancelled.id].mood, '')
    await reject('updateMoment', { momentId: cancelled.id, unlockDate: '2024-03-02' }, /尚未解锁/)
    await data('deleteMoment', { momentId: cancelled.id })
    currentOpenid = 'b'
    await reject('updateMoment', { momentId, unlockDate: '' }, /只能编辑自己/)
    timedMedia.length = 0
    const list = await data('listMoments', { cursor: null, timelineListProjection: true })
    const detail = await data('getMomentDetail', { momentId })
    const recent = await data('listMoments', { recentPreview: true })
    const dayMemory = await data('listMoments', { dayMemoryDate: '2023-03-01', dayMemoryIncludeCover: true })
    const legacyHistory = await data('getOnThisDay')
    for (const moment of [capsule, list.items.find(row => row.id === momentId), detail.moment,
      recent.items.find(row => row.id === momentId), dayMemory.items[0], legacyHistory[0], await data('getMoment', { momentId })]) {
      assert.equal(moment.capsuleLocked, true)
      assert.equal(moment.capsuleDaysLeft, 1)
      assert.equal(moment.content, '')
      assert.deepEqual(moment.images, [])
      assert.deepEqual(moment.imagePreviews, [])
      assert.equal(moment.location, null)
      assert.equal(moment.coverUrl, '')
      assert(!JSON.stringify(moment).includes(capsuleImage))
    }
    assert.deepEqual(detail.signedMediaUrls, {})
    const bookId = 'sealed-book'
    await data('editCuratedBook', { bookId, op: 'create', title: '将来再看' })
    await reject('editCuratedBook', { bookId, op: 'add', momentId, version: 1 }, /未拆封的时光胶囊暂时不能收入合辑/)
    documents.couples.space.curatedBooks[0].ids.push(momentId)
    const shelf = await data('readCuratedBooks')
    assert.equal(shelf[0].coverId, '')
    assert.equal(shelf[0].coverHasPhoto, false)
    assert.deepEqual((await data('readCuratedBooks', { bookId })).items, [{ id: momentId, unavailable: true }])
    for (const action of ['addComment', 'addCommentOnce', 'setMomentLike', 'toggleMomentLike']) {
      await reject(action, { momentId, content: '想留言', requestId: 'sealed-comment', liked: true }, /这封时光胶囊还没到拆封日/)
    }
    assert.equal(Object.keys(documents.moment_comments).length, 0)
    assert.equal(Object.keys(documents.moment_likes).length, 0)
    const linked = await data('addWish', { wishId: 'sealed', title: '等到那天', category: 'ritual' })
    const linkCapsule = { wishId: 'sealed', momentId, version: linked.version }
    assert.deepEqual(clone(await invoke('fulfillWish', linkCapsule)), {
      ok: false, error: '关联回忆不可用或不属于当前空间',
    })
    assert.equal(documents.couples.space.wishVersion, linked.version)
    const sealedWish = (await data('listWishes')).items[0]
    assert.equal(sealedWish.fulfilled, false)
    assert.equal(sealedWish.momentId, undefined)
    assert.equal(sealedWish.coverUrl, undefined)
    assert.deepEqual(await data('getCollectionCovers', { ids: [momentId], signUrls: true }), [])
    assert(!JSON.stringify(await data('listMapPlaces')).includes('封存地址'))
    await reject('startBackup', {}, /尚未解锁/)
    assert.deepEqual(await data('resolveMediaUrls', { fileIDs: [capsuleImage] }), {})
    assert(!timedMedia.includes(capsuleImage))
    assert.deepEqual((await data('searchMoments', { keyword: secret })).items, [])
    await reject('listMoments', { mood: 'storm' }, /心情印章/)
    await reject('listMoments', { capsuleOnly: 'true' }, /胶囊筛选/)
    assert.deepEqual((await data('listMoments', { mood: 'heart' })).items.map(row => row.id), [momentId])
    assert.deepEqual((await data('listMoments', { mood: 'sunny' })).items, [])
    const secondId = 'older-capsule'
    documents.moments[secondId] = { ...documents.moments[momentId], _id: secondId, momentDate: '2022-03-01', unlockDate: '2023-03-01' }
    const filters = { mood: 'heart', capsuleOnly: true }
    const first = await data('listMoments', { ...filters, cursor: null, limit: 1, timelineListProjection: true })
    assert.equal(first.total, 2)
    assert.deepEqual(first.items.map(row => [row.id, row.capsuleLocked, row.content]), [[momentId, true, '']])
    const next = await data('listMoments', { ...filters, cursor: first.nextCursor, limit: 1 })
    assert.deepEqual(next.items.map(row => [row.id, row.capsuleUnlocked]), [[secondId, true]])
    const neighbors = await data('getMomentNeighbors', { ...filters, momentId, versioned: true })
    assert.equal(neighbors.nextId, secondId)
    assert.deepEqual(JSON.parse(neighbors.filterKey).at(-1), filters)
    const beforeId = 'visible-before-capsule'
    documents.moments[beforeId] = { ...documents.moments[secondId], _id: beforeId, momentDate: '2023-03-02' }
    const expectedPosition = { prevId: beforeId, nextId: null, index: 2, total: 2 }
    const lockedPosition = { prevId: null, nextId: null, index: 0, total: 2 }
    const contentFilters = [{ keyword: secret }, { locationName: '封存地址' },
      { locationKey: '30.0000,120.0000', mediaFilter: 'image', keyword: secret }]
    for (const filters of contentFilters) {
      const detailPayload = { filters, includeNeighbors: true, commentLimit: 0, includeLikes: false }
      assert.deepEqual(await data('getMomentNeighbors', { ...filters, momentId: secondId }), expectedPosition)
      assert.deepEqual(await data('getMomentNeighbors', { ...filters, momentId }), lockedPosition)
      for (const [id, expected] of [[secondId, expectedPosition], [momentId, lockedPosition]]) {
        const detail = await data('getMomentDetail', { ...detailPayload, momentId: id })
        const { timelineVersion, filterKey, ...position } = detail.neighbors
        assert.deepEqual(position, expected)
        assert.equal(timelineVersion, documents.couples.space.timelineVersion)
        assert.equal(typeof filterKey, 'string')
      }
      const versioned = await data('getMomentNeighbors', { ...filters, momentId: secondId, versioned: true })
      const { timelineVersion, filterKey } = versioned
      const positionHint = { timelineVersion, filterKey, direction: 'next', fromId: beforeId, index: 2, total: 3 }
      assert.deepEqual(await data('getMomentNeighbors', { ...filters, momentId: secondId, versioned: true, positionHint }),
        { ...expectedPosition, timelineVersion, filterKey })
    }
    const partition = documents.couples.space
    const versions = { momentOrderVersion: partition.momentOrderVersion, momentQueryVersion: partition.momentQueryVersion }
    Object.assign(partition, { momentOrderVersion: 0, momentQueryVersion: 0 })
    const fillers = Array.from({ length: 101 }, (_, i) => `legacy-visible-${i}`)
    for (const id of fillers) documents.moments[id] = { ...documents.moments[secondId], _id: id, momentDate: '2022-01-01' }
    const legacy = await data('getMomentDetail', { momentId: secondId, filters: contentFilters.at(-1),
      includeNeighbors: true, commentLimit: 0, includeLikes: false })
    assert.equal(legacy.neighbors.total, 103)
    assert.equal(legacy.neighbors.index, 2)
    assert.equal(legacy.neighbors.prevId, beforeId)
    assert.ok(fillers.includes(legacy.neighbors.nextId))
    assert.equal(partition.momentOrderVersion, 0)
    assert.equal(partition.momentQueryVersion, 0)
    Object.assign(partition, versions)
    afterQuery = name => { if (name === 'moments') throw new Error('neighbor query unavailable') }
    assert.equal((await data('getMomentDetail', { momentId: secondId, filters: contentFilters[0],
      includeNeighbors: true, commentLimit: 0, includeLikes: false })).neighbors, null)
    afterQuery = undefined
    for (const id of [beforeId, secondId, ...fillers]) delete documents.moments[id]
    const draw = await data('listMoments', { randomOldPreview: true, today: '2099-01-01', limit: 6 })
    assert.equal(draw.total, 1)
    assert.deepEqual(draw.items.map(row => row.id), [ordinary.id])
    assert.deepEqual((await data('listMoments', { randomOldPreview: true, capsuleOnly: true })).items, [])
    const summary = await data('getCapsuleSummary')
    assert.equal(summary.lockedCount, 1)
    assert.equal(summary.nextLocked.id, momentId)
    assert.equal(summary.nextLocked.daysLeft, 1)
    assert.deepEqual(summary.unlockedToday, [])

    const expectedDate = '2024-03-01'
    const timelineVersion = documents.couples.space.timelineVersion
    const versionPayload = { versioned: true, expectedTimelineVersion: timelineVersion }
    afterQuery = name => { if (name === 'moments') assert.fail('same-day validation must avoid reading moments') }
    assert.deepEqual(await data('listMoments', { ...versionPayload, expectedDate, cursor: null }),
      { items: [], hasMore: false, timelineVersion, timelineUnchanged: true })
    assert.deepEqual(await data('listMomentCollections', { ...versionPayload, expectedDate, coverSources: true }),
      { timelineVersion, timelineUnchanged: true })
    assert.deepEqual(await data('listMapPlaces', { ...versionPayload, expectedDate }), { timelineVersion, unchanged: true })
    assert.deepEqual(await data('listMapPlaces', { ...versionPayload, validateVersionOnly: true }), { timelineVersion, unchanged: false })
    documents.couples.space.mapContentEdits = [{ id: ordinary.id, version: timelineVersion, date: '2024-02-29', content: '今天的更新' }]
    const mapDelta = { versioned: true, mapProtocol: 2, expectedMapProtocol: 2, acceptContentEdits: true, expectedTimelineVersion: timelineVersion - 1 }
    assert.deepEqual(await data('listMapPlaces', { ...mapDelta, expectedDate }), { timelineVersion, mapProtocol: 2,
      contentEdits: [{ id: ordinary.id, content: '今天的更新' }] })
    afterQuery = undefined
    assert.equal((await data('listMapPlaces', mapDelta)).contentEdits, undefined)
    for (const action of ['listMoments', 'listMomentCollections', 'listMapPlaces']) {
      await reject(action, { ...versionPayload, expectedDate: '2025-02-29' }, /缓存日期格式/)
      const old = await data(action, { ...versionPayload, ...(action === 'listMoments' && { cursor: null }) })
      assert.equal(old.timelineUnchanged ?? old.unchanged, undefined)
    }
    now += 1000
    assert.equal((await data('listMapPlaces', { ...mapDelta, expectedDate })).contentEdits, undefined)
    const afterMidnight = { ...versionPayload, expectedDate }
    const timelineAfterMidnight = await data('listMoments', { ...afterMidnight, cursor: null })
    assert.equal(timelineAfterMidnight.timelineUnchanged, undefined)
    assert.equal(timelineAfterMidnight.items.find(row => row.id === momentId).capsuleUnlocked, true)
    const collectionsAfterMidnight = await data('listMomentCollections', { ...afterMidnight, coverSources: true })
    assert.equal(collectionsAfterMidnight.timelineUnchanged, undefined)
    assert.equal(collectionsAfterMidnight.places.find(place => place.name === '封存地址').coverId, momentId)
    const mapAfterMidnight = await data('listMapPlaces', afterMidnight)
    assert.equal(mapAfterMidnight.unchanged, undefined)
    assert.equal(mapAfterMidnight.places.find(place => place.name === '封存地址').latestMomentId, momentId)
    const unlocked = await data('getMomentDetail', { momentId })
    assert.equal(unlocked.moment.capsuleLocked, false)
    assert.equal(unlocked.moment.capsuleUnlocked, true)
    assert.equal(unlocked.moment.content, secret)
    assert.equal((await data('readCuratedBooks'))[0].coverId, momentId)
    assert.equal((await data('readCuratedBooks', { bookId })).items[0].content, secret)
    assert.equal(unlocked.signedMediaUrls[capsuleImage], 'https://example.invalid/capsule.jpg')
    const linkedAfterUnlock = await data('fulfillWish', linkCapsule)
    assert.equal(linkedAfterUnlock.item.momentId, momentId)
    assert.equal(linkedAfterUnlock.version, linked.version + 1)
    await assertFulfillReplay(linkCapsule, linkedAfterUnlock)
    assert.equal((await data('listWishes')).items[0].coverUrl, 'https://example.invalid/capsule.jpg')
    assert.deepEqual((await data('listMoments', { cursor: null, expectedTimelineVersion: list.timelineVersion })).items
      .filter(row => row.id === momentId).map(row => row.capsuleUnlocked), [true])
    const todaySummary = await data('getCapsuleSummary')
    assert.equal(todaySummary.lockedCount, 0)
    assert.equal(todaySummary.nextLocked, null)
    assert.deepEqual(todaySummary.unlockedToday.map(row => row.id), [momentId])
    currentOpenid = 'a'
    await reject('updateMoment', { momentId, unlockDate: '2024-03-03' }, /尚未解锁/)
    console.log('PASS: mood validation and persistence, server-side capsule masking and signing, random exclusion, and Beijing midnight unlock')

    for (const [date, count] of [['2024-02-28', 2], ['2024-03-01', 3], ['2024-03-04', 101]]) {
      for (let i = 0; i < count; i++) {
        const _id = `${date}-${i}`
        documents.moments[_id] = { _id, coupleId: 'space', kind: 'post', momentDate: date, createdAt: now }
      }
    }
    documents.moments.system = { _id: 'system', coupleId: 'space', kind: 'system', momentDate: '2024-02-28' }
    documents.anniversaries.leap = { _id: 'leap', coupleId: 'space', title: '相遇', date: '2020-02-29', yearly: true }
    documents.anniversaries.once = { _id: 'once', coupleId: 'space', title: '纪念', date: '2024-03-02', yearly: false }
    const heatmapPages = []
    let removedDuringScan
    afterQuery = (name, result, { filter, order, offset }) => {
      if (name !== 'moments' || !filter.momentDate) return
      assert.deepEqual(clone(order), [['_id', 'asc']])
      assert.equal(offset, 0)
      assert.equal(filter._id?.gt, heatmapPages.at(-1))
      heatmapPages.push(result.data.at(-1)._id)
      if (heatmapPages.length === 1) {
        removedDuringScan = documents.moments[result.data[0]._id]
        delete documents.moments[removedDuringScan._id]
      }
    }
    assert.deepEqual(await data('getYearHeatmap'), { year: 2024, totalMoments: 107, activeDays: 4, longestStreak: 3, days: [
      { date: '2024-02-28', count: 2, level: 2 }, { date: '2024-02-29', count: 1, level: 1, anniversaryTitle: '相遇' },
      { date: '2024-03-01', count: 3, level: 3 }, { date: '2024-03-02', count: 0, level: 0, anniversaryTitle: '纪念' },
      { date: '2024-03-04', count: 101, level: 4 },
    ] })
    afterQuery = null
    assert.equal(heatmapPages.length, 2)
    documents.moments[removedDuringScan._id] = removedDuringScan
    const extraCapsules = Object.values(documents.moments).filter(row => row.momentDate === '2024-03-04')
    for (const row of extraCapsules) row.unlockDate = capsuleInput.unlockDate
    const capsulePages = []
    afterQuery = (name, result, { filter, order, offset }) => {
      if (name !== 'moments' || !filter.unlockDate) return
      assert.deepEqual(clone(order), [['_id', 'asc']])
      assert.equal(offset, 0)
      assert.equal(filter._id?.gt, capsulePages.at(-1))
      capsulePages.push(result.data.at(-1)._id)
    }
    const pagedCapsules = await data('getCapsuleSummary')
    afterQuery = null
    assert.equal(capsulePages.length, 2)
    assert.deepEqual(pagedCapsules.unlockedToday.map(row => row.id), [...extraCapsules.map(row => row._id).sort().reverse(), momentId])
    for (const row of extraCapsules) delete row.unlockDate
    assert.deepEqual((await data('getYearHeatmap', { year: 2025 })).days,
      [{ date: '2025-02-28', count: 0, level: 0, anniversaryTitle: '相遇' }])
    await reject('getYearHeatmap', { year: 2101 }, /年份/)
    console.log('PASS: yearly heatmap batches, levels, longest streak, and leap-day anniversaries')

    const mapFixtures = [
      ['invalid', '0000-00-00', 30], ['bad-day', '2023-02-29', 30],
      ['station-first', '2023-08-04', 30], ['station-last', '2024-01-01', 30],
      ['city-first', '2021-05-06', 31],
    ]
    for (const [_id, momentDate, latitude] of mapFixtures) {
      documents.moments[_id] = { _id, coupleId: 'space', kind: 'post', momentDate, createdAt: now,
        location: { name: '足迹样本', city: '测试市', latitude, longitude: 121 } }
    }
    const map = await data('listMapPlaces')
    const station = map.places.find(place => place.id === '30.0000,121.0000')
    assert.equal(station.firstMomentDate, '2023-08-04')
    assert.equal(station.latestMomentDate, '2024-01-01')
    assert.deepEqual(map.cities.find(city => city.name === '测试市'), { name: '测试市', count: 5, firstDate: '2021-05-06' })
    for (const [id] of mapFixtures) delete documents.moments[id]
    console.log('PASS: first visit by station and city, ignoring sentinel and impossible dates')

    const notesQueries = []
    afterQuery = (name, result, { size }) => {
      if (name === 'notes') notesQueries.push(size)
    }
    const notePayload = { content: '🫶'.repeat(120), requestId: 'note-replay' }
    const [note, replayedNote] = await Promise.all([data('sendNote', notePayload), data('sendNote', notePayload)])
    assert.deepEqual(replayedNote, note)
    assert.deepEqual(await data('sendNote', notePayload), note)
    assert.equal(Object.keys(documents.notes).length, 1)
    await reject('sendNote', { content: '🫶'.repeat(121) }, /120/)
    currentOpenid = 'b'
    let own
    for (let i = 0; i < 8; i++) {
      now += 1000
      own = await data('sendNote', { content: '晚安', requestId: 'own-note-' + i })
    }
    const latest = await data('getLatestNote')
    assert.deepEqual(notesQueries.sort((a, b) => a - b), [1, 20])
    assert.equal(latest.unread.id, note.id)
    assert.equal(latest.unread.fromNickname, '小琴')
    assert.equal(latest.latest.id, own.id)
    assert.equal(latest.unreadCount, 1)
    await data('markNoteRead', { noteId: note.id })
    assert.equal((await data('getLatestNote')).unreadCount, 0)
    for (let i = 0; i < 22; i++) {
      const _id = 'incoming-' + i
      documents.notes[_id] = { _id, coupleId: 'space', fromRole: 'A', toRole: 'B', readAt: null, createdAt: now + i }
    }
    assert.equal((await data('getLatestNote')).unreadCount, 22)
    afterQuery = (name, result, { size }) => {
      if (name === 'notes' && [1, 20].includes(size)) Object.assign(result, { code: 'DATABASE_QUERY_WITHOUT_INDEX' })
    }
    const fallback = await data('getLatestNote')
    assert.equal(fallback.unreadCount, 22)
    assert.equal(fallback.unread.id, 'incoming-21')
    assert.equal(fallback.latest.id, 'incoming-21')
    afterQuery = (name, result) => {
      if (name === 'notes') Object.assign(result, { code: -502005, data: undefined })
    }
    assert.deepEqual(await data('getLatestNote'), { unread: null, latest: null, unreadCount: 0 })
    // P3: skipLatestOccurrence skips readLatestHomeOccurrence when requested, while preserving legacy behavior.
    const p3Id = 'p3-moment'
    documents.moments[p3Id] = { _id: p3Id, coupleId: 'space', kind: 'post', momentDate: '2024-02-28', createdAt: now - 1000, content: 'p3' }
    const p3Queries = []
    afterQuery = (name, _res, { filter }) => { p3Queries.push({ name, filter }) }
    const withOcc = await data('listMoments', { recentPreview: true, recentPreviewOrder: 'published', limit: 6 })
    assert.ok(withOcc.latestOccurrence)
    assert.ok(p3Queries.some(q => q.name === 'moments' && q.filter.momentDate))
    p3Queries.length = 0
    const withoutOcc = await data('listMoments', { recentPreview: true, recentPreviewOrder: 'published', limit: 6, skipLatestOccurrence: true })
    assert.equal(withoutOcc.latestOccurrence, undefined)
    assert.equal(p3Queries.some(q => q.name === 'moments' && q.filter.momentDate), false)

    // P7: reelProjection skips interaction queries and signs at most 1 cover image per moment.
    const reelImg1 = 'cloud://test.bucket/moments/space/images/reel1.jpg'
    const reelImg2 = 'cloud://test.bucket/moments/space/images/reel2.jpg'
    documents.moments['reel-m'] = { _id: 'reel-m', coupleId: 'space', kind: 'post', momentDate: '2024-03-04',
      createdAt: now + 1000, content: '放映测试', images: [reelImg1, reelImg2], mood: 'sunny' }
    p3Queries.length = 0
    timedMedia.length = 0
    const reel = await data('listMoments', { cursor: null, reelProjection: true, limit: 10 })
    assert.equal(p3Queries.some(q => q.name === 'moment_comments' || q.name === 'moment_likes'), false)
    const reelRow = reel.items.find(row => row.id === 'reel-m')
    assert.deepEqual(reelRow.images, [reelImg1])
    assert.equal(reelRow.previewImages.length, 1)
    assert.equal(reelRow.commentCount, undefined)
    assert.equal(reelRow.likeCount, undefined)
    assert.equal(timedMedia.filter(id => id === reelImg2).length, 0)

    // S3: getCapsuleSummary filters unlockDate >= today so expired historical capsules are skipped at query level.
    documents.moments['expired-cap'] = { _id: 'expired-cap', coupleId: 'space', kind: 'post', momentDate: '2020-01-01', unlockDate: '2021-01-01', createdAt: now }
    documents.moments['future-cap'] = { _id: 'future-cap', coupleId: 'space', kind: 'post', momentDate: '2024-02-01', unlockDate: '2025-01-01', createdAt: now }
    p3Queries.length = 0
    const capSummary = await data('getCapsuleSummary')
    assert.equal(capSummary.lockedCount, 1)
    assert.equal(capSummary.nextLocked.id, 'future-cap')
    const capFilter = p3Queries.find(q => q.name === 'moments')?.filter
    assert.equal(capFilter.unlockDate?.gte, '2024-03-02')
    afterQuery = null
    delete documents.moments[p3Id]
    delete documents.moments['reel-m']
    delete documents.moments['expired-cap']
    delete documents.moments['future-cap']

    console.log('PASS: note replay, length limit, unread priority, read state, and missing collection fallback')
  } finally {
    documents = priorDocuments
    context.Date = Date
    currentOpenid = 'a'
    documentReads = undefined
    signMediaFiles = undefined
    afterQuery = null
  }
}

async function verifyDraft(directory) {
  const storage = new Map()
  let copies = 0
  let failWrite = false
  let openid = 'user'
  const original = path.join(directory, 'photo.jpg')
  fs.writeFileSync(original, Buffer.from([1, 2, 3, 4]))
  const draftFs = {
    env: { USER_DATA_PATH: directory },
    setStorageSync: (key, value) => {
      if (failWrite) throw new Error('storage write failed')
      storage.set(key, clone(value))
    },
    getStorageSync: key => storage.get(key),
    removeStorageSync: key => storage.delete(key),
    getFileSystemManager: () => ({
      mkdirSync: (name, recursive) => fs.mkdirSync(name, { recursive }),
      readdirSync: name => fs.readdirSync(name),
      unlinkSync: name => fs.unlinkSync(name),
      copyFile: ({ srcPath, destPath, success, fail }) => {
        copies++
        fs.copyFile(srcPath, destPath, error => error ? fail(error) : success())
      },
      accessSync: name => fs.accessSync(name),
      rmdirSync: name => fs.rmSync(name, { recursive: true, force: true }),
    }),
  }
  const dateApi = loadTS('miniprogram/services/date.ts', {}, { wx: draftFs }).exports
  const sessionStub = { coupleId: () => 'space', requireSession: () => ({ coupleId: 'space', role: 'B', openid }) }
  const context = loadTS('miniprogram/services/compose-draft.ts', {
    './session': sessionStub,
    './date': dateApi,
  }, { wx: draftFs })
  const writerContext = loadTS('miniprogram/pages/compose/compose-draft-writer.ts', {
    '../../services/date': dateApi,
    '../../services/compose-draft': context.exports,
  }, { wx: draftFs })
  const api = { ...context.exports, ...writerContext.exports }
  await api.saveComposeDraft({
    requestId: 'draft_request', content: '', tagSelected: 'travel', momentDate: '2026-10-01',
    location: 'Shanghai', locationFull: { name: 'Shanghai', latitude: 31, longitude: 121 },
    images: [original], video: original, videoCover: original,
    livePhotos: [{ id: 'live', cover: original, video: original, duration: 3 }],
    voice: { path: original, duration: 5 },
  })
  const restored = api.readComposeDraft()
  assert.equal(restored.momentDate, '2026-10-01')
  assert.equal(restored.location, 'Shanghai')
  assert(restored.images[0].includes('ours-draft-draft_request'))
  assert.equal(restored.video, restored.images[0])
  assert.equal(restored.voice.path, restored.images[0])
  assert.equal(restored.livePhotos[0].video, restored.images[0])
  assert.equal(copies, 1, 'The same file referenced by multiple media fields is copied only once')
  assert(fs.readFileSync(restored.images[0]).equals(fs.readFileSync(original)))
  const draftDirectory = path.dirname(restored.video)
  const otherDraft = { ...restored, requestId: 'other_request', images: [original], video: '', videoCover: '', livePhotos: [], voice: null }
  await api.saveComposeDraft(otherDraft, 'moment')
  const otherCopy = api.readComposeDraft('moment').images[0]

  const empty = { ...restored, images: [], video: '', videoCover: '', livePhotos: [], voice: null }
  const movie = path.join(directory, 'movie.mp4')
  const cover = path.join(directory, 'cover.jpg')
  fs.writeFileSync(movie, 'movie')
  fs.writeFileSync(cover, 'cover')
  fs.writeFileSync(path.join(draftDirectory, 'old-copy.mp4'), 'obsolete')
  for (let i = 0; i < 2; i++) {
    await api.saveComposeDraft({ ...empty, images: [restored.images[0]], video: movie, videoCover: cover })
    const stored = api.readComposeDraft()
    assert.deepEqual(fs.readdirSync(draftDirectory).sort(), [stored.images[0], stored.video, stored.videoCover].map(file => path.basename(file)).sort())
    assert.equal(fs.readFileSync(stored.video, 'utf8'), 'movie')
    assert.equal(fs.readFileSync(stored.videoCover, 'utf8'), 'cover')

    if (i === 0) {
      const previousFiles = fs.readdirSync(draftDirectory).sort()
      failWrite = true
      await assert.rejects(api.saveComposeDraft({ ...empty, video: otherCopy }), /storage write failed/)
      failWrite = false
      assert.deepEqual(clone(api.readComposeDraft()), clone(stored))
      assert.deepEqual(fs.readdirSync(draftDirectory).sort(), previousFiles)

      const copyCount = copies
      const inFlight = api.saveComposeDraft({ ...empty, video: otherCopy })
      const queued = api.saveComposeDraft({ ...empty, videoCover: otherCopy })
      openid = 'other-user'
      await Promise.all([assert.rejects(inFlight, /切换/), assert.rejects(queued, /切换/)])
      openid = 'user'
      assert.equal(copies, copyCount + 1, 'Queued saves must recheck identity before copying')
      assert.deepEqual(clone(api.readComposeDraft()), clone(stored))
      assert.deepEqual(fs.readdirSync(draftDirectory).sort(), previousFiles)

      let filesAfterRemoval
      const removal = api.saveComposeDraft({ ...empty, images: [restored.images[0]] })
        .then(() => { filesAfterRemoval = fs.readdirSync(draftDirectory) })
      const reuse = api.saveComposeDraft({ ...empty, video: stored.video, videoCover: cover })
      await Promise.all([removal, reuse])
      assert(filesAfterRemoval.includes(path.basename(stored.video)), 'Queued snapshots must protect direct draft paths')
      assert(filesAfterRemoval.includes(path.basename(stored.videoCover)), 'Queued snapshots must protect cached copies')
      assert.equal(api.readComposeDraft().video, stored.video)
      assert.equal(api.readComposeDraft().videoCover, stored.videoCover)
    }

    await api.saveComposeDraft({ ...empty, images: [original] })
    const retained = api.readComposeDraft().images[0]
    assert.deepEqual(fs.readdirSync(draftDirectory), [path.basename(retained)])
    assert(fs.readFileSync(retained).equals(fs.readFileSync(original)))
    restored.images[0] = retained
  }

  const writing = api.saveComposeDraft({ ...empty, content: 'queued text', images: [movie] })
  const reopening = api.waitForComposeDraftSave().then(() => api.readComposeDraft())
  assert.notEqual(api.readComposeDraft().content, 'queued text', 'Fixture has a save in flight')
  const settledDraft = await reopening
  await writing
  assert.equal(settledDraft.content, 'queued text')
  assert.equal(fs.readFileSync(settledDraft.images[0], 'utf8'), 'movie')

  api.clearComposeDraft('draft_request', 'moment')
  assert.equal(api.readComposeDraft('moment').images[0], otherCopy, 'A stale clear must leave the edit draft intact')
  api.clearComposeDraft('draft_request')
  assert(!fs.existsSync(draftDirectory))
  assert([original, movie, cover, otherCopy].every(file => fs.existsSync(file)))
  assert.equal(api.readComposeDraft('moment').images[0], otherCopy)
  console.log('PASS: draft media persistence, queued references, repeated cleanup, storage failure rollback and draft scope')
}

async function verifyClient() {
  let calls = 0
  const api = loadTS('miniprogram/services/cloud-api.ts', {}, {
    wx: { cloud: { callFunction: async () => { calls++; throw new Error('response lost') } } },
  }).exports
  await assert.rejects(() => api.callOurs('addComment', {}), /response lost/)
  assert.equal(calls, 1, 'Non-idempotent writes must never automatically retry')
  calls = 0
  await assert.rejects(() => api.callOurs('addMoment', { requestId: 'same-request' }), /response lost/)
  assert.equal(calls, 2, 'Publishing may retry only with a stable request ID')

  let definition
  let dragFrame
  const context = loadTS('miniprogram/pages/home/home.ts', {
    '../../services/theme': { getThemeStyle: () => '' },
  }, {
    Page: value => { definition = value },
    setTimeout(callback, delay) {
      assert.equal(delay, 16)
      dragFrame = callback
      return 1
    },
    wx: { getSystemInfoSync: () => ({ windowWidth: 390, windowHeight: 720 }) },
  })
  const homeTemplate = fs.readFileSync(path.join(root, 'miniprogram/pages/home/home.wxml'), 'utf8')
  if (homeTemplate.includes('onFabTouchStart')) {
    const page = { ...definition, data: { ...definition.data, fabLeft: 300, fabTop: 500 }, setData(data) { Object.assign(this.data, data) } }
    const touch = (x, y) => ({ touches: [{ clientX: x, clientY: y }], changedTouches: [] })
    page.onFabTouchStart(touch(300, 500))
    page.onFabTouchMove(touch(150, 350))
    assert.equal(page.data.fabLeft, 300)
    dragFrame()
    assert.equal(page.data.fabLeft, 150)
    assert.equal(page.data.fabTop, 350)
  } else {
    assert.match(homeTemplate, /data-new-draft="\{\{true\}\}"[^>]*bind(?:tap|:action)="onTapCompose"/)
    assert.equal(typeof definition.onTapCompose, 'function')
  }
  assert(context)
  const dstCheck = `
    const fs = require('node:fs'), vm = require('node:vm'), ts = require('typescript');
    const source = fs.readFileSync('miniprogram/services/date.ts', 'utf8');
    const ctx = {exports: {}, Date, Math}; vm.createContext(ctx);
    vm.runInContext(ts.transpileModule(source,{compilerOptions:{module:ts.ModuleKind.CommonJS}}).outputText,ctx);
    const { daysBetween } = ctx.exports;
    if (daysBetween('2024-03-09', new Date(2024,2,11)) !== 3) process.exit(1);
    if (daysBetween('', '2024-03-11') !== 0) process.exit(1);
    if (daysBetween('2024-02-30', '2024-03-11') !== 0) process.exit(1);
    if (daysBetween('2024-03-09', '') !== 0) process.exit(1);
    if (daysBetween('2024-03-09', new Date(NaN)) !== 0) process.exit(1);
  `
  execFileSync(process.execPath, ['-e', dstCheck], { cwd: root, env: { ...process.env, TZ: 'America/New_York' } })
  console.log('PASS: write retry policy, home compose entry and time-zone date arithmetic')
}

async function verifyMomentsHandoffTimeout() {
  let switchTab
  let timer
  const { exports: navigation } = loadTS('miniprogram/services/moments-list-state.ts', {}, {
    wx: { switchTab(options) { switchTab = options } },
    setTimeout(callback, delay) {
      assert.equal(delay, 6000)
      timer = callback
      return callback
    },
    clearTimeout(callback) {
      assert.equal(timer, callback)
      timer = null
    },
  })
  const oldContext = { locationKey: 'old', label: '旧足迹' }
  const newContext = { locationKey: 'new', label: '新足迹' }
  navigation.openMomentsContext(oldContext)
  switchTab.success()
  assert.equal(navigation.isOpeningMomentsContext(), true)
  assert.equal(navigation.openMomentsContext(newContext), undefined)
  const expired = timer
  expired()
  assert.equal(navigation.isOpeningMomentsContext(), false)
  assert.equal(navigation.takeMomentsContext(), null)

  assert.equal(typeof navigation.openMomentsContext(newContext), 'function')
  switchTab.success()
  expired()
  assert.equal(await navigation.takeMomentsContext(), newContext)
  assert.equal(timer, null)
  assert.equal(navigation.isOpeningMomentsContext(), false)
  console.log('PASS: a successful but unconsumed moments handoff expires and allows a new navigation')
}

async function verifyFeedRace() {
  const pending = new Map()
  let definition
  loadTS('miniprogram/pages/moments/moments.ts', {
    '../../services/date': loadTS('miniprogram/services/date.ts').exports,
    '../../services/theme': { getThemeStyle: () => '', getThemeId: () => 'lavender' },
    '../../services/store': {
      getIdentity: () => ({ role: 'B' }), getCouple: () => ({ startDate: '2026-01-01' }),
      listMomentsPage: options => new Promise(resolve => pending.set(options.tag, resolve)),
      getOnThisDayMoments: async () => [], getMomentsBriefStats: async () => ({ total: 1 }),
    },
    '../../services/moments-feed-cache': { feedCacheKey: () => 'key', takePrefetchedFeed: async () => null },
    '../../utils/tags': loadTS('miniprogram/utils/tags.ts').exports,
    '../../utils/moments-timeline': {
      buildTimelineRows: items => items.map(item => ({ type: 'moment', key: item.id })),
      scenesFromMoments: () => [],
    },
  }, { Page: value => { definition = value }, wx: { showToast() {} } })
  const page = { ...definition, data: { ...definition.data }, setData(data) { Object.assign(this.data, data) } }
  page.data.filterTag = 'daily'
  const oldRequest = page.refresh()
  await new Promise(resolve => setImmediate(resolve))
  page.data.filterTag = 'travel'
  const newRequest = page.refresh()
  await new Promise(resolve => setImmediate(resolve))
  pending.get('travel')({ items: [{ id: 'travel-memory' }], total: 1, hasMore: false })
  await newRequest
  pending.get('daily')({ items: [{ id: 'daily-memory' }], total: 1, hasMore: false })
  await oldRequest
  assert.equal(page.data.rows[0].key, 'travel-memory')
  assert.equal(page.data.loading, false)
  page.data.hasMore = true
  page.data.filterTag = 'daily'
  const staleMore = page.loadMore()
  page.data.filterTag = 'travel'
  const freshFeed = page.refresh()
  await new Promise(resolve => setImmediate(resolve))
  pending.get('travel')({ items: [{ id: 'latest' }], total: 1, hasMore: false })
  await freshFeed
  pending.get('daily')({ items: [{ id: 'obsolete' }], total: 1, hasMore: false })
  await staleMore
  assert.equal(page.data.rows[0].key, 'latest')
  assert.equal(page.data.loadingMore, false, 'Changing the filter must release the previous loading-more state')

  const timing = loadTS('miniprogram/utils/moment-time.ts', {
    '../services/date': loadTS('miniprogram/services/date.ts').exports,
  }).exports
  const timeline = loadTS('miniprogram/utils/moments-timeline.ts', {
    '../services/date': { daysBetween: () => 20 },
    '../services/format': { formatSlate: () => ({ md: '10.13', dow: 'Tue' }) },
    './tags': { tagLabel: () => '' },
    './moment-time': timing,
  }).exports
  const record = id => ({ id, images: [], content: 'memory', momentDate: '2026-10-13', createdAt: 1, authorRole: 'B' })
  const first = timeline.buildTimelineRows([record('first')], 2, 0, 'B', '2026-01-01')
  const next = timeline.buildTimelineRows([record('next')], 2, 1, 'B', '2026-01-01', '2026-10')
  assert.equal(first.filter(row => row.type === 'month').length, 1)
  assert.equal(next.filter(row => row.type === 'month').length, 0)
  assert.equal(next[0].scene.author, '我')
  assert.equal(timing.momentDateOf({ momentDate: '2026-10-13', createdAt: 1 }), '2026-10-13')
  const timestampLimit = Date.UTC(10000, 0, 1) - 8 * 3600000
  for (const createdAt of [NaN, Infinity, timestampLimit, Number.MAX_SAFE_INTEGER]) {
    assert.equal(timing.isBackdatedMoment({ momentDate: '2026-10-13', createdAt }), false)
  }
  assert.equal(timing.isBackdatedMoment({ momentDate: '2026-10-13', createdAt: timestampLimit - 1 }), true)
  assert.equal(new Date(timing.momentDisplayAt(record('first'))).getDate(), 13)
  console.log('PASS: rapid filter switching ignores stale results; pagination avoids repeated month headings; B identity and display dates stay correct')
}

async function verifyUploadCancellation() {
  const pool = loadTS('miniprogram/utils/async-pool.ts').exports
  let task, abortCount = 0, progress = 0, completeImmediately = false
  const cloud = {
    uploadFile(options) {
      task = {
        abort() { abortCount++; options.fail(new Error('upload cancelled')) },
        onProgressUpdate(callback) { this.progress = callback },
      }
      if (completeImmediately) setImmediate(() => options.success({ fileID: 'cloud://test.bucket/moments/space/images/new.jpg' }))
      return task
    },
  }
  const api = loadComposeStore({
    '../../services/cloud-api': { callOurs: async (action, payload) => {
      if (action === 'getPublishedMoment') return null
      if (action === 'registerUploadIntent') return { cloudPath: payload.cloudPath }
      return {}
    } },
    '../../utils/async-pool': pool,
    '../../services/session': { coupleId: () => 'space', requireSession: () => ({ coupleId: 'space', openid: 'user' }), getSession: () => ({ status: 'ready', coupleId: 'space', openid: 'user' }) },
    '../../services/upload-cleanup': { holdUpload() {}, releaseUploads() {}, forgetUploadHolds() {}, retryUploadCleanup: async () => {}, fallbackUploadCleanup: async () => true },
  }, { wx: { cloud, getFileSystemManager: () => ({ getFileInfo: options => options.success({ size: 10 }) }) } }).exports
  const publish = api.addMoment({ content: 'memory', images: ['local.jpg'], location: null, requestId: 'request_upload' },
    value => { progress = Math.max(progress, value) })
  await new Promise(resolve => setImmediate(resolve))
  assert(task && typeof task.progress === 'function')
  task.progress({ progress: 50 })
  assert(progress > 0)
  api.cancelMomentUpload()
  await assert.rejects(() => publish, /取消上传/)
  assert.equal(abortCount, 1)
  completeImmediately = true
  const result = await api.uploadMomentImages(['later.jpg'])
  assert.equal(result.length, 1, 'A cancelled publication must not poison later uploads')
  console.log('PASS: actual upload task receives progress, aborts on cancellation, and later uploads work')
}

async function verifyComposeSubmitDraftRace() {
  const identity = { status: 'ready', coupleId: 'space', role: 'A', openid: 'user' }
  async function scenario({ hidden = false, switchIdentity = false, preflightFailure = false, publishFailure = false, uncertain = false }) {
    let definition, page, saves = 0, publishes = 0, clears = 0, stale = 0
    let session = identity, stored
    const receipt = JSON.stringify([[], [], '', [], []])
    const toasts = []
    const timers = []
    const wx = { showToast: value => toasts.push(value), switchTab() {}, navigateBack() {} }
    loadTS('miniprogram/pages/compose/compose.ts', {
      '../../services/theme': { getThemeStyle: () => '', syncTheme() {} },
      '../../services/date': { todayKey: () => '2026-01-01' },
      '../../utils/tags': { MOMENT_TAG_POST: [] },
      '../../services/session': {
        getSession: () => session,
        captureCoupleWriteSession: () => {
          const captured = session
          return { getCurrent: () => session.openid === captured.openid ? session : null }
        },
      },
      '../../services/compose-draft': {
        waitForComposeDraftSave: async () => {},
      },
      './compose-draft-writer': {
        saveComposeDraft: async draft => {
          saves++
          if (preflightFailure) throw new Error('draft failed')
          stored = { ...draft }
          return { draft, isCurrent: () => true }
        },
        protectComposePublishRequest: (saved, state) => { stored = { ...stored, ...state } },
        clearComposeDraft: () => { clears++ },
      },
      '../../services/store': {
        listMomentsPage: async () => [],
      },
      './compose-store': {
        addMoment: async (payload, progress, onCreateState) => {
          publishes++
          if (hidden) page.onHide()
          if (uncertain || (hidden && !publishFailure)) {
            progress(98, '')
            onCreateState('sending', receipt)
            assert.equal(stored.pendingResult, true)
            assert.equal(stored.pendingMediaReceipts[0], receipt)
          }
          if (switchIdentity) session = { ...identity, openid: 'other' }
          if (uncertain) onCreateState('uncertain')
          if (publishFailure) throw new Error('publish failed')
          return { id: 'published-memory' }
        },
      },
      '../../services/moments-list-state': { markMomentsListStale: () => { stale++ } },
      '../../services/moments-feed-cache': { feedCacheKey: () => 'feed', prefetchMomentsFeed() {} },
    }, { Page: value => { definition = value }, wx, setTimeout: fn => { timers.push(fn); return 1 } })
    page = {
      ...definition,
      data: { ...definition.data, canPost: true, content: 'memory' },
      requestId: 'draft123', draftIdentity: identity, draftSaveQueue: Promise.resolve(),
      setData(patch) { Object.assign(this.data, patch) },
      stopVoicePreview() {},
    }
    await page.onSubmit()
    return { page, saves, publishes, clears, stale, toasts, timers }
  }

  for (const switchIdentity of [false, true]) {
    const result = await scenario({ hidden: true, switchIdentity })
    assert.equal(result.saves, 1, 'Hiding during submission must not overwrite the preflight snapshot')
    assert.equal(result.publishes, 1)
    assert.equal(result.clears, switchIdentity ? 0 : 1, 'Only clear a draft for the original identity')
    assert.equal(result.stale, 1)
    assert.equal(result.page.data.pendingResult, false)
    assert.equal(result.page.data.saved, !switchIdentity)
    assert.equal(result.page.data.savedPublishId, switchIdentity ? '' : 'published-memory')
    assert(!result.toasts.some(toast => toast.title === '已保存'))
    assert.equal(result.timers.length, 0, 'Confirmed publication does not navigate a hidden page')
  }
  const preflight = await scenario({ preflightFailure: true })
  assert.equal(preflight.publishes, 0, 'A failed preflight draft must block publication')
  assert.equal(preflight.clears, 0)
  assert.equal(preflight.page.data.pendingResult, false)
  assert(preflight.toasts.some(toast => toast.title === 'draft failed'))

  for (const hidden of [false, true]) {
    for (const uncertain of [false, true]) {
      const result = await scenario({ hidden, publishFailure: true, uncertain })
      assert.equal(result.clears, 0)
      assert.equal(result.stale, 0)
      assert.equal(result.page.data.pendingResult, uncertain)
      assert.equal(result.page.data.uploadFailure, 'publish failed')
      assert.equal(result.toasts.some(toast => toast.title === 'publish failed'), !hidden)
      assert(!result.toasts.some(toast => toast.title === '已保存'))
      assert.equal(result.saves, 1, 'Pending state and receipt are already durable before a result can be lost')
    }
  }
  console.log('PASS: compose publication and background draft failure race, identity and unconfirmed results')
}

async function verifyRecording() {
  let definition, onStart, onStop, onError, startCount = 0, registrations = 0
  const savedDrafts = []
  const recorder = {
    onStart(fn) { onStart = fn },
    onStop(fn) { registrations++; onStop = fn },
    onError(fn) { onError = fn },
    start() { startCount++ },
    stop() {},
  }
  let allowed = false
  const wx = {
    getRecorderManager: () => recorder,
    getSystemInfoSync: () => ({ platform: 'ios' }),
    authorize(options) { allowed ? options.success() : options.fail({ errMsg: 'auth denied' }) },
    showModal(options) { options.success({ confirm: true }) },
    openSetting(options) { allowed = true; options.success({ authSetting: { 'scope.record': true } }) },
    showToast() {},
  }
  loadTS('miniprogram/pages/compose/compose.ts', {
    '../../services/theme': { getThemeStyle: () => '', syncTheme() {} },
    '../../services/store': { getIdentity: () => ({ role: 'A' }), getCouple: () => ({ startDate: '2020-01-01' }) },
    '../../services/page-boot': { ensureCloudReadyState: async () => 'ready' },
    '../../services/session': {
      getSession: () => ({ status: 'ready', coupleId: 'space', openid: 'user', role: 'A' }),
      captureCoupleWriteSession: () => ({ getCurrent: () => ({ coupleId: 'space', openid: 'user', role: 'A' }) }),
    },
    '../../app': { getAppInstance: () => ({ waitBoot: async () => {} }) },
    '../../services/date': { todayKey: () => '2026-01-01' },
    '../../utils/moment-time': { formatMomentDateLabel: () => '今天' },
    '../../services/compose-draft': {
      readComposeDraft: () => null, waitForComposeDraftSave: async () => {},
    },
    './compose-draft-writer': {
      newPublishId: () => 'draft123',
      async saveComposeDraft(draft, editId, onlyIfCurrent, replaceRequest, { confirmVoiceCandidate } = {}) {
        if (confirmVoiceCandidate) {
          draft = { ...draft, voice: draft.voiceCandidate }
          delete draft.voiceCandidate
        }
        savedDrafts.push(structuredClone(draft))
        return { draft, missingMedia: false, temporaryMedia: false }
      },
    },
    '../../utils/tags': { MOMENT_TAG_POST: [] },
  }, { Page: value => { definition = value }, wx, setInterval, clearInterval })
  const makePage = () => ({
    ...definition,
    data: { ...definition.data },
    setData(patch) { Object.assign(this.data, patch) },
    scheduleDraftSave() {},
  })
  const page = makePage()
  await page.onLoad({})
  page.data.voice = { path: 'old.mp3', duration: 2 }
  page.startRecord()
  assert.equal(startCount, 1, 'Granting permission in settings resumes recording')
  assert.equal(page.data.recording, false)
  onStart()
  assert.equal(page.data.recording, true)
  onError({ errMsg: 'microphone unavailable' })
  assert.equal(page.data.voice.path, 'old.mp3', 'A failed re-record must not delete the old voice')
  page.startRecord()
  onStart()
  page.recordStartedAt = Date.now() - 2000
  onStop({ tempFilePath: 'new.mp3' })
  assert.equal(page.data.voice.path, 'old.mp3')
  assert.equal(page.data.voiceCandidate.path, 'new.mp3')
  await page.draftSaveQueue
  assert.equal(savedDrafts.length, 1)
  assert.equal(savedDrafts[0].voice.path, 'old.mp3', 'The original voice stays selected until confirmed')
  assert.equal(savedDrafts[0].voiceCandidate.path, 'new.mp3', 'The unconfirmed recording is recoverable')
  page.onConfirmVoiceCandidate()
  await page.draftSaveQueue
  assert.equal(page.data.voice.path, 'new.mp3')
  assert.equal(page.data.voice.duration, 2)
  assert.equal(savedDrafts.length, 2)
  assert.equal(savedDrafts[1].voice.path, 'new.mp3')
  assert.equal(savedDrafts[1].voiceCandidate, undefined)
  const nextPage = makePage()
  await nextPage.onLoad({})
  assert.equal(registrations, 1, 'Recorder listeners must not accumulate across compose pages')
  console.log('PASS: microphone permissions, confirmed recording start, failure recovery and recorder listener lifecycle')
}

async function verifyVoicePlayback() {
  let definition, invalidateCount = 0, toastCount = 0
  let lookup = async () => 'https://example.invalid/voice.mp3'
  const players = []
  const wx = {
    cloud: { downloadFile: async () => ({ tempFilePath: 'wxfile://voice.mp3' }) },
    showToast() { toastCount++ },
    createInnerAudioContext() {
      const player = {
        play() {}, destroy() {},
        onPlay(fn) { this.started = fn },
        onEnded(fn) { this.ended = fn },
        onError(fn) { this.failed = fn },
      }
      players.push(player)
      return player
    },
  }
  loadTS('miniprogram/pages/moment-detail/moment-detail.ts', {
    '../../services/theme': { getThemeStyle: () => '' },
    '../../services/store': { resolveCloudUrl: () => lookup() },
    '../../utils/cloud-url-cache': {
      peekCachedUrl: () => invalidateCount ? '' : 'https://example.invalid/voice.mp3',
      invalidateCachedUrl: () => { invalidateCount++ },
    },
  }, { Page: value => { definition = value }, wx })
  const voiceFileID = 'cloud://bucket/voice.mp3'
  const page = {
    ...definition,
    data: {
      ...definition.data,
      loading: false,
      item: { voiceFileID, voiceIndex: 0, voices: [{ fileID: voiceFileID, duration: 3 }] },
    },
    setData(patch) {
      for (const [key, value] of Object.entries(patch)) {
        if (key.startsWith('item.')) this.data.item[key.slice(5)] = value
        else this.data[key] = value
      }
    },
  }
  await page.onTapVoice()
  assert.equal(page.data.item.voiceLoading, true)
  players[0].failed()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(invalidateCount, 1)
  assert.equal(players[1].src, 'wxfile://voice.mp3')
  players[1].started()
  assert.equal(page.data.item.voicePlaying, true)
  players[1].failed()
  assert.equal(page.data.item.voicePlaying, false)
  assert.equal(toastCount, 1)
  let resolveLookup
  lookup = () => new Promise(resolve => { resolveLookup = resolve })
  const pending = page.onTapVoice()
  page.onHide()
  resolveLookup('https://example.invalid/late.mp3')
  await pending
  assert.equal(players.length, 2, 'A hidden page must not start delayed audio playback')
  console.log('PASS: voice playback falls back, clears stale URLs, reports errors and cancels on hide')
}

async function verifyAdminSafety() {
  const sdk = require(path.join(root, 'cloudfunctions/admin-api/node_modules/@cloudbase/node-sdk'))
  const realApp = sdk.init({ env: sdk.SYMBOL_CURRENT_ENV })
  assert.equal(typeof realApp.auth().getUserInfo, 'function')
  assert.equal(typeof realApp.getTempFileURL, 'function')
  assert.equal(typeof realApp.deleteFile, 'function')
  assert.equal(typeof realApp.database().collection, 'function')
  let deleted = [], space = { status: 'revoked', deletedAt: 1 }, failWrite = false
  const hash = value => require('node:crypto').createHash('sha256').update(value).digest('hex')
  const purgeRecords = Object.fromEntries(['moments', 'moment_comments', 'anniversaries'].map(name => [name, [
    { _id: `deleted-${name}`, deletedRequestScope: hash('space') },
    { _id: `other-${name}`, deletedRequestScope: hash('other') },
  ]]))
  purgeRecords.moments.push({ _id: 'live-moment', coupleId: 'space' })
  const db = { collection: name => ({
    where: filter => ({ orderBy: (key, direction) => ({ skip: offset => ({ limit: size => ({ async get() {
      assert.deepEqual([key, direction], ['_id', 'asc'])
      const rows = (purgeRecords[name] || []).filter(row => Object.entries(filter).every(([key, value]) => row[key] === value))
        .sort((a, b) => a._id.localeCompare(b._id))
      return { data: rows.slice(offset, offset + size) }
    } }) }) }) }),
    doc: id => ({
      async get() { return { data: id === 'missing' ? [] : [space] } },
      async update(value) {
        if (failWrite) return { code: 'PERMISSION_DENIED', message: 'write denied' }
        Object.assign(space, value)
        return { updated: 1 }
      },
      async remove() {
        if (purgeRecords[name]) purgeRecords[name] = purgeRecords[name].filter(row => row._id !== id)
        return { deleted: 1 }
      },
    }),
  }) }
  db.runTransaction = run => run(db)
  const app = {
    database: () => db,
    async deleteFile({ fileList }) {
      deleted.push(...fileList)
      return { fileList: [{ fileID: fileList[0], code: 'SUCCESS' }] }
    },
  }
  const context = vm.createContext({
    exports: {}, console, Date, process: { env: {} },
    require: id => id === '@cloudbase/node-sdk' ? { init: () => app } : require(id),
  })
  vm.runInContext(fs.readFileSync(path.join(root, 'cloudfunctions/admin-api/index.js'), 'utf8') + `
    globalThis.api = { readDocument, getSpaceDetail, resumeSpace, deleteSpace, collectSpaceFileIDs, deleteCloudFiles, getCollectionDocs };
  `, context)
  const api = context.api
  assert.equal((await api.readDocument('couples', 'space')).status, 'revoked')
  assert.equal((await api.readDocument('couples', 'space'))._id, 'space')
  assert.equal(await api.readDocument('couples', 'missing'), null)
  await assert.rejects(() => api.resumeSpace({ coupleId: 'space' }), /无法恢复/)
  space = { status: 'active', usageVersion: 4, usage: { momentCount: 3, mediaItems: 1, storageBytes: 17 },
    startDate: '2020-01-01', loverNotes: [{ id: 'note' }], picks: [{ id: 'pick' }], wishes: [
    { id: 'trip', title: '去看山', category: 'travel', fulfilled: true, note: '不进预览' },
    { id: 'meal', title: '做顿饭', category: 'food', fulfilled: false },
  ] }
  const detail = await api.getSpaceDetail({ coupleId: 'space' })
  assert.deepEqual(clone(detail.space.usage), { momentCount: 3, mediaItems: 1, storageBytes: 17 })
  assert.equal(detail.space.startDate, '2020-01-01')
  assert.equal(detail.loverNoteCount, 1)
  assert.deepEqual(clone(detail.pickCounts), { total: 1, photoCount: 0 })
  assert.deepEqual(clone(detail.wishCounts), { total: 2, open: 1, done: 1 })
  assert.deepEqual(clone(detail.wishes[0]), { id: 'trip', title: '去看山', category: 'travel', fulfilled: true })
  failWrite = true
  await assert.rejects(() => api.deleteSpace({ coupleId: 'space' }), /write denied/)
  assert.equal(space.status, 'active', 'Do not delete records after the pause write fails')
  assert.equal(deleted.length, 0)
  failWrite = false
  const unsortedRows = Array.from({ length: 201 }, (_, index) => ({ _id: String(index).padStart(3, '0'), coupleId: 'space' })).reverse()
  purgeRecords.rants = [...unsortedRows, { _id: 'foreign', coupleId: 'other' }]
  const ordered = await api.getCollectionDocs('rants', { coupleId: 'space' })
  assert.deepEqual(clone(ordered), [...unsortedRows].reverse())
  delete purgeRecords.rants
  const owned = 'cloud://bucket/moments/space/images/1.jpg'
  const other = 'cloud://bucket/moments/other/moments/space/file.jpg'
  const ownedPreview = 'cloud://bucket/moments/space/previews/1.jpg'
  const files = api.collectSpaceFileIDs('space', { pendingDeleteFiles: [owned, other] },
    [{ images: [owned], imagePreviews: [{ image: owned, fileID: ownedPreview }] }], [])
  assert.deepEqual(clone(files), [owned, ownedPreview])
  const result = await api.deleteCloudFiles([owned, 'cloud://bucket/moments/space/images/2.jpg'])
  assert.equal(result.failed, 1, 'Missing per-file delete results must be retried')
  assert.equal(deleted.length, 2)
  const purge = await api.deleteSpace({ coupleId: 'space' })
  assert.equal(purge.deletedRecords, 1, 'Deletion markers are not counted as live records')
  for (const name of ['moments', 'moment_comments', 'anniversaries']) {
    assert.deepEqual(purgeRecords[name].map(row => row._id), [`other-${name}`], 'Only markers for the deleted space are removed')
  }
  const codes = Array.from({ length: 5 }, (_, i) => ({ _id: String(i), createdAt: i, status: 'unused' }))
  codes[4] = { ...codes[4], mood: 'sunny', unlockDate: '9999-12-31', content: 'sealed admin text', images: [owned] }
  codes[3] = { ...codes[3], mood: 'rainy', unlockDate: '2020-01-01' }
  let countCode
  let queryResponse = { code: 'MISSING_INDEX', message: 'index unavailable' }
  const fallbackDb = { collection: () => ({
    where() { return this },
    field() { return this },
    orderBy() { return this },
    skip() { return this },
    limit() { return this },
    async get() { return queryResponse },
    async count() { return countCode ? { code: countCode } : { total: codes.length } },
  }) }
  const fallbackContext = vm.createContext({
    exports: {}, console, Date, fixtures: codes,
    require: id => id === '@cloudbase/node-sdk' ? { init: () => ({ database: () => fallbackDb }) } : require(id),
  })
  vm.runInContext(fs.readFileSync(path.join(root, 'cloudfunctions/admin-api/index.js'), 'utf8') + `
    getAllCollectionDocs = async () => fixtures.slice();
    getCollectionDocs = async (_name, scope) => scope.coupleId === 'space' ? fixtures.slice() : [];
    hydrateSpaces = async docs => docs.map(doc => ({ id: doc._id }));
    globalThis.lists = { listAccessCodes, listSpaces, listMoments };
    globalThis.overview = overview;
    globalThis.listRecords = listRecords;
  `, fallbackContext)
  const page = { coupleId: 'space', skip: 1, limit: 2 }
  for (const list of Object.values(fallbackContext.lists)) {
    const fallbackPage = await list(page)
    assert.deepEqual(clone(fallbackPage.items.map(item => item.id)), ['3', '2'])
    assert.equal(fallbackPage.total, 5)
    assert.equal(fallbackPage.hasMore, true)
  }
  const adminMoments = await fallbackContext.lists.listMoments({ coupleId: 'space', limit: 2 })
  assert.deepEqual(clone(adminMoments.items.map(({ mood, unlockDate, capsuleLocked }) => [mood, unlockDate, capsuleLocked])),
    [['sunny', '9999-12-31', true], ['rainy', '2020-01-01', false]])
  assert.equal(adminMoments.items[0].content, '')
  assert.deepEqual(clone(adminMoments.items[0].media.images), [])
  const adminNotes = await fallbackContext.listRecords({ coupleId: 'space', collection: 'notes', limit: 2 })
  assert.deepEqual(clone(adminNotes.map(note => note.id)), ['4', '3'])
  countCode = 'COUNT_DENIED'
  for (const read of [...Object.values(fallbackContext.lists), fallbackContext.overview]) {
    await assert.rejects(() => read(page), { code: 'COUNT_DENIED' })
  }
  countCode = undefined
  queryResponse = { code: 'ETIMEDOUT', message: 'network timeout' }
  for (const read of [...Object.values(fallbackContext.lists), fallbackContext.listRecords]) {
    await assert.rejects(() => read({ ...page, collection: 'notes' }), { code: 'ETIMEDOUT' })
  }
  console.log('PASS: all admin lists recover from resolved index errors, rethrow transient errors, and all four count reads surface errors')
  console.log('PASS: partial space deletion cannot be resumed; file ownership and incomplete delete results are guarded')
}

async function verifyBackup(directory) {
  const { zipBackupPart, planFiles, PART_BYTES } = require(path.join(root, 'cloudfunctions/ours/backup'))
  const target = path.join(directory, 'backup.zip')
  const originalFetch = global.fetch
  const sizes = { a: 4, b: PART_BYTES, huge: PART_BYTES + 1, missing: 4 }
  const cloud = {
    async getTempFileURL({ fileList }) { return { fileList: fileList.map(fileID => ({ fileID, status: 0, tempFileURL: `https://example.invalid/${fileID}` })) } },
    async uploadFile({ fileContent }) { await require('stream/promises').pipeline(fileContent, fs.createWriteStream(target)); return { fileID: 'backup-file' } },
  }
  global.fetch = async (url, opts) => {
    const id = new URL(url).pathname.slice(1)
    if (id === 'missing' && opts.method !== 'HEAD') throw new Error('network failure secret')
    return opts.method === 'HEAD'
      ? new Response(null, { headers: { 'content-length': String(sizes[id]) } })
      : new Response(Buffer.from([1, 2, 3, 4]))
  }
  try {
    const files = [{ fileID: 'a', path: 'media/photo.jpg' }, { fileID: 'b', path: 'media/b.jpg' }]
    const groups = await planFiles(cloud, files)
    assert.deepEqual(groups.map(group => group.length), [1, 1])
    assert.equal((await planFiles(cloud, [{ fileID: 'huge' }]))[0][0].size, PART_BYTES + 1)
    const snapshot = { version: 1, coupleId: 'space', id: 'backup', parts: 1, records: { moments: [{ content: 'memory' }] }, files: [files[0]] }
    const result = await zipBackupPart(cloud, snapshot, 0, snapshot.files)
    assert.equal(result.missing, 0)
    assert.equal(JSON.parse(execFileSync('unzip', ['-p', target, 'records.json'])).moments[0].content, 'memory')
    assert(execFileSync('unzip', ['-p', target, 'media/photo.jpg']).equals(Buffer.from([1, 2, 3, 4])))
    const partial = await zipBackupPart(cloud, snapshot, 0, [files[0], { fileID: 'missing', path: 'media/missing' }, { fileID: 'huge', path: 'media/huge' }])
    const status = JSON.parse(execFileSync('unzip', ['-p', target, 'backup-status.json']))
    assert.equal(partial.missing, 2)
    assert.deepEqual(status.missing.map(entry => [entry.fileID, entry.reason]), [['missing', 'read_failed'], ['huge', 'size_changed']])
    assert.equal(JSON.parse(execFileSync('unzip', ['-p', target, 'records.json'])).moments[0].content, 'memory')
    assert(execFileSync('unzip', ['-p', target, 'media/photo.jpg']).equals(Buffer.from([1, 2, 3, 4])))
    assert.equal(partial.bytes, fs.statSync(target).size)
    assert.equal(partial.sha256, createHash('sha256').update(fs.readFileSync(target)).digest('hex'))
    console.log('PASS: byte-based parts, legacy ZIP, missing-media manifest and archive digest')
  } finally { global.fetch = originalFetch }
}

async function main() {
  if (process.argv.includes('--security-only')) return verifyServer(true)
  if (process.argv.includes('--record-attachments-only') || process.argv.includes('--activation-recovery-only') || process.argv.includes('--compose-media-only') ||
      process.argv.includes('--legacy-media-cleanup-only')) return verifyServer()
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ours-verify-'))
  try {
    await verifyServer()
    await verifyServer(true)
    await verifyDraft(directory)
    await verifyBackup(directory)
    await verifyClient()
    await verifyMomentsHandoffTimeout()
    await verifyFeedRace()
    await verifyUploadCancellation()
    await verifyComposeSubmitDraftRace()
    await verifyRecording()
    await verifyVoicePlayback()
    await verifyAdminSafety()
  } finally { fs.rmSync(directory, { recursive: true, force: true }) }
}

module.exports.createCloudFixture = () => verifyServer(false, true)
if (require.main === module) main().catch(error => { console.error(error); process.exitCode = 1 })
